//! La consultation d'un lien n'agit jamais sur une demande. Seul le POST
//! signé, après confirmation, utilise le chemin normal de pré-validation.
use super::*;
use axum::{Form, extract::Query, response::Redirect};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use chrono::Utc;
use hmac::{Hmac, Mac};
use maud::html;
use serde::Deserialize;
use sqlx::{PgConnection, Row};

pub(super) type Key = Hmac<sha2::Sha256>;
pub(super) fn key(env: &str, s: &str) -> Option<Key> {
    let s = s.trim();
    if s.len() >= 32 {
        return Key::new_from_slice(s.as_bytes()).ok();
    }
    if env != "dev" {
        return None;
    }
    static LOCAL: std::sync::OnceLock<[u8; 32]> = std::sync::OnceLock::new();
    Key::new_from_slice(LOCAL.get_or_init(rand::random)).ok()
}
#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Decision {
    Approve,
    Reject,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Link {
    env: String,
    request_id: String,
    approver_id: String,
    action: Decision,
    version: i32,
    exp: i64,
}

fn read(key: Option<&Key>, env: &str, token: &str, now: i64) -> Option<Link> {
    if token.len() > 4096 {
        return None;
    }
    let (body, sig) = token.split_once('.')?;
    let mut mac = key?.clone();
    mac.update(body.as_bytes());
    mac.verify_slice(&B64.decode(sig).ok()?).ok()?;
    let value: Link = serde_json::from_slice(&B64.decode(body).ok()?).ok()?;
    let valid = |id: &str| {
        !id.is_empty() && id.len() <= 256 && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    };
    (value.env == env
        && value.exp >= now
        && value.version >= 0
        && valid(&value.request_id)
        && valid(&value.approver_id))
    .then_some(value)
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub(super) struct Input {
    token: String,
    result: Option<String>,
}
impl Input {
    fn payload(&self, c: &Config) -> Option<Link> {
        read(c.action_key.as_ref(), c.environment, &self.token, Utc::now().timestamp_millis())
    }
}
fn outcome(result: &str, id: Option<&str>) -> Redirect {
    let mut path = format!("/decision-email?result={result}");
    if let Some(id) = id {
        path.push_str("&request=");
        path.push_str(id)
    }
    Redirect::to(&path)
}
fn rejection(p: &Link) -> Redirect {
    Redirect::to(&format!("/login?next={}", clocking::url_encode(&format!("/validations/{}?refus=1", p.request_id))))
}
pub(super) async fn visit(State(app): State<App>, Query(q): Query<Input>) -> Redirect {
    let Some(p) = q.payload(&app.config) else { return outcome("lien-invalide", None) };
    if p.action == Decision::Reject {
        return rejection(&p);
    }
    Redirect::to(&format!("/decision-email?token={}", q.token))
}
pub(super) async fn page(State(app): State<App>, Query(q): Query<Input>) -> Response {
    let result = q.result.as_deref().filter(|v| !v.is_empty());
    let (title, details, confirm) = match result {
        Some("approuvee") => ("Demande pré-validée", "Votre décision a bien été enregistrée.", false),
        Some("lien-expire") => (
            "Lien arrivé à expiration",
            "La demande a changé, a déjà été traitée ou vos droits ont évolué. Ouvrez Tempo pour consulter son état actuel.",
            false,
        ),
        Some("trop-de-tentatives") => (
            "Trop de tentatives",
            "Trop de décisions ont été tentées depuis cette adresse. Patientez une minute avant de rouvrir le lien. Aucune décision n’a été enregistrée.",
            false,
        ),
        None if q.payload(&app.config).is_some_and(|p| p.action == Decision::Approve) => (
            "Confirmer la pré-validation",
            "Le simple fait d’ouvrir l’email n’a rien modifié. Confirmez explicitement votre décision ci-dessous.",
            true,
        ),
        Some(_) => {
            ("Lien invalide", "Ce lien est incomplet, altéré ou expiré. Aucune décision n’a été enregistrée.", false)
        }
        None => ("Lien invalide ou expiré", "Aucune décision n’a été enregistrée.", false),
    };
    pages::layout(
        "Décision sécurisée",
        html! {
            section.form.auth.mail-decision.result[result.is_some()].confirm[confirm]{
                div.signal.success[result==Some("approuvee")] aria-hidden="true"{
                    @if confirm{(icons::icon("ShieldCheck"))}
                    @else if result==Some("approuvee"){(icons::icon("CircleCheck"))}
                    @else{(icons::icon("TriangleAlert"))}
                }
                h1{(title)}
                p{(details)}
                @if confirm{
                    form action="/api/v1/decisions/one-click" method="post"{
                        input type="hidden" name="token" value=(q.token);
                        button type="submit"{"Confirmer la pré-validation"}
                    }
                    p{"Lien personnel valable trois jours et une seule fois."}
                }@else{a href="/login"{"Ouvrir Tempo"}}
            }
        },
        false,
    )
}

async fn apply(tx: &mut PgConnection, p: &Link) -> Result<Redirect> {
    let id = Some(p.request_id.as_str());
    if p.exp < Utc::now().timestamp_millis() {
        return Ok(outcome("lien-invalide", id));
    }
    let Some(r)=sqlx::query(r#"SELECT u."organizationId",u.role::text,u."mustChangePassword",u."firstName",u."lastName",u."displayName",u.email,u."birthDate",u."birthdayVisible",
        t.id AS team,o.timezone,o.settings,o."messagingEnabled",f."values" AS flags,f."legacyDefaults"
        FROM "User" u JOIN "Organization" o ON o.id=u."organizationId"
        LEFT JOIN "OrganizationFeatureConfig" f ON f."organizationId"=o.id LEFT JOIN "Team" t ON t.id=u."primaryTeamId" AND t."organizationId"=o.id
        WHERE u.id=$1 AND u.status='ACTIVE' AND u."deletedAt" IS NULL FOR SHARE OF u"#).bind(&p.approver_id).fetch_optional(&mut *tx).await? else{return Ok(outcome("lien-invalide",id))};
    if p.action == Decision::Reject {
        return Ok(rejection(p));
    }
    let actor = auth::actor(&r, p.approver_id.clone(), r.try_get("organizationId")?, r.try_get("email")?)?;
    adjudicate::decide(tx, &actor, &p.request_id, p.version, crate::state::Action::Approve, None).await?;
    Ok(outcome("approuvee", id))
}
pub(super) async fn decide(State(app): State<App>, Form(q): Form<Input>) -> Redirect {
    let Some(p) = q.payload(&app.config) else { return outcome("lien-invalide", None) };
    store::serializable(&app.config.pool, &p, |tx, p| Box::pin(apply(tx, p)))
        .await
        .unwrap_or_else(|_| outcome("lien-expire", Some(&p.request_id)))
}

pub(super) fn issue(c: &Config, id: &str, user: &str, version: i32, approve: bool, now: i64) -> Result<String> {
    let mut mac = c.action_key.clone().ok_or_else(Problem::unavailable)?;
    let payload = json!({"requestId":id,"approverId":user,"version":version,"action":if approve{"approve"}else{"reject"},"env":c.environment,"exp":now+72*3600000});
    let body = B64.encode(serde_json::to_vec(&payload).map_err(|_| Problem::internal())?);
    mac.update(body.as_bytes());
    Ok(format!("{body}.{}", B64.encode(mac.finalize().into_bytes())))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn signed_environment_and_lifetime() {
        assert!(key("staging", "").is_none());
        assert!(key("prod", "").is_none());
        let local = key("dev", "").unwrap();
        let body = B64.encode(
            serde_json::to_vec(
                &json!({"env":"dev","exp":10,"requestId":"x","approverId":"y","action":"approve","version":2}),
            )
            .unwrap(),
        );
        let mut mac = local.clone();
        mac.update(body.as_bytes());
        let token = format!("{body}.{}", B64.encode(mac.finalize().into_bytes()));
        assert!(read(Some(&local), "dev", &token, 10).is_some());
        assert!(read(Some(&local), "prod", &token, 10).is_none());
        assert!(read(Some(&local), "dev", &token, 11).is_none());
        assert!(read(Some(&local), "dev", &format!("{token}."), 1).is_none());
        assert!(read(None, "dev", &token, 1).is_none());
    }
    #[test]
    fn local_redirects() {
        for value in ["//outside", "/\\outside", "https://outside", "/path\n", "/%2foutside", "/../path"] {
            assert!(pages::local_path(value).is_none())
        }
        assert!(pages::local_path("/validations/a?refus=1").is_some());
    }
}
