use super::*;
use axum::{Form, response::Redirect};
use maud::html;
use serde::Deserialize;

pub(super) const DEFAULT: &str = "openid email profile";
fn scopes(raw: &str) -> String {
    let raw = raw.trim();
    if raw.is_empty() { DEFAULT.to_owned() } else { raw.to_owned() }
}
fn field<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_default()
}
pub(super) fn provider(org: String, v: &Value, c: &Config) -> Option<Provider> {
    let issuer = field(v, "issuer").trim().trim_end_matches('/').to_owned();
    let client = field(v, "clientId").trim().to_owned();
    let secret = c.oidc.sealing.open(field(v, "clientSecret"))?.trim().to_owned();
    if client.is_empty() || secret.is_empty() || transport::external(&issuer).ok()?.query().is_some() {
        return None;
    }
    Some(Provider { org, issuer, client, secret, scopes: scopes(field(v, "scopes")), redirect: redirect(c) })
}
fn redirect(c: &Config) -> String {
    format!("{}/api/auth/oidc/callback", c.base.as_str().trim_end_matches('/'))
}
async fn access(tx: &mut sqlx::PgConnection, u: &User) -> Result<()> {
    if !acl::effective(tx, u).await?.contains("user.manage") {
        return Err(Problem::denied("La configuration SSO est réservée à l’administration."));
    }
    Ok(())
}
pub(in crate::web) async fn page(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(v) => v,
        Err(r) => return Ok(r.into_response()),
    };
    let c = &app.config;
    let mut tx = c.pool.begin().await?;
    access(&mut tx, &u).await?;
    let v: Value =
        sqlx::query_scalar(r#"SELECT coalesce(settings->'sso','{}'::jsonb) FROM "Organization" WHERE id=$1"#)
            .bind(&u.org)
            .fetch_one(&mut *tx)
            .await?;
    tx.commit().await?;
    let saved = !field(&v, "clientSecret").is_empty();
    let enabled = v["enabled"] == true;
    let complete = enabled && provider(u.org.clone(), &v, c).is_some();
    Ok(pages::layout(
        "Connexion SSO",
        html! {
            (crate::web::pages::back_to_admin())
            h1{"Connexion SSO"}
            p{"Fédération OIDC générique (Entra ID, Google, Keycloak…) — activable ici, sans redéploiement."}
            @if enabled && !complete{p.error role="alert"{"La configuration est incomplète ou le secret est illisible."}}
            form.sso-settings method="post" action="/admin/sso"{
                section{
                    label.sso-switch{
                        (crate::web::icons::icon("KeyRound"))
                        span{"Connexion par SSO"
                            small.active[complete].incomplete[enabled && !complete]{(if complete{"Active"}else if enabled{"Incomplète"}else{"Désactivée"})}
                            span{(if saved{"Secret client enregistré."}else{"Aucun secret client enregistré pour l’instant."})}
                        }
                        input type="checkbox" role="switch" aria-label="Activer la connexion SSO" name="enabled" checked[enabled];
                    }
                }
                section.sso-credentials{
                    label{"Émetteur (URL de découverte)" input type="url" name="issuer" placeholder="https://login.microsoftonline.com/VOTRE-TENANT/v2.0" value=(field(&v,"issuer"));}
                    p.meta{"Entra ID : https://login.microsoftonline.com/" wbr; "<tenant>/v2.0 — le gabarit {tenantid} est accepté."}
                    label{"Identifiant client" input name="clientId" placeholder="00000000-0000-0000-0000-000000000000" value=(field(&v,"clientId"));}
                    label{"Secret client" input type="password" name="clientSecret" autocomplete="new-password"
                        placeholder=(if saved{"••••••••••••"}else{"Jeu de clés du fournisseur"});
                        @if saved{span.meta{"Secret enregistré. Laissez ce champ vide pour le conserver."}}}
                    label{"Scopes" input name="scopes" value=(scopes(field(&v,"scopes")));}
                    div{"URL de retour à déclarer chez le fournisseur" code{(redirect(c))}}
                    div.sso-save{button{"Enregistrer la configuration"}
                    p.meta{"L’appariement se fait par adresse email du compte Tempo, unique et vérifiée par le fournisseur. Sans activation, la connexion reste locale."}}
                }
            }
        },
        true,
    ))
}
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub(in crate::web) struct Input {
    enabled: String,
    issuer: String,
    client_id: String,
    client_secret: String,
    scopes: String,
}
pub(in crate::web) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(form): Form<Input>,
) -> Result<Redirect> {
    let user = User::require(u)?;
    store::serializable(&app.config.pool,&(user,form,app.clone()),|tx,(u,input,app)|Box::pin(async move{let c=&app.config;
        access(tx,u).await?;
        let err=|key,msg:&'static str|Problem::rule(StatusCode::UNPROCESSABLE_ENTITY,key,msg);
        let issuer=input.issuer.trim().trim_end_matches('/');
        let client=input.client_id.trim();
        let enabled=matches!(input.enabled.as_str(),"on"|"true"|"1");
        let scopes=scopes(&input.scopes);
        if !issuer.is_empty() {
            if !issuer.get(..8).is_some_and(|s|s.eq_ignore_ascii_case("https://")){
                return Err(err("invalid_issuer","L’URL de l’émetteur doit commencer par https://"))
            }
            if transport::external(issuer).ok().is_none_or(|u|u.query().is_some()){
                return Err(err("invalid_issuer","L’émetteur doit être une adresse https publique : aucune adresse interne, locale ou privée."))
            }
        }
        if enabled && (client.is_empty() || issuer.is_empty()){
            return Err(err("incomplete_sso","Pour activer le SSO, renseignez au moins l’émetteur et l’identifiant client."))
        }
        if !scopes.split_whitespace().any(|s|s=="openid"){return Err(err("invalid_scopes","Les scopes doivent contenir « openid »."))}
        let previous:String=sqlx::query_scalar(r#"SELECT coalesce(settings->'sso'->>'clientSecret','') FROM "Organization" WHERE id=$1 FOR NO KEY UPDATE"#)
            .bind(&u.org).fetch_one(&mut *tx).await?;
        let replacement=input.client_secret.trim();
        let changed=!replacement.is_empty();
        let secret=if changed{replacement}else{previous.as_str()};
        if enabled && secret.is_empty(){
            return Err(err("incomplete_sso","Pour activer le SSO, renseignez aussi le secret client."))
        }
        let stored=if !changed && secret.starts_with("enc:v1:"){previous}else{
            c.oidc.sealing.seal(secret,c.environment=="dev").ok_or_else(||Problem::rule(StatusCode::CONFLICT,"sso_secret_key_missing","La clé de chiffrement SSO est absente ou invalide."))?
        };
        let data=json!({"enabled":enabled,"issuer":issuer,"clientId":client,"clientSecret":stored,"scopes":scopes});
        sqlx::query(r#"UPDATE "Organization" SET settings=jsonb_set(coalesce(settings,'{}'::jsonb),'{sso}',$2::jsonb),"updatedAt"=now() WHERE id=$1"#)
            .bind(&u.org).bind(data).execute(&mut *tx).await?;
        notify::audit(tx,&u.org,Some(&u.id),"sso.update","organization",&u.org,json!({"enabled":enabled,"issuer":issuer,"clientId":client,"secretChanged":changed})).await
    })).await?;
    Ok(Redirect::to("/admin/sso"))
}
