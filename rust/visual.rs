use crate::DomainError;
use chrono::{Datelike, Timelike};
use chrono_tz::Tz;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use unicode_normalization::UnicodeNormalization;

pub const MAX_VISUAL_EXPORT_MEMBERS: usize = 500;
pub const MAX_VISUAL_EXPORT_SEARCH_LENGTH: usize = 120;
pub const MAX_VISUAL_EXPORT_PAGES: usize = 150;
pub const VISUAL_EXPORT_PENDING_LABEL: &str = "NV : en attente de pré-validation";
pub const VISUAL_EXPORT_LAYOUTS: [VisualExportLayoutInfo; 3] = [
    VisualExportLayoutInfo { id: VisualExportLayout::Detailed, label: "Détaillée (14 jours par page)" },
    VisualExportLayoutInfo { id: VisualExportLayout::Month, label: "Un mois par page (A4 paysage)" },
    VisualExportLayoutInfo { id: VisualExportLayout::Period, label: "Toute la période sur une page (A3 paysage)" },
];
pub const MAX_DAYS_PER_PAGE: usize = 14;
pub const MAX_PERIOD_LAYOUT_DAYS: usize = 186;
pub const PNG_MAX_AXIS: f64 = 8192.0;
pub const PNG_MAX_PIXELS: f64 = 32_000_000.0;
pub const PNG_SCALES: [f64; 3] = [2.0, 1.5, 1.0];
pub const PDF_RENDER_SCALE: f64 = 2.5;
pub const PNG_MIN_WIDTH: f64 = 680.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VisualExportFormat {
    Pdf,
    Png,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VisualExportLayout {
    Detailed,
    Month,
    Period,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VisualExportScopeKind {
    All,
    Team,
    #[serde(rename = "self")]
    Self_,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DayLabelMode {
    Full,
    Short,
    Compact,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum PaperKind {
    A4,
    A3,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CellKind {
    Present,
    Absent,
    Pending,
    NonWorking,
    Holiday,
    Outside,
    Unknown,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportIssueCode {
    Empty,
    TooManyPages,
    PeriodTooLong,
    PngTooLarge,
    TooDense,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportPresetId {
    Displayed,
    Month,
    Quarter,
    Half,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualExportLayoutInfo {
    pub id: VisualExportLayout,
    pub label: &'static str,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualExportParams {
    pub start: String,
    pub end: String,
    pub team_id: Option<String>,
    pub include_pending: bool,
    pub format: VisualExportFormat,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_only: Option<bool>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualExportQueryInput {
    pub start: String,
    pub end: String,
    pub team: Option<String>,
    pub include_pending: bool,
    pub search: String,
    pub pending_only: bool,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualExportLeaveType {
    pub code: String,
    pub label: String,
    pub color: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualExportDay {
    pub date: String,
    pub morning: String,
    pub afternoon: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualExportMember {
    pub id: String,
    pub name: String,
    pub group_id: String,
    pub group_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temporary_contract: Option<bool>,
    pub days: Vec<VisualExportDay>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualExportDateRange {
    pub start: String,
    pub end: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualExportFilters {
    pub search: String,
    pub pending_only: bool,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualExportMeta {
    pub scope_label: String,
    pub scope_kind: VisualExportScopeKind,
    pub date_range: VisualExportDateRange,
    pub generated_at: String,
    pub time_zone: String,
    pub state_label: String,
    pub format: VisualExportFormat,
    pub include_pending: bool,
    pub provisional: bool,
    pub filters: VisualExportFilters,
    pub member_count: usize,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualExportGroup {
    pub id: String,
    pub name: String,
    pub members: Vec<VisualExportMember>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualExportSnapshot {
    pub meta: VisualExportMeta,
    pub leave_types: Vec<VisualExportLeaveType>,
    pub groups: Vec<VisualExportGroup>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualExportDownload {
    pub params: VisualExportParams,
    pub layout: Option<VisualExportLayout>,
    pub page_count: usize,
    pub member_count: usize,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CellDisplay {
    pub kind: CellKind,
    pub code: String,
    pub pending: bool,
    pub type_code: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRow {
    pub member_id: String,
    pub name: String,
    pub group_id: String,
    pub group_name: String,
    pub temporary_contract: bool,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperSpec {
    pub width: f64,
    pub height: f64,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameSpec {
    pub margin: f64,
    pub title_height: f64,
    pub footer_height: f64,
    pub legend_gap: f64,
    pub legend_line_height: f64,
    pub legend_font_size: f64,
    pub legend_swatch: f64,
    pub legend_item_gap: f64,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportGeometry {
    pub format: VisualExportFormat,
    pub layout: Option<VisualExportLayout>,
    pub paper: Option<PaperKind>,
    pub width: f64,
    pub height: f64,
    pub margin: f64,
    pub name_col: f64,
    pub day_col: f64,
    pub row_height: f64,
    pub group_header_height: f64,
    pub day_header_height: f64,
    pub day_label: DayLabelMode,
    pub title_height: f64,
    pub footer_height: f64,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportPage {
    pub index: usize,
    pub total: usize,
    pub days: Vec<String>,
    pub items: Vec<PageItem>,
    pub member_count: usize,
    pub height: f64,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportIssue {
    pub code: ExportIssueCode,
    pub message: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegendItemLayout {
    pub entry: LegendEntry,
    pub text: String,
    pub x: f64,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegendLayout {
    pub lines: Vec<Vec<LegendItemLayout>>,
    pub holiday_line: bool,
    pub height: f64,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PngInfo {
    pub width: f64,
    pub height: f64,
    pub scale: Option<f64>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportPlan {
    pub format: VisualExportFormat,
    pub layout: Option<VisualExportLayout>,
    pub geometry: ExportGeometry,
    pub days: Vec<String>,
    pub rows: Vec<ExportRow>,
    pub pages: Vec<ExportPage>,
    pub page_count: usize,
    pub legend: LegendLayout,
    pub holidays: BTreeMap<String, String>,
    pub row_capacity: f64,
    pub png: Option<PngInfo>,
    pub issue: Option<ExportIssue>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportPreset {
    pub id: ExportPresetId,
    pub label: &'static str,
    pub start: String,
    pub end: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanOptions {
    pub format: VisualExportFormat,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layout: Option<VisualExportLayout>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilenameInput {
    pub scope_kind: VisualExportScopeKind,
    pub scope_label: String,
    pub start: String,
    pub end: String,
    pub format: VisualExportFormat,
    pub filtered: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", untagged)]
pub enum PageItem {
    Group { group_id: String, name: String, continued: bool },
    Member { row: usize },
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", untagged)]
pub enum LegendSwatch {
    Halves,
    Present,
    Type { code: String, color: Option<String> },
    Private,
    Pending,
    Holiday,
    Weekend,
    NonWorking,
    Outside,
    Temporary,
    Unknown,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegendEntry {
    pub swatch: LegendSwatch,
    pub text: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", untagged)]
pub enum VisualExportQueryResult {
    Ok { params: VisualExportParams },
    Err { code: &'static str, message: String },
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", untagged)]
pub enum VisualExportDownloadResult {
    Ok { value: VisualExportDownload },
    Err { message: String },
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExcelColorReference {
    pub argb: Option<String>,
    pub theme: Option<i64>,
    pub indexed: Option<i64>,
    pub tint: Option<f64>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelColorContext {
    pub theme: Option<Vec<String>>,
    pub custom_indexed_palette: bool,
}

pub fn paper() -> BTreeMap<PaperKind, PaperSpec> {
    BTreeMap::from([
        (PaperKind::A4, PaperSpec { width: 841.89, height: 595.28 }),
        (PaperKind::A3, PaperSpec { width: 1190.55, height: 841.89 }),
    ])
}
pub fn frame() -> FrameSpec {
    FrameSpec {
        margin: 22.0,
        title_height: 40.0,
        footer_height: 16.0,
        legend_gap: 8.0,
        legend_line_height: 12.0,
        legend_font_size: 7.5,
        legend_swatch: 9.0,
        legend_item_gap: 14.0,
    }
}
pub fn default_indexed_colors() -> Vec<&'static str> {
    vec![
        "000000", "FFFFFF", "FF0000", "00FF00", "0000FF", "FFFF00", "FF00FF", "00FFFF", "000000", "FFFFFF", "FF0000",
        "00FF00", "0000FF", "FFFF00", "FF00FF", "00FFFF", "800000", "008000", "000080", "808000", "800080", "008080",
        "C0C0C0", "808080", "9999FF", "993366", "FFFFCC", "CCFFFF", "660066", "FF8080", "0066CC", "CCCCFF", "000080",
        "FF00FF", "FFFF00", "00FFFF", "800080", "800000", "008080", "0000FF", "00CCFF", "CCFFFF", "CCFFCC", "FFFF99",
        "99CCFF", "FF99CC", "CC99FF", "FFCC99", "3366FF", "33CCCC", "99CC00", "FFCC00", "FF9900", "FF6600", "666699",
        "969696", "003366", "339966", "003300", "333300", "993300", "993366", "333399", "333333", "000000", "FFFFFF",
    ]
}

use crate::calendar::{add_days, diff_days, each_day, is_valid_iso_date, iso_weekday};
fn strip_accents(s: &str) -> String {
    s.nfd().filter(|c| !('\u{0300}'..='\u{036f}').contains(c)).collect()
}
fn fold_name(value: &str) -> String {
    strip_accents(value).to_lowercase()
}

pub fn is_visual_export_layout(value: &str) -> bool {
    matches!(value, "detailed" | "month" | "period")
}
pub fn valid_visual_export_period(start: &str, end: &str) -> bool {
    is_valid_iso_date(start)
        && is_valid_iso_date(end)
        && end >= start
        && diff_days(start, end).map(|d| d < 366).unwrap_or(false)
}
pub fn normalize_visual_export_search(raw: Option<&str>) -> String {
    let s = raw.unwrap_or("");
    let truncated: String = s.chars().take(MAX_VISUAL_EXPORT_SEARCH_LENGTH).collect();
    truncated.trim().to_string()
}
pub fn matches_calendar_search(name: &str, search: &str) -> bool {
    search.is_empty() || fold_name(name).contains(&fold_name(search))
}
pub fn resolve_visual_export_team(team_id: Option<&str>, filters_team: Option<Option<&str>>) -> Option<String> {
    match filters_team {
        Some(v) => v.map(|s| s.to_string()).filter(|s| !s.is_empty()),
        None => team_id.map(|s| s.to_string()).filter(|s| !s.is_empty()),
    }
}
pub fn build_visual_export_query(input: &VisualExportQueryInput) -> Vec<(String, String)> {
    let mut out = vec![
        ("debut".to_string(), input.start.clone()),
        ("fin".to_string(), input.end.clone()),
        ("includePending".to_string(), if input.include_pending { "1".to_string() } else { "0".to_string() }),
    ];
    if let Some(team) = &input.team
        && !team.is_empty()
    {
        out.push(("equipe".to_string(), team.clone()));
    }
    let search = normalize_visual_export_search(Some(&input.search));
    if !search.is_empty() {
        out.push(("recherche".to_string(), search));
    }
    if input.pending_only {
        out.push(("filtre_nv".to_string(), "1".to_string()));
    }
    out
}
pub fn parse_visual_export_query(pairs: &[(String, String)]) -> VisualExportQueryResult {
    let get = |k: &str| pairs.iter().find(|(key, _)| key == k).map(|(_, v)| v.as_str());
    let (Some(start), Some(end)) = (get("debut").filter(|s| !s.is_empty()), get("fin").filter(|s| !s.is_empty()))
    else {
        return VisualExportQueryResult::Err {
            code: "missing_params",
            message: "Les paramètres debut et fin sont requis.".to_string(),
        };
    };
    let format = get("format").unwrap_or("pdf");
    let format = match format {
        "pdf" => VisualExportFormat::Pdf,
        "png" => VisualExportFormat::Png,
        _ => {
            return VisualExportQueryResult::Err {
                code: "invalid_format",
                message: "Le format doit être pdf ou png.".to_string(),
            };
        }
    };
    VisualExportQueryResult::Ok {
        params: VisualExportParams {
            start: start.to_string(),
            end: end.to_string(),
            team_id: get("equipe").filter(|s| !s.is_empty()).map(|s| s.to_string()),
            include_pending: get("includePending") != Some("0"),
            format,
            search: Some(normalize_visual_export_search(get("recherche"))),
            pending_only: Some(get("filtre_nv") == Some("1")),
        },
    }
}
pub fn format_visual_export_state(instant_ms: i64, time_zone: &str) -> String {
    let tz: Tz = time_zone.parse().unwrap_or(chrono_tz::Europe::Paris);
    let dt = chrono::DateTime::from_timestamp_millis(instant_ms)
        .unwrap_or_else(|| chrono::DateTime::from_timestamp_millis(0).unwrap());
    let local = dt.with_timezone(&tz);
    format!(
        "État au {:02}/{:02}/{} à {} h {:02}",
        local.day(),
        local.month(),
        local.year(),
        local.format("%H").to_string().parse::<u32>().unwrap_or(0),
        local.minute()
    )
}
pub fn is_pending_cell(value: &str) -> bool {
    value.starts_with("pending:")
}
pub fn cell_leave_type_code(value: &str) -> Option<String> {
    let token = if is_pending_cell(value) { &value["pending:".len()..] } else { value };
    token.strip_prefix("type:").map(|s| s.to_string())
}
pub fn snapshot_has_pending(groups: &[VisualExportGroup]) -> bool {
    groups
        .iter()
        .flat_map(|g| &g.members)
        .flat_map(|m| &m.days)
        .any(|d| is_pending_cell(&d.morning) || is_pending_cell(&d.afternoon))
}
fn slugify(value: &str) -> String {
    let folded = strip_accents(value).to_lowercase();
    let mut out = String::new();
    for ch in folded.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    let truncated: String = out.chars().take(40).collect();
    truncated.trim_end_matches('-').to_string()
}
pub fn visual_export_filename(input: &FilenameInput) -> String {
    let scope = match input.scope_kind {
        VisualExportScopeKind::All => "toutes-les-equipes".to_string(),
        VisualExportScopeKind::Self_ => "mon-calendrier".to_string(),
        VisualExportScopeKind::Team => format!(
            "equipe-{}",
            if slugify(&input.scope_label).is_empty() { "sans-nom".to_string() } else { slugify(&input.scope_label) }
        ),
    };
    let period = if input.start == input.end { input.start.clone() } else { format!("{}_{}", input.start, input.end) };
    format!(
        "tempo-calendrier_{scope}_{period}{}.{ }",
        if input.filtered { "_filtre" } else { "" },
        match input.format {
            VisualExportFormat::Pdf => "pdf",
            VisualExportFormat::Png => "png",
        }
    )
}
fn bounded_integer(v: Option<usize>, min: usize, max: usize) -> Option<usize> {
    v.filter(|n| *n >= min && *n <= max)
}
pub fn parse_visual_export_download(body: &serde_json::Value) -> VisualExportDownloadResult {
    if !body.is_object() {
        return VisualExportDownloadResult::Err { message: "Requête de téléchargement invalide.".to_string() };
    }
    let text = |k: &str| body.get(k).and_then(|v| v.as_str()).unwrap_or("");
    let mut pairs = vec![
        ("debut".to_string(), text("debut").to_string()),
        ("fin".to_string(), text("fin").to_string()),
        ("format".to_string(), if text("format").is_empty() { "pdf".to_string() } else { text("format").to_string() }),
        (
            "includePending".to_string(),
            if body.get("includePending").and_then(|v| v.as_bool()) == Some(false) {
                "0".to_string()
            } else {
                "1".to_string()
            },
        ),
    ];
    if !text("equipe").is_empty() {
        pairs.push(("equipe".to_string(), text("equipe").to_string()));
    }
    if !text("recherche").is_empty() {
        pairs.push(("recherche".to_string(), text("recherche").to_string()));
    }
    if body.get("pendingOnly").and_then(|v| v.as_bool()) == Some(true) {
        pairs.push(("filtre_nv".to_string(), "1".to_string()));
    }
    let params = match parse_visual_export_query(&pairs) {
        VisualExportQueryResult::Ok { params } => params,
        VisualExportQueryResult::Err { message, .. } => return VisualExportDownloadResult::Err { message },
    };
    let layout_raw = body.get("layout").and_then(|v| v.as_str());
    let layout = layout_raw.and_then(|v| match v {
        "detailed" => Some(VisualExportLayout::Detailed),
        "month" => Some(VisualExportLayout::Month),
        "period" => Some(VisualExportLayout::Period),
        _ => None,
    });
    if params.format == VisualExportFormat::Pdf && layout.is_none() {
        return VisualExportDownloadResult::Err { message: "Mise en page inconnue.".to_string() };
    }
    let page_count = body.get("pageCount").and_then(|v| v.as_u64()).map(|n| n as usize);
    let member_count = body.get("memberCount").and_then(|v| v.as_u64()).map(|n| n as usize);
    let Some(page_count) = bounded_integer(
        page_count,
        1,
        if params.format == VisualExportFormat::Png { 1 } else { MAX_VISUAL_EXPORT_PAGES },
    ) else {
        return VisualExportDownloadResult::Err { message: "Nombre de pages ou de personnes invalide.".to_string() };
    };
    let Some(member_count) = bounded_integer(member_count, 0, MAX_VISUAL_EXPORT_MEMBERS) else {
        return VisualExportDownloadResult::Err { message: "Nombre de pages ou de personnes invalide.".to_string() };
    };
    VisualExportDownloadResult::Ok {
        value: VisualExportDownload {
            layout: if params.format == VisualExportFormat::Pdf { layout } else { None },
            params,
            page_count,
            member_count,
        },
    }
}

pub fn chunk_array<T: Clone>(items: &[T], size: usize) -> Result<Vec<Vec<T>>, DomainError> {
    if size == 0 {
        return Err(DomainError::new("invalid_chunk_size", "La taille de page doit être un entier positif."));
    }
    Ok(items.chunks(size).map(|c| c.to_vec()).collect())
}
pub fn chunk_ranges(length: usize, size: usize) -> Result<Vec<(usize, usize)>, DomainError> {
    if size == 0 {
        return Err(DomainError::new("invalid_chunk_size", "La taille de page doit être un entier positif."));
    }
    let mut out = Vec::new();
    let mut start = 0;
    while start < length {
        out.push((start, (start + size).min(length)));
        start += size;
    }
    Ok(out)
}
pub fn split_days_by_weeks(days: &[String], weeks_per_chunk: usize) -> Result<Vec<Vec<String>>, DomainError> {
    if weeks_per_chunk == 0 {
        return Err(DomainError::new("invalid_chunk_size", "Le nombre de semaines doit être un entier positif."));
    }
    let mut weeks: Vec<Vec<String>> = Vec::new();
    for day in days {
        if weeks.is_empty() || iso_weekday(day)? == 1 {
            weeks.push(Vec::new());
        }
        weeks.last_mut().unwrap().push(day.clone());
    }
    Ok(weeks.chunks(weeks_per_chunk).map(|part| part.concat()).collect())
}
pub fn split_days_by_month(days: &[String]) -> Vec<Vec<String>> {
    let mut months: Vec<Vec<String>> = Vec::new();
    for day in days {
        if months.is_empty() || months.last().unwrap()[0].get(..7) != day.get(..7) {
            months.push(Vec::new());
        }
        months.last_mut().unwrap().push(day.clone());
    }
    months
}
pub fn cell_display(value: &str) -> CellDisplay {
    if value == "present" {
        return CellDisplay { kind: CellKind::Present, code: String::new(), pending: false, type_code: None };
    }
    if value == "non_travaille" {
        return CellDisplay { kind: CellKind::NonWorking, code: "–".to_string(), pending: false, type_code: None };
    }
    if value.starts_with("ferie:") || value == "ferie" {
        return CellDisplay { kind: CellKind::Holiday, code: "F".to_string(), pending: false, type_code: None };
    }
    if value == "hors_equipe" {
        return CellDisplay { kind: CellKind::Outside, code: String::new(), pending: false, type_code: None };
    }
    let type_code = cell_leave_type_code(value);
    if is_pending_cell(value) {
        return CellDisplay {
            kind: CellKind::Pending,
            code: type_code.clone().unwrap_or_else(|| "ABS".to_string()),
            pending: true,
            type_code,
        };
    }
    if let Some(code) = type_code.clone() {
        return CellDisplay { kind: CellKind::Absent, code, pending: false, type_code };
    }
    if value == "absent" {
        return CellDisplay { kind: CellKind::Absent, code: "ABS".to_string(), pending: false, type_code: None };
    }
    CellDisplay { kind: CellKind::Unknown, code: "?".to_string(), pending: false, type_code: None }
}
pub fn collect_holidays(snapshot: &VisualExportSnapshot) -> BTreeMap<String, String> {
    let mut labels: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for group in &snapshot.groups {
        for member in &group.members {
            for day in &member.days {
                for value in [&day.morning, &day.afternoon] {
                    if let Some(rest) = value.strip_prefix("ferie:") {
                        let label = rest.trim();
                        let label = if label.is_empty() { "Jour férié" } else { label };
                        labels.entry(day.date.clone()).or_default().insert(label.to_string());
                    }
                }
            }
        }
    }
    labels.into_iter().map(|(d, set)| (d, set.into_iter().collect::<Vec<_>>().join(" / "))).collect()
}
pub fn build_visual_export_legend(snapshot: &VisualExportSnapshot) -> Vec<LegendEntry> {
    let mut has_private = false;
    let mut has_pending = false;
    let mut has_outside = false;
    let mut has_unknown = false;
    let mut has_temporary = false;
    let mut used_codes: HashSet<String> = HashSet::new();
    for group in &snapshot.groups {
        for member in &group.members {
            if member.temporary_contract == Some(true) {
                has_temporary = true;
            }
            for day in &member.days {
                for value in [&day.morning, &day.afternoon] {
                    let display = cell_display(value);
                    if display.pending {
                        has_pending = true;
                    }
                    if let Some(code) = display.type_code {
                        used_codes.insert(code);
                    } else if display.code == "ABS" {
                        has_private = true;
                    }
                    if display.kind == CellKind::Outside {
                        has_outside = true;
                    }
                    if display.kind == CellKind::Unknown {
                        has_unknown = true;
                    }
                }
            }
        }
    }
    let mut entries = vec![
        LegendEntry {
            swatch: LegendSwatch::Halves,
            text: "Demi-journées : matin à gauche, après-midi à droite".to_string(),
        },
        LegendEntry { swatch: LegendSwatch::Present, text: "Présent".to_string() },
    ];
    for t in &snapshot.leave_types {
        if used_codes.contains(&t.code) {
            entries.push(LegendEntry {
                swatch: LegendSwatch::Type { code: t.code.clone(), color: t.color.clone() },
                text: format!("{} : {}", t.code, t.label),
            });
        }
    }
    if has_private {
        entries.push(LegendEntry {
            swatch: LegendSwatch::Private,
            text: "ABS : absence (type non communiqué)".to_string(),
        });
    }
    if has_pending {
        entries.push(LegendEntry { swatch: LegendSwatch::Pending, text: VISUAL_EXPORT_PENDING_LABEL.to_string() });
    }
    entries.push(LegendEntry { swatch: LegendSwatch::Holiday, text: "F : jour férié".to_string() });
    entries.push(LegendEntry { swatch: LegendSwatch::Weekend, text: "Week-end".to_string() });
    entries.push(LegendEntry { swatch: LegendSwatch::NonWorking, text: "– : non travaillé".to_string() });
    if has_outside {
        entries
            .push(LegendEntry { swatch: LegendSwatch::Outside, text: "Hors de l’équipe à ces dates".to_string() });
    }
    if has_temporary {
        entries.push(LegendEntry { swatch: LegendSwatch::Temporary, text: "Contrat temporaire".to_string() });
    }
    if has_unknown {
        entries.push(LegendEntry { swatch: LegendSwatch::Unknown, text: "? : état non déterminé".to_string() });
    }
    entries
}
pub fn estimate_text_width(text: &str, font_size: f64) -> f64 {
    text.chars().count() as f64 * font_size * 0.6
}
pub fn truncate_to_width(text: &str, max_width: f64, font_size: f64) -> String {
    if estimate_text_width(text, font_size) <= max_width {
        return text.to_string();
    }
    let mut chars: Vec<char> = text.chars().collect();
    while chars.len() > 1 {
        let candidate: String = chars.iter().collect::<String>() + "…";
        if estimate_text_width(&candidate, font_size) <= max_width {
            break;
        }
        chars.pop();
    }
    let mut s: String = chars.into_iter().collect();
    while s.ends_with(' ') {
        s.pop();
    }
    format!("{s}…")
}
pub fn layout_legend(entries: &[LegendEntry], width: f64, holiday_line: bool) -> LegendLayout {
    let f = frame();
    let mut lines: Vec<Vec<LegendItemLayout>> = Vec::new();
    let mut line: Vec<LegendItemLayout> = Vec::new();
    let mut x = 0.0;
    for entry in entries {
        let text = truncate_to_width(&entry.text, (width - f.legend_swatch - 4.0).max(40.0), f.legend_font_size);
        let item_width = f.legend_swatch + 4.0 + estimate_text_width(&text, f.legend_font_size);
        if !line.is_empty() && x + item_width > width {
            lines.push(std::mem::take(&mut line));
            x = 0.0;
        }
        line.push(LegendItemLayout { entry: entry.clone(), text, x });
        x += item_width + f.legend_item_gap;
    }
    if !line.is_empty() {
        lines.push(line);
    }
    let line_count = lines.len() + if holiday_line { 1 } else { 0 };
    LegendLayout { lines, holiday_line, height: f.legend_gap + line_count as f64 * f.legend_line_height }
}
pub fn holiday_legend_text(holidays: &BTreeMap<String, String>, days: &[String], width: f64) -> Option<String> {
    let items: Vec<String> = days
        .iter()
        .filter_map(|d| {
            holidays
                .get(d)
                .filter(|_| is_valid_iso_date(d))
                .map(|label| format!("{}/{} {}", &d[8..10], &d[5..7], label))
        })
        .collect();
    if items.is_empty() {
        return None;
    }
    Some(truncate_to_width(&format!("Jours fériés : {}", items.join(" · ")), width, frame().legend_font_size))
}
fn day_label_mode(day_col: f64) -> DayLabelMode {
    if day_col >= 34.0 {
        DayLabelMode::Full
    } else if day_col >= 16.0 {
        DayLabelMode::Short
    } else {
        DayLabelMode::Compact
    }
}
fn day_header_height_for(mode: DayLabelMode) -> f64 {
    match mode {
        DayLabelMode::Full => 36.0,
        DayLabelMode::Short => 32.0,
        DayLabelMode::Compact => 24.0,
    }
}
fn pdf_geometry(layout: VisualExportLayout, day_count: usize) -> ExportGeometry {
    let f = frame();
    let (paper, name_col, row_height, group_header_height) = match layout {
        VisualExportLayout::Detailed => (PaperKind::A4, 150.0, 20.0, 16.0),
        VisualExportLayout::Month => (PaperKind::A4, 124.0, 17.0, 14.0),
        VisualExportLayout::Period => (PaperKind::A3, 140.0, 15.0, 14.0),
    };
    let p = self::paper();
    let grid_width = p[&paper].width - f.margin * 2.0 - name_col;
    let columns = match layout {
        VisualExportLayout::Detailed => MAX_DAYS_PER_PAGE as f64,
        VisualExportLayout::Month => 31.0,
        VisualExportLayout::Period => day_count.max(1) as f64,
    };
    let day_col = (grid_width / columns).min(60.0);
    let day_label = day_label_mode(day_col);
    ExportGeometry {
        format: VisualExportFormat::Pdf,
        layout: Some(layout),
        paper: Some(paper),
        width: p[&paper].width,
        height: p[&paper].height,
        margin: f.margin,
        name_col,
        day_col,
        row_height,
        group_header_height,
        day_header_height: day_header_height_for(day_label),
        day_label,
        title_height: f.title_height,
        footer_height: f.footer_height,
    }
}
fn png_geometry(day_count: usize) -> ExportGeometry {
    let f = frame();
    let day_col = 34.0;
    let day_label = day_label_mode(day_col);
    ExportGeometry {
        format: VisualExportFormat::Png,
        layout: None,
        paper: None,
        width: (f.margin * 2.0 + 170.0 + day_count as f64 * day_col).max(PNG_MIN_WIDTH),
        height: 0.0,
        margin: f.margin,
        name_col: 170.0,
        day_col,
        row_height: 22.0,
        group_header_height: 18.0,
        day_header_height: day_header_height_for(day_label),
        day_label,
        title_height: f.title_height,
        footer_height: f.footer_height,
    }
}
pub fn flatten_snapshot_rows(snapshot: &VisualExportSnapshot) -> Vec<ExportRow> {
    snapshot
        .groups
        .iter()
        .flat_map(|g| {
            g.members.iter().map(move |m| ExportRow {
                member_id: m.id.clone(),
                name: m.name.clone(),
                group_id: g.id.clone(),
                group_name: g.name.clone(),
                temporary_contract: m.temporary_contract == Some(true),
            })
        })
        .collect()
}
fn pack_rows(rows: &[ExportRow], capacity: f64, row_height: f64, group_height: f64) -> Vec<Vec<PageItem>> {
    let mut pages = Vec::new();
    let mut current: Vec<PageItem> = Vec::new();
    let mut used = 0.0;
    for (index, row) in rows.iter().enumerate() {
        let new_group = index == 0 || rows[index - 1].group_id != row.group_id;
        let mut cost = row_height + if new_group || current.is_empty() { group_height } else { 0.0 };
        if !current.is_empty() && used + cost > capacity {
            pages.push(std::mem::take(&mut current));
            used = 0.0;
            cost = row_height + group_height;
        }
        if current.is_empty() || new_group {
            current.push(PageItem::Group {
                group_id: row.group_id.clone(),
                name: row.group_name.clone(),
                continued: !new_group,
            });
        }
        current.push(PageItem::Member { row: index });
        used += cost;
    }
    if !current.is_empty() {
        pages.push(current);
    }
    pages
}
pub fn paginate_rows(rows: &[ExportRow], capacity: f64, row_height: f64, group_height: f64) -> Vec<Vec<PageItem>> {
    if rows.is_empty() {
        return Vec::new();
    }
    let minimum = row_height + group_height;
    let max_capacity = capacity.floor().max(minimum);
    let greedy = pack_rows(rows, max_capacity, row_height, group_height);
    if greedy.len() <= 1 {
        return greedy;
    }
    let mut lo = minimum as i64;
    let mut hi = max_capacity as i64;
    while lo < hi {
        let mid = (lo + hi) / 2;
        if pack_rows(rows, mid as f64, row_height, group_height).len() <= greedy.len() {
            hi = mid;
        } else {
            lo = mid + 1;
        }
    }
    pack_rows(rows, lo as f64, row_height, group_height)
}
pub fn items_height(items: &[PageItem], geometry: &ExportGeometry) -> f64 {
    items
        .iter()
        .map(|i| match i {
            PageItem::Group { .. } => geometry.group_header_height,
            PageItem::Member { .. } => geometry.row_height,
        })
        .sum()
}
fn format_integer(value: f64) -> String {
    let n = value.round() as i64;
    let s = n.to_string();
    let mut out = String::new();
    for (i, ch) in s.chars().enumerate() {
        if i > 0 && (s.len() - i).is_multiple_of(3) {
            out.push('\u{00a0}');
        }
        out.push(ch);
    }
    out
}
pub fn png_scale_for(width: f64, height: f64) -> Option<f64> {
    for scale in PNG_SCALES {
        let w = (width * scale).ceil();
        let h = (height * scale).ceil();
        if w <= PNG_MAX_AXIS && h <= PNG_MAX_AXIS && w * h <= PNG_MAX_PIXELS {
            return Some(scale);
        }
    }
    None
}
pub fn plan_visual_export(snapshot: &VisualExportSnapshot, options: &PlanOptions) -> Result<ExportPlan, DomainError> {
    let format = options.format;
    let layout = if format == VisualExportFormat::Pdf {
        Some(options.layout.unwrap_or(VisualExportLayout::Detailed))
    } else {
        None
    };
    let days = each_day(&snapshot.meta.date_range.start, &snapshot.meta.date_range.end)?;
    let rows = flatten_snapshot_rows(snapshot);
    let holidays = collect_holidays(snapshot);
    let entries = build_visual_export_legend(snapshot);
    if format == VisualExportFormat::Png {
        let mut geometry = png_geometry(days.len());
        let legend = layout_legend(&entries, geometry.width - geometry.margin * 2.0, !holidays.is_empty());
        let items = pack_rows(&rows, f64::INFINITY, geometry.row_height, geometry.group_header_height)
            .into_iter()
            .next()
            .unwrap_or_default();
        let height = geometry.margin * 2.0
            + geometry.title_height
            + geometry.day_header_height
            + items_height(&items, &geometry)
            + legend.height
            + geometry.footer_height;
        geometry.height = height;
        let scale = png_scale_for(geometry.width, height);
        let pages = if rows.is_empty() {
            Vec::new()
        } else {
            vec![ExportPage { index: 0, total: 1, days: days.clone(), items, member_count: rows.len(), height }]
        };
        let mut issue = None;
        if rows.is_empty() {
            issue = Some(ExportIssue {
                code: ExportIssueCode::Empty,
                message: "Aucune personne à exporter pour cette période et ces filtres.".to_string(),
            });
        } else if scale.is_none() {
            let w = geometry.width.ceil();
            let h = height.ceil();
            let over_axis = w > PNG_MAX_AXIS || h > PNG_MAX_AXIS;
            issue = Some(ExportIssue {
                code: ExportIssueCode::PngTooLarge,
                message: if over_axis {
                    format!(
                        "L’image ferait {} × {} pixels, au-delà de la limite de {} pixels par côté. Choisissez le PDF ou une période plus courte.",
                        format_integer(w),
                        format_integer(h),
                        format_integer(PNG_MAX_AXIS)
                    )
                } else {
                    format!(
                        "L’image ferait {} × {} pixels, soit {} mégapixels, au-delà du plafond de {} mégapixels. Choisissez le PDF ou une période plus courte.",
                        format_integer(w),
                        format_integer(h),
                        format_integer(w * h / 1_000_000.0),
                        format_integer(PNG_MAX_PIXELS / 1_000_000.0)
                    )
                },
            });
        }
        return Ok(ExportPlan {
            format,
            layout,
            geometry: geometry.clone(),
            days,
            rows,
            page_count: pages.len(),
            pages,
            legend,
            holidays,
            row_capacity: f64::INFINITY,
            png: Some(PngInfo { width: geometry.width, height, scale }),
            issue,
        });
    }
    let effective = layout.unwrap_or(VisualExportLayout::Detailed);
    let mut geometry = pdf_geometry(effective, days.len());
    let legend = layout_legend(&entries, geometry.width - geometry.margin * 2.0, !holidays.is_empty());
    let row_capacity = geometry.height
        - geometry.margin * 2.0
        - geometry.title_height
        - geometry.day_header_height
        - legend.height
        - geometry.footer_height;
    let base_pages = |geometry: &ExportGeometry, issue: Option<ExportIssue>, page_count: usize| ExportPlan {
        format,
        layout: Some(effective),
        geometry: geometry.clone(),
        days: days.clone(),
        rows: rows.clone(),
        pages: Vec::new(),
        page_count,
        legend: legend.clone(),
        holidays: holidays.clone(),
        row_capacity,
        png: None,
        issue,
    };
    if rows.is_empty() {
        return Ok(base_pages(
            &geometry,
            Some(ExportIssue {
                code: ExportIssueCode::Empty,
                message: "Aucune personne à exporter pour cette période et ces filtres.".to_string(),
            }),
            0,
        ));
    }
    if effective == VisualExportLayout::Period && days.len() > MAX_PERIOD_LAYOUT_DAYS {
        return Ok(base_pages(
            &geometry,
            Some(ExportIssue {
                code: ExportIssueCode::PeriodTooLong,
                message: format!(
                    "« Toute la période sur une page » est limitée à {MAX_PERIOD_LAYOUT_DAYS} jours (six mois). Choisissez « Un mois par page » ou une période plus courte."
                ),
            }),
            0,
        ));
    }
    if row_capacity < geometry.row_height + geometry.group_header_height {
        return Ok(base_pages(
            &geometry,
            Some(ExportIssue {
                code: ExportIssueCode::TooDense,
                message: "La légende ne laisse plus de place aux lignes : choisissez une mise en page plus grande."
                    .to_string(),
            }),
            0,
        ));
    }
    let day_chunks = match effective {
        VisualExportLayout::Detailed => split_days_by_weeks(&days, MAX_DAYS_PER_PAGE / 7)?,
        VisualExportLayout::Month => split_days_by_month(&days),
        VisualExportLayout::Period => vec![days.clone()],
    };
    let row_pages = paginate_rows(&rows, row_capacity, geometry.row_height, geometry.group_header_height);
    if row_pages.len() == 1 {
        let group_count = row_pages[0].iter().filter(|i| matches!(i, PageItem::Group { .. })).count() as f64;
        let available = row_capacity - group_count * geometry.group_header_height;
        let stretched = (geometry.row_height * 1.6).min(available / rows.len() as f64).floor();
        if stretched > geometry.row_height {
            geometry.row_height = stretched;
        }
    }
    let page_count = day_chunks.len() * row_pages.len();
    if page_count > MAX_VISUAL_EXPORT_PAGES {
        let hint = if effective == VisualExportLayout::Detailed {
            "Choisissez « Un mois par page », une équipe ou une période plus courte."
        } else {
            "Choisissez une équipe, filtrez les personnes ou réduisez la période."
        };
        return Ok(base_pages(
            &geometry,
            Some(ExportIssue {
                code: ExportIssueCode::TooManyPages,
                message: format!(
                    "Ce document ferait {} pages, au-delà de la limite de {}. {hint}",
                    format_integer(page_count as f64),
                    MAX_VISUAL_EXPORT_PAGES
                ),
            }),
            page_count,
        ));
    }
    let mut pages = Vec::new();
    for chunk in &day_chunks {
        for items in &row_pages {
            pages.push(ExportPage {
                index: pages.len(),
                total: page_count,
                days: chunk.clone(),
                items: items.clone(),
                member_count: items.iter().filter(|i| matches!(i, PageItem::Member { .. })).count(),
                height: geometry.height,
            });
        }
    }
    Ok(ExportPlan {
        format,
        layout: Some(effective),
        geometry,
        days,
        rows,
        pages,
        page_count,
        legend,
        holidays,
        row_capacity,
        png: None,
        issue: None,
    })
}
fn pad2(n: i64) -> String {
    format!("{n:02}")
}
fn last_day_of_month(year: i64, month: u32) -> Result<String, DomainError> {
    let next =
        if month == 12 { format!("{}-01-01", year + 1) } else { format!("{}-{}-01", year, pad2((month + 1) as i64)) };
    add_days(&next, -1)
}
pub fn export_presets(start: &str, end: &str) -> Result<Vec<ExportPreset>, DomainError> {
    let day = crate::calendar::parse_date(start)?;
    let year = i64::from(day.year());
    let month = day.month();
    let quarter_start_month = (month - 1) / 3 * 3 + 1;
    let half_start_month = if month <= 6 { 1 } else { 7 };
    Ok(vec![
        ExportPreset {
            id: ExportPresetId::Displayed,
            label: "Période affichée",
            start: start.to_string(),
            end: end.to_string(),
        },
        ExportPreset {
            id: ExportPresetId::Month,
            label: "Mois entier",
            start: format!("{}-01", &start[..7]),
            end: last_day_of_month(year, month)?,
        },
        ExportPreset {
            id: ExportPresetId::Quarter,
            label: "Trimestre",
            start: format!("{}-{}-01", year, pad2(quarter_start_month as i64)),
            end: last_day_of_month(year, quarter_start_month + 2)?,
        },
        ExportPreset {
            id: ExportPresetId::Half,
            label: "Semestre",
            start: format!("{}-{}-01", year, pad2(half_start_month as i64)),
            end: last_day_of_month(year, half_start_month + 5)?,
        },
    ])
}

const THEME_SLOTS: [&str; 12] =
    ["lt1", "dk1", "lt2", "dk2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"];
pub fn parse_theme_palette(xml: &str) -> Option<Vec<String>> {
    let mut found: HashMap<String, String> = HashMap::new();
    let mut in_scheme = false;
    let mut slot: Option<String> = None;
    let mut stack: Vec<String> = Vec::new();
    let mut idx = 0usize;
    let bytes = xml.as_bytes();
    while idx < bytes.len() {
        if bytes[idx] != b'<' {
            idx += 1;
            continue;
        }
        let end = xml[idx..].find('>')?;
        let raw = &xml[idx + 1..idx + end];
        idx += end + 1;
        if raw.starts_with('?') || raw.starts_with('!') {
            continue;
        }
        let closing = raw.starts_with('/');
        let raw = raw.trim_start_matches('/');
        let self_closing = raw.trim_end().ends_with('/');
        let tag_text = raw.trim_end_matches('/').trim();
        let name = tag_text.split_whitespace().next().unwrap_or("").split(':').next_back().unwrap_or("").to_string();
        if closing {
            if name == "clrScheme" {
                in_scheme = false;
            }
            if slot.as_deref() == Some(name.as_str()) {
                slot = None;
            }
            stack.pop();
            continue;
        }
        let local = name.clone();
        if local == "clrScheme" {
            in_scheme = true;
        } else if in_scheme {
            if THEME_SLOTS.contains(&local.as_str()) {
                slot = Some(local.clone());
            } else if let Some(current) = slot.clone()
                && let std::collections::hash_map::Entry::Vacant(e) = found.entry(current)
            {
                let attr = |k: &str| {
                    tag_text
                        .split_whitespace()
                        .find(|a| a.starts_with(&format!("{k}=")))
                        .map(|a| a[k.len() + 1..].trim_matches(|c| c == '"' || c == '\'').to_string())
                };
                let value = if local == "srgbClr" {
                    attr("val")
                } else if local == "sysClr" {
                    attr("lastClr")
                } else {
                    None
                };
                if let Some(v) = value {
                    let up = v.to_uppercase();
                    if up.len() == 6 && up.bytes().all(|b| b.is_ascii_hexdigit()) {
                        e.insert(up);
                    }
                }
            }
        }
        stack.push(local);
        if self_closing {
            if slot.as_deref() == Some(name.as_str()) {
                slot = None;
            }
            stack.pop();
        }
    }
    let palette: Vec<Option<String>> = THEME_SLOTS.iter().map(|s| found.get(*s).cloned()).collect();
    palette.into_iter().collect()
}
fn to_hsl(hex: &str) -> (f64, f64, f64) {
    let parse = |at: usize| u8::from_str_radix(&hex[at..at + 2], 16).unwrap_or(0) as f64 / 255.0;
    let (r, g, b) = (parse(0), parse(2), parse(4));
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let lightness = (max + min) / 2.0;
    if (max - min).abs() < f64::EPSILON {
        return (0.0, 0.0, lightness);
    }
    let delta = max - min;
    let saturation = if lightness > 0.5 { delta / (2.0 - max - min) } else { delta / (max + min) };
    let hue = if max == r {
        ((g - b) / delta + if g < b { 6.0 } else { 0.0 }) / 6.0
    } else if max == g {
        ((b - r) / delta + 2.0) / 6.0
    } else {
        ((r - g) / delta + 4.0) / 6.0
    };
    (hue, saturation, lightness)
}
fn from_hsl(hue: f64, saturation: f64, lightness: f64) -> String {
    let channel = |offset: f64| -> f64 {
        if saturation == 0.0 {
            return lightness;
        }
        let q = if lightness < 0.5 {
            lightness * (1.0 + saturation)
        } else {
            lightness + saturation - lightness * saturation
        };
        let p = 2.0 * lightness - q;
        let mut t = hue + offset;
        if t < 0.0 {
            t += 1.0;
        }
        if t > 1.0 {
            t -= 1.0;
        }
        if t < 1.0 / 6.0 {
            p + (q - p) * 6.0 * t
        } else if t < 0.5 {
            q
        } else if t < 2.0 / 3.0 {
            p + (q - p) * (2.0 / 3.0 - t) * 6.0
        } else {
            p
        }
    };
    [channel(1.0 / 3.0), channel(0.0), channel(-1.0 / 3.0)]
        .iter()
        .map(|v| format!("{:02X}", (v.clamp(0.0, 1.0) * 255.0).round() as u32))
        .collect()
}
pub fn apply_tint(hex: &str, tint: f64) -> String {
    if tint == 0.0 {
        return hex.to_string();
    }
    let (h, s, l) = to_hsl(hex);
    let tinted = if tint < 0.0 { l * (1.0 + tint) } else { l * (1.0 - tint) + tint };
    from_hsl(h, s, tinted)
}
pub fn resolve_excel_color(color: &ExcelColorReference, context: &ExcelColorContext) -> Option<String> {
    let tint = color.tint.filter(|t| t.is_finite() && t.abs() <= 1.0).unwrap_or(0.0);
    let base: Option<String> = if let Some(argb) = &color.argb {
        if (argb.len() == 6 || argb.len() == 8) && argb.bytes().all(|b| b.is_ascii_hexdigit()) {
            Some(argb[argb.len() - 6..].to_uppercase())
        } else {
            None
        }
    } else if let Some(theme) = color.theme {
        if theme >= 0 { context.theme.as_ref().and_then(|t| t.get(theme as usize).cloned()) } else { None }
    } else if let Some(indexed) = color.indexed {
        if !context.custom_indexed_palette && indexed >= 0 {
            default_indexed_colors().get(indexed as usize).map(|s| s.to_string())
        } else {
            None
        }
    } else {
        None
    };
    base.map(|b| apply_tint(&b, tint))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn ms(y: i32, mo: u32, d: u32, h: u32, mi: u32) -> i64 {
        chrono::NaiveDate::from_ymd_opt(y, mo, d).unwrap().and_hms_opt(h, mi, 0).unwrap().and_utc().timestamp_millis()
    }
    fn snap(start: &str, end: &str, groups: Vec<(String, usize)>) -> VisualExportSnapshot {
        let days = each_day(start, end).unwrap();
        VisualExportSnapshot {
            meta: VisualExportMeta {
                scope_label: "Test".into(),
                scope_kind: VisualExportScopeKind::All,
                date_range: VisualExportDateRange { start: start.into(), end: end.into() },
                generated_at: "2026-01-01T00:00:00.000Z".into(),
                time_zone: "Europe/Paris".into(),
                state_label: "État au 01/01/2026 à 1 h 00".into(),
                format: VisualExportFormat::Pdf,
                include_pending: true,
                provisional: false,
                filters: VisualExportFilters { search: String::new(), pending_only: false },
                member_count: groups.iter().map(|g| g.1).sum(),
            },
            leave_types: Vec::new(),
            groups: groups
                .into_iter()
                .enumerate()
                .map(|(gi, (name, n))| VisualExportGroup {
                    id: format!("g{gi}"),
                    name: name.clone(),
                    members: (0..n)
                        .map(|mi| VisualExportMember {
                            id: format!("g{gi}-m{mi}"),
                            name: format!("{name} {mi}"),
                            group_id: format!("g{gi}"),
                            group_name: name.clone(),
                            temporary_contract: None,
                            days: days
                                .iter()
                                .map(|date| VisualExportDay {
                                    date: date.clone(),
                                    morning: "present".into(),
                                    afternoon: "present".into(),
                                })
                                .collect(),
                        })
                        .collect(),
                })
                .collect(),
        }
    }
    fn pairs(v: &[(&str, &str)]) -> Vec<(String, String)> {
        v.iter().map(|(k, val)| ((*k).to_string(), (*val).to_string())).collect()
    }

    #[test]
    fn periods_and_search() {
        assert!(valid_visual_export_period("2024-02-29", "2024-02-29"));
        assert!(valid_visual_export_period("2024-01-01", "2024-12-31"));
        assert!(!valid_visual_export_period("2025-02-29", "2025-03-01"));
        assert!(!valid_visual_export_period("2024-03-01", "2024-02-29"));
        assert!(!valid_visual_export_period("2024-01-01", "2025-01-01"));
        assert_eq!(resolve_visual_export_team(None, Some(Some("toutes"))).as_deref(), Some("toutes"));
        assert_eq!(resolve_visual_export_team(Some("equipe-1"), Some(Some("toutes"))).as_deref(), Some("toutes"));
        assert_eq!(resolve_visual_export_team(Some("equipe-1"), None).as_deref(), Some("equipe-1"));
        assert_eq!(resolve_visual_export_team(None, Some(None)), None);
        assert!(matches_calendar_search("Élodie Contrat", "elo"));
        assert!(matches_calendar_search("Élodie Contrat", "CONTRAT"));
        assert!(!matches_calendar_search("Élodie Contrat", "bruno"));
        assert_eq!(normalize_visual_export_search(Some(&format!("  {}", "a".repeat(200)))).len(), 118);
    }
    #[test]
    fn query_round_trip_and_errors() {
        let q = build_visual_export_query(&VisualExportQueryInput {
            start: "2026-11-01".into(),
            end: "2026-11-30".into(),
            team: Some("toutes".into()),
            include_pending: true,
            search: "  Dup ".into(),
            pending_only: true,
        });
        assert_eq!(
            q,
            pairs(&[
                ("debut", "2026-11-01"),
                ("fin", "2026-11-30"),
                ("includePending", "1"),
                ("equipe", "toutes"),
                ("recherche", "Dup"),
                ("filtre_nv", "1")
            ])
        );
        match parse_visual_export_query(&q) {
            VisualExportQueryResult::Ok { params } => assert_eq!(
                (params.team_id.as_deref(), params.include_pending, params.search.as_deref(), params.pending_only),
                (Some("toutes"), true, Some("Dup"), Some(true))
            ),
            _ => panic!(),
        }
        assert!(matches!(
            parse_visual_export_query(&pairs(&[("debut", "2026-11-01")])),
            VisualExportQueryResult::Err { code: "missing_params", .. }
        ));
        assert!(matches!(
            parse_visual_export_query(&pairs(&[("debut", "2026-11-01"), ("fin", "2026-11-02"), ("format", "gif")])),
            VisualExportQueryResult::Err { code: "invalid_format", .. }
        ));
        match parse_visual_export_query(&pairs(&[("debut", "2026-11-01"), ("fin", "2026-11-02")])) {
            VisualExportQueryResult::Ok { params } => assert!(params.include_pending),
            _ => panic!(),
        }
    }
    #[test]
    fn state_filename_and_cells() {
        assert_eq!(
            format_visual_export_state(ms(2026, 10, 21, 12, 32), "Europe/Paris"),
            "État au 21/10/2026 à 14 h 32"
        );
        assert_eq!(
            format_visual_export_state(ms(2026, 10, 21, 12, 32), "America/Cayenne"),
            "État au 21/10/2026 à 9 h 32"
        );
        assert_eq!(format_visual_export_state(ms(2026, 12, 31, 23, 5), "Europe/Paris"), "État au 01/01/2027 à 0 h 05");
        assert_eq!(
            format_visual_export_state(ms(2026, 10, 21, 12, 32), "Pas/Un_Fuseau"),
            "État au 21/10/2026 à 14 h 32"
        );
        assert_eq!(
            visual_export_filename(&FilenameInput {
                scope_kind: VisualExportScopeKind::All,
                scope_label: "Toutes".into(),
                start: "2026-11-01".into(),
                end: "2026-11-30".into(),
                format: VisualExportFormat::Pdf,
                filtered: false
            }),
            "tempo-calendrier_toutes-les-equipes_2026-11-01_2026-11-30.pdf"
        );
        assert_eq!(
            visual_export_filename(&FilenameInput {
                scope_kind: VisualExportScopeKind::Team,
                scope_label: "Équipe Accueil & Caisse".into(),
                start: "2026-11-01".into(),
                end: "2026-11-30".into(),
                format: VisualExportFormat::Pdf,
                filtered: false
            }),
            "tempo-calendrier_equipe-equipe-accueil-caisse_2026-11-01_2026-11-30.pdf"
        );
        assert_eq!(
            visual_export_filename(&FilenameInput {
                scope_kind: VisualExportScopeKind::Self_,
                scope_label: "Mon".into(),
                start: "2026-11-03".into(),
                end: "2026-11-03".into(),
                format: VisualExportFormat::Png,
                filtered: false
            }),
            "tempo-calendrier_mon-calendrier_2026-11-03.png"
        );
        assert_eq!(
            visual_export_filename(&FilenameInput {
                scope_kind: VisualExportScopeKind::Team,
                scope_label: "!!!".into(),
                start: "2026-11-01".into(),
                end: "2026-11-30".into(),
                format: VisualExportFormat::Pdf,
                filtered: true
            }),
            "tempo-calendrier_equipe-sans-nom_2026-11-01_2026-11-30_filtre.pdf"
        );
        assert_eq!(
            cell_display("type:CP"),
            CellDisplay { kind: CellKind::Absent, code: "CP".into(), pending: false, type_code: Some("CP".into()) }
        );
        assert_eq!(cell_display("pending:type:CP").code, "CP");
        assert_eq!(
            cell_display("pending:absent"),
            CellDisplay { kind: CellKind::Pending, code: "ABS".into(), pending: true, type_code: None }
        );
        assert_eq!(cell_display("ferie:1er Mai").kind, CellKind::Holiday);
    }
    #[test]
    fn visual_export_requires_both_dates_before_validating_layout() {
        for (start, end) in [("", ""), ("2026-11-01", ""), ("", "2026-11-30")] {
            let query = [("debut".into(), start.into()), ("fin".into(), end.into()), ("format".into(), "x".into())];
            assert!(matches!(
                parse_visual_export_query(&query),
                VisualExportQueryResult::Err { code: "missing_params", .. }
            ));
            let body = serde_json::json!({"debut": start, "fin": end,"layout": "poster"});
            assert!(
                matches!(parse_visual_export_download(&body),VisualExportDownloadResult::Err { message } if message == "Les paramètres debut et fin sont requis.")
            );
        }
        assert!(
            matches!(parse_visual_export_download(&serde_json::json!({})),VisualExportDownloadResult::Err { message } if message == "Les paramètres debut et fin sont requis.")
        );
    }

    #[test]
    fn download_validation() {
        let valid = serde_json::json!({"debut":"2026-11-01","fin":"2026-11-30","equipe":"toutes","includePending":true,"recherche":"Dup","pendingOnly":false,"format":"pdf","layout":"month","pageCount":2,"memberCount":12});
        match parse_visual_export_download(&valid) {
            VisualExportDownloadResult::Ok { value } => assert_eq!(
                (value.layout, value.page_count, value.member_count),
                (Some(VisualExportLayout::Month), 2, 12)
            ),
            _ => panic!(),
        }
        let png = serde_json::json!({"debut":"2026-11-01","fin":"2026-11-30","equipe":"","format":"png","layout":null,"pageCount":1,"memberCount":3});
        assert!(matches!(parse_visual_export_download(&png), VisualExportDownloadResult::Ok { .. }));
        assert!(matches!(
            parse_visual_export_download(&serde_json::json!(null)),
            VisualExportDownloadResult::Err { .. }
        ));
        assert!(matches!(
            parse_visual_export_download(
                &serde_json::json!({"debut":"2026-11-01","fin":"2026-11-30","format":"pdf","layout":"poster","pageCount":1,"memberCount":1})
            ),
            VisualExportDownloadResult::Err { .. }
        ));
        assert!(matches!(
            parse_visual_export_download(
                &serde_json::json!({"debut":"2026-11-01","fin":"2026-11-30","format":"pdf","layout":"month","pageCount":151,"memberCount":1})
            ),
            VisualExportDownloadResult::Err { .. }
        ));
        assert!(matches!(
            parse_visual_export_download(
                &serde_json::json!({"debut":"2026-11-01","fin":"2026-11-30","format":"png","layout":null,"pageCount":2,"memberCount":1})
            ),
            VisualExportDownloadResult::Err { .. }
        ));
    }
    #[test]
    fn pagination_splits() {
        assert_eq!(chunk_array(&[1, 2, 3, 4, 5], 2).unwrap(), vec![vec![1, 2], vec![3, 4], vec![5]]);
        assert_eq!(chunk_ranges(5, 2).unwrap(), vec![(0, 2), (2, 4), (4, 5)]);
        assert!(chunk_array(&[1], 0).is_err());
        let chunks = split_days_by_weeks(&each_day("2026-03-04", "2026-03-31").unwrap(), 2).unwrap();
        assert_eq!(
            chunks.iter().map(|c| (c[0].clone(), c[c.len() - 1].clone())).collect::<Vec<_>>(),
            vec![
                ("2026-03-04".into(), "2026-03-15".into()),
                ("2026-03-16".into(), "2026-03-29".into()),
                ("2026-03-30".into(), "2026-03-31".into())
            ]
        );
        assert_eq!(
            split_days_by_month(&each_day("2026-01-30", "2026-03-02").unwrap())
                .iter()
                .map(Vec::len)
                .collect::<Vec<_>>(),
            vec![2, 28, 2]
        );
    }
    #[test]
    fn plan_coverage_and_balancing() {
        let plan = plan_visual_export(
            &snap("2026-03-02", "2026-03-31", vec![("A".into(), 40), ("B".into(), 5)]),
            &PlanOptions { format: VisualExportFormat::Pdf, layout: Some(VisualExportLayout::Detailed) },
        )
        .unwrap();
        assert!(plan.issue.is_none());
        assert_eq!(plan.days.len(), 30);
        assert_eq!(plan.rows.len(), 45);
        assert_eq!(plan.pages.iter().flat_map(|p| p.days.iter()).collect::<HashSet<_>>().len(), 30);
        assert!(plan.pages.iter().all(|p| p.days.len() <= MAX_DAYS_PER_PAGE
            && p.member_count > 0
            && p.total == plan.pages.len()
            && p.height == paper()[&PaperKind::A4].height
            && items_height(&p.items, &plan.geometry) <= plan.row_capacity + 0.001
            && matches!(p.items.first(), Some(PageItem::Group { .. }))));
        let rows: Vec<ExportRow> = (0..19)
            .map(|i| ExportRow {
                member_id: format!("m{i}"),
                name: format!("P {i}"),
                group_id: "g".into(),
                group_name: "Équipe".into(),
                temporary_contract: false,
            })
            .collect();
        let pages = paginate_rows(&rows, 16.0 + 18.0 * 20.0, 20.0, 16.0);
        assert_eq!(
            pages.iter().map(|p| p.iter().filter(|i| matches!(i, PageItem::Member { .. })).count()).collect::<Vec<_>>(),
            vec![10, 9]
        );
        assert!(matches!(pages[1][0], PageItem::Group { continued: true, .. }));
        assert!(matches!(pages[0][0], PageItem::Group { continued: false, .. }));
    }
    #[test]
    fn plan_layouts_and_issues() {
        let month = plan_visual_export(
            &snap("2026-01-15", "2026-03-10", vec![("A".into(), 8)]),
            &PlanOptions { format: VisualExportFormat::Pdf, layout: Some(VisualExportLayout::Month) },
        )
        .unwrap();
        assert_eq!(month.pages.iter().map(|p| p.days.len()).collect::<Vec<_>>(), vec![17, 28, 10]);
        assert_eq!(month.geometry.paper, Some(PaperKind::A4));
        let period = plan_visual_export(
            &snap("2026-01-01", "2026-03-31", vec![("A".into(), 8)]),
            &PlanOptions { format: VisualExportFormat::Pdf, layout: Some(VisualExportLayout::Period) },
        )
        .unwrap();
        assert_eq!(period.pages.len(), 1);
        assert_eq!(period.geometry.paper, Some(PaperKind::A3));
        let long = plan_visual_export(
            &snap("2026-01-01", "2026-12-31", vec![("A".into(), 3)]),
            &PlanOptions { format: VisualExportFormat::Pdf, layout: Some(VisualExportLayout::Period) },
        )
        .unwrap();
        assert_eq!(long.issue.as_ref().map(|i| i.code), Some(ExportIssueCode::PeriodTooLong));
        assert!(long.pages.is_empty());
        let huge = plan_visual_export(
            &snap("2026-01-01", "2026-12-31", vec![("A".into(), 500)]),
            &PlanOptions { format: VisualExportFormat::Pdf, layout: Some(VisualExportLayout::Detailed) },
        )
        .unwrap();
        assert_eq!(huge.issue.as_ref().map(|i| i.code), Some(ExportIssueCode::TooManyPages));
        assert!(huge.page_count > MAX_VISUAL_EXPORT_PAGES);
        let empty = plan_visual_export(
            &snap("2026-03-02", "2026-03-06", vec![]),
            &PlanOptions { format: VisualExportFormat::Pdf, layout: None },
        )
        .unwrap();
        assert_eq!(empty.issue.as_ref().map(|i| i.code), Some(ExportIssueCode::Empty));
    }
    #[test]
    fn legend_and_png() {
        let mut s = snap("2026-05-01", "2026-05-14", vec![("A".into(), 6)]);
        s.leave_types = vec![
            VisualExportLeaveType { code: "CP".into(), label: "Congés payés".into(), color: Some("#3366cc".into()) },
            VisualExportLeaveType {
                code: "RTT".into(),
                label: "Réduction du temps de travail".into(),
                color: Some("#cc6633".into()),
            },
            VisualExportLeaveType { code: "FOR".into(), label: "Formation".into(), color: None },
        ];
        for (i, m) in s.groups[0].members.iter_mut().enumerate() {
            for d in &mut m.days {
                let v = if d.date == "2026-05-01" {
                    "ferie:Fête du travail"
                } else if i == 0 {
                    "type:CP"
                } else if i == 1 {
                    "pending:type:RTT"
                } else if i == 2 {
                    "absent"
                } else if i == 3 {
                    "hors_equipe"
                } else {
                    "present"
                };
                d.morning = v.into();
                d.afternoon = v.into();
            }
        }
        let texts: Vec<String> = build_visual_export_legend(&s).into_iter().map(|e| e.text).collect();
        for expected in [
            "Présent",
            "CP : Congés payés",
            "RTT : Réduction du temps de travail",
            "ABS : absence (type non communiqué)",
            VISUAL_EXPORT_PENDING_LABEL,
            "F : jour férié",
            "Week-end",
            "– : non travaillé",
            "Hors de l’équipe à ces dates",
        ] {
            assert!(texts.contains(&expected.to_string()), "{expected}");
        }
        assert!(!texts.iter().any(|t| t.starts_with("FOR")));
        let wide = layout_legend(&build_visual_export_legend(&s), 800.0, true);
        let narrow = layout_legend(&build_visual_export_legend(&s), 260.0, true);
        assert!(narrow.lines.len() > wide.lines.len());
        assert_eq!(wide.height, frame().legend_gap + (wide.lines.len() + 1) as f64 * frame().legend_line_height);
        let plan = plan_visual_export(
            &s,
            &PlanOptions { format: VisualExportFormat::Pdf, layout: Some(VisualExportLayout::Detailed) },
        )
        .unwrap();
        assert_eq!(
            holiday_legend_text(&plan.holidays, &plan.pages[0].days, 800.0).as_deref(),
            Some("Jours fériés : 01/05 Fête du travail")
        );
        assert_eq!(holiday_legend_text(&plan.holidays, &["2026-05-04".to_string()], 800.0), None);
        let small = plan_visual_export(
            &snap("2026-03-02", "2026-03-06", vec![("A".into(), 10)]),
            &PlanOptions { format: VisualExportFormat::Png, layout: None },
        )
        .unwrap();
        assert_eq!(small.png.as_ref().map(|p| p.scale), Some(Some(2.0)));
        let huge = plan_visual_export(
            &snap("2026-01-01", "2026-12-31", vec![("A".into(), 200)]),
            &PlanOptions { format: VisualExportFormat::Png, layout: None },
        )
        .unwrap();
        assert_eq!(huge.png.as_ref().map(|p| p.scale), Some(None));
        assert_eq!(huge.issue.as_ref().map(|i| i.code), Some(ExportIssueCode::PngTooLarge));
        assert!(huge.issue.as_ref().unwrap().message.contains("pixels par côté"));
        let volume = plan_visual_export(
            &snap("2026-01-01", "2026-07-05", vec![("A".into(), 350)]),
            &PlanOptions { format: VisualExportFormat::Png, layout: None },
        )
        .unwrap();
        assert!(
            volume.png.as_ref().unwrap().width <= PNG_MAX_AXIS
                && volume.png.as_ref().unwrap().height <= PNG_MAX_AXIS
                && volume.png.as_ref().unwrap().width * volume.png.as_ref().unwrap().height > PNG_MAX_PIXELS
        );
        assert!(volume.issue.as_ref().unwrap().message.contains("mégapixels"));
    }
    #[test]
    fn presets() {
        let p = export_presets("2026-03-15", "2026-03-20").unwrap();
        assert_eq!((p[0].start.as_str(), p[0].end.as_str()), ("2026-03-15", "2026-03-20"));
        assert_eq!((p[1].start.as_str(), p[1].end.as_str()), ("2026-03-01", "2026-03-31"));
        assert_eq!((p[2].start.as_str(), p[2].end.as_str()), ("2026-01-01", "2026-03-31"));
        assert_eq!((p[3].start.as_str(), p[3].end.as_str()), ("2026-01-01", "2026-06-30"));
        assert_eq!((export_presets("2024-02-10", "2024-02-10").unwrap()[1].end.as_str()), "2024-02-29");
    }
    #[test]
    fn excel_theme_tint_and_resolve() {
        let xml = r#"<?xml version="1.0"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:clrScheme name="Synthétique"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F497D"/></a:dk2><a:lt2><a:srgbClr val="EEECE1"/></a:lt2><a:accent1><a:srgbClr val="4F81BD"/></a:accent1><a:accent2><a:srgbClr val="C0504D"/></a:accent2><a:accent3><a:srgbClr val="9BBB59"/></a:accent3><a:accent4><a:srgbClr val="8064A2"/></a:accent4><a:accent5><a:srgbClr val="4BACC6"/></a:accent5><a:accent6><a:srgbClr val="F79646"/></a:accent6><a:hlink><a:srgbClr val="0000FF"/></a:hlink><a:folHlink><a:srgbClr val="800080"/></a:folHlink></a:clrScheme></a:themeElements></a:theme>"#;
        let palette = parse_theme_palette(xml).unwrap();
        assert_eq!(
            palette,
            vec![
                "FFFFFF", "000000", "EEECE1", "1F497D", "4F81BD", "C0504D", "9BBB59", "8064A2", "4BACC6", "F79646",
                "0000FF", "800080"
            ]
        );
        assert_eq!(parse_theme_palette("<a:theme><a:clrScheme>"), None);
        assert_eq!(parse_theme_palette(""), None);
        assert_eq!(apply_tint("FFFFFF", -0.1499984740745262), "D9D9D9");
        assert_eq!(apply_tint("4F81BD", 0.3999755851924192), "95B3D7");
        assert_eq!(apply_tint("000000", 0.5), "808080");
        assert_eq!(apply_tint("4F81BD", 0.0), "4F81BD");
        let ctx = ExcelColorContext { theme: Some(palette.clone()), custom_indexed_palette: false };
        assert_eq!(
            resolve_excel_color(&ExcelColorReference { argb: Some("FF00b050".into()), ..Default::default() }, &ctx)
                .as_deref(),
            Some("00B050")
        );
        assert_eq!(
            resolve_excel_color(&ExcelColorReference { theme: Some(4), ..Default::default() }, &ctx).as_deref(),
            Some("4F81BD")
        );
        assert_eq!(
            resolve_excel_color(
                &ExcelColorReference { theme: Some(0), tint: Some(-0.1499984740745262), ..Default::default() },
                &ctx
            )
            .as_deref(),
            Some("D9D9D9")
        );
        assert_eq!(
            resolve_excel_color(&ExcelColorReference { indexed: Some(10), ..Default::default() }, &ctx).as_deref(),
            Some("FF0000")
        );
        assert_eq!(
            resolve_excel_color(&ExcelColorReference { indexed: Some(64), ..Default::default() }, &ctx).as_deref(),
            Some("000000")
        );
        assert_eq!(default_indexed_colors().len(), 66);
        assert_eq!(resolve_excel_color(&ExcelColorReference { theme: Some(12), ..Default::default() }, &ctx), None);
        assert_eq!(
            resolve_excel_color(
                &ExcelColorReference { theme: Some(4), ..Default::default() },
                &ExcelColorContext { theme: None, custom_indexed_palette: false }
            ),
            None
        );
        assert_eq!(
            resolve_excel_color(
                &ExcelColorReference { indexed: Some(10), ..Default::default() },
                &ExcelColorContext { theme: Some(palette), custom_indexed_palette: true }
            ),
            None
        );
        assert_eq!(resolve_excel_color(&ExcelColorReference { indexed: Some(70), ..Default::default() }, &ctx), None);
        assert_eq!(
            resolve_excel_color(&ExcelColorReference { argb: Some("FFF".into()), ..Default::default() }, &ctx),
            None
        );
    }
}
