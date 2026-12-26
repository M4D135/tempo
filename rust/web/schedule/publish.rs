use super::*;
use crate::simulation::{
    PlanningChangeNotice, PlanningIssueLevel as Level, PlanningSimulation, SimulateTeamPlanningInput,
    simulate_team_planning,
};
use maud::html;

struct Calculation {
    fingerprint: String,
    hash: String,
    result: PlanningSimulation,
    day: NaiveDate,
}
fn calculate(inputs: Inputs) -> Result<Calculation> {
    let fingerprint = digest(&inputs)?;
    let d = &inputs.draft;
    let snapshot = &d.settings_snapshot;
    let settings = settings_at(&snapshot.revisions, d.start_date).map_err(domain)?.clone();
    let now = Utc::now();
    let day = db::today(&settings.timezone)?;
    let mut list = inputs.rows.into_iter().map(|r| r.shift).collect::<Vec<_>>();
    let previous = inputs.previous.into_iter().map(|r| r.shift).collect::<Vec<_>>();
    list.extend(previous.iter().filter(|s| d.protected(&s.id)).cloned());
    let mut result = simulate_team_planning(&SimulateTeamPlanningInput {
        team_id: d.team_id.clone(),
        start: d.start_date,
        end: d.end_date,
        settings,
        revisions: Some(snapshot.revisions.clone()),
        shifts: list,
        members: inputs.team.members,
        neighbouring_shifts: Some(inputs.neighbours),
        coverage_dates: None,
        as_of: snapshot.today_adjustment.as_ref().map(|_| now.timestamp_millis()),
        change_notice: Some(PlanningChangeNotice {
            previous,
            published_dates: inputs.published.into_iter().collect(),
            now: now.timestamp_millis(),
        }),
    })
    .map_err(domain)?;
    if snapshot.today_adjustment.is_some() {
        for issue in &mut result.issues {
            if issue.code != "overlap" && issue.shift_id.as_ref().is_some_and(|id| d.protected(id)) {
                issue.level = Level::Warn
            }
        }
        result.can_publish = !result.issues.iter().any(|i| i.level == Level::Block)
    }
    let hash = digest(&(&fingerprint, &result))?;
    Ok(Calculation { fingerprint, hash, result, day })
}
pub(super) fn issues(result: &PlanningSimulation) -> maud::Markup {
    html! {@if result.issues.is_empty(){p{"Aucune anomalie détectée."}}
    @else{section{h2{"Points à vérifier"}ul{@for issue in &result.issues{
        li{strong{@if issue.level==Level::Block{"Bloquant"}@else{"Avertissement"}}" · "(pages::date_fr(&issue.date.to_string()))" · "(&issue.message)}
    }}}}
    }
}
pub(super) fn coverage(result: &PlanningSimulation) -> maud::Markup {
    html! {@if !result.coverage.is_empty(){section{h2{"Couverture par poste"}table{
        thead{tr{th{"Jour"}th{"Créneau"}th{"Poste"}th{"Disponibles"}th{"Requis"}th{"En attente"}}}
        tbody{@for c in &result.coverage{
            tr class=[c.below.then_some("error")]{td{(pages::date_fr(&c.date.to_string()))}td{(&c.slot_code)}td{(&c.position_code)}td{(c.available)}td{(c.required)}td{(c.tentative)}}
        }}
    }}}}
}
fn preview(d: &Draft, calc: &Calculation) -> Response {
    let result = &calc.result;
    let warn = result.issues.iter().any(|i| i.level == Level::Warn);
    pages::layout(
        "Simulation du planning",
        html! {
            a href=(route(&d.team_id,d.start_date,d.end_date,&d.id)){"Retour au scénario"}
            h1{"Simulation du planning"}
            p{(result.shift_count)" services · "(result.total_minutes/60)" h "(format!("{:02}",result.total_minutes%60))}
            (issues(result))
            @if result.can_publish{
                section{h2{"Publier le planning"}
                    p{"Les services publiés pour cette période seront remplacés. Les personnes concernées recevront une notification."}
                    form method="post" action="/planning-equipe"{
                        input type="hidden" name="draftId" value=(&d.id);
                        input type="hidden" name="version" value=(d.version);
                        input type="hidden" name="simulationHash" value=(&calc.hash);
                        @if warn{label{"Motif d’acceptation des avertissements (10 à 1 000 caractères)" textarea name="exceptionReason" minlength="10" maxlength="1000" required{}}}
                        button name="action" value="publish"{"Confirmer la publication"}
                    }
                }
            }@else{p.error role="alert"{"Publication bloquée. Corrigez les points signalés avant de publier."} button disabled{"Publier ce planning"}}
            (coverage(result))
        },
        true,
    )
}
pub(super) async fn run(pool: &sqlx::PgPool, u: &User, f: &Fields) -> Result<Response> {
    let id = f.text("draftId", 128, true)?;
    let version = f.number("version", 1, i32::MAX - 1)?;
    let mut tx = readonly(pool).await?;
    let before = draft(&mut tx, u, id, version, None).await?;
    let data = Inputs::load(&mut tx, u, before).await?;
    tx.commit().await?;
    let calc = tokio::task::spawn_blocking(move || calculate(data)).await.map_err(|_| Problem::internal())??;
    store::serializable(pool,&(u,f,calc,id,version),|tx,(u,f,calc,id,version)|Box::pin(async move{
        let d=draft(tx,u,id,*version,Some(&[])).await?;
        let inputs=Inputs::load(tx,u,d).await?;
        let d=&inputs.draft;
        let zone=&settings_at(&d.settings_snapshot.revisions,d.start_date).map_err(domain)?.timezone;
        if calc.fingerprint!=digest(&inputs)? || db::today(zone)?!=calc.day{return Err(changed())}
        if f.get("action")=="simulate"{
            sqlx::query(r#"UPDATE "TeamPlanningDraft" SET "simulationHash"=$3,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2 AND version=$4 AND status='DRAFT'"#)
               .bind(id).bind(&u.org).bind(&calc.hash).bind(version).execute(&mut *tx).await?;
            return Ok(preview(d,calc))
        }
        if f.get("simulationHash")!=calc.hash || d.simulation_hash.as_deref()!=Some(&calc.hash){
            return Err(conflict("stale_simulation","Le planning ou les disponibilités ont changé. Relancez la simulation."))
        }
        publish(tx,u,&inputs,&calc.result,f.get("exceptionReason")).await
    })).await
}
async fn publish(
    tx: &mut PgConnection,
    u: &User,
    inputs: &Inputs,
    result: &PlanningSimulation,
    reason: &str,
) -> Result<Response> {
    let d = &inputs.draft;
    if !result.can_publish {
        return Err(invalid("blocked_planning", "Corrigez les points bloquants de la simulation."));
    }
    let warnings = result.issues.iter().filter(|i| i.level == Level::Warn).collect::<Vec<_>>();
    if !warnings.is_empty() && !(10..=1000).contains(&reason.encode_utf16().count()) {
        return Err(invalid(
            "exception_reason_required",
            "Expliquez en 10 à 1 000 caractères pourquoi les avertissements sont acceptables.",
        ));
    }
    let now = Utc::now().timestamp_millis();
    let removed = inputs.previous.iter().filter(|r| !d.protected(&r.shift.id)).collect::<Vec<_>>();
    if inputs.rows.iter().chain(removed.iter().copied()).any(|r| r.shift.starts_at <= now) {
        return Err(started());
    }
    let ids = removed.iter().map(|r| r.shift.id.as_str()).collect::<Vec<_>>();
    let n=sqlx::query(r#"UPDATE "TeamShift" SET active=false,version=version+1,"updatedAt"=now()
        WHERE "organizationId"=$1 AND "teamId"=$2 AND id=ANY($3) AND active AND "startsAt">clock_timestamp() AT TIME ZONE 'UTC'"#)
        .bind(&u.org).bind(&d.team_id).bind(&ids).execute(&mut *tx).await?.rows_affected();
    if n != ids.len() as u64 {
        return Err(started());
    }
    let n=sqlx::query(r#"UPDATE "TeamPlanningDraft" SET status='PUBLISHED',version=version+1,"publishedAt"=now(),"publishedById"=$5,"updatedAt"=now()
        WHERE "organizationId"=$1 AND id=$2 AND version=$3 AND "configVersion"=$4 AND status='DRAFT'"#)
        .bind(&u.org).bind(&d.id).bind(d.version).bind(d.config_version).bind(&u.id).execute(&mut *tx).await?.rows_affected();
    if n != 1 {
        return Err(stale());
    }
    let n=sqlx::query(r#"UPDATE "TeamShift" SET active=true,"updatedAt"=now() WHERE "organizationId"=$1 AND "teamId"=$2 AND "draftId"=$3 AND NOT active AND "startsAt">clock_timestamp() AT TIME ZONE 'UTC'"#)
        .bind(&u.org).bind(&d.team_id).bind(&d.id).execute(&mut *tx).await?.rows_affected();
    if n != inputs.rows.len() as u64 {
        return Err(started());
    }
    let short = warnings.iter().copied().filter(|w| w.code == "short_notice").collect::<Vec<_>>();
    let first = short.iter().filter(|w| w.first_publication == Some(true)).count();
    let protected =
        inputs.previous.iter().filter(|r| d.protected(&r.shift.id)).map(|r| &r.shift.id).collect::<Vec<_>>();
    notify::audit(tx,&u.org,Some(&u.id),"planning_published","TeamPlanningDraft",&d.id,json!({
        "teamId":d.team_id,"startDate":d.start_date,"endDate":d.end_date,"shiftCount":result.shift_count,"replacedShifts":ids.len(),
        "warnings":warnings.len(),"acceptedWarnings":warnings,"exceptionReason":(!warnings.is_empty()).then_some(reason),
        "protectedShiftIds":protected,"shortNoticeChanges":short.len()-first,"shortNoticePublications":first
    })).await?;
    let mut notices = BTreeMap::new();
    for issue in short {
        if let Some(person) = &issue.user_id {
            let first_only = notices.entry(person).or_insert(true);
            *first_only &= issue.first_publication == Some(true);
        }
    }
    let affected = inputs.rows.iter().chain(removed.iter().copied()).map(|r| &r.shift.user_id).collect::<BTreeSet<_>>();
    let url = format!("/planning-equipe?equipe={}", d.team_id);
    let key = format!("planning:{}:published:{}", d.id, d.version + 1);
    for id in affected {
        let mut body = format!("Période du {} au {}.", d.start_date, d.end_date);
        if let Some(first_only) = notices.get(id) {
            body.push_str(if *first_only {
                " Un service des prochains jours vient d’être publié. Vérifiez vos horaires."
            } else {
                " Un service des prochains jours a changé. Vérifiez vos horaires."
            })
        }
        notify::notify(
            tx,
            &u.org,
            notify::Notice {
                user_id: id,
                kind: "planning_published",
                title: "Votre planning d’équipe a été publié",
                body: Some(&body),
                url: Some(&url),
                key: Some(&key),
                ..Default::default()
            },
        )
        .await?;
    }
    Ok(Redirect::to(&route(&d.team_id, d.start_date, d.end_date, "")).into_response())
}
