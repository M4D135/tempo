//! Les droits exprimés en heures sont exclus des projections en jours.
//! Un plafond de report s'applique à son compte avant le cumul des types.
use super::*;
use crate::{ledger, period::Period};
use chrono::{DateTime, Datelike, Days, Utc};
use maud::{Markup, html};
use sqlx::{PgConnection, Row};
use std::collections::HashMap;
#[derive(Default)]
struct Totals {
    available: f64,
    accrual: f64,
    lost: f64,
}
impl Totals {
    fn add(&mut self, available: f64, rate: Option<f64>, months: i32, cap: Option<f64>) {
        let accrual = rate.unwrap_or_default().max(0.) * f64::from(months.max(0));
        self.available += available;
        self.accrual += accrual;
        self.lost += ledger::project(available, accrual, 0., cap.map(|q| q.max(0.))).lost_days;
    }
    fn scenario(&self, days: f64) -> ledger::Projection {
        let days = if days.is_finite() { days.max(0.) } else { 0. };
        ledger::Projection {
            projected_balance: self.available + self.accrual - days,
            lost_days: (self.lost - days).max(0.),
        }
    }
}
struct Person {
    id: String,
    name: String,
    managers: Vec<String>,
    inactive: bool,
    totals: Totals,
}
struct Report {
    end: String,
    people: Vec<Person>,
}
enum Scope<'a> {
    SelfOnly(&'a str),
    Manager(&'a str),
    Organization,
}
async fn load(tx: &mut PgConnection, org: &str, scope: Scope<'_>, now: DateTime<Utc>) -> Result<Report> {
    let (settings, tz) =
        sqlx::query_as::<_, (Value, String)>(r#"SELECT settings,timezone FROM "Organization" WHERE id=$1"#)
            .bind(org)
            .fetch_one(&mut *tx)
            .await?;
    let today = now.with_timezone(&tz.parse::<chrono_tz::Tz>().map_err(|_| Problem::internal())?).date_naive();
    let period = Period::parse(&settings);
    let (start, end) = period.bounds(period.year(today)).map_err(|_| Problem::internal())?;
    let months = (end.year() - today.year()) * 12 + end.month() as i32 - today.month() as i32;
    let config = &settings["inactivityProjectionMonths"];
    let horizon = config
        .as_f64()
        .or_else(|| config.as_str()?.parse().ok())
        .filter(|n| n.is_finite())
        .unwrap_or(3.)
        .clamp(1., 12.) as u64;
    let cutoff = today.checked_add_days(Days::new(horizon * 31)).ok_or_else(Problem::internal)?;
    let (owner, manager) = match scope {
        Scope::SelfOnly(id) => (Some(id), None),
        Scope::Manager(id) => (None, Some(id)),
        Scope::Organization => (None, None),
    };
    let members=sqlx::query_as::<_,(String,String,Option<String>,Vec<String>,bool)>(r#"
       WITH memberships AS (
        SELECT u.id AS person,t."managerId" AS manager,t.active FROM "User" u JOIN "Team" t ON t.id=u."primaryTeamId" AND t."organizationId"=$1 WHERE u."organizationId"=$1
        UNION ALL
        SELECT m."userId",t."managerId",t.active FROM "TeamMembership" m JOIN "Team" t ON t.id=m."teamId" AND t."organizationId"=$1
        WHERE (m."startDate" IS NULL OR m."startDate"::date<=$2) AND (m."endDate" IS NULL OR m."endDate"::date>=$2)
       ), managers AS (
        SELECT person,manager,active FROM memberships
        UNION ALL SELECT id,"managerId",true FROM "User" WHERE "organizationId"=$1
       ), by_user AS (
        SELECT m.person,array_agg(DISTINCT p.id) FILTER(WHERE m.active) AS recipients,bool_or(p.id=$4) AS managed
        FROM managers m JOIN "User" p ON p.id=m.manager AND p."organizationId"=$1 AND p.status='ACTIVE' AND p."deletedAt" IS NULL GROUP BY m.person
       )
       SELECT u.id,coalesce(u."displayName",u."firstName"||' '||u."lastName"),u."primaryTeamId",coalesce(g.recipients,'{}'),
          NOT EXISTS(SELECT FROM "LeaveRequest" r WHERE r."organizationId"=$1 AND r."userId"=u.id AND r.status IN ('APPROVED','PENDING','CANCELLATION_PENDING','SHORTEN_PENDING')
             AND r."startDate" BETWEEN $5 AND $6)
       FROM "User" u LEFT JOIN by_user g ON g.person=u.id
       WHERE u."organizationId"=$1 AND u.status='ACTIVE' AND u."deletedAt" IS NULL
          AND ($3::text IS NULL OR u.id=$3) AND ($4::text IS NULL OR g.managed)
       ORDER BY u."firstName",u."lastName",u.id"#)
       .bind(org).bind(PgCivil(today)).bind(owner).bind(manager).bind(today.to_string()).bind(cutoff.to_string()).fetch_all(&mut *tx).await?;
    let teams = members.iter().filter_map(|m| m.2.clone()).collect::<std::collections::BTreeSet<_>>();
    let states = store::features_by_team(tx, org, &teams.into_iter().collect::<Vec<_>>()).await?;
    let global = store::organization_features(tx, org).await?;
    let mut people = Vec::new();
    let mut index = HashMap::new();
    for (id, name, team, managers, inactive) in members {
        let flags = match team {
            Some(id) => states.get(&id),
            None => Some(&global),
        };
        if !flags.is_some_and(|s| s.enabled["balance_projection"]) {
            continue;
        }
        index.insert(id.clone(), people.len());
        people.push(Person { id, name, managers, inactive, totals: Totals::default() });
    }
    let end = end.to_string();
    if people.is_empty() {
        return Ok(Report { end, people });
    }
    let rows=sqlx::query_as::<_,(String,f64,Option<f64>,Option<f64>)>(r#"
        WITH policies AS (
          SELECT DISTINCT ON(p."leaveTypeId") p."leaveTypeId",p."accrualRate",p."carryoverLimit" FROM "LeavePolicy" p
          JOIN "LeaveType" l ON l.id=p."leaveTypeId" AND l."organizationId"=$1 WHERE p.active
            AND (p."validFrom" IS NULL OR p."validFrom"<=$4) AND (p."validTo" IS NULL OR p."validTo">=$4)
          ORDER BY p."leaveTypeId",p."validFrom" DESC NULLS LAST,p.id DESC
        )
        SELECT a."userId",coalesce(sum(x.quantity),0)::float8,p."accrualRate"::float8,p."carryoverLimit"::float8
        FROM "LeaveBalanceAccount" a JOIN "User" u ON u.id=a."userId" AND u."organizationId"=$1
        JOIN "LeaveType" t ON t.id=a."leaveTypeId" AND t."organizationId"=$1 AND t.active AND t."requiresBalance" AND t.unit='DAYS'
        LEFT JOIN policies p ON p."leaveTypeId"=t.id
        LEFT JOIN "LeaveBalanceTransaction" x ON x."accountId"=a.id AND x."effectiveDate"<=$4
        WHERE a."userId"=ANY($2) AND a."periodStart"=$3 GROUP BY a.id,a."userId",p."accrualRate",p."carryoverLimit" ORDER BY a.id"#)
        .bind(org).bind(index.keys().collect::<Vec<_>>()).bind(start.to_string()).bind(&end).fetch_all(tx).await?;
    for (id, available, rate, cap) in rows {
        if let Some(&i) = index.get(&id) {
            people[i].totals.add(available, rate, months, cap);
        }
    }
    Ok(Report { end, people })
}
fn days(n: f64) -> String {
    format!("{} j", n.to_string().replace('.', ","))
}
fn card(p: &Person, end: &str) -> Markup {
    let forecast = p.totals.scenario(0.);
    let balance = days(forecast.projected_balance);
    html! {
        div.forecast-heading{
            div{
                h2{"Projection fin de période"}
                strong title={(&balance)" au "(pages::date_fr(end))}{(&balance)}
                p{"au "(end)" · acquisitions futures : "(days(p.totals.accrual))}
            }
            @if forecast.lost_days>0.{span{(days(forecast.lost_days))" à perdre"}}
        }
        @if p.inactive{p{"Aucun congé prévu dans les prochains mois."}}
    }
}
pub(super) async fn personal(c: &Config, u: &User) -> Result<Option<(Markup, Markup)>> {
    let mut tx = c.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    let p = acl::effective(&mut tx, u).await?;
    let report = load(&mut tx, &u.org, Scope::SelfOnly(&u.id), Utc::now()).await?;
    tx.commit().await?;
    Ok(report.people.first().map(|person|(card(person,&report.end),html!{
        @if p.contains("projection.view.team"){a href="/projection-equipe"{(if p.contains("request.view.all"){"Voir les projections de l’organisation"}else{"Voir les projections de mes équipes"})}}
    })))
}
pub(super) async fn team(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = User::require(u)?;
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    let permissions = acl::effective(&mut tx, &u).await?;
    if !permissions.contains("projection.view.team") {
        return Err(Problem::denied("La consultation des projections de l’équipe nécessite une habilitation."));
    }
    let all = permissions.contains("request.view.all");
    let mut report =
        load(&mut tx, &u.org, if all { Scope::Organization } else { Scope::Manager(&u.id) }, Utc::now()).await?;
    // Charger les portraits en une fois, uniquement pour les membres visibles.
    // Les calculs individuels et les alertes ne sollicitent pas les images.
    let ids = report.people.iter().map(|p| p.id.as_str()).collect::<Vec<_>>();
    let faces = sqlx::query(
        r#"SELECT id, "firstName" AS name, "avatarColor" as color,
            CASE WHEN "avatarImage" IS NULL THEN 'EMOJI' ELSE 'IMAGE' END AS kind,
            "avatarEmoji" AS value, "avatarZoom","avatarOffsetX","avatarOffsetY"
            FROM "User" WHERE "organizationId"=$1 AND id=ANY($2)"#,
    )
    .bind(&u.org)
    .bind(&ids)
    .fetch_all(&mut *tx)
    .await?;
    let mut portraits = HashMap::new();
    for row in &faces {
        portraits.insert(row.try_get::<&str, _>("id")?, profile::menu_portrait(row)?);
    }
    tx.commit().await?;
    report.people.sort_by_key(|p| (p.totals.lost <= 0., !p.inactive));
    let title = if all { "Repères de repos de l’organisation" } else { "Repères de repos de mes équipes" };
    let end = pages::date_fr(&report.end);
    Ok(pages::layout(
        "Projection d’équipe",
        html! {
            h1{(title)}
            p{(if all{"Une vue globale pour anticiper les jours à utiliser et les périodes encore non planifiées."}
               else{"Une aide factuelle sur les équipes dont vous avez la responsabilité."})}
            @if report.people.is_empty(){
                section{h2{"Aucun collaborateur dans votre périmètre"}
                    p{(if all{"Les comptes actifs de l’organisation apparaîtront ici."}
                    else{"Les membres apparaîtront dès qu’une responsabilité d’équipe ou hiérarchique sera configurée."})}}
            }
            div.rest-forecasts{
                @for p in &report.people{
                    @let forecast = p.totals.scenario(0.);
                    @let lost = forecast.lost_days>0.;
                    @let balance = days(forecast.projected_balance);
                    @let risk = days(forecast.lost_days);
                    section{
                        @if let Some(face)=portraits.get(p.id.as_str()){(face)}
                        div{
                            div.forecast-heading{
                                h2{(&p.name)}
                                span.loss[lost].inactive[!lost && p.inactive]{
                                    (if lost{"Jours à utiliser"}else if p.inactive{"À planifier"}else{"Planification présente"})
                                }
                            }
                            dl{
                                div{dt{"Solde projeté"} dd title=(format!("{balance} au {end} · acquisitions futures {}", days(p.totals.accrual))){(&balance)}}
                                div{dt{"Risque de perte"} dd.loss[lost] title=[lost.then(||format!("{risk} à utiliser avant la clôture"))]{(risk)}}
                            }
                            p{"Projection jusqu’au "(&end)
                                (if p.inactive{" · aucun congé à venir dans l’horizon configuré."}else{" · au moins une absence est déjà planifiée."})}
                        }
                    }
                }
            }
        },
        true,
    ))
}
async fn alert(tx: &mut PgConnection, org: &str, now: DateTime<Utc>) -> Result<usize> {
    let report = load(tx, org, Scope::Organization, now).await?;
    let month = now.with_timezone(&chrono_tz::Europe::Paris).format("%Y-%m");
    let mut sent = 0;
    for person in report.people {
        let lost = person.totals.lost;
        if lost <= 0. && !person.inactive {
            continue;
        }
        let body = if lost > 0. {
            format!("{} risquent d’être perdus au {}.", days(lost), report.end)
        } else {
            "Aucun congé n’est prévu dans les prochains mois.".into()
        };
        let key = format!("{}:{}:{month}", person.id, report.end);
        let result = notify::notify(
            tx,
            org,
            notify::Notice {
                user_id: &person.id,
                kind: "projection_alert",
                title: "Projection de vos congés",
                body: Some(&body),
                url: Some("/mes-conges"),
                key: Some(&format!("projection:{key}")),
                ..Default::default()
            },
        )
        .await?;
        for manager in &person.managers {
            notify::notify(
                tx,
                org,
                notify::Notice {
                    user_id: manager,
                    kind: "projection_team_alert",
                    title: "Projection de l’équipe à surveiller",
                    body: Some("Un collaborateur présente un risque de jours perdus ou aucun congé à venir."),
                    url: Some("/projection-equipe"),
                    key: Some(&format!("projection:manager:{key}")),
                    ..Default::default()
                },
            )
            .await?;
        }
        if result == notify::NotifyResult::Created {
            notify::audit(
                tx,
                org,
                None,
                "projection.calculate",
                "user",
                &person.id,
                json!({"lostDays":lost,"isInactive":person.inactive,"periodEnd":report.end}),
            )
            .await?;
            sent += 1;
        }
    }
    Ok(sent)
}
pub(super) async fn alerts(c: &Config, now: DateTime<Utc>) -> Result<Value> {
    let orgs =
        sqlx::query_scalar::<_, String>(r#"SELECT id FROM "Organization" ORDER BY id"#).fetch_all(&c.pool).await?;
    let mut sent = 0;
    let mut failed = 0;
    for org in orgs {
        match store::serializable(&c.pool, &(org, now), |tx, (org, now)| Box::pin(alert(tx, org, *now))).await {
            Ok(n) => sent += n,
            Err(_) => failed += 1,
        }
    }
    Ok(json!({"sent":sent,"failed":failed}))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn each_expiry_applies_before_scenario() {
        let mut totals = Totals::default();
        totals.add(4., Some(1.5), 4, Some(3.));
        totals.add(20., Some(-1.), 4, None);
        totals.add(-1., None, 4, Some(12.));
        assert_eq!(totals.scenario(0.).projected_balance, 29.);
        assert_eq!(totals.scenario(f64::NAN).lost_days, 7.);
        assert_eq!(totals.scenario(2.5).lost_days, 4.5);
        assert_eq!(totals.scenario(8.).lost_days, 0.);
    }
}
