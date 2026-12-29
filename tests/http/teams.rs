use super::*;

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn one_owner_after_competing_transfers_and_claims() {
    let t = LeaveCase::new().await;
    let (a, ca) = t.other_manager().await;
    let (b, cb) = t.other_manager().await;
    let other = LeaveCase::new().await;
    let path = "/mes-equipes";
    let restricted = get(&t.app, path, &t.cookie).await;
    assert_eq!(restricted.status, 307);
    assert_eq!(restricted.headers[header::LOCATION], "/accueil");
    assert_eq!(post(&t.app, path, &t.cookie, format!("action=claim&teamId={}", t.org)).await.status, 403);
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

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn cycle_assignment_denials_and_stale_edit_preserve_the_last_audited_version() {
    let t = LeaveCase::new().await;
    let other = LeaveCase::new().await;
    let path = t.organization_path();
    assert_eq!(t.save_schedule("2031-02-03", 0).await.status, 303);
    let form = |user: &str, offset: i32| {
        format!("action=assignment&userId={user}&startDate=2031-02-10&positionCode=GENERAL&offset={offset}")
    };
    let save = |params| post(&t.app, &path, &t.manager_cookie, params);
    assert_eq!(post(&t.app, &path, &t.cookie, form(&t.owner, 0)).await.status, 403);
    assert_eq!(save(form(&other.owner, 0)).await.status, 403);
    assert_eq!(save(form(&t.owner, 7)).await.status, 422);
    assert_eq!(save(form(&t.owner, 0) + "&endDate=2031-02-09").await.status, 422);
    assert_eq!(save(form(&t.owner, 0).replace("GENERAL", "UNKNOWN")).await.json()["code"], "unknown_position");
    let rows = || {
        sqlx::query_as::<_, (String, String, i32, i32)>(
            r#"SELECT id,"userId","offset",version FROM "TeamCycleAssignment" WHERE "organizationId" IN ($1,$2)"#,
        )
        .bind(&t.org)
        .bind(&other.org)
        .fetch_all(&t.db)
    };
    assert!(rows().await.unwrap().is_empty());
    assert_eq!(save(form(&t.owner, 6)).await.status, 303);
    let current = rows().await.unwrap();
    let id = &current[0].0;
    assert_eq!(current, [(id.clone(), t.owner.clone(), 6, 1)]);
    let edit = |offset| save(form(&t.owner, offset) + &format!("&id={id}&expectedVersion=1"));
    assert_eq!(edit(2).await.status, 303);
    let replay = edit(3).await;
    assert_eq!(replay.status, 409);
    assert_eq!(replay.json()["code"], "stale_assignment");
    assert_eq!(rows().await.unwrap(), [(id.clone(), t.owner.clone(), 2, 2)]);
    let events = sqlx::query_as::<_, (String, String, String, String)>(
        r#"SELECT "organizationId","actorId","subjectId",data->>'assignmentId' FROM "AuditEvent"
           WHERE "organizationId" IN ($1,$2) AND action='planning_cycle_assigned'"#,
    )
    .bind(&t.org)
    .bind(&other.org)
    .fetch_all(&t.db)
    .await
    .unwrap();
    assert_eq!(events, vec![(t.org.clone(), t.manager.clone(), t.org.clone(), id.clone()); 2]);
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
    let path = format!("{PLAN}?equipe={}&debut={first}&fin=2031-02-09", t.org);
    let unconfigured = get(&t.app, &path, &t.manager_cookie).await;
    assert_eq!(unconfigured.status, 200);
    assert!(unconfigured.body.contains("Définissez d’abord les horaires"));
    assert!(!unconfigured.body.contains(r#"value="generate""#));
    assert_eq!(t.save_schedule(first, 0).await.status, 303);
    assert_eq!(t.assign(first).await.status, 303);
    let id = t.scenario("generate").await;
    let view = format!("{PLAN}?equipe={}&debut={first}&fin=2031-02-09&brouillon={id}", t.org);
    let manager = get(&t.app, &view, &t.manager_cookie).await;
    assert_eq!(manager.status, 200);
    assert!(manager.body.contains(r#"value="generate""#));
    assert!(!manager.body.contains("Définissez d’abord les horaires"));
    assert_eq!(manager.body.matches("data-draft-shift=").count(), 5);
    assert!(manager.body.contains("Vue compacte"));
    assert!(
        manager.body.contains("Essai")
            && manager.body.contains("12:00")
            && manager.body.contains("Simuler avant publication")
    );
    let staff = get(&t.app, &view, &t.cookie).await;
    assert_eq!(staff.status, 200);
    assert!(!staff.body.contains("Essai") && !staff.body.contains("12:00"));
    assert!(!staff.body.contains("data-draft-shift"));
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
    let home = get(&t.app, "/accueil", &t.cookie).await;
    assert_eq!(home.status, 200);
    assert_eq!(home.body.matches("09:00 → 16:00").count(), 4);
    let equity = format!("{PLAN}/equite?equipe={}&debut={first}&fin=2031-02-09", t.org);
    assert_eq!(get(&t.app, &equity, &t.cookie).await.status, 403);
    let load = get(&t.app, &equity, &t.manager_cookie).await;
    assert_eq!(load.status, 200);
    assert!(load.body.contains("Charge / rythme") && load.body.contains("Capacité · 32,5 h"));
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

const EXCHANGES: &str = "/planning-equipe/echanges";
struct Pair {
    t: LeaveCase,
    peer: String,
    cookie: String,
    first: String,
    second: String,
}
impl Pair {
    async fn new() -> Self {
        let t = LeaveCase::new().await;
        assert_eq!(t.save_schedule("2031-02-03", 0).await.status, 303);
        assert_eq!(t.assign("2031-02-03").await.status, 303);
        let id = t.scenario("generate").await;
        let (peer, cookie) = t.other_manager().await;
        sqlx::query(r#"UPDATE "User" SET "primaryTeamId"=$1 WHERE id=$2"#)
            .bind(&t.org)
            .bind(&peer)
            .execute(&t.db)
            .await
            .unwrap();
        let ids = sqlx::query_scalar::<_, String>(
            r#"SELECT id FROM "TeamShift" WHERE "organizationId"=$1 AND "draftId"=$2 ORDER BY date"#,
        )
        .bind(&t.org)
        .bind(&id)
        .fetch_all(&t.db)
        .await
        .unwrap();
        let first = ids[0].clone();
        let second = ids[1].clone();
        let update =
            format!("action=saveShift&shiftId={second}&userId={peer}&date=2031-02-04&slotCode=AM&positionCode=GENERAL");
        assert_eq!(t.planning(&id, 1, &update).await.status, 303);
        let preview = t.planning(&id, 2, "action=simulate").await;
        let publish = format!(
            "action=publish&simulationHash={}&exceptionReason=Renfort+sur+place",
            hidden(&preview, "simulationHash")
        );
        assert_eq!(t.planning(&id, 2, &publish).await.status, 303);
        Self { t, peer, cookie, first, second }
    }
    fn view(&self) -> String {
        format!(
            "{EXCHANGES}?equipe={}&debut=2031-02-03&fin=2031-02-09&offre={}&service={}",
            self.t.org, self.first, self.first
        )
    }
    async fn call(&self, cookie: &str, params: &str) -> Reply {
        post(&self.t.app, EXCHANGES, cookie, format!("teamId={}&{params}", self.t.org)).await
    }
    async fn propose(&self) -> Reply {
        self.call(&self.t.cookie,&format!("action=propose&offeredShiftId={}&offeredVersion=1&requestedShiftId={}&requestedVersion=2&message=Vendredi+libre",self.first,self.second)).await
    }
    async fn current(&self) -> (String, String, i32) {
        sqlx::query_as(r#"SELECT id,status::text,version FROM "ShiftSwapRequest" WHERE "organizationId"=$1 ORDER BY "createdAt" DESC LIMIT 1"#).bind(&self.t.org).fetch_one(&self.t.db).await.unwrap()
    }
    async fn owners(&self) -> Vec<String> {
        sqlx::query_scalar(
            r#"SELECT "userId" FROM "TeamShift" WHERE "organizationId"=$1 AND active AND id IN ($2,$3) ORDER BY date"#,
        )
        .bind(&self.t.org)
        .bind(&self.first)
        .bind(&self.second)
        .fetch_all(&self.t.db)
        .await
        .unwrap()
    }
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn swap_requires_peer_and_independent_manager_and_is_atomic() {
    let p = Pair::new().await;
    let t = &p.t;
    let page = get(&t.app, &p.view(), &t.cookie).await;
    assert_eq!(page.status, 200);
    assert!(
        page.body.contains("Proposer cet échange")
            && !page.body.contains("Préparer un remplacement")
            && !page.body.contains("id=\"replacement\"")
    );
    let (a, b) = tokio::join!(p.propose(), p.propose());
    let mut codes = [a.status, b.status];
    codes.sort();
    assert_eq!(codes, [303, 409]);
    let (id, status, v) = p.current().await;
    assert_eq!(status, "PEER_PENDING");
    assert_eq!(v, 1);
    let peer = get(&t.app, &p.view(), &p.cookie).await;
    assert!(peer.status == 200 && peer.body.contains("Vendredi libre") && peer.body.contains("peer_accept"));
    let accept = format!("action=peer_accept&id={id}&version=1");
    assert_eq!(p.call(&t.cookie, &accept).await.status, 403);
    assert_eq!(p.call(&p.cookie, &accept).await.status, 303);
    assert_eq!(p.current().await.1, "MANAGER_PENDING");
    assert_eq!(p.owners().await, [t.owner.clone(), p.peer.clone()]);
    let approve = format!("action=manager_approve&id={id}&version=2");
    assert_eq!(p.call(&p.cookie, &approve).await.status, 403);
    let (a, b) = tokio::join!(p.call(&t.manager_cookie, &approve), p.call(&t.manager_cookie, &approve));
    let mut codes = [a.status, b.status];
    codes.sort();
    assert_eq!(codes, [303, 409]);
    assert_eq!(p.current().await.1, "APPROVED");
    assert_eq!(p.owners().await, [p.peer.clone(), t.owner.clone()]);
    let n: i64 = sqlx::query_scalar(
        r#"SELECT count(*) FROM "Notification" n JOIN "User" u ON u.id=n."userId" WHERE n.type='planning_swap_approved' AND u."organizationId"=$1"#,
    )
    .bind(&t.org)
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert_eq!(n, 2);
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn swap_read_only_stale_response_and_expiry_replay() {
    let p = Pair::new().await;
    let t = &p.t;
    assert_eq!(p.propose().await.status, 303);
    let (id, _, _) = p.current().await;
    sqlx::query(r#"UPDATE "TeamShift" SET version=version+1 WHERE id=$1"#).bind(&p.first).execute(&t.db).await.unwrap();
    let peer = get(&t.app, &p.view(), &p.cookie).await;
    assert!(peer.body.contains("Échange expiré"));
    assert_eq!(p.current().await.1, "PEER_PENDING");
    assert_eq!(p.call(&p.cookie, &format!("action=peer_accept&id={id}&version=1")).await.status, 409);
    assert_eq!(p.current().await.1, "STALE");
    let r = p
        .call(
            &t.cookie,
            &format!(
                "action=propose&offeredShiftId={}&offeredVersion=2&requestedShiftId={}&requestedVersion=2",
                p.first, p.second
            ),
        )
        .await;
    assert_eq!(r.status, 303);
    let cfg = config(&test_url(), "300");
    let at = "2031-02-03T08:00:00Z".parse().unwrap();
    let r = tempo::web::swap_expiry_job(&cfg, at).await.unwrap();
    assert_eq!(r["invalidated"], 1);
    assert_eq!(p.current().await.1, "STALE");
    let r = tempo::web::swap_expiry_job(&cfg, at).await.unwrap();
    assert_eq!(r["invalidated"], 0);
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn swap_replacement_rechecks_membership_and_expires_related_requests() {
    let p = Pair::new().await;
    let t = &p.t;
    let (third, third_cookie) = t.other_manager().await;
    sqlx::query(r#"UPDATE "User" SET "primaryTeamId"=$1 WHERE id=$2"#)
        .bind(&t.org)
        .bind(&third)
        .execute(&t.db)
        .await
        .unwrap();
    assert_eq!(p.propose().await.status, 303);
    let observer = get(&t.app, &p.view(), &third_cookie).await;
    assert!(!observer.body.contains("Vendredi libre"));
    let form = get(&t.app, &p.view(), &t.manager_cookie).await;
    assert!(form.body.contains("Préparer un remplacement"));
    for field in ["shiftId", "teamId", "candidateId"] {
        assert!(form.body.contains(&format!("name=\"{field}\"")))
    }
    let details = format!("shiftId={}&candidateId={third}&version=1", p.first);
    let suggestion = p.call(&t.manager_cookie, &format!("action=suggest&{details}")).await;
    assert_eq!(suggestion.status, 200);
    assert!(suggestion.body.contains("Historique du") && suggestion.body.contains("Confirmer le remplacement"));
    let preview = format!("action=preview&{details}");
    assert_eq!(p.call(&t.cookie, &preview).await.status, 403);
    assert_eq!(p.call(&t.manager_cookie, &preview).await.status, 200);
    let op = format!("action=replace&{details}");
    sqlx::query(r#"UPDATE "User" SET "primaryTeamId"=NULL WHERE id=$1"#).bind(&third).execute(&t.db).await.unwrap();
    assert_eq!(p.call(&t.manager_cookie, &op).await.status, 422);
    sqlx::query(r#"UPDATE "User" SET "primaryTeamId"=$1 WHERE id=$2"#)
        .bind(&t.org)
        .bind(&third)
        .execute(&t.db)
        .await
        .unwrap();
    assert_eq!(p.call(&t.manager_cookie, &op).await.status, 303);
    assert_eq!(p.call(&t.manager_cookie, &op).await.status, 409);
    assert_eq!(p.owners().await, [third, p.peer.clone()]);
    assert_eq!(p.current().await.1, "STALE");
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn logbook_versions_require_team_readers_and_survive_deactivation() {
    let t = LeaveCase::new().await;
    let (stranger, stranger_cookie) = t.other_manager().await;
    sqlx::query(r#"INSERT INTO "UserPermissionOverride"(id,"userId",permission,effect,"updatedAt") VALUES($1,$1,'calendar.view.all','ALLOW',now())"#).bind(&stranger).execute(&t.db).await.unwrap();
    let path = "/releve";
    let view = format!("{path}?teamId={}&date=2031-02-03", t.org);
    let send = |cookie, data: &str| post(&t.app, path, cookie, format!("teamId={}&workDate=2031-02-03&{data}", t.org));
    let manage = |data: &str| send(&t.manager_cookie, data);
    let write = "action=save&title=Essai&instructions=Consigne+matinale&incidents=&followUp=";
    assert_eq!(manage(write).await.status, 403);
    sqlx::query(r#"INSERT INTO "OrganizationFeatureConfig"(id,"organizationId","values","updatedAt") VALUES($1,$1,'{"shift_handovers":true}',now())"#).bind(&t.org).execute(&t.db).await.unwrap();
    assert_eq!(send(&t.cookie, write).await.status, 403);
    assert_eq!(manage(&format!("{write}&slotCode=ABSENT")).await.status, 422);
    let saved = manage(write).await;
    assert_eq!(saved.status, 303);
    let id = saved.headers[header::LOCATION].to_str().unwrap().split("#releve-").last().unwrap();
    let draft = get(&t.app, &view, &t.cookie).await;
    assert_eq!(draft.status, 200);
    assert!(!draft.body.contains("Consigne matinale"));
    let publish = format!("action=publish&id={id}&expectedVersion=1");
    let (a, b) = tokio::join!(manage(&publish), manage(&publish));
    assert_eq!([a.status, b.status], [303, 303]);
    let n: i64 = sqlx::query_scalar(
        r#"SELECT count(*) FROM "Notification" WHERE type='shift_handover_published' AND "userId"=$1"#,
    )
    .bind(&t.owner)
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert_eq!(n, 1);
    let published = get(&t.app, &view, &t.cookie).await;
    assert_eq!(published.status, 200);
    assert!(published.body.contains("Consigne matinale"));
    let revision = hidden(&published, "revisionId");
    let hash = hidden(&published, "digest");
    let expected=Sha256::digest(br#"{"title":"Essai","instructions":"Consigne matinale","incidents":"","followUp":"","slotCode":null,"slotLabel":null}"#);
    assert_eq!(hash, format!("{expected:x}"));
    let read = format!("action=acknowledge&revisionId={revision}&digest={hash}");
    assert_eq!(get(&t.app, &view, &stranger_cookie).await.status, 403);
    assert_eq!(send(&stranger_cookie, &read).await.status, 403);
    assert_eq!(send(&t.cookie, &format!("{read}x")).await.status, 409);
    let (a, b) = tokio::join!(send(&t.cookie, &read), send(&t.cookie, &read));
    assert_eq!([a.status, b.status], [303, 303]);
    let current = get(&t.app, &view, &t.manager_cookie).await;
    assert!(current.status == 200 && current.body.contains("Lectures confirmées (1)"));
    assert_eq!(manage(&format!("{write}&id={id}&expectedVersion=1")).await.status, 303);
    assert_eq!(manage(&publish).await.status, 409);
    sqlx::query(
        r#"UPDATE "OrganizationFeatureConfig" SET "values"='{"shift_handovers":false}' WHERE "organizationId"=$1"#,
    )
    .bind(&t.org)
    .execute(&t.db)
    .await
    .unwrap();
    let withdraw = format!("action=withdraw&revisionId={revision}");
    assert_eq!(send(&t.cookie, &withdraw).await.status, 403);
    assert_eq!(manage(&withdraw).await.status, 303);
    assert_eq!(manage(&withdraw).await.status, 409);
    assert_eq!(send(&t.cookie, &read).await.status, 404);
    assert!(!get(&t.app, &view, &t.cookie).await.body.contains("Consigne matinale"));
    let (count,leak):(i64,bool)=sqlx::query_as(r#"SELECT count(*) FILTER(WHERE action='shift_handover.read'),bool_or(data::text LIKE '%matinale%') FROM "AuditEvent" WHERE "organizationId"=$1 AND "subjectId"=$2"#).bind(&t.org).bind(id).fetch_one(&t.db).await.unwrap();
    assert_eq!((count, leak), (1, false));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn rotation_group_all_or_none_and_dated_secondary_member() {
    let t = LeaveCase::new().await;
    assert_eq!(t.save_schedule("2031-02-03", 0).await.status, 303);
    assert_eq!(t.assign("2031-02-10").await.status, 303);
    let path = format!("/admin/equipes/{}/rotations", t.org);
    let call = |data: &str| post(&t.app, &path, &t.manager_cookie, data.to_owned());
    let (other, _) = t.other_manager().await;
    let save = format!("action=save&name=Garde&active=on&userIds={}&userIds={other}", t.owner);
    assert_eq!(get(&t.app, &path, &t.cookie).await.status, 403);
    assert_eq!(call(&save).await.status, 403);
    sqlx::query(r#"INSERT INTO "TeamMembership"(id,"teamId","userId","startDate","endDate") VALUES($2,$1,$2,'2031-02-03','2031-02-09')"#).bind(&t.org).bind(&other).execute(&t.db).await.unwrap();
    assert_eq!(call(&save).await.status, 303);
    assert_eq!(call(&save.replace("Garde", "GARDE")).await.status, 409);
    let group: String = sqlx::query_scalar(r#"SELECT id FROM "TeamRotationGroup" WHERE "organizationId"=$1"#)
        .bind(&t.org)
        .fetch_one(&t.db)
        .await
        .unwrap();
    let apply = format!(
        "action=apply&groupId={group}&expectedVersion=1&configVersion=1&startDate=2031-02-03&firstCycleDay=2&positionCode=GENERAL"
    );
    assert_eq!(post(&t.app, &path, &t.cookie, apply.clone()).await.status, 403);
    let foreign = LeaveCase::new().await;
    assert_eq!(call(&save.replace(&other, &foreign.owner)).await.status, 403);
    let other_team = format!("/admin/equipes/{}/rotations", foreign.org);
    assert_eq!(post(&t.app, &other_team, &t.manager_cookie, apply.clone()).await.status, 404);
    assert_eq!(call(&apply.replace("expectedVersion=1", "expectedVersion=2")).await.status, 409);
    assert_eq!(call(&apply.replace("configVersion=1", "configVersion=2")).await.status, 409);
    assert_eq!(call(&apply.replace("firstCycleDay=2", "firstCycleDay=0")).await.status, 422);
    assert_eq!(call(&apply).await.status, 403);
    sqlx::query(r#"UPDATE "TeamMembership" SET "endDate"='2031-02-10' WHERE id=$1"#)
        .bind(&other)
        .execute(&t.db)
        .await
        .unwrap();
    assert_eq!(call(&format!("{apply}&endDate=2031-02-10")).await.status, 409);
    let assigned = || {
        sqlx::query_scalar::<_,i64>(r#"SELECT count(*) FROM "TeamCycleAssignment" WHERE "organizationId"=$1 AND "rotationApplicationId" IS NOT NULL AND "offset"=1"#).bind(&t.org).fetch_one(&t.db)
    };
    assert_eq!(assigned().await.unwrap(), 0);
    let ok = format!("{apply}&endDate=2031-02-09");
    let (a, b) = tokio::join!(call(&ok), call(&ok));
    let mut codes = [a.status, b.status];
    codes.sort();
    assert_eq!(codes, [303, 409]);
    let audit = sqlx::query_scalar::<_, String>(
        r#"SELECT action FROM "AuditEvent" WHERE "organizationId" IN ($1,$2)
             AND action LIKE 'rotation_group.%' ORDER BY action"#,
    )
    .bind(&t.org)
    .bind(&foreign.org)
    .fetch_all(&t.db)
    .await
    .unwrap();
    assert_eq!(audit, ["rotation_group.applied", "rotation_group.created"]);
    let state = sqlx::query_as::<_, (String, String, i32)>(
        r#"SELECT "organizationId","teamId",version FROM "TeamRotationGroup" WHERE "organizationId" IN ($1,$2)"#,
    )
    .bind(&t.org)
    .bind(&foreign.org)
    .fetch_all(&t.db)
    .await
    .unwrap();
    assert_eq!(state, [(t.org.clone(), t.org.clone(), 2)]);
    assert_eq!(assigned().await.unwrap(), 2);
    sqlx::query(r#"DELETE FROM "TeamMembership" WHERE id=$1"#).bind(&other).execute(&t.db).await.unwrap();
    assert_eq!(call(&format!("{save}&id={group}&expectedVersion=2")).await.status, 403);
    assert_eq!(
        call(&format!("{}&id={group}&expectedVersion=2", save.replace("active=on&", "").replace("Garde", "Archive")))
            .await
            .status,
        303
    );
    let report = get(&t.app, &path, &t.manager_cookie).await;
    assert_eq!(report.status, 200);
    assert!(report.body.contains("Ancien membre") && report.body.contains("Garde") && report.body.contains("Archive"));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn setup_steps_share_their_forms_and_evaluate_the_selected_date() {
    let t = LeaveCase::new().await;
    let base = format!("/admin/equipes/{}/configuration", t.org);
    assert_eq!(get(&t.app, &base, &t.cookie).await.status, 403);
    t.clock_policy().await;
    let first = "2031-02-03";
    assert_eq!(t.save_schedule(first, 0).await.status, 303);
    assert_eq!(t.assign(first).await.status, 303);
    for (step, part) in [
        ("tools", "expectedOrganizationVersion"),
        ("schedule", "Créneaux et pauses"),
        ("rotations", "Créer un groupe"),
        ("attendance", "reminderDelayMinutes"),
        ("review", "Planning à préparer et publier"),
    ] {
        let r = get(&t.app, &format!("{base}?step={step}&date={first}"), &t.manager_cookie).await;
        assert_eq!(r.status, 200, "{step}");
        assert!(r.body.contains(part) && r.body.contains("Étapes de configuration"), "{step}");
    }
    let old = get(&t.app, &format!("{base}?step=review&date=2031-02-02"), &t.manager_cookie).await;
    assert!(old.body.contains("Définir les horaires en premier"));
    let id = t.scenario("generate").await;
    let preview = t.planning(&id, 1, "action=simulate").await;
    let op = format!(
        "action=publish&simulationHash={}&exceptionReason=Renfort+sur+place",
        hidden(&preview, "simulationHash")
    );
    assert_eq!(t.planning(&id, 1, &op).await.status, 303);
    let r = get(&t.app, &format!("{base}?step=review&date={first}"), &t.manager_cookie).await;
    assert!(r.body.contains("Planning publié à cette date"));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn team_admin_membership_and_editor_scope() {
    let t = LeaveCase::new().await;
    let other = LeaveCase::new().await;
    let (manager, cookie) = t.other_manager().await;
    let base = "/admin/equipes";
    assert_eq!(get(&t.app, base, &t.manager_cookie).await.status, 403);
    t.promote().await;
    let list = get(&t.app, base, &t.manager_cookie).await;
    assert_eq!(list.status, 200);
    assert!(list.body.contains("Exploitation") && !list.body.contains(&other.manager));
    let form = format!(
        "name=Renfort&active=on&color=%235B5BD6&minimumAvailable=2&minimumAvailablePercent=30&coverageThresholdType=PERCENT&coverageMode=WARN&managerId={manager}&continuityOwnerId={}",
        t.owner
    );
    let save = |s: &str| post(&t.app, base, &t.manager_cookie, s.to_owned());
    assert_eq!(save(&form.replace(&manager, &other.manager)).await.status, 422);
    assert_eq!(save(&format!("{form}&continuityDeputyId={}", t.owner)).await.status, 422);
    assert_eq!(save(&form).await.status, 303);
    let team:String=sqlx::query_scalar(r#"SELECT t.id FROM "Team" t JOIN "DailyMessageConfig" c ON c."teamId"=t.id AND c."organizationId"=t."organizationId" WHERE t."organizationId"=$1 AND t.name='Renfort' AND t."avatarValue" IS NOT NULL"#).bind(&t.org).fetch_one(&t.db).await.unwrap();
    let path = format!("{base}/{team}");
    let avatar = format!("{path}/avatar");
    assert_eq!(get(&t.app, &avatar, &cookie).await.status, 200);
    assert_eq!(get(&t.app, &avatar, &t.cookie).await.status, 404);
    assert_eq!(save(&format!("{form}&teamId={team}")).await.status, 303);
    let edit = get(&t.app, &format!("{base}?modifier={team}"), &t.manager_cookie).await;
    assert!(edit.status == 200 && edit.body.contains("Modifier Renfort"));
    let members = get(&t.app, &path, &t.manager_cookie).await;
    assert_eq!(members.status, 200);
    assert!(!members.body.contains(&format!(r#"name="userId" value="{}""#, t.owner)));
    let all = get(&t.app, &format!("{path}?statut=ALL"), &t.manager_cookie).await;
    assert!(all.body.contains(&format!(r#"name="userId" value="{}""#, t.owner)));
    assert!(!all.body.contains(&other.owner));
    let assign =
        |person: &str, kind: &str| post(&t.app, &path, &t.manager_cookie, format!("userId={person}&kind={kind}"));
    assert_eq!(assign(&other.owner, "PRIMARY").await.status, 404);
    assert_eq!(assign(&t.owner, "SECONDARY&startDate=2031-02-05&endDate=2031-02-03").await.status, 422);
    assert_eq!(assign(&t.owner, "SECONDARY&startDate=2031-02-03&endDate=2031-02-05").await.status, 303);
    let view = get(&t.app, &format!("{path}?statut=SECONDARY"), &t.manager_cookie).await;
    assert_eq!(view.status, 200);
    assert!(view.body.contains("2031-02-03") && !view.body.contains(&other.owner));
    let read = || {
        sqlx::query_as::<_,(Option<String>,i64)>(r#"SELECT "primaryTeamId",(SELECT count(*) FROM "TeamMembership" WHERE "teamId"=$1 AND "userId"=$2) FROM "User" WHERE id=$2"#).bind(&team).bind(&t.owner).fetch_one(&t.db)
    };
    assert_eq!(read().await.unwrap(), (Some(t.org.clone()), 1));
    assert_eq!(assign(&t.owner, "PRIMARY").await.status, 303);
    assert_eq!(read().await.unwrap(), (Some(team.clone()), 0));
    assert_eq!(assign(&t.owner, "SECONDARY").await.status, 303);
    assert_eq!(read().await.unwrap(), (None, 1));
    assert_eq!(assign(&t.owner, "NONE").await.status, 303);
    assert_eq!(read().await.unwrap(), (None, 0));
    let audit:Value=sqlx::query_scalar(r#"SELECT data FROM "AuditEvent" WHERE action='team.membership.update' AND "subjectId"=$1 AND data->'before'->>'kind'='PRIMARY'"#).bind(&t.owner).fetch_one(&t.db).await.unwrap();
    assert_eq!(audit["after"]["kind"], "SECONDARY");
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn editing_team_requires_explicit_choice_for_unavailable_assignments() {
    let t = LeaveCase::new().await;
    t.promote().await;
    let (manager, _) = t.other_manager().await;
    let (deputy, _) = t.other_manager().await;
    let save = |m: &str, owner: &str, d: &str| {
        post(
            &t.app,
            "/admin/equipes",
            &t.manager_cookie,
            format!(
                "teamId={}&name=Renfort&active=on&color=%235B5BD6&minimumAvailable=1&minimumAvailablePercent=30&coverageThresholdType=PERCENT&coverageMode=WARN&managerId={m}&continuityOwnerId={owner}&continuityDeputyId={d}",
                t.org
            ),
        )
    };
    assert_eq!(save(&manager, &t.owner, &deputy).await.status, 303);
    sqlx::query(r#"UPDATE "User" SET role='EMPLOYEE' WHERE id=$1"#).bind(&manager).execute(&t.db).await.unwrap();
    sqlx::query(r#"UPDATE "User" SET status='DISABLED' WHERE id IN ($1,$2)"#)
        .bind(&t.owner)
        .bind(&deputy)
        .execute(&t.db)
        .await
        .unwrap();
    let edit = get(&t.app, &format!("/admin/equipes?modifier={}", t.org), &t.manager_cookie).await;
    assert_eq!(edit.status, 200);
    for (field, id) in [("managerId", &manager), ("continuityOwnerId", &t.owner), ("continuityDeputyId", &deputy)] {
        let start = format!(r#"<select name="{field}">"#);
        let select = edit.body.split_once(&start).unwrap().1.split_once("</select>").unwrap().0;
        assert!(select.contains(&format!(r#"<option value="{id}" selected>Affectation à revoir</option>"#)));
    }
    assert_eq!(edit.body.matches("Le compte affecté ne remplit plus les conditions").count(), 3);
    assert_eq!(save(&manager, &t.owner, &deputy).await.status, 422);
    assert_eq!(save("", &t.owner, &deputy).await.status, 422);
    assert_eq!(save("", "", &deputy).await.status, 422);
    let links = || {
        sqlx::query_as::<_, (Option<String>, i64)>(
            r#"SELECT "managerId",(SELECT count(*) FROM "TeamRuleEditor" WHERE "teamId"=$1) FROM "Team" WHERE id=$1"#,
        )
        .bind(&t.org)
        .fetch_one(&t.db)
    };
    assert_eq!(links().await.unwrap(), (Some(manager.clone()), 2));
    assert_eq!(save("", "", "").await.status, 303);
    assert_eq!(links().await.unwrap(), (None, 0));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn continuity_requires_both_permission_and_an_active_assignment() {
    let t = LeaveCase::new().await;
    let (editor, cookie) = t.other_manager().await;
    let path = "/admin/continuite";
    let save = |cookie| {
        post(
            &t.app,
            path,
            cookie,
            format!(
                "teamId={}&coverageThresholdType=ABSOLUTE&minimumAvailable=3&minimumAvailablePercent=30&coverageMode=BLOCK",
                t.org
            ),
        )
    };
    assert_eq!(save(&t.cookie).await.status, 403);
    assert_eq!(save(&cookie).await.status, 403);
    assert_eq!(save(&t.manager_cookie).await.status, 303);
    sqlx::query(r#"INSERT INTO "TeamRuleEditor"(id,"teamId","userId",role) VALUES($1,$2,$1,'DEPUTY')"#)
        .bind(&editor)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    let panel = get(&t.app, path, &cookie).await;
    assert!(
        panel.status == 200 && panel.body.contains("Suppléant de continuité") && panel.body.contains("Exploitation")
    );
    assert_eq!(save(&cookie).await.status, 303);
    sqlx::query(r#"UPDATE "Team" SET active=false WHERE id=$1"#).bind(&t.org).execute(&t.db).await.unwrap();
    assert_eq!(save(&cookie).await.status, 403);
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn pilotage_only_managed_teams_dated_members_and_current_decisions() {
    let t = LeaveCase::new().await;
    let (other, other_cookie) = t.other_manager().await;
    let path = "/pilotage";
    assert_eq!(get(&t.app, path, &t.cookie).await.status, 403);
    let no_team = get(&t.app, path, &other_cookie).await;
    assert_eq!(no_team.status, 200);
    assert!(no_team.body.contains("Aucune équipe dans votre périmètre"));
    sqlx::query(
        r#"INSERT INTO "Team"(id,"organizationId",name,"managerId") VALUES ($1,$2,'Transport hors périmètre',$1)"#,
    )
    .bind(&other)
    .bind(&t.org)
    .execute(&t.db)
    .await
    .unwrap();
    sqlx::query(r#"UPDATE "User" SET "primaryTeamId"=$1,"displayName"='Hugo Martin' WHERE id=$1"#)
        .bind(&other)
        .execute(&t.db)
        .await
        .unwrap();
    sqlx::query(r#"INSERT INTO "TeamMembership"(id,"teamId","userId","startDate","endDate") VALUES($1,$2,$1,current_date-4,current_date-1)"#)
        .bind(&other).bind(&t.org).execute(&t.db).await.unwrap();
    sqlx::query(r#"INSERT INTO "Skill"(id,"organizationId",name,criticality,"minimumAvailable") VALUES ($1,$1,'Coordination',3,2)"#).bind(&t.org).execute(&t.db).await.unwrap();
    sqlx::query(r#"INSERT INTO "UserSkill"("userId","skillId") VALUES ($1,$2)"#)
        .bind(&t.owner)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    let c = &t.manager_cookie;
    let p = get(&t.app, path, c).await;
    assert_eq!(p.status, 200);
    assert!(
        p.body.contains("Présences prévues sur 14 jours")
            && p.body.contains("Coordination")
            && p.body.contains("Exploitation")
    );
    assert!(!p.body.contains("Transport hors périmètre"));
    let absent = "/pilotage?vue=absences";
    let p = get(&t.app, absent, c).await;
    assert!(p.body.contains("Absences par demi-journée") && !p.body.contains("Hugo Martin"));
    sqlx::query(r#"UPDATE "TeamMembership" SET "endDate"=current_date+1 WHERE id=$1"#)
        .bind(&other)
        .execute(&t.db)
        .await
        .unwrap();
    let p = get(&t.app, absent, c).await;
    assert!(
        p.body.contains("Hugo Martin")
            && p.body.contains("Hors rattachement")
            && !p.body.contains("raison confidentielle")
    );
    t.fund().await;
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
    let p = get(&t.app, path, c).await;
    assert!(p.body.contains("Décisions en attente") && p.body.contains(&format!("/validations/{}", t.owner)));
    t.promote().await;
    let p = get(&t.app, "/pilotage?vue=gerer", c).await;
    assert!(p.body.contains("Transport hors périmètre") && p.body.contains("Gérer les équipes"));
}
