use super::*;
use crate::coverage::skill_valid_on;
use maud::{Markup, html};

struct Skill {
    id: String,
    name: String,
    description: String,
    criticality: i32,
    minimum: i32,
    mode: String,
    active: bool,
    holders: BTreeMap<String, Holder>,
}
struct Holder {
    name: String,
    active: bool,
    version: i32,
    value: Value,
    history: Vec<(i32, Value, String, String)>,
}
fn summary(value: &Value) -> String {
    match periods(value) {
        Ok(None) => "Sans limite de date".into(),
        Ok(Some(v)) if v.is_empty() => "Aucune période".into(),
        Ok(Some(v)) => v
            .iter()
            .map(|p| {
                let start = p.starts_on.as_deref().map_or_else(|| "Début libre".into(), pages::date_fr);
                let end = p.ends_on.as_deref().map_or_else(|| "sans échéance".into(), pages::date_fr);
                format!("{start} – {end}")
            })
            .collect::<Vec<_>>()
            .join(", "),
        Err(_) => "Dates à corriger".into(),
    }
}
impl Holder {
    fn form(&self, skill: &Skill, id: &str, today: &str) -> Markup {
        let mut rows = periods(&self.value).ok().flatten().unwrap_or_default();
        if rows.len() < 50 {
            rows.push(Period { starts_on: None, ends_on: None })
        }
        html! {details{
            summary{(&self.name)" · "@if !self.active || !skill.active{"Inactif"}@else if skill_valid_on(&self.value,today){"Valide"}@else{"Hors période"}}
            p{(summary(&self.value))}
            @if self.active && skill.active{
                form method="post" action="/admin/competences"{
                    input type="hidden" name="skillId" value=(&skill.id);
                    input type="hidden" name="userId" value=(id);
                    input type="hidden" name="expectedVersion" value=(self.version);
                    label{input type="checkbox" name="unbounded" checked[self.value.is_null()];" Validité sans limite de date"}
                    p{"Décochez cette option pour préciser les périodes. Videz les deux dates d’une ligne pour la retirer. La dernière ligne permet d’ajouter une période."}
                    @for (i,period) in rows.iter().enumerate(){
                       fieldset{legend{"Période "(i+1)}
                         label{"Début inclus" input type="date" name="startsOn" value=[period.starts_on.as_deref()];}
                         label{"Fin incluse" input type="date" name="endsOn" value=[period.ends_on.as_deref()];}
                       }
                    }
                    button name="action" value="validity"{"Enregistrer les dates"}
                }
            }
            @if !self.history.is_empty(){
                h3{"Historique"}ul{@for (v,val,date,name) in &self.history{
                    li{"Version "(v)" · "(date)" · "(name)" · "(summary(val))}
                }}
            }
        }}
    }
}
impl Skill {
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
                        p{"Une nouvelle attribution commence aujourd’hui. Retirer une personne clôture sa validité à hier et annule ses périodes futures."}
                        @for (id,name) in people{
                            @let selected=self.holders.get(id).is_some_and(|h|skill_has_present_or_future_validity(&h.value,today));
                            label{input type="checkbox" name="holderIds" value=(id) checked[selected];" "(name)}
                        }
                    }
                    button name="action" value="definition"{"Enregistrer la compétence"}
                }
            @if !self.holders.is_empty(){
                h3{"Dates de validité"}
                @for (id,h) in &self.holders{(h.form(self,id,today))}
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
    let mut holders = BTreeMap::<String, BTreeMap<String, Holder>>::new();
    let rows=sqlx::query(r#"SELECT s.id,u.id AS person,coalesce(u."displayName",concat_ws(' ',u."firstName",u."lastName")) AS name, u.status='ACTIVE' AND u."deletedAt" IS NULL AS active,a.version,a.validity FROM "UserSkill" a JOIN "Skill" s ON a."skillId"=s.id JOIN "User" u ON u.id=a."userId" AND u."organizationId"=s."organizationId" WHERE s."organizationId"=$1"#)
        .bind(&u.org).fetch_all(&mut *tx).await?;
    for r in rows {
        holders.entry(r.try_get("id")?).or_default().insert(
            r.try_get("person")?,
            Holder {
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
        holders: BTreeMap::new(),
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
    let today = Utc::now().with_timezone(&u.zone).date_naive().to_string();
    Ok(pages::layout(
        "Compétences",
        html! {(crate::web::pages::back_to_admin()) h1{"Compétences"}
            p{"Gérez les compétences critiques et leurs détenteurs."}
            div.editor-pick role="group" aria-label="Compétence à modifier"{
                @for skill in skills{(skill.form(&people,&today))}
            }
        },
        true,
    ))
}
