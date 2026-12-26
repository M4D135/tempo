use super::*;
use crate::{accrual::Catchup, period::Period};
pub(super) async fn catchup(c: &Config, args: &[String]) -> Result<Value> {
    let a = Options::parse(
        args,
        &["--organization", "--actor", "--from", "--to", "--user", "--leave-type", "--confirm-hash", "--confirm-env"],
        &["--dry-run", "--apply"],
    )?;
    let apply = a.has("--apply");
    if apply
        && (a.has("--dry-run")
            || a.require("--confirm-env")? != c.environment
            || !a.require("--confirm-hash")?.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
            || a.require("--confirm-hash")?.len() != 64)
        || !apply && (a.has("--confirm-hash") || a.has("--confirm-env"))
    {
        return Err(invalid());
    }
    let from = a.require("--from")?;
    let input = Catchup {
        from_month: from.into(),
        to_month: a.get("--to").unwrap_or(from).into(),
        user_id: a.get("--user").map(Into::into),
        leave_type_id: a.get("--leave-type").map(Into::into),
    };
    let u = actor(&mut *c.pool.acquire().await?, a.require("--organization")?, a.require("--actor")?).await?;
    let mut result = if apply {
        json!(
            accrual::apply_accrual_catchup(
                &c.pool,
                &u,
                &input,
                a.require("--confirm-hash")?,
                a.require("--confirm-env")?,
                true,
                c.environment
            )
            .await?
        )
    } else {
        let p = accrual::preview_accrual_catchup(&c.pool, &u, &input, c.environment).await?;
        json!({"hash":p.hash,"environment":p.environment,"rows":p.rows,"summary":{"ready":p.ready,"days":p.days,"alreadyPosted":p.already_posted,"excluded":p.excluded}})
    };
    result["mode"] = json!(if apply { "apply" } else { "dry-run" });
    Ok(result)
}
#[derive(Default)]
struct Close<'a> {
    year: Option<i32>,
    org: Option<&'a str>,
    dry: bool,
}
impl<'a> Close<'a> {
    fn parse(args: &'a [String]) -> Result<Self> {
        let mut opts = Self::default();
        let mut args = args.iter().map(String::as_str);
        while let Some(s) = args.next() {
            match s {
                "--dry-run" if !opts.dry => opts.dry = true,
                "--org" if opts.org.is_none() => {
                    opts.org = Some(args.next().filter(|s| !s.is_empty() && !s.starts_with('-')).ok_or_else(invalid)?)
                }
                y if opts.year.is_none() && y.len() == 4 => {
                    opts.year = Some(y.parse().ok().filter(|y| (2000..=2100).contains(y)).ok_or_else(invalid)?)
                }
                _ => return Err(invalid()),
            }
        }
        Ok(opts)
    }
}
pub(super) async fn close(c: &Config, args: &[String]) -> Result<Value> {
    let opts = Close::parse(args)?;
    let work = close_orgs(c, opts);
    if args.is_empty() {
        tasks::track(&c.pool, crate::jobs::JobName::Closeout, work).await.map_err(|_| Problem::internal())
    } else {
        work.await
    }
}
async fn close_orgs(c: &Config, opts: Close<'_>) -> Result<Value> {
    let orgs=sqlx::query_as::<_,(String,String,Value,String)>(r#"SELECT id,name,settings,timezone FROM "Organization" WHERE ($1::text IS NULL OR id=$1) ORDER BY "createdAt",id"#)
        .bind(opts.org).fetch_all(&c.pool).await?;
    if orgs.is_empty() {
        return Err(invalid());
    }
    let now = Utc::now();
    let mut totals = json!({"organizations":0,"accounts":0,"expired":0,"carried":0,"skipped":0,"debts":0});
    let mut reports = Vec::new();
    for (org, name, settings, zone) in orgs {
        let today = now.with_timezone(&zone.parse::<chrono_tz::Tz>().map_err(|_| invalid())?).date_naive();
        let Some(year) = opts.year.or_else(|| Period::parse(&settings).closeout_year_due(today)) else { continue };
        if opts.dry {
            reports.push(json!({"organization":name,"preview":closeout::preview_closeout(&c.pool,&org,year).await?}));
            continue;
        }
        let id=sqlx::query_scalar::<_,String>(r#"SELECT u.id FROM "User" u WHERE u."organizationId"=$1 AND u.status='ACTIVE' AND u."deletedAt" IS NULL
          AND (u."isSuperAdmin" OR EXISTS(SELECT FROM "UserAclRole" a JOIN "AclRole" r ON r.id=a."roleId" AND r."organizationId"=$1 WHERE a."userId"=u.id
          AND r.permissions @> '["balance.adjust","balance.allocate"]'::jsonb)) ORDER BY u."createdAt",u.id LIMIT 1"#)
          .bind(&org).fetch_optional(&c.pool).await?.ok_or_else(invalid)?;
        let r = closeout::close_year(&c.pool, &org, year, &id).await?;
        for (k, v) in [
            ("organizations", 1),
            ("accounts", r.accounts),
            ("expired", r.expired),
            ("carried", r.carried),
            ("skipped", r.skipped),
            ("debts", r.debts),
        ] {
            totals[k] = json!(totals[k].as_i64().unwrap_or_default() + v);
        }
        reports.push(json!({"organization":name,"year":year,"result":r}));
    }
    if opts.dry {
        return Ok(json!({"mode":"dry-run","organizations":reports}));
    }
    if opts.org.is_some() || opts.year.is_some() {
        totals["details"] = json!(reports)
    }
    Ok(totals)
}
pub(super) async fn check(c: &Config, args: &[String]) -> Result<Value> {
    let a = Options::parse(args, &["--organization"], &["--json"])?;
    let mut tx = checks::read_only(c).await?;
    let orgs = sqlx::query_as::<_, (String, String, Value)>(
        r#"SELECT id,name,settings FROM "Organization" WHERE $1::text IS NULL OR slug=$1 ORDER BY name,id"#,
    )
    .bind(a.get("--organization"))
    .fetch_all(&mut *tx)
    .await?;
    let mut findings = Vec::new();
    for (org, name, settings) in &orgs {
        let period = Period::parse(settings);
        let mut closed = Vec::new();
        for year in sqlx::query_scalar::<_, i32>(
            r#"SELECT year FROM "CloseoutRun" WHERE "organizationId"=$1 AND status='COMPLETED'"#,
        )
        .bind(org)
        .fetch_all(&mut *tx)
        .await?
        {
            closed.push(period.bounds(year).map_err(|_| invalid())?.0.to_string());
        }
        let rows=sqlx::query(r#"SELECT u.id,u."firstName"||' '||u."lastName" AS name,l.code,
            left(a."periodStart",4)::int AS year,sum(t.quantity)::float8 AS total,a.locked,a."lockedAt",
            bool_or(starts_with(t."sourceKey",'closeout:'||left(a."periodStart",4)||':'||a.id||':')) IS TRUE AS current_model
            FROM "LeaveBalanceAccount" a JOIN "User" u ON u.id=a."userId" AND u."organizationId"=$1
            JOIN "LeaveType" l ON l.id=a."leaveTypeId" AND l."organizationId"=$1
            JOIN "LeaveBalanceTransaction" t ON t."accountId"=a.id
            WHERE (a.locked OR a."periodStart"=ANY($2)) GROUP BY a.id,u.id,l.id HAVING sum(t.quantity)<>0 ORDER BY a.id"#)
            .bind(org).bind(&closed).fetch_all(&mut *tx).await?;
        for r in rows {
            let locked_at = r
                .try_get::<Option<chrono::NaiveDateTime>, _>("lockedAt")?
                .map(|t| t.and_utc().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
            findings.push(json!({"organization":name,"userId":r.try_get::<&str,_>("id")?,"userName":r.try_get::<&str,_>("name")?,"leaveType":r.try_get::<&str,_>("code")?,
            "year":r.try_get::<i32,_>("year")?,"sum":r.try_get::<f64,_>("total")?,"locked":r.try_get::<bool,_>("locked")?,"lockedAt":locked_at,
            "model":if r.try_get::<bool,_>("current_model")?{"nouveau"}else{"ancien"}}));
        }
    }
    tx.commit().await?;
    if a.has("--json") {
        return Ok(json!(findings));
    }
    println!("{} organisation(s) contrôlée(s), {} compte(s) clos à somme non nulle.", orgs.len(), findings.len());
    for r in findings {
        println!(
            "{} · {} · {} · {} · somme {} · modèle {} · verrouillé le {}",
            r["organization"], r["userName"], r["leaveType"], r["year"], r["sum"], r["model"], r["lockedAt"]
        );
    }
    Ok(Value::Null)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn closeout_options() {
        for value in ["--dry-run --dry-run", "1999", "2101", "--org --dry-run", "--org", "2026 2027", "--fake"] {
            let args = value.split(' ').map(str::to_owned).collect::<Vec<_>>();
            assert!(Close::parse(&args).is_err());
        }
        let args = ["--org", "tenant", "2024", "--dry-run"].map(String::from);
        assert!(Close::parse(&args).is_ok_and(|c| c.year == Some(2024) && c.dry && c.org == Some("tenant")));
    }
}
