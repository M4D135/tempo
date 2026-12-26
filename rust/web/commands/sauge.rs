//! Configuration historique de Service SAUGE. Le catalogue ne stocke que
//! les empreintes des adresses attendues. Aucune adresse dans le rapport.
use super::*;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Activity {
    name: String,
    description: String,
    color: String,
    coverage_threshold_type: String,
    minimum_available: i32,
    minimum_available_percent: i32,
    coverage_mode: String,
    contacts: Vec<String>,
}
fn catalog() -> Result<Vec<Activity>> {
    let data: Vec<Activity> = serde_json::from_str(include_str!("sauge.json")).map_err(|_| invalid())?;
    let unique = data.iter().flat_map(|a| &a.contacts).collect::<HashSet<_>>();
    if data.len() != 6
        || data[0].name != "Management"
        || data[0].contacts.len() != 2
        || data[5].name != "À affecter"
        || !data[5].contacts.is_empty()
        || unique.len() != 23
        || data.iter().map(|a| a.contacts.len()).sum::<usize>() != 23
    {
        return Err(invalid());
    }
    Ok(data)
}
fn contact(email: &str) -> String {
    format!("{:x}", Sha256::digest(email.to_lowercase().as_bytes()))
}

pub(super) async fn run(c: &Config) -> Result<Value> {
    confirm_target(c, "TEMPO_CONFIRM_SAUGE_ACTIVITIES").await?;
    store::serializable(&c.pool, &catalog()?, |tx, data| Box::pin(apply(tx, data))).await
}

async fn apply(tx: &mut PgConnection, data: &[Activity]) -> Result<Value> {
    let Some(org) =
        sqlx::query_scalar::<_, String>(r#"SELECT id FROM "Organization" WHERE slug='service-sauge' FOR UPDATE"#)
            .fetch_optional(&mut *tx)
            .await?
    else {
        return Ok(json!({"skipped":true}));
    };
    let people = sqlx::query_as::<_, (String, String, bool)>(
        r#"SELECT id,email,status='ACTIVE' FROM "User" WHERE "organizationId"=$1 ORDER BY id FOR UPDATE"#,
    )
    .bind(&org)
    .fetch_all(&mut *tx)
    .await?;
    let by_contact = people.iter().map(|(id, email, _)| (contact(email), id)).collect::<HashMap<_, _>>();
    let mut teams = HashMap::new();
    if by_contact.len() != people.len() {
        return Err(invalid());
    }
    for (index, activity) in data.iter().enumerate() {
        for hash in &activity.contacts {
            let user = *by_contact.get(hash).ok_or_else(invalid)?;
            if teams.insert(user, index).is_some() {
                return Err(invalid());
            }
        }
    }
    let leaders = data[0].contacts.iter().map(|c| by_contact[c]).collect::<Vec<_>>();
    let role = sqlx::query_scalar::<_, String>(
        r#"SELECT id FROM "AclRole" WHERE "organizationId"=$1 AND "isSystem" AND "sortOrder"=100 FOR SHARE"#,
    )
    .bind(&org)
    .fetch_all(&mut *tx)
    .await?;
    let [role] = role.as_slice() else { return Err(invalid()) };
    let mut ids = Vec::new();
    for (a, avatar) in data.iter().zip(["🌟", "🚀", "🧭", "🛠️", "🎯", "🧩"]) {
        // Ne pas écraser les seuils et avatars modifiés par l'équipe.
        ids.push(sqlx::query_scalar::<_,String>(r#"INSERT INTO "Team"(id,"organizationId",name,description,"managerId",color,"avatarValue","coverageThresholdType","minimumAvailable","minimumAvailablePercent","coverageMode",active)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8::text::"CoverageThresholdType",$9,$10,$11::text::"RuleMode",true)
            ON CONFLICT("organizationId",name) DO UPDATE SET description=excluded.description,"managerId"=excluded."managerId",color=excluded.color,active=true RETURNING id"#)
            .bind(Uuid::new_v4().simple().to_string()).bind(&org).bind(&a.name).bind(&a.description).bind(leaders[0]).bind(&a.color)
            .bind(avatar).bind(&a.coverage_threshold_type).bind(a.minimum_available).bind(a.minimum_available_percent).bind(&a.coverage_mode).fetch_one(&mut *tx).await?);
    }
    sqlx::query(r#"UPDATE "Team" SET active=false WHERE "organizationId"=$1 AND NOT(id=ANY($2))"#)
        .bind(&org)
        .bind(&ids)
        .execute(&mut *tx)
        .await?;
    for (id, ..) in &people {
        let team = &ids[teams.get(id).copied().unwrap_or(5)];
        sqlx::query(r#"UPDATE "User" SET "primaryTeamId"=$3,"calendarTeamId"=NULL,"managerId"=NULLIF($4::text,id),"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2"#)
            .bind(id).bind(&org).bind(team).bind(leaders[0]).execute(&mut *tx).await?;
    }
    sqlx::query(r#"UPDATE "User" SET role='MANAGER' WHERE "organizationId"=$1 AND id=ANY($2)"#)
        .bind(&org)
        .bind(&leaders)
        .execute(&mut *tx)
        .await?;
    sqlx::query(r#"DELETE FROM "TeamRuleEditor" e USING "User" u WHERE e."teamId"=ANY($1) AND e."userId"=u.id AND u."organizationId"=$2 AND NOT(u.id=ANY($3))"#)
        .bind(&ids).bind(&org).bind(&leaders).execute(&mut *tx).await?;
    let skill=sqlx::query_scalar::<_,String>(r#"INSERT INTO "Skill"(id,"organizationId",name,description,criticality,"minimumAvailable",mode,active)
        VALUES($1,$2,'Suppléance Management','Nicolas et Damien assurent la continuité managériale.',3,1,'WARN',true)
        ON CONFLICT("organizationId",name) DO UPDATE SET description=excluded.description,criticality=3,"minimumAvailable"=1,mode='WARN',active=true RETURNING id"#)
        .bind(Uuid::new_v4().simple().to_string()).bind(&org).fetch_one(&mut *tx).await?;
    sqlx::query(r#"DELETE FROM "UserSkill" k USING "User" u WHERE k."skillId"=$1 AND k."userId"=u.id AND u."organizationId"=$2 AND NOT(u.id=ANY($3))"#)
        .bind(&skill).bind(&org).bind(&leaders).execute(&mut *tx).await?;
    for (user, kind) in leaders.iter().zip(["OWNER", "DEPUTY"]) {
        sqlx::query(r#"INSERT INTO "UserAclRole"(id,"userId","roleId") VALUES($1,$2,$3) ON CONFLICT("userId","roleId") DO NOTHING"#)
            .bind(Uuid::new_v4().simple().to_string()).bind(user).bind(role).execute(&mut *tx).await?;
        sqlx::query(r#"INSERT INTO "UserSkill"("userId","skillId","primary") VALUES($1,$2,true) ON CONFLICT("userId","skillId") DO UPDATE SET "primary"=true"#)
            .bind(user).bind(&skill).execute(&mut *tx).await?;
        for team in &ids {
            sqlx::query(r#"INSERT INTO "TeamRuleEditor"(id,"teamId","userId",role) VALUES($1,$2,$3,$4::text::"TeamRuleEditorRole")
                ON CONFLICT("teamId","userId") DO UPDATE SET role=excluded.role"#)
                .bind(Uuid::new_v4().simple().to_string()).bind(team).bind(user).bind(kind).execute(&mut *tx).await?;
        }
    }
    for (code, label, index) in [("CP", "Congé", 1), ("FORM", "Formation", 2), ("MAL", "Maladie", 3)] {
        sqlx::query(r#"UPDATE "LeaveType" SET label=$3,description=NULL,active=true,"sortOrder"=$4 WHERE "organizationId"=$1 AND code=$2"#)
            .bind(&org).bind(code).bind(label).bind(index).execute(&mut *tx).await?;
    }
    sqlx::query(r#"UPDATE "LeaveType" SET active=false WHERE "organizationId"=$1 AND code IN ('RECUP','AUTRE')"#)
        .bind(&org)
        .execute(&mut *tx)
        .await?;
    notify::audit(tx,&org,Some(leaders[0]),"organization.activities.configure","organization",&org,
        json!({"source":"nicolas-dialogue-2026-07-30","activities":data.iter().map(|a|&a.name).collect::<Vec<_>>(),"managers":leaders})).await?;
    Ok(
        json!({"teams":ids.len(),"users":people.len(),"activeUsers":people.iter().filter(|p|p.2).count(),"fallbackUsers":people.len()-teams.len()}),
    )
}

#[tokio::test]
#[ignore = "Base locale de test migrée et vide"]
async fn matching_is_all_or_nothing_and_thresholds_survive_replay() {
    let c = Config::load().expect("test");
    let target = c.reset.target.as_ref().expect("test");
    assert!(target.host == "127.0.0.1" && target.database_name.ends_with("_test") && c.environment == "dev");
    let mut tx = c.pool.begin().await.unwrap();
    let mut data = catalog().ok().unwrap();
    assert_eq!(apply(&mut tx, &data).await.ok().unwrap()["skipped"], true);
    sqlx::query(r#"INSERT INTO "Organization"(id,slug,name,"updatedAt") VALUES('sauge','service-sauge','Exemple',now()),('outside','outside','Autre',now())"#).execute(&mut *tx).await.unwrap();
    onboarding::initialize_roles(&mut tx, "sauge", None).await.ok().unwrap();
    sqlx::query(r#"INSERT INTO "Team"(id,"organizationId",name) VALUES('outside','outside','Autre'),('old','sauge','Ancienne')"#).execute(&mut *tx).await.unwrap();
    for (n, item) in data.iter_mut().flat_map(|a| &mut a.contacts).enumerate() {
        *item = contact(&format!("u{n}@example.invalid"));
    }
    sqlx::query(
        r#"INSERT INTO "User"(id,"organizationId",email,"firstName","lastName","updatedAt")
        SELECT 'user'||n,'sauge','u'||n||'@example.invalid','Membre','Test',now() FROM generate_series(0,21) n"#,
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    assert!(apply(&mut tx, &data).await.is_err());
    sqlx::query(
        r#"INSERT INTO "User"(id,"organizationId",email,"firstName","lastName","updatedAt")
        SELECT 'user'||n,'sauge','u'||n||'@example.invalid','Membre','Test',now() FROM generate_series(22,23) n"#,
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    for _ in 0..2 {
        let r = apply(&mut tx, &data).await.ok().unwrap();
        assert_eq!(r["fallbackUsers"], 1);
        assert_eq!(r["teams"], 6);
        assert!(
            sqlx::query_scalar::<_, bool>(
                r#"SELECT (SELECT count(*) FROM "TeamRuleEditor")=12 AND
            (SELECT count(*) FROM "UserSkill")=2 AND (SELECT count(*) FROM "UserAclRole")=2 AND
            (SELECT active FROM "Team" WHERE id='outside') AND NOT (SELECT active FROM "Team" WHERE id='old') AND
            (SELECT count(*) FROM "User" WHERE "managerId" IS NULL)=1"#
            )
            .fetch_one(&mut *tx)
            .await
            .unwrap()
        );
        sqlx::query(r#"UPDATE "Team" SET "minimumAvailable"=9 WHERE name='SAM'"#).execute(&mut *tx).await.unwrap();
    }
    apply(&mut tx, &data).await.ok().unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i32>(r#"SELECT "minimumAvailable" FROM "Team" WHERE name='SAM'"#)
            .fetch_one(&mut *tx)
            .await
            .unwrap(),
        9
    );
    tx.rollback().await.unwrap();
}
