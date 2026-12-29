//! Les requêtes traversent le routeur de production en mémoire, sans socket HTTP.
mod support;
use axum::{Router, http::header};
use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use support::*;
use tempo::web::router;
#[tokio::test]
async fn readiness_csrf_and_anonymous_budgets() {
    let c = config("postgres://127.0.0.1/tempo_rust_test", "1");
    c.pool.close().await;
    let app = router(c);
    for _ in 0..3 {
        let r = get(&app, "/api/ready", "").await;
        assert_eq!(r.json()["status"], "ready");
        assert_eq!(r.headers["x-tempo-environment"], "dev");
    }
    let health = get(&app, "/api/health", "").await;
    assert_eq!(health.status, 503);
    assert_eq!(health.headers["x-tempo-environment"], "dev");
    assert_eq!(health.json()["status"], "unavailable");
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
    assert_eq!(page.body.matches("<script").count(), 1);
    assert!(page.body.contains(r#"<script type="module" src="/tempo_ui.js"></script>"#));
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn health_reports_a_busy_pool_before_the_container_timeout_then_recovers() {
    let url = test_url();
    let mut c = config(&url, "1");
    c.pool = sqlx::postgres::PgPoolOptions::new().max_connections(1).connect(&url).await.unwrap();
    let only_connection = c.pool.acquire().await.unwrap();
    let app = router(c);
    let response = tokio::time::timeout(std::time::Duration::from_secs(5), get(&app, "/api/health", ""))
        .await
        .expect("La sonde du conteneur ne doit pas expirer");
    assert_eq!(response.status, 503);
    assert_eq!(response.json(), serde_json::json!({"environment":"dev","status":"unavailable"}));
    assert_eq!(response.headers[header::CACHE_CONTROL], "no-store");
    assert_eq!(get(&app, "/api/ready", "").await.status, 200);
    drop(only_connection);
    let health = get(&app, "/api/health", "").await;
    assert_eq!(health.status, 200);
    assert_eq!(health.json()["status"], "ok");
}

async fn fresh_organization(db: &PgPool, user: &str, org: &str, password: &str) {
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
}

async fn fixture(db: &PgPool, user: &str, org: &str, password: &str) {
    fresh_organization(db, user, org, password).await;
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
    assert_eq!(first.headers[header::LOCATION], "/accueil");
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
    assert!(item.get("color").is_none());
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
    assert_eq!(get(&app, "/mot-de-passe-provisoire", &cookie).await.headers[header::LOCATION], "/accueil");
    assert!(get(&app, "/profil", &cookie).await.body.contains("action=\"/mot-de-passe-provisoire\""));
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
    for (fields, message) in [
        ("email=&password=", "Identifiant invalide."),
        ("email=demo%40example.invalid&password=", "Mot de passe requis."),
    ] {
        let reply = post(&app, "/login", "", fields.into()).await;
        assert_eq!(reply.status, 200);
        assert!(reply.body.contains(message));
        assert!(!reply.headers.contains_key(header::SET_COOKIE));
    }
    let logout = post(&app, "/logout", &cookie, String::new()).await;
    assert_eq!(logout.status, 303);
    assert_eq!(logout.headers[header::LOCATION], "/");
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
    let contacts = get(&app, compose, &ca).await;
    assert_eq!(contacts.status, 200);
    assert!(!contacts.body.contains(&b));
    assert!(contacts.body.contains(&format!(r#"name="recipientId" required value="{peer}""#)));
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
    let read = format!("action=read&id={message}");
    for non_recipient in [&ca, &cb] {
        assert_eq!(post(&app, "/messagerie", non_recipient, read.clone()).await.status, 404);
    }
    assert_eq!(get(&app, counters, &cp).await.json()["unreadMessages"], 1);
    let open = format!("action=open&id={notification}");
    assert_eq!(post(&app, "/notifications", &cb, open.clone()).await.headers[header::LOCATION], "/notifications");
    assert_eq!(get(&app, counters, &cp).await.json()["unreadNotifications"], 1);
    assert_eq!(post(&app, "/notifications", &cp, open).await.headers[header::LOCATION], "/messagerie");
    assert_eq!(post(&app, "/messagerie", &cp, format!("action=thread&id={a}")).await.status, 303);
    let first_read = || {
        sqlx::query_scalar::<_, String>(r#"SELECT "readAt"::text FROM "Message" WHERE id=$1"#)
            .bind(&message)
            .fetch_one(&db)
    };
    let at = first_read().await.unwrap();
    let replay = post(&app, "/messagerie", &cp, read).await;
    assert_eq!(replay.status, 303);
    assert_eq!(replay.headers[header::LOCATION], format!("/messagerie/{a}"));
    assert_eq!(first_read().await.unwrap(), at);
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
    let draft = get(&app, "/poser", &cookie).await;
    assert_eq!(draft.status, 200);
    assert!(draft.body.contains(r#"href="/poser" aria-label="Poser un congé""#));
    assert!(!draft.body.contains(r#"aria-label="Ouvrir le profil""#));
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
    let profile = get(&app, "/profil", &cookie).await;
    assert_eq!(profile.status, 200);
    assert!(profile.body.contains(r#"href="/profil" aria-label="Ouvrir le profil""#));
    assert!(!profile.body.contains(r#"href="/poser" aria-label="Poser un congé""#));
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
    let review = format!("/validations/{a}");
    let card = get(&app, &review, &owner).await;
    assert!(card.body.contains("Solde disponible") && card.body.contains("Dont réservé"));
    assert!(card.body.contains("11,5 j") && !card.body.contains("Impact sur l’équipe"));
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
    let limited = get(&app, &review, &third).await;
    assert_eq!(limited.status, 200);
    assert!(!limited.body.contains("Solde disponible") && !limited.body.contains("confidentielle"));
    sqlx::query(r#"UPDATE "ApprovalStep" SET status='OBSOLETE' WHERE id=$1"#).bind(&a).execute(&db).await.unwrap();
    assert_eq!(get(&app, &endpoint, &third).await.status, 403);
    sqlx::query(r#"INSERT INTO "UserPermissionOverride"(id,"userId",permission,effect,"updatedAt") VALUES($1,$1,'request.view.all','ALLOW',now())"#).bind(&reader).execute(&db).await.unwrap();
    assert_eq!(get(&app, &format!("/api/v1/leave-requests/{b}"), &third).await.status, 404);
    let (api, html) = tokio::join!(get(&app, &endpoint, &third), get(&app, &page, &third));
    assert_eq!(api.json()["privateReason"], "raison confidentielle");
    assert!(html.body.contains("raison confidentielle"));
    assert!(!get(&app, &review, &third).await.body.contains("Solde disponible"));
    let audits=sqlx::query_scalar::<_,Value>(r#"SELECT data FROM "AuditEvent" WHERE "organizationId"=$1 AND action='leave_request.private_reason_read' AND "subjectId"=$2"#)
        .bind(&org).bind(&a).fetch_all(&db).await.unwrap();
    assert_eq!(audits.len(), 1);
    assert_eq!(audits[0]["ownerId"], a);
    assert!(!audits[0].to_string().contains("confidentielle"));
    sqlx::query(r#"INSERT INTO "LeaveRequestEvent"(id,"requestId",type,data) VALUES ($1,$1,'transferred_on_offboard','{"fromUserId":"ancien"}')"#)
        .bind(&a).execute(&db).await.unwrap();
    assert!(get(&app, &endpoint, &owner).await.json()["privateReason"].is_null());
    sqlx::query(r#"INSERT INTO "LeaveRequestEvent"(id,"requestId",type,data) VALUES ($1,$2,'submitted','{"comment":"note de l’ancien titulaire"}')"#)
        .bind(id()).bind(&a).execute(&db).await.unwrap();
    let history = get(&app, &page, &owner).await;
    assert!(history.body.contains("Chronologie") && history.body.contains("Envoyée en pré-validation"));
    assert!(!history.body.contains("note de l’ancien titulaire"));
    assert!(!get(&app, &endpoint, &owner).await.body.contains("note de l’ancien titulaire"));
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

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn cancel_once_and_settle_across_closed_years() {
    let c = config(&test_url(), "300");
    let db = c.pool.clone();
    let app = router(c);
    let (a, b, org, foreign, pw, approver, account) = (id(), id(), id(), id(), id(), id(), id());
    fixture(&db, &a, &org, &pw).await;
    fixture(&db, &b, &foreign, &pw).await;
    let cookie = post(&app, "/login", "", format!("email={a}&password={pw}")).await.cookie();
    sqlx::query(
        r#"INSERT INTO "User"(id,"organizationId",email,"firstName","lastName","passwordHash","updatedAt")
 SELECT $1,"organizationId",$1,'Marie','Test',"passwordHash",now() FROM "User" WHERE id=$2"#,
    )
    .bind(&approver)
    .bind(&a)
    .execute(&db)
    .await
    .unwrap();
    let endpoint = format!("/api/v1/leave-requests/{a}/actions");
    let cancel = || post(&app, &endpoint, &cookie, r#"{"action":"cancel"}"#.into());
    assert_eq!(
        post(&app, &format!("/api/v1/leave-requests/{b}/actions"), &cookie, r#"{"action":"cancel"}"#.into())
            .await
            .status,
        404
    );
    sqlx::query(r#"UPDATE "LeaveRequest" SET status='PENDING',"chargedQuantity"=3,"startDate"='2003-02-11',"endDate"='2003-02-13' WHERE id=$1"#).bind(&a).execute(&db).await.unwrap();
    sqlx::query(r#"INSERT INTO "ApprovalStep"(id,"leaveRequestId",sequence,"approverUserId","requestVersion") VALUES($1,$1,1,$2,1)"#).bind(&a).bind(&approver).execute(&db).await.unwrap();
    sqlx::query(r#"INSERT INTO "LeaveBalanceAccount"(id,"userId","leaveTypeId","periodStart","periodEnd",locked,frozen) VALUES($1,$2,$3,'2003-01-01','2003-12-31',true,true)"#).bind(&account).bind(&a).bind(&org).execute(&db).await.unwrap();
    sqlx::query(r#"INSERT INTO "LeaveBalanceTransaction"(id,"accountId","requestId",type,quantity,"effectiveDate") VALUES($1,$2,$3,'RESERVATION',-3,'2003-02-11')"#).bind(id()).bind(&account).bind(&a).execute(&db).await.unwrap();
    sqlx::query(r#"INSERT INTO "CloseoutRun"(id,"organizationId",year,status,result) VALUES($1,$1,2003,'COMPLETED',$2),($3,$1,2004,'PENDING',$4)"#)
 .bind(&org).bind(serde_json::json!({"caps":{(org.clone()):2}})).bind(id()).bind(serde_json::json!({"caps":{(org.clone()):0.5}})).execute(&db).await.unwrap();
    // La clôture en cours doit provoquer le rollback de toutes les étapes.
    let refused = cancel().await;
    assert_eq!(refused.json()["code"], "period_closing");
    let before:(i32,String,String,i64)=sqlx::query_as(r#"SELECT r.version,r.status::text,s.status::text,(SELECT count(*) FROM "LeaveBalanceTransaction" WHERE "accountId"=$2) FROM "LeaveRequest" r JOIN "ApprovalStep" s ON s."leaveRequestId"=r.id WHERE r.id=$1"#).bind(&a).bind(&account).fetch_one(&db).await.unwrap();
    assert_eq!(before, (1, "PENDING".into(), "PENDING".into(), 1));
    sqlx::query(r#"UPDATE "CloseoutRun" SET status='COMPLETED' WHERE "organizationId"=$1 AND year=2004"#)
        .bind(&org)
        .execute(&db)
        .await
        .unwrap();
    let (x, y) = tokio::join!(cancel(), cancel());
    let mut codes = [x.status, y.status];
    codes.sort();
    assert_eq!(codes, [200, 409]);
    let outcome = if x.status == 200 { x.json() } else { y.json() };
    assert_eq!(outcome, serde_json::json!({"id":a,"version":2,"status":"CANCELLED"}));
    assert_eq!(cancel().await.json()["code"], "invalid_transition");
    let entries:Vec<(String,String,f64)>=sqlx::query_as(r#"SELECT a."periodStart",t.type::text,t.quantity::float8 FROM "LeaveBalanceAccount" a JOIN "LeaveBalanceTransaction" t ON a.id=t."accountId"
 WHERE a."userId"=$1 AND a."periodStart"<'2006-01-01' ORDER BY 1,2"#).bind(&a).fetch_all(&db).await.unwrap();
    let expected = [
        ("2003", "CARRYOVER_OUT", -2.),
        ("2003", "EXPIRATION", -1.),
        ("2003", "RESERVATION", -3.),
        ("2003", "RESERVATION_RELEASE", 3.),
        ("2004", "CARRYOVER", 2.),
        ("2004", "CARRYOVER_OUT", -0.5),
        ("2004", "EXPIRATION", -1.5),
        ("2005", "CARRYOVER", 0.5),
    ];
    assert_eq!(entries, expected.map(|(year, kind, q)| (format!("{year}-01-01"), kind.into(), q)));
    let results: (String, i64, i64, i64) = sqlx::query_as(
        r#"SELECT status::text,
 (SELECT count(*) FROM "LeaveRequestEvent" WHERE "requestId"=$1 AND type='cancelled'),
 (SELECT count(*) FROM "AuditEvent" WHERE "subjectId"=$1 AND action='leave_request.cancel'),
 (SELECT count(*) FROM "Notification" WHERE "userId"=$2 AND type='request_cancelled')
 FROM "ApprovalStep" WHERE id=$1"#,
    )
    .bind(&a)
    .bind(&approver)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(results, ("OBSOLETE".into(), 1, 1, 1));
}

struct LeaveCase {
    db: PgPool,
    app: Router,
    org: String,
    owner: String,
    manager: String,
    account: String,
    cookie: String,
    manager_cookie: String,
}
impl LeaveCase {
    async fn new() -> Self {
        Self::with_history(true).await
    }
    async fn with_history(history: bool) -> Self {
        let c = config(&test_url(), "300");
        let db = c.pool.clone();
        let app = router(c);
        let (owner, org, pw, manager, account) = (id(), id(), id(), id(), id());
        if history {
            fixture(&db, &owner, &org, &pw).await;
        } else {
            fresh_organization(&db, &owner, &org, &pw).await;
        }
        sqlx::query(
            r#"INSERT INTO "User"(id,"organizationId",email,"firstName","lastName","passwordHash",role,"updatedAt")
      SELECT $1,"organizationId",$1,'Marie','Test',"passwordHash",'MANAGER',now() FROM "User" WHERE id=$2"#,
        )
        .bind(&manager)
        .bind(&owner)
        .execute(&db)
        .await
        .unwrap();
        sqlx::query(r#"INSERT INTO "Team"(id,"organizationId",name,"managerId") VALUES($1,$1,'Exploitation',$2)"#)
            .bind(&org)
            .bind(&manager)
            .execute(&db)
            .await
            .unwrap();
        sqlx::query(r#"UPDATE "User" SET "primaryTeamId"=$1,"managerId"=$2 WHERE id=$3"#)
            .bind(&org)
            .bind(&manager)
            .bind(&owner)
            .execute(&db)
            .await
            .unwrap();
        sqlx::query(r#"INSERT INTO "HolidayCalendar"(id,"organizationId",name) VALUES($1,$1,'Métropole')"#)
            .bind(&org)
            .execute(&db)
            .await
            .unwrap();
        sqlx::query(
            r#"INSERT INTO "Holiday"(id,"holidayCalendarId",date,name) VALUES($1,$1,'2031-01-01','Jour de test')"#,
        )
        .bind(&org)
        .execute(&db)
        .await
        .unwrap();
        sqlx::query(
            r#"INSERT INTO "LeavePolicy"(id,"leaveTypeId",name,"maximumConsecutiveDays") VALUES($1,$1,'Règle test',5)"#,
        )
        .bind(&org)
        .execute(&db)
        .await
        .unwrap();
        if history {
            sqlx::query(r#"INSERT INTO "LeaveBalanceAccount"(id,"userId","leaveTypeId","periodStart","periodEnd") VALUES($1,$2,$3,'2031-01-01','2031-12-31')"#)
     .bind(&account).bind(&owner).bind(&org).execute(&db).await.unwrap();
        }
        let cookie = post(&app, "/login", "", format!("email={owner}&password={pw}")).await.cookie();
        let manager_cookie = post(&app, "/login", "", format!("email={manager}&password={pw}")).await.cookie();
        Self { db, app, owner, org, manager, account, cookie, manager_cookie }
    }
    async fn fund(&self) {
        sqlx::query(r#"INSERT INTO "LeaveBalanceTransaction"(id,"accountId",type,quantity,"effectiveDate") VALUES($1,$1,'ALLOCATION',4,'2031-01-01')"#).bind(&self.account).execute(&self.db).await.unwrap();
    }
    async fn act(&self, manager: bool, action: &str, version: i32) -> Reply {
        post(
            &self.app,
            &format!("/api/v1/leave-requests/{}/actions", self.owner),
            if manager { &self.manager_cookie } else { &self.cookie },
            serde_json::json!({"action":action,"version":version,"comment":"Contrôle"}).to_string(),
        )
        .await
    }
    async fn balance(&self) -> (f64, f64, f64) {
        sqlx::query_as(r#"SELECT coalesce(sum(quantity),0)::float8,coalesce(sum(quantity) FILTER(WHERE type IN ('RESERVATION','RESERVATION_RELEASE')),0)::float8,
    coalesce(sum(quantity) FILTER(WHERE type IN ('CONSUMPTION','RESTITUTION')),0)::float8 FROM "LeaveBalanceTransaction" WHERE "accountId"=$1"#)
       .bind(&self.account).fetch_one(&self.db).await.unwrap()
    }
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn submit_checks_coverage_and_reserves_once() {
    let t = LeaveCase::new().await;
    assert_eq!(t.act(true, "submit", 1).await.status, 403);
    assert_eq!(t.act(false, "submit", 1).await.json()["code"], "exercise_not_funded");
    t.fund().await;
    sqlx::query(r#"UPDATE "Team" SET "minimumAvailable"=1,"coverageMode"='BLOCK' WHERE id=$1"#)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    assert_eq!(t.act(false, "submit", 1).await.json()["code"], "coverage_blocked");
    assert_eq!(t.balance().await, (4., 0., 0.));
    sqlx::query(r#"UPDATE "Team" SET "minimumAvailable"=0 WHERE id=$1"#).bind(&t.org).execute(&t.db).await.unwrap();
    sqlx::query(r#"INSERT INTO "Skill"(id,"organizationId",name,mode) VALUES($1,$1,'Permanence','BLOCK')"#)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    sqlx::query(r#"INSERT INTO "UserSkill"("userId","skillId") VALUES($1,$2)"#)
        .bind(&t.owner)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    assert_eq!(t.act(false, "submit", 1).await.json()["code"], "coverage_blocked");
    sqlx::query(r#"UPDATE "Skill" SET mode='WARN' WHERE id=$1"#).bind(&t.org).execute(&t.db).await.unwrap();
    let (x, y) = tokio::join!(t.act(false, "submit", 1), t.act(false, "submit", 1));
    let mut codes = [x.status, y.status];
    codes.sort();
    assert_eq!(codes, [200, 409]);
    let outcome = if x.status == 200 { x.json() } else { y.json() };
    assert_eq!(outcome, serde_json::json!({"id":t.owner,"version":2,"status":"PENDING"}));
    assert_eq!(t.balance().await, (3., -1., 0.));
    let summary:(i64,i64,i64,i64)=sqlx::query_as(r#"SELECT
 (SELECT count(*) FROM "ApprovalStep" WHERE "leaveRequestId"=$1 AND status='PENDING' AND "approverUserId"=$2),
 (SELECT count(*) FROM "LeaveRequestEvent" WHERE "requestId"=$1 AND type='submitted'),
 (SELECT count(*) FROM "EmailOutbox" WHERE "requestId"=$1 AND "requestVersion"=2 AND "userId"=$2 AND "eventType"='approval_requested'),
 (SELECT count(*) FROM "Notification" WHERE "userId"=$2 AND type='approval_requested')"#).bind(&t.owner).bind(&t.manager).fetch_one(&t.db).await.unwrap();
    assert_eq!(summary, (1, 1, 1, 1));
    assert_eq!(t.act(false, "cancel", 2).await.status, 200);
    assert_eq!(t.balance().await, (4., 0., 0.));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn trusted_direct_leave() {
    let t = LeaveCase::new().await;
    t.fund().await;
    sqlx::query(r#"UPDATE "User" SET "autoApprove"=true WHERE id=$1"#).bind(&t.owner).execute(&t.db).await.unwrap();
    let res = post(&t.app, &format!("/demandes/{}/soumettre", t.owner), &t.cookie, "version=1".into()).await;
    assert_eq!(res.status, 303);
    assert_eq!(t.balance().await, (3., 0., -1.));
    let count:i64=sqlx::query_scalar(r#"SELECT count(*) FROM "Notification" WHERE "userId"=$1 AND type='auto_approved_alert' AND body NOT LIKE '%confidentielle%'"#)
    .bind(&t.manager).fetch_one(&t.db).await.unwrap();
    assert_eq!(count, 1);
    let res = t.act(false, "cancel", 2).await;
    assert_eq!(res.json()["code"], "invalid_transition");
    assert_eq!(t.act(false, "request-cancellation", 2).await.json()["status"], "CANCELLED");
    assert_eq!(t.balance().await, (4., 0., 0.));
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn decision_and_cancellation_are_atomic() {
    let t = LeaveCase::new().await;
    t.fund().await;
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
    let path = format!("/api/v1/leave-requests/{}/actions", t.owner);
    let call = |s: &str| post(&t.app, &path, &t.manager_cookie, s.to_string());
    for body in ["{}", r#"{"action":"unavailable"}"#] {
        let bad = call(body).await;
        assert_eq!(bad.status, 400);
        assert_eq!(bad.json()["code"], "validation");
        assert_eq!(
            bad.json()["detail"],
            r#"Invalid option: expected one of "submit"|"cancel"|"request-cancellation"|"approve"|"reject"|"request-changes"|"approve-cancellation"|"reject-cancellation""#
        );
    }
    let bad_draft = post(&t.app, "/api/v1/leave-requests", &t.cookie, "{}".to_string()).await;
    assert_eq!(bad_draft.status, 400);
    assert_eq!(bad_draft.json()["detail"], "Invalid input: expected string, received undefined");
    assert_eq!(call(r#"{"action":"approve"}"#).await.json()["code"], "version_required");
    assert_eq!(call(r#"{"action":"reject","version":2,"comment":" "}"#).await.json()["code"], "comment_required");
    assert_eq!(t.act(false, "approve", 2).await.status, 403);
    assert_eq!(t.act(true, "approve", 1).await.json()["code"], "stale_version");
    sqlx::query(r#"UPDATE "Team" SET "minimumAvailable"=1,"coverageMode"='BLOCK' WHERE id=$1"#)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    assert_eq!(t.act(true, "approve", 2).await.json()["code"], "coverage_blocked_at_approval");
    assert_eq!(t.balance().await, (3., -1., 0.));
    sqlx::query(r#"UPDATE "Team" SET "coverageMode"='WARN' WHERE id=$1"#).bind(&t.org).execute(&t.db).await.unwrap();
    let (a, b) = tokio::join!(t.act(true, "approve", 2), t.act(true, "approve", 2));
    let mut codes = [a.status, b.status];
    codes.sort();
    assert_eq!(codes, [200, 409]);
    assert_eq!(t.balance().await, (3., 0., -1.));
    assert_eq!(t.act(false, "request-cancellation", 3).await.json()["status"], "CANCELLATION_PENDING");
    assert_eq!(t.act(false, "approve-cancellation", 4).await.status, 403);
    assert_eq!(t.act(true, "reject-cancellation", 4).await.json()["status"], "APPROVED");
    assert_eq!(t.balance().await, (3., 0., -1.));
    assert_eq!(t.act(false, "request-cancellation", 5).await.status, 200);
    sqlx::query(r#"UPDATE "LeaveType" SET "requiresBalance"=false WHERE id=$1"#)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    assert_eq!(t.act(true, "approve-cancellation", 6).await.json()["status"], "CANCELLED");
    assert_eq!(t.act(true, "approve-cancellation", 6).await.status, 409);
    assert_eq!(t.balance().await, (4., 0., 0.));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn request_changes_resubmit_reject() {
    let t = LeaveCase::new().await;
    t.fund().await;
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
    assert_eq!(t.act(true, "request-changes", 2).await.json()["status"], "CHANGES_REQUESTED");
    assert_eq!(t.balance().await, (4., 0., 0.));
    assert_eq!(t.act(false, "submit", 3).await.status, 200);
    assert_eq!(t.balance().await, (3., -1., 0.));
    assert_eq!(t.act(true, "reject", 4).await.json()["status"], "REJECTED");
    assert_eq!(t.balance().await, (4., 0., 0.));
    let count: i64 =
        sqlx::query_scalar(r#"SELECT count(*) FROM "ApprovalStep" WHERE "leaveRequestId"=$1 AND status='PENDING'"#)
            .bind(&t.owner)
            .fetch_one(&t.db)
            .await
            .unwrap();
    assert_eq!(count, 0);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn sparse_schedule_never_reserves_or_consumes_unlisted_days() {
    let t = LeaveCase::new().await;
    t.fund().await;
    sqlx::query(r#"INSERT INTO "WorkSchedule" (id,"organizationId",name) VALUES ($1,$1,'Mercredi matin')"#)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    sqlx::query(
        r#"INSERT INTO "WorkScheduleDay" (id,"workScheduleId",weekday,working,"afternoonWorking")
                    VALUES ($1,$1,3,true,false)"#,
    )
    .bind(&t.org)
    .execute(&t.db)
    .await
    .unwrap();
    sqlx::query(r#"UPDATE "User" SET "workScheduleId"=$1 WHERE id=$2"#)
        .bind(&t.org)
        .bind(&t.owner)
        .execute(&t.db)
        .await
        .unwrap();

    // Le brouillon du mardi annonce une journée. Seul le mercredi matin existe dans le rythme.
    let summary = |day: &str| {
        format!("/api/v1/coverage/simulation?leaveTypeId={}&startDate=2031-02-11&endDate=2031-02-{day}", t.org)
    };
    let tue = get(&t.app, &summary("11"), &t.cookie).await;
    assert_eq!(tue.status, 200);
    assert_eq!(tue.json()["duration"]["chargedDays"], 0.);
    assert_eq!(tue.json()["balance"]["projected"], 4.);
    assert_eq!(t.act(false, "submit", 1).await.json()["code"], "empty_duration");
    assert_eq!(t.balance().await, (4., 0., 0.));
    let span = get(&t.app, &summary("13"), &t.cookie).await;
    assert_eq!(span.status, 200);
    assert_eq!(span.json()["duration"]["calendarDays"], 3);
    assert_eq!(span.json()["duration"]["chargedDays"], 0.5);
    assert_eq!(span.json()["balance"]["projected"], 3.5);
    sqlx::query(r#"UPDATE "LeaveRequest" SET "endDate"='2031-02-13' WHERE id=$1"#)
        .bind(&t.owner)
        .execute(&t.db)
        .await
        .unwrap();
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
    assert_eq!(t.balance().await, (3.5, -0.5, 0.));
    assert_eq!(t.act(true, "approve", 2).await.json()["status"], "APPROVED");
    assert_eq!(t.balance().await, (3.5, 0., -0.5));
    let charged: f64 = sqlx::query_scalar(r#"SELECT "chargedQuantity"::float8 FROM "LeaveRequest" WHERE id=$1"#)
        .bind(&t.owner)
        .fetch_one(&t.db)
        .await
        .unwrap();
    assert_eq!(charged, 0.5);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn approval_updates_charged_quantity_with_calendar() {
    let t = LeaveCase::new().await;
    t.fund().await;
    sqlx::query(r#"UPDATE "LeaveRequest" SET "endDate"='2031-02-12' WHERE id=$1"#)
        .bind(&t.owner)
        .execute(&t.db)
        .await
        .unwrap();
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
    assert_eq!(t.balance().await, (2., -2., 0.));
    sqlx::query(r#"INSERT INTO "Holiday"(id,"holidayCalendarId",date,name) VALUES($1,$2,'2031-02-12','Férié ajouté')"#)
        .bind(id())
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    assert_eq!(t.act(true, "approve", 2).await.json()["status"], "APPROVED");
    let charged: f64 = sqlx::query_scalar(r#"SELECT "chargedQuantity"::float8 FROM "LeaveRequest" WHERE id=$1"#)
        .bind(&t.owner)
        .fetch_one(&t.db)
        .await
        .unwrap();
    assert_eq!(charged, 1.);
    assert_eq!(t.balance().await, (3., 0., -1.));
}
impl LeaveCase {
    async fn other_manager(&self) -> (String, String) {
        let (who, pw) = (id(), id());
        sqlx::query(
            r#"INSERT INTO "User"(id,"organizationId",email,"firstName","lastName","passwordHash",role,"updatedAt")
 VALUES ($1,$2,$1,'Responsable','Test',$3,'MANAGER',now())"#,
        )
        .bind(&who)
        .bind(&self.org)
        .bind(bcrypt::hash(&pw, 4).unwrap())
        .execute(&self.db)
        .await
        .unwrap();
        let cookie = post(&self.app, "/login", "", format!("email={who}&password={pw}")).await.cookie();
        (who, cookie)
    }
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn successive_steps_and_browser_forms() {
    let t = LeaveCase::new().await;
    t.fund().await;
    let (manager2, cookie) = t.other_manager().await;
    sqlx::query(r#"UPDATE "User" SET "managerId"=$1 WHERE id=$2"#)
        .bind(&manager2)
        .bind(&t.manager)
        .execute(&t.db)
        .await
        .unwrap();
    sqlx::query(r#"UPDATE "LeavePolicy" SET "extraApprovalThresholdDays"=0 WHERE id=$1"#)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
    let href = format!("/validations/{}", t.owner);
    let approval_path = format!("/demandes/{}/action", t.owner);
    let list = get(&t.app, "/validations?kind=leave", &t.manager_cookie).await;
    assert_eq!(list.status, 200);
    assert!(list.body.contains(&href));
    assert!(!list.body.contains("<script>test"));
    assert!(!list.body.contains("confidentielle"));
    assert!(!get(&t.app, "/validations", &cookie).await.body.contains(&href));
    assert!(!get(&t.app, "/validations", &t.cookie).await.body.contains(&href));
    let review = get(&t.app, &href, &t.manager_cookie).await;
    assert!(review.body.contains(&approval_path));
    assert!(review.body.contains("Impact sur l’équipe") && review.body.contains("Voir la chronologie complète"));
    assert!(!review.body.contains("confidentielle"));
    assert_eq!(post(&t.app, &approval_path, &cookie, "action=approve&version=2".into()).await.status, 403);
    assert_eq!(post(&t.app, &approval_path, &t.manager_cookie, "action=approve&version=2".into()).await.status, 303);
    assert_eq!(t.balance().await, (3., -1., 0.));
    assert_eq!(t.act(true, "approve", 2).await.json()["code"], "stale_version");
    assert!(!get(&t.app, "/validations", &t.manager_cookie).await.body.contains(&href));
    assert!(get(&t.app, "/validations", &cookie).await.body.contains(&href));
    assert_eq!(post(&t.app, &approval_path, &cookie, "action=approve&version=3".into()).await.status, 303);
    assert_eq!(t.balance().await, (3., 0., -1.));
    assert!(!get(&t.app, "/validations", &cookie).await.body.contains(&href));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn delegation_keeps_delegator_authorized() {
    let t = LeaveCase::new().await;
    t.fund().await;
    let (delegate, cookie) = t.other_manager().await;
    sqlx::query(r#"INSERT INTO "Delegation"(id,"delegatorId","delegateId","startsAt","endsAt") VALUES($1,$2,$3,now()-interval '2 days',now()+interval '2 days')"#)
 .bind(id()).bind(&t.manager).bind(&delegate).execute(&t.db).await.unwrap();
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
    for who in [&t.manager_cookie, &cookie] {
        let list = get(&t.app, "/validations", who).await;
        assert!(list.body.contains(&format!("/validations/{}", t.owner)));
        assert!(list.body.contains("Par délégation"));
    }
    assert_eq!(t.act(true, "approve", 2).await.json()["status"], "APPROVED");
    let acted: (String, String) =
        sqlx::query_as(r#"SELECT "approverUserId","actedById" FROM "ApprovalStep" WHERE "leaveRequestId"=$1"#)
            .bind(&t.owner)
            .fetch_one(&t.db)
            .await
            .unwrap();
    assert_eq!(acted, (delegate, t.manager));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn simulation_and_approvals_api() {
    let t = LeaveCase::new().await;
    let simulate = |leave: &str, day: &str| {
        format!("/api/v1/coverage/simulation?leaveTypeId={leave}&startDate={day}&endDate={day}")
    };
    assert_eq!(get(&t.app, &simulate(&t.org, "2031-02-29"), &t.cookie).await.status, 400);
    assert_eq!(get(&t.app, &simulate(&id(), "2031-02-11"), &t.cookie).await.status, 404);
    let missing = get(&t.app, &simulate(&t.org, "2033-02-01"), &t.cookie).await;
    assert_eq!(missing.status, 409);
    assert_eq!(missing.json()["code"], "holiday_year_missing");
    sqlx::query(r#"INSERT INTO "Holiday"(id,"holidayCalendarId",date,name) VALUES($1,$2,'2033-01-01','Jour de test')"#)
        .bind(id())
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    let future = get(&t.app, &simulate(&t.org, "2033-02-01"), &t.cookie).await;
    assert_eq!(future.status, 200);
    assert_eq!(future.json()["balance"]["sufficient"], false);
    let n: i64 = sqlx::query_scalar(
        r#"SELECT count(*) FROM "LeaveBalanceAccount" WHERE "userId"=$1 AND "periodStart"='2033-01-01'"#,
    )
    .bind(&t.owner)
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert_eq!(n, 0);
    t.fund().await;
    let result = get(&t.app, &simulate(&t.org, "2031-02-11"), &t.cookie).await;
    assert_eq!(result.status, 200);
    let v = result.json();
    assert_eq!(v["balance"]["sufficient"], true);
    assert_eq!(v["balance"]["projected"].as_f64(), Some(3.));
    assert_eq!(v["duration"]["chargedDays"].as_f64(), Some(1.));
    assert_eq!(v["coverage"]["blocked"], false);
    assert_eq!(v["perYear"][0]["year"], 2031);
    assert_eq!(t.balance().await, (4., 0., 0.));
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
    assert_eq!(get(&t.app, "/api/v1/approvals", &t.cookie).await.status, 403);
    let reply = get(&t.app, "/api/v1/approvals", &t.manager_cookie).await;
    assert_eq!(reply.status, 200);
    let rows = reply.json();
    assert_eq!(rows["items"].as_array().unwrap().len(), 1);
    assert_eq!(rows["items"][0]["version"], 2);
    assert_eq!(rows["items"][0]["requester"]["id"], t.owner);
    assert_eq!(rows["items"][0]["delegated"], false);
    assert!(!reply.body.contains("confidentielle"));
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn csv_exports_obey_scope_dates_and_privacy() {
    let t = LeaveCase::new().await;
    let other = LeaveCase::new().await;
    let path = "/api/v1/exports/demandes";
    sqlx::query(r#"UPDATE "LeaveRequest" SET "publicComment"='=Test;A',"endDate"='2031-02-14' WHERE id=$1"#)
        .bind(&t.owner)
        .execute(&t.db)
        .await
        .unwrap();
    let me = get(&t.app, &format!("{path}?du=2031-02-13"), &t.cookie).await;
    assert_eq!(me.status, 200);
    assert_eq!(me.headers[header::CONTENT_TYPE], "text/csv; charset=utf-8");
    assert!(me.body.starts_with("\u{feff}Email;"));
    assert!(me.body.contains("\"'=Test;A\""));
    assert!(!me.body.contains("confidentielle"));
    assert_eq!(get(&t.app, &format!("{path}?annee=2032"), &t.cookie).await.body.lines().count(), 1);
    assert_eq!(get(&t.app, &format!("{path}?annee=2031&du=2032-01-01"), &t.cookie).await.status, 400);
    let interop = get(&t.app, &format!("{path}?format=interop-v1"), &t.cookie).await;
    assert!(interop.body.contains("tempo.requests.v1"));
    assert!(!interop.body.contains("=Test;A"));
    assert!(interop.headers[header::CONTENT_DISPOSITION].to_str().unwrap().contains("-interop-v1.csv"));
    for endpoint in ["demandes?scope=org", "audit", "soldes", "provision"] {
        assert_eq!(get(&t.app, &format!("/api/v1/exports/{endpoint}"), &t.cookie).await.status, 403);
    }
    sqlx::query(r#"UPDATE "User" SET "isSuperAdmin"=true WHERE id=$1"#).bind(&t.manager).execute(&t.db).await.unwrap();
    for endpoint in ["demandes?scope=org", "audit", "soldes", "provision?asOf=2031-02-15"] {
        let res = get(&t.app, &format!("/api/v1/exports/{endpoint}"), &t.manager_cookie).await;
        assert_eq!(res.status, 200, "{endpoint}");
        assert!(!res.body.contains(&other.owner));
        assert!(!res.body.contains("=Test;A"));
        assert!(res.body.lines().count() > 1);
        if endpoint.starts_with("provision") {
            assert!(res.body.contains("TOTAL;;;;2031-02-15;12.50;;;;12.50"));
        }
    }
    let count:i64=sqlx::query_scalar(r#"SELECT count(*) FROM "AuditEvent" WHERE "organizationId"=$1 AND "subjectType"='export' AND "subjectId" IS NULL"#).bind(&t.org).fetch_one(&t.db).await.unwrap();
    assert_eq!(count, 7);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn balance_export_breaks_email_ties_by_type_order_then_code() {
    let t = LeaveCase::new().await;
    t.promote().await;
    sqlx::query(r#"UPDATE "LeaveType" SET "sortOrder"=1 WHERE id=$1"#).bind(&t.org).execute(&t.db).await.unwrap();
    for (prefix, code, rank) in [("a", "RTT", 3), ("b", "RECUP", 3), ("z", "WEEKEND", 2)] {
        let kind = format!("{prefix}-{}", t.org);
        sqlx::query(
            r#"INSERT INTO "LeaveType"(id,"organizationId",code,label,"sortOrder","requiresBalance")
            VALUES($1,$2,$3,$3,$4,true)"#,
        )
        .bind(&kind)
        .bind(&t.org)
        .bind(code)
        .bind(rank)
        .execute(&t.db)
        .await
        .unwrap();
        sqlx::query(
            r#"INSERT INTO "LeaveBalanceAccount"(id,"userId","leaveTypeId","periodStart","periodEnd")
            SELECT $1,"userId",$1,"periodStart","periodEnd" FROM "LeaveBalanceAccount" WHERE id=$2"#,
        )
        .bind(&kind)
        .bind(&t.owner)
        .execute(&t.db)
        .await
        .unwrap();
    }
    let export = get(&t.app, "/api/v1/exports/soldes", &t.manager_cookie).await;
    assert_eq!(export.status, 200);
    let labels: Vec<_> = export.body.lines().skip(1).map(|row| row.split(';').nth(2).unwrap()).collect();
    assert_eq!(labels, ["Congés payés", "WEEKEND", "RECUP", "RTT"]);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn shortening_recalculates_after_decision_or_direct() {
    for direct in [true, false] {
        let t = LeaveCase::new().await;
        t.fund().await;
        sqlx::query(r#"UPDATE "LeaveRequest" SET "endDate"='2031-02-13' WHERE id=$1"#)
            .bind(&t.owner)
            .execute(&t.db)
            .await
            .unwrap();
        if direct {
            sqlx::query(r#"UPDATE "User" SET "autoApprove"=true WHERE id=$1"#)
                .bind(&t.owner)
                .execute(&t.db)
                .await
                .unwrap();
        }
        assert_eq!(t.act(false, "submit", 1).await.status, 200);
        if !direct {
            assert_eq!(t.act(true, "approve", 2).await.status, 200);
        }
        assert_eq!(t.balance().await, (1., 0., -3.));
        let detail = get(&t.app, &format!("/demandes/{}", t.owner), &t.cookie).await;
        assert!(detail.body.contains("id=\"shorten-date\" value=\"2031-02-12\""));
        let path = format!("/demandes/{}/raccourcir", t.owner);
        let send = |manager: bool, action: &str, version: i32| {
            post(
                &t.app,
                &path,
                if manager { &t.manager_cookie } else { &t.cookie },
                format!("version={version}&action={action}&newEndDate=2031-02-12&newEndPart=MORNING&comment=Vérifié"),
            )
        };
        let v = if direct { 2 } else { 3 };
        for day in [10, 13, 14] {
            let invalid = post(
                &t.app,
                &path,
                &t.cookie,
                format!("version={v}&action=request&newEndDate=2031-02-{day}&newEndPart=FULL"),
            )
            .await;
            assert_eq!(invalid.status, 400);
            assert!(invalid.json()["detail"].is_string());
            assert_eq!(t.balance().await, (1., 0., -3.));
        }
        assert_eq!(send(false, "request", 1).await.status, 409);
        assert_eq!(send(false, "request", v).await.status, 303);
        if !direct {
            assert_eq!(t.balance().await, (1., 0., -3.));
            assert_eq!(send(false, "approve", 4).await.status, 403);
            let review = get(&t.app, &format!("/validations/{}", t.owner), &t.manager_cookie).await;
            assert!(review.body.contains("12/02/2031 le matin"));
            assert_eq!(send(true, "reject", 4).await.status, 303);
            assert_eq!(t.balance().await, (1., 0., -3.));
            assert_eq!(send(false, "request", 5).await.status, 303);
            assert_eq!(send(true, "approve", 6).await.status, 303);
        }
        assert_eq!(t.balance().await, (2.5, 0., -1.5));
        let current: (String, String, f64) = sqlx::query_as(
            r#"SELECT status::text,"endPart"::text,"chargedQuantity"::float8 FROM "LeaveRequest" WHERE id=$1"#,
        )
        .bind(&t.owner)
        .fetch_one(&t.db)
        .await
        .unwrap();
        assert_eq!(current, ("APPROVED".into(), "MORNING".into(), 1.5));
    }
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn adjustment_replay_and_account_credit() {
    let t = LeaveCase::new().await;
    let path = "/mes-conges/ajustements";
    let me = get(&t.app, path, &t.cookie).await;
    assert_eq!(me.status, 200);
    assert!(me.body.contains("clientRequestId"));
    let client = uuid::Uuid::new_v4().to_string();
    let date = chrono::Utc::now().with_timezone(&chrono_tz::Europe::Paris).date_naive();
    let send = |q: &str| {
        post(
            &t.app,
            path,
            &t.cookie,
            format!("leaveTypeId={}&quantity={q}&reason=Reprise&clientRequestId={client}&effectiveDate={date}", t.org),
        )
    };
    assert!(me.body.contains("data-available="));
    assert_eq!(send("1.2").await.status, 422);
    assert_eq!(send("-1&direction=remove").await.status, 422);
    assert_eq!(send("1&direction=unknown").await.status, 422);
    let (a, b) = tokio::join!(send("1.5"), send("1,5"));
    assert_eq!((a.status, b.status), (303, 303));
    assert_eq!(send("1.5&direction=add").await.status, 303);
    assert_eq!(send("1.5&direction=remove").await.status, 409);
    assert_eq!(send("2").await.status, 409);
    let rows:Vec<String>=sqlx::query_scalar(r#"SELECT id FROM "BalanceAdjustmentRequest" WHERE "organizationId"=$1 AND "requesterId"=$2 AND status='PENDING'"#).bind(&t.org).bind(&t.owner).fetch_all(&t.db).await.unwrap();
    assert_eq!(rows.len(), 1);
    let history = get(&t.app, path, &t.cookie).await;
    assert_eq!(history.status, 200);
    assert!(history.body.contains("En attente de ") && history.body.contains("+1,5 j"));
    assert!(history.body.contains("Votre justification") && history.body.contains("Reprise"));
    let separate = get(&t.app, path, &t.manager_cookie).await;
    assert_eq!(separate.status, 200);
    assert!(!separate.body.contains("Reprise"));
    let path = format!("/validations/ajustements/{}", rows[0]);
    assert!(get(&t.app, "/validations?kind=balance", &t.manager_cookie).await.body.contains(&path));
    let detail = get(&t.app, &path, &t.manager_cookie).await;
    assert!(detail.body.contains("Reprise") && detail.body.contains("Après approbation"));
    assert!(detail.body.contains("adjustment-person") && detail.body.contains("Approuver la correction"));
    assert!(detail.body.contains("+1,5 j") && detail.body.contains(">13 j</strong>"));
    let (_, other) = t.other_manager().await;
    assert_eq!(get(&t.app, &path, &other).await.status, 403);
    let decide = |d: &str| post(&t.app, &path, &t.manager_cookie, format!("version=1&decision={d}"));
    assert_eq!(post(&t.app, &path, &other, "version=1&decision=approve".into()).await.status, 403);
    assert_eq!(decide("reject").await.status, 422);
    sqlx::query(r#"UPDATE "LeaveBalanceAccount" SET frozen=true WHERE id=$1"#)
        .bind(&t.owner)
        .execute(&t.db)
        .await
        .unwrap();
    assert_eq!(decide("approve").await.status, 409);
    sqlx::query(r#"UPDATE "LeaveBalanceAccount" SET frozen=false WHERE id=$1"#)
        .bind(&t.owner)
        .execute(&t.db)
        .await
        .unwrap();
    let (a, b) = tokio::join!(decide("approve"), decide("approve"));
    let mut codes = [a.status, b.status];
    codes.sort();
    assert_eq!(codes, [303, 409]);
    let ledger:(i64,f64)=sqlx::query_as(r#"SELECT count(*),sum(quantity)::float8 FROM "LeaveBalanceTransaction" WHERE "adjustmentRequestId"=$1 AND "accountId"=$2 AND type='ADJUSTMENT'"#)
    .bind(&rows[0]).bind(&t.owner).fetch_one(&t.db).await.unwrap();
    assert_eq!(ledger, (1, 1.5));
    let decided = get(&t.app, &path, &t.manager_cookie).await;
    assert!(decided.body.contains("Solde constaté") && !decided.body.contains("Après approbation"));
    assert_eq!(decided.body.matches(">13 j</strong>").count(), 2);
    assert!(!decided.body.contains("Approuver la correction"));
    let history = get(&t.app, "/mes-conges/ajustements", &t.cookie).await;
    assert!(history.body.contains("Décision de ") && history.body.contains("Approuvée"));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn handover_has_its_own_version_and_confidential_scope() {
    let t = LeaveCase::new().await;
    t.fund().await;
    let (backup, cookie) = t.other_manager().await;
    let page = format!("/demandes/{}", t.owner);
    let path = format!("{page}/relais");
    let edit = |v, note: &str| format!("action=update&version={v}&backupUserId={backup}&handoverNote={note}");
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
    assert_eq!(post(&t.app, &path, &t.manager_cookie, edit(2, "non")).await.status, 403);
    assert_eq!(post(&t.app, &path, &t.cookie, edit(2, "SuiviA")).await.status, 303);
    assert!(!get(&t.app, "/relais", &cookie).await.body.contains("SuiviA"));
    assert!(get(&t.app, &page, &t.cookie).await.body.contains("SuiviA"));
    let send = || post(&t.app, &path, &t.cookie, "action=request&version=3".into());
    let (a, b) = tokio::join!(send(), send());
    assert_eq!(a.status + b.status, 303 + 409);
    let h: String = sqlx::query_scalar(r#"SELECT id FROM "LeaveHandover" WHERE "requestId"=$1"#)
        .bind(&t.owner)
        .fetch_one(&t.db)
        .await
        .unwrap();
    let inbox = get(&t.app, "/relais", &cookie).await;
    assert_eq!(inbox.status, 200);
    assert!(inbox.body.contains("SuiviA") && !inbox.body.contains("confidentielle"));
    let url = format!("/relais/{h}");
    let accept = "action=accept&version=1";
    assert_eq!(post(&t.app, &url, &t.manager_cookie, accept.into()).await.status, 404);
    let (a, b) = tokio::join!(post(&t.app, &url, &cookie, accept.into()), post(&t.app, &url, &cookie, accept.into()));
    assert_eq!(a.status + b.status, 303 + 409);
    assert!(get(&t.app, &page, &t.cookie).await.body.contains("Confirmée"));
    assert_eq!(post(&t.app, &path, &t.cookie, edit(3, "SuiviB")).await.status, 303);
    let inbox = get(&t.app, "/relais", &cookie).await;
    assert!(inbox.body.contains("Invalidée") && !inbox.body.contains("Suivi"));
    assert_eq!(post(&t.app, &path, &t.cookie, "action=request&version=4".into()).await.status, 303);
    {
        use axum::{
            body::{Body, to_bytes},
            http::Request,
        };
        use tower::ServiceExt;
        let decline = || {
            Request::post(&url)
                .header(header::HOST, "localhost:3000")
                .header(header::ORIGIN, "http://localhost:3000")
                .header(header::ACCEPT, "application/json")
                .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
                .header(header::COOKIE, &cookie)
                .body(Body::from("action=decline&version=4"))
                .unwrap()
        };
        let reply = t.app.clone().oneshot(decline()).await.unwrap();
        assert_eq!(reply.status(), 200);
        let value: Value = serde_json::from_slice(&to_bytes(reply.into_body(), 256).await.unwrap()).unwrap();
        assert_eq!(value, serde_json::json!({"ok":true}));
        assert_eq!(t.app.clone().oneshot(decline()).await.unwrap().status(), 409);
    }
    assert!(get(&t.app, &page, &t.cookie).await.body.contains("Déclinée"));
    assert_eq!(t.act(true, "approve", 4).await.status, 200);
    let count: i64 = sqlx::query_scalar(
        r#"SELECT count(*) FROM "LeaveRequestEvent" WHERE "requestId"=$1 AND type='handover_accepted'"#,
    )
    .bind(&t.owner)
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert_eq!(count, 1);
}

impl LeaveCase {
    async fn promote(&self) {
        sqlx::query(r#"UPDATE "User" SET role='ADMIN' WHERE id=$1"#)
            .bind(&self.manager)
            .execute(&self.db)
            .await
            .unwrap();
    }
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn monthly_rates_catchup_approval_rechecks_policy_and_duplicates() {
    let t = LeaveCase::new().await;
    let base = "/admin/periode-conges";
    let path = "/admin/periode-conges/rattrapage";
    let rate = "/admin/periode-conges/taux";
    let admin = &t.manager_cookie;
    assert_eq!(get(&t.app, base, admin).await.status, 403);
    t.promote().await;
    let exercise = get(&t.app, base, admin).await;
    assert_eq!(exercise.status, 200);
    assert!(exercise.body.contains(r#"<select name="startMonth" disabled"#));
    assert!(exercise.body.contains(r#"type="hidden" name="startMonth" value="1""#));
    assert!(exercise.body.contains(r#"type="date" name="validFrom" value="1970-01-01""#));
    assert!(exercise.body.contains("février") && exercise.body.contains("décembre"));
    assert!(exercise.body.contains("les dates d’embauche, ni les temps partiels, ni les absences passées"));
    assert!(exercise.body.contains("L’aperçu ne modifie aucun solde"));
    assert_eq!(exercise.body.matches(r#"min="1970-01""#).count(), 2);
    let dates =
        |day, month| format!("startDay={day}&startMonth={month}&inactivityProjectionMonths=6&confirmPeriodChange=on");
    assert_eq!(post(&t.app, base, admin, dates(29, 2)).await.json()["code"], "invalid_period");
    assert_eq!(post(&t.app, base, admin, dates(1, 6)).await.json()["code"], "period_has_history");
    assert_eq!(post(&t.app, base, admin, dates(1, 1)).await.status, 303);
    let change = |v: &str| {
        post(&t.app, rate, admin, format!("policyId={}&validFrom=2020-01-01&validTo=&accrualRate={v}", t.org))
    };
    assert_eq!(change("2.3").await.status, 422);
    assert_eq!(change("2.5").await.status, 303);
    let updated = get(&t.app, base, admin).await;
    assert!(updated.body.contains(r#"type="date" name="validFrom" value="2020-01-01""#));
    let months = format!("userId={}&leaveTypeId={}&fromMonth=2022-01&toMonth=2022-02", t.owner, t.org);
    let preview = || post(&t.app, path, admin, format!("action=preview&{months}"));
    let approve = |p: &Reply| {
        let hash = p.body.split("name=\"hash\" value=\"").nth(1).unwrap().split('"').next().unwrap();
        post(&t.app, path, admin, format!("action=apply&hash={hash}&environment=dev&confirmed=on&{months}"))
    };
    let p = preview().await;
    assert_eq!(p.status, 200);
    assert!(p.body.contains("2 crédits pour 5 jours"));
    assert_eq!(p.body.matches("Période de solde du 2022-01-01 au 2022-12-31").count(), 2);
    assert_eq!(p.body.matches("Politique applicable · 2020-01-01 → sans fin").count(), 2);
    assert_eq!(p.body.matches("Taux 2,5 j").count(), 2);
    assert_eq!(change("1.5").await.status, 303);
    assert_eq!(approve(&p).await.json()["code"], "accrual_preview_changed");
    let p = preview().await;
    let (a, b) = tokio::join!(approve(&p), approve(&p));
    assert_eq!((a.status, b.status), (200, 200));
    let seen = preview().await;
    assert!(seen.body.contains("2 déjà inscrits"));
    assert!(seen.body.contains("Environnement dev"));
    assert!(!seen.body.contains("Confirmer le rattrapage"));
    let credited:(i64,f64)=sqlx::query_as(r#"SELECT count(*),sum(t.quantity)::float8 FROM "LeaveBalanceTransaction" t JOIN "LeaveBalanceAccount" a ON a.id=t."accountId" WHERE a."userId"=$1 AND t.type='ACCRUAL'"#)
        .bind(&t.owner).fetch_one(&t.db).await.unwrap();
    assert_eq!(credited, (2, 3.0));
    sqlx::query(
        r#"INSERT INTO "LeavePolicy"(id,"leaveTypeId",name,"validFrom") VALUES($1,$2,'Plus de crédit','2022-02-15')"#,
    )
    .bind(id())
    .bind(&t.org)
    .execute(&t.db)
    .await
    .unwrap();
    let march = post(
        &t.app,
        path,
        admin,
        format!("action=preview&{}", months.replace("2022-01", "2022-03").replace("2022-02", "2022-03")),
    )
    .await;
    assert!(march.body.contains("Sans taux"));
    assert_eq!(post(&t.app, path, &t.cookie, format!("action=preview&{months}")).await.status, 403);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn closeout_carries_debt_expires_credit_and_replays() {
    let t = LeaveCase::new().await;
    let path = "/admin/cloture";
    t.promote().await;
    let admin = &t.manager_cookie;
    let close = || post(&t.app, path, admin, "action=close&year=2021&confirmed=on".into());
    assert_eq!(get(&t.app, path, &t.cookie).await.status, 403);
    let yearly = get(&t.app, "/admin/cloture?annee=2021", admin).await;
    assert_eq!(yearly.status, 200);
    assert!(yearly.body.contains("Lancer la clôture 2021") && !yearly.body.contains(r#"value="close""#));
    let future = get(&t.app, "/admin/cloture?annee=2100", admin).await;
    assert!(!future.body.contains("Lancer la clôture 2100"));
    assert_eq!(get(&t.app, path, admin).await.status, 200);
    assert_eq!(
        post(&t.app, path, admin, "action=close&year=2100&confirmed=on".into()).await.json()["code"],
        "closeout_year_not_finished"
    );
    sqlx::query(r#"UPDATE "LeavePolicy" SET "carryoverLimit"=2.5 WHERE id=$1"#)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    for (who, amount) in [(&t.owner, 5.0), (&t.manager, -1.5)] {
        let account = id();
        sqlx::query(r#"INSERT INTO "LeaveBalanceAccount"(id,"userId","leaveTypeId","periodStart","periodEnd") VALUES($1,$2,$3,'2021-01-01','2021-12-31')"#)
            .bind(&account).bind(who).bind(&t.org).execute(&t.db).await.unwrap();
        sqlx::query(r#"INSERT INTO "LeaveBalanceTransaction"(id,"accountId",type,quantity,"effectiveDate") VALUES($1,$1,'ADJUSTMENT',$2::float8::numeric,'2021-07-01')"#)
            .bind(&account).bind(amount).execute(&t.db).await.unwrap();
    }
    let p = post(&t.app, path, admin, "action=preview&year=2021".into()).await;
    assert_eq!(p.status, 200);
    assert!(p.body.contains("1 avec expiration · 1 avec report · 1 avec dette"));
    sqlx::query(r#"INSERT INTO "CloseoutRun"(id,"organizationId",year,"actorId","startedAt","heartbeatAt") VALUES($1,$2,2021,$3,now(),now())"#)
      .bind(id()).bind(&t.org).bind(&t.manager).execute(&t.db).await.unwrap();
    assert_eq!(close().await.json()["code"], "closeout_in_progress");
    sqlx::query(
        r#"UPDATE "CloseoutRun" SET "heartbeatAt"=now()-interval '11 minutes' WHERE "organizationId"=$1 AND year=2021"#,
    )
    .bind(&t.org)
    .execute(&t.db)
    .await
    .unwrap();
    for _ in 0..2 {
        let res = close().await;
        assert_eq!(res.status, 200);
        assert!(res.body.contains("1 avec expiration · 1 avec report · 1 avec dette"));
    }
    let rows=sqlx::query_as::<_,(String,bool,f64)>(r#"SELECT a."periodStart",a.locked,sum(t.quantity)::float8 FROM "LeaveBalanceAccount" a JOIN "LeaveBalanceTransaction" t ON a.id=t."accountId" WHERE a."leaveTypeId"=$1 AND a."periodStart"<'2023-01-01' GROUP BY a.id ORDER BY 1,3"#)
        .bind(&t.org).fetch_all(&t.db).await.unwrap();
    assert_eq!(
        rows,
        vec![
            ("2021-01-01".into(), true, 0.),
            ("2021-01-01".into(), true, 0.),
            ("2022-01-01".into(), false, -1.5),
            ("2022-01-01".into(), false, 2.5)
        ]
    );
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn manager_recording_preview_privacy_and_cancellation() {
    let t = LeaveCase::new().await;
    t.fund().await;
    let base = "/equipe/absences";
    let manager = &t.manager_cookie;
    assert_eq!(get(&t.app, base, &t.cookie).await.status, 403);
    let empty = get(&t.app, base, manager).await;
    assert_eq!(empty.status, 200);
    assert!(empty.body.contains("Vos dernières saisies") && empty.body.contains("Aucune saisie ces 90 derniers jours"));
    let prefilled = get(&t.app, &format!("{base}?personne={}&debut=2031-02-12&fin=2031-02-14", t.owner), manager).await;
    assert!(prefilled.body.contains(&format!(r#"<option value="{}" selected"#, t.owner)));
    assert!(prefilled.body.contains(r#"name="startDate" required value="2031-02-12""#));
    assert!(prefilled.body.contains(r#"name="endDate" required value="2031-02-14""#));
    let outside = get(&t.app, &format!("{base}?personne={}", t.manager), manager).await;
    assert!(!outside.body.contains(&format!(r#"<option value="{}" selected"#, t.manager)));
    let form = format!(
        "targetUserId={}&leaveTypeId={}&startDate=2031-02-12&endDate=2031-02-12&dayPart=MORNING",
        t.owner, t.org
    );
    let preview = || post(&t.app, base, manager, format!("{form}&intent=preview"));
    let p = preview().await;
    assert_eq!(p.status, 200);
    assert!(p.body.contains("Solde disponible") && p.body.contains("0,5 jour"));
    assert_eq!(t.balance().await, (4., 0., 0.));
    let (_, other) = t.other_manager().await;
    assert_eq!(post(&t.app, base, &other, format!("{form}&intent=preview")).await.status, 403);
    sqlx::query(r#"INSERT INTO "UserPermissionOverride"(id,"userId",permission,effect,"updatedAt") VALUES($1,$1,'balance.view.team','DENY',now())"#).bind(&t.manager).execute(&t.db).await.unwrap();
    let p = preview().await;
    assert!(!p.body.contains("Solde disponible"));
    let key = p.body.split("name=\"previewKey\" value=\"").nth(1).unwrap().split('"').next().unwrap();
    let save = format!("{form}&intent=record&previewKey={key}");
    assert_eq!(
        post(&t.app, base, manager, save.replace("dayPart=MORNING", "dayPart=FULL")).await.json()["code"],
        "stale_preview"
    );
    let (a, b) = tokio::join!(post(&t.app, base, manager, save.clone()), post(&t.app, base, manager, save));
    let (success, refused) = if a.status == 303 { (a, b) } else { (b, a) };
    assert_eq!(success.status, 303);
    assert!((400..500).contains(&refused.status));
    let record = success.headers[header::LOCATION].to_str().unwrap().split_once('#').unwrap().1;
    assert_eq!(t.balance().await, (3.5, 0., -0.5));
    let view = get(&t.app, &format!("/demandes/{record}"), manager).await;
    assert!(view.body.contains("Annuler cette absence pour la personne"));
    let recent = get(&t.app, base, manager).await;
    assert!(recent.body.contains(&format!("/demandes/{record}")));
    assert!(!recent.body.contains("Aucune saisie ces 90 derniers jours"));
    assert!(recent.body.contains(record));
    let path = format!("{base}/{record}/annuler");
    let cancel = |v| post(&t.app, &path, manager, format!("version={v}&reason=Erreur"));
    assert_eq!(post(&t.app, &path, &other, "version=1&reason=Erreur".into()).await.status, 403);
    assert_eq!(cancel(2).await.json()["code"], "stale_version");
    assert_eq!(post(&t.app, &path, manager, "version=1&reason=".into()).await.json()["code"], "comment_required");
    assert_eq!(cancel(1).await.status, 303);
    assert_eq!(cancel(1).await.json()["code"], "not_cancellable");
    assert_eq!(t.balance().await, (4., 0., 0.));
    let counts:(i64,i64)=sqlx::query_as(r#"SELECT (SELECT count(*) FROM "Notification" WHERE "userId"=$1 AND type IN ('team_absence_recorded','team_absence_cancelled')),(SELECT count(*) FROM "LeaveRequestEvent" WHERE "requestId"=$2 AND type IN ('recorded_by_manager','cancelled'))"#).bind(&t.owner).bind(record).fetch_one(&t.db).await.unwrap();
    assert_eq!(counts, (2, 2));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn absence_choices_respect_team_features_and_managed_memberships() {
    let t = LeaveCase::new().await;
    let other = LeaveCase::new().await;
    let path = "/equipe/absences";
    let view = || get(&t.app, path, &t.manager_cookie);
    let managed = id();
    let unrelated = id();
    sqlx::query(
        r#"INSERT INTO "Team"(id,"organizationId",name,"managerId")
        VALUES ($1,$3,'Renfort',$4),($2,$3,'Hors périmètre',NULL)"#,
    )
    .bind(&managed)
    .bind(&unrelated)
    .bind(&t.org)
    .bind(&t.manager)
    .execute(&t.db)
    .await
    .unwrap();
    for team in [&managed, &unrelated, &t.org] {
        sqlx::query(r#"INSERT INTO "TeamMembership"(id,"teamId","userId","startDate") VALUES($1,$2,$3,current_date)"#)
            .bind(id())
            .bind(team)
            .bind(&t.owner)
            .execute(&t.db)
            .await
            .unwrap();
    }
    let before = view().await;
    assert_eq!(before.status, 200);
    assert!(before.body.contains(" — Exploitation, Renfort</option>"));
    assert!(!before.body.contains("Hors périmètre"));
    assert!(!before.body.contains(&other.owner));
    assert!(before.body.contains("Congés payés — décompté du solde"));
    sqlx::query(
        r#"INSERT INTO "TeamFeatureConfig"(id,"teamId","organizationId",overrides,"updatedAt")
        VALUES($1,$1,$1,'{"leave_requests":false}',now())"#,
    )
    .bind(&t.org)
    .execute(&t.db)
    .await
    .unwrap();
    let hidden = view().await;
    assert_eq!(hidden.status, 200);
    assert!(!hidden.body.contains(&format!(r#"<option value="{}""#, t.owner)));
    let form = format!(
        "intent=preview&targetUserId={}&leaveTypeId={}&startDate=2031-02-12&endDate=2031-02-12",
        t.owner, t.org
    );
    let denied = post(&t.app, path, &t.manager_cookie, form).await;
    assert_eq!(denied.status, 403);
    assert_eq!(denied.json()["code"], "feature_disabled");
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn observing_an_absence_does_not_grant_balance_rights() {
    let t = LeaveCase::new().await;
    let base = "/equipe/absences";
    let admin = &t.manager_cookie;
    let mal = id();
    sqlx::query(r#"INSERT INTO "LeaveType"(id,"organizationId",code,label,"requiresBalance") VALUES($1,$2,'MAL','Maladie',false)"#)
        .bind(&mal).bind(&t.org).execute(&t.db).await.unwrap();
    sqlx::query(r#"INSERT INTO "UserPermissionOverride"(id,"userId",permission,effect,"updatedAt") VALUES($1,$1,'request.approve.team','DENY',now())"#).bind(&t.manager).execute(&t.db).await.unwrap();
    let form =
        |kind: &str| format!("targetUserId={}&leaveTypeId={kind}&startDate=2033-06-13&endDate=2033-06-13", t.owner);
    let preview = |kind: &str| post(&t.app, base, admin, format!("intent=preview&{}", form(kind)));
    let observed = get(&t.app, base, admin).await;
    assert!(observed.body.contains("record-type-hint") && observed.body.contains("Maladie</option>"));
    assert!(!observed.body.contains("Congés payés — décompté du solde"));
    assert_eq!(preview(&t.org).await.json()["code"], "approval_right_required");
    assert_eq!(preview(&mal).await.json()["code"], "holiday_year_missing");
    sqlx::query(r#"INSERT INTO "Holiday"(id,"holidayCalendarId",date,name) VALUES($1,$2,'2033-01-01','Jour de test')"#)
        .bind(id())
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    let p = preview(&mal).await;
    assert_eq!(p.status, 200);
    assert!(p.body.contains("sans incidence"));
    let key = p.body.split("name=\"previewKey\" value=\"").nth(1).unwrap().split('"').next().unwrap();
    let result = post(&t.app, base, admin, format!("intent=record&previewKey={key}&{}", form(&mal))).await;
    assert_eq!(result.status, 303);
    let n: i64 = sqlx::query_scalar(
        r#"SELECT count(*) FROM "LeaveBalanceAccount" WHERE "userId"=$1 AND "periodStart"='2033-01-01'"#,
    )
    .bind(&t.owner)
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert_eq!(n, 0);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn retention_is_scoped_confirmed_and_repeatable() {
    let t = LeaveCase::new().await;
    t.promote().await;
    let other = LeaveCase::new().await;
    let path = "/admin/retention";
    let remove = "/admin/retention/purger";
    let admin = &t.manager_cookie;
    assert_eq!(get(&t.app, path, &t.cookie).await.status, 403);
    for case in [&t, &other] {
        sqlx::query(r#"UPDATE "Notification" SET "createdAt"=now()-interval '400 days' WHERE "userId"=$1"#)
            .bind(&case.owner)
            .execute(&case.db)
            .await
            .unwrap();
    }
    let count = || {
        sqlx::query_scalar::<_, i64>(r#"SELECT count(*) FROM "Notification" WHERE "userId" IN ($1,$2)"#)
            .bind(&t.owner)
            .bind(&other.owner)
            .fetch_one(&t.db)
    };
    let status = get(&t.app, path, admin).await;
    assert_eq!(status.status, 200);
    assert!(status.body.contains("1 ligne concernée"));
    let limits = status.body.split_once("Dates limites de suppression").unwrap().1;
    assert_eq!(limits.matches("<time datetime=").count(), 5);
    assert!(limits.contains("Demandes archivées") && limits.contains("Jours de travail"));
    assert!(!status.body.contains("Dernières purges"));
    assert_eq!(count().await.unwrap(), 2);
    let policies: i64 = sqlx::query_scalar(r#"SELECT count(*) FROM "RetentionPolicy" WHERE "organizationId"=$1"#)
        .bind(&t.org)
        .fetch_one(&t.db)
        .await
        .unwrap();
    assert_eq!(policies, 0);
    let config = |days| {
        post(
            &t.app,
            path,
            admin,
            format!(
                "organizationId={}&notificationsDays=365&auditDays=60&archivedRequestsDays=365&messagesDays=90&accountRequestsDays=90&operationsDays={days}",
                t.org
            ),
        )
    };
    assert_eq!(config(364).await.status, 422);
    assert_eq!(config(365).await.status, 303);
    let submit =
        |org: &str, word: &str| post(&t.app, remove, admin, format!("organizationId={org}&confirmation={word}"));
    assert_eq!(submit(&t.org, "non").await.status, 422);
    assert_eq!(submit(&other.org, "PURGER").await.status, 403);
    assert_eq!(count().await.unwrap(), 2);
    let first = submit(&t.org, "PURGER").await;
    assert_eq!(first.status, 200);
    assert!(first.body.contains("1 ligne supprimée"));
    assert!(submit(&t.org, "PURGER").await.body.contains("0 lignes supprimées"));
    let remaining: Vec<String> = sqlx::query_scalar(r#"SELECT "userId" FROM "Notification" WHERE "userId" IN ($1,$2)"#)
        .bind(&t.owner)
        .bind(&other.owner)
        .fetch_all(&t.db)
        .await
        .unwrap();
    assert_eq!(remaining, vec![other.owner.clone()]);
    let trace: i64 = sqlx::query_scalar(
        r#"SELECT count(*) FROM "AuditEvent" WHERE "organizationId"=$1 AND action='retention.purge'"#,
    )
    .bind(&t.org)
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert_eq!(trace, 2);
    let history = get(&t.app, path, admin).await;
    let latest = history.body.split_once("Dernières purges").unwrap().1.split_once("</ol>").unwrap().0;
    assert_eq!(latest.matches("<li>").count(), 2);
    assert!(latest.contains("0 lignes supprimées") && latest.contains("1 ligne supprimée"));
    other.promote().await;
    let separate = get(&other.app, path, &other.manager_cookie).await;
    assert_eq!(separate.status, 200);
    assert!(!separate.body.contains("Dernières purges"));
    for _ in 0..4 {
        assert_eq!(submit(&t.org, "PURGER").await.status, 200);
    }
    let history = get(&t.app, path, admin).await;
    let latest = history.body.split_once("Dernières purges").unwrap().1.split_once("</ol>").unwrap().0;
    assert_eq!(latest.matches("0 lignes supprimées").count(), 5);
    assert!(!latest.contains("1 ligne supprimée"));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn reminders_use_current_step_event_membership_and_privacy() {
    let t = LeaveCase::new().await;
    t.fund().await;
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
    let (admin, _) = t.other_manager().await;
    let (optout, _) = t.other_manager().await;
    sqlx::query(r#"UPDATE "User" SET role='ADMIN',"notifyReminders"=(id=$1) WHERE id IN ($1,$2)"#)
        .bind(&admin)
        .bind(&optout)
        .execute(&t.db)
        .await
        .unwrap();
    sqlx::query(r#"UPDATE "LeaveRequest" SET "submittedAt"='2031-02-01 23:30:00' WHERE id=$1"#)
        .bind(&t.owner)
        .execute(&t.db)
        .await
        .unwrap();
    sqlx::query(r#"INSERT INTO "TeamEventType"(id,"organizationId",label,"updatedAt") VALUES($1,$1,'Brief',now())"#)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    sqlx::query(r#"INSERT INTO "TeamEventReminderOption"(id,"organizationId","daysBefore",label,"updatedAt") VALUES($1,$1,1,'Veille',now())"#).bind(&t.org).execute(&t.db).await.unwrap();
    sqlx::query(r#"INSERT INTO "TeamEvent"(id,"organizationId","teamId","createdById","eventTypeId","reminderOptionId",title,"startDate","endDate",recurrence,"updatedAt") VALUES($1,$1,$1,$2,$1,$1,'Collectif','2031-01-29','2031-01-29','WEEKLY',now())"#).bind(&t.org).bind(&t.manager).execute(&t.db).await.unwrap();
    sqlx::query(r#"INSERT INTO "TeamMembership"(id,"teamId","userId","startDate","endDate") VALUES($2,$1,$2,'2031-02-05 13:00:00','2031-02-05 14:00:00'),($3,$1,$3,NULL,NULL),($4,$1,$4,NULL,'2031-02-04')"#).bind(&t.org).bind(&admin).bind(&optout).bind(&t.manager).execute(&t.db).await.unwrap();
    let c = config(&test_url(), "300");
    let run = |day: i32| tempo::web::reminders_job(&c, format!("2031-02-{day:02}T08:00:00Z").parse().unwrap());
    let count = |who: &str, kind: &str| {
        sqlx::query_scalar::<_, i64>(r#"SELECT count(*) FROM "Notification" WHERE "userId"=$1 AND type=$2"#)
            .bind(who.to_owned())
            .bind(kind.to_owned())
            .fetch_one(&t.db)
    };
    run(3).await.unwrap();
    assert_eq!(count(&t.manager, "reminder_approval_j2").await.unwrap(), 0);
    for _ in 0..2 {
        run(4).await.unwrap();
    }
    assert_eq!(count(&t.manager, "reminder_approval_j2").await.unwrap(), 1);
    for (who, n) in [(&t.owner, 1), (&admin, 1), (&optout, 0), (&t.manager, 0)] {
        assert_eq!(count(who, "reminder_team_event").await.unwrap(), n);
    }
    run(7).await.unwrap();
    assert_eq!(count(&admin, "reminder_escalation_j5").await.unwrap(), 1);
    assert_eq!(count(&optout, "reminder_escalation_j5").await.unwrap(), 0);
    assert_eq!(t.act(true, "approve", 2).await.status, 200);
    for _ in 0..2 {
        run(10).await.unwrap();
    }
    assert_eq!(count(&t.manager, "reminder_leave_j1").await.unwrap(), 1);
}

fn hidden<'a>(page: &'a Reply, key: &str) -> &'a str {
    assert_eq!(page.status, 200);
    page.body
        .split(&format!("name=\"{key}\" value=\""))
        .nth(1)
        .unwrap_or_else(|| panic!("champ absent {key}"))
        .split('"')
        .next()
        .unwrap()
}
impl LeaveCase {
    async fn clock_policy(&self) {
        let path = "/admin/badgeuses";
        let form = || {
            format!(
                "operation=policy&teamId={}&version=0&effectiveFrom=2020-01-01&timeZone=Europe%2FParis&workDayStart=00%3A00&attendanceEnabled=on&webClockEnabled=on&attendanceToleranceMinutes=10&reminderEnabled=on&reminderDelayMinutes=30&reminderManagerEscalationMinutes=60",
                self.org
            )
        };
        assert_eq!(post(&self.app, path, &self.cookie, form()).await.status, 403);
        self.promote().await;
        let before = get(&self.app, path, &self.manager_cookie).await;
        assert_eq!(before.status, 200);
        assert!(before.body.contains("Aucune règle en vigueur"));
        assert!(
            before.body.contains("Rappels de sortie oubliée") && before.body.contains("Désactivés pour cette équipe")
        );
        assert!(
            before.body.contains("Aucun rappel créé pour cette équipe.")
                && before.body.contains("attendance-timezones")
        );
        assert!(before.body.contains("La première règle apparaîtra ici après enregistrement."));
        assert_eq!(post(&self.app, path, &self.manager_cookie, form()).await.status, 303);
        assert_eq!(post(&self.app, path, &self.manager_cookie, form()).await.status, 409);
        let history = get(&self.app, path, &self.manager_cookie).await;
        assert!(history.body.contains("En vigueur"));
        assert!(history.body.contains("Activés : 30 minutes après la fin publiée"));
        assert!(
            history.body.contains("Remontée après 60 minutes.") && history.body.contains("Aucune plage de silence.")
        );
        assert!(history.body.contains("Version 1 · mercredi 1 janvier 2020"));
    }
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn clock_replay_stale_snapshot_and_historical_access() {
    let t = LeaveCase::new().await;
    t.clock_policy().await;
    let path = "/pointage";
    let p = get(&t.app, path, &t.cookie).await;
    assert!(p.body.contains("Hors service") && p.body.contains("Temps travaillé") && p.body.contains("Durée prévue"));
    let original = hidden(&p, "snapshotToken");
    let form = |kind: &str, event: &str, snapshot: &str| {
        format!("operation=clock&kind={kind}&teamId={}&eventId={event}&snapshotToken={snapshot}", t.org)
    };
    let invalid = post(&t.app, path, &t.cookie, form("UNKNOWN", "a", original)).await;
    assert_eq!(invalid.status, 422);
    assert_eq!(invalid.json()["code"], "invalid_kind");
    assert_eq!(invalid.json()["detail"], "Choisissez une action de pointage valide.");
    let initial = || post(&t.app, path, &t.cookie, form("IN", "a", original));
    let (a, b) = tokio::join!(initial(), initial());
    assert_eq!((a.status, b.status), (303, 303));
    let active = get(&t.app, path, &t.cookie).await;
    assert!(active.body.contains("En service") && active.body.matches("data-running-ms").count() == 1);
    for message in [
        "Segments terminés uniquement",
        "Cette journée contient un service ouvert",
        "estimation provisoire",
        "Chronologie des pointages",
    ] {
        assert!(active.body.contains(message), "{message}");
    }
    let (_, panel) = active.body.split_once("id=\"journee\"").unwrap();
    assert!(!panel.contains("Consulter une journée"));
    assert!(panel.contains("Temps travaillé enregistré"));
    let targets = [a.headers[header::LOCATION].to_str().unwrap(), b.headers[header::LOCATION].to_str().unwrap()];
    for label in ["attendance_replayed", "attendance_recorded"] {
        assert_eq!(targets.iter().filter(|v| v.contains(label)).count(), 1);
    }
    assert_eq!(post(&t.app, path, &t.cookie, form("OUT", "a", original)).await.json()["code"], "idempotency_conflict");
    assert_eq!(post(&t.app, path, &t.cookie, form("OUT", "b", original)).await.json()["code"], "stale_clock");
    for kind in ["BREAK_START", "BREAK_END", "OUT"] {
        if kind == "OUT" {
            sqlx::query(r#"UPDATE "Team" SET active=false WHERE id=$1"#).bind(&t.org).execute(&t.db).await.unwrap();
        }
        let p = get(&t.app, path, &t.cookie).await;
        if kind == "BREAK_END" {
            assert!(p.body.contains("Pauses terminées uniquement"));
            assert!(p.body.contains("Début de pause"));
        }
        let f = form(kind, kind, hidden(&p, "snapshotToken"));
        let r = post(&t.app, path, &t.cookie, f).await;
        assert_eq!(r.status, 303, "{kind}");
    }
    assert_eq!(initial().await.status, 303);
    let p = get(&t.app, path, &t.cookie).await;
    assert_eq!(p.status, 200);
    assert!(p.body.contains("archivée"));
    assert!(!p.body.contains("snapshotToken"));
    let n = sqlx::query_scalar::<_, i64>(
        r#"SELECT count(*) FROM "AttendancePunch" WHERE "organizationId"=$1 AND "userId"=$2"#,
    )
    .bind(&t.org)
    .bind(&t.owner)
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert_eq!(n, 4);
    let recorded = sqlx::query_scalar::<_, String>(
        r#"SELECT p.kind::text FROM "AuditEvent" a JOIN "AttendancePunch" p
             ON p.id=a."subjectId" AND a."organizationId"=p."organizationId"
           WHERE a."organizationId"=$1 AND a.action='attendance.punch.recorded'
             AND a."actorId"=$2 AND p."userId"=$2 AND p."teamId"=$1
             AND a.data->>'teamId'=$1 AND a.data->>'kind'=p.kind::text
           ORDER BY p.kind::text"#,
    )
    .bind(&t.org)
    .bind(&t.owner)
    .fetch_all(&t.db)
    .await
    .unwrap();
    assert_eq!(recorded, ["BREAK_END", "BREAK_START", "IN", "OUT"]);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn clock_correction_decision_and_approved_time() {
    let t = LeaveCase::new().await;
    t.clock_policy().await;
    let path = "/pointage";
    let date = "2025-02-11";
    let url = format!("{path}?teamId={}&date={date}&userId={}", t.org, t.owner);
    let p = get(&t.app, &url, &t.cookie).await;
    let tag = hidden(&p, "fingerprint");
    assert!(p.body.contains("id=\"edit-punches\""));
    let preview = |version: &str, points: &str| {
        post(
            &t.app,
            path,
            &t.cookie,
            format!(
                "operation=preview-correction&teamId={}&workDate={date}&fingerprint={version}&points={points}",
                t.org
            ),
        )
    };
    let precise = format!("IN+{date}T09:00:00.123%0AOUT+{date}T16:45:00.456");
    let checked = preview(tag, &precise).await;
    assert_eq!(checked.status, 200, "{}", checked.body);
    assert_eq!(checked.json()["after"]["workedMilliseconds"], 27_900_333);
    assert_eq!(checked.json()["before"]["workedMilliseconds"], 0);
    assert_eq!(preview(tag, "").await.json()["after"]["workedMilliseconds"], 0);
    assert_eq!(preview(tag, &format!("IN+{date}T09:00")).await.json()["code"], "correction_incomplete");
    assert_eq!(preview(tag, "IN+2025-02-10T09:00%0AOUT+2025-02-10T16:00").await.json()["code"], "wrong_work_day");
    assert_eq!(preview("stale", &precise).await.status, 409);
    assert_eq!(
        sqlx::query_scalar::<_, i64>(r#"SELECT count(*) FROM "AttendanceCorrection" WHERE "organizationId"=$1"#)
            .bind(&t.org)
            .fetch_one(&t.db)
            .await
            .unwrap(),
        0
    );
    let propose = || {
        post(
            &t.app,
            path,
            &t.cookie,
            format!(
                "operation=correction&teamId={}&workDate={date}&fingerprint={tag}&points=IN+{date}T09%3A00%0AOUT+{date}T16%3A45&reason=Badge+oubli%C3%A9",
                t.org
            ),
        )
    };
    assert_eq!(propose().await.status, 303);
    assert_eq!(preview(tag, &precise).await.json()["code"], "pending_correction");
    assert_eq!(propose().await.json()["code"], "pending_correction");
    let p = get(&t.app, &url, &t.cookie).await;
    let id = hidden(&p, "correctionId");
    let withdraw = || post(&t.app, path, &t.cookie, format!("operation=withdraw&correctionId={id}&version=1"));
    assert_eq!(withdraw().await.status, 303);
    assert_eq!(withdraw().await.status, 409);
    assert_eq!(propose().await.status, 303);
    let p = get(&t.app, &url, &t.manager_cookie).await;
    let queue = get(
        &t.app,
        &format!("/equipe-maintenant?teamId={}&reviewFrom={date}&reviewTo={date}&reviewType=PENDING_CORRECTION", t.org),
        &t.manager_cookie,
    )
    .await;
    assert_eq!(queue.status, 200);
    assert!(queue.body.contains("Pointages à examiner"));
    assert!(queue.body.contains("<strong>Correction en attente</strong>"));
    assert!(!queue.body.contains("Badge oublié"));
    let overview = format!("/pointage?teamId={}&date={date}&vue=equipe", t.org);
    let managed = get(&t.app, &overview, &t.manager_cookie).await;
    assert!(managed.body.contains("1 correction en attente"));
    assert!(!managed.body.contains("Badge oublié"));
    assert!(!get(&t.app, &overview, &t.cookie).await.body.contains("attendance-summary"));
    let cid = hidden(&p, "correctionId");
    let decision = || format!("operation=review&correctionId={cid}&version=1&fingerprint={tag}&decision=approve");
    assert_eq!(post(&t.app, path, &t.cookie, decision()).await.status, 403);
    let foreign = LeaveCase::new().await;
    foreign.promote().await;
    assert_eq!(post(&foreign.app, path, &foreign.manager_cookie, decision()).await.status, 404);
    assert!(!get(&foreign.app, &url, &foreign.manager_cookie).await.body.contains("Badge oublié"));
    let approve = || post(&t.app, path, &t.manager_cookie, decision());
    let (a, b) = tokio::join!(approve(), approve());
    let mut codes = [a.status, b.status];
    codes.sort();
    assert_eq!(codes, [303, 409]);
    let p = get(&t.app, &url, &t.manager_cookie).await;
    let updated = hidden(&p, "fingerprint");
    assert_ne!(tag, updated);
    let validate = |v: &str| {
        post(
            &t.app,
            path,
            &t.manager_cookie,
            format!(
                "operation=approve-day&userId={}&teamId={}&workDate={date}&version=0&fingerprint={v}",
                t.owner, t.org
            ),
        )
    };
    assert_eq!(validate(tag).await.status, 409);
    assert_eq!(validate(updated).await.status, 303);
    assert_eq!(validate(updated).await.status, 409);
    let managed = get(&t.app, &overview, &t.manager_cookie).await;
    assert!(managed.body.contains("Validée · "));
    assert!(!managed.body.contains("1 correction en attente"));
    let day = get(&t.app, &url, &t.cookie).await;
    assert!(day.body.contains("Enregistrements d’origine conservés"));
    assert!(day.body.contains("11/02/2025 16:45:00"));
    assert!(day.body.contains("Journée validée par un responsable."));
    assert!(day.body.contains("Temps travaillé enregistré</span><strong>7 h 45 min"));
    assert!(!day.body.contains("Segments terminés uniquement"));
    let value =
        sqlx::query_scalar::<_, i64>(r#"SELECT "approvedMilliseconds" FROM "AttendanceDayApproval" WHERE "userId"=$1"#)
            .bind(&t.owner)
            .fetch_one(&t.db)
            .await
            .unwrap();
    assert_eq!(value, 465 * 60000);
    let own = get(&t.app, "/api/v1/me/export", &t.cookie).await;
    assert_eq!(own.status, 200);
    let history = own.json();
    assert_eq!(history["attendance"]["dayApprovals"][0]["approvedMinutes"], 465.0);
    assert_eq!(history["counts"]["attendanceCorrections"], 2);

    let managed = format!("/api/v1/exports/pointage?teamId={}&from={date}&to={date}", t.org);
    let personal = format!("/api/v1/me/attendance-statement?from={date}&to={date}&userId={}", t.manager);
    assert_eq!(get(&t.app, &managed, &t.cookie).await.status, 403);
    assert_eq!(get(&foreign.app, &managed, &foreign.manager_cookie).await.status, 403);
    for r in [get(&t.app, &managed, &t.manager_cookie).await, get(&t.app, &personal, &t.cookie).await] {
        assert_eq!(r.status, 200);
        assert!(r.body.contains(";2025-02-11;465;0;"));
        assert!(r.body.contains(";Complète;Oui;Validée;"));
        assert!(!r.body.contains("Badge oublié"));
    }
    assert_eq!(get(&t.app, &personal, &t.manager_cookie).await.body.lines().count(), 1);
    assert_eq!(
        get(&t.app, "/api/v1/me/attendance-statement?from=2020-01-01&to=2025-02-11", &t.cookie).await.status,
        400
    );
    let page = get(&t.app, &url, &t.cookie).await;
    assert!(page.body.contains("Journée validée"));
    let overview = get(&t.app, &format!("{url}&vue=equipe"), &t.manager_cookie).await;
    assert_eq!(overview.status, 200);
    assert!(overview.body.contains("7 h 45"));
    let period = get(&t.app, &format!("/pointage/bilan?teamId={}&date={date}", t.org), &t.cookie).await;
    assert_eq!(period.status, 200);
    assert!(period.body.contains("1 validée(s)") && period.body.contains(" · Validée"));
    assert!(period.body.contains(r#"<data value="1">1 validée(s)</data>"#));
    assert!(period.body.contains(r#"Lecture du <time datetime=""#));
    assert!(period.body.contains(r#"<time datetime="PT0M">0 h 00 min</time>"#));
    assert_eq!(period.body.matches("#journee").count(), 7);
    assert!(period.body.matches("7 h 45").count() >= 4);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn attendance_period_published_half_leave_and_pagination() {
    let t = LeaveCase::new().await;
    t.fund().await;
    sqlx::query(r#"UPDATE "LeaveRequest" SET "startPart"='MORNING',"endPart"='MORNING' WHERE id=$1"#)
        .bind(&t.owner)
        .execute(&t.db)
        .await
        .unwrap();
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
    assert_eq!(t.act(true, "approve", 2).await.status, 200);
    t.clock_policy().await;
    sqlx::query(r#"INSERT INTO "TeamPlanningDraft"(id,"organizationId","teamId","startDate","endDate","configVersion","settingsSnapshot",status,"createdById","publishedById","publishedAt","updatedAt")
     VALUES($1,$1,$1,'2031-02-11','2031-02-12',1,'{}','PUBLISHED',$2,$2,now(),now())"#).bind(&t.org).bind(&t.manager).execute(&t.db).await.unwrap();
    sqlx::query(r#"INSERT INTO "TeamShift"(id,"organizationId","teamId","draftId","userId",date,"slotCode","positionCode","startMinute","endMinute","breakMinutes","plannedBreaks","startsAt","endsAt",active,"updatedAt")
     VALUES($1,$1,$1,$1,$2,'2031-02-11','AM','A',540,1020,30,'[{"startMinute":630,"durationMinutes":30,"dayOffset":0}]','2031-02-11 08:00:00','2031-02-11 16:00:00',true,now())"#).bind(&t.org).bind(&t.owner).execute(&t.db).await.unwrap();
    let base = format!("/pointage/bilan?teamId={}&date=2031-02-11", t.org);
    let summary = get(&t.app, &base, &t.cookie).await;
    assert_eq!(summary.status, 200);
    // Pause de 10 h 30 déjà comprise dans la demi-journée de congé. Il reste 12 h à 17 h.
    assert!(summary.body.contains("5 h 00"));
    assert!(summary.body.contains(r#"name="date" value="2031-02-10""#));
    let day = get(&t.app, &format!("/pointage?teamId={}&date=2031-02-11", t.org), &t.cookie).await;
    assert!(day.body.contains("Journée du mardi 11 février 2031"));
    let recorded = day.body.split_once("Temps travaillé enregistré").unwrap().1;
    assert!(recorded.contains("Durée prévue</span><strong>5 h 00 min</strong>"));
    assert!(recorded.contains("Pauses enregistrées</span><strong>0 h 00 min</strong>"));
    let first = hidden(&day, "fingerprint").to_owned();
    sqlx::query(r#"UPDATE "TeamShift" SET version=version+1 WHERE id=$1"#).bind(&t.org).execute(&t.db).await.unwrap();
    let revised = get(&t.app, &format!("/pointage?teamId={}&date=2031-02-11", t.org), &t.cookie).await;
    assert_ne!(first, hidden(&revised, "fingerprint"));
    let team = format!("{base}&vue=team&periode=month");
    assert_eq!(get(&t.app, &team, &t.cookie).await.status, 403);
    for page in ["0", "-1", "1.5", "aucune", "1001", "NaN", ""] {
        let invalid = get(&t.app, &format!("{base}&page={page}"), &t.cookie).await;
        assert_eq!(invalid.status, 422, "{page}");
        assert_eq!(invalid.json()["code"], "invalid_attendance_period");
    }
    assert_eq!(get(&t.app, &format!("{base}&page=1.0"), &t.cookie).await.status, 200);
    for (url, message) in
        [(&team, "réservé à ses responsables"), (&format!("{base}&page=abc"), "un périmètre et une page valides")]
    {
        use axum::{
            body::{Body, to_bytes},
            http::Request,
        };
        use tower::ServiceExt;
        let req = Request::builder()
            .uri(url)
            .header(header::COOKIE, &t.cookie)
            .header(header::ACCEPT, "text/html,application/xhtml+xml")
            .body(Body::empty())
            .unwrap();
        let reply = t.app.clone().oneshot(req).await.unwrap();
        assert_eq!(reply.status(), 200);
        let text = String::from_utf8(to_bytes(reply.into_body(), usize::MAX).await.unwrap().to_vec()).unwrap();
        assert!(text.contains(message));
        assert!(text.contains("Revenir à mon bilan hebdomadaire"));
        assert!(text.contains(&format!("href=\"/pointage/bilan?teamId={}\"", t.org)));
        assert!(!text.contains("period-totals") && !text.contains("#journee"));
    }
    sqlx::query(r#"INSERT INTO "User"(id,"organizationId","primaryTeamId",email,"firstName","lastName","passwordHash","updatedAt")
        SELECT $1||'-'||n,$1,$1,$1||'-'||n,'Membre',n::text,u."passwordHash",now() FROM "User" u CROSS JOIN generate_series(1,21) n WHERE u.id=$2"#).bind(&t.org).bind(&t.owner).execute(&t.db).await.unwrap();
    let second = get(&t.app, &format!("{team}&page=999"), &t.manager_cookie).await;
    assert_eq!(second.status, 200);
    assert_eq!(second.body.matches("#journee").count(), 2 * 28);
    for marker in ["Page 2 sur 2", "22 personnes", "5 h 00", r#"name="date" value="2031-02-01""#] {
        assert!(second.body.contains(marker), "{marker}");
    }
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn docs_and_calendar_preferences_obey_live_rights() {
    let t = LeaveCase::new().await;
    for url in ["/api/docs", "/api/docs/maintenance", "/admin/documentation", "/screenshots/documentation-pilotage.png"]
    {
        assert_eq!(get(&t.app, url, &t.cookie).await.status, 403);
    }
    assert_eq!(get(&t.app, "/api/docs", "").await.status, 401);
    let list = get(&t.app, "/api/docs", &t.manager_cookie).await;
    assert_eq!(list.status, 200);
    let index = list.json();
    let entries = index.as_array().unwrap();
    assert_eq!(entries.len(), 9);
    for entry in entries {
        let slug = entry["slug"].as_str().unwrap();
        let data = get(&t.app, &format!("/api/docs/{slug}"), &t.manager_cookie).await;
        assert_eq!(data.status, 200);
        assert_eq!(data.json()["slug"], slug);
        assert!(data.json()["sections"].as_array().is_some_and(|s| !s.is_empty()));
    }
    let html = get(&t.app, "/admin/documentation?doc=guide-utilisateurs", &t.manager_cookie).await;
    assert!(html.body.contains(r#"id="guide-select""#));
    assert!(html.body.contains(r#"value="guide-utilisateurs" selected"#));
    for entry in entries {
        let slug = entry["slug"].as_str().unwrap();
        assert!(html.body.contains(&format!("href=\"/admin/documentation?doc={slug}\"")));
        assert!(html.body.contains(&format!("<option value=\"{slug}\"")));
    }
    assert!(html.body.contains("documentation-accueil.png"));
    assert_eq!(get(&t.app, "/api/docs/missing", &t.manager_cookie).await.status, 404);
    let save = |f: Value| post(&t.app, "/api/v1/prefs", &t.cookie, f.to_string());
    for bad in [
        serde_json::json!({"key":"n/a","value":""}),
        serde_json::json!({"key":"nav:ordre","value":42}),
        serde_json::json!({"key":"cal:vue","value":"zzz"}),
    ] {
        let res = save(bad).await;
        assert_eq!(res.status, 400);
        assert_eq!(res.json()["ok"], false);
        assert!(!res.headers.contains_key(header::SET_COOKIE));
    }
    let nav = save(serde_json::json!({"key":"nav:liens","value":"é\r\n;="})).await;
    let cookie = nav.headers[header::SET_COOKIE].to_str().unwrap();
    assert!(cookie.contains("%C3%A9%0D%0A%3B%3D") && cookie.contains("HttpOnly"));
    assert_eq!(save(serde_json::json!({"key":"cal:vue","value":"agenda"})).await.status, 200);
    let other = id();
    sqlx::query(r#"INSERT INTO "Team"(id,"organizationId",name) VALUES($1,$2,'Saison')"#)
        .bind(&other)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    sqlx::query(r#"INSERT INTO "UserPermissionOverride"(id,"userId",permission,effect,"updatedAt") VALUES($1,$1,'calendar.view.all','DENY',now())"#).bind(&t.owner).execute(&t.db).await.unwrap();
    sqlx::query(r#"INSERT INTO "TeamMembership"(id,"teamId","userId","startDate","endDate") VALUES($1,$1,$2,'2031-02-01 11:00:00','2031-02-01 20:00:00')"#).bind(&other).bind(&t.owner).execute(&t.db).await.unwrap();
    let team = |day: &str| {
        save(serde_json::json!({"key":"cal:equipe","value":other,"calendarVisibleStart":day,"calendarVisibleEnd":day}))
    };
    let current = || {
        sqlx::query_as::<_, (String, String)>(r#"SELECT "calendarView","calendarTeamId" FROM "User" WHERE id=$1"#)
            .bind(&t.owner)
            .fetch_one(&t.db)
    };
    assert_eq!(team("2031-01-31").await.status, 200);
    assert_eq!(current().await.unwrap(), ("liste-mois".to_string(), t.org.clone()));
    assert_eq!(team("2031-02-01").await.status, 200);
    assert_eq!(current().await.unwrap().1, other);
    sqlx::query(r#"INSERT INTO "UserPermissionOverride"(id,"userId",permission,effect,"updatedAt") VALUES($1,$2,'calendar.view.team','DENY',now())"#).bind(id()).bind(&t.owner).execute(&t.db).await.unwrap();
    assert_eq!(team("2031-02-01").await.status, 400);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable"]
async fn profile_birthday_and_notifications() {
    let t = LeaveCase::new().await;
    let page = get(&t.app, "/profil", &t.cookie).await;
    assert_eq!(page.status, 200);
    assert!(page.body.contains("notifyDecisions") && !page.body.contains("/profil/equipes/"));
    assert!(page.body.contains(r#"step="0.05" value="1" name="zoom""#));
    for (date, status) in [("2026-02-29", 422), ("9999-12-31", 422), ("1992-02-29", 303), ("", 303)] {
        let r =
            post(&t.app, "/profil", &t.cookie, format!("action=birthday&birthdayVisible=true&birthDate={date}")).await;
        assert_eq!(r.status, status);
        let (birth, visible) = sqlx::query_as::<_, (Option<String>, bool)>(
            r#"SELECT "birthDate","birthdayVisible" FROM "User" WHERE id=$1"#,
        )
        .bind(&t.owner)
        .fetch_one(&t.db)
        .await
        .unwrap();
        assert_eq!(visible, date == "1992-02-29");
        assert_eq!(birth.as_deref(), visible.then_some("1992-02-29"));
    }
    let audit = sqlx::query_scalar::<_, String>(
        r#"SELECT data::text FROM "AuditEvent" WHERE "organizationId"=$1 AND action='user.update_birth_date'"#,
    )
    .bind(&t.org)
    .fetch_all(&t.db)
    .await
    .unwrap();
    assert_eq!(audit.len(), 2);
    assert!(audit.iter().all(|s| !s.contains("1992")));
    assert_eq!(
        post(&t.app, "/profil", &t.cookie, "action=notifications&notifyReminders=true".into()).await.status,
        303
    );
    let prefs = sqlx::query_as::<_, (bool, bool, bool)>(
        r#"SELECT "notifyDecisions","notifyApprovals","notifyReminders" FROM "User" WHERE id=$1"#,
    )
    .bind(&t.owner)
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert_eq!(prefs, (false, false, true));
    let other = LeaveCase::new().await;
    let settings = || {
        sqlx::query_as::<_, (bool, bool, bool)>(
            r#"SELECT "notifyDecisions","notifyApprovals","notifyReminders" FROM "User" WHERE id=$1"#,
        )
        .bind(&other.owner)
        .fetch_one(&t.db)
    };
    let before = settings().await.unwrap();
    let form = format!("action=notifications&notifyApprovals=true&userId={}&organizationId={}", other.owner, other.org);
    assert_eq!(post(&t.app, "/profil", &t.cookie, form).await.status, 303);
    assert_eq!(settings().await.unwrap(), before);
    let page = get(&t.app, "/profil", &t.cookie).await;
    let checked = |name: &str| {
        page.body.split_once(&format!("name=\"{name}\"")).unwrap().1.split_once('>').unwrap().0.contains("checked")
    };
    assert!(checked("notifyApprovals"));
    assert!(!checked("notifyDecisions") && !checked("notifyReminders"));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable"]
async fn private_picture_lifecycle() {
    use axum::{
        body::{Body, to_bytes},
        http::Request,
    };
    use tower::ServiceExt;
    let t = LeaveCase::new().await;
    let other = LeaveCase::new().await;
    let mut c = config(&test_url(), "300");
    let dir = std::env::temp_dir().join(id());
    c.uploads = dir.clone();
    let app = router(c);
    let route = format!("/profil/equipes/{}/avatar", t.org);
    let picture = |path: &str, cookie: &str, action: &str, bytes: &[u8]| {
        let mut body = Vec::new();
        for (k, v) in
            [("action", action), ("color", "#ab23ff"), ("offsetX", "-32"), ("zoom", "1.43"), ("emojiValue", "🦊")]
        {
            body.extend(format!("--tempo\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n").bytes());
        }
        body.extend(b"--tempo\r\nContent-Disposition: form-data; name=\"avatar\"; filename=\"../../pirate.png\"\r\nContent-Type: image/png\r\n\r\n");
        body.extend(bytes);
        body.extend(b"\r\n--tempo--\r\n");
        let req = Request::builder()
            .uri(path)
            .method("POST")
            .header("host", "localhost:3000")
            .header("origin", "http://localhost:3000")
            .header("cookie", cookie)
            .header("content-type", "multipart/form-data; boundary=tempo")
            .body(Body::from(body))
            .unwrap();
        let a = app.clone();
        async move { a.oneshot(req).await.unwrap().status().as_u16() }
    };
    let gif = b"GIF89a\x20\x00\x20\x00\x00\x00\x00\x2c\x00\x00\x00\x00\x20\x00\x20\x00\x00\x02\x01\x00\x00\x3b";
    let personal = "/profil/avatar";
    let uri = format!("/avatars/{}", t.owner);
    assert_eq!(picture(personal, &t.cookie, "image", b"not an image").await, 422);
    assert_eq!(picture(&route, &t.cookie, "image", gif).await, 403);
    assert!(!dir.exists());
    assert_eq!(picture(personal, &t.cookie, "image", gif).await, 303);
    assert_eq!(get(&app, &uri, &other.cookie).await.status, 404);
    assert_eq!(get(&app, &uri, "").await.status, 401);
    let verify = |path: &str| {
        let req = Request::builder()
            .uri(path)
            .header("host", "localhost:3000")
            .header("cookie", &t.manager_cookie)
            .body(Body::empty())
            .unwrap();
        let a = app.clone();
        async move {
            let r = a.oneshot(req).await.unwrap();
            assert_eq!(r.status(), 200);
            assert_eq!(r.headers()["content-type"], "image/gif");
            assert_eq!(r.headers()["cache-control"], "private, no-store");
            assert_eq!(&to_bytes(r.into_body(), 1024).await.unwrap()[..], gif);
        }
    };
    verify(&uri).await;
    assert_eq!(picture(personal, &t.cookie, "frame", b"").await, 303);
    let profile = get(&app, "/profil", &t.cookie).await;
    assert!(profile.body.contains(r#"step="0.01" value="1.43" name="zoom""#));
    verify(&uri).await;
    assert_eq!(picture(personal, &t.cookie, "emoji", b"").await, 303);
    assert_eq!(get(&app, &uri, &t.cookie).await.status, 404);
    assert_eq!(std::fs::read_dir(dir.join("avatars")).unwrap().count(), 0);
    assert_eq!(picture(personal, &t.cookie, "reset", b"").await, 303);
    t.promote().await;
    let admin = get(&app, "/profil", &t.manager_cookie).await;
    assert!(admin.body.contains(&route));
    assert_eq!(picture(&format!("/profil/equipes/{}/avatar", other.org), &t.manager_cookie, "image", gif).await, 403);
    assert_eq!(picture(&route, &t.manager_cookie, "image", gif).await, 303);
    let team_pic = format!("/team-avatars/{}", t.org);
    verify(&team_pic).await;
    assert_eq!(get(&app, &team_pic, &other.cookie).await.status, 404);
    assert_eq!(picture(&route, &t.manager_cookie, "reset", b"").await, 303);
    assert_eq!(std::fs::read_dir(dir.join("team-avatars")).unwrap().count(), 0);
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
#[ignore = "PostgreSQL jetable"]
async fn delegation_validates_scope_and_serializes_overlaps() {
    let t = LeaveCase::new().await;
    let (other, cookie) = t.other_manager().await;
    let path = "/profil/delegations";
    let form =
        |who: &str, day: &str| format!("action=create&delegateId={who}&startDate=2031-05-{day}&endDate=2031-05-10");
    for id in [&t.manager, &t.owner, &id()] {
        let r = post(&t.app, path, &t.manager_cookie, form(id, "04")).await;
        assert_eq!(r.status, 422);
        assert!(r.body.contains("2031-05-04"));
    }
    let (a, b) = tokio::join!(
        post(&t.app, path, &t.manager_cookie, form(&other, "04")),
        post(&t.app, path, &t.manager_cookie, form(&other, "10"))
    );
    assert!(matches!((a.status, b.status), (303, 422) | (422, 303)));
    let id = sqlx::query_scalar::<_, String>(r#"SELECT id FROM "Delegation" WHERE "delegatorId"=$1 AND active"#)
        .bind(&t.manager)
        .fetch_one(&t.db)
        .await
        .unwrap();
    for actor in [&cookie, &t.manager_cookie, &t.manager_cookie] {
        assert_eq!(post(&t.app, path, actor, format!("action=disable&id={id}")).await.status, 303);
        let active = sqlx::query_scalar::<_, bool>(r#"SELECT active FROM "Delegation" WHERE id=$1"#)
            .bind(&id)
            .fetch_one(&t.db)
            .await
            .unwrap();
        assert_eq!(active, actor == &cookie);
    }
    let count = sqlx::query_scalar::<_, i64>(
        r#"SELECT count(*) FROM "AuditEvent" WHERE action='delegation.disable' AND "subjectId"=$1"#,
    )
    .bind(&id)
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert_eq!(count, 1);
    assert_eq!(post(&t.app, path, &t.manager_cookie, form(&other, "06")).await.status, 303);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable"]
async fn current_team_scope_clock_and_search() {
    let t = LeaveCase::new().await;
    t.clock_policy().await;
    let path = "/equipe-maintenant";
    assert_eq!(get(&t.app, path, &t.cookie).await.status, 403);
    assert_eq!(get(&t.app, &format!("{path}?teamId={}", id()), &t.manager_cookie).await.status, 403);
    sqlx::query(r#"UPDATE "User" SET "displayName"='Hélène Test' WHERE id=$1"#)
        .bind(&t.owner)
        .execute(&t.db)
        .await
        .unwrap();
    let first = get(&t.app, path, &t.manager_cookie).await;
    assert_eq!(first.status, 200);
    assert!(first.body.contains("Hélène Test"));
    assert!(first.body.contains("Tous les états") && first.body.contains("Sessions ouvertes ici"));
    assert!(first.body.contains("Voir la journée") && first.body.contains("Service prévu"));
    let none = get(&t.app, "/equipe-maintenant?query=introvable", &t.manager_cookie).await;
    assert!(none.body.contains("Tous les états (0)") && !none.body.contains("Hélène Test"));
    let all = get(&t.app, "/equipe-maintenant?filter=&query=helene", &t.manager_cookie).await;
    assert!(all.body.contains("Hélène Test"));
    assert!(all.body.contains(r#"id="now-caption">personne affichée</span>"#));
    assert!(all.body.contains("Repères de durée du travail"));
    assert!(all.body.contains("Corrections à traiter · équipes gérées"));
    assert!(all.body.contains("Aucune correction à traiter."));
    assert!(all.body.contains("6 h de travail sans pause de 20 min"));
    assert_eq!(get(&t.app, "/equipe-maintenant?filter=inconnu", &t.manager_cookie).await.status, 400);
    let p = get(&t.app, "/pointage", &t.cookie).await;
    let form =
        format!("operation=clock&kind=IN&teamId={}&eventId=a&snapshotToken={}", t.org, hidden(&p, "snapshotToken"));
    assert_eq!(post(&t.app, "/pointage", &t.cookie, form).await.status, 303);
    let r = get(&t.app, "/equipe-maintenant?filter=WORKING&query=helene", &t.manager_cookie).await;
    assert_eq!(r.status, 200);
    assert!(
        r.body.contains("Hélène Test") && r.body.contains("Entrée enregistrée le") && r.body.contains("En service (1)")
    );
    let r = get(&t.app, "/equipe-maintenant?filter=OUT", &t.manager_cookie).await;
    assert!(!r.body.contains("Hélène Test"));
    sqlx::query(r#"UPDATE "Team" SET active=false WHERE id=$1"#).bind(&t.org).execute(&t.db).await.unwrap();
    assert_eq!(get(&t.app, path, &t.manager_cookie).await.status, 403);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable"]
async fn mail_link_requires_confirm_and_validates_once() {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
    use hmac::{Hmac, Mac};
    let t = LeaveCase::new().await;
    t.fund().await;
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
    let db = test_url();
    let test_key = B64.encode(rand::random::<[u8; 32]>());
    let config = tempo::web::Config::from_values(|name| {
        match name {
            "DATABASE_URL" => &db,
            "TEMPO_ENV" => "dev",
            "APP_BASE_URL" => "http://localhost:3000",
            "MAIL_ACTION_SECRET" => &test_key,
            _ => "",
        }
        .into()
    })
    .unwrap();
    let app = router(config);
    let token = |action: &str, approver: &str| {
        let raw = serde_json::json!({"requestId":t.owner,"approverId":approver,"env":"dev","version":2,"action":action,"exp":chrono::Utc::now().timestamp_millis()+60000});
        let body = B64.encode(serde_json::to_vec(&raw).unwrap());
        let mut mac = Hmac::<Sha256>::new_from_slice(test_key.as_bytes()).unwrap();
        mac.update(body.as_bytes());
        format!("{body}.{}", B64.encode(mac.finalize().into_bytes()))
    };
    let path = "/api/v1/decisions/one-click";
    let approve = token("approve", &t.manager);
    let refuse = token("reject", &t.manager);
    let sign_in = get(&app, &format!("{path}?token={refuse}"), "").await;
    assert_eq!(sign_in.status, 303);
    let destination = sign_in.headers[header::LOCATION].to_str().unwrap();
    assert!(destination.starts_with("/login?next="));
    let redirect = get(&app, destination, &t.manager_cookie).await;
    assert_eq!(redirect.headers[header::LOCATION], format!("/validations/{}?refus=1", t.owner));
    for _ in 0..2 {
        let scan = get(&app, &format!("{path}?token={approve}"), "").await;
        assert_eq!(scan.status, 303);
        let form = get(&app, scan.headers[header::LOCATION].to_str().unwrap(), "").await;
        assert_eq!(form.headers["referrer-policy"], "no-referrer");
        assert!(form.body.contains("Confirmer la pré-validation"));
    }
    for (suffix, message) in [
        ("", "Lien invalide ou expiré"),
        ("?result=", "Lien invalide ou expiré"),
        ("?result=lien-invalide", "Ce lien est incomplet, altéré ou expiré."),
        ("?result=inconnu", "Ce lien est incomplet, altéré ou expiré."),
        ("?result=lien-expire", "Lien arrivé à expiration"),
        ("?result=trop-de-tentatives", "Trop de décisions ont été tentées depuis cette adresse."),
        ("?result=approuvee", "Demande pré-validée"),
    ] {
        let page = get(&app, &format!("/decision-email{suffix}"), "").await;
        assert_eq!(page.status, 200);
        assert!(page.body.contains(message) && page.body.contains("Ouvrir Tempo"));
        assert!(!page.body.contains("name=\"token\""));
    }
    let outcome = get(&app, &format!("/decision-email?token={approve}&result=lien-expire"), "").await;
    assert!(outcome.body.contains("Lien arrivé à expiration") && !outcome.body.contains(&approve));
    assert_eq!(t.balance().await, (3., -1., 0.));
    let body = || format!("token={approve}");
    let failed = send(&app, path, "", Some(body()), Some("https://elsewhere.invalid")).await;
    assert_eq!(failed.status, 403);
    let wrong = post(&app, path, "", format!("token={}", token("approve", &t.owner))).await;
    assert!(wrong.headers[header::LOCATION].to_str().unwrap().contains("lien-expire"));
    assert_eq!(t.balance().await, (3., -1., 0.));
    let (a, b) = tokio::join!(post(&app, path, "", body()), post(&app, path, "", body()));
    let outcomes = [&a, &b].map(|r| r.headers[header::LOCATION].to_str().unwrap());
    for name in ["approuvee", "lien-expire"] {
        assert_eq!(outcomes.iter().filter(|s| s.contains(name)).count(), 1)
    }
    assert_eq!(t.balance().await, (3., 0., -1.));
    for _ in 0..30 {
        let _ = get(&app, path, "").await;
    }
    let denied = post(&app, path, "", body()).await;
    assert!(denied.headers[header::LOCATION].to_str().unwrap().contains("trop-de-tentatives"));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable"]
async fn mail_queue_rechecks_recipients_and_keeps_stable_delivery_id() {
    use std::sync::Mutex;
    use tempo::web::{Mail, deliver_for};
    let c = config(&test_url(), "300");
    let t = LeaveCase::new().await;
    t.fund().await;
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
    let id=sqlx::query_scalar::<_,String>(r#"SELECT id FROM "EmailOutbox" WHERE "organizationId"=$1 AND "userId"=$2 AND "eventType"='approval_requested'"#)
        .bind(&t.org).bind(&t.manager).fetch_one(&t.db).await.unwrap();
    let reset = || {
        sqlx::query(r#"UPDATE "EmailOutbox" SET status='PENDING',"availableAt"=now()-interval '1 second',"completedAt"=null WHERE id=$1"#).bind(&id).execute(&t.db)
    };
    reset().await.unwrap();
    let deliveries = Mutex::new(Vec::new());
    let transport = |m: Mail| {
        let mut v = deliveries.lock().unwrap();
        assert_eq!(m.to, t.manager);
        assert!(m.text.contains("/validations/"));
        assert!(!m.text.contains("confidentielle"));
        assert_eq!(m.text.matches("/decisions/one-click?token=").count(), 2);
        v.push(m.message_id);
        std::future::ready(v.len() > 1)
    };
    let report = deliver_for(&c, &t.org, transport).await.unwrap();
    assert_eq!(report["retried"], 1);
    let skip = deliver_for(&c, &t.org, transport).await.unwrap();
    assert_eq!(skip["sent"], 0);
    reset().await.unwrap();
    let (a, b) = tokio::join!(deliver_for(&c, &t.org, transport), deliver_for(&c, &t.org, transport));
    assert_eq!(a.unwrap()["sent"].as_i64().unwrap() + b.unwrap()["sent"].as_i64().unwrap(), 1);
    {
        let v = deliveries.lock().unwrap();
        assert_eq!(v.len(), 2);
        assert!(v[0] == v[1]);
    }
    reset().await.unwrap();
    sqlx::query(r#"UPDATE "User" SET "notifyApprovals"=false WHERE id=$1"#)
        .bind(&t.manager)
        .execute(&t.db)
        .await
        .unwrap();
    assert_eq!(deliver_for(&c, &t.org, transport).await.unwrap()["skipped"], 1);
    reset().await.unwrap();
    sqlx::query(r#"UPDATE "User" SET "notifyApprovals"=true WHERE id=$1"#)
        .bind(&t.manager)
        .execute(&t.db)
        .await
        .unwrap();
    sqlx::query(r#"UPDATE "EmailOutbox" SET "requestVersion"=0 WHERE id=$1"#).bind(&id).execute(&t.db).await.unwrap();
    assert_eq!(deliver_for(&c, &t.org, transport).await.unwrap()["skipped"], 1);
    assert_eq!(deliveries.lock().unwrap().len(), 2);
    let path = "/admin/notifications";
    assert_eq!(get(&t.app, path, &t.cookie).await.status, 403);
    t.promote().await;
    let admin = get(&t.app, path, &t.manager_cookie).await;
    assert_eq!(admin.status, 200);
    assert!(
        admin.body.contains("destinataire non éligible")
            && !admin.body.contains(&t.manager)
            && !admin.body.contains(&t.owner)
    );
    sqlx::query(r#"UPDATE "EmailOutbox" SET status='PROCESSING',"lockedUntil"=now()+interval '1 minute',"expiresAt"=now()-interval '1 day' WHERE id=$1"#).bind(&id).execute(&t.db).await.unwrap();
    assert_eq!(deliver_for(&c, &t.org, transport).await.unwrap()["expired"], 0);
    sqlx::query(r#"UPDATE "EmailOutbox" SET "lockedUntil"=now()-interval '1 minute' WHERE id=$1"#)
        .bind(&id)
        .execute(&t.db)
        .await
        .unwrap();
    assert_eq!(deliver_for(&c, &t.org, transport).await.unwrap()["expired"], 1);
}

async fn identity_request(app: &Router, credential: &str, endpoint: &str, data: Value) -> (u16, Value) {
    use axum::{
        body::{Body, to_bytes},
        http::Request,
    };
    use tower::ServiceExt;
    let req = Request::builder()
        .method("POST")
        .uri(format!("/api/internal/identity/{endpoint}"))
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::AUTHORIZATION, format!("Bearer {credential}"))
        .body(Body::from(serde_json::to_vec(&data).unwrap()))
        .unwrap();
    let reply = app.clone().oneshot(req).await.unwrap();
    let code = reply.status().as_u16();
    let body = to_bytes(reply.into_body(), 8192).await.unwrap();
    (code, serde_json::from_slice(&body).unwrap())
}
fn identity_host(db: &str, reader: &str, writer: &str) -> Router {
    router(
        tempo::web::Config::from_values(|name| {
            match name {
                "DATABASE_URL" => db,
                "TEMPO_ENV" => "dev",
                "APP_BASE_URL" => "http://localhost:3000",
                "TEMPO_IDENTITY_AUTHORITY" => "shared",
                "TEMPO_IDENTITY_AUTHORITY_HOST" => "true",
                "TEMPO_IDENTITY_AUTHORITY_TOKEN" => reader,
                "TEMPO_IDENTITY_HOST_TOKEN" => writer,
                "TEMPO_IDENTITY_AUTH_RATE_LIMIT" => "2",
                _ => "",
            }
            .into()
        })
        .unwrap(),
    )
}
#[tokio::test]
async fn identity_service_requires_distinct_credentials() {
    let k = id();
    let db = "postgres://127.0.0.1/tempo_rust_test";
    let host = identity_host(db, &k, &k);
    assert_eq!(identity_request(&host, &k, "identities", Value::Null).await.0, 503);
    assert_eq!(identity_request(&host, &id(), "authenticate", Value::Null).await.0, 403);
    assert_eq!(identity_request(&host, &k, "authenticate", Value::String("x".repeat(8192))).await.0, 413);
    assert_eq!(identity_request(&host, &k, "authenticate", Value::Null).await.0, 400);
    let no_key = identity_host(db, "", "");
    assert_eq!(identity_request(&no_key, &k, "authenticate", Value::Null).await.0, 503);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable"]
async fn identity_proof_serializes_and_revokes_sessions() {
    use serde_json::json;
    let t = LeaveCase::new().await;
    let read = id();
    let write = id();
    let host = identity_host(&test_url(), &read, &write);
    let call = |op: &'static str, data: Value| identity_request(&host, &write, op, data);
    let check = |op: &'static str, data: Value| identity_request(&host, &read, op, data);
    let first = id();
    let create = || json!({"email":t.owner,"password":first});
    assert_eq!(identity_request(&t.app, &read, "authenticate", create()).await.0, 404);
    assert_eq!(check("identities", create()).await.0, 403);
    let (status, result) = call("identities", create()).await;
    assert_eq!(status, 201);
    let subject = result["subjectId"].as_str().unwrap();
    let payload = || json!({"subjectId":subject});
    assert_eq!(call("identities", create()).await.0, 409);
    sqlx::query(r#"UPDATE "User" SET "identitySource"='shared',"identitySubjectId"=$2 WHERE id=$1"#)
        .bind(&t.owner)
        .bind(subject)
        .execute(&t.db)
        .await
        .unwrap();
    let (status, result) = check("authenticate", json!({"login":t.owner,"password":first})).await;
    assert_eq!(status, 200);
    assert_eq!(result["version"], 1);
    assert!(result["organizationSlug"].is_string() && result.get("passwordHash").is_none());
    let session = post(&host, "/login", "", format!("email={}&password={first}", t.owner)).await.cookie();
    assert_eq!(get(&host, "/api/v1/me", &session).await.status, 200);
    let pass1 = id();
    let pass2 = id();
    let change = |pass: &str| {
        call("identities/change-password", json!({"subjectId":subject,"currentPassword":first,"newPassword":pass}))
    };
    let (a, b) = tokio::join!(change(&pass1), change(&pass2));
    assert!(matches!((a.0, b.0), (200, 401) | (401, 200)));
    assert_eq!(get(&host, "/api/v1/me", &session).await.status, 401);
    let same=sqlx::query_scalar::<_,bool>(r#"SELECT u."passwordHash"=s."passwordHash" AND NOT u."mustChangePassword" FROM "User" u JOIN "IdentitySubject" s ON s.id=u."identitySubjectId" WHERE u.id=$1"#).bind(&t.owner).fetch_one(&t.db).await.unwrap();
    assert!(same);
    let set_status = |status: &str| call("identities/status", json!({"subjectId":subject,"status":status}));
    assert_eq!(set_status("DISABLED").await.1["version"], 3);
    let next = id();
    assert_eq!(call("identities/set-password", json!({"subjectId":subject,"password":next})).await.1["version"], 4);
    let result = check("identities/get-status", payload()).await;
    assert_eq!(result.1, json!({"version":4,"status":"DISABLED"}));
    assert_eq!(set_status("ACTIVE").await.1["version"], 5);
    let email = id();
    assert_eq!(call("identities/set-email", json!({"subjectId":subject,"email":email})).await.1["version"], 5);
    let auth = |pw: &str| check("authenticate", json!({"login":email,"password":pw}));
    assert_eq!(auth(&next).await.0, 200);
    for code in [401, 401, 429] {
        assert_eq!(auth(&first).await.0, code)
    }
    assert_eq!(call("identities/delete", payload()).await.1["version"], 6);
    assert_eq!(set_status("ACTIVE").await.0, 404);
    let detached=sqlx::query_scalar::<_,bool>(r#"SELECT "identitySubjectId" IS NULL AND "passwordHash" IS NULL AND status='DISABLED' FROM "User" WHERE id=$1"#).bind(&t.owner).fetch_one(&t.db).await.unwrap();
    assert!(detached);
    let n=sqlx::query_scalar::<_,i64>(r#"SELECT count(*) FROM "AuditEvent" WHERE "organizationId"=$1 AND "subjectId"=$2 AND "subjectType"='identity_subject'"#).bind(&t.org).bind(subject).fetch_one(&t.db).await.unwrap();
    assert_eq!(n, 6);
}

fn identity_client(db: &str, reader: &str, org: &str, authority: Router) -> Router {
    router(
        tempo::web::Config::from_values(|name| {
            match name {
                "DATABASE_URL" => db,
                "TEMPO_ENV" => "dev",
                "APP_BASE_URL" => "http://localhost:3000",
                "TEMPO_IDENTITY_AUTHORITY_URL" => "https://identity.invalid/api/internal/identity/",
                "TEMPO_IDENTITY_AUTHORITY_TOKEN" => reader,
                "TEMPO_DEV_SELF_PROVISION_ORG" => org,
                "TEMPO_IDENTITY_REVOCATION_TTL_MS" | "TEMPO_IDENTITY_REVOCATION_GRACE_MS" => "0",
                _ => "",
            }
            .into()
        })
        .unwrap()
        .with_identity_router(authority),
    )
}

#[tokio::test]
#[ignore = "PostgreSQL jetable"]
async fn host_migrates_on_proof_client_honors_revocation_and_outages() {
    let db = test_url();
    let pool = config(&db, "300").pool;
    let (reader, writer, owner, org, pw) = (id(), id(), id(), id(), id());
    fixture(&pool, &owner, &org, &pw).await;
    let host = identity_host(&db, &reader, &writer);
    let form = || format!("email={owner}&password={pw}");
    let opened = post(&host, "/login", "", form()).await;
    assert_eq!(opened.status, 303);
    let subject = sqlx::query_scalar::<_, String>(
        r#"SELECT "identitySubjectId" FROM "User" WHERE id=$1 AND "identitySource"='shared'"#,
    )
    .bind(&owner)
    .fetch_one(&pool)
    .await
    .unwrap();
    let aligned=sqlx::query_scalar::<_,bool>(r#"SELECT u."passwordHash"=s."passwordHash" AND u.email=s.email AND s.status='ACTIVE' AND NOT u."isSuperAdmin" FROM "User" u JOIN "IdentitySubject" s ON u."identitySubjectId"=s.id WHERE u.id=$1 AND u."organizationId"=$2"#)
        .bind(&owner).bind(&org).fetch_one(&pool).await.unwrap();
    assert!(aligned);
    let (status, proof) =
        identity_request(&host, &reader, "authenticate", serde_json::json!({"login":owner,"password":pw})).await;
    assert_eq!(status, 200);
    assert_eq!(proof["organizationSlug"], org);
    assert_eq!(
        identity_request(&host, &reader, "authenticate", serde_json::json!({"login":owner,"password":id()})).await.0,
        401
    );
    let client = identity_client(&db, &reader, &org, host.clone());
    let session = post(&client, "/login", "", form()).await.cookie();
    assert_eq!(get(&client, "/api/v1/me", &session).await.status, 200);
    let outage = identity_client(
        &db,
        &reader,
        &org,
        Router::new().fallback(|| async { axum::http::StatusCode::SERVICE_UNAVAILABLE }),
    );
    let refused = post(&outage, "/login", "", form()).await;
    assert_eq!(refused.status, 503);
    assert!(!refused.headers.contains_key(header::SET_COOKIE));
    assert_eq!(
        identity_request(
            &host,
            &writer,
            "identities/set-password",
            serde_json::json!({"subjectId":subject,"password":id()})
        )
        .await
        .0,
        200
    );
    assert_eq!(get(&client, "/api/v1/me", &session).await.status, 401);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable"]
async fn dev_provision_requires_authority_origin_and_never_grants_admin() {
    use axum::{Json, routing::post as endpoint};
    use serde_json::json;
    let t = LeaveCase::new().await;
    let (reader, subject, email, pw) = (id(), id(), id(), id());
    let source = |slug: &str| {
        let response = json!({"email":email,"subjectId":subject,"version":3,"organizationSlug":slug,"role":"ADMIN","isSuperAdmin":true});
        Router::new()
            .route("/api/internal/identity/authenticate", endpoint(move || async move { Json(response) }))
            .route(
                "/api/internal/identity/identities/get-status",
                endpoint(|| async { Json(json!({"status":"ACTIVE","version":3})) }),
            )
    };
    let form = || format!("email={email}&password={pw}");
    let invalid = identity_client(&test_url(), &reader, &t.org, source(&id()));
    assert!(!post(&invalid, "/login", "", form()).await.headers.contains_key(header::SET_COOKIE));
    let client = identity_client(&test_url(), &reader, &t.org, source(&t.org));
    let (a, b) = tokio::join!(post(&client, "/login", "", form()), post(&client, "/login", "", form()));
    assert_eq!((a.status, b.status), (303, 303));
    let active=sqlx::query_scalar::<_,bool>(r#"SELECT role='EMPLOYEE' AND NOT "isSuperAdmin" AND "passwordHash" IS NULL AND "identitySource"='shared' FROM "User" WHERE "organizationId"=$1 AND "identitySubjectId"=$2"#)
        .bind(&t.org).bind(subject).fetch_one(&t.db).await.unwrap();
    assert!(active);
    assert_eq!(get(&client, "/api/v1/me", &a.cookie()).await.status, 200);
    assert_eq!(get(&client, "/admin", &b.cookie()).await.status, 403);
    let path = "/profil/identite";
    let proof = || format!("login={email}&password={pw}");
    let failed = post(&client, path, &a.cookie(), "login=&password=".into()).await;
    assert_eq!(failed.status, 422);
    assert!(!failed.headers.contains_key(header::SET_COOKIE));
    assert_eq!(get(&client, "/api/v1/me", &a.cookie()).await.status, 200);
    let renewed = post(&client, path, &a.cookie(), proof()).await;
    assert_eq!(renewed.status, 303);
    assert_eq!(renewed.headers[header::LOCATION], "/profil");
    assert_eq!(get(&client, "/api/v1/me", &a.cookie()).await.status, 401);
    assert_eq!(get(&client, "/api/v1/me", &b.cookie()).await.status, 401);
    assert_eq!(get(&client, "/api/v1/me", &renewed.cookie()).await.status, 200);
    assert_eq!(get(&client, "/admin", &renewed.cookie()).await.status, 403);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn attendance_queue_keeps_old_open_sessions_but_never_self() {
    let t = LeaveCase::new().await;
    t.clock_policy().await;
    for person in [&t.owner, &t.manager] {
        sqlx::query(r#"INSERT INTO "AttendancePunch"(id,"organizationId","teamId","userId",kind,"occurredAt","workDate","timeZone",source,"sourceKey","payloadHash","policyId")
           SELECT $2,$1,$1,$2,'IN','2024-01-09 07:00','2024-01-09','Europe/Paris','WEB',$2,repeat('0',64),id FROM "TeamAttendancePolicy" WHERE "organizationId"=$1 AND "teamId"=$1"#)
           .bind(&t.org).bind(person).execute(&t.db).await.unwrap();
    }
    let queue = get(
        &t.app,
        &format!(
            "/equipe-maintenant?teamId={}&reviewFrom=2025-01-02&reviewTo=2025-01-03&reviewType=OPEN_SESSION",
            t.org
        ),
        &t.manager_cookie,
    )
    .await;
    assert_eq!(queue.status, 200);
    assert!(queue.body.contains("1 journée avec sources examinée."));
    assert!(queue.body.contains("1 journée à examiner"));
    assert!(queue.body.contains("Examiner la période"));
    assert!(queue.body.contains("segments terminés uniquement"));
    assert!(queue.body.contains("Examiner la journée"));
    assert!(queue.body.contains("date=2024-01-09"));
    assert!(queue.body.contains("<strong>Sortie à vérifier</strong>"));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn attendance_reminder_repeat_safe_and_later_manager_escalation() {
    let t = LeaveCase::new().await;
    t.clock_policy().await;
    sqlx::query(r#"INSERT INTO "AttendancePunch"(id,"organizationId","teamId","userId",kind,"occurredAt","workDate","timeZone",source,"sourceKey","payloadHash","policyId")
           SELECT $2,$1,$1,$2,'IN','2031-02-11 07:00','2031-02-11','Europe/Paris','WEB',$2,repeat('0',64),id FROM "TeamAttendancePolicy" WHERE "organizationId"=$1 AND "teamId"=$1"#)
           .bind(&t.org).bind(&t.owner).execute(&t.db).await.unwrap();
    let c = config(&test_url(), "300");
    let run = |hm: &str| tempo::web::attendance_reminders_job(&c, format!("2031-02-11T{hm}:00Z").parse().unwrap());
    let counts = || {
        sqlx::query_as::<_,(i64,i64)>(r#"SELECT count(*) FILTER(WHERE "userId"=$2 AND type='attendance_open_reminder'),count(*) FILTER(WHERE "userId"=$3 AND type='attendance_open_escalation') FROM "Notification" n JOIN "User" u ON n."userId"=u.id WHERE u."organizationId"=$1"#).bind(&t.org).bind(&t.owner).bind(&t.manager).fetch_one(&t.db)
    };
    run("16:59").await.unwrap();
    assert_eq!(counts().await.unwrap(), (0, 0));
    let (a, b) = tokio::join!(run("17:00"), run("17:00"));
    a.unwrap();
    b.unwrap();
    assert_eq!(counts().await.unwrap(), (1, 0));
    run("17:30").await.unwrap();
    run("19:00").await.unwrap();
    assert_eq!(counts().await.unwrap(), (1, 1));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn assistance_simulates_without_writes_and_submit_keeps_draft() {
    let t = LeaveCase::new().await;
    let form = |cmd: &str| {
        format!("leaveTypeId={}&startDate=2031-02-11&endDate=2031-02-11&publicComment=Essai&command={cmd}", t.org)
    };
    let send = |cmd: &str| post(&t.app, "/poser", &t.cookie, form(cmd));
    let count = || {
        sqlx::query_scalar::<_, i64>(r#"SELECT count(*) FROM "LeaveRequest" WHERE "organizationId"=$1"#)
            .bind(&t.org)
            .fetch_one(&t.db)
    };
    let review = send("preview").await;
    assert_eq!(review.status, 200);
    assert!(review.body.contains("Simulation de la demande"));
    assert!(send("alternatives").await.body.contains("Aucune autre période compatible"));
    assert!(!send("backups").await.body.contains("Choisir ce relais"));
    sqlx::query(r#"INSERT INTO "TeamMembership"(id,"userId","teamId","startDate","endDate") VALUES($2,$2,$1,'2031-02-11 13:00','2031-02-11 19:00')"#).bind(&t.org).bind(&t.manager).execute(&t.db).await.unwrap();
    let r = send("backups").await;
    assert_eq!(r.status, 200);
    assert!(r.body.contains("2 demi-journées disponibles sur 2"));
    let chosen = send(&format!("person:{}", t.manager)).await;
    assert_eq!(chosen.status, 200);
    let list = chosen.body.split_once("<select name=\"backupUserId\">").unwrap().1.split_once("</select>").unwrap().0;
    let selected = list
        .split("<option ")
        .skip(1)
        .map(|opt| opt.split_once('>').unwrap().0)
        .filter(|attrs| attrs.split_whitespace().any(|a| a == "selected"))
        .collect::<Vec<_>>();
    assert_eq!(selected.len(), 1);
    assert!(selected[0].split_whitespace().any(|a| a == format!("value=\"{}\"", t.manager)));
    assert_eq!(count().await.unwrap(), 1);
    let r = send("submit").await;
    assert_eq!(r.status, 200);
    assert!(r.body.contains("Revoir la demande"));
    assert_eq!(count().await.unwrap(), 2);
    t.fund().await;
    let r = send("alternatives").await;
    assert_eq!(r.status, 200);
    assert_eq!(r.body.matches("Utiliser ces dates").count(), 3);
    assert!(r.body.contains("range:2031-02-12:2031-02-12"));
    let r = send("range:2031-02-12:2031-02-12").await;
    assert!(r.body.contains("Simulation de la demande") && r.body.contains("Essai"));
    assert_eq!(t.balance().await, (4., 0., 0.));
    let edit = format!("/demandes/{}/modifier", t.owner);
    let edit_form = |cmd: &str| post(&t.app, &edit, &t.cookie, format!("version=1&{}", form(cmd)));
    assert!(edit_form("preview").await.body.contains("Simulation de la demande"));
    assert_eq!(edit_form("submit").await.status, 303);
    assert_eq!(t.balance().await, (3., -1., 0.));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn assistance_counts_pending_without_reservation() {
    let t = LeaveCase::new().await;
    t.fund().await;
    sqlx::query(r#"UPDATE "LeavePolicy" SET "reserveOnSubmit"=false WHERE id=$1"#)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    let alternatives = || {
        post(
            &t.app,
            "/poser",
            &t.cookie,
            format!("leaveTypeId={}&startDate=2031-03-03&endDate=2031-03-06&command=alternatives", t.org),
        )
    };
    assert!(alternatives().await.body.contains("Utiliser ces dates"));
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
    assert_eq!(t.balance().await, (4., 0., 0.));
    assert!(alternatives().await.body.contains("Aucune autre période compatible"));
    assert_eq!(t.balance().await, (4., 0., 0.));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn messaging_module_is_scoped_versioned_and_keeps_history() {
    let t = LeaveCase::new().await;
    let other = LeaveCase::new().await;
    let path = "/admin/fonctionnalites";
    let view = || get(&t.app, "/messagerie", &t.manager_cookie);
    let form = |version: i32, value: &str| format!("fromInbox=true&expectedVersion={version}&messaging={value}");
    let update = |v, value: &str| post(&t.app, path, &t.manager_cookie, form(v, value));
    assert!(!view().await.body.contains("fromInbox"));
    assert_eq!(update(0, "false").await.status, 403);
    t.promote().await;
    assert!(view().await.body.contains("fromInbox"));
    assert!(!get(&t.app, "/messagerie", &t.cookie).await.body.contains("fromInbox"));
    let send = || post(&t.app, "/messagerie/envoyer", &t.cookie, format!("recipientId={}&body=Historique", t.manager));
    assert_eq!(send().await.status, 303);
    for value in ["inherit", "false&daily_messages=true", "true&teamId=externe"] {
        assert_eq!(update(0, value).await.status, 400);
    }
    let off = update(0, "false").await;
    assert_eq!(off.status, 303);
    assert_eq!(off.headers[header::LOCATION], "/messagerie");
    let disabled = view().await.body;
    assert!(disabled.contains("La messagerie est désactivée") && disabled.contains("Historique"));
    assert!(!disabled.contains("Nouveau message"));
    assert!(get(&other.app, "/messagerie", &other.cookie).await.body.contains("Nouveau message"));
    assert_eq!(send().await.status, 403);
    assert_eq!(update(0, "true").await.status, 409);
    assert_eq!(update(1, "true").await.status, 303);
    let active = view().await.body;
    assert!(active.contains("Nouveau message") && active.contains("Historique"));
    assert_eq!(send().await.status, 303);
    let events: i64 = sqlx::query_scalar(
        r#"SELECT count(*) FROM "AuditEvent" WHERE "organizationId"=$1 AND action='features.configuration.updated'"#,
    )
    .bind(&t.org)
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert_eq!(events, 2);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn feature_settings_scope_mirrors_concurrency_and_inheritance() {
    let t = LeaveCase::new().await;
    let path = "/admin/fonctionnalites";
    let team = |v: i32, org: i32, changes: &str| {
        post(
            &t.app,
            path,
            &t.manager_cookie,
            format!("teamId={}&expectedVersion={v}&expectedOrganizationVersion={org}&{changes}", t.org),
        )
    };
    let company =
        |v: i32, changes: &str| post(&t.app, path, &t.manager_cookie, format!("expectedVersion={v}&{changes}"));
    assert_eq!(get(&t.app, path, &t.cookie).await.status, 403);
    assert_eq!(company(0, "messaging=false").await.status, 403);
    let r = get(&t.app, path, &t.manager_cookie).await;
    assert_eq!(r.status, 200);
    assert_eq!(hidden(&r, "teamId"), t.org);
    assert_eq!(team(0, 0, "messaging=false").await.status, 400);
    assert_eq!(team(0, 0, "leave_assistance=false").await.status, 303);
    let editor = || get(&t.app, "/poser", &t.cookie);
    assert!(!editor().await.body.contains("Chercher d’autres dates"));
    let (_, other) = t.other_manager().await;
    assert_eq!(get(&t.app, &format!("{path}?teamId={}", t.org), &other).await.status, 403);
    t.promote().await;
    assert_eq!(get(&t.app, &format!("{path}?teamId={}", id()), &t.manager_cookie).await.status, 403);
    let disable = || company(0, "messaging=false&daily_messages=true&leave_assistance=false");
    let (a, b) = tokio::join!(disable(), disable());
    let mut codes = [a.status, b.status];
    codes.sort();
    assert_eq!(codes, [303, 409]);
    let mirrors = || {
        sqlx::query_as::<_, (bool, bool)>(
            r#"SELECT "messagingEnabled","dailyMessagesEnabled" FROM "Organization" WHERE id=$1"#,
        )
        .bind(&t.org)
        .fetch_one(&t.db)
    };
    assert_eq!(mirrors().await.unwrap(), (false, true));
    assert!(get(&t.app, "/messagerie", &t.cookie).await.body.contains("La messagerie est désactivée"));
    let restricted = get(&t.app, &format!("{path}?teamId={}", t.org), &t.manager_cookie).await;
    assert_eq!(restricted.status, 200);
    assert!(restricted.body.contains("Une règle de badgeuse activée reste nécessaire par équipe."));
    assert!(restricted.body.contains("data-company-block"));
    assert!(restricted.body.contains("data-parent-block"));
    assert_eq!(team(1, 0, "leave_assistance=inherit").await.status, 409);
    assert_eq!(team(1, 1, "leave_assistance=true").await.status, 400);
    assert_eq!(team(1, 1, "leave_assistance=inherit").await.status, 303);
    assert!(!editor().await.body.contains("Chercher d’autres dates"));
    assert_eq!(company(1, "messaging=inherit&daily_messages=inherit&leave_assistance=inherit").await.status, 303);
    assert_eq!(mirrors().await.unwrap(), (true, false));
    assert!(editor().await.body.contains("Chercher d’autres dates"));
    assert_eq!(company(2, "leave_assistance=inherit").await.status, 303);
    let audit: i64 = sqlx::query_scalar(
        r#"SELECT count(*) FROM "AuditEvent" WHERE "organizationId"=$1 AND action='features.configuration.updated'"#,
    )
    .bind(&t.org)
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert_eq!(audit, 4);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn team_review_links_follow_enabled_tools_and_warn_on_invalid_date() {
    let t = LeaveCase::new().await;
    t.promote().await;
    let path = format!("/admin/equipes/{}/configuration?step=review&date=2027-04-01", t.org);
    let review = || get(&t.app, &path, &t.manager_cookie);
    let change = |version, values: &str| {
        post(&t.app, "/admin/fonctionnalites", &t.manager_cookie, format!("expectedVersion={version}&{values}"))
    };
    let tracking = format!("/equipe-maintenant?teamId={}", t.org);
    let planning = format!("/planning-equipe?equipe={}&amp;debut=2027-04-01", t.org);
    let both = review().await;
    assert_eq!(both.status, 200);
    assert!(both.body.contains(&tracking) && both.body.contains(&planning));
    assert!(!both.body.contains("La date fournie est invalide"));
    assert_eq!(change(0, "team_planning=false&attendance_web=false").await.status, 303);
    let only_tracking = review().await;
    assert!(only_tracking.body.contains(&tracking) && !only_tracking.body.contains(&planning));
    assert_eq!(change(1, "team_planning=inherit&attendance=false").await.status, 303);
    let only_planning = review().await;
    assert!(only_planning.body.contains(&planning) && !only_planning.body.contains(&tracking));
    let invalid = get(&t.app, &path.replace("04-01", "02-30"), &t.manager_cookie).await;
    assert!(invalid.body.contains("La date fournie est invalide. La vérification porte sur demain."));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn holiday_catalogs_preserve_manual_days_and_switch_school_zone() {
    let t = LeaveCase::new().await;
    t.promote().await;
    let path = "/admin/feries";
    let save = |s: &str| post(&t.app, path, &t.manager_cookie, s.to_string());
    let add = format!("operation=add&calendarId={}&date=2028-07-14&name=Exception", t.org);
    assert_eq!(post(&t.app, path, &t.cookie, add.clone()).await.status, 403);
    assert_eq!(save(&add).await.status, 303);
    let generate =
        || save(&format!("operation=generate&calendarId={}&startYear=2028&endYear=2028&zone=metropole", t.org));
    assert_eq!(generate().await.status, 409);
    let count = || {
        sqlx::query_scalar::<_, i64>(
            r#"SELECT count(*) FROM "Holiday" WHERE "holidayCalendarId"=$1 AND date LIKE '2028-%'"#,
        )
        .bind(&t.org)
        .fetch_one(&t.db)
    };
    assert_eq!(count().await.unwrap(), 1);
    let key: String =
        sqlx::query_scalar(r#"SELECT id FROM "Holiday" WHERE "holidayCalendarId"=$1 AND name='Exception'"#)
            .bind(&t.org)
            .fetch_one(&t.db)
            .await
            .unwrap();
    let foreign = LeaveCase::new().await;
    foreign.promote().await;
    assert_eq!(
        post(&foreign.app, path, &foreign.manager_cookie, format!("operation=remove&id={key}")).await.status,
        404
    );
    assert_eq!(save(&format!("operation=remove&id={key}")).await.status, 303);
    assert_eq!(generate().await.status, 303);
    assert_eq!(generate().await.status, 303);
    assert_eq!(count().await.unwrap(), 11);
    // Le formulaire propose 1 ou 3 ans. Le contrat explicite startYear/endYear reste accepté.
    let sync = format!("operation=generate&calendarId={}&startYear=2027&zone=metropole", t.org);
    for suffix in ["span=2", "span=3&endYear=2028", "span="] {
        assert_eq!(save(&format!("{sync}&{suffix}")).await.status, 400);
    }
    let dates = || {
        sqlx::query_scalar::<_, String>(
        r#"SELECT DISTINCT left(date,4) FROM "Holiday" WHERE "holidayCalendarId"=$1 AND date BETWEEN '2026-01-01' AND '2030-12-31' ORDER BY 1"#,
    ).bind(&t.org).fetch_all(&t.db)
    };
    assert_eq!(post(&t.app, path, &t.cookie, format!("{sync}&span=3")).await.status, 403);
    assert_eq!(dates().await.unwrap(), ["2028"]);
    assert_eq!(save(&format!("{sync}&span=1")).await.status, 303);
    assert_eq!(dates().await.unwrap(), ["2027", "2028"]);
    assert_eq!(save(&format!("{sync}&span=3")).await.status, 303);
    assert_eq!(dates().await.unwrap(), ["2027", "2028", "2029"]);
    sqlx::query(
        r#"INSERT INTO "Site"(id,"organizationId",name,"holidayCalendarId") VALUES
        ($1,$1,'Nord',$1),($2,$2,'Site autre organisation',$1)"#,
    )
    .bind(&t.org)
    .bind(&foreign.org)
    .execute(&t.db)
    .await
    .unwrap();
    let calendar = get(&t.app, path, &t.manager_cookie).await;
    assert_eq!(calendar.status, 200);
    assert!(calendar.body.contains("Appliqué aux sites : Nord"));
    assert!(!calendar.body.contains("Site autre organisation"));
    assert_eq!(calendar.body.matches(r#"class="holiday-year""#).count(), 5);
    assert!(calendar.body.contains(r#"<option value="3" selected>3 ans</option>"#));
    assert!(calendar.body.contains("Synchroniser"));
    assert_eq!(save("operation=school-zone&zone=CORSE").await.status, 303);
    assert_eq!(save("operation=school-zone&zone=A").await.status, 303);
    assert_eq!(save("operation=school-add&name=Exception&startDate=2028-07-14&endDate=2028-07-16").await.status, 303);
    assert_eq!(save("operation=school-generate&schoolYear=2031").await.status, 400);
    assert_eq!(save("operation=school-generate&schoolYear=2026").await.status, 303);
    assert_eq!(save("operation=school-zone&zone=B").await.status, 303);
    let updated = get(&t.app, path, &t.manager_cookie).await;
    assert!(updated.body.contains(r#"id="school-zone""#));
    assert!(updated.body.contains("Générer <time>2026</time>-<time>2027</time>"));
    assert!(!updated.body.contains("Exception"));
    assert!(updated.body.contains(r#"aria-label="Nom de la période""#));
    assert!(updated.body.contains(r#"aria-label="Premier jour""#));
    assert!(updated.body.contains(r#"aria-label="Dernier jour""#));
    assert!(updated.body.contains(r#"value="B" selected"#));
    assert!(updated.body.contains(r#"name="operation" value="school-zone""#));
    let c = config(&test_url(), "300");
    // La première passe équipe aussi les organisations issues de la première installation.
    tempo::web::sync_school_catalogs(&c).await.unwrap();
    let summary = tempo::web::sync_school_catalogs(&c).await.unwrap();
    assert_eq!(summary["created"], 0);
    assert_eq!(summary["removed"], 0);
    let rows = sqlx::query_as::<_, (i64, i64, i64)>(
        r#"SELECT count(*) FILTER(WHERE zone='A' AND source='manual'),
      count(*) FILTER(WHERE zone<>'B' AND source='official_fr'),count(*) FILTER(WHERE zone='B' AND source='official_fr')
      FROM "SchoolHolidayPeriod" WHERE "organizationId"=$1"#,
    )
    .bind(&t.org)
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert_eq!((rows.0, rows.1), (1, 0));
    assert!(rows.2 > 0);
    assert_eq!(save("operation=school-zone&zone=A").await.status, 303);
    let r = get(&t.app, path, &t.manager_cookie).await;
    assert_eq!(r.status, 200);
    assert!(r.body.contains("Exception"));
    assert!(r.body.contains(r#"<time datetime="2028-07-14">14/07/2028</time>"#));
    assert!(r.body.contains(r#"<time datetime="2028-07-16">16/07/2028</time>"#));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn personal_export_owns_data_hides_transfers_and_limits_frequency() {
    let t = LeaveCase::new().await;
    t.fund().await;
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
    let path = format!("/api/v1/me/export?userId={}", t.manager);
    let export = || get(&t.app, &path, &t.cookie);
    let r = export().await;
    assert_eq!(r.status, 200);
    assert!(
        r.headers["content-disposition"].to_str().unwrap().starts_with("attachment; filename=\"tempo-mes-donnees-")
    );
    let v = r.json();
    assert_eq!(v["format"], "tempo.personal-export.v1");
    assert_eq!(v["person"]["id"], t.owner);
    assert_eq!(v["person"]["manager"], "Marie Test");
    assert_eq!(v["counts"]["balanceAccounts"], 2);
    assert_eq!(v["counts"]["balanceTransactions"], 4);
    assert_eq!(v["leaveRequests"][0]["privateReason"], "raison confidentielle");
    assert!(v["generatedAt"].as_str().unwrap().ends_with('Z'));
    for excluded in ["passwordHash", "identitySubjectId", "sourceKey", "sessionToken", t.manager.as_str()] {
        assert!(!r.body.contains(excluded));
    }
    sqlx::query(r#"INSERT INTO "LeaveRequestEvent"(id,"requestId",type) VALUES ($1,$1,'transferred_on_offboard')"#)
        .bind(&t.owner)
        .execute(&t.db)
        .await
        .unwrap();
    let r = export().await;
    assert!(!r.body.contains("raison confidentielle"));
    assert_eq!(r.json()["leaveRequests"][0]["transferredOnOffboarding"], true);
    sqlx::query(r#"INSERT INTO "LeaveRequestEvent"(id,"requestId",type) VALUES ($1,$2,'transfer_reverted')"#)
        .bind(id())
        .bind(&t.owner)
        .execute(&t.db)
        .await
        .unwrap();
    assert!(export().await.body.contains("raison confidentielle"));
    for _ in 0..2 {
        assert_eq!(export().await.status, 200)
    }
    assert_eq!(export().await.status, 429);
    let audit = sqlx::query_scalar::<_, Value>(
        r#"SELECT data FROM "AuditEvent" WHERE "organizationId"=$1 AND action='export.personal'"#,
    )
    .bind(&t.org)
    .fetch_all(&t.db)
    .await
    .unwrap();
    assert_eq!(audit.len(), 5);
    assert!(audit.iter().all(|v| v["counts"]["balanceTransactions"] == 4 && !v.to_string().contains("confidentielle")));
}

impl LeaveCase {
    async fn rules(&self) {
        let rules = "/admin/regles-conges";
        let data = "sickCarryoverRegime=LEGAL_DEFAULT&splittingRegime=LEGAL_DEFAULT&departureOrderRegime=LEGAL_DEFAULT&dayUnit=OUVRES";
        assert_eq!(get(&self.app, rules, &self.cookie).await.status, 403);
        assert_eq!(get(&self.app, rules, &self.manager_cookie).await.status, 200);
        assert_eq!(post(&self.app, rules, &self.manager_cookie, data.into()).await.status, 422);
        for _ in 0..2 {
            assert_eq!(post(&self.app, rules, &self.manager_cookie, format!("{data}&confirm=on")).await.status, 303);
        }
        let recap = get(&self.app, rules, &self.manager_cookie).await.body;
        assert_eq!(recap.matches("Régime : <strong>Dispositions légales supplétives").count(), 3);
        assert!(recap.contains("Unité : <strong>Jours ouvrés"));
        assert!(!recap.contains("Personne inconnue") && !recap.contains("Date illisible"));
        assert_eq!(recap.matches("Le : <strong>").count(), 4);
    }
    fn case_data(&self, person: &str, kind: &str) -> String {
        format!(
            "clientRequestId={}&kind={kind}&userId={person}&leaveTypeId={}&sourcePeriodStart=2021-01-01&quantity=2&basis=Calcul+joint",
            uuid::Uuid::new_v4(),
            self.org
        )
    }
    async fn case_open(&self, data: String) -> Reply {
        post(&self.app, "/admin/droits", &self.manager_cookie, data).await
    }
    async fn case_change(&self, url: &str, choice: &str) -> Reply {
        post(&self.app, url, &self.manager_cookie, format!("expectedVersion=1&confirm=on&decision={choice}")).await
    }
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn splitting_concurrent_decisions_and_same_submission() {
    let t = LeaveCase::new().await;
    t.promote().await;
    let data = t.case_data(&t.owner, "SPLITTING");
    assert_eq!(t.case_open(data.clone()).await.status, 409);
    let page = get(&t.app, "/admin/droits", &t.manager_cookie).await;
    assert!(page.body.contains("Aucun sujet n’est défini") && !page.body.contains("Ouvrir un dossier"));
    let partial = "sickCarryoverRegime=LEGAL_DEFAULT&splittingRegime=LEGAL_DEFAULT&departureOrderRegime=NOT_DEFINED&dayUnit=UNKNOWN&confirm=on";
    assert_eq!(post(&t.app, "/admin/regles-conges", &t.manager_cookie, partial.into()).await.status, 303);
    let page = get(&t.app, "/admin/droits", &t.manager_cookie).await;
    assert!(page.body.contains("SICK_CARRYOVER") && !page.body.contains("SPLITTING"));
    t.rules().await;
    assert_eq!(get(&t.app, "/admin/droits", &t.cookie).await.status, 403);
    assert_eq!(get(&t.app, "/admin/droits", &t.manager_cookie).await.status, 200);
    let (a, b) = tokio::join!(t.case_open(data.clone()), t.case_open(data.clone()));
    assert_eq!((a.status, b.status), (303, 303));
    let url = a.headers["location"].to_str().unwrap();
    assert_eq!(url, b.headers["location"]);
    assert_eq!(t.case_open(data.replace("quantity=2", "quantity=3")).await.status, 409);
    let other = LeaveCase::new().await;
    other.promote().await;
    assert_eq!(get(&other.app, url, &other.manager_cookie).await.status, 404);
    let preview = get(&t.app, url, &t.manager_cookie).await;
    assert_eq!(preview.status, 200);
    assert!(preview.body.contains("Créditer le compte"));
    assert!(preview.body.contains("Enregistrer la décision"));
    assert_eq!(preview.body.matches(r#"type="radio" name="decision""#).count(), 2);
    let (a, b) = tokio::join!(t.case_change(url, "CREDIT"), t.case_change(url, "CREDIT"));
    let mut codes = [a.status, b.status];
    codes.sort();
    assert_eq!(codes, [303, 409]);
    let second = t.case_open(t.case_data(&t.owner, "SPLITTING")).await;
    let path = second.headers["location"].to_str().unwrap();
    assert_eq!(t.case_change(path, "CREDIT").await.json()["code"], "splitting_already_credited");
    assert_eq!(t.case_change(path, "NO_CREDIT").await.status, 303);
    let own = t.case_open(t.case_data(&t.manager, "SPLITTING")).await;
    let path = own.headers["location"].to_str().unwrap();
    assert_eq!(t.case_change(path, "NO_CREDIT").await.status, 403);
    assert_eq!(t.case_change(path, "CANCEL").await.status, 303);
    assert_eq!(t.case_change(path, "CANCEL").await.status, 409);
    let r = get(&t.app, "/api/v1/me/export", &t.cookie).await;
    assert_eq!(r.json()["counts"]["leaveEntitlementCases"], 2);
    let n:i64=sqlx::query_scalar(r#"SELECT count(*) FROM "LeaveBalanceTransaction" tr JOIN "LeaveBalanceAccount" a ON a.id=tr."accountId" WHERE a."userId"=$1 AND tr."sourceKey" LIKE 'leave-entitlement:%:credit' AND tr.quantity=2"#).bind(&t.owner).fetch_one(&t.db).await.unwrap();
    assert_eq!(n, 1);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn sick_carryover_requires_declaration_and_never_exceeds_expired() {
    let t = LeaveCase::new().await;
    t.promote().await;
    t.rules().await;
    let create = || t.case_open(t.case_data(&t.owner, "SICK_CARRYOVER"));
    let first = create().await;
    let url = first.headers["location"].to_str().unwrap();
    assert_eq!(t.case_change(url, "CREDIT").await.json()["code"], "source_not_closed");
    sqlx::query(r#"UPDATE "LeavePolicy" SET "carryoverLimit"=2.5 WHERE id=$1"#)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    let account = id();
    sqlx::query(r#"INSERT INTO "LeaveBalanceAccount"(id,"userId","leaveTypeId","periodStart","periodEnd") VALUES($1,$2,$3,'2021-01-01','2021-12-31')"#)
        .bind(&account).bind(&t.owner).bind(&t.org).execute(&t.db).await.unwrap();
    sqlx::query(r#"INSERT INTO "LeaveBalanceTransaction"(id,"accountId",type,quantity,"effectiveDate") VALUES($1,$1,'ADJUSTMENT',5,'2021-01-01')"#).bind(&account).execute(&t.db).await.unwrap();
    assert_eq!(
        post(&t.app, "/admin/cloture", &t.manager_cookie, "action=close&year=2021&confirmed=on".into()).await.status,
        200
    );
    assert!(get(&t.app, url, &t.manager_cookie).await.body.contains("Créditer le compte"));
    assert_eq!(t.case_change(url, "CREDIT").await.json()["code"], "carry_status_required");
    assert_eq!(t.case_change(url, "CREDIT&rightsAlreadyCarried=true").await.json()["code"], "rights_already_carried");
    assert_eq!(t.case_change(url, "CREDIT&rightsAlreadyCarried=false").await.status, 303);
    let next = create().await;
    let url = next.headers["location"].to_str().unwrap();
    assert_eq!(t.case_change(url, "CREDIT&rightsAlreadyCarried=false").await.json()["code"], "exceeds_expired");
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn departure_rechecks_scope_and_records_individual_information_once() {
    let t = LeaveCase::new().await;
    t.promote().await;
    let base = "/admin/ordre-departs";
    let blank = get(&t.app, base, &t.manager_cookie).await;
    assert!(blank.body.contains("Définissez-le") && !blank.body.contains("Nouvelle décision"));
    t.rules().await;
    assert_eq!(get(&t.app, base, &t.cookie).await.status, 403);
    let list = get(&t.app, base, &t.manager_cookie).await;
    let create = || {
        post(
            &t.app,
            base,
            &t.manager_cookie,
            format!(
                "clientRequestId={}&teamId={}&periodStart=2031-02-01&periodEnd=2031-02-28&criteria=Rotation",
                hidden(&list, "clientRequestId"),
                t.org
            ),
        )
    };
    let (a, b) = tokio::join!(create(), create());
    assert_eq!((a.status, b.status), (303, 303));
    let path = a.headers["location"].to_str().unwrap();
    assert_eq!(b.headers["location"], path);
    let save = |s: &str| post(&t.app, path, &t.manager_cookie, s.to_string());
    let entries = || {
        save(&format!(
            "operation=entries&expectedVersion=1&eligibleRequestIds={0}&include-{0}=on&position-{0}=9",
            t.owner
        ))
    };
    assert_eq!(entries().await.json()["code"], "ineligible_request");
    t.fund().await;
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
    assert_eq!(t.act(true, "approve", 2).await.status, 200);
    let start = t.balance().await;
    let page = || get(&t.app, path, &t.manager_cookie);
    let form = page().await;
    assert_eq!(hidden(&form, "eligibleRequestIds"), t.owner);
    assert_eq!(form.body.matches(r#"name="confirm" required"#).count(), 2);
    assert!(form.body.contains(r#"name="operation" value="publish""#));
    assert_eq!(save("operation=publish&expectedVersion=1&confirm=on").await.json()["code"], "no_entries");
    assert!(!form.body.contains("raison confidentielle"));
    assert_eq!(entries().await.status, 303);
    assert_eq!(entries().await.status, 409);
    let publish = || save("operation=publish&expectedVersion=2&confirm=on");
    sqlx::query(r#"UPDATE "User" SET "primaryTeamId"=NULL WHERE id=$1"#).bind(&t.owner).execute(&t.db).await.unwrap();
    assert_eq!(publish().await.json()["code"], "ineligible_request");
    assert!(page().await.body.contains("Une demande enregistrée n’est plus éligible"));
    sqlx::query(r#"INSERT INTO "TeamMembership"(id,"userId","teamId","startDate","endDate") VALUES($2,$2,$1,'2031-02-11 13:00','2031-02-11 19:00')"#).bind(&t.org).bind(&t.owner).execute(&t.db).await.unwrap();
    assert_eq!(publish().await.status, 303);
    let published = page().await;
    assert!(!published.body.contains("La demande n’est plus validée depuis la publication."));
    assert!(published.body.contains(r#"aria-label="Date d’information individuelle de "#));
    let entry = hidden(&published, "entryId");
    let inform =
        |v: i32, day: &str| save(&format!("operation=inform&expectedVersion={v}&entryId={entry}&informedOn={day}"));
    assert_eq!(inform(3, "2099-12-30").await.status, 422);
    assert_eq!(inform(3, "2025-02-29").await.status, 422);
    assert_eq!(inform(3, "2025-12-01").await.status, 303);
    assert_eq!(inform(4, "2025-12-01").await.json()["code"], "already_recorded");
    sqlx::query(r#"UPDATE "User" SET "displayName"='' WHERE id=$1"#).bind(&t.manager).execute(&t.db).await.unwrap();
    let notified = page().await;
    assert!(notified.body.contains("lundi 1 décembre 2025"));
    assert!(notified.body.contains("par <strong>Marie Test</strong> — sans preuve de réception."));
    assert!(!notified.body.contains(r#"name="informedOn""#));
    let outsider = LeaveCase::new().await;
    for actor in [&outsider.manager, &t.manager] {
        sqlx::query(r#"UPDATE "DepartureOrderEntry" SET "informedById"=$1 WHERE id=$2"#)
            .bind(actor)
            .bind(entry)
            .execute(&t.db)
            .await
            .unwrap();
        let reread = page().await;
        let name = if actor == &t.manager { "Marie Test" } else { "Personne inconnue" };
        assert!(reread.body.contains(&format!("par <strong>{name}</strong> — sans preuve de réception.")));
    }
    assert_eq!(save("operation=archive&expectedVersion=4&confirm=on").await.status, 303);
    let archived = page().await;
    assert!(archived.body.contains("lundi 1 décembre 2025"));
    assert!(!archived.body.contains("par <strong>Marie Test</strong>"));
    let document = get(&t.app, "/api/v1/me/export", &t.cookie).await.json();
    assert_eq!(document["departureOrders"][0]["position"], 1);
    assert_eq!(document["departureOrders"][0]["informedOnDeclared"], "2025-12-01");
    assert_eq!(document["departureOrders"][0]["status"], "ARCHIVED");
    assert_eq!(start, t.balance().await);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn old_leave_links_preserve_allowed_fields_and_never_approve() {
    let t = LeaveCase::new().await;
    let r = get(&t.app, "/demandes?annee=2031&filtre=en%20cours&next=evil", &t.cookie).await;
    assert_eq!(r.headers["location"], "/mes-conges?filtre=en+cours&annee=2031");
    let r = get(&t.app, &format!("/demandes/one-click?request={}&result=approuvee", t.owner), &t.cookie).await;
    assert!(r.body.contains("Voir la demande"));
    assert!(r.body.contains("Demande pré-validée"));
    let r = get(&t.app, "/demandes/one-click?request=../accueil&result=bad", &t.cookie).await;
    assert!(r.body.contains("Lien invalide"));
    assert!(!r.body.contains("Voir la demande"));
    assert_eq!(get(&t.app, &format!("/api/v1/leave-requests/{}", t.owner), &t.cookie).await.json()["status"], "DRAFT");
}

const EVENTS: &str = "/calendrier/evenements";
const TYPES: &str = "/admin/evenements";
const SUBS: &str = "/api/v1/calendrier/abonnement";
const CAL: &str = "/api/v1/exports/calendrier";
impl LeaveCase {
    async fn calendar_setup(&self) -> (String, String) {
        let admin = &self.manager_cookie;
        let form = "kind=type&action=save&label=Chantier&emoji=OK&color=%2300acaf&sortOrder=2&active=on";
        assert_eq!(post(&self.app, TYPES, &self.cookie, form.into()).await.status, 403);
        self.promote().await;
        assert_eq!(post(&self.app, TYPES, admin, form.into()).await.status, 303);
        assert_eq!(
            post(
                &self.app,
                TYPES,
                admin,
                "kind=reminder&action=save&daysBefore=3&label=Trois+jours&sortOrder=1&active=on".into()
            )
            .await
            .status,
            303
        );
        let r = get(&self.app, TYPES, admin).await;
        assert!(r.body.contains("Chantier") && r.body.contains("Trois jours"));
        let additions: Vec<_> = r
            .body
            .split(r#"<details class="event-add">"#)
            .skip(1)
            .map(|form| form.split("</details>").next().unwrap())
            .collect();
        assert_eq!(additions.len(), 2);
        let kind_form = additions[0];
        let reminder_form = additions[1];
        assert!(
            kind_form.contains(r#"name="emoji" value="""#) && kind_form.contains(r##"name="color" value="#5B5BD6""##)
        );
        assert!(kind_form.contains(r#"name="sortOrder" type="number" min="0" max="10000" required value="12""#));
        assert!(!reminder_form.contains(r#"name="daysBefore" value="#));
        assert!(reminder_form.contains(r#"name="sortOrder" type="number" min="0" max="10000" required value="11""#));
        let (kind,reminder):(String,String)=sqlx::query_as(r#"SELECT t.id,r.id FROM "TeamEventType" t JOIN "TeamEventReminderOption" r USING ("organizationId") WHERE t."organizationId"=$1"#).bind(&self.org).fetch_one(&self.db).await.unwrap();
        let data = format!(
            "action=save&teamId={}&eventTypeId={kind}&reminderOptionId={reminder}&title=Atelier&description=Plan+interne&startDate=2031-02-11&endDate=2031-02-11&startPart=MORNING&endPart=MORNING&recurrence=WEEKLY&recurrenceInterval=1&recurrenceUntil=2031-02-25",
            self.org
        );
        assert_eq!(post(&self.app, EVENTS, admin, data.clone()).await.status, 303);
        (kind, data)
    }
    async fn subscribe(&self) -> String {
        let r = post(&self.app, SUBS, &self.cookie, String::new()).await;
        assert_eq!(r.status, 201);
        let data = r.json();
        assert_eq!(data.as_object().unwrap().len(), 3);
        let token = data["token"].as_str().unwrap();
        assert_eq!(token.len(), 43);
        format!("{SUBS}/feed/{token}")
    }
    async fn deny_calendar(&self, key: &str) {
        sqlx::query(r#"INSERT INTO "UserPermissionOverride"(id,"userId",permission,effect,"updatedAt") VALUES($1,$2,$3,'DENY',now())"#).bind(id()).bind(&self.owner).bind(key).execute(&self.db).await.unwrap();
    }
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn event_configuration_editor_history_and_scope() {
    let t = LeaveCase::new().await;
    let admin = &t.manager_cookie;
    let (kind, data) = t.calendar_setup().await;
    let (_, outside) = t.other_manager().await;
    let path = format!("{EVENTS}?from=2031-02-18&to=2031-02-25");
    assert_eq!(get(&t.app, &path, &t.cookie).await.status, 403);
    assert!(get(&t.app, &path, admin).await.body.contains("Plan interne"));
    assert!(!get(&t.app, &path, &outside).await.body.contains("Plan interne"));
    let eid: String = sqlx::query_scalar(r#"SELECT id FROM "TeamEvent" WHERE "organizationId"=$1"#)
        .bind(&t.org)
        .fetch_one(&t.db)
        .await
        .unwrap();
    let remove = format!("kind=type&action=delete&id={kind}");
    assert_eq!(post(&t.app, TYPES, admin, remove.clone()).await.status, 409);
    let edit = format!("id={eid}&{}", data.replace("Atelier", "Consignes"));
    assert_eq!(post(&t.app, EVENTS, &outside, edit.clone()).await.status, 403);
    assert_eq!(post(&t.app, EVENTS, admin, edit.clone()).await.status, 303);
    assert!(get(&t.app, CAL, &t.cookie).await.body.contains("Consignes"));
    sqlx::query(r#"INSERT INTO "OrganizationFeatureConfig"(id,"organizationId","values","updatedAt") VALUES($1,$1,'{"team_events":false}',now())"#).bind(&t.org).execute(&t.db).await.unwrap();
    assert_eq!(post(&t.app, EVENTS, admin, edit).await.status, 403);
    assert!(!get(&t.app, CAL, &t.cookie).await.body.contains("Consignes"));
    let del = format!("id={eid}&action=delete");
    assert_eq!(post(&t.app, EVENTS, &outside, del.clone()).await.status, 403);
    assert_eq!(post(&t.app, EVENTS, admin, del).await.status, 303);
    assert_eq!(post(&t.app, TYPES, admin, remove).await.status, 303);
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn ics_privacy_subscription_narrowing_and_deactivation() {
    let t = LeaveCase::new().await;
    t.fund().await;
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
    assert_eq!(t.act(true, "approve", 2).await.status, 200);
    t.calendar_setup().await;
    sqlx::query(r#"UPDATE "LeaveType" SET "privacyLevel"='SENSITIVE' WHERE id=$1"#)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    let cal = get(&t.app, CAL, &t.cookie).await;
    assert_eq!(cal.status, 200);
    assert!(cal.body.ends_with("END:VCALENDAR\r\n"));
    assert!(cal.body.contains("Paris — Absent"));
    assert_eq!(cal.body.matches("SUMMARY:Équipe — Atelier").count(), 3);
    assert!(cal.body.contains("DTSTART;TZID=Europe/Paris:20310225T080000"));
    assert!(!cal.body.contains("Congés payés") && !cal.body.contains("Plan interne") && !cal.body.contains("raison"));
    assert!(get(&t.app, SUBS, &t.cookie).await.json().is_null());
    let a = t.subscribe().await;
    let status = get(&t.app, SUBS, &t.cookie).await;
    assert_eq!(status.json().as_object().unwrap().len(), 4);
    assert!(!status.body.contains("token"));
    assert!(status.json()["lastSeenAt"].is_null());
    let feed = get(&t.app, &a, "").await;
    assert_eq!(feed.status, 200);
    assert!(feed.body.contains("Paris — Absent") && feed.body.contains("Atelier"));
    assert!(!get(&t.app, SUBS, &t.cookie).await.json()["lastSeenAt"].is_null());
    t.deny_calendar("calendar.view.all").await;
    t.deny_calendar("calendar.view.team").await;
    let narrowed = get(&t.app, &a, &t.manager_cookie).await;
    assert!(narrowed.body.contains("Paris — Absent") && !narrowed.body.contains("Atelier"));
    let b = t.subscribe().await;
    let gone = get(&t.app, &a, "").await;
    assert_eq!(gone.status, 404);
    assert!(gone.body.is_empty());
    sqlx::query(r#"DELETE FROM "UserPermissionOverride" WHERE "userId"=$1"#)
        .bind(&t.owner)
        .execute(&t.db)
        .await
        .unwrap();
    assert!(get(&t.app, CAL, &t.cookie).await.body.contains("Atelier"));
    assert!(!get(&t.app, &b, "").await.body.contains("Atelier"));
    sqlx::query(r#"UPDATE "User" SET status='DISABLED' WHERE id=$1"#).bind(&t.owner).execute(&t.db).await.unwrap();
    assert_eq!(get(&t.app, &b, "").await.status, 404);
    sqlx::query(r#"UPDATE "User" SET status='ACTIVE' WHERE id=$1"#).bind(&t.owner).execute(&t.db).await.unwrap();
    assert_eq!(get(&t.app, &b, "").await.status, 404);
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn subscription_rotation_revoke_and_rate_limit() {
    use tower::ServiceExt;
    let t = LeaveCase::new().await;
    let (a, b) = tokio::join!(t.subscribe(), t.subscribe());
    assert!(a != b);
    let mut codes = [get(&t.app, &a, "").await.status, get(&t.app, &b, "").await.status];
    codes.sort();
    assert_eq!(codes, [200, 404]);
    for _ in 0..2 {
        let req = axum::http::Request::delete(SUBS)
            .header("host", "localhost:3000")
            .header(header::ORIGIN, "http://localhost:3000")
            .header(header::COOKIE, &t.cookie)
            .body(axum::body::Body::empty())
            .unwrap();
        assert_eq!(t.app.clone().oneshot(req).await.unwrap().status(), 204);
    }
    assert!(get(&t.app, SUBS, &t.cookie).await.json().is_null());
    for i in 2..120 {
        assert_eq!(get(&t.app, &format!("{SUBS}/feed/{i}"), "").await.status, 404);
    }
    assert_eq!(get(&t.app, &a, "").await.status, 429);
    let count: i64 = sqlx::query_scalar(
        r#"SELECT count(*) FROM "AuditEvent" WHERE "organizationId"=$1 AND action='calendar_subscription.revoke'"#,
    )
    .bind(&t.org)
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert_eq!(count, 1);
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn subscription_team_never_expands_after_promotion() {
    let t = LeaveCase::new().await;
    t.calendar_setup().await;
    let other = id();
    sqlx::query(r#"INSERT INTO "Team"(id,"organizationId",name) VALUES($1,$2,'Archives')"#)
        .bind(&other)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    sqlx::query(r#"INSERT INTO "TeamEvent"(id,"organizationId","teamId","createdById","eventTypeId",title,"startDate","endDate","updatedAt") SELECT $2,$1,$2,"createdById","eventTypeId",'Archives','2031-02-11','2031-02-11',now() FROM "TeamEvent" WHERE "organizationId"=$1"#).bind(&t.org).bind(&other).execute(&t.db).await.unwrap();
    t.deny_calendar("calendar.view.all").await;
    let feed = t.subscribe().await;
    sqlx::query(r#"DELETE FROM "UserPermissionOverride" WHERE "userId"=$1"#)
        .bind(&t.owner)
        .execute(&t.db)
        .await
        .unwrap();
    assert!(get(&t.app, CAL, &t.cookie).await.body.contains("Archives"));
    let r = get(&t.app, &feed, "").await;
    assert!(r.body.contains("Atelier") && !r.body.contains("Archives"));
    sqlx::query(r#"INSERT INTO "TeamMembership"(id,"teamId","userId","startDate") VALUES($1,$1,$2,'2031-01-01')"#)
        .bind(&other)
        .bind(&t.owner)
        .execute(&t.db)
        .await
        .unwrap();
    assert!(get(&t.app, &feed, "").await.body.contains("Archives"));
    sqlx::query(r#"UPDATE "TeamMembership" SET "startDate"=NULL,"endDate"='2020-01-01' WHERE id=$1"#)
        .bind(&other)
        .execute(&t.db)
        .await
        .unwrap();
    assert!(!get(&t.app, &feed, "").await.body.contains("Archives"));
    sqlx::query(r#"INSERT INTO "OrganizationFeatureConfig"(id,"organizationId","values","updatedAt") VALUES($1,$1,'{"calendar_subscriptions":false}',now())"#).bind(&t.org).execute(&t.db).await.unwrap();
    assert_eq!(get(&t.app, &feed, "").await.status, 404);
    assert_eq!(post(&t.app, SUBS, &t.cookie, String::new()).await.status, 403);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn calendar_displays_markers_and_privacy() {
    let t = LeaveCase::new().await;
    t.fund().await;
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
    t.calendar_setup().await;
    let (_, viewer) = t.other_manager().await;
    assert_eq!(get(&t.app, "/calendrier", "").await.headers[header::LOCATION], "/login");
    sqlx::query(
        r#"UPDATE "User" SET "birthDate"='1988-02-11',"birthdayVisible"=true,"temporaryContract"=true WHERE id=$1"#,
    )
    .bind(&t.owner)
    .execute(&t.db)
    .await
    .unwrap();
    sqlx::query(r#"UPDATE "LeaveType" SET "privacyLevel"='SENSITIVE' WHERE id=$1"#)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    sqlx::query(r#"UPDATE "Team" SET "minimumAvailable"=1,"coverageMode"='WARN' WHERE id=$1"#)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    sqlx::query(r#"INSERT INTO "SensitivePeriod"(id,"organizationId",title,"startDate","endDate") VALUES($1,$1,'Inventaire','2031-02-10','2031-02-12')"#).bind(&t.org).execute(&t.db).await.unwrap();
    let list = get(&t.app, "/calendrier?affichage=liste&periode=annee", &viewer).await;
    assert_eq!(list.status, 200);
    assert_eq!(list.body.matches(r#"id="liste-aujourdhui""#).count(), 1);
    assert!(list.body.contains(r##"href="#liste-aujourdhui""##));
    assert!(list.body.contains("Liste de l’année"));
    let base = format!("/calendrier?mois=2031-02&jour=2031-02-11&equipe={}", t.org);
    for display in ["planning", "compact", "liste", "calendrier", "chaleur"] {
        for period in ["semaine", "mois", "trimestre", "semestre", "annee"] {
            let path = format!("{base}&affichage={display}&periode={period}&mode=membres&filtre_nv=1");
            let r = get(&t.app, &path, &viewer).await;
            assert_eq!(r.status, 200, "{display}");
            assert!(r.body.contains(r#"id="calendrier-surface""#));
            assert!(
                r.body.contains("NV = demande en attente de pré-validation, y compris renvoyée pour modification.")
            );
            if display == "calendrier" {
                assert_eq!(r.body.matches("chiffre = absents").count(), if period == "annee" { 12 } else { 0 });
                assert!(r.body.contains(r#"data-date="2031-02-11""#));
                if period != "annee" {
                    assert!(r.body.contains(r#"data-date="2031-02-11" data-weekday="Mar""#));
                }
            }
            if display == "chaleur" {
                assert!(r.body.contains("Une case = une journée."));
                assert!(r.body.contains(r#"role="tablist""#));
                assert!(r.body.contains(r#"aria-selected="true" aria-label="Membres""#));
                assert!(r.body.contains("Densité de la grille"));
                assert!(r.body.contains(r#"<a class="day w"#));
                assert!(r.body.contains(r#"data-date="2031-02-11""#));
                assert!(r.body.contains(r#"class="heat-caption""#));
                let day = r#"<time datetime="2031-02-11">11</time>"#;
                assert!(r.body.contains(day));
                if period == "mois" {
                    let dense = get(&t.app, &format!("{path}&densite=compacte"), &viewer).await;
                    assert_eq!(dense.status, 200);
                    assert!(dense.body.contains(r#"data-date="2031-02-11""#));
                    assert!(!dense.body.contains(day));
                }
            }
            if display != "liste" {
                assert!(r.body.contains("Repères de la période"));
            }
            if matches!(display, "planning" | "compact") {
                let daily = matches!(period, "trimestre" | "semestre") || (display == "compact" && period == "annee");
                let weekly = display == "planning" && period == "annee";
                if display == "compact" {
                    assert!(r.body.contains(r#"aria-label="Présences par personne et par jour. Gauche = matin"#));
                } else {
                    assert!(r.body.contains(r#"<caption class="visually-hidden">"#));
                }
                assert!(r.body.contains("la personne reste comptée présente"));
                assert_eq!(r.body.contains("Haut = matin, bas = après-midi"), daily && display == "planning");
                assert_eq!(r.body.contains("Gauche = matin, droite = après-midi"), display == "compact");
                assert_eq!(r.body.contains("Absences par personne et par semaine"), weekly);
                assert_eq!(r.body.contains("Absents (pic)"), weekly);
                if weekly {
                    let peaks = r.body.split_once(r#"class="week-peak""#).unwrap().1.split_once("</tr>").unwrap().0;
                    assert_eq!(peaks.matches("sur une même demi-journée").count(), 53);
                    assert_eq!(peaks.matches("0 absent sur une même demi-journée").count(), 53);
                    assert!(peaks.contains("couverture sous le seuil"));
                }
                assert_eq!(r.body.contains(r#"class="week-row""#), daily);
                assert_eq!(r.body.contains(r#"class="present-row""#), daily && display == "planning");
                assert_eq!(r.body.contains("Présents M/A"), matches!(period, "mois" | "semaine"));
                assert_eq!(
                    r.body.contains(r#"<tfoot><tr class="daily-totals">"#),
                    display == "compact" && matches!(period, "mois" | "semaine")
                );
            }
            assert!(r.body.contains(&format!("value=\"{period}\" selected")));
            assert!(r.body.contains(&format!("value=\"{display}\" selected")));
            for text in [
                "Atelier",
                "Plan interne",
                "Inventaire",
                "Anniversaire",
                "Absent",
                "contrat temporaire",
                "sous le minimum",
            ] {
                assert!(r.body.contains(text), "{display} · {text}");
            }
            for text in ["Congés payés", "1988", "<script>", "raison confidentielle"] {
                assert!(!r.body.contains(text), "{display} · {text}");
            }
        }
    }
    let own = get(&t.app, &base, &t.cookie).await;
    assert!(own.body.contains("Congés payés") && !own.body.contains("contrat temporaire"));
    let admin = get(&t.app, &base, &t.manager_cookie).await;
    assert!(admin.body.contains("Congés payés") && !admin.body.contains("raison confidentielle"));
    sqlx::query(r#"UPDATE "User" SET "birthdayVisible"=false WHERE id=$1"#)
        .bind(&t.owner)
        .execute(&t.db)
        .await
        .unwrap();
    let filtered = get(&t.app, &format!("{base}&recherche=absent"), &viewer).await;
    assert!(filtered.body.contains("0 personne(s) affichée(s) sur 1"));
    assert!(filtered.body.contains("sous le minimum"));
    assert!(!get(&t.app, &base, &viewer).await.body.contains("Anniversaire"));
    for mode in ["liste", "calendrier"] {
        let r = get(&t.app, &format!("{base}&affichage={mode}&periode=semaine"), &viewer).await;
        assert_eq!(r.status, 200);
        assert!(r.body.contains("🎂 Anniversaire · 📅 Moment d’équipe"));
        assert!(!r.body.contains("Anniversaire de ") && !r.body.contains("<p>Anniversaire · "));
    }
    // En attente, la demande réduit la couverture projetée. Seule sa validation alimente le pic.
    assert_eq!(t.act(true, "approve", 2).await.status, 200);
    let year = get(&t.app, &format!("{base}&affichage=planning&periode=annee"), &viewer).await;
    assert_eq!(year.status, 200);
    let peaks = year.body.split_once(r#"class="week-peak""#).unwrap().1.split_once("</tr>").unwrap().0;
    assert_eq!(peaks.matches("1 absent sur une même demi-journée").count(), 1);
    assert_eq!(peaks.matches("0 absent sur une même demi-journée").count(), 52);
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn calendar_teams_assignment_bounds_and_preference() {
    let t = LeaveCase::new().await;
    t.deny_calendar("calendar.view.all").await;
    let (p, _) = t.other_manager().await;
    let other = id();
    sqlx::query(r#"INSERT INTO "Team"(id,"organizationId",name) VALUES($1,$2,'Astreinte')"#)
        .bind(&other)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    let url = format!("/calendrier?mois=2031-02&equipe={other}&affichage=liste");
    let denied = get(&t.app, &url, &t.cookie).await;
    assert_eq!(denied.status, 303);
    assert!(!denied.headers[header::LOCATION].to_str().unwrap().contains(&other));
    sqlx::query(r#"INSERT INTO "TeamMembership"(id,"teamId","userId","startDate","endDate") VALUES($1,$3,$1,'2031-02-01','2031-02-28'),($2,$3,$2,'2031-02-11','2031-02-11')"#).bind(&t.owner).bind(&p).bind(&other).execute(&t.db).await.unwrap();
    sqlx::query(r#"INSERT INTO "LeaveRequest"(id,"organizationId","userId","leaveTypeId","startDate","endDate","chargedQuantity","updatedAt",status) VALUES($1,$2,$1,$2,'2031-02-10','2031-02-12',3,now(),'APPROVED')"#).bind(&p).bind(&t.org).execute(&t.db).await.unwrap();
    let r = get(&t.app, &url, &t.cookie).await;
    assert_eq!(r.status, 200);
    assert_eq!(r.body.matches("Responsable Test").count(), 1);
    assert!(r.body.contains("11/02/2031"));
    assert!(r.body.contains("class=\"list-date\""));
    assert!(!r.body.contains("data-calendar-group="));
    // Le samedi couvert est rendu même sans plage travaillée. Le dimanche
    // suivant reste hors de l'affectation de ce collaborateur.
    sqlx::query(r#"UPDATE "TeamMembership" SET "startDate"='2031-02-08',"endDate"='2031-02-08' WHERE id=$1"#)
        .bind(&p)
        .execute(&t.db)
        .await
        .unwrap();
    sqlx::query(r#"UPDATE "LeaveRequest" SET "startDate"='2031-02-07',"endDate"='2031-02-10' WHERE id=$1"#)
        .bind(&p)
        .execute(&t.db)
        .await
        .unwrap();
    let weekend = get(&t.app, &url, &t.cookie).await;
    assert_eq!(weekend.body.matches("Responsable Test").count(), 1);
    assert!(weekend.body.contains("08/02/2031"));
    assert!(!weekend.body.contains("09/02/2031"));
    let save =
        post(&t.app, "/calendrier", &t.cookie, "mois=2031-02&affichage=compact&periode=mois&equipe=mes-equipes".into())
            .await;
    assert_eq!(save.status, 303);
    assert!(save.headers[header::LOCATION].to_str().unwrap().contains("equipe=mes-equipes"));
    let r = get(&t.app, "/calendrier?mois=2031-02&equipe=mes-equipes", &t.cookie).await;
    assert!(
        r.body.contains("2 personne(s) affichée(s) sur 2")
            && r.body.contains("Astreinte")
            && r.body.contains("Exploitation")
    );
    for display in ["planning", "compact"] {
        let path = format!("/calendrier?mois=2031-02&equipe=mes-equipes&affichage={display}");
        let grid = get(&t.app, &path, &t.cookie).await;
        assert_eq!(grid.status, 200);
        assert!(grid.body.contains(r#"class="month-picker""#));
        assert!(grid.body.contains(r#"data-fold="all""#) && grid.body.contains(r#"data-fold="none""#));
        assert!(grid.body.contains(&format!(r#"data-calendar-group="{other}" aria-expanded="true""#)));
        assert_eq!(grid.body.matches("data-calendar-group=").count(), 2);
    }
    assert_eq!(get(&t.app, &url.replace("2031-02", "2031-03"), &t.cookie).await.status, 303);
    t.deny_calendar("calendar.view.team").await;
    assert_eq!(get(&t.app, &url, &t.cookie).await.headers[header::LOCATION], "/accueil");
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn calendar_selection_and_night_planning() {
    let t = LeaveCase::new().await;
    let select = get(&t.app, "/calendrier/selection?debut=2031-02-12%2FM&fin=2031-02-11%2FA", &t.cookie).await;
    assert_eq!(select.status, 303);
    let target = select.headers[header::LOCATION].to_str().unwrap();
    assert_eq!(target, "/poser?start=2031-02-11&end=2031-02-12&startPart=AFTERNOON&endPart=MORNING");
    let page = get(&t.app, target, &t.cookie).await;
    assert!(page.body.contains("value=\"2031-02-11\"") && page.body.contains("value=\"AFTERNOON\" selected"));
    sqlx::query(r#"INSERT INTO "TeamPlanningDraft"(id,"organizationId","teamId","startDate","endDate","configVersion","settingsSnapshot",status,"createdById","publishedById","publishedAt","updatedAt")
     VALUES($1,$1,$1,'2031-02-11','2031-02-12',1,'{}','PUBLISHED',$2,$2,now(),now())"#).bind(&t.org).bind(&t.manager).execute(&t.db).await.unwrap();
    sqlx::query(r#"INSERT INTO "TeamShift"(id,"organizationId","teamId","draftId","userId",date,"slotCode","positionCode","startMinute","endMinute","endDayOffset","breakMinutes","startsAt","endsAt",active,"updatedAt")
     VALUES($1,$1,$1,$1,$2,'2031-02-11','N','B',1260,300,1,0,'2031-02-11 20:00:00','2031-02-12 04:00:00',true,now())"#).bind(&t.org).bind(&t.owner).execute(&t.db).await.unwrap();
    let r = get(&t.app, "/calendrier?mois=2031-02&jour=2031-02-12&affichage=liste", &t.cookie).await;
    assert_eq!(r.status, 200);
    assert!(r.body.contains("1 présents") && r.body.contains("0 présents") && r.body.contains("Repos"));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn visual_download_masks_private_labels_and_rechecks_rights() {
    let t = LeaveCase::new().await;
    t.fund().await;
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
    let base = "/api/v1/exports/calendrier-visuel";
    let url = format!("{base}?debut=2031-02-11&fin=2031-02-12&equipe={}&filtre_nv=1", t.org);
    let c = &t.cookie;
    let r = get(&t.app, &url, c).await;
    assert_eq!(r.status, 200);
    let visible = r.json();
    assert_eq!(visible["meta"]["memberCount"], 1);
    assert_eq!(visible["meta"]["provisional"], true);
    assert!(visible["groups"][0]["members"][0].get("temporaryContract").is_none());
    assert_eq!(visible["groups"][0]["members"][0]["days"][0]["morning"], "pending:type:CP");
    let approved = get(&t.app, &format!("{url}&includePending=0"), c).await.json();
    assert_eq!(approved["meta"]["memberCount"], 1);
    assert_eq!(approved["meta"]["provisional"], false);
    assert_eq!(approved["leaveTypes"], serde_json::json!([]));
    assert_eq!(approved["groups"][0]["members"][0]["days"][0]["afternoon"], "present");
    sqlx::query(r#"UPDATE "LeaveType" SET "privacyLevel"='SENSITIVE' WHERE id=$1"#)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    let masked = get(&t.app, &url, c).await;
    assert!(
        masked.body.contains("pending:absent")
            && !masked.body.contains("Congés payés")
            && !masked.body.contains("raison")
    );
    assert_eq!(get(&t.app, &url.replace(&t.org, &id()), c).await.status, 403);
    assert_eq!(get(&t.app, &url.replace("2031-02-12", "2032-03-03"), c).await.status, 400);
    let audit = || async {
        sqlx::query_scalar::<_, Value>(
            r#"SELECT data FROM "AuditEvent" WHERE "organizationId"=$1 AND action='export.calendar_visual'"#,
        )
        .bind(&t.org)
        .fetch_all(&t.db)
        .await
        .unwrap()
    };
    assert!(audit().await.is_empty());
    let body=serde_json::json!({"equipe":t.org,"debut":"2031-02-11","fin":"2031-02-12","format":"pdf","layout":"detailed","pageCount":1,"memberCount":1,"recherche":"Paris"}).to_string();
    assert_eq!(post(&t.app, base, c, body.clone()).await.status, 200);
    let rows = audit().await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["filters"]["search"], true);
    assert!(!rows[0].to_string().contains("Paris"));
    t.deny_calendar("calendar.view.team").await;
    t.deny_calendar("calendar.view.all").await;
    assert_eq!(post(&t.app, base, c, body).await.status, 403);
    assert_eq!(audit().await.len(), 1);
}

async fn binary(app: &Router, uri: &str, cookie: &str) -> (u16, axum::http::HeaderMap, Vec<u8>) {
    use tower::ServiceExt;
    let req = axum::http::Request::get(uri)
        .header("host", "localhost:3000")
        .header(header::COOKIE, cookie)
        .body(axum::body::Body::empty())
        .unwrap();
    let (head, body) = app.clone().oneshot(req).await.unwrap().into_parts();
    assert_eq!(head.headers[header::CACHE_CONTROL], "no-store");
    (head.status.as_u16(), head.headers, axum::body::to_bytes(body, 8 * 1024 * 1024).await.unwrap().to_vec())
}
fn workbook_entry(data: &[u8], name: &str) -> String {
    use std::io::{Cursor, Read};
    let mut file = zip::ZipArchive::new(Cursor::new(data)).unwrap();
    let mut text = String::new();
    file.by_name(name).unwrap().read_to_string(&mut text).unwrap();
    text
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn spreadsheet_sauge_half_day_template_and_formula_safety() {
    let t = LeaveCase::new().await;
    let template = "/admin/import-utilisateurs/modele";
    assert_eq!(binary(&t.app, template, &t.cookie).await.0, 403);
    t.fund().await;
    sqlx::query(
        r#"UPDATE "LeaveRequest" SET "startPart"='MORNING',"endPart"='MORNING',"chargedQuantity"=0.5 WHERE id=$1"#,
    )
    .bind(&t.owner)
    .execute(&t.db)
    .await
    .unwrap();
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
    assert_eq!(t.act(true, "approve", 2).await.status, 200);
    sqlx::query(r##"UPDATE "User" SET "firstName"='=1+1',"avatarColor"='#ab0515' WHERE id=$1"##)
        .bind(&t.owner)
        .execute(&t.db)
        .await
        .unwrap();
    let base = "/api/v1/exports/calendrier-sauge";
    assert_eq!(binary(&t.app, &format!("{base}?annee=2200"), &t.cookie).await.0, 400);
    let (status, h, data) = binary(&t.app, &format!("{base}?annee=2031"), &t.cookie).await;
    assert_eq!(status, 200);
    assert!(h[header::CONTENT_DISPOSITION].to_str().unwrap().contains("conges-service-sauge-2031.xlsx"));
    let strings = workbook_entry(&data, "xl/sharedStrings.xml");
    assert!(strings.contains("=1+1") && strings.contains("Service SAUGE") && !strings.contains("Congés payés"));
    let cells = workbook_entry(&data, "xl/worksheets/sheet1.xml");
    assert!(!cells.contains("<f>"));
    assert!(cells.contains("xSplit=\"1\"") && cells.contains("r=\"V6\"") && !cells.contains("r=\"W6\""));
    assert_eq!(cells.matches("<mergeCell ").count(), 366);
    assert!(workbook_entry(&data, "xl/styles.xml").contains("FFAB0515"));
    t.promote().await;
    let (status, _, data) = binary(&t.app, template, &t.manager_cookie).await;
    assert_eq!(status, 200);
    let book = workbook_entry(&data, "xl/workbook.xml");
    assert!(book.contains("Utilisateurs") && book.contains("Aide"));
    let strings = workbook_entry(&data, "xl/sharedStrings.xml");
    for s in ["Email", "Prénom", "Nom", "Équipe", "Manager", "Rôle"] {
        assert!(strings.contains(s))
    }
    sqlx::query(r#"INSERT INTO "UserPermissionOverride"(id,"userId",permission,effect,"updatedAt") VALUES($1,$1,'role.manage','DENY',now())"#).bind(&t.manager).execute(&t.db).await.unwrap();
    assert_eq!(binary(&t.app, template, &t.manager_cookie).await.0, 403);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn visual_render_pdf_png_and_stale_preview() {
    use tower::ServiceExt;
    let t = LeaveCase::new().await;
    t.fund().await;
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
    let submit = |form: String| {
        let req = axum::http::Request::post("/calendrier/export")
            .header("host", "localhost:3000")
            .header(header::ORIGIN, "http://localhost:3000")
            .header(header::COOKIE, &t.cookie)
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(axum::body::Body::from(form))
            .unwrap();
        t.app.clone().oneshot(req)
    };
    let mut last = String::new();
    for (format, mime, layout) in [("png", "image/png", "month"), ("pdf", "application/pdf", "detailed")] {
        let q = format!("debut=2031-02-01&fin=2031-02-28&format={format}&layout={layout}");
        let page = get(&t.app, &format!("/calendrier/export?{q}"), &t.cookie).await;
        assert_eq!(page.status, 200);
        let v = hidden(&page, "version");
        last = format!("{q}&version={v}");
        let (status, h, data) = binary(&t.app, &format!("/calendrier/apercu?{last}&page=1"), &t.cookie).await;
        assert_eq!(status, 200);
        assert_eq!(h[header::CONTENT_TYPE], "image/png");
        let pic = resvg::tiny_skia::Pixmap::decode_png(&data).unwrap();
        assert!(pic.width() >= 800 && pic.height() >= 200);
        assert!(pic.pixels().iter().any(|px| px.red() == 255 && px.green() == 213 && px.blue() == 117));
        assert!(pic.pixels().iter().any(|px| px.red() == 63 && px.green() == 143 && px.blue() == 95));
        let r = submit(last.clone()).await.unwrap();
        assert_eq!(r.status(), 200);
        assert_eq!(r.headers()[header::CONTENT_TYPE], mime);
        let file = axum::body::to_bytes(r.into_body(), 8 * 1024 * 1024).await.unwrap();
        if format == "pdf" {
            assert!(file.starts_with(b"%PDF-") && file.windows(5).any(|s| s == b"%%EOF"));
            assert!(file.windows(15).filter(|s| *s == b"/Subtype /Image").count() >= 2);
        } else {
            let rendered = resvg::tiny_skia::Pixmap::decode_png(&file).unwrap();
            assert_eq!(rendered.width(), pic.width());
        }
    }
    sqlx::query(r#"UPDATE "User" SET "displayName"='Léa Dumas' WHERE id=$1"#)
        .bind(&t.owner)
        .execute(&t.db)
        .await
        .unwrap();
    assert_eq!(submit(last).await.unwrap().status(), 409);
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            r#"SELECT count(*) FROM "AuditEvent" WHERE "organizationId"=$1 AND action='export.calendar_visual'"#
        )
        .bind(&t.org)
        .fetch_one(&t.db)
        .await
        .unwrap(),
        2
    );
}

#[path = "http/oidc.rs"]
mod oidc;

#[path = "http/public.rs"]
mod public;

#[path = "http/teams.rs"]
mod teams;

#[path = "http/workbooks.rs"]
mod workbooks;

#[path = "http/banner.rs"]
mod banner;

#[path = "http/finance.rs"]
mod finance;

#[path = "http/permissions.rs"]
mod permissions;
#[path = "http/users.rs"]
mod users;

#[path = "http/commands.rs"]
mod commands;
#[tokio::test]
#[ignore = "PostgreSQL jetable"]
async fn navigation_scopes_preferences_and_disabled_history() {
    let t = LeaveCase::new().await;
    let path = "/profil/navigation";
    let p = get(&t.app, path, &t.cookie).await;
    assert_eq!(p.status, 200);
    let menu = p.body.split("aria-label=\"Rubriques\"").nth(1).unwrap().split("</nav>").next().unwrap();
    assert!(menu.contains("/mes-conges") && !menu.contains("/admin"));
    let c = format!(
        "{}; tempo:pref:nav:ordre=calendrier,accueil; tempo:pref:nav:masques=relais; tempo:pref:nav:liens=Non%7C%2F%2Fbad.example%3B%3BOui%7C%2Fprofil",
        t.cookie
    );
    let home = get(&t.app, "/accueil", &c).await;
    assert_eq!(home.status, 200);
    let menu = home.body.split("aria-label=\"Rubriques\"").nth(1).unwrap().split("</nav>").next().unwrap();
    assert!(menu.find("/calendrier").unwrap() < menu.find("/accueil").unwrap());
    assert!(!menu.contains("Mes relais") && !menu.contains("bad.example") && menu.contains("Oui"));
    let mut fields = "action=save&visible=accueil&visible=calendrier&collapsed=on&label0=Profil".to_string();
    for (i, key) in [
        "calendrier",
        "accueil",
        "mes-conges",
        "relais",
        "planning-equipe",
        "releve",
        "pointage",
        "messagerie",
        "pilotage",
        "equipe-maintenant",
        "validations",
        "mes-equipes",
        "absence-equipe",
        "admin",
        "audit",
    ]
    .into_iter()
    .enumerate()
    {
        fields.push_str(&format!("&{key}={}", i + 1));
    }
    let r = post(&t.app, path, &c, format!("{fields}&url0=%2F%2Fbad.example")).await;
    assert_eq!(r.status, 422);
    let r = post(&t.app, path, &c, format!("{fields}&url0=%2Fprofil")).await;
    assert_eq!(r.status, 303);
    assert_eq!(r.headers.get_all(header::SET_COOKIE).iter().count(), 4);
    t.promote().await;
    assert_eq!(
        post(&t.app, "/admin/fonctionnalites", &t.manager_cookie, "expectedVersion=0&messaging=false".into())
            .await
            .status,
        303
    );
    let r = get(&t.app, "/profil", &t.cookie).await;
    assert!(r.body.contains("Conversations enregistrées"));
    let folded = format!("{}; tempo:pref:sidebar=collapsed", t.cookie);
    let account = get(&t.app, "/profil", &folded).await;
    assert!(account.body.contains(r#"data-collapsed="true""#));
    let sidebar = account.body.split(r#"aria-label="Rubriques""#).nth(1).unwrap().split("</nav>").next().unwrap();
    assert!(sidebar.contains(r#"aria-label="Historiques conservés""#));
    assert!(sidebar.contains(r#"aria-label="Conversations enregistrées""#));
    assert!(!sidebar.contains(r#"title="Messagerie""#));
    assert!(!r.body.contains("href=\"/messagerie\">Messagerie"));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable"]
async fn wizard_resumes_draft_without_side_effects_and_rejects_stale_assistance() {
    let t = LeaveCase::new().await;
    t.fund().await;
    let payload = format!("leaveTypeId={}&startDate=2031-02-13&endDate=2031-02-13&startPart=FULL&endPart=FULL", t.org);
    let assist = "/api/v1/leave-assistance";
    let c = &t.cookie;
    let send = |command: &str| post(&t.app, assist, c, format!("{payload}&command={command}"));
    let preview = send("preview").await;
    assert_eq!(preview.status, 200);
    assert_eq!(preview.json()["duration"]["chargedDays"], 1.);
    assert_eq!(send("backups").await.status, 200);
    assert_eq!(send("alternatives").await.status, 200);
    assert_eq!(send("submit").await.status, 400);
    let saved = post(&t.app, "/poser", c, format!("{payload}&command=save")).await;
    assert_eq!(saved.status, 200);
    let id = saved.body.split_once("/poser?reprise=").unwrap().1.split('"').next().unwrap();
    let path = format!("/poser?reprise={id}");
    let resume = get(&t.app, &path, c).await;
    assert!(resume.body.contains("Reprendre la demande") && resume.body.contains("value=\"2031-02-13\""));
    assert_eq!(get(&t.app, &path, &t.manager_cookie).await.status, 403);
    let edited = format!("{payload}&exclude={id}&version=1&command=preview");
    assert_eq!(post(&t.app, assist, c, edited.clone()).await.status, 200);
    let update = format!("{payload}&version=1&command=save").replace("endDate=2031-02-13", "endDate=2031-02-14");
    let result = post(&t.app, &format!("/demandes/{id}/modifier"), c, update).await;
    assert!(result.body.contains(&path));
    assert_eq!(post(&t.app, assist, c, edited).await.status, 409);
    let state=sqlx::query_as::<_,(String,i32,String,f64,bool)>(r#"SELECT status::text,version,"endDate","chargedQuantity"::float8,"submittedAt" IS NULL FROM "LeaveRequest" WHERE id=$1"#).bind(id).fetch_one(&t.db).await.unwrap();
    assert_eq!(state, ("DRAFT".into(), 2, "2031-02-14".into(), 2., true));
    assert_eq!(t.balance().await, (4., 0., 0.));
}

/// Laisser Axum répondre à OPTIONS vérifie les verbes réellement montés,
/// y compris les routes paramétrées. Aucune connexion à une base ou au réseau.
#[tokio::test]
async fn unauthenticated_images_return_empty_responses_without_changing_json_errors() {
    use axum::{
        body::{Body, to_bytes},
        http::Request,
    };
    use tower::ServiceExt;
    let c = config("postgres://127.0.0.1/tempo_rust_test", "10");
    c.pool.close().await;
    let app = router(c);
    for path in ["/avatars/example-123", "/team-avatars/example-123"] {
        for accept in ["image/*", "text/html", "*/*"] {
            let req = Request::builder()
                .uri(path)
                .header(header::HOST, "localhost:3000")
                .header(header::ACCEPT, accept)
                .body(Body::empty())
                .unwrap();
            let response = app.clone().oneshot(req).await.unwrap();
            assert_eq!(response.status(), 401, "{path} {accept}");
            assert!(!response.headers().contains_key(header::CONTENT_TYPE));
            assert!(to_bytes(response.into_body(), 0).await.unwrap().is_empty());
        }
    }
    let me = get(&app, "/api/v1/me", "").await;
    assert_eq!(me.status, 401);
    assert_eq!(me.headers[header::CONTENT_TYPE], "application/problem+json; charset=utf-8");
}

#[tokio::test]
async fn historical_routes_and_methods() {
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;
    let c = config("postgres://127.0.0.1/tempo_rust_test", "1000");
    c.pool.close().await;
    let app = router(c);
    for (list, count) in [(include_str!("fixtures/pages.txt"), 84), (include_str!("fixtures/routes.txt"), 39)] {
        assert_eq!(list.lines().count(), count);
        for line in list.lines() {
            let mut fields = line.split_whitespace();
            let path = fields.next().unwrap();
            let request = Request::builder().method("OPTIONS").uri(path).body(Body::empty()).unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status(), 405, "{path}");
            let allowed = response.headers()[header::ALLOW].to_str().unwrap();
            for method in fields {
                assert!(allowed.split(',').any(|m| m.trim() == method), "{path} · {method} absent de {allowed}");
            }
        }
    }
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn browser_navigation_does_not_change_permissions_or_api_responses() {
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;
    let t = LeaveCase::new().await;
    let visit = |path: &str, cookie: &str| {
        let req = Request::builder()
            .uri(path)
            .header(header::COOKIE, cookie)
            .header(header::ACCEPT, "text/html,application/xhtml+xml")
            .body(Body::empty())
            .unwrap();
        t.app.clone().oneshot(req)
    };
    for (path, target) in [
        ("/admin/utilisateurs", "/accueil"),
        ("/admin/modules", "/accueil"),
        ("/demandes/one-click", "/accueil"),
        ("/demandes?filtre=attente&annee=2026", "/mes-conges?filtre=attente&amp;annee=2026"),
        ("/equipe", "/calendrier?affichage=compact&amp;periode=semaine"),
        ("/rapprochement-excel", "/admin/rapprochement-excel"),
    ] {
        let response = visit(path, &t.cookie).await.unwrap();
        assert_eq!(response.status(), 200, "{path}");
        assert!(!response.headers().contains_key(header::LOCATION));
        assert_eq!(response.headers()[header::CACHE_CONTROL], "private, no-store");
        let body = axum::body::to_bytes(response.into_body(), 1024).await.unwrap();
        let html = std::str::from_utf8(&body).unwrap();
        assert!(html.contains(&format!(r#"http-equiv="refresh" content="0;url={target}""#)), "{path}");
        assert!(html.contains(&format!(r#"href="{target}""#)));
    }
    for path in ["/admin/droits", "/admin/modules", "/equipe", "/demandes", "/rapprochement-excel"] {
        let anonymous = visit(path, "").await.unwrap();
        assert_eq!(anonymous.status(), 307);
        assert_eq!(anonymous.headers()[header::LOCATION], "/login");
    }
    let connected = visit("/login", &t.cookie).await.unwrap();
    assert_eq!(connected.status(), 307);
    assert_eq!(connected.headers()[header::LOCATION], "/accueil");
    assert_eq!(visit("/api/v1/me", "").await.unwrap().status(), 401);
    assert_eq!(get(&t.app, "/admin/utilisateurs", &t.cookie).await.status, 403);
    let response = post(&t.app, "/profil/navigation", &t.cookie, "action=fold&sidebar=collapsed".into()).await;
    assert_eq!(response.status, 200);
    assert_eq!(response.headers.get_all(header::SET_COOKIE).iter().count(), 1);
    let folded = format!("{}; {}", t.cookie, response.cookie());
    let home = get(&t.app, "/accueil", &folded).await;
    assert!(home.body.contains("data-collapsed=\"true\""));
    assert!(
        home.body.contains("id=\"account-panel\"") && home.body.contains(r#"id="fullscreen" aria-pressed="false""#)
    );
    assert_eq!(post(&t.app, "/profil/navigation", &t.cookie, "action=fold&sidebar=other".into()).await.status, 422);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn shared_calendar_settings_and_palette_persist_for_the_signed_in_user() {
    let t = LeaveCase::new().await;
    let r = get(&t.app, "/profil", &t.cookie).await;
    assert!(r.body.contains("id=\"profil-calendrier\"") && r.body.contains("id=\"profil-securite\""));
    assert_eq!(r.body.matches("class=\"swatch\" data-theme=").count(), 35);
    assert_eq!(r.body.matches("class=\"swatch\" data-font=").count(), 8);
    let r = post(&t.app, "/profil/apparence", &t.cookie, "theme=ocean&police=mono".into()).await;
    assert_eq!(r.status, 303);
    assert_eq!(r.headers.get_all(header::SET_COOKIE).iter().count(), 2);
    let r = post(
        &t.app,
        "/calendrier",
        &t.cookie,
        format!("retour=profil&affichage=compact&periode=semaine&equipe={}", t.org),
    )
    .await;
    assert_eq!(r.status, 303);
    assert_eq!(r.headers[header::LOCATION], "/profil#profil-calendrier");
    let r = get(&t.app, "/profil", &t.cookie).await;
    assert!(r.body.contains("value=\"compact\" selected") && r.body.contains("value=\"semaine\" selected"));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn streamed_fallbacks_never_expose_the_restricted_resource() {
    use axum::{
        body::{Body, to_bytes},
        http::Request,
    };
    use tower::ServiceExt;
    let t = LeaveCase::new().await;
    let path = "/mes-conges/ajustements";
    let form = format!(
        "leaveTypeId={}&quantity=-12&reason=MotifConfidentiel&clientRequestId={}&effectiveDate={}",
        t.org,
        uuid::Uuid::new_v4(),
        chrono::Utc::now().with_timezone(&chrono_tz::Europe::Paris).date_naive()
    );
    assert_eq!(post(&t.app, path, &t.cookie, form).await.status, 303);
    let request: String = sqlx::query_scalar(r#"SELECT id FROM "BalanceAdjustmentRequest" WHERE "organizationId"=$1"#)
        .bind(&t.org)
        .fetch_one(&t.db)
        .await
        .unwrap();
    let detail = format!("/validations/ajustements/{request}");
    let review = get(&t.app, &detail, &t.manager_cookie).await;
    assert!(review.body.contains("sous zéro") && review.body.contains("MotifConfidentiel"));
    let visit = |path: &str, cookie: &str| {
        let req = Request::builder()
            .uri(path)
            .header(header::COOKIE, cookie)
            .header(header::ACCEPT, "text/html,application/xhtml+xml")
            .body(Body::empty())
            .unwrap();
        t.app.clone().oneshot(req)
    };
    let (visitor, cookie) = t.other_manager().await;
    for role in ["AUDITOR", "ADMIN"] {
        sqlx::query(r#"UPDATE "User" SET role=$1::"Role" WHERE id=$2"#)
            .bind(role)
            .bind(&visitor)
            .execute(&t.db)
            .await
            .unwrap();
        let paths = if role == "AUDITOR" {
            vec![path.to_owned(), detail.clone(), format!("/admin/equipes/{}/avatar", t.org)]
        } else {
            vec![detail.clone()]
        };
        for dest in paths {
            let reply = visit(&dest, &cookie).await.unwrap();
            assert_eq!(reply.status(), 200, "{dest}");
            let bytes = to_bytes(reply.into_body(), 1024 * 1024).await.unwrap();
            let text = std::str::from_utf8(&bytes).unwrap();
            assert!(
                text.contains("Page introuvable")
                    && !text.contains("MotifConfidentiel")
                    && !text.contains("clientRequestId"),
                "{dest}"
            );
            assert!(matches!(get(&t.app, &dest, &cookie).await.status, 403 | 404), "{dest}");
        }
        if role == "AUDITOR" {
            for suffix in ["configuration", "organisation", "rotations"] {
                let dest = format!("/admin/equipes/{}/{suffix}", t.org);
                let reply = visit(&dest, &cookie).await.unwrap();
                assert_eq!(reply.status(), 200, "{suffix}");
                let bytes = to_bytes(reply.into_body(), 1024 * 1024).await.unwrap();
                let text = std::str::from_utf8(&bytes).unwrap();
                assert!(text.contains("Seul un responsable autorisé") && !text.contains("clientRequestId"), "{suffix}");
                assert_eq!(get(&t.app, &dest, &cookie).await.status, 403);
            }
        }
        assert_eq!(post(&t.app, &detail, &cookie, "version=1&decision=approve".into()).await.status, 403);
    }
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn simulation_may_2027_counts_holiday_and_requires_year() {
    let t = LeaveCase::new().await;

    let url = format!("/api/v1/coverage/simulation?leaveTypeId={}&startDate=2027-05-17&endDate=2027-05-21", t.org);
    let missing = get(&t.app, &url, &t.cookie).await;
    assert_eq!(missing.status, 409);
    assert_eq!(missing.json()["code"], "holiday_year_missing");

    sqlx::query(r#"INSERT INTO "Holiday"(id,"holidayCalendarId",date,name) VALUES($1,$2,'2027-01-01','Jour de test')"#)
        .bind(id())
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();

    // Comme dans la référence, une seule date connue suffit pour accepter l’année.
    let only_january = get(&t.app, &url, &t.cookie).await;
    assert_eq!(only_january.status, 200);
    assert_eq!(only_january.json()["duration"]["chargedDays"].as_f64(), Some(5.));

    use tempo::holidays::{Years, catalogue};
    let year = Years { start_year: 2027, end_year: 2027 };
    let holidays = catalogue(year, "metropole").unwrap();
    assert_eq!(holidays.len(), 11);
    for holiday in holidays {
        let date = holiday.date.to_string();
        if date != "2027-01-01" {
            sqlx::query(r#"INSERT INTO "Holiday"(id,"holidayCalendarId",date,name) VALUES($1,$2,$3,$4)"#)
                .bind(id())
                .bind(&t.org)
                .bind(date)
                .bind(holiday.name)
                .execute(&t.db)
                .await
                .unwrap();
        }
    }

    let with_holiday = get(&t.app, &url, &t.cookie).await;
    assert_eq!(with_holiday.status, 200);
    assert_eq!(with_holiday.json()["duration"]["calendarDays"].as_i64(), Some(5));
    assert_eq!(with_holiday.json()["duration"]["chargedDays"].as_f64(), Some(4.));
    assert_eq!(with_holiday.json()["duration"]["holidaysSkipped"], serde_json::json!(["2027-05-17"]));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn cross_year_afternoon_to_morning_uses_two_distinct_accounts() {
    let t = LeaveCase::new().await;
    let endpoint = "/api/v1/leave-requests";

    sqlx::query(r#"INSERT INTO "Holiday"(id,"holidayCalendarId",date,name) VALUES($1,$2,'2030-01-01','Jour de test')"#)
        .bind(id())
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    let body = serde_json::json!({
        "leaveTypeId": t.org,
        "startDate": "2030-12-31",
        "endDate": "2031-01-02",
        "startPart": "AFTERNOON",
        "endPart": "MORNING"
    });

    let created = post(&t.app, endpoint, &t.cookie, body.to_string()).await;
    assert_eq!(created.status, 201);
    let request = created.json();
    let request_id = request["id"].as_str().unwrap().to_owned();
    assert_eq!(request["status"], "DRAFT");
    assert_eq!(request["version"], 1);
    let account_2030 = id();
    sqlx::query(
        r#"INSERT INTO "LeaveBalanceAccount"(id,"userId","leaveTypeId","periodStart","periodEnd") VALUES($1,$2,$3,'2030-01-01','2030-12-31')"#,
    )
    .bind(&account_2030)
    .bind(&t.owner)
    .bind(&t.org)
    .execute(&t.db)
    .await
    .unwrap();
    sqlx::query(
        r#"INSERT INTO "LeaveBalanceTransaction"(id,"accountId",type,quantity,"effectiveDate") VALUES($1,$2,'ALLOCATION',4,'2030-01-01'),($3,$4,'ALLOCATION',4,'2031-01-01')"#,
    )
    .bind(id())
    .bind(&account_2030)
    .bind(id())
    .bind(&t.account)
    .execute(&t.db)
    .await
    .unwrap();

    let actions = format!("/api/v1/leave-requests/{request_id}/actions");
    let act = |action: &str, version: i32, manager: bool| {
        let cookie = if manager { &t.manager_cookie } else { &t.cookie };
        post(
            &t.app,
            &actions,
            cookie,
            serde_json::json!({"action":action,"version":version,"comment":"Contrôle"}).to_string(),
        )
    };

    // Le 31 décembre après-midi et le 2 janvier au matin sont débités sur deux exercices.
    let balances = |total, consumed, restored| {
        ["2030-01-01", "2031-01-01"].map(|date| (date.to_owned(), total, consumed, restored))
    };
    let submitted = act("submit", 1, false).await;
    assert_eq!(submitted.status, 200);
    assert_eq!(submitted.json()["status"], "PENDING");
    assert_eq!(submitted.json()["version"], 2);

    assert_eq!(ledger(&t, &account_2030).await, balances(3.5, 0., 0.));
    let approved = act("approve", 2, true).await;
    assert_eq!(approved.status, 200);
    assert_eq!(approved.json()["status"], "APPROVED");
    assert_eq!(approved.json()["version"], 3);

    async fn ledger(t: &LeaveCase, earlier: &str) -> Vec<(String, f64, f64, f64)> {
        sqlx::query_as(
            r#"SELECT a."periodStart",sum(b.quantity)::float8,
            coalesce(sum(b.quantity) FILTER (WHERE b.type='CONSUMPTION'),0)::float8,
            coalesce(sum(b.quantity) FILTER (WHERE b.type='RESTITUTION'),0)::float8
            FROM "LeaveBalanceAccount" a JOIN "LeaveBalanceTransaction" b ON b."accountId"=a.id
            WHERE a.id IN ($1,$2) GROUP BY a."periodStart" ORDER BY a."periodStart""#,
        )
        .bind(earlier)
        .bind(&t.account)
        .fetch_all(&t.db)
        .await
        .unwrap()
    }
    async fn calendar(t: &LeaveCase, present: bool) {
        for (day, n) in [("2030-12-31", 1), ("2031-01-02", 2)] {
            let path =
                format!("/calendrier?mois={}&jour={day}&equipe={}&affichage=liste&periode=mois", &day[..7], t.org);
            let r = get(&t.app, &path, &t.manager_cookie).await;
            assert_eq!(r.status, 200);
            assert!(r.body.contains(r#"id="calendrier-surface""#));
            // La liste civile inclut le 1er janvier férié, sans le débiter.
            assert_eq!(r.body.matches(r#"<div class="absence""#).count(), if present { n } else { 0 }, "{day}");
        }
    }

    assert_eq!(ledger(&t, &account_2030).await, balances(3.5, -0.5, 0.));
    calendar(&t, true).await;

    let csv = get(&t.app, "/api/v1/exports/demandes?format=interop-v1&du=2030-12-31&au=2031-01-02", &t.cookie).await;
    assert_eq!(csv.status, 200);
    assert!(csv.body.contains(";2030-12-31;AFTERNOON;2031-01-02;MORNING;1;APPROVED;"));

    let pending = act("request-cancellation", 3, false).await;
    assert_eq!(pending.status, 200);
    assert_eq!(pending.json()["status"], "CANCELLATION_PENDING");
    assert_eq!(ledger(&t, &account_2030).await, balances(3.5, -0.5, 0.));
    let cancelled = act("approve-cancellation", 4, true).await;
    assert_eq!(cancelled.status, 200);
    assert_eq!(cancelled.json()["status"], "CANCELLED");
    assert_eq!(ledger(&t, &account_2030).await, balances(4., -0.5, 0.5));
    calendar(&t, false).await;

    let audit: Vec<(String, String)> = sqlx::query_as(
        r#"SELECT action,"actorId" FROM "AuditEvent" WHERE "organizationId"=$1 AND "subjectId"=$2
           AND action IN ('leave_request.submit','leave_request.approve','leave_request.request_cancellation',
                          'leave_request.cancellation_approve') ORDER BY action"#,
    )
    .bind(&t.org)
    .bind(&request_id)
    .fetch_all(&t.db)
    .await
    .unwrap();
    assert_eq!(
        audit,
        [
            ("leave_request.approve".into(), t.manager.clone()),
            ("leave_request.cancellation_approve".into(), t.manager),
            ("leave_request.request_cancellation".into(), t.owner.clone()),
            ("leave_request.submit".into(), t.owner),
        ]
    );
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn calendar_today_follows_the_local_midnight_in_paris() {
    let t = LeaveCase::new().await;
    for (time, label) in [
        ("2027-05-16T21:59:59Z", "16 mai 2027"),
        ("2027-05-16T22:00:00Z", "17 mai 2027"),
        ("2026-12-27T16:00:00Z", "27 décembre 2026"),
    ] {
        let now = time.parse::<chrono::DateTime<chrono::Utc>>().unwrap();
        let app = t.app.clone().layer(axum::Extension(now));
        let list = get(&app, "/calendrier?affichage=liste&periode=mois", &t.manager_cookie).await;
        assert_eq!(list.status, 200);
        let marker = r#"id="liste-aujourdhui""#;
        assert_eq!(list.body.matches(marker).count(), 1);
        let today = list.body.split_once(marker).unwrap().1.split_once("</article>").unwrap().0;
        assert!(today.contains(label), "{time}");
    }
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn calendar_scroll_control_is_reserved_for_long_views_containing_today() {
    let t = LeaveCase::new().await;
    let now = "2026-12-27T16:00:00Z".parse::<chrono::DateTime<chrono::Utc>>().unwrap();
    let app = t.app.clone().layer(axum::Extension(now));
    for (view, period, month, has_control) in [
        ("planning", "semaine", "2026-12", false),
        ("planning", "mois", "2026-12", true),
        ("planning", "mois", "2026-10", false),
        ("compact", "semaine", "2026-12", false),
        ("compact", "mois", "2026-12", false),
        ("compact", "trimestre", "2026-12", true),
    ] {
        let path = format!("/calendrier?affichage={view}&periode={period}&mois={month}");
        let grid = get(&app, &path, &t.manager_cookie).await;
        assert_eq!(grid.status, 200, "{path}");
        assert_eq!(grid.body.contains(r#"id="grid-today""#), has_control, "{path}");
        if period == "semaine" {
            assert_eq!(grid.body.matches(" — ouvrir le détail du jour").count(), 7, "{path}");
            assert!(grid.body.contains(r#"aria-current="date" aria-label="dimanche 27 décembre 2026"#), "{path}");
        }
        if view == "compact" {
            assert!(grid.body.contains("frise compacte"), "{path}");
            assert!(!grid.body.contains("Couverture minimale :"), "{path}");
        }
    }
}

const PERIOD_ADMIN: &str = "/admin/periode-conges";
async fn set_first_day(t: &LeaveCase, month: u8) -> Reply {
    post(
        &t.app,
        PERIOD_ADMIN,
        &t.manager_cookie,
        format!("startDay=1&startMonth={month}&inactivityProjectionMonths=6&confirmPeriodChange=on"),
    )
    .await
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn april_period_locked_by_closeout_even_without_accounts() {
    let t = LeaveCase::with_history(false).await;
    t.promote().await;
    assert_eq!(set_first_day(&t, 4).await.status, 303);
    sqlx::query(r#"INSERT INTO "CloseoutRun"(id,"organizationId",year,status,"completedAt") VALUES($1,$2,2025,'COMPLETED',now())"#)
        .bind(id()).bind(&t.org).execute(&t.db).await.unwrap();
    let r = set_first_day(&t, 5).await;
    assert_eq!(r.status, 409);
    assert_eq!(r.json()["code"], "period_has_history");
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn april_period_split_keeps_civil_history_and_reverses_both_halves() {
    use chrono::Datelike;
    let t = LeaveCase::with_history(false).await;
    assert_eq!(set_first_day(&t, 4).await.status, 403);
    t.promote().await;
    assert_eq!(set_first_day(&t, 4).await.status, 303);
    sqlx::query(r#"INSERT INTO "Holiday"(id,"holidayCalendarId",date,name) VALUES($1,$2,'2027-01-01','Jour de test')"#)
        .bind(id())
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    let today = chrono::Utc::now().with_timezone(&chrono_tz::Europe::Paris);
    let current = today.year() - i32::from(today.month() < 4);
    // L’export des soldes porte toujours sur l’exercice courant.
    for year in std::collections::BTreeSet::from([2026, 2027, current]) {
        let account = id();
        let start = format!("{year}-04-01");
        sqlx::query(r#"INSERT INTO "LeaveBalanceAccount"(id,"userId","leaveTypeId","periodStart","periodEnd") VALUES($1,$2,$3,$4,$5)"#)
            .bind(&account).bind(&t.owner).bind(&t.org).bind(&start).bind(format!("{}-03-31",year+1)).execute(&t.db).await.unwrap();
        sqlx::query(r#"INSERT INTO "LeaveBalanceTransaction"(id,"accountId",type,quantity,"effectiveDate") VALUES($1,$1,'ALLOCATION',4,$2)"#)
            .bind(account).bind(start).execute(&t.db).await.unwrap();
    }
    let refused = set_first_day(&t, 5).await;
    assert_eq!(refused.status, 409);
    assert_eq!(refused.json()["code"], "period_has_history");
    let created = post(
        &t.app,
        "/api/v1/leave-requests",
        &t.cookie,
        serde_json::json!({
            "leaveTypeId": t.org, "startDate":"2027-03-31","startPart":"AFTERNOON",
            "endDate":"2027-04-01","endPart":"MORNING"
        })
        .to_string(),
    )
    .await;
    assert_eq!(created.status, 201);
    let request = created.json()["id"].as_str().unwrap().to_owned();
    let url = format!("/api/v1/leave-requests/{request}/actions");
    async fn verify_accounts(t: &LeaveCase, expected: (f64, f64, f64, f64, f64)) {
        let rows: Vec<(String, f64, f64, f64, f64, f64)> = sqlx::query_as(
            r#"SELECT a."periodStart",
        coalesce(sum(b.quantity) FILTER (WHERE b.type='RESERVATION'),0)::float8,
        coalesce(sum(b.quantity) FILTER (WHERE b.type='RESERVATION_RELEASE'),0)::float8,
        coalesce(sum(b.quantity) FILTER (WHERE b.type='CONSUMPTION'),0)::float8,
        coalesce(sum(b.quantity) FILTER (WHERE b.type='RESTITUTION'),0)::float8, sum(b.quantity)::float8
        FROM "LeaveBalanceAccount" a JOIN "LeaveBalanceTransaction" b ON b."accountId"=a.id
        WHERE a."userId"=$1 AND a."periodStart" IN ('2026-04-01','2027-04-01') GROUP BY 1 ORDER BY 1"#,
        )
        .bind(&t.owner)
        .fetch_all(&t.db)
        .await
        .unwrap();
        let (r, l, c, s, total) = expected;
        assert_eq!(rows, ["2026-04-01", "2027-04-01"].map(|d| (d.to_owned(), r, l, c, s, total)));
    }
    for (action, version, manager, status, expected) in [
        ("submit", 1, false, "PENDING", (-0.5, 0., 0., 0., 3.5)),
        ("approve", 2, true, "APPROVED", (-0.5, 0.5, -0.5, 0., 3.5)),
        ("request-cancellation", 3, false, "CANCELLATION_PENDING", (-0.5, 0.5, -0.5, 0., 3.5)),
        ("approve-cancellation", 4, true, "CANCELLED", (-0.5, 0.5, -0.5, 0.5, 4.)),
    ] {
        let r = post(
            &t.app,
            &url,
            if manager { &t.manager_cookie } else { &t.cookie },
            serde_json::json!({"action":action,"version":version,"comment":"Contrôle"}).to_string(),
        )
        .await;
        assert_eq!(r.status, 200, "{action}");
        assert_eq!(r.json()["status"], status);
        verify_accounts(&t, expected).await;
        if status == "APPROVED" {
            let civil = get(&t.app, "/mes-conges?annee=2027", &t.cookie).await;
            assert_eq!(civil.status, 200);
            assert_eq!(civil.body.matches(&format!(r#"href="/demandes/{request}""#)).count(), 1);
            assert!(civil.body.contains("Congés payés · 1 jour"));
            assert!(civil.body.contains(r#"id="personal-download""#));
            assert!(civil.body.contains("tout ou partie de cette période"));
            let inverted = get(&t.app, "/api/v1/exports/demandes?du=2027-04-02&au=2027-04-01", &t.cookie).await;
            assert_eq!(inverted.status, 400);
            let overlap = get(&t.app, "/api/v1/exports/demandes?du=2027-04-01&au=2027-04-01", &t.cookie).await;
            assert_eq!(overlap.status, 200);
            assert!(overlap.body.contains("2027-03-31;2027-04-01"));
            let export = get(&t.app, "/api/v1/exports/soldes", &t.manager_cookie).await;
            assert_eq!(export.status, 200);
            assert!(export.body.contains(&format!(";{current};{current}-04-01;{}-03-31;", current + 1)));
            let csv =
                get(&t.app, "/api/v1/exports/demandes?format=interop-v1&du=2027-03-31&au=2027-04-01", &t.cookie).await;
            assert_eq!(csv.status, 200);
            assert!(csv.body.contains(";2027-03-31;AFTERNOON;2027-04-01;MORNING;1;APPROVED;"));
        }
    }
    let count:i64=sqlx::query_scalar(r#"SELECT count(*) FROM "AuditEvent" WHERE "organizationId"=$1 AND "subjectId"=$2 AND action IN ('leave_request.submit','leave_request.approve','leave_request.request_cancellation','leave_request.cancellation_approve')"#)
        .bind(&t.org).bind(&request).fetch_one(&t.db).await.unwrap();
    assert_eq!(count, 4);
}
