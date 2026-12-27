//! Recharges programmées. Les programmes sont créés en pause. L'activation
//! démarre à la date locale, sans crédit rétroactif implicite.
mod preview;
mod run;
mod views;
use super::{fields::Fields, *};
use crate::recharge::*;
use axum::Form;
use chrono::{NaiveDate, Utc};
use maud::{Markup, html};
pub(super) use run::current;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, PgPool};
use std::collections::BTreeSet;
pub(super) use views::page;
const PATH: &str = "/admin/recharges";
fn invalid(msg: &'static str) -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_program", msg)
}
fn problem(code: &'static str, msg: &'static str) -> Problem {
    Problem::rule(StatusCode::CONFLICT, code, msg)
}
fn stale() -> Problem {
    problem("preview_stale", "L’aperçu a changé. Vérifiez les bénéficiaires puis confirmez.")
}
fn date(s: &str) -> Result<NaiveDate> {
    s.parse::<NaiveDate>()
        .ok()
        .filter(|d| d.to_string() == s && (2000..=2100).contains(&chrono::Datelike::year(d)))
        .ok_or_else(|| invalid("Date de recharge invalide."))
}
fn opt(s: &str) -> Option<String> {
    (!s.is_empty()).then(|| s.into())
}
fn number(q: f64) -> Value {
    if q.fract() == 0. { json!(q as i64) } else { json!(q) }
}
fn uuid() -> String {
    Uuid::new_v4().simple().to_string()
}
async fn rights(tx: &mut PgConnection, org: &str, id: &str, interactive: bool) -> Result<()> {
    let permissions = acl::active_permissions(tx, org, id, interactive).await?;
    if permissions.is_some_and(|p| p.contains("accrual.manage") && p.contains("balance.allocate")) {
        return Ok(());
    }
    Err(Problem::rule(
        StatusCode::FORBIDDEN,
        "rights_revoked",
        "Les programmes de recharge exigent les droits d’acquisition et d’allocation de jours.",
    ))
}
async fn active_type(tx: &mut PgConnection, org: &str, id: &str) -> Result<()> {
    if !sqlx::query_scalar::<_, bool>(
        r#"SELECT EXISTS(SELECT FROM "LeaveType" WHERE "organizationId"=$1 AND id=$2 AND active)"#,
    )
    .bind(org)
    .bind(id)
    .fetch_one(tx)
    .await?
    {
        return Err(problem("inactive_leave_type", "Le type d’absence n’est plus actif dans votre organisation."));
    }
    Ok(())
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Draft {
    name: String,
    reason: Option<String>,
    leave_type_id: String,
    quantity: f64,
    scope: RechargeScope,
    team_id: Option<String>,
    user_ids: Option<Vec<String>>,
    #[serde(flatten)]
    spec: RechargeSpec,
}
impl Draft {
    fn parse(f: &Fields) -> Result<Self> {
        let scope = serde_json::from_value::<RechargeScope>(json!(f.get("scope")))
            .map_err(|_| invalid("Périmètre invalide."))?;
        let cadence = serde_json::from_value::<RechargeCadence>(json!(f.get("cadence")))
            .map_err(|_| invalid("Cadence invalide."))?;
        // Les champs masqués par la cadence restent présents dans le formulaire HTML.
        let spec = RechargeSpec {
            cadence,
            first_date: date(f.get("firstDate"))?,
            end_date: opt(f.get("endDate")).map(|s| date(&s)).transpose()?,
            day_of_month: (cadence != RechargeCadence::Once && !f.get("dayOfMonth").is_empty())
                .then(|| f.number("dayOfMonth", 1, 31))
                .transpose()?,
            month_of_year: (cadence == RechargeCadence::Yearly && !f.get("monthOfYear").is_empty())
                .then(|| f.number("monthOfYear", 1, 12))
                .transpose()?
                .map(|n| n as u32),
        };
        validate_spec(&spec).map_err(planstore::domain)?;
        let quantity = f
            .get("quantity")
            .replace(',', ".")
            .parse::<f64>()
            .ok()
            .filter(|n| (0.5..=365.).contains(n) && n % 0.5 == 0.)
            .ok_or_else(|| invalid("Indiquez de 0,5 à 365 jours, par pas de 0,5."))?;
        Ok(Self {
            name: f.text("name", 120, true)?.into(),
            reason: opt(f.text("reason", 500, false)?),
            leave_type_id: f.text("leaveTypeId", 191, true)?.into(),
            quantity,
            scope,
            spec,
            team_id: (scope == RechargeScope::Team).then(|| f.get("teamId").to_string()),
            user_ids: (scope == RechargeScope::Users).then(|| f.ids("userIds")),
        })
    }
    fn canonical(&self) -> Value {
        json!({"name":self.name,"reason":self.reason,"leaveTypeId":self.leave_type_id,"quantity":number(self.quantity),"scope":self.scope,
            "teamId":self.team_id,"userIds":self.user_ids,"cadence":self.spec.cadence,"firstDate":self.spec.first_date,"endDate":self.spec.end_date,
            "dayOfMonth":self.spec.day_of_month,"monthOfYear":self.spec.month_of_year})
    }
    async fn validate(&self, tx: &mut PgConnection, org: &str, create: bool) -> Result<()> {
        active_type(tx, org, &self.leave_type_id).await?;
        match self.scope {
            RechargeScope::AllActive => {}
            RechargeScope::Team => {
                if !sqlx::query_scalar::<_, bool>(
                    r#"SELECT EXISTS(SELECT FROM "Team" WHERE "organizationId"=$1 AND id=$2 AND active)"#,
                )
                .bind(org)
                .bind(&self.team_id)
                .fetch_one(tx)
                .await?
                {
                    return Err(invalid("Choisissez une équipe active."));
                }
            }
            RechargeScope::Users => {
                let ids = self.user_ids.as_deref().unwrap_or_default();
                if ids.is_empty() || ids.len() > 500 {
                    return Err(invalid("Sélectionnez de 1 à 500 personnes."));
                }
                let found=sqlx::query_scalar::<_,i64>(r#"SELECT count(*) FROM "User" WHERE "organizationId"=$1 AND id=ANY($2) AND (NOT $3 OR (status='ACTIVE' AND "deletedAt" IS NULL))"#)
                  .bind(org).bind(ids).bind(create).fetch_one(tx).await?;
                if found as usize != ids.len() {
                    return Err(invalid("Une personne est inactive ou hors de votre organisation."));
                }
            }
        }
        Ok(())
    }
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Program {
    id: String,
    organization_id: String,
    status: String,
    version: i32,
    activation_effective_date: Option<NaiveDate>,
    activated_by_id: Option<String>,
    created_by_id: Option<String>,
    #[serde(flatten)]
    draft: Draft,
}
impl Program {
    async fn load(tx: &mut PgConnection, org: &str, id: &str) -> Result<Self> {
        let data = sqlx::query_scalar::<_, Value>(
            r#"SELECT to_jsonb(p) FROM "RechargeProgram" p WHERE "organizationId"=$1 AND id=$2 FOR UPDATE"#,
        )
        .bind(org)
        .bind(id)
        .fetch_optional(tx)
        .await?
        .ok_or_else(|| invalid("Programme introuvable."))?;
        serde_json::from_value(data).map_err(|_| Problem::internal())
    }
    async fn authorize(&self, tx: &mut PgConnection) -> Result<()> {
        rights(
            tx,
            &self.organization_id,
            self.activated_by_id.as_deref().or(self.created_by_id.as_deref()).unwrap_or_default(),
            false,
        )
        .await
    }
}
async fn store_program(tx: &mut PgConnection, u: &User, old: Option<&Program>, d: &Draft) -> Result<()> {
    let id = old.map(|p| p.id.clone()).unwrap_or_else(uuid);
    let sql = if old.is_none() {
        r#"INSERT INTO "RechargeProgram"(id,"organizationId",name,reason,"leaveTypeId",quantity,scope,"teamId","userIds",cadence,"firstDate","endDate","dayOfMonth","monthOfYear","createdById","updatedAt")
         VALUES($1,$2,$3,$4,$5,$6::float8::numeric,$7,$8,$9,$10,$11,$12,$13,$14,$15,now())"#
    } else {
        r#"UPDATE "RechargeProgram" SET name=$3,reason=$4,"leaveTypeId"=$5,quantity=$6::float8::numeric,scope=$7,"teamId"=$8,"userIds"=$9,cadence=$10,
         "firstDate"=$11,"endDate"=$12,"dayOfMonth"=$13,"monthOfYear"=$14,version=version+1,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2"#
    };
    let mut q = sqlx::query(sql)
        .bind(&id)
        .bind(&u.org)
        .bind(&d.name)
        .bind(&d.reason)
        .bind(&d.leave_type_id)
        .bind(d.quantity)
        .bind(json!(d.scope).as_str().unwrap_or_default().to_owned())
        .bind(&d.team_id)
        .bind(d.user_ids.as_ref().map(|ids| json!(ids)))
        .bind(json!(d.spec.cadence).as_str().unwrap_or_default().to_owned())
        .bind(d.spec.first_date.to_string())
        .bind(d.spec.end_date.map(|v| v.to_string()))
        .bind(d.spec.day_of_month)
        .bind(d.spec.month_of_year.map(|v| v as i32));
    if old.is_none() {
        q = q.bind(&u.id)
    }
    q.execute(&mut *tx).await?;
    notify::audit(tx,&u.org,Some(&u.id),if old.is_some(){"recharge.update"}else{"recharge.create"},"recharge_program",&id,
        json!({"name":d.name,"quantity":d.quantity,"leaveTypeId":d.leave_type_id,"cadence":d.spec.cadence,"scope":d.scope,"version":old.map_or(1,|p|p.version+1)})).await
}
async fn set_active(
    tx: &mut PgConnection,
    u: &User,
    p: &Program,
    on: bool,
    today: NaiveDate,
    reason: Option<String>,
) -> Result<()> {
    if (p.status == "ACTIVE") == on {
        return Ok(());
    }
    sqlx::query(r#"UPDATE "RechargeProgram" SET status=CASE WHEN $3 THEN 'ACTIVE' ELSE 'PAUSED' END::"RechargeProgramStatus",
       "activationEffectiveDate"=CASE WHEN $3 THEN $4 ELSE "activationEffectiveDate" END,"activatedAt"=CASE WHEN $3 THEN now() ELSE "activatedAt" END,
       "activatedById"=CASE WHEN $3 THEN $5 ELSE "activatedById" END,reason=coalesce($6,reason),"updatedAt"=now() WHERE "organizationId"=$1 AND id=$2"#)
       .bind(&u.org).bind(&p.id).bind(on).bind(today.to_string()).bind(&u.id).bind(&reason).execute(&mut *tx).await?;
    notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        if on { "recharge.activate" } else { "recharge.pause" },
        "recharge_program",
        &p.id,
        json!({"reason":reason,"activationEffectiveDate":if on{Some(today)}else{p.activation_effective_date}}),
    )
    .await
}
async fn apply(tx: &mut PgConnection, u: &User, f: &Fields) -> Result<Option<Markup>> {
    rights(tx, &u.org, &u.id, true).await?;
    let (_, tz) = calculation::org_period(tx, &u.org).await?;
    let today = planstore::today(&tz)?;
    let kind = match f.get("action") {
        "create" => "create",
        "edit" => "edit",
        "activation" => "activation",
        "pause" => "pause",
        "catchup" => "catchup",
        _ => return Err(invalid("Opération inconnue.")),
    };
    let old = if kind == "create" { None } else { Some(Program::load(tx, &u.org, f.text("id", 191, true)?).await?) };
    let reason = opt(f.text("reason", 500, false)?);
    let mut draft = old.as_ref().map(|p| p.draft.clone());
    if let Some(p) = &old {
        match kind {
            "pause" => {
                set_active(tx, u, p, false, today, reason).await?;
                return Ok(None);
            }
            "activation" if p.status == "ACTIVE" => return Ok(None),
            "catchup" => {
                let day = date(f.get("occurrenceDate"))?;
                let plan = run::catchup(tx, u, p, day, today).await?;
                return Ok(Some(views::catchup(p, day, &plan)));
            }
            _ => {}
        }
    }
    if kind != "activation" {
        draft = Some(Draft::parse(f)?)
    }
    let d = draft.as_ref().ok_or_else(Problem::internal)?;
    let check = preview::preview(tx, u, d, old.as_ref(), today, kind).await?;
    if !f.enabled("confirm") {
        return Ok(Some(views::preview(kind, old.as_ref(), d, &check, reason.as_deref())));
    }
    if check.hash != f.get("previewHash") {
        return Err(stale());
    }
    if !check.locked.is_empty() {
        return Err(problem("calendar_locked", "Le calendrier est verrouillé après la première exécution."));
    }
    if kind == "activation" {
        if check.blocked.is_some() {
            return Err(invalid("Ce programme n’a pas d’échéance future."));
        }
        set_active(tx, u, old.as_ref().ok_or_else(Problem::internal)?, true, today, reason).await?;
    } else {
        store_program(tx, u, old.as_ref(), d).await?;
    }
    Ok(None)
}
pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    let pool = &app.config.pool;
    let content = if f.get("action") == "catchup" && f.enabled("confirm") {
        let request = run::Request {
            org: u.org.clone(),
            id: f.text("id", 191, true)?.into(),
            day: date(f.get("occurrenceDate"))?,
            today: Utc::now().with_timezone(&u.zone).date_naive(),
            manual: Some((u, f.text("previewHash", 64, true)?.into(), opt(f.text("reason", 500, false)?))),
        };
        let result = run::execute(pool, request).await?;
        Some(
            html! {h1{"Rattrapage"}p{(result.added)" crédit(s), "(result.skipped)" ignoré(s), "(result.failed)" échec(s)."}},
        )
    } else {
        store::serializable(pool, &(u, f), |tx, (u, f)| Box::pin(apply(tx, u, f))).await?
    };
    Ok(match content {
        Some(content) => pages::layout("Recharge", html! {(content)a href=(PATH){"Retour aux programmes"}}, true),
        None => axum::response::Redirect::to(PATH).into_response(),
    })
}
