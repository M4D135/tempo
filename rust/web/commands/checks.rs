use super::*;
use chrono::NaiveDateTime;
use hmac::{Hmac, Mac};
use sha2::Sha256;
use sqlx::{Postgres, Transaction};
use std::{
    fs::OpenOptions,
    io::{Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
};

pub(super) async fn read_only(c: &Config) -> Result<Transaction<'_, Postgres>> {
    let mut tx = c.pool.begin().await?;
    for setting in [
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
        "SET LOCAL lock_timeout='1s'",
        "SET LOCAL statement_timeout='5s'",
        "SET LOCAL idle_in_transaction_session_timeout='5s'",
        "SET LOCAL timezone='UTC'",
    ] {
        sqlx::query(setting).execute(&mut *tx).await?;
    }
    Ok(tx)
}
fn quoted(name: &str) -> String {
    format!(r#""public"."{}""#, name.replace('"', "\"\""))
}
async fn tables(tx: &mut PgConnection) -> Result<Vec<String>> {
    Ok(sqlx::query_scalar("SELECT tablename::text FROM pg_tables WHERE schemaname='public' AND tablename <> '_prisma_migrations' ORDER BY tablename").fetch_all(tx).await?)
}
async fn populated(tx: &mut PgConnection, name: &str) -> Result<bool> {
    Ok(sqlx::query_scalar(&format!("SELECT EXISTS(SELECT FROM {} LIMIT 1)", quoted(name))).fetch_one(tx).await?)
}
pub(super) async fn empty(tx: &mut PgConnection) -> Result<()> {
    for name in tables(tx).await? {
        if populated(tx, &name).await? {
            return Err(Problem::rule(StatusCode::CONFLICT, "not_empty", "Base déjà utilisée."));
        }
    }
    Ok(())
}
pub(super) async fn production(c: &Config, args: &[String]) -> Result<Value> {
    if c.environment != "prod" || args.len() != 1 {
        return Err(invalid());
    }
    let mut tx = read_only(c).await?;
    match args[0].as_str() {
        "--empty" => empty(&mut tx).await?,
        "--initialized" => {
            if !tables(&mut tx).await?.iter().any(|name| name == "Organization")
                || !populated(&mut tx, "Organization").await?
            {
                return Err(Problem::rule(StatusCode::CONFLICT, "not_initialized", "Base non initialisée."));
            }
        }
        _ => return Err(invalid()),
    }
    tx.commit().await?;
    Ok(json!({"verified":true}))
}
fn private_key(path: &Path) -> Result<[u8; 32]> {
    use rustix::fs::OFlags;
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32)
        .open(path)
        .map_err(|_| invalid())?;
    let meta = file.metadata().map_err(|_| invalid())?;
    if !meta.is_file()
        || meta.len() != 32
        || meta.mode() & 0o077 != 0
        || meta.nlink() != 1
        || meta.uid() != rustix::process::getuid().as_raw()
    {
        return Err(invalid());
    }
    let mut key = [0; 32];
    file.read_exact(&mut key).map_err(|_| invalid())?;
    Ok(key)
}
fn date(value: &str) -> Result<NaiveDateTime> {
    if !matches!(value.len(), 20 | 24) || !value.as_bytes().get(19).is_some_and(|b| matches!(*b, b'Z' | b'.')) {
        return Err(invalid());
    }
    let dt = NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.fZ").map_err(|_| invalid())?;
    let format = if value.len() == 20 { chrono::SecondsFormat::Secs } else { chrono::SecondsFormat::Millis };
    if dt.and_utc().to_rfc3339_opts(format, true) != value {
        return Err(invalid());
    }
    Ok(dt)
}
fn now() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
async fn capture(c: &Config, key: &[u8; 32], since: Option<&str>) -> Result<Value> {
    let from = since.map(date).transpose()?;
    let mut tx = read_only(c).await?;
    let start = Instant::now();
    let started = now();
    let snapshot = sqlx::query_scalar::<_, String>("SELECT txid_current_snapshot()::text").fetch_one(&mut *tx).await?;
    let mut rows = Vec::new();
    let names = tables(&mut tx).await?;
    for name in &names {
        if start.elapsed().as_secs() >= 10 {
            return Err(invalid());
        }
        let (count, digest) = sqlx::query_as::<_, (String, String)>(&format!(
            r#"SELECT count(*)::text,
            encode(sha256(convert_to(coalesce(string_agg(digest,'' ORDER BY digest),''),'UTF8')),'hex')
            FROM (SELECT encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') AS digest FROM {} t) h"#,
            quoted(name)
        ))
        .fetch_one(&mut *tx)
        .await?;
        let mut signer = Hmac::<Sha256>::new_from_slice(key).map_err(|_| invalid())?;
        signer.update(format!("{name}\0{count}\0{digest}").as_bytes());
        let hash = format!("{:x}", signer.finalize().into_bytes());
        let category = if matches!(name.as_str(), "JobRun" | "Session" | "Notification" | "EmailOutbox" | "AuditEvent")
        {
            "operational"
        } else {
            "business"
        };
        rows.push(json!({"table":name,"rows":count,"hmac":hash,"category":category}));
    }
    let mut actions = vec![];
    if let Some(from) = from
        && names.iter().any(|s| s == "AuditEvent")
    {
        for (action,count) in sqlx::query_as::<_,(String,String)>(r#"SELECT action,count(*)::text FROM public."AuditEvent" WHERE "createdAt">=$1 AND action ~ '^[a-z][a-z0-9_.:-]{0,119}$' GROUP BY action ORDER BY action"#)
            .bind(PgCivil(from)).fetch_all(&mut *tx).await?{actions.push(json!({"action":action,"count":count}));}
    }
    tx.commit().await?;
    Ok(
        json!({"version":1,"startedAt":started,"finishedAt":now(),"snapshot":snapshot,"tables":rows,"auditSince":since,"auditActions":actions}),
    )
}
pub(super) async fn proof(c: &Config, args: &[String]) -> Result<Value> {
    let a = Options::parse(args, &["--key-file", "--output", "--since", "--since-file"], &[])?;
    let path = Path::new(a.require("--key-file")?);
    let output = Path::new(a.require("--output")?);
    if !path.is_absolute() || !output.is_absolute() || c.environment != "prod" || c.reset.target.is_none() {
        return Err(invalid());
    }
    let prior = match (a.get("--since"), a.get("--since-file")) {
        (Some(_), Some(_)) => return Err(invalid()),
        (_, Some(p)) if Path::new(p).is_absolute() => {
            Some(crate::business_comparison::started_at(p).map_err(|_| invalid())?)
        }
        (_, Some(_)) => return Err(invalid()),
        (value, None) => value.map(str::to_owned),
    };
    let mut key = private_key(path)?;
    let result = capture(c, &key, prior.as_deref()).await;
    key.fill(0);
    let result = result?;
    let mut file = OpenOptions::new().create_new(true).write(true).mode(0o600).open(output).map_err(|_| invalid())?;
    writeln!(file, "{result}").and_then(|_| file.sync_all()).map_err(|_| invalid())?;
    Ok(json!({"recorded":true}))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn no_other_schema_or_local_time() {
        assert_eq!(quoted("a\"b"), r#""public"."a""b""#);
        for s in ["2026-07-12T10:00:00Z", "2026-07-12T10:00:00.123Z"] {
            assert!(date(s).is_ok());
        }
        for s in ["2026-02-29T10:00:00Z", "2026-07-12T10:00:00.1Z", "2026-07-12T10:00:00+02:00"] {
            assert!(date(s).is_err());
        }
    }
}

#[cfg(test)]
#[tokio::test]
#[ignore = "Base jetable locale migrée"]
async fn stable_read_only_aggregates() {
    let c = Config::load().expect("base jetable");
    assert_eq!(c.environment, "dev");
    let target = c.reset.target.as_ref().expect("base de test");
    assert!(target.database_name.ends_with("_test") && target.host == "127.0.0.1");
    let mut tx = read_only(&c).await.unwrap_or_else(|_| panic!("lecture"));
    let mode = sqlx::query_scalar::<_, String>("SHOW transaction_read_only").fetch_one(&mut *tx).await.unwrap();
    assert_eq!(mode, "on");
    tx.commit().await.unwrap();
    let key = rand::random::<[u8; 32]>();
    let a = capture(&c, &key, Some("2026-01-01T12:00:00Z")).await.unwrap_or_else(|_| panic!("agrégation"));
    let b = capture(&c, &key, None).await.unwrap_or_else(|_| panic!("agrégation"));
    assert!(a["tables"] == b["tables"]);
    let rows = a["tables"].as_array().unwrap();
    assert!(rows.len() > 50);
    assert!(rows.iter().all(|r| r.as_object().unwrap().len() == 4
        && r["hmac"].as_str().unwrap().len() == 64
        && r["rows"].is_string()
        && r["table"] != "_prisma_migrations"));
    assert!(rows.iter().any(|r| r["table"] == "Session" && r["category"] == "operational"));
}

pub(super) async fn integrity(c: &Config) -> Result<Value> {
    let mut tx = read_only(c).await?;
    sqlx::query("SET LOCAL lock_timeout='2s'").execute(&mut *tx).await?;
    sqlx::query("SET LOCAL statement_timeout='10s'").execute(&mut *tx).await?;
    let mut counts = serde_json::Map::new();
    let start = Instant::now();
    for check in include_str!("integrity.sql").trim().split("\n\n") {
        let (header, sql) = check.split_once('\n').ok_or_else(invalid)?;
        let name = header.strip_prefix("-- ").ok_or_else(invalid)?;
        let count = sqlx::query_scalar::<_, i32>(sql).fetch_one(&mut *tx).await?;
        if start.elapsed().as_secs() >= 60 || counts.insert(name.to_string(), json!(count)).is_some() {
            return Err(invalid());
        }
    }
    tx.commit().await?;
    if counts.len() != 15 {
        return Err(invalid());
    }
    Ok(json!({"ok":counts.values().all(|n|*n==0),"violations":counts}))
}
