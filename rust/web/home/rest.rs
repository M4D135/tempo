use super::*;
use crate::{ledger, pilotage::*};
use chrono::Duration;
use sqlx::PgConnection;

/// La vue de repos exclut les motifs, les libellés, les absences privées
/// et les comptes de types désactivés, y compris pour le titulaire.
async fn load(tx: &mut PgConnection, u: &User, date: NaiveDate) -> Result<RestPlanningResult> {
    let cfg = RestPlanningConfig::default();
    let margin = Duration::days(cfg.adjacent_non_working_cap_days);
    let from = date - Duration::days(cfg.lookback_days) - margin;
    let end = date + Duration::days(*cfg.horizons.iter().max().unwrap_or(&0)) + margin;
    let today = date.to_string();
    let (schedule, configured) = store::schedule_source(tx, &u.org, &u.id).await?;
    let holidays=sqlx::query_scalar::<_,String>(r#"SELECT h.date FROM "User" u
       LEFT JOIN "Site" s ON s.id=u."siteId" AND s."organizationId"=$1
       JOIN "HolidayCalendar" c ON c."organizationId"=$1 AND c.id=COALESCE(s."holidayCalendarId",
        (SELECT id FROM "HolidayCalendar" WHERE "organizationId"=$1 ORDER BY name,id LIMIT 1))
       JOIN "Holiday" h ON h."holidayCalendarId"=c.id WHERE u."organizationId"=$1 AND u.id=$2 AND h.date BETWEEN $3 AND $4"#)
        .bind(&u.org).bind(&u.id).bind((from-margin).to_string()).bind((end+margin).to_string()).fetch_all(&mut *tx).await?.into_iter().collect();
    let (mut observed_from,account_count,entries)=sqlx::query_as::<_,(Option<String>,i64,Value)>(r#"WITH accounts AS (
        SELECT a.id,a."periodStart",a."periodEnd">=$3 AS current FROM "LeaveBalanceAccount" a
        JOIN "LeaveType" l ON l.id=a."leaveTypeId" AND l."organizationId"=$1 AND l.active AND l."countsAsRest" AND l."privacyLevel"='PUBLIC'
        WHERE a."userId"=$2 AND a."periodStart"<=$3 AND a."periodEnd">=$4
    ) SELECT min("periodStart"),count(*) FILTER(WHERE current),
       COALESCE((SELECT jsonb_agg(entries) FROM (SELECT x.type,sum(x.quantity) AS quantity
       FROM "LeaveBalanceTransaction" x JOIN accounts a ON a.id=x."accountId" WHERE a.current GROUP BY x.type) entries),'[]')
       FROM accounts"#)
       .bind(&u.org).bind(&u.id).bind(&today).bind(from.to_string()).fetch_one(&mut *tx).await?;
    let entries: Vec<ledger::Entry> = serde_json::from_value(entries).map_err(|_| Problem::internal())?;
    let s = ledger::summarize(&entries);
    let balance = (account_count > 0).then_some(RestBalanceInput {
        account_count,
        entitled: s.entitled,
        consumed: s.consumed,
        reserved: s.reserved,
        available: s.available,
    });
    let mut approved_leaves = vec![];
    let mut pending_leaves = vec![];
    for (status,v) in sqlx::query_as::<_,(String,Value)>(r#"SELECT r.status::text,jsonb_build_object('startDate',r."startDate",'endDate',r."endDate",
       'startPart',r."startPart",'endPart',r."endPart") FROM "LeaveRequest" r
       JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=$1 AND l.active AND l."countsAsRest" AND l."privacyLevel"='PUBLIC'
       WHERE r."organizationId"=$1 AND r."userId"=$2 AND r."endDate">=$3 AND r."startDate"<=$4 AND
       r.status IN ('APPROVED','PENDING','CHANGES_REQUESTED','CANCELLATION_PENDING','SHORTEN_PENDING') ORDER BY r."startDate",r.id"#)
       .bind(&u.org).bind(&u.id).bind(from.to_string()).bind(end.to_string()).fetch_all(tx).await?{
        let leave:RestLeaveInput=serde_json::from_value(v).map_err(|_|Problem::internal())?;
        if status=="APPROVED" && leave.start_date<=today && observed_from.as_ref().is_none_or(|d|*d>leave.start_date){
            observed_from=Some(leave.start_date.clone())
        }
        let ch=rest_planning_channels_for_status(&status);
        if ch.approved{approved_leaves.push(leave.clone())}
        if ch.pending_kind.is_some(){pending_leaves.push(PendingRestLeaveInput{leave,kind:ch.pending_kind})}
    }
    compute_rest_planning(&RestPlanningInput {
        today,
        approved_leaves,
        pending_leaves,
        schedule,
        holidays,
        balance,
        observed_from,
        schedule_source: if configured { RestScheduleSource::Configured } else { RestScheduleSource::Default },
        config: Some(cfg),
    })
    .map_err(planstore::domain)
}
fn pending_hint(p: &RestPending) -> String {
    let mut hints = vec![];
    if p.new_request_count_90 > 0 {
        hints.push(format!("{} demandés", leaves::duration_label(p.requested_days_90, "DAYS")));
    }
    let changes = p.modification_count_90;
    if changes > 0 {
        hints.push(format!("{changes} modification{}", if changes > 1 { "s" } else { "" }));
    }
    if hints.is_empty() { "Aucune demande en attente".to_owned() } else { format!("{}, à part", hints.join(" · ")) }
}

pub(super) async fn view(tx: &mut PgConnection, u: &User, date: NaiveDate) -> Result<Markup> {
    let r = load(tx, u, date).await?;
    let (symbol, title) = match r.state {
        RestPlanningState::DataInsufficient => ("🌱", "Données à compléter"),
        RestPlanningState::NoApprovedBreak => ("🗓️", "Rien d’approuvé à 90 j"),
        RestPlanningState::ShortBreaksOnly => ("🧩", "Pauses courtes planifiées"),
        RestPlanningState::ContinuousBreakPlanned => ("🏕️", "Coupure continue planifiée"),
        RestPlanningState::Planned => ("☕", "Planning renseigné"),
    };
    let confidence = match r.confidence {
        RestPlanningConfidence::Insufficient => "Données insuffisantes",
        RestPlanningConfidence::Limited => "Lecture partielle",
        RestPlanningConfidence::Good => "Données complètes",
    };
    let date_label = |s: &str| s.parse::<NaiveDate>().map(short_date).unwrap_or_else(|_| date_fr(s));
    let days = |value| leaves::duration_label(value, "DAYS");
    Ok(html! {
        div.rest-heading{
            span aria-hidden="true"{(symbol)}
            div{
                h2{"Mes pauses, en un coup d’œil"}
                div{span{(title)}(confidence)}
            }
        }
        dl.rest-facts{
            div{
                dt{"Dernière coupure"}
                @if let Some(b)=&r.last_significant_break{
                    dd{(date_label(&b.brk.leave_end))}dd{(days(b.brk.leave_days))" posés"}
                }@else{dd{"Non retrouvée"}dd{(r.data_quality.observed_days)" j d’historique"}}
            }
            div{
                dt{"Prochaine pause"}
                @if let Some(b)=&r.next_approved_break{
                    dd{(date_label(&b.brk.leave_start))}dd{@if b.ongoing{"En cours"}@else{"dans "(b.days_until_start)" j"}}
                }@else{dd{"Non planifiée"}dd{"Congés approuvés"}}
            }
            @if let Some(h)=r.horizons.iter().find(|h|h.days==90){
                div{
                    dt{"À 90 jours"}
                    dd{(days(h.approved_days))}
                    dd{(h.break_count) (if h.break_count>1{" coupures approuvées"}else{" coupure approuvée"})}
                }
            }
            div{
                dt{"Disponible"}
                dd{@if let Some(b)=&r.balance{(days(b.available))}@else{"Non disponible"}}
                dd{(pending_hint(&r.pending))}
            }
        }
        details{summary{"Comprendre ces repères"}
            p{(r.data_quality.observed_days)" jours observés"}
            @if let Some(b)=r.last_significant_break{p{"Dernière pause longue du "(date_fr(&b.brk.calendar_start))" au "(date_fr(&b.brk.calendar_end))}}
            @if let Some(b)=r.next_approved_break{p{(if b.ongoing{"Pause en cours"}else{"Prochaine pause"})" du "(date_fr(&b.brk.calendar_start))" au "(date_fr(&b.brk.calendar_end))" · "(b.brk.calendar_days)" jours calendaires"}}
            div.cards{@for h in r.horizons{div{strong{(number(h.approved_days))" j approuvés"}p{"Sur "(h.days)" jours · "(h.break_count)" pause(s)"}}}}
            @if r.pending.request_count_90>0{p{(r.pending.request_count_90)" demande(s) en attente sur 90 jours, dont "(r.pending.cancellation_count_90)" annulation(s) et "(r.pending.shortening_count_90)" réduction(s)."}}
            p{"Seules les absences publiques comptant comme repos sont incluses. Ces indications ne constituent pas une évaluation médicale."}
            @if let Some(b)=r.balance{p{"Solde disponible pour le repos · "(number(b.available))" j"}}
            @for rule in r.rules{p{strong{(rule.title)}" "(rule.detail)}}
        }
    })
}
