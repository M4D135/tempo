//! À exécuter dans la base jetable juste après les migrations, avant les autres scénarios.
mod support;
use axum::http::header::LOCATION;
use support::*;
use tempo::setup::{generate_setup_code, hash_setup_code};
use tempo::web::{ArmOutcome, arm_installation, router};

#[tokio::test]
#[ignore = "PostgreSQL jetable vierge sur boucle locale uniquement"]
async fn single_first_admin_and_configuration() {
    let url = test_url();
    let conf = config(&url, "300");
    let app = router(config(&url, "300"));
    let db = &conf.pool;
    let path = "/premiere-installation";
    let absent = get(&app, path, "").await;
    assert_eq!(absent.status, 404);
    assert!(absent.body.contains("Page introuvable") && absent.body.contains("href=\"/accueil\""));
    let mut public = config(&url, "300");
    public.public_landing = true;
    let landing = router(public);
    let initial = hash_setup_code(&generate_setup_code());
    assert!(arm_installation(&conf, &initial, "invalid slug").await.is_err());
    assert_eq!(arm_installation(&conf, &initial, "premier").await.unwrap(), ArmOutcome::Armed);
    assert_eq!(arm_installation(&conf, &initial, "premier").await.unwrap(), ArmOutcome::AlreadyArmed);
    assert_eq!(get(&app, "/login", "").await.headers[LOCATION], path);
    assert_eq!(get(&landing, "/", "").await.headers[LOCATION], path);
    let code = generate_setup_code();
    let hash = hash_setup_code(&code);
    assert_eq!(arm_installation(&conf, &hash, "premier").await.unwrap(), ArmOutcome::Rearmed);
    let verify = "/premiere-installation/verifier";
    let check = |value: &str| post(&app, verify, "", format!("code={value}"));
    assert_eq!(check("").await.json()["ok"], false);
    let valid = check(&code).await;
    assert_eq!(valid.status, 200);
    assert_eq!(valid.json(), serde_json::json!({"ok": true}));
    assert!(!valid.body.contains(&code));
    assert!(get(&app, path, "").await.body.contains("verify-installation"));
    let pw = id();
    let form = |code: &str| {
        format!(
            "code={code}&organizationName=Initiale&schoolHolidaysZone=A&firstName=Anne&lastName=Dupont&email=admin%40example.invalid&password={pw}&passwordConfirmation={pw}"
        )
    };
    let failed = post(&app, path, "", form("")).await;
    assert_eq!(failed.status, 422);
    assert!(!failed.body.contains(&pw));
    let attempt = || post(&app, path, "", form(&code));
    let (a, b) = tokio::join!(attempt(), attempt());
    assert_eq!((a.status, b.status), (303, 303));
    let mut targets = [a.headers[LOCATION].to_str().unwrap(), b.headers[LOCATION].to_str().unwrap()];
    targets.sort();
    assert_eq!(targets, ["/login", "/login?installation=terminee"]);
    assert_eq!(arm_installation(&conf, &initial, "autre").await.unwrap(), ArmOutcome::AlreadyCompleted);
    assert_eq!(get(&app, path, "").await.headers[LOCATION], "/login");
    assert_eq!(check(&code).await.json()["ok"], false);
    let counts=sqlx::query_as::<_,(i64,i64,i64,i64,i64,i64,i64,i64,i64,i64)>(r#"SELECT
    (SELECT count(*) FROM "Organization" WHERE "schoolHolidaysZone"='A'),
    (SELECT count(*) FROM "User" WHERE role='ADMIN' AND NOT "isSuperAdmin"),
    (SELECT count(*) FROM "UserAclRole"), (SELECT count(*) FROM "AclRole"),
    (SELECT count(*) FROM "DailyMessage"),(SELECT count(*) FROM "Holiday"),
    (SELECT count(*) FROM "WorkScheduleDay"),(SELECT count(*) FROM "LeavePolicy"),
    (SELECT count(*) FROM "LeaveBalanceAccount"),(SELECT count(*) FROM "AuditEvent" WHERE action='setup.first_run_completed')"#).fetch_one(db).await.unwrap();
    assert_eq!(counts, (1, 1, 2, 4, 72, 22, 7, 8, 0, 1));
    let login = post(&app, "/login", "", format!("email=admin%40example.invalid&password={pw}")).await;
    assert_eq!(login.status, 303);
    let profile = get(&app, "/api/v1/me", &login.cookie()).await;
    assert_eq!(profile.status, 200);
    assert!(!profile.json().is_null());
    // Trois vérifications du code, un formulaire invalide et deux envois concurrents
    // ont consommé six des dix essais communs aux deux routes.
    for _ in 6..10 {
        assert_eq!(attempt().await.status, 303);
    }
    assert_eq!(attempt().await.status, 429);
    assert_eq!(check(&code).await.status, 429);
    sqlx::query(
        r#"UPDATE "LeavePolicy" p SET "accrualRate"=1.5 FROM "LeaveType" l WHERE l.id=p."leaveTypeId" AND l.code='CP'"#,
    )
    .execute(db)
    .await
    .unwrap();
    let (a, b) = tokio::join!(tempo::web::monthly_job(&conf), tempo::web::monthly_job(&conf));
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_eq!((a.0 + b.0, a.1 + b.1, a.2 + b.2), (1, 1, 0));
    assert_eq!(tempo::web::monthly_job(&conf).await.unwrap(), (0, 1, 0));
    let monthly: (i64, f64) =
        sqlx::query_as(r#"SELECT count(*),sum(quantity)::float8 FROM "LeaveBalanceTransaction" WHERE type='ACCRUAL'"#)
            .fetch_one(db)
            .await
            .unwrap();
    assert_eq!(monthly, (1, 1.5));
    let history = || {
        sqlx::query_as::<_,(i64,i64)>(r#"SELECT count(*) FILTER(WHERE job='accrual' AND status='SUCCEEDED'),count(*) FILTER(WHERE job='retention') FROM "JobRun""#).fetch_one(db)
    };
    assert_eq!(history().await.unwrap(), (3, 0));
    let simulation = tempo::web::retention_job(&conf, true).await.unwrap();
    assert_eq!(history().await.unwrap(), (3, 0));
    assert_eq!(simulation["purged"], 0);
    let purge = tempo::web::retention_job(&conf, false).await.unwrap();
    assert_eq!(purge["purged"], 0);
    assert_eq!(history().await.unwrap(), (3, 1));

    let when = "2035-11-02T10:00:00Z".parse::<chrono::DateTime<_>>().unwrap();
    let run = || tempo::web::reminders_job(&conf, when);
    let (a, b) = tokio::join!(run(), run());
    let sent = a.unwrap()["sent"].as_i64().unwrap() + b.unwrap()["sent"].as_i64().unwrap();
    assert!(sent >= 2);
    let again = run().await.unwrap();
    assert_eq!(again["sent"], 0);
    assert_eq!(again["skipped"], sent);
    let kinds=sqlx::query_as::<_,(i64,i64)>(r#"SELECT count(*) FILTER(WHERE type='holiday_year_missing'), count(*) FILTER(WHERE type='exercise_not_funded') FROM "Notification""#).fetch_one(db).await.unwrap();
    assert_eq!(kinds, (1, sent - 1));

    let failure = |unit: &'static str| tempo::web::failure_job(&conf, unit, when);
    for unit in ["tempo-.service", "other.service", "tempo-a.service extra", "tempo-A.service"] {
        assert!(failure(unit).await.is_err());
    }
    let first = failure("tempo-reminders.service").await.unwrap();
    assert!(first.fallback);
    assert_eq!(first.created, 1);
    assert_eq!(failure("tempo-reminders.service").await.unwrap().created, 0);
    let cookie = login.cookie();
    let admin = get(&app, "/admin", &cookie).await;
    assert_eq!(admin.status, 200);
    assert!(!admin.body.contains("/admin/taches"));
    let path = "/admin/taches";
    assert_eq!(get(&app, path, &cookie).await.status, 403);
    let form = |job: &str, confirm: bool| {
        format!("job={job}&enabled=true&expectedEnabled=false&expectedActive=false&confirmed={confirm}")
    };
    assert_eq!(post(&app, path, &cookie, form("reminders", true)).await.status, 403);
    sqlx::query(r#"UPDATE "User" SET "isSuperAdmin"=true WHERE email='admin@example.invalid'"#)
        .execute(db)
        .await
        .unwrap();
    let after = failure("tempo-accrual.service").await.unwrap();
    assert!(!after.fallback);
    assert_eq!(after.created, 1);
    sqlx::query(r#"INSERT INTO "JobRun"(id,job,"startedAt","finishedAt",status,"errorCode") VALUES($1,'reminders',NOW(),NOW(),'FAILED','Error')"#).bind(id()).execute(db).await.unwrap();
    // Aucune interrogation de systemd pendant les tests, même sur un hôte Linux configuré.
    if !cfg!(target_os = "linux") || std::env::var("TEMPO_JOB_CONTROL").as_deref() != Ok("systemd") {
        let admin = get(&app, "/admin", &cookie).await;
        assert!(admin.body.contains("/admin/taches"));
        assert!(admin.body.contains("tempo-reminders.service"));
        let page = get(&app, path, &cookie).await;
        assert_eq!(page.status, 200);
        assert!(page.body.contains("Horaires de référence") && page.body.contains("Tous les jours à 04h05"));
        assert!(page.body.contains("premier jour de son nouvel exercice"));
        assert!(!page.body.contains("1er janvier à 02h00"));
        assert!(!page.body.contains("name=\"expectedActive\""));
        for (job, confirmed, status) in [
            ("../reminders", true, 422),
            ("reminders", false, 422),
            ("backup-offsite", true, 422),
            ("reminders", true, 503),
        ] {
            assert_eq!(post(&app, path, &cookie, form(job, confirmed)).await.status, status);
        }
    }
    reset_authorization(&url, &conf, &cookie, &pw).await;
    sqlx::query(r#"UPDATE "User" SET "isSuperAdmin"=false WHERE email='admin@example.invalid'"#)
        .execute(db)
        .await
        .unwrap();

    let departed = id();
    sqlx::query(r#"INSERT INTO "User"(id,"organizationId",email,"firstName","lastName",status,"updatedAt")
      SELECT $1,"organizationId",$1,'Ancien','Compte','DISABLED',now() FROM "User" WHERE email='admin@example.invalid'"#)
      .bind(&departed).execute(db).await.unwrap();
    let result = tempo::web::offboarding_job(&conf).await.unwrap();
    assert_eq!(result["pending"], 1);
    assert_eq!(result["ok"], 1);
    assert_eq!(tempo::web::offboarding_job(&conf).await.unwrap()["pending"], 0);
    assert!(
        sqlx::query_scalar::<_, bool>(r#"SELECT "offboardingProcessedAt" IS NOT NULL FROM "User" WHERE id=$1"#)
            .bind(&departed)
            .fetch_one(db)
            .await
            .unwrap()
    );

    maintenance(&url, db, &departed).await;
    host_preparation(&url, &conf).await;
}
async fn host_preparation(url: &str, conf: &tempo::web::Config) {
    use tempo::web::migrate_identity_host;
    let db = &conf.pool;
    assert!(migrate_identity_host(conf, true).await.is_err());
    let host = tempo::web::Config::from_values(|key| {
        match key {
            "DATABASE_URL" => url,
            "TEMPO_ENV" => "dev",
            "APP_BASE_URL" => "http://localhost:3000",
            "TEMPO_IDENTITY_AUTHORITY" => "shared",
            "TEMPO_IDENTITY_AUTHORITY_HOST" => "true",
            _ => "",
        }
        .into()
    })
    .unwrap();
    let linked = id();
    let conflict = id();
    for person in [&linked, &conflict] {
        sqlx::query(r#"INSERT INTO "User"(id,"organizationId",email,"firstName","lastName","passwordHash","updatedAt")
           SELECT $1,"organizationId",$1,'Migration','Test',"passwordHash",now() FROM "User" WHERE email='admin@example.invalid'"#)
            .bind(person).execute(db).await.unwrap();
        sqlx::query(
            r#"INSERT INTO "IdentitySubject"(id,email,"passwordHash","updatedAt")
         SELECT id,email,CASE WHEN $2 THEN "passwordHash" ELSE NULL END,now() FROM "User" WHERE id=$1"#,
        )
        .bind(person)
        .bind(person == &linked)
        .execute(db)
        .await
        .unwrap();
    }
    let count = || {
        sqlx::query_scalar::<_, i64>(r#"SELECT count(*) FROM "User" WHERE "identitySubjectId" IS NOT NULL"#)
            .fetch_one(db)
    };
    let preview = migrate_identity_host(&host, true).await.unwrap();
    assert_eq!((preview.scanned, preview.migrated, preview.already_linked, preview.conflicts), (3, 1, 1, 1));
    assert_eq!(count().await.unwrap(), 0);
    let written = migrate_identity_host(&host, false).await.unwrap();
    assert_eq!((written.migrated, written.already_linked, written.failed, written.conflicts), (1, 1, 0, 1));
    assert_eq!(count().await.unwrap(), 2);
    let retry = migrate_identity_host(&host, false).await.unwrap();
    assert_eq!((retry.scanned, retry.conflicts), (1, 1));
}
async fn reset_authorization(url: &str, conf: &tempo::web::Config, cookie: &str, pw: &str) {
    let db = &conf.pool;
    let path = "/admin/systeme";
    let config_for = |enabled: &str| {
        router(
            tempo::web::Config::from_values(|key| {
                match key {
                    "DATABASE_URL" => url,
                    "TEMPO_ENV" => "dev",
                    "APP_BASE_URL" => "http://localhost:3000",
                    "TEMPO_RESET_ENABLED" => enabled,
                    "TEMPO_RESET_RELEASE" => "0123456789abcdef0123456789abcdef01234567",
                    _ => "",
                }
                .into()
            })
            .unwrap(),
        )
    };
    let off = get(&config_for("0"), path, cookie).await;
    assert_eq!(off.status, 200);
    assert!(off.body.contains("désarmée") && !off.body.contains("planDigest"));
    assert!(off.body.contains("Ce qui disparaîtra") && off.body.contains("Première confirmation"));
    assert!(off.body.contains("value=\"prepare\" disabled"));
    let app = config_for("1");
    let inspect = || get(&app, path, cookie);
    let digest =
        |r: &Reply| r.body.split("name=\"planDigest\" value=\"").nth(1).unwrap().split('"').next().unwrap().to_string();
    let page = inspect().await;
    assert_eq!(page.status, 200);
    let target = url::Url::parse(url).unwrap().path().trim_start_matches('/').to_owned();
    let prepare = |plan: String, pass: &str| {
        post(
            &app,
            path,
            cookie,
            format!("action=prepare&password={pass}&confirmation=dev%3A{target}&planDigest={plan}"),
        )
    };
    assert_eq!(prepare(digest(&page), &id()).await.status, 403);
    sqlx::query(r#"UPDATE "Organization" SET name='Changement'"#).execute(db).await.unwrap();
    let stale = prepare(digest(&page), pw).await;
    assert_eq!(stale.status, 409);
    assert_eq!(stale.json()["code"], "reset_stale_plan");
    let fresh = inspect().await;
    let prepared = prepare(digest(&fresh), pw).await;
    assert_eq!(prepared.status, 200);
    assert!(prepared.body.contains("Autorisation préparée") && !prepared.body.contains(pw));
    let (request, nonce) = sqlx::query_as::<_, (String, String)>(
        r#"SELECT id,"nonceHash" FROM "EnvironmentResetRequest" WHERE status='prepared'"#,
    )
    .fetch_one(db)
    .await
    .unwrap();
    assert!(prepared.body.contains(&request) && !prepared.body.contains(&nonce));
    let current = get(&app, &format!("{path}?requestId={request}"), cookie).await;
    assert!(current.body.contains("Autorisation en attente") && !current.body.contains("usage unique"));
    let cancel = post(&app, path, cookie, format!("action=cancel&requestId={request}")).await;
    assert_eq!(cancel.status, 200);
    assert!(cancel.body.contains("Autorisation annulée"));
    assert_eq!(sqlx::query_scalar::<_, i64>(r#"SELECT count(*) FROM "User""#).fetch_one(db).await.unwrap(), 1);
    sqlx::query(r#"CREATE TABLE "Unclassified" (id text)"#).execute(db).await.unwrap();
    let refused = inspect().await;
    sqlx::query(r#"DROP TABLE "Unclassified""#).execute(db).await.unwrap();
    assert_eq!(refused.status, 409);
    assert_eq!(refused.json()["code"], "reset_inventory");
}

async fn maintenance(url: &str, db: &sqlx::PgPool, departed: &str) {
    async fn run(url: &str, args: &[&str], ok: bool) -> serde_json::Value {
        let ephemeral = id();
        let process = tokio::process::Command::new(env!("CARGO_BIN_EXE_tempo"))
            .args(args)
            .env_clear()
            .env("DATABASE_URL", url)
            .env("TEMPO_ENV", "dev")
            .env("TEMPO_RESET_PASSWORD", &ephemeral)
            .output()
            .await
            .unwrap();
        assert_eq!(process.status.success(), ok, "{}", args[0]);
        for bytes in [&process.stdout, &process.stderr] {
            assert!(!String::from_utf8_lossy(bytes).contains(&ephemeral))
        }
        if ok { serde_json::from_slice(&process.stdout).unwrap() } else { serde_json::Value::Null }
    }
    run(url, &["dev-allocate", "--year", "0000"], false).await;
    for expected in [1, 0] {
        let v = run(url, &["dev-allocate", "--year", "2040"], true).await;
        assert_eq!(v["allocated"], expected);
    }
    let report = run(url, &["import-dictions"], true).await;
    assert_eq!(report["total"], 859);
    assert!(report["created"].as_u64().unwrap() > 700);
    let next = run(url, &["import-dictions"], true).await;
    assert_eq!(next["created"], 0);
    assert_eq!(next["skipped"], 859);
    let reset = run(url, &["reset-non-admin-passwords"], true).await;
    assert_eq!(reset["reset"], 1);
    let changed = sqlx::query_scalar::<_, String>(r#"SELECT id FROM "User" WHERE "mustChangePassword""#)
        .fetch_all(db)
        .await
        .unwrap();
    assert_eq!(changed, [departed]);
}
