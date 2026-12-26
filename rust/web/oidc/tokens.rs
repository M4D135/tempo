//! Formats OIDC existants. Les primitives sont celles de ring.
use super::{Checked, Provider};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use ring::{aead, hmac, signature};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

pub(super) struct Sealing(Option<aead::LessSafeKey>);
impl Sealing {
    pub fn new(encoded: &str) -> Self {
        let data = crate::setup::sso_key(encoded);
        Self(data.and_then(|d| aead::UnboundKey::new(&aead::AES_256_GCM, &d).ok()).map(aead::LessSafeKey::new))
    }
    pub fn seal(&self, secret: &str, dev: bool) -> Option<String> {
        if secret.is_empty() || (dev && self.0.is_none()) {
            return Some(secret.to_owned());
        }
        let mut bytes = secret.as_bytes().to_vec();
        let iv = rand::random::<[u8; 12]>();
        let tag = self
            .0
            .as_ref()?
            .seal_in_place_separate_tag(aead::Nonce::assume_unique_for_key(iv), aead::Aad::empty(), &mut bytes)
            .ok()?;
        Some(format!("enc:v1:{}:{}:{}", B64.encode(iv), B64.encode(tag.as_ref()), B64.encode(bytes)))
    }
    pub fn open(&self, secret: &str) -> Option<String> {
        let Some(parts) = secret.strip_prefix("enc:v1:") else { return Some(secret.to_owned()) };
        let mut parts = parts.split(':');
        let iv = B64.decode(parts.next()?).ok()?.try_into().ok()?;
        let tag = B64.decode(parts.next()?).ok()?;
        let mut bytes = B64.decode(parts.next()?).ok()?;
        if tag.len() != 16 || parts.next().is_some() {
            return None;
        }
        bytes.extend(tag);
        let clear = self
            .0
            .as_ref()?
            .open_in_place(aead::Nonce::assume_unique_for_key(iv), aead::Aad::empty(), &mut bytes)
            .ok()?;
        String::from_utf8(clear.to_vec()).ok()
    }
}
pub(super) fn digest(s: &str) -> String {
    B64.encode(Sha256::digest(s.as_bytes()))
}
fn fingerprint(p: &Provider) -> String {
    digest(&[p.org.as_str(), &p.issuer, &p.client].join("\0"))
}
fn key(p: &Provider) -> hmac::Key {
    hmac::Key::new(
        hmac::HMAC_SHA256,
        &Sha256::new().chain_update(b"tempo-oidc:").chain_update(p.secret.as_bytes()).finalize(),
    )
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Flow {
    pub state: String,
    pub nonce: String,
    pub code_verifier: String,
    organization_id: String,
    configuration_fingerprint: String,
    expires_at: i64,
}
impl Flow {
    pub fn new(p: &Provider, now: i64) -> Self {
        Self {
            state: B64.encode(rand::random::<[u8; 24]>()),
            nonce: B64.encode(rand::random::<[u8; 24]>()),
            code_verifier: B64.encode(rand::random::<[u8; 48]>()),
            organization_id: p.org.clone(),
            configuration_fingerprint: fingerprint(p),
            expires_at: now + 600,
        }
    }
    pub fn encode(&self, p: &Provider) -> String {
        let body = B64.encode(serde_json::to_vec(self).expect("données de session sérialisables"));
        let signature = B64.encode(hmac::sign(&key(p), body.as_bytes()).as_ref());
        format!("{body}.{signature}")
    }
    pub fn decode(p: &Provider, raw: &str, state: &str, now: i64) -> Checked<Self> {
        let (body, sig) = raw.split_once('.').ok_or("malformed_state")?;
        hmac::verify(&key(p), body.as_bytes(), &B64.decode(sig).map_err(|_| "bad_state")?).map_err(|_| "bad_state")?;
        let flow: Self =
            serde_json::from_slice(&B64.decode(body).map_err(|_| "malformed_state")?).map_err(|_| "malformed_state")?;
        if flow.expires_at < now {
            return Err("expired_state");
        }
        if flow.organization_id != p.org
            || flow.configuration_fingerprint != fingerprint(p)
            || state.is_empty()
            || !bool::from(flow.state.as_bytes().ct_eq(state.as_bytes()))
        {
            return Err("bad_state");
        }
        Ok(flow)
    }
}
pub(super) struct Account {
    pub subject: String,
    pub email: String,
}
fn claims(p: &Provider, v: Value, nonce: &str, now: i64) -> Checked<Account> {
    if v["iss"] != p.issuer && !v["tid"].as_str().is_some_and(|tid| v["iss"] == p.issuer.replacen("{tenantid}", tid, 1))
    {
        return Err("bad_issuer");
    }
    let targets = v["aud"].as_array().map(Vec::as_slice).unwrap_or_else(|| std::slice::from_ref(&v["aud"]));
    if !targets.iter().any(|a| a == &p.client)
        || ((targets.len() > 1 || v.get("azp").is_some()) && v["azp"] != p.client)
    {
        return Err("bad_audience");
    }
    if v["exp"].as_i64().is_none_or(|t| t < now - 60) {
        return Err("expired");
    }
    if v["iat"].as_i64().is_none_or(|t| t > now + 60) || v["nbf"].as_i64().is_some_and(|t| t > now + 60) {
        return Err("not_yet_valid");
    }
    if v["nonce"] != nonce {
        return Err("bad_nonce");
    }
    let sub = v["sub"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 255 && s.is_ascii() && !s.contains('\0'))
        .ok_or("bad_subject")?;
    let verified = v["email_verified"] == true;
    let email =
        v["email"].as_str().filter(|s| !s.is_empty()).ok_or(if verified { "missing_email" } else { "no_email" })?;
    if !verified {
        return Err("email_unverified");
    }
    Ok(Account { subject: sub.to_owned(), email: email.to_lowercase() })
}

pub(super) fn verify(p: &Provider, raw: &str, keys: &[Value], nonce: &str, now: i64) -> Checked<Account> {
    let malformed = "malformed_token";
    let (signed, encoded) = raw.rsplit_once('.').ok_or(malformed)?;
    let (header, payload) = signed.split_once('.').ok_or(malformed)?;
    if payload.contains('.') {
        return Err(malformed);
    }
    let parse =
        |s: &str| serde_json::from_slice::<Value>(&B64.decode(s).map_err(|_| malformed)?).map_err(|_| malformed);
    let header = parse(header)?;
    let alg = header["alg"].as_str().filter(|s| matches!(*s, "ES256" | "RS256")).ok_or("weak_algorithm")?;
    let kid = header["kid"].as_str().ok_or("unknown_key")?;
    let jwk = keys.iter().find(|j| j["kid"] == kid).ok_or("unknown_key")?;
    if jwk.get("alg").is_some_and(|a| a != alg) || jwk.get("use").is_some_and(|u| u != "sig") {
        return Err("unsupported_key");
    }
    let param = |k: &str| B64.decode(jwk[k].as_str().ok_or("unsupported_key")?).map_err(|_| "unsupported_key");
    let sig = B64.decode(encoded).map_err(|_| malformed)?;
    match (alg, jwk["kty"].as_str()) {
        ("RS256", Some("RSA")) => signature::RsaPublicKeyComponents { n: param("n")?, e: param("e")? }.verify(
            &signature::RSA_PKCS1_2048_8192_SHA256,
            signed.as_bytes(),
            &sig,
        ),
        ("ES256", Some("EC")) if jwk["crv"] == "P-256" => {
            let (x, y) = (param("x")?, param("y")?);
            if x.len() != 32 || y.len() != 32 {
                return Err("unsupported_key");
            }
            let point = [vec![4], x, y].concat();
            signature::UnparsedPublicKey::new(&signature::ECDSA_P256_SHA256_FIXED, point)
                .verify(signed.as_bytes(), &sig)
        }
        _ => return Err("unsupported_key"),
    }
    .map_err(|_| "bad_signature")?;
    claims(p, parse(payload)?, nonce, now)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn provider() -> Provider {
        Provider {
            org: "tenant".into(),
            issuer: "https://login.example.invalid/{tenantid}".into(),
            client: "tempo".into(),
            secret: B64.encode(rand::random::<[u8; 32]>()),
            redirect: String::new(),
            scopes: String::new(),
        }
    }
    #[test]
    fn encrypted_storage_only_opens_with_matching_key() {
        let bytes = rand::random::<[u8; 32]>();
        let key = Sealing::new(&base64::engine::general_purpose::STANDARD.encode(bytes));
        let old = bytes.iter().map(|n| format!("{n:02x}")).collect::<String>();
        let clear = provider().secret;
        let stored = key.seal(&clear, false).unwrap();
        assert!(stored.starts_with("enc:v1:") && !stored.contains(&clear));
        assert!(key.open(&stored).unwrap() == clear);
        assert!(Sealing::new(&old).open(&stored).unwrap() == clear);
        assert!(Sealing::new(&old[..62]).open(&stored).is_none());
        assert!(Sealing::new(&old.replace(&old[..1], "g")).open(&stored).is_none());
        assert!(key.open(&clear).unwrap() == clear);
        assert!(key.open(&format!("{stored}AA")).is_none());
        let missing = Sealing::new("");
        assert!(missing.seal(&clear, false).is_none());
        assert!(missing.open(&stored).is_none());
        assert!(missing.seal(&clear, true).unwrap() == clear);
    }
    #[test]
    fn signed_state_has_expiry_and_tenant_binding() {
        let mut p = provider();
        let f = Flow::new(&p, 100);
        let raw = f.encode(&p);
        assert!(Flow::decode(&p, &raw, &f.state, 700).is_ok());
        assert!(matches!(Flow::decode(&p, &raw, &f.state, 701), Err("expired_state")));
        assert!(matches!(Flow::decode(&p, &raw, "other", 200), Err("bad_state")));
        assert!(Flow::decode(&p, &format!("x{raw}"), &f.state, 200).is_err());
        p.org = "second".into();
        assert!(matches!(Flow::decode(&p, &raw, &f.state, 200), Err("bad_state")));
    }
    #[test]
    fn issuer_template_and_subject_validation() {
        let p = provider();
        let v = json!({"tid":"org","iss":"https://login.example.invalid/org","sub":"a","email_verified":true,"email":"A@example.invalid","iat":100,"exp":200,"aud":"tempo","nonce":"request"});
        assert!(claims(&p, v.clone(), "request", 150).is_ok());
        for (k, value, code) in [
            ("tid", json!("different"), "bad_issuer"),
            ("azp", json!("other"), "bad_audience"),
            ("sub", json!("É"), "bad_subject"),
            ("sub", json!("x".repeat(256)), "bad_subject"),
            ("iat", json!(211), "not_yet_valid"),
            ("email", Value::Null, "missing_email"),
        ] {
            let mut case = v.clone();
            case[k] = value;
            assert!(claims(&p, case, "request", 150).is_err_and(|e| e == code), "{k}");
        }
    }
}
