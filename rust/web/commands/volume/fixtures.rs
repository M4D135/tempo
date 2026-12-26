use super::*;
use crate::{
    ledger::Kind,
    period::Period,
    planning::PlanningShift,
    planning_settings::{TeamPlanningRevision, default_team_planning_settings},
    shift_time::civil_time_to_instant,
};
use accounts::{Ledger, Post, PostOptions};
fn id() -> String {
    Uuid::new_v4().simple().to_string()
}
pub(super) async fn make(c: &Config, scenario: &str, size: &Size, slug: &str) -> Result<Data> {
    let mut tx = c.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE").execute(&mut *tx).await?;
    let today = Utc::now().with_timezone(&chrono_tz::Europe::Paris).date_naive();
    let start = today + Days::new(7);
    let end = start + Days::new(WINDOW as u64 - 1);
    let config = Period { start_month: 4, start_day: 1 };
    let year = config.year(today);
    let period = config.bounds(year).map_err(planstore::domain)?.0;
    let org = id();
    let role = id();
    let lt = id();
    let per = size.people / size.teams;
    let teams = (0..size.teams).map(|_| id()).collect::<Vec<_>>();
    let users = (0..size.people).map(|_| id()).collect::<Vec<_>>();
    sqlx::query(r#"INSERT INTO "Organization"(id,slug,name,timezone,settings,"updatedAt") VALUES($1,$2,$3,'Europe/Paris',$4,now())"#)
        .bind(&org).bind(slug).bind(format!("Volumétrie synthétique {scenario}")).bind(json!({"leavePeriod":config,"fixture":MARK})).execute(&mut *tx).await?;
    sqlx::query(r#"INSERT INTO "AclRole"(id,"organizationId",name,permissions,"updatedAt")
        VALUES($1,$2,'Pilotage synthétique','["team.manage","calendar.view.all","calendar.view.team","request.view.all"]',now())"#)
        .bind(&role).bind(&org).execute(&mut *tx).await?;
    sqlx::query(r#"INSERT INTO "Team"(id,"organizationId",name) SELECT t,$1,'Équipe synthétique '||n FROM unnest($2::text[]) WITH ORDINALITY a(t,n)"#)
        .bind(&org).bind(&teams).execute(&mut *tx).await?;
    sqlx::query(
        r#"INSERT INTO "User"(id,"organizationId",email,"firstName","lastName","primaryTeamId","updatedAt")
        SELECT person,$1,(CASE WHEN n=1 THEN 'manager' ELSE 'personne-'||(n-1) END)||'@'||$3||'.invalid',
        CASE WHEN n=1 THEN 'Pilote' ELSE 'Personne' END,'Synthétique '||n,($4::text[])[1+(n-1)/$5::int],now()
        FROM unnest($2::text[]) WITH ORDINALITY a(person,n)"#,
    )
    .bind(&org)
    .bind(&users)
    .bind(slug)
    .bind(&teams)
    .bind(per as i32)
    .execute(&mut *tx)
    .await?;
    sqlx::query(r#"UPDATE "Team" SET "managerId"=$2 WHERE "organizationId"=$1"#)
        .bind(&org)
        .bind(&users[0])
        .execute(&mut *tx)
        .await?;
    sqlx::query(r#"INSERT INTO "UserAclRole"(id,"userId","roleId") VALUES($1,$2,$3)"#)
        .bind(id())
        .bind(&users[0])
        .bind(role)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        r#"INSERT INTO "LeaveType"(id,"organizationId",code,label) VALUES($1,$2,'SYNTH','Absence synthétique')"#,
    )
    .bind(&lt)
    .bind(&org)
    .execute(&mut *tx)
    .await?;
    let manager = actor(&mut tx, &org, &users[0]).await?;
    let mut ledger = Ledger::new(org.clone());
    for user in &users {
        let account = ledger.ensure_account(&mut tx, user, &lt, year).await?;
        for (kind, quantity, date, reason) in [
            (Kind::Allocation, 25., period, "Allocation synthétique"),
            (Kind::Adjustment, -1.5, today, "Ajustement synthétique"),
        ] {
            ledger
                .post_transaction(
                    &mut tx,
                    Post {
                        account_id: &account,
                        request_id: None,
                        adjustment_request_id: None,
                        source_key: None,
                        kind,
                        quantity,
                        effective_date: &date.to_string(),
                        reason: Some(reason),
                        created_by_id: None,
                    },
                    PostOptions::default(),
                )
                .await?;
        }
    }
    ledger.settle_closed_accounts(&mut tx).await?;
    sqlx::query(r#"WITH rows AS (
        SELECT person,i,$4::date+((i-($5-10))*3+(n-1)%3)::int AS first FROM unnest($2::text[]) WITH ORDINALITY a(person,n)
        CROSS JOIN generate_series(0,$5::int-1) i)
        INSERT INTO "LeaveRequest"(id,"organizationId","userId","leaveTypeId","startDate","endDate","chargedQuantity",status,"updatedAt")
        SELECT gen_random_uuid()::text,$1,person,$3,first::text,(first+i%2)::text,1+i%2,
        (CASE WHEN i%10<7 THEN 'APPROVED' WHEN i%10<9 THEN 'PENDING' ELSE 'CANCELLED' END)::"LeaveRequestStatus",now() FROM rows"#)
        .bind(&org).bind(&users).bind(&lt).bind(PgCivil(start)).bind((size.requests/size.people) as i32).execute(&mut *tx).await?;
    for (team, staff) in teams.iter().zip(users.chunks(per)) {
        shifts(&mut tx, &manager, team, staff, start, end).await?;
    }
    let raw=sqlx::query_as::<_,(i64,i64,i64,i64,i64,i64)>(r#"SELECT
        (SELECT count(*) FROM "User" WHERE "organizationId"=$1),(SELECT count(*) FROM "Team" WHERE "organizationId"=$1),
        (SELECT count(*) FROM "LeaveRequest" WHERE "organizationId"=$1),(SELECT count(*) FROM "LeaveBalanceAccount" WHERE "leaveTypeId"=$2),
        (SELECT count(*) FROM "LeaveBalanceTransaction" x JOIN "LeaveBalanceAccount" b ON b.id=x."accountId" WHERE b."leaveTypeId"=$2),
        (SELECT count(*) FROM "TeamShift" WHERE "organizationId"=$1 AND active)"#).bind(&org).bind(&lt).fetch_one(&mut *tx).await?;
    let n = size.people as i64;
    if raw != (n, size.teams as i64, size.requests as i64, n, n * 2, n * WINDOW as i64) {
        return Err(invalid());
    }
    let counts =
        json!({"users":raw.0,"teams":raw.1,"requests":raw.2,"accounts":raw.3,"ledgerEntries":raw.4,"shifts":raw.5});
    tx.commit().await?;
    Ok(Data { manager, users, teams, start, end, period, counts })
}
async fn shifts(
    tx: &mut PgConnection,
    u: &User,
    team: &str,
    people: &[String],
    start: NaiveDate,
    end: NaiveDate,
) -> Result<()> {
    let cfg = default_team_planning_settings(start, Some("Europe/Paris"));
    let revision = TeamPlanningRevision { effective_from: start, version: 1, settings: cfg.clone() };
    let draft = id();
    sqlx::query(r#"INSERT INTO "TeamPlanningConfig"(id,"organizationId","teamId",version,"effectiveFrom",mode,"timeZone",settings,"createdById","updatedAt")
        VALUES($1,$2,$3,1,$4,'OFFICE',$5,$6,$7,now())"#)
        .bind(id()).bind(&u.org).bind(team).bind(start.to_string()).bind(&cfg.timezone).bind(json!(cfg)).bind(&u.id).execute(&mut *tx).await?;
    sqlx::query(r#"INSERT INTO "TeamPlanningDraft"(id,"organizationId","teamId","startDate","endDate","configVersion","settingsSnapshot","createdById","updatedAt")
        VALUES($1,$2,$3,$4,$5,1,$6,$7,now())"#)
        .bind(&draft).bind(&u.org).bind(team).bind(start.to_string()).bind(end.to_string()).bind(json!({"revisions":[revision]})).bind(&u.id).execute(&mut *tx).await?;
    let mut rows = Vec::new();
    for (day, date) in start.iter_days().take(WINDOW).enumerate() {
        let slot = &cfg.slots[day % cfg.slots.len()];
        let starts_at = civil_time_to_instant(date, slot.start_minute, &cfg.timezone).map_err(planstore::domain)?;
        let ends_at =
            civil_time_to_instant(date + Days::new(slot.end_day_offset as u64), slot.end_minute, &cfg.timezone)
                .map_err(planstore::domain)?;
        for person in people {
            rows.push(PlanningShift {
                id: id(),
                team_id: team.into(),
                user_id: person.clone(),
                date,
                slot_code: slot.code.clone(),
                position_code: cfg.positions[0].code.clone(),
                start_minute: slot.start_minute,
                end_minute: slot.end_minute,
                end_day_offset: slot.end_day_offset,
                break_minutes: slot.break_minutes,
                planned_breaks: None,
                required_skill_ids: vec![],
                time_zone: cfg.timezone.clone(),
                starts_at,
                ends_at,
            });
        }
    }
    schedule::insert_shifts(tx, &u.org, &draft, &rows).await?;
    sqlx::query(r#"UPDATE "TeamPlanningDraft" SET status='PUBLISHED',"publishedAt"=now(),"publishedById"=$3 WHERE "organizationId"=$1 AND id=$2"#)
        .bind(&u.org).bind(&draft).bind(&u.id).execute(&mut *tx).await?;
    sqlx::query(r#"UPDATE "TeamShift" SET active=true WHERE "organizationId"=$1 AND "draftId"=$2"#)
        .bind(&u.org)
        .bind(&draft)
        .execute(tx)
        .await?;
    Ok(())
}

pub(super) async fn purge(c: &Config, slug: &str) -> Result<()> {
    if !slug.starts_with(PREFIX) {
        return Err(invalid());
    }
    store::serializable(&c.pool,&slug,|tx,slug|Box::pin(async move{
        let org=sqlx::query_scalar::<_,String>(r#"SELECT o.id FROM "Organization" o
            WHERE o.slug=$1 AND current_database() LIKE '%\_test' AND
            (o.settings->>'fixture'=$2 OR o.name IN ('Volumétrie synthétique small','Volumétrie synthétique large'))
            AND NOT EXISTS(SELECT FROM "User" u WHERE u."organizationId"=o.id AND
                (right(u.email,length(o.slug)+9)<>'@'||o.slug||'.invalid' OR u."passwordHash" IS NOT NULL OR u."identitySubjectId" IS NOT NULL))
            AND NOT EXISTS(SELECT FROM "LeaveType" l WHERE l."organizationId"=o.id AND l.code<>'SYNTH')
            FOR UPDATE"#).bind(slug).bind(MARK).fetch_optional(&mut *tx).await?.ok_or_else(invalid)?;
        sqlx::query("SET LOCAL tempo.test_cleanup='1'").execute(&mut *tx).await?;
        for query in [
            r#"DELETE FROM "LeaveBalanceTransaction" x USING "LeaveBalanceAccount" a,"User" u WHERE x."accountId"=a.id AND a."userId"=u.id AND u."organizationId"=$1"#,
            r#"DELETE FROM "LeaveBalanceAccount" a USING "User" u WHERE a."userId"=u.id AND u."organizationId"=$1"#,
            r#"DELETE FROM "Notification" n USING "User" u WHERE n."userId"=u.id AND u."organizationId"=$1"#,
            r#"DELETE FROM "AuditEvent" WHERE "organizationId"=$1"#,
            r#"DELETE FROM "LeaveRequest" WHERE "organizationId"=$1"#,
            r#"DELETE FROM "TeamShift" WHERE "organizationId"=$1"#,
            r#"DELETE FROM "TeamPlanningDraft" WHERE "organizationId"=$1"#,
            r#"DELETE FROM "TeamPlanningConfig" WHERE "organizationId"=$1"#,
            r#"UPDATE "User" SET "primaryTeamId"=NULL WHERE "organizationId"=$1"#,
            r#"DELETE FROM "Team" WHERE "organizationId"=$1"#,
            r#"DELETE FROM "LeaveType" WHERE "organizationId"=$1"#,
            r#"DELETE FROM "UserAclRole" a USING "User" u WHERE a."userId"=u.id AND u."organizationId"=$1"#,
            r#"DELETE FROM "User" WHERE "organizationId"=$1"#,
            r#"DELETE FROM "AclRole" WHERE "organizationId"=$1"#,
            r#"DELETE FROM "Organization" WHERE id=$1"#,
        ]{sqlx::query(query).bind(&org).execute(&mut *tx).await?;}
        Ok(())
    })).await
}
