use super::*;
use crate::{
    attendance::AttendanceState as Clock,
    planning_settings::{TeamPlanningRevision, planning_settings_at},
};
use punches::local;
use sqlx::{PgConnection, Row};

pub(super) async fn view(
    tx: &mut PgConnection,
    u: &User,
    access: &HomeAccess,
    clock: Option<clocking::CurrentClock>,
) -> Result<Markup> {
    let swaps: i64 = sqlx::query_scalar(
        r#"SELECT count(*) FROM "ShiftSwapRequest" r
       JOIN "Team" t ON r."teamId"=t.id AND t.active AND t."organizationId"=$1
       JOIN "TeamShift" a ON a.id=r."offeredShiftId" AND a."organizationId"=$1 AND a."teamId"=t.id
       JOIN "TeamShift" b ON b.id=r."requestedShiftId" AND b."organizationId"=$1 AND b."teamId"=t.id
       WHERE r."organizationId"=$1 AND r."recipientId"=$2 AND r.status='PEER_PENDING'
       AND a.active AND b.active AND a."startsAt">now() AND b."startsAt">now()"#,
    )
    .bind(&u.org)
    .bind(&u.id)
    .fetch_one(&mut *tx)
    .await?;
    let clock = clock.filter(|c| {
        c.state != Clock::Outside || access.attendance && (!c.allowed_kinds.is_empty() || c.last_point.is_some())
    });
    if swaps == 0 && !access.planning && !access.attendance && clock.is_none() {
        return Ok(html! {});
    }
    let mut shifts = vec![];
    if access.planning {
        for r in sqlx::query(r#"SELECT s."teamId",t.name,s.date,s."timeZone",s."positionCode",
            (extract(epoch FROM s."startsAt")*1000)::bigint AS start,(extract(epoch FROM s."endsAt")*1000)::bigint AS finish,
            d."settingsSnapshot"->'revisions' AS revisions FROM "TeamShift" s JOIN "Team" t ON t.id=s."teamId" AND t.active AND t."organizationId"=$1
            JOIN "TeamPlanningDraft" d ON d.id=s."draftId" AND d."organizationId"=$1 AND d."teamId"=s."teamId" AND d.status='PUBLISHED'
            WHERE s."organizationId"=$1 AND s."userId"=$2 AND s.active AND s."endsAt">now() ORDER BY s."startsAt",s.id LIMIT 4"#)
            .bind(&u.org).bind(&u.id).fetch_all(tx).await?{
            let team:String=r.try_get("teamId")?;
            let name:String=r.try_get("name")?;
            let date:String=r.try_get("date")?;
            let zone:String=r.try_get("timeZone")?;
            let code:String=r.try_get("positionCode")?;
            let start:i64=r.try_get("start")?;
            let end:i64=r.try_get("finish")?;
            let revs:Vec<TeamPlanningRevision>=serde_json::from_value(r.try_get::<Option<Value>,_>("revisions")?.unwrap_or(Value::Null)).unwrap_or_default();
            let label=planning_settings_at(&revs,planstore::civil(&date)?).ok().and_then(|s|s.positions.iter().find(|p|p.code==code)).map_or(&code,|p|&p.label);
            shifts.push(html!{
                a.slot href={"/planning-equipe?equipe="(clocking::url_encode(&team))"&debut="(date)}{
                    strong{(date_fr(&date))}br;
                    (local(start,&zone,"%H:%M"))" → "(local(end,&zone,"%H:%M"))
                    @if local(start,&zone,"%F")!=local(end,&zone,"%F"){" (+1 j)"}
                    br;small{(name)" · "(label)" · "(zone)}
                }
            });
        }
    }
    Ok(html! {
        section.my-planning aria-label="Mon planning et mon pointage"{
            div.calbar{
                h2{(icon("CalendarClock"))" "(if access.planning{"Mon planning"}else if access.attendance || clock.is_some(){"Ma badgeuse"}else{"Mes échanges en cours"})}
                @if access.planning{a href="/planning-equipe"{"Tous mes horaires"}}
                @if access.attendance{a href="/pointage"{"Ouvrir ma badgeuse"}}
            }
            @if let Some(c)=clock{
                article aria-label="État de ma badgeuse"{
                    div{
                        strong{(match c.state{Clock::Working=>"En service",Clock::Break=>"En pause",Clock::Outside if c.last_point.is_some()=>"Service terminé",_=>"Pas encore d’entrée"})}
                        " · "(c.team_name)" · "(date_fr(&c.work_date))
                        @if let Ok(asof)=chrono::DateTime::parse_from_rfc3339(&c.server_now){
                            br;small{"État à "(local(asof.timestamp_millis(),&c.time_zone,"%H:%M"))" · "(c.time_zone)}
                        }
                    }
                    a href={"/pointage?teamId="(clocking::url_encode(&c.team_id))}{(if access.attendance{"Voir ma journée"}else{"Terminer mon service"})}
                }
            }
            @if swaps>0{p{a href="/planning-equipe/echanges"{(swaps)" proposition(s) d’échange à examiner"}}}
            @if !shifts.is_empty(){div.cards{@for shift in shifts{(shift)}}}
            @else if access.planning{p{"Vos prochains créneaux apparaîtront ici dès la publication du planning par votre responsable."}}
        }
    })
}
