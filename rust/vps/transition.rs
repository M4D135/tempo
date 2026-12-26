//! L'attestation ne remplace ni la preuve d'authentification technique ni
//! la lecture cohérente de l'ensemble des comptes du magasin DEV.
use super::*;
use crate::web::Config;
const GUARD: &str = "Transition de l’identité partagée non confirmée. Maintenez la protection de DEV.";
fn receipt(raw: &str) -> Result<&str> {
    if raw.len() > 8192 || raw.contains('\r') {
        return Err(GUARD);
    }
    let mut fields = BTreeMap::new();
    for line in raw.lines() {
        let (k, v) = line.split_once('=').ok_or(GUARD)?;
        if fields.insert(k, v).is_some() {
            return Err(GUARD);
        }
    }
    let val = |k: &str| fields.get(k).copied().unwrap_or_default();
    let at = val("at");
    let iso = chrono::DateTime::parse_from_rfc3339(at).map_err(|_| GUARD)?;
    if val("database") != "tempo_dev"
        || ![chrono::SecondsFormat::Secs, chrono::SecondsFormat::Millis]
            .iter()
            .any(|d| iso.to_rfc3339_opts(*d, true) == at)
    {
        return Err(GUARD);
    }
    if fields.len() == 3 && val("anonymized") == "1" {
        return Ok("");
    }
    let org = val("organization");
    if fields.len() != 8
        || !matches!(val("preparation"), "identity-preserving-data-v1" | "identity-independent-credentials-v1")
        || val("completed") != "1"
        || val("host") != "127.0.0.1"
        || val("port") != "55440"
        || !(1..=200).contains(&org.len())
        || !org.bytes().all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
        || !crate::setup::is_setup_code_hash(val("digest"))
    {
        return Err(GUARD);
    }
    Ok(org)
}
fn get<'a>(m: &'a Vars, k: &str) -> &'a str {
    m.get(k).map(|s| s.trim()).unwrap_or_default()
}
fn allowed(prod: &Vars, dev: &Vars) -> bool {
    let read = "TEMPO_IDENTITY_AUTHORITY_TOKEN";
    let write = "TEMPO_IDENTITY_HOST_TOKEN";
    let host = "TEMPO_IDENTITY_AUTHORITY_HOST";
    let login = dev.get("TEMPO_DEV_ADMIN_LOGIN").map(|s| s.trim()).unwrap_or("admin");
    let t = get(dev, read);
    [prod, dev].iter().all(|vars| get(vars, "TEMPO_IDENTITY_AUTHORITY") == "shared")
        && get(prod, host) == "1"
        && !matches!(get(dev, host).to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on")
        && get(dev, "TEMPO_IDENTITY_AUTHORITY_URL") == "http://127.0.0.1:3400"
        && !t.is_empty()
        && get(prod, read) == t
        && t.bytes().all(|c| c.is_ascii_alphanumeric() || b"._~+/=-".contains(&c))
        && !get(prod, write).is_empty()
        && get(prod, write) != t
        && get(dev, write).is_empty()
        && (2..=64).contains(&login.chars().count())
        && !login.contains('@')
        && !get(dev, "TEMPO_DEV_ADMIN_ORG").is_empty()
}
async fn ready(dev: &Vars, org: &str, probe: &str) -> Result<()> {
    let c = Config::from_values(|key| get(dev, key).into())?;
    if c.environment != "dev" || !c.verify_absent_subject(probe).await {
        return Err(GUARD);
    }
    let mut tx = c.pool.begin().await.map_err(|_| GUARD)?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|_| GUARD)?;
    let row=sqlx::query_as::<_,(i64,i64,i64,i64)>(r#"SELECT
        (SELECT count(*) FROM public."IdentitySubject"),
        (SELECT count(*) FROM public."User" WHERE "identitySource" IS DISTINCT FROM 'dev-local' AND "passwordHash" IS NOT NULL),
        (SELECT count(*) FROM public."User" WHERE "identitySource"='dev-local' AND "deletedAt" IS NULL),
        (SELECT count(*) FROM public."User" u JOIN public."Organization" o ON o.id=u."organizationId"
        WHERE u."identitySource"='dev-local' AND u.status='ACTIVE' AND u."isSuperAdmin" AND u."identitySubjectId" IS NULL AND u."passwordHash"<>'' AND u."deletedAt" IS NULL AND u.email=$1
            AND $2 IN(o.id,o.slug) AND ($3='' OR o.id=$3))"#).bind(&c.admin_login).bind(&c.admin_org).bind(org).fetch_one(&mut *tx).await.map_err(|_|GUARD)?;
    tx.rollback().await.map_err(|_| GUARD)?;
    if row != (0, 0, 1, 1) {
        return Err(GUARD);
    }
    Ok(())
}
pub(super) async fn check(site: &Site, options: &[String]) -> Result<()> {
    let mut fields = BTreeMap::new();
    for chunk in options.chunks(2) {
        let [k, v] = chunk else { return Err(INVALID) };
        if !matches!(k.as_str(), "--env-prod" | "--env-dev" | "--stamp" | "--probe-id")
            || fields.insert(k.as_str(), v.as_str()).is_some()
        {
            return Err(INVALID);
        }
    }
    let probe = fields.get("--probe-id").copied().unwrap_or("transition-probe-inexistant");
    if !(1..=64).contains(&probe.len()) || !probe.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)) {
        return Err(INVALID);
    }
    let dir = Path::new("/home/ddd/.config/tempo");
    let mut stamp = dir.join("dev-identity-prepared.stamp");
    if !stamp.try_exists().map_err(|_| GUARD)? && !stamp.is_symlink() {
        stamp = dir.join("dev-anonymized.stamp")
    }
    for (k, p) in [
        ("--env-prod", site.shared.join("env.prod")),
        ("--env-dev", site.shared.join("env.dev")),
        ("--stamp", stamp.clone()),
    ] {
        if fields.get(k).is_some_and(|s| Path::new(s) != p) {
            return Err(GUARD);
        }
    }
    let raw = private(&stamp)?;
    let org = receipt(&raw)?;
    let dev = refresh::environment(site, "dev")?;
    let prod = refresh::environment(site, "prod")?;
    if !allowed(&prod, &dev) {
        return Err(GUARD);
    }
    ready(&dev, org, probe).await
}
#[test]
fn dated_proofs_are_bound_to_the_dev_cluster() {
    let simple = "database=tempo_dev\nat=2026-12-26T08:12:43Z\nanonymized=1\n";
    assert_eq!(receipt(simple).unwrap(), "");
    let proof = format!(
        "database=tempo_dev\npreparation=identity-independent-credentials-v1\nat=2026-01-03T08:32:16.012Z\ncompleted=1\nhost=127.0.0.1\nport=55440\norganization=one\ndigest={}\n",
        "e".repeat(64)
    );
    assert_eq!(receipt(&proof).unwrap(), "one");
    for bad in [
        simple.replace("26T", "32T"),
        simple.repeat(2),
        proof.replace("55440", "5432"),
        proof.replace("tempo_dev", "tempo_prod"),
        proof.replace("one", "x/y"),
        proof.replace("=1\n", "=0\n"),
    ] {
        assert!(receipt(&bad).is_err());
    }
}
