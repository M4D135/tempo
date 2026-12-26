use super::*;
pub(super) async fn calendar(tx: &mut PgConnection, org: &str, paris: &str, year: i32) -> Result<()> {
    let cal = sqlx::query_scalar::<_, String>(
        r#"UPDATE "Site" SET name='Paris' WHERE id=$1 AND "organizationId"=$2 RETURNING "holidayCalendarId""#,
    )
    .bind(paris)
    .bind(org)
    .fetch_one(&mut *tx)
    .await?;
    for h in
        crate::holidays::catalogue(crate::holidays::Years { start_year: year - 1, end_year: year - 1 }, "metropole")
            .map_err(planstore::domain)?
    {
        sqlx::query(
            r#"INSERT INTO "Holiday"(id,"holidayCalendarId",date,name,source) VALUES($1,$2,$3,$4,'OFFICIAL_FR')"#,
        )
        .bind(id())
        .bind(&cal)
        .bind(h.date.to_string())
        .bind(h.name)
        .execute(&mut *tx)
        .await?;
    }
    let zone = SchoolHolidayZone::B;
    for y in [year - 1, year] {
        if school::available_school_holiday_years(zone).contains(&y) {
            holidayadmin::sync_school(tx, org, zone, Some(y)).await?;
        }
    }
    sqlx::query(
        r#"INSERT INTO "TeamEventType"(id,"organizationId",label,emoji,color,"sortOrder","updatedAt")
        VALUES($1,$2,'Événement d’équipe','📅','#5B5BD6',100,now())"#,
    )
    .bind(id())
    .bind(org)
    .execute(&mut *tx)
    .await?;
    for (i, (days, label)) in [
        (0, "Le jour même"),
        (1, "1 jour avant"),
        (2, "2 jours avant"),
        (7, "1 semaine avant"),
        (14, "2 semaines avant"),
    ]
    .into_iter()
    .enumerate()
    {
        sqlx::query(
            r#"INSERT INTO "TeamEventReminderOption"(id,"organizationId","daysBefore",label,"sortOrder","updatedAt")
            VALUES($1,$2,$3,$4,$5,now())"#,
        )
        .bind(id())
        .bind(org)
        .bind(days)
        .bind(label)
        .bind(10 * (i as i32 + 1))
        .execute(&mut *tx)
        .await?;
    }
    for (code, name) in [
        ("CP", "CP"),
        ("RECUP", "récupération"),
        ("CSS", "sans solde"),
        ("MAL", "maladie"),
        ("FAM", "événement familial"),
        ("FORM", "formation"),
        ("AUTRE", "autre"),
    ] {
        sqlx::query(r#"UPDATE "LeavePolicy" p SET name=$3 FROM "LeaveType" l WHERE l.id=p."leaveTypeId" AND l."organizationId"=$1 AND l.code=$2"#)
            .bind(org).bind(code).bind(format!("Politique {name}")).execute(&mut *tx).await?;
    }
    Ok(())
}
pub(super) async fn staff(tx: &mut PgConnection, s: &mut Sample, paris: &str, full: &str, proof: &str) -> Result<()> {
    let lyon = id();
    let part = id();
    sqlx::query(
        r#"INSERT INTO "Site"(id,"organizationId",name,"holidayCalendarId")
        SELECT $1,$2,'Lyon',"holidayCalendarId" FROM "Site" WHERE "organizationId"=$2 AND id=$3"#,
    )
    .bind(&lyon)
    .bind(&s.org)
    .bind(paris)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        r#"INSERT INTO "WorkSchedule"(id,"organizationId",name) VALUES($1,$2,'Temps partiel 80 % (sans mercredi)')"#,
    )
    .bind(&part)
    .bind(&s.org)
    .execute(&mut *tx)
    .await?;
    for day in 1..=7 {
        sqlx::query(r#"INSERT INTO "WorkScheduleDay"(id,"workScheduleId",weekday,working,"morningWorking","afternoonWorking") VALUES($1,$2,$3,$4,$4,$4)"#)
            .bind(id()).bind(&part).bind(day).bind(day<=5 && day!=3).execute(&mut *tx).await?;
    }
    for (name, color, min, mode, avatar) in [
        ("Plateforme", "#5457D6", 2, "WARN", "🌟"),
        ("Support", "#0EA5A0", 2, "BLOCK", "🚀"),
        ("Cybersécurité", "#E05C6E", 1, "WARN", "🧭"),
        ("Data", "#D68A2E", 1, "WARN", "🛠️"),
    ] {
        let team = id();
        sqlx::query(
            r#"INSERT INTO "Team"(id,"organizationId",name,color,"minimumAvailable","coverageMode","avatarValue")
           VALUES($1,$2,$3,$4,$5,$6::text::"RuleMode",$7)"#,
        )
        .bind(&team)
        .bind(&s.org)
        .bind(name)
        .bind(color)
        .bind(min)
        .bind(mode)
        .bind(avatar)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            r#"INSERT INTO "DailyMessageConfig"(id,"organizationId","teamId","updatedAt") VALUES($1,$2,$3,now())"#,
        )
        .bind(id())
        .bind(&s.org)
        .bind(&team)
        .execute(&mut *tx)
        .await?;
        s.teams.push(team);
    }
    let credential = provision::Credential { temporary: String::new(), proof: proof.into() };
    for (key, email, first, last, role, birth, team, boss) in [
        ("admin", "admin@tempo.local", "Claire", "Fontaine", "ADMIN", "1985-01-14", 4, ""),
        ("manager", "manager@tempo.local", "Nicolas", "Bertrand", "MANAGER", "1987-08-12", 0, "admin"),
        ("manager2", "sophie.marchand@tempo.local", "Sophie", "Marchand", "MANAGER", "1990-04-03", 1, "admin"),
        ("employee", "collaborateur@tempo.local", "Léa", "Robin", "EMPLOYEE", "1994-08-17", 0, "manager"),
        ("auditor", "auditeur@tempo.local", "Marc", "Ferrand", "AUDITOR", "1978-11-26", 4, ""),
        ("nino", "hugo.vincent@tempo.local", "Hugo", "Vincent", "EMPLOYEE", "1992-02-29", 0, "manager"),
        ("awa", "camille.roux@tempo.local", "Camille", "Roux", "EMPLOYEE", "1993-06-08", 0, "manager"),
        ("theo", "theo.lambert@tempo.local", "Théo", "Lambert", "EMPLOYEE", "1996-10-21", 0, "manager"),
        ("ines", "julie.mercier@tempo.local", "Julie", "Mercier", "EMPLOYEE", "1990-12-05", 1, "manager2"),
        ("bruno", "bruno.petit@tempo.local", "Bruno", "Petit", "EMPLOYEE", "1984-03-19", 1, "manager2"),
        ("jade", "jade.morel@tempo.local", "Jade", "Morel", "EMPLOYEE", "1997-07-30", 1, "manager2"),
        ("omar", "antoine.leroy@tempo.local", "Antoine", "Leroy", "EMPLOYEE", "1989-09-11", 2, "manager"),
        ("elsa", "sarah.lemoine@tempo.local", "Sarah", "Lemoine", "EMPLOYEE", "1995-05-24", 3, "manager2"),
    ] {
        let user = provision::NewAccount {
            email,
            first,
            last,
            roles: vec![role.to_owned()],
            birth: Some(birth),
            visible: true,
            team: s.teams.get(team).map(String::as_str),
            manager: s.users.get(boss).map(String::as_str),
            site: Some(if key == "jade" { &lyon } else { paris }),
            schedule: Some(if key == "theo" { &part } else { full }),
            ..Default::default()
        }
        .create(tx, &s.org, Authority::Local, &credential)
        .await?;
        s.users.insert(key, user);
    }
    sqlx::query(r#"UPDATE "User" SET "mustChangePassword"=false,"isSuperAdmin"=(id=$2) WHERE "organizationId"=$1"#)
        .bind(&s.org)
        .bind(&s.users["admin"])
        .execute(&mut *tx)
        .await?;
    for (i, t) in s.teams.iter().enumerate() {
        sqlx::query(r#"UPDATE "Team" SET "managerId"=$3 WHERE "organizationId"=$1 AND id=$2"#)
            .bind(&s.org)
            .bind(t)
            .bind(&s.users[if i % 2 == 0 { "manager" } else { "manager2" }])
            .execute(&mut *tx)
            .await?;
    }
    Ok(())
}
pub(super) async fn qualifications(tx: &mut PgConnection, s: &Sample) -> Result<()> {
    for (name, description, rank, mode, primary, backup) in [
        ("Kubernetes", "Administration du cluster", 3, "WARN", "employee", "nino"),
        ("PostgreSQL", "Bases de données de production", 3, "WARN", "awa", "employee"),
        ("Réseau", "Infrastructure réseau et VPN", 2, "WARN", "omar", ""),
        ("Support N3", "Escalade niveau 3", 2, "BLOCK", "bruno", "ines"),
    ] {
        let skill = id();
        sqlx::query(r#"INSERT INTO "Skill"(id,"organizationId",name,description,criticality,"minimumAvailable",mode) VALUES($1,$2,$3,$4,$5,1,$6::text::"RuleMode")"#)
            .bind(&skill).bind(&s.org).bind(name).bind(description).bind(rank).bind(mode).execute(&mut *tx).await?;
        for key in [primary, backup].into_iter().filter(|k| !k.is_empty()) {
            sqlx::query(r#"INSERT INTO "UserSkill"("userId","skillId","primary") VALUES($1,$2,$3)"#)
                .bind(&s.users[key])
                .bind(&skill)
                .bind(key == primary)
                .execute(&mut *tx)
                .await?;
        }
    }
    let period = id();
    sqlx::query(r#"INSERT INTO "SensitivePeriod"(id,"organizationId",title,description,"startDate","endDate",mode) VALUES($1,$2,
        'Migration ERP — gel des changements','Bascule du nouvel ERP : présence renforcée attendue côté Plateforme.',$3,$4,'WARN')"#)
        .bind(&period).bind(&s.org).bind((s.today+Days::new(20)).to_string()).bind((s.today+Days::new(27)).to_string()).execute(&mut *tx).await?;
    sqlx::query(r#"INSERT INTO "SensitivePeriodTeam"("sensitivePeriodId","teamId") VALUES($1,$2)"#)
        .bind(&period)
        .bind(&s.teams[0])
        .execute(&mut *tx)
        .await?;
    sqlx::query(r#"INSERT INTO "Delegation"(id,"delegatorId","delegateId","startsAt","endsAt") VALUES($1,$2,$3,now()-interval '1 day',now()+interval '7 days')"#)
        .bind(id()).bind(&s.users["manager2"]).bind(&s.users["manager"]).execute(&mut *tx).await?;
    Ok(())
}
