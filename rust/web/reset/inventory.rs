use super::*;
use std::collections::BTreeMap;
use tables::BUSINESS;
pub(super) struct Inventory {
    pub counts: BTreeMap<&'static str, i64>,
    contents: BTreeMap<&'static str, String>,
    pub schema: String,
}
pub(super) async fn physical(c: &Config, tx: &mut PgConnection) -> Result<ResetPhysicalTarget> {
    let error =
        || fail("reset_target", "La connexion SQL doit correspondre à une base locale explicite de l’environnement.");
    let input = c.reset.target.as_ref().ok_or_else(error)?;
    let (database_name,database_oid,server_address,port)=sqlx::query_as::<_,(String,String,Option<String>,Option<i32>)>(r#"SELECT current_database()::text,oid::text,host(inet_server_addr()),inet_server_port() FROM pg_database WHERE datname=current_database()"#).fetch_one(tx).await?;
    let server_address = server_address.filter(|s| matches!(s.as_str(), "127.0.0.1" | "::1")).ok_or_else(error)?;
    let server_port = port.and_then(|v| u16::try_from(v).ok()).ok_or_else(error)?;
    if database_name != input.database_name || server_port != input.port {
        return Err(error());
    }
    Ok(ResetPhysicalTarget { database_name, database_oid, server_address, server_port, environment: input.environment })
}
#[derive(Serialize)]
struct Migration {
    migration_name: String,
    checksum: String,
}
#[derive(Serialize)]
struct Column {
    table_name: String,
    column_name: String,
    udt_name: String,
    is_nullable: String,
    column_default: Option<String>,
}
#[derive(Serialize)]
struct Schema {
    migrations: Vec<Migration>,
    columns: Vec<Column>,
}
pub(super) async fn inventory(tx: &mut PgConnection) -> Result<Inventory> {
    let actual = sqlx::query_scalar::<_, String>(
        r#"SELECT tablename::text FROM pg_tables WHERE schemaname='public' ORDER BY tablename COLLATE "C""#,
    )
    .fetch_all(&mut *tx)
    .await?;
    let mut expected = BUSINESS.to_vec();
    expected.extend(["EnvironmentResetRequest", "_prisma_migrations"]);
    expected.sort_unstable();
    if actual != expected {
        return Err(fail("reset_inventory", "Une table non classifiée ou absente interdit la remise à zéro."));
    }
    let migrations=sqlx::query_as::<_,(String,String)>(r#"SELECT migration_name,checksum FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name"#)
        .fetch_all(&mut *tx).await?.into_iter().map(|(migration_name,checksum)|Migration{migration_name,checksum}).collect();
    let columns=sqlx::query_as::<_,(String,String,String,String,Option<String>)>(r#"SELECT table_name::text,column_name::text,udt_name::text,is_nullable::text,column_default::text FROM information_schema.columns WHERE table_schema='public' ORDER BY table_name,ordinal_position"#)
        .fetch_all(&mut *tx).await?.into_iter().map(|(table_name,column_name,udt_name,is_nullable,column_default)|Column{table_name,column_name,udt_name,is_nullable,column_default}).collect();
    let schema = hash_json(&Schema { migrations, columns })?;
    let mut counts = BTreeMap::new();
    let mut contents = BTreeMap::new();
    for &table in BUSINESS {
        // Les données ne quittent pas PostgreSQL. L'ordre des lignes physiques
        // ne peut pas invalider une autorisation à lui seul.
        let (count,digest)=sqlx::query_as::<_,(i64,String)>(&format!(r#"SELECT count(*),md5(coalesce(string_agg(h,'' ORDER BY h),'')) FROM (SELECT md5(row_to_json(t)::text) AS h FROM public."{table}" t) s"#))
            .fetch_one(&mut *tx).await?;
        counts.insert(table, count);
        if !matches!(table, "Session" | "AuditEvent") {
            contents.insert(table, digest);
        }
    }
    Ok(Inventory { counts, contents, schema })
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Plan<'a> {
    target: &'a ResetPhysicalTarget,
    actor: &'a Actor,
    identity_effect: ResetIdentityEffect,
    release: &'a str,
    schema_digest: &'a str,
    contents: &'a BTreeMap<&'static str, String>,
}
fn hash_json(v: &impl Serialize) -> Result<String> {
    Ok(reset_digest(&serde_json::to_string(v).map_err(|_| Problem::internal())?))
}
pub(super) struct Snapshot {
    pub view: ResetInspection,
    pub physical: ResetPhysicalTarget,
    pub schema: String,
    pub row: sqlx::postgres::PgRow,
}
pub(super) async fn snapshot(c: &Config, tx: &mut PgConnection, a: &Actor) -> Result<Snapshot> {
    let row = actor(tx, a, false).await?;
    let physical = physical(c, tx).await?;
    if sqlx::query_scalar::<_, i64>(r#"SELECT count(*) FROM public."Organization""#).fetch_one(&mut *tx).await? != 1 {
        return Err(fail(
            "reset_multitenant",
            "Une base contenant plusieurs organisations ne peut pas être remise à zéro.",
        ));
    }
    let inv = inventory(tx).await?;
    let effect = effect(c);
    if effect == ResetIdentityEffect::Client && inv.counts["IdentitySubject"] != 0 {
        return Err(fail(
            "reset_identity_store",
            "Un client partagé ne peut pas contenir un magasin d’identité local.",
        ));
    }
    let plan_digest = hash_json(&Plan {
        target: &physical,
        actor: a,
        identity_effect: effect,
        release: &c.reset.release,
        schema_digest: &inv.schema,
        contents: &inv.contents,
    })?;
    let disabled_reason = if !c.reset.enabled {
        Some("La préparation est désarmée par l’exploitant.".into())
    } else if !release_id(&c.reset.release) {
        Some("La version de maintenance n’est pas configurée.".into())
    } else {
        None
    };
    let activity = inv
        .counts
        .iter()
        .filter(|(k, _)| !matches!(**k, "User" | "Organization" | "IdentitySubject"))
        .map(|(_, n)| *n)
        .sum();
    let view = ResetInspection {
        readiness: if disabled_reason.is_none() { ResetReadiness::Ready } else { ResetReadiness::Disabled },
        disabled_reason,
        target: ResetTargetInfo {
            environment: physical.environment,
            database_name: physical.database_name.clone(),
            organization_id: a.org.clone(),
            organization_label: row.try_get("name")?,
        },
        retained_admin: ResetRetainedAdmin {
            id: a.id.clone(),
            login: row.try_get("email")?,
            display_name: row.try_get("nameShown")?,
        },
        counts: ResetCounts {
            users: inv.counts["User"],
            activity,
            files: None,
            identity_subjects: inv.counts["IdentitySubject"],
        },
        identity_effect: effect,
        plan_digest,
        first_confirmation: reset_confirm_token(c.environment, &physical.database_name),
        validity_seconds: RESET_VALIDITY_SECONDS,
    };
    Ok(Snapshot { view, physical, schema: inv.schema, row })
}
#[cfg(test)]
mod tests {
    #[test]
    fn inventory_order_is_stable() {
        assert!(super::BUSINESS.windows(2).all(|p| p[0] < p[1]));
        assert!(super::BUSINESS.iter().all(|n| n.bytes().all(|b| b.is_ascii_alphabetic())));
    }
}
