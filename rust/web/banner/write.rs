use super::*;
fn opt(f: &Fields, k: &str) -> Option<String> {
    let s = f.get(k);
    (!s.is_empty()).then(|| s.into())
}
fn parse(f: &Fields, shared: bool) -> Result<Panel> {
    let list = |k| {
        if f.enabled("filterChoices") {
            return f.all(k).into_iter().map(String::from).collect();
        }
        f.get(k).split(['\n', ',']).map(str::trim).filter(|s| !s.is_empty()).map(String::from).collect()
    };
    let appearance: DailyMessageAppearanceInput = serde_json::from_value(json!({
        "bgColor":opt(f,"bgColor"),"textColor":opt(f,"textColor"),"fontFamily":opt(f,"fontFamily"),
        "fontScale":if f.get("fontScale").is_empty(){100}else{f.number("fontScale",70,160)?},"height":opt(f,"height")
    }))
    .map_err(|_| bad())?;
    normalize_daily_message_config_input(&DailyMessageConfigInput {
        team_id: if shared { "__shared__".into() } else { f.get("teamId").into() },
        label: opt(f, "label"),
        enabled: Some(f.enabled("enabled")),
        mode: serde_json::from_value(json!(f.get("mode"))).map_err(|_| bad())?,
        manual_message_id: opt(f, "manualMessageId"),
        filter_themes: list("filterThemes"),
        filter_tones: list("filterTones"),
        filter_origins: list("filterOrigins"),
        filter_cultures: list("filterCultures"),
        filter_countries: list("filterCountries"),
        appearance: Some(appearance),
    })
    .map_err(planstore::domain)
}
async fn upsert(tx: &mut PgConnection, org: &str, team: &str, p: &Panel) -> Result<()> {
    let a = &p.appearance;
    let n=sqlx::query(r#"INSERT INTO "DailyMessageConfig"(id,"organizationId","teamId",enabled,label,mode,
      "filterThemes","filterTones","filterOrigins","filterCultures","filterCountries","manualMessageId",
      "appearanceBgColor","appearanceTextColor","appearanceFontFamily","appearanceFontScale","appearanceHeight","updatedAt")
      VALUES($1,$2,$3,$4,$5,$6::text::"DailyMessageMode",$7,$8,$9,$10,$11,$12,$13,$14,$15::text::"DailyMessageFontFamily",$16,$17::text::"DailyMessageBannerHeight",now())
      ON CONFLICT ("teamId") DO UPDATE SET enabled=excluded.enabled,label=excluded.label,mode=excluded.mode,"filterThemes"=excluded."filterThemes",
      "filterTones"=excluded."filterTones","filterOrigins"=excluded."filterOrigins","filterCultures"=excluded."filterCultures","filterCountries"=excluded."filterCountries",
      "manualMessageId"=excluded."manualMessageId","appearanceBgColor"=excluded."appearanceBgColor","appearanceTextColor"=excluded."appearanceTextColor",
      "appearanceFontFamily"=excluded."appearanceFontFamily","appearanceFontScale"=excluded."appearanceFontScale","appearanceHeight"=excluded."appearanceHeight","updatedAt"=now()
      WHERE "DailyMessageConfig"."organizationId"=$2"#)
      .bind(Uuid::new_v4().simple().to_string()).bind(org).bind(team).bind(p.enabled).bind(&p.label).bind(json!(p.mode).as_str())
      .bind(&p.filter_themes).bind(&p.filter_tones).bind(&p.filter_origins).bind(&p.filter_cultures).bind(&p.filter_countries).bind(&p.manual_message_id)
      .bind(&a.bg_color).bind(&a.text_color).bind(json!(a.font_family).as_str()).bind(a.font_scale as i32).bind(json!(a.height).as_str())
      .execute(tx).await?.rows_affected();
    if n != 1 {
        return Err(forbidden());
    }
    Ok(())
}
pub(super) async fn save(tx: &mut PgConnection, u: &User, f: &Fields) -> Result<()> {
    let action = f.get("action");
    if action == "toggle" {
        if !acl::effective(tx, u).await?.contains("daily-message.manage.all") {
            return Err(forbidden());
        }
        return featureadmin::save_configuration(
            tx,
            u,
            &featureadmin::UpdateInput {
                team_id: None,
                expected_version: f.number("version", 0, i32::MAX)?,
                expected_organization_version: None,
                changes: json!({"daily_messages":f.enabled("enabled")}),
            },
            Utc::now(),
            true,
        )
        .await;
    }
    featureadmin::lock_feature_configuration(tx, &u.org).await?;
    let d = Library::read(tx, u, true).await?;
    if matches!(action, "create" | "update" | "delete") {
        return message(tx, u, &d, f).await;
    }
    if action == "config" || action == "shared" {
        let shared = action == "shared";
        let p = parse(f, shared)?;
        if shared {
            if !d.all || !d.enabled {
                return Err(forbidden());
            }
        } else {
            d.team(&p.team_id)?;
        }
        if let Some(id) = &p.manual_message_id
            && !d.messages.iter().any(|m| {
                m.id == *id && m.active && (m.team_id.is_none() || !shared && m.team_id.as_ref() == Some(&p.team_id))
            })
        {
            return Err(bad());
        }
        if !shared {
            let before = d.panels.get(&p.team_id);
            upsert(tx, &u.org, &p.team_id, &p).await?;
            let event = if before.is_some() { "daily_message_config.update" } else { "daily_message_config.create" };
            return notify::audit(
                tx,
                &u.org,
                Some(&u.id),
                event,
                "team",
                &p.team_id,
                json!({"before":before,"after":p}),
            )
            .await;
        }
        let mut data = json!(p);
        let obj = data.as_object_mut().ok_or_else(Problem::internal)?;
        obj.remove("teamId");
        obj.remove("appearance");
        let a = &p.appearance;
        data["appearanceBgColor"] = json!(a.bg_color);
        data["appearanceTextColor"] = json!(a.text_color);
        data["appearanceFontFamily"] = json!(a.font_family);
        data["appearanceHeight"] = json!(a.height);
        data["appearanceFontScale"] = json!(a.font_scale);
        sqlx::query(r#"UPDATE "Organization" SET settings=jsonb_set(settings,'{dailyMessageShared}',$2::jsonb,true),"updatedAt"=now() WHERE id=$1"#)
          .bind(&u.org).bind(data).execute(&mut *tx).await?;
        let mut count = 0;
        for team in d.teams.iter().filter(|t| t.enabled) {
            upsert(tx, &u.org, &team.id, &p).await?;
            count += 1;
        }
        return notify::audit(
            tx,
            &u.org,
            Some(&u.id),
            "daily_message_config.shared_update",
            "organization",
            &u.org,
            json!({"teamCount":count}),
        )
        .await;
    }
    if !d.enabled {
        return Err(forbidden());
    }
    let id = f.text("id", 191, true)?;
    let mut count = 0;
    let (event, kind) = match action {
        "broadcast" => {
            if !d.messages.iter().any(|m| m.id == id && m.team_id.is_none() && m.active) {
                return Err(bad());
            }
            for t in d.teams.iter().filter(|t| t.enabled) {
                let mut c = d.panels.get(&t.id).cloned().unwrap_or_else(|| views::empty(&t.id));
                c.enabled = true;
                c.mode = DailyMessageMode::Manual;
                c.manual_message_id = Some(id.into());
                upsert(tx, &u.org, &t.id, &c).await?;
                count += 1;
            }
            if count == 0 {
                return Err(forbidden());
            }
            ("daily_message.broadcast", "daily_message")
        }
        "copy" if d.all => {
            let src = d.panels.get(id).ok_or_else(bad)?;
            let private = src
                .manual_message_id
                .as_ref()
                .is_some_and(|id| !d.messages.iter().any(|m| m.id == *id && m.team_id.is_none() && m.active));
            for t in d.teams.iter().filter(|t| t.enabled && t.id != id) {
                let mut c = src.clone();
                if private {
                    c.mode = d.panels.get(&t.id).map_or(DailyMessageMode::DailyRandom, |p| p.mode);
                    c.manual_message_id = d.panels.get(&t.id).and_then(|p| p.manual_message_id.clone());
                }
                upsert(tx, &u.org, &t.id, &c).await?;
                count += 1;
            }
            ("daily_message_config.apply_all", "team")
        }
        _ => return Err(forbidden()),
    };
    notify::audit(tx, &u.org, Some(&u.id), event, kind, id, json!({"teamCount":count})).await
}
async fn message(tx: &mut PgConnection, u: &User, d: &Library, f: &Fields) -> Result<()> {
    let create = f.get("action") == "create";
    let id = if create { Uuid::new_v4().simple().to_string() } else { f.text("id", 191, true)?.into() };
    if !create {
        let old = d.messages.iter().find(|m| m.id == id).ok_or_else(forbidden)?;
        d.manage(old.team_id.as_deref())?;
        if f.get("action") == "delete" {
            let reset=sqlx::query(r#"UPDATE "DailyMessageConfig" SET mode='DAILY_RANDOM',"manualMessageId"=NULL,"updatedAt"=now() WHERE "organizationId"=$1 AND "manualMessageId"=$2"#)
              .bind(&u.org).bind(&id).execute(&mut *tx).await?.rows_affected();
            if d.shared.as_ref().and_then(|p| p.manual_message_id.as_ref()) == Some(&id) {
                sqlx::query(r#"UPDATE "Organization" SET settings=jsonb_set(jsonb_set(settings,'{dailyMessageShared,manualMessageId}','null'),'{dailyMessageShared,mode}','"DAILY_RANDOM"'),"updatedAt"=now() WHERE id=$1"#)
                  .bind(&u.org).execute(&mut *tx).await?;
            }
            sqlx::query(r#"DELETE FROM "DailyMessage" WHERE "organizationId"=$1 AND id=$2"#)
                .bind(&u.org)
                .bind(&id)
                .execute(&mut *tx)
                .await?;
            return notify::audit(
                tx,
                &u.org,
                Some(&u.id),
                "daily_message.delete",
                "daily_message",
                &id,
                json!({"teamId":old.team_id,"resetCount":reset}),
            )
            .await;
        }
    }
    let m = normalize_daily_message_input(&DailyMessageInput {
        team_id: opt(f, "teamId"),
        text: f.get("text").into(),
        origin: opt(f, "origin"),
        culture: opt(f, "culture"),
        country: opt(f, "country"),
        theme: f.get("theme").into(),
        tone: f.get("tone").into(),
        active: Some(f.enabled("active")),
        author: opt(f, "author"),
        source: opt(f, "source"),
    })
    .map_err(planstore::domain)?;
    d.manage(m.team_id.as_deref())?;
    if !create {
        let incompatible: bool = sqlx::query_scalar(
            r#"SELECT EXISTS(SELECT FROM "DailyMessageConfig"
            WHERE "organizationId"=$1 AND "manualMessageId"=$2 AND mode='MANUAL'
              AND (NOT $3 OR ($4::text IS NOT NULL AND "teamId"<>$4)))"#,
        )
        .bind(&u.org)
        .bind(&id)
        .bind(m.active)
        .bind(&m.team_id)
        .fetch_one(&mut *tx)
        .await?;
        if incompatible
            || d.shared.as_ref().and_then(|p| p.manual_message_id.as_ref()) == Some(&id)
                && (!m.active || m.team_id.is_some())
        {
            return Err(Problem::rule(
                StatusCode::CONFLICT,
                "daily_message_in_manual_use",
                "Changez d’abord la sélection manuelle de ce message.",
            ));
        }
    }
    let sql = if create {
        r#"INSERT INTO "DailyMessage"(id,"organizationId","teamId",text,origin,culture,country,theme,tone,active,author,source,"createdById","updatedAt")
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,now())"#
    } else {
        r#"UPDATE "DailyMessage" SET "teamId"=$3,text=$4,origin=$5,culture=$6,country=$7,theme=$8,tone=$9,active=$10,author=$11,source=$12,"updatedAt"=now()
        WHERE id=$1 AND "organizationId"=$2"#
    };
    let mut q = sqlx::query(sql)
        .bind(&id)
        .bind(&u.org)
        .bind(&m.team_id)
        .bind(&m.text)
        .bind(&m.origin)
        .bind(&m.culture)
        .bind(&m.country)
        .bind(&m.theme)
        .bind(&m.tone)
        .bind(m.active)
        .bind(&m.author)
        .bind(&m.source);
    if create {
        q = q.bind(&u.id)
    }
    if q.execute(&mut *tx).await?.rows_affected() != 1 {
        return Err(forbidden());
    }
    let event = if create { "daily_message.create" } else { "daily_message.update" };
    notify::audit(
        tx,
        &u.org,
        Some(&u.id),
        event,
        "daily_message",
        &id,
        json!({"teamId":m.team_id,"active":m.active,"theme":m.theme,"tone":m.tone}),
    )
    .await
}
