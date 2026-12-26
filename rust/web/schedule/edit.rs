use super::*;
use crate::{
    replacements::{Candidate, ReplacementInput, suggest_draft_shift_replacements},
    rotation::{DraftShiftTiming, resolve_draft_shift_timing},
};
use maud::{Markup, html};
use roster::editor::{breaks, minute};
use uuid::Uuid;

fn missing() -> Problem {
    Problem::rule(StatusCode::NOT_FOUND, "shift_not_found", "Ce créneau est absent du scénario.")
}
fn key(d: &Draft, id: &str) -> Markup {
    html! {
        input type="hidden" name="draftId" value=(&d.id);
        input type="hidden" name="version" value=(d.version);
        input type="hidden" name="shiftId" value=(id);
    }
}
pub(super) fn controls(d: &Draft, id: &str) -> Markup {
    html! {
        form method="post" action="/planning-equipe"{
            (key(d,id))
            button.secondary name="action" value="edit"{@if id.is_empty(){"Ajouter un service"}@else{"Modifier"}}
            @if !id.is_empty(){button.secondary name="action" value="replace"{"Chercher un remplaçant"}}
        }
    }
}
fn editor(d: &Draft, shift: Option<&Shift>, people: &[(String, String)], suggested: Option<&str>) -> Markup {
    let date = shift.map_or(d.start_date, |s| s.date);
    let person = suggested.or_else(|| shift.map(|s| s.user_id.as_str()));
    let mut slots = BTreeMap::new();
    let mut posts = BTreeMap::new();
    for day in d.start_date.iter_days().take_while(|day| day <= &d.end_date) {
        if let Ok(settings) = settings_at(&d.settings_snapshot.revisions, day) {
            for slot in &settings.slots {
                slots.insert(&slot.code, &slot.label);
            }
            for post in &settings.positions {
                posts.insert(&post.code, &post.label);
            }
        }
    }
    let time = workspace::hhmm;
    let pauses = shift
        .and_then(|s| s.planned_breaks.as_deref())
        .unwrap_or_default()
        .iter()
        .map(|b| format!("{}{}/{}", if b.day_offset == 1 { "+" } else { "" }, time(b.start_minute), b.duration_minutes))
        .collect::<Vec<_>>()
        .join(" ");
    html! {
        form method="post" action="/planning-equipe"{
            (key(d,shift.map_or("",|s|&s.id)))
            @if shift.is_some(){button.secondary name="action" value="replace" formnovalidate{"Examiner les remplaçants"}}
            label{"Collaborateur" select name="userId" required{
                option value=""{"Choisir"}
                @for (id,name) in people{option value=(id) selected[person==Some(id)]{(name)}}
            }}
            label{"Jour" input name="date" type="date" required min=(d.start_date) max=(d.end_date) value=(date);}
            label{"Créneau" select name="slotCode" required{@for (code,label) in slots{option value=(code) selected[shift.is_some_and(|s|s.slot_code==*code)]{(label)" · "(code)}}}}
            label{"Poste" select name="positionCode" required{@for (code,label) in posts{option value=(code) selected[shift.is_some_and(|s|s.position_code==*code)]{(label)" · "(code)}}}}
            fieldset{
                legend{"Horaires et pauses"}
                label{input type="checkbox" name="customTiming" checked[shift.is_some()];" Utiliser ces horaires à la place de ceux du créneau"}
                label{"Début du service" input type="time" name="start" autofocus[suggested.is_some()] value=(shift.map_or(String::new(), |s|time(s.start_minute)));}
                label{"Fin du service" input type="time" name="end" value=(shift.map_or(String::new(), |s|time(s.end_minute)));}
                label{input type="checkbox" name="nextDay" checked[shift.is_some_and(|s|s.end_day_offset==1)];" Fin le lendemain"}
                label{"Pause totale en minutes" input type="number" min="0" max="240" name="breakMinutes" value=(shift.map_or(0,|s|s.break_minutes));}
                label{"Horaires des pauses, par exemple 12:00/30 ou +01:30/10 le lendemain" input name="breaks" value=(pauses);}
            }
            button name="action" value="saveShift"{"Enregistrer le service"}
        }
        @if let Some(s)=shift{details{summary{"Supprimer ce service"}
            form method="post" action="/planning-equipe"{(key(d,&s.id)) button name="action" value="removeShift"{"Confirmer la suppression"}}
        }}
    }
}
pub(super) async fn prepare(pool: &sqlx::PgPool, u: &User, f: &Fields) -> Result<Response> {
    let mut tx = readonly(pool).await?;
    let d = draft(&mut tx, u, f.text("draftId", 128, true)?, f.number("version", 1, i32::MAX - 1)?, None).await?;
    let suggest = f.get("action") == "replace";
    let id = f.text("shiftId", 128, suggest)?;
    let people = db::people(&mut tx, &u.org, &d.team_id).await?;
    let (d, rows, inputs) = if suggest {
        let data = Inputs::load(&mut tx, u, d).await?;
        if data.team.members.len() > 300 {
            return Err(invalid(
                "too_many_candidates",
                "La recherche est limitée à 300 personnes. Choisissez un collaborateur puis simulez le scénario.",
            ));
        }
        let names = people.iter().cloned().collect::<BTreeMap<_, _>>();
        let mut neighbours = data.neighbours;
        let d = data.draft;
        neighbours.extend(data.previous.into_iter().map(|r| r.shift).filter(|s| d.protected(&s.id)));
        let input = ReplacementInput {
            team_id: d.team_id.clone(),
            start: d.start_date,
            end: d.end_date,
            shift: data.rows.iter().find(|r| r.shift.id == id).ok_or_else(missing)?.shift.clone(),
            shifts: data.rows.iter().map(|r| r.shift.clone()).collect(),
            members: data
                .team
                .members
                .into_iter()
                .map(|member| Candidate { name: names.get(&member.id).cloned().unwrap_or_default(), member })
                .collect(),
            assignments: data.team.assignments.into_iter().map(|a| a.data).collect(),
            neighbouring_shifts: neighbours,
            revisions: d.settings_snapshot.revisions.clone(),
        };
        (d, data.rows, Some(input))
    } else {
        let rows = if id.is_empty() {
            vec![]
        } else {
            shifts(&mut tx, &u.org, &d.team_id, d.start_date, d.end_date, Some(&d.id)).await?
        };
        (d, rows, None)
    };
    tx.commit().await?;
    let back = route(&d.team_id, d.start_date, d.end_date, &d.id);
    let content = if let Some(input) = inputs {
        let results = tokio::task::spawn_blocking(move || suggest_draft_shift_replacements(&input))
            .await
            .map_err(|_| Problem::internal())?
            .map_err(domain)?;
        html! {h1{"Remplaçants possibles"}p{"Chaque proposition tient compte des absences et des autres services. Simulez le scénario après modification."}
             @if results.is_empty(){p{"Aucun autre collaborateur."}}
             @for c in results{
                  section{h2{(&c.name)}p{@if c.eligible{"Disponible"}@else{"Indisponible"}@if let Some(load)=c.load_ratio{" · charge "(format!("{:.1}",load*100.0))" %"}}
                      @for issue in c.issues{p{(issue.message)}}
                      @if c.eligible{form method="post" action="/planning-equipe"{
                          (key(&d,id))input type="hidden" name="suggested" value=(c.user_id);
                          button name="action" value="edit"{"Choisir "(&c.name)}
                      }}
                  }
             }
        }
    } else {
        let shift =
            if id.is_empty() { None } else { Some(&rows.iter().find(|r| r.shift.id == id).ok_or_else(missing)?.shift) };
        html! {h1{@if shift.is_some(){"Modifier un service"}@else{"Ajouter un service"}}(editor(&d,shift,&people,Some(f.get("suggested")).filter(|s|!s.is_empty())))}
    };
    Ok(pages::layout("Services du scénario", html! {a href=(back){"Retour au scénario"}(content)}, true))
}

pub(super) async fn save(tx: &mut PgConnection, u: &User, f: &Fields) -> Result<Response> {
    let remove = f.get("action") == "removeShift";
    let id = f.text("shiftId", 128, remove)?;
    let who = f.text("userId", 128, !remove)?;
    let extra = [who];
    let version = f.number("version", 1, i32::MAX - 1)?;
    let d = draft(tx, u, f.text("draftId", 128, true)?, version, Some(if remove { &[] } else { &extra })).await?;
    let operation = if remove {
        "remove"
    } else if id.is_empty() {
        "add"
    } else {
        "update"
    };
    let mut audit = json!({"previousVersion":version,"shiftId":(!id.is_empty()).then_some(id),"operation":operation});
    if remove {
        let n=sqlx::query(r#"DELETE FROM "TeamShift" WHERE id=$1 AND "organizationId"=$2 AND "teamId"=$3 AND "draftId"=$4 AND NOT active"#)
            .bind(id).bind(&u.org).bind(&d.team_id).bind(&d.id).execute(&mut *tx).await?.rows_affected();
        if n != 1 {
            return Err(missing());
        }
    } else {
        let date = civil(f.get("date"))?;
        if date < d.start_date || date > d.end_date {
            return Err(invalid("outside_draft", "Le créneau doit rester dans la période du scénario."));
        }
        let settings = settings_at(&d.settings_snapshot.revisions, date).map_err(domain)?;
        let unknown = || invalid("unknown_slot", "Choisissez un poste et un créneau valides à cette date.");
        let slot = settings.slots.iter().find(|s| s.code == f.get("slotCode")).ok_or_else(unknown)?;
        let post = settings.positions.iter().find(|s| s.code == f.get("positionCode")).ok_or_else(unknown)?;
        if !db::people(tx, &u.org, &d.team_id).await?.iter().any(|(person, _)| person == who) {
            return Err(Problem::denied("Cette personne ne fait pas partie de l’équipe."));
        }
        let custom = f.enabled("customTiming");
        let timing = if custom {
            Some(DraftShiftTiming {
                start_minute: minute(f.get("start"))?,
                end_minute: minute(f.get("end"))?,
                end_day_offset: i32::from(f.enabled("nextDay")),
                break_minutes: f.number("breakMinutes", 0, 240)?,
                planned_breaks: breaks(f.text("breaks", 300, false)?)?,
            })
        } else {
            None
        };
        let t = resolve_draft_shift_timing(settings, slot, date, timing).map_err(domain)?;
        if d.settings_snapshot.today_adjustment.is_some() && t.starts_at <= Utc::now().timestamp_millis() {
            return Err(started());
        }
        if id.is_empty() {
            let count: i64 = sqlx::query_scalar(
                r#"SELECT count(*) FROM "TeamShift" WHERE "organizationId"=$1 AND "draftId"=$2 AND "teamId"=$3"#,
            )
            .bind(&u.org)
            .bind(&d.id)
            .bind(&d.team_id)
            .fetch_one(&mut *tx)
            .await?;
            if count >= 12000 {
                return Err(large());
            }
            let shift = Shift {
                id: Uuid::new_v4().to_string(),
                team_id: d.team_id.clone(),
                user_id: who.to_owned(),
                date,
                slot_code: slot.code.clone(),
                position_code: post.code.clone(),
                start_minute: t.start_minute,
                end_minute: t.end_minute,
                end_day_offset: t.end_day_offset,
                break_minutes: t.break_minutes,
                planned_breaks: t.planned_breaks,
                required_skill_ids: post.skill_ids.clone(),
                time_zone: t.time_zone,
                starts_at: t.starts_at,
                ends_at: t.ends_at,
            };
            insert_shifts(tx, &u.org, &d.id, &[shift]).await?;
        } else {
            let n=sqlx::query(r#"UPDATE "TeamShift" SET "userId"=$5,date=$6,"slotCode"=$7,"positionCode"=$8,"startMinute"=$9,"endMinute"=$10,"endDayOffset"=$11,"breakMinutes"=$12,
                "timeZone"=$13,"startsAt"=to_timestamp($14/1000.0) AT TIME ZONE 'UTC',"endsAt"=to_timestamp($15/1000.0) AT TIME ZONE 'UTC',"requiredSkillIds"=$16,"plannedBreaks"=$17,
                version=version+1,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2 AND "teamId"=$3 AND "draftId"=$4 AND NOT active"#)
                .bind(id).bind(&u.org).bind(&d.team_id).bind(&d.id).bind(who).bind(date.to_string()).bind(&slot.code).bind(&post.code)
                .bind(t.start_minute).bind(t.end_minute).bind(t.end_day_offset).bind(t.break_minutes).bind(t.time_zone).bind(t.starts_at).bind(t.ends_at)
                .bind(json!(post.skill_ids)).bind(json!(t.planned_breaks.unwrap_or_default())).execute(&mut *tx).await?.rows_affected();
            if n != 1 {
                return Err(missing());
            }
        }
        audit["userId"] = json!(who);
        audit["date"] = json!(date);
        audit["customTiming"] = json!(custom);
    }
    sqlx::query(r#"UPDATE "TeamPlanningDraft" SET version=version+1,"simulationHash"=NULL,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2 AND version=$3 AND status='DRAFT'"#)
       .bind(&d.id).bind(&u.org).bind(version).execute(&mut *tx).await?;
    notify::audit(tx, &u.org, Some(&u.id), "planning_draft_edited", "TeamPlanningDraft", &d.id, audit).await?;
    Ok(d.redirect())
}
