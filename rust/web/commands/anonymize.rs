//! Préparation d’une copie locale de travail. Aucun appel à l’autorité distante.
use super::*;

struct Plan {
    keep: String,
    proof: String,
    handle: String,
    dedicated: Option<String>,
    organization: String,
}
const MASK: &[(&str, &[&str])] = &[
    ("AccountRequest", &["message", "decisionNote"]),
    ("ApprovalStep", &["comment"]),
    ("AttendanceCorrection", &["reason", "reviewComment"]),
    ("BalanceAdjustmentRequest", &["reason", "decisionComment"]),
    ("ImportRowIssue", &["message"]),
    ("LeaveBalanceTransaction", &["reason"]),
    ("LeaveHandover", &["handoverNote"]),
    ("LeaveRequest", &["handoverNote", "privateReason", "publicComment"]),
    ("LeaveEntitlementCase", &["basis", "decisionComment"]),
    ("Message", &["body", "subject"]),
    ("Notification", &["body", "title"]),
    ("ShiftHandover", &["title", "instructions", "incidents", "followUp"]),
    ("ShiftHandoverRevision", &["title", "instructions", "incidents", "followUp"]),
    ("ShiftSwapRequest", &["message"]),
    ("TeamEvent", &["title", "description"]),
    ("TeamResponsibilityRequest", &["message", "decisionNote"]),
    ("TrialRequest", &["message", "company", "requestedSlug"]),
    ("RechargeProgram", &["reason"]),
    ("RechargeRun", &["reason"]),
    ("ImportJob", &["filename"]),
];
fn target(db: &str, addr: Option<&str>) -> bool {
    db.ends_with("_test") && matches!(addr, Some("127.0.0.1" | "::1"))
}
pub(super) async fn run(c: &Config) -> Result<Value> {
    if c.environment != "dev" {
        return Err(invalid());
    }
    confirm_target(c, "").await?;
    let pw = std::env::var("TEMPO_DEV_PASSWORD").map_err(|_| invalid())?;
    let admin = env("TEMPO_DEV_ADMIN_PASSWORD");
    if pw.encode_utf16().count() < 12
        || (!admin.is_empty()
            && (admin.encode_utf16().count() < 12
                || pw.as_bytes().iter().take(72).eq(admin.as_bytes().iter().take(72))))
    {
        return Err(invalid());
    }
    let plan = Plan {
        keep: env("TEMPO_PLATFORM_ADMIN_EMAIL").to_lowercase(),
        proof: identity::hash(pw).await?,
        handle: std::env::var("TEMPO_DEV_ADMIN_LOGIN").unwrap_or_else(|_| "admin".into()).trim().to_lowercase(),
        dedicated: if admin.is_empty() { None } else { Some(identity::hash(admin).await?) },
        organization: env("TEMPO_DEV_ADMIN_ORG"),
    };
    let mut tx = c.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE").execute(&mut *tx).await?;
    sqlx::query("SET LOCAL statement_timeout='120s'").execute(&mut *tx).await?;
    let result = mask(&mut tx, &plan).await?;
    tx.commit().await?;
    Ok(result)
}
async fn mask(tx: &mut PgConnection, p: &Plan) -> Result<Value> {
    let (db, addr) =
        sqlx::query_as::<_, (String, Option<String>)>("SELECT current_database()::text,host(inet_server_addr())")
            .fetch_one(&mut *tx)
            .await?;
    if !target(&db, addr.as_deref()) {
        return Err(invalid());
    }
    let holders = sqlx::query_as::<_, (String, String, String)>(
        r#"SELECT id,"organizationId","identitySource" FROM "User" WHERE lower(email)=$1 FOR UPDATE"#,
    )
    .bind(&p.handle)
    .fetch_all(&mut *tx)
    .await?;
    let orgs = sqlx::query_scalar::<_, String>(
        r#"SELECT id FROM "Organization" WHERE id=$1 OR slug=$1 ORDER BY id FOR UPDATE"#,
    )
    .bind(&p.organization)
    .fetch_all(&mut *tx)
    .await?;
    sqlx::raw_sql(r#"SET LOCAL tempo.dev_anonymize='1';
        DELETE FROM "IdentitySubject";
        DELETE FROM "Session";
        DELETE FROM "EmailOutbox";
        DELETE FROM "JobRun";
        DELETE FROM "CalendarSubscription";
        UPDATE "Organization" SET settings=settings-'sso' WHERE settings ? 'sso';
        UPDATE "TimeClockDevice" SET active=false,"tokenHash"='disabled-'||id;
        UPDATE "TimeClockBadge" SET active=false,"badgeHash"='disabled-'||id,label=NULL;
        UPDATE "Team" SET "avatarKind"='EMOJI',"avatarValue"=NULL WHERE "avatarKind"<>'EMOJI';
        UPDATE "AccountRequest" SET email='demande-'||substr(md5(id),1,12)||'@dev.tempo.invalid',"firstName"='Personne',"lastName"='Demandeuse';
        UPDATE "TrialRequest" SET email='essai-'||substr(md5(id),1,12)||'@dev.tempo.invalid',"firstName"='Personne',"lastName"='Essai';
        UPDATE "LeaveRequestEvent" SET data=data-ARRAY['comment','reason','privateReason','publicComment','handoverNote'] WHERE jsonb_typeof(data)='object';
        UPDATE "AuditEvent" SET data=data-ARRAY['email','comment','reason','privateReason','publicComment','handoverNote','firstName','lastName','displayName'] WHERE jsonb_typeof(data)='object';
    "#).execute(&mut *tx).await?;
    // Réserver des adresses intermédiaires évite les collisions en cas de
    // réexécution après un changement de rang dans la copie.
    sqlx::query(
        r#"UPDATE "User" SET email=$1||row_numbered.n||'@dev.tempo.invalid'
        FROM (SELECT id,row_number() OVER(ORDER BY id) n FROM "User") row_numbered
        WHERE "User".id=row_numbered.id AND lower("User".email)<>$2"#,
    )
    .bind(Uuid::new_v4().simple().to_string())
    .bind(&p.keep)
    .execute(&mut *tx)
    .await?;
    let users=sqlx::query(r#"UPDATE "User" u SET
        email=CASE WHEN lower(u.email)=$1 THEN u.email ELSE 'personne-'||n.rank||'@dev.tempo.invalid' END,
        "firstName"=CASE WHEN lower(u.email)=$1 THEN u."firstName" ELSE 'Personne' END,
        "lastName"=CASE WHEN lower(u.email)=$1 THEN u."lastName" ELSE 'n° '||n.rank END,
        "displayName"=NULL,"birthDate"=NULL,"birthdayVisible"=false,"avatarImage"=NULL,
        "passwordHash"=CASE WHEN u."identitySource" IN ('shared','dev-local') OR u."identitySubjectId" IS NOT NULL THEN NULL ELSE $2 END,
        "mustChangePassword"=false
        FROM (SELECT id,row_number() OVER(ORDER BY "createdAt",id) AS rank FROM "User") n WHERE u.id=n.id"#)
        .bind(&p.keep).bind(&p.proof).execute(&mut *tx).await?.rows_affected();
    for (table, cols) in MASK {
        let assignments = cols
            .iter()
            .map(|col| format!(r#""{col}"=CASE WHEN "{col}" IS NOT NULL THEN 'Texte anonymisé' END"#))
            .collect::<Vec<_>>()
            .join(",");
        let predicate = cols.iter().map(|col| format!(r#""{col}" IS NOT NULL"#)).collect::<Vec<_>>().join(" OR ");
        sqlx::query(&format!(r#"UPDATE "{table}" SET {assignments} WHERE {predicate}"#)).execute(&mut *tx).await?;
    }
    let skip = |reason: &str| json!({"users":users,"devAdminCreated":false,"devAdminSkipped":reason,"ok":false});
    let result = match (&p.dedicated, orgs.as_slice(), holders.as_slice()) {
        _ if p.handle.contains('@') || p.handle.chars().count() < 2 => skip("Identifiant absent ou invalide."),
        (None, ..) => skip("Secret dédié absent."),
        (Some(proof), ..) if proof == &p.proof => skip("Secret dédié identique au secret commun."),
        (_, [], _) => skip("Aucune organisation désignée et reconnue."),
        (_, [_, _, ..], _) => skip("Plusieurs organisations correspondent."),
        (_, _, [_, _, ..]) => skip("Identifiant ambigu."),
        (_, [org], [(_, other, _)]) if org != other => skip("Identifiant déjà porté par une autre organisation."),
        (_, _, [(_, _, source)]) if source != "dev-local" => skip("Un compte ordinaire porte déjà cet identifiant."),
        (Some(proof), [org], existing) => {
            if let Some((id, ..)) = existing.first() {
                sqlx::query(r#"UPDATE "User" SET email=$2,"passwordHash"=$3,"mustChangePassword"=false,status='ACTIVE',
                    "isSuperAdmin"=true,"identitySubjectId"=NULL,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$4 AND "identitySource"='dev-local'"#)
                    .bind(id).bind(&p.handle).bind(proof).bind(org).execute(&mut *tx).await?;
            } else {
                sqlx::query(r#"INSERT INTO "User"(id,"organizationId",email,"firstName","lastName","displayName",role,status,"passwordHash","mustChangePassword","isSuperAdmin","identitySource","updatedAt")
                  VALUES($1,$2,$3,'Admin','local','Admin local (développement)','ADMIN','ACTIVE',$4,false,true,'dev-local',now())"#)
                  .bind(Uuid::new_v4().simple().to_string()).bind(org).bind(&p.handle).bind(proof).execute(&mut *tx).await?;
            }
            json!({"users":users,"devAdminCreated":existing.is_empty(),"devAdminSkipped":null,"ok":true})
        }
    };
    sqlx::query("SET LOCAL tempo.dev_anonymize=''").execute(tx).await?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_loopback_copy() {
        assert!(!target("tempo_prod", Some("127.0.0.1")));
        assert!(!target("tempo_dev", Some("127.0.0.1")));
        assert!(!target("temp_test", Some("192.0.2.1")));
        assert!(!target("temp_test", None));
        assert!(target("tempo_dev_refresh_test", Some("127.0.0.1")));
    }
    #[tokio::test]
    #[ignore = "Base locale de test migrée et vide"]
    async fn dev_copy_scrubs_identifiers_and_cannot_grant_an_existing_account() {
        let url = std::env::var("DATABASE_URL").unwrap();
        let db = crate::tenant::reset_url_target(&url, "dev").unwrap_or_else(|_| panic!("cible"));
        assert!(target(&db.database_name, Some(&db.host)));
        let pool = sqlx::PgPool::connect(&url).await.unwrap();
        let mut tx = pool.begin().await.unwrap();
        sqlx::raw_sql(r#"INSERT INTO "Organization"(id,slug,name,"updatedAt",settings) VALUES ('org1','first','Un',now(),'{"sso":{}}'),('org2','second','Deux',now(),'{}');
        INSERT INTO "User"(id,"organizationId",email,"firstName","lastName","updatedAt","identitySource","identitySubjectId") VALUES
           ('u1','org1','admin','Alpha','Beta',now(),'local',NULL),('u2','org1','bravo@example.invalid','B','B',now(),'shared','ref'),('u3','org2','other','C','C',now(),'local',NULL);
        INSERT INTO "IdentitySubject"(id,email,"updatedAt") VALUES('ref','bravo@example.invalid',now());
        INSERT INTO "Session"(id,"userId","expiresAt") VALUES('test','u2',now()+interval '1 hour');
        INSERT INTO "LeaveType"(id,"organizationId",code,label) VALUES('cp','org1','CP','Congés');
        INSERT INTO "LeaveRequest"(id,"organizationId","userId","leaveTypeId","startDate","endDate","chargedQuantity","privateReason","updatedAt")
           VALUES('r','org1','u1','cp','2030-01-03','2030-01-03',1,'Privé',now());
        INSERT INTO "LeaveBalanceAccount"(id,"userId","leaveTypeId","periodStart","periodEnd") VALUES('a','u1','cp','2030-01-01','2030-12-31');
        INSERT INTO "LeaveBalanceTransaction"(id,"accountId",type,quantity,"effectiveDate",reason) VALUES ('l','a','ALLOCATION',7.5,'2030-01-01','Personnel');
        INSERT INTO "Message"(id,"organizationId","senderId","recipientId",subject,body) VALUES('m','org1','u1','u2','Test','Privé');"#)
          .execute(&mut *tx).await.unwrap();
        let mut p = Plan {
            keep: String::new(),
            proof: Uuid::new_v4().simple().to_string(),
            dedicated: Some(Uuid::new_v4().simple().to_string()),
            organization: "first".into(),
            handle: "admin".into(),
        };
        let result = mask(&mut tx, &p).await.unwrap_or_else(|_| panic!("masquage"));
        assert!(result["devAdminSkipped"].as_str().unwrap().contains("ordinaire"));
        assert!(sqlx::query_scalar::<_,bool>(r#"SELECT NOT EXISTS(SELECT FROM "IdentitySubject") AND NOT EXISTS(SELECT FROM "Session") AND
           NOT EXISTS(SELECT FROM "User" WHERE "isSuperAdmin") AND NOT EXISTS(SELECT FROM "Organization" WHERE settings?'sso') AND
           EXISTS(SELECT FROM "User" WHERE id='u2' AND "identitySubjectId"='ref' AND "passwordHash" IS NULL AND email LIKE 'personne-%@dev.tempo.invalid') AND
           EXISTS(SELECT FROM "Message" WHERE subject='Texte anonymisé' AND body='Texte anonymisé') AND
           EXISTS(SELECT FROM "LeaveRequest" WHERE "privateReason"='Texte anonymisé' AND "publicComment" IS NULL) AND
           EXISTS(SELECT FROM "LeaveBalanceTransaction" WHERE reason='Texte anonymisé' AND quantity=7.5)"#).fetch_one(&mut *tx).await.unwrap());
        sqlx::query(r#"UPDATE "User" SET email='admin' WHERE id='u3'"#).execute(&mut *tx).await.unwrap();
        let result = mask(&mut tx, &p).await.ok().unwrap();
        assert!(result["devAdminSkipped"].as_str().unwrap().contains("autre organisation"));
        p.handle = "local-admin".into();
        for created in [true, false] {
            let result = mask(&mut tx, &p).await.ok().unwrap();
            assert_eq!(result["devAdminCreated"], created);
            assert!(result["devAdminSkipped"].is_null());
        }
        let count:i64=sqlx::query_scalar(r#"SELECT count(*) FROM "User" WHERE email='local-admin' AND "identitySource"='dev-local' AND "isSuperAdmin" AND "organizationId"='org1' AND "passwordHash"=$1"#)
            .bind(&p.dedicated).fetch_one(&mut *tx).await.unwrap();
        assert_eq!(count, 1);
        tx.rollback().await.unwrap();
    }
}
