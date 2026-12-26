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
    assert_eq!(get(&app, path, "").await.status, 404);
    let initial = hash_setup_code(&generate_setup_code());
    assert!(arm_installation(&conf, &initial, "invalid slug").await.is_err());
    assert_eq!(arm_installation(&conf, &initial, "premier").await.unwrap(), ArmOutcome::Armed);
    assert_eq!(arm_installation(&conf, &initial, "premier").await.unwrap(), ArmOutcome::AlreadyArmed);
    assert_eq!(get(&app, "/login", "").await.headers[LOCATION], path);
    let code = generate_setup_code();
    let hash = hash_setup_code(&code);
    assert_eq!(arm_installation(&conf, &hash, "premier").await.unwrap(), ArmOutcome::Rearmed);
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
    for _ in 0..7 {
        assert_eq!(attempt().await.status, 303);
    }
    assert_eq!(attempt().await.status, 429);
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
}
