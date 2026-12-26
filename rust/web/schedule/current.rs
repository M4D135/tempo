//! Chaque jour conserve les règles de sa dernière publication. Un service
//! commencé puis protégé peut encore relever d'une publication antérieure.
use super::*;
use crate::{
    planning_settings::default_team_planning_settings,
    simulation::{PlanningSimulation, SimulateTeamPlanningInput, simulate_team_planning},
};
use std::collections::HashSet;
pub(super) struct Current {
    pub snapshots: BTreeMap<String, Vec<Revision>>,
    pub sources: BTreeMap<String, String>,
    pub covered: bool,
    inputs: Option<SimulateTeamPlanningInput>,
}
impl Current {
    pub fn rules(&self, shift: &Shift) -> Option<&[Revision]> {
        self.sources.get(&shift.id).and_then(|id| self.snapshots.get(id)).map(Vec::as_slice)
    }
    pub async fn load(
        tx: &mut PgConnection,
        u: &User,
        team: &db::Team,
        start: NaiveDate,
        end: NaiveDate,
        revs: &[Revision],
        published: &[Shift],
    ) -> Result<Self> {
        let org = &u.org;
        let id = &team.id;
        let sources=sqlx::query_as::<_,(String,String)>(r#"SELECT id,"draftId" FROM "TeamShift" WHERE "organizationId"=$1 AND "teamId"=$2 AND active AND date BETWEEN $3 AND $4"#)
          .bind(org).bind(id).bind(start.to_string()).bind(end.to_string()).fetch_all(&mut *tx).await?.into_iter().collect::<BTreeMap<_,_>>();
        let rows=sqlx::query_as::<_,(String,String,String,Value)>(r#"SELECT id,"startDate","endDate","settingsSnapshot"->'revisions' FROM "TeamPlanningDraft"
           WHERE "organizationId"=$1 AND "teamId"=$2 AND status='PUBLISHED' AND "startDate"<=$4 AND "endDate">=$3 ORDER BY "publishedAt" DESC,id DESC"#)
          .bind(org).bind(id).bind(start.to_string()).bind(end.to_string()).fetch_all(&mut *tx).await?;
        let mut snapshots = BTreeMap::new();
        let mut days = BTreeMap::new();
        for (key, first, last, snapshot) in rows {
            let stop = end.min(civil(&last)?);
            for date in civil(&first)?.max(start).iter_days().take_while(|d| *d <= stop) {
                days.entry(date).or_insert_with(|| key.clone());
            }
            snapshots.insert(key, serde_json::from_value::<Vec<Revision>>(snapshot).map_err(|_| Problem::internal())?);
        }
        let covered = !days.is_empty();
        let inputs = if team.manage && covered {
            let settings = settings_at(revs, start)
                .cloned()
                .unwrap_or_else(|_| default_team_planning_settings(start, Some(u.zone.name())));
            let mut revisions = vec![Revision { effective_from: start, version: 0, settings: settings.clone() }];
            let dates = days.keys().copied().collect::<HashSet<_>>();
            for (day, key) in days {
                let cfg = settings_at(&snapshots[&key], day).map_err(domain)?.clone();
                revisions.push(Revision { effective_from: day, version: 1, settings: cfg })
            }
            let (a, b) = bounds(start, end, &revisions)?;
            let members = impact::members(tx, org, std::slice::from_ref(id), None, a, b, None).await?;
            let users = members.iter().map(|p| p.id.clone()).collect::<Vec<_>>();
            let mut neighbours = impact::shifts(tx, org, Some(&users), None, a, b).await?;
            neighbours.retain(|s| s.team_id != *id || s.date < start || s.date > end);
            Some(SimulateTeamPlanningInput {
                team_id: id.clone(),
                start,
                end,
                settings,
                revisions: Some(revisions),
                shifts: published.to_vec(),
                members,
                neighbouring_shifts: Some(neighbours),
                coverage_dates: Some(dates),
                as_of: None,
                change_notice: None,
            })
        } else {
            None
        };
        Ok(Self { snapshots, sources, covered, inputs })
    }
    pub async fn simulation(&mut self) -> Result<Option<PlanningSimulation>> {
        let Some(input) = self.inputs.take() else { return Ok(None) };
        let result = tokio::task::spawn_blocking(move || simulate_team_planning(&input))
            .await
            .map_err(|_| Problem::internal())?
            .map_err(domain)?;
        Ok(Some(result))
    }
}
