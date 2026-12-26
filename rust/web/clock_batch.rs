//! Lecture d'une période avec un nombre fixe de requêtes, y compris pour la vue d'équipe.
use super::{
    clocking::*,
    expected::{self, Shift},
    *,
};
use chrono::NaiveDate;
use sqlx::{PgConnection, Row};
use std::collections::HashMap;

type Key = (String, String);

pub(super) struct Batch {
    org: String,
    team: String,
    raw: HashMap<Key, Vec<PunchRow>>,
    corrections: HashMap<Key, Vec<CorrectionRow>>,
    shifts: HashMap<Key, Vec<Shift>>,
    approvals: HashMap<Key, ApprovalRow>,
    windows: Vec<Value>,
    policies: Vec<PolicyRow>,
    requests: HashMap<String, Vec<Value>>,
}

fn bounded(n: usize, max: usize, label: &str) -> Result<()> {
    if n <= max {
        return Ok(());
    }
    Err(Problem::rule(
        StatusCode::UNPROCESSABLE_ENTITY,
        "attendance_period_limit",
        format!(
            "Le bilan dépasse {max} {label}. Choisissez une équipe plus petite. Aucun total partiel n’est affiché."
        ),
    ))
}

impl Batch {
    pub(super) fn has_data(&self, user: &str, date: NaiveDate) -> bool {
        let key = (user.to_owned(), date.to_string());
        self.raw.contains_key(&key) || self.corrections.contains_key(&key) || self.shifts.contains_key(&key)
    }

    pub(super) async fn load(
        tx: &mut PgConnection,
        org: &str,
        team: &str,
        from: NaiveDate,
        to: NaiveDate,
        owner: Option<&str>,
        people: &[String],
    ) -> Result<Self> {
        let after = to.succ_opt().ok_or_else(Problem::internal)?.to_string();
        let (from, to) = (from.to_string(), to.to_string());
        macro_rules! read {
            ($query:literal,$what:literal) => {{
                let rows = sqlx::query($query)
                    .bind(org)
                    .bind(team)
                    .bind(&from)
                    .bind(&to)
                    .bind(owner)
                    .fetch_all(&mut *tx)
                    .await?;
                bounded(rows.len(), 50000, $what)?;
                rows
            }};
        }
        let mut batch = Self {
            org: org.into(),
            team: team.into(),
            raw: HashMap::new(),
            corrections: HashMap::new(),
            shifts: HashMap::new(),
            approvals: HashMap::new(),
            windows: Vec::new(),
            policies: Vec::new(),
            requests: HashMap::new(),
        };
        for row in read!(
            r#"SELECT *,kind::text AS kind, source::text AS source FROM "AttendancePunch"
          WHERE "organizationId"=$1 AND "teamId"=$2 AND "workDate" BETWEEN $3 AND $4 AND ($5::text IS NULL OR "userId"=$5)
          ORDER BY "occurredAt",id LIMIT 50001"#,
            "pointages"
        ) {
            let p = row_punch(&row)?;
            batch.raw.entry((p.user_id.clone(), p.work_date.clone())).or_default().push(p);
        }
        for row in read!(
            r#"SELECT *,status::text AS status FROM "AttendanceCorrection"
          WHERE "organizationId"=$1 AND "teamId"=$2 AND "workDate" BETWEEN $3 AND $4 AND ($5::text IS NULL OR "userId"=$5)
          ORDER BY "reviewedAt" DESC NULLS LAST,"createdAt" DESC,id DESC LIMIT 50001"#,
            "corrections"
        ) {
            let c = row_correction(&row)?;
            batch.corrections.entry((c.user_id.clone(), c.work_date.clone())).or_default().push(c);
        }
        for row in read!(
            r#"SELECT * FROM "AttendanceDayApproval"
          WHERE "organizationId"=$1 AND "teamId"=$2 AND "workDate" BETWEEN $3 AND $4 AND ($5::text IS NULL OR "userId"=$5) LIMIT 50001"#,
            "validations"
        ) {
            let a = row_approval(&row)?;
            batch.approvals.insert((a.user_id.clone(), a.work_date.clone()), a);
        }
        for row in read!(
            r#"SELECT d.id,d.version,d."startDate",d."endDate",d."configVersion",d."settingsSnapshot",d."publishedAt",
          s.id AS "shiftId",s.version AS "shiftVersion",s."userId", s.date,s."slotCode",s."positionCode",s."startMinute",s."endMinute",
          s."endDayOffset",s."breakMinutes",s."plannedBreaks",s."timeZone",s."startsAt",s."endsAt",s."requiredSkillIds"
          FROM "TeamShift" s JOIN "TeamPlanningDraft" d ON d.id=s."draftId" AND d."organizationId"=$1 AND d."teamId"=$2 AND d.status='PUBLISHED'
          WHERE s."organizationId"=$1 AND s."teamId"=$2 AND s.date BETWEEN $3 AND $4 AND s.active AND ($5::text IS NULL OR s."userId"=$5)
          ORDER BY s."startsAt",s.id LIMIT 50001"#,
            "services"
        ) {
            batch
                .shifts
                .entry((row.try_get("userId")?, row.try_get("date")?))
                .or_default()
                .push(expected::shift(&row)?);
        }
        let windows=sqlx::query(r#"SELECT id,version,"startDate","endDate","configVersion","settingsSnapshot","publishedAt"
            FROM "TeamPlanningDraft" WHERE "organizationId"=$1 AND "teamId"=$2 AND status='PUBLISHED' AND "startDate"<=$4 AND "endDate">=$3
            ORDER BY "publishedAt" DESC,id DESC LIMIT 1001"#).bind(org).bind(team).bind(&from).bind(&to).fetch_all(&mut *tx).await?;
        bounded(windows.len(), 1000, "publications")?;
        batch.windows = windows.iter().map(expected::window).collect::<Result<_>>()?;
        let policies = sqlx::query(
            r#"SELECT * FROM "TeamAttendancePolicy" WHERE "organizationId"=$1 AND "teamId"=$2
            ORDER BY "effectiveFrom" DESC,version DESC LIMIT 1001"#,
        )
        .bind(org)
        .bind(team)
        .fetch_all(&mut *tx)
        .await?;
        bounded(policies.len(), 1000, "règles")?;
        batch.policies = policies.iter().map(row_policy).collect::<Result<_>>()?;
        let requests=sqlx::query_as::<_,(String,Value)>(r#"SELECT "userId",jsonb_build_object('id',id,'version',version,'status',status,'startDate',"startDate",
          'endDate',"endDate",'startPart',"startPart",'endPart',"endPart") FROM "LeaveRequest" WHERE "organizationId"=$1 AND "userId"=ANY($2)
          AND "startDate"<=$3 AND "endDate">=$4 AND status IN ('APPROVED','CANCELLATION_PENDING','SHORTEN_PENDING') ORDER BY id LIMIT 50001"#)
          .bind(org).bind(people).bind(after).bind(&from).fetch_all(tx).await?;
        bounded(requests.len(), 50000, "absences")?;
        for (u, r) in requests {
            batch.requests.entry(u).or_default().push(r);
        }
        Ok(batch)
    }

    pub(super) fn day(&self, user: &str, day: NaiveDate, now: i64) -> Result<DaySnapshot> {
        let date = day.to_string();
        let key = (user.to_owned(), date.clone());
        let raw = self.raw.get(&key).map_or(&[][..], Vec::as_slice);
        let corrections = self.corrections.get(&key).map_or(&[][..], Vec::as_slice);
        if raw.len() > 512 || corrections.len() > 100 {
            return Err(Problem::rule(
                StatusCode::UNPROCESSABLE_ENTITY,
                "attendance_period_limit",
                "Une journée dépasse les limites de calcul. Consultez son détail avant de produire ce bilan.",
            ));
        }
        let policy = match raw.first() {
            Some(p) => self.policies.iter().find(|r| r.id == p.policy_id),
            None => self.policies.iter().find(|r| r.effective_from <= date),
        };
        let shifts = self.shifts.get(&key).map_or(&[][..], Vec::as_slice);
        let in_range = |v: &Value, to: &str| {
            v["startDate"].as_str().is_some_and(|s| s <= to)
                && v["endDate"].as_str().is_some_and(|s| s >= date.as_str())
        };
        let window = self.windows.iter().find(|w| in_range(w, &date));
        let next = day.succ_opt().ok_or_else(Problem::internal)?.to_string();
        let requests =
            self.requests.get(user).into_iter().flatten().filter(|r| in_range(r, &next)).cloned().collect::<Vec<_>>();
        let expected = expected::calculate(&self.org, &self.team, user, &date, window.cloned(), shifts, &requests)?;
        snapshot(&date, raw, corrections, self.approvals.get(&key), policy.cloned(), expected, now)
    }
}
