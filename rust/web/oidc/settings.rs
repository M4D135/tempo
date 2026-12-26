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
    Ok(pages::layout(
        "Connexion SSO",
        html! {
            a href="/admin"{"Administration"}
            h1{"Connexion SSO"}
            p{"Déclarez cette adresse de retour chez votre fournisseur OpenID Connect."}
            p{code{(redirect(c))}}
            @if enabled && provider(u.org.clone(),&v,c).is_none(){p.error role="alert"{"La configuration est incomplète ou le secret est illisible."}}
            form method="post" action="/admin/sso"{
                label{input type="checkbox" name="enabled" checked[enabled]; " Activer le SSO"}
                label{"Émetteur HTTPS" input type="url" name="issuer" value=(field(&v,"issuer"));}
                label{"Identifiant client" input name="clientId" value=(field(&v,"clientId"));}
                label{"Secret client" input type="password" name="clientSecret" autocomplete="new-password";}
                @if saved{p{"Secret enregistré. Laissez ce champ vide pour le conserver."}}
                label{"Autorisations demandées" input name="scopes" value=(scopes(field(&v,"scopes")));}
                button{"Enregistrer"}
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
        if !issuer.is_empty() && transport::external(issuer).ok().is_none_or(|u|u.query().is_some()){
            return Err(err("invalid_issuer","L’émetteur doit être une adresse HTTPS publique."))
        }
        if !scopes.split_whitespace().any(|s|s=="openid"){return Err(err("invalid_scopes","Les autorisations doivent inclure openid."))}
        let previous:String=sqlx::query_scalar(r#"SELECT coalesce(settings->'sso'->>'clientSecret','') FROM "Organization" WHERE id=$1 FOR NO KEY UPDATE"#)
            .bind(&u.org).fetch_one(&mut *tx).await?;
        let replacement=input.client_secret.trim();
        let changed=!replacement.is_empty();
        let secret=if changed{replacement}else{previous.as_str()};
        if enabled && (client.is_empty() || issuer.is_empty() || secret.is_empty()){
            return Err(err("incomplete_sso","Renseignez l’émetteur, l’identifiant et le secret client."))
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
