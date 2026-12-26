use super::*;
use axum::response::IntoResponse;
#[tokio::test]
#[ignore = "Base locale de test migrée et vide"]
async fn dev_copy_requires_fresh_state_and_no_conflicts() {
    let url = std::env::var("DATABASE_URL").expect("test");
    let target = crate::tenant::reset_url_target(&url, "dev").unwrap_or_else(|_| panic!("cible"));
    assert!(target.host == "127.0.0.1" && target.database_name.ends_with("_test"));
    let org = Uuid::new_v4().simple().to_string();
    let pw = Uuid::new_v4().to_string();
    let fake = Router::new().route(
        "/api/internal/identity/identities/get-status",
        post(|Json(v): Json<Value>| async move {
            if v["subjectId"] == "active_subject" {
                Json(json!({"status":"ACTIVE","version":1})).into_response()
            } else {
                (StatusCode::NOT_FOUND, Json(json!({"error":"unknown_subject"}))).into_response()
            }
        }),
    );
    let c = Config::from_values(|name| match name {
        "DATABASE_URL" => url.clone(),
        "TEMPO_ENV" => "dev".into(),
        "TEMPO_DEV_ADMIN_ORG" => org.clone(),
        "TEMPO_IDENTITY_AUTHORITY_URL" => "https://identity.invalid".into(),
        "TEMPO_IDENTITY_AUTHORITY_TOKEN" => Uuid::new_v4().to_string(),
        "TEMPO_DEV_ADMIN_PASSWORD" => pw.clone(),
        _ => String::new(),
    })
    .unwrap()
    .with_identity_router(fake);
    let ctx = Context { config: &c, actor: "founder", org: &org };
    let mut tx = c.pool.begin().await.unwrap();
    let hash = bcrypt::hash(&pw, 4).unwrap();
    sqlx::query(r#"INSERT INTO "Organization"(id,slug,name,"updatedAt") VALUES($1,$1,'Équipe',now())"#)
        .bind(&org)
        .execute(&mut *tx)
        .await
        .unwrap();
    for (id, admin) in [("founder", true), ("member", false), ("second", false)] {
        sqlx::query(r#"INSERT INTO "User"(id,"organizationId",email,"firstName","lastName","passwordHash","isSuperAdmin","identitySource","updatedAt")
              VALUES ($1,$2,$3,'Alpha','Beta',$4,$5,$6,now())"#)
            .bind(id).bind(&org).bind(if admin{"admin"}else{id}).bind(&hash).bind(admin).bind(if admin{"dev-local"}else{"local"}).execute(&mut *tx).await.unwrap();
        assert!(auth::create_session(&mut tx, &c, &HeaderMap::new(), id, None).await.is_ok());
    }
    assert!(c.identity.prove_dev_admin(hash.clone()).await.is_ok_and(|ok| ok));
    assert!(c.client().unwrap_or_else(|_| panic!("client")).probe_absence().await.is_ok_and(|ok| ok));
    sqlx::query("SAVEPOINT host").execute(&mut *tx).await.unwrap();
    sqlx::query(r#"INSERT INTO "IdentitySubject"(id,email,"passwordHash","passwordChangedAt","updatedAt") VALUES('active_subject','member',$1,now(),now())"#).bind(&hash).execute(&mut *tx).await.unwrap();
    sqlx::query(r#"UPDATE "User" SET "identitySource"='shared',"identitySubjectId"='active_subject' WHERE id='member' AND "organizationId"=$1"#).bind(&org).execute(&mut *tx).await.unwrap();
    let text = ctx.read_export(&mut tx, vec!["member".into()]).await.unwrap_or_else(|_| panic!("export"));
    assert!(!text.contains("Alpha") && !text.contains("email") && !text.contains(&hash));
    let mapping = Mapping::parse(&text, &org, &digest(&text)).unwrap_or_else(|_| panic!("format"));
    sqlx::query("ROLLBACK TO SAVEPOINT host").execute(&mut *tx).await.unwrap();
    assert!(ctx.retire(&mut tx, Some(&mapping), None).await.is_err());
    let p = ctx.preview(&mut tx, &mapping, None).await.unwrap_or_else(|_| panic!("aperçu"));
    assert_eq!(p.ready, ["member"]);
    sqlx::query(r#"UPDATE "User" SET role='ADMIN' WHERE id='member' AND "organizationId"=$1"#)
        .bind(&org)
        .execute(&mut *tx)
        .await
        .unwrap();
    let denied = ctx.preview(&mut tx, &mapping, None).await.unwrap_or_else(|_| panic!("droits"));
    assert_eq!(denied.conflicts[0].reason, "compte_privilegie");
    assert!(ctx.preview(&mut tx, &mapping, Some(&p.preview_sha256)).await.is_err());
    sqlx::query(r#"UPDATE "User" SET role='EMPLOYEE',"updatedAt"="updatedAt"+interval '1 second' WHERE id='member' AND "organizationId"=$1"#).bind(&org).execute(&mut *tx).await.unwrap();
    assert!(ctx.preview(&mut tx, &mapping, Some(&p.preview_sha256)).await.is_err());
    let p = ctx.preview(&mut tx, &mapping, None).await.unwrap_or_else(|_| panic!("lecture"));
    let ok = ctx.preview(&mut tx, &mapping, Some(&p.preview_sha256)).await.unwrap_or_else(|_| panic!("liaison"));
    assert_eq!(ok.applied, 1);
    let linked = ctx.preview(&mut tx, &mapping, None).await.unwrap_or_else(|_| panic!("vérification"));
    assert_eq!(linked.already_linked, ["member"]);
    let r = ctx.retire(&mut tx, Some(&mapping), None).await.unwrap_or_else(|_| panic!("préparation"));
    assert_eq!((r.retired, r.revoked), (1, 1));
    assert!(r.receipt.starts_with("preparation=identity-preserving-data-v1\n"));
    sqlx::query("ROLLBACK TO SAVEPOINT host").execute(&mut *tx).await.unwrap();
    assert!(ctx.retire(&mut tx, None, Some("incorrect")).await.is_err());
    let r = ctx.retire(&mut tx, None, Some(&hash)).await.unwrap_or_else(|_| panic!("indépendant"));
    assert_eq!((r.retired, r.revoked), (2, 2));
    assert!(r.receipt.starts_with("preparation=identity-independent-credentials-v1\n"));
    let m = sqlx::query_as::<_, (i64, i64)>(
        r#"SELECT count(*),count("passwordHash") FROM "User" WHERE "organizationId"=$1"#,
    )
    .bind(&org)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(m, (3, 1));
    tx.rollback().await.unwrap();
}
