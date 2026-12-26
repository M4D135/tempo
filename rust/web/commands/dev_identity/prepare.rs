use super::*;

pub(super) struct Preparation {
    pub receipt: String,
    pub retired: i64,
    pub revoked: u64,
}
impl Context<'_> {
    pub(super) async fn independent(&self, confirmation: &str) -> Result<String> {
        let c = &self.config;
        let target = c.reset.target.as_ref().ok_or_else(invalid)?;
        if confirmation != format!("RETIRER CONNEXIONS DEV dev:{}:{}", target.database_name, self.org) {
            return Err(invalid());
        }
        let (_, hash) = self.admin(&mut *c.pool.acquire().await?).await?;
        if !c.identity.prove_dev_admin(hash.clone()).await? || !c.client()?.probe_absence().await? {
            return Err(invalid());
        }
        Ok(hash)
    }
    pub(super) async fn retire(
        &self,
        tx: &mut PgConnection,
        mapping: Option<&Mapping>,
        proof: Option<&str>,
    ) -> Result<Preparation> {
        let target = self.config.reset.target.as_ref().ok_or_else(invalid)?;
        let db = &target.database_name;
        let host = if target.host == "::1" { "[::1]" } else { target.host.as_str() };
        let port = target.port;
        let org = self.org;
        if !opaque(org)||!(db=="tempo_dev"||db.starts_with("tempo_")&&db.ends_with("_test")&&db.len()>12)
            ||!sqlx::query_scalar::<_,bool>("SELECT current_database()=$1 AND host(inet_server_addr()) IN ('127.0.0.1','::1') AND inet_server_port()=$2")
                .bind(db).bind(i32::from(port)).fetch_one(&mut *tx).await?{return Err(invalid())}
        sqlx::query(r#"SELECT id FROM "User" WHERE "organizationId"=$1 ORDER BY id FOR UPDATE"#)
            .bind(org)
            .fetch_all(&mut *tx)
            .await?;
        let (_, hash) = self.admin(tx).await?;
        if sqlx::query_scalar::<_, bool>(r#"SELECT EXISTS(SELECT FROM "IdentitySubject")"#).fetch_one(&mut *tx).await? {
            return Err(invalid());
        }
        match (mapping,proof){
            (Some(m),None)=>{
                let p=self.preview(tx,m,None).await?;
                if !p.conflicts.is_empty()||!p.ready.is_empty(){return Err(invalid())}
            }
            (None,Some(old))=>{
                if old!=hash||sqlx::query_scalar::<_,bool>(r#"SELECT EXISTS(SELECT FROM "User" WHERE "organizationId"=$1 AND "identitySource"='dev-local' AND id<>$2)"#)
                    .bind(org).bind(self.actor).fetch_one(&mut *tx).await?{return Err(invalid())}
            }
            _=>return Err(invalid())
        }
        let accounts=sqlx::query_as::<_,(String,bool)>(r#"SELECT id,"passwordHash" IS NOT NULL FROM "User" WHERE "organizationId"=$1 AND "identitySource"<>'dev-local' AND id<>$2 ORDER BY id"#)
            .bind(org).bind(self.actor).fetch_all(&mut *tx).await?;
        let retired = accounts.iter().filter(|(_, local)| *local).count() as i64;
        let ids = accounts.into_iter().map(|(id, _)| id).collect::<Vec<_>>();
        sqlx::query(r#"UPDATE "User" SET "passwordHash"=NULL,"mustChangePassword"=false,"updatedAt"=now() WHERE "organizationId"=$1 AND id=ANY($2) AND "identitySource"<>'dev-local'"#)
            .bind(org).bind(&ids).execute(&mut *tx).await?;
        let revoked=sqlx::query(r#"DELETE FROM "Session" s USING "User" u WHERE u.id=s."userId" AND u."organizationId"=$1 AND u.id=ANY($2)"#)
            .bind(org).bind(&ids).execute(&mut *tx).await?.rows_affected();
        let at = iso(Utc::now().naive_utc());
        let (kind, action, sha, data) = if let Some(m) = mapping {
            (
                "identity-preserving-data-v1",
                "identity.dev_credentials_prepared",
                m.sha.clone(),
                json!({"manifestSha256":m.sha,"retiredHashes":retired,"revokedSessions":revoked}),
            )
        } else {
            #[derive(Serialize)]
            #[serde(rename_all = "camelCase")]
            struct Evidence<'a> {
                preparation: &'a str,
                operation_id: String,
                at: &'a str,
                database: &'a str,
                host: &'a str,
                port: u16,
                actor_id: &'a str,
                organization_id: &'a str,
                affected_user_ids: Vec<String>,
                retired_hashes: i64,
                revoked_sessions: u64,
            }
            let kind = "identity-independent-credentials-v1";
            let evidence = Evidence {
                preparation: kind,
                operation_id: Uuid::new_v4().to_string(),
                at: &at,
                database: db,
                host,
                port,
                actor_id: self.actor,
                organization_id: org,
                affected_user_ids: ids,
                retired_hashes: retired,
                revoked_sessions: revoked,
            };
            let sha = digest(&serde_json::to_string(&evidence).map_err(|_| invalid())?);
            let mut data = json!(evidence);
            data["preparationDigest"] = json!(sha);
            (kind, "identity.dev_independent_credentials_prepared", sha, data)
        };
        notify::audit(tx, org, Some(self.actor), action, "organization", org, data).await?;
        let receipt = format!(
            "preparation={kind}\ncompleted=1\ndatabase={db}\nhost={host}\nport={port}\norganization={org}\ndigest={sha}\nat={at}\n"
        );
        Ok(Preparation { receipt, retired, revoked })
    }
}
