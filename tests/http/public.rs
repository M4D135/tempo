use super::*;

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn publish_texts_keeps_other_settings_and_limits_scope() {
    let t = LeaveCase::new().await;
    let other = LeaveCase::new().await;
    let path = "/admin/textes-publics";
    let view = format!("/confidentialite?espace={}", t.org);
    let missing = get(&t.app, &view, "").await;
    assert_eq!(missing.status, 404);
    assert!(missing.body.contains("<title>Données personnelles · Tempo</title>"));
    assert!(missing.body.contains("Page introuvable") && missing.body.contains("tempo_ui.js"));
    let login = get(&t.app, "/login", "").await;
    for stage in ["dev", "staging", "prod"] {
        assert!(login.body.contains(&format!("formaction=\"/__tempo/environment/{stage}\"")));
    }
    t.clock_policy().await;
    assert_eq!(get(&t.app, path, &t.cookie).await.status, 403);

    assert_eq!(get(&t.app, path, &t.manager_cookie).await.status, 200);
    let save = |kind: &str, body: &str| post(&t.app, path, &t.manager_cookie, format!("kind={kind}&body={body}"));
    let privacy = "%23+Ma+page%0A%0A%3Cscript%3E%0A%0A-+**Premier**%0A-+Second";
    let (a, b) = tokio::join!(save("privacy", privacy), save("accessibility", "Pour+tous"));
    assert_eq!((a.status, b.status), (303, 303));
    assert_eq!(save("privacy", privacy).await.status, 303);
    let response = get(&t.app, &view, "").await;
    assert!(response.body.contains("<title>Données personnelles · Tempo</title>"));
    assert!(
        response.body.contains("<h2>Ma page</h2>")
            && response.body.contains("<strong>Premier</strong>")
            && !response.body.contains("<script>")
    );
    assert!(response.body.contains("Demander un accès") && !response.body.contains("Retour à Tempo"));
    let back = get(&t.app, &format!("{view}&retour=%2Fpointage"), &t.cookie).await;
    assert!(back.body.contains("href=\"/pointage\">Retour à Tempo") && !back.body.contains("Demander un accès"));
    let malicious = get(&t.app, &format!("{view}&retour=%2F%2Fexample.org"), &t.cookie).await;
    assert!(malicious.body.contains("href=\"/accueil\">Retour à Tempo"));
    let seen = response.cookie();
    assert!(seen.starts_with("tempo-texte-vu__confidentialite_espace_"));
    let note = "Masquer ce lien";
    assert!(get(&t.app, "/pointage", &t.cookie).await.body.contains(note));
    assert!(!get(&t.app, "/pointage", &format!("{}; {seen}", t.cookie)).await.body.contains(note));
    assert!(get(&t.app, "/pointage", &format!("{}; {seen}0", t.cookie)).await.body.contains(note));
    assert_eq!(get(&t.app, &format!("/confidentialite?espace={}", other.org), "").await.status, 404);
    assert_eq!(get(&t.app, "/confidentialite", "").await.status, 404);
    for route in ["/login", "/demande-compte"] {
        assert!(get(&t.app, &format!("{route}?espace={}", t.org), "").await.body.contains(&view))
    }
    assert_eq!(save("privacy", "").await.status, 303);
    assert_eq!(get(&t.app, &view, "").await.status, 404);
    assert!(get(&t.app, &format!("/accessibilite?espace={}", t.org), "").await.body.contains("Pour tous"));
    let audits = sqlx::query_scalar::<_, Value>(
        r#"SELECT data FROM "AuditEvent" WHERE "organizationId"=$1 AND action LIKE 'legal_text.%'"#,
    )
    .bind(&t.org)
    .fetch_all(&t.db)
    .await
    .unwrap();
    assert_eq!(audits.len(), 3);
    assert!(audits.iter().all(|v| !v.to_string().contains("Premier") && v.to_string().contains("sha256")));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn public_request_is_idempotent_and_host_creation_atomic() {
    let t = LeaveCase::new().await;
    let other = LeaveCase::new().await;
    let path = "/demande-compte";
    let email = format!("{}@example.invalid", id());
    let data = format!("firstName=Paul&lastName=Dupont&email={email}");
    let form = || post(&t.app, path, "", format!("{data}&workspace={}", t.org));
    assert_eq!(post(&t.app, path, "", data.clone()).await.status, 400);
    assert_eq!(post(&t.app, path, "", format!("{data}&workspace=inconnu")).await.status, 404);
    let pw = id();
    sqlx::query(r#"UPDATE "User" SET role='ADMIN',"passwordHash"=$2 WHERE id=$1"#)
        .bind(&t.manager)
        .bind(bcrypt::hash(&pw, 4).unwrap())
        .execute(&t.db)
        .await
        .unwrap();
    sqlx::query(r#"INSERT INTO "AclRole"(id,"organizationId",name,"isSystem","sortOrder",permissions,"updatedAt") VALUES($1,$1,'Administration',true,0,'["account.manage"]',now())"#).bind(&t.org).execute(&t.db).await.unwrap();
    sqlx::query(r#"INSERT INTO "UserAclRole"(id,"userId","roleId") VALUES($1,$2,$3)"#)
        .bind(id())
        .bind(&t.manager)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    let (a, b) = tokio::join!(form(), form());
    assert_eq!((a.status, b.status), (200, 200));
    let requests =
        sqlx::query_scalar::<_, String>(r#"SELECT id FROM "AccountRequest" WHERE "organizationId"=$1 AND email=$2"#)
            .bind(&t.org)
            .bind(&email)
            .fetch_all(&t.db)
            .await
            .unwrap();
    assert_eq!(requests.len(), 1);
    let notices: i64 =
        sqlx::query_scalar(r#"SELECT count(*) FROM "Notification" WHERE type='account_request' AND "userId"=$1"#)
            .bind(&t.manager)
            .fetch_one(&t.db)
            .await
            .unwrap();
    assert_eq!(notices, 1);
    let host = identity_host(&test_url(), &id(), &id());
    let login = post(&host, "/login", "", format!("email={}&password={pw}", t.manager)).await;
    assert_eq!(login.status, 303);
    let cookie = login.cookie();
    let queue = "/admin/comptes";
    let url = format!("{queue}/{}", requests[0]);
    let body = get(&host, queue, &cookie).await.body;
    assert!(body.contains(&email));
    let card = body.split_once(r#"<section class="account-request">"#).unwrap().1.split_once("</section>").unwrap().0;
    let (approval, rejection) = card.split_once(r#"<details class="refusal-fallback">"#).unwrap();
    assert!(approval.contains(r#"value="approve""#) && !approval.contains(r#"value="reject""#));
    assert!(approval.contains(r#"class="secondary open-refusal" type="button""#));
    assert!(rejection.contains("Note interne (facultative)") && rejection.contains("Confirmer le refus"));
    assert!(rejection.contains(r#"name="decision" value="reject""#) && !rejection.contains(r#"name="teamId""#));
    assert_eq!(get(&t.app, queue, &t.cookie).await.status, 403);
    let approve = |team: &str| post(&host, &url, &cookie, format!("decision=approve&teamId={team}"));
    assert_eq!(approve(&other.org).await.status, 422);
    let first = approve(&t.org).await;
    assert_eq!(first.status, 409);
    let count = || {
        sqlx::query_scalar::<_, i64>(r#"SELECT count(*) FROM "IdentitySubject" WHERE email=$1"#)
            .bind(&email)
            .fetch_one(&t.db)
    };
    assert_eq!(count().await.unwrap(), 0);
    sqlx::query(r#"INSERT INTO "AclRole"(id,"organizationId",name,"isSystem","sortOrder","updatedAt") VALUES($1,$2,'Employé',true,200,now())"#).bind(id()).bind(&t.org).execute(&t.db).await.unwrap();
    let r = approve(&t.org).await;
    assert_eq!(r.status, 200);
    assert_eq!(count().await.unwrap(), 1);
    let created:bool=sqlx::query_scalar(r#"SELECT EXISTS(SELECT FROM "User" u JOIN "UserAclRole" a ON a."userId"=u.id JOIN "AclRole" r ON r.id=a."roleId" JOIN "IdentitySubject" s ON s.id=u."identitySubjectId" WHERE u.email=$1 AND u."organizationId"=$2 AND u."managerId"=$3 AND u."mustChangePassword" AND r."sortOrder"=200 AND u."identitySource"='shared')"#)
        .bind(&email).bind(&t.org).bind(&t.manager).fetch_one(&t.db).await.unwrap();
    assert!(created);
    assert_eq!(post(&host, &url, &cookie, "decision=reject".to_owned()).await.status, 409);
    assert_eq!(form().await.status, 200);
    assert_eq!(
        sqlx::query_scalar::<_, i64>(r#"SELECT count(*) FROM "AccountRequest" WHERE email=$1"#)
            .bind(&email)
            .fetch_one(&t.db)
            .await
            .unwrap(),
        1
    );

    // Un refus confirmé conserve la note de décision sans créer de compte.
    let denied = format!("{}@example.invalid", id());
    let request = format!("firstName=Anne&lastName=Dupont&email={denied}&workspace={}", t.org);
    assert_eq!(post(&t.app, path, "", request).await.status, 200);
    let request_id: String =
        sqlx::query_scalar(r#"SELECT id FROM "AccountRequest" WHERE "organizationId"=$1 AND email=$2"#)
            .bind(&t.org)
            .bind(&denied)
            .fetch_one(&t.db)
            .await
            .unwrap();
    let denied_url = format!("{queue}/{request_id}");
    let reject = || post(&host, &denied_url, &cookie, "decision=reject&note=Doublon".to_owned());
    assert_eq!(reject().await.status, 303);
    assert_eq!(reject().await.status, 409);
    let decision: (String, String, String, bool, i64) = sqlx::query_as(
        r#"SELECT status::text, "decisionNote", "decidedById",
           EXISTS(SELECT FROM "IdentitySubject" WHERE email=$2) OR EXISTS(SELECT FROM "User" WHERE email=$2),
           (SELECT count(*) FROM "AuditEvent" WHERE "subjectId"=$1 AND "organizationId"=$3 AND action='account_request.reject')
           FROM "AccountRequest" WHERE id=$1 AND "organizationId"=$3"#,
    )
    .bind(&request_id)
    .bind(&denied)
    .bind(&t.org)
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert_eq!(decision, ("REJECTED".into(), "Doublon".into(), t.manager.clone(), false, 1));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn sites_restrict_references_and_map_only_active_locations() {
    let t = LeaveCase::new().await;
    let other = LeaveCase::new().await;
    let path = "/admin/sites";
    assert_eq!(get(&t.app, path, &t.cookie).await.status, 403);
    t.promote().await;
    let save = |data: &str| {
        post(&t.app, path, &t.manager_cookie, format!("action=save&name=Lille&city=Lille&postalCode=59000&{data}"))
    };
    for input in ["latitude=1", "longitude=2", "latitude=NaN&longitude=2", "latitude=43&longitude=-181"] {
        assert_eq!(save(input).await.status, 422);
    }
    assert_eq!(save(&format!("holidayCalendarId={}", other.org)).await.status, 404);
    assert_eq!(save("latitude=50.62&longitude=3.05&active=on").await.status, 303);
    let id = sqlx::query_scalar::<_, String>(r#"SELECT id FROM "Site" WHERE "organizationId"=$1"#)
        .bind(&t.org)
        .fetch_one(&t.db)
        .await
        .unwrap();
    let page = get(&t.app, "/agences", &t.cookie).await;
    assert!(page.body.contains("Lille") && page.body.contains("openstreetmap.org") && page.body.contains("cx=\"380"));
    assert!(!get(&other.app, "/agences", &other.cookie).await.body.contains("Lille"));
    assert_eq!(get(&t.app, path, &t.manager_cookie).await.status, 200);
    sqlx::query(r#"UPDATE "User" SET "siteId"=$1 WHERE id=$2"#).bind(&id).bind(&t.owner).execute(&t.db).await.unwrap();
    let delete = || post(&t.app, path, &t.manager_cookie, format!("action=delete&id={id}"));
    assert_eq!(delete().await.status, 409);
    assert_eq!(save(&format!("id={id}")).await.status, 303);
    assert!(!get(&t.app, "/agences", &t.cookie).await.body.contains("Lille"));
    sqlx::query(r#"UPDATE "User" SET "siteId"=NULL WHERE id=$1"#).bind(&t.owner).execute(&t.db).await.unwrap();
    assert_eq!(delete().await.status, 303);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn sensitive_period_scoping_in_submission() {
    let t = LeaveCase::new().await;
    let other = LeaveCase::new().await;
    let path = "/admin/periodes";
    let save = |fields: &str| {
        post(
            &t.app,
            path,
            &t.manager_cookie,
            format!("title=Inventaire&mode=BLOCK&startDate=2031-02-11&endDate=2031-02-11&{fields}"),
        )
    };
    assert_eq!(save("").await.status, 403);
    assert_eq!(get(&t.app, path, &t.manager_cookie).await.status, 403);
    t.promote().await;
    assert!(get(&t.app, path, &t.manager_cookie).await.body.contains("Aucune période sensible"));
    t.fund().await;
    assert_eq!(save(&format!("teamIds={}", other.org)).await.status, 403);
    assert_eq!(save(&format!("active=on&teamIds={0}&teamIds={0}", t.org)).await.status, 303);
    let view = get(&t.app, path, &t.manager_cookie).await;
    let summary = view.body.split_once(r#"<section class="period-summary">"#).unwrap().1;
    for label in ["Inventaire", "11/02/2031 — 11/02/2031", "Bloquer", "Exploitation"] {
        assert!(summary.contains(label));
    }
    assert!(!summary.contains("Inactive"));
    other.promote().await;
    assert!(!get(&other.app, path, &other.manager_cookie).await.body.contains("Inventaire"));
    let id = sqlx::query_scalar::<_, String>(r#"SELECT id FROM "SensitivePeriod" WHERE "organizationId"=$1"#)
        .bind(&t.org)
        .fetch_one(&t.db)
        .await
        .unwrap();
    let denied = t.act(false, "submit", 1).await;
    assert!(matches!(denied.status, 409 | 422));
    assert_eq!(save(&format!("id={id}")).await.status, 303);
    let updated = get(&t.app, path, &t.manager_cookie).await;
    assert!(updated.body.contains("Inactive"));
    assert!(updated.body.contains("<em>Toutes</em>"));
    assert_eq!(t.act(false, "submit", 1).await.status, 200);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn qualification_history_is_scoped_and_versioned() {
    let t = LeaveCase::new().await;
    let other = LeaveCase::new().await;
    let path = "/admin/competences";
    let save = |fields: &str| {
        post(
            &t.app,
            path,
            &t.manager_cookie,
            format!(
                "action=definition&name=Habilitation&mode=WARN&active=on&criticality=2&minimumAvailable=1&{fields}"
            ),
        )
    };
    assert_eq!(save("").await.status, 403);
    t.promote().await;
    assert_eq!(save(&format!("holderIds={}", other.owner)).await.status, 403);
    assert_eq!(save(&format!("holderIds={0}&holderIds={0}", t.owner)).await.status, 303);
    let skill = sqlx::query_scalar::<_, String>(r#"SELECT id FROM "Skill" WHERE "organizationId"=$1"#)
        .bind(&t.org)
        .fetch_one(&t.db)
        .await
        .unwrap();
    let editor = get(&t.app, path, &t.manager_cookie).await;
    assert_eq!(editor.status, 200);
    assert_eq!(editor.body.matches(r#"name="skill-panel""#).count(), 2);
    assert!(editor.body.contains(r#"value="2" selected>2 – Important"#));
    assert!(editor.body.contains("Validité et renouvellements"));
    assert!(editor.body.contains("0 échéance dans les 30 jours · 0 qualification sans validité aujourd’hui"));
    assert!(editor.body.contains("Valable sans échéance"));
    assert!(editor.body.contains("Ajouter un renouvellement"));
    assert!(editor.body.contains(&format!("id=\"qualification-{}-{skill}\"", t.owner)));
    assert!(!editor.body.contains(&other.owner));
    assert_eq!(get(&t.app, path, &t.cookie).await.status, 403);
    other.promote().await;
    let elsewhere = get(&other.app, path, &other.manager_cookie).await;
    assert_eq!(elsewhere.status, 200);
    assert!(!elsewhere.body.contains(&format!("qualification-{}-{skill}", t.owner)));
    assert!(!elsewhere.body.contains("Habilitation"));
    assert!(elsewhere.body.contains("Aucune qualification correspondante"));
    let team = id();
    sqlx::query(r#"INSERT INTO "Team"(id,"organizationId",name) VALUES($1,$2,'Affectation suivante')"#)
        .bind(&team)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    sqlx::query(r#"UPDATE "User" SET "primaryTeamId"=$1 WHERE id=$2 AND "organizationId"=$3"#)
        .bind(&team)
        .bind(&t.owner)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    let moved = get(&t.app, path, &t.manager_cookie).await;
    assert!(moved.body.contains(&format!("id=\"qualification-{}-{skill}\"", t.owner)));
    let data = || {
        sqlx::query_as::<_, (i32, Value)>(
            r#"SELECT version,validity FROM "UserSkill" WHERE "userId"=$1 AND "skillId"=$2"#,
        )
        .bind(&t.owner)
        .bind(&skill)
        .fetch_one(&t.db)
    };
    let (version, initial) = data().await.unwrap();
    assert_eq!(version, 1);
    assert_eq!(
        initial[0]["startsOn"],
        chrono::Utc::now().with_timezone(&chrono_tz::Europe::Paris).date_naive().to_string()
    );
    let edit = |dates: &str| {
        post(
            &t.app,
            path,
            &t.manager_cookie,
            format!("action=validity&userId={}&skillId={skill}&expectedVersion=1&{dates}", t.owner),
        )
    };
    assert_eq!(edit("startsOn=2020-01-01&endsOn=2023-12-01&startsOn=2022-01-01&endsOn=").await.status, 422);
    let change = || edit("startsOn=2020-01-01&endsOn=2021-12-31&startsOn=2022-02-01&endsOn=");
    let (a, b) = tokio::join!(change(), change());
    let mut statuses = [a.status, b.status];
    statuses.sort();
    assert_eq!(statuses, [303, 409]);
    assert_eq!(save(&format!("id={skill}")).await.status, 303);
    let (version, v) = data().await.unwrap();
    assert_eq!(version, 3);
    assert_eq!(v[0]["endsOn"], "2021-12-31");
    assert!(v[1]["endsOn"].is_string());
    assert_eq!(save(&format!("id={skill}&holderIds={}", t.owner)).await.status, 303);
    let (version, v) = data().await.unwrap();
    assert_eq!(version, 4);
    assert_eq!(v[2]["startsOn"], initial[0]["startsOn"]);
    let current = get(&t.app, path, &t.manager_cookie).await;
    assert!(current.body.contains("data-status=\"current\""));
    let validity = |user: &str| {
        format!("action=validity&userId={user}&skillId={skill}&expectedVersion=4&startsOn=2024-01-01&endsOn=")
    };
    assert_eq!(post(&t.app, path, &t.cookie, validity(&t.owner)).await.status, 403);
    assert_eq!(post(&t.app, path, &t.manager_cookie, validity(&other.owner)).await.status, 404);
    assert_eq!(data().await.unwrap(), (4, v));
    let revisions = sqlx::query_scalar::<_, i32>(
        r#"SELECT version FROM "UserSkillRevision" WHERE "skillId"=$1 AND "userId"=$2
           AND "organizationId"=$3 AND "changedById"=$4 ORDER BY version"#,
    )
    .bind(&skill)
    .bind(&t.owner)
    .bind(&t.org)
    .bind(&t.manager)
    .fetch_all(&t.db)
    .await
    .unwrap();
    assert_eq!(revisions, [1, 2, 3, 4]);
    let changes = sqlx::query_scalar::<_, String>(
        r#"SELECT data->>'version' FROM "AuditEvent" WHERE "subjectId"=$1 AND "organizationId"=$2
           AND "actorId"=$3 AND action='skill.validity_changed' AND data->>'userId'=$4 ORDER BY 1"#,
    )
    .bind(&skill)
    .bind(&t.org)
    .bind(&t.manager)
    .bind(&t.owner)
    .fetch_all(&t.db)
    .await
    .unwrap();
    assert_eq!(changes, ["2", "3", "4"]);
    let page = get(&t.app, path, &t.manager_cookie).await;
    assert_eq!(page.status, 200);
    assert!(page.body.contains("Version 4") && page.body.contains("Version 1"));
    sqlx::query(r#"UPDATE "User" SET status='DISABLED' WHERE id=$1"#).bind(&t.owner).execute(&t.db).await.unwrap();
    assert_eq!(save(&format!("id={skill}")).await.status, 303);
    let disabled = get(&t.app, path, &t.manager_cookie).await;
    assert!(disabled.body.contains("compétence ou compte inactif"));
    assert!(disabled.body.contains("Historique des dates (4 versions)"));
    assert!(disabled.body.contains("data-status=\"disabled\""));
    sqlx::query(r#"UPDATE "User" SET status='ACTIVE' WHERE id=$1"#).bind(&t.owner).execute(&t.db).await.unwrap();
    let today = chrono::Utc::now().with_timezone(&chrono_tz::Europe::Paris).date_naive();
    for (days, label, group) in [
        (31, "0 échéance dans les 30 jours", "current"),
        (30, "1 échéance dans les 30 jours", "soon"),
        (0, "1 échéance dans les 30 jours", "soon"),
        (-1, "1 qualification sans validité aujourd’hui", "inactive"),
    ] {
        let validity = serde_json::json!([{"startsOn":null,"endsOn":(today+chrono::Duration::days(days)).to_string()}]);
        sqlx::query(r#"UPDATE "UserSkill" SET validity=$1 WHERE "userId"=$2 AND "skillId"=$3"#)
            .bind(validity)
            .bind(&t.owner)
            .bind(&skill)
            .execute(&t.db)
            .await
            .unwrap();
        let card = get(&t.app, path, &t.manager_cookie).await;
        assert!(card.body.contains(label), "{label}");
        assert!(card.body.contains(&format!("data-status=\"{group}\"")));
    }
    assert_eq!(data().await.unwrap().0, 4);
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn audit_families_pagination_and_export_permissions() {
    let t = LeaveCase::new().await;
    let foreign = LeaveCase::new().await;
    let audit = "/admin/audit?famille=config";
    let exports = "/admin/exports?du=2031-02-01&au=2031-02-28";
    assert_eq!(get(&t.app, audit, &t.cookie).await.status, 403);
    assert_eq!(get(&t.app, exports, &t.cookie).await.status, 403);
    t.promote().await;
    sqlx::query(r#"INSERT INTO "AuditEvent"(id,"organizationId","actorId",action,"subjectType",data)
      SELECT $1||n::text,$1,$2,'team.event','Team',jsonb_build_object('test','<em>fictif</em>'::text) FROM generate_series(1,51)n"#)
      .bind(&t.org).bind(&foreign.manager).execute(&t.db).await.unwrap();
    let r = get(&t.app, audit, &t.manager_cookie).await;
    assert_eq!(r.status, 200);
    assert_eq!(r.body.matches("team.event").count(), 50);
    assert!(r.body.contains("Suivant") && !r.body.contains("Marie Test") && !r.body.contains("<em>fictif"));
    let second = get(&t.app, &format!("{audit}&page=2"), &t.manager_cookie).await;
    assert_eq!(second.body.matches("team.event").count(), 1);
    let list = get(&t.app, exports, &t.manager_cookie).await;
    assert!(
        list.status == 200
            && list.body.contains("format=interop-v1")
            && list.body.contains("/api/v1/exports/audit?du=2031-02-01")
    );
    sqlx::query(r#"INSERT INTO "OrganizationFeatureConfig"(id,"organizationId","values","updatedAt") VALUES($1,$1,'{"exports":false}',now())"#).bind(&t.org).execute(&t.db).await.unwrap();
    let list = get(&t.app, exports, &t.manager_cookie).await;
    assert!(
        list.status == 200 && !list.body.contains("format=interop-v1") && list.body.contains("/api/v1/exports/audit")
    );
    sqlx::query(r#"INSERT INTO "UserPermissionOverride"(id,"userId",permission,effect,"updatedAt") VALUES($1,$1,'audit.view','DENY',now())"#).bind(&t.manager).execute(&t.db).await.unwrap();
    assert_eq!(get(&t.app, audit, &t.manager_cookie).await.status, 403);
    assert!(!get(&t.app, exports, &t.manager_cookie).await.body.contains("/api/v1/exports/audit"));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable"]
async fn public_home_is_opt_in_and_does_not_expose_internal_documentation() {
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;
    let url = test_url();
    let mut conf = config(&url, "500");
    let private = router(config(&url, "500"));
    assert_eq!(get(&private, "/", "").await.headers[header::LOCATION], "/login");
    let jpg = "/screenshots/team-planning-dark.jpg";
    assert_eq!(get(&private, jpg, "").await.status, 401);
    conf.public_landing = true;
    let app = router(conf);
    let p = get(&app, "/", "").await;
    assert_eq!(p.status, 200);
    for value in [
        "Vos équipes,",
        "au bon rythme.",
        "Aller au contenu",
        "Demander un accès",
        "Accéder à Tempo",
        "Voir les écrans",
        "La badgeuse fait partie de Tempo.",
        "Activez ce qui vous sert.",
        "Tempo — Planning, pointage et gestion d’équipe",
    ] {
        assert!(p.body.contains(value), "{value}");
    }
    assert_eq!(p.body.matches("<figure>").count(), 3);
    for (path, media) in [
        (jpg, "image/jpeg"),
        ("/icon.svg", "image/svg+xml"),
        ("/tempo_ui_bg.wasm", "application/wasm"),
        ("/favicon.ico", "image/x-icon"),
    ] {
        let res = app.clone().oneshot(Request::get(path).body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(res.status(), 200);
        assert_eq!(res.headers()[header::CONTENT_TYPE], media);
    }
    assert_eq!(get(&app, "/screenshots/documentation-pilotage.png", "").await.status, 401);
    assert!(get(&app, "/robots.txt", "").await.body.contains("Disallow: /api/"));
    let invalid = post(&app, "/login", "", "email=no-account%40tempo.test&password=never-show-this-input".into()).await;
    assert!(invalid.body.contains("value=\"no-account@tempo.test\""));
    assert!(!invalid.body.contains("never-show-this-input"));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable"]
async fn palette_sees_only_current_eligible_accounts_and_respects_revocation() {
    let t = LeaveCase::new().await;
    let other = LeaveCase::new().await;
    let path = "/api/v1/me/search";
    for (id, label) in [(&t.owner, "Fleur Interne"), (&other.owner, "Fleur Externe")] {
        sqlx::query(r#"UPDATE "User" SET "displayName"=$2,"avatarColor"='#123456',"avatarZoom"=1.5,"avatarOffsetX"=4,"avatarOffsetY"=-6 WHERE id=$1"#)
            .bind(id)
            .bind(label)
            .execute(&t.db)
            .await
            .unwrap();
    }
    let search = |s: &str| post(&t.app, path, &t.manager_cookie, format!("q={s}"));
    assert_eq!(post(&t.app, path, "", "q=Fleur".into()).await.status, 401);
    let response = search("fLEur").await;
    assert_eq!(response.status, 200);
    let items = response.json();
    assert_eq!(items.as_array().unwrap().len(), 1);
    assert_eq!(items[0]["color"], "#123456");
    assert_eq!(items[0]["zoom"], 1.5);
    assert_eq!(items[0]["offsetX"], 4);
    assert_eq!(items[0]["offsetY"], -6);
    assert_eq!(items[0]["name"], "Fleur Interne");
    assert_eq!(items[0]["url"], format!("/calendrier?equipe={}", t.org));
    assert_eq!(search("%25%25").await.body, "[]");
    assert_eq!(search("F").await.body, "[]");
    for key in ["calendar.view.team", "calendar.view.all"] {
        sqlx::query(r#"INSERT INTO "UserPermissionOverride"(id,"userId",permission,effect,"updatedAt") VALUES($1,$2,$3,'DENY',now())"#).bind(id()).bind(&t.manager).bind(key).execute(&t.db).await.unwrap();
    }
    assert_eq!(search("Fleur").await.body, "[]");
    let page = get(&t.app, "/accueil", &t.cookie).await;
    assert!(page.body.contains("Palette de commandes"));
}
