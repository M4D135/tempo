//! Liaison explicite d'une copie. Le tenant, la date de création, le sujet
//! et sa version viennent du manifeste de l'hôte. Aucun rapprochement par nom.
use super::*;
use crate::tenant::{digest_equals, reset_digest as digest};
use chrono::NaiveDateTime;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashSet};
mod prepare;
pub(super) mod private;
const FORMAT: &str = "tempo-dev-identity-mapping-v1";
fn iso(t: NaiveDateTime) -> String {
    t.and_utc().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
fn opaque(v: &str) -> bool {
    (1..=200).contains(&v.len()) && v.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}
fn stamp(value: &str) -> Result<i64> {
    if !value.ends_with('Z') || value.as_bytes().get(10) != Some(&b'T') {
        return Err(invalid());
    }
    Ok(chrono::DateTime::parse_from_rfc3339(value).map_err(|_| invalid())?.timestamp_millis())
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Entry {
    user_id: String,
    user_created_at: String,
    subject_id: String,
    subject_version: i32,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    format: String,
    exported_at: String,
    organization_id: String,
    organization_slug: String,
    users: Vec<Entry>,
}
impl Manifest {
    fn validate(&self, org: &str) -> Result<()> {
        if self.format != FORMAT
            || self.organization_id != org
            || !opaque(org)
            || !(1..=200).contains(&self.organization_slug.encode_utf16().count())
            || !(1..=1000).contains(&self.users.len())
            || !(0..=86_400_000).contains(&(Utc::now().timestamp_millis() - stamp(&self.exported_at)?))
        {
            return Err(invalid());
        }
        let mut users = HashSet::new();
        let mut subjects = HashSet::new();
        for row in &self.users {
            if !opaque(&row.user_id)
                || !opaque(&row.subject_id)
                || !users.insert(&row.user_id)
                || !subjects.insert(&row.subject_id)
                || row.subject_version <= 0
            {
                return Err(invalid());
            }
            stamp(&row.user_created_at)?;
        }
        Ok(())
    }
}
struct Context<'a> {
    config: &'a Config,
    org: &'a str,
    actor: &'a str,
}
impl Context<'_> {
    async fn export(&self, ids: Vec<String>) -> Result<String> {
        if self.config.environment != "prod"
            || self.config.authority != Authority::Host
            || !(1..=1000).contains(&ids.len())
            || ids.iter().collect::<HashSet<_>>().len() != ids.len()
        {
            return Err(invalid());
        }
        let mut tx = checks::read_only(self.config).await?;
        let data = self.read_export(&mut tx, ids).await?;
        tx.commit().await?;
        Ok(data)
    }
    async fn read_export(&self, tx: &mut PgConnection, ids: Vec<String>) -> Result<String> {
        let slug = sqlx::query_scalar::<_, String>(
            r#"SELECT o.slug FROM "Organization" o JOIN "User" u ON u."organizationId"=o.id
          WHERE o.id=$1 AND u.id=$2 AND u."isSuperAdmin" AND u.status='ACTIVE' AND u."deletedAt" IS NULL"#,
        )
        .bind(self.org)
        .bind(self.actor)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(invalid)?;
        let rows=sqlx::query_as::<_,(String,PgCivil<NaiveDateTime>,String,i32)>(r#"SELECT u.id,u."createdAt",s.id,s.version FROM "User" u JOIN "IdentitySubject" s ON s.id=u."identitySubjectId"
          WHERE u."organizationId"=$1 AND u.id=ANY($2) AND u."identitySource"='shared' AND u.status='ACTIVE' AND u."deletedAt" IS NULL AND s.status='ACTIVE' ORDER BY u.id"#)
          .bind(self.org).bind(&ids).fetch_all(&mut *tx).await?;
        if rows.len() != ids.len() {
            return Err(invalid());
        }
        let users = rows
            .into_iter()
            .map(|(user_id, date, subject_id, subject_version)| Entry {
                user_id,
                user_created_at: iso(date.0),
                subject_id,
                subject_version,
            })
            .collect();
        let m = Manifest {
            format: FORMAT.into(),
            exported_at: iso(Utc::now().naive_utc()),
            organization_id: self.org.into(),
            organization_slug: slug,
            users,
        };
        m.validate(self.org)?;
        Ok(serde_json::to_string_pretty(&m).map_err(|_| invalid())? + "\n")
    }
    async fn admin(&self, tx: &mut PgConnection) -> Result<(String, String)> {
        let (slug,hash)=sqlx::query_as::<_,(String,String)>(r#"SELECT o.slug,u."passwordHash" FROM "User" u JOIN "Organization" o ON o.id=u."organizationId"
        WHERE o.id=$1 AND u.id=$2 AND u."isSuperAdmin" AND u.status='ACTIVE' AND u."deletedAt" IS NULL AND u."identitySource"='dev-local'
        AND u."identitySubjectId" IS NULL AND u."passwordHash" IS NOT NULL AND u.email=$3"#)
        .bind(self.org).bind(self.actor).bind(&self.config.admin_login).fetch_optional(tx).await?.ok_or_else(invalid)?;
        let configured = &self.config.admin_org;
        if configured.is_empty() || configured != self.org && configured != &slug {
            return Err(invalid());
        }
        Ok((slug, hash))
    }
}
struct Mapping {
    manifest: Manifest,
    sha: String,
}
impl Mapping {
    fn parse(raw: &str, org: &str, expected: &str) -> Result<Self> {
        let sha = digest(raw);
        if raw.len() > 1 << 20 || !digest_equals(expected, &sha) {
            return Err(invalid());
        }
        let manifest: Manifest = serde_json::from_str(raw).map_err(|_| invalid())?;
        manifest.validate(org)?;
        Ok(Self { manifest, sha })
    }
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Subject {
    id: String,
    created_at: String,
    updated_at: String,
    role: String,
    status: String,
    deleted_at: Option<String>,
    identity_source: String,
    identity_subject_id: Option<String>,
    is_super_admin: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    user: Subject,
    permissions: BTreeSet<&'static str>,
    subject_version: i32,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Conflict {
    user_id: String,
    reason: &'static str,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Preview {
    manifest_sha256: String,
    preview_sha256: String,
    ready: Vec<String>,
    already_linked: Vec<String>,
    conflicts: Vec<Conflict>,
    applied: usize,
}
enum Decision {
    Accept(Box<Snapshot>),
    Reject(&'static str),
}
impl Context<'_> {
    async fn inspect(&self, tx: &mut PgConnection, e: &Entry) -> Result<Decision> {
        use Decision::*;
        let id = &e.user_id;
        let Some(r)=sqlx::query(r#"SELECT "createdAt","updatedAt",role::text,status::text,"deletedAt","identitySource","identitySubjectId","isSuperAdmin"
           FROM "User" WHERE id=$1 AND "organizationId"=$2"#).bind(id).bind(self.org).fetch_optional(&mut *tx).await?else{return Ok(Reject("provenance_absente"))};
        let u = Subject {
            id: id.clone(),
            created_at: iso(r.civil("createdAt")?),
            updated_at: iso(r.civil("updatedAt")?),
            role: r.try_get("role")?,
            status: r.try_get("status")?,
            deleted_at: r.optional_civil::<NaiveDateTime>("deletedAt")?.map(iso),
            identity_source: r.try_get("identitySource")?,
            identity_subject_id: r.try_get("identitySubjectId")?,
            is_super_admin: r.try_get("isSuperAdmin")?,
        };
        if u.created_at != e.user_created_at {
            return Ok(Reject("provenance_absente"));
        }
        if u.status != "ACTIVE" || u.deleted_at.is_some() {
            return Ok(Reject("compte_inactif"));
        }
        let Some(perms) = acl::active_permissions(tx, self.org, id, false).await? else {
            return Ok(Reject("compte_privilegie"));
        };
        if u.is_super_admin
            || u.role == "ADMIN"
            || admin::allowed(&perms)
            || ["request.approve.any", "request.cancel.any", "request.view.all", "calendar.event.manage.all"]
                .iter()
                .any(|k| perms.contains(k))
        {
            return Ok(Reject("compte_privilegie"));
        }
        if u.identity_source == "dev-local" || u.identity_subject_id.as_ref().is_some_and(|s| s != &e.subject_id) {
            return Ok(Reject("deja_rattache_autrement"));
        }
        if sqlx::query_scalar::<_, bool>(r#"SELECT EXISTS(SELECT FROM "User" WHERE "identitySubjectId"=$1 AND id<>$2)"#)
            .bind(&e.subject_id)
            .bind(id)
            .fetch_one(tx)
            .await?
        {
            return Ok(Reject("identite_deja_utilisee"));
        }
        if !self.config.client()?.fresh(&e.subject_id, e.subject_version).await? {
            return Ok(Reject("identite_perimee"));
        }
        Ok(Accept(Box::new(Snapshot {
            user: u,
            permissions: perms.into_iter().collect(),
            subject_version: e.subject_version,
        })))
    }
    async fn preview(&self, tx: &mut PgConnection, m: &Mapping, apply: Option<&str>) -> Result<Preview> {
        m.manifest.validate(self.org)?;
        let mut ids = m.manifest.users.iter().map(|row| row.user_id.as_str()).collect::<Vec<_>>();
        ids.push(self.actor);
        sqlx::query(r#"SELECT id FROM "User" WHERE "organizationId"=$1 AND id=ANY($2) ORDER BY id FOR UPDATE"#)
            .bind(self.org)
            .bind(ids)
            .fetch_all(&mut *tx)
            .await?;
        if self.admin(tx).await?.0 != m.manifest.organization_slug {
            return Err(invalid());
        }
        let mut ready = Vec::new();
        let mut linked = Vec::new();
        let mut conflicts = Vec::new();
        let mut fingerprint = Vec::new();
        for e in &m.manifest.users {
            match self.inspect(tx, e).await? {
                Decision::Reject(reason) => conflicts.push(Conflict { user_id: e.user_id.clone(), reason }),
                Decision::Accept(f) => {
                    if f.user.identity_source == "shared" && f.user.identity_subject_id.is_some() {
                        linked.push(e.user_id.clone())
                    } else {
                        ready.push(e.user_id.clone())
                    }
                    fingerprint.push(*f);
                }
            }
        }
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Plan<'a> {
            manifest_sha256: &'a str,
            actor_id: &'a str,
            fingerprint: Vec<Snapshot>,
            conflicts: &'a [Conflict],
        }
        let plan = Plan { manifest_sha256: &m.sha, actor_id: self.actor, fingerprint, conflicts: &conflicts };
        let sha = digest(&serde_json::to_string(&plan).map_err(|_| invalid())?);
        if let Some(expected) = apply {
            if !conflicts.is_empty() || !digest_equals(expected, &sha) {
                return Err(invalid());
            }
            for e in m.manifest.users.iter().filter(|e| ready.contains(&e.user_id)) {
                let updated=sqlx::query(r#"UPDATE "User" SET "identitySubjectId"=$1,"identitySource"='shared',"passwordHash"=NULL,"mustChangePassword"=false,"updatedAt"=now()
                    WHERE id=$2 AND "organizationId"=$3"#).bind(&e.subject_id).bind(&e.user_id).bind(self.org).execute(&mut *tx).await?;
                if updated.rows_affected() != 1 {
                    return Err(invalid());
                }
                sqlx::query(r#"DELETE FROM "Session" WHERE "userId"=$1"#).bind(&e.user_id).execute(&mut *tx).await?;
                notify::audit(
                    tx,
                    self.org,
                    Some(self.actor),
                    "identity.dev_copy_bound",
                    "user",
                    &e.user_id,
                    json!({"manifestSha256":m.sha}),
                )
                .await?;
            }
        }
        Ok(Preview {
            applied: if apply.is_some() { ready.len() } else { 0 },
            ready,
            already_linked: linked,
            conflicts,
            manifest_sha256: m.sha.clone(),
            preview_sha256: sha,
        })
    }
}

pub(super) async fn run(c: &Config, args: &[String]) -> Result<Value> {
    let (mode, rest) = args.split_first().ok_or_else(invalid)?;
    let fields: &[&str] = match mode.as_str() {
        "export" => &["--users", "--output"],
        "preview" => &["--input", "--host-sha256"],
        "apply" => &["--input", "--host-sha256", "--preview-sha256"],
        "prepare" => &["--input", "--host-sha256", "--output"],
        "prepare-independent" => &["--confirmation", "--output"],
        _ => return Err(invalid()),
    };
    let mut keys = vec!["--actor", "--organization"];
    keys.extend(fields);
    let opts = Options::parse(rest, &keys, &[])?;
    for key in keys {
        opts.require(key)?;
    }
    let ctx = Context { config: c, actor: opts.require("--actor")?, org: opts.require("--organization")? };
    if !opaque(ctx.actor) || !opaque(ctx.org) {
        return Err(invalid());
    }
    if mode == "export" {
        let ids = serde_json::from_str(&private::read(opts.require("--users")?)?).map_err(|_| invalid())?;
        let contents = ctx.export(ids).await?;
        private::Output::new(opts.require("--output")?, false)?.write(&contents)?;
        return Ok(json!({"exported":true,"hostSha256":digest(&contents)}));
    }
    if c.environment != "dev" || c.authority != Authority::Client {
        return Err(invalid());
    }
    let mapping = if mode == "prepare-independent" {
        None
    } else {
        Some(Mapping::parse(&private::read(opts.require("--input")?)?, ctx.org, opts.require("--host-sha256")?)?)
    };
    if mode == "apply" || mode == "preview" {
        let m = mapping.ok_or_else(invalid)?;
        let result = store::serializable(&c.pool, &(ctx, m, opts.get("--preview-sha256")), |tx, (ctx, m, apply)| {
            Box::pin(async move {
                tokio::time::timeout(std::time::Duration::from_secs(60), ctx.preview(tx, m, *apply))
                    .await
                    .map_err(|_| invalid())?
            })
        })
        .await?;
        return Ok(json!(result));
    }
    let file = private::Output::new(opts.require("--output")?, true)?;
    let hash = if mode == "prepare-independent" {
        Some(ctx.independent(opts.require("--confirmation")?).await?)
    } else {
        None
    };
    let result = store::serializable(&c.pool, &(ctx, mapping, hash), |tx, (ctx, mapping, hash)| {
        Box::pin(async move {
            tokio::time::timeout(std::time::Duration::from_secs(60), ctx.retire(tx, mapping.as_ref(), hash.as_deref()))
                .await
                .map_err(|_| invalid())?
        })
    })
    .await?;
    file.write(&result.receipt).map_err(|_| {
        Problem::rule(StatusCode::CONFLICT, "identity_receipt_unwritten", "Reçu indisponible après préparation.")
    })?;
    Ok(json!({"prepared":true,"retiredHashes":result.retired,"revokedSessions":result.revoked}))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_origin_and_freshness() {
        let now = Utc::now();
        let data = json!({"format":FORMAT,"organizationId":"org","organizationSlug":"tempo","exportedAt":iso(now.naive_utc()),
            "users":[{"userId":"a","subjectId":"b","subjectVersion":1,"userCreatedAt":iso(now.naive_utc())}]});
        let valid = |data: &Value| {
            let s = data.to_string();
            Mapping::parse(&s, "org", &digest(&s)).is_ok()
        };
        assert!(valid(&data));
        let raw = data.to_string();
        assert!(Mapping::parse(&raw, "other", &digest(&raw)).is_err());
        assert!(Mapping::parse(&raw, "org", &digest(&(raw.clone() + " "))).is_err());
        for shift in [-25, 1] {
            let mut older = data.clone();
            older["exportedAt"] = json!(iso((now + chrono::Duration::hours(shift)).naive_utc()));
            assert!(!valid(&older));
        }
        let mut duplicate = data.clone();
        duplicate["users"].as_array_mut().unwrap().push(data["users"][0].clone());
        assert!(!valid(&duplicate));
        let mut extra = data;
        extra["users"][0]["email"] = json!("extra");
        assert!(!valid(&extra));
    }
}
#[cfg(test)]
mod database_tests;
