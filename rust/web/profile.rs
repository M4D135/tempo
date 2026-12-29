use super::*;
use axum::{Form, response::Redirect};
use maud::{Markup, html};
use serde::Deserialize;
use sqlx::{Row, postgres::PgRow};

pub(super) fn portrait(row: &PgRow, team: bool) -> Result<Markup> {
    portrait_for(row, team, false)
}
pub(super) fn menu_portrait(row: &PgRow) -> Result<Markup> {
    portrait_for(row, false, true)
}
pub(super) fn initials(name: &str) -> String {
    name.split_whitespace().take(2).filter_map(|word| word.chars().next()).flat_map(char::to_uppercase).collect()
}

#[test]
fn avatar_uses_the_first_two_initials_after_reset() {
    assert_eq!(initials("Éva  de Mûr"), "ÉD");
    assert_eq!(initials("lou"), "L");
}

fn portrait_for(row: &PgRow, team: bool, menu: bool) -> Result<Markup> {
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
    if menu && !emoji.is_empty() && zoom == 1.0 && x == 0 && y == 0 {
        return Ok(html! {
            i.portrait.menu-portrait data-color=(&color) aria-hidden="true"{
                svg width="32" height="32"{
                    rect width="32" height="32" fill={"color-mix(in srgb, "(color)" 30%, var(--sunken))"}{}
                }
                i{(&emoji)}
            }
        });
    }
    let picture = if team { format!("/team-avatars/{id}") } else { format!("/avatars/{id}") };
    let transform = format!("translate({} {}) scale({zoom}) translate(-50 -50)", 50 + x, 50 + y);
    Ok(html! {
                svg.portrait.emoji-face[!image && !emoji.is_empty()].initials[!image && emoji.is_empty()] data-color=(&color) width="60" height="60" viewBox="0 0 100 100" aria-hidden="true"{
                    rect width="100" height="100" fill=(color){}
                    g transform=(transform){
                        @if image {image width="100" height="100" preserveAspectRatio="xMidYMid slice" href=(picture){}}
                        text x="50" y="52" text-anchor="middle" dominant-baseline="central" font-size="72" display=[image.then_some("none")] fill="white" {
                          @if emoji.is_empty(){(initials(&name))}@else{(&emoji)}
                        }
                    }
                }
    })
}

// Données du catalogue Unicode Emoji 17 de TEMPO, extraites de unicode-emoji 2.8.0.
// La licence des données se trouve dans emoji/LICENSE.
pub(super) async fn catalog() -> impl IntoResponse {
    (
        [
            (header::CONTENT_TYPE, "text/tab-separated-values; charset=utf-8"),
            (header::CACHE_CONTROL, "public, max-age=86400"),
        ],
        include_str!("emoji/catalog.tsv"),
    )
}
fn library() -> Markup {
    html! {
        div.library hidden{
            div.emoji-search{
                div{h3{"Choisir un emoji"}p{"Catalogue Unicode complet, variantes et drapeaux compris."}}
                label{(icons::icon("Search")) input type="search" aria-label="Rechercher un emoji" placeholder="Rechercher un emoji" maxlength="80";}
            }
            div.groups{
                button.secondary type="button" data-group="" aria-pressed="true"{"✨ Sélection"}
                @for (id,name) in include_str!("emoji/groups.tsv").lines().filter_map(|line|line.split_once('\t')){
                    button.secondary type="button" data-group=(id) aria-pressed="false"{(name)}
                }
            }
            div.emoji-panel{
                div.selection{
                    @for line in include_str!("emoji/selection.tsv").lines(){
                        @let mut fields=line.split('\t');
                        h3{(fields.next().unwrap_or_default())}
                        p{(fields.next().unwrap_or_default())}
                        div.faces{@for glyph in fields{
                            button.secondary type="button" data-emoji=(glyph) aria-label=(format!("Choisir {glyph}")){(glyph)}
                        }}
                    }
                }
                p.results-count role="status"{}
                div.results.faces{}
                button.secondary.more type="button" hidden{"Afficher plus"}
            }
        }
    }
}

pub(super) fn avatar(row: &PgRow, team: bool, expanded: bool) -> Result<Markup> {
    let avatar = portrait(row, team)?;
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
    // Garder le pas du studio d’origine sans arrondir un cadrage déjà enregistré au centième.
    let zoom_step = if (zoom * 20.).fract() == 0. { "0.05" } else { "0.01" };
    let action = if team { format!("/profil/equipes/{id}/avatar") } else { "/profil/avatar".into() };
    Ok(html! {
        details.avatar open[expanded]{
            summary{
                (avatar)
                (name)
            }
            form method="post" action=(action) enctype="multipart/form-data"{
                div.studio{
                    div{
                        div.preview role="group" tabindex="-1" data-color=(&color) aria-label="Aperçu de l’avatar. Faites glisser pour le repositionner."{
                            div.preview-frame{
                                svg.aura aria-hidden="true" width="128" height="128" viewBox="0 0 128 128"{circle cx="64" cy="64" r="64" fill=(&color){}}
                                div.preview-crop.personal[!team] aria-hidden="true" data-emoji=(&emoji) data-x={(x)"%"} data-y={(y)"%"} data-zoom=(zoom){(avatar)}
                            }
                        }
                        p{(icons::icon("Move"))" Glissez pour cadrer"}
                    }
                    div.frame-controls{
                        label{(icons::icon("ZoomIn"))" Zoom " output{((zoom*100.).round() as i32)" %"} input type="range" min="0.7" max="2.5" step=(zoom_step) value=(zoom) name="zoom";}
                        label{"Horizontal" input type="range" min="-100" max="100" value=(x) name="offsetX";}
                        label{"Vertical" input type="range" min="-100" max="100" value=(y) name="offsetY";}
                        div.frame-actions{
                            button.secondary.recenter type="button" hidden{(icons::icon("RotateCcw"))" Recentrer"}
                            button name="action" value="frame"{(icons::icon("Check"))"Enregistrer le cadrage"}
                        }
                    }
                }
                fieldset{legend{"Couleur"}
                    div.colors hidden{
                        @for shade in include_str!("emoji/colors.txt").lines(){
                            button.secondary type="button" data-color=(shade) title=(shade) aria-label=(format!("Couleur {shade}")){
                                svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true"{circle cx="16" cy="16" r="16" fill=(shade){}}
                            }
                        }
                    }
                    label{"Libre" input name="color" type="color" value=(color);}
                }
                div.avatar-upload{
                    label{(icons::icon("ImageUp"))"Importer une image"
                        input type="file" name="avatar" accept="image/png,image/jpeg,image/webp,image/gif";}
                    button name="action" value="image"{(icons::icon("Check"))"Utiliser cette image"}
                    button.secondary name="action" value="reset"{(icons::icon("Trash2"))@if team{"Réattribuer un emoji"}@else{"Revenir aux initiales"}}
                }
                p.file-hint{"PNG, JPEG, WebP ou GIF animé, 5 Mo maximum. Le cadrage reste modifiable."}
                p.image-status role="status"{}
                (library())
                div.avatar-apply{
                    div.custom-emoji{
                        input name="emojiValue" aria-label="Emoji personnalisé" placeholder="Ou collez directement un emoji" maxlength="32" value=(emoji);
                        button.secondary.preview-emoji type="button" hidden disabled{"Aperçu"}
                    }
                    button name="action" value="emoji"{(icons::icon("Check"))"Utiliser cet emoji"}
                }
            }
        }
    })
}

pub(super) async fn page(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    h: HeaderMap,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let mut tx = app.config.pool.begin().await?;
    let row=sqlx::query(r#"SELECT id,"identitySource","identitySubjectId","isSuperAdmin",COALESCE("displayName","firstName"||' '||"lastName") AS name,"avatarColor" as color,CASE WHEN "avatarImage" IS NULL THEN 'EMOJI' ELSE 'IMAGE' END AS kind,"avatarEmoji" AS value,
        "avatarZoom","avatarOffsetX","avatarOffsetY","notifyDecisions","notifyApprovals","notifyReminders","calendarView","calendarTeamId",
        (SELECT name FROM "Team" t WHERE t.id=u."primaryTeamId" AND t."organizationId"=u."organizationId") AS team,
        (SELECT name FROM "Site" s WHERE s.id=u."siteId" AND s."organizationId"=u."organizationId") AS site,
        (SELECT name FROM "WorkSchedule" s WHERE s.id=u."workScheduleId" AND s."organizationId"=u."organizationId") AS schedule,
        (SELECT concat_ws(' ',m."firstName",m."lastName") FROM "User" m WHERE m.id=u."managerId" AND m."organizationId"=u."organizationId" AND m."deletedAt" IS NULL) AS manager,
        (SELECT string_agg(r.name,', ' ORDER BY a."createdAt",a.id) FROM "UserAclRole" a JOIN "AclRole" r ON r.id=a."roleId" WHERE a."userId"=u.id AND r."organizationId"=u."organizationId") AS roles
        FROM "User" u WHERE u.id=$1 AND u."organizationId"=$2"#).bind(&u.id).bind(&u.org).fetch_one(&mut *tx).await?;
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
    let calendar =
        calendarpage::preferences(&mut tx, &u, &h, row.try_get("calendarView")?, row.try_get("calendarTeamId")?)
            .await?;
    let role = match u.role.as_str() {
        "ADMIN" => "Administrateur",
        "MANAGER" => "Manager",
        "AUDITOR" => "Auditeur",
        _ => "Employé",
    };
    let field = |key: &str| row.try_get::<Option<&str>, _>(key);
    let delegations = delegations::panel(&mut tx, &u, &Default::default(), "").await?;
    tx.commit().await?;
    let notify = [
        ("notifyDecisions", "Décisions sur mes demandes"),
        ("notifyApprovals", "Demandes à valider et annulations"),
        ("notifyReminders", "Rappels et informations d’équipe"),
    ];
    Ok(pages::layout(
        "Profil",
        html! {
            h1{"Profil et préférences"}
            p{"Personnalisez votre affichage et gardez vos informations à jour."}
            nav.profile-sections aria-label="Sections du profil"{
                a href="#profil-apparence"{"Apparence"} a href="#profil-theme"{"Thème et police"}
                @if !calendar.0.is_empty(){a href="#profil-calendrier"{"Calendrier"}}
                a href="#profil-informations"{"Informations"} a href="#profil-notifications"{"Notifications"}
                a href="#profil-donnees"{"Vos données"}
                @if !delegations.0.is_empty(){a href="#profil-delegations"{"Délégations"}}
                a href="#profil-securite"{"Sécurité"}
            }
            section.profile-card{
                div.identity{(menu_portrait(&row)?) div{h2{(&u.first)" "(&u.last)} p{(&u.email)} b{(field("roles")?.unwrap_or(role))}}}
                dl{
                    div{dt{"Équipe"}dd{(field("team")?.unwrap_or("—"))}}
                    div{dt{"Responsable hiérarchique"}dd{(field("manager")?.unwrap_or("—"))}}
                    div{dt{"Rythme de travail"}dd{(field("schedule")?.unwrap_or("Temps plein (par défaut)"))}}
                    div{dt{"Site"}dd{a href="/agences"{(field("site")?.unwrap_or("Sites et agences"))}}}
                }
            }
            div.appearance-options{
                section id="profil-apparence"{
                    div.profile-heading{(icons::icon("Palette"))
                        div{h2{"Avatar et couleur"}p{"Vos repères dans le calendrier et sur l’accueil."}}}
                    (avatar(&row,false,true)?)
                }
                div id="profil-theme"{(appearance::picker())}
            }
            (calendar)
            section id="profil-informations"{
                h2{"Informations personnelles"}
                form method="post" action="/profil"{
                    label{"Date de naissance" input type="date" name="birthDate" max=(chrono::Utc::now().with_timezone(&u.zone).date_naive()) value=(u.birth.as_deref().unwrap_or(""));}
                    label{input type="checkbox" name="birthdayVisible" value="true" checked[u.birthday_visible];" Montrer le jour et le mois à mon équipe"}
                    button name="action" value="birthday"{"Enregistrer la date"}
                }
            }
            section id="profil-notifications"{h2{"Notifications"}
                form method="post" action="/profil"{
                    @for (key,label) in notify{label{input type="checkbox" name=(key) value="true" checked[row.try_get::<bool,_>(key)?];" "(label)}}
                    button name="action" value="notifications"{"Enregistrer mes préférences"}
                }
            }
            section id="profil-donnees"{
            h2{"Vos données"}
            p{a href="/api/v1/me/export" download{"Télécharger mes données personnelles (.json)"}}
            h2{"Mon décompte de pointage"}
            form method="get" action="/api/v1/me/attendance-statement"{
                label{"Du" input type="date" name="from" required;}
                label{"Au inclus · 31 jours maximum" input type="date" name="to" required;}
                button{"Télécharger mon décompte (.csv)"}
            }
        }
        (delegations)
        section id="profil-securite"{
            h2{"Sécurité"}
            @if shared{
                    p{"Votre mot de passe se change dans l’environnement principal."}
                    form action="/__tempo/environment/prod" method="post"{button{"Aller dans l’environnement principal"}}
                }@else{h2{"Changer mon mot de passe"} (pages::password_fields())}
                @if local{
                    h3{"Rattacher mon identité de l’environnement principal"}
                    form action="/profil/identite" method="post"{
                        label{"Identifiant" input type="text" name="login" maxlength="320" minlength="3" required autocomplete="username";}
                        label{"Mot de passe" input type="password" name="password" maxlength="200" required autocomplete="current-password";}
                        button{"Rattacher mon compte"}
                    }
                }
        }
        @if !teams.is_empty(){section{h2{"Avatars des équipes"} @for team in teams{(avatar(&team,true,false)?)}}}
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

#[test]
fn catalog_matches_the_avatar_editor_and_server_validation() {
    use std::collections::HashSet;
    let groups =
        include_str!("emoji/groups.tsv").lines().map(|line| line.split_once('\t').unwrap().0).collect::<HashSet<_>>();
    let mut glyphs = HashSet::new();
    for line in include_str!("emoji/catalog.tsv").lines() {
        let mut fields = line.split('\t');
        assert!(groups.contains(fields.next().unwrap()));
        let glyph = fields.next().unwrap();
        assert!(glyphs.insert(glyph));
        assert_eq!(crate::people::normalize_avatar_emoji(glyph).unwrap(), glyph);
        assert!(fields.next().is_some_and(|s| !s.is_empty()));
        assert!(fields.next().is_some_and(|s| s.contains(&glyph.to_lowercase())));
        assert_eq!(fields.next(), None);
    }
    assert_eq!(glyphs.len(), 3944);
    for line in include_str!("emoji/selection.tsv").lines() {
        for glyph in line.split('\t').skip(2) {
            assert_eq!(crate::people::normalize_avatar_emoji(glyph).unwrap(), glyph);
        }
    }
}
