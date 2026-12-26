use super::*;
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn absence_catalogue_and_policy_changes_are_scoped_and_atomic() {
    let t = LeaveCase::new().await;
    let c = &t.manager_cookie;
    let path = "/admin/types";
    let save = |s: &str| post(&t.app, path, c, s.to_owned());
    let fields = "label=Type+test&color=%23aabbcc&requiresBalance=1&countsAsRest=1";
    assert_eq!(save("action=family").await.status, 403);
    t.promote().await;
    assert_eq!(get(&t.app, path, c).await.status, 200);
    assert_eq!(save(&format!("action=create&code=xx&{fields}&privacyLevel=MASKED")).await.status, 422);
    let add = format!("action=create&code=xx&{fields}&privacyLevel=PUBLIC");
    assert_eq!(save(&add).await.status, 303);
    assert_eq!(save(&add).await.status, 409);
    let key = sqlx::query_scalar::<_, String>(r#"SELECT id FROM "LeaveType" WHERE "organizationId"=$1 AND code='XX'"#)
        .bind(&t.org)
        .fetch_one(&t.db)
        .await
        .unwrap();
    let update = format!(
        "action=update&id={key}&label=Nouveau&color=%23123456&privacyLevel=SENSITIVE&minimumNoticeDays=3&active=1&allowNegative=1&negativeLimit=1.5&carryoverLimit="
    );
    assert_eq!(save(&format!("{update}1.25")).await.status, 422);
    let check = || {
        sqlx::query_as::<_,(String,bool,Option<f64>)>(r#"SELECT t.label,t."countsAsRest",p."carryoverLimit"::float8 FROM "LeaveType" t JOIN "LeavePolicy" p ON t.id=p."leaveTypeId" WHERE t.id=$1"#).bind(&key).fetch_one(&t.db)
    };
    assert_eq!(check().await.unwrap(), ("Type test".into(), true, None));
    assert_eq!(save(&format!("{update}0")).await.status, 303);
    assert_eq!(check().await.unwrap(), ("Nouveau".into(), false, Some(0.)));
    assert_eq!(save("action=family").await.status, 303);
    sqlx::query(r#"UPDATE "LeavePolicy" SET "maximumConsecutiveDays"=1 WHERE "leaveTypeId" IN (SELECT id FROM "LeaveType" WHERE "organizationId"=$1 AND code='FAM-MAR')"#).bind(&t.org).execute(&t.db).await.unwrap();
    assert_eq!(save("action=family").await.status, 303);
    let result=sqlx::query_as::<_,(i64,i32)>(r#"SELECT count(*),max(p."maximumConsecutiveDays") FILTER (WHERE code='FAM-MAR')::int FROM "LeaveType" t JOIN "LeavePolicy" p ON t.id=p."leaveTypeId" WHERE t."organizationId"=$1 AND code LIKE 'FAM-%' AND t."privacyLevel"='MASKED'"#).bind(&t.org).fetch_one(&t.db).await.unwrap();
    assert_eq!(result, (10, 4));
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn balances_preview_is_bound_to_eligibility_and_protected_corrections_are_explicit() {
    let t = LeaveCase::new().await;
    t.promote().await;
    let c = &t.manager_cookie;
    let path = "/admin/soldes";
    let save = |s: &str| post(&t.app, path, c, s.to_owned());
    assert_eq!(get(&t.app, path, &t.cookie).await.status, 403);
    assert_eq!(get(&t.app, &format!("{path}?u={}", t.owner), c).await.status, 200);
    let common = format!("leaveTypeId={}&year=2031&reason=Justification&effectiveDate=2031-01-01", t.org);
    let bulk = format!("{common}&quantity=2.5&userIds={}&clientRequestId={}", t.owner, uuid::Uuid::new_v4());
    let r = save(&format!("action=preview&{bulk}")).await;
    let preview = hidden(&r, "previewHash");
    assert_eq!(t.balance().await.0, 0.);
    let confirm = format!("action=allocate&{bulk}&previewHash={preview}");
    let freeze = |flag: bool| {
        sqlx::query(r#"UPDATE "LeaveBalanceAccount" SET frozen=$2 WHERE id=$1"#)
            .bind(&t.account)
            .bind(flag)
            .execute(&t.db)
    };
    freeze(true).await.unwrap();
    assert_eq!(save(&confirm).await.status, 409);
    assert_eq!(t.balance().await.0, 0.);
    freeze(false).await.unwrap();
    let (a, b) = tokio::join!(save(&confirm), save(&confirm));
    assert_eq!((a.status, b.status), (200, 200));
    assert_eq!(t.balance().await.0, 2.5);
    assert_eq!(save(&confirm.replace("2.5", "3.5")).await.status, 409);
    freeze(true).await.unwrap();
    let adjust =
        format!("action=adjust&{common}&userId={}&quantity=-1&clientRequestId={}", t.owner, uuid::Uuid::new_v4());
    assert_eq!(save(&adjust).await.status, 409);
    let protected = format!("{adjust}&allowProtectedPeriod=1");
    assert_eq!(save(&protected).await.status, 200);
    assert_eq!(save(&protected).await.status, 200);
    assert_eq!(save(&protected.replace("quantity=-1", "quantity=-2")).await.status, 409);
    assert_eq!(t.balance().await.0, 1.5);
    let n=sqlx::query_scalar::<_,i64>(r#"SELECT count(*) FROM "AuditEvent" WHERE "organizationId"=$1 AND action IN ('balance.adjust','balance.allocate_bulk')"#).bind(&t.org).fetch_one(&t.db).await.unwrap();
    assert_eq!(n, 2);
}
