use chrono::{Datelike, NaiveDate};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use unicode_normalization::UnicodeNormalization;

pub const REQUEST_INTERCHANGE_VERSION: &str = "tempo.requests.v1";
pub const CSV_EXPORT_MAX_ROWS: usize = 10_000;
pub const REQUEST_INTERCHANGE_COLUMNS: &[&str] = &[
    "format_version",
    "request_id",
    "user_id",
    "user_email",
    "user_first_name",
    "user_last_name",
    "leave_type_code",
    "start_date",
    "start_part",
    "end_date",
    "end_part",
    "charged_days",
    "status",
    "request_version",
    "submitted_at_utc",
    "updated_at_utc",
];

pub use crate::duration::Part as DayPart;
impl DayPart {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Full => "FULL",
            Self::Morning => "MORNING",
            Self::Afternoon => "AFTERNOON",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestInterchangeInput {
    pub id: String,
    pub user_id: String,
    pub user_email: String,
    pub user_first_name: String,
    pub user_last_name: String,
    pub leave_type_code: String,
    pub start_date: String,
    pub start_part: DayPart,
    pub end_date: String,
    pub end_part: DayPart,
    pub charged_days: f64,
    pub status: String,
    pub version: i64,
    pub submitted_at_utc: String,
    pub updated_at_utc: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RequestInterchangeRecord {
    pub format_version: String,
    pub request_id: String,
    pub user_id: String,
    pub user_email: String,
    pub user_first_name: String,
    pub user_last_name: String,
    pub leave_type_code: String,
    pub start_date: String,
    pub start_part: String,
    pub end_date: String,
    pub end_part: String,
    pub charged_days: String,
    pub status: String,
    pub request_version: String,
    pub submitted_at_utc: String,
    pub updated_at_utc: String,
}

pub use crate::decisions::is_valid_iso_date;
fn parse_date(s: &str) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(s, "%Y-%m-%d").ok()
}
fn fmt_date(d: NaiveDate) -> String {
    d.format("%Y-%m-%d").to_string()
}
fn diff_days(a: &str, b: &str) -> Option<i64> {
    Some((parse_date(b)? - parse_date(a)?).num_days())
}
fn add_days(iso: &str, days: i64) -> Option<String> {
    parse_date(iso)?.checked_add_signed(chrono::Duration::days(days)).map(fmt_date)
}
fn each_day(start: &str, end: &str) -> Vec<String> {
    let (Some(a), Some(b)) = (parse_date(start), parse_date(end)) else { return vec![] };
    if b < a {
        return vec![];
    }
    (0..=(b - a).num_days()).filter_map(|o| a.checked_add_signed(chrono::Duration::days(o))).map(fmt_date).collect()
}
fn iso_weekday(iso: &str) -> u32 {
    parse_date(iso).map_or(1, |d| d.weekday().number_from_monday())
}

pub fn format_number(n: f64) -> String {
    if n == n.trunc() && n.abs() < 1e15 {
        return format!("{}", n as i64);
    }
    let mut s = format!("{n}");
    // Preserve shortest JS-like representation for typical 0.5/1.5 values.
    if s.ends_with(".0") {
        s.truncate(s.len() - 2);
    }
    s
}

pub fn request_interchange_record(
    input: &RequestInterchangeInput,
) -> Result<RequestInterchangeRecord, crate::DomainError> {
    if !is_valid_iso_date(&input.start_date) || !is_valid_iso_date(&input.end_date) || !input.charged_days.is_finite() {
        return Err(crate::DomainError::new("invalid_request", "Données de demande invalides pour l’échange."));
    }
    // Safe-integer check: version already i64; reject values originally beyond JS safe range.
    if input.version.unsigned_abs() > 9_007_199_254_740_991 {
        return Err(crate::DomainError::new("invalid_request", "Données de demande invalides pour l’échange."));
    }
    Ok(RequestInterchangeRecord {
        format_version: REQUEST_INTERCHANGE_VERSION.into(),
        request_id: input.id.clone(),
        user_id: input.user_id.clone(),
        user_email: input.user_email.clone(),
        user_first_name: input.user_first_name.clone(),
        user_last_name: input.user_last_name.clone(),
        leave_type_code: input.leave_type_code.clone(),
        start_date: input.start_date.clone(),
        start_part: input.start_part.as_str().into(),
        end_date: input.end_date.clone(),
        end_part: input.end_part.as_str().into(),
        charged_days: format_number(input.charged_days),
        status: input.status.clone(),
        request_version: input.version.to_string(),
        submitted_at_utc: input.submitted_at_utc.clone(),
        updated_at_utc: input.updated_at_utc.clone(),
    })
}

pub fn csv_cell(value: Option<&str>) -> String {
    let Some(s) = value else { return String::new() };
    let mut out = if s.starts_with(['=', '+', '-', '@', '\t', '\r']) { format!("'{s}") } else { s.to_string() };
    if out.contains(['"', ';', '\n', '\r']) {
        out = format!("\"{}\"", out.replace('"', "\"\""));
    }
    out
}
pub fn build_csv(headers: &[&str], rows: &[Vec<Option<String>>]) -> String {
    let mut lines = vec![headers.iter().map(|h| csv_cell(Some(h))).collect::<Vec<_>>().join(";")];
    for r in rows {
        lines.push(r.iter().map(|v| csv_cell(v.as_deref())).collect::<Vec<_>>().join(";"));
    }
    format!("\u{feff}{}\r\n", lines.join("\r\n"))
}
pub fn encode_interop_csv_value(value: &str) -> String {
    let dangerous = value.starts_with(['\'', '=', '+', '-', '@', '\t', '\r', '\n']) || {
        let mut chars = value.chars().peekable();
        while matches!(chars.peek(), Some(c) if c.is_whitespace()) {
            chars.next();
        }
        matches!(chars.peek(), Some('=') | Some('+') | Some('-') | Some('@'))
    };
    if dangerous { format!("'{value}") } else { value.to_string() }
}
pub fn decode_interop_csv_value(value: &str) -> String {
    value.strip_prefix('\'').unwrap_or(value).to_string()
}
pub fn build_interop_csv(headers: &[&str], rows: &[Vec<String>]) -> String {
    build_csv(
        headers,
        &rows.iter().map(|r| r.iter().map(|v| Some(encode_interop_csv_value(v))).collect()).collect::<Vec<_>>(),
    )
}

pub fn build_requests_interchange_csv(inputs: &[RequestInterchangeInput]) -> Result<String, crate::DomainError> {
    let mut rows = Vec::new();
    for input in inputs {
        let r = request_interchange_record(input)?;
        rows.push(vec![
            r.format_version,
            r.request_id,
            r.user_id,
            r.user_email,
            r.user_first_name,
            r.user_last_name,
            r.leave_type_code,
            r.start_date,
            r.start_part,
            r.end_date,
            r.end_part,
            r.charged_days,
            r.status,
            r.request_version,
            r.submitted_at_utc,
            r.updated_at_utc,
        ]);
    }
    Ok(build_interop_csv(REQUEST_INTERCHANGE_COLUMNS, &rows))
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportPeriod {
    pub from: Option<String>,
    pub to: Option<String>,
}

pub fn parse_export_period(params: &str, allow_year: bool) -> Option<ExportPeriod> {
    let get = |k: &str| {
        url::form_urlencoded::parse(params.as_bytes())
            .find(|(key, _)| key == k)
            .map(|(_, v)| v.into_owned())
            .filter(|v| !v.is_empty())
    };
    let from = get("du");
    let to = get("au");
    let year = get("annee");
    if (from.as_ref().is_some_and(|v| !is_valid_iso_date(v)))
        || (to.as_ref().is_some_and(|v| !is_valid_iso_date(v)))
        || matches!((&from, &to), (Some(f), Some(t)) if f > t)
        || year.as_ref().is_some_and(|y| {
            !allow_year
                || y.len() != 4
                || !y.bytes().all(|c| c.is_ascii_digit())
                || y.parse::<i32>().map_or(true, |n| n < 1000)
        })
    {
        return None;
    }
    let mut lower: Vec<String> = from.into_iter().chain(year.as_ref().map(|y| format!("{y}-01-01"))).collect();
    lower.sort();
    let lower = lower.pop();
    let mut upper: Vec<String> = to.into_iter().chain(year.as_ref().map(|y| format!("{y}-12-31"))).collect();
    upper.sort();
    let upper = upper.into_iter().next();
    if matches!((&lower, &upper), (Some(l), Some(u)) if l > u) {
        return None;
    }
    Some(ExportPeriod { from: lower, to: upper })
}

// Excel reconciliation

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[derive(Default)]
pub struct ExcelCell {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub formula: Option<bool>,
}
impl ExcelCell {
    pub fn cell(text: impl Into<String>) -> Self {
        Self { text: text.into(), ..Default::default() }
    }
    pub fn formula(&self) -> bool {
        self.formula.unwrap_or(false)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelSheet {
    pub name: String,
    pub rows: Vec<Vec<ExcelCell>>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub conditional_formatting_ignored: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ExcelFormat {
    List,
    Grid,
    Sauge,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelMapping {
    pub sheet: usize,
    pub format: ExcelFormat,
    pub header_row: usize,
    pub person_column: usize,
    pub start_column: usize,
    pub end_column: usize,
    pub start_part_column: usize,
    pub end_part_column: usize,
    pub first_date_column: usize,
    pub absence_markers: String,
    pub absence_colors: Vec<String>,
    pub from: String,
    pub to: String,
    pub include_weekends: bool,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconciliationUser {
    pub id: String,
    pub email: String,
    pub first_name: String,
    pub last_name: String,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconciliationLeave {
    pub user_id: String,
    pub start_date: String,
    pub end_date: String,
    pub start_part: String,
    pub end_part: String,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconciliationIssue {
    pub row: usize,
    pub person: String,
    pub message: String,
}
#[derive(Clone, Copy, Debug, Ord, PartialOrd, PartialEq, Eq, Deserialize, Serialize)]
pub enum DifferencePart {
    #[serde(rename = "Matin")]
    Morning,
    #[serde(rename = "Après-midi")]
    Afternoon,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub enum DifferenceSource {
    #[serde(rename = "Excel uniquement")]
    ExcelOnly,
    #[serde(rename = "Tempo uniquement")]
    TempoOnly,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconciliationDifference {
    pub name: String,
    pub date: String,
    pub part: DifferencePart,
    pub source: DifferenceSource,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelReconciliation {
    pub people: usize,
    pub compared_halves: usize,
    pub matching_halves: usize,
    pub excel_only: usize,
    pub tempo_only: usize,
    pub differences: Vec<ReconciliationDifference>,
    pub issues: Vec<ReconciliationIssue>,
    pub from: String,
    pub to: String,
    pub include_weekends: bool,
}

pub fn norm(s: &str) -> String {
    let normalized: String = s.nfkc().collect();
    let mut out = String::new();
    let mut pending_space = false;
    for c in normalized.trim().chars() {
        if c.is_whitespace() {
            pending_space = !out.is_empty();
        } else {
            if pending_space {
                out.push(' ');
                pending_space = false;
            }
            out.push(c);
        }
    }
    out.chars().flat_map(char::to_lowercase).collect()
}
fn err(code: &'static str, msg: &str) -> crate::DomainError {
    crate::DomainError::new(code, msg.to_string())
}

pub fn parse_excel_civil_date(cell: &ExcelCell) -> Option<String> {
    if cell.formula() {
        return None;
    }
    if let Some(d) = &cell.date
        && is_valid_iso_date(d)
    {
        return Some(d.clone());
    }
    let text = cell.text.trim();
    if is_valid_iso_date(text) {
        return Some(text.to_string());
    }
    let parts: Vec<&str> = text.split('/').collect();
    if parts.len() == 3
        && parts[0].len() <= 2
        && parts[1].len() <= 2
        && parts[2].len() == 4
        && parts.iter().all(|p| !p.is_empty() && p.bytes().all(|c| c.is_ascii_digit()))
    {
        let candidate =
            format!("{}-{:0>2}-{:0>2}", parts[2], parts[1].parse::<u32>().ok()?, parts[0].parse::<u32>().ok()?);
        if is_valid_iso_date(&candidate) {
            return Some(candidate);
        }
    }
    None
}

pub fn parse_part(cell: &ExcelCell) -> Option<DayPart> {
    if cell.formula() {
        return None;
    }
    match norm(&cell.text).as_str() {
        "" | "full" | "journée" | "journee" | "jour" => Some(DayPart::Full),
        "morning" | "matin" | "am" => Some(DayPart::Morning),
        "afternoon" | "après-midi" | "apres-midi" | "pm" => Some(DayPart::Afternoon),
        _ => None,
    }
}

pub fn occupied_halves(start_date: &str, end_date: &str, start_part: &str, end_part: &str, date: &str) -> Vec<usize> {
    if date < start_date || date > end_date {
        return vec![];
    }
    if start_date == end_date {
        if start_part == "MORNING" {
            return vec![0];
        }
        if start_part == "AFTERNOON" {
            return vec![1];
        }
    }
    if date == start_date && start_part == "AFTERNOON" {
        return vec![1];
    }
    if date == end_date && end_part == "MORNING" {
        return vec![0];
    }
    vec![0, 1]
}
pub fn occupied_halves_leave(leave: &ReconciliationLeave, date: &str) -> Vec<usize> {
    occupied_halves(&leave.start_date, &leave.end_date, &leave.start_part, &leave.end_part, date)
}

pub fn reconcile_excel(
    sheet: &ExcelSheet,
    mapping: &ExcelMapping,
    users: &[ReconciliationUser],
    leaves: &[ReconciliationLeave],
) -> Result<ExcelReconciliation, crate::DomainError> {
    if !is_valid_iso_date(&mapping.from)
        || !is_valid_iso_date(&mapping.to)
        || mapping.from > mapping.to
        || diff_days(&mapping.from, &mapping.to).is_none_or(|d| d > 366)
    {
        return Err(err("invalid_period", "Choisissez une période valide de 367 jours maximum."));
    }
    let mut issues: Vec<ReconciliationIssue> = vec![];
    let mut coverage: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut imported: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut uncertain: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut excluded: HashSet<String> = HashSet::new();
    let mut identifiers: HashMap<String, HashSet<String>> = HashMap::new();
    for user in users {
        for value in [
            &user.email,
            &format!("{} {}", user.first_name, user.last_name),
            &format!("{} {}", user.last_name, user.first_name),
            &user.first_name,
        ] {
            let key = norm(value);
            if !key.is_empty() {
                identifiers.entry(key).or_default().insert(user.id.clone());
            }
        }
    }
    let in_period = |date: &str| {
        date >= mapping.from.as_str()
            && date <= mapping.to.as_str()
            && (mapping.include_weekends || iso_weekday(date) <= 5)
    };
    let period: Vec<String> = each_day(&mapping.from, &mapping.to).into_iter().filter(|d| in_period(d)).collect();
    let identify = |row: &[ExcelCell],
                    index: usize,
                    issues: &mut Vec<ReconciliationIssue>,
                    coverage: &mut BTreeMap<String, BTreeSet<String>>,
                    imported: &mut BTreeMap<String, BTreeSet<String>>,
                    uncertain: &mut BTreeMap<String, BTreeSet<String>>|
     -> Option<(String, String)> {
        let col = if mapping.format == ExcelFormat::Sauge { 0 } else { mapping.person_column.saturating_sub(1) };
        let cell = row.get(col).cloned().unwrap_or_default();
        let person = cell.text.trim().to_string();
        if person.is_empty() {
            return None;
        }
        let ids = if cell.formula() { None } else { identifiers.get(&norm(&person)).cloned() };
        let Some(ids) = ids else {
            issues.push(ReconciliationIssue {
                row: index + 1,
                person: person.clone(),
                message: "Personne non reconnue dans votre périmètre.".into(),
            });
            return None;
        };
        if ids.len() != 1 {
            issues.push(ReconciliationIssue {
                row: index + 1,
                person: person.clone(),
                message: "Nom ambigu : utilisez l’adresse e-mail ou le nom complet.".into(),
            });
            return None;
        }
        let id = ids.into_iter().next()?;
        coverage.entry(id.clone()).or_default();
        imported.entry(id.clone()).or_default();
        uncertain.entry(id.clone()).or_default();
        Some((id, person))
    };
    let exclude_slots = |id: &str,
                         date: &str,
                         halves: &[usize],
                         coverage: &mut BTreeMap<String, BTreeSet<String>>,
                         imported: &mut BTreeMap<String, BTreeSet<String>>,
                         uncertain: &mut BTreeMap<String, BTreeSet<String>>| {
        for half in halves {
            let slot = format!("{date}:{half}");
            if let Some(s) = coverage.get_mut(id) {
                s.remove(&slot);
            }
            if let Some(s) = imported.get_mut(id) {
                s.remove(&slot);
            }
            uncertain.entry(id.to_string()).or_default().insert(slot);
        }
    };
    let add = |id: &str,
               date: &str,
               halves: &[usize],
               absent: bool,
               row: usize,
               issues: &mut Vec<ReconciliationIssue>,
               coverage: &mut BTreeMap<String, BTreeSet<String>>,
               imported: &mut BTreeMap<String, BTreeSet<String>>,
               uncertain: &mut BTreeMap<String, BTreeSet<String>>| {
        if !in_period(date) {
            return;
        }
        for &half in halves {
            let key = format!("{date}:{half}");
            if uncertain.get(id).is_some_and(|s| s.contains(&key)) {
                continue;
            }
            if mapping.format != ExcelFormat::List
                && coverage.get(id).is_some_and(|s| s.contains(&key))
                && imported.get(id).is_some_and(|s| s.contains(&key)) != absent
            {
                exclude_slots(id, date, &[half], coverage, imported, uncertain);
                if let Some(user) = users.iter().find(|u| u.id == id) {
                    issues.push(ReconciliationIssue {
                        row,
                        person: format!("{} {}", user.first_name, user.last_name),
                        message: format!("{date} : lignes contradictoires, demi-journée exclue."),
                    });
                }
                continue;
            }
            coverage.entry(id.to_string()).or_default().insert(key.clone());
            if absent {
                imported.entry(id.to_string()).or_default().insert(key);
            }
        }
    };
    let markers: HashSet<String> =
        mapping.absence_markers.split([',', ';', '\n']).map(norm).filter(|s| !s.is_empty()).collect();
    let absence = |cell: &ExcelCell| -> Option<bool> {
        if cell.formula() {
            return None;
        }
        if markers.contains(&norm(&cell.text)) {
            return Some(true);
        }
        if !cell.text.trim().is_empty() {
            return None;
        }
        Some(cell.color.as_ref().is_some_and(|c| mapping.absence_colors.iter().any(|x| x == c)))
    };
    let get_cell = |row: &[ExcelCell], col: usize| row.get(col).cloned().unwrap_or_default();

    match mapping.format {
        ExcelFormat::List => {
            for (offset, row) in sheet.rows.iter().skip(mapping.header_row).enumerate() {
                let index = mapping.header_row + offset;
                let Some((id, person)) =
                    identify(row, index, &mut issues, &mut coverage, &mut imported, &mut uncertain)
                else {
                    continue;
                };
                let start_date = parse_excel_civil_date(&get_cell(row, mapping.start_column.saturating_sub(1)));
                let end_date = parse_excel_civil_date(&get_cell(row, mapping.end_column.saturating_sub(1)));
                let start_part = parse_part(&get_cell(row, mapping.start_part_column.saturating_sub(1)));
                let end_part = parse_part(&get_cell(row, mapping.end_part_column.saturating_sub(1)));
                let valid = matches!((&start_date, &end_date, start_part, end_part), (Some(s), Some(e), Some(sp), Some(ep)) if s <= e && diff_days(s, e).is_some_and(|d| d <= 366) && (s == e || (sp != DayPart::Morning && ep != DayPart::Afternoon)) && (s != e || sp == ep));
                let (Some(start_date), Some(end_date), Some(start_part), Some(end_part)) =
                    (start_date, end_date, start_part, end_part)
                else {
                    excluded.insert(id.clone());
                    issues.push(ReconciliationIssue { row: index + 1, person, message: "Période ou demi-journée invalide. Cette personne est exclue de la comparaison pour éviter un faux écart.".into() });
                    continue;
                };
                if !valid {
                    excluded.insert(id.clone());
                    issues.push(ReconciliationIssue { row: index + 1, person, message: "Période ou demi-journée invalide. Cette personne est exclue de la comparaison pour éviter un faux écart.".into() });
                    continue;
                }
                for date in &period {
                    add(&id, date, &[0, 1], false, 0, &mut issues, &mut coverage, &mut imported, &mut uncertain);
                }
                for date in each_day(&start_date, &end_date) {
                    let halves = occupied_halves(&start_date, &end_date, start_part.as_str(), end_part.as_str(), &date);
                    add(&id, &date, &halves, true, 0, &mut issues, &mut coverage, &mut imported, &mut uncertain);
                }
            }
        }
        ExcelFormat::Grid => {
            let header: Vec<ExcelCell> =
                sheet.rows.get(mapping.header_row.saturating_sub(1)).cloned().unwrap_or_default();
            let dates: Vec<Option<String>> = header
                .iter()
                .enumerate()
                .map(
                    |(col, cell)| {
                        if col + 1 >= mapping.first_date_column { parse_excel_civil_date(cell) } else { None }
                    },
                )
                .collect();
            for (col, cell) in header.iter().enumerate() {
                if col + 1 >= mapping.first_date_column && dates[col].is_none() && !cell.text.trim().is_empty() {
                    issues.push(ReconciliationIssue {
                        row: mapping.header_row,
                        person: "En-tête".into(),
                        message: format!("Colonne {} : date non reconnue, colonne exclue.", col + 1),
                    });
                }
            }
            if !dates.iter().flatten().any(|d| in_period(d)) {
                return Err(err(
                    "no_header_dates",
                    "Aucune date reconnue dans la ligne d’en-tête sur cette période. Utilisez des dates Excel ou JJ/MM/AAAA.",
                ));
            }
            let unique: Vec<&String> = dates.iter().flatten().collect();
            if unique.iter().collect::<HashSet<_>>().len() != unique.len() {
                return Err(err(
                    "duplicate_date",
                    "Deux colonnes portent la même date. Ce format attend une colonne par journée.",
                ));
            }
            for (offset, row) in sheet.rows.iter().skip(mapping.header_row).enumerate() {
                let index = mapping.header_row + offset;
                let Some((id, person)) =
                    identify(row, index, &mut issues, &mut coverage, &mut imported, &mut uncertain)
                else {
                    continue;
                };
                for (col, date) in dates.iter().enumerate() {
                    let Some(date) = date else { continue };
                    if !in_period(date) {
                        continue;
                    }
                    let cell = get_cell(row, col);
                    match absence(&cell) {
                        None => {
                            exclude_slots(&id, date, &[0, 1], &mut coverage, &mut imported, &mut uncertain);
                            issues.push(ReconciliationIssue {
                                row: index + 1,
                                person: person.clone(),
                                message: format!(
                                    "{date} : cellule non interprétée (code inconnu ou formule), journée exclue."
                                ),
                            });
                        }
                        Some(value) => add(
                            &id,
                            date,
                            &[0, 1],
                            value,
                            index + 1,
                            &mut issues,
                            &mut coverage,
                            &mut imported,
                            &mut uncertain,
                        ),
                    }
                }
            }
        }
        ExcelFormat::Sauge => {
            let mut month: Option<String> = None;
            let mut month_count = 0usize;
            for (index, row) in sheet.rows.iter().enumerate() {
                let possible = parse_excel_civil_date(&get_cell(row, 0));
                if possible.as_ref().is_some_and(|d| d.ends_with("-01")) {
                    month = possible;
                    month_count += 1;
                    continue;
                }
                let Some(month) = month.clone() else { continue };
                if index < mapping.header_row {
                    continue;
                }
                let Some((id, person)) =
                    identify(row, index, &mut issues, &mut coverage, &mut imported, &mut uncertain)
                else {
                    continue;
                };
                for day in 1..=31usize {
                    let Some(date) = add_days(&month, (day - 1) as i64) else { break };
                    if date[..7] != month[..7] {
                        break;
                    }
                    if !in_period(&date) {
                        continue;
                    }
                    for half in [0usize, 1] {
                        let cell = get_cell(row, 1 + (day - 1) * 2 + half);
                        match absence(&cell) {
                            None => {
                                exclude_slots(&id, &date, &[half], &mut coverage, &mut imported, &mut uncertain);
                                issues.push(ReconciliationIssue {
                                    row: index + 1,
                                    person: person.clone(),
                                    message: format!("{date} : cellule non interprétée, demi-journée exclue."),
                                });
                            }
                            Some(value) => add(
                                &id,
                                &date,
                                &[half],
                                value,
                                index + 1,
                                &mut issues,
                                &mut coverage,
                                &mut imported,
                                &mut uncertain,
                            ),
                        }
                    }
                }
            }
            if month_count == 0 {
                return Err(err(
                    "no_month",
                    "Aucun bloc mensuel SAUGE reconnu. Choisissez le format planning ou liste.",
                ));
            }
        }
    }
    let mut tempo: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for leave in leaves {
        if !coverage.contains_key(&leave.user_id) {
            continue;
        }
        let slots = tempo.entry(leave.user_id.clone()).or_default();
        for date in &period {
            for half in occupied_halves_leave(leave, date) {
                slots.insert(format!("{date}:{half}"));
            }
        }
    }
    let mut differences = vec![];
    let (mut compared_halves, mut matching_halves, mut excel_only, mut tempo_only, mut people) =
        (0usize, 0usize, 0usize, 0usize, 0usize);
    for (id, slots) in &coverage {
        if excluded.contains(id) || slots.is_empty() {
            continue;
        }
        people += 1;
        let Some(user) = users.iter().find(|u| u.id == *id) else { continue };
        for slot in slots {
            let excel_absent = imported.get(id).is_some_and(|s| s.contains(slot));
            let tempo_absent = tempo.get(id).is_some_and(|s| s.contains(slot));
            compared_halves += 1;
            if excel_absent == tempo_absent {
                if excel_absent {
                    matching_halves += 1;
                }
                continue;
            }
            if excel_absent {
                excel_only += 1;
            } else {
                tempo_only += 1;
            }
            differences.push(ReconciliationDifference {
                name: format!("{} {}", user.first_name, user.last_name),
                date: slot[..10].to_string(),
                part: if slot.ends_with(":0") { DifferencePart::Morning } else { DifferencePart::Afternoon },
                source: if excel_absent { DifferenceSource::ExcelOnly } else { DifferenceSource::TempoOnly },
            });
        }
    }
    if compared_halves > 150_000 || differences.len() > 20_000 || issues.len() > 5_000 {
        return Err(err(
            "too_large",
            "Ce rapprochement est trop volumineux. Réduisez la période ou le nombre de personnes.",
        ));
    }
    differences.sort_by(|a, b| {
        a.date
            .cmp(&b.date)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.part.cmp(&b.part))
    });
    Ok(ExcelReconciliation {
        people,
        compared_halves,
        matching_halves,
        excel_only,
        tempo_only,
        differences,
        issues,
        from: mapping.from.clone(),
        to: mapping.to.clone(),
        include_weekends: mapping.include_weekends,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn input() -> RequestInterchangeInput {
        RequestInterchangeInput {
            id: "request-stable".into(),
            user_id: "user-stable".into(),
            user_email: "synthetic@example.invalid".into(),
            user_first_name: "Éloïse; \"Test\"".into(),
            user_last_name: "Ligne\nDeux".into(),
            leave_type_code: "CP".into(),
            start_date: "2026-12-31".into(),
            start_part: DayPart::Afternoon,
            end_date: "2027-01-04".into(),
            end_part: DayPart::Morning,
            charged_days: 1.5,
            status: "SHORTEN_PENDING".into(),
            version: 7,
            submitted_at_utc: "2026-10-25T01:30:00.000Z".into(),
            updated_at_utc: "2026-10-25T02:30:00.000Z".into(),
        }
    }
    fn cell(text: &str) -> ExcelCell {
        ExcelCell { text: text.into(), ..Default::default() }
    }
    fn sheet(rows: Vec<Vec<&str>>) -> ExcelSheet {
        ExcelSheet {
            name: "Synthétique".into(),
            rows: rows.into_iter().map(|r| r.into_iter().map(cell).collect()).collect(),
            conditional_formatting_ignored: None,
        }
    }
    fn users() -> Vec<ReconciliationUser> {
        vec![
            ReconciliationUser {
                id: "alice".into(),
                email: "alice@example.invalid".into(),
                first_name: "Alice".into(),
                last_name: "Équipe".into(),
            },
            ReconciliationUser {
                id: "bob".into(),
                email: "bob@example.invalid".into(),
                first_name: "Bob".into(),
                last_name: "Synthétique".into(),
            },
        ]
    }
    fn mapping() -> ExcelMapping {
        ExcelMapping {
            sheet: 0,
            format: ExcelFormat::List,
            header_row: 1,
            person_column: 1,
            start_column: 2,
            end_column: 3,
            start_part_column: 4,
            end_part_column: 5,
            first_date_column: 2,
            absence_markers: "CP;ABS".into(),
            absence_colors: vec!["AA0011".into()],
            from: "2030-01-07".into(),
            to: "2030-01-11".into(),
            include_weekends: false,
        }
    }
    fn leave() -> ReconciliationLeave {
        ReconciliationLeave {
            user_id: "alice".into(),
            start_date: "2030-01-08".into(),
            end_date: "2030-01-09".into(),
            start_part: "AFTERNOON".into(),
            end_part: "MORNING".into(),
        }
    }

    #[test]
    fn record_and_csv_preserve_fields_and_protect_cells() {
        let csv = build_requests_interchange_csv(&[input()]).unwrap();
        assert!(csv.starts_with('\u{feff}'));
        assert!(csv.contains("tempo.requests.v1"));
        assert!(csv.contains("1.5"));
        assert_eq!(build_requests_interchange_csv(&[]).unwrap(), build_csv(REQUEST_INTERCHANGE_COLUMNS, &[]));
        for original in
            ["=SUM(A1:A3)", "+1+1", "-1+1", "@SUM(A1)", "\t=cmd", "'Texte", "''Texte", "   =cmd", "\u{a0}@cmd"]
        {
            let encoded = encode_interop_csv_value(original);
            assert_eq!(decode_interop_csv_value(&encoded), original);
            if original.starts_with(['=', '+', '-', '@', '\t', '\r', '\n', '\''])
                || original.trim_start().starts_with(['=', '+', '-', '@'])
            {
                assert!(encoded.starts_with('\'') && encoded.len() > original.len());
            }
        }
        assert_eq!(
            build_csv(&["Nom", "Jours"], &[vec![Some("=Test".into()), Some("1,5".into())]]),
            "\u{feff}Nom;Jours\r\n'=Test;1,5\r\n"
        );
        assert!(
            request_interchange_record(&RequestInterchangeInput { start_date: "2026-02-30".into(), ..input() })
                .is_err()
        );
        assert!(request_interchange_record(&RequestInterchangeInput { charged_days: f64::NAN, ..input() }).is_err());
    }
    #[test]
    fn export_period_bounds() {
        assert_eq!(
            parse_export_period("annee=2026", true).unwrap(),
            ExportPeriod { from: Some("2026-01-01".into()), to: Some("2026-12-31".into()) }
        );
        assert_eq!(
            parse_export_period("annee=2026&du=2026-04-01", true).unwrap(),
            ExportPeriod { from: Some("2026-04-01".into()), to: Some("2026-12-31".into()) }
        );
        for q in ["du=2026-02-30", "du=2027-01-01&au=2026-01-01", "annee=../../test", "annee=2026&du=2027-01-01"] {
            assert!(parse_export_period(q, true).is_none(), "{q}");
        }
    }
    #[test]
    fn excel_dates_and_occupied_halves() {
        assert_eq!(parse_excel_civil_date(&cell("08/01/2030")).as_deref(), Some("2030-01-08"));
        assert_eq!(parse_excel_civil_date(&cell("31/02/2030")), None);
        assert_eq!(
            parse_excel_civil_date(&ExcelCell { date: Some("2030-01-08".into()), ..cell("affiché") }).as_deref(),
            Some("2030-01-08")
        );
        assert_eq!(occupied_halves("2029-12-31", "2030-01-02", "AFTERNOON", "MORNING", "2029-12-31"), vec![1]);
        assert_eq!(occupied_halves("2029-12-31", "2030-01-02", "AFTERNOON", "MORNING", "2030-01-01"), vec![0, 1]);
    }
    #[test]
    fn list_and_single_half_reconcile() {
        let result = reconcile_excel(
            &sheet(vec![
                vec!["Personne", "Début", "Fin", "Partie début", "Partie fin"],
                vec!["  ÉQUIPE   Alice ", "08/01/2030", "09/01/2030", "après-midi", "matin"],
            ]),
            &mapping(),
            &users(),
            &[leave()],
        )
        .unwrap();
        assert_eq!(
            (result.people, result.compared_halves, result.matching_halves, result.excel_only, result.tempo_only),
            (1, 10, 2, 0, 0)
        );
        let result = reconcile_excel(
            &sheet(vec![
                vec!["Personne", "Début", "Fin", "Partie début", "Partie fin"],
                vec!["alice@example.invalid", "2030-01-08", "2030-01-08", "matin", "matin"],
            ]),
            &ExcelMapping { from: "2030-01-08".into(), to: "2030-01-08".into(), ..mapping() },
            &users(),
            &[ReconciliationLeave { end_date: "2030-01-08".into(), end_part: "AFTERNOON".into(), ..leave() }],
        )
        .unwrap();
        assert_eq!(result.differences.len(), 2);
        assert_eq!(result.differences[0].source, DifferenceSource::ExcelOnly);
        assert_eq!(result.differences[1].source, DifferenceSource::TempoOnly);
    }
    #[test]
    fn grid_colors_unknown_and_weekends() {
        let mut s = sheet(vec![vec!["Personne", "2030-01-08", "2030-01-09"], vec!["Alice", "ABS", "??"]]);
        s.rows[1][2] = ExcelCell { formula: Some(true), ..cell("CP") };
        let result =
            reconcile_excel(&s, &ExcelMapping { format: ExcelFormat::Grid, ..mapping() }, &users(), &[leave()])
                .unwrap();
        assert_eq!((result.compared_halves, result.matching_halves, result.excel_only), (2, 1, 1));
        assert_eq!(result.issues.len(), 1);
        assert_eq!(result.issues[0].row, 2);
        assert!(result.issues[0].message.contains("2030-01-09"));
        let mut colors = sheet(vec![vec!["Personne", "2030-01-08", "2030-01-09"], vec!["Alice", "", ""]]);
        colors.rows[1][1].color = Some("AA0011".into());
        colors.rows[1][2].color = Some("F0F0F0".into());
        let result =
            reconcile_excel(&colors, &ExcelMapping { format: ExcelFormat::Grid, ..mapping() }, &users(), &[]).unwrap();
        assert_eq!((result.compared_halves, result.excel_only), (4, 2));
    }
    #[test]
    fn invalid_periods_and_sauge() {
        assert!(
            reconcile_excel(&sheet(vec![]), &ExcelMapping { to: "2040-01-01".into(), ..mapping() }, &[], &[]).is_err()
        );
        let result = reconcile_excel(
            &sheet(vec![vec!["2030-01-01"], vec!["Alice", "ABS", ""], vec!["2030-01-01"], vec!["Alice", "", ""]]),
            &ExcelMapping {
                format: ExcelFormat::Sauge,
                from: "2030-01-01".into(),
                to: "2030-01-01".into(),
                ..mapping()
            },
            &users(),
            &[],
        )
        .unwrap();
        assert_eq!(result.compared_halves, 1);
        assert!(!result.issues.is_empty());
    }
}
