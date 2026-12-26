use super::super::accounts::{Ledger, Post, PostOptions};
use super::*;
use crate::{ledger::Kind, period::Period};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

#[derive(serde::Deserialize)]
struct Saying {
    text: String,
    theme: String,
    tone: String,
    origin: String,
}
fn catalog() -> Result<Vec<Saying>> {
    serde_json::from_str(include_str!("../../catalogue-dictions.json")).map_err(|_| Problem::internal())
}
fn fingerprint(text: &str) -> [u8; 12] {
    let digest = Sha256::digest(text.trim().to_lowercase().as_bytes());
    let mut tag = [0; 12];
    tag.copy_from_slice(&digest[..12]);
    tag
}
pub(super) async fn sayings(c: &Config) -> Result<Value> {
    if !matches!(c.environment, "dev" | "prod") {
        return Err(invalid());
    }
    confirm_target(c, "TEMPO_CONFIRM_DICTIONS").await?;
    store::serializable(&c.pool,&catalog()?,|tx,catalog|Box::pin(async move{
        let org=sqlx::query_scalar::<_,String>(r#"SELECT id FROM "Organization" ORDER BY "createdAt",id LIMIT 1 FOR UPDATE"#)
          .fetch_optional(&mut *tx).await?.ok_or_else(invalid)?;
        let mut known=sqlx::query_scalar::<_,String>(r#"SELECT text FROM "DailyMessage" WHERE "organizationId"=$1 AND "teamId" IS NULL"#)
          .bind(&org).fetch_all(&mut *tx).await?.iter().map(|t|fingerprint(t)).collect::<HashSet<_>>();
        let mut rows=vec![];
        for item in catalog{
            let text=item.text.trim();
            if text.is_empty() || text.encode_utf16().count()>500 || !known.insert(fingerprint(text)){continue}
            let origin=if item.origin.is_empty(){"Catalogue Tempo"}else{&item.origin};
            rows.push(json!({"id":Uuid::new_v4().simple().to_string(),"text":text,"theme":item.theme,"tone":item.tone,"origin":origin}));
        }
        let created=sqlx::query(r#"INSERT INTO "DailyMessage"(id,"organizationId",text,theme,tone,origin,active,"updatedAt")
              SELECT id,$1,text,left(theme,80),left(tone,80),left(origin,100),true,now()
              FROM jsonb_to_recordset($2) x(id text,text text,theme text,tone text,origin text)"#)
              .bind(&org).bind(json!(rows)).execute(tx).await?.rows_affected();
        Ok(json!({"created":created,"skipped":catalog.len() as u64-created,"total":catalog.len()}))
    })).await
}

fn year(args: &[String]) -> Result<Option<i32>> {
    let opts = Options::parse(args, &["--year"], &[])?;
    opts.get("--year")
        .map(|v| {
            if v.len() != 4 || !v.bytes().all(|n| n.is_ascii_digit()) {
                return Err(invalid());
            }
            v.parse::<i32>().ok().filter(|n| *n > 0).ok_or_else(invalid)
        })
        .transpose()
}

pub(super) async fn allocate(c: &Config, args: &[String]) -> Result<Value> {
    let year = year(args)?;
    if c.environment != "dev" {
        return Err(invalid());
    }
    confirm_target(c, "").await?;
    let orgs = sqlx::query_scalar::<_, String>(r#"SELECT id FROM "Organization" ORDER BY "createdAt",id"#)
        .fetch_all(&c.pool)
        .await?;
    let mut total = 0usize;
    let mut skipped = 0usize;
    for org in orgs {
        let result=store::serializable(&c.pool,&(org,year),|tx,(org,year)|Box::pin(async move{
            let Some(lt)=sqlx::query_scalar::<_,String>(r#"SELECT id FROM "LeaveType" WHERE "organizationId"=$1 AND code='CP' AND active FOR SHARE"#)
                .bind(org).fetch_optional(&mut *tx).await? else{return Ok(None)};
            let operator=sqlx::query_scalar::<_,String>(r#"SELECT u.id FROM "User" u WHERE u."organizationId"=$1 AND u.status='ACTIVE' AND u."deletedAt" IS NULL AND
                (u."isSuperAdmin" OR EXISTS(SELECT FROM "UserAclRole" a JOIN "AclRole" r ON r.id=a."roleId" AND r."organizationId"=$1
                WHERE a."userId"=u.id AND r.permissions @> '["balance.allocate"]'::jsonb)) ORDER BY u."createdAt",u.id LIMIT 1"#)
                .bind(org).fetch_optional(&mut *tx).await?.ok_or_else(invalid)?;
            let user=actor(tx,org,&operator).await?;
            if !acl::effective(tx,&user).await?.contains("balance.allocate"){return Err(invalid())}
            let period=Period::parse(&user.settings);
            let exercise=year.unwrap_or_else(||period.year(Utc::now().with_timezone(&user.zone).date_naive()));
            let date=period.bounds(exercise).map_err(|_|invalid())?.0.to_string();
            let people=sqlx::query_scalar::<_,String>(r#"SELECT id FROM "User" WHERE "organizationId"=$1 AND status='ACTIVE' AND "deletedAt" IS NULL ORDER BY id"#)
                .bind(org).fetch_all(&mut *tx).await?;
            let mut ledger=Ledger::new(org.clone());
            let mut count=0usize;
            for person in people {
                let account=ledger.ensure_account(tx,&person,&lt,exercise).await?;
                if sqlx::query_scalar::<_,bool>(r#"SELECT EXISTS(SELECT FROM "LeaveBalanceTransaction" WHERE "accountId"=$1 AND type='ALLOCATION'
                  AND quantity=25 AND "effectiveDate"=$2)"#).bind(&account).bind(&date).fetch_one(&mut *tx).await?{continue}
                ledger.post_transaction(tx,Post{
                    account_id:&account,request_id:None,adjustment_request_id:None,source_key:None,
                    kind:Kind::Allocation,quantity:25.,effective_date:&date,reason:Some(&format!("Allocation annuelle {exercise}")),created_by_id:Some(&operator)
                },PostOptions::default()).await?;
                count+=1;
            }
            ledger.settle_closed_accounts(tx).await?;
            if count!=0{
                notify::audit(tx,org,Some(&operator),"balance.dev_allocation","Organization",org,json!({"year":exercise,"accounts":count,"quantity":25})).await?;
            }
            Ok(Some(count))
        })).await?;
        match result {
            Some(n) => total += n,
            None => skipped += 1,
        }
    }
    Ok(json!({"allocated":total,"organizationsWithoutCP":skipped}))
}

pub(super) async fn reset(c: &Config) -> Result<Value> {
    if c.authority == Authority::Client {
        return Err(invalid());
    }
    confirm_target(c, "TEMPO_CONFIRM_PASSWORD_RESET").await?;
    let password = std::env::var("TEMPO_RESET_PASSWORD").map_err(|_| invalid())?;
    if !(10..=128).contains(&password.encode_utf16().count()) {
        return Err(invalid());
    }
    let proof = identity::hash(password).await?;
    store::serializable(&c.pool,&(proof,c.authority),|tx,(proof,authority)|Box::pin(async move{
        let targets=sqlx::query_as::<_,(String,String,Option<String>)>(r#"SELECT u.id,u."organizationId",u."identitySubjectId" FROM "User" u
           WHERE u."deletedAt" IS NULL AND NOT u."isSuperAdmin"
           AND NOT EXISTS(SELECT FROM "UserAclRole" a JOIN "AclRole" r ON r.id=a."roleId" AND r."organizationId"=u."organizationId"
                  WHERE a."userId"=u.id AND r.permissions @> '["user.manage"]'::jsonb)
           AND NOT EXISTS(SELECT FROM "UserPermissionOverride" p WHERE p."userId"=u.id AND p.permission='user.manage' AND p.effect='ALLOW')
           AND (u.role<>'ADMIN' OR EXISTS(SELECT FROM "AclRole" r WHERE r."organizationId"=u."organizationId"))
           ORDER BY u."organizationId",u.id FOR UPDATE"#).fetch_all(&mut *tx).await?;
        let mut groups=BTreeMap::<&str,Vec<&str>>::new();
        for (person,org,subject) in &targets{
            if let Some(subject)=subject{
                if *authority!=Authority::Host{return Err(invalid())}
                identity::admin_update(tx,subject,identity::Update::Password(proof.clone(),None)).await?;
            }
            groups.entry(org).or_default().push(person);
        }
        for (org,users) in &groups{
            sqlx::query(r#"UPDATE "User" SET "passwordHash"=$3,"mustChangePassword"=true,"updatedAt"=now()
                WHERE "organizationId"=$1 AND id=ANY($2) AND "identitySubjectId" IS NULL"#).bind(org).bind(users).bind(proof).execute(&mut *tx).await?;
            sqlx::query(r#"DELETE FROM "Session" WHERE "userId"=ANY($1)"#).bind(users).execute(&mut *tx).await?;
            notify::audit(tx,org,None,"user.bulk_password_reset","organization",org,
                json!({"count":users.len(),"adminsExcluded":true,"sessionsRevoked":true,"forcedChange":true})).await?;
        }
        Ok(json!({"reset":targets.len(),"organizations":groups.len()}))
    })).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_year() {
        for value in ["0000", "1", "+001", "20250", "abcd"] {
            assert!(year(&["--year".into(), value.into()]).is_err());
        }
        assert_eq!(year(&[]).ok().unwrap(), None);
        assert_eq!(year(&["--year".into(), "0001".into()]).ok().unwrap(), Some(1));
        assert_eq!(year(&["--year".into(), "9999".into()]).ok().unwrap(), Some(9999));
    }
    #[test]
    fn complete_and_unique() {
        let data = catalog().ok().unwrap();
        assert_eq!(data.len(), 859);
        assert!(data.iter().all(|d| !d.text.is_empty() && d.text.encode_utf16().count() <= 500));
        assert_eq!(data.iter().map(|d| fingerprint(&d.text)).collect::<HashSet<_>>().len(), data.len());
        assert_eq!(fingerprint(" ÉTÉ "), fingerprint("été"));
    }
}
