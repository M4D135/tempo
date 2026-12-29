use super::*;
const PATH: &str = "/admin/utilisateurs";
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn accounts_are_scoped_and_changes_are_atomic() {
    let t = LeaveCase::new().await;
    let other = LeaveCase::new().await;
    let c = &t.manager_cookie;
    let save = |s: String| post(&t.app, PATH, c, s);
    assert_eq!(get(&t.app, PATH, c).await.status, 403);
    t.promote().await;
    let (manager, _) = t.other_manager().await;
    assert_eq!(get(&t.app, PATH, c).await.status, 200);
    assert_eq!(get(&t.app, &format!("{PATH}?personne={}", t.owner), c).await.status, 200);
    assert_eq!(get(&t.app, &format!("{PATH}?personne={}", other.owner), c).await.status, 404);
    assert_eq!(save(format!("action=deactivate&userId={}", other.owner)).await.status, 404);
    assert_eq!(save(format!("action=deactivate&userId={}", t.manager)).await.status, 403);
    let common = format!("email={}@example.org&firstName=Elise&systemRoles=EMPLOYEE", id());
    assert_eq!(save(format!("action=update&{common}&userId={}", t.manager)).await.status, 409);
    let edit = format!("action=update&{common}&userId={}", t.owner);
    assert_eq!(save(format!("{edit}&managerId={}", other.manager)).await.status, 422);
    assert_eq!(save(format!("{edit}&primaryTeamId={}", other.org)).await.status, 409);
    assert_eq!(
        save(format!(
            "{edit}&managerId={manager}&temporaryContract=on&temporaryContract=false&primaryTeamId={}",
            t.org
        ))
        .await
        .status,
        303
    );
    assert_eq!(save(format!("{edit}&managerId={manager}")).await.status, 303);
    let person =
        sqlx::query_as::<_, (String, bool)>(r#"SELECT "managerId","temporaryContract" FROM "User" WHERE id=$1"#)
            .bind(&t.owner)
            .fetch_one(&t.db)
            .await
            .unwrap();
    assert_eq!(person, (manager.clone(), true));
    assert_eq!(
        save(format!("action=update&userId={manager}&firstName=Marc&systemRoles=EMPLOYEE&email={}@example.org", id()))
            .await
            .status,
        409
    );
    assert_eq!(save(format!("action=deactivate&userId={}", t.owner)).await.status, 303);
    assert_eq!(get(&t.app, "/api/v1/me", &t.cookie).await.status, 401);
    assert_eq!(save(format!("action=reactivate&userId={}", t.owner)).await.status, 303);
    let secret = id();
    assert_eq!(save(format!("action=password&userId={}&password=+{secret}+", t.owner)).await.status, 303);
    let (proof, change) =
        sqlx::query_as::<_, (String, bool)>(r#"SELECT "passwordHash","mustChangePassword" FROM "User" WHERE id=$1"#)
            .bind(&t.owner)
            .fetch_one(&t.db)
            .await
            .unwrap();
    assert!(change && bcrypt::verify(format!(" {secret} "), &proof).unwrap());
    assert!(
        !sqlx::query_scalar::<_, bool>(
            r#"SELECT EXISTS(SELECT FROM "AuditEvent" WHERE "organizationId"=$1 AND strpos(data::text,$2)>0)"#
        )
        .bind(&t.org)
        .bind(secret)
        .fetch_one(&t.db)
        .await
        .unwrap()
    );
    let email = format!("{}@example.org", id());
    assert_eq!(save(format!("action=create&firstName=Lou&email={email}&systemRoles=EMPLOYEE")).await.status, 200);
    assert!(get(&t.app, &format!("{PATH}?q=Lou"), c).await.body.contains(&email));
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn shared_management_updates_both_records_and_rolls_back_invalid_links() {
    let (reader, writer, who, org, pw) = (id(), id(), id(), id(), id());
    let db = config(&test_url(), "300").pool;
    fixture(&db, &who, &org, &pw).await;
    sqlx::query(r#"UPDATE "User" SET role='ADMIN' WHERE id=$1"#).bind(&who).execute(&db).await.unwrap();
    let host = identity_host(&test_url(), &reader, &writer);
    let session = post(&host, "/login", "", format!("email={who}&password={pw}")).await.cookie();
    let save = |s: String| post(&host, PATH, &session, s);
    let email = format!("{}@example.org", id());
    assert_eq!(save(format!("action=create&firstName=Noe&systemRoles=EMPLOYEE&email={email}")).await.status, 200);
    let (person, subject) = sqlx::query_as::<_, (String, String)>(
        r#"SELECT id,"identitySubjectId" FROM "User" WHERE "organizationId"=$1 AND email=$2"#,
    )
    .bind(&org)
    .bind(&email)
    .fetch_one(&db)
    .await
    .unwrap();
    let new_email = format!("{}@example.org", id());
    let data = format!("action=update&userId={person}&email={new_email}&firstName=Noe&systemRoles=EMPLOYEE");
    assert_eq!(save(format!("{data}&siteId=missing")).await.status, 409);
    let state = || {
        sqlx::query_as::<_, (String, String, i32)>(r#"SELECT email,status,version FROM "IdentitySubject" WHERE id=$1"#)
            .bind(&subject)
            .fetch_one(&db)
    };
    let (old, _, version) = state().await.unwrap();
    assert_eq!(old, email);
    assert_eq!(save(data).await.status, 303);
    assert_eq!(save(format!("action=deactivate&userId={person}")).await.status, 303);
    assert_eq!(state().await.unwrap(), (new_email, "DISABLED".into(), version + 1));
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn offboarding_refunds_once_then_erases_free_text_but_keeps_history() {
    let t = LeaveCase::new().await;
    t.fund().await;
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
    t.promote().await;
    let save = |s: String| post(&t.app, PATH, &t.manager_cookie, s);
    let common = format!("userId={}&effectiveDate=2031-02-11", t.owner);
    let preview = || save(format!("action=preview&{common}"));
    let first = preview().await;
    assert_eq!(t.act(true, "approve", 2).await.status, 200);
    assert_eq!(save(format!("action=offboard&{common}&preview={}", hidden(&first, "preview"))).await.status, 409);
    assert_eq!(t.balance().await, (3., 0., -1.));
    let email = format!("prenom+{}@example.org", id());
    sqlx::query(r#"UPDATE "User" SET "displayName"='Elise Test',email=$2 WHERE id=$1"#)
        .bind(&t.owner)
        .bind(&email)
        .execute(&t.db)
        .await
        .unwrap();
    sqlx::query(r#"INSERT INTO "AuditEvent"(id,"organizationId",action,"subjectType",data) VALUES($1,$2,'test','user',jsonb_build_object('text',upper($3)))"#).bind(&t.owner).bind(&t.org).bind(&email).execute(&t.db).await.unwrap();
    let delete = |name: &str| save(format!("action=delete&userId={}&confirmation={name}", t.owner));
    assert_eq!(delete("Elise+Test").await.status, 409);
    let last = preview().await;
    let submit = || save(format!("action=offboard&{common}&preview={}", hidden(&last, "preview")));
    let (a, b) = tokio::join!(submit(), submit());
    assert_eq!((a.status, b.status), (303, 303));
    assert_eq!(t.balance().await, (4., 0., 0.));
    assert_eq!(get(&t.app, "/api/v1/me", &t.cookie).await.status, 401);
    assert_eq!(delete("Elise").await.status, 422);
    assert_eq!(delete("Elise+Test").await.status, 303);
    assert_eq!(delete("Elise+Test").await.status, 404);
    let result=sqlx::query_as::<_,(bool,bool,bool,bool,bool,bool)>(r#"SELECT u."deletedAt" IS NOT NULL AND u."passwordHash" IS NULL AND u.email LIKE 'deleted-%',r.status='CANCELLED',r."privateReason" IS NULL,
       a.frozen, e.data->>'text'='[adresse effacée]', (SELECT count(*)=1 FROM "LeaveRequestEvent" WHERE "requestId"=r.id AND type='cancelled_on_offboard')
       FROM "User" u JOIN "LeaveRequest" r ON r."userId"=u.id JOIN "LeaveBalanceAccount" a ON a.id=$2 JOIN "AuditEvent" e ON e.id=u.id WHERE u.id=$1"#)
       .bind(&t.owner).bind(&t.account).fetch_one(&t.db).await.unwrap();
    assert_eq!(result, (true, true, true, true, true, true));
    assert_eq!(t.balance().await, (4., 0., 0.));
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn offboarding_moves_pending_approvals_and_balance_adjustments() {
    let t = LeaveCase::new().await;
    t.fund().await;
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
    let (next, cookie) = t.other_manager().await;
    sqlx::query(r#"UPDATE "User" SET role='ADMIN' WHERE id=$1"#).bind(&next).execute(&t.db).await.unwrap();
    sqlx::query(r#"UPDATE "User" SET "managerId"=$1 WHERE id=$2"#)
        .bind(&next)
        .bind(&t.manager)
        .execute(&t.db)
        .await
        .unwrap();
    sqlx::query(r#"INSERT INTO "BalanceAdjustmentRequest"(id,"organizationId","requesterId","leaveTypeId","effectiveDate",quantity,reason,"approverUserId","clientRequestId","updatedAt")
        VALUES ($1,$2,$3,$2,'2031-02-12',1,'Régularisation',$4,$1,now())"#).bind(&t.owner).bind(&t.org).bind(&t.owner).bind(&t.manager).execute(&t.db).await.unwrap();
    let preview = post(&t.app, PATH, &cookie, format!("action=preview&userId={}", t.manager)).await;
    let result = post(
        &t.app,
        PATH,
        &cookie,
        format!("action=offboard&userId={}&preview={}", t.manager, hidden(&preview, "preview")),
    )
    .await;
    assert_eq!(result.status, 303);
    for sql in [
        r#"SELECT "approverUserId","delegatedFromUserId" FROM "ApprovalStep" WHERE "leaveRequestId"=$1 AND status='PENDING'"#,
        r#"SELECT "approverUserId","delegatedFromUserId" FROM "BalanceAdjustmentRequest" WHERE id=$1 AND status='PENDING'"#,
    ] {
        let (approver, previous) =
            sqlx::query_as::<_, (String, String)>(sql).bind(&t.owner).fetch_one(&t.db).await.unwrap();
        assert_eq!(approver, next);
        assert_eq!(previous, t.manager);
    }
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn offboarding_preserves_ongoing_requests_and_does_not_disclose_drafts() {
    let t = LeaveCase::new().await;
    t.promote().await;
    let underway = id();
    sqlx::query(r#"INSERT INTO "LeaveRequest"(id,"organizationId","userId","leaveTypeId","startDate","endDate","chargedQuantity","updatedAt",status)
        VALUES($1,$2,$3,$2,'2031-02-01','2031-02-10',5,now(),'APPROVED')"#).bind(&underway).bind(&t.org).bind(&t.owner).execute(&t.db).await.unwrap();
    let data = format!("userId={}&effectiveDate=2031-02-10", t.owner);
    let save = |s: String| post(&t.app, PATH, &t.manager_cookie, s);
    let page = save(format!("action=preview&{data}")).await;
    assert!(page.body.contains(&underway));
    assert_eq!(save(format!("action=offboard&{data}&preview={}", hidden(&page, "preview"))).await.status, 303);
    let message =
        sqlx::query_scalar::<_, String>(r#"SELECT body FROM "Message" WHERE "organizationId"=$1 AND "recipientId"=$2"#)
            .bind(&t.org)
            .bind(&t.manager)
            .fetch_one(&t.db)
            .await
            .unwrap();
    assert!(
        !message.contains("11/02")
            && message.contains("0 absence(s) à venir")
            && message.contains("1 absence(s) déjà commencée(s)")
    );
    assert_eq!(
        sqlx::query_scalar::<_, String>(r#"SELECT status::text FROM "LeaveRequest" WHERE id=$1"#)
            .bind(underway)
            .fetch_one(&t.db)
            .await
            .unwrap(),
        "APPROVED"
    );
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn dev_identity_management_requires_founder_and_matching_configuration() {
    let t = LeaveCase::new().await;
    let path = "/admin/identite";
    let c = &t.manager_cookie;
    assert_eq!(get(&t.app, path, c).await.status, 403);
    t.promote().await;
    let secret = id();
    let login = format!("admin{}", &id()[..8]);
    let db = test_url();
    let configured = |org: &str, handle: &str| {
        router(
            tempo::web::Config::from_values(|name| {
                match name {
                    "DATABASE_URL" => &db,
                    "TEMPO_ENV" => "dev",
                    "APP_BASE_URL" => "http://localhost:3000",
                    "TEMPO_DEV_ADMIN_PASSWORD" => &secret,
                    "TEMPO_DEV_ADMIN_LOGIN" => handle,
                    "TEMPO_DEV_ADMIN_ORG" => org,
                    _ => "",
                }
                .into()
            })
            .unwrap(),
        )
    };
    let dev = configured(&t.org, &login);
    assert_eq!(get(&dev, path, c).await.status, 200);
    let local = post(&dev, path, c, "action=probe".into()).await;
    assert_eq!(local.status, 200);
    assert!(local.body.contains("Aucune autorité commune n’est active"));
    assert!(local.body.contains("Comptes non rattachés"));
    assert!(local.body.contains(r#"Dernière activité : <time datetime=""#));
    assert!(!local.body.contains("127.0.0.1") && !local.body.contains("TEMPO_IDENTITY"));
    let form = || "action=provision".to_owned();
    assert_eq!(post(&dev, path, c, form()).await.status, 403);
    sqlx::query(r#"UPDATE "User" SET "isSuperAdmin"=true WHERE id=$1"#).bind(&t.manager).execute(&t.db).await.unwrap();
    assert_eq!(post(&configured("elsewhere", &login), path, c, form()).await.status, 403);
    let created = post(&dev, path, c, form()).await;
    assert_eq!(created.status, 200);
    assert!(!created.body.contains(&secret));
    let signed = post(&dev, "/login", "", format!("email={login}&password={secret}")).await.cookie();
    assert_eq!(get(&dev, "/api/v1/me", &signed).await.status, 200);
    assert_eq!(post(&dev, path, c, form()).await.status, 200);
    assert_eq!(get(&dev, "/api/v1/me", &signed).await.status, 401);
    sqlx::query(r#"UPDATE "User" SET "isSuperAdmin"=false WHERE "organizationId"=$1"#)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
}
