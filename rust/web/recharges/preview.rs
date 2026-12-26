use super::*;
pub(super) struct Target {
    pub id: String,
    pub name: String,
    pub reason: Option<&'static str>,
}
pub(super) struct Set {
    pub year: i32,
    pub closeout: Option<String>,
    pub recipients: Vec<Target>,
    pub inactive: Vec<(String, String)>,
}
pub(super) async fn closeout(tx: &mut PgConnection, org: &str, year: i32) -> Result<Option<String>> {
    Ok(sqlx::query_scalar(r#"SELECT status::text FROM "CloseoutRun" WHERE "organizationId"=$1 AND year=$2"#)
        .bind(org)
        .bind(year)
        .fetch_optional(tx)
        .await?)
}
pub(super) async fn resolve(tx: &mut PgConnection, org: &str, d: &Draft, day: NaiveDate) -> Result<Set> {
    let (period, _) = calculation::org_period(tx, org).await?;
    let year = period.year(day);
    let (start, _) = period.bounds(year).map_err(planstore::domain)?;
    let closeout = closeout(tx, org, year).await?;
    let users = d.user_ids.as_deref().unwrap_or_default();
    let rows=sqlx::query_as::<_,(String,String,bool,bool,bool)>(r#"SELECT u.id,coalesce(u."displayName",trim(concat_ws(' ',u."firstName",u."lastName"))),
          u.status='ACTIVE' AND u."deletedAt" IS NULL,coalesce(a.frozen,false),coalesce(a.locked,false)
       FROM "User" u LEFT JOIN "LeaveBalanceAccount" a ON a."userId"=u.id AND a."leaveTypeId"=$2 AND a."periodStart"=$3
       WHERE u."organizationId"=$1 AND ($4='ALL_ACTIVE' OR ($4='USERS' AND u.id=ANY($5)) OR ($4='TEAM' AND EXISTS(
         SELECT FROM "Team" t WHERE t.id=$6 AND t."organizationId"=$1 AND (t.id=u."primaryTeamId" OR EXISTS(
         SELECT FROM "TeamMembership" m WHERE m."teamId"=t.id AND m."userId"=u.id AND (m."startDate" IS NULL OR m."startDate"::date<=$7)
         AND (m."endDate" IS NULL OR m."endDate"::date>=$7)))))) ORDER BY u.id"#)
         .bind(org).bind(&d.leave_type_id).bind(start.to_string()).bind(json!(d.scope).as_str()).bind(users).bind(&d.team_id).bind(PgCivil(day)).fetch_all(tx).await?;
    let mut recipients = vec![];
    let mut inactive = vec![];
    for (id, name, active, frozen, locked) in rows {
        if !active {
            if d.scope == RechargeScope::Users {
                inactive.push((id, name))
            }
            continue;
        }
        let reason = match closeout.as_deref() {
            Some("PENDING") => None,
            _ if frozen => Some("compte gelé"),
            _ if locked => Some("compte verrouillé"),
            Some("COMPLETED") => Some("exercice clôturé"),
            _ => None,
        };
        recipients.push(Target { id, name, reason });
    }
    Ok(Set { year, closeout, recipients, inactive })
}
pub(super) struct Check<'a> {
    pub kind: &'static str,
    pub user: &'a User,
    pub today: NaiveDate,
    pub program: Option<(&'a str, i32)>,
    pub draft: Option<&'a Draft>,
    pub occurrence: Option<NaiveDate>,
}
impl Check<'_> {
    pub fn hash(&self, snapshot: Value) -> String {
        let mut v = json!({"version":1,"kind":self.kind,"actorId":self.user.id,"organizationId":self.user.org,"effectiveDate":self.today,
            "programId":self.program.map(|p|p.0),"programVersion":self.program.map(|p|p.1),"occurrenceDate":self.occurrence,
            "draft":self.draft.map(Draft::canonical),"snapshot":snapshot});
        v.sort_all_objects();
        format!("{:x}", Sha256::digest(v.to_string()))
    }
}
pub(super) struct Preview {
    pub hash: String,
    pub set: Set,
    pub next: Option<NaiveDate>,
    pub past: Vec<NaiveDate>,
    pub past_count: usize,
    pub dates: Vec<NaiveDate>,
    pub warning: bool,
    pub locked: Vec<&'static str>,
    pub blocked: Option<String>,
}
pub(super) async fn preview(
    tx: &mut PgConnection,
    u: &User,
    d: &Draft,
    old: Option<&Program>,
    today: NaiveDate,
    kind: &'static str,
) -> Result<Preview> {
    d.validate(tx, &u.org, old.is_none()).await?;
    let spec = &d.spec;
    let next = next_occurrence(spec, today, None).map_err(planstore::domain)?;
    let mut dates = occurrences_between(spec, today, today + chrono::Days::new(400)).map_err(planstore::domain)?;
    dates.truncate(36);
    let mut past =
        occurrences_between(spec, spec.first_date, today - chrono::Days::new(1)).map_err(planstore::domain)?;
    let past_count = past.len();
    past.drain(..past_count.saturating_sub(6));
    let block = if is_past_once(spec, today) {
        json!({"code":"once_past","message":"Cette recharge ponctuelle est déjà passée : elle ne sera pas créditée. Créez un nouveau programme avec une date à venir."})
    } else if next.is_none() {
        json!({"code":"no_future_occurrence","message":"Aucune occurrence à venir dans les bornes de ce programme. Vérifiez la date de fin ou créez un nouveau programme."})
    } else {
        Value::Null
    };
    let set = resolve(tx, &u.org, d, next.unwrap_or(spec.first_date)).await?;
    let warning=sqlx::query_scalar::<_,bool>(r#"SELECT EXISTS(SELECT FROM "LeavePolicy" p JOIN "LeaveType" t ON t.id=p."leaveTypeId" AND t."organizationId"=$1 WHERE p.active AND p."accrualRate" IS NOT NULL AND t.id=$2)"#)
        .bind(&u.org).bind(&d.leave_type_id).fetch_one(&mut *tx).await?;
    let mut snapshot = json!({"occurrences":dates,"firstOccurrence":next,"pastOccurrences":past,"pastOccurrenceCount":past_count,
        "activationBlocked":block,"closeoutStatus":set.closeout,"monthlyAccrualWarning":warning,
        "beneficiaries":set.recipients.iter().map(|t|json!({"id":t.id,"credit":t.reason.is_none(),"reason":t.reason})).collect::<Vec<_>>(),
        "inactiveDraftUsers":set.inactive.iter().map(|t|&t.0).collect::<Vec<_>>()});
    let mut locked = vec![];
    if let Some(p) = old
        && kind == "edit"
    {
        let n = sqlx::query_scalar::<_, i64>(
            r#"SELECT count(*) FROM "RechargeRun" WHERE "organizationId"=$1 AND "programId"=$2"#,
        )
        .bind(&u.org)
        .bind(&p.id)
        .fetch_one(&mut *tx)
        .await?;
        if n > 0 {
            locked = calendar_changes(&p.draft.spec, spec);
        }
        snapshot["runCount"] = json!(n);
        snapshot["currentVersion"] = json!(p.version);
    }
    let hash = Check {
        kind,
        user: u,
        today,
        program: old.map(|p| (p.id.as_str(), p.version)),
        draft: (kind != "activation").then_some(d),
        occurrence: None,
    }
    .hash(snapshot);
    Ok(Preview {
        hash,
        set,
        next,
        past,
        past_count,
        dates,
        warning,
        locked,
        blocked: block["message"].as_str().map(String::from),
    })
}
