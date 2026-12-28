use super::*;
use crate::setup::{FIRST_RUN_SETUP_ID, is_setup_code_hash, is_setup_organization_slug, setup_code_matches};
use crate::tenant::{default_daily_messages, default_leave_policy, default_leave_types, full_time_schedule_days};
use chrono::{Datelike, NaiveDateTime, Utc};
use sqlx::Row;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum FirstRunState {
    Absent,
    Pending,
    Closed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ArmOutcome {
    Armed,
    AlreadyArmed,
    Rearmed,
    AlreadyCompleted,
}

impl ArmOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Armed => "armed",
            Self::AlreadyArmed => "already-armed",
            Self::Rearmed => "rearmed",
            Self::AlreadyCompleted => "already-completed",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum CompleteOutcome {
    Ok { organization_id: String, admin_id: String },
    Refused { reason: &'static str },
}

fn now_ts() -> NaiveDateTime {
    Utc::now().naive_utc()
}

async fn is_virgin(tx: &mut sqlx::PgConnection) -> Result<bool> {
    let org_exists = sqlx::query_scalar::<_, bool>(r#"SELECT EXISTS(SELECT 1 FROM "Organization" LIMIT 1)"#)
        .fetch_one(&mut *tx)
        .await?;
    if org_exists {
        return Ok(false);
    }
    let user_exists =
        sqlx::query_scalar::<_, bool>(r#"SELECT EXISTS(SELECT 1 FROM "User" LIMIT 1)"#).fetch_one(&mut *tx).await?;
    Ok(!user_exists)
}

pub(super) async fn get_first_run_state(tx: &mut sqlx::PgConnection) -> Result<FirstRunState> {
    let completed_at: Option<Option<PgCivil<NaiveDateTime>>> =
        sqlx::query_scalar(r#"SELECT "completedAt" FROM "FirstRunSetup" WHERE id = $1"#)
            .bind(FIRST_RUN_SETUP_ID)
            .fetch_optional(&mut *tx)
            .await?;
    let Some(completed_at) = completed_at else {
        return Ok(FirstRunState::Absent);
    };
    if completed_at.is_some() {
        return Ok(FirstRunState::Closed);
    }
    if is_virgin(&mut *tx).await? { Ok(FirstRunState::Pending) } else { Ok(FirstRunState::Closed) }
}

pub(super) async fn arm_first_run_setup(
    tx: &mut sqlx::PgConnection,
    code_hash: &str,
    organization_slug: &str,
) -> Result<ArmOutcome> {
    if !is_setup_code_hash(code_hash) {
        return Err(Problem::rule(
            StatusCode::BAD_REQUEST,
            "first_run_invalid_code_hash",
            "Empreinte du code d’installation invalide (SHA-256 hexadécimal attendu).",
        ));
    }
    if !is_setup_organization_slug(organization_slug) {
        return Err(Problem::rule(
            StatusCode::BAD_REQUEST,
            "first_run_invalid_slug",
            "Identifiant d’organisation invalide (lettres minuscules, chiffres et tirets, 3 à 64 caractères).",
        ));
    }
    let existing = sqlx::query(
        r#"SELECT "codeHash", "organizationSlug", "completedAt" FROM "FirstRunSetup" WHERE id = $1 FOR UPDATE"#,
    )
    .bind(FIRST_RUN_SETUP_ID)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(row) = &existing {
        let completed: Option<NaiveDateTime> = row.optional_civil("completedAt")?;
        if completed.is_some() {
            return Ok(ArmOutcome::AlreadyCompleted);
        }
    }
    if !is_virgin(&mut *tx).await? {
        return Err(Problem::rule(
            StatusCode::CONFLICT,
            "first_run_not_virgin",
            "Cette base contient déjà une organisation ou des comptes : la première installation ne peut pas y être ouverte.",
        ));
    }
    let Some(row) = existing else {
        sqlx::query(
            r#"INSERT INTO "FirstRunSetup" (id, "codeHash", "organizationSlug", "armedAt", "completedAt") VALUES ($1, $2, $3, $4, NULL)"#,
        )
        .bind(FIRST_RUN_SETUP_ID)
        .bind(code_hash)
        .bind(organization_slug)
        .bind(PgCivil(now_ts()))
        .execute(&mut *tx)
        .await?;
        return Ok(ArmOutcome::Armed);
    };
    let existing_hash: String = row.try_get("codeHash")?;
    let existing_slug: String = row.try_get("organizationSlug")?;
    if existing_hash == code_hash && existing_slug == organization_slug {
        return Ok(ArmOutcome::AlreadyArmed);
    }
    sqlx::query(r#"UPDATE "FirstRunSetup" SET "codeHash" = $2, "organizationSlug" = $3, "armedAt" = $4 WHERE id = $1"#)
        .bind(FIRST_RUN_SETUP_ID)
        .bind(code_hash)
        .bind(organization_slug)
        .bind(PgCivil(now_ts()))
        .execute(&mut *tx)
        .await?;
    Ok(ArmOutcome::Rearmed)
}

pub(super) async fn verify_first_run_code(tx: &mut sqlx::PgConnection, code: &str) -> Result<bool> {
    let row = sqlx::query(r#"SELECT "codeHash", "completedAt" FROM "FirstRunSetup" WHERE id = $1"#)
        .bind(FIRST_RUN_SETUP_ID)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(row) = row else {
        return Ok(false);
    };
    let completed: Option<NaiveDateTime> = row.optional_civil("completedAt")?;
    if completed.is_some() {
        return Ok(false);
    }
    let hash: String = row.try_get("codeHash")?;
    if !setup_code_matches(code, &hash) {
        return Ok(false);
    }
    is_virgin(&mut *tx).await
}

pub(super) async fn initialize_tenant_configuration(
    tx: &mut sqlx::PgConnection,
    organization_id: &str,
    year: i32,
) -> Result<(String, String)> {
    for message in default_daily_messages() {
        let id = Uuid::new_v4().simple().to_string();
        sqlx::query(
            r#"INSERT INTO "DailyMessage" (id, "organizationId", "teamId", text, origin, culture, country, theme, tone, active, author, source, "createdById", "createdAt", "updatedAt")
               VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, $8, true, $9, $10, NULL, $11, $11)"#,
        )
        .bind(id)
        .bind(organization_id)
        .bind(message.text)
        .bind(message.origin)
        .bind(message.culture)
        .bind(message.country)
        .bind(message.theme)
        .bind(message.tone)
        .bind(message.author)
        .bind(message.source)
        .bind(PgCivil(now_ts()))
        .execute(&mut *tx)
        .await?;
    }
    let calendar_id = Uuid::new_v4().simple().to_string();
    sqlx::query(
        r#"INSERT INTO "HolidayCalendar" (id, "organizationId", name, "countryCode", zone) VALUES ($1, $2, $3, $4, $5)"#,
    )
    .bind(&calendar_id)
    .bind(organization_id)
    .bind("France métropolitaine")
    .bind("FR")
    .bind("metropole")
    .execute(&mut *tx)
    .await?;
    for y in [year, year + 1] {
        for holiday in crate::holidays::catalogue(crate::holidays::Years { start_year: y, end_year: y }, "metropole")
            .map_err(|_| Problem::internal())?
        {
            let id = Uuid::new_v4().simple().to_string();
            sqlx::query(
                r#"INSERT INTO "Holiday" (id, "holidayCalendarId", date, name, source) VALUES ($1, $2, $3, $4, $5::text::"HolidaySource")"#,
            )
            .bind(id)
            .bind(&calendar_id)
            .bind(holiday.date.to_string())
            .bind(holiday.name)
            .bind("OFFICIAL_FR")
            .execute(&mut *tx)
            .await?;
        }
    }
    let site_id = Uuid::new_v4().simple().to_string();
    sqlx::query(r#"INSERT INTO "Site" (id, "organizationId", name, "holidayCalendarId") VALUES ($1, $2, $3, $4)"#)
        .bind(&site_id)
        .bind(organization_id)
        .bind("Principal")
        .bind(&calendar_id)
        .execute(&mut *tx)
        .await?;
    let schedule_id = Uuid::new_v4().simple().to_string();
    sqlx::query(r#"INSERT INTO "WorkSchedule" (id, "organizationId", name, active) VALUES ($1, $2, $3, true)"#)
        .bind(&schedule_id)
        .bind(organization_id)
        .bind("Temps plein (lun–ven)")
        .execute(&mut *tx)
        .await?;
    for day in full_time_schedule_days() {
        let id = Uuid::new_v4().simple().to_string();
        sqlx::query(
            r#"INSERT INTO "WorkScheduleDay" (id, "workScheduleId", weekday, working, "morningWorking", "afternoonWorking") VALUES ($1, $2, $3, $4, $5, $6)"#,
        )
        .bind(id)
        .bind(&schedule_id)
        .bind(i32::from(day.weekday))
        .bind(day.working)
        .bind(day.morning_working)
        .bind(day.afternoon_working)
        .execute(&mut *tx)
        .await?;
    }
    for leave_type in default_leave_types() {
        let type_id = Uuid::new_v4().simple().to_string();
        let privacy = match leave_type.privacy_level {
            crate::tenant::LeavePrivacyLevel::Public => "PUBLIC",
            crate::tenant::LeavePrivacyLevel::Masked => "MASKED",
            crate::tenant::LeavePrivacyLevel::Sensitive => "SENSITIVE",
        };
        sqlx::query(
            r#"INSERT INTO "LeaveType" (id, "organizationId", code, label, description, icon, color, unit, "privacyLevel", "requiresBalance", "countsAsRest", active, "sortOrder")
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text::"LeaveUnit", $9::text::"PrivacyLevel", $10, $11, true, $12)"#,
        )
        .bind(&type_id)
        .bind(organization_id)
        .bind(&leave_type.code)
        .bind(&leave_type.label)
        .bind(&leave_type.description)
        .bind(&leave_type.icon)
        .bind(&leave_type.color)
        .bind("DAYS")
        .bind(privacy)
        .bind(leave_type.requires_balance)
        .bind(leave_type.counts_as_rest)
        .bind(leave_type.sort_order)
            .execute(&mut *tx)
        .await?;
        let policy = default_leave_policy(&leave_type);
        let policy_id = Uuid::new_v4().simple().to_string();
        sqlx::query(
            r#"INSERT INTO "LeavePolicy" (id, "leaveTypeId", name, "balanceRequired", "allowNegative", "negativeLimit", "reserveOnSubmit", "minimumNoticeDays", "maximumConsecutiveDays", "extraApprovalThresholdDays", "requireComment", active)
               VALUES ($1, $2, $3, $4, $5, $6::float8::numeric, $7, $8, $9::float8::numeric, $10::float8::numeric, $11, true)"#,
        )
        .bind(policy_id)
        .bind(&type_id)
        .bind(&policy.name)
        .bind(policy.balance_required)
        .bind(policy.allow_negative)
        .bind(f64::from(policy.negative_limit))
        .bind(policy.reserve_on_submit)
        .bind(policy.minimum_notice_days)
        .bind(policy.maximum_consecutive_days.map(f64::from))
        .bind(policy.extra_approval_threshold_days.map(f64::from))
        .bind(policy.require_comment)
            .execute(&mut *tx)
        .await?;
    }
    Ok((site_id, schedule_id))
}

pub(super) async fn initialize_roles(
    tx: &mut sqlx::PgConnection,
    organization_id: &str,
    admin_id: Option<&str>,
) -> Result<()> {
    ensure_roles(tx, organization_id, admin_id, false).await
}
pub(super) async fn ensure_roles(
    tx: &mut sqlx::PgConnection,
    organization_id: &str,
    admin_id: Option<&str>,
    migration: bool,
) -> Result<()> {
    for (name, description, icon, color, legacy_role, kind, level) in [
        (
            "Administration",
            "Configuration et supervision globales, indépendantes des responsabilités d’équipe.",
            "shield",
            "#5B5BD6",
            "ADMIN",
            "APP",
            0,
        ),
        (
            "Manager",
            "Responsabilité opérationnelle : validation et projection de ses équipes.",
            "users",
            "#157a4a",
            "MANAGER",
            "GRADE",
            50,
        ),
        ("Employé", "Pose et suivi de ses propres congés.", "user", "#1f66ad", "EMPLOYEE", "GRADE", 10),
        ("Auditeur", "Lecture seule sur toute l’organisation.", "scroll", "#8a5c00", "AUDITOR", "APP", 0),
    ] {
        if migration {
            let n = sqlx::query_scalar::<_, i64>(
                r#"SELECT count(*) FROM "AclRole" WHERE "organizationId"=$1 AND "isSystem" AND "sortOrder"=$2"#,
            )
            .bind(organization_id)
            .bind(sort_order(legacy_role))
            .fetch_one(&mut *tx)
            .await?;
            match n {
                0 => (),
                1 => continue,
                _ => return Err(Problem::internal()),
            }
        }
        let role_id = Uuid::new_v4().simple().to_string();
        let permissions = match legacy_role {
            "ADMIN" => crate::web::catalog::PERMISSIONS.iter().map(|(k, _)| *k).collect::<Vec<_>>(),
            "MANAGER" => crate::web::catalog::MANAGER.to_vec(),
            "EMPLOYEE" => crate::web::catalog::EMPLOYEE.to_vec(),
            "AUDITOR" => crate::web::catalog::AUDITOR.to_vec(),
            _ => Vec::new(),
        };
        let ts = now_ts();
        sqlx::query(
            r#"INSERT INTO "AclRole" (id, "organizationId", name, description, icon, color, permissions, kind, level, "isSystem", "sortOrder", "createdAt", "updatedAt")
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text::"AclRoleKind", $9, true, $10, $11, $11)"#,
        )
        .bind(&role_id)
        .bind(organization_id)
        .bind(name)
        .bind(description)
        .bind(icon)
        .bind(color)
        .bind(json!(permissions))
        .bind(kind)
        .bind(level)
        .bind(sort_order(legacy_role))
        .bind(PgCivil(ts))
        .execute(&mut *tx)
        .await?;
        if migration {
            continue;
        }
        if admin_id.is_none() {
            // Les anciens comptes sans attribution ont exactement les droits de leur profil.
            sqlx::query(
                r#"INSERT INTO "UserAclRole"(id,"userId","roleId","createdAt")
            SELECT gen_random_uuid()::text,u.id,$2,$3 FROM "User" u
            WHERE u."organizationId"=$1 AND u.role::text=$4 AND u."deletedAt" IS NULL
            AND NOT EXISTS(SELECT FROM "UserAclRole" a WHERE a."userId"=u.id)"#,
            )
            .bind(organization_id)
            .bind(&role_id)
            .bind(PgCivil(ts))
            .bind(legacy_role)
            .execute(&mut *tx)
            .await?;
        } else if matches!(legacy_role, "ADMIN" | "EMPLOYEE") {
            let assignment_id = Uuid::new_v4().simple().to_string();
            sqlx::query(r#"INSERT INTO "UserAclRole" (id, "userId", "roleId", "createdAt") VALUES ($1, $2, $3, $4)"#)
                .bind(assignment_id)
                .bind(admin_id)
                .bind(&role_id)
                .bind(PgCivil(ts))
                .execute(&mut *tx)
                .await?;
        }
    }
    Ok(())
}

pub(super) fn sort_order(legacy_role: &str) -> i32 {
    match legacy_role {
        "ADMIN" => 0,
        "MANAGER" => 100,
        "EMPLOYEE" => 200,
        "AUDITOR" => 300,
        _ => 400,
    }
}

pub(super) async fn complete_first_run_setup(
    tx: &mut sqlx::PgConnection,
    input: &crate::setup::FirstRunSetupParsed,
    password_hash: &str,
) -> Result<CompleteOutcome> {
    let setup_row = sqlx::query(
        r#"SELECT "codeHash", "organizationSlug", "completedAt" FROM "FirstRunSetup" WHERE id = $1 FOR UPDATE"#,
    )
    .bind(FIRST_RUN_SETUP_ID)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(setup_row) = setup_row else {
        return Ok(CompleteOutcome::Refused { reason: "closed" });
    };
    let completed: Option<NaiveDateTime> = setup_row.optional_civil("completedAt")?;
    if completed.is_some() || !is_virgin(&mut *tx).await? {
        return Ok(CompleteOutcome::Refused { reason: "closed" });
    }
    let hash: String = setup_row.try_get("codeHash")?;
    if !setup_code_matches(&input.code, &hash) {
        return Ok(CompleteOutcome::Refused { reason: "code" });
    }
    let organization_slug: String = setup_row.try_get("organizationSlug")?;
    let organization_id = Uuid::new_v4().simple().to_string();
    let ts = now_ts();
    let zone: Option<String> = if crate::school::is_school_holiday_zone(&input.school_holidays_zone) {
        Some(input.school_holidays_zone.clone())
    } else {
        None
    };
    sqlx::query(
        r#"INSERT INTO "Organization" (id, name, slug, locale, timezone, "accessMode", settings, "dailyMessagesEnabled", "messagingEnabled", "schoolHolidaysZone", "createdAt", "updatedAt")
           VALUES ($1, $2, $3, $4, $5, $6::text::"OrganizationAccessMode", $7, false, true, $8, $9, $9)"#,
    )
    .bind(&organization_id)
    .bind(&input.organization_name)
    .bind(&organization_slug)
    .bind("fr-FR")
    .bind("Europe/Paris")
    .bind("INTERNAL")
    .bind(json!({"productName": "Tempo", "signature": "Les congés, sans le tableur."}))
    .bind(zone)
    .bind(PgCivil(ts))
    .execute(&mut *tx)
    .await?;
    let year = Utc::now().with_timezone(&chrono_tz::Europe::Paris).year();
    let (site_id, work_schedule_id) = initialize_tenant_configuration(&mut *tx, &organization_id, year).await?;
    let admin_id = Uuid::new_v4().simple().to_string();
    let display_name = crate::people::person_display_name(&input.first_name, Some(&input.last_name));
    sqlx::query(r#"INSERT INTO "User" (id,"organizationId",email,"firstName","lastName","displayName",role,status,"passwordHash","mustChangePassword","isSuperAdmin","siteId","workScheduleId","createdAt","updatedAt")
    VALUES ($1,$2,$3,$4,$5,$6,'ADMIN','ACTIVE',$7,false,false,$8,$9,$10,$10)"#)
    .bind(&admin_id).bind(&organization_id).bind(&input.email).bind(&input.first_name).bind(&input.last_name)
    .bind(display_name).bind(password_hash).bind(&site_id).bind(&work_schedule_id).bind(PgCivil(ts))
    .execute(&mut *tx).await?;
    initialize_roles(&mut *tx, &organization_id, Some(&admin_id)).await?;
    sqlx::query(r#"UPDATE "FirstRunSetup" SET "completedAt" = $2 WHERE id = $1"#)
        .bind(FIRST_RUN_SETUP_ID)
        .bind(PgCivil(ts))
        .execute(&mut *tx)
        .await?;
    notify::audit(
        tx,
        &organization_id,
        Some(&admin_id),
        "setup.first_run_completed",
        "organization",
        &organization_id,
        json!({"createdOrganization":true,"createdAdmin":true}),
    )
    .await?;
    Ok(CompleteOutcome::Ok { organization_id, admin_id })
}

use crate::setup::{FirstRunSetupInput, parse_first_run_setup};
use axum::{Form, response::Redirect};
use maud::html;

/// Seule la commande locale peut armer une base vierge.
pub async fn arm_installation(conf: &Config, hash: &str, slug: &str) -> std::result::Result<ArmOutcome, String> {
    if conf.authority == Authority::Client {
        return Err("L’installation exige l’autorité locale.".into());
    }
    store::serializable(&conf.pool, &(hash, slug), |tx, (hash, slug)| Box::pin(arm_first_run_setup(tx, hash, slug)))
        .await
        .map_err(|p| p.2)
}
async fn state(c: &Config) -> Result<FirstRunState> {
    let mut tx = c.pool.begin().await?;
    get_first_run_state(&mut tx).await
}
pub(super) async fn pending(c: &Config) -> bool {
    matches!(state(c).await, Ok(FirstRunState::Pending))
}

fn form(msg: &str) -> Response {
    pages::layout(
        "Première installation",
        html! {
            h1{"Première installation"}
            @if !msg.is_empty(){p role="alert"{(msg)}}
            form action="/premiere-installation" method="post"{
                section{
                    h2{"Confirmer l’installation"}
                    label{"Code d’installation" input id="installation-code" name="code" type="password" maxlength="64" required autocomplete="one-time-code";}
                    button.secondary id="verify-installation" type="button" hidden{"Vérifier le code"}
                    p id="installation-status" role="status" {}
                }
                section{
                    h2{"Votre organisation"}
                    label{"Nom de l’organisation" input name="organizationName" minlength="2" maxlength="120" required autocomplete="organization";}
                    label{"Vacances scolaires" select name="schoolHolidaysZone"{
                        option value=""{"Ne pas afficher les vacances scolaires"}
                        @for z in crate::school::SCHOOL_HOLIDAY_ZONES{
                            option value=(json!(z.id).as_str().unwrap_or_default()){(z.label)}
                        }
                    }}
                }
                section{
                    h2{"Compte d’administration"}
                    label{"Prénom" input name="firstName" maxlength="80" autocomplete="given-name" required;}
                    label{"Nom" input name="lastName" maxlength="80" autocomplete="family-name" required;}
                    label{"Adresse e-mail" input type="email" name="email" maxlength="200" autocomplete="email" required;}
                    label{"Mot de passe, 10 caractères minimum" input type="password" name="password" minlength="10" maxlength="200" autocomplete="new-password" required;}
                    label{"Confirmation" input type="password" name="passwordConfirmation" minlength="10" maxlength="200" autocomplete="new-password" required;}
                    button type="submit"{"Créer l’organisation et le compte"}
                }
            }
        },
        false,
    )
}
pub(super) async fn page(State(app): State<App>) -> Result<Response> {
    Ok(match state(&app.config).await? {
        FirstRunState::Pending => form(""),
        FirstRunState::Closed => Redirect::to("/login").into_response(),
        FirstRunState::Absent => pages::not_found_with_title("Première installation"),
    })
}
const BAD_CODE: &str =
    "Ce code n’est pas celui de cette installation. Vérifiez-le dans le terminal où Tempo a été installé.";
fn refused() -> Response {
    (StatusCode::UNPROCESSABLE_ENTITY, form(BAD_CODE)).into_response()
}
#[derive(serde::Deserialize)]
pub(super) struct SetupCode {
    code: String,
}

// La prévalidation et la création partagent le même quota. La création revérifie
// le code sous verrou même si le navigateur a déjà reçu une réponse positive.
fn attempt(app: &App, headers: &HeaderMap) -> Result<Option<Response>> {
    let key = limit::key("first-run", &limit::ip(headers), "");
    if let Err(delay) = app.limits.take(key, 10, std::time::Duration::from_secs(900)) {
        return Ok(Some(limited(delay)));
    }
    if app.config.authority == Authority::Client {
        return Err(Problem::unavailable());
    }
    Ok(None)
}
pub(super) async fn verify(
    State(app): State<App>,
    headers: HeaderMap,
    Form(input): Form<SetupCode>,
) -> Result<Response> {
    if let Some(response) = attempt(&app, &headers)? {
        return Ok(response);
    }
    let body = if !crate::setup::is_well_formed_setup_code(&input.code) {
        json!({"ok":false,"error":"Le code d’installation compte 8 lettres et chiffres, par exemple ABCD-EFGH."})
    } else if verify_first_run_code(&mut *app.config.pool.acquire().await?, &input.code).await? {
        json!({"ok":true})
    } else {
        json!({"ok":false,"error":BAD_CODE})
    };
    Ok(Json(body).into_response())
}
pub(super) async fn complete(
    State(app): State<App>,
    headers: HeaderMap,
    Form(raw): Form<FirstRunSetupInput>,
) -> Result<Response> {
    if let Some(response) = attempt(&app, &headers)? {
        return Ok(response);
    }
    let c = &app.config;
    let input = match parse_first_run_setup(&raw) {
        Ok(v) => v,
        Err(e) => return Ok((StatusCode::UNPROCESSABLE_ENTITY, form(&e.message)).into_response()),
    };
    drop(raw);
    if !verify_first_run_code(&mut *c.pool.acquire().await?, &input.code).await? {
        return Ok(if pending(c).await { refused() } else { Redirect::to("/login").into_response() });
    }
    let (input, hash) = tokio::task::spawn_blocking(move || {
        let hash = bcrypt::hash(&input.password, 12);
        (input, hash)
    })
    .await
    .map_err(|_| Problem::internal())?;
    let hash = hash.map_err(|_| Problem::internal())?;
    let outcome = store::serializable(&c.pool, &(input, hash), |tx, (input, hash)| {
        Box::pin(complete_first_run_setup(tx, input, hash))
    })
    .await?;
    Ok(match outcome {
        CompleteOutcome::Refused { reason: "code" } => refused(),
        CompleteOutcome::Refused { .. } => Redirect::to("/login").into_response(),
        CompleteOutcome::Ok { .. } => Redirect::to("/login?installation=terminee").into_response(),
    })
}
