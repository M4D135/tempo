use super::*;
#[derive(Deserialize)]
pub(in crate::web) struct Inspect {
    #[serde(rename = "requestId")]
    request_id: Option<String>,
}
fn controls(id: &str, cancel: bool) -> maud::Markup {
    html! {
        p{a href={(PATH)"?requestId="(id)}{"Actualiser l’état"}" · " a href=(PATH){"Retour à l’aperçu"}}
        @if cancel{form method="post" action=(PATH){
            input type="hidden" name="requestId" value=(id);
            button name="action" value="cancel"{"Annuler l’autorisation"}
        }}
    }
}
pub(super) fn receipt(id: &str, nonce: &str, expires: NaiveDateTime) -> Response {
    pages::layout(
        "Autorisation préparée",
        html! {
            h1{"Autorisation préparée"}
            p{"Aucune donnée métier n’a été effacée. Seul l’opérateur peut poursuivre après vérification de la sauvegarde."}
            p{"Référence " code{(id)}}
            p{"Code à usage unique, visible une seule fois. À transmettre à l’opérateur par canal sécurisé."}
            p{code{(nonce)}}
            p{"Expiration le "(expires.format("%d/%m/%Y à %Hh%M UTC"))}
            (controls(id,true))
        },
        true,
    )
}
pub(super) async fn status(c: &Config, a: &Actor, id: &str, cancel: bool) -> Result<Response> {
    if !(8..=160).contains(&id.len()) || !id.bytes().all(|v| v.is_ascii_alphanumeric() || matches!(v, b'-' | b'_')) {
        return Err(fail("reset_input", "Référence invalide."));
    }
    let mut tx = c.pool.begin().await?;
    actor(&mut tx, a, cancel).await?;
    if cancel {
        sqlx::query(r#"UPDATE public."EnvironmentResetRequest" SET status='cancelled' WHERE "organizationId"=$1 AND "actorId"=$2 AND id=$3 AND status='prepared'"#)
            .bind(&a.org).bind(&a.id).bind(id).execute(&mut *tx).await?;
    }
    let (state,PgCivil(expires),completed)=sqlx::query_as::<_,(String,PgCivil<NaiveDateTime>,Option<PgCivil<NaiveDateTime>>)>(r#"SELECT status,"expiresAt","completedAt" FROM public."EnvironmentResetRequest" WHERE "organizationId"=$1 AND "actorId"=$2 AND id=$3"#)
        .bind(&a.org).bind(&a.id).bind(id).fetch_optional(&mut *tx).await?.ok_or_else(||Problem::rule(StatusCode::NOT_FOUND,"reset_not_found","Autorisation introuvable."))?;
    tx.commit().await?;
    let pending = state == "prepared" && expires > Utc::now().naive_utc();
    let label = match state.as_str() {
        "prepared" if pending => "Autorisation en attente",
        "prepared" | "expired" => "Autorisation expirée",
        "cancelled" => "Autorisation annulée",
        "database_reset_uploads_pending" => "Traitement des fichiers en attente",
        "completed" => "Remise à zéro terminée",
        _ => return Err(Problem::internal()),
    };
    Ok(pages::layout(
        label,
        html! {
            h1{(label)}
            p{"Référence "(id)}
            p{"Expiration le "(expires.format("%d/%m/%Y à %Hh%M UTC"))}
            @if let Some(PgCivil(date))=completed{p{"Fin le "(date.format("%d/%m/%Y à %Hh%M UTC"))}}
            (controls(id,pending))
        },
        true,
    ))
}
pub(in crate::web) async fn page(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Query(q): Query<Inspect>,
) -> Result<Response> {
    let a = Actor::from(User::require(u)?);
    let c = &app.config;
    if let Some(id) = q.request_id {
        return status(c, &a, &id, false).await;
    }
    let mut tx = c.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    sqlx::query("SET LOCAL statement_timeout='30s'").execute(&mut *tx).await?;
    let v = inventory::snapshot(c, &mut tx, &a).await?.view;
    tx.commit().await?;
    Ok(pages::layout(
        "Remise à zéro de l’environnement",
        html! {
            (crate::web::pages::back_to_admin())
            h1{"Remise à zéro de l’environnement"}
            p{"Préparer une opération de maintenance exceptionnelle, en conservant un seul administrateur."}
            section.reset-intro{
                p{"Cette préparation n’efface aucune donnée. Une commande d’exploitation distincte vérifiera la sauvegarde et sa restauration avant toute suppression."}
                p.meta{"L’exécution rend temporairement cet environnement indisponible. Aucun effacement n’est déclenché à l’ouverture de cette page."}
            }
            section.reset-summary{
                h2{"Cible de l’opération"}
                dl.reset-target{
                    div{dt{"Environnement"}dd{(v.target.environment.as_str())}}
                    div{dt{"Base concernée"}dd{(v.target.database_name)}}
                    div{dt{"Organisation"}dd{(v.target.organization_label)}}
                    div{dt{"Administrateur conservé"}dd{(v.retained_admin.display_name)" ("(v.retained_admin.login)")"}}
                }
                p{"Comptes concernés : "(v.counts.users)". Enregistrements d’activité : "(v.counts.activity)". Fichiers : "
                   @if let Some(files)=v.counts.files{(files)} @else{"décompte vérifié par l’opérateur avant exécution"}
                   ". Identités locales de l’autorité : "(v.counts.identity_subjects)"."}
            }
            div.reset-danger role="alert"{
                (icons::icon("CircleAlert"))
                div{strong{"Ce qui disparaîtra"}
                p{"Les autres comptes, les absences, les soldes et leur historique, les équipes, les notifications, les imports, les fichiers et les programmes de recharge de cet environnement seront supprimés."}
                p{"Le socle de configuration sera reconstruit, sans compte de démonstration ni solde initial. L’administrateur indiqué conserve ses identifiants ; toutes les sessions ouvertes seront fermées."}
                p{(match v.identity_effect{
                   ResetIdentityEffect::Host=>"Cet environnement détient les identités partagées. Les autres identités seront révoquées, y compris leur accès à DEV. Les anciennes sessions partagées de l’administrateur seront aussi révoquées.",
                   ResetIdentityEffect::Client=>"Les identités et les données métier de l’environnement principal ne seront pas modifiées. Seuls les comptes, liens et données locaux sont concernés.",
                   ResetIdentityEffect::Local=>"Les identifiants de l’administrateur restent locaux à cet environnement.",
                })}
            }}
            @let disabled=v.disabled_reason.is_some();
            @if let Some(reason)=v.disabled_reason{div.reset-warning role="status"{(icons::icon("TriangleAlert"))(reason)}}
            section.reset-confirm{
                form method="post" action=(PATH) aria-label="Préparation de la remise à zéro"{
                    h2{"Première confirmation"}
                    p{"Cible à recopier : " strong{(v.first_confirmation)}}
                    @if !disabled{input type="hidden" name="planDigest" value=(v.plan_digest);}
                    label{"Recopiez exactement la cible affichée" input name="confirmation" required autocomplete="off" spellcheck="false" maxlength="300" disabled[disabled];}
                    label{"Votre mot de passe actuel" input type="password" required name="password" maxlength="200" autocomplete="current-password" disabled[disabled];}
                    button name="action" value="prepare" disabled[disabled]{"Préparer la remise à zéro"}
                    p.meta{"L’autorisation expire après "(v.validity_seconds/60)" minutes. L’exécution opérateur exigera une seconde confirmation et une sauvegarde réellement restaurée."}
                }
            }
        },
        true,
    ))
}
