use super::*;
async fn cli(args: &[&str], ok: bool) -> Vec<u8> {
    let out = tokio::process::Command::new(env!("CARGO_BIN_EXE_tempo"))
        .args(args)
        .env_clear()
        .env("DATABASE_URL", test_url())
        .env("TEMPO_ENV", "dev")
        .output()
        .await
        .unwrap();
    assert_eq!(out.status.success(), ok, "{}", args[0]);
    out.stdout
}
async fn one(args: &[&str]) -> Value {
    serde_json::from_slice(&cli(args, true).await).unwrap()
}
#[tokio::test]
#[ignore = "Base PostgreSQL de test locale"]
async fn financial_cli() {
    let t = LeaveCase::new().await;
    t.fund().await;
    t.promote().await;
    let r = post(
        &t.app,
        "/admin/periode-conges/taux",
        &t.manager_cookie,
        format!("policyId={}&validFrom=2020-01-01&validTo=&accrualRate=2.5", t.org),
    )
    .await;
    assert_eq!(r.status, 303);
    let mut args = vec![
        "accrual-catchup",
        "--organization",
        &t.org,
        "--actor",
        &t.manager,
        "--from",
        "2022-01",
        "--user",
        &t.owner,
        "--leave-type",
        &t.org,
    ];
    let plan = one(&args).await;
    assert_eq!(plan["summary"]["ready"], 1);
    args.extend(["--apply", "--confirm-hash", plan["hash"].as_str().unwrap(), "--confirm-env", "prod"]);
    assert!(cli(&args, false).await.is_empty());
    assert!(args.pop().is_some());
    args.push("dev");
    assert_eq!(one(&args).await["posted"], 1);
    let replay = one(&args).await;
    assert_eq!(replay["posted"], 0);
    assert_eq!(replay["alreadyPosted"], 1);
    let preview = one(&["close-year", "2022", "--dry-run", "--org", &t.org]).await;
    assert_eq!(preview["organizations"][0]["preview"]["totals"]["accounts"], 1);
    let count = sqlx::query_scalar::<_, i64>(r#"SELECT count(*) FROM "CloseoutRun" WHERE "organizationId"=$1"#)
        .bind(&t.org)
        .fetch_one(&t.db)
        .await
        .unwrap();
    assert_eq!(count, 0);
    sqlx::query(r#"UPDATE "LeaveBalanceAccount" SET locked=true WHERE id=$1"#)
        .bind(&t.account)
        .execute(&t.db)
        .await
        .unwrap();
    let findings = one(&["check-closed-accounts", "--json", "--organization", &t.org]).await;
    assert_eq!(findings.as_array().unwrap().len(), 1);
    assert_eq!(findings[0]["userId"], t.owner);
    assert_eq!(findings[0]["sum"], 4.);
    assert_eq!(findings[0]["model"], "ancien");
    assert_eq!(t.balance().await.0, 4.);
    assert!(cli(&["check-production-state", "--empty"], false).await.is_empty());
    let integrity = one(&["preflight-t4-integrity"]).await;
    assert_eq!(integrity["ok"], true);
    assert_eq!(integrity["violations"].as_object().unwrap().len(), 15);
    let raw = cli(&["email-outbox-status"], true).await;
    assert!(
        raw.split(|b| *b == b'\n')
            .filter_map(|s| serde_json::from_slice::<Value>(s).ok())
            .any(|r| r["organizationId"] == t.org && r["counts"].is_array() && r["smtpConfigured"] == false)
    );
}
