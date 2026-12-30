//! Reprise d'un planning Excel. Les jours déjà acquis et les opérations
//! du grand livre restent intacts, y compris pour un type décompté.
mod context;
mod views;
mod write;
use super::{
    fields::Fields,
    provision::{Credential, NewAccount},
    workbooks::{Upload, invalid},
    *,
};
use crate::{imports::*, workbook::ReadMode};
use axum::extract::Multipart;
use chrono::NaiveDate;
use maud::{Markup, html};
use sha2::{Digest, Sha256};
use sqlx::PgConnection;
use std::collections::BTreeMap;

const PATH: &str = "/admin/import-planning";
const MAX: usize = 5 * 1024 * 1024;
pub(super) const LIMIT: usize = MAX + 256 * 1024;
async fn require(tx: &mut PgConnection, u: &User) -> Result<()> {
    let p = acl::effective(tx, u).await?;
    if ["user.manage", "role.manage", "request.approve.any"].iter().any(|k| !p.contains(k)) {
        return Err(Problem::denied(
            "Cet import nécessite les droits de gestion des comptes, des rôles et des absences de l’organisation.",
        ));
    }
    Ok(())
}
fn date(s: &str) -> Result<NaiveDate> {
    s.parse().map_err(|_| invalid("Vérifiez les dates de la période."))
}
struct Choices {
    types: Vec<(String, String, String, bool)>,
    teams: Vec<(String, String)>,
}
impl Choices {
    async fn load(tx: &mut PgConnection, org: &str) -> Result<Self> {
        let types=sqlx::query_as(r#"SELECT id,code,label,"requiresBalance" FROM "LeaveType" WHERE "organizationId"=$1 AND active ORDER BY "sortOrder",label,id"#)
        .bind(org).fetch_all(&mut *tx).await?;
        let teams =
            sqlx::query_as(r#"SELECT id,name FROM "Team" WHERE "organizationId"=$1 AND active ORDER BY name,id"#)
                .bind(org)
                .fetch_all(&mut *tx)
                .await?;
        Ok(Self { types, teams })
    }
}
struct Batch {
    preserve_colors: bool,
    grid: PlanningGrid,
    team: Option<String>,
    mapping: PlanningMapping,
    file: String,
    digest: String,
    sheet: String,
    index: usize,
    year: Option<i32>,
}
struct Built {
    colors: BTreeMap<String, (Option<String>, String)>,
    choices: Choices,
    plan: PlanningPlan,
    fingerprint: String,
}
fn changed() -> Problem {
    Problem::rule(
        StatusCode::CONFLICT,
        "planning_changed",
        "TEMPO ou le classeur a changé. Vérifiez un nouvel aperçu avant de confirmer.",
    )
}
fn mapping(f: &Fields, g: &PlanningGrid) -> Result<PlanningMapping> {
    let colors = f.ids("absenceColors");
    let excluded = f.ids("excluded");
    if colors.len() > 128
        || colors.iter().any(|v| v.len() != 6 || !v.bytes().all(|b| b.is_ascii_hexdigit()))
        || excluded.len() > 1000
        || excluded.iter().any(|s| s.encode_utf16().count() > 300)
        || g.codes.len() > 500
    {
        return Err(invalid("Vérifiez les couleurs, les codes et les personnes à exclure."));
    }
    let mut code_types = BTreeMap::new();
    for (i, c) in g.codes.iter().enumerate() {
        let id = f.text(&format!("code{i}"), 64, false)?;
        code_types.insert(c.code.clone(), (!id.is_empty()).then(|| id.to_owned()));
    }
    Ok(PlanningMapping {
        from: f.text("from", 10, true)?.into(),
        to: f.text("to", 10, true)?.into(),
        absence_colors: colors,
        code_types,
        default_leave_type_id: f.text("defaultLeaveTypeId", 64, true)?.into(),
        create_missing: f.enabled("createMissing"),
        excluded,
    })
}
pub(super) async fn page(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    require(&mut *app.config.pool.acquire().await?, &u).await?;
    Ok(views::page())
}
pub(super) async fn submit(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    m: Multipart,
) -> Result<Response> {
    let u = User::require(u)?;
    let c = &app.config;
    require(&mut *c.pool.acquire().await?, &u).await?;
    workbooks::limit(&app, &u, "planning-import", 20, 60)?;
    let file = Upload::extract(m, MAX).await?;
    let name =
        file.name.rsplit(['/', '\\']).next().unwrap_or("").chars().filter(|x| !x.is_control()).take(200).collect();
    let digest = format!("{:x}", Sha256::digest(&file.data));
    let (f, mut sheets) = file.sheets(ReadMode::Planning).await?;
    let year = if f.get("year").is_empty() { None } else { Some(f.number("year", 2000, 2100)?) };
    if f.get("action") == "inspect" {
        let mut tx = c.pool.begin().await?;
        require(&mut tx, &u).await?;
        let choices = Choices::load(&mut tx, &u.org).await?;
        tx.commit().await?;
        return tokio::task::spawn_blocking(move || views::inspect(&sheets, &choices, year, &digest))
            .await
            .map_err(|_| Problem::internal());
    }
    if !matches!(f.get("action"), "preview" | "apply") || f.get("fileHash") != digest {
        return Err(changed());
    }
    let index = f.number("sheet", 0, 11)? as usize;
    if index >= sheets.len() {
        return Err(invalid("Feuille introuvable."));
    }
    let sheet = sheets.swap_remove(index);
    drop(sheets);
    let (grid, sheet) = tokio::task::spawn_blocking(move || (read_planning_grid(&sheet, year), sheet.name))
        .await
        .map_err(|_| Problem::internal())?;
    let grid = grid.map_err(planstore::domain)?;
    let mapping = mapping(&f, &grid)?;
    let team = f.text("teamId", 64, false)?;
    let b = Batch {
        preserve_colors: f.enabled("preserveColors"),
        file: name,
        digest,
        sheet,
        index,
        year,
        team: (!team.is_empty()).then(|| team.into()),
        grid,
        mapping,
    };
    let mut tx = c.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    let built = context::build(&mut tx, &u, &b).await?;
    tx.commit().await?;
    if f.get("action") == "preview" {
        return Ok(views::preview(&b, &built));
    }
    if f.get("fingerprint") != built.fingerprint {
        return Err(changed());
    }
    let mut credentials = BTreeMap::new();
    for p in &built.plan.people {
        if let PersonDecision::New { email } = &p.decision {
            credentials.insert(email.clone(), Credential::prepare(c.authority).await?);
        }
    }
    let args = (u, b, built.fingerprint.clone(), c.authority, credentials);
    store::serializable(&c.pool, &args, |tx, (u, b, fp, authority, credentials)| {
        Box::pin(async move {
            let current = context::build(tx, u, b).await?;
            if &current.fingerprint != fp {
                return Err(changed());
            }
            write::apply(tx, u, b, &current, *authority, credentials).await
        })
    })
    .await?;
    Ok(views::receipt(&built, &args.4))
}
