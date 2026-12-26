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

fn schedule(day: &str, head: i32) -> String {
    format!(
        "action=revision&expectedVersion={head}&effectiveFrom={day}&mode=CYCLE&timezone=Europe%2FParis&cycle.anchor={day}&cycle.days=AM+AM+AM+AM+AM+-+-&coverageWeekdays=1&coverageWeekdays=2&coverageWeekdays=3&coverageWeekdays=4&coverageWeekdays=5&coverageMode=WARN&minRestMinutes=660&maxWeekMinutes=2880&slotCount=2&s0.code=AM&s0.label=Journ%C3%A9e&s0.from=09%3A00&s0.to=16%3A00&s0.breaks=12%3A00%2F30&positionCount=2&p0.code=GENERAL&p0.label=Accueil&p0.min0=1&cycleCount=1&overrideCount=1"
    )
}
impl LeaveCase {
    fn organization_path(&self) -> String {
        format!("/admin/equipes/{}/organisation", self.org)
    }
    async fn save_schedule(&self, day: &str, head: i32) -> Reply {
        post(&self.app, &self.organization_path(), &self.manager_cookie, schedule(day, head)).await
    }
    async fn assign(&self, day: &str) -> Reply {
        post(
            &self.app,
            &self.organization_path(),
            &self.manager_cookie,
            format!("action=assignment&userId={}&startDate={day}&positionCode=GENERAL&offset=0", self.owner),
        )
        .await
    }
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn revisions_require_confirmation_and_assignment_dates_are_exclusive() {
    let t = LeaveCase::new().await;
    let path = t.organization_path();
    assert_eq!(get(&t.app, &path, &t.cookie).await.status, 403);
    let initial = get(&t.app, &path, &t.manager_cookie).await;
    assert!(initial.status == 200 && initial.body.contains("Créneaux et pauses"));
    let first = "2031-02-03";
    let (a, b) = tokio::join!(t.save_schedule(first, 0), t.save_schedule(first, 0));
    let mut codes = [a.status, b.status];
    codes.sort();
    assert_eq!(codes, [303, 409]);
    let data: Value =
        sqlx::query_scalar(r#"SELECT settings FROM "TeamPlanningConfig" WHERE "organizationId"=$1 AND version=1"#)
            .bind(&t.org)
            .fetch_one(&t.db)
            .await
            .unwrap();
    assert_eq!(data["slots"][0]["breakMinutes"], 30);
    assert_eq!(data["coverageWeekdays"], serde_json::json!([1, 2, 3, 4, 5]));
    assert_eq!(t.assign("2020-01-01").await.status, 422);
    let (a, b) = tokio::join!(t.assign(first), t.assign(first));
    let mut codes = [a.status, b.status];
    codes.sort();
    assert_eq!(codes, [303, 409]);
    let shifted = t.save_schedule("2031-02-10", 1).await;
    assert!(shifted.status == 409 && shifted.body.contains("décale 1 affectation"));
    assert_eq!(
        post(&t.app, &path, &t.manager_cookie, format!("{}&confirm=true", schedule("2031-02-10", 1))).await.status,
        303
    );
    let earlier = t.save_schedule("2031-02-05", 2).await;
    assert!(earlier.status == 409 && earlier.body.contains("déjà programmée"));
    let cfg = get(&t.app, &format!("{path}?date=2031-02-10"), &t.manager_cookie).await;
    assert!(cfg.status == 200 && cfg.body.contains("Version 2") && cfg.body.contains("12:00/30"));
}
