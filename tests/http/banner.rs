use super::*;
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn daily_catalog_permissions_selection_copy_and_disabled_teams() {
    let t = LeaveCase::new().await;
    let c = &t.manager_cookie;
    let path = "/admin/messages-du-jour";
    let save = |s: &str| post(&t.app, path, c, s.to_owned());
    let home = || get(&t.app, "/accueil", &t.cookie);
    assert_eq!(get(&t.app, path, &t.cookie).await.status, 403);
    let common = "action=create&text=Bonjour+du+catalogue&active=1&theme=Nature&tone=Positif";
    assert_eq!(save(common).await.status, 403);
    assert_eq!(save("action=toggle&enabled=1&version=0").await.status, 403);
    assert_eq!(save(&format!("{common}&teamId={}", id())).await.status, 403);
    let other = id();
    sqlx::query(r#"INSERT INTO "Team"(id,"organizationId",name) VALUES($1,$2,'Support')"#)
        .bind(&other)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    t.promote().await;
    assert_eq!(save("action=toggle&version=0").await.status, 303);
    let unchanged: (i64, i64) = sqlx::query_as(
        r#"SELECT (SELECT count(*) FROM "OrganizationFeatureConfig" WHERE "organizationId"=$1),
        (SELECT count(*) FROM "AuditEvent" WHERE "organizationId"=$1 AND action='features.configuration.updated')"#,
    )
    .bind(&t.org)
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert_eq!(unchanged, (0, 0));
    assert_eq!(save("action=toggle&enabled=1&version=0").await.status, 303);
    assert_eq!(save("action=toggle&enabled=1&version=0").await.status, 409);
    assert_eq!(save(common).await.status, 303);
    let message: String = sqlx::query_scalar(
        r#"SELECT id FROM "DailyMessage" WHERE "organizationId"=$1 AND text='Bonjour du catalogue'"#,
    )
    .bind(&t.org)
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert_eq!(save(&format!("action=broadcast&id={message}")).await.status, 303);
    let r = home().await;
    assert_eq!(r.status, 200);
    assert_eq!(r.body.matches("Bonjour du catalogue").count(), 1);
    // Le droit calendar.view.all expose l’équipe dans les présences uniquement.
    let panels = r
        .body
        .split("aria-label=\"Message du jour\"")
        .skip(1)
        .map(|s| s.split_once("</section>").unwrap().0)
        .collect::<Vec<_>>();
    assert_eq!(panels.len(), 1);
    assert!(panels[0].contains("Bonjour du catalogue") && !panels[0].contains("Support"));
    let presence = r.body.split_once("id=\"carte-presence-equipe\"").unwrap().1.split_once("</section>").unwrap().0;
    assert!(presence.contains("Support"));
    assert_eq!(save(&format!("action=update&id={message}&text=X&theme=X&tone=X")).await.status, 409);
    assert_eq!(
        post(
            &t.app,
            "/admin/fonctionnalites",
            c,
            format!("teamId={other}&expectedVersion=0&expectedOrganizationVersion=1&daily_messages=false")
        )
        .await
        .status,
        303
    );
    assert_eq!(save("action=shared&label=Les+infos&enabled=1&mode=DAILY_RANDOM&filterThemes=Nature&bgColor=%23fff&textColor=%23ffe&fontFamily=MONO&fontScale=110").await.status,303);
    let r = home().await;
    assert!(r.body.contains("Les infos") && r.body.contains("Bonjour du catalogue"));
    let css = get(&t.app, "/bandeaux.css", &t.cookie).await;
    assert!(css.body.contains("background:#ffffff;color:#000000") && css.body.contains("110%"));
    let count = || {
        sqlx::query_scalar::<_, i64>(
            r#"SELECT count(*) FROM "DailyMessageConfig" WHERE "organizationId"=$1 AND label='Les infos'"#,
        )
        .bind(&t.org)
        .fetch_one(&t.db)
    };
    assert_eq!(count().await.unwrap(), 1);
    assert_eq!(save(&format!("action=copy&id={}", t.org)).await.status, 303);
    assert_eq!(count().await.unwrap(), 1);
    let editor = get(&t.app, path, c).await;
    assert_eq!(editor.status, 200);
    assert!(editor.body.contains(r#"class="banner-switch enabled""#));
    assert!(editor.body.contains(r#"name="fontScale" value="110" step="5""#));
    assert_eq!(save("action=shared&label=Les+infos&enabled=1&mode=DAILY_RANDOM&fontScale=113").await.status, 303);
    let custom = get(&t.app, path, c).await;
    assert!(custom.body.contains(r#"name="fontScale" value="113" step="1""#));
    assert_eq!(save(&format!("action=delete&id={message}")).await.status, 303);
    assert!(!home().await.body.contains("Bonjour du catalogue"));
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn birthdays_are_private_by_default_and_seasonal_styles_are_validated() {
    let t = LeaveCase::new().await;
    let c = &t.manager_cookie;
    let path = "/admin/ambiances";
    let save = |s: &str| post(&t.app, path, c, s.to_owned());
    let home = || get(&t.app, "/accueil", &t.cookie);
    assert_eq!(get(&t.app, "/admin/modules", c).await.headers[header::LOCATION], path);
    assert_eq!(get(&t.app, path, c).await.status, 200);
    assert_eq!(get(&t.app, path, &t.cookie).await.status, 403);
    assert_eq!(save("action=birthday").await.status, 403);
    t.promote().await;
    assert_eq!(save("action=birthday&birthdayEmoji=bad").await.status, 422);
    assert_eq!(save("action=moment&id=winter&enabled=1&accent=red").await.status, 422);
    assert_eq!(save("action=moment&id=winter&enabled=1&accent=%23abc").await.status, 303);
    sqlx::query(r#"UPDATE "User" SET "birthDate"='2000-'||to_char(now() AT TIME ZONE 'Europe/Paris','MM-DD'),"birthdayVisible"=false,"primaryTeamId"=$1 WHERE "organizationId"=$1"#)
       .bind(&t.org).execute(&t.db).await.unwrap();
    let r = home().await;
    assert_eq!(r.status, 200);
    assert!(r.body.contains("Joyeux anniversaire") && !r.body.contains("Pensez à souhaiter"));
    sqlx::query(r#"UPDATE "User" SET "birthdayVisible"=true WHERE id=$1"#)
        .bind(&t.manager)
        .execute(&t.db)
        .await
        .unwrap();
    assert!(home().await.body.contains("Pensez à souhaiter un bon anniversaire à Marie"));
    assert_eq!(save("action=birthday&birthdayColor=%23eef").await.status, 303);
    let r = home().await;
    assert!(
        !r.body.contains("Joyeux anniversaire")
            && !r.body.contains("Pensez à souhaiter")
            && !r.body.contains("moment-")
    );
    let style = get(&t.app, "/ambiances.css", &t.cookie).await;
    assert!(
        style.body.contains("#aabbcc")
            && style.body.contains("#eeeeff")
            && style.body.contains("prefers-reduced-motion")
    );
    assert_eq!(save("action=reset").await.status, 303);
    assert!(!get(&t.app, "/ambiances.css", &t.cookie).await.body.contains("#aabbcc"));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn daily_catalog_scopes_newest_first_and_preserves_filter_values() {
    let a = LeaveCase::new().await;
    let b = LeaveCase::new().await;
    a.promote().await;
    b.promote().await;
    let path = "/admin/messages-du-jour";
    let save = |s: &str| post(&a.app, path, &a.manager_cookie, s.to_owned());
    let read = || get(&a.app, path, &a.manager_cookie);
    let common = "action=create&active=1&theme=Nature&tone=Positif";
    for message in ["Avant", "Zeste"] {
        assert_eq!(save(&format!("{common}&text={message}")).await.status, 303);
    }
    assert_eq!(post(&b.app, path, &b.manager_cookie, format!("{common}&text=Confidentiel")).await.status, 303);
    let foreign: String =
        sqlx::query_scalar(r#"SELECT id FROM "DailyMessage" WHERE "organizationId"=$1 AND text='Confidentiel'"#)
            .bind(&b.org)
            .fetch_one(&a.db)
            .await
            .unwrap();
    let result = read().await;
    assert_eq!(result.status, 200);
    let catalog = result.body.split_once("id=\"daily-catalog\"").unwrap().1;
    assert!(catalog.find("« Zeste »").unwrap() < catalog.find("« Avant »").unwrap());
    assert!(!result.body.contains("Confidentiel"));
    assert!(catalog.contains("Filtrer par pays") && catalog.contains("Filtrer par portée"));
    for action in ["delete", "update"] {
        assert_eq!(save(&format!("action={action}&id={foreign}&text=X&theme=X&tone=X")).await.status, 403);
    }
    let before = || {
        sqlx::query_scalar::<_,i64>(r#"SELECT count(*) FROM "AuditEvent" WHERE "organizationId"=$1 AND action='daily_message_config.shared_update'"#)
        .bind(&a.org).fetch_one(&a.db)
    };
    let count = before().await.unwrap();
    let base = "action=shared&filterChoices=1&enabled=1&mode=DAILY_RANDOM";
    assert_eq!(save(base).await.status, 403);
    assert_eq!(save("action=toggle&enabled=1&version=0").await.status, 303);
    assert_eq!(
        save(&format!("{base}&filterThemes=Nature&filterThemes=nature&filterThemes=Air%2C+eau")).await.status,
        303
    );
    let saved = || {
        sqlx::query_scalar::<_, Vec<String>>(
            r#"SELECT "filterThemes" FROM "DailyMessageConfig" WHERE "organizationId"=$1"#,
        )
        .bind(&a.org)
        .fetch_one(&a.db)
    };
    assert_eq!(saved().await.unwrap(), ["Nature", "Air, eau"]);
    let too_many = (1..=31).map(|i| format!("&filterThemes=x{i}")).collect::<String>();
    assert_eq!(save(&format!("{base}{too_many}")).await.status, 422);
    assert_eq!(saved().await.unwrap(), ["Nature", "Air, eau"]);
    assert_eq!(before().await.unwrap(), count + 1);
    assert!(get(&b.app, path, &b.manager_cookie).await.body.contains("Confidentiel"));
}
