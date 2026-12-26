use super::*;
fn options() -> Vec<String> {
    "--organization tempo-dev --environment dev --admin-first-name André --admin-last-name Noël --admin-email test@example.invalid".split_whitespace().map(str::to_string).collect()
}
#[test]
fn arguments() {
    assert!(Tenant::parse(&options(), "dev").is_ok());
    assert!(Tenant::parse(&options(), "staging").is_err());
    for (i, s) in [
        (1, "-danger"),
        (3, "prod"),
        (5, " "),
        (7, "<test>"),
        (9, "a@b"),
        (9, "tempo-bootstrap-actor@tempo-dev.invalid"),
    ] {
        let mut args = options();
        args[i] = s.into();
        assert!(Tenant::parse(&args, "dev").is_err());
    }
    for (db, mode, expect) in [
        ("tempo_dev", "dev", "accept"),
        ("tempo_dev", "staging", "reject"),
        ("tempo_staging", "prod", "reject"),
        ("tempo_prod", "prod", "accept"),
        ("tempo_prod?dbname=tempo_dev", "prod", "reject"),
    ] {
        assert!(
            check_target(&[
                "--env".into(),
                mode.into(),
                "--url".into(),
                format!("postgres://127.0.0.1/{db}"),
                "--expect".into(),
                expect.into()
            ])
            .is_ok()
        );
    }
}
#[tokio::test]
#[ignore = "Base vide de test locale"]
async fn installer_never_elevates_human_or_replaces_sessions() {
    let url = env("DATABASE_URL");
    let target = crate::tenant::reset_url_target(&url, "dev").unwrap_or_else(|_| panic!("cible"));
    assert!(target.host == "127.0.0.1" && target.database_name.ends_with("_test"));
    let c = Config::from_values(|name| match name {
        "DATABASE_URL" => url.clone(),
        "TEMPO_ENV" => "dev".into(),
        "TEMPO_DEV_ADMIN_ORG" => "tempo-dev".into(),
        _ => String::new(),
    })
    .unwrap();
    let mut tx = c.pool.begin().await.unwrap();
    let tenant = Tenant::parse(&options(), "dev").ok().unwrap();
    let temporary = Uuid::new_v4().to_string();
    let cred = provision::Credential { proof: bcrypt::hash(&temporary, 4).unwrap(), temporary };
    let (org, new, admin) = tenant.initialize(&mut tx, "dev", &cred).await.unwrap_or_else(|_| panic!("initialisation"));
    assert!(new && admin);
    let ok = tenant.local(&mut tx, &c, &org, Some(&cred.proof)).await.unwrap_or_else(|_| panic!("compte local"));
    assert!(ok);
    let roles=sqlx::query_as::<_,(String,bool,bool,bool)>(r#"SELECT "identitySource","isSuperAdmin","mustChangePassword",status='ACTIVE' AND "deletedAt" IS NULL FROM "User" WHERE "organizationId"=$1 ORDER BY 1"#).bind(&org).fetch_all(&mut *tx).await.unwrap();
    assert_eq!(
        roles,
        vec![
            ("bootstrap-actor".into(), false, false, false),
            ("dev-local".into(), true, false, true),
            ("local".into(), false, true, true)
        ]
    );
    let fresh = bcrypt::hash(Uuid::new_v4().to_string(), 4).unwrap();
    let id=sqlx::query_scalar::<_,String>(r#"UPDATE "User" SET "passwordHash"=$2 WHERE "organizationId"=$1 AND "identitySource"='dev-local' RETURNING id"#)
     .bind(&org).bind(&fresh).fetch_one(&mut *tx).await.unwrap();
    sqlx::query(r#"INSERT INTO "Session"(id,"userId","expiresAt") VALUES($1,$2,now()+interval '1 hour')"#)
        .bind(Uuid::new_v4().to_string())
        .bind(&id)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(
        r#"UPDATE "User" SET "isSuperAdmin"=true WHERE "organizationId"=$1 AND "identitySource"='bootstrap-actor'"#,
    )
    .bind(&org)
    .execute(&mut *tx)
    .await
    .unwrap();
    assert!(tenant.local(&mut tx, &c, &org, None).await.is_err());
    assert!(Tenant::recover(&mut tx, &org).await.is_ok());
    let (same, new, admin) = tenant.initialize(&mut tx, "dev", &cred).await.ok().unwrap();
    assert!(same == org && !new && !admin);
    assert!(matches!(tenant.local(&mut tx, &c, &org, Some(&cred.proof)).await, Ok(false)));
    let kept=sqlx::query_scalar::<_,bool>(r#"SELECT EXISTS(SELECT FROM "User" u JOIN "Session" s ON u.id=s."userId" WHERE u.id=$1 AND u."passwordHash"=$2)"#).bind(&id).bind(&fresh).fetch_one(&mut *tx).await.unwrap();
    assert!(kept);
    sqlx::query(r#"UPDATE "User" SET "identitySource"='local' WHERE id=$1"#).bind(&id).execute(&mut *tx).await.unwrap();
    assert!(tenant.local(&mut tx, &c, &org, Some(&cred.proof)).await.is_err());
    tx.rollback().await.unwrap();
}
