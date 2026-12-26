//! L'administration des équipes garde une trace séparée des responsables,
//! des référents de continuité et des rattachements des collaborateurs.
use super::{fields::Fields, *};
use crate::membership::{MembershipPeriodInput, TeamMembershipKind as Kind, normalize_team_membership_period};
use axum::{Form, extract::Path, response::Redirect};
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use sqlx::{PgConnection, Row};
pub(super) mod continuity;
mod views;
pub(super) use views::{avatar, index, members};
const BASE: &str = "/admin/equipes";
fn invalid(msg: &'static str) -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_team", msg)
}
async fn require(tx: &mut PgConnection, u: &User) -> Result<()> {
    if !acl::effective(tx, u).await?.contains("team.manage") {
        return Err(Problem::denied("La gestion des équipes est réservée aux responsables autorisés."));
    }
    Ok(())
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Editor {
    user_id: String,
    role: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Team {
    id: String,
    name: String,
    description: Option<String>,
    manager_id: Option<String>,
    manager: Option<String>,
    color: String,
    minimum_available: i32,
    coverage_threshold_type: String,
    minimum_available_percent: i32,
    coverage_mode: String,
    active: bool,
    editors: Vec<Editor>,
    count: i64,
    avatar_kind: String,
    avatar_value: Option<String>,
}
async fn load(tx: &mut PgConnection, u: &User, id: Option<&str>) -> Result<Vec<Team>> {
    let today = chrono::Utc::now().with_timezone(&u.zone).date_naive();
    let rows=sqlx::query_scalar::<_,Value>(r#"SELECT to_jsonb(t)||jsonb_build_object('managerId',p.id,'manager',CASE WHEN p.id IS NOT NULL THEN coalesce(p."displayName",concat_ws(' ',p."firstName",p."lastName")) END,
       'editors',coalesce((SELECT jsonb_agg(jsonb_build_object('userId',e."userId",'role',e.role) ORDER BY e.role,e."userId") FROM "TeamRuleEditor" e
           JOIN "User" y ON y.id=e."userId" AND y."organizationId"=t."organizationId" WHERE e."teamId"=t.id),'[]'),
       'count',(SELECT count(*) FROM "User" m WHERE m."organizationId"=t."organizationId" AND m.status='ACTIVE' AND m."deletedAt" IS NULL AND (m."primaryTeamId"=t.id OR
        EXISTS(SELECT FROM "TeamMembership" a WHERE a."userId"=m.id AND a."teamId"=t.id AND (a."startDate" IS NULL OR a."startDate"::date<=$3) AND (a."endDate" IS NULL OR a."endDate"::date>=$3)))))
       FROM "Team" t LEFT JOIN "User" p ON p.id=t."managerId" AND p."organizationId"=t."organizationId"
       WHERE t."organizationId"=$1 AND ($2::text IS NULL OR t.id=$2) ORDER BY t.name,t.id"#)
       .bind(&u.org).bind(id).bind(PgCivil(today)).fetch_all(tx).await?;
    rows.into_iter().map(|r| serde_json::from_value(r).map_err(|_| Problem::internal())).collect()
}
/// Le choix d'un responsable dépend de son grade et de ses rôles applicatifs.
/// Un droit supplémentaire nominatif ne suffit pas pour l'affecter.
async fn candidates(tx: &mut PgConnection, org: &str) -> Result<Vec<(String, String, bool)>> {
    Ok(sqlx::query_as(r#"WITH roles AS (
       SELECT a."userId",r.permissions,r.kind,r.level,max(r.level) FILTER(WHERE r.kind='GRADE') OVER(PARTITION BY a."userId") AS grade
       FROM "UserAclRole" a JOIN "AclRole" r ON r.id=a."roleId" AND r."organizationId"=$1
       JOIN "User" p ON p.id=a."userId" AND p."organizationId"=$1)
       SELECT u.id,coalesce(u."displayName",concat_ws(' ',u."firstName",u."lastName")),
         CASE WHEN NOT EXISTS(SELECT FROM "AclRole" WHERE "organizationId"=$1) THEN u.role='MANAGER'
         ELSE EXISTS(SELECT FROM roles r WHERE r."userId"=u.id AND (r.kind='APP' OR r.kind='GRADE' AND r.level=r.grade) AND r.permissions @> '["request.approve.team"]') END
       FROM "User" u WHERE u."organizationId"=$1 AND u.status='ACTIVE' AND u."deletedAt" IS NULL ORDER BY u."firstName",u."lastName",u.id"#)
        .bind(org).fetch_all(tx).await?)
}
fn rule(f: &Fields) -> Result<(i32, i32, &str, &str)> {
    let n = f.number("minimumAvailable", 0, 500)?;
    let pct = f.number("minimumAvailablePercent", 0, 100)?;
    let threshold = f.get("coverageThresholdType");
    let mode = f.get("coverageMode");

    if !matches!(threshold, "ABSOLUTE" | "PERCENT") || !matches!(mode, "OFF" | "WARN" | "BLOCK") {
        return Err(invalid("Vérifiez les seuils et le mode de couverture."));
    }
    Ok((n, pct, threshold, mode))
}
async fn upsert(tx: &mut PgConnection, u: &User, f: &Fields) -> Result<Response> {
    require(tx, u).await?;
    let key = f.text("teamId", 128, false)?;
    let name = f.text("name", 80, true)?;
    let description = f.text("description", 400, false)?;
    let manager = f.text("managerId", 128, false)?;
    let owner = f.text("continuityOwnerId", 128, false)?;
    let deputy = f.text("continuityDeputyId", 128, false)?;
    if !owner.is_empty() && owner == deputy {
        return Err(invalid("Le référent et le suppléant doivent être deux personnes différentes."));
    }
    let color = f.text("color", 7, true)?;
    if color.len() != 7 || !color.starts_with('#') || !color[1..].bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(invalid("Couleur invalide."));
    }
    let (n, pct, threshold, mode) = rule(f)?;
    let active = f.enabled("active");
    let id = if key.is_empty() { Uuid::new_v4().simple().to_string() } else { key.to_owned() };
    let selected = [manager, owner, deputy].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>();
    clocking::lock_team_operations(tx, &u.org, &id, &selected).await?;
    let old =
        if key.is_empty() { None } else { Some(load(tx, u, Some(&id)).await?.pop().ok_or_else(planstore::missing)?) };
    let people = candidates(tx, &u.org).await?;
    if !manager.is_empty() && !people.iter().any(|(p, _, eligible)| manager == p && *eligible) {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_team_manager",
            "Le grade du responsable doit autoriser la gestion d’une équipe.",
        ));
    }
    let mut editors = vec![];
    for (p, role) in [(owner, "OWNER"), (deputy, "DEPUTY")] {
        if p.is_empty() {
            continue;
        }
        if !people.iter().any(|(id, _, _)| p == id) {
            return Err(invalid(
                "Le référent et le suppléant doivent disposer de comptes actifs de votre organisation.",
            ));
        }
        editors.push(Editor { user_id: p.to_owned(), role: role.to_owned() });
    }
    let raw = if old.is_some() {
        r#"UPDATE "Team" SET name=$3,description=NULLIF($4,''),"managerId"=NULLIF($5,''),color=$6,"minimumAvailable"=$7,"coverageThresholdType"=$8::text::"CoverageThresholdType","minimumAvailablePercent"=$9,"coverageMode"=$10::text::"RuleMode",active=$11
            WHERE id=$1 AND "organizationId"=$2"#
    } else {
        r#"INSERT INTO "Team"(id,"organizationId",name,description,"managerId",color,"minimumAvailable","coverageThresholdType","minimumAvailablePercent","coverageMode",active,"avatarValue")
          VALUES ($1,$2,$3,NULLIF($4,''),NULLIF($5,''),$6,$7,$8::text::"CoverageThresholdType",$9,$10::text::"RuleMode",$11,$12)"#
    };
    let mut q = sqlx::query(raw)
        .bind(&id)
        .bind(&u.org)
        .bind(name)
        .bind(description)
        .bind(manager)
        .bind(color)
        .bind(n)
        .bind(threshold)
        .bind(pct)
        .bind(mode)
        .bind(active);
    if old.is_none() {
        q = q.bind(pictures::random_emoji(tx, &u.org, &id).await?)
    }
    if q.execute(&mut *tx).await?.rows_affected() != 1 {
        return Err(planstore::missing());
    }
    if old.is_none() {
        sqlx::query(
            r#"INSERT INTO "DailyMessageConfig"(id,"organizationId","teamId","updatedAt") VALUES($1,$2,$3,now())"#,
        )
        .bind(Uuid::new_v4().simple().to_string())
        .bind(&u.org)
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query(
        r#"DELETE FROM "TeamRuleEditor" e USING "Team" t WHERE e."teamId"=t.id AND t.id=$1 AND t."organizationId"=$2"#,
    )
    .bind(&id)
    .bind(&u.org)
    .execute(&mut *tx)
    .await?;
    for e in &editors {
        sqlx::query(r#"INSERT INTO "TeamRuleEditor"(id,"teamId","userId",role) VALUES($1,$2,$3,$4::text::"TeamRuleEditorRole")"#).bind(Uuid::new_v4().simple().to_string()).bind(&id).bind(&e.user_id).bind(&e.role).execute(&mut *tx).await?;
    }
    notify::audit(tx,&u.org,Some(&u.id),if old.is_none(){"team.create"}else{"team.update"},"team",&id,
        json!({"name":name,"manager":{"before":old.as_ref().and_then(|t|t.manager_id.as_deref()),"after":(!manager.is_empty()).then_some(manager)},
        "continuityEditors":{"before":old.as_ref().map_or(&[][..],|t|t.editors.as_slice()),"after":editors}})).await?;
    Ok(Redirect::to(BASE).into_response())
}
pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    store::serializable(&app.config.pool, &(u, f), |tx, (u, f)| Box::pin(upsert(tx, u, f))).await
}
async fn assign(tx: &mut PgConnection, u: &User, team: &str, f: &Fields) -> Result<Response> {
    require(tx, u).await?;
    let person = f.text("userId", 128, true)?;
    let kind: Kind =
        serde_json::from_value(json!(f.get("kind"))).map_err(|_| invalid("Choisissez le rattachement."))?;
    let opt = |k| (!f.get(k).is_empty()).then(|| f.get(k).to_owned());
    let period = normalize_team_membership_period(MembershipPeriodInput {
        start_date: opt("startDate"),
        end_date: opt("endDate"),
    })
    .map_err(planstore::domain)?;
    clocking::lock_team_operations(tx, &u.org, team, &[person]).await?;
    let row=sqlx::query(r#"SELECT p."primaryTeamId" IS NOT DISTINCT FROM t.id AS main,m.id,m."startDate"::date AS a,m."endDate"::date AS b
        FROM "User" p JOIN "Team" t ON t.id=$1 AND t."organizationId"=p."organizationId"
        LEFT JOIN "TeamMembership" m ON m."teamId"=t.id AND m."userId"=p.id
        WHERE p.id=$2 AND p."organizationId"=$3 FOR NO KEY UPDATE OF p"#)
        .bind(team).bind(person).bind(&u.org).fetch_optional(&mut *tx).await?.ok_or_else(planstore::missing)?;
    let main = row.try_get::<bool, _>("main")?;
    let before = if main {
        Kind::Primary
    } else if row.try_get::<Option<&str>, _>("id")?.is_some() {
        Kind::Secondary
    } else {
        Kind::None
    };
    let stamp = |k: Kind, start: Option<NaiveDate>, end: Option<NaiveDate>| json!({"kind":k,"startDate":start.filter(|_|k==Kind::Secondary),"endDate":end.filter(|_|k==Kind::Secondary)});
    if main || kind == Kind::Primary {
        sqlx::query(r#"UPDATE "User" SET "primaryTeamId"=$3,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2"#)
            .bind(person)
            .bind(&u.org)
            .bind((kind == Kind::Primary).then_some(team))
            .execute(&mut *tx)
            .await?;
    }
    if kind == Kind::Secondary {
        sqlx::query(r#"INSERT INTO "TeamMembership"(id,"teamId","userId","startDate","endDate") VALUES($1,$2,$3,$4::date,$5::date)
          ON CONFLICT ("teamId","userId") DO UPDATE SET "startDate"=EXCLUDED."startDate","endDate"=EXCLUDED."endDate""#).bind(Uuid::new_v4().simple().to_string()).bind(team).bind(person).bind(period.start_date.map(PgCivil)).bind(period.end_date.map(PgCivil)).execute(&mut *tx).await?;
    } else {
        sqlx::query(r#"DELETE FROM "TeamMembership" WHERE "teamId"=$1 AND "userId"=$2"#)
            .bind(team)
            .bind(person)
            .execute(&mut *tx)
            .await?;
    }
    notify::audit(tx,&u.org,Some(&u.id),"team.membership.update","user",person,
         json!({"teamId":team,"before":stamp(before,row.optional_civil("a")?,row.optional_civil("b")?),"after":stamp(kind,period.start_date,period.end_date)})).await?;
    Ok(Redirect::to(&format!("{BASE}/{team}")).into_response())
}
pub(super) async fn membership(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(team): Path<String>,
    Form(f): Form<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    store::serializable(&app.config.pool, &(u, f, team), |tx, (u, f, team)| Box::pin(assign(tx, u, team, f))).await
}
