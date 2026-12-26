//! Analyse pure des fiches de personnel, avant résolution des références.
use std::collections::HashSet;
use unicode_normalization::UnicodeNormalization;
pub const USER_IMPORT_MAX_ROWS: usize = 5000;
pub const HEADER_SEARCH_ROWS: usize = 20;
pub const REQUIRED_COLUMNS_MESSAGE: &str = "Colonnes requises : email, prénom, nom.";
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ImportRole {
    Employee,
    Manager,
    Admin,
    Auditor,
}
impl ImportRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Employee => "EMPLOYEE",
            Self::Manager => "MANAGER",
            Self::Admin => "ADMIN",
            Self::Auditor => "AUDITOR",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ImportRow {
    pub number: usize,
    pub cells: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UserImportIssue {
    pub row: usize,
    pub severity: String,
    pub code: String,
    pub message: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UserImportCandidate {
    pub row: usize,
    pub email: String,
    pub first_name: String,
    pub last_name: String,
    pub team_name: Option<String>,
    pub manager_email: Option<String>,
    pub role: ImportRole,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedUserImport {
    pub total_rows: usize,
    pub issues: Vec<UserImportIssue>,
    pub candidates: Vec<UserImportCandidate>,
}

pub fn normalize_header(header: &str) -> String {
    header.trim().to_lowercase().nfd().filter(char::is_ascii_alphanumeric).collect()
}
fn find_column(headers: &[String], variants: &[&str]) -> i32 {
    let normalized: Vec<String> = headers.iter().map(|h| normalize_header(h)).collect();
    for variant in variants {
        if let Some(index) = normalized.iter().position(|h| h == variant) {
            return index as i32;
        }
    }
    -1
}

pub fn parse_csv(text: &str) -> Vec<Vec<String>> {
    let src = text.strip_prefix('\u{feff}').unwrap_or(text);
    let first_end = src.find('\n').map_or(src.len(), |i| i + 1);
    let first_line = &src[..first_end];
    let separator = if first_line.matches(';').count() >= first_line.matches(',').count() { ';' } else { ',' };
    let mut rows = Vec::new();
    let mut row = Vec::new();
    let mut cell = String::new();
    let mut chars = src.chars().peekable();
    let mut in_quotes = false;
    while let Some(c) = chars.next() {
        if in_quotes {
            match c {
                '"' if chars.peek() == Some(&'"') => {
                    cell.push('"');
                    let _ = chars.next();
                }
                '"' => in_quotes = false,
                _ => cell.push(c),
            }
        } else if c == '"' {
            in_quotes = true;
        } else if c == separator {
            row.push(std::mem::take(&mut cell));
        } else if c == '\n' {
            if cell.ends_with('\r') {
                cell.pop();
            }
            row.push(std::mem::take(&mut cell));
            if row.iter().any(|c| !c.trim().is_empty()) {
                rows.push(std::mem::take(&mut row));
            } else {
                row.clear();
            }
        } else {
            cell.push(c);
        }
    }
    if !cell.is_empty() || !row.is_empty() {
        if cell.ends_with('\r') {
            cell.pop();
        }
        row.push(cell);
        rows.push(row);
    }
    rows.into_iter().filter(|r| r.iter().any(|c| !c.trim().is_empty())).collect()
}

fn valid_email(email: &str) -> bool {
    if email.is_empty() || email.chars().any(char::is_whitespace) || email.matches('@').count() != 1 {
        return false;
    }
    let (local, domain) = email.split_once('@').unwrap_or(("", ""));
    !local.is_empty() && domain.match_indices('.').any(|(i, _)| i > 0 && i + 1 < domain.len())
}

fn role_from_raw(raw: &str) -> ImportRole {
    match normalize_header(raw).as_str() {
        "manager" | "responsable" => ImportRole::Manager,
        "admin" | "administrateur" | "administration" => ImportRole::Admin,
        "auditeur" | "auditor" => ImportRole::Auditor,
        _ => ImportRole::Employee,
    }
}

#[derive(Clone, Copy)]
struct Columns {
    email: i32,
    first: i32,
    last: i32,
    team: i32,
    manager: i32,
    role: i32,
}

fn user_import_columns(headers: &[String]) -> Option<Columns> {
    let email = find_column(
        headers,
        &["email", "mail", "courriel", "adresseemail", "adressemail", "adressedemessagerie", "adressemessagerie"],
    );
    let first = find_column(headers, &["prenom", "firstname", "first"]);
    let last = find_column(headers, &["nom", "lastname", "name", "nomdefamille"]);
    if email < 0 || first < 0 || last < 0 {
        return None;
    }
    Some(Columns {
        email,
        first,
        last,
        team: find_column(headers, &["equipe", "team", "service"]),
        manager: find_column(
            headers,
            &["manager", "responsable", "manageremail", "emailmanager", "emailduresponsable"],
        ),
        role: find_column(headers, &["role", "profil"]),
    })
}

fn cell_at(cells: &[String], index: i32) -> &str {
    if index >= 0 { cells.get(index as usize).map_or("", String::as_str) } else { "" }
}

fn has_content(row: &ImportRow) -> bool {
    row.cells.iter().any(|c| !c.trim().is_empty())
}

fn find_header_row(rows: &[&ImportRow]) -> i32 {
    for (index, row) in rows.iter().take(HEADER_SEARCH_ROWS).enumerate() {
        if user_import_columns(&row.cells).is_some() {
            return index as i32;
        }
    }
    -1
}

pub fn parse_user_import_table(input: &[ImportRow]) -> ParsedUserImport {
    let rows: Vec<&ImportRow> = input.iter().filter(|r| has_content(r)).collect();
    if rows.is_empty() {
        return ParsedUserImport {
            total_rows: 0,
            issues: vec![UserImportIssue {
                row: 0,
                severity: "error".into(),
                code: "empty".into(),
                message: "Fichier vide ou illisible.".into(),
            }],
            candidates: Vec::new(),
        };
    }
    let header_index = find_header_row(&rows);
    if header_index < 0 {
        return ParsedUserImport {
            total_rows: rows.len().saturating_sub(1),
            issues: vec![UserImportIssue {
                row: rows[0].number,
                severity: "error".into(),
                code: "missing_column".into(),
                message: REQUIRED_COLUMNS_MESSAGE.into(),
            }],
            candidates: Vec::new(),
        };
    }
    let columns = user_import_columns(&rows[header_index as usize].cells).unwrap_or(Columns {
        email: -1,
        first: -1,
        last: -1,
        team: -1,
        manager: -1,
        role: -1,
    });
    let body = &rows[(header_index as usize) + 1..];
    let mut report = ParsedUserImport { total_rows: body.len(), issues: Vec::new(), candidates: Vec::new() };
    if body.len() > USER_IMPORT_MAX_ROWS {
        report.issues.push(UserImportIssue {
            row: 0,
            severity: "error".into(),
            code: "too_big".into(),
            message: format!("Trop de lignes (maximum {USER_IMPORT_MAX_ROWS})."),
        });
        return report;
    }
    let mut seen = HashSet::new();
    for row in body {
        let email = cell_at(&row.cells, columns.email).trim().to_lowercase();
        let first_name = cell_at(&row.cells, columns.first).trim().to_string();
        let last_name = cell_at(&row.cells, columns.last).trim().to_string();
        if email.is_empty() && first_name.is_empty() && last_name.is_empty() {
            continue;
        }
        if !valid_email(&email) {
            report.issues.push(UserImportIssue {
                row: row.number,
                severity: "error".into(),
                code: "invalid_email".into(),
                message: format!("Email invalide : « {} ».", if email.is_empty() { "(vide)" } else { &email }),
            });
            continue;
        }
        if !seen.insert(email.clone()) {
            report.issues.push(UserImportIssue {
                row: row.number,
                severity: "error".into(),
                code: "duplicate".into(),
                message: format!("Doublon dans le fichier : {email}."),
            });
            continue;
        }
        if first_name.is_empty() || last_name.is_empty() {
            report.issues.push(UserImportIssue {
                row: row.number,
                severity: "error".into(),
                code: "missing_name".into(),
                message: "Prénom et nom requis.".into(),
            });
            continue;
        }
        report.candidates.push(UserImportCandidate {
            row: row.number,
            email,
            first_name,
            last_name,
            team_name: Some(cell_at(&row.cells, columns.team).trim().to_string()).filter(|s| !s.is_empty()),
            manager_email: Some(cell_at(&row.cells, columns.manager).trim().to_lowercase()).filter(|s| !s.is_empty()),
            role: if columns.role >= 0 {
                role_from_raw(cell_at(&row.cells, columns.role))
            } else {
                ImportRole::Employee
            },
        });
    }
    report
}

pub fn parse_user_import_rows(text: &str) -> ParsedUserImport {
    let rows: Vec<ImportRow> =
        parse_csv(text).into_iter().enumerate().map(|(i, cells)| ImportRow { number: i + 1, cells }).collect();
    parse_user_import_table(&rows)
}

pub fn user_import_rows_from_sheets(sheets: &[crate::interchange::ExcelSheet]) -> Vec<ImportRow> {
    let candidates: Vec<Vec<ImportRow>> = sheets
        .iter()
        .map(|sheet| {
            sheet
                .rows
                .iter()
                .enumerate()
                .map(|(i, row)| ImportRow { number: i + 1, cells: row.iter().map(|c| c.text.clone()).collect() })
                .collect()
        })
        .collect();
    candidates
        .iter()
        .find(|rows| find_header_row(&rows.iter().filter(|r| has_content(r)).collect::<Vec<_>>()) >= 0)
        .cloned()
        .or_else(|| candidates.first().cloned())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sheets_and_quoted_names_keep_source_coordinates() {
        let p = parse_user_import_rows(
            "\u{feff}Export;;;;\r\n\nAdresse e-mail;Nom;Prénom;Profil;Service;Email du responsable\r\nÉ@é.fr;\"Nom; \"\"usage\"\"\";\"Zoé\nA\";Administrateur; Équipe ; A@EX.NET \r\n",
        );
        assert!(p.issues.is_empty());
        let c = &p.candidates[0];
        assert_eq!(c.role, ImportRole::Admin);
        assert_eq!(c.row, 3);
        assert_eq!(c.first_name, "Zoé\nA");
        assert_eq!(c.last_name, "Nom; \"usage\"");
        assert_eq!(c.email, "é@é.fr");
        assert_eq!(c.manager_email.as_deref(), Some("a@ex.net"));
        assert_eq!(c.team_name.as_deref(), Some("Équipe"));
    }
    #[test]
    fn row_errors_and_header_bounds() {
        let p = parse_user_import_rows("email,first,lastname\na@a.a,,B\nA@A.a,A,B\na@.,C,D\na@.a,C,D\nabc,É,F\n, , ");
        assert_eq!(p.total_rows, 5);
        assert_eq!(
            p.issues.iter().map(|r| r.code.as_str()).collect::<Vec<_>>(),
            ["missing_name", "duplicate", "invalid_email", "invalid_email", "invalid_email"]
        );
        for (text, code) in [
            ("\n  ".into(), "empty"),
            ("T\n".repeat(20) + "Email;prénom;nom", "missing_column"),
            (format!("Email;prénom;nom\n{}", "X\n".repeat(5001)), "too_big"),
        ] {
            assert_eq!(parse_user_import_rows(&text).issues[0].code, code);
        }
    }
}
