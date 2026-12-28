use super::*;
use axum::{Form, response::Redirect};
use maud::{Markup, html};
use serde::Deserialize;
use sqlx::{PgConnection, Row};

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Input {
    id: String,
    name: String,
    address: String,
    postal_code: String,
    city: String,
    latitude: String,
    longitude: String,
    holiday_calendar_id: String,
    active: String,
    action: String,
}
fn bad(key: &'static str, detail: &'static str) -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, key, detail)
}
fn coordinate(value: &str, latitude: bool) -> Result<Option<f64>> {
    if value.trim().is_empty() {
        return Ok(None);
    }
    let max = if latitude { 90. } else { 180. };
    let n = value.trim().replace(',', ".").parse::<f64>().ok().filter(|n| n.abs() <= max).ok_or_else(|| {
        if latitude {
            bad("invalid_latitude", "Latitude invalide.")
        } else {
            bad("invalid_longitude", "Longitude invalide.")
        }
    })?;
    Ok(Some(n))
}
#[derive(Default)]
struct Site {
    id: String,
    name: String,
    address: String,
    postal: String,
    city: String,
    latitude: Option<f64>,
    longitude: Option<f64>,
    calendar: String,
    active: bool,
    users: i64,
}
impl Site {
    fn normalize(f: &Input) -> Result<Self> {
        let name = f.name.trim();
        if name.is_empty() || name.encode_utf16().count() > 80 {
            return Err(bad("invalid_site_name", "Nom de site requis, 80 caractères maximum."));
        }
        let postal = f.postal_code.trim();
        if !postal.is_empty()
            && (!(2..=10).contains(&postal.len())
                || !postal.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b' ' | b'-')))
        {
            return Err(bad("invalid_postal_code", "Code postal invalide."));
        }
        let latitude = coordinate(&f.latitude, true)?;
        let longitude = coordinate(&f.longitude, false)?;
        if latitude.is_some() != longitude.is_some() {
            return Err(bad("incomplete_coordinates", "Renseignez latitude et longitude ensemble."));
        }
        Ok(Self {
            id: if f.id.is_empty() { Uuid::new_v4().simple().to_string() } else { f.id.clone() },
            name: name.into(),
            postal: postal.into(),
            address: f.address.trim().chars().take(200).collect(),
            city: f.city.trim().chars().take(80).collect(),
            latitude,
            longitude,
            calendar: f.holiday_calendar_id.trim().into(),
            active: matches!(f.active.as_str(), "on" | "true" | "1"),
            users: 0,
        })
    }
    fn position(&self) -> Option<(f64, f64)> {
        let (lat, lon) = self.latitude.zip(self.longitude)?;
        if !(lat.abs() <= 85.051129 && lon.abs() <= 180.) {
            return None;
        }
        let sin = lat.to_radians().sin();
        Some(((lon + 180.) / 360., 0.5 - ((1. + sin) / (1. - sin)).ln() / (4. * std::f64::consts::PI)))
    }
    fn url(&self) -> String {
        let (a, b) = (self.latitude.unwrap_or_default(), self.longitude.unwrap_or_default());
        format!("https://www.openstreetmap.org/?mlat={a}&mlon={b}#map=15/{a}/{b}")
    }
    fn form(&self, calendars: &[(String, String)]) -> Markup {
        html! {form method="post" action="/admin/sites"{
            input type="hidden" name="id" value=(&self.id);
            label{"Nom" input required maxlength="80" name="name" value=(&self.name);}
            label{"Adresse" input maxlength="200" name="address" value=(&self.address);}
            label{"Code postal" input maxlength="10" name="postalCode" value=(&self.postal);}
            label{"Ville" input maxlength="80" name="city" value=(&self.city);}
            label{"Latitude" input type="number" step="any" min="-90" max="90" name="latitude" value=[self.latitude];}
            label{"Longitude" input type="number" step="any" min="-180" max="180" name="longitude" value=[self.longitude];}
            label{"Jours fériés" select name="holidayCalendarId"{
              option value=""{"Calendrier par défaut"}
              @for (id,name) in calendars{option value=(id) selected[id==&self.calendar]{(name)}}
            }}
            label{input type="checkbox" name="active" checked[self.active];" Site actif"}
            button name="action" value="save"{"Enregistrer"}
        }
        @if !self.id.is_empty() && self.users==0{
           form method="post" action="/admin/sites"{
              input type="hidden" name="id" value=(&self.id);
              label{input type="checkbox" required; " Confirmer la suppression"}
              button.secondary name="action" value="delete"{"Supprimer ce site"}
           }
        }}
    }
}
async fn access(tx: &mut PgConnection, u: &User) -> Result<()> {
    if !acl::effective(tx, u).await?.contains("team.manage") {
        return Err(Problem::denied("La gestion des sites nécessite le droit de gérer les équipes."));
    }
    Ok(())
}
fn map(sites: &[Site]) -> Markup {
    let points = sites.iter().filter_map(|s| s.position().map(|(x, y)| (s, x, y))).collect::<Vec<_>>();
    let outside = sites.iter().any(|s| s.latitude.is_some() && s.longitude.is_some() && s.position().is_none());
    let extent = |x: bool| {
        points
            .iter()
            .map(|p| if x { p.1 } else { p.2 })
            .fold((f64::INFINITY, f64::NEG_INFINITY), |(a, b), v| (a.min(v), b.max(v)))
    };
    let (a, b) = extent(true);
    let (c, d) = extent(false);
    let scale = |v, lo, hi| if lo == hi { 50. } else { 8. + 84. * (v - lo) / (hi - lo) };
    html! {
      @if outside{p role="alert"{"Certaines coordonnées se situent hors des limites de la carte."}}
      @if !points.is_empty(){
        section{h2{"Carte des agences"}
          svg viewBox="0 0 760 320" role="group" aria-label="Position relative des agences"{
            defs{pattern id="grid" width="38" height="32" patternUnits="userSpaceOnUse"{path d="M38 0H0V32" fill="none" stroke="#d7ddf1" {}}}
            rect width="760" height="320" rx="14" fill="#eff3fc"{}
            rect width="760" height="320" rx="14" fill="url(#grid)"{}
            text x="14" y="23" font-size="13" fill="#435274"{"Nord ↑"}
            @for (i,(s,x,y)) in points.iter().enumerate(){
                @let px=scale(*x,a,b)*7.6;@let py=scale(*y,c,d)*3.2;
                a href=(s.url()) target="_blank" rel="noreferrer noopener" aria-label=(format!("Ouvrir {} dans OpenStreetMap",s.name)){
                    title{(&s.name)}
                    circle cx=(px) cy=(py) r="18" stroke="white" stroke-width="2" fill="#534fc8"{}
                    text x=(px) y=(py+5.) text-anchor="middle" fill="white" font-size="15" font-weight="bold"{(i+1)}
                }
            }
          }
          ol{@for (s,_,_) in points{li{a href=(s.url()) target="_blank" rel="noreferrer noopener"{(&s.name)" · "(&s.city)}}}}
        }
      }
    }
}
pub(super) async fn page(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    path: MatchedPath,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let edit = path.as_str() == "/admin/sites";
    let mut tx = app.config.pool.begin().await?;
    let calendars = if edit {
        access(&mut tx, &u).await?;
        sqlx::query_as::<_, (String, String)>(
            r#"SELECT id,name FROM "HolidayCalendar" WHERE "organizationId"=$1 ORDER BY name,id"#,
        )
        .bind(&u.org)
        .fetch_all(&mut *tx)
        .await?
    } else {
        Vec::new()
    };
    let rows=sqlx::query(r#"SELECT s.*, (SELECT count(*) FROM "User" u WHERE u."organizationId"=s."organizationId" AND u."siteId"=s.id) users FROM "Site" s WHERE s."organizationId"=$1 AND ($2 OR s.active) ORDER BY s.active DESC,s.name,s.id"#).bind(&u.org).bind(edit).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    let mut sites = Vec::new();
    for r in rows {
        let text = |key: &str| r.try_get::<Option<String>, _>(key).map(Option::unwrap_or_default);
        sites.push(Site {
            id: r.try_get("id")?,
            name: r.try_get("name")?,
            address: text("address")?,
            postal: text("postalCode")?,
            city: text("city")?,
            latitude: r.try_get("latitude")?,
            longitude: r.try_get("longitude")?,
            calendar: text("holidayCalendarId")?,
            active: r.try_get("active")?,
            users: r.try_get("users")?,
        });
    }
    Ok(pages::layout(
        "Sites & agences",
        html! {
            @if edit{(crate::web::pages::back_to_admin())}
            h1{"Sites & agences"}
            @if edit{
                p{"Sites de l’entreprise : adresses, coordonnées pour la carte et calendrier de jours fériés propre à chaque site."}
                div.site-actions{
                    details{summary{(icons::icon("Plus"))"Nouveau site"}((Site{active:true,..Default::default()}).form(&calendars))}
                    p{"Les adresses alimentent la carte partagée (/agences) ; les coordonnées sont facultatives (site alors hors carte)."}
                }
            }@else{
                p{"Où travaille chacun, adresses complètes et carte de l’entreprise."}
                (map(&sites))
            }
            @if sites.is_empty(){p{"Aucun site renseigné."}}
            @else{
                div.site-directory[!edit].site-settings[edit]{
                    @for s in &sites{
                        @let address=html!{
                            @if s.address.is_empty()&&s.postal.is_empty()&&s.city.is_empty(){"Adresse non renseignée"}
                            @else if edit{
                                (&s.address)
                                @if !s.postal.is_empty(){@if !s.address.is_empty(){", "}(&s.postal)}
                                @if !s.city.is_empty(){@if !s.address.is_empty()||!s.postal.is_empty(){" — "}(&s.city)}
                            }
                            @else{(&s.address)" "(&s.postal)" "(&s.city)}
                        };
                        @if edit{
                            section{
                                div.site-description{
                                    (icons::icon("Building2"))
                                    div{h2{(&s.name)@if !s.active{small{" (désactivé)"}}}
                                        p{
                                          span{(address)}" · "(s.users)" compte"@if s.users>1{"s"}
                                          @if s.latitude.is_none()||s.longitude.is_none(){" · hors carte"}}
                                    }
                                    span.inactive[!s.active]{(if s.active{"Actif"}else{"Inactif"})}
                                }
                                details{summary{"Modifier"}(s.form(&calendars))}
                                @if s.users>0{
                                    button type="button" disabled title="Des comptes sont encore rattachés à ce site" aria-label="Suppression indisponible"{(icons::icon("Trash2"))}
                                }
                            }
                        }@else{
                            section{
                                h2{(&s.name)@if !s.active{" · Inactif"}}
                                p{(icons::icon("MapPin"))span{(address)}}
                                span title=(format!("{} compte(s) rattaché(s)",s.users)){(icons::icon("Users"))(s.users)}
                            }
                        }
                    }
                }
            }
        },
        true,
    ))
}
pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Input>,
) -> Result<Redirect> {
    let u = User::require(u)?;
    store::serializable(&app.config.pool,&(u,f),|tx,(u,f)|Box::pin(async move{
        access(tx,u).await?;
        let missing=||Problem::rule(StatusCode::NOT_FOUND,"site_not_found","Site introuvable.");
        if f.action=="delete"{
          let name=sqlx::query_scalar::<_,String>(r#"SELECT name FROM "Site" WHERE id=$1 AND "organizationId"=$2 FOR UPDATE"#).bind(&f.id).bind(&u.org).fetch_optional(&mut *tx).await?.ok_or_else(missing)?;
          let used:bool=sqlx::query_scalar(r#"SELECT EXISTS(SELECT FROM "User" WHERE "organizationId"=$1 AND "siteId"=$2)"#).bind(&u.org).bind(&f.id).fetch_one(&mut *tx).await?;
          if used{return Err(Problem::rule(StatusCode::CONFLICT,"site_has_users","Des comptes sont encore rattachés à ce site."))}
          sqlx::query(r#"DELETE FROM "Site" WHERE id=$1 AND "organizationId"=$2"#).bind(&f.id).bind(&u.org).execute(&mut *tx).await?;
          return notify::audit(tx,&u.org,Some(&u.id),"site.delete","site",&f.id,json!({"name":name})).await
        }
        if f.action!="save"{return Err(bad("invalid_action","Opération inconnue."))}
        let s=Site::normalize(f)?;
        if !s.calendar.is_empty() && !sqlx::query_scalar::<_,bool>(r#"SELECT EXISTS(SELECT FROM "HolidayCalendar" WHERE "organizationId"=$1 AND id=$2)"#).bind(&u.org).bind(&s.calendar).fetch_one(&mut *tx).await?{
            return Err(Problem::rule(StatusCode::NOT_FOUND,"calendar_not_found","Calendrier de jours fériés introuvable."))
        }
        let (sql,event)=if f.id.is_empty(){
           (r#"INSERT INTO "Site"(id,"organizationId",name,address,"postalCode",city,latitude,longitude,"holidayCalendarId",active) VALUES($1,$2,$3,NULLIF($4,''),NULLIF($5,''),NULLIF($6,''),$7,$8,NULLIF($9,''),$10)"#,"site.create")
        }else{
           (r#"UPDATE "Site" SET name=$3,address=NULLIF($4,''),"postalCode"=NULLIF($5,''),city=NULLIF($6,''),latitude=$7,longitude=$8,"holidayCalendarId"=NULLIF($9,''),active=$10 WHERE id=$1 AND "organizationId"=$2"#,"site.update")
        };
        let n=sqlx::query(sql).bind(&s.id).bind(&u.org).bind(&s.name).bind(&s.address).bind(&s.postal).bind(&s.city).bind(s.latitude).bind(s.longitude).bind(&s.calendar).bind(s.active).execute(&mut *tx).await?.rows_affected();
        if n!=1{return Err(missing())}
        notify::audit(tx,&u.org,Some(&u.id),event,"site",&s.id,json!({"name":s.name,"active":s.active})).await
    })).await?;
    Ok(Redirect::to("/admin/sites"))
}
