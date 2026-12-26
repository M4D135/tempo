use super::*;

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn publish_texts_keeps_other_settings_and_limits_scope() {
    let t = LeaveCase::new().await;
    let other = LeaveCase::new().await;
    let path = "/admin/textes-publics";
    let view = format!("/confidentialite?espace={}", t.org);
    assert_eq!(get(&t.app, &view, "").await.status, 404);
    assert_eq!(get(&t.app, path, &t.cookie).await.status, 403);
    t.promote().await;
    assert_eq!(get(&t.app, path, &t.manager_cookie).await.status, 200);
    let save = |kind: &str, body: &str| post(&t.app, path, &t.manager_cookie, format!("kind={kind}&body={body}"));
    let privacy = "%23+Ma+page%0A%0A%3Cscript%3E%0A%0A-+**Premier**%0A-+Second";
    let (a, b) = tokio::join!(save("privacy", privacy), save("accessibility", "Pour+tous"));
    assert_eq!((a.status, b.status), (303, 303));
    assert_eq!(save("privacy", privacy).await.status, 303);
    let response = get(&t.app, &view, "").await;
    assert!(
        response.body.contains("<h2>Ma page</h2>")
            && response.body.contains("<strong>Premier</strong>")
            && !response.body.contains("<script>")
    );
    assert_eq!(get(&t.app, &format!("/confidentialite?espace={}", other.org), "").await.status, 404);
    assert_eq!(get(&t.app, "/confidentialite", "").await.status, 404);
    for route in ["/login", "/demande-compte"] {
        assert!(get(&t.app, &format!("{route}?espace={}", t.org), "").await.body.contains(&view))
    }
    assert_eq!(save("privacy", "").await.status, 303);
    assert_eq!(get(&t.app, &view, "").await.status, 404);
    assert!(get(&t.app, &format!("/accessibilite?espace={}", t.org), "").await.body.contains("Pour tous"));
    let audits = sqlx::query_scalar::<_, Value>(
        r#"SELECT data FROM "AuditEvent" WHERE "organizationId"=$1 AND action LIKE 'legal_text.%'"#,
    )
    .bind(&t.org)
    .fetch_all(&t.db)
    .await
    .unwrap();
    assert_eq!(audits.len(), 3);
    assert!(audits.iter().all(|v| !v.to_string().contains("Premier") && v.to_string().contains("sha256")));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn public_request_is_idempotent_and_host_creation_atomic() {
    let t = LeaveCase::new().await;
    let other = LeaveCase::new().await;
    let path = "/demande-compte";
    let email = format!("{}@example.invalid", id());
    let data = format!("firstName=Paul&lastName=Dupont&email={email}");
    let form = || post(&t.app, path, "", format!("{data}&workspace={}", t.org));
    assert_eq!(post(&t.app, path, "", data.clone()).await.status, 400);
    assert_eq!(post(&t.app, path, "", format!("{data}&workspace=inconnu")).await.status, 404);
    let pw = id();
    sqlx::query(r#"UPDATE "User" SET role='ADMIN',"passwordHash"=$2 WHERE id=$1"#)
        .bind(&t.manager)
        .bind(bcrypt::hash(&pw, 4).unwrap())
        .execute(&t.db)
        .await
        .unwrap();
    sqlx::query(r#"INSERT INTO "AclRole"(id,"organizationId",name,"isSystem","sortOrder",permissions,"updatedAt") VALUES($1,$1,'Administration',true,0,'["account.manage"]',now())"#).bind(&t.org).execute(&t.db).await.unwrap();
    sqlx::query(r#"INSERT INTO "UserAclRole"(id,"userId","roleId") VALUES($1,$2,$3)"#)
        .bind(id())
        .bind(&t.manager)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    let (a, b) = tokio::join!(form(), form());
    assert_eq!((a.status, b.status), (200, 200));
    let requests =
        sqlx::query_scalar::<_, String>(r#"SELECT id FROM "AccountRequest" WHERE "organizationId"=$1 AND email=$2"#)
            .bind(&t.org)
            .bind(&email)
            .fetch_all(&t.db)
            .await
            .unwrap();
    assert_eq!(requests.len(), 1);
    let notices: i64 =
        sqlx::query_scalar(r#"SELECT count(*) FROM "Notification" WHERE type='account_request' AND "userId"=$1"#)
            .bind(&t.manager)
            .fetch_one(&t.db)
            .await
            .unwrap();
    assert_eq!(notices, 1);
    let host = identity_host(&test_url(), &id(), &id());
    let login = post(&host, "/login", "", format!("email={}&password={pw}", t.manager)).await;
    assert_eq!(login.status, 303);
    let cookie = login.cookie();
    let queue = "/admin/comptes";
    let url = format!("{queue}/{}", requests[0]);
    assert!(get(&host, queue, &cookie).await.body.contains(&email));
    assert_eq!(get(&t.app, queue, &t.cookie).await.status, 403);
    let approve = |team: &str| post(&host, &url, &cookie, format!("decision=approve&teamId={team}"));
    assert_eq!(approve(&other.org).await.status, 422);
    let first = approve(&t.org).await;
    assert_eq!(first.status, 409);
    let count = || {
        sqlx::query_scalar::<_, i64>(r#"SELECT count(*) FROM "IdentitySubject" WHERE email=$1"#)
            .bind(&email)
            .fetch_one(&t.db)
    };
    assert_eq!(count().await.unwrap(), 0);
    sqlx::query(r#"INSERT INTO "AclRole"(id,"organizationId",name,"isSystem","sortOrder","updatedAt") VALUES($1,$2,'Employé',true,200,now())"#).bind(id()).bind(&t.org).execute(&t.db).await.unwrap();
    let r = approve(&t.org).await;
    assert_eq!(r.status, 200);
    assert_eq!(count().await.unwrap(), 1);
    let created:bool=sqlx::query_scalar(r#"SELECT EXISTS(SELECT FROM "User" u JOIN "UserAclRole" a ON a."userId"=u.id JOIN "AclRole" r ON r.id=a."roleId" JOIN "IdentitySubject" s ON s.id=u."identitySubjectId" WHERE u.email=$1 AND u."organizationId"=$2 AND u."managerId"=$3 AND u."mustChangePassword" AND r."sortOrder"=200 AND u."identitySource"='shared')"#)
        .bind(&email).bind(&t.org).bind(&t.manager).fetch_one(&t.db).await.unwrap();
    assert!(created);
    assert_eq!(post(&host, &url, &cookie, "decision=reject".to_owned()).await.status, 409);
    assert_eq!(form().await.status, 200);
    assert_eq!(
        sqlx::query_scalar::<_, i64>(r#"SELECT count(*) FROM "AccountRequest" WHERE email=$1"#)
            .bind(&email)
            .fetch_one(&t.db)
            .await
            .unwrap(),
        1
    );
}
