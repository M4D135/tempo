//! Textes publiés par une organisation. Une adresse ambiguë n’affiche aucun contenu.
use super::help::inline;
use super::*;
use axum::{Form, extract::Query, response::Redirect};
use chrono::{DateTime, Utc};
use maud::{Markup, html};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use sqlx::PgConnection;

#[derive(Clone, Copy)]
struct Page {
    kind: &'static str,
    path: &'static str,
    title: &'static str,
    label: &'static str,
}
const PAGES: [Page; 2] = [
    Page {
        kind: "privacy",
        path: "/confidentialite",
        title: "Vos données personnelles",
        label: "Données personnelles",
    },
    Page {
        kind: "accessibility",
        path: "/accessibilite",
        title: "Déclaration d’accessibilité",
        label: "Accessibilité",
    },
];
impl Page {
    fn link(self, slug: &str) -> String {
        let query = url::form_urlencoded::Serializer::new(String::new()).append_pair("espace", slug).finish();
        format!("{}?{query}", self.path)
    }
    fn read(self, texts: &Value) -> Option<(&str, DateTime<Utc>)> {
        let v = &texts[self.kind];
        let body = v["body"].as_str()?;
        let date = v["updatedAt"].as_str()?.parse().ok()?;
        (!body.trim().is_empty() && body.encode_utf16().count() <= MAX).then_some((body, date))
    }
}
const MAX: usize = 20000;
fn normalize(raw: &str) -> Result<String> {
    let long = || Problem::rule(StatusCode::BAD_REQUEST, "legal_text_too_long", "Le texte dépasse 20 000 caractères.");
    if raw.encode_utf16().count() > 2 * MAX {
        return Err(long());
    }
    let mut clean = raw.replace("\r\n", "\n").replace('\r', "\n");
    clean.retain(|c| !c.is_ascii_control() || matches!(c, '\n' | '\t'));
    let mut text = String::new();
    for line in clean.split('\n') {
        let line = line.trim_end_matches([' ', '\t']);
        if line.is_empty() && text.ends_with("\n\n") {
            continue;
        }
        text.push_str(line);
        text.push('\n');
    }
    let text = text.trim();
    if text.encode_utf16().count() > MAX {
        return Err(long());
    }
    Ok(text.to_owned())
}
fn render(text: &str) -> Markup {
    enum Block<'a> {
        Heading(&'a str),
        Paragraph(Vec<&'a str>),
        List(Vec<&'a str>),
    }
    let mut blocks = Vec::new();
    let mut separate = true;
    for line in text.lines().map(str::trim) {
        if line.is_empty() {
            separate = true;
            continue;
        }
        match line.split_once(char::is_whitespace) {
            Some(("#" | "##" | "###", s)) => blocks.push(Block::Heading(s.trim())),
            Some(("-" | "*" | "•", s)) => {
                if !separate && let Some(Block::List(items)) = blocks.last_mut() {
                    items.push(s.trim())
                } else {
                    blocks.push(Block::List(vec![s.trim()]))
                }
            }
            _ => {
                if !separate && let Some(Block::Paragraph(lines)) = blocks.last_mut() {
                    lines.push(line)
                } else {
                    blocks.push(Block::Paragraph(vec![line]))
                }
            }
        }
        separate = false;
    }
    html! {@for block in blocks{
       @match block {
           Block::Heading(t)=>h2{(inline(t))},
           Block::Paragraph(lines)=>p{@for (i,line) in lines.iter().enumerate(){@if i!=0{br;}(inline(line))}},
           Block::List(items)=>ul{@for item in items{li{(inline(item))}}}
       }
    }}
}
#[derive(Deserialize, Default)]
#[serde(default)]
pub(super) struct Space {
    pub espace: String,
    pub retour: String,
}
pub(super) struct Organization {
    pub id: String,
    name: String,
    slug: String,
    zone: chrono_tz::Tz,
    texts: Value,
}
impl Organization {
    pub(super) fn request_link(&self) -> String {
        let q = url::form_urlencoded::Serializer::new(String::new()).append_pair("espace", &self.slug).finish();
        format!("/demande-compte?{q}")
    }
}
pub(super) async fn organization(tx: &mut PgConnection, code: &str) -> Result<Option<Organization>> {
    let code = code.trim().to_lowercase();
    if code.encode_utf16().count() > 200 || code.contains('\0') {
        return Ok(None);
    }
    let mut rows=sqlx::query_as::<_,(String,String,String,String,Value)>(r#"SELECT id,name,slug,timezone,coalesce(settings->'legalTexts','{}'::jsonb) FROM "Organization" WHERE $1='' OR slug=$1 ORDER BY "createdAt" LIMIT 2"#)
        .bind(code).fetch_all(tx).await?;
    if rows.len() != 1 {
        return Ok(None);
    }
    let (id, name, slug, timezone, texts) = rows.remove(0);
    Ok(Some(Organization { id, name, slug, zone: timezone.parse().unwrap_or(chrono_tz::Europe::Paris), texts }))
}
pub(super) fn links(org: &Organization) -> Markup {
    footer(&org.slug, &org.texts)
}
pub(super) fn footer(slug: &str, texts: &Value) -> Markup {
    html! { @for page in PAGES{ @if page.read(texts).is_some(){p{a.legal-link href=(page.link(slug)){(page.label)}}}} }
}
fn notice(slug: &str, texts: &Value) -> Option<(String, String, String)> {
    PAGES[0].read(texts)?;
    let link = PAGES[0].link(slug);
    let name = format!("tempo-texte-vu_{}", link.replace(|c: char| !c.is_ascii_alphanumeric() && c != '-', "_"));
    Some((link, name, texts["privacy"]["updatedAt"].as_str()?.to_owned()))
}
pub(super) fn hint(slug: &str, texts: &Value, h: &HeaderMap) -> Markup {
    html! {
        @if let Some((link,name,version))=notice(slug,texts)
            && calendarpage::cookie_value(h,&name).as_deref()!=Some(&version){
            aside.privacy role="note" id="privacy-note" data-cookie=(name) data-version=(version){
                span{"Votre organisation a publié une information sur vos données personnelles. " a href={(link)"&retour=%2Fpointage"}{"La consulter"}}
                button.secondary type="button" aria-label="Masquer ce lien" hidden{"×"}
            }
        }
    }
}
pub(super) async fn public(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    path: MatchedPath,
    Query(q): Query<Space>,
) -> Result<Response> {
    let mut conn = app.config.pool.acquire().await?;
    let Some(org) = organization(&mut conn, &q.espace).await? else { return Ok(pages::not_found()) };
    let page = PAGES[usize::from(path.as_str() == "/accessibilite")];
    let Some((body, at)) = page.read(&org.texts) else { return Ok(pages::not_found()) };
    let mut response = pages::layout(
        page.title,
        html! {
            nav aria-label="Accès à Tempo"{
                @if u.is_some(){
                    a href=(if q.retour=="/pointage"{"/pointage"}else{"/accueil"}){"Retour à Tempo"}
                }@else{
                    a href="/login"{"Se connecter"}
                    a href=(org.request_link()){"Demander un accès"}
                }
            }
            section{p{(org.name)}h1{(page.title)}p{"Mise à jour le "(at.with_timezone(&org.zone).format("%d/%m/%Y"))}(render(body))}
            (links(&org))
        },
        false,
    );
    if page.kind == "privacy"
        && let Some((_, name, version)) = notice(&org.slug, &org.texts)
    {
        let secure = if app.config.secure { "; Secure" } else { "" };
        let cookie =
            format!("{name}={}; Path=/; Max-Age=31536000; SameSite=Lax{secure}", clocking::url_encode(&version));
        response.headers_mut().append(header::SET_COOKIE, cookie.parse().map_err(|_| Problem::internal())?);
    }
    Ok(response)
}
async fn access(tx: &mut PgConnection, u: &User) -> Result<()> {
    if !acl::effective(tx, u).await?.contains("user.manage") {
        return Err(Problem::denied("La gestion des textes publics est réservée à l’administration."));
    }
    Ok(())
}
pub(super) async fn page(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let mut tx = app.config.pool.begin().await?;
    access(&mut tx, &u).await?;
    let (slug, texts) = sqlx::query_as::<_, (String, Value)>(
        r#"SELECT slug,coalesce(settings->'legalTexts','{}'::jsonb) FROM "Organization" WHERE id=$1"#,
    )
    .bind(&u.org)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(pages::layout(
        "Confidentialité et accessibilité",
        html! {
            (crate::web::pages::back_to_admin()) h1{"Confidentialité et accessibilité"}
            p{"Les textes publics de votre organisation. Une page et ses liens n’apparaissent qu’une fois le texte enregistré."}
            div.info-panel.public-copy{
                (icons::icon("Info"))
                div{strong{"Tempo ne fournit aucun texte par défaut"}
                "Ces textes engagent votre organisation : rédigez-les et faites-les valider par la personne responsable (direction, délégué à la protection des données, référent accessibilité). Tempo les affiche tels quels, sans en vérifier le contenu."}
            }
            @for page in PAGES{
               @let current=page.read(&texts);
               @let privacy=page.kind=="privacy";
               @let example=if privacy{
                   "## Responsable du traitement\nNom et coordonnées de l’organisation…\nContact pour les données personnelles…\n\n## Données traitées et finalités\n- …\n\n## Durées de conservation\n…\n\n## Vos droits\nComment contacter le référent…\n[Libellé du lien](https://adresse)"
               }else{
                   "## État de conformité\nÉtat fondé sur l’audit réalisé, ou absence d’audit…\n\n## Contenus non accessibles\n…\n\n## Retour d’information et contact\nOrganisation et contact pour signaler une difficulté…\n\n## Voies de recours\n…\n[Libellé du lien](https://adresse)"
               };
               section.public-text{
                 div.text-heading{
                 div{h2{(page.title)}
                 p{"Page "(page.path)", liée depuis la vitrine, le profil" @if privacy{", la badgeuse"} " et le formulaire de demande de compte."}}
                 span.unpublished.active[current.is_some()]{(if current.is_some(){"Publié"}else{"Non publié"})}
                 }
                 @if let Some((_,date))=current{
                    p{"Publié le "(date.with_timezone(&u.zone).format("%d/%m/%Y")) " · " a href=(page.link(&slug)){"Voir le texte publié"}}
                 }@else{
                    p{"Aucune page ni aucun lien n’est affiché pour ce texte."}
                 }
                 form method="post" action="/admin/textes-publics"{
                    input type="hidden" name="kind" value=(page.kind);
                    label{@if privacy{"Information sur les données personnelles"}@else{"Déclaration d’accessibilité"} textarea name="body" placeholder=(example) rows="14" maxlength=(MAX) aria-describedby={"usage-"(page.kind)}{(current.map_or("",|t|t.0))}}
                    p.meta id={"usage-"(page.kind)}{
                        "Après publication, le texte est accessible sans connexion. N’y ajoutez aucune information confidentielle. 20 000 caractères au plus. Séparez les paragraphes par une ligne vide. Utilisez ## pour les titres, - pour les listes, **gras** pour les passages importants et [libellé](https://…) pour les liens. Les balises HTML s’affichent comme du texte."
                        @if current.is_some(){" Videz le champ puis enregistrez pour retirer la page et ses liens."}
                    }
                    button{"Enregistrer"}
                 }
                 @if current.is_some(){form method="post" action="/admin/textes-publics"{
                     input type="hidden" name="kind" value=(page.kind);
                     input type="hidden" name="body" value="";
                     label{input type="checkbox" required; " Confirmer le retrait"}
                     button.secondary{"Retirer le texte"}
                 }}
               }
            }
        },
        true,
    ))
}
fn fingerprint(body: &str) -> Value {
    if body.is_empty() {
        return Value::Null;
    }
    json!({"length":body.encode_utf16().count(),"sha256":format!("{:x}",Sha256::digest(body.as_bytes()))})
}
#[derive(Deserialize)]
pub(super) struct Input {
    kind: String,
    body: String,
}
pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(input): Form<Input>,
) -> Result<Redirect> {
    let u = User::require(u)?;
    let page = PAGES
        .into_iter()
        .find(|p| p.kind == input.kind)
        .ok_or_else(|| Problem::rule(StatusCode::BAD_REQUEST, "invalid_legal_text_kind", "Texte inconnu."))?;
    let body = normalize(&input.body)?;
    store::serializable(&app.config.pool,&(u,page,body),|tx,(u,page,body)|Box::pin(async move{
        access(tx,u).await?;
        let current:Value=sqlx::query_scalar(r#"SELECT coalesce(settings->'legalTexts','{}'::jsonb) FROM "Organization" WHERE id=$1 FOR NO KEY UPDATE"#)
          .bind(&u.org).fetch_one(&mut *tx).await?;
        let before=page.read(&current).map_or("",|t|t.0);
        if before==body{return Ok(())}
        let mut data=json!({});
        for p in PAGES{
            if p.kind!=page.kind && p.read(&current).is_some(){data[p.kind]=current[p.kind].clone()}
        }
        if !body.is_empty(){data[page.kind]=json!({"body":body,"updatedAt":Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis,true)})}
        sqlx::query(r#"UPDATE "Organization" SET settings=jsonb_set(settings,'{legalTexts}',$2::jsonb),"updatedAt"=now() WHERE id=$1"#)
          .bind(&u.org).bind(data).execute(&mut *tx).await?;
        let event=if body.is_empty(){"legal_text.remove"}else{"legal_text.update"};
        notify::audit(tx,&u.org,Some(&u.id),event,"organization",&u.org,json!({"kind":page.kind,"before":fingerprint(before),"after":fingerprint(body)})).await
    })).await?;
    Ok(Redirect::to("/admin/textes-publics"))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn text_limits_and_blocks() {
        assert_eq!(normalize(" \r\n\tTest\t \r\n\n\n\n\0texte\r").ok().unwrap(), "Test\n\ntexte");
        assert!(normalize(&"😀".repeat(10001)).is_err());
        let markup = render("## Titre\n* **nom**\n- deux\n\nligne\nsuite\n<script>").into_string();
        assert!(
            markup.contains("<h2>Titre</h2>")
                && markup.contains("<li><strong>nom</strong></li>")
                && markup.contains("<br>suite")
                && !markup.contains("<script>")
        );
    }
}
