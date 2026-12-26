use super::*;

pub(super) async fn founder(c: &Config) -> Result<Value> {
    confirm_target(c, "TEMPO_CONFIRM_PLATFORM_ADMIN").await?;
    let address = env("TEMPO_PLATFORM_ADMIN_EMAIL").to_lowercase();
    if address.is_empty() {
        return Err(invalid());
    }
    store::serializable(&c.pool,&address,|tx,email|Box::pin(async move{
        let (id,org)=sqlx::query_as::<_,(String,String)>(r#"SELECT id,"organizationId" FROM "User" WHERE email=$1 AND status='ACTIVE' AND "deletedAt" IS NULL FOR UPDATE"#)
          .bind(email).fetch_optional(&mut *tx).await?.ok_or_else(invalid)?;
        let count=sqlx::query(r#"UPDATE "User" SET "isSuperAdmin"=false,"updatedAt"=now() WHERE "isSuperAdmin" AND id<>$1"#)
          .bind(&id).execute(&mut *tx).await?.rows_affected();
        sqlx::query(r#"UPDATE "User" SET "isSuperAdmin"=true,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2"#)
          .bind(&id).bind(&org).execute(&mut *tx).await?;
        let report=json!({"demotedCount":count});
        notify::audit(tx,&org,Some(&id),"platform.super_admin.normalize","user",&id,report.clone()).await?;
        Ok(report)
    })).await
}

pub(super) async fn migrate(c: &Config) -> Result<Value> {
    confirm_target(c, "TEMPO_CONFIRM_ACL_MIGRATION").await?;
    let orgs =
        sqlx::query_scalar::<_, String>(r#"SELECT id FROM "Organization" ORDER BY id"#).fetch_all(&c.pool).await?;
    let mut total = 0;
    for org in &orgs {
        total += store::serializable(&c.pool, org, |tx, org| Box::pin(migrate_org(tx, org))).await?;
    }
    Ok(json!({"organizations":orgs.len(),"assigned":total}))
}
async fn migrate_org(tx: &mut PgConnection, org: &str) -> Result<u64> {
    sqlx::query(r#"SELECT id FROM "Organization" WHERE id=$1 FOR UPDATE"#).bind(org).fetch_one(&mut *tx).await?;
    onboarding::ensure_roles(tx, org, None, true).await?;
    let mut added = 0;
    // Un profil déjà configuré ne récupère pas les privilèges du champ historique.
    for criterion in [
        r#"r."sortOrder"=CASE u.role WHEN 'ADMIN' THEN 0 WHEN 'MANAGER' THEN 100 WHEN 'EMPLOYEE' THEN 200 WHEN 'AUDITOR' THEN 300 END
           AND NOT EXISTS(SELECT FROM "UserAclRole" a WHERE a."userId"=u.id)"#,
        r#"r."sortOrder"=100 AND (EXISTS(SELECT FROM "Team" t WHERE t."organizationId"=$1 AND t."managerId"=u.id)
           OR EXISTS(SELECT FROM "User" s WHERE s."organizationId"=$1 AND s."managerId"=u.id))"#,
        r#"r."sortOrder"=200 AND EXISTS(SELECT FROM "UserAclRole" a JOIN "AclRole" b ON b.id=a."roleId" AND b."organizationId"=$1
           WHERE a."userId"=u.id AND b."isSystem" AND b."sortOrder"=0)
           AND NOT EXISTS(SELECT FROM "UserAclRole" a JOIN "AclRole" b ON b.id=a."roleId" AND b."organizationId"=$1 WHERE a."userId"=u.id AND b.kind='GRADE')"#,
    ] {
        added+=sqlx::query(&format!(r#"INSERT INTO "UserAclRole"(id,"userId","roleId","createdAt")
            SELECT gen_random_uuid()::text,u.id,r.id,now() FROM "User" u JOIN "AclRole" r ON r."organizationId"=u."organizationId"
            WHERE u."organizationId"=$1 AND u.status='ACTIVE' AND u."deletedAt" IS NULL AND r."isSystem" AND {criterion}
            AND NOT EXISTS(SELECT FROM "UserAclRole" a WHERE a."userId"=u.id AND a."roleId"=r.id)"#))
           .bind(org).execute(&mut *tx).await?.rows_affected();
    }
    Ok(added)
}

pub(super) async fn managers(c: &Config) -> Result<Value> {
    let apply = env("TEMPO_APPLY") == "1";
    store::serializable(&c.pool, &apply, |tx, apply| Box::pin(sync(tx, *apply))).await
}
async fn sync(tx: &mut PgConnection, apply: bool) -> Result<Value> {
    let rows=sqlx::query(r#"SELECT t.id,t."organizationId",t.name,t."managerId",
        (SELECT array_agg(u.id ORDER BY u.id) FROM "User" u WHERE u."organizationId"=t."organizationId" AND u."primaryTeamId"=t.id
         AND u.status='ACTIVE' AND u."deletedAt" IS NULL AND (EXISTS(SELECT FROM "UserAclRole" a
           JOIN "AclRole" r ON r.id=a."roleId" AND r."organizationId"=t."organizationId" AND r."isSystem" AND r."sortOrder"=100 WHERE a."userId"=u.id)
          OR (u.role='MANAGER' AND NOT EXISTS(SELECT FROM "AclRole" r WHERE r."organizationId"=t."organizationId")))) AS candidates
        FROM "Team" t WHERE t.active ORDER BY t."organizationId",t.id"#).fetch_all(&mut *tx).await?;
    let mut teams = 0;
    let mut reports = 0;
    let mut details = vec![];
    for t in rows {
        let team = t.try_get::<&str, _>("id")?;
        let org = t.try_get::<&str, _>("organizationId")?;
        let name = t.try_get::<&str, _>("name")?;
        let candidates = t.try_get::<Option<Vec<String>>, _>("candidates")?.unwrap_or_default();
        let assigned = t.try_get::<Option<&str>, _>("managerId")?;
        let manager = if let Some(id) = assigned {
            id
        } else if let [id] = candidates.as_slice() {
            teams += 1;
            if apply {
                let updated=sqlx::query(r#"UPDATE "Team" SET "managerId"=$1 WHERE id=$2 AND "organizationId"=$3 AND "managerId" IS NULL AND active"#)
                    .bind(id).bind(team).bind(org).execute(&mut *tx).await?;
                if updated.rows_affected() != 1 {
                    return Err(invalid());
                }
            }
            id
        } else {
            details.push(json!({"team":name,"candidates":candidates.len(),"skipped":true}));
            continue;
        };
        let users=sqlx::query_scalar::<_,String>(r#"SELECT id FROM "User" u WHERE "primaryTeamId"=$1 AND "organizationId"=$2 AND id<>$3
          AND "managerId" IS NULL AND status='ACTIVE' AND "deletedAt" IS NULL
          AND EXISTS(SELECT FROM "User" m WHERE m.id=$3 AND m."organizationId"=$2 AND m.status='ACTIVE' AND m."deletedAt" IS NULL)"#)
            .bind(team).bind(org).bind(manager).fetch_all(&mut *tx).await?;
        reports += users.len();
        if apply && !users.is_empty() {
            let updated=sqlx::query(r#"UPDATE "User" SET "managerId"=$1,"updatedAt"=now() WHERE "organizationId"=$2 AND id=ANY($3) AND "managerId" IS NULL AND "primaryTeamId"=$4"#)
                .bind(manager).bind(org).bind(&users).bind(team).execute(&mut *tx).await?;
            if updated.rows_affected() != users.len() as u64 {
                return Err(invalid());
            }
        }
        if assigned.is_none() || !users.is_empty() {
            details.push(json!({"team":name,"managerId":manager,"reports":users.len()}));
        }
    }
    Ok(json!({"apply":apply,"teams":teams,"reports":reports,"details":details}))
}

#[cfg(test)]
#[tokio::test]
#[ignore = "Base vide de test locale"]
async fn scoped_manager_and_acl_backfill() {
    let c = Config::load().expect("test");
    let target = c.reset.target.as_ref().expect("test");
    assert!(target.host == "127.0.0.1" && target.database_name.ends_with("_test") && c.environment == "dev");
    let mut tx = c.pool.begin().await.unwrap();
    let org = Uuid::new_v4().simple().to_string();
    sqlx::query(r#"INSERT INTO "Organization"(id,slug,name,"updatedAt") VALUES($1,$1,'Exemple',now())"#)
        .bind(&org)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(r#"INSERT INTO "Team"(id,"organizationId",name) VALUES($1,$1,'Exemple')"#)
        .bind(&org)
        .execute(&mut *tx)
        .await
        .unwrap();
    for (id, role) in [("member", "EMPLOYEE"), ("boss", "MANAGER"), ("other", "MANAGER"), ("admin", "ADMIN")] {
        sqlx::query(r#"INSERT INTO "User"(id,"organizationId",email,"firstName","lastName","updatedAt",role,"primaryTeamId") VALUES ($1,$2,$1,'Jean','Dupont',now(),$3::text::"Role",$2)"#)
            .bind(id).bind(&org).bind(role).execute(&mut *tx).await.unwrap();
    }
    let p = sync(&mut tx, true).await.unwrap_or_else(|_| panic!("ambiguïté"));
    assert_eq!(p["teams"], 0);
    assert!(migrate_org(&mut tx, &org).await.is_ok_and(|n| n == 5));
    sqlx::query(r#"UPDATE "User" SET role='ADMIN',"primaryTeamId"=NULL WHERE id='other' AND "organizationId"=$1"#)
        .bind(&org)
        .execute(&mut *tx)
        .await
        .unwrap();
    assert!(migrate_org(&mut tx, &org).await.is_ok_and(|n| n == 0));
    for apply in [false, true] {
        let p = sync(&mut tx, apply).await.unwrap_or_else(|_| panic!("responsabilité"));
        assert_eq!(p["teams"], 1);
        assert_eq!(p["reports"], 2);
    }
    let p = sync(&mut tx, true).await.unwrap_or_else(|_| panic!("reprise"));
    assert_eq!(p["reports"], 0);
    assert_eq!(p["teams"], 0);
    let admin=sqlx::query_scalar::<_,bool>(r#"SELECT EXISTS(SELECT FROM "UserAclRole" a JOIN "AclRole" r ON r.id=a."roleId" WHERE a."userId"='other' AND r."sortOrder"=0)"#)
        .fetch_one(&mut *tx).await.unwrap();
    assert!(!admin);
    tx.rollback().await.unwrap();
}
