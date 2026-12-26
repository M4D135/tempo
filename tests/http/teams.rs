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

const PLAN: &str = "/planning-equipe";
impl LeaveCase {
    async fn scenario(&self, action: &str) -> String {
        let r = post(
            &self.app,
            PLAN,
            &self.manager_cookie,
            format!(
                "action={action}&teamId={}&startDate=2031-02-03&endDate=2031-02-09&configVersion=1&name=Essai",
                self.org
            ),
        )
        .await;
        assert_eq!(r.status, 303);
        r.headers[header::LOCATION].to_str().unwrap().split("brouillon=").last().unwrap().to_owned()
    }
    async fn planning(&self, id: &str, version: i32, params: &str) -> Reply {
        post(
            &self.app,
            PLAN,
            &self.manager_cookie,
            format!("teamId={}&draftId={id}&version={version}&{params}", self.org),
        )
        .await
    }
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn publish_after_simulation_rechecks_inputs_and_replaces_once() {
    let t = LeaveCase::new().await;
    let first = "2031-02-03";
    assert_eq!(t.save_schedule(first, 0).await.status, 303);
    assert_eq!(t.assign(first).await.status, 303);
    let id = t.scenario("generate").await;
    let view = format!("{PLAN}?equipe={}&debut={first}&fin=2031-02-09&brouillon={id}", t.org);
    let manager = get(&t.app, &view, &t.manager_cookie).await;
    assert_eq!(manager.status, 200);
    assert!(
        manager.body.contains("Essai")
            && manager.body.contains("12:00")
            && manager.body.contains("Simuler avant publication")
    );
    let staff = get(&t.app, &view, &t.cookie).await;
    assert_eq!(staff.status, 200);
    assert!(!staff.body.contains("Essai") && !staff.body.contains("12:00"));
    assert_eq!(post(&t.app, PLAN, &t.cookie, format!("action=simulate&draftId={id}&version=1")).await.status, 403);
    let active = || {
        sqlx::query_scalar::<_, i64>(r#"SELECT count(*) FROM "TeamShift" WHERE active AND "organizationId"=$1"#)
            .bind(&t.org)
            .fetch_one(&t.db)
    };
    let simulate = || t.planning(&id, 1, "action=simulate");
    let preview = simulate().await;
    let publish = |p: &Reply| {
        format!("action=publish&simulationHash={}&exceptionReason=Renfort+disponible", hidden(p, "simulationHash"))
    };
    let stale = publish(&preview);
    assert_eq!(active().await.unwrap(), 0);
    sqlx::query(r#"UPDATE "TeamCycleAssignment" SET version=version+1 WHERE "organizationId"=$1"#)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    assert_eq!(t.planning(&id, 1, &stale).await.status, 409);
    let ok = publish(&simulate().await);
    let (a, b) = tokio::join!(t.planning(&id, 1, &ok), t.planning(&id, 1, &ok));
    let mut codes = [a.status, b.status];
    codes.sort();
    assert_eq!(codes, [303, 409]);
    assert_eq!(active().await.unwrap(), 5);
    assert!(get(&t.app, &view, &t.cookie).await.body.contains("12:00"));
    let equity = format!("{PLAN}/equite?equipe={}&debut={first}&fin=2031-02-09", t.org);
    assert_eq!(get(&t.app, &equity, &t.cookie).await.status, 403);
    let load = get(&t.app, &equity, &t.manager_cookie).await;
    assert_eq!(load.status, 200);
    assert!(load.body.contains("32,5 h") && load.body.contains("100,0 %"));
    assert_eq!(get(&t.app, &equity.replace("2031-02-09", "2032-03-01"), &t.manager_cookie).await.status, 422);
    let first_copy = t.scenario("copy").await;
    let second = t.scenario("copy").await;
    let ok = publish(&t.planning(&first_copy, 1, "action=simulate").await);
    assert_eq!(t.planning(&first_copy, 1, &ok).await.status, 303);
    assert_eq!(active().await.unwrap(), 5);
    let changed = t.planning(&second, 1, "action=simulate").await;
    assert_eq!(changed.status, 409);
    assert_eq!(changed.json()["code"], "published_source_changed");
    assert_eq!(t.planning(&second, 1, "action=archive").await.status, 303);
    assert_eq!(t.planning(&second, 2, "action=restore").await.status, 303);
    assert_eq!(t.planning(&second, 3, "action=rename&name=Copie").await.status, 303);
    let notices: i64 =
        sqlx::query_scalar(r#"SELECT count(*) FROM "Notification" WHERE type='planning_published' AND "userId"=$1"#)
            .bind(&t.owner)
            .fetch_one(&t.db)
            .await
            .unwrap();
    assert_eq!(notices, 2);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn shift_custom_breaks_replacement_and_warning_confirmation() {
    let t = LeaveCase::new().await;
    let first = "2031-02-03";
    assert_eq!(t.save_schedule(first, 0).await.status, 303);
    assert_eq!(t.assign(first).await.status, 303);
    let id = t.scenario("generate").await;
    let shift: String =
        sqlx::query_scalar(r#"SELECT id FROM "TeamShift" WHERE "organizationId"=$1 AND "draftId"=$2 AND date=$3"#)
            .bind(&t.org)
            .bind(&id)
            .bind(first)
            .fetch_one(&t.db)
            .await
            .unwrap();
    let preview = t.planning(&id, 1, "action=simulate").await;
    assert_eq!(preview.status, 200);
    let edit = t.planning(&id, 1, &format!("action=edit&shiftId={shift}")).await;
    assert!(edit.status == 200 && edit.body.contains("12:00/30"));
    let change = |user: &str| {
        format!(
            "action=saveShift&shiftId={shift}&userId={user}&date={first}&slotCode=AM&positionCode=GENERAL&customTiming=1&start=21%3A30&end=05%3A00&nextDay=on&breakMinutes=20&breaks=%2B01%3A00%2F20"
        )
    };
    assert_eq!(t.planning(&id, 1, &change(&t.manager)).await.status, 403);
    sqlx::query(r#"UPDATE "User" SET "primaryTeamId"=$1 WHERE id=$2"#)
        .bind(&t.org)
        .bind(&t.manager)
        .execute(&t.db)
        .await
        .unwrap();
    let suggestions = t.planning(&id, 1, &format!("action=replace&shiftId={shift}")).await;
    assert!(suggestions.status == 200 && suggestions.body.contains("Marie Test"));
    let op = change(&t.owner);
    assert_eq!(t.planning(&id, 1, &op.replace(first, "2031-02-10")).await.status, 422);
    assert_eq!(t.planning(&id, 1, &op.replace("%2B01", "%2B09")).await.status, 422);
    assert_eq!(t.planning(&id, 1, &op).await.status, 303);
    let updated = t.planning(&id, 2, &format!("action=edit&shiftId={shift}")).await;
    assert!(updated.status == 200 && updated.body.contains("+01:00/20"));
    let flag: bool = sqlx::query_scalar(r#"SELECT "simulationHash" IS NULL FROM "TeamPlanningDraft" WHERE id=$1"#)
        .bind(&id)
        .fetch_one(&t.db)
        .await
        .unwrap();
    assert!(flag);
    assert_eq!(
        t.planning(&id, 1, &format!("action=publish&simulationHash={}", hidden(&preview, "simulationHash")))
            .await
            .status,
        409
    );
    assert_eq!(t.planning(&id, 2, &format!("action=removeShift&shiftId={shift}")).await.status, 303);
    let add = format!("action=saveShift&userId={}&date={first}&slotCode=AM&positionCode=GENERAL", t.manager);
    assert_eq!(t.planning(&id, 3, &add).await.status, 303);
    let added: String = sqlx::query_scalar(r#"SELECT id FROM "TeamShift" WHERE "draftId"=$1 AND "userId"=$2"#)
        .bind(&id)
        .bind(&t.manager)
        .fetch_one(&t.db)
        .await
        .unwrap();
    assert_eq!(t.planning(&id, 4, &format!("action=removeShift&shiftId={added}")).await.status, 303);
    let preview = t.planning(&id, 5, "action=simulate").await;
    assert!(preview.body.contains("Avertissement"));
    let publish = format!("action=publish&simulationHash={}", hidden(&preview, "simulationHash"));
    assert_eq!(t.planning(&id, 5, &publish).await.status, 422);
    assert_eq!(t.planning(&id, 5, &format!("{publish}&exceptionReason=Renfort+sur+place")).await.status, 303);
    let cfg = format!("{}&confirm=true", schedule("2031-02-04", 1).replace("Journ%C3%A9e", "Matin"));
    assert_eq!(post(&t.app, &t.organization_path(), &t.manager_cookie, cfg).await.status, 303);
    let view = format!("{PLAN}?equipe={}&debut={first}&fin=2031-02-09", t.org);
    let staff = get(&t.app, &view, &t.cookie).await;
    assert!(
        staff.status == 200
            && staff.body.contains("Journée")
            && !staff.body.contains("Matin")
            && !staff.body.contains("Couverture du planning publié")
    );
    let manager = get(&t.app, &view, &t.manager_cookie).await;
    assert!(
        manager.status == 200
            && manager.body.contains("Couverture du planning publié")
            && manager.body.contains("Avertissement")
    );
}
