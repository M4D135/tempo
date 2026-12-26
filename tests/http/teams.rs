use super::*;

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn one_owner_after_competing_transfers_and_claims() {
    let t = LeaveCase::new().await;
    let (a, ca) = t.other_manager().await;
    let (b, cb) = t.other_manager().await;
    let other = LeaveCase::new().await;
    let path = "/mes-equipes";
    assert_eq!(get(&t.app, path, &t.cookie).await.status, 403);
    let list = get(&t.app, path, &t.manager_cookie).await;
    assert!(list.body.contains("Exploitation") && list.body.contains(&a) && !list.body.contains(&other.manager));
    let propose = |who: &str| {
        post(
            &t.app,
            path,
            &t.manager_cookie,
            format!("action=propose&teamId={}&toManagerId={who}&message=Transmission", t.org),
        )
    };
    assert_eq!(propose(&other.manager).await.status, 400);
    assert_eq!(propose(&a).await.status, 303);
    assert_eq!(propose(&a).await.status, 409);
    assert_eq!(propose(&b).await.status, 303);
    let req = |who: String| {
        sqlx::query_scalar::<_,String>(r#"SELECT id FROM "TeamResponsibilityRequest" WHERE "organizationId"=$1 AND "toManagerId"=$2 AND status='PENDING'"#).bind(&t.org).bind(who).fetch_one(&t.db)
    };
    let first = req(a.clone()).await.unwrap();
    let second = req(b.clone()).await.unwrap();
    assert!(get(&t.app, path, &ca).await.body.contains("Transmission"));
    assert_eq!(post(&t.app, path, &cb, format!("action=accept&requestId={first}")).await.status, 404);
    let (r1, r2) = tokio::join!(
        post(&t.app, path, &ca, format!("action=accept&requestId={first}")),
        post(&t.app, path, &cb, format!("action=accept&requestId={second}"))
    );
    let mut codes = [r1.status, r2.status];
    codes.sort();
    assert_eq!(codes, [303, 409]);
    let owner = || {
        sqlx::query_scalar::<_, Option<String>>(r#"SELECT "managerId" FROM "Team" WHERE id=$1"#)
            .bind(&t.org)
            .fetch_one(&t.db)
    };
    let (who, cookie) = if r1.status == 303 { (&a, &ca) } else { (&b, &cb) };
    assert!(owner().await.unwrap().as_ref() == Some(who));
    let states = sqlx::query_scalar::<_, String>(
        r#"SELECT status::text FROM "TeamResponsibilityRequest" WHERE "organizationId"=$1 ORDER BY status::text"#,
    )
    .bind(&t.org)
    .fetch_all(&t.db)
    .await
    .unwrap();
    assert_eq!(states, ["ACCEPTED", "CANCELLED"]);
    assert_eq!(post(&t.app, path, cookie, format!("action=release&teamId={}", t.org)).await.status, 303);
    assert!(owner().await.unwrap().is_none());
    let claim = format!("action=claim&teamId={}", t.org);
    let (x, y) = tokio::join!(post(&t.app, path, &ca, claim.clone()), post(&t.app, path, &cb, claim));
    let mut codes = [x.status, y.status];
    codes.sort();
    assert_eq!(codes, [303, 409]);
}
