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
        let dates = (from, to);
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
        if !people.is_empty() {
            batch.requests(tx, dates.0, dates.1, people).await?;
        }
        Ok(batch)
    }
    pub(super) async fn requests(
        &mut self,
        tx: &mut PgConnection,
        from: NaiveDate,
        to: NaiveDate,
        people: &[String],
    ) -> Result<()> {
        let after = to.succ_opt().ok_or_else(Problem::internal)?.to_string();
        let requests=sqlx::query_as::<_,(String,Value)>(r#"SELECT "userId",jsonb_build_object('id',id,'version',version,'status',status,'startDate',"startDate",
          'endDate',"endDate",'startPart',"startPart",'endPart',"endPart") FROM "LeaveRequest" WHERE "organizationId"=$1 AND "userId"=ANY($2)
          AND "startDate"<=$3 AND "endDate">=$4 AND status IN ('APPROVED','CANCELLATION_PENDING','SHORTEN_PENDING') ORDER BY id LIMIT 50001"#)
          .bind(&self.org).bind(people).bind(after).bind(from.to_string()).fetch_all(tx).await?;
        bounded(requests.len(), 50000, "absences")?;
        for (u, r) in requests {
            self.requests.entry(u).or_default().push(r);
        }
        Ok(())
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

/// Repères calculés sur la semaine et sa veille. Les lectures SQL sont
/// ordonnées par instant puis identifiant, avec une seule ligne par point.
pub(super) fn markers(batch: &Batch) -> Result<HashMap<Key, Vec<crate::attendance_time::AttendanceMarker>>> {
    use crate::attendance_time::{AttendanceGuideDay, attendance_working_time_guides};
    let mut groups = HashMap::<&str, Vec<AttendanceGuideDay>>::new();
    let mut days = batch.raw.keys().chain(batch.corrections.keys()).collect::<Vec<_>>();
    days.sort_unstable();
    days.dedup();
    for key in days {
        let raw = batch.raw.get(key).map_or(&[][..], Vec::as_slice);
        let approved = batch
            .corrections
            .get(key)
            .and_then(|v| v.iter().find(|c| c.status == "APPROVED" && c.reviewed_at.is_some()));
        if raw.len() > 512 || (raw.is_empty() && approved.is_none()) {
            continue;
        }
        let Some(work_date) = crate::people::parse_iso_date(&key.1) else { continue };
        if let Ok(points) = resolved_points(raw, approved) {
            groups.entry(&key.0).or_default().push(AttendanceGuideDay { work_date, points });
        }
    }
    let mut out = HashMap::new();
    for (id, series) in groups {
        if let Ok(days) = attendance_working_time_guides(&series) {
            for (day, row) in days.into_iter().filter(|(_, r)| !r.markers.is_empty()) {
                out.insert((id.to_owned(), day.to_string()), row.markers);
            }
        }
    }
    Ok(out)
}

impl Batch {
    pub(super) fn keys_in(&self, from: NaiveDate, to: NaiveDate) -> impl Iterator<Item = &Key> {
        let (first, last) = (from.to_string(), to.to_string());
        self.raw
            .keys()
            .chain(self.corrections.keys())
            .chain(self.shifts.keys())
            .filter(move |k| k.1 >= first && k.1 <= last)
    }
    pub(super) fn history(&self, key: &Key) -> bool {
        self.raw.contains_key(key) || self.corrections.contains_key(key)
    }
    pub(super) fn checked_day(&self, id: &str, date: NaiveDate, now: i64) -> Result<DaySnapshot> {
        let key = (id.to_owned(), date.to_string());
        if self
            .corrections
            .get(&key)
            .and_then(|v| v.iter().find(|c| c.status == "APPROVED"))
            .is_some_and(|c| c.reviewed_at.is_none())
            || self
                .raw
                .get(&key)
                .and_then(|v| v.first())
                .is_some_and(|p| !self.policies.iter().any(|r| r.id == p.policy_id))
        {
            return Err(Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "statement_source", "Sources à vérifier."));
        }
        self.day(id, date, now)
    }
    pub(super) fn review(
        &self,
        key: &Key,
        date: NaiveDate,
        name: String,
        now: i64,
        markers: Vec<crate::attendance_time::AttendanceMarker>,
    ) -> crate::attendance_review::ReviewDayInput {
        use crate::attendance_review::*;
        let raw = self.raw.get(key).and_then(|v| v.first());
        let corrections = self.corrections.get(key).map_or(&[][..], Vec::as_slice);
        let shifts = self.shifts.get(key).map_or(&[][..], Vec::as_slice);
        let approved = corrections.iter().find(|c| c.status == "APPROVED");
        let policy = match raw {
            Some(p) => self.policies.iter().find(|r| r.id == p.policy_id),
            None => self.policies.iter().find(|r| r.effective_from <= key.1),
        };
        let mut input = ReviewDayInput {
            user_id: key.0.clone(),
            name,
            work_date: date,
            now,
            time_zone: raw
                .map(|p| &p.time_zone)
                .or_else(|| approved.map(|p| &p.time_zone))
                .or_else(|| policy.map(|p| &p.time_zone))
                .cloned()
                .unwrap_or_else(|| "Europe/Paris".into()),
            points: vec![],
            expected_minutes: None,
            source: AttendanceReviewSource::None,
            source_error: true,
            planned_end_at: shifts.iter().map(|s| s.timing.ends_at).max(),
            published_service_active: shifts.iter().any(|s| s.timing.starts_at <= now && now < s.timing.ends_at),
            policy: policy.map(|p| ReviewPolicyInput {
                attendance_enabled: p.attendance_enabled,
                web_clock_enabled: p.web_clock_enabled,
                work_day_start_minutes: p.work_day_start_minutes,
                attendance_tolerance_minutes: p.attendance_tolerance_minutes,
            }),
            corrected: approved.is_some(),
            previous_approval: self.approvals.contains_key(key),
            approval_current: false,
            pending_corrections: corrections.iter().filter(|c| c.status == "PENDING").count(),
            markers: vec![],
        };
        if let Ok(day) = self.checked_day(&key.0, date, now) {
            input.source_error = false;
            input.points = day.points;
            input.expected_minutes = day.expected.expected_minutes;
            if day.expected.source == "published_planning" {
                input.source = AttendanceReviewSource::PublishedPlanning
            }
            input.approval_current = day.approval.as_ref().is_some_and(|a| a["current"] == true);
            input.markers = markers;
        }
        input
    }

    /// Lire aussi les dernières journées non refermées avant la période.
    /// Les clés déjà présentes dans le contexte ne doivent pas être doublées.
    pub(super) async fn stale_open(&mut self, tx: &mut PgConnection, actor: &str, from: NaiveDate) -> Result<Vec<Key>> {
        let latest = sqlx::query_as::<_, (String, String, String)>(
            r#"SELECT DISTINCT ON ("userId") "userId","workDate",kind::text
          FROM "AttendancePunch" WHERE "organizationId"=$1 AND "teamId"=$2 AND "userId"<>$3
          ORDER BY "userId","occurredAt" DESC,id DESC LIMIT 501"#,
        )
        .bind(&self.org)
        .bind(&self.team)
        .bind(actor)
        .fetch_all(&mut *tx)
        .await?;
        bounded(latest.len(), 500, "personnes")?;
        let first = from.to_string();
        let stale = latest
            .into_iter()
            .filter(|(_, date, kind)| kind != "OUT" && date < &first)
            .map(|(id, date, _)| (id, date))
            .collect::<Vec<_>>();
        let (ids, dates): (Vec<_>, Vec<_>) = stale.iter().filter(|key| !self.raw.contains_key(*key)).cloned().unzip();
        if ids.is_empty() {
            return Ok(stale);
        }
        macro_rules! read {
            ($start:literal,$end:literal,$what:literal) => {{
                let rows = sqlx::query(concat!(
                    $start,
                    r#" WHERE "organizationId"=$1 AND "teamId"=$2
                  AND ("userId","workDate") IN (SELECT * FROM unnest($3::text[],$4::text[])) "#,
                    $end,
                    " LIMIT 50001"
                ))
                .bind(&self.org)
                .bind(&self.team)
                .bind(&ids)
                .bind(&dates)
                .fetch_all(&mut *tx)
                .await?;
                bounded(rows.len(), 50000, $what)?;
                rows
            }};
        }
        for r in read!(
            r#"SELECT *,kind::text AS kind,source::text AS source FROM "AttendancePunch""#,
            r#"ORDER BY "occurredAt",id"#,
            "pointages"
        ) {
            let p = row_punch(&r)?;
            self.raw.entry((p.user_id.clone(), p.work_date.clone())).or_default().push(p)
        }
        for r in read!(
            r#"SELECT *,status::text AS status FROM "AttendanceCorrection""#,
            r#"ORDER BY "reviewedAt" DESC NULLS LAST,"createdAt" DESC,id DESC"#,
            "corrections"
        ) {
            let p = row_correction(&r)?;
            self.corrections.entry((p.user_id.clone(), p.work_date.clone())).or_default().push(p)
        }
        for r in read!(r#"SELECT * FROM "AttendanceDayApproval""#, "", "validations") {
            let p = row_approval(&r)?;
            self.approvals.insert((p.user_id.clone(), p.work_date.clone()), p);
        }
        Ok(stale)
    }
}
