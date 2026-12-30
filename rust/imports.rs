use crate::DomainError;
use chrono::{Datelike, NaiveDate};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use unicode_normalization::UnicodeNormalization;

pub use crate::interchange::{DayPart, ExcelCell, ExcelSheet, is_valid_iso_date};
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Half {
    Morning,
    Afternoon,
}

impl Half {
    pub fn index(self) -> usize {
        match self {
            Self::Morning => 0,
            Self::Afternoon => 1,
        }
    }
    pub fn from_index(i: usize) -> Option<Self> {
        match i {
            0 => Some(Self::Morning),
            1 => Some(Self::Afternoon),
            _ => None,
        }
    }
}

pub type PlanningImportError = DomainError;

fn planning_err(message: impl Into<String>) -> DomainError {
    DomainError::new("planning_import", message)
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GridHalf {
    pub date: String,
    pub half: Half,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub formula: Option<bool>,
    pub row: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GridPerson {
    pub key: String,
    pub name: String,
    pub rows: Vec<usize>,
    pub halves: Vec<GridHalf>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GridMonth {
    pub month: String,
    pub header_row: usize,
    pub person_rows: usize,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GridIssue {
    pub row: usize,
    pub person: Option<String>,
    pub code: String,
    pub message: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeCount {
    pub code: String,
    pub count: usize,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColorCount {
    pub color: String,
    pub count: usize,
    pub empty_count: usize,
    pub weekend_count: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningGrid {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub year: Option<i32>,
    pub months: Vec<GridMonth>,
    pub people: Vec<GridPerson>,
    pub codes: Vec<CodeCount>,
    pub colors: Vec<ColorCount>,
    pub issues: Vec<GridIssue>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningUser {
    pub id: String,
    pub email: String,
    pub first_name: String,
    pub last_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningLeave {
    pub user_id: String,
    pub start_date: String,
    pub end_date: String,
    pub start_part: DayPart,
    pub end_part: DayPart,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningMapping {
    pub from: String,
    pub to: String,
    pub absence_colors: Vec<String>,
    #[serde(default)]
    pub code_types: BTreeMap<String, Option<String>>,
    pub default_leave_type_id: String,
    pub create_missing: bool,
    #[serde(default)]
    pub excluded: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum PersonDecision {
    Existing {
        #[serde(rename = "userId")]
        user_id: String,
    },
    New {
        email: String,
    },
    Ambiguous {
        candidates: usize,
    },
    Unknown,
    Excluded,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedRequest {
    pub person_key: String,
    pub leave_type_id: String,
    pub start_date: String,
    pub end_date: String,
    pub start_part: DayPart,
    pub end_part: DayPart,
    pub halves: usize,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningPersonPlan {
    pub key: String,
    pub name: String,
    pub rows: Vec<usize>,
    pub decision: PersonDecision,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_color: Option<String>,
    pub absent_halves: usize,
    pub already_in_tempo: usize,
    pub tempo_only: usize,
    pub non_worked_ignored: usize,
    pub uncertain: usize,
    pub requests: Vec<PlannedRequest>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningTotals {
    pub people: usize,
    pub existing: usize,
    pub created: usize,
    pub skipped: usize,
    pub requests: usize,
    pub halves: usize,
    pub already_in_tempo: usize,
    pub tempo_only: usize,
    pub non_worked_ignored: usize,
    pub uncertain: usize,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningPlan {
    pub people: Vec<PlanningPersonPlan>,
    pub requests: Vec<PlannedRequest>,
    pub totals: PlanningTotals,
    pub issues: Vec<GridIssue>,
    pub issue_count: usize,
}

pub fn normalize_person_name(value: &str) -> String {
    let normalized: String = value.nfkc().collect();
    let mut out = String::new();
    let mut pending = false;
    for c in normalized.trim().chars() {
        if c.is_whitespace() {
            pending = !out.is_empty();
        } else {
            if pending {
                out.push(' ');
                pending = false;
            }
            out.push(c);
        }
    }
    out.chars().flat_map(char::to_lowercase).collect()
}

pub fn normalize_code(value: &str) -> String {
    let normalized: String = value.nfkc().collect();
    let mut out = String::new();
    let mut pending = false;
    for c in normalized.trim().chars() {
        if c.is_whitespace() {
            pending = !out.is_empty();
        } else {
            if pending {
                out.push(' ');
                pending = false;
            }
            out.push(c);
        }
    }
    out.chars().flat_map(char::to_uppercase).collect()
}

fn strip_accents(s: &str) -> String {
    let decomposed: String = s.nfd().collect();
    decomposed.chars().filter(|c| !matches!(c, '\u{0300}'..='\u{036f}')).collect()
}

fn parse_iso(s: &str) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(s, "%Y-%m-%d").ok()
}
fn fmt_iso(d: NaiveDate) -> String {
    d.format("%Y-%m-%d").to_string()
}
fn diff_days(a: &str, b: &str) -> Option<i64> {
    Some((parse_iso(b)? - parse_iso(a)?).num_days())
}
fn each_day(start: &str, end: &str) -> Vec<String> {
    let (Some(a), Some(b)) = (parse_iso(start), parse_iso(end)) else { return vec![] };
    if b < a {
        return vec![];
    }
    (0..=(b - a).num_days()).filter_map(|o| a.checked_add_signed(chrono::Duration::days(o))).map(fmt_iso).collect()
}
fn iso_weekday(iso: &str) -> u32 {
    parse_iso(iso).map_or(1, |d| d.weekday().number_from_monday())
}
fn is_weekend(iso: &str) -> bool {
    matches!(iso_weekday(iso), 6 | 7)
}
fn month_start(year: i32, month: u32) -> String {
    format!("{year:04}-{month:02}-01")
}
fn days_in_month(year: i32, month: u32) -> usize {
    diff_days(
        &month_start(year, month),
        &month_start(if month == 12 { year + 1 } else { year }, if month == 12 { 1 } else { month + 1 }),
    )
    .unwrap_or(0) as usize
}

const MONTHS: &[(&str, u32)] = &[
    ("janvier", 1),
    ("janv", 1),
    ("january", 1),
    ("fevrier", 2),
    ("fevr", 2),
    ("february", 2),
    ("mars", 3),
    ("march", 3),
    ("avril", 4),
    ("avr", 4),
    ("april", 4),
    ("mai", 5),
    ("may", 5),
    ("juin", 6),
    ("june", 6),
    ("juillet", 7),
    ("juil", 7),
    ("july", 7),
    ("aout", 8),
    ("august", 8),
    ("septembre", 9),
    ("sept", 9),
    ("september", 9),
    ("octobre", 10),
    ("oct", 10),
    ("october", 10),
    ("novembre", 11),
    ("nov", 11),
    ("november", 11),
    ("decembre", 12),
    ("dec", 12),
    ("december", 12),
];
const MOIS_NOMS: &[&str] = &[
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

fn month_label(month: u32) -> &'static str {
    MOIS_NOMS.get((month as usize).saturating_sub(1)).copied().unwrap_or("")
}
fn format_jj_mm_aaaa(iso: &str) -> String {
    let p: Vec<&str> = iso.split('-').collect();
    if p.len() == 3 { format!("{}/{}/{}", p[2], p[1], p[0]) } else { iso.to_string() }
}

fn find_year(text: &str) -> Option<i32> {
    let mut i = 0;
    let b = text.as_bytes();
    while i + 4 <= b.len() {
        if b[i..i + 4].iter().all(|c| c.is_ascii_digit())
            && let Ok(y) = std::str::from_utf8(&b[i..i + 4]).unwrap_or("").parse::<i32>()
            && (1900..=2099).contains(&y)
            && (i == 0 || !b[i - 1].is_ascii_digit())
            && (i + 4 >= b.len() || !b[i + 4].is_ascii_digit())
        {
            return Some(y);
        }
        i += 1;
    }
    None
}

fn parse_month_from_cell(
    cell: Option<&ExcelCell>,
    sheet_name: &str,
    options_year: Option<i32>,
) -> Option<(u32, Option<i32>)> {
    let cell = cell?;
    if cell.formula() {
        return None;
    }
    if let Some(d) = &cell.date
        && is_valid_iso_date(d)
        && let Some(dt) = parse_iso(d)
    {
        return Some((dt.month(), Some(dt.year())));
    }
    let text = cell.text.trim();
    if text.is_empty() {
        return None;
    }
    let mut year = find_year(text);
    let lowered = strip_accents(&text.to_lowercase()).to_lowercase();
    let mut month = None;
    let mut word = String::new();
    for c in lowered.chars().chain(std::iter::once(' ')) {
        if c.is_alphabetic() {
            word.push(c);
        } else if !word.is_empty() {
            if let Some((_, m)) = MONTHS.iter().find(|(n, _)| *n == word) {
                month = Some(*m);
                break;
            }
            word.clear();
        }
    }
    let month = month?;
    if year.is_none() {
        year = options_year.or_else(|| {
            let b = sheet_name.as_bytes();
            let mut i = 0;
            while i + 4 <= b.len() {
                if b[i..i + 4].iter().all(|c| c.is_ascii_digit())
                    && let Ok(y) = std::str::from_utf8(&b[i..i + 4]).unwrap_or("").parse::<i32>()
                    && (2000..=2099).contains(&y)
                    && (i == 0 || !b[i - 1].is_ascii_digit())
                    && (i + 4 >= b.len() || !b[i + 4].is_ascii_digit())
                {
                    return Some(y);
                }
                i += 1;
            }
            None
        });
    }
    Some((month, year))
}

fn is_header_row(rows: &[Vec<ExcelCell>], idx: usize) -> bool {
    let Some(row) = rows.get(idx) else { return false };
    let Some(col_a) = row.first() else { return false };
    if col_a.formula() {
        return false;
    }
    let b = row.get(1).map_or("", |c| c.text.trim());
    let d = row.get(3).map_or("", |c| c.text.trim());
    b == "1" && d == "2"
}
fn get_cell(rows: &[Vec<ExcelCell>], r: usize, c: usize) -> ExcelCell {
    rows.get(r).and_then(|row| row.get(c)).cloned().unwrap_or_default()
}

pub fn read_planning_grid(sheet: &ExcelSheet, options_year: Option<i32>) -> Result<PlanningGrid, DomainError> {
    let mut issues = Vec::new();
    let mut months = Vec::new();
    let mut people_order: Vec<String> = Vec::new();
    let mut people_map: HashMap<String, GridPerson> = HashMap::new();
    let mut codes: BTreeMap<String, usize> = BTreeMap::new();
    let mut colors: HashMap<String, ColorCount> = HashMap::new();
    let mut year: Option<i32> = None;

    struct Block {
        header_row: usize,
        month: u32,
        year: Option<i32>,
        person_rows: Vec<usize>,
    }
    let mut blocks: Vec<Block> = Vec::new();
    let mut i = 0usize;
    while i < sheet.rows.len() {
        if is_header_row(&sheet.rows, i) {
            let header = get_cell(&sheet.rows, i, 0);
            if let Some((month, block_year)) = parse_month_from_cell(Some(&header), &sheet.name, options_year) {
                let mut block = Block { header_row: i, month, year: block_year, person_rows: vec![] };
                i += 1;
                while i < sheet.rows.len() && !is_header_row(&sheet.rows, i) {
                    block.person_rows.push(i);
                    i += 1;
                }
                blocks.push(block);
                continue;
            }
        }
        i += 1;
    }

    for block in &blocks {
        let effective_year = block.year.or(options_year);
        let Some(effective_year) = effective_year else {
            issues.push(GridIssue {
                row: block.header_row + 1,
                person: None,
                code: "year_missing".into(),
                message: format!("Année introuvable pour {} : indiquez l'année du planning.", month_label(block.month)),
            });
            continue;
        };
        let dim = days_in_month(effective_year, block.month);
        let mut layout_ok = true;
        for d in 1..=dim {
            let txt = get_cell(&sheet.rows, block.header_row, 1 + (d - 1) * 2).text.trim().to_string();
            if !txt.is_empty() && txt != d.to_string() {
                layout_ok = false;
                break;
            }
        }
        if !layout_ok {
            issues.push(GridIssue { row: block.header_row + 1, person: None, code: "layout_mismatch".into(), message: format!("Les jours de {} {} ne sont pas sur deux colonnes (matin et après-midi) : ce planning n'est pas au format attendu.", month_label(block.month), effective_year) });
            continue;
        }
        months.push(GridMonth {
            month: month_start(effective_year, block.month),
            header_row: block.header_row + 1,
            person_rows: block.person_rows.len(),
        });
        if year.is_none() {
            year = Some(effective_year);
        }

        for &row_idx in &block.person_rows {
            let col_a = get_cell(&sheet.rows, row_idx, 0);
            if col_a.formula() {
                issues.push(GridIssue {
                    row: row_idx + 1,
                    person: None,
                    code: "formula_name".into(),
                    message: format!("Ligne {} : le nom est une formule, ligne ignorée.", row_idx + 1),
                });
                continue;
            }
            if col_a.date.is_some() {
                continue;
            }
            let name_text = col_a.text.trim();
            if !name_text.chars().any(|c| c.is_alphabetic()) {
                continue;
            }
            let name: String = name_text.split_whitespace().collect::<Vec<_>>().join(" ");
            let key = normalize_person_name(&name);
            let person = people_map.entry(key.clone()).or_insert_with(|| {
                people_order.push(key.clone());
                GridPerson { key: key.clone(), name: name.clone(), rows: vec![], halves: vec![] }
            });
            if !person.rows.contains(&(row_idx + 1)) {
                person.rows.push(row_idx + 1);
            }
            for d in 1..=dim {
                let date = format!("{effective_year:04}-{:02}-{:02}", block.month, d);
                let morning = get_cell(&sheet.rows, row_idx, 1 + (d - 1) * 2);
                let afternoon = get_cell(&sheet.rows, row_idx, 2 + (d - 1) * 2);
                let halves = [
                    GridHalf {
                        date: date.clone(),
                        half: Half::Morning,
                        text: morning.text.trim().to_string(),
                        color: morning.color.clone(),
                        formula: morning.formula,
                        row: row_idx + 1,
                    },
                    GridHalf {
                        date: date.clone(),
                        half: Half::Afternoon,
                        text: afternoon.text.trim().to_string(),
                        color: afternoon.color.clone(),
                        formula: afternoon.formula,
                        row: row_idx + 1,
                    },
                ];
                person.halves.extend(halves.iter().cloned());
                for h in &halves {
                    if !h.text.is_empty() && !h.formula.unwrap_or(false) {
                        *codes.entry(normalize_code(&h.text)).or_insert(0) += 1;
                    }
                    if let Some(c) = &h.color {
                        let key = c.to_uppercase();
                        let entry = colors.entry(key.clone()).or_insert(ColorCount {
                            color: key.clone(),
                            count: 0,
                            empty_count: 0,
                            weekend_count: 0,
                        });
                        entry.count += 1;
                        if h.text.is_empty() {
                            entry.empty_count += 1;
                        }
                        if is_weekend(&h.date) {
                            entry.weekend_count += 1;
                        }
                    }
                }
            }
        }
    }

    let mut codes_vec: Vec<CodeCount> = codes.into_iter().map(|(code, count)| CodeCount { code, count }).collect();
    codes_vec.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.code.cmp(&b.code)));
    let mut colors_vec: Vec<ColorCount> = colors.into_values().collect();
    colors_vec.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.color.cmp(&b.color)));
    let people: Vec<GridPerson> = people_order
        .into_iter()
        .filter_map(|k| {
            people_map.get_mut(&k).map(|p| {
                p.rows.sort_unstable();
                std::mem::take(p)
            })
        })
        .collect();

    if months.is_empty() && !issues.iter().any(|issue| issue.code == "year_missing") {
        if let Some(layout) = issues.iter().find(|issue| issue.code == "layout_mismatch") {
            return Err(planning_err(layout.message.clone()));
        }
        return Err(planning_err(
            "Aucun bloc mensuel reconnu : la colonne A doit porter le mois (par exemple « Janvier 2026 » ou une date) et les colonnes B et D les jours 1 et 2.",
        ));
    }
    Ok(PlanningGrid { year, months, people, codes: codes_vec, colors: colors_vec, issues })
}

pub fn local_login_for(name: &str, taken: &HashSet<String>) -> String {
    let mut base: String =
        strip_accents(&name.to_lowercase()).chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '.' }).collect();
    while base.starts_with('.') {
        base.remove(0);
    }
    while base.ends_with('.') {
        base.pop();
    }
    base.truncate(48);
    while base.ends_with('.') {
        base.pop();
    }
    if base.is_empty() {
        base = "personne".into();
    }
    let mut candidate = format!("{base}@tempo.local");
    let mut suffix = 2usize;
    while taken.contains(&candidate.to_lowercase()) {
        candidate = format!("{base}.{suffix}@tempo.local");
        suffix += 1;
    }
    candidate
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum HalfState {
    Absent,
    Present,
    Uncertain,
    Unknown,
}
#[derive(Clone, Debug, PartialEq, Eq)]
struct HalfReading {
    state: HalfState,
    leave_type_id: Option<String>,
    marked: bool,
}

fn parts_for(first_date: &str, first_half: Half, last_date: &str, last_half: Half) -> (DayPart, DayPart) {
    if first_date == last_date {
        let p = if first_half == last_half {
            if first_half == Half::Morning { DayPart::Morning } else { DayPart::Afternoon }
        } else {
            DayPart::Full
        };
        (p, p)
    } else {
        (
            if first_half == Half::Afternoon { DayPart::Afternoon } else { DayPart::Full },
            if last_half == Half::Morning { DayPart::Morning } else { DayPart::Full },
        )
    }
}

fn occupied_halves(leave: &PlanningLeave, date: &str) -> Vec<usize> {
    if date < leave.start_date.as_str() || date > leave.end_date.as_str() {
        return vec![];
    }
    if leave.start_date == leave.end_date {
        if leave.start_part == DayPart::Morning {
            return vec![0];
        }
        if leave.start_part == DayPart::Afternoon {
            return vec![1];
        }
    }
    if date == leave.start_date && leave.start_part == DayPart::Afternoon {
        return vec![1];
    }
    if date == leave.end_date && leave.end_part == DayPart::Morning {
        return vec![0];
    }
    vec![0, 1]
}

pub type WorkedHalf<'a> = dyn Fn(&str, Option<&str>, &str, Half) -> bool + 'a;

pub fn plan_planning_import(
    grid: &PlanningGrid,
    mapping: &PlanningMapping,
    users: &[PlanningUser],
    leaves: &[PlanningLeave],
    taken_emails: &HashSet<String>,
    worked: &WorkedHalf<'_>,
) -> Result<PlanningPlan, DomainError> {
    if !is_valid_iso_date(&mapping.from)
        || !is_valid_iso_date(&mapping.to)
        || mapping.from > mapping.to
        || diff_days(&mapping.from, &mapping.to).is_none_or(|d| d > 366)
    {
        return Err(planning_err("Choisissez une période valide de 367 jours maximum."));
    }
    let excluded_set: HashSet<String> = mapping.excluded.iter().map(|k| normalize_person_name(k)).collect();
    let non_excluded = grid.people.iter().filter(|p| !excluded_set.contains(&p.key)).count();
    if non_excluded > 500 {
        return Err(planning_err("Ce planning compte plus de 500 personnes. Importez-le en plusieurs feuilles."));
    }

    let mut user_index: HashMap<String, HashSet<String>> = HashMap::new();
    for user in users {
        for value in [
            user.email.as_str(),
            &format!("{} {}", user.first_name, user.last_name),
            &format!("{} {}", user.last_name, user.first_name),
            user.first_name.as_str(),
            user.display_name.as_deref().unwrap_or(""),
        ] {
            let key = normalize_person_name(value);
            if !key.is_empty() {
                user_index.entry(key).or_default().insert(user.id.clone());
            }
        }
    }
    let mut taken: HashSet<String> =
        taken_emails.iter().chain(users.iter().map(|u| &u.email)).map(|e| e.to_lowercase()).collect();
    let absence_colors: HashSet<String> = mapping.absence_colors.iter().map(|c| c.to_uppercase()).collect();
    let mut leaves_by_user: HashMap<String, Vec<PlanningLeave>> = HashMap::new();
    for leave in leaves {
        leaves_by_user.entry(leave.user_id.clone()).or_default().push(leave.clone());
    }
    let period_dates = each_day(&mapping.from, &mapping.to);

    let mut person_plans: Vec<PlanningPersonPlan> = Vec::new();
    let mut all_requests: Vec<PlannedRequest> = Vec::new();
    let mut plan_issues: Vec<GridIssue> = Vec::new();
    let mut assigned_users: HashMap<String, String> = HashMap::new();

    let skipped = |person: &GridPerson, decision: PersonDecision| PlanningPersonPlan {
        key: person.key.clone(),
        name: person.name.clone(),
        rows: person.rows.clone(),
        decision,
        avatar_color: None,
        absent_halves: 0,
        already_in_tempo: 0,
        tempo_only: 0,
        non_worked_ignored: 0,
        uncertain: 0,
        requests: vec![],
    };

    for person in &grid.people {
        if excluded_set.contains(&person.key) {
            person_plans.push(skipped(person, PersonDecision::Excluded));
            continue;
        }
        let ids: Vec<String> = user_index.get(&person.key).map(|set| set.iter().cloned().collect()).unwrap_or_default();
        let mut decision;
        if ids.len() == 1 && assigned_users.contains_key(&ids[0]) {
            decision = PersonDecision::Ambiguous { candidates: 1 };
            plan_issues.push(GridIssue {
                row: person.rows.first().copied().unwrap_or(0),
                person: Some(person.name.clone()),
                code: "ambiguous".into(),
                message: format!(
                    "{} : ce compte est déjà associé à « {} » dans ce planning.",
                    person.name,
                    assigned_users.get(&ids[0]).map_or("", |s| s)
                ),
            });
        } else if ids.len() == 1 {
            decision = PersonDecision::Existing { user_id: ids[0].clone() };
            assigned_users.insert(ids[0].clone(), person.name.clone());
        } else if ids.len() > 1 {
            decision = PersonDecision::Ambiguous { candidates: ids.len() };
            plan_issues.push(GridIssue {
                row: person.rows.first().copied().unwrap_or(0),
                person: Some(person.name.clone()),
                code: "ambiguous".into(),
                message: format!(
                    "{} : plusieurs comptes portent ce nom. Renommez la ligne avec le nom complet ou l'adresse e-mail.",
                    person.name
                ),
            });
        } else if mapping.create_missing {
            let email = local_login_for(&person.name, &taken);
            taken.insert(email.clone());
            decision = PersonDecision::New { email };
        } else {
            decision = PersonDecision::Unknown;
            plan_issues.push(GridIssue {
                row: person.rows.first().copied().unwrap_or(0),
                person: Some(person.name.clone()),
                code: "unknown_person".into(),
                message: format!("{} : aucun compte Tempo ne porte ce nom.", person.name),
            });
        }
        let user_id = match &decision {
            PersonDecision::Existing { user_id } => Some(user_id.clone()),
            PersonDecision::New { .. } => None,
            _ => {
                person_plans.push(skipped(person, std::mem::replace(&mut decision, PersonDecision::Unknown)));
                continue;
            }
        };

        let mut cells_by_half: HashMap<String, Vec<GridHalf>> = HashMap::new();
        for cell in &person.halves {
            if cell.date < mapping.from || cell.date > mapping.to {
                continue;
            }
            cells_by_half.entry(format!("{}|{}", cell.date, cell.half.index())).or_default().push(cell.clone());
        }
        let mut formula_months: HashSet<String> = HashSet::new();
        let read_cell = |cell: &GridHalf| -> HalfReading {
            let text = cell.text.trim();
            if !text.is_empty() {
                let type_id = mapping.code_types.get(&normalize_code(text)).cloned().flatten();
                return HalfReading {
                    state: if type_id.is_some() { HalfState::Absent } else { HalfState::Present },
                    leave_type_id: type_id,
                    marked: true,
                };
            }
            if let Some(color) = &cell.color
                && absence_colors.contains(&color.to_uppercase())
            {
                return HalfReading {
                    state: HalfState::Absent,
                    leave_type_id: Some(mapping.default_leave_type_id.clone()),
                    marked: false,
                };
            }
            HalfReading { state: HalfState::Present, leave_type_id: None, marked: false }
        };
        let mut fills = HashSet::new();
        let mut reading =
            |date: &str, half: Half, is_worked: bool, formula_months: &mut HashSet<String>| -> HalfReading {
                let Some(cells) = cells_by_half.get(&format!("{date}|{}", half.index())).filter(|c| !c.is_empty())
                else {
                    return HalfReading { state: HalfState::Unknown, leave_type_id: None, marked: false };
                };
                if let Some(formula) = cells.iter().find(|c| c.formula.unwrap_or(false)) {
                    let month = &date[..7];
                    if formula_months.insert(month.to_string()) {
                        let month_num: u32 = date[5..7].parse().unwrap_or(0);
                        plan_issues.push(GridIssue {
                            row: formula.row,
                            person: Some(person.name.clone()),
                            code: "formula".into(),
                            message: format!(
                                "{}, {} {} : cellule calculée ignorée.",
                                person.name,
                                month_label(month_num),
                                &date[..4]
                            ),
                        });
                    }
                    return HalfReading { state: HalfState::Uncertain, leave_type_id: None, marked: false };
                }
                let readings: Vec<HalfReading> = cells.iter().map(read_cell).collect();
                if readings.iter().all(|r| r.state == readings[0].state && r.leave_type_id == readings[0].leave_type_id)
                {
                    let mut r = readings[0].clone();
                    r.marked = readings.iter().any(|x| x.marked);
                    // Déduire la couleur avant le rapprochement des absences déjà importées.
                    if is_worked && r.state == HalfState::Absent && !r.marked {
                        for color in cells.iter().filter_map(|cell| cell.color.as_deref()) {
                            let rgb = color.to_ascii_uppercase();
                            if rgb.len() == 6
                                && rgb.bytes().all(|c| c.is_ascii_hexdigit())
                                && !matches!(rgb.as_str(), "FFFFFF" | "D9D9D9" | "F0F0F0")
                            {
                                fills.insert(rgb);
                            }
                        }
                    }
                    return r;
                }
                plan_issues.push(GridIssue {
                    row: cells[0].row,
                    person: Some(person.name.clone()),
                    code: "contradiction".into(),
                    message: format!(
                        "{}, {} : lignes contradictoires, demi-journée ignorée.",
                        person.name,
                        format_jj_mm_aaaa(date)
                    ),
                });
                HalfReading { state: HalfState::Uncertain, leave_type_id: None, marked: false }
            };

        let mut occupied: HashSet<String> = HashSet::new();
        if let Some(uid) = &user_id
            && let Some(user_leaves) = leaves_by_user.get(uid)
        {
            for leave in user_leaves {
                let start =
                    if leave.start_date > mapping.from { leave.start_date.as_str() } else { mapping.from.as_str() };
                let end = if leave.end_date < mapping.to { leave.end_date.as_str() } else { mapping.to.as_str() };
                if start > end {
                    continue;
                }
                for date in each_day(start, end) {
                    for half in occupied_halves(leave, &date) {
                        occupied.insert(format!("{date}|{half}"));
                    }
                }
            }
        }

        let mut plan = skipped(person, std::mem::replace(&mut decision, PersonDecision::Unknown));
        struct Open {
            leave_type_id: String,
            first_date: String,
            first_half: Half,
            last_date: String,
            last_half: Half,
            halves: usize,
        }
        let mut open: Option<Open> = None;
        let close = |open: &mut Option<Open>, plan: &mut PlanningPersonPlan| {
            if let Some(o) = open.take() {
                let (start_part, end_part) = parts_for(&o.first_date, o.first_half, &o.last_date, o.last_half);
                plan.requests.push(PlannedRequest {
                    person_key: person.key.clone(),
                    leave_type_id: o.leave_type_id,
                    start_date: o.first_date,
                    end_date: o.last_date,
                    start_part,
                    end_part,
                    halves: o.halves,
                });
            }
        };

        for date in &period_dates {
            for half in [Half::Morning, Half::Afternoon] {
                let is_worked = worked(&person.key, user_id.as_deref(), date, half);
                let current = reading(date, half, is_worked, &mut formula_months);
                if current.state == HalfState::Absent {
                    plan.absent_halves += 1;
                }
                if current.state == HalfState::Uncertain {
                    plan.uncertain += 1;
                }
                if occupied.contains(&format!("{date}|{}", half.index())) {
                    if current.state == HalfState::Absent {
                        if is_worked {
                            plan.already_in_tempo += 1;
                        } else {
                            plan.non_worked_ignored += 1;
                        }
                    } else if current.state == HalfState::Present && is_worked {
                        plan.tempo_only += 1;
                    }
                    close(&mut open, &mut plan);
                    continue;
                }
                if matches!(current.state, HalfState::Unknown | HalfState::Uncertain) {
                    close(&mut open, &mut plan);
                    continue;
                }
                if !is_worked {
                    if current.state == HalfState::Absent {
                        plan.non_worked_ignored += 1;
                    } else if current.marked {
                        close(&mut open, &mut plan);
                    }
                    continue;
                }
                if current.state == HalfState::Present {
                    close(&mut open, &mut plan);
                    continue;
                }
                let Some(leave_type_id) = current.leave_type_id.clone() else { continue };
                if let Some(o) = &mut open
                    && o.leave_type_id == leave_type_id
                {
                    o.last_date = date.clone();
                    o.last_half = half;
                    o.halves += 1;
                    continue;
                }
                close(&mut open, &mut plan);
                open = Some(Open {
                    leave_type_id,
                    first_date: date.clone(),
                    first_half: half,
                    last_date: date.clone(),
                    last_half: half,
                    halves: 1,
                });
            }
        }
        close(&mut open, &mut plan);

        if fills.len() == 1 {
            plan.avatar_color = fills.into_iter().next().map(|rgb| format!("#{rgb}"));
        } else if fills.len() > 1 {
            plan_issues.push(GridIssue {
                row: person.rows.first().copied().unwrap_or(0),
                person: Some(person.name.clone()),
                code: "ambiguous_color".into(),
                message: format!(
                    "{} · Plusieurs couleurs d’absence détectées. Aucune couleur de profil ne sera reprise.",
                    person.name
                ),
            });
        }
        if all_requests.len() + plan.requests.len() > 10_000 {
            return Err(planning_err("Ce planning produirait plus de 10 000 absences. Réduisez la période."));
        }
        all_requests.extend(plan.requests.clone());
        person_plans.push(plan);
    }

    let count_decision = |kind: &str| {
        person_plans
            .iter()
            .filter(|p| match &p.decision {
                PersonDecision::Existing { .. } => kind == "existing",
                PersonDecision::New { .. } => kind == "new",
                PersonDecision::Ambiguous { .. } => kind == "ambiguous",
                PersonDecision::Unknown => kind == "unknown",
                PersonDecision::Excluded => kind == "excluded",
            })
            .count()
    };
    let sum = |f: fn(&PlanningPersonPlan) -> usize| person_plans.iter().map(f).sum::<usize>();
    let totals = PlanningTotals {
        people: non_excluded,
        existing: count_decision("existing"),
        created: count_decision("new"),
        skipped: count_decision("ambiguous") + count_decision("unknown") + count_decision("excluded"),
        requests: all_requests.len(),
        halves: all_requests.iter().map(|r| r.halves).sum(),
        already_in_tempo: sum(|p| p.already_in_tempo),
        tempo_only: sum(|p| p.tempo_only),
        non_worked_ignored: sum(|p| p.non_worked_ignored),
        uncertain: sum(|p| p.uncertain),
    };
    let mut all_issues: Vec<GridIssue> = grid.issues.iter().cloned().chain(plan_issues).collect();
    let issue_count = all_issues.len();
    all_issues.truncate(2000);
    Ok(PlanningPlan { people: person_plans, requests: all_requests, totals, issues: all_issues, issue_count })
}

pub fn plan_fingerprint_input(plan: &PlanningPlan) -> String {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct FpPerson<'a> {
        key: &'a str,
        decision: &'a PersonDecision,
        requests: Vec<FpRequest<'a>>,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct FpRequest<'a> {
        person_key: &'a str,
        leave_type_id: &'a str,
        start_date: &'a str,
        end_date: &'a str,
        start_part: &'a DayPart,
        end_part: &'a DayPart,
        halves: usize,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct FpTotals {
        people: usize,
        existing: usize,
        created: usize,
        skipped: usize,
        requests: usize,
        halves: usize,
        already_in_tempo: usize,
        tempo_only: usize,
        non_worked_ignored: usize,
        uncertain: usize,
    }
    #[derive(Serialize)]
    struct Fp<'a> {
        people: Vec<FpPerson<'a>>,
        totals: FpTotals,
    }
    let fp = Fp {
        people: plan
            .people
            .iter()
            .map(|p| FpPerson {
                key: &p.key,
                decision: &p.decision,
                requests: p
                    .requests
                    .iter()
                    .map(|r| FpRequest {
                        person_key: &r.person_key,
                        leave_type_id: &r.leave_type_id,
                        start_date: &r.start_date,
                        end_date: &r.end_date,
                        start_part: &r.start_part,
                        end_part: &r.end_part,
                        halves: r.halves,
                    })
                    .collect(),
            })
            .collect(),
        totals: FpTotals {
            people: plan.totals.people,
            existing: plan.totals.existing,
            created: plan.totals.created,
            skipped: plan.totals.skipped,
            requests: plan.totals.requests,
            halves: plan.totals.halves,
            already_in_tempo: plan.totals.already_in_tempo,
            tempo_only: plan.totals.tempo_only,
            non_worked_ignored: plan.totals.non_worked_ignored,
            uncertain: plan.totals.uncertain,
        },
    };
    serde_json::to_string(&fp).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn cell(text: &str) -> ExcelCell {
        ExcelCell::cell(text)
    }
    fn cell_c(text: &str, color: Option<&str>, formula: bool) -> ExcelCell {
        ExcelCell {
            text: text.into(),
            color: color.map(|c| c.into()),
            formula: if formula { Some(true) } else { None },
            ..Default::default()
        }
    }
    fn sheet(name: &str, rows: Vec<Vec<ExcelCell>>) -> ExcelSheet {
        ExcelSheet { name: name.into(), rows, conditional_formatting_ignored: None }
    }
    fn mapping(from: &str, to: &str) -> PlanningMapping {
        let mut code_types = BTreeMap::new();
        code_types.insert("CP".into(), Some("type-cp".into()));
        code_types.insert("MAL".into(), Some("type-mal".into()));
        code_types.insert("RTT".into(), Some("type-rtt".into()));
        PlanningMapping {
            from: from.into(),
            to: to.into(),
            absence_colors: vec!["FF0000".into(), "00FF00".into(), "0000FF".into()],
            code_types,
            default_leave_type_id: "type-default".into(),
            create_missing: false,
            excluded: vec![],
        }
    }
    fn worked_weekday(_key: &str, _uid: Option<&str>, date: &str, _half: Half) -> bool {
        !(6..=7).contains(&iso_weekday(date))
    }
    fn alice() -> PlanningUser {
        PlanningUser {
            id: "u-alice".into(),
            email: "alice@example.com".into(),
            first_name: "Alice".into(),
            last_name: "Martin".into(),
            display_name: None,
        }
    }
    fn grid_one() -> PlanningGrid {
        read_planning_grid(
            &sheet(
                "Planning",
                vec![
                    vec![cell("Janvier 2030"), cell("1"), cell(""), cell("2"), cell(""), cell("3")],
                    vec![cell("Alice"), cell("CP"), cell(""), cell(""), cell(""), cell("")],
                ],
            ),
            None,
        )
        .unwrap()
    }
    #[test]
    fn normalization() {
        assert_eq!(normalize_person_name("  Alice   MARTIN  "), "alice martin");
        assert_eq!(normalize_person_name("Chloé"), "chloé");
        assert_eq!(normalize_person_name("Ⅷ"), "viii");
        assert_eq!(normalize_code("  cp  "), "CP");
        assert_eq!(normalize_code("été"), "ÉTÉ");
    }
    #[test]
    fn read_headers() {
        let g = read_planning_grid(
            &sheet(
                "Planning",
                vec![
                    vec![
                        ExcelCell { date: Some("2030-01-01".into()), ..cell("2030-01-01") },
                        cell("1"),
                        cell(""),
                        cell("2"),
                        cell(""),
                        cell("3"),
                    ],
                    vec![cell("Alice"), cell(""), cell(""), cell(""), cell(""), cell("")],
                ],
            ),
            None,
        )
        .unwrap();
        assert_eq!((g.months[0].month.as_str(), g.year), ("2030-01-01", Some(2030)));
        let g = read_planning_grid(
            &sheet(
                "2030",
                vec![
                    vec![cell("février"), cell("1"), cell(""), cell("2"), cell(""), cell("3")],
                    vec![cell("Alice"), cell(""), cell(""), cell(""), cell(""), cell("")],
                ],
            ),
            None,
        )
        .unwrap();
        assert_eq!(g.months[0].month, "2030-02-01");
        let g = read_planning_grid(
            &sheet(
                "Planning",
                vec![
                    vec![cell("janvier"), cell("1"), cell(""), cell("2"), cell(""), cell("3")],
                    vec![cell("Alice"), cell(""), cell(""), cell(""), cell(""), cell("")],
                ],
            ),
            None,
        )
        .unwrap();
        assert!(g.months.is_empty() && g.issues.iter().any(|i| i.code == "year_missing"));
        let g = read_planning_grid(
            &sheet(
                "Planning",
                vec![
                    vec![cell("janvier"), cell("1"), cell(""), cell("2"), cell(""), cell("3")],
                    vec![cell("Alice"), cell(""), cell(""), cell(""), cell(""), cell("")],
                ],
            ),
            Some(2030),
        )
        .unwrap();
        assert_eq!(g.months[0].month, "2030-01-01");
    }
    #[test]
    fn read_layout_and_codes_colors() {
        assert!(
            read_planning_grid(
                &sheet(
                    "Planning",
                    vec![
                        vec![cell("Janvier 2030"), cell("1"), cell(""), cell("2"), cell(""), cell("X"), cell("")],
                        vec![cell("Alice"), cell(""), cell(""), cell(""), cell(""), cell(""), cell("")]
                    ]
                ),
                None
            )
            .is_err()
        );
        let g = read_planning_grid(
            &sheet(
                "Planning",
                vec![
                    vec![cell("Janvier 2030"), cell("1"), cell(""), cell("2"), cell(""), cell("X"), cell("")],
                    vec![cell("Alice"), cell(""), cell(""), cell(""), cell(""), cell(""), cell("")],
                    vec![cell("Février 2030"), cell("1"), cell(""), cell("2"), cell(""), cell("3"), cell("")],
                    vec![cell("Alice"), cell(""), cell(""), cell(""), cell(""), cell(""), cell("")],
                ],
            ),
            None,
        )
        .unwrap();
        assert!(
            g.issues.iter().any(|i| i.code == "layout_mismatch")
                && g.months.len() == 1
                && g.months[0].month == "2030-02-01"
        );
        let g = read_planning_grid(
            &sheet(
                "Planning",
                vec![
                    vec![cell("Janvier 2030"), cell("1"), cell(""), cell("2"), cell(""), cell("3")],
                    vec![cell("Alice"), cell_c("CP", Some("FF0000"), false), cell(""), cell("MAL"), cell(""), cell("")],
                ],
            ),
            None,
        )
        .unwrap();
        assert_eq!(g.codes.len(), 2);
        assert_eq!(g.colors[0].color, "FF0000");
    }
    #[test]
    fn read_formula_name_and_weekend() {
        let g = read_planning_grid(
            &sheet(
                "Planning",
                vec![
                    vec![cell("Janvier 2030"), cell("1"), cell(""), cell("2"), cell(""), cell("3")],
                    vec![cell_c("[Formule]", None, true), cell(""), cell(""), cell(""), cell(""), cell("")],
                    vec![cell("Alice"), cell(""), cell(""), cell(""), cell(""), cell("")],
                ],
            ),
            None,
        )
        .unwrap();
        assert!(g.issues.iter().any(|i| i.code == "formula_name") && g.people.len() == 1);
        let mut row = vec![cell("Alice")];
        for _ in 0..8 {
            row.push(cell(""));
        }
        row.extend(vec![
            cell_c("", Some("FF0000"), false),
            cell_c("", Some("FF0000"), false),
            cell_c("", Some("FF0000"), false),
            cell_c("", Some("FF0000"), false),
        ]);
        let g = read_planning_grid(
            &sheet(
                "Planning",
                vec![
                    vec![
                        cell("Janvier 2030"),
                        cell("1"),
                        cell(""),
                        cell("2"),
                        cell(""),
                        cell("3"),
                        cell(""),
                        cell("4"),
                        cell(""),
                        cell("5"),
                        cell(""),
                        cell("6"),
                        cell(""),
                        cell("7"),
                    ],
                    row,
                ],
            ),
            None,
        )
        .unwrap();
        assert_eq!(g.colors[0].weekend_count, 4);
    }
    #[test]
    fn login_for() {
        let empty = HashSet::new();
        assert_eq!(local_login_for("Chloé", &empty), "chloe@tempo.local");
        assert_eq!(local_login_for("Chloé", &HashSet::from(["chloe@tempo.local".to_string()])), "chloe.2@tempo.local");
        assert_eq!(local_login_for("!!!", &empty), "personne@tempo.local");
        assert!(local_login_for(&"a".repeat(60), &empty).split('@').next().unwrap().len() <= 48);
    }
    #[test]
    fn only_unique_worked_blank_fills_determine_the_profile_color() {
        let mut g = grid_one();
        let m = mapping("2030-01-01", "2030-01-03");
        let preview = |g: &PlanningGrid| {
            plan_planning_import(g, &m, &[alice()], &[], &HashSet::new(), &|_, _, d, _| d != "2030-01-03").unwrap()
        };
        let cells = &mut g.people[0].halves;
        cells[0].color = Some("00FF00".into()); // code CP
        cells[1].color = Some("ff0000".into());
        cells[2].color = Some("0000FF".into());
        cells[2].formula = Some(true);
        cells[3].color = Some("AABBCC".into()); // non sélectionnée
        cells[4].color = Some("00FF00".into()); // repos
        assert_eq!(preview(&g).people[0].avatar_color.as_deref(), Some("#FF0000"));
        g.people[0].halves[3].color = Some("0000FF".into());
        let plan = preview(&g);
        assert!(plan.people[0].avatar_color.is_none());
        assert!(plan.issues.iter().any(|i| i.code == "ambiguous_color"));
        assert_eq!(plan.people[0].absent_halves, 4);
    }

    #[test]
    fn plan_identification() {
        let plan = plan_planning_import(
            &grid_one(),
            &mapping("2030-01-01", "2030-01-03"),
            &[alice()],
            &[],
            &HashSet::new(),
            &worked_weekday,
        )
        .unwrap();
        assert_eq!(plan.people[0].decision, PersonDecision::Existing { user_id: "u-alice".into() });
        let mut m = mapping("2030-01-01", "2030-01-03");
        m.create_missing = true;
        let g = read_planning_grid(
            &sheet(
                "Planning",
                vec![
                    vec![cell("Janvier 2030"), cell("1"), cell(""), cell("2"), cell(""), cell("3")],
                    vec![cell("Inconnu"), cell("CP"), cell(""), cell(""), cell(""), cell("")],
                ],
            ),
            None,
        )
        .unwrap();
        let plan = plan_planning_import(&g, &m, &[], &[], &HashSet::new(), &worked_weekday).unwrap();
        assert!(matches!(plan.people[0].decision, PersonDecision::New { .. }));
        let mut m = mapping("2030-01-01", "2030-01-03");
        m.excluded = vec!["alice".into()];
        let plan = plan_planning_import(&grid_one(), &m, &[alice()], &[], &HashSet::new(), &worked_weekday).unwrap();
        assert_eq!(plan.people[0].decision, PersonDecision::Excluded);
        assert!(
            plan_planning_import(
                &grid_one(),
                &mapping("2030-01-01", "2031-01-03"),
                &[alice()],
                &[],
                &HashSet::new(),
                &worked_weekday
            )
            .is_err()
        );
    }
    #[test]
    fn plan_grouping_and_existing() {
        let rows: Vec<ExcelCell> = std::iter::once(cell("Alice"))
            .chain(std::iter::repeat_with(|| cell("")).take(12))
            .chain(std::iter::repeat_with(|| cell("CP")).take(10))
            .collect();
        let g = read_planning_grid(
            &sheet(
                "Planning",
                vec![
                    vec![
                        cell("Janvier 2030"),
                        cell("1"),
                        cell(""),
                        cell("2"),
                        cell(""),
                        cell("3"),
                        cell(""),
                        cell("4"),
                        cell(""),
                        cell("5"),
                        cell(""),
                        cell("6"),
                        cell(""),
                        cell("7"),
                        cell(""),
                        cell("8"),
                        cell(""),
                        cell("9"),
                        cell(""),
                        cell("10"),
                        cell(""),
                        cell("11"),
                        cell(""),
                    ],
                    rows,
                ],
            ),
            None,
        )
        .unwrap();
        let plan = plan_planning_import(
            &g,
            &mapping("2030-01-07", "2030-01-11"),
            &[alice()],
            &[],
            &HashSet::new(),
            &worked_weekday,
        )
        .unwrap();
        assert_eq!(
            (plan.requests.len(), plan.requests[0].start_part, plan.requests[0].end_part, plan.requests[0].halves),
            (1, DayPart::Full, DayPart::Full, 10)
        );
        let leave = PlanningLeave {
            user_id: "u-alice".into(),
            start_date: "2030-01-01".into(),
            end_date: "2030-01-01".into(),
            start_part: DayPart::Full,
            end_part: DayPart::Full,
        };
        let plan = plan_planning_import(
            &grid_one(),
            &mapping("2030-01-01", "2030-01-02"),
            &[alice()],
            &[leave],
            &HashSet::new(),
            &worked_weekday,
        )
        .unwrap();
        assert_eq!(plan.people[0].already_in_tempo, 1);
        assert_eq!(
            plan_fingerprint_input(&plan),
            plan_fingerprint_input(
                &plan_planning_import(
                    &grid_one(),
                    &mapping("2030-01-01", "2030-01-02"),
                    &[alice()],
                    &[PlanningLeave {
                        user_id: "u-alice".into(),
                        start_date: "2030-01-01".into(),
                        end_date: "2030-01-01".into(),
                        start_part: DayPart::Full,
                        end_part: DayPart::Full
                    }],
                    &HashSet::new(),
                    &worked_weekday
                )
                .unwrap()
            )
        );
    }
    #[test]
    fn plan_formula_contradiction_and_tempo_only() {
        let g = read_planning_grid(
            &sheet(
                "Planning",
                vec![
                    vec![cell("Janvier 2030"), cell("1"), cell(""), cell("2"), cell(""), cell("3")],
                    vec![cell("Alice"), cell_c("[F]", None, true), cell(""), cell(""), cell(""), cell("")],
                ],
            ),
            None,
        )
        .unwrap();
        let plan = plan_planning_import(
            &g,
            &mapping("2030-01-01", "2030-01-02"),
            &[alice()],
            &[],
            &HashSet::new(),
            &worked_weekday,
        )
        .unwrap();
        assert_eq!(plan.people[0].uncertain, 1);
        assert!(plan.issues.iter().any(|i| i.code == "formula"));
        let leave = PlanningLeave {
            user_id: "u-alice".into(),
            start_date: "2030-01-01".into(),
            end_date: "2030-01-01".into(),
            start_part: DayPart::Full,
            end_part: DayPart::Full,
        };
        let plan = plan_planning_import(
            &grid_one(),
            &mapping("2030-01-01", "2030-01-02"),
            &[alice()],
            &[leave],
            &HashSet::new(),
            &worked_weekday,
        )
        .unwrap();
        assert_eq!(plan.people[0].already_in_tempo, 1);
    }
}
