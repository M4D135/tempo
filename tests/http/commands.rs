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
    for command in ["migrate", "reset-dev-db", "seed", "serve"] {
        cli(&[command, "--dry-run"], false).await;
    }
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

#[tokio::test]
#[ignore = "PostgreSQL de test local"]
async fn repair_checks_provenance_and_replay() {
    let t = LeaveCase::new().await;
    let other = LeaveCase::new().await;
    for (request, original) in [(&t.owner, &t.manager), (&other.owner, &t.manager)] {
        sqlx::query(
            r#"INSERT INTO "LeaveRequestEvent"(id,"requestId",type,data) VALUES($1,$2,'transferred_on_offboard',$3)"#,
        )
        .bind(id())
        .bind(request)
        .bind(serde_json::json!({"fromUserId":original,"toUserId":request}))
        .execute(&t.db)
        .await
        .unwrap();
    }
    let holder = |who: &str| {
        sqlx::query_scalar::<_, String>(r#"SELECT "userId" FROM "LeaveRequest" WHERE id=$1"#)
            .bind(who.to_string())
            .fetch_one(&t.db)
    };
    let name = "repair-transferred-requests";
    let p = one(&[name]).await;
    assert!(p["reverted"].as_i64().unwrap() >= 1);
    assert!(p["skipped"]["origin_other_organization"].as_i64().unwrap() >= 1);
    assert_eq!(holder(&t.owner).await.unwrap(), t.owner);
    let result = one(&[name, "--apply"]).await;
    assert_eq!(result["reverted"], p["reverted"]);
    assert_eq!(holder(&t.owner).await.unwrap(), t.manager);
    assert_eq!(holder(&other.owner).await.unwrap(), other.owner);
    assert_eq!(one(&[name, "--apply"]).await["reverted"], 0);
    let n = sqlx::query_scalar::<_, i64>(
        r#"SELECT count(*) FROM "AuditEvent" WHERE "organizationId"=$1 AND action='leave_request.transfer_reverted'"#,
    )
    .bind(&t.org)
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert_eq!(n, 1);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable, hors réseau"]
async fn volume_measures_full_result_sets_and_only_removes_its_own_rows() {
    let t = LeaveCase::new().await;
    let r = one(&["benchmark-volume", "--scenario", "small", "--concurrency", "3", "--keep"]).await;
    assert_eq!(r["fixtures"]["shifts"], 1050);
    assert_eq!(r["operations"]["getTeamPlanningWorkspace"]["calls"], 35);
    assert_eq!(r["operations"]["getTeamPlanningWorkspace"]["minResultSize"], 210);
    assert_eq!(r["operations"]["getBalances"]["calls"], 175);
    let slug = r["retained"].as_str().unwrap();
    let purge = ["benchmark-volume", "--purge", slug];
    assert_eq!(one(&purge).await["purged"], slug);
    cli(&purge, false).await;
    assert!(sqlx::query_scalar::<_,bool>(r#"SELECT EXISTS(SELECT FROM "Organization" WHERE id=$1) AND NOT EXISTS(SELECT FROM "Organization" WHERE slug=$2)"#)
       .bind(&t.org).bind(slug).fetch_one(&t.db).await.unwrap());
}

#[tokio::test]
#[ignore = "PostgreSQL jetable, hors réseau"]
async fn volume_measures_large_and_cleans_up() {
    let r = one(&["benchmark-volume", "--scenario", "large"]).await;
    assert_eq!(r["fixtures"]["shifts"], 10500);
    assert_eq!(r["fixtures"]["requests"], 10000);
    assert_eq!(r["operations"]["getTeamPlanningWorkspace"]["calls"], 175);
    assert_eq!(r["operations"]["getTeamPlanningWorkspace"]["minResultSize"], 420);
    assert_eq!(r["operations"]["getBalances"]["calls"], 1750);
    assert!(r["retained"].is_null());
    let pool = sqlx::PgPool::connect(&test_url()).await.unwrap();
    assert!(
        !sqlx::query_scalar::<_, bool>(
            r#"SELECT EXISTS(SELECT FROM "Organization" WHERE slug LIKE 'synthetic-volume-large-%')"#
        )
        .fetch_one(&pool)
        .await
        .unwrap()
    );
}
#[tokio::test]
#[ignore = "PostgreSQL jetable"]
async fn installation_authority_probes_distinguish_missing_subject_and_route() {
    use serde_json::json;
    let (reader, writer, db) = (id(), id(), test_url());
    let host = identity_host(&db, &reader, &writer);
    let unknown = json!({"subjectId":id(),"status":"DISABLED"});
    for (op, key, code, err) in [
        ("identities/status", writer.as_str(), 404, "unknown_subject"),
        ("identities/status", reader.as_str(), 403, "forbidden"),
        ("identities/status", "", 403, "forbidden"),
        ("identities/get-status", reader.as_str(), 404, "unknown_subject"),
        ("identities/get-status", writer.as_str(), 404, "unknown_subject"),
    ] {
        let (status, result) = identity_request(&host, key, op, unknown.clone()).await;
        assert_eq!(status, code);
        assert_eq!(result["error"], err);
    }
    let missing = post(&host, "/api/internal/identity/not-an-operation", "", String::new()).await;
    assert_eq!(missing.status, 404);
    assert!(!missing.body.contains("unknown_subject"));
    let client = identity_client(&db, &reader, &id(), host);
    let (status, result) = identity_request(&client, &reader, "identities/get-status", unknown).await;
    assert_eq!(status, 404);
    assert_ne!(result["error"], "unknown_subject");
}
