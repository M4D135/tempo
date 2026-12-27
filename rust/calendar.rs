use crate::DomainError;
use crate::presence::{CalendarPresenceState, PresenceHalf, PresenceRequest};
use chrono::{Datelike, NaiveDate};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

pub const PENDING_LEAVE_LABEL: &str = "en attente de pré-validation";
pub const CHANGES_REQUESTED_LEAVE_LABEL: &str = "renvoyée pour modification";
pub const PENDING_LEAVE_LEGEND: &str =
    "NV = demande en attente de pré-validation (y compris renvoyée pour modification)";
pub const CALENDAR_PENDING_STATUSES: [&str; 2] = ["PENDING", "CHANGES_REQUESTED"];
pub const CALENDAR_REQUEST_STATUSES: [&str; 5] =
    ["PENDING", "CHANGES_REQUESTED", "APPROVED", "CANCELLATION_PENDING", "SHORTEN_PENDING"];
pub const CALENDAR_MY_TEAMS: &str = "mes-equipes";
pub const TEAM_PLANNING_MAX_SPAN_DAYS: i64 = 61;
pub const CALENDAR_MONTH_BOUNDS_MIN: &str = "1900-01";
pub const CALENDAR_MONTH_BOUNDS_MAX: &str = "2199-12";
pub const CALENDAR_UNGROUPED_ID: &str = "sans-equipe";
pub const CALENDAR_UNGROUPED_NAME: &str = "Sans équipe affichée";

#[derive(Default, Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum CalendarPageAccess {
    All,
    Team,
    #[default]
    None,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum CalendarAbsencePrivacyLevel {
    Public,
    Masked,
    Sensitive,
}

#[derive(Default, Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CalendarView {
    #[default]
    Planning,
    Equipe,
    Semaine,
    Mois,
    Agenda,
    Trimestre,
    Semestre,
    Annee,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CalendarDisplay {
    Planning,
    Compact,
    Calendrier,
    Liste,
    Chaleur,
}
#[derive(Default, Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CalendarPeriod {
    Semaine,
    #[default]
    Mois,
    Trimestre,
    Semestre,
    Annee,
}

pub fn is_calendar_display(v: Option<&str>) -> bool {
    matches!(v, Some("planning" | "compact" | "calendrier" | "liste" | "chaleur"))
}
pub fn is_calendar_period(v: Option<&str>) -> bool {
    matches!(v, Some("semaine" | "mois" | "trimestre" | "semestre" | "annee"))
}
pub fn is_calendar_view(v: Option<&str>) -> bool {
    matches!(v, Some("planning" | "equipe" | "semaine" | "mois" | "agenda" | "trimestre" | "semestre" | "annee"))
}
pub fn display_from_str(v: &str) -> Option<CalendarDisplay> {
    match v {
        "planning" => Some(CalendarDisplay::Planning),
        "compact" => Some(CalendarDisplay::Compact),
        "calendrier" => Some(CalendarDisplay::Calendrier),
        "liste" => Some(CalendarDisplay::Liste),
        "chaleur" => Some(CalendarDisplay::Chaleur),
        _ => None,
    }
}
pub fn period_from_str(v: &str) -> Option<CalendarPeriod> {
    match v {
        "semaine" => Some(CalendarPeriod::Semaine),
        "mois" => Some(CalendarPeriod::Mois),
        "trimestre" => Some(CalendarPeriod::Trimestre),
        "semestre" => Some(CalendarPeriod::Semestre),
        "annee" => Some(CalendarPeriod::Annee),
        _ => None,
    }
}
pub fn view_from_str(v: &str) -> Option<CalendarView> {
    match v {
        "planning" => Some(CalendarView::Planning),
        "equipe" => Some(CalendarView::Equipe),
        "semaine" => Some(CalendarView::Semaine),
        "mois" => Some(CalendarView::Mois),
        "agenda" => Some(CalendarView::Agenda),
        "trimestre" => Some(CalendarView::Trimestre),
        "semestre" => Some(CalendarView::Semestre),
        "annee" => Some(CalendarView::Annee),
        _ => None,
    }
}
pub fn display_to_str(d: CalendarDisplay) -> &'static str {
    match d {
        CalendarDisplay::Planning => "planning",
        CalendarDisplay::Compact => "compact",
        CalendarDisplay::Calendrier => "calendrier",
        CalendarDisplay::Liste => "liste",
        CalendarDisplay::Chaleur => "chaleur",
    }
}
pub fn period_to_str(p: CalendarPeriod) -> &'static str {
    match p {
        CalendarPeriod::Semaine => "semaine",
        CalendarPeriod::Mois => "mois",
        CalendarPeriod::Trimestre => "trimestre",
        CalendarPeriod::Semestre => "semestre",
        CalendarPeriod::Annee => "annee",
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarChoice {
    pub display: CalendarDisplay,
    pub period: CalendarPeriod,
}
pub const DEFAULT_CALENDAR_CHOICE: CalendarChoice =
    CalendarChoice { display: CalendarDisplay::Planning, period: CalendarPeriod::Mois };

pub fn calendar_display_label(d: CalendarDisplay) -> &'static str {
    match d {
        CalendarDisplay::Planning => "Planning",
        CalendarDisplay::Compact => "Frise compacte",
        CalendarDisplay::Calendrier => "Calendrier",
        CalendarDisplay::Liste => "Liste",
        CalendarDisplay::Chaleur => "Carte de chaleur",
    }
}
pub fn calendar_display_hint(d: CalendarDisplay) -> &'static str {
    match d {
        CalendarDisplay::Planning => "Une ligne par personne, matin et après-midi séparés.",
        CalendarDisplay::Compact => "Une barre par personne et par jour, pour voir beaucoup de monde d’un coup d’œil.",
        CalendarDisplay::Calendrier => "Des cases par jour avec les absents, comme un calendrier mural.",
        CalendarDisplay::Liste => "Les journées concernées, l’une sous l’autre.",
        CalendarDisplay::Chaleur => "L’intensité des absences jour par jour et les périodes tendues.",
    }
}
pub fn period_option_label(p: CalendarPeriod) -> &'static str {
    match p {
        CalendarPeriod::Semaine => "Semaine",
        CalendarPeriod::Mois => "Mois",
        CalendarPeriod::Trimestre => "Trimestre",
        CalendarPeriod::Semestre => "Semestre",
        CalendarPeriod::Annee => "Année",
    }
}
pub fn legacy_calendar_view(v: CalendarView) -> CalendarChoice {
    match v {
        CalendarView::Planning => CalendarChoice { display: CalendarDisplay::Planning, period: CalendarPeriod::Mois },
        CalendarView::Equipe => CalendarChoice { display: CalendarDisplay::Compact, period: CalendarPeriod::Semaine },
        CalendarView::Semaine => CalendarChoice { display: CalendarDisplay::Planning, period: CalendarPeriod::Semaine },
        CalendarView::Mois => CalendarChoice { display: CalendarDisplay::Calendrier, period: CalendarPeriod::Mois },
        CalendarView::Agenda => CalendarChoice { display: CalendarDisplay::Liste, period: CalendarPeriod::Mois },
        CalendarView::Trimestre => {
            CalendarChoice { display: CalendarDisplay::Planning, period: CalendarPeriod::Trimestre }
        }
        CalendarView::Semestre => {
            CalendarChoice { display: CalendarDisplay::Planning, period: CalendarPeriod::Semestre }
        }
        CalendarView::Annee => CalendarChoice { display: CalendarDisplay::Chaleur, period: CalendarPeriod::Annee },
    }
}

pub fn calendar_page_access(can_view_all: bool, can_view_team: bool) -> CalendarPageAccess {
    if can_view_all {
        CalendarPageAccess::All
    } else if can_view_team {
        CalendarPageAccess::Team
    } else {
        CalendarPageAccess::None
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevealInput {
    pub privacy_level: CalendarAbsencePrivacyLevel,
    pub is_own_absence: bool,
    pub can_view_private_absence_types: bool,
}
pub fn can_reveal_calendar_absence_type(input: &RevealInput) -> bool {
    input.privacy_level == CalendarAbsencePrivacyLevel::Public
        || input.is_own_absence
        || input.can_view_private_absence_types
}
pub fn can_use_my_teams(access: CalendarPageAccess, allowed_team_ids: &[String]) -> bool {
    access == CalendarPageAccess::Team && allowed_team_ids.len() >= 2
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveCalendarTeamInput {
    pub access: CalendarPageAccess,
    pub allowed_team_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_team: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_team_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub saved_team: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_team_id: Option<String>,
    #[serde(default)]
    pub allow_my_teams: bool,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarTeamSelection {
    pub team_id: Option<String>,
    pub my_teams: bool,
    pub rejected_requested_team: bool,
    pub invalid_account_preference: bool,
    pub invalid_saved_preference: bool,
}
enum Cand {
    Invalid,
    MyTeams,
    Val(Option<String>),
}
fn resolve_candidate(
    value: Option<&str>,
    access: CalendarPageAccess,
    allowed: &HashSet<&str>,
    my_teams_allowed: bool,
) -> Cand {
    let Some(v) = value.filter(|s| !s.is_empty()) else { return Cand::Invalid };
    if v == "toutes" {
        return if access == CalendarPageAccess::All { Cand::Val(None) } else { Cand::Invalid };
    }
    if v == CALENDAR_MY_TEAMS {
        return if my_teams_allowed { Cand::MyTeams } else { Cand::Invalid };
    }
    if allowed.contains(v) { Cand::Val(Some(v.to_string())) } else { Cand::Invalid }
}
fn sel(c: &Cand) -> (Option<String>, bool) {
    match c {
        Cand::MyTeams => (None, true),
        Cand::Val(v) => (v.clone(), false),
        Cand::Invalid => (None, false),
    }
}
pub fn resolve_calendar_team(input: &ResolveCalendarTeamInput) -> CalendarTeamSelection {
    let allowed: HashSet<&str> = input.allowed_team_ids.iter().map(|s| s.as_str()).collect();
    let my_allowed = input.allow_my_teams && can_use_my_teams(input.access, &input.allowed_team_ids);
    let saved_known = input.saved_team.as_deref() == Some("toutes")
        || (my_allowed && input.saved_team.as_deref() == Some(CALENDAR_MY_TEAMS));
    let invalid_saved = |present: bool| -> bool {
        present && !saved_known && !input.saved_team.as_ref().map(|s| allowed.contains(s.as_str())).unwrap_or(false)
    };
    let req = resolve_candidate(input.requested_team.as_deref(), input.access, &allowed, my_allowed);
    if !matches!(req, Cand::Invalid) {
        let (tid, mt) = sel(&req);
        return CalendarTeamSelection {
            team_id: tid,
            my_teams: mt,
            rejected_requested_team: false,
            invalid_account_preference: input
                .account_team_id
                .as_ref()
                .map(|s| !allowed.contains(s.as_str()))
                .unwrap_or(false),
            invalid_saved_preference: input.saved_team.as_ref().map(|_| invalid_saved(true)).unwrap_or(false),
        };
    }
    let acct = resolve_candidate(input.account_team_id.as_deref(), input.access, &allowed, false);
    if !matches!(acct, Cand::Invalid) {
        let (tid, mt) = sel(&acct);
        return CalendarTeamSelection {
            team_id: tid,
            my_teams: mt,
            rejected_requested_team: input.requested_team.is_some(),
            invalid_account_preference: false,
            invalid_saved_preference: input.saved_team.as_ref().map(|_| invalid_saved(true)).unwrap_or(false),
        };
    }
    let saved = resolve_candidate(input.saved_team.as_deref(), input.access, &allowed, my_allowed);
    if !matches!(saved, Cand::Invalid) {
        let (tid, mt) = sel(&saved);
        return CalendarTeamSelection {
            team_id: tid,
            my_teams: mt,
            rejected_requested_team: input.requested_team.is_some(),
            invalid_account_preference: input.account_team_id.is_some(),
            invalid_saved_preference: false,
        };
    }
    if let Some(p) = &input.primary_team_id
        && allowed.contains(p.as_str())
    {
        return CalendarTeamSelection {
            team_id: Some(p.clone()),
            my_teams: false,
            rejected_requested_team: input.requested_team.is_some(),
            invalid_account_preference: input.account_team_id.is_some(),
            invalid_saved_preference: input.saved_team.is_some(),
        };
    }
    CalendarTeamSelection {
        team_id: input.allowed_team_ids.first().cloned(),
        my_teams: false,
        rejected_requested_team: input.requested_team.is_some(),
        invalid_account_preference: input.account_team_id.is_some(),
        invalid_saved_preference: input.saved_team.is_some(),
    }
}

pub fn is_pending_leave_status(status: &str) -> bool {
    CALENDAR_PENDING_STATUSES.contains(&status)
}
pub fn pending_leave_label(status: &str) -> &'static str {
    if status == "CHANGES_REQUESTED" { CHANGES_REQUESTED_LEAVE_LABEL } else { PENDING_LEAVE_LABEL }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum HalfCode {
    #[serde(rename = "e")]
    Present,
    #[serde(rename = "a")]
    Away,
    #[serde(rename = "t")]
    Tentative,
    #[serde(rename = "n")]
    NotScheduled,
    #[serde(rename = "o")]
    Outside,
}
pub fn half_code(state: CalendarPresenceState) -> HalfCode {
    match state {
        CalendarPresenceState::Present => HalfCode::Present,
        CalendarPresenceState::Away => HalfCode::Away,
        CalendarPresenceState::Tentative => HalfCode::Tentative,
        CalendarPresenceState::NotScheduled => HalfCode::NotScheduled,
        CalendarPresenceState::OutsideMembership => HalfCode::Outside,
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum DayCode {
    #[serde(rename = "e")]
    Present,
    #[serde(rename = "m")]
    Away,
    #[serde(rename = "q")]
    AwayTentative,
    #[serde(rename = "p")]
    Tentative,
    #[serde(rename = "f")]
    Holiday,
    #[serde(rename = "n")]
    NotScheduled,
    #[serde(rename = "o")]
    Outside,
}
pub fn day_code(morning: CalendarPresenceState, afternoon: CalendarPresenceState, holiday: bool) -> DayCode {
    let h = [morning, afternoon];
    if h.iter().all(|s| *s == CalendarPresenceState::OutsideMembership) {
        return DayCode::Outside;
    }
    if h.iter().all(|s| matches!(s, CalendarPresenceState::NotScheduled | CalendarPresenceState::OutsideMembership)) {
        return if holiday { DayCode::Holiday } else { DayCode::NotScheduled };
    }
    let away = h.contains(&CalendarPresenceState::Away);
    let tent = h.contains(&CalendarPresenceState::Tentative);
    if away {
        return if tent { DayCode::AwayTentative } else { DayCode::Away };
    }
    if tent {
        return DayCode::Tentative;
    }
    DayCode::Present
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarCellRequest {
    pub start_date: String,
    pub end_date: String,
    pub start_part: crate::duration::Part,
    pub end_part: crate::duration::Part,
    pub pending: bool,
}
pub fn pick_half_request(
    requests: &[CalendarCellRequest],
    date: NaiveDate,
    half: PresenceHalf,
) -> Option<CalendarCellRequest> {
    let mut pending: Option<CalendarCellRequest> = None;
    for r in requests {
        if !crate::presence::request_covers_half_str(
            &PresenceRequest {
                start_date: r.start_date.clone(),
                end_date: r.end_date.clone(),
                start_part: r.start_part,
                end_part: r.end_part,
                status: String::new(),
            },
            date,
            half,
        ) {
            continue;
        }
        if !r.pending {
            return Some(r.clone());
        }
        if pending.is_none() {
            pending = Some(r.clone())
        }
    }
    pending
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeekSummary {
    pub worked: usize,
    pub away: usize,
    pub tentative: usize,
    pub outside: usize,
    pub level: u8,
}
pub fn summarize_week(halves: &[HalfCode]) -> WeekSummary {
    let mut worked = 0;
    let mut away = 0;
    let mut tentative = 0;
    let mut outside = 0;
    for h in halves {
        match h {
            HalfCode::Outside => outside += 1,
            HalfCode::Present => worked += 1,
            HalfCode::Away => {
                worked += 1;
                away += 1
            }
            HalfCode::Tentative => {
                worked += 1;
                tentative += 1
            }
            HalfCode::NotScheduled => {}
        }
    }
    let ratio = if worked > 0 { away as f64 / worked as f64 } else { 0.0 };
    let level = if away == 0 {
        0
    } else if ratio <= 1.0 / 3.0 {
        1
    } else if ratio <= 2.0 / 3.0 {
        2
    } else {
        3
    };
    WeekSummary { worked, away, tentative, outside, level }
}
pub fn week_code(s: &WeekSummary) -> String {
    if s.worked == 0 {
        return if s.outside > 0 && s.away == 0 { "o".into() } else { "n".into() };
    }
    format!("{}{}", s.level, if s.tentative > 0 { "t" } else { "" })
}
fn fmt_fr_number(v: f64) -> String {
    if v.fract() == 0.0 { format!("{}", v as i64) } else { v.to_string().replace('.', ",").to_string() }
}
pub fn half_days_label(halves: usize) -> String {
    let days = halves as f64 / 2.0;
    format!("{} jour{}", fmt_fr_number(days), if days >= 2.0 { "s" } else { "" })
}
pub fn week_cell_label(s: &WeekSummary) -> String {
    if s.worked == 0 {
        return if s.outside > 0 && s.away == 0 {
            "Hors équipe".into()
        } else {
            "Aucune demi-journée travaillée".into()
        };
    }
    let mut parts =
        vec![if s.away > 0 { format!("{} d’absence", half_days_label(s.away)) } else { "Présent".into() }];
    if s.tentative > 0 {
        parts.push(format!("{} {}", half_days_label(s.tentative), PENDING_LEAVE_LABEL))
    }
    parts.join(", ")
}

pub fn encode_calendar_choice(c: &CalendarChoice) -> String {
    format!(
        "{}-{}",
        match c.display {
            CalendarDisplay::Planning => "planning",
            CalendarDisplay::Compact => "compact",
            CalendarDisplay::Calendrier => "calendrier",
            CalendarDisplay::Liste => "liste",
            CalendarDisplay::Chaleur => "chaleur",
        },
        match c.period {
            CalendarPeriod::Semaine => "semaine",
            CalendarPeriod::Mois => "mois",
            CalendarPeriod::Trimestre => "trimestre",
            CalendarPeriod::Semestre => "semestre",
            CalendarPeriod::Annee => "annee",
        }
    )
}
pub fn parse_calendar_choice(v: Option<&str>) -> Option<CalendarChoice> {
    let v = v?;
    if let Some(view) = view_from_str(v) {
        return Some(legacy_calendar_view(view));
    }
    let mut parts = v.split('-');
    let d = parts.next()?;
    let p = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    Some(CalendarChoice { display: display_from_str(d)?, period: period_from_str(p)? })
}
pub fn is_calendar_choice_value(v: Option<&str>) -> bool {
    parse_calendar_choice(v).is_some()
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveCalendarChoiceInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_display: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_period: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_view: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_preference: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub saved_preference: Option<String>,
}
pub fn resolve_calendar_choice(input: &ResolveCalendarChoiceInput) -> CalendarChoice {
    let fallback = input
        .requested_view
        .as_deref()
        .and_then(view_from_str)
        .map(legacy_calendar_view)
        .or_else(|| parse_calendar_choice(input.account_preference.as_deref()))
        .or_else(|| parse_calendar_choice(input.saved_preference.as_deref()))
        .unwrap_or(DEFAULT_CALENDAR_CHOICE.clone());
    CalendarChoice {
        display: input.requested_display.as_deref().and_then(display_from_str).unwrap_or(fallback.display),
        period: input.requested_period.as_deref().and_then(period_from_str).unwrap_or(fallback.period),
    }
}

pub use crate::people::is_valid_iso_date;
pub fn parse_date(s: &str) -> Result<NaiveDate, DomainError> {
    crate::people::parse_iso_date(s)
        .ok_or_else(|| DomainError::new("invalid_date", format!("Date civile invalide : {s}")))
}
pub fn add_days(s: &str, days: i64) -> Result<String, DomainError> {
    Ok(parse_date(s)?
        .checked_add_signed(
            chrono::Duration::try_days(days).ok_or_else(|| DomainError::new("invalid_date", "Date hors limites."))?,
        )
        .ok_or_else(|| DomainError::new("invalid_date", "Date hors limites."))?
        .format("%Y-%m-%d")
        .to_string())
}
pub fn diff_days(a: &str, b: &str) -> Result<i64, DomainError> {
    Ok((parse_date(b)? - parse_date(a)?).num_days())
}
pub fn iso_weekday(s: &str) -> Result<u32, DomainError> {
    Ok(parse_date(s)?.weekday().number_from_monday())
}
pub fn each_day(start: &str, end: &str) -> Result<Vec<String>, DomainError> {
    let a = parse_date(start)?;
    let b = parse_date(end)?;
    if b < a {
        return Err(DomainError::new("invalid_period", format!("Période invalide : {start} → {end}")));
    }
    Ok(a.iter_days().take_while(|d| *d <= b).map(|d| d.format("%Y-%m-%d").to_string()).collect())
}
pub fn is_calendar_month(v: Option<&str>) -> bool {
    match v {
        Some(s) => {
            s.len() == 7
                && s.as_bytes().get(4) == Some(&b'-')
                && NaiveDate::parse_from_str(&format!("{s}-01"), "%Y-%m-%d").is_ok()
        }
        None => false,
    }
}
pub fn shift_calendar_month(month: &str, offset: i64) -> Result<String, DomainError> {
    if !is_calendar_month(Some(month)) {
        return Err(DomainError::new("invalid_calendar_month", "Déplacement de calendrier invalide."));
    }
    let d = parse_date(&format!("{month}-01"))?;
    let total = (i64::from(d.year()) * 12 + i64::from(d.month0()))
        .checked_add(offset)
        .ok_or_else(|| DomainError::new("calendar_month_out_of_bounds", "Mois de calendrier hors limites."))?;
    let year = total.div_euclid(12);
    let mm = total.rem_euclid(12) + 1;
    let r = format!("{:04}-{:02}", year, mm);
    if !is_calendar_month(Some(&r)) {
        return Err(DomainError::new("calendar_month_out_of_bounds", "Mois de calendrier hors limites."));
    }
    Ok(r)
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiMonthWindow {
    pub start: String,
    pub end: String,
    pub months: Vec<String>,
    pub previous_month: String,
    pub next_month: String,
}
pub fn calendar_multi_month_window(month: &str, count: u32) -> Result<MultiMonthWindow, DomainError> {
    if !is_calendar_month(Some(month)) || !(count == 3 || count == 6) {
        return Err(DomainError::new("invalid_calendar_month", "Mois de calendrier invalide."));
    }
    let m: u32 =
        month[5..].parse().map_err(|_| DomainError::new("invalid_calendar_month", "Mois de calendrier invalide."))?;
    let first = ((m - 1) / count) * count + 1;
    let first_month = format!("{}-{:02}", &month[..4], first);
    let months = (0..count).map(|i| shift_calendar_month(&first_month, i as i64)).collect::<Result<Vec<_>, _>>()?;
    Ok(MultiMonthWindow {
        start: format!("{first_month}-01"),
        end: add_days(&format!("{}-01", shift_calendar_month(&first_month, count as i64)?), -1)?,
        months,
        previous_month: shift_calendar_month(&first_month, -(count as i64))?,
        next_month: shift_calendar_month(&first_month, count as i64)?,
    })
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarWindow {
    pub month_start: String,
    pub month_end: String,
    pub next_month_start: String,
    pub month_days: Vec<String>,
    pub selected_day: Option<String>,
    pub anchor_day: Option<String>,
    pub week_navigation: bool,
    pub week_start: String,
    pub week_end: String,
    pub visible_start: String,
    pub visible_end: String,
    pub visible_days: Vec<String>,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarWindowInput {
    pub month: String,
    pub view: CalendarView,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_day: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_anchor: Option<String>,
    pub today: String,
}
pub fn calendar_window(input: &CalendarWindowInput) -> Result<CalendarWindow, DomainError> {
    if !is_calendar_month(Some(&input.month)) {
        return Err(DomainError::new("invalid_calendar_month", "Mois de calendrier invalide."));
    }
    let month_start = format!("{}-01", input.month);
    let next_month_start = if &input.month[5..] == "12" {
        format!(
            "{:04}-01-01",
            input.month[..4]
                .parse::<i64>()
                .map_err(|_| DomainError::new("invalid_calendar_month", "Mois de calendrier invalide."))?
                + 1
        )
    } else {
        format!(
            "{}-{:02}-01",
            &input.month[..4],
            input.month[5..]
                .parse::<u32>()
                .map_err(|_| DomainError::new("invalid_calendar_month", "Mois de calendrier invalide."))?
                + 1
        )
    };
    let month_end = add_days(&next_month_start, -1)?;
    let month_days = each_day(&month_start, &month_end)?;
    let multi = match input.view {
        CalendarView::Trimestre => Some(calendar_multi_month_window(&input.month, 3)?),
        CalendarView::Semestre => Some(calendar_multi_month_window(&input.month, 6)?),
        _ => None,
    };
    let selected_day = input
        .requested_day
        .as_ref()
        .filter(|d| {
            is_valid_iso_date(d)
                && multi
                    .as_ref()
                    .map(|mm| d.as_str() >= mm.start.as_str() && d.as_str() <= mm.end.as_str())
                    .unwrap_or_else(|| d.starts_with(&format!("{}-", input.month)))
        })
        .cloned();
    let anchor_day = input
        .requested_anchor
        .as_ref()
        .filter(|d| is_valid_iso_date(d) && d.starts_with(&format!("{}-", input.month)))
        .cloned();
    let week_navigation = matches!(input.view, CalendarView::Semaine | CalendarView::Equipe);
    let week_anchor = anchor_day
        .as_deref()
        .or(selected_day.as_deref())
        .unwrap_or(if input.today.starts_with(&input.month) { input.today.as_str() } else { &month_start });
    let week_start = add_days(week_anchor, 1 - i64::from(iso_weekday(week_anchor)?))?;
    let week_end = add_days(&week_start, 6)?;
    let visible_start = if week_navigation {
        week_start.clone()
    } else {
        multi.as_ref().map(|m| m.start.clone()).unwrap_or(month_start.clone())
    };
    let visible_end = if week_navigation {
        week_end.clone()
    } else {
        multi.as_ref().map(|m| m.end.clone()).unwrap_or(month_end.clone())
    };
    Ok(CalendarWindow {
        month_start,
        month_end,
        next_month_start,
        month_days,
        selected_day,
        anchor_day,
        week_navigation,
        week_start,
        week_end,
        visible_start: visible_start.clone(),
        visible_end: visible_end.clone(),
        visible_days: each_day(&visible_start, &visible_end)?,
    })
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeriodNav {
    pub month: String,
    pub anchor: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarPeriodWindow {
    pub period: CalendarPeriod,
    pub month: String,
    pub start: String,
    pub end: String,
    pub days: Vec<String>,
    pub months: Vec<String>,
    pub selected_day: Option<String>,
    pub anchor_day: Option<String>,
    pub previous: PeriodNav,
    pub next: PeriodNav,
    pub current: PeriodNav,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarPeriodWindowInput {
    pub period: CalendarPeriod,
    pub month: String,
    pub today: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_day: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_anchor: Option<String>,
}
pub fn calendar_period_window(input: &CalendarPeriodWindowInput) -> Result<CalendarPeriodWindow, DomainError> {
    if !is_calendar_month(Some(&input.month)) {
        return Err(DomainError::new("invalid_calendar_month", "Mois de calendrier invalide."));
    }
    if !is_valid_iso_date(&input.today) {
        return Err(DomainError::new("invalid_today", "Date du jour invalide."));
    }
    let (start, end, anchor_day, previous, next, current) = match input.period {
        CalendarPeriod::Semaine => {
            let req_anchor = input
                .requested_anchor
                .as_ref()
                .filter(|d| is_valid_iso_date(d) && d.starts_with(&format!("{}-", input.month)))
                .cloned();
            let req_day = input
                .requested_day
                .as_ref()
                .filter(|d| is_valid_iso_date(d) && d.starts_with(&format!("{}-", input.month)))
                .cloned();
            let month_start = format!("{}-01", input.month);
            let anchor = req_anchor
                .as_deref()
                .or(req_day.as_deref())
                .unwrap_or(if input.today.starts_with(&input.month) { input.today.as_str() } else { &month_start });
            let s = add_days(anchor, 1 - i64::from(iso_weekday(anchor)?))?;
            let e = add_days(&s, 6)?;
            let prev_anchor = add_days(&s, -4)?;
            let next_anchor = add_days(&s, 10)?;
            (
                s,
                e,
                req_anchor,
                PeriodNav { month: prev_anchor[..7].into(), anchor: Some(prev_anchor) },
                PeriodNav { month: next_anchor[..7].into(), anchor: Some(next_anchor) },
                PeriodNav { month: input.today[..7].into(), anchor: Some(input.today.clone()) },
            )
        }
        CalendarPeriod::Mois => {
            let e = add_days(&format!("{}-01", shift_calendar_month(&input.month, 1)?), -1)?;
            (
                format!("{}-01", input.month),
                e,
                None,
                PeriodNav { month: shift_calendar_month(&input.month, -1)?, anchor: None },
                PeriodNav { month: shift_calendar_month(&input.month, 1)?, anchor: None },
                PeriodNav { month: input.today[..7].into(), anchor: None },
            )
        }
        CalendarPeriod::Trimestre | CalendarPeriod::Semestre => {
            let w = calendar_multi_month_window(
                &input.month,
                if input.period == CalendarPeriod::Trimestre { 3 } else { 6 },
            )?;
            (
                w.start,
                w.end,
                None,
                PeriodNav { month: w.previous_month, anchor: None },
                PeriodNav { month: w.next_month, anchor: None },
                PeriodNav { month: input.today[..7].into(), anchor: None },
            )
        }
        CalendarPeriod::Annee => {
            let y: i64 = input.month[..4]
                .parse()
                .map_err(|_| DomainError::new("invalid_calendar_month", "Mois de calendrier invalide."))?;
            (
                format!("{}-01-01", &input.month[..4]),
                format!("{}-12-31", &input.month[..4]),
                None,
                PeriodNav { month: format!("{:04}-01", y - 1), anchor: None },
                PeriodNav { month: format!("{:04}-01", y + 1), anchor: None },
                PeriodNav { month: format!("{}-01", &input.today[..4]), anchor: None },
            )
        }
    };
    let mut months = Vec::new();
    let mut cur = start[..7].to_string();
    while cur.as_str() <= &end[..7] {
        months.push(cur.clone());
        cur = shift_calendar_month(&cur, 1)?;
    }
    Ok(CalendarPeriodWindow {
        period: input.period,
        month: input.month.clone(),
        start: start.clone(),
        end: end.clone(),
        days: each_day(&start, &end)?,
        months,
        selected_day: input
            .requested_day
            .as_ref()
            .filter(|d| is_valid_iso_date(d) && d.as_str() >= start.as_str() && d.as_str() <= end.as_str())
            .cloned(),
        anchor_day,
        previous,
        next,
        current,
    })
}
pub fn calendar_period_nav_labels(p: CalendarPeriod) -> PeriodNavLabels {
    match p {
        CalendarPeriod::Semaine => PeriodNavLabels { previous: "Semaine précédente", next: "Semaine suivante" },
        CalendarPeriod::Mois => PeriodNavLabels { previous: "Mois précédent", next: "Mois suivant" },
        CalendarPeriod::Trimestre => PeriodNavLabels { previous: "Trimestre précédent", next: "Trimestre suivant" },
        CalendarPeriod::Semestre => PeriodNavLabels { previous: "Semestre précédent", next: "Semestre suivant" },
        CalendarPeriod::Annee => PeriodNavLabels { previous: "Année précédente", next: "Année suivante" },
    }
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct PeriodNavLabels {
    pub previous: &'static str,
    pub next: &'static str,
}
pub(crate) const MONTH_NAMES: [&str; 12] = [
    "janvier",
    "février",
    "mars",
    "avril",
    "mai",
    "juin",
    "juillet",
    "août",
    "septembre",
    "octobre",
    "novembre",
    "décembre",
];
fn french_day(iso: &str) -> String {
    format!(
        "{} {}",
        &iso[8..10].parse::<u32>().unwrap_or(0),
        MONTH_NAMES.get(iso[5..7].parse::<usize>().unwrap_or(1).saturating_sub(1)).copied().unwrap_or("")
    )
}
pub fn calendar_period_label(w: &CalendarPeriodWindow) -> String {
    if !is_valid_iso_date(&w.start) || !is_valid_iso_date(&w.end) || !is_calendar_month(Some(&w.month)) {
        return String::new();
    }
    let year = &w.start[..4];
    match w.period {
        CalendarPeriod::Semaine => format!(
            "{}{} – {} {}",
            french_day(&w.start),
            if w.start[..4] == w.end[..4] { String::new() } else { format!(" {}", &w.start[..4]) },
            french_day(&w.end),
            &w.end[..4]
        ),
        CalendarPeriod::Mois => {
            format!("{} {}", MONTH_NAMES[w.month[5..7].parse::<usize>().unwrap_or(1).saturating_sub(1)], &w.month[..4])
        }
        CalendarPeriod::Trimestre => {
            let q = (w.start[5..7].parse::<u32>().unwrap_or(1) - 1) / 3 + 1;
            format!(
                "{} trimestre {} ({} – {})",
                if q == 1 { "1er".to_string() } else { format!("{q}e") },
                year,
                MONTH_NAMES[w.start[5..7].parse::<usize>().unwrap_or(1) - 1],
                MONTH_NAMES[w.end[5..7].parse::<usize>().unwrap_or(1) - 1]
            )
        }
        CalendarPeriod::Semestre => {
            let h = if w.start[5..7].parse::<u32>().unwrap_or(1) <= 6 { 1 } else { 2 };
            format!(
                "{} semestre {} ({} – {})",
                if h == 1 { "1er" } else { "2e" },
                year,
                MONTH_NAMES[w.start[5..7].parse::<usize>().unwrap_or(1) - 1],
                MONTH_NAMES[w.end[5..7].parse::<usize>().unwrap_or(1) - 1]
            )
        }
        CalendarPeriod::Annee => format!("Année {year}"),
    }
}
pub fn calendar_choice_params(c: &CalendarChoice) -> BTreeMap<&'static str, String> {
    let mut m = BTreeMap::new();
    m.insert(
        "affichage",
        match c.display {
            CalendarDisplay::Planning => "planning".into(),
            CalendarDisplay::Compact => "compact".into(),
            CalendarDisplay::Calendrier => "calendrier".into(),
            CalendarDisplay::Liste => "liste".into(),
            CalendarDisplay::Chaleur => "chaleur".into(),
        },
    );
    m.insert(
        "periode",
        match c.period {
            CalendarPeriod::Semaine => "semaine".into(),
            CalendarPeriod::Mois => "mois".into(),
            CalendarPeriod::Trimestre => "trimestre".into(),
            CalendarPeriod::Semestre => "semestre".into(),
            CalendarPeriod::Annee => "annee".into(),
        },
    );
    m
}
pub fn is_navigable_calendar_month(v: Option<&str>) -> bool {
    matches!(v, Some(s) if is_calendar_month(Some(s)) && (CALENDAR_MONTH_BOUNDS_MIN..=CALENDAR_MONTH_BOUNDS_MAX).contains(&s))
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarHrefState {
    pub month: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub day: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub team: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search: Option<String>,
    #[serde(default)]
    pub pending_only: bool,
    #[serde(default)]
    pub selection: bool,
    pub choice: CalendarChoice,
}
fn url_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}
pub fn calendar_href(state: &CalendarHrefState) -> String {
    let mut p = vec![format!("mois={}", url_encode(&state.month))];
    if let Some(v) = &state.anchor
        && !v.is_empty()
    {
        p.push(format!("ancre={}", url_encode(v)))
    }
    if let Some(v) = &state.day
        && !v.is_empty()
    {
        p.push(format!("jour={}", url_encode(v)))
    }
    if let Some(v) = &state.team
        && !v.is_empty()
    {
        p.push(format!("equipe={}", url_encode(v)))
    }
    if let Some(v) = &state.search
        && !v.is_empty()
    {
        p.push(format!("recherche={}", url_encode(v)))
    }
    if state.pending_only {
        p.push("filtre_nv=1".into())
    }
    p.push(format!(
        "affichage={}",
        match state.choice.display {
            CalendarDisplay::Planning => "planning",
            CalendarDisplay::Compact => "compact",
            CalendarDisplay::Calendrier => "calendrier",
            CalendarDisplay::Liste => "liste",
            CalendarDisplay::Chaleur => "chaleur",
        }
    ));
    p.push(format!(
        "periode={}",
        match state.choice.period {
            CalendarPeriod::Semaine => "semaine",
            CalendarPeriod::Mois => "mois",
            CalendarPeriod::Trimestre => "trimestre",
            CalendarPeriod::Semestre => "semestre",
            CalendarPeriod::Annee => "annee",
        }
    ));
    if state.selection {
        p.push("selection=1".into())
    }
    format!("/calendrier?{}", p.join("&"))
}
#[derive(Clone, Debug)]
pub struct CalendarNavigationHrefs {
    pub previous: String,
    pub next: String,
    pub today: String,
    pub current: String,
}
impl CalendarNavigationHrefs {
    pub fn day(
        &self,
        base: &CalendarHrefState,
        window: &CalendarPeriodWindow,
        date: &str,
    ) -> Result<String, DomainError> {
        let (m, a) = if window.period == CalendarPeriod::Semaine {
            (date[..7].to_string(), Some(date.to_string()))
        } else {
            (window.month.clone(), None)
        };
        Ok(calendar_href(&CalendarHrefState {
            month: m,
            anchor: a,
            day: Some(date.to_string()),
            team: base.team.clone(),
            search: base.search.clone(),
            pending_only: base.pending_only,
            selection: base.selection,
            choice: base.choice.clone(),
        }))
    }
    pub fn week(&self, base: &CalendarHrefState, date: &str) -> Result<String, DomainError> {
        let thursday = add_days(date, 4 - i64::from(iso_weekday(date)?))?;
        Ok(calendar_href(&CalendarHrefState {
            month: thursday[..7].to_string(),
            anchor: Some(thursday),
            day: base.day.clone(),
            team: base.team.clone(),
            search: base.search.clone(),
            pending_only: base.pending_only,
            selection: base.selection,
            choice: CalendarChoice { display: base.choice.display, period: CalendarPeriod::Semaine },
        }))
    }
}
pub fn calendar_navigation_hrefs(
    window: &CalendarPeriodWindow,
    base: &CalendarHrefState,
) -> Result<CalendarNavigationHrefs, DomainError> {
    let mk = |month: String, anchor: Option<String>, choice: CalendarChoice| {
        calendar_href(&CalendarHrefState {
            month,
            anchor,
            day: None,
            team: base.team.clone(),
            search: base.search.clone(),
            pending_only: base.pending_only,
            selection: base.selection,
            choice,
        })
    };
    let stable = if window.period == CalendarPeriod::Semaine { Some(add_days(&window.start, 3)?) } else { None };
    Ok(CalendarNavigationHrefs {
        previous: mk(window.previous.month.clone(), window.previous.anchor.clone(), base.choice.clone()),
        next: mk(window.next.month.clone(), window.next.anchor.clone(), base.choice.clone()),
        today: mk(window.current.month.clone(), window.current.anchor.clone(), base.choice.clone()),
        current: mk(
            stable.as_ref().map(|s| s[..7].to_string()).unwrap_or_else(|| window.month.clone()),
            stable.clone(),
            base.choice.clone(),
        ),
    })
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamPlanningRangeInput {
    pub start: String,
    pub end: String,
    pub today: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_day: Option<String>,
}
pub fn team_planning_range(input: &TeamPlanningRangeInput) -> Result<(String, String), DomainError> {
    if diff_days(&input.start, &input.end)? <= TEAM_PLANNING_MAX_SPAN_DAYS {
        return Ok((input.start.clone(), input.end.clone()));
    }
    let anchor = input
        .selected_day
        .as_deref()
        .into_iter()
        .chain([input.today.as_str()])
        .find(|&v| !v.is_empty() && v >= input.start.as_str() && v <= input.end.as_str())
        .unwrap_or(&input.start)
        .to_owned();
    let latest = add_days(&input.end, -TEAM_PLANNING_MAX_SPAN_DAYS)?;
    let start = if anchor > latest { latest } else { anchor };
    Ok((start.clone(), add_days(&start, TEAM_PLANNING_MAX_SPAN_DAYS)?))
}
pub fn iso_week_of(date: &str) -> Result<(i32, u32), DomainError> {
    let th = add_days(date, 4 - i64::from(iso_weekday(date)?))?;
    let y: i32 = th[..4].parse().map_err(|_| DomainError::new("invalid_date", "Date civile invalide."))?;
    Ok((y, (diff_days(&format!("{}-01-01", &th[..4]), &th)? / 7 + 1) as u32))
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarWeekColumn {
    pub key: String,
    pub year: i32,
    pub week: u32,
    pub start: String,
    pub end: String,
    pub days: Vec<String>,
}
pub fn calendar_week_columns(start: &str, end: &str) -> Result<Vec<CalendarWeekColumn>, DomainError> {
    let mut out = Vec::new();
    let mut monday = add_days(start, 1 - i64::from(iso_weekday(start)?))?;
    while monday.as_str() <= end {
        let sunday = add_days(&monday, 6)?;
        let (year, week) = iso_week_of(&monday)?;
        out.push(CalendarWeekColumn {
            key: format!("{}-S{:02}", year, week),
            year,
            week,
            start: monday.clone(),
            end: sunday.clone(),
            days: each_day(monday.as_str().max(start), sunday.as_str().min(end))?,
        });
        monday = add_days(&monday, 7)?;
    }
    Ok(out)
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonthSpan {
    pub month: String,
    pub count: usize,
}
pub fn calendar_month_spans(days: &[String]) -> Vec<MonthSpan> {
    let mut out: Vec<MonthSpan> = Vec::new();
    for d in days {
        let m = &d[..7];
        if let Some(l) = out.last_mut()
            && l.month == *m
        {
            l.count += 1;
            continue;
        }
        out.push(MonthSpan { month: m.to_string(), count: 1 })
    }
    out
}
pub fn french_day_month(iso: &str) -> String {
    if !is_valid_iso_date(iso) {
        return String::new();
    }
    let d: u32 = iso[8..10].parse().unwrap_or(0);
    format!(
        "{} {}",
        if d == 1 { "1er".to_string() } else { d.to_string() },
        MONTH_NAMES[iso[5..7].parse::<usize>().unwrap_or(1) - 1]
    )
}
pub fn french_day_range(start: &str, end: &str) -> String {
    if !is_valid_iso_date(start) || !is_valid_iso_date(end) {
        return String::new();
    }
    if start == end {
        return format!("le {}", french_day_month(start));
    }
    if start[..7] == end[..7] {
        let d: u32 = start[8..10].parse().unwrap_or(0);
        return format!("du {} au {}", if d == 1 { "1er".to_string() } else { d.to_string() }, french_day_month(end));
    }
    format!("du {} au {}", french_day_month(start), french_day_month(end))
}
pub fn is_wide_calendar_choice(c: &CalendarChoice) -> bool {
    matches!(c.display, CalendarDisplay::Planning | CalendarDisplay::Compact)
        && !matches!(c.period, CalendarPeriod::Semaine | CalendarPeriod::Mois)
}
pub fn supports_half_day_selection(c: &CalendarChoice) -> bool {
    matches!(c.display, CalendarDisplay::Planning | CalendarDisplay::Compact)
        && matches!(c.period, CalendarPeriod::Semaine | CalendarPeriod::Mois)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarGroupMember {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_team_id: Option<String>,
    #[serde(default)]
    pub memberships: Vec<Membership>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Membership {
    pub team_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_date: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamRef {
    pub id: String,
    pub name: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeriodBounds {
    pub start: String,
    pub end: String,
}
pub fn sort_teams(teams: &[TeamRef]) -> Vec<TeamRef> {
    let mut v = teams.to_vec();
    v.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()).then(a.id.cmp(&b.id)));
    v
}
pub fn membership_active_on(m: &Membership, period: &PeriodBounds) -> bool {
    m.start_date.as_ref().map(|s| s <= &period.end).unwrap_or(true)
        && m.end_date.as_ref().map(|e| e >= &period.start).unwrap_or(true)
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberGroup {
    pub id: String,
    pub name: String,
    pub members: Vec<CalendarGroupMember>,
}
pub fn group_calendar_members(
    members: &[CalendarGroupMember],
    teams: &[TeamRef],
    period: &PeriodBounds,
) -> Vec<MemberGroup> {
    let sorted = sort_teams(teams);
    let mut groups: Vec<MemberGroup> =
        sorted.iter().map(|t| MemberGroup { id: t.id.clone(), name: t.name.clone(), members: vec![] }).collect();
    let mut other =
        MemberGroup { id: "sans-equipe-principale".into(), name: "Sans équipe principale".into(), members: vec![] };
    let mut seen = HashSet::new();
    for member in members {
        if !seen.insert(member.id.clone()) {
            continue;
        }
        let primary = member.primary_team_id.as_ref().and_then(|pid| groups.iter().position(|g| g.id == *pid));
        let secondary = if primary.is_none() {
            sorted.iter().position(|t| {
                member.memberships.iter().any(|mm| mm.team_id == t.id && membership_active_on(mm, period))
            })
        } else {
            None
        };
        match primary.or(secondary) {
            Some(i) => groups[i].members.push(member.clone()),
            None => other.members.push(member.clone()),
        }
    }
    let mut all = groups;
    all.push(other);
    all.into_iter()
        .filter(|g| !g.members.is_empty())
        .map(|mut g| {
            g.members.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()).then(a.id.cmp(&b.id)));
            g
        })
        .collect()
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamPlacement {
    pub member: CalendarGroupMember,
    pub secondary: bool,
    pub also_in: Vec<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamGroup {
    pub id: String,
    pub name: String,
    pub placements: Vec<TeamPlacement>,
}
pub fn group_calendar_members_by_teams(
    members: &[CalendarGroupMember],
    teams: &[TeamRef],
    period: &PeriodBounds,
) -> Vec<TeamGroup> {
    let sorted = sort_teams(teams);
    let team_ids: HashSet<&str> = sorted.iter().map(|t| t.id.as_str()).collect();
    let name_by: HashMap<&str, &str> = sorted.iter().map(|t| (t.id.as_str(), t.name.as_str())).collect();
    let mut by_team: HashMap<String, Vec<(CalendarGroupMember, bool)>> =
        sorted.iter().map(|t| (t.id.clone(), vec![])).collect();
    let mut ungrouped: Vec<CalendarGroupMember> = vec![];
    let mut teams_by_member: HashMap<String, Vec<String>> = HashMap::new();
    for member in members {
        if teams_by_member.contains_key(&member.id) {
            continue;
        }
        let mut mt: Vec<String> = vec![];
        if let Some(p) = &member.primary_team_id
            && team_ids.contains(p.as_str())
        {
            by_team.get_mut(p).unwrap().push((member.clone(), false));
            mt.push(p.clone())
        }
        for team in &sorted {
            if mt.contains(&team.id) {
                continue;
            }
            if member.memberships.iter().any(|mm| mm.team_id == team.id && membership_active_on(mm, period)) {
                by_team.get_mut(&team.id).unwrap().push((member.clone(), true));
                mt.push(team.id.clone())
            }
        }
        if mt.is_empty() {
            ungrouped.push(member.clone())
        }
        teams_by_member.insert(member.id.clone(), mt);
    }
    let mut groups = sorted
        .iter()
        .map(|team| {
            let mut pls = by_team.get(&team.id).cloned().unwrap_or_default();
            pls.sort_by(|a, b| a.0.name.to_lowercase().cmp(&b.0.name.to_lowercase()).then(a.0.id.cmp(&b.0.id)));
            TeamGroup {
                id: team.id.clone(),
                name: team.name.clone(),
                placements: pls
                    .into_iter()
                    .map(|(member, secondary)| TeamPlacement {
                        secondary,
                        also_in: teams_by_member
                            .get(&member.id)
                            .cloned()
                            .unwrap_or_default()
                            .into_iter()
                            .filter(|id| id != &team.id)
                            .map(|id| name_by[id.as_str()].to_string())
                            .collect(),
                        member,
                    })
                    .collect(),
            }
        })
        .collect::<Vec<_>>();
    if !ungrouped.is_empty() {
        ungrouped.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()).then(a.id.cmp(&b.id)));
        groups.push(TeamGroup {
            id: CALENDAR_UNGROUPED_ID.into(),
            name: CALENDAR_UNGROUPED_NAME.into(),
            placements: ungrouped
                .into_iter()
                .map(|member| TeamPlacement { member, secondary: false, also_in: vec![] })
                .collect(),
        })
    }
    groups.into_iter().filter(|g| !g.placements.is_empty()).collect()
}

#[derive(Default, Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HolidayMember {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub site: Option<HolidaySite>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_start: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_end: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HolidaySite {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub holiday_calendar_id: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HolidayCalendar {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub holidays: Vec<HolidayEntry>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HolidayEntry {
    pub date: String,
    pub name: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarHolidayMarker {
    pub date: String,
    pub label: String,
    pub names: Vec<String>,
    pub calendar_names: Vec<String>,
    pub user_ids: Vec<String>,
    pub total_members: usize,
    pub applies_to_all: bool,
}
pub fn build_calendar_holiday_index(
    members: &[HolidayMember],
    calendars: &[HolidayCalendar],
) -> (Vec<CalendarHolidayMarker>, BTreeMap<String, BTreeMap<String, String>>) {
    let by_id: HashMap<&str, &HolidayCalendar> = calendars.iter().map(|c| (c.id.as_str(), c)).collect();
    let sole = if calendars.len() == 1 {
        calendars[0].clone()
    } else {
        HolidayCalendar { id: String::new(), name: String::new(), holidays: vec![] }
    };
    let active = |m: &HolidayMember, d: &str| {
        m.active_start.as_deref().map(|s| s <= d).unwrap_or(true)
            && m.active_end.as_deref().map(|e| d <= e).unwrap_or(true)
    };
    let mut by_user: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    let mut members_by_cal: HashMap<String, Vec<HolidayMember>> = HashMap::new();
    for member in members {
        let cal_id = member
            .site
            .as_ref()
            .and_then(|s| s.holiday_calendar_id.clone())
            .or_else(|| if member.site.is_none() && calendars.len() == 1 { Some(sole.id.clone()) } else { None });
        let mut map = BTreeMap::new();
        if let Some(cid) = cal_id
            && let Some(cal) = by_id.get(cid.as_str())
        {
            for h in &cal.holidays {
                if active(member, &h.date) {
                    map.insert(h.date.clone(), h.name.clone());
                }
            }
            members_by_cal.entry(cid).or_default().push(member.clone());
        }
        by_user.insert(member.id.clone(), map);
    }
    if members.is_empty() && calendars.len() == 1 {
        members_by_cal.insert(sole.id.clone(), vec![]);
    }
    type Group = (BTreeSet<String>, BTreeSet<String>, BTreeSet<String>);
    let mut draft: BTreeMap<String, Group> = BTreeMap::new();
    for cal in calendars {
        let Some(cms) = members_by_cal.get(&cal.id) else { continue };
        for h in &cal.holidays {
            let applicable: Vec<&HolidayMember> = cms.iter().filter(|m| active(m, &h.date)).collect();
            if !members.is_empty() && applicable.is_empty() {
                continue;
            }
            let e = draft.entry(h.date.clone()).or_default();
            e.0.insert(h.name.clone());
            e.1.insert(cal.name.clone());
            for m in applicable {
                e.2.insert(m.id.clone());
            }
        }
    }
    let mut markers = Vec::new();
    for (date, (names, cal_names, user_ids)) in draft {
        let mut names: Vec<String> = names.into_iter().collect();
        names.sort_by_key(|a| a.to_lowercase());
        let mut cal_names: Vec<String> = cal_names.into_iter().collect();
        cal_names.sort_by_key(|a| a.to_lowercase());
        let user_ids: Vec<String> = user_ids.into_iter().collect();
        let total = members.iter().filter(|m| active(m, &date)).count();
        markers.push(CalendarHolidayMarker {
            date: date.clone(),
            label: names.join(" / "),
            names,
            calendar_names: cal_names,
            user_ids: user_ids.clone(),
            total_members: total,
            applies_to_all: total > 0 && user_ids.len() == total,
        })
    }
    markers.sort_by(|a, b| a.date.cmp(&b.date));
    (markers, by_user)
}

pub fn is_calendar_year(v: Option<&str>) -> bool {
    match v {
        Some(s) if s.len() == 4 && s.bytes().all(|b| b.is_ascii_digit()) => {
            (2000..=2100).contains(&s.parse::<i32>().unwrap_or(0))
        }
        _ => false,
    }
}
pub fn compact_french_date(iso: &str) -> String {
    parse_date(iso).map(|d| d.format("%d/%m").to_string()).unwrap_or_default()
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarYearWindow {
    pub year: String,
    pub year_start: String,
    pub year_end: String,
    pub year_days: Vec<String>,
}
pub fn calendar_year_window(year: &str) -> Result<CalendarYearWindow, DomainError> {
    if !is_calendar_year(Some(year)) {
        return Err(DomainError::new("invalid_calendar_year", "Année de calendrier invalide."));
    }
    let s = format!("{year}-01-01");
    let e = format!("{year}-12-31");
    Ok(CalendarYearWindow {
        year: year.into(),
        year_start: s.clone(),
        year_end: e.clone(),
        year_days: each_day(&s, &e)?,
    })
}
pub fn month_name(month: &str) -> String {
    month
        .get(5..7)
        .and_then(|s| s.parse::<usize>().ok())
        .and_then(|i| MONTH_NAMES.get(i.checked_sub(1)?))
        .copied()
        .unwrap_or(month)
        .to_string()
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YearMonthLayout {
    pub month: String,
    pub start: String,
    pub end: String,
    pub first_weekday: u32,
    pub weeks: Vec<Vec<String>>,
}
pub fn year_month_layout(month: &str) -> Result<YearMonthLayout, DomainError> {
    if !is_calendar_month(Some(month)) {
        return Err(DomainError::new("invalid_month", "Mois civil invalide."));
    }
    let start = format!("{month}-01");
    let end = add_days(&format!("{}-01", shift_calendar_month(month, 1)?), -1)?;
    let first_weekday = iso_weekday(&start)?;
    let mut weeks = Vec::new();
    let mut col = add_days(&start, 1 - first_weekday as i64)?;
    while col <= end {
        let week = (0..7)
            .map(|i| {
                let d = add_days(&col, i).unwrap_or_default();
                if d >= start && d <= end { d } else { String::new() }
            })
            .collect::<Vec<_>>();
        weeks.push(week);
        col = add_days(&col, 7)?;
    }
    Ok(YearMonthLayout { month: month.into(), start, end, first_weekday, weeks })
}
pub fn period_heatmap_layout(start: &str, end: &str) -> Result<Vec<YearMonthLayout>, DomainError> {
    if !is_valid_iso_date(start) || !is_valid_iso_date(end) || end < start {
        return Err(DomainError::new("invalid_heatmap_window", "Fenêtre de carte de chaleur invalide."));
    }
    let mut out = Vec::new();
    let mut month = start[..7].to_string();
    while month.as_str() <= &end[..7] {
        let mut layout = year_month_layout(&month)?;
        layout.weeks = layout
            .weeks
            .into_iter()
            .map(|w| {
                w.into_iter()
                    .map(|d| if !d.is_empty() && d.as_str() >= start && d.as_str() <= end { d } else { String::new() })
                    .collect::<Vec<_>>()
            })
            .filter(|w| w.iter().any(|d| !d.is_empty()))
            .collect();
        let next = add_days(&layout.end, 1)?;
        out.push(layout);
        month = next[..7].to_string();
    }
    Ok(out)
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarYearLayout {
    pub year: String,
    pub months: Vec<YearMonthLayout>,
}
pub fn calendar_year_layout(year: &str) -> Result<CalendarYearLayout, DomainError> {
    if !is_calendar_year(Some(year)) {
        return Err(DomainError::new("invalid_calendar_year", "Année de calendrier invalide."));
    }
    Ok(CalendarYearLayout {
        year: year.into(),
        months: (1..=12).map(|i| year_month_layout(&format!("{year}-{i:02}"))).collect::<Result<Vec<_>, _>>()?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }
    #[test]
    fn access_and_reveal() {
        assert_eq!(calendar_page_access(true, false), CalendarPageAccess::All);
        assert_eq!(calendar_page_access(false, true), CalendarPageAccess::Team);
        assert_eq!(calendar_page_access(false, false), CalendarPageAccess::None);
        assert!(can_reveal_calendar_absence_type(&RevealInput {
            privacy_level: CalendarAbsencePrivacyLevel::Public,
            is_own_absence: false,
            can_view_private_absence_types: false
        }));
        assert!(!can_reveal_calendar_absence_type(&RevealInput {
            privacy_level: CalendarAbsencePrivacyLevel::Sensitive,
            is_own_absence: false,
            can_view_private_absence_types: false
        }));
        assert!(can_use_my_teams(CalendarPageAccess::Team, &s(&["a", "b"])));
        assert!(!can_use_my_teams(CalendarPageAccess::Team, &s(&["a"])));
    }
    #[test]
    fn resolve_team() {
        let r = resolve_calendar_team(&ResolveCalendarTeamInput {
            access: CalendarPageAccess::All,
            allowed_team_ids: s(&["a", "b"]),
            requested_team: Some("toutes".into()),
            ..Default::default()
        });
        assert_eq!(r.team_id, None);
        let r = resolve_calendar_team(&ResolveCalendarTeamInput {
            access: CalendarPageAccess::Team,
            allowed_team_ids: s(&["a", "b"]),
            requested_team: Some("x".into()),
            primary_team_id: Some("b".into()),
            ..Default::default()
        });
        assert_eq!(r.team_id.as_deref(), Some("b"));
        assert!(r.rejected_requested_team);
    }
    #[test]
    fn cells() {
        assert_eq!(half_code(CalendarPresenceState::Away), HalfCode::Away);
        assert_eq!(
            day_code(CalendarPresenceState::Away, CalendarPresenceState::Tentative, false),
            DayCode::AwayTentative
        );
        assert_eq!(
            day_code(CalendarPresenceState::NotScheduled, CalendarPresenceState::NotScheduled, true),
            DayCode::Holiday
        );
        assert_eq!(
            day_code(CalendarPresenceState::OutsideMembership, CalendarPresenceState::OutsideMembership, false),
            DayCode::Outside
        );
        let sum = summarize_week(&[
            HalfCode::Present,
            HalfCode::Away,
            HalfCode::Away,
            HalfCode::Present,
            HalfCode::Tentative,
        ]);
        assert_eq!((sum.worked, sum.away, sum.level), (5, 2, 2));
        assert_eq!(week_code(&sum), "2t");
        assert_eq!(half_days_label(3), "1,5 jour");
        assert!(is_pending_leave_status("PENDING"));
        assert_eq!(pending_leave_label("CHANGES_REQUESTED"), CHANGES_REQUESTED_LEAVE_LABEL);
    }
    #[test]
    fn display_parse() {
        assert_eq!(
            parse_calendar_choice(Some("equipe")),
            Some(CalendarChoice { display: CalendarDisplay::Compact, period: CalendarPeriod::Semaine })
        );
        assert_eq!(parse_calendar_choice(Some("planning-mois-x")), None);
        assert_eq!(
            parse_calendar_choice(Some("liste-semestre")),
            Some(CalendarChoice { display: CalendarDisplay::Liste, period: CalendarPeriod::Semestre })
        );
        for d in [
            CalendarDisplay::Planning,
            CalendarDisplay::Compact,
            CalendarDisplay::Calendrier,
            CalendarDisplay::Liste,
            CalendarDisplay::Chaleur,
        ] {
            for p in [
                CalendarPeriod::Semaine,
                CalendarPeriod::Mois,
                CalendarPeriod::Trimestre,
                CalendarPeriod::Semestre,
                CalendarPeriod::Annee,
            ] {
                let c = CalendarChoice { display: d, period: p };
                assert_eq!(parse_calendar_choice(Some(&encode_calendar_choice(&c))), Some(c));
            }
        }
    }
    #[test]
    fn resolve_choice() {
        assert_eq!(resolve_calendar_choice(&ResolveCalendarChoiceInput::default()), DEFAULT_CALENDAR_CHOICE.clone());
        assert_eq!(
            resolve_calendar_choice(&ResolveCalendarChoiceInput {
                requested_view: Some("equipe".into()),
                account_preference: Some("liste-annee".into()),
                ..Default::default()
            }),
            CalendarChoice { display: CalendarDisplay::Compact, period: CalendarPeriod::Semaine }
        );
    }
    #[test]
    fn window_and_shift() {
        assert!(is_calendar_month(Some("2026-08")));
        assert!(!is_calendar_month(Some("2026-13")));
        assert_eq!(shift_calendar_month("2026-01", -6).unwrap(), "2025-07");
        assert!(shift_calendar_month("2026-13", 1).is_err());
        let w = calendar_window(&CalendarWindowInput {
            month: "2026-08".into(),
            view: CalendarView::Semaine,
            requested_day: Some("2026-08-31".into()),
            today: "2026-07-28".into(),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(
            (w.visible_start.as_str(), w.visible_end.as_str(), w.visible_days.len()),
            ("2026-08-31", "2026-09-06", 7)
        );
        let q = calendar_window(&CalendarWindowInput {
            month: "2026-11".into(),
            view: CalendarView::Trimestre,
            requested_day: Some("2026-12-24".into()),
            today: "2026-10-20".into(),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(
            (q.visible_start.as_str(), q.visible_end.as_str(), q.visible_days.len()),
            ("2026-10-01", "2026-12-31", 92)
        );
        assert_eq!(q.selected_day.as_deref(), Some("2026-12-24"));
    }
    #[test]
    fn period_windows() {
        let w = calendar_period_window(&CalendarPeriodWindowInput {
            period: CalendarPeriod::Semaine,
            month: "2025-12".into(),
            today: "2026-10-21".into(),
            requested_anchor: Some("2025-12-31".into()),
            ..Default::default()
        })
        .unwrap();
        assert_eq!((w.start.as_str(), w.end.as_str()), ("2025-12-29", "2026-01-04"));
        assert_eq!(calendar_period_label(&w), "29 décembre 2025 – 4 janvier 2026");
        assert_eq!(
            calendar_period_window(&CalendarPeriodWindowInput {
                period: CalendarPeriod::Trimestre,
                month: "2026-11".into(),
                today: "2026-10-21".into(),
                ..Default::default()
            })
            .unwrap()
            .start,
            "2026-10-01"
        );
        assert!(
            calendar_period_window(&CalendarPeriodWindowInput {
                period: CalendarPeriod::Mois,
                month: "2026-13".into(),
                today: "2026-10-21".into(),
                ..Default::default()
            })
            .is_err()
        );
    }
    #[test]
    fn planning_range() {
        assert_eq!(
            team_planning_range(&TeamPlanningRangeInput {
                start: "2026-07-01".into(),
                end: "2026-12-31".into(),
                today: "2026-10-21".into(),
                selected_day: Some("2026-12-28".into())
            })
            .unwrap(),
            (s(&["2026-10-31", "2026-12-31"])[0].clone(), "2026-12-31".to_string())
        );
    }
    #[test]
    fn grouping() {
        let teams = vec![
            TeamRef { id: "b".into(), name: "Support".into() },
            TeamRef { id: "a".into(), name: "Accueil".into() },
        ];
        let period = PeriodBounds { start: "2026-10-01".into(), end: "2026-12-31".into() };
        let m = CalendarGroupMember {
            id: "Zoé".into(),
            name: "Zoé".into(),
            primary_team_id: Some("b".into()),
            memberships: vec![Membership { team_id: "a".into(), start_date: None, end_date: None }],
        };
        let groups = group_calendar_members(
            &[
                m.clone(),
                m,
                CalendarGroupMember {
                    id: "Éric".into(),
                    name: "Éric".into(),
                    primary_team_id: Some("a".into()),
                    memberships: vec![],
                },
            ],
            &teams,
            &period,
        );
        assert_eq!(groups.iter().map(|g| g.name.as_str()).collect::<Vec<_>>(), vec!["Accueil", "Support"]);
        let by = group_calendar_members_by_teams(
            &[CalendarGroupMember {
                id: "A".into(),
                name: "A".into(),
                primary_team_id: Some("a".into()),
                memberships: vec![Membership { team_id: "b".into(), start_date: None, end_date: None }],
            }],
            &teams,
            &period,
        );
        assert_eq!(by.len(), 2);
        assert_eq!(by[0].placements[0].also_in, vec!["Support".to_string()]);
    }
    #[test]
    fn holidays_index() {
        let members = vec![
            HolidayMember {
                id: "alice".into(),
                site: Some(HolidaySite { holiday_calendar_id: Some("metropole".into()) }),
                ..Default::default()
            },
            HolidayMember {
                id: "bruno".into(),
                site: Some(HolidaySite { holiday_calendar_id: Some("alsace".into()) }),
                ..Default::default()
            },
        ];
        let cals = vec![
            HolidayCalendar { id: "metropole".into(), name: "Métropole".into(), holidays: vec![] },
            HolidayCalendar {
                id: "alsace".into(),
                name: "Alsace-Moselle".into(),
                holidays: vec![HolidayEntry { date: "2026-12-26".into(), name: "2ème jour de Noël".into() }],
            },
        ];
        let (markers, by) = build_calendar_holiday_index(&members, &cals);
        assert_eq!(markers.len(), 1);
        assert_eq!(markers[0].user_ids, vec!["bruno".to_string()]);
        assert!(!by["alice"].contains_key("2026-12-26"));
        let (m2, _) = build_calendar_holiday_index(
            &[HolidayMember { id: "alice".into(), site: None, ..Default::default() }],
            &[HolidayCalendar {
                id: "a".into(),
                name: "A".into(),
                holidays: vec![HolidayEntry { date: "2026-01-01".into(), name: "Jour de l’an".into() }],
            }],
        );
        assert_eq!(m2.len(), 1);
    }
    #[test]
    fn year_layout() {
        assert!(is_calendar_year(Some("2026")));
        assert!(!is_calendar_year(Some("1999")));
        assert_eq!(calendar_year_window("2028").unwrap().year_days.len(), 366);
        let l = year_month_layout("2026-01").unwrap();
        assert_eq!(l.first_weekday, 4);
        assert_eq!(l.weeks.len(), 5);
        assert_eq!(l.weeks[0], vec!["", "", "", "2026-01-01", "2026-01-02", "2026-01-03", "2026-01-04"]);
        assert_eq!(year_month_layout("2026-08").unwrap().weeks.len(), 6);
        assert_eq!(calendar_year_layout("2026").unwrap().months.len(), 12);
    }
    #[test]
    fn weeks_and_href() {
        assert_eq!(iso_week_of("2026-08-31").unwrap(), (2026, 36));
        let cols = calendar_week_columns("2026-08-31", "2026-09-06").unwrap();
        assert_eq!(cols.len(), 1);
        assert_eq!(cols[0].key, "2026-S36");
        let href = calendar_href(&CalendarHrefState {
            month: "2026-08".into(),
            anchor: None,
            day: None,
            team: None,
            search: None,
            pending_only: false,
            selection: false,
            choice: DEFAULT_CALENDAR_CHOICE.clone(),
        });
        assert_eq!(href, "/calendrier?mois=2026-08&affichage=planning&periode=mois");
    }
}
