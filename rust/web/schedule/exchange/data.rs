use super::*;
#[derive(Deserialize, Clone)]
pub(super) struct Service {
    #[serde(flatten)]
    pub stored: Stored,
    pub active: bool,
    pub published: bool,
    pub name: String,
}
impl Service {
    pub fn shift(&self) -> &Shift {
        &self.stored.shift
    }
    pub fn exchange(&self) -> ExchangeShift {
        let mut s = self.stored.clone().exchange();
        s.active = self.active;
        s.published = self.published;
        s
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Swap {
    pub id: String,
    #[serde(flatten)]
    pub record: SwapRecord,
    pub offered_shift_id: String,
    pub requested_shift_id: String,
    pub status: ShiftSwapStatus,
    pub version: i32,
    pub message: Option<String>,
    pub invalidation_reason: Option<SwapInvalidationReason>,
}
impl Swap {
    pub fn ids(&self) -> [&str; 2] {
        [&self.offered_shift_id, &self.requested_shift_id]
    }
    pub fn people(&self) -> [&str; 2] {
        [&self.record.requester_id, &self.record.recipient_id]
    }
    pub fn reason(&self, first: &Service, second: &Service, at: i64) -> Option<SwapInvalidationReason> {
        let snapshot = |s: &Service| SwapShiftSnapshot {
            organization_id: self.record.organization_id.clone(),
            ..SwapShiftSnapshot::from(&s.exchange())
        };
        swap_invalidation_reason(&self.record, &snapshot(first), &snapshot(second), at)
    }
    pub fn pair<'a>(&self, rows: &'a Services) -> Result<(&'a Service, &'a Service)> {
        Ok((
            rows.get(&self.offered_shift_id).ok_or_else(missing)?,
            rows.get(&self.requested_shift_id).ok_or_else(missing)?,
        ))
    }
    pub fn parse(v: Value) -> Result<Self> {
        serde_json::from_value(v).map_err(|_| Problem::internal())
    }
}
pub(super) type Services = BTreeMap<String, Service>;
pub(super) async fn services(
    tx: &mut PgConnection,
    org: &str,
    team: &str,
    ids: &[&str],
    lock: bool,
) -> Result<Services> {
    if ids.is_empty() {
        return Ok(BTreeMap::new());
    }
    let mut query=r#"SELECT to_jsonb(s) || jsonb_build_object('startsAt',(extract(epoch FROM s."startsAt")*1000)::bigint,'endsAt',(extract(epoch FROM s."endsAt")*1000)::bigint,
     'published',d.status='PUBLISHED','name',coalesce(p."displayName",concat_ws(' ',p."firstName",p."lastName")))
     FROM "TeamShift" s JOIN "TeamPlanningDraft" d ON d.id=s."draftId" AND d."organizationId"=s."organizationId" AND d."teamId"=s."teamId"
     JOIN "User" p ON p.id=s."userId" AND p."organizationId"=s."organizationId"
     WHERE s."organizationId"=$1 AND s."teamId"=$2 AND s.id=ANY($3) ORDER BY s.id"#.to_owned();
    if lock {
        query.push_str(" FOR UPDATE OF s")
    }
    let rows = sqlx::query_scalar::<_, Value>(&query).bind(org).bind(team).bind(ids).fetch_all(tx).await?;
    let mut list = BTreeMap::new();
    for mut v in rows {
        v["plannedBreaks"] = json!(parse_planned_breaks(&v["plannedBreaks"]).map_err(domain)?);
        if !v["requiredSkillIds"].as_array().is_some_and(|a| a.iter().all(Value::is_string)) {
            return Err(invalid("invalid_shift_skills", "Les compétences de ce service doivent être vérifiées."));
        }
        let item: Service = serde_json::from_value(v).map_err(|_| Problem::internal())?;
        list.insert(item.shift().id.clone(), item);
    }
    if ids.iter().any(|id| !list.contains_key(*id)) {
        return Err(missing());
    }
    Ok(list)
}
pub(super) async fn locked(
    tx: &mut PgConnection,
    org: &str,
    team: &str,
    ids: &[&str],
    extra: &[&str],
    actor: Option<&User>,
) -> Result<Services> {
    featureadmin::lock_feature_configuration(tx, org).await?;
    let people = sqlx::query_scalar::<_, String>(
        r#"SELECT "userId" FROM "TeamShift" WHERE "organizationId"=$1 AND "teamId"=$2 AND id=ANY($3)"#,
    )
    .bind(org)
    .bind(team)
    .bind(ids)
    .fetch_all(&mut *tx)
    .await?;
    let mut users = people.iter().map(String::as_str).chain(extra.iter().copied()).collect::<Vec<_>>();
    if let Some(u) = actor {
        users.push(&u.id)
    }
    clocking::lock_team_operations(tx, org, team, &users).await?;
    if let Some(u) = actor {
        sqlx::query(r#"SELECT id FROM "Team" WHERE "organizationId"=$1 AND id=$2 AND active FOR NO KEY UPDATE"#)
            .bind(org)
            .bind(team)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(missing)?;
        if acl::active_permissions(tx, org, &u.id, true).await?.is_none() {
            return Err(Problem::denied("Compte inactif."));
        }
    }
    services(tx, org, team, ids, true).await
}
pub(super) async fn move_service(tx: &mut PgConnection, org: &str, item: &Service, to: &str) -> Result<()> {
    let s = item.shift();
    let n=sqlx::query(r#"UPDATE "TeamShift" SET "userId"=$6,version=version+1,"updatedAt"=now()
      WHERE id=$1 AND "organizationId"=$2 AND "teamId"=$3 AND "userId"=$4 AND version=$5 AND active AND "startsAt">clock_timestamp() AT TIME ZONE 'UTC'
        AND EXISTS(SELECT FROM "User" WHERE id=$6 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL)"#)
        .bind(&s.id).bind(org).bind(&s.team_id).bind(&s.user_id).bind(item.stored.version).bind(to).execute(tx).await?.rows_affected();
    if n == 1 { Ok(()) } else { Err(shifted()) }
}

pub(super) struct Context {
    pub members: BTreeMap<String, ExchangeMember>,
    pub assignments: Vec<ExchangeShift>,
    pub rules: ExchangeRules,
    pub second: Option<ExchangeRules>,
}
impl Context {
    pub async fn load(
        tx: &mut PgConnection,
        org: &str,
        a: &Service,
        b: Option<&Service>,
        ids: &[&str],
    ) -> Result<Self> {
        let s = a.shift();
        let revs = db::revisions(tx, org, &s.team_id).await?;
        let rules = |day| -> Result<ExchangeRules> {
            let cfg = settings_at(&revs, day).map_err(domain)?;
            let convert = |v| match v {
                PlanningSeverity::Warn => ExchangeSeverity::Warn,
                PlanningSeverity::Block => ExchangeSeverity::Block,
            };
            Ok(ExchangeRules {
                working_time: cfg.working_time.clone(),
                min_rest_minutes: cfg.min_rest_minutes,
                max_week_minutes: cfg.max_week_minutes,
                mode: Some(cfg.mode),
                respect_holidays: Some(cfg.respect_holidays),
                rest_severity: cfg.rest_severity.map(convert),
                weekly_hours_severity: cfg.weekly_hours_severity.map(convert),
            })
        };
        let first = rules(s.date)?;
        let second = b.map(|b| rules(b.shift().date)).transpose()?;
        let list = std::iter::once(&first).chain(second.iter()).map(|r| r.working_time.clone()).collect::<Vec<_>>();
        let margin = working_time_context_days(&list);
        let days = Days::new(margin as u64);
        let other = b.map_or(s.date, |b| b.shift().date);
        let start = s.date.min(other).checked_sub_days(days).ok_or_else(large)?;
        let end = s.date.max(other).checked_add_days(days).ok_or_else(large)?;
        let members = impact::load_members(tx, org, &[], Some(ids), start, end, None)
            .await?
            .into_iter()
            .map(|member| (member.id.clone(), ExchangeMember { member, active: true }))
            .collect::<BTreeMap<_, _>>();
        if ids.iter().any(|p| !members.contains_key(*p)) {
            return Err(Problem::denied("Un collaborateur est inactif ou absent de cet espace."));
        }
        let users = members.keys().cloned().collect::<Vec<_>>();
        let all = impact::shifts(tx, org, Some(&users), None, start, end).await?;
        if all.len() > ((2 * margin + 1) as usize * 3000).div_ceil(17) {
            return Err(invalid("planning_too_large", "Réduisez la période du planning à examiner."));
        }
        let assignments = all.into_iter().map(|shift| Stored { version: 1, shift }.exchange()).collect();
        Ok(Self { members, assignments, rules: first, second })
    }
    pub fn swap(self, a: &Service, b: &Service, propose: bool) -> Result<Vec<ExchangeIssue>> {
        let x = &self.members[&a.shift().user_id];
        let y = &self.members[&b.shift().user_id];
        if propose && (!covers(&x.member, a.shift()) || !covers(&y.member, b.shift())) {
            return Err(Problem::denied("Le rattachement à l’équipe ne couvre plus ces services."));
        }
        let result = explain_shift_swap(&ExplainShiftSwapInput {
            offered: a.exchange(),
            requested: b.exchange(),
            requester: x.clone(),
            recipient: y.clone(),
            assignments: self.assignments,
            rules: self.rules,
            requested_rules: self.second,
            now: Utc::now().timestamp_millis(),
        })
        .map_err(domain)?;
        let issues = result.requester.issues.into_iter().chain(result.recipient.issues).collect::<Vec<_>>();
        eligible(result.eligible, &issues)?;
        Ok(issues)
    }
}
