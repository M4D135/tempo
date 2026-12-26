use super::{catalog::*, *};
use serde::Serialize;
use std::collections::HashSet;

#[derive(Serialize)]
pub(super) struct Role {
    id: String,
    name: String,
    system: bool,
    #[serde(skip)]
    kind: String,
    #[serde(skip)]
    level: i32,
    #[serde(skip)]
    grants: Value,
}
pub(super) async fn roles(conf: &Config, u: &User) -> Result<Vec<Role>> {
    let mut conn = conf.pool.acquire().await?;
    assigned(&mut conn, u).await
}
async fn assigned(conn: &mut sqlx::PgConnection, u: &User) -> Result<Vec<Role>> {
    let rows = sqlx::query_as::<_, (String, String, bool, String, i32, Value)>(
        r#"SELECT r.id,r.name,r."isSystem",r.kind::text,r.level,r.permissions
        FROM "UserAclRole" a JOIN "AclRole" r ON r.id=a."roleId" JOIN "User" u ON u.id=a."userId"
        WHERE u.id=$1 AND u."organizationId"=$2 AND r."organizationId"=$2 ORDER BY a."createdAt",a.id"#,
    )
    .bind(&u.id)
    .bind(&u.org)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(id, name, system, kind, level, grants)| Role { id, name, system, kind, level, grants })
        .collect())
}

fn resolve(
    roles: &[Role],
    legacy: Option<&str>,
    overrides: &[(String, String)],
    founder: bool,
) -> HashSet<&'static str> {
    let all = || PERMISSIONS.iter().map(|&(k, _)| k).collect::<HashSet<_>>();
    if founder {
        return all();
    }
    let mut keys = match legacy {
        Some("ADMIN") => all(),
        Some("MANAGER") => MANAGER.iter().copied().collect(),
        Some("EMPLOYEE") => EMPLOYEE.iter().copied().collect(),
        Some("AUDITOR") => AUDITOR.iter().copied().collect(),
        _ => HashSet::new(),
    };
    let known = |name: &str| PERMISSIONS.iter().find(|&&(k, _)| k == name).map(|p| p.0);
    let highest = roles.iter().filter(|r| r.kind == "GRADE").map(|r| r.level).max();
    for r in roles {
        if r.kind == "APP" || (r.kind == "GRADE" && highest == Some(r.level)) {
            keys.extend(r.grants.as_array().into_iter().flatten().filter_map(Value::as_str).filter_map(known));
        }
    }
    for (name, effect) in overrides {
        if let Some(k) = known(name) {
            match effect.as_str() {
                "DENY" => {
                    keys.remove(k);
                }
                "ALLOW" => {
                    keys.insert(k);
                }
                _ => {}
            }
        }
    }
    keys
}
pub(super) async fn permissions(conf: &Config, u: &User) -> Result<HashSet<&'static str>> {
    let mut conn = conf.pool.acquire().await?;
    effective(&mut conn, u).await
}
pub(super) async fn effective(conn: &mut sqlx::PgConnection, u: &User) -> Result<HashSet<&'static str>> {
    let Some((role,founder))=sqlx::query_as::<_,(String,bool)>(r#"SELECT role::text,"isSuperAdmin" FROM "User" WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL AND NOT "mustChangePassword""#)
        .bind(&u.id).bind(&u.org).fetch_optional(&mut *conn).await?
        else{return Err(Problem::denied("Compte inactif."))};
    let roles = assigned(conn, u).await?;
    let legacy=if roles.is_empty() && sqlx::query_scalar::<_,bool>(r#"SELECT NOT EXISTS(SELECT FROM "AclRole" WHERE "organizationId"=$1) AND NOT EXISTS(SELECT FROM "UserAclRole" WHERE "userId"=$2)"#).bind(&u.org).bind(&u.id).fetch_one(&mut *conn).await? {Some(role.as_str())} else {None};
    let ov=sqlx::query_as::<_,(String,String)>(r#"SELECT p.permission,p.effect::text FROM "UserPermissionOverride" p JOIN "User" u ON u.id=p."userId" WHERE u.id=$1 AND u."organizationId"=$2"#).bind(&u.id).bind(&u.org).fetch_all(&mut *conn).await?;
    Ok(resolve(&roles, legacy, &ov, founder))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn grades_and_individual_overrides() {
        let role = |kind: &str, level, grants| Role {
            kind: kind.into(),
            level,
            grants,
            id: String::new(),
            name: String::new(),
            system: false,
        };
        let roles = [
            role("GRADE", 1, json!(["request.approve.any"])),
            role("GRADE", 2, json!(["balance.adjust", "fake"])),
            role("GRADE", 2, json!(["request.create.self"])),
            role("APP", 1, json!(["audit.view"])),
        ];
        let ov = [("request.create.self".into(), "DENY".into()), ("balance.view.team".into(), "ALLOW".into())];
        assert_eq!(
            resolve(&roles, None, &ov, false),
            HashSet::from(["balance.adjust", "audit.view", "balance.view.team"])
        );
        assert_eq!(resolve(&roles, None, &ov, true).len(), PERMISSIONS.len());
        assert!(!resolve(&[], Some("MANAGER"), &[], false).contains("request.approve.any"));
        assert!(resolve(&[], None, &[], false).is_empty());
    }
}
