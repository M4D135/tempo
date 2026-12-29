use super::*;
use crate::coverage::skill_valid_on;
use indexmap::IndexMap;
use maud::{Markup, html};

struct Skill {
    id: String,
    name: String,
    description: String,
    criticality: i32,
    minimum: i32,
    mode: String,
    active: bool,
    holders: IndexMap<String, Holder>,
}
struct Holder {
    name: String,
    active: bool,
    deleted: bool,
    version: i32,
    value: Value,
    history: Vec<(i32, Value, String, String)>,
}
fn summary(value: &Value) -> String {
    match periods(value) {
        Ok(None) => "Sans limite de date".into(),
        Ok(Some(v)) if v.is_empty() => "Aucune période valable".into(),
        Ok(Some(v)) => v
            .iter()
            .map(|p| {
                let start = p.starts_on.as_deref().map_or_else(|| "Sans début limité".into(), medium);
                let end = p.ends_on.as_deref().map_or_else(|| "Sans échéance".into(), medium);
                format!("{start} → {end}")
            })
            .collect::<Vec<_>>()
            .join(" • "),
        Err(_) => "Dates à corriger".into(),
    }
}
fn medium(s: &str) -> String {
    NaiveDate::parse_from_str(s, "%Y-%m-%d").map(home::short_date).unwrap_or_default()
}

fn period_row(index: usize, period: &Period) -> Markup {
    html! {
        div.validity-period{
            label{"Début de validité" input type="date" name="startsOn" value=[period.starts_on.as_deref()];}
            label{"Fin de validité" input type="date" name="endsOn" value=[period.ends_on.as_deref()];}
            button.secondary type="button" data-remove-period="" hidden{"Retirer la période "(index+1)}
        }
    }
}

struct Qualification<'a> {
    skill: &'a Skill,
    holder: &'a Holder,
    user: &'a str,
    deadline: Option<String>,
    valid: bool,
    group: &'static str,
}

impl Qualification<'_> {
    fn card(&self) -> Markup {
        let skill = self.skill;
        let h = self.holder;
        let id = self.user;
        let rows = periods(&h.value).ok().flatten().unwrap_or_default();
        let count = h.history.len();
        html! {
            section.qualification id={"qualification-"(id)"-"(&skill.id)} data-status=(self.group) data-search={(&h.name)" "(&skill.name)} {
                details{
                    summary{
                        span{strong{(&h.name)" · "(&skill.name)}
                            small{"Version "(h.version) @if !skill.active|| !h.active{" · compétence ou compte inactif"}}
                        }
                        span class=(if !self.valid || self.group=="soon"{"tentative"}else{"present"}){
                            @if !self.valid{"Non valable aujourd’hui"}
                            @else if let Some(d)=&self.deadline{"Valable jusqu’au "(medium(d))}
                            @else{"Valable sans échéance"}
                        }
                    }
                    @if !h.deleted{
                        form.validity-editor method="post" action="/admin/competences" aria-label={"Validité de "(&skill.name)" pour "(&h.name)}{
                            input type="hidden" name="skillId" value=(&skill.id);
                            input type="hidden" name="userId" value=(id);
                            input type="hidden" name="expectedVersion" value=(h.version);
                            input type="hidden" name="action" value="validity";
                            p.meta{"Les dates sont inclusives. Conservez les périodes passées et ajoutez chaque renouvellement. Une interruption entre deux périodes rend la compétence indisponible pendant cet intervalle."}
                            label{input type="checkbox" name="unbounded" checked[h.value.is_null()];" Qualification sans limite de date"}
                            div.period-editor{
                                p.manual-periods{"Pour définir les périodes, décochez la case. Videz les deux dates d’une ligne pour la retirer."}
                                div.periods{
                                    @for (i,period) in rows.iter().enumerate(){(period_row(i,period))}
                                    @if rows.len()<50{
                                        div.manual-periods{(period_row(rows.len(),&Period{starts_on:None,ends_on:None}))}
                                    }
                                }
                                p.no-period hidden role="status"{"Aucune période valable. L’historique des anciennes versions reste conservé."}
                                button.secondary type="button" data-add-period="" hidden{"Ajouter un renouvellement"}
                                p.meta{"Une date laissée vide n’impose aucune limite de ce côté."}
                            }
                            p.validity-result role="alert" hidden{}
                            button type="submit"{"Enregistrer la validité"}
                        }
                    }
                    details.validity-history{
                        summary{"Historique des dates ("(count)" version" @if count>1{"s"}")"}
                        @if count==0{p.meta{"Attribution historique conservée. La première modification créera son historique de dates."}}
                        @else{ul{@for (v,val,date,name) in &h.history{
                            li{strong{"Version "(v)" · "(date)" · "(name)}p{(summary(val))}}
                        }}}
                    }
                }
            }
        }
    }
}

fn qualifications(skills: &[Skill], today: &str, limit: &str) -> Markup {
    let mut list = Vec::new();
    for skill in skills {
        for (user, holder) in &skill.holders {
            let valid = skill_valid_on(&holder.value, today);
            let deadline = crate::coverage::skill_renewal_deadline(&holder.value, today);
            let group = if !holder.active || !skill.active {
                "disabled"
            } else if !valid {
                "inactive"
            } else if deadline.as_deref().is_some_and(|s| s <= limit) {
                "soon"
            } else {
                "current"
            };
            list.push(Qualification { skill, holder, user, valid, deadline, group });
        }
    }
    let soon = list.iter().filter(|x| x.group == "soon").count();
    let inactive = list.iter().filter(|x| x.group == "inactive").count();
    html! {
        div id="qualifications" role="region" aria-label="Validité et renouvellement des compétences" data-today=(today){
            section{
                h2{"Validité et renouvellements"}
                p.meta{(soon)" échéance" @if soon>1{"s"}" dans les 30 jours · "(inactive)" qualification" @if inactive>1{"s"}" sans validité aujourd’hui. Les contrôles utilisent les dates de chaque service."}
                div.validity-filters hidden{
                    label{"Rechercher une personne ou une compétence" input type="search" id="qualification-search";}
                    label{"Afficher" select id="qualification-filter"{
                        option value="all"{"Toutes les qualifications"}
                        option value="soon"{"À renouveler dans les 30 jours"}
                        option value="inactive"{"Sans validité aujourd’hui"}
                    }}
                }
            }
            @for item in &list{(item.card())}
            section id="qualification-empty" role="status" hidden[!list.is_empty()]{
                h3{"Aucune qualification correspondante"}
                p{@if list.is_empty(){"Ajoutez une compétence et ses détenteurs pour définir leurs dates de validité."}
                    @else{"Modifiez les filtres pour retrouver une qualification."}}
            }
            @if skills.len()==1{
                section{h2{"Aucune compétence"}p{"Ajoutez vos premières compétences critiques ci-dessus (PostgreSQL, Kubernetes, astreinte…)."}}
            }
            @for skill in skills.iter().skip(1){(skill.overview())}
            div id="period-model" hidden{(period_row(0,&Period{starts_on:None,ends_on:None}))}
        }
    }
}
impl Skill {
    fn overview(&self) -> Markup {
        let mode = match self.mode.as_str() {
            "BLOCK" => ("danger", "Bloquer"),
            "WARN" => ("tentative", "Avertir"),
            _ => ("outside", "Désactivé"),
        };
        html! {
            section.skill-overview{
                div{
                    h3{(&self.name)}
                    @if !self.active{span.outside{"Inactive"}}
                    span.skill-rating{"Criticité : "
                        span role="img" aria-label={(&self.criticality)" sur 3"}{
                            @for rank in 1..=3{span class=(if rank<=self.criticality{"filled"}else{"unfilled"}){"●"}}
                        }
                    }
                }
                @if !self.description.is_empty(){p{(&self.description)}}
                div{span{"Minimum disponible : "(self.minimum)}span{"Couverture : " span class=(mode.0){(mode.1)}}}
                @if !self.holders.is_empty(){
                    div{"Détenteurs : "
                        @for holder in self.holders.values().take(5){
                            span.skill-person title=(&holder.name) aria-label=(&holder.name) role="img"{(profile::initials(&holder.name))}
                        }
                        @if self.holders.len()>5{span{"+"(self.holders.len()-5)}}
                    }
                }
            }
        }
    }

    fn form(&self, people: &[(String, String)], today: &str) -> Markup {
        let new = self.id.is_empty();
        html! {
            label{
                input type="radio" name="skill-panel" checked[new] value=(&self.id);
                @if new{"Nouvelle compétence"}@else{(&self.name) @if !self.active{" · Inactive"}}
            }
            section.editor-card {
                h3{@if new{"Nouvelle compétence"}@else{"Modifier la compétence"}}
                form method="post" action="/admin/competences"{
                    input type="hidden" name="id" value=(&self.id);
                    label{"Nom" input name="name" maxlength="80" value=(&self.name) required;}
                    label{"Description" textarea name="description" placeholder="Optionnel" maxlength="400"{(&self.description)}}
                    label{"Criticité" select name="criticality" required{
                        @for (i,label) in [(1,"1 – Info"),(2,"2 – Important"),(3,"3 – Critique")]{
                            option value=(i) selected[self.criticality==i]{(label)}
                        }
                    }}
                    label{"Minimum disponible" input type="number" min="0" max="100" name="minimumAvailable" value=(self.minimum) required;}
                    label{"Mode de couverture" select name="mode"{
                        @for (code,title) in [("OFF","Désactivé"),("WARN","Avertir"),("BLOCK","Bloquer")]{
                            option value=(code) selected[self.mode==code]{(title)}
                        }
                    }}
                    label{input type="checkbox" name="active" checked[self.active];"Active"}
                    fieldset.holders{legend{"Détenteurs actuels ou à venir"}
                        p{"Une nouvelle attribution commence aujourd’hui. Retirer une personne clôture sa validité à hier et conserve son historique. Pour une autre échéance, utilisez les dates de qualification plus bas."}
                        @for (id,name) in people{
                            @let selected=self.holders.get(id).is_some_and(|h|skill_has_present_or_future_validity(&h.value,today));
                            label{input type="checkbox" name="holderIds" value=(id) checked[selected];" "(name)}
                        }
                    }
                    div.actions{
                        button name="action" value="definition"{@if new{"Créer"}@else{"Enregistrer"}}
                        button.secondary type="reset"{"Annuler"}
                    }
                }
        }}
    }
}
pub(in crate::web) async fn page(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    access(&mut tx, &u).await?;
    let people=sqlx::query_as::<_,(String,String)>(r#"SELECT id,coalesce("displayName",concat_ws(' ',"firstName","lastName")) FROM "User" WHERE "organizationId"=$1 AND status='ACTIVE' AND "deletedAt" IS NULL ORDER BY "firstName","lastName",id"#)
        .bind(&u.org).fetch_all(&mut *tx).await?;
    let mut holders = BTreeMap::<String, IndexMap<String, Holder>>::new();
    let rows=sqlx::query(r#"SELECT s.id,u.id AS person,coalesce(u."displayName",concat_ws(' ',u."firstName",u."lastName")) AS name, u.status='ACTIVE' AND u."deletedAt" IS NULL AS active,u."deletedAt" IS NOT NULL AS deleted,a.version,a.validity FROM "UserSkill" a JOIN "Skill" s ON a."skillId"=s.id JOIN "User" u ON u.id=a."userId" AND u."organizationId"=s."organizationId" WHERE s."organizationId"=$1 ORDER BY lower(u."lastName"),lower(u."firstName"),u.id"#)
        .bind(&u.org).fetch_all(&mut *tx).await?;
    for r in rows {
        holders.entry(r.try_get("id")?).or_default().insert(
            r.try_get("person")?,
            Holder {
                deleted: r.try_get("deleted")?,
                name: r.try_get("name")?,
                active: r.try_get("active")?,
                version: r.try_get("version")?,
                value: r.try_get::<Option<Value>, _>("validity")?.unwrap_or(Value::Null),
                history: vec![],
            },
        );
    }
    let history=sqlx::query(r#"SELECT h."skillId",h."userId",h.version,h.validity,to_char(h."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE $2,'DD/MM/YYYY HH24:MI') AS date,coalesce(u."displayName",concat_ws(' ',u."firstName",u."lastName")) AS author FROM "UserSkillRevision" h JOIN "User" u ON h."changedById"=u.id AND u."organizationId"=h."organizationId" WHERE h."organizationId"=$1 ORDER BY h.version DESC"#)
       .bind(&u.org).bind(u.zone.name()).fetch_all(&mut *tx).await?;
    for r in history {
        let skill: &str = r.try_get("skillId")?;
        let person: &str = r.try_get("userId")?;
        if let Some(h) = holders.get_mut(skill).and_then(|m| m.get_mut(person)) {
            h.history.push((
                r.try_get("version")?,
                r.try_get::<Option<Value>, _>("validity")?.unwrap_or(Value::Null),
                r.try_get("date")?,
                r.try_get("author")?,
            ));
        }
    }
    let rows=sqlx::query(r#"SELECT id,name,coalesce(description,'') description,criticality,"minimumAvailable",mode::text,active FROM "Skill" WHERE "organizationId"=$1 ORDER BY name,id"#).bind(&u.org).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    let mut skills = vec![Skill {
        id: String::new(),
        name: String::new(),
        description: String::new(),
        criticality: 1,
        minimum: 1,
        mode: "WARN".to_owned(),
        active: true,
        holders: IndexMap::new(),
    }];
    for r in rows {
        let id: String = r.try_get("id")?;
        skills.push(Skill {
            holders: holders.remove(&id).unwrap_or_default(),
            id,
            name: r.try_get("name")?,
            description: r.try_get("description")?,
            criticality: r.try_get("criticality")?,
            minimum: r.try_get("minimumAvailable")?,
            mode: r.try_get("mode")?,
            active: r.try_get("active")?,
        })
    }
    let date = Utc::now().with_timezone(&u.zone).date_naive();
    let today = date.to_string();
    let limit = (date + chrono::Days::new(30)).to_string();
    Ok(pages::layout(
        "Compétences",
        html! {(crate::web::pages::back_to_admin()) h1{"Compétences"}
            p{"Gérez les compétences critiques et leurs détenteurs."}
            div.editor-pick role="group" aria-label="Compétence à modifier"{
                @for skill in &skills{(skill.form(&people,&today))}
            }
            (qualifications(&skills,&today,&limit))
        },
        true,
    ))
}
