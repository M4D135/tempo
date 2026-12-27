//! Classeurs des congés SAUGE et de l'import de comptes. Les noms sont
//! toujours écrits comme chaînes, même lorsqu'ils commencent par "=".
use super::{
    calendarfeeds::{VISIBLE_PEOPLE, scope_for_calendar_permissions},
    *,
};
use crate::duration::{Part, Period};
use axum::extract::Query;
use chrono::{Datelike, NaiveDate, Utc};
use rust_xlsxwriter::{DocProperties, Format, FormatAlign, FormatBorder, Workbook, XlsxError};
use sqlx::Row;
use std::collections::{BTreeMap, HashMap};
const MIME: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
fn file(name: &str, bytes: Vec<u8>) -> Response {
    (
        [
            (header::CONTENT_TYPE, MIME.to_string()),
            (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{name}\"")),
        ],
        bytes,
    )
        .into_response()
}
fn template_bytes() -> std::result::Result<Vec<u8>, XlsxError> {
    let columns = [
        ("Email", 36, "Obligatoire. Adresse de connexion de la personne, unique dans le fichier."),
        ("Prénom", 20, "Obligatoire."),
        ("Nom", 24, "Obligatoire."),
        (
            "Équipe",
            24,
            "Facultatif. Nom exact d’une équipe déjà créée dans Tempo ; une équipe inconnue laisse la personne sans équipe.",
        ),
        ("Manager", 36, "Facultatif. Email du responsable, présent dans ce fichier ou déjà dans Tempo."),
        ("Rôle", 18, "Facultatif. Employé (par défaut), Manager, Administration ou Auditeur."),
    ];
    let mut book = Workbook::new();
    book.set_properties(&DocProperties::new().set_author("Tempo"));
    let bold = Format::new().set_bold();
    let sheet = book.add_worksheet();
    sheet.set_name("Utilisateurs")?.set_freeze_panes(1, 0)?;
    for (i, (name, width, _)) in columns.iter().enumerate() {
        sheet.set_column_width(i as u16, *width)?.write_string_with_format(0, i as u16, *name, &bold)?;
    }
    let help = book.add_worksheet();
    help.set_name("Aide")?.set_column_width(0, 18)?.set_column_width(1, 100)?;
    help.write_string_with_format(0, 0, "Import d’utilisateurs dans Tempo", &bold)?;
    help.write_string(1,0,"Remplissez la feuille « Utilisateurs », une personne par ligne, sans modifier ses titres. Cette feuille « Aide » n’est pas lue.")?;
    let format = Format::new().set_text_wrap().set_align(FormatAlign::Top);
    for (i, (name, _, text)) in columns.iter().enumerate() {
        let row = i as u32 + 3;
        help.write_string(row, 0, *name)?.write_string_with_format(row, 1, *text, &format)?;
    }
    help.write_string(10,0,"À savoir")?.write_string_with_format(10,1,"Les personnes déjà présentes dans Tempo (même email) sont ignorées. Un mot de passe provisoire est créé pour chaque nouveau compte et affiché une seule fois après l’import.",&format)?;
    book.save_to_buffer()
}
pub(super) async fn template(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = User::require(u)?;
    let p = acl::permissions(&app.config, &u).await?;
    if !p.contains("user.manage") || !p.contains("role.manage") {
        return Err(Problem::denied("Import des comptes réservé à l’administration."));
    }
    Ok(file("modele-import-utilisateurs.xlsx", template_bytes().map_err(|_| Problem::internal())?))
}

struct Person {
    name: String,
    color: Option<String>,
    leaves: Vec<Period>,
}
fn halves(p: Period, d: NaiveDate) -> [bool; 2] {
    let mut result = [false; 2];
    if d < p.start_date || d > p.end_date {
        return result;
    }
    if d > p.start_date && d < p.end_date {
        return [true; 2];
    }
    for (date, part) in [(p.start_date, p.start_part), (p.end_date, p.end_part)] {
        if d == date {
            result[0] |= part != Part::Afternoon;
            result[1] |= part != Part::Morning;
        }
    }
    result
}
fn sauge_bytes(year: i32, users: Vec<Person>) -> std::result::Result<Vec<u8>, XlsxError> {
    let mut book = Workbook::new();
    let sheet = book.add_worksheet();
    sheet
        .set_name(year.to_string())?
        .set_column_width(0, 18.57)?
        .set_column_range_width(1, 62, 4.5)?
        .set_freeze_panes(0, 1)?;
    let center = Format::new().set_align(FormatAlign::Center).set_align(FormatAlign::VerticalCenter);
    let left = Format::new().set_align(FormatAlign::Left).set_align(FormatAlign::VerticalCenter);
    let header = center.clone().set_border_top(FormatBorder::Medium);
    let weekend = Format::new().set_background_color("#F0F0F0");
    let weekend_header = header.clone().set_background_color("#F0F0F0");
    let month_format = header.clone().set_num_format(r"[$-40C]mmmm\-yy;@");
    sheet.merge_range(
        1,
        1,
        1,
        62,
        &format!("Congés scolaires / Service SAUGE — {year}"),
        &center.set_bold().set_font_size(12),
    )?;
    let fills: Vec<_> = users
        .iter()
        .map(|u| {
            let color = u
                .color
                .as_deref()
                .filter(|s| s.len() == 7 && s.starts_with('#') && s[1..].bytes().all(|b| b.is_ascii_hexdigit()))
                .unwrap_or("#5B5BD6");
            Format::new().set_background_color(color)
        })
        .collect();
    let mut row = 2;
    let epoch = NaiveDate::from_ymd_opt(1899, 12, 30).ok_or(XlsxError::RowColumnLimitError)?;
    for month in 1..=12 {
        let start = NaiveDate::from_ymd_opt(year, month, 1).ok_or(XlsxError::RowColumnLimitError)?;
        let days = start.iter_days().take_while(|d| d.month() == month).collect::<Vec<_>>();
        sheet.write_number_with_format(row, 0, (start - epoch).num_days() as f64, &month_format)?;
        for d in &days {
            let col = 1 + d.day0() as u16 * 2;
            let fmt = if d.weekday().number_from_monday() >= 6 { &weekend_header } else { &header };
            sheet.merge_range(row, col, row, col + 1, "", fmt)?.write_number_with_format(row, col, d.day(), fmt)?;
        }
        for col in 1 + days.len() as u16 * 2..=62 {
            sheet.write_blank(row, col, &header)?;
        }
        row += 1;
        for (user, fill) in users.iter().zip(&fills) {
            sheet.write_string_with_format(row, 0, &user.name, &left)?;
            let mut occupied = [[false; 2]; 31];
            for &p in &user.leaves {
                for d in p
                    .start_date
                    .max(start)
                    .iter_days()
                    .take_while(|d| *d <= p.end_date && d.month() == month && d.year() == year)
                {
                    let cells = &mut occupied[d.day0() as usize];
                    for (cell, used) in cells.iter_mut().zip(halves(p, d)) {
                        *cell |= used;
                    }
                }
            }
            for d in &days {
                for (i, used) in occupied[d.day0() as usize].iter().enumerate() {
                    let col = 1 + d.day0() as u16 * 2 + i as u16;
                    if *used {
                        sheet.write_blank(row, col, fill)?;
                    } else if d.weekday().number_from_monday() >= 6 {
                        sheet.write_blank(row, col, &weekend)?;
                    }
                }
            }
            row += 1;
        }
    }
    book.save_to_buffer()
}

pub(super) async fn sauge(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Query(q): Query<BTreeMap<String, String>>,
) -> Result<Response> {
    let u = User::require(u)?;
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ").execute(&mut *tx).await?;
    store::require_personal(&mut tx, &u, "exports").await?;
    let scope = scope_for_calendar_permissions(&acl::effective(&mut tx, &u).await?).as_str();
    let invalid = || {
        Problem(
            StatusCode::BAD_REQUEST,
            "Requête invalide",
            "L’année doit être comprise entre 2000 et 2100.".into(),
            Some("validation"),
        )
    };
    let year = match q.get("annee") {
        None => Utc::now().with_timezone(&u.zone).year(),
        Some(v) => v.trim().parse::<i32>().ok().filter(|n| (2000..=2100).contains(n)).ok_or_else(invalid)?,
    };
    let a = NaiveDate::from_ymd_opt(year, 1, 1).ok_or_else(invalid)?;
    let b = NaiveDate::from_ymd_opt(year, 12, 31).ok_or_else(invalid)?;
    let rows = sqlx::query_as::<_, (String, String, Option<String>)>(&format!(
        r#"{VISIBLE_PEOPLE} SELECT id,"firstName","avatarColor" FROM people ORDER BY "firstName",id"#
    ))
    .bind(&u.org)
    .bind(&u.id)
    .bind(scope)
    .bind(PgCivil(a))
    .bind(PgCivil(b))
    .fetch_all(&mut *tx)
    .await?;
    let mut ids = Vec::new();
    let mut users = Vec::new();
    for (id, name, color) in rows {
        ids.push(id);
        users.push(Person { name, color, leaves: vec![] });
    }
    let index: HashMap<_, _> = ids.iter().enumerate().map(|(i, k)| (k.as_str(), i)).collect();
    let leaves = sqlx::query(
        r#"SELECT "userId","startDate","endDate","startPart"::text,"endPart"::text FROM "LeaveRequest"
 WHERE "organizationId"=$1 AND "userId"=ANY($2) AND status IN ('APPROVED','CANCELLATION_PENDING','SHORTEN_PENDING')
 AND "startDate"<=$4 AND "endDate">=$3"#,
    )
    .bind(&u.org)
    .bind(&ids)
    .bind(a.to_string())
    .bind(b.to_string())
    .fetch_all(&mut *tx)
    .await?;
    let n = leaves.len();
    for r in leaves {
        let i = index[r.try_get::<&str, _>("userId")?];
        users[i].leaves.push(Period {
            start_date: grid::day(r.try_get("startDate")?)?,
            end_date: grid::day(r.try_get("endDate")?)?,
            start_part: eventstore::parse_part(r.try_get("startPart")?)?,
            end_part: eventstore::parse_part(r.try_get("endPart")?)?,
        });
    }
    let bytes = tokio::task::spawn_blocking(move || sauge_bytes(year, users))
        .await
        .map_err(|_| Problem::internal())?
        .map_err(|_| Problem::internal())?;
    notify::audit(
        &mut tx,
        &u.org,
        Some(&u.id),
        "export.calendar_sauge_xlsx",
        "export",
        "",
        json!({"annee":year,"users":ids.len(),"absences":n,"scope":scope}),
    )
    .await?;
    tx.commit().await?;
    Ok(file(&format!("conges-service-sauge-{year}.xlsx"), bytes))
}
