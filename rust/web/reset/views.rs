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
            a.back href="/admin"{(icons::icon("ArrowLeft"))" Administration"}
            h1{"Remise à zéro de l’environnement"}
            p{"Préparer une opération de maintenance exceptionnelle, en conservant un seul administrateur."}
            section{
                p{"Cette préparation n’efface aucune donnée. Une commande d’exploitation distincte vérifiera la sauvegarde et sa restauration avant toute suppression."}
                p.meta{"L’exécution rend temporairement cet environnement indisponible. Aucun effacement n’est déclenché à l’ouverture de cette page."}
            }
            section{
                h2{"Cible de l’opération"}
                dl.reset-target{
                    dt{"Environnement"}dd{(v.target.environment.as_str())}
                    dt{"Base concernée"}dd{(v.target.database_name)}
                    dt{"Organisation"}dd{(v.target.organization_label)}
                    dt{"Administrateur conservé"}dd{(v.retained_admin.display_name)" ("(v.retained_admin.login)")"}
                }
                p{(v.counts.users)" compte(s) · "(v.counts.activity)" enregistrement(s) d’activité · "(v.counts.identity_subjects)" identité(s) partagée(s)"}
                p{"Les fichiers seront inventoriés et sauvegardés par l’opérateur."}
                p{(match v.identity_effect{
                   ResetIdentityEffect::Host=>"Attention, les autres identités communes seraient également supprimées sur cet hôte.",
                   ResetIdentityEffect::Client=>"Les identités de l’hôte distant seront conservées.",
                   ResetIdentityEffect::Local=>"Seul votre compte local sera conservé.",
                })}
            }
            @if let Some(reason)=v.disabled_reason{p role="status"{(reason)}}
            @else{
                section{h2{"Première confirmation"}
                    p{"L’autorisation expire après 15 minutes."}
                    p{"La suppression des données et des fichiers exige une seconde confirmation, une sauvegarde restaurée et un opérateur distinct."}
                    form method="post" action=(PATH){
                        input type="hidden" name="planDigest" value=(v.plan_digest);
                        label{"Mot de passe actuel" input type="password" required name="password" maxlength="200" autocomplete="current-password";}
                        label{"Recopiez « "(v.first_confirmation)" »" input name="confirmation" required autocomplete="off" maxlength="300";}
                        button name="action" value="prepare"{"Préparer la remise à zéro"}
                    }
                }
            }
        },
        true,
    ))
}
