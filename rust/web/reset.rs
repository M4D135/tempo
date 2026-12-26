//! Seule la préparation est exposée en HTTP. Aucune commande de maintenance
//! n'est exécutée depuis le routeur web.
use super::{fields::Fields, *};
use crate::tenant::*;
use axum::{Form, extract::Query};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{NaiveDateTime, Utc};
use maud::html;
use serde::{Deserialize, Serialize};
use sqlx::{PgConnection, Row, postgres::PgRow};
mod database;
mod files;
mod inventory;
mod maintenance;
pub use maintenance::reset_environment;
mod operator;
mod tables;
mod views;
pub(super) use views::page;
const PATH: &str = "/admin/systeme";

pub(super) struct Settings {
    pub(super) target: Option<ResetUrlTarget>,
    enabled: bool,
    release: String,
}
impl Settings {
    pub(super) fn load(database: &str, env: &str, get: &impl Fn(&str) -> String) -> Self {
        Self {
            target: reset_url_target(database, &env.trim().to_ascii_lowercase()).ok(),
            enabled: get("TEMPO_RESET_ENABLED") == "1",
            release: get("TEMPO_RESET_RELEASE").trim().to_owned(),
        }
    }
}
fn release_id(v: &str) -> bool {
    matches!(v.len(), 40 | 64) && v.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}
fn fail(code: &'static str, detail: &'static str) -> Problem {
    Problem::rule(StatusCode::CONFLICT, code, detail)
}
fn denied() -> Problem {
    Problem::rule(
        StatusCode::FORBIDDEN,
        "forbidden",
        "La préparation est réservée à un super-administrateur actif de cette organisation.",
    )
}
fn incorrect() -> Problem {
    Problem::rule(StatusCode::FORBIDDEN, "reset_password", "Réauthentification refusée.")
}
fn stale() -> Problem {
    fail("reset_proof", "La preuve d’identité a changé. Préparez une nouvelle autorisation.")
}
fn effect(c: &Config) -> ResetIdentityEffect {
    match c.authority {
        Authority::Local => ResetIdentityEffect::Local,
        Authority::Host => ResetIdentityEffect::Host,
        Authority::Client => ResetIdentityEffect::Client,
    }
}
#[derive(Serialize)]
struct Actor {
    id: String,
    org: String,
}
impl From<User> for Actor {
    fn from(u: User) -> Self {
        Self { id: u.id, org: u.org }
    }
}
async fn actor(tx: &mut PgConnection, a: &Actor, lock: bool) -> Result<PgRow> {
    let sql = r#"SELECT u.email,u."firstName",u."lastName",u."displayName",u."passwordHash",u."identitySource",u."identitySubjectId",
       u."mustChangePassword",u.locale,u.timezone,u."createdAt",u."siteId",u."workScheduleId",
       coalesce(nullif(u."displayName",''),u."firstName"||' '||u."lastName") AS "nameShown",o.slug,o.name,o.timezone AS zone,o.locale AS language
       FROM public."User" u JOIN public."Organization" o ON o.id=u."organizationId"
       WHERE u."organizationId"=$1 AND u.id=$2 AND u."isSuperAdmin" AND u.status='ACTIVE' AND u."deletedAt" IS NULL"#;
    sqlx::query(&format!("{sql}{}", if lock { " FOR UPDATE OF u" } else { "" }))
        .bind(&a.org)
        .bind(&a.id)
        .fetch_optional(tx)
        .await?
        .ok_or_else(denied)
}
#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", rename_all_fields = "camelCase", deny_unknown_fields)]
enum Proof {
    Local { digest: String, source: String, login: String },
    Shared { subject_id: String, version: i32 },
}
fn eligible(c: &Config, a: &Actor, row: &PgRow) -> Result<bool> {
    let source = row.try_get::<&str, _>("identitySource")?;
    if row.try_get::<Option<&str>, _>("identitySubjectId")?.is_some() {
        return Ok(false);
    }
    Ok(match c.authority {
        Authority::Local => source == "local",
        Authority::Client => {
            c.environment == "dev"
                && source == "dev-local"
                && c.identity.dev_configured()
                && c.admin_login == row.try_get::<&str, _>("email")?
                && !c.admin_org.is_empty()
                && (c.admin_org == a.org || c.admin_org == row.try_get::<&str, _>("slug")?)
        }
        Authority::Host => false,
    })
}
async fn authenticate(c: &Config, a: &Actor, row: &PgRow, password: &str) -> Result<Proof> {
    let login = row.try_get::<&str, _>("email")?;
    let source = row.try_get::<&str, _>("identitySource")?;
    if source == "shared" && c.authority != Authority::Local {
        let subject_id = row.try_get::<Option<String>, _>("identitySubjectId")?.ok_or_else(incorrect)?;
        let version = if c.authority == Authority::Host {
            let (hash, v) = sqlx::query_as::<_, (Option<String>, i32)>(
                r#"SELECT "passwordHash",version FROM "IdentitySubject" WHERE email=$1 AND id=$2 AND status='ACTIVE'"#,
            )
            .bind(login)
            .bind(&subject_id)
            .fetch_optional(&c.pool)
            .await?
            .ok_or_else(incorrect)?;
            if !identity::matches_password(password.into(), hash).await? {
                return Err(incorrect());
            }
            v
        } else {
            c.client()?
                .authenticate(login, password)
                .await?
                .filter(|p| p.subject_id == subject_id)
                .ok_or_else(incorrect)?
                .version
        };
        return Ok(Proof::Shared { subject_id, version });
    }
    if !eligible(c, a, row)? {
        return Err(incorrect());
    }
    let hash = row.try_get::<Option<String>, _>("passwordHash")?.ok_or_else(incorrect)?;
    if !identity::matches_password(password.into(), Some(hash.clone())).await? {
        return Err(incorrect());
    }
    Ok(Proof::Local { digest: reset_digest(&hash), source: source.into(), login: login.into() })
}
async fn verify(c: &Config, tx: &mut PgConnection, a: &Actor, row: &PgRow, proof: &Proof, remote: bool) -> Result<()> {
    let valid = match proof {
        Proof::Local { digest, source, login } => {
            eligible(c, a, row)?
                && row.try_get::<&str, _>("identitySource")? == source
                && row.try_get::<&str, _>("email")? == login
                && row
                    .try_get::<Option<&str>, _>("passwordHash")?
                    .is_some_and(|s| digest_equals(&reset_digest(s), digest))
        }
        Proof::Shared { subject_id, version } => {
            if row.try_get::<&str, _>("identitySource")? != "shared"
                || row.try_get::<Option<&str>, _>("identitySubjectId")? != Some(subject_id)
            {
                return Err(stale());
            }
            match c.authority {
                Authority::Host=>sqlx::query_scalar(r#"SELECT EXISTS(SELECT FROM public."IdentitySubject" WHERE id=$1 AND status='ACTIVE' AND version=$2)"#).bind(subject_id).bind(version).fetch_one(tx).await?,
                Authority::Client=>!remote||c.client()?.fresh(subject_id,*version).await?,
                Authority::Local=>false,
            }
        }
    };
    if valid { Ok(()) } else { Err(stale()) }
}
async fn attempt(c: &Config, a: &Actor) -> Result<PgRow> {
    let mut tx = c.pool.begin().await?;
    let row = actor(&mut tx, a, true).await?;
    let recent=sqlx::query_scalar::<_,i64>(r#"SELECT count(*) FROM "AuditEvent" WHERE "organizationId"=$1 AND "actorId"=$2 AND action IN ('environment.reset_attempt','environment.reset_refused') AND "createdAt">=now()-interval '15 minutes'"#).bind(&a.org).bind(&a.id).fetch_one(&mut *tx).await?;
    if recent >= 10 {
        return Err(Problem::rule(
            StatusCode::FORBIDDEN,
            "reset_rate_limit",
            "Trop de tentatives. Réessayez plus tard.",
        ));
    }
    notify::audit(&mut tx, &a.org, Some(&a.id), "environment.reset_attempt", "organization", &a.org, json!({})).await?;
    tx.commit().await?;
    Ok(row)
}
fn input<'a>(f: &'a Fields, k: &str, max: usize) -> Result<&'a str> {
    f.raw(k)
        .filter(|s| f.all(k).len() == 1 && !s.is_empty() && s.encode_utf16().count() <= max && !s.contains('\0'))
        .ok_or_else(|| {
            Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "reset_input", "Entrées de préparation invalides.")
        })
}
async fn prepare(c: &Config, a: &Actor, f: &Fields) -> Result<Response> {
    let password = input(f, "password", 200)?;
    let confirm = input(f, "confirmation", 300)?;
    let expected = input(f, "planDigest", 64)?;
    if !digest_equals(expected, expected) {
        return Err(fail("reset_input", "Empreinte invalide."));
    }
    let row = attempt(c, a).await?;
    let proof = authenticate(c, a, &row, password).await?;
    {
        let mut conn = c.pool.acquire().await?;
        verify(c, &mut conn, a, &row, &proof, true).await?;
    }
    let nonce = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>());
    let id = Uuid::new_v4().to_string();
    let mut tx = c.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE").execute(&mut *tx).await?;
    sqlx::query("SET LOCAL statement_timeout='30s'").execute(&mut *tx).await?;
    actor(&mut tx, a, true).await?;
    let snap = inventory::snapshot(c, &mut tx, a).await?;
    if let Some(reason) = snap.view.disabled_reason {
        return Err(Problem::rule(StatusCode::CONFLICT, "reset_disabled", reason));
    }
    if confirm != snap.view.first_confirmation {
        return Err(fail("reset_confirmation", "La confirmation ne correspond pas à la cible."));
    }
    if !digest_equals(expected, &snap.view.plan_digest) {
        return Err(fail("reset_stale_plan", "Le contenu a changé. Rechargez l’aperçu."));
    }
    verify(c, &mut tx, a, &snap.row, &proof, false).await?;
    sqlx::query(r#"UPDATE public."EnvironmentResetRequest" SET status='cancelled' WHERE "organizationId"=$1 AND "actorId"=$2 AND status='prepared'"#)
        .bind(&a.org).bind(&a.id).execute(&mut *tx).await?;
    let PgCivil(expires)=sqlx::query_scalar::<_,PgCivil<NaiveDateTime>>(r#"INSERT INTO public."EnvironmentResetRequest"(id,"actorId","organizationId",target,"planDigest","schemaDigest",release,"identityEffect","authProof","nonceHash","expiresAt")
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,(now() AT TIME ZONE 'UTC')+$11*interval '1 second') RETURNING "expiresAt""#)
       .bind(&id).bind(&a.id).bind(&a.org).bind(json!(snap.physical)).bind(expected).bind(snap.schema).bind(&c.reset.release)
       .bind(json!(snap.view.identity_effect).as_str().ok_or_else(Problem::internal)?).bind(json!(proof)).bind(reset_digest(&nonce)).bind(RESET_VALIDITY_SECONDS as f64)
       .fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok(views::receipt(&id, &nonce, expires))
}
pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Fields>,
) -> Result<Response> {
    let a = Actor::from(User::require(u)?);
    let c = &app.config;
    let mut conn = c.pool.acquire().await?;
    actor(&mut conn, &a, false).await?;
    drop(conn);
    match f.get("action") {
        "cancel" => views::status(c, &a, input(&f, "requestId", 160)?, true).await,
        "prepare" => {
            let outcome = prepare(c, &a, &f).await;
            if let Err(e) = &outcome
                && let Ok(mut conn) = c.pool.acquire().await
            {
                let _ = notify::audit(
                    &mut conn,
                    &a.org,
                    Some(&a.id),
                    "environment.reset_refused",
                    "organization",
                    &a.org,
                    json!({"code":e.3.unwrap_or("reset_failed")}),
                )
                .await;
            }
            outcome
        }
        _ => Err(fail("reset_input", "Action inconnue.")),
    }
}
