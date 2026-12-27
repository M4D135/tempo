use super::*;
use crate::{
    equity::*,
    swaps::{ExchangeShift, SummarizeShiftEquityInput, summarize_shift_equity},
};
use axum::extract::Query;
use chrono::Days;
use maud::html;
use std::collections::HashMap;

#[derive(Default, Deserialize)]
#[serde(default)]
pub(in crate::web) struct Options {
    equipe: String,
    debut: String,
    fin: String,
}
pub(super) struct Summary {
    pub person: String,
    pub row: crate::swaps::ShiftEquitySummary,
    pub burden: NormalizedShiftBurden,
}
pub(super) struct Data {
    team: String,
    start: NaiveDate,
    end: NaiveDate,
    names: BTreeMap<String, String>,
    members: Vec<Member>,
    shifts: Vec<ExchangeShift>,
    revisions: Vec<Revision>,
    assignments: Vec<crate::planning::PlanningCycleAssignment>,
}
fn over_limit() -> Problem {
    invalid("planning_too_large", "Réduisez la période pour lire la répartition des services.")
}
impl Data {
    pub(super) async fn load(
        tx: &mut PgConnection,
        u: &User,
        id: &str,
        start: NaiveDate,
        end: NaiveDate,
    ) -> Result<Self> {
        validate_equity_range(start, end).map_err(domain)?;
        if store::team_features(tx, &u.org, id).await?.enabled.get("shift_equity") != Some(&true) {
            return Err(Problem::denied("La répartition des créneaux est désactivée pour cette équipe."));
        }
        let shifts = shifts(tx, &u.org, id, start, end, None).await?;
        if shifts.len() > 5000 {
            return Err(over_limit());
        }
        let mut members = impact::members(tx, &u.org, &[id.to_owned()], None, start, end, None).await?;
        members.retain(|m| {
            m.primary_team_id.as_deref() == Some(id)
                || m.memberships.iter().any(|a| {
                    a.team_id == id
                        && a.period.start_date.is_none_or(|d| d <= end)
                        && a.period.end_date.is_none_or(|d| d >= start)
                })
        });
        if members.len() > 500 {
            return Err(over_limit());
        }
        let ids = members.iter().map(|m| &m.id).chain(shifts.iter().map(|s| &s.shift.user_id)).collect::<Vec<_>>();
        let names=sqlx::query_as::<_,(String,String)>(r#"SELECT id,coalesce("displayName",concat_ws(' ',"firstName","lastName")) FROM "User" WHERE "organizationId"=$1 AND id=ANY($2)"#)
           .bind(&u.org).bind(ids).fetch_all(&mut *tx).await?.into_iter().collect();
        let revisions = db::revisions(tx, &u.org, id).await?;
        let assignments =
            db::assignments(tx, &u.org, id, Some(start), Some(end)).await?.into_iter().map(|r| r.data).collect();
        Ok(Self {
            team: id.to_owned(),
            start,
            end,
            names,
            members,
            shifts: shifts.into_iter().map(Stored::exchange).collect(),
            revisions,
            assignments,
        })
    }
    pub(super) fn summaries(self) -> Result<Vec<Summary>> {
        let mut start_by_user = HashMap::new();
        let mut capacity = HashMap::new();
        let requests_by_user = self.members.iter().map(|m| (m.id.clone(), m.requests.clone())).collect();
        for m in self.members {
            let assignments = self.assignments.iter().filter(|a| a.user_id == m.id).cloned().collect::<Vec<_>>();
            let window = EquityWindowInput {
                start: self.start,
                end: self.end,
                member: EquityWindowMember { id: m.id.clone() },
                assignments,
                revisions: self.revisions.clone(),
            };
            if let Some(start) = equity_window_start(&window).map_err(domain)? {
                let id = m.id.clone();
                let input = PlanningCapacityInput {
                    team_id: self.team.clone(),
                    start,
                    end: self.end,
                    member: m,
                    assignments: window.assignments,
                    revisions: window.revisions,
                };
                if let Some(n) = planning_capacity_minutes(&input).map_err(domain)? {
                    capacity.insert(id.clone(), n);
                }
                start_by_user.insert(id, start);
            }
        }
        let mut rows = summarize_shift_equity(&SummarizeShiftEquityInput {
            assignments: self.shifts,
            user_ids: self.names.keys().cloned().collect(),
            start: self.start,
            end: self.end,
            start_by_user: Some(start_by_user),
            requests_by_user: Some(requests_by_user),
        })
        .map_err(domain)?;
        rows.sort_by_cached_key(|r| self.names[&r.user_id].to_lowercase());
        Ok(rows
            .into_iter()
            .map(|row| {
                let burden = normalize_shift_burden(
                    &ShiftBurdenRow {
                        minutes: f64::from(row.minutes),
                        nights: row.nights as i64,
                        weekends: row.weekends as i64,
                    },
                    capacity.get(&row.user_id).copied(),
                );
                Summary { person: self.names[&row.user_id].clone(), row, burden }
            })
            .collect())
    }
    fn rows(self) -> Result<maud::Markup> {
        let rows = self.summaries()?;
        let hours = |minutes: f64| {
            format!("{:.2}", minutes / 60.).trim_end_matches('0').trim_end_matches('.').replace('.', ",")
        };
        let intensity = |v: f64| format!("{:.1}", v).trim_end_matches(".0").replace('.', ",");
        Ok(html! {
            @if rows.is_empty(){p{"Aucun créneau publié ni membre à comparer sur cette période."}}
            @else{div.scroll{table{
                caption{"Charge prévue par membre de l’équipe"}
                thead{tr{
                    @for title in ["Personne","Créneaux","Heures prévues","Charge / rythme","Nuits","Week-ends"]{
                        th scope="col"{(title)}
                    }
                }}
                tbody{@for Summary{person,row,burden:n} in rows{
                    tr{
                        th scope="row"{(person)}
                        td{(row.shifts)}
                        td{(hours(row.minutes.into()))}
                        td{
                            @if let Some(load)=n.load_ratio{
                                details{
                                    summary{((load*100.).round() as i64)" %"}
                                    @if let Some(capacity)=n.capacity_minutes{small{"Capacité · "(hours(capacity))" h"}}
                                    small{"Charge · "(format!("{:.1}",load*100.).replace('.',","))" %"}
                                    @if let Some(ratio)=n.weekends_per_100_hours{small{"Week-ends · "(intensity(ratio))" / 100 h de rythme"}}
                                }
                            }@else{"Rythme à renseigner"}
                        }
                        td{(row.nights) @if let Some(ratio)=n.nights_per_100_hours{small{(intensity(ratio))" / 100 h de rythme"}}}
                        td{(row.weekends)}
                    }
                }}
            }}}
        })
    }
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
    .ok_or_else(|| Problem::denied("Accès à la répartition des créneaux refusé."))?;
    // L’écran d’entrée propose les équipes visibles. Une consultation
    // explicite d’une équipe requiert toujours le droit de gestion.
    if !team.manage && !q.equipe.is_empty() {
        return Err(Problem::denied("Accès à la répartition des créneaux refusé."));
    }
    let start = if q.debut.is_empty() { Utc::now().with_timezone(&u.zone).date_naive() } else { civil(&q.debut)? };
    let end =
        if q.fin.is_empty() { start.checked_add_days(Days::new(27)).ok_or_else(over_limit)? } else { civil(&q.fin)? };
    let rows = if team.manage {
        let data = Data::load(&mut tx, &u, &team.id, start, end).await?;
        tx.commit().await?;
        tokio::task::spawn_blocking(move || data.rows()).await.map_err(|_| Problem::internal())??
    } else {
        tx.commit().await?;
        html! {p role="alert"{"Seul un responsable autorisé de cette équipe peut modifier son planning."}}
    };
    Ok(pages::layout(
        "Répartition des créneaux",
        html! {
            h1{"Répartition des créneaux"}
            p{"Comparez les nuits, les week-ends et la charge prévue pour préparer les prochains ajustements."}
            a.equity-back href=(format!("/planning-equipe?equipe={}",team.id)){"Revenir au planning"}
            form.equity-period method="get" action="/planning-equipe/equite"{
                label{"Équipe" select name="equipe"{@for t in &teams{option value=(&t.id) selected[t.id==team.id]{(&t.name)}}}}
                label{"Du" input type="date" name="debut" required value=(start);}
                label{"Au" input type="date" name="fin" required value=(end);}
                button{"Afficher"}
            }
            section.record.equity aria-label="Répartition du planning"{
                @if team.manage {p{"Créneaux publiés, rattachés à leur date de début. Période de 366 jours maximum. Les heures excluent les pauses prévues. "
                    "Une nuit recouvre au moins 3 h de la plage 22 h–6 h ; un créneau de week-end touche un samedi ou un dimanche. "
                    "Un créneau couvert par une absence confirmée n’est pas compté. "
                    "La période de chacun commence au plus tôt au premier paramétrage de l’équipe et, en cycle, à sa première affectation. "
                    "La charge est rapportée aux cycles datés ou au rythme bureau actuel, hors absences confirmées et fériés configurés ; "
                    "ce repère ne représente pas un contrat de travail. Un rythme incomplet est signalé."}}
                (rows)
            }
        },
        true,
    ))
}
