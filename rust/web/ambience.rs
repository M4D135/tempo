use super::{fields::Fields, *};
use crate::celebrations as joy;
use axum::{Form, response::Redirect};
use chrono::{NaiveDate, Utc};
use maud::{Markup, html};
use sqlx::PgConnection;
const PATH: &str = "/admin/ambiances";
pub(super) async fn legacy() -> Redirect {
    Redirect::temporary(PATH)
}
async fn read(tx: &mut PgConnection, org: &str) -> Result<Value> {
    let s: Option<Value> = sqlx::query_scalar(r#"SELECT settings->'celebrations' FROM "Organization" WHERE id=$1"#)
        .bind(org)
        .fetch_one(tx)
        .await?;
    Ok(joy::settings(&s.unwrap_or_default()))
}
fn denied() -> Problem {
    Problem::denied("Accès réservé à l’administration des ambiances.")
}
pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Fields>,
) -> Result<Redirect> {
    let u = User::require(u)?;
    store::serializable(&app.config.pool,&(u,f),|tx,(u,f)|Box::pin(async move{
        if !acl::effective(tx,u).await?.contains("user.manage"){return Err(denied())}
        let mut s=read(tx,&u.org).await?;
        match f.get("action"){
            "birthday"=>{
                s["birthdayEmoji"]=json!(f.get("birthdayEmoji"));
                s["birthdayColor"]=json!(f.get("birthdayColor"));
                s["seasonDensity"]=json!(f.get("seasonDensity"));
                for k in ["birthdaySelfCard","birthdayTeamAlert","seasonsEnabled"]{s[k]=json!(f.enabled(k))}
            }
            "moment"=>{
                let id=f.get("id");
                if !joy::CATALOG.iter().any(|m|m.id==id){return Err(denied())}
                let glyphs=joy::glyphs(f.get("glyphs"));
                let accent=crate::daily::normalize_hex_color(Some(f.get("accent"))).map_err(planstore::domain)?;
                s["ambience"][id]=json!({"enabled":f.enabled("enabled"),"accent":accent,"glyphs":glyphs});
            }
            "reset"=>{s["ambience"]=json!({});}
            _=>return Err(denied())
        }
        let after=joy::normalize(&s).map_err(planstore::domain)?;
        sqlx::query(r#"UPDATE "Organization" SET settings=jsonb_set(settings,'{celebrations}',$2::jsonb,true),"updatedAt"=now() WHERE id=$1"#)
           .bind(&u.org).bind(&after).execute(&mut *tx).await?;
        notify::audit(tx,&u.org,Some(&u.id),"celebrations.update","organization",&u.org,json!({"after":after})).await
    })).await?;
    Ok(Redirect::to(PATH))
}
pub(super) async fn page(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let mut tx = app.config.pool.acquire().await?;
    let p = acl::effective(&mut tx, &u).await?;
    let admin = p.contains("user.manage");
    let daily = p.contains("daily-message.manage.team") || p.contains("daily-message.manage.all");
    if !admin && !daily {
        return Err(denied());
    }
    let s = read(&mut tx, &u.org).await?;
    let features = store::organization_features(&mut tx, &u.org).await?;
    let holidays = p.contains("holiday.manage");
    let zone = if holidays {
        holidayadmin::org_zone(&mut tx, &u.org).await?.as_deref().and_then(crate::school::SchoolHolidayZone::parse)
    } else {
        None
    };
    Ok(pages::layout(
        "Ambiances & célébrations",
        html! {
            (crate::web::pages::back_to_admin())h1{"Ambiances & célébrations"}
            p{"Personnalisez les célébrations et les décors. Leur activation se règle dans Fonctionnalités."}
            @if admin{
                link rel="stylesheet" href="/ambiances.css";
                section.record.ambience-intro{
                    h2{"Activer les outils de Tempo"}
                    p{"Les activations sont centralisées pour l’entreprise et les équipes. La messagerie est actuellement "@if features.enabled["messaging"]{"activée."}@else{"désactivée."}}
                    a href="/admin/fonctionnalites"{"Ouvrir Fonctionnalités"(icons::icon("ArrowRight"))}
                }
            }
            div.ambience-links{
                @if daily{
                    a href="/admin/messages-du-jour"{
                        strong{"Messages du jour"}span{ @if features.enabled["daily_messages"]{"Activé"}@else{"Désactivé"} }(icons::icon("ArrowRight"))
                        small{"Catalogue, configuration par équipe, apparence du bandeau et interrupteur."}
                    }
                }
                @if holidays{
                    a href="/admin/feries"{
                        strong{"Vacances scolaires"}span{(zone.map_or("Désactivé",|z|z.label()))}(icons::icon("ArrowRight"))
                        small{"Zone A/B/C/Corse, génération officielle, périodes manuelles."}
                    }
                }
            }
            @if admin{
                h2{"Célébrations"}
                form.record id="celebrations" method="post" action=(PATH){
                    div{
                        label for="birthday-symbol"{"Emoji d’anniversaire"}
                        div.glyph-picker hidden{
                            @for emoji in ["🎂","🎉","🥳","🎈","🧁","🎁","✨","🎊"]{
                                button.secondary type="button" aria-label=(format!("Emoji {emoji}")) data-symbol=(emoji){(emoji)}
                            }
                        }
                        input id="birthday-symbol" name="birthdayEmoji" aria-describedby="birthday-help" value=(s["birthdayEmoji"].as_str().unwrap_or_default());
                        small id="birthday-help"{"Affiché sur la carte du jour J et l’alerte collègues."}
                    }
                    div.birthday-ink data-default="#f59e0b"{
                        label for="birthday-color"{"Couleur d’accent"}
                        div{
                            input type="color" aria-label="Couleur d’accent des anniversaires" value=(s["birthdayColor"].as_str().unwrap_or("#f59e0b")) hidden;
                            input id="birthday-color" name="birthdayColor" value=(s["birthdayColor"].as_str().unwrap_or_default()) placeholder="Teinte solaire du thème (défaut)";
                            button.secondary type="button" hidden{"Défaut"}
                        }
                        small{"Bordures et fonds des deux éléments d’anniversaire."}
                    }
                    @for (k,label,help) in [
                        ("birthdaySelfCard","Carte du jour J","La personne concernée voit une carte décorée le jour de son anniversaire."),
                        ("birthdayTeamAlert","Alerte collègues","« Pensez à leur souhaiter » pour les anniversaires rendus visibles du périmètre — prénoms uniquement, jamais l’âge."),
                        ("seasonsEnabled","Décorations saisonnières","Halo coloré statique et cadré en haut de l’accueil (Noël, Pâques, saisons…), sans pictogramme derrière les contenus.") ]{
                        label.celebration-row{span{strong{(label)}small{(help)}}input type="checkbox" role="switch" name=(k) checked[s[k]==true];}
                    }
                    div.season-density.celebration-row{
                        span{strong{"Intensité du décor"}small{"Discrète atténue encore les halos et les lignes d’accent."}}
                        div.season-density-options role="radiogroup" aria-label="Intensité du décor"{
                            label.season-density-option{input type="radio" name="seasonDensity" value="normal" checked[s["seasonDensity"]!="subtle"];span{"Normale"}}
                            label.season-density-option{input type="radio" name="seasonDensity" value="subtle" checked[s["seasonDensity"]=="subtle"];span{"Discrète"}}
                        }
                    }
                    button name="action" value="birthday"{"Enregistrer les célébrations"}
                    (card(&s,&u.first))
                }
                h2{"Laboratoire des ambiances"}
                p{"Désactiver une fête conserve le décor de la saison. Désactiver la saison retire ce décor."}
                @for m in joy::CATALOG.iter(){
                    @let o=&s["ambience"][&m.id];
                    details{summary{(&m.motif)" "(&m.label) @if o["enabled"]==false{" · désactivé"}}
                        (sample(m,&s))
                        form.form method="post" action=(PATH){
                            input type="hidden" name="id" value=(&m.id);
                            label{input type="checkbox" name="enabled" checked[o["enabled"]!=false];"Activer"}
                            label{"Jusqu’à quatre emojis" input name="glyphs" placeholder=(m.glyphs.join(" ")) value=(glyphs(o).join(" "));}
                            label{"Couleur d’accent" input name="accent" placeholder=(&m.palette.accent) value=(o["accent"].as_str().unwrap_or_default());}
                            button name="action" value="moment"{"Enregistrer cette ambiance"}
                        }
                    }
                }
                details{summary{"Réinitialiser les décors"}form method="post" action=(PATH){button name="action" value="reset"{"Rétablir les 26 ambiances d’origine"}}}
            }
        },
        true,
    ))
}
fn glyphs(o: &Value) -> Vec<&str> {
    o["glyphs"].as_array().into_iter().flatten().filter_map(Value::as_str).collect()
}
fn card(s: &Value, first: &str) -> Markup {
    html! {section.birthday{strong{span{(s["birthdayEmoji"].as_str().unwrap_or("🎂"))}" Joyeux anniversaire, "(first)" !"}}}
}
fn badge(m: &joy::Moment) -> Markup {
    let icon = match m.id.as_str() {
        "easter" | "may-day" | "school-spring" | "spring" => "Flower2",
        "ascension" => "CloudSun",
        "national" | "victory" | "armistice" => "Flag",
        "christmas" => "TreePine",
        "toussaint" | "school-autumn" | "autumn" => "Leaf",
        "epiphany" => "Crown",
        "valentine" => "Heart",
        "music" => "Music2",
        "back-to-school" => "Pencil",
        "school-winter" | "winter" => "Snowflake",
        "school-summer" | "summer" => "Sun",
        "new-year" => "PartyPopper",
        _ if m.kind == "holiday-festive" => "PartyPopper",
        _ => "Sparkles",
    };
    html! {
        span.ambience-badge data-ambience-badge=(&m.id){
            span.ambience-badge__mark aria-hidden="true"{(icons::icon(icon))}
            span{(&m.label)}
        }
        span.ambience aria-hidden="true"{
            span.ambience__wash{}
            @for side in ["start","end"] {span.ambience__halo.(format!("ambience__halo--{side}")){}}
            @for side in ["start","end"] {span.ambience__arc.(format!("ambience__arc--{side}")){}}
        }
    }
}

fn sample(m: &joy::Moment, s: &Value) -> Markup {
    let mut chars = glyphs(&s["ambience"][&m.id]);
    if chars.is_empty() {
        chars = m.glyphs.iter().map(String::as_str).collect()
    }
    html! {section.moment.(format!("moment-{}",m.id)){
        strong{(&m.motif)" "(&m.label)}
        @if m.particles{span aria-hidden="true"{@for ch in chars{i{(ch)}}}}
    }}
}
async fn season(
    tx: &mut PgConnection,
    u: &User,
    day: NaiveDate,
    school_holidays: bool,
    s: &Value,
) -> Result<Option<&'static joy::Moment>> {
    let school = if school_holidays {
        sqlx::query_scalar::<_,String>(r#"SELECT p.name FROM "SchoolHolidayPeriod" p JOIN "Organization" o ON o.id=p."organizationId" AND p.zone=o."schoolHolidaysZone"
            WHERE p."organizationId"=$1 AND p."startDate"<=$2 AND p."endDate">=$2 ORDER BY p."startDate",p.id LIMIT 1"#)
            .bind(&u.org).bind(day.to_string()).fetch_optional(tx).await?
    } else {
        None
    };
    Ok(if s["seasonsEnabled"] == true { joy::today(day, school.as_deref(), &s["ambience"]) } else { None })
}
pub(super) async fn dashboard(c: &Config, u: &User) -> Result<Markup> {
    let mut tx = c.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    let features = store::organization_features(&mut tx, &u.org).await?;
    let s = read(&mut tx, &u.org).await?;
    let day: NaiveDate = Utc::now().with_timezone(&u.zone).date_naive();
    let moment = if features.enabled["seasonal_ambience"] {
        season(&mut tx, u, day, features.enabled["school_holidays"], &s).await?
    } else {
        None
    };
    let birthday = features.enabled["birthdays"];
    let own= birthday && s["birthdaySelfCard"]==true && sqlx::query_scalar::<_,bool>(r#"SELECT EXISTS(SELECT FROM "User" WHERE "organizationId"=$1 AND id=$2 AND right("birthDate",5)=to_char($3::date,'MM-DD'))"#)
        .bind(&u.org).bind(&u.id).bind(PgCivil(day)).fetch_one(&mut *tx).await?;
    let others = if birthday && s["birthdayTeamAlert"] == true {
        sqlx::query_scalar::<_,String>(r#"WITH members AS (
           SELECT a.id AS person,t.id AS team FROM "User" a JOIN "Team" t ON a."primaryTeamId"=t.id AND t.active AND t."organizationId"=$1 WHERE a."organizationId"=$1
           UNION SELECT m."userId",t.id FROM "TeamMembership" m JOIN "Team" t ON t.id=m."teamId" AND t."organizationId"=$1 AND t.active
           WHERE (m."startDate" IS NULL OR m."startDate"::date<=$3) AND (m."endDate" IS NULL OR m."endDate"::date>=$3)
        ) SELECT coalesce(nullif(a."displayName",''),a."firstName") FROM "User" a WHERE a."organizationId"=$1 AND a.status='ACTIVE' AND a."deletedAt" IS NULL AND a.id<>$2
          AND a."birthdayVisible" AND right(a."birthDate",5)=to_char($3::date,'MM-DD') AND EXISTS(
          SELECT FROM members m JOIN members n USING(team) WHERE m.person=$2 AND n.person=a.id) ORDER BY a."firstName",a."lastName",a.id"#)
          .bind(&u.org).bind(&u.id).bind(PgCivil(day)).fetch_all(&mut *tx).await?
    } else {
        vec![]
    };
    tx.commit().await?;
    Ok(html! {
        @if own || moment.is_some(){link rel="stylesheet" href="/ambiances.css";}
        @if let Some(m)=moment{(badge(m))}
        @if own{(card(&s,&u.first))}
        @if !others.is_empty(){p{(s["birthdayEmoji"].as_str().unwrap_or("🎂"))" Pensez à souhaiter un bon anniversaire à "(others.join(", "))" !"}}
    })
}
pub(super) async fn style(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = User::require(u)?;
    let mut tx = app.config.pool.begin().await?;
    let s = read(&mut tx, &u.org).await?;
    let flags = store::organization_features(&mut tx, &u.org).await?;
    let moment = if flags.enabled["seasonal_ambience"] {
        let day = Utc::now().with_timezone(&u.zone).date_naive();
        season(&mut tx, &u, day, flags.enabled["school_holidays"], &s).await?
    } else {
        None
    };
    tx.commit().await?;
    let mut css = String::from(
        ".birthday,.moment{padding:1rem 1.3rem;margin-block:1rem;position:relative;overflow:hidden;border-radius:.9rem}.moment span{float:right}.moment i{display:inline-block;font-style:normal;margin-inline:.4rem}.moment i:nth-child(even){animation-delay:-3s;animation-direction:alternate-reverse}.moment i:nth-child(3){animation-delay:-5s}",
    );
    let card = s["birthdayColor"].as_str().unwrap_or("#eeb651");
    css += &format!(".birthday{{border-left:6px solid {card};background:{card}18}}");
    for m in joy::CATALOG.iter() {
        let o = &s["ambience"][&m.id];
        let id = &m.id;
        let [a, b] = &m.palette.wash;
        if moment.is_some_and(|active| active.id == *id) {
            let mut strength = match m.kind.as_str() {
                "holiday-solemn" => 0.42,
                "season" => 0.68,
                _ => 0.78,
            };
            if s["seasonDensity"] == "subtle" {
                strength *= 0.58;
            }
            let (accent, wash, line) = if let Some(accent) = o["accent"].as_str() {
                let peak = format!("color-mix(in srgb,{accent} 45%,white)");
                let mix = |color: &str, n: u8| format!("color-mix(in srgb,{color} {n}%,transparent)");
                let line = format!("linear-gradient(90deg,{0},{1},{0})", mix(accent, 14), mix(&peak, 30));
                (accent, [mix(accent, 8), mix(&peak, 6)], line)
            } else {
                (m.palette.accent.as_str(), m.palette.wash.clone(), m.palette.hairline.clone())
            };
            let [start, end] = wash;
            css += &format!(
                ".connected>header{{--hairline:{line}}}.greeting{{--ambience-accent:{accent};--ambience-strength:{strength:.2};--ambience-halo-opacity:{:.2};--ambience-arc-opacity:{:.2};--wash-start:{start};--wash-end:{end}}}",
                strength * 0.72,
                strength * 0.48
            );
        }
        let bg = if let Some(accent) = o["accent"].as_str() {
            format!(
                "linear-gradient(90deg,{accent}30,{accent}55,{accent}30) top/100% 2px no-repeat,linear-gradient(105deg,{accent}15,{accent}07)"
            )
        } else {
            format!("{} top/100% 2px no-repeat,linear-gradient(105deg,{a},{b})", m.palette.hairline)
        };
        let opacity = if s["seasonDensity"] == "subtle" { 0.4 } else { 0.85 };
        css +=
            &format!(".moment-{id}{{background:{bg}}}.moment-{id} span{{opacity:{}}}", (m.intensity * opacity).min(1.));
        if m.particles {
            let duration = m.motion.duration.iter().sum::<f64>() / 2.;
            let spin = m.motion.spin;
            let x = m.motion.sway;
            let y = match m.motion.direction.as_str() {
                "rise" => -1.6,
                "fall" => 1.6,
                _ => 0.4,
            };
            css += &format!(
                "@media(prefers-reduced-motion:no-preference){{.moment-{id} i{{animation:drift-{id} {duration}s ease-in-out infinite alternate}}}}@keyframes drift-{id}{{from{{transform:translate(0,{}rem) rotate({}deg)}}to{{transform:translate({x}rem,{y}rem) rotate({spin}deg)}}}}",
                -y, -spin
            );
        }
    }
    Ok(([(header::CONTENT_TYPE, "text/css; charset=utf-8")], css).into_response())
}
