//! Comparer aussi les permissions, définitions de contraintes et séquences.
//! Les lignes restent dans un curseur. Seules les empreintes vont au reçu.
use super::{files::Checked, *};
use sha2::{Digest, Sha256};
use sqlx::{Connection, postgres::PgConnectOptions};
use std::{path::Path, process::Stdio};
use tokio::process::Command;

fn ident(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\"\""))
}
fn literal(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}
fn invalid() -> Problem {
    fail("reset_database", "Propriétés ou privilèges de la base incompatibles avec la maintenance.")
}
pub(super) struct Operator {
    pub target: ResetUrlTarget,
    pub runtime: String,
    pub password: String,
    pub app: String,
}
impl Operator {
    pub async fn connect(&self, name: &str) -> Result<PgConnection> {
        let options = PgConnectOptions::new()
            .host(&self.target.host)
            .port(self.target.port)
            .database(name)
            .username("tempo_su")
            .password(&self.password)
            .application_name(&self.app);
        let mut conn = PgConnection::connect_with(&options).await?;
        sqlx::query("SET search_path=pg_catalog,public").execute(&mut conn).await?;
        sqlx::query("SET standard_conforming_strings=on").execute(&mut conn).await?;
        Ok(conn)
    }
    async fn pg(&self, tool: &str, db: &str, dump: &Path) -> Result<()> {
        let mut cmd = Command::new(Path::new("/usr/lib/postgresql/16/bin").join(tool));
        cmd.env_clear()
            .env("PGHOST", &self.target.host)
            .env("PGPORT", self.target.port.to_string())
            .env("PGDATABASE", db)
            .env("PGUSER", "tempo_su")
            .env("PGPASSWORD", &self.password)
            .env("PGAPPNAME", &self.app)
            .env("PGPASSFILE", "/dev/null")
            .env("PGOPTIONS", "")
            .env("PATH", "/usr/bin:/bin")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        match tool {
            "pg_dump" => {
                cmd.args(["-w", "-Fc", "--file"]).arg(dump);
            }
            "pg_restore" => {
                cmd.args(["-w", "--exit-on-error", "--dbname", db]).arg(dump);
            }
            _ => return Err(invalid()),
        }
        if !cmd.status().await.checked()?.success() {
            return Err(fail("reset_backup", "Échec de la copie ou de la restauration de contrôle."));
        }
        Ok(())
    }
    pub async fn check(&self, conn: &mut PgConnection) -> Result<i32> {
        operator::guard(conn, false).await?;
        sqlx::query_scalar(r#"SELECT d.datconnlimit FROM pg_database d JOIN pg_roles r ON r.oid=d.datdba
          JOIN pg_roles o ON o.rolname=current_user WHERE d.datname=current_database() AND r.rolname=$1 AND NOT r.rolsuper
          AND NOT r.rolcreatedb AND NOT r.rolcreaterole AND NOT r.rolreplication AND NOT r.rolbypassrls AND NOT pg_has_role(r.oid,o.oid,'MEMBER')
          AND current_user='tempo_su' AND current_database()=$2 AND inet_server_port()=$3 AND host(inet_server_addr()) IN ('127.0.0.1','::1')"#)
            .bind(&self.runtime).bind(&self.target.database_name).bind(i32::from(self.target.port)).fetch_optional(conn).await?.ok_or_else(invalid)
    }
    pub async fn limit(&self, conn: &mut PgConnection, n: i32) -> Result<()> {
        if n < -1 {
            return Err(invalid());
        }
        let db = ident(&self.target.database_name);
        sqlx::query(&format!("ALTER DATABASE {db} CONNECTION LIMIT {n}")).execute(conn).await?;
        Ok(())
    }
    pub async fn isolate(&self, conn: &mut PgConnection) -> Result<()> {
        self.limit(conn, 0).await?;
        let others = sqlx::query_as::<_, (i32, bool)>(
            r#"SELECT a.pid,r.rolsuper FROM pg_stat_activity a JOIN pg_roles r ON a.usesysid=r.oid
            WHERE a.datname=current_database() AND a.pid<>pg_backend_pid() AND a.backend_type='client backend'"#,
        )
        .fetch_all(&mut *conn)
        .await?;
        if others.iter().any(|o| o.1) {
            return Err(fail("reset_operator", "Une autre session privilégiée utilise la cible."));
        }
        for (pid, _) in others {
            let terminated=sqlx::query_scalar::<_,bool>(r#"SELECT pg_terminate_backend(a.pid,5000) FROM pg_stat_activity a JOIN pg_roles r ON a.usesysid=r.oid
              WHERE a.pid=$1 AND a.datname=current_database() AND a.pid<>pg_backend_pid() AND NOT r.rolsuper AND a.backend_type='client backend'"#)
              .bind(pid).fetch_optional(&mut *conn).await?;
            if terminated == Some(false) {
                return Err(invalid());
            }
        }
        operator::guard(conn, true).await
    }
}
pub(super) async fn fingerprint(conn: &mut PgConnection) -> Result<Value> {
    let mut tx = conn.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    let schema = sqlx::query_scalar::<_, String>(include_str!("schema.sql")).fetch_one(&mut *tx).await?;
    let sections = serde_json::from_str::<Value>(&schema).checked()?;
    let mut hashes = serde_json::Map::new();
    for (name, value) in sections.as_object().ok_or_else(invalid)? {
        hashes.insert(name.clone(), json!(reset_digest(&value.to_string())));
    }
    let names = sqlx::query_scalar::<_, String>(
        "SELECT tablename::text FROM pg_tables WHERE schemaname='public' ORDER BY tablename",
    )
    .fetch_all(&mut *tx)
    .await?;
    let mut tables = Vec::new();
    for name in names {
        let sql = format!(
            r#"DECLARE reset_rows NO SCROLL CURSOR FOR SELECT to_jsonb(t)::text AS payload FROM public.{} t ORDER BY to_jsonb(t)::text COLLATE "C""#,
            ident(&name)
        );
        sqlx::query(&sql).execute(&mut *tx).await?;
        let mut sha = Sha256::new();
        let mut count = 0u64;
        loop {
            let rows =
                sqlx::query_scalar::<_, String>("FETCH FORWARD 1000 FROM reset_rows").fetch_all(&mut *tx).await?;
            if rows.is_empty() {
                break;
            }
            for data in rows {
                sha.update(data.as_bytes());
                sha.update(b"\n");
                count += 1;
            }
        }
        sqlx::query("CLOSE reset_rows").execute(&mut *tx).await?;
        tables.push(json!({"name":name,"rows":count,"sha256":format!("{:x}",sha.finalize())}));
    }
    let sequences=sqlx::query_scalar::<_,Value>(r#"SELECT to_jsonb(s) FROM (SELECT sequencename,start_value::text,min_value::text,max_value::text,increment_by::text,cycle,cache_size::text,last_value::text FROM pg_sequences WHERE schemaname='public' ORDER BY sequencename) s"#)
        .fetch_all(&mut *tx).await?;
    tx.commit().await?;
    Ok(json!({"schema":reset_digest(&schema),"schemaSections":hashes,"tables":tables,"sequences":sequences}))
}
#[derive(Serialize, Deserialize)]
struct Properties {
    owner: String,
    encoding: String,
    collate: String,
    ctype: String,
    provider: String,
    locale: Option<String>,
}
#[derive(Serialize, Deserialize)]
struct Grant {
    grantor: String,
    grantee: String,
    privilege: String,
    grantable: bool,
}
impl Properties {
    fn create(&self, name: &str) -> Result<String> {
        let provider = match self.provider.as_str() {
            "c" => "libc",
            "i" => "icu",
            "b" => "builtin",
            _ => return Err(invalid()),
        };
        let locale = if provider == "libc" {
            String::new()
        } else {
            format!(
                " {} {}",
                if provider == "icu" { "ICU_LOCALE" } else { "BUILTIN_LOCALE" },
                literal(self.locale.as_deref().ok_or_else(invalid)?)
            )
        };
        Ok(format!(
            "CREATE DATABASE {} OWNER {} CONNECTION LIMIT 0 TEMPLATE template0 ENCODING {} LC_COLLATE {} LC_CTYPE {} LOCALE_PROVIDER {provider}{locale}",
            ident(name),
            ident(&self.owner),
            literal(&self.encoding),
            literal(&self.collate),
            literal(&self.ctype)
        ))
    }
    async fn permissions(&self, admin: &mut PgConnection, name: &str, grants: &[Grant]) -> Result<()> {
        let mut tx = admin.begin().await?;
        sqlx::query(&format!("SET LOCAL ROLE {}", ident(&self.owner))).execute(&mut *tx).await?;
        let db = ident(name);
        sqlx::query(&format!("REVOKE ALL ON DATABASE {db} FROM PUBLIC,{}", ident(&self.owner)))
            .execute(&mut *tx)
            .await?;
        for grant in grants {
            if grant.grantor != self.owner || !matches!(grant.privilege.as_str(), "TEMPORARY" | "CREATE" | "CONNECT") {
                return Err(invalid());
            }
            let role = if grant.grantee == "PUBLIC" { "PUBLIC".to_owned() } else { ident(&grant.grantee) };
            let opt = if grant.grantable { " WITH GRANT OPTION" } else { "" };
            sqlx::query(&format!("GRANT {} ON DATABASE {db} TO {role}{opt}", grant.privilege))
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(())
    }
}

impl Operator {
    async fn restore_check(&self, conn: &mut PgConnection, dump: &Path, live: &Value) -> Result<Value> {
        let row =
            sqlx::query_scalar::<_, Value>(&format!("SELECT to_jsonb(x) FROM ({}) x", include_str!("properties.sql")))
                .fetch_one(&mut *conn)
                .await?;
        let properties: Properties = serde_json::from_value(row).checked()?;
        if properties.owner != self.runtime {
            return Err(invalid());
        }
        let mut grants: Vec<Grant> = vec![];
        for row in
            sqlx::query_scalar::<_, Value>(&format!("SELECT to_jsonb(x) FROM ({}) x", include_str!("grants.sql")))
                .fetch_all(&mut *conn)
                .await?
        {
            grants.push(serde_json::from_value(row).checked()?);
        }
        let name = format!("tempo_reset_restore_{}_test", Uuid::new_v4().simple());
        let mut admin = self.connect("postgres").await?;
        sqlx::query(&properties.create(&name)?).execute(&mut admin).await?;
        // Garder la base de contrôle fermée aux clients ordinaires pendant toute la restauration.
        let result=async {
            properties.permissions(&mut admin,&name,&grants).await?;
            self.pg("pg_restore",&name,dump).await?;
            let mut restored=self.connect(&name).await?;
            if fingerprint(&mut restored).await?!=*live||fingerprint(conn).await?!=*live{
                return Err(fail("reset_backup","La restauration diffère de la source ou la source a changé."))
            }
            let permissions=sqlx::query_as::<_,(String,bool,bool)>(include_str!("privileges.sql")).bind(&self.runtime).fetch_all(&mut restored).await?;
            restored.close().await?;
            if permissions.len()!=2||permissions[0].0!="tempo_consume_reset"||permissions[1].0!="tempo_reset_operator"||permissions.iter().any(|p|p.1||p.2){
                return Err(invalid())
            }
            let permissions=permissions.into_iter().map(|(name,runtime,public)|json!({"name":name,"runtime":runtime,"public":public})).collect::<Vec<_>>();
            Ok(json!({"restoreDatabase":name,"maintenancePermissions":permissions,"databaseProperties":properties,"databaseGrants":grants}))
        }.await;
        // Aucun FORCE. Le serveur peut encore terminer la déconnexion.
        for _ in 0..80 {
            if !sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname=$1)")
                .bind(&name)
                .fetch_one(&mut admin)
                .await?
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        sqlx::query(&format!("DROP DATABASE {}", ident(&name))).execute(&mut admin).await?;
        result
    }
    pub async fn backup(
        &self,
        conn: &mut PgConnection,
        dir: &Path,
        source: &Path,
        op: &ResetOperation,
    ) -> Result<VerifiedResetBackup> {
        use crate::artifacts::file_digest;
        use std::{fs::Permissions, os::unix::fs::PermissionsExt};
        operator::guard(conn, true).await?;
        let uploads = files::fingerprint(source)?;
        let bytes = uploads["bytes"].as_u64().ok_or_else(invalid)?;
        let db = sqlx::query_scalar::<_, i64>("SELECT pg_database_size(current_database())::bigint")
            .fetch_one(&mut *conn)
            .await?;
        let disk = rustix::fs::statvfs(dir).checked()?;
        let available = u128::from(disk.f_bavail) * u128::from(disk.f_frsize);
        if available < u128::try_from(db).checked()? * 2 + u128::from(bytes) * 3 + (64 << 20) {
            return Err(fail("reset_disk", "Espace insuffisant pour la restauration de contrôle."));
        }
        let live = fingerprint(conn).await?;
        let dump = dir.join("database.dump");
        let file = files::create(&dump)?;
        self.pg("pg_dump", &self.target.database_name, &dump).await?;
        file.set_permissions(Permissions::from_mode(0o600)).checked()?;
        file.sync_all().checked()?;
        let env = op.target.environment.as_str();
        let db_sha = file_digest(&dump).checked()?;
        let files_sha = files::archive(dir, source, env, &uploads)?;
        let mut receipt = self.restore_check(conn, &dump, &live).await?;
        operator::guard(conn, true).await?;
        let now = Utc::now();
        let verified = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let details = json!({"version":1,"operationId":op.request_id,"target":op.target,"restored":true,
            "databaseDumpSha256":db_sha,"uploadsSha256":files_sha,"database":live,"uploads":uploads,
            "verifiedAt":verified,"release":op.release,"planDigest":op.plan_digest,"schemaDigest":op.schema_digest});
        receipt.as_object_mut().ok_or_else(invalid)?.extend(details.as_object().ok_or_else(invalid)?.clone());
        let path = dir.join("restore-receipt.json");
        files::store_json(&path, &receipt, false)?;
        let backup = VerifiedResetBackup {
            operation_id: op.request_id.clone(),
            request_id: op.request_id.clone(),
            environment: env.into(),
            database: op.target.database_name.clone(),
            database_oid: op.target.database_oid.clone(),
            organization_id: op.organization_id.clone(),
            actor_id: op.actor_id.clone(),
            release: op.release.clone(),
            schema_digest: op.schema_digest.clone(),
            plan_digest: op.plan_digest.clone(),
            database_dump_sha256: db_sha,
            uploads_sha256: files_sha,
            restore_receipt_sha256: file_digest(&path).checked()?,
            verified_at: verified,
            retention_until: (now + chrono::Duration::days(91)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        };
        files::store_json(&dir.join("verified-backup.json"), &backup, false)?;
        Ok(backup)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    #[ignore = "Base de test locale migrée dont le propriétaire est le compte de test"]
    async fn database_inventory_and_operator_boundary() {
        let url = std::env::var("DATABASE_URL").expect("base jetable");
        let target = reset_url_target(&url, "dev").unwrap_or_else(|_| panic!("cible de test"));
        assert!(target.database_name.ends_with("_test") && target.host == "127.0.0.1");
        let mut db = PgConnection::connect(&url).await.unwrap_or_else(|_| panic!("connexion"));
        assert!(operator::guard(&mut db, false).await.is_err());
        let live = fingerprint(&mut db).await.unwrap_or_else(|e| panic!("inventaire {}", e.1));
        assert_eq!(live["tables"].as_array().unwrap().len(), tables::BUSINESS.len() + 2);
        assert!(live["schemaSections"]["permissions"].is_string());
        assert!(live == fingerprint(&mut db).await.unwrap_or_else(|_| panic!("relecture")));
        // PUBLIC n'est pas un rôle PostgreSQL. Vérifier la requête avec le propriétaire.
        let owner = sqlx::query_scalar::<_, String>("SELECT current_user::text").fetch_one(&mut db).await.unwrap();
        let rights = sqlx::query_as::<_, (String, bool, bool)>(include_str!("privileges.sql"))
            .bind(owner)
            .fetch_all(&mut db)
            .await
            .unwrap();
        assert_eq!(rights.len(), 2);
        assert!(rights.iter().all(|r| !r.2));
    }
}
