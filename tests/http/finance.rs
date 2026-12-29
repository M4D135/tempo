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
    let page = get(&t.app, path, c).await;
    assert_eq!(page.status, 200);
    let dialog =
        page.body.split_once(r#"<details class="type-confirm">"#).unwrap().1.split_once("</details>").unwrap().0;
    let (trigger, confirm) = dialog.split_once("</summary>").unwrap();
    assert!(trigger.contains("Charger le catalogue légal") && !trigger.contains("<form"));
    assert!(confirm.contains(r#"method="post" action="/admin/types""#));
    assert!(confirm.contains(r#"name="action" value="family">Oui, charger"#));
    assert_eq!(page.body.matches(r#"value="family""#).count(), 1);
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
    let empty =
        format!("action=preview&{common}&teamId=selection&quantity=2.5&clientRequestId={}", uuid::Uuid::new_v4());
    assert_eq!(save(&empty).await.status, 422);
    assert_eq!(save(&format!("action=preview&teamId=selection&{bulk}")).await.status, 200);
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
const RECHARGES: &str = "/admin/recharges";
impl LeaveCase {
    async fn program(&self, first: &str, cadence: &str) -> (String, String) {
        let save = |s: String| post(&self.app, RECHARGES, &self.manager_cookie, s);
        assert_eq!(get(&self.app, RECHARGES, &self.cookie).await.status, 403);
        let form = get(&self.app, RECHARGES, &self.manager_cookie).await;
        assert_eq!(form.status, 200);
        assert!(form.body.contains(r#"name="firstDate" required"#));
        assert!(form.body.contains(r#"name="quantity" value="2""#));
        assert!(form.body.contains(r#"name="dayOfMonth" min="1" max="31" value="15""#));
        assert!(form.body.contains("Créer (en pause)") && form.body.contains("Prévisualiser"));
        let draft = format!(
            "name=Prime&cadence={cadence}&firstDate={first}&quantity=1.5&scope=USERS&userIds={}&leaveTypeId={}",
            self.owner, self.org
        );
        // Les champs masqués ne doivent pas changer l'empreinte de l'aperçu.
        let extra = match cadence {
            "ONCE" => "&dayOfMonth=15&monthOfYear=1",
            "MONTHLY" => "&monthOfYear=1",
            _ => "",
        };
        let r = save(format!("action=create&{draft}{extra}")).await;
        let hash = hidden(&r, "previewHash");
        let confirm = format!("action=create&{draft}&confirm=1&previewHash={hash}");
        assert_eq!(save(confirm.replace("quantity=1.5", "quantity=2")).await.status, 409);
        assert_eq!(save(confirm).await.status, 303);
        let id = sqlx::query_scalar::<_, String>(
            r#"SELECT id FROM "RechargeProgram" WHERE "organizationId"=$1 AND status='PAUSED'"#,
        )
        .bind(&self.org)
        .fetch_one(&self.db)
        .await
        .unwrap();
        let r = save(format!("action=activation&id={id}")).await;
        let activate = format!("action=activation&id={id}&confirm=1&previewHash={}", hidden(&r, "previewHash"));
        assert_eq!(save(activate.clone()).await.status, 303);
        assert_eq!(save(activate).await.status, 303);
        (id, draft)
    }
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn recharge_occurrences_freeze_quantity_defer_and_revoke() {
    use tempo::web::recharge_job;
    let t = LeaveCase::new().await;
    t.promote().await;
    let (id, draft) = t.program("2031-02-01", "MONTHLY").await;
    let cfg = config(&test_url(), "300");
    let now = "2031-02-01T10:00:00Z".parse::<chrono::DateTime<chrono::Utc>>().unwrap();
    let save = |s: String| post(&t.app, RECHARGES, &t.manager_cookie, s);
    sqlx::query(r#"INSERT INTO "CloseoutRun"(id,"organizationId",year) VALUES($1,$1,2031)"#)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    let a = recharge_job(&cfg, now).await.unwrap();
    assert!(a["deferred"].as_i64().unwrap() >= 1);
    assert_eq!(t.balance().await.0, 0.);
    let edit = format!("action=edit&id={id}&{}", draft.replace("quantity=1.5", "quantity=2"));
    let locked = save(edit.replace("2031-02-01", "2031-02-02")).await;
    assert!(locked.body.contains("Impossible de changer") && !locked.body.contains("name=\"previewHash\""));
    let r = save(edit.clone()).await;
    assert_eq!(save(format!("{edit}&confirm=1&previewHash={}", hidden(&r, "previewHash"))).await.status, 303);
    sqlx::query(r#"UPDATE "CloseoutRun" SET status='FAILED' WHERE id=$1"#).bind(&t.org).execute(&t.db).await.unwrap();
    let (x, y) = tokio::join!(recharge_job(&cfg, now), recharge_job(&cfg, now));
    x.unwrap();
    y.unwrap();
    assert_eq!(t.balance().await.0, 1.5);
    let next = now + chrono::Days::new(28);
    recharge_job(&cfg, next).await.unwrap();
    assert_eq!(t.balance().await.0, 3.5);
    sqlx::query(r#"UPDATE "User" SET role='EMPLOYEE' WHERE id=$1"#).bind(&t.manager).execute(&t.db).await.unwrap();
    assert!(recharge_job(&cfg, next + chrono::Days::new(31)).await.is_err());
    let status: String = sqlx::query_scalar(r#"SELECT status::text FROM "RechargeProgram" WHERE id=$1"#)
        .bind(&id)
        .fetch_one(&t.db)
        .await
        .unwrap();
    assert_eq!(status, "PAUSED");
    assert_eq!(t.balance().await.0, 3.5);
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn recharge_catchup_uses_initial_recipient_and_cannot_repeat() {
    let t = LeaveCase::new().await;
    t.promote().await;
    let today = chrono::Utc::now().with_timezone(&chrono_tz::Europe::Paris).date_naive();
    let (id, _) = t.program(&today.to_string(), "ONCE").await;
    sqlx::query(r#"INSERT INTO "RechargeRun"(id,"organizationId","programId","occurrenceDate","programVersion",quantity,status,"beneficiaryIds","leaveTypeId","updatedAt")
      VALUES($1,$1,$2,$3,1,1.5,'PARTIAL',$4,$1,now())"#).bind(&t.org).bind(&id).bind(today.to_string()).bind(serde_json::json!([t.owner])).execute(&t.db).await.unwrap();
    let save = |s: String| post(&t.app, RECHARGES, &t.manager_cookie, s);
    let action = format!("action=catchup&id={id}&occurrenceDate={today}");
    let r = save(action.clone()).await;
    let confirm = format!("{action}&confirm=1&previewHash={}", hidden(&r, "previewHash"));
    assert_eq!(save(confirm.clone()).await.status, 200);
    assert_eq!(save(confirm).await.status, 409);
    let status = sqlx::query_as::<_, (String, i32)>(r#"SELECT status,posted FROM "RechargeRun" WHERE "programId"=$1"#)
        .bind(&id)
        .fetch_one(&t.db)
        .await
        .unwrap();
    assert_eq!(status, ("POSTED".into(), 1));
    assert_eq!(save(format!("action=pause&id={id}")).await.status, 303);
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn projections_only_count_days_and_use_active_manager_scope() {
    let t = LeaveCase::new().await;
    let (other, _) = t.other_manager().await;
    let path = "/projection-equipe";
    let c = &t.manager_cookie;
    assert_eq!(get(&t.app, path, &t.cookie).await.status, 403);
    let response = get(&t.app, "/equipe", c).await;
    assert_eq!(response.headers["location"], "/calendrier?affichage=compact&periode=semaine");
    sqlx::query(r#"UPDATE "User" SET "displayName"='Hors périmètre' WHERE id=$1"#)
        .bind(&other)
        .execute(&t.db)
        .await
        .unwrap();
    sqlx::query(r#"UPDATE "LeavePolicy" SET "carryoverLimit"=2 WHERE "leaveTypeId"=$1"#)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    let page = get(&t.app, path, c).await;
    assert_eq!(page.status, 200);
    assert!(!page.body.contains("Hors périmètre"));
    assert!(page.body.contains("<dt>Solde projeté</dt>") && page.body.contains(">11,5 j</dd>"));
    assert!(page.body.contains("<dt>Risque de perte</dt>") && page.body.contains(">9,5 j</dd>"));
    assert!(page.body.contains("9,5 j à utiliser") && page.body.contains("11,5 j au"));
    // Le service projette les soldes au jour civil de l’organisation, qui peut
    // différer du CURRENT_DATE de PostgreSQL autour de minuit.
    sqlx::query(
        r#"INSERT INTO "TeamMembership"(id,"userId","teamId","startDate","endDate")
        SELECT $1,$1,$2,(now() AT TIME ZONE timezone)::date-2,(now() AT TIME ZONE timezone)::date-1
        FROM "Organization" WHERE id=$2"#,
    )
    .bind(&other)
    .bind(&t.org)
    .execute(&t.db)
    .await
    .unwrap();
    assert!(!get(&t.app, path, c).await.body.contains("Hors périmètre"));
    sqlx::query(r#"UPDATE "TeamMembership" SET "endDate"=(SELECT (now() AT TIME ZONE timezone)::date FROM "Organization" WHERE id=$2) WHERE id=$1"#)
        .bind(&other).bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    assert!(get(&t.app, path, c).await.body.contains("Hors périmètre"));
    sqlx::query(r#"UPDATE "LeaveType" SET unit='HOURS' WHERE id=$1"#).bind(&t.org).execute(&t.db).await.unwrap();
    let page = get(&t.app, "/mes-conges", &t.cookie).await;
    assert_eq!(page.status, 200);
    assert!(page.body.contains("0 j au") && page.body.contains("11,5 h"));
    sqlx::query(r#"UPDATE "LeaveType" SET unit='DAYS' WHERE id=$1"#).bind(&t.org).execute(&t.db).await.unwrap();
    let now = "2031-02-01T10:00:00Z".parse::<chrono::DateTime<chrono::Utc>>().unwrap();
    t.fund().await;
    sqlx::query(r#"INSERT INTO "LeavePolicy"(id,"leaveTypeId",name,"validFrom","accrualRate","carryoverLimit") VALUES ($1,$2,'Projection datée','2031-01-01',1.5,4)"#)
        .bind(id()).bind(&t.org).execute(&t.db).await.unwrap();
    let conf = config(&test_url(), "300");
    for _ in 0..2 {
        tempo::web::projection_job(&conf, now).await.unwrap();
    }
    let report=sqlx::query_as::<_,(i64,f64)>(r#"SELECT count(*),max((data->>'lostDays')::float8) FROM "AuditEvent" WHERE "organizationId"=$1 AND "subjectId"=$2 AND action='projection.calculate'"#)
        .bind(&t.org).bind(&t.owner).fetch_one(&t.db).await.unwrap();
    assert_eq!(report, (1, 15.));
    let count = sqlx::query_scalar::<_, i64>(
        r#"SELECT count(*) FROM "Notification" WHERE type='projection_team_alert' AND "userId"=$1 AND "sourceKey"=$2"#,
    )
    .bind(&t.manager)
    .bind(format!("projection:manager:{}:2031-12-31:2031-02", t.owner))
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert_eq!(count, 1);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable"]
async fn personal_years_ledger_holiday_and_tabs() {
    let t = LeaveCase::new().await;
    let request = id();
    sqlx::query(r#"INSERT INTO "LeaveRequest"(id,"organizationId","userId","leaveTypeId","startDate","endDate","startPart","chargedQuantity",status,"updatedAt")
        VALUES($1,$2,$3,$2,'2030-12-31','2031-01-02','AFTERNOON',1.5,'APPROVED',now())"#).bind(&request).bind(&t.org).bind(&t.owner).execute(&t.db).await.unwrap();
    let page = |y: i32| {
        get(
            &t.app,
            if y == 2031 { "/mes-conges?annee=2031&tab=upcoming" } else { "/mes-conges?annee=2030&tab=upcoming" },
            &t.cookie,
        )
    };
    let r = page(2030).await;
    assert_eq!(r.status, 200);
    assert!(r.body.contains("0,5 j en 2030"));
    assert!(r.body.contains("Du 31 déc. 2030 au 2 janv. 2031"));
    assert!(r.body.contains("Pré-validée"));
    assert!(r.body.contains(r#"aria-label="Période des demandes""#));
    assert!(r.body.contains(&format!("/demandes/{request}")));
    assert!(r.headers[header::SET_COOKIE].to_str().unwrap().contains("mes-conges:tab=upcoming"));
    let r = page(2031).await;
    assert!(r.body.contains("1 j en 2031"));
    assert!(r.body.contains(&format!("/demandes/{}/modifier", t.owner)));
    sqlx::query(r#"INSERT INTO "LeaveBalanceTransaction"(id,"accountId","requestId",type,quantity,"effectiveDate") VALUES($1,$2,$3,'CONSUMPTION',-1,'2030-12-31')"#)
        .bind(id()).bind(&t.account).bind(&request).execute(&t.db).await.unwrap();
    assert!(page(2030).await.body.contains("1 j en 2030"));
    assert!(page(2031).await.body.contains("0 j en 2031"));
    let r = get(&t.app, "/mes-conges?annee=2031", &format!("{}; tempo:pref:mes-conges:tab=history", t.cookie)).await;
    assert!(!r.body.contains(&format!("/demandes/{request}")));
    assert!(r.body.contains("Aucune demande dans l’historique"));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable"]
async fn dashboard_cards_honor_visibility_without_hiding_actions() {
    let t = LeaveCase::new().await;
    sqlx::query(r#"UPDATE "LeaveType" SET "countsAsRest"=true WHERE id=$1"#).bind(&t.org).execute(&t.db).await.unwrap();
    for offset in [1, 4, 10] {
        sqlx::query(r#"INSERT INTO "LeaveRequest"(id,"organizationId","userId","leaveTypeId","startDate","endDate","chargedQuantity",status,"updatedAt")
            VALUES($1,$2,$3,$2,(current_date+$4::int)::text,(current_date+$4::int)::text,1,'APPROVED',now())"#).bind(id()).bind(&t.org).bind(&t.owner).bind(offset).execute(&t.db).await.unwrap();
    }
    sqlx::query(r#"UPDATE "LeaveRequest" SET status='CHANGES_REQUESTED' WHERE id=$1"#)
        .bind(&t.owner)
        .execute(&t.db)
        .await
        .unwrap();
    sqlx::query(r#"INSERT INTO "LeaveRequest"(id,"organizationId","userId","leaveTypeId","startDate","endDate","chargedQuantity",status,"updatedAt")
        VALUES($1,$2,$3,$2,'2027-01-11','2027-01-12',1.5,'PENDING',now())"#)
        .bind(id()).bind(&t.org).bind(&t.owner).execute(&t.db).await.unwrap();
    let path = "/accueil";
    let r = get(&t.app, path, &t.cookie).await;
    assert_eq!(r.status, 200);
    let pending = r.body.split_once(r#"class="dashboard-requests""#).unwrap().1.split_once("</ul>").unwrap().0;
    for label in ["Du 11 janv. 2027 au 12 janv. 2027", "1,5 jour", "En pré-validation", "Modifications demandées"] {
        assert!(pending.contains(label), "{label}");
    }
    assert!(r.body.contains("2 demandes regroupées"));
    let presence = r.body.split_once(r#"id="carte-presence-equipe""#).unwrap().1.split_once("</section>").unwrap().0;
    for label in [
        "L’équipe aujourd’hui, par activité",
        "Les motifs restent privés.",
        "Ouvrir le calendrier",
        "Matin",
        "Après-midi",
        "Exploitation",
    ] {
        assert!(presence.contains(label), "{label}");
    }
    assert!(!presence.contains("Modifications demandées"));
    assert!(r.body.contains("carte-mes-pauses"));
    for label in [
        "Mes pauses, en un coup d’œil",
        "Dernière coupure",
        "À 90 jours",
        "Comprendre ces repères",
        "Solde disponible pour le repos",
    ] {
        assert!(r.body.contains(label), "{label}");
    }
    assert!(r.body.contains(r#"name="equilibre-equipe""#));
    assert!(!r.body.contains(r#"id="carte-equilibre-equipe""#));
    let f = "action=save&soldes=1&demandes=2&prochaine-absence=3&equilibre-equipe=6&visible=demandes&visible=prochaine-absence";
    let r = post(&t.app, path, &t.cookie, f.into()).await;
    assert_eq!(r.status, 303);
    let mut cookie = t.cookie.clone();
    for h in r.headers.get_all(header::SET_COOKIE) {
        cookie.push_str("; ");
        cookie.push_str(h.to_str().unwrap().split(';').next().unwrap());
    }
    let r = get(&t.app, path, &cookie).await;
    assert_eq!(r.status, 200);
    assert!(r.body.contains(r#"value="equilibre-equipe">"#));
    assert!(!r.body.contains(r#"id="carte-equilibre-equipe""#));
    assert!(!r.body.contains("carte-soldes"));
    assert!(r.body.find("carte-demandes").unwrap() < r.body.find("carte-prochaine-absence").unwrap());
    let r = get(&t.app, path, &format!("{}; tempo:pref:accueil:masques=demandes,mes-pauses", t.cookie)).await;
    assert!(!r.body.contains("carte-demandes"));
    assert!(r.body.contains("Corriger la demande"));
    assert_eq!(post(&t.app, path, &t.cookie, "action=save&soldes=0".into()).await.status, 422);
    let r = get(&t.app, path, &t.manager_cookie).await;
    assert!(!r.body.contains(r#"name="equilibre-equipe""#));
    assert!(!r.body.contains("carte-presence-equipe") && r.body.contains("Ouvrir le pilotage"));
    assert!(!r.body.contains("2 demandes regroupées"));
}
