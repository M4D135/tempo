//! Lecture groupée par organisation et période du calendrier interne.
use super::*;
use crate::{
    agenda::{self, *},
    calendar::*,
    duration::ScheduleDay,
    live, people,
    presence::PresenceRequest,
    rules,
};
use chrono::NaiveDate;
use sqlx::{PgConnection, Row};
use std::collections::{BTreeMap, HashMap, HashSet};

pub(super) fn invalid() -> Problem {
    Problem::rule(
        StatusCode::UNPROCESSABLE_ENTITY,
        "calendar_period_invalid",
        "Choisissez une période valide du calendrier.",
    )
}
pub(super) fn day(s: &str) -> Result<NaiveDate> {
    if !people::is_valid_iso_date(s) {
        return Err(invalid());
    }
    s.parse().map_err(|_| invalid())
}
pub(super) struct Scope {
    pub access: CalendarPageAccess,
    pub teams: Vec<TeamRef>,
    pub team_colors: HashMap<String, String>,
    pub selected: CalendarTeamSelection,
    pub ids: Vec<String>,
    pub minimum: Threshold,
}
impl Scope {
    pub fn key(&self) -> Option<String> {
        if self.selected.my_teams {
            Some(CALENDAR_MY_TEAMS.into())
        } else if let Some(id) = &self.selected.team_id {
            Some(id.clone())
        } else if self.access == CalendarPageAccess::All {
            Some("toutes".into())
        } else {
            None
        }
    }
    pub fn global(&self) -> bool {
        self.selected.team_id.is_none() && !self.selected.my_teams && self.access == CalendarPageAccess::All
    }
}
pub(super) async fn scope(
    tx: &mut PgConnection,
    u: &User,
    w: Span,
    requested: Option<String>,
    saved: Option<String>,
    account: Option<String>,
) -> Result<Scope> {
    let (access, ids) = prefs::team_scope(tx, u, w.start, w.end).await?;
    if access == CalendarPageAccess::None {
        return Err(Problem::denied("Ce calendrier n’est pas accessible."));
    }
    let selected = resolve_calendar_team(&ResolveCalendarTeamInput {
        access,
        allowed_team_ids: ids.clone(),
        requested_team: requested,
        account_team_id: account,
        saved_team: saved,
        primary_team_id: u.team.clone(),
        allow_my_teams: true,
    });
    let rows=sqlx::query(r#"SELECT id,name,color,"minimumAvailable","coverageThresholdType"::text,"minimumAvailablePercent","coverageMode"::text
 FROM "Team" WHERE "organizationId"=$1 AND id=ANY($2) AND active ORDER BY name,id"#).bind(&u.org).bind(&ids).fetch_all(tx).await?;
    let mut minimum = Threshold::Off;
    let mut teams = Vec::new();
    let mut team_colors = HashMap::new();
    for row in rows {
        let id: String = row.try_get("id")?;
        if selected.team_id.as_ref() == Some(&id) && row.try_get::<&str, _>("coverageMode")? != "OFF" {
            minimum = if row.try_get::<&str, _>("coverageThresholdType")? == "PERCENT" {
                Threshold::Percent(row.try_get::<i32, _>("minimumAvailablePercent")?.max(0) as usize)
            } else {
                Threshold::Absolute(row.try_get::<i32, _>("minimumAvailable")?.max(0) as usize)
            };
        }
        if let Ok(Some(color)) = crate::daily::normalize_hex_color(row.try_get("color")?) {
            team_colors.insert(id.clone(), color);
        }
        teams.push(TeamRef { id, name: row.try_get("name")? });
    }
    let ids = selected.team_id.as_ref().map(|id| vec![id.clone()]).unwrap_or(ids);
    Ok(Scope { access, selected, ids, teams, team_colors, minimum })
}

pub(super) struct Grid {
    pub(super) can_contract: bool,
    pub days: Vec<NaiveDate>,
    pub members: Vec<Member>,
    pub cells: Vec<Vec<[Cell; 2]>>,
    pub totals: Vec<[Count; 2]>,
    pub markers: Vec<CalendarHolidayMarker>,
    pub portraits: HashMap<String, maud::Markup>,
}
impl Grid {
    pub fn filter(&self, search: &str, pending: bool) -> Vec<usize> {
        self.members
            .iter()
            .enumerate()
            .filter(|(_, m)| {
                crate::visual::matches_calendar_search(&m.person.name, search) && (!pending || m.pending())
            })
            .map(|(i, _)| i)
            .collect()
    }
}

pub(super) async fn load_planning(
    tx: &mut PgConnection,
    org: &str,
    ids: &[String],
    w: Span,
) -> Result<live::PublishedPresence> {
    let windows = sqlx::query_as::<_, (String, String, String)>(
        r#"SELECT "teamId","startDate","endDate" FROM "TeamPlanningDraft"
 WHERE "organizationId"=$1 AND "teamId"=ANY($2) AND status='PUBLISHED' AND "startDate"<=$4 AND "endDate">=$3"#,
    )
    .bind(org)
    .bind(ids)
    .bind(w.start.to_string())
    .bind(w.end.to_string())
    .fetch_all(&mut *tx)
    .await?
    .into_iter()
    .map(|(team_id, start_date, end_date)| live::PublishedWindow { team_id, start_date, end_date })
    .collect();
    let shifts=sqlx::query_as::<_,(String,String,String,i32,i32,i32)>(r#"SELECT s."teamId",s."userId",s.date,s."startMinute",s."endMinute",s."endDayOffset"
 FROM "TeamShift" s JOIN "TeamPlanningDraft" d ON d.id=s."draftId" AND d."organizationId"=s."organizationId" AND d."teamId"=s."teamId"
 JOIN "User" u ON u.id=s."userId" AND u."organizationId"=s."organizationId" AND u.status='ACTIVE' AND u."deletedAt" IS NULL
 WHERE s."organizationId"=$1 AND s."teamId"=ANY($2) AND s.active AND d.status='PUBLISHED' AND s.date BETWEEN $3 AND $4"#)
 .bind(org).bind(ids).bind(w.start.pred_opt().ok_or_else(invalid)?.to_string()).bind(w.end.to_string()).fetch_all(tx).await?
 .into_iter().map(|(team_id,user_id,date,a,b,n)|live::PublishedShift{team_id,user_id,date,start_minute:a.into(),end_minute:b.into(),end_day_offset:n.into()}).collect();
    Ok(live::index_published_presence(&live::PublishedPresence { shifts, windows, shift_index: None }))
}
async fn load_holidays(tx: &mut PgConnection, org: &str, w: Span) -> Result<Vec<HolidayCalendar>> {
    let rows = sqlx::query(
        r#"SELECT c.id,c.name,h.date,h.name AS holiday FROM "HolidayCalendar" c LEFT JOIN "Holiday" h
 ON h."holidayCalendarId"=c.id AND h.date BETWEEN $2 AND $3 WHERE c."organizationId"=$1 ORDER BY c.name,c.id,h.date"#,
    )
    .bind(org)
    .bind(w.start.to_string())
    .bind(w.end.to_string())
    .fetch_all(tx)
    .await?;
    let mut list = Vec::<HolidayCalendar>::new();
    for r in rows {
        let id: String = r.try_get("id")?;
        if list.last().is_none_or(|c| c.id != id) {
            list.push(HolidayCalendar { id, name: r.try_get("name")?, holidays: vec![] });
        }
        if let Some(date) = r.try_get("date")? {
            list.last_mut()
                .ok_or_else(Problem::internal)?
                .holidays
                .push(HolidayEntry { date, name: r.try_get("holiday")? });
        }
    }
    Ok(list)
}

#[derive(Clone, Copy)]
pub(super) enum Purpose {
    Internal { birthdays: bool },
    Visual { pending_only: bool, include_pending: bool },
}
async fn load_leaves(
    tx: &mut PgConnection,
    u: &User,
    w: Span,
    private: bool,
    internal: bool,
    members: &mut [Member],
) -> Result<()> {
    let ids: Vec<_> = members.iter().map(|m| m.person.id.clone()).collect();
    let by_id: HashMap<_, _> = ids.iter().enumerate().map(|(i, k)| (k.as_str(), i)).collect();
    // Les motifs personnels ne font jamais partie des données de cette vue.
    let rows=sqlx::query(r#"SELECT a."userId",a."startDate",a."endDate",a."startPart"::text,a."endPart"::text,a.status::text,l."privacyLevel"::text,l.label,l.code,l.color,u."avatarColor"
 FROM "LeaveRequest" a JOIN "User" u ON u.id=a."userId" AND u."organizationId"=a."organizationId" JOIN "LeaveType" l ON l.id=a."leaveTypeId" AND l."organizationId"=a."organizationId"
 WHERE a."organizationId"=$1 AND a."userId"=ANY($2) AND a."startDate"<=$4 AND a."endDate">=$3 AND a.status::text=ANY($5)
 ORDER BY a."startDate",a.id"#).bind(&u.org).bind(&ids).bind(w.start.to_string()).bind(w.end.to_string()).bind(CALENDAR_REQUEST_STATUSES.as_slice()).fetch_all(tx).await?;
    for r in rows {
        let user: &str = r.try_get("userId")?;
        let m = &mut members[*by_id.get(user).ok_or_else(Problem::internal)?];
        let privacy_level = match r.try_get::<&str, _>("privacyLevel")? {
            "PUBLIC" => CalendarAbsencePrivacyLevel::Public,
            "MASKED" => CalendarAbsencePrivacyLevel::Masked,
            _ => CalendarAbsencePrivacyLevel::Sensitive,
        };
        let reveal = can_reveal_calendar_absence_type(&RevealInput {
            privacy_level,
            is_own_absence: internal && user == u.id,
            can_view_private_absence_types: internal && private,
        });
        let absence = Absence {
            request: PresenceRequest {
                start_date: r.try_get("startDate")?,
                end_date: r.try_get("endDate")?,
                start_part: eventstore::parse_part(r.try_get("startPart")?)?,
                end_part: eventstore::parse_part(r.try_get("endPart")?)?,
                status: r.try_get("status")?,
            },
            label: if reveal { r.try_get("label")? } else { "Absent".into() },
            code: if reveal { r.try_get("code")? } else { None },
            color: if internal { r.try_get::<Option<String>, _>("avatarColor")? } else { None }.or(if reveal {
                r.try_get("color")?
            } else {
                None
            }),
        };
        m.absences.extend(m.visible.iter().filter_map(|&p| absence.clipped(p)));
    }
    Ok(())
}

pub(super) async fn load(
    tx: &mut PgConnection,
    u: &User,
    scope: &Scope,
    w: Span,
    permissions: &HashSet<&str>,
    purpose: Purpose,
) -> Result<Grid> {
    if w.end < w.start || (w.end - w.start).num_days() > 366 {
        return Err(invalid());
    }
    let birthdays = matches!(purpose, Purpose::Internal { birthdays: true });
    let can_contract = rules::can_see_temporary_contract(Some(&permissions.iter().map(|s| s.to_string()).collect()));
    let own = !scope.global() && scope.ids.is_empty();
    let rows = sqlx::query(
        r#"SELECT u.id,coalesce(u."displayName",u."firstName"||' '||u."lastName") AS name,u."primaryTeamId",
 u."avatarColor" AS color, CASE WHEN u."avatarImage" IS NULL THEN 'EMOJI' ELSE 'IMAGE' END AS kind,
 u."avatarEmoji" AS value, u."avatarZoom", u."avatarOffsetX", u."avatarOffsetY",
 CASE WHEN $7 AND u."birthdayVisible" THEN u."birthDate" END AS birth, u."temporaryContract" AND $8 AS temporary,
 u."siteId",s."holidayCalendarId",v.id AS schedule,u."workScheduleId",
 m."teamId",m."startDate"::date AS a,m."endDate"::date AS b
 FROM "User" u
 LEFT JOIN "Site" s ON s.id=u."siteId" AND s."organizationId"=u."organizationId"
 LEFT JOIN "WorkSchedule" v ON v.id=u."workScheduleId" AND v."organizationId"=u."organizationId"
 LEFT JOIN "TeamMembership" m ON m."userId"=u.id AND m."teamId"=ANY($2)
 AND (m."startDate" IS NULL OR m."startDate"::date<=$4) AND (m."endDate" IS NULL OR m."endDate"::date>=$3)
 WHERE u."organizationId"=$1 AND u.status='ACTIVE' AND u."deletedAt" IS NULL
 AND (u."primaryTeamId"=ANY($2) OR m.id IS NOT NULL OR ($5 AND u.id=$6))
 ORDER BY u."firstName",u."lastName",u.id,m."teamId""#,
    )
    .bind(&u.org)
    .bind(&scope.ids)
    .bind(PgCivil(w.start))
    .bind(PgCivil(w.end))
    .bind(own)
    .bind(&u.id)
    .bind(birthdays)
    .bind(can_contract)
    .fetch_all(&mut *tx)
    .await?;
    if matches!(purpose, Purpose::Visual { .. }) {
        use crate::visual::MAX_VISUAL_EXPORT_MEMBERS;
        let mut seen = HashSet::new();
        for row in &rows {
            seen.insert(row.try_get::<&str, _>("id")?);
            if seen.len() > MAX_VISUAL_EXPORT_MEMBERS {
                return Err(Problem::rule(
                    StatusCode::BAD_REQUEST,
                    "too_many_members",
                    format!("Cet export dépasse {MAX_VISUAL_EXPORT_MEMBERS} personnes. Choisissez une équipe."),
                ));
            }
        }
    }
    let mut schedules = HashMap::<String, Vec<ScheduleDay>>::new();
    for r in sqlx::query(r#"SELECT d.* FROM "WorkScheduleDay" d JOIN "WorkSchedule" v ON v.id=d."workScheduleId" WHERE v."organizationId"=$1 ORDER BY d.weekday"#).bind(&u.org).fetch_all(&mut *tx).await?{
 schedules.entry(r.try_get("workScheduleId")?).or_default().push(ScheduleDay{weekday:r.try_get::<i32,_>("weekday")?.try_into().map_err(|_|Problem::internal())?,working:r.try_get("working")?,morning_working:r.try_get("morningWorking")?,afternoon_working:r.try_get("afternoonWorking")?});
 }
    let mut members = Vec::<Member>::new();
    let mut sites = Vec::new();
    let mut births = Vec::new();
    let mut portraits = HashMap::new();
    for row in rows {
        let id: String = row.try_get("id")?;
        if members.last().is_none_or(|m| m.person.id != id) {
            let primary_team_id: Option<String> = row.try_get("primaryTeamId")?;
            let mut teams = HashMap::new();
            if let Some(ref tid) = primary_team_id
                && scope.ids.contains(tid)
            {
                teams.insert(tid.clone(), w);
            }
            let schedule: Option<String> = row.try_get("schedule")?;
            if schedule != row.try_get::<Option<String>, _>("workScheduleId")? {
                return Err(Problem::denied("Rythme de travail incohérent."));
            }
            sites.push(if row.try_get::<Option<String>, _>("siteId")?.is_some() {
                Some(HolidaySite { holiday_calendar_id: row.try_get("holidayCalendarId")? })
            } else {
                None
            });
            births.push(row.try_get::<Option<String>, _>("birth")?);
            if matches!(purpose, Purpose::Internal { .. }) {
                portraits.insert(id.clone(), profile::portrait(&row, false)?);
            }
            members.push(Member {
                person: CalendarGroupMember { id, name: row.try_get("name")?, primary_team_id, memberships: vec![] },
                temporary: row.try_get("temporary")?,
                teams,
                visible: vec![],
                schedule: schedule.and_then(|id| schedules.get(&id).cloned()).unwrap_or_default(),
                holidays: BTreeMap::new(),
                absences: vec![],
                birthdays: vec![],
            });
        }
        let m = members.last_mut().ok_or_else(Problem::internal)?;
        if let Some(team_id) = row.try_get::<Option<String>, _>("teamId")? {
            let a: Option<NaiveDate> = row.optional_civil("a")?;
            let b: Option<NaiveDate> = row.optional_civil("b")?;
            let span = Span { start: a.unwrap_or(w.start), end: b.unwrap_or(w.end) };
            if let Some(p) = span.overlap(w) {
                m.teams.entry(team_id.clone()).or_insert(p);
                m.person.memberships.push(Membership {
                    team_id,
                    start_date: a.map(|d| d.to_string()),
                    end_date: b.map(|d| d.to_string()),
                });
            }
        }
    }
    let mut hol_members = Vec::new();
    use chrono::Datelike;
    for ((m, site), birth) in members.iter_mut().zip(sites).zip(births) {
        m.visible = if scope.global() || own { vec![w] } else { agenda::merge(m.teams.values().copied().collect()) };
        if let Some(birth) = birth {
            for year in w.start.year()..=w.end.year() {
                if let Ok(d) = people::birthday_date_for_year(&birth, year)
                    && m.visible_on(d)
                {
                    m.birthdays.push(d);
                }
            }
        }
        hol_members.push(HolidayMember {
            id: m.person.id.clone(),
            site,
            active_start: m.visible.first().map(|p| p.start.to_string()),
            active_end: m.visible.last().map(|p| p.end.to_string()),
        });
    }
    let (markers, mut by_member) = build_calendar_holiday_index(&hol_members, &load_holidays(tx, &u.org, w).await?);
    for m in &mut members {
        m.holidays = by_member.remove(&m.person.id).unwrap_or_default();
    }
    load_leaves(
        tx,
        u,
        w,
        permissions.contains("request.view.all"),
        matches!(purpose, Purpose::Internal { .. }),
        &mut members,
    )
    .await?;
    if let Purpose::Visual { pending_only, include_pending } = purpose {
        // Le filtre des personnes est appliqué avant le choix des absences imprimées.
        if pending_only {
            members.retain(|m| m.absences.iter().any(|a| a.request.status == "PENDING"));
        }
        for m in &mut members {
            m.absences.retain(|a| {
                a.request.status != "CHANGES_REQUESTED" && (include_pending || a.request.status != "PENDING")
            });
        }
    }
    let plan = load_planning(tx, &u.org, &scope.ids, w).await?;
    let days = w.start.iter_days().take_while(|d| *d <= w.end).collect::<Vec<_>>();
    let cells: Vec<_> = members.iter().map(|m| m.project(&days, &plan)).collect();
    let totals = agenda::counts(&cells, days.len(), scope.minimum);
    Ok(Grid { days, members, cells, totals, markers, portraits, can_contract })
}

pub(super) struct Marker {
    pub label: String,
    pub text: Option<String>,
    pub kind: &'static str,
}
pub(super) async fn markers(
    tx: &mut PgConnection,
    u: &User,
    scope: &Scope,
    w: Span,
    grid: &Grid,
    school: bool,
    filtered: &[usize],
) -> Result<BTreeMap<NaiveDate, Vec<Marker>>> {
    let mut dates = BTreeMap::<NaiveDate, Vec<Marker>>::new();
    for h in &grid.markers {
        dates.entry(day(&h.date)?).or_default().push(Marker {
            label: h.label.clone(),
            text: Some(h.calendar_names.join(" · ")),
            kind: "Férié",
        });
    }
    for &i in filtered {
        let m = &grid.members[i];
        for &d in &m.birthdays {
            dates.entry(d).or_default().push(Marker { label: m.person.name.clone(), text: None, kind: "Anniversaire" });
        }
    }
    if school {
        let rows=sqlx::query_as::<_,(String,String,String,String)>(r#"SELECT p.name,p."startDate",p."endDate",p.zone FROM "SchoolHolidayPeriod" p JOIN "Organization" o ON o.id=p."organizationId" AND p.zone=o."schoolHolidaysZone"
 WHERE o.id=$1 AND p."startDate"<=$3 AND p."endDate">=$2 ORDER BY p."startDate",p.name"#)
 .bind(&u.org).bind(w.start.to_string()).bind(w.end.to_string()).fetch_all(&mut *tx).await?;
        let zone = rows.first().and_then(|row| crate::school::SchoolHolidayZone::parse(&row.3));
        let periods = rows
            .into_iter()
            .map(|(name, a, b, _)| {
                Ok(crate::school::SchoolHolidayPeriodSeed { name, start_date: day(&a)?, end_date: day(&b)? })
            })
            .collect::<Result<Vec<_>>>()?;
        for (d, name) in crate::school::school_holiday_days_in_window(
            &periods,
            crate::school::SchoolHolidayWindow { start: w.start, end: w.end },
        ) {
            dates.entry(d).or_default().push(Marker {
                label: name,
                text: zone.map(|z| z.label().to_owned()),
                kind: "Vacances scolaires",
            });
        }
    }
    let periods=sqlx::query_as::<_,(String,String,String,Option<String>)>(r#"SELECT p.title,p."startDate",p."endDate",p.description FROM "SensitivePeriod" p
 WHERE p."organizationId"=$1 AND p.active AND p."startDate"<=$3 AND p."endDate">=$2 AND
 ($4 OR NOT EXISTS(SELECT FROM "SensitivePeriodTeam" t WHERE t."sensitivePeriodId"=p.id)
 OR EXISTS(SELECT FROM "SensitivePeriodTeam" t WHERE t."sensitivePeriodId"=p.id AND t."teamId"=ANY($5))) ORDER BY p."startDate",p.title"#)
 .bind(&u.org).bind(w.start.to_string()).bind(w.end.to_string()).bind(scope.global()).bind(&scope.ids).fetch_all(&mut *tx).await?;
    for (label, a, b, text) in periods {
        let end = day(&b)?.min(w.end);
        for d in day(&a)?.max(w.start).iter_days().take_while(|d| *d <= end) {
            dates.entry(d).or_default().push(Marker {
                label: label.clone(),
                text: text.clone(),
                kind: "Période sensible",
            });
        }
    }
    if !scope.ids.is_empty() {
        let window = eventstore::validated_window(w.start, w.end)?;
        let rights = if scope.access == CalendarPageAccess::All { "FULL" } else { "TEAM" };
        let occurrences = eventstore::visible(tx, u, &window, rights, Some(&scope.ids), chrono::Utc::now()).await?;
        let (types, reminders) = eventstore::list_team_event_configuration(tx, u).await?;
        for item in occurrences {
            let e = item.event;
            let o = item.occurrence;
            let team = scope.teams.iter().find(|t| t.id == e.team_id).map_or("Équipe", |t| &t.name);
            let icon = types
                .iter()
                .find(|t| t.id == e.event_type_id)
                .map_or_else(|| "Événement".into(), |t| format!("{} {}", t.emoji, t.label));
            let mut notes = vec![format!("{team} · {icon}")];
            if let Some(s) = &e.description {
                notes.push(s.clone());
            }
            if let Some(r) = reminders.iter().find(|r| e.reminder_option_id.as_ref() == Some(&r.id)) {
                notes.push(format!("Rappel · {}", r.label));
            }
            let text = notes.join(" — ");
            let end = w.end.min(o.end_date);
            for d in w.start.max(o.start_date).iter_days().take_while(|d| *d <= end) {
                let extent = if d == o.start_date && o.start_part == crate::duration::Part::Afternoon {
                    " · après-midi"
                } else if d == o.end_date && o.end_part == crate::duration::Part::Morning {
                    " · matin"
                } else {
                    ""
                };
                dates.entry(d).or_default().push(Marker {
                    label: format!("{}{extent}", e.title),
                    text: Some(text.clone()),
                    kind: "Événement",
                });
            }
        }
    }
    Ok(dates)
}
