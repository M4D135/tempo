use super::*;
use ShiftSwapStatus as Status;
use axum::extract::Query;
#[derive(Deserialize, Default)]
#[serde(default)]
pub(in crate::web) struct Options {
    equipe: String,
    debut: String,
    fin: String,
    offre: String,
    service: String,
}
pub(super) fn label(item: &Service) -> String {
    let s = item.shift();
    format!(
        "{} · {} · {} – {}{} · {} · {}",
        item.name,
        pages::date_fr(&s.date.to_string()),
        workspace::hhmm(s.start_minute),
        workspace::hhmm(s.end_minute),
        if s.end_day_offset > 0 { " +1" } else { "" },
        s.slot_code,
        s.position_code
    )
}
pub(super) async fn people(
    tx: &mut PgConnection,
    org: &str,
    team: &str,
    start: NaiveDate,
    end: NaiveDate,
) -> Result<Vec<(String, String)>> {
    Ok(sqlx::query_as(r#"SELECT u.id,coalesce(u."displayName",concat_ws(' ',u."firstName",u."lastName")) FROM "User" u WHERE u."organizationId"=$1 AND u.status='ACTIVE' AND u."deletedAt" IS NULL
      AND (u."primaryTeamId"=$2 OR EXISTS(SELECT FROM "TeamMembership" m WHERE m."teamId"=$2 AND m."userId"=u.id AND (m."startDate" IS NULL OR m."startDate"::date<=$4::date+1)
      AND (m."endDate" IS NULL OR m."endDate"::date>=$3))) ORDER BY u."firstName",u."lastName",u.id LIMIT 501"#)
      .bind(org).bind(team).bind(PgCivil(start)).bind(PgCivil(end)).fetch_all(tx).await?)
}
async fn history(tx: &mut PgConnection, u: &User, team: &db::Team) -> Result<Markup> {
    let rows=sqlx::query_as::<_,(Value,String,String)>(r#"SELECT to_jsonb(s),coalesce(a."displayName",concat_ws(' ',a."firstName",a."lastName")),coalesce(b."displayName",concat_ws(' ',b."firstName",b."lastName"))
       FROM "ShiftSwapRequest" s JOIN "User" a ON a.id=s."requesterId" AND a."organizationId"=s."organizationId" JOIN "User" b ON b.id=s."recipientId" AND b."organizationId"=s."organizationId"
       WHERE s."organizationId"=$1 AND s."teamId"=$2 AND ($4 OR $3 IN (s."requesterId",s."recipientId"))
       AND (s.status IN ('PEER_PENDING','MANAGER_PENDING') OR s."createdAt">=now()-interval '30 days') ORDER BY s."createdAt" DESC,s.id DESC LIMIT 501"#)
       .bind(&u.org).bind(&team.id).bind(&u.id).bind(team.manage).fetch_all(&mut *tx).await?;
    if rows.len() > 500 {
        return Err(too_many());
    }
    let mut list = Vec::new();
    for (v, a, b) in rows {
        list.push((Swap::parse(v)?, a, b));
    }
    let ids = list.iter().flat_map(|(s, _, _)| s.ids()).collect::<Vec<_>>();
    let shifts = services(tx, &u.org, &team.id, &ids, false).await?;
    let now = Utc::now().timestamp_millis();
    Ok(html! {
        div.exchange-history{h2{"Échanges à suivre"}
            @if list.is_empty(){section{p{"Aucun échange en attente ni récent dans votre périmètre."}}}
            @for (swap,requester,recipient) in list{
               @let (a,b)=swap.pair(&shifts)?;
               @let pending=matches!(swap.status,Status::PeerPending|Status::ManagerPending);
               @let invalid=if pending{swap.reason(a,b,now)}else{swap.invalidation_reason};
               article{
                   h3{(requester)" et "(recipient)}
                   p{(pages::date_fr(&a.shift().date.to_string()))" à "(workspace::hhmm(a.shift().start_minute))" ↔ "(pages::date_fr(&b.shift().date.to_string()))" à "(workspace::hhmm(b.shift().start_minute))}
                   @if let Some(msg)=&swap.message{p{(msg)}}
                   @if invalid.is_some(){p{"Échange expiré"@if invalid==Some(SwapInvalidationReason::Started){" au début du premier service"}@else{" après modification du planning"}}}
                   @else{
                       p{strong{(match swap.status{Status::PeerPending=>"En attente du collègue",Status::ManagerPending=>"En attente du responsable",Status::Approved=>"Échange validé",Status::Declined=>"Échange refusé",Status::Cancelled=>"Échange annulé",Status::Stale=>"Échange expiré"})}}
                       @if pending{
                           form method="post" action=(PATH){
                               input type="hidden" name="id" value=(&swap.id);
                               input type="hidden" name="version" value=(swap.version);
                               @if swap.record.requester_id==u.id{button.secondary name="action" value="cancel"{"Annuler ma demande"}}
                               @else if swap.record.recipient_id==u.id{
                                   @if swap.status==Status::PeerPending{
                                       button name="action" value="peer_accept"{"Accepter"}
                                       button.secondary name="action" value="peer_decline"{"Refuser"}
                                   }@else{button.secondary name="action" value="peer_retract"{"Retirer mon accord"}}
                               }@else if team.manage&&swap.status==Status::ManagerPending{
                                   label{"Motif si le planning comporte des avertissements (10 à 1 000 caractères)" textarea name="exceptionReason" maxlength="1000"{}}
                                   button name="action" value="manager_approve"{"Valider l’échange"}
                                   button.secondary name="action" value="manager_decline"{"Refuser l’échange"}
                               }
                           }
                       }
                   }
               }
            }
        }
    })
}
fn too_many() -> Problem {
    invalid("planning_too_large", "Réduisez la période ou traitez les échanges en attente.")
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
    let teams = db::teams(&mut tx, &u, None, true).await?;
    let team = if !q.equipe.is_empty() {
        teams.iter().find(|t| t.id == q.equipe)
    } else {
        teams.iter().find(|t| Some(&t.id) == u.team.as_ref()).or_else(|| teams.first())
    }
    .ok_or_else(db::missing)?;
    let id = team.id.as_str();
    let start = if q.debut.is_empty() { Utc::now().with_timezone(&u.zone).date_naive() } else { civil(&q.debut)? };
    let end = if q.fin.is_empty() { start.checked_add_days(Days::new(27)).ok_or_else(large)? } else { civil(&q.fin)? };
    validate_planning_range(start, end, None).map_err(domain)?;
    let enabled = store::team_features(&mut tx, &u.org, id).await?.enabled.get("shift_swaps") == Some(&true);
    let list = history(&mut tx, &u, team).await?;
    let ids=sqlx::query_scalar::<_,String>(r#"SELECT s.id FROM "TeamShift" s JOIN "TeamPlanningDraft" d ON d.id=s."draftId" AND d."organizationId"=s."organizationId" AND d."teamId"=s."teamId"
       WHERE s."organizationId"=$1 AND s."teamId"=$2 AND s.active AND d.status='PUBLISHED' AND s.date BETWEEN $3 AND $4 AND s."startsAt">now() AT TIME ZONE 'UTC'
       ORDER BY s."startsAt",s.id LIMIT 1001"#).bind(&u.org).bind(id).bind(start.to_string()).bind(end.to_string()).fetch_all(&mut *tx).await?;
    if ids.len() > 1000 {
        return Err(too_many());
    }
    let items = services(&mut tx, &u.org, id, &ids.iter().map(String::as_str).collect::<Vec<_>>(), false).await?;
    let members = if team.manage { people(&mut tx, &u.org, id, start, end).await? } else { vec![] };
    if members.len() > 500 {
        return Err(too_many());
    }
    let actor = if !team.manage {
        impact::members(&mut tx, &u.org, &[], Some(&u.id), start, end, None).await?.pop()
    } else {
        None
    };
    tx.commit().await?;
    let visible = ids
        .iter()
        .filter_map(|s| items.get(s))
        .filter(|item| team.manage || actor.as_ref().is_some_and(|p| covers(p, item.shift())))
        .collect::<Vec<_>>();
    let offered = visible.iter().find(|a| a.shift().user_id == u.id && a.shift().id == q.offre);
    let dates = html! {input type="hidden" name="equipe" value=(id);input type="hidden" name="debut" value=(start);input type="hidden" name="fin" value=(end);};
    Ok(pages::layout(
        "Échanges et remplacements",
        html! {
            h1{"Remplacements et échanges"}
            p{"Adaptez les créneaux publiés avec des disponibilités vérifiées et des accords explicites."}
            a.equity-back href=(route(id,start,end,"")){"Revenir au planning"}
            form.equity-period.exchange-filter method="get" action=(PATH){
                label{"Équipe" select name="equipe"{@for t in &teams{option value=(&t.id) selected[t.id==id]{(&t.name)}}}}
                label{"Du" input type="date" name="debut" required value=(start);}
                label{"Au" input type="date" name="fin" required value=(end);}
                button{"Afficher"}
            }
            @if !enabled{p{"Les nouveaux échanges et remplacements sont désactivés pour cette équipe. Les propositions déjà reçues restent à traiter ci-dessous."}}
            @else{
                @if team.manage{
                    section.exchange-card aria-label="Préparer un remplacement"{h2{"Préparer un remplacement"}
                        p{"Vérifiez la disponibilité, les compétences et la charge avant de choisir la nouvelle affectation."}
                        form id="replacement" method="post" action=(PATH){
                            input type="hidden" name="teamId" value=(id);
                            label{"Créneau à remplacer" select name="shiftId" required disabled[visible.is_empty()]{
                                option value=""{"Choisir un créneau publié"}
                                @for service in &visible{
                                    @let shift=service.shift();
                                    option value=(&shift.id) data-owner=(&shift.user_id) selected[q.service==shift.id]{(label(service))}
                                }
                            }}
                            label{"Nouvelle personne" select name="candidateId" disabled[visible.is_empty()]{
                                option value=""{"Choisir un collègue"}
                                @for (key,name) in &members{option value=(key){(name)}}
                            }}
                            div.exchange-actions{button.secondary name="action" value="suggest" disabled[visible.is_empty()]{"Comparer les remplaçants disponibles"}
                            button name="action" value="preview" disabled[visible.is_empty()||members.is_empty()]{"Prévisualiser le remplacement"}
                            }
                        }
                    }
                }
                section.exchange-card aria-label="Proposer un échange"{
                    h2{"Proposer un échange"}
                    p{"Votre collègue donne d’abord son accord. Un responsable valide ensuite les deux nouvelles affectations."}
                    @if visible.iter().any(|a|a.shift().user_id==u.id) && visible.iter().any(|a|a.shift().user_id!=u.id){
                        form method="get" action=(PATH){(dates)
                            label{"Mon service" select name="offre" required{@for a in &visible{@if a.shift().user_id==u.id{option value=(&a.shift().id) selected[a.shift().id==q.offre]{(label(a))}}}}}
                            button{"Choisir un service en échange"}
                        }
                        @if let Some(a)=offered{
                            @for b in &visible{@if b.shift().user_id!=u.id{
                                details{summary{(label(b))}
                                    form method="post" action=(PATH){
                                        input type="hidden" name="teamId" value=(id);
                                        input type="hidden" name="offeredShiftId" value=(&a.shift().id);
                                        input type="hidden" name="offeredVersion" value=(a.stored.version);
                                        input type="hidden" name="requestedShiftId" value=(&b.shift().id);
                                        input type="hidden" name="requestedVersion" value=(b.stored.version);
                                        label{"Message facultatif" textarea name="message" maxlength="500"{}}
                                        button name="action" value="propose"{"Proposer cet échange"}
                                    }
                                }
                            }}
                        }
                    }
                    @else{p{"Un échange nécessite votre créneau et celui d’un collègue, publiés à venir dans cette équipe."}}
                }
            }
            (list)
        },
        true,
    ))
}
