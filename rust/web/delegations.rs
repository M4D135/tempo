//! La période inclut les deux dates civiles dans le fuseau du délégant.
use super::*;
use crate::{people::parse_iso_date, shift_time::resolve_civil_time};
use axum::{Form, response::Redirect};
use chrono::{DateTime, NaiveDate, NaiveDateTime};
use maud::{Markup, html};
use serde::Deserialize;
use sqlx::PgConnection;
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Edit {
    action: String,
    id: String,
    delegate_id: String,
    start_date: String,
    end_date: String,
}
const INVALID: &str = "Choisissez un autre collègue et une période dont la fin suit le début.";
fn invalid(msg: &str) -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_delegation", msg)
}

pub(super) async fn panel(tx: &mut PgConnection, u: &User, f: &Edit, error: &str) -> Result<Markup> {
    let allowed = acl::effective(tx, u).await?.contains("delegation.manage.self");
    let people = if allowed {
        sqlx::query_as::<_,(String,String)>(r#"SELECT id,COALESCE("displayName",concat_ws(' ',"firstName","lastName")) FROM "User" WHERE "organizationId"=$1 AND id<>$2 AND status='ACTIVE' AND "deletedAt" IS NULL ORDER BY "firstName","lastName",id"#)
            .bind(&u.org).bind(&u.id).fetch_all(&mut *tx).await?
    } else {
        Vec::new()
    };
    let history=sqlx::query_as::<_,(String,String,PgCivil<NaiveDateTime>,PgCivil<NaiveDateTime>,bool)>(r#"SELECT d.id,COALESCE(v."displayName",concat_ws(' ',v."firstName",v."lastName")),d."startsAt",d."endsAt",d.active
        FROM "Delegation" d JOIN "User" v ON v.id=d."delegateId" AND v."organizationId"=$1 JOIN "User" a ON a.id=d."delegatorId" AND a."organizationId"=$1 WHERE d."delegatorId"=$2 ORDER BY d."startsAt" DESC,d.id"#)
        .bind(&u.org).bind(&u.id).fetch_all(&mut *tx).await?;
    if !allowed && history.is_empty() {
        return Ok(html! {});
    }
    let date = |t: NaiveDateTime| t.and_utc().with_timezone(&u.zone).format("%d/%m/%Y").to_string();
    Ok(html! {section id="profil-delegations"{
        h2{"Délégations de pré-validation"}
        @if !error.is_empty(){p role="alert"{(error)}}
        @if allowed {
            p{"Votre collègue pourra pré-valider en votre nom. Vous gardez la possibilité de répondre."}
            form action="/profil/delegations" method="post"{
                label{"Collègue" select name="delegateId" required {
                    option value=""{"Choisir un collègue"}
                    @for (id,name) in people {option value=(&id) selected[id==f.delegate_id]{(name)}}
                }}
                label{"Du" input type="date" name="startDate" value=(&f.start_date) required;}
                label{"Au inclus" input type="date" name="endDate" value=(&f.end_date) required;}
                button name="action" value="create"{"Déléguer"}
            }
        }
        @for (id,name,start,end,active) in history{
            article{
                p{strong{(name)}" · du "(date(start.0))" au "(date(end.0))}
                @if active {
                    form method="post" action="/profil/delegations"{
                        input type="hidden" name="id" value=(id);
                        button.secondary name="action" value="disable"{"Désactiver"}
                    }
                }@else{span{"Désactivée"}}
            }
        }
    }})
}

fn bound(day: NaiveDate, zone: &str, offset: i64) -> Result<NaiveDateTime> {
    let t = resolve_civil_time(day, 0, zone).map_err(|_| invalid(INVALID))?;
    DateTime::from_timestamp_millis(t.instant + offset).map(|d| d.naive_utc()).ok_or_else(|| invalid(INVALID))
}

async fn apply(tx: &mut PgConnection, u: &User, f: &Edit) -> Result<()> {
    let rights = acl::effective(tx, u).await?;
    let (action, id) = match f.action.as_str() {
        "disable" => {
            let changed=sqlx::query(r#"UPDATE "Delegation" d SET active=false FROM "User" v WHERE d.id=$1 AND d."delegatorId"=$2 AND d.active AND v.id=d."delegateId" AND v."organizationId"=$3"#)
                .bind(&f.id).bind(&u.id).bind(&u.org).execute(&mut *tx).await?.rows_affected();
            if changed == 0 {
                return Ok(());
            }
            ("delegation.disable", f.id.clone())
        }
        "create" => {
            if !rights.contains("delegation.manage.self") {
                return Err(Problem::denied("Vous ne pouvez pas déléguer vos pré-validations."));
            }
            let Some((from, to)) = parse_iso_date(&f.start_date).zip(parse_iso_date(&f.end_date)) else {
                return Err(invalid(INVALID));
            };
            if to < from || u.id == f.delegate_id || f.delegate_id.is_empty() {
                return Err(invalid(INVALID));
            }
            let p = acl::active_permissions(tx, &u.org, &f.delegate_id, false)
                .await?
                .ok_or_else(|| invalid("Ce collègue n’est plus disponible. Choisissez un autre délégataire."))?;
            if !p.contains("request.approve.team") && !p.contains("request.approve.any") {
                return Err(invalid("Choisissez un collègue qui peut pré-valider des demandes."));
            }
            let start = bound(from, u.zone.name(), 0)?;
            let end = bound(to.succ_opt().ok_or_else(|| invalid(INVALID))?, u.zone.name(), -1)?;
            if start > end {
                return Err(invalid(INVALID));
            }
            let overlaps:bool=sqlx::query_scalar(r#"SELECT EXISTS(SELECT FROM "Delegation" d WHERE d."delegatorId"=$1 AND active AND "startsAt"<=$3 AND "endsAt">=$2)"#)
                .bind(&u.id).bind(PgCivil(start)).bind(PgCivil(end)).fetch_one(&mut *tx).await?;
            if overlaps {
                return Err(invalid(
                    "Une délégation active couvre déjà cette période. Désactivez-la ou choisissez d’autres dates.",
                ));
            }
            let id = Uuid::new_v4().simple().to_string();
            sqlx::query(r#"INSERT INTO "Delegation" (id,"delegatorId","delegateId","startsAt","endsAt") VALUES ($1,$2,$3,$4,$5)"#).bind(&id).bind(&u.id).bind(&f.delegate_id).bind(PgCivil(start)).bind(PgCivil(end)).execute(&mut *tx).await?;
            ("delegation.create", id)
        }
        _ => return Err(invalid(INVALID)),
    };
    notify::audit(tx, &u.org, Some(&u.id), action, "delegation", &id, json!({})).await
}

pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Edit>,
) -> Result<Response> {
    let u = User::require(u)?;
    let result = store::serializable(&app.config.pool, &(&u, &f), |tx, (u, f)| Box::pin(apply(tx, u, f))).await;
    match result {
        Ok(()) => Ok(Redirect::to("/profil#profil-delegations").into_response()),
        Err(Problem(status, _, message, Some("invalid_delegation"))) => {
            let mut conn = app.config.pool.acquire().await?;
            let form = panel(&mut conn, &u, &f, &message).await?;
            Ok((status, pages::layout("Délégations", html! {a href="/profil"{"Mon profil"}(form)}, true))
                .into_response())
        }
        Err(e) => Err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn short_and_long_day_are_inclusive() {
        for (day, hours) in [("2026-03-29", 23), ("2026-10-25", 25)] {
            let d = parse_iso_date(day).unwrap();
            let start = bound(d, "Europe/Paris", 0).ok().unwrap();
            let end = bound(d.succ_opt().unwrap(), "Europe/Paris", -1).ok().unwrap();
            assert_eq!((end - start).num_milliseconds() + 1, hours * 3600000);
        }
    }
}
