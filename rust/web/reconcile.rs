use super::{
    calendarfeeds::{CalendarScope, VISIBLE_PEOPLE, scope_for_calendar_permissions},
    fields::Fields,
    workbooks::{Upload, invalid},
    *,
};
use crate::{interchange::*, workbook::ReadMode};
use axum::{extract::Multipart, response::Redirect};
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::{Datelike, Utc};
use maud::{Markup, html};
use sqlx::PgConnection;
use std::collections::BTreeSet;
const PATH: &str = "/admin/rapprochement-excel";
pub(super) const LIMIT: usize = 2 * 1024 * 1024 + 64 * 1024;
pub(super) async fn legacy() -> Redirect {
    Redirect::temporary(PATH)
}
async fn require(tx: &mut PgConnection, u: &User) -> Result<CalendarScope> {
    let p = acl::effective(tx, u).await?;
    let scope = scope_for_calendar_permissions(&p);
    if !p.contains("export.all") || matches!(scope, CalendarScope::Own) {
        return Err(Problem::denied(
            "La comparaison nécessite les droits d’export et de lecture du calendrier d’équipe.",
        ));
    }
    Ok(scope)
}
fn mapping(f: &Fields) -> Result<ExcelMapping> {
    let col = |k, default: usize, min| -> Result<usize> {
        if f.get(k).is_empty() {
            return Ok(default);
        }
        Ok(f.number(k, min, 128)? as usize)
    };
    let from = planstore::civil(f.get("from"))?;
    let to = planstore::civil(f.get("to"))?;
    if !(0..=366).contains(&(to - from).num_days()) {
        return Err(invalid("Choisissez une période de 367 jours maximum."));
    }
    let format = match f.get("format") {
        "grid" => ExcelFormat::Grid,
        "list" => ExcelFormat::List,
        "sauge" => ExcelFormat::Sauge,
        _ => return Err(invalid("Choisissez un format de feuille.")),
    };
    let colors = f
        .all("absenceColors")
        .into_iter()
        .flat_map(|s| s.split([',', ' ', ';']))
        .map(|s| s.trim().trim_start_matches('#').to_ascii_uppercase())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    if colors.len() > 128 || colors.iter().any(|s| s.len() != 6 || !s.bytes().all(|b| b.is_ascii_hexdigit())) {
        return Err(invalid("Indiquez les couleurs avec six chiffres hexadécimaux."));
    }
    Ok(ExcelMapping {
        sheet: f.number("sheet", 1, 12)? as usize - 1,
        format,
        header_row: f.number("headerRow", 1, 2499)? as usize,
        person_column: col("personColumn", 1, 1)?,
        start_column: col("startColumn", 2, 1)?,
        end_column: col("endColumn", 3, 1)?,
        start_part_column: col("startPartColumn", 0, 0)?,
        end_part_column: col("endPartColumn", 0, 0)?,
        first_date_column: col("firstDateColumn", 2, 1)?,
        absence_markers: f.text("absenceMarkers", 500, false)?.into(),
        absence_colors: colors,
        from: from.to_string(),
        to: to.to_string(),
        include_weekends: f.enabled("includeWeekends"),
    })
}
async fn snapshot(
    tx: &mut PgConnection,
    u: &User,
    m: &ExcelMapping,
) -> Result<(Vec<ReconciliationUser>, Vec<ReconciliationLeave>)> {
    let scope = require(tx, u).await?;
    let from = planstore::civil(&m.from)?;
    let to = planstore::civil(&m.to)?;
    let sql = format!(
        r#"{VISIBLE_PEOPLE} SELECT p.id,u.email,p."firstName",p."lastName" FROM people p JOIN "User" u ON p.id=u.id AND p."organizationId"=u."organizationId" ORDER BY p.id LIMIT 501"#
    );
    let users = sqlx::query_as::<_, (String, String, String, String)>(&sql)
        .bind(&u.org)
        .bind(&u.id)
        .bind(scope.as_str())
        .bind(PgCivil(from))
        .bind(PgCivil(to))
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .map(|(id, email, first_name, last_name)| ReconciliationUser { id, email, first_name, last_name })
        .collect::<Vec<_>>();
    if users.len() > 500 {
        return Err(invalid("Le rapprochement est limité à 500 personnes. Réduisez le périmètre."));
    }
    let ids = users.iter().map(|p| &p.id).collect::<Vec<_>>();
    let leaves = sqlx::query_as::<_, (String, String, String, String, String)>(
        r#"SELECT "userId","startDate","endDate","startPart"::text,"endPart"::text FROM "LeaveRequest"
      WHERE "organizationId"=$1 AND "userId"=ANY($2) AND status IN ('APPROVED','CANCELLATION_PENDING','SHORTEN_PENDING')
      AND "startDate"<=$4 AND "endDate">=$3 ORDER BY id LIMIT 10001"#,
    )
    .bind(&u.org)
    .bind(ids)
    .bind(&m.from)
    .bind(&m.to)
    .fetch_all(tx)
    .await?
    .into_iter()
    .map(|(user_id, start_date, end_date, start_part, end_part)| ReconciliationLeave {
        user_id,
        start_date,
        end_date,
        start_part,
        end_part,
    })
    .collect::<Vec<_>>();
    if leaves.len() > 10000 {
        return Err(invalid("Le rapprochement est limité à 10 000 absences. Réduisez la période."));
    }
    Ok((users, leaves))
}
pub(super) async fn compare(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    m: Multipart,
) -> Result<Response> {
    let u = User::require(u)?;
    require(&mut *app.config.pool.acquire().await?, &u).await?;
    workbooks::limit(&app, &u, "excel", 12, 60)?;
    let upload = Upload::extract(m, 2 * 1024 * 1024).await?;
    let inspect = upload.form.get("action") == "inspect";
    let mapping = if inspect { None } else { Some(mapping(&upload.form)?) };
    let (_, mut sheets) = upload.sheets(ReadMode::Compare).await?;
    let Some(m) = mapping else {
        require(&mut *app.config.pool.acquire().await?, &u).await?;
        return Ok(pages::layout("Aperçu du classeur", preview(&sheets), true));
    };
    if m.sheet >= sheets.len() {
        return Err(invalid("Choisissez une feuille visible du classeur."));
    }
    let sheet = sheets.swap_remove(m.sheet);
    drop(sheets);
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    let data = snapshot(&mut tx, &u, &m).await?;
    tx.commit().await?;
    let (result, data, m) = tokio::task::spawn_blocking(move || {
        let r = reconcile_excel(&sheet, &m, &data.0, &data.1);
        (r, data, m)
    })
    .await
    .map_err(|_| Problem::internal())?;
    let r = result.map_err(planstore::domain)?;
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ").execute(&mut *tx).await?;
    if data != snapshot(&mut tx, &u, &m).await? {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "excel_scope_changed",
            "Le calendrier ou les droits ont changé. Relancez le rapprochement.",
        ));
    }
    let trace = json!({"from":m.from,"to":m.to,"format":m.format,"people":r.people,"differences":r.differences.len(),"issues":r.issues.len()});
    sqlx::query(r#"INSERT INTO "AuditEvent"(id,"organizationId","actorId",action,"subjectType",data) VALUES($1,$2,$3,'excel.compare','export',$4)"#)
       .bind(Uuid::new_v4().simple().to_string()).bind(&u.org).bind(&u.id).bind(trace).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(pages::layout("Résultat du rapprochement", report(&r), true))
}
fn preview(sheets: &[ExcelSheet]) -> Markup {
    html! {
        h1{"Aperçu du classeur"}p{"Utilisez ces numéros de feuille et de colonne dans le formulaire de comparaison."}
        @for (i,s) in sheets.iter().enumerate(){
            @let colors=s.rows.iter().flatten().filter_map(|c|c.color.as_ref()).collect::<BTreeSet<_>>();
            @let width=s.rows.first().map_or(0,Vec::len);
            section{
                h2{(i+1)". "(&s.name)}
                p{(s.rows.len())" lignes · "(width)" colonnes"}
                @if !colors.is_empty(){p{"Couleurs détectées" @for c in colors{" " code{(c)}}}}
                div.scroll{table{
                    thead{tr{th{"Ligne"}@for col in 1..=width.min(12){th{(col)}}}}
                    tbody{@for (n,row) in s.rows.iter().take(8).enumerate(){
                        tr{th{(n+1)}@for cell in row.iter().take(12){td{(&cell.text)@if let Some(c)=&cell.color{br;code{"#"(c)}}}}}
                    }}
                }}
            }
        }
    }
}
fn report(r: &ExcelReconciliation) -> Markup {
    let rows = r
        .differences
        .iter()
        .map(|d| {
            vec![
                d.name.clone(),
                d.date.clone(),
                match d.part {
                    DifferencePart::Morning => "Matin",
                    DifferencePart::Afternoon => "Après-midi",
                }
                .into(),
                match d.source {
                    DifferenceSource::ExcelOnly => "Excel uniquement",
                    DifferenceSource::TempoOnly => "Tempo uniquement",
                }
                .into(),
            ]
        })
        .collect::<Vec<Vec<String>>>();
    let csv = build_interop_csv(&["Personne", "Date", "Partie", "Constat"], &rows);
    html! {
        a href=(PATH){"Nouvelle comparaison"}
        h1{"Résultat du rapprochement"}
        p{(r.people)" personnes · du "(pages::date_fr(&r.from))" au "(pages::date_fr(&r.to)) @if r.include_weekends{" · week-ends inclus"}}
        p{(r.compared_halves)" demi-journées comparées · "(r.matching_halves)" absences identiques · "(r.excel_only)" dans Excel uniquement · "(r.tempo_only)" dans TEMPO uniquement"}
        @if r.compared_halves==0{p{"Vérifiez les personnes, les dates et le format du classeur."}}
        @if !r.issues.is_empty(){details open{summary{(r.issues.len())" lignes à vérifier"}ul{@for i in &r.issues{li{"Ligne "(i.row)" · "(&i.person)" · "(&i.message)}}}}}
        @if !rows.is_empty(){
            a download=(format!("ecarts-excel-tempo-{}-{}.csv",r.from,r.to)) href=(format!("data:text/csv;charset=utf-8;base64,{}",STANDARD.encode(csv))){"Télécharger les écarts (CSV)"}
            @if rows.len()>200{p{"Les 200 premiers écarts sont affichés. Le fichier contient tous les écarts."}}
            div.scroll{table{thead{tr{th{"Personne"}th{"Date"}th{"Partie"}th{"Constat"}}}tbody{@for row in rows.iter().take(200){tr{@for cell in row{td{(cell)}}}}}}}
        }
    }
}
fn column(name: &str, title: &str, initial: usize) -> Markup {
    html! {label{(title) input type="number" min=(usize::from(initial!=0)) max="128" name=(name) value=(initial);}}
}
pub(super) async fn page(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    require(&mut *app.config.pool.acquire().await?, &u).await?;
    let year = Utc::now().with_timezone(&u.zone).year();
    Ok(pages::layout(
        "Vérification d’un ancien planning Excel",
        html! {
            (pages::back_to_admin())
            h1{"Vérifier un ancien planning Excel"}
            p{"Une vérification ponctuelle des absences avant d’archiver votre ancienne feuille. Aucun congé ni solde n’est importé."}
            form id="excel-comparison" action=(PATH) method="post" enctype="multipart/form-data" target="_blank" rel="noopener"{
                section.record{
                    h2{(icons::icon("FileSpreadsheet"))"1. Choisir la feuille de l’équipe"}
                    p{"Le classeur est analysé pour cette comparaison, sans conservation du fichier. Les demandes, personnes et soldes de Tempo restent inchangés."}
                    label{"Classeur Excel (.xlsx, 2 Mo maximum)" input name="file" type="file" accept=".xlsx" required;}
                    p id="excel-status" role="status"{}
                }
                div id="excel-settings"{
                    button.secondary name="action" value="inspect" formnovalidate{"Aperçu des feuilles dans un nouvel onglet"}
                    div id="excel-preview"{}
                    fieldset{legend{"2. Format et feuille"}
                    label{"Numéro de feuille visible" input type="number" name="sheet" min="1" max="12" value="1" required;}
                    label{"Format" select name="format"{option value="grid"{"Grille de dates"}option value="list"{"Liste d’absences"}option value="sauge"{"Planning Sauge"}}}
                }
                fieldset{legend{"Colonnes de la grille ou de la liste"}
                    label{"Ligne d’en-tête" input type="number" name="headerRow" min="1" max="2499" value="1" required;}
                    (column("personColumn","Personne",1))
                    (column("firstDateColumn","Première colonne de dates de la grille",2))
                    (column("startColumn","Début de l’absence dans la liste",2))
                    (column("endColumn","Fin de l’absence dans la liste",3))
                    (column("startPartColumn","Demi-journée de début (0 si absente)",0))
                    (column("endPartColumn","Demi-journée de fin (0 si absente)",0))
                }
                fieldset{legend{"Absences et période"}
                    label{"Codes d’absence séparés par des virgules" input name="absenceMarkers" maxlength="500" value="CP, RTT, CONGÉ, ABS, X";}
                    label{"Couleurs d’absence de l’aperçu séparées par des virgules" input name="absenceColors" placeholder="FF0000, AABBCC";}
                    label{"Du" input type="date" name="from" value=(format!("{year}-01-01")) required;}
                    label{"Au" input type="date" name="to" value=(format!("{year}-12-31")) required;}
                    label{input type="checkbox" name="includeWeekends";" Inclure les week-ends"}
                }
                label{input type="checkbox" id="excel-confirm" required;"J’ai vérifié le format, les colonnes, la légende et la période."}
                button id="excel-compare" name="action" value="compare"{"Comparer avec Tempo dans un nouvel onglet"}
                }
            }
        },
        true,
    ))
}
