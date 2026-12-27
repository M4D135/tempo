//! Accès au planning et révisions datées. Les opérations d'écriture verrouillent
//! l'équipe puis les comptes dans l'ordre des identifiants.
use super::*;
use crate::{
    planning::PlanningCycleAssignment as Assignment,
    planning_settings::{TeamPlanningRevision as Revision, decode_settings},
};
use chrono::{NaiveDate, Utc};
use sqlx::{PgConnection, Row};

pub(super) fn domain(e: crate::DomainError) -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, e.code, e.message)
}
pub(super) fn missing() -> Problem {
    Problem::rule(StatusCode::NOT_FOUND, "team_not_found", "Équipe introuvable.")
}
pub(super) fn civil(s: &str) -> Result<NaiveDate> {
    crate::people::parse_iso_date(s)
        .ok_or_else(|| Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_date", "Date invalide."))
}
pub(super) fn today(zone: &str) -> Result<NaiveDate> {
    let tz = zone
        .parse::<chrono_tz::Tz>()
        .map_err(|_| Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_timezone", "Fuseau horaire inconnu."))?;
    Ok(Utc::now().with_timezone(&tz).date_naive())
}
pub(super) struct Team {
    pub id: String,
    pub name: String,
    pub manage: bool,
    pub view: bool,
    pub window: Option<(Option<NaiveDate>, Option<NaiveDate>)>,
}
impl Team {
    pub fn sees(&self, day: NaiveDate) -> bool {
        self.view && self.window.is_none_or(|(a, b)| a.is_none_or(|d| d <= day) && b.is_none_or(|d| d >= day))
    }
}
pub(super) async fn teams(tx: &mut PgConnection, u: &User, id: Option<&str>, allow_all: bool) -> Result<Vec<Team>> {
    let permissions = acl::effective(tx, u).await?;
    let manage_all = permissions.contains("team.manage");
    let view_all = allow_all && permissions.contains("calendar.view.all");
    let assigned = permissions.contains("coverage.rule.manage.assigned");
    let day = Utc::now().with_timezone(&u.zone).date_naive();
    let rows=sqlx::query(r#"SELECT t.id,t.name, (t."managerId" IS NOT DISTINCT FROM $2 OR e.id IS NOT NULL) AS assigned,
      p."primaryTeamId" IS NOT DISTINCT FROM t.id AS main, a.id IS NOT NULL AS secondary,
      a."startDate"::date AS starts,a."endDate"::date AS ends,
      EXISTS(SELECT FROM "TeamShift" s JOIN "TeamPlanningDraft" d ON d.id=s."draftId" AND d."organizationId"=t."organizationId" AND d."teamId"=t.id
        WHERE s."organizationId"=t."organizationId" AND s."teamId"=t.id AND s."userId"=$2 AND s.active AND d.status='PUBLISHED') AS own
      FROM "Team" t JOIN "User" p ON p."organizationId"=t."organizationId" AND p.id=$2
      LEFT JOIN "TeamRuleEditor" e ON e."teamId"=t.id AND e."userId"=$2 AND e.role IN ('OWNER','DEPUTY')
      LEFT JOIN "TeamMembership" a ON a."teamId"=t.id AND a."userId"=$2 AND (a."startDate" IS NULL OR a."startDate"::date<=($3::date + 61)) AND (a."endDate" IS NULL OR a."endDate"::date>=$3)
      WHERE t."organizationId"=$1 AND t.active AND ($4::text IS NULL OR t.id=$4) ORDER BY t.name,t.id"#)
      .bind(&u.org).bind(&u.id).bind(PgCivil(day)).bind(id).fetch_all(&mut *tx).await?;
    if id.is_some() && rows.is_empty() {
        return Err(missing());
    }
    let mut list = Vec::new();
    for r in rows {
        let manage = manage_all || assigned && r.try_get::<bool, _>("assigned")?;
        let primary = r.try_get::<bool, _>("main")?;
        let member = primary || r.try_get::<bool, _>("secondary")?;
        if !manage && !view_all && !member && !r.try_get::<bool, _>("own")? {
            continue;
        }
        let view = manage || view_all || (member && permissions.contains("calendar.view.team"));
        let window = if view && !manage && !view_all && !primary {
            Some((r.optional_civil("starts")?, r.optional_civil("ends")?))
        } else {
            None
        };
        list.push(Team { id: r.try_get("id")?, name: r.try_get("name")?, manage, view, window });
    }
    Ok(list)
}
pub(super) async fn require(tx: &mut PgConnection, u: &User, id: &str, manage: bool) -> Result<Team> {
    teams(tx, u, Some(id), true)
        .await?
        .pop()
        .filter(|t| !manage || t.manage)
        .ok_or_else(|| Problem::denied("Accès à ce planning refusé."))
}
pub(super) async fn lock(
    tx: &mut PgConnection,
    u: &User,
    id: &str,
    users: &[&str],
    feature: Option<&str>,
) -> Result<()> {
    featureadmin::lock_feature_configuration(tx, &u.org).await?;
    let mut ids = users.to_vec();
    ids.push(&u.id);
    ids.sort_unstable();
    ids.dedup();
    clocking::lock_team_operations(tx, &u.org, id, &ids).await?;
    sqlx::query(r#"SELECT id FROM "Team" WHERE id=$1 AND "organizationId"=$2 FOR NO KEY UPDATE"#)
        .bind(id)
        .bind(&u.org)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(missing)?;
    let locked =
        sqlx::query(r#"SELECT id FROM "User" WHERE "organizationId"=$1 AND id=ANY($2) ORDER BY id FOR NO KEY UPDATE"#)
            .bind(&u.org)
            .bind(&ids)
            .fetch_all(&mut *tx)
            .await?;
    if locked.len() != ids.len() {
        return Err(Problem::denied("Collaborateur absent de cet espace."));
    }
    require(tx, u, id, true).await?;
    if let Some(key) = feature
        && store::team_features(tx, &u.org, id).await?.enabled.get(key) != Some(&true)
    {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "feature_disabled",
            "Cette fonctionnalité est désactivée pour l’équipe.",
        ));
    }
    Ok(())
}
pub(super) async fn revisions(tx: &mut PgConnection, org: &str, id: &str) -> Result<Vec<Revision>> {
    let rows=sqlx::query_as::<_,(i32,String,Value)>(r#"SELECT version,"effectiveFrom",settings FROM "TeamPlanningConfig" WHERE "organizationId"=$1 AND "teamId"=$2 ORDER BY version"#)
        .bind(org).bind(id).fetch_all(tx).await?;
    rows.into_iter()
        .map(|(version, date, data)| {
            Ok(Revision { version, effective_from: civil(&date)?, settings: decode_settings(data).map_err(domain)? })
        })
        .collect()
}
pub(super) fn head(revs: &[Revision]) -> i32 {
    revs.last().map_or(0, |r| r.version)
}
pub(super) async fn people(tx: &mut PgConnection, org: &str, id: &str) -> Result<Vec<(String, String)>> {
    ordered_people(tx, org, id, false).await
}

pub(super) async fn group_members(tx: &mut PgConnection, org: &str, id: &str) -> Result<Vec<(String, String)>> {
    ordered_people(tx, org, id, true).await
}

async fn ordered_people(
    tx: &mut PgConnection,
    org: &str,
    id: &str,
    surname_first: bool,
) -> Result<Vec<(String, String)>> {
    Ok(sqlx::query_as(r#"SELECT u.id,coalesce(u."displayName",concat_ws(' ',u."firstName",u."lastName")) FROM "User" u WHERE u."organizationId"=$1 AND u.status='ACTIVE' AND u."deletedAt" IS NULL
      AND (u."primaryTeamId"=$2 OR EXISTS(SELECT FROM "TeamMembership" m WHERE m."teamId"=$2 AND m."userId"=u.id)) ORDER BY CASE WHEN $3 THEN u."lastName" END, u."firstName",u."lastName",u.id"#)
      .bind(org).bind(id).bind(surname_first).fetch_all(tx).await?)
}
#[derive(serde::Deserialize, serde::Serialize)]
pub(super) struct RowAssignment {
    pub id: String,
    pub version: i32,
    #[serde(flatten)]
    pub data: Assignment,
}
pub(super) async fn assignments(
    tx: &mut PgConnection,
    org: &str,
    id: &str,
    start: Option<NaiveDate>,
    end: Option<NaiveDate>,
) -> Result<Vec<RowAssignment>> {
    let rows=sqlx::query_scalar::<_,Value>(r#"SELECT to_jsonb(a) FROM "TeamCycleAssignment" a JOIN "User" p ON p.id=a."userId" AND p."organizationId"=a."organizationId" WHERE a."organizationId"=$1 AND a."teamId"=$2
     AND ($3::text IS NULL OR a."endDate" IS NULL OR a."endDate">=$3) AND ($4::text IS NULL OR a."startDate"<=$4) ORDER BY a.id"#)
     .bind(org).bind(id).bind(start.map(|d|d.to_string())).bind(end.map(|d|d.to_string())).fetch_all(tx).await?;
    rows.into_iter().map(|r| serde_json::from_value(r).map_err(|_| Problem::internal())).collect()
}
