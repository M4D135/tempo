//! Les requêtes traversent le routeur de production en mémoire, sans socket HTTP.
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{HeaderMap, Request, header},
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use tempo::web::{Config, router};
use tower::ServiceExt;
use url::Url;
use uuid::Uuid;

fn config(db: &str, limit: &str) -> Config {
    Config::from_values(|key| {
        match key {
            "DATABASE_URL" => db,
            "TEMPO_ENV" => "dev",
            "APP_BASE_URL" => "http://localhost:3000",
            "API_RATE_LIMIT_MAX" => limit,
            _ => "",
        }
        .into()
    })
    .unwrap()
}
struct Reply {
    status: u16,
    headers: HeaderMap,
    body: String,
}
impl Reply {
    fn json(&self) -> Value {
        serde_json::from_str(&self.body).expect("Réponse JSON")
    }
    fn cookie(&self) -> String {
        self.headers[header::SET_COOKIE].to_str().unwrap().split(';').next().unwrap().to_string()
    }
}
async fn send(app: &Router, uri: &str, cookie: &str, form: Option<String>, origin: Option<&str>) -> Reply {
    let mut req = Request::builder().uri(uri).header("host", "localhost:3000");
    if let Some(origin) = origin {
        req = req.header(header::ORIGIN, origin)
    }
    if !cookie.is_empty() {
        req = req.header(header::COOKIE, cookie)
    }
    if form.is_some() {
        let content = if form.as_deref().is_some_and(|s| s.starts_with('{')) {
            "application/json"
        } else {
            "application/x-www-form-urlencoded"
        };
        req = req.method("POST").header(header::CONTENT_TYPE, content)
    }
    let response = app.clone().oneshot(req.body(Body::from(form.unwrap_or_default())).unwrap()).await.unwrap();
    let (meta, body) = response.into_parts();
    assert_eq!(meta.headers["x-request-id"].len(), 24);
    assert_eq!(meta.headers[header::CACHE_CONTROL], "no-store");
    let bytes = to_bytes(body, 1024 * 1024).await.unwrap();
    Reply { status: meta.status.as_u16(), headers: meta.headers, body: String::from_utf8(bytes.to_vec()).unwrap() }
}
async fn get(app: &Router, path: &str, cookie: &str) -> Reply {
    send(app, path, cookie, None, None).await
}
async fn post(app: &Router, path: &str, cookie: &str, form: String) -> Reply {
    send(app, path, cookie, Some(form), Some("http://localhost:3000")).await
}

#[tokio::test]
async fn readiness_csrf_and_anonymous_budgets() {
    let app = router(config("postgres://127.0.0.1/tempo_rust_test", "1"));
    for _ in 0..3 {
        let r = get(&app, "/api/ready", "").await;
        assert_eq!(r.json()["status"], "ready");
        assert_eq!(r.headers["x-tempo-environment"], "dev");
    }
    let r = get(&app, "/api/v1/me", "").await;
    assert_eq!(r.status, 401);
    assert_eq!(r.headers[header::CONTENT_TYPE], "application/problem+json; charset=utf-8");
    assert_eq!(r.json()["detail"], "Authentification requise.");
    let limited = get(&app, "/api/v1/me", "tempo_session=invented").await;
    assert_eq!(limited.status, 429);
    assert!(limited.headers.contains_key(header::RETRY_AFTER));
    assert_eq!(get(&app, "/api/v1/me/balances", "").await.status, 401);
    for origin in ["https://example.invalid", "null", "file:///"] {
        let r = send(&app, "/logout", "", Some(String::new()), Some(origin)).await;
        assert_eq!(r.status, 403);
    }
    assert_eq!(get(&app, "/accueil", "").await.headers[header::LOCATION], "/login");
    let page = get(&app, "/login", "").await;
    assert!(page.body.contains("autocomplete=\"current-password\""));
    assert!(!page.body.contains("<script"));
}
fn id() -> String {
    Uuid::new_v4().simple().to_string()
}
async fn fixture(db: &PgPool, user: &str, org: &str, password: &str) {
    let hash = bcrypt::hash(password, 4).unwrap();
    sqlx::query(r#"INSERT INTO "Organization"(id,slug,name,"updatedAt") VALUES($1,$1,'Équipe',now())"#)
        .bind(org)
        .execute(db)
        .await
        .unwrap();
    sqlx::query(r#"INSERT INTO "User"(id,"organizationId",email,"firstName","lastName","passwordHash","updatedAt") VALUES ($1,$2,$1,'<script>test</script>','Paris',$3,now())"#)
        .bind(user).bind(org).bind(hash).execute(db).await.unwrap();
    sqlx::query(r#"INSERT INTO "LeaveType"(id,"organizationId",code,label) VALUES($1,$1,'CP','Congés payés')"#)
        .bind(org)
        .execute(db)
        .await
        .unwrap();
    let period = chrono::Utc::now().with_timezone(&chrono_tz::Europe::Paris).format("%Y").to_string();
    sqlx::query(r#"INSERT INTO "LeaveBalanceAccount"(id,"userId","leaveTypeId","periodStart","periodEnd") VALUES($1,$1,$2,$3,$4)"#)
        .bind(user).bind(org).bind(format!("{period}-01-01")).bind(format!("{period}-12-31")).execute(db).await.unwrap();
    sqlx::query(r#"INSERT INTO "LeaveBalanceTransaction"(id,"accountId",type,quantity,"effectiveDate") VALUES($1,$2,'ALLOCATION',12.5,$3),($4,$2,'RESERVATION',-1,$3)"#)
        .bind(id()).bind(user).bind(format!("{period}-01-01")).bind(id()).execute(db).await.unwrap();
    sqlx::query(r#"INSERT INTO "LeaveRequest"(id,"organizationId","userId","leaveTypeId","startDate","endDate","chargedQuantity","updatedAt","privateReason") VALUES($1,$2,$1,$2,'2031-02-11','2031-02-11',1,now(),'raison confidentielle')"#)
        .bind(user).bind(org).execute(db).await.unwrap();
    sqlx::query(r#"INSERT INTO "Notification"(id,"userId",type,title) VALUES($1,$1,'INFO','Test')"#)
        .bind(user)
        .execute(db)
        .await
        .unwrap();
}
fn test_url() -> String {
    let url = std::env::var("DATABASE_URL").expect("Base jetable locale requise");
    let parsed = Url::parse(&url).unwrap();
    assert!(
        parsed.host_str() == Some("127.0.0.1")
            && parsed.path() == "/tempo_rust_test"
            && parsed.port().is_some_and(|p| p != 5432)
            && parsed.query().is_none()
    );
    url
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn postgres_http() {
    let url = test_url();
    let c = config(&url, "300");
    let db = c.pool.clone();
    assert_eq!(tempo::migrations::apply(&db).await.unwrap(), 0);
    let app = router(c);
    assert_eq!(get(&app, "/api/health", "").await.json()["status"], "ok");
    let (a, b, org, foreign, pw) = (id(), id(), id(), id(), id());
    fixture(&db, &a, &org, &pw).await;
    fixture(&db, &b, &foreign, &pw).await;
    for o in [&org, &foreign] {
        sqlx::query(r#"INSERT INTO "AclRole"(id,"organizationId",name,"updatedAt") VALUES($1,$1,$1,now())"#)
            .bind(o)
            .execute(&db)
            .await
            .unwrap();
        sqlx::query(r#"INSERT INTO "UserAclRole"(id,"userId","roleId") VALUES($1,$2,$1)"#)
            .bind(o)
            .bind(&a)
            .execute(&db)
            .await
            .unwrap();
    }
    let login = || post(&app, "/login", "", format!("email={a}&password={pw}"));
    let first = login().await;
    assert_eq!(first.status, 303);
    let value = first.headers[header::SET_COOKIE].to_str().unwrap();
    assert!(value.contains("HttpOnly") && value.contains("SameSite=Lax") && !value.contains("; Secure"));
    let cookie = first.cookie();
    let token = cookie.split_once('=').unwrap().1;
    let stored: String =
        sqlx::query_scalar(r#"SELECT id FROM "Session" WHERE "userId"=$1"#).bind(&a).fetch_one(&db).await.unwrap();
    assert!(stored == format!("{:x}", Sha256::digest(token)));
    let me = get(&app, "/api/v1/me", &cookie).await;
    assert_eq!(me.status, 200);
    assert!(!me.body.contains("password") && !me.body.contains(&foreign));
    assert_eq!(me.json()["roles"].as_array().unwrap().len(), 1);
    let balances = get(&app, &format!("/api/v1/me/balances?userId={b}"), &cookie).await;
    assert_eq!(balances.status, 200);
    let item = &balances.json()["items"][0];
    assert_eq!(item["leaveType"]["id"], org);
    assert_eq!(item["available"], 11.5);
    assert_eq!(item["reserved"], 1.0);
    let inbox = get(&app, "/api/v1/me/counters", &cookie).await;
    assert_eq!(inbox.status, 200);
    assert_eq!(inbox.json()["unreadNotifications"], 1);
    let list = get(&app, &format!("/api/v1/leave-requests?organizationId={foreign}&pageSize=999"), &cookie).await;
    assert_eq!(list.status, 200);
    assert!(!list.body.contains("confidentielle"));
    assert_eq!(list.json()["total"], 1);
    assert_eq!(list.json()["items"][0]["id"], a);
    assert_eq!(list.json()["pageSize"], 100);
    assert_eq!(get(&app, "/api/v1/leave-requests?status=APPROVED", &cookie).await.json()["total"], 0);
    let home = get(&app, "/accueil", &cookie).await;
    assert_eq!(home.status, 200);
    assert!(home.body.contains("&lt;script&gt;") && !home.body.contains("<script>"));
    let other = login().await.cookie();
    sqlx::query(r#"UPDATE "User" SET "mustChangePassword"=true WHERE id=$1"#).bind(&a).execute(&db).await.unwrap();
    assert_eq!(get(&app, "/api/v1/me", &cookie).await.status, 403);
    assert_eq!(get(&app, "/accueil", &cookie).await.headers[header::LOCATION], "/mot-de-passe-provisoire");
    let new_pw = id();
    assert_eq!(
        post(&app, "/mot-de-passe-provisoire", &cookie, format!("current={pw}&next={new_pw}&confirm={new_pw}"))
            .await
            .status,
        303
    );
    assert_eq!(get(&app, "/api/v1/me", &other).await.status, 401);
    assert_eq!(get(&app, "/api/v1/me", &cookie).await.status, 200);
    assert_eq!(post(&app, "/logout", &cookie, String::new()).await.status, 303);
    assert_eq!(get(&app, "/api/v1/me", &cookie).await.status, 401);
    assert!(!login().await.headers.contains_key(header::SET_COOKIE));
    let active = post(&app, "/login", "", format!("email={a}&password={new_pw}")).await.cookie();
    sqlx::query(r#"UPDATE "User" SET "deletedAt"=now() WHERE id=$1"#).bind(&a).execute(&db).await.unwrap();
    assert_eq!(get(&app, "/api/v1/me", &active).await.status, 401);
    let n: i64 = sqlx::query_scalar(r#"SELECT count(*) FROM "Session" WHERE "userId"=$1"#)
        .bind(&a)
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(n, 0);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn messaging_and_notifications() {
    let c = config(&test_url(), "300");
    let db = c.pool.clone();
    let app = router(c);
    let (a, b, peer, org, foreign, pw) = (id(), id(), id(), id(), id(), id());
    fixture(&db, &a, &org, &pw).await;
    fixture(&db, &b, &foreign, &pw).await;
    sqlx::query(
        r#"INSERT INTO "User"(id,"organizationId",email,"firstName","lastName","passwordHash","updatedAt")
        SELECT $1,"organizationId",$1,'Marie','Durand',"passwordHash",now() FROM "User" WHERE id=$2"#,
    )
    .bind(&peer)
    .bind(&a)
    .execute(&db)
    .await
    .unwrap();
    let login = |user: &str| post(&app, "/login", "", format!("email={user}&password={pw}"));
    let ca = login(&a).await.cookie();
    let cb = login(&b).await.cookie();
    let cp = login(&peer).await.cookie();
    let form = |recipient: &str| format!("recipientId={recipient}&subject=Rappel&body=Confidentiel");
    let compose = "/messagerie/envoyer";
    assert!(!get(&app, compose, &ca).await.body.contains(&b));
    assert_eq!(post(&app, compose, &ca, form(&b)).await.status, 404);
    assert_eq!(post(&app, compose, &ca, form(&peer)).await.status, 303);
    let message: String = sqlx::query_scalar(
        r#"SELECT id FROM "Message" WHERE "organizationId"=$1 AND "senderId"=$2 AND "recipientId"=$3"#,
    )
    .bind(&org)
    .bind(&a)
    .bind(&peer)
    .fetch_one(&db)
    .await
    .unwrap();
    let audit: Value =
        sqlx::query_scalar(r#"SELECT data FROM "AuditEvent" WHERE "subjectId"=$1 AND action='message.send'"#)
            .bind(&message)
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(audit, serde_json::json!({"recipientId":peer,"hasSubject":true}));
    let notification: String =
        sqlx::query_scalar(r#"SELECT id FROM "Notification" WHERE "sourceKey"=$1 AND "userId"=$2"#)
            .bind(format!("message:{message}"))
            .bind(&peer)
            .fetch_one(&db)
            .await
            .unwrap();
    assert!(get(&app, "/messagerie", &cp).await.body.contains("Confidentiel"));
    assert!(get(&app, "/notifications", &cp).await.body.contains("Confidentiel"));
    assert_eq!(get(&app, &format!("/messagerie/{a}"), &cb).await.status, 404);
    assert_eq!(post(&app, "/messagerie", &cb, format!("action=delete&id={message}")).await.status, 404);
    let counters = "/api/v1/me/counters";
    assert_eq!(get(&app, counters, &cp).await.json()["unreadMessages"], 1);
    let open = format!("action=open&id={notification}");
    assert_eq!(post(&app, "/notifications", &cb, open.clone()).await.headers[header::LOCATION], "/notifications");
    assert_eq!(get(&app, counters, &cp).await.json()["unreadNotifications"], 1);
    assert_eq!(post(&app, "/notifications", &cp, open).await.headers[header::LOCATION], "/messagerie");
    assert_eq!(post(&app, "/messagerie", &cp, format!("action=thread&id={a}")).await.status, 303);
    assert_eq!(get(&app, counters, &cp).await.json()["unreadMessages"], 0);
    sqlx::query(r#"INSERT INTO "UserPermissionOverride"(id,"userId",permission,effect,"updatedAt") VALUES($1,$1,'message.send','DENY',now())"#).bind(&a).execute(&db).await.unwrap();
    assert_eq!(post(&app, compose, &ca, form(&peer)).await.status, 403);
    sqlx::query(r#"INSERT INTO "OrganizationFeatureConfig"(id,"organizationId","values","updatedAt") VALUES($1,$1,'{"messaging":false}',now())"#).bind(&org).execute(&db).await.unwrap();
    assert_eq!(post(&app, compose, &cp, form(&a)).await.status, 403);
    assert!(get(&app, &format!("/messagerie/{a}"), &cp).await.body.contains("Confidentiel"));
    assert_eq!(post(&app, "/messagerie", &cp, format!("action=delete&id={message}")).await.status, 303);
    assert!(!get(&app, "/messagerie", &cp).await.body.contains("Confidentiel"));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn create_personal_draft() {
    use serde_json::json;
    let c = config(&test_url(), "300");
    let db = c.pool.clone();
    let app = router(c);
    let (a, b, org, foreign, pw) = (id(), id(), id(), id(), id());
    fixture(&db, &a, &org, &pw).await;
    fixture(&db, &b, &foreign, &pw).await;
    let cookie = post(&app, "/login", "", format!("email={a}&password={pw}")).await.cookie();
    let endpoint = "/api/v1/leave-requests";
    let write = |v: Value| post(&app, endpoint, &cookie, v.to_string());
    let mut body =
        json!({"leaveTypeId":org,"startDate":"2030-04-08","endDate":"2030-04-10","privateReason":"confidentiel"});
    assert_eq!(post(&app, endpoint, "", body.to_string()).await.status, 401);
    assert_eq!(
        send(&app, endpoint, &cookie, Some(body.to_string()), Some("https://example.invalid")).await.status,
        403
    );
    assert_eq!(get(&app, "/poser", &cookie).await.status, 200);
    assert_eq!(write(body.clone()).await.json()["code"], "holiday_calendar_missing");
    sqlx::query(r#"INSERT INTO "HolidayCalendar"(id,"organizationId",name) VALUES($1,$1,'Métropole')"#)
        .bind(&org)
        .execute(&db)
        .await
        .unwrap();
    assert_eq!(write(body.clone()).await.json()["code"], "holiday_year_missing");
    sqlx::query(r#"INSERT INTO "Holiday"(id,"holidayCalendarId",date,name) VALUES($1,$1,'2030-04-09','Jour de test')"#)
        .bind(&org)
        .execute(&db)
        .await
        .unwrap();
    for (field, v, code) in [
        ("leaveTypeId", foreign.as_str(), "not_found"),
        ("backupUserId", &b, "not_found"),
        ("backupUserId", &a, "invalid_backup"),
        ("startDate", "2030-02-29", "validation"),
        ("startPart", "MORNING", "invalid_parts"),
        ("endDate", "2030-04-07", "invalid_range"),
    ] {
        let mut bad = body.clone();
        bad[field] = json!(v);
        assert_eq!(write(bad).await.json()["code"], code);
    }
    body["startPart"] = json!("AFTERNOON");
    let reply = write(body.clone()).await;
    assert_eq!(reply.status, 201);
    assert!(!reply.body.contains("confidentiel"));
    let data = reply.json();
    assert_eq!(data["status"], "DRAFT");
    assert_eq!(data["version"], 1);
    let row = sqlx::query_as::<_, (f64, i64)>(
        r#"SELECT r."chargedQuantity"::float8, count(e.id) FROM "LeaveRequest" r
       JOIN "LeaveRequestEvent" e ON e."requestId"=r.id AND e.type='created' AND e."actorId"=r."userId"
       WHERE r.id=$1 AND r."userId"=$2 AND r."organizationId"=$3 AND r."privateReason"='confidentiel' GROUP BY r.id"#,
    )
    .bind(data["id"].as_str().unwrap())
    .bind(&a)
    .bind(&org)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(row, (1.5, 1));
    assert_eq!(post(&app,"/poser",&cookie,format!("leaveTypeId={org}&startDate=2030-04-08&endDate=2030-04-08&startPart=MORNING&endPart=MORNING&backupUserId=")).await.status,303);
    sqlx::query(r#"INSERT INTO "Team"(id,"organizationId",name) VALUES($1,$1,'Équipe')"#)
        .bind(&org)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query(r#"UPDATE "User" SET "primaryTeamId"=$1 WHERE id=$2"#).bind(&org).bind(&a).execute(&db).await.unwrap();
    sqlx::query(r#"INSERT INTO "TeamFeatureConfig"(id,"teamId","organizationId",overrides,"updatedAt") VALUES($1,$1,$1,'{"leave_requests":false}',now())"#).bind(&org).execute(&db).await.unwrap();
    assert_eq!(write(body.clone()).await.json()["code"], "feature_disabled");
    assert_eq!(get(&app, endpoint, &cookie).await.status, 200);
    assert_eq!(get(&app, "/poser", &cookie).await.status, 403);
    sqlx::query(r#"INSERT INTO "UserPermissionOverride"(id,"userId",permission,"updatedAt") VALUES($1,$1,'request.create.self',now())"#).bind(&a).execute(&db).await.unwrap();
    assert_eq!(write(body).await.json()["code"], "forbidden");
    let events: i64 =
        sqlx::query_scalar(r#"SELECT count(*) FROM "LeaveRequestEvent" WHERE "actorId"=$1 AND type='created'"#)
            .bind(&a)
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(events, 2);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn access_and_private_reason_audit() {
    let c = config(&test_url(), "300");
    let db = c.pool.clone();
    let app = router(c);
    let (a, b, reader, org, foreign, pw) = (id(), id(), id(), id(), id(), id());
    fixture(&db, &a, &org, &pw).await;
    fixture(&db, &b, &foreign, &pw).await;
    sqlx::query(
        r#"INSERT INTO "User"(id,"organizationId",email,"firstName","lastName","passwordHash","updatedAt")
        SELECT $1,"organizationId",$1,'Marie','Durand',"passwordHash",now() FROM "User" WHERE id=$2"#,
    )
    .bind(&reader)
    .bind(&a)
    .execute(&db)
    .await
    .unwrap();
    let login = |user: &str| post(&app, "/login", "", format!("email={user}&password={pw}"));
    let owner = login(&a).await.cookie();
    let third = login(&reader).await.cookie();
    let other = login(&b).await.cookie();
    let endpoint = format!("/api/v1/leave-requests/{a}");
    let page = format!("/demandes/{a}");
    assert_eq!(get(&app, &endpoint, &other).await.status, 404);
    assert_eq!(get(&app, &endpoint, &third).await.status, 403);
    let detail = get(&app, &endpoint, &owner).await;
    assert_eq!(detail.status, 200);
    assert_eq!(detail.json()["privateReason"], "raison confidentielle");
    assert!(!get(&app, &page, &owner).await.body.contains("<script>test"));
    sqlx::query(
        r#"INSERT INTO "ApprovalStep"(id,"leaveRequestId",sequence,"approverUserId","requestVersion")
        VALUES ($1,$1,1,$2,1)"#,
    )
    .bind(&a)
    .bind(&reader)
    .execute(&db)
    .await
    .unwrap();
    let detail = get(&app, &endpoint, &third).await;
    assert_eq!(detail.status, 200);
    assert!(detail.json()["privateReason"].is_null());
    assert_eq!(detail.json()["approvalSteps"][0]["approver"]["id"], reader);
    sqlx::query(r#"UPDATE "ApprovalStep" SET status='OBSOLETE' WHERE id=$1"#).bind(&a).execute(&db).await.unwrap();
    assert_eq!(get(&app, &endpoint, &third).await.status, 403);
    sqlx::query(r#"INSERT INTO "UserPermissionOverride"(id,"userId",permission,effect,"updatedAt") VALUES($1,$1,'request.view.all','ALLOW',now())"#).bind(&reader).execute(&db).await.unwrap();
    assert_eq!(get(&app, &format!("/api/v1/leave-requests/{b}"), &third).await.status, 404);
    let (api, html) = tokio::join!(get(&app, &endpoint, &third), get(&app, &page, &third));
    assert_eq!(api.json()["privateReason"], "raison confidentielle");
    assert!(html.body.contains("raison confidentielle"));
    let audits=sqlx::query_scalar::<_,Value>(r#"SELECT data FROM "AuditEvent" WHERE "organizationId"=$1 AND action='leave_request.private_reason_read' AND "subjectId"=$2"#)
        .bind(&org).bind(&a).fetch_all(&db).await.unwrap();
    assert_eq!(audits.len(), 1);
    assert_eq!(audits[0]["ownerId"], a);
    assert!(!audits[0].to_string().contains("confidentielle"));
    sqlx::query(r#"INSERT INTO "LeaveRequestEvent"(id,"requestId",type,data) VALUES ($1,$1,'transferred_on_offboard','{"fromUserId":"ancien"}')"#)
        .bind(&a).execute(&db).await.unwrap();
    assert!(get(&app, &endpoint, &owner).await.json()["privateReason"].is_null());
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn edit_and_reopen_own_request() {
    let c = config(&test_url(), "300");
    let db = c.pool.clone();
    let app = router(c);
    let (a, b, org, foreign, pw, backup) = (id(), id(), id(), id(), id(), id());
    fixture(&db, &a, &org, &pw).await;
    fixture(&db, &b, &foreign, &pw).await;
    let cookie = post(&app, "/login", "", format!("email={a}&password={pw}")).await.cookie();
    sqlx::query(
        r#"INSERT INTO "User"(id,"organizationId",email,"firstName","lastName","passwordHash","updatedAt")
 SELECT $1,"organizationId",$1,'Relais','Test',"passwordHash",now() FROM "User" WHERE id=$2"#,
    )
    .bind(&backup)
    .bind(&a)
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(r#"INSERT INTO "HolidayCalendar"(id,"organizationId",name) VALUES($1,$1,'Métropole')"#)
        .bind(&org)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query(r#"INSERT INTO "Holiday"(id,"holidayCalendarId",date,name) VALUES($1,$1,'2031-01-01','Jour de test')"#)
        .bind(&org)
        .execute(&db)
        .await
        .unwrap();
    let edit = format!("/demandes/{a}/modifier");
    let reopen = format!("/demandes/{a}/rouvrir");
    assert_eq!(get(&app, &format!("/demandes/{b}/modifier"), &cookie).await.status, 404);
    assert_eq!(get(&app, &edit, &cookie).await.status, 200);
    assert_eq!(post(&app, &reopen, &cookie, "version=1".into()).await.status, 409);
    sqlx::query(
        r#"UPDATE "LeaveRequest" SET status='CHANGES_REQUESTED',"backupUserId"=$2,
 "publicComment"='ancien-texte',"handoverNote"='ancien-relais',"privateReason"='ancien-motif' WHERE id=$1"#,
    )
    .bind(&a)
    .bind(&backup)
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(r#"INSERT INTO "LeaveHandover"(id,"requestId","organizationId","backupUserId","startDate","endDate","startPart","endPart","handoverNote","updatedAt") SELECT id,id,"organizationId","backupUserId","startDate","endDate","startPart","endPart","handoverNote",now() FROM "LeaveRequest" WHERE id=$1"#).bind(&a).execute(&db).await.unwrap();
    sqlx::query(r#"INSERT INTO "LeaveRequestEvent"(id,"requestId",type) VALUES ($1,$1,'transferred_on_offboard')"#)
        .bind(&a)
        .execute(&db)
        .await
        .unwrap();
    let page = get(&app, &edit, &cookie).await;
    assert_eq!(page.status, 200);
    assert!(!page.body.contains("ancien-") && !page.body.contains("name=\"privateReason\""));
    assert_eq!(post(&app, &reopen, &cookie, "version=1".into()).await.status, 303);
    let form = format!("version=2&leaveTypeId={org}&backupUserId={backup}&startDate=2031-02-12&endDate=2031-02-13");
    assert_eq!(
        post(&app, &edit, &cookie, format!("{form}&privateReason=nouveau")).await.json()["code"],
        "inherited_private_reason"
    );
    let (x, y) = tokio::join!(post(&app, &edit, &cookie, form.clone()), post(&app, &edit, &cookie, form));
    let mut codes = [x.status, y.status];
    codes.sort();
    assert_eq!(codes, [303, 409]);
    let state: (i32,String,f64,bool,bool,bool)=sqlx::query_as(r#"SELECT version,status::text,"chargedQuantity"::float8,
 "privateReason"='ancien-motif',"handoverNote"='ancien-relais',"publicComment"='ancien-texte' FROM "LeaveRequest" WHERE id=$1"#).bind(&a).fetch_one(&db).await.unwrap();
    assert_eq!(state, (3, "DRAFT".into(), 2.0, true, true, true));
    let audit:(i64,i64,i64,i64)=sqlx::query_as(r#"SELECT
 (SELECT count(*) FROM "LeaveHandover" WHERE "requestId"=$1 AND status='INVALIDATED' AND version=2),
 (SELECT count(*) FROM "Notification" WHERE "userId"=$2 AND type='handover_invalidated'),
 (SELECT count(*) FROM "AuditEvent" WHERE "subjectId"=$1 AND action='handover.invalidated'),
 (SELECT count(*) FROM "LeaveRequestEvent" WHERE "requestId"=$1 AND type IN ('updated','reopened','handover_invalidated'))"#)
 .bind(&a).bind(&backup).fetch_one(&db).await.unwrap();
    assert_eq!(audit, (1, 1, 1, 3));
}
