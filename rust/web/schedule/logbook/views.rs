use super::*;
use axum::extract::Query;
use chrono::NaiveDateTime;
use maud::{Markup, html};
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub(in crate::web) struct Options {
    team_id: String,
    date: String,
}

struct RevisionView {
    note: Note,
    withdrawn: bool,
    published: String,
    read: Option<String>,
    readers: Vec<(String, String)>,
}
fn common(team: &str, day: &str) -> Markup {
    html! {
        input type="hidden" name="teamId" value=(team);
        input type="hidden" name="workDate" value=(day);
    }
}
fn edit(team: &str, day: &str, slots: &[(String, String)], note: Option<&Note>) -> Markup {
    let t = note.map(|n| &n.content.text);
    let code = note.and_then(|n| n.content.slot_code.as_deref());
    html! {
        form action=(PAGE) method="post"{
            (common(team,day))
            @if let Some(row)=note{
                input type="hidden" name="id" value=(&row.id);
                input type="hidden" name="expectedVersion" value=(row.version);
            }
            label{"Service" select name="slotCode"{
                option value=""{"Toute la journée"}
                @if let Some(c)=code && !slots.iter().any(|(s,_)|s==c){option value=(c) selected{(c)" · ancien service"}}
                @for (c,label) in slots{option value=(c) selected[code==Some(c)]{(label)}}
            }}
            label{"Titre" input type="text" name="title" maxlength="160" required value=(t.map_or("",|t|&t.title));}
            label{"Consignes" textarea name="instructions" maxlength="8000"{(t.map_or("",|t|&t.instructions))}}
            label{"Incidents" textarea name="incidents" maxlength="8000"{(t.map_or("",|t|&t.incidents))}}
            label{"Actions à reprendre" textarea name="followUp" maxlength="8000"{(t.map_or("",|t|&t.follow_up))}}
            button name="action" value="save"{"Enregistrer le brouillon"}
        }
    }
}
async fn load(
    tx: &mut PgConnection,
    u: &User,
    team: &str,
    day: &str,
    manage: bool,
) -> Result<Vec<(Note, Vec<RevisionView>)>> {
    let raw=sqlx::query_as::<_,(String,Option<Value>)>(r#"SELECT h.id,CASE WHEN $4 THEN to_jsonb(h) END FROM "ShiftHandover" h
       WHERE h."organizationId"=$1 AND h."teamId"=$2 AND h."workDate"=$3 AND ($4 OR EXISTS(SELECT FROM "ShiftHandoverRevision" r WHERE r."handoverId"=h.id AND r."withdrawnAt" IS NULL))
       ORDER BY h."createdAt" DESC,h.id LIMIT 100"#).bind(&u.org).bind(team).bind(day).bind(manage).fetch_all(&mut *tx).await?;
    let ids = raw.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>();
    let rows=sqlx::query_as::<_,(String,Value,PgCivil<NaiveDateTime>,bool)>(r#"SELECT h.id,to_jsonb(r),r."publishedAt",r."withdrawnAt" IS NOT NULL
       FROM "ShiftHandoverRevision" r JOIN "ShiftHandover" h ON h.id=r."handoverId" WHERE h.id=ANY($1) AND h."organizationId"=$2 AND h."teamId"=$3
       AND ($4 OR r."withdrawnAt" IS NULL) ORDER BY h.id,r.version DESC"#)
       .bind(&ids).bind(&u.org).bind(team).bind(manage).fetch_all(&mut *tx).await?;
    let reads=sqlx::query_as::<_,(String,String,String,PgCivil<NaiveDateTime>)>(r#"SELECT r.id,p.id,coalesce(p."displayName",concat_ws(' ',p."firstName",p."lastName")),a."readAt"
      FROM "ShiftHandoverRead" a JOIN "ShiftHandoverRevision" r ON r.id=a."revisionId" JOIN "ShiftHandover" h ON h.id=r."handoverId"
      JOIN "User" p ON p.id=a."userId" AND p."organizationId"=h."organizationId"
      WHERE h.id=ANY($1) AND h."organizationId"=$2 AND h."teamId"=$3 AND ($4 OR (p.id=$5 AND r."withdrawnAt" IS NULL)) ORDER BY a."readAt",p.id"#)
      .bind(&ids).bind(&u.org).bind(team).bind(manage).bind(&u.id).fetch_all(&mut *tx).await?;
    let time = |t: NaiveDateTime| t.and_utc().with_timezone(&u.zone).format("%d/%m/%Y à %H:%M").to_string();
    let mut by_revision = BTreeMap::<String, Vec<(String, String)>>::new();
    let mut mine = BTreeMap::new();
    for (rid, person, name, PgCivil(at)) in reads {
        if person == u.id {
            mine.insert(rid.clone(), time(at));
        }
        if manage {
            by_revision.entry(rid).or_default().push((name, time(at)));
        }
    }
    let mut revisions = BTreeMap::<String, Vec<RevisionView>>::new();
    for (id, v, PgCivil(published), withdrawn) in rows {
        let note: Note = serde_json::from_value(v).map_err(|_| Problem::internal())?;
        let read = mine.remove(&note.id);
        let readers = by_revision.remove(&note.id).unwrap_or_default();
        revisions.entry(id).or_default().push(RevisionView {
            note,
            withdrawn,
            published: time(published),
            read,
            readers,
        });
    }
    let mut result = vec![];
    for (id, v) in raw {
        let rs = revisions.remove(&id).unwrap_or_default();
        let note = if let Some(raw) = v {
            serde_json::from_value(raw).map_err(|_| Problem::internal())?
        } else if let Some(r) = rs.first() {
            Note { id, version: r.note.version, content: r.note.content.clone() }
        } else {
            continue;
        };
        result.push((note, rs))
    }
    Ok(result)
}
fn revision(team: &str, day: &str, item: &RevisionView, manage: bool) -> Result<Markup> {
    let r = &item.note;
    let t = &r.content.text;
    Ok(html! {
        article{
            h3{(&t.title)" · version "(r.version)}
            p{(&item.published)" · "(r.content.slot_label.as_deref().unwrap_or("Toute la journée"))}
            @if item.withdrawn{p.error{"Version retirée"}}
            @for (title,text) in [("Consignes",&t.instructions),("Incidents",&t.incidents),("Actions à reprendre",&t.follow_up)]{
                @if !text.is_empty(){h4{(title)}p.multiline{(text)}}
            }
            @if let Some(read)=&item.read{p{"Lecture confirmée le "(read)}}
            @else if !item.withdrawn{form action=(PAGE) method="post"{
                (common(team,day))
                input type="hidden" name="revisionId" value=(&r.id);
                input type="hidden" name="digest" value=(digest(&r.content)?);
                button name="action" value="acknowledge"{"Confirmer la lecture de cette version"}
            }}
            @if manage{
                details{summary{"Lectures confirmées ("(item.readers.len())")"}ul{@for (person,at) in &item.readers{li{(person)" · "(at)}}}}
                @if !item.withdrawn{details{summary{"Retirer cette version de la consultation"}
                    form action=(PAGE) method="post"{
                        (common(team,day))
                        input type="hidden" name="revisionId" value=(&r.id);
                        button name="action" value="withdraw"{"Confirmer le retrait"}
                    }
                }}
            }
        }
    })
}
pub(in crate::web) async fn page(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Query(q): Query<Options>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let mut tx = readonly(&app.config.pool).await?;
    let teams = db::teams(&mut tx, &u, None, false).await?;
    let day = if q.date.is_empty() { Utc::now().with_timezone(&u.zone).date_naive().to_string() } else { q.date };
    validate_handover_date(&day).map_err(domain)?;
    let id = if q.team_id.is_empty() {
        let preferred = teams.iter().find(|t| Some(&t.id) == u.team.as_ref()).or_else(|| teams.first());
        let Some(t) = preferred else {
            return Ok(pages::layout(
                "Cahier de relève",
                html! {h1{"Cahier de relève"}p{"Aucune équipe disponible."}},
                true,
            ));
        };
        &t.id
    } else {
        &q.team_id
    };
    let team = access(&mut tx, &u, id, &day).await?;
    let enabled = store::team_features(&mut tx, &u.org, id).await?.enabled.get(KEY) == Some(&true);
    let options = if team.manage && enabled { slots(&mut tx, &u.org, id, &day).await? } else { vec![] };
    let notes = load(&mut tx, &u, id, &day, team.manage).await?;
    tx.commit().await?;
    Ok(pages::layout(
        "Cahier de relève",
        html! {
            h1{"Cahier de relève"}
            p{"Les consignes, incidents et actions à transmettre au prochain service. Chaque publication garde sa version et ses lectures confirmées."}
            @let configure=html!{@if team.manage{a href=(format!("/admin/fonctionnalites?teamId={id}")){"Configurer cette équipe"}}};
            form.logbook-filters action=(PAGE) method="get"{
                label{"Équipe" select name="teamId"{@for t in &teams{option value=(&t.id) selected[t.id==*id]{(&t.name)}}}}
                label{"Journée de service" input name="date" type="date" value=(&day) required;}
                button.secondary{"Afficher"}
                @if enabled{(configure)}
            }
            @if !enabled{div.info-panel{(crate::web::icons::icon("Info"))div{"Le cahier de relève est désactivé. Les publications et confirmations déjà enregistrées restent accessibles. "(configure)}}}
            @else if team.manage{section{details open[notes.is_empty()]{summary{"Nouvelle relève"}(edit(id,&day,&options,None))}}}
            @if notes.is_empty(){
                section.logbook-empty{
                    (crate::web::icons::icon("EmptyTray"))
                    h2{"Aucune relève pour cette journée"}
                    p{"Les relèves publiées pour cette journée apparaîtront ici."}
                }
            }
            @for (n,rs) in &notes{
                section id=(format!("releve-{}",n.id)){
                    h2{(&n.content.text.title)}
                    @if team.manage{
                        @let draft=rs.first().is_none_or(|r|r.note.version!=n.version);
                        @if draft{p{"Brouillon · version "(n.version)}}
                        @if enabled{
                            details open[draft]{summary{"Modifier la relève"}(edit(id,&day,&options,Some(n)))}
                            @if draft{form method="post" action=(PAGE){
                                (common(id,&day)) input type="hidden" name="id" value=(&n.id);
                                input type="hidden" name="expectedVersion" value=(n.version);
                                button name="action" value="publish"{"Publier cette version et prévenir l’équipe"}
                            }}
                        }
                    }
                    @for r in rs{(revision(id,&day,r,team.manage)?)}
                }
            }
        },
        true,
    ))
}
