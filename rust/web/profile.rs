use super::*;
use axum::{Form, response::Redirect};
use maud::{Markup, html};
use serde::Deserialize;
use sqlx::{Row, postgres::PgRow};

pub(super) fn avatar(row: &PgRow, team: bool) -> Result<Markup> {
    let id: String = row.try_get("id")?;
    let image = row.try_get::<String, _>("kind")? == "IMAGE";
    let name: String = row.try_get("name")?;
    let color = row
        .try_get::<Option<String>, _>("color")?
        .filter(|s| s.strip_prefix('#').is_some_and(|s| s.len() == 6 && s.bytes().all(|b| b.is_ascii_hexdigit())))
        .unwrap_or_else(|| "#5B5BD6".into());
    let emoji = row.try_get::<Option<String>, _>("value")?.filter(|_| !image).unwrap_or_default();
    let zoom: f64 = row.try_get("avatarZoom")?;
    let x: i32 = row.try_get("avatarOffsetX")?;
    let y: i32 = row.try_get("avatarOffsetY")?;
    let action = if team { format!("/profil/equipes/{id}/avatar") } else { "/profil/avatar".into() };
    let picture = if team { format!("/team-avatars/{id}") } else { format!("/avatars/{id}") };
    let transform =
        format!("translate({} {}) scale({zoom}) translate(-50 -50)", 50.0 + x as f64 / 2., 50.0 + y as f64 / 2.);
    Ok(html! {
        details.avatar{
            summary{
                svg width="60" height="60" viewBox="0 0 100 100" aria-hidden="true"{
                    rect width="100" height="100" fill=(color){}
                    g transform=(transform){
                        @if image {image width="100" height="100" preserveAspectRatio="xMidYMid slice" href=(picture){}}
                        @else {text x="50" y="52" text-anchor="middle" dominant-baseline="central" font-size="54" fill="white" {
                          @if emoji.is_empty(){(name.chars().next().unwrap_or('T'))}@else{(&emoji)}
                        }}
                    }
                }
                (name)
            }
            form method="post" action=(action) enctype="multipart/form-data"{
                label{"Emoji" input name="emojiValue" maxlength="64" value=(emoji);}
                button name="action" value="emoji"{"Utiliser cet emoji"}
                label{"Image · PNG, JPEG, WebP ou GIF, 5 Mo maximum" input type="file" name="avatar" accept="image/png,image/jpeg,image/webp,image/gif";}
                button name="action" value="image"{"Envoyer l’image"}
                fieldset{
                    legend{"Apparence"}
                    label{"Couleur" input name="color" type="color" value=(color);}
                    label{"Zoom" input type="range" min="0.7" max="2.5" step="0.01" value=(zoom) name="zoom";}
                    label{"Position horizontale" input type="range" min="-100" max="100" value=(x) name="offsetX";}
                    label{"Position verticale" input type="range" min="-100" max="100" value=(y) name="offsetY";}
                }
                button name="action" value="frame"{"Enregistrer le cadrage"}
                button.secondary name="action" value="reset"{@if team{"Choisir un nouvel emoji au hasard"}@else{"Réinitialiser mon avatar"}}
            }
        }
    })
}

pub(super) async fn page(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let mut tx = app.config.pool.begin().await?;
    let row=sqlx::query(r#"SELECT id,"identitySource","identitySubjectId","isSuperAdmin",'Mon avatar' AS name,"avatarColor" as color,CASE WHEN "avatarImage" IS NULL THEN 'EMOJI' ELSE 'IMAGE' END AS kind,"avatarEmoji" AS value,
        "avatarZoom","avatarOffsetX","avatarOffsetY","notifyDecisions","notifyApprovals","notifyReminders" FROM "User" WHERE id=$1 AND "organizationId"=$2"#).bind(&u.id).bind(&u.org).fetch_one(&mut *tx).await?;
    let client = app.config.environment == "dev" && app.config.authority == Authority::Client;
    let shared = client
        && row.try_get::<&str, _>("identitySource")? == "shared"
        && row.try_get::<Option<&str>, _>("identitySubjectId")?.is_some();
    let local = client
        && row.try_get::<&str, _>("identitySource")? == "local"
        && row.try_get::<Option<&str>, _>("identitySubjectId")?.is_none()
        && !row.try_get::<bool, _>("isSuperAdmin")?;
    let scope = pictures::Scope::load(&mut tx, &u).await?;
    let teams = scope.teams(&mut tx, &u, None).await?;
    let delegations = delegations::panel(&mut tx, &u, &Default::default(), "").await?;
    tx.commit().await?;
    let notify = [
        ("notifyDecisions", "Décisions sur mes demandes"),
        ("notifyApprovals", "Demandes à valider et annulations"),
        ("notifyReminders", "Rappels et informations d’équipe"),
    ];
    Ok(pages::layout(
        "Mon profil",
        html! {
            h1{"Mon profil"}
            p{a href="/api/v1/me/export" download{"Télécharger mes données personnelles (.json)"}}
            section{h2{(&u.first)" "(&u.last)} p{(&u.email)} @if shared{
                    p{"Votre mot de passe se change dans l’environnement principal."}
                    form action="/__tempo/environment/prod" method="post"{button{"Aller dans l’environnement principal"}}
                }@else{a href="/mot-de-passe-provisoire"{"Changer mon mot de passe"}}
                @if local{
                    h3{"Rattacher mon identité de l’environnement principal"}
                    form action="/profil/identite" method="post"{
                        label{"Identifiant" input type="text" name="login" maxlength="320" minlength="3" required autocomplete="username";}
                        label{"Mot de passe" input type="password" name="password" maxlength="200" required autocomplete="current-password";}
                        button{"Rattacher mon compte"}
                    }
                }
                (avatar(&row,false)?)
            }
            (appearance::picker())
            section{
                h2{"Anniversaire"}
                form method="post" action="/profil"{
                    label{"Date de naissance" input type="date" name="birthDate" max=(chrono::Utc::now().with_timezone(&u.zone).date_naive()) value=(u.birth.as_deref().unwrap_or(""));}
                    label{input type="checkbox" name="birthdayVisible" value="true" checked[u.birthday_visible];" Montrer le jour et le mois à mon équipe"}
                    button name="action" value="birthday"{"Enregistrer la date"}
                }
            }
            section{h2{"Notifications"}
                form method="post" action="/profil"{
                    @for (key,label) in notify{label{input type="checkbox" name=(key) value="true" checked[row.try_get::<bool,_>(key)?];" "(label)}}
                    button name="action" value="notifications"{"Enregistrer mes préférences"}
                }
            }
            section{
            h2{"Mon décompte de pointage"}
            form method="get" action="/api/v1/me/attendance-statement"{
                label{"Du" input type="date" name="from" required;}
                label{"Au inclus · 31 jours maximum" input type="date" name="to" required;}
                button{"Télécharger mon décompte (.csv)"}
            }
        }
        (delegations)
        @if !teams.is_empty(){section{h2{"Avatars des équipes"} @for team in teams{(avatar(&team,true)?)}}}
        },
        true,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Edit {
    action: String,
    birth_date: Option<String>,
    #[serde(default)]
    birthday_visible: bool,
    #[serde(default)]
    notify_decisions: bool,
    #[serde(default)]
    notify_approvals: bool,
    #[serde(default)]
    notify_reminders: bool,
}
pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Edit>,
) -> Result<Redirect> {
    let u = User::require(u)?;
    let mut tx = app.config.pool.begin().await?;
    acl::effective(&mut tx, &u).await?;
    let invalid = || Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_profile", "Préférences invalides.");
    match f.action.as_str() {
        "birthday" => {
            let value = f.birth_date.ok_or_else(invalid)?;
            let date = value.trim();
            let today = chrono::Utc::now().with_timezone(&u.zone).date_naive().to_string();
            if let Some(msg) = crate::people::birth_date_validation_error(date, &today) {
                return Err(Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_birth_date", msg));
            }
            let visible = !date.is_empty() && f.birthday_visible;
            sqlx::query(r#"UPDATE "User" SET "birthDate"=NULLIF($3,''),"birthdayVisible"=$4,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2"#)
                .bind(&u.id).bind(&u.org).bind(date).bind(visible).execute(&mut *tx).await?;
            notify::audit(
                &mut tx,
                &u.org,
                Some(&u.id),
                "user.update_birth_date",
                "user",
                &u.id,
                json!({"configured":!date.is_empty(),"visibleToTeam":visible}),
            )
            .await?;
        }
        "notifications" => {
            sqlx::query(r#"UPDATE "User" SET "notifyDecisions"=$3,"notifyApprovals"=$4,"notifyReminders"=$5,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2"#)
                .bind(&u.id).bind(&u.org).bind(f.notify_decisions).bind(f.notify_approvals).bind(f.notify_reminders).execute(&mut *tx).await?;
        }
        _ => return Err(invalid()),
    }
    tx.commit().await?;
    Ok(Redirect::to("/profil"))
}
