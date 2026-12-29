use super::*;
use docker::{call, output};
use std::{
    collections::BTreeSet,
    net::Ipv4Addr,
    os::unix::fs::PermissionsExt,
    process::{Command, Stdio},
};
const TLS: &str = "Certificat ou configuration TLS invalide. Conservez l’autorité existante.";
const FAILED: &str = "Contrôle HTTPS du proxy refusé.";
const CA: &str = "tempo-lan-root-ca.crt";
const MAX: usize = 48;
// Lors de la première validation, Compose n’a pas encore créé le proxy.
// Seule une référence verrouillée peut déclencher un téléchargement.
fn caddy_image(i: &Instance) -> Result<(String, &'static str)> {
    let image = i.reference(&i.state["release"], "caddyImage")?;
    let pull = if i.offline()? {
        "--pull=never"
    } else if state::pinned(&image) {
        "--pull=missing"
    } else {
        return Err(SCOPE);
    };
    Ok((image, pull))
}
struct Work(PathBuf);
impl Work {
    fn new(root: &Path) -> Result<Self> {
        let dir = root.join(format!(".tls-{}", Uuid::new_v4().simple()));
        fs::DirBuilder::new().mode(0o700).create(&dir).map_err(|_| WRITE)?;
        Ok(Self(dir))
    }
    fn ssl(&self, args: &[&str]) -> Result<String> {
        output(Command::new("openssl").current_dir(&self.0).args(args)).map_err(|_| TLS)
    }
    fn pair(&self, cert: &str, key: &str) -> Result<()> {
        let public = self.ssl(&["x509", "-in", cert, "-noout", "-pubkey"])?;
        if public.is_empty() || self.ssl(&["pkey", "-in", key, "-pubout"])? != public {
            return Err(TLS);
        }
        Ok(())
    }
    fn ca(&self, i: &Instance, d: &Docker) -> Result<()> {
        let ca = i.root.join("caddy").join(CA);
        let key = i.private("tls-ca.key");
        if key.exists() {
            atomic(&self.0.join("ca.key"), &read(&key, true, 65536)?, true)?;
            atomic(&self.0.join("ca.crt"), &read(&ca, false, 65536)?, true)?;
        } else if ca.exists() || i.root.join("caddy/Caddyfile").exists() {
            let (image, pull) = caddy_image(i)?;
            let volume = format!("type=volume,src={}_caddy_data,dst=/data,readonly", i.field("volumePrefix"));
            call(d.cmd().args(["volume", "inspect", &format!("{}_caddy_data", i.field("volumePrefix"))]))?;
            for ext in ["key", "crt"] {
                let file = format!("/data/caddy/pki/authorities/local/root.{ext}");
                let data = call(d.cmd().args([
                    "run",
                    pull,
                    "--rm",
                    "--network",
                    "none",
                    "--mount",
                    &volume,
                    "--entrypoint",
                    "cat",
                    &image,
                    &file,
                ]))?;
                if data.is_empty()
                    || data.len() > 65536
                    || ext == "crt" && ca.exists() && read(&ca, false, 65536)? != data
                {
                    return Err(TLS);
                }
                atomic(&self.0.join(format!("ca.{ext}")), &data, true)?;
            }
        } else {
            let conf = format!(
                "[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\nutf8=yes\nstring_mask=utf8only\n[dn]\nO=Tempo\nCN=Tempo - Autorité locale ({})\n[v3]\nbasicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n",
                &i.field("instanceId")[..8]
            );
            atomic(&self.0.join("ca.cnf"), conf.as_bytes(), true)?;
            self.ssl(&["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "ca.key"])?;
            self.ssl(&[
                "req", "-x509", "-new", "-config", "ca.cnf", "-key", "ca.key", "-sha256", "-days", "3650", "-out",
                "ca.crt",
            ])?;
        }
        self.pair("ca.crt", "ca.key")?;
        self.ssl(&["x509", "-in", "ca.crt", "-noout", "-checkend", "0"])?;
        if !key.exists() {
            if !ca.exists() {
                public(&ca, &read(&self.0.join("ca.crt"), false, 65536)?)?;
            }
            atomic(&key, &read(&self.0.join("ca.key"), false, 65536)?, true)?;
        }
        Ok(())
    }
    fn leaf(&self, i: &Instance, wanted: BTreeSet<String>, exact: bool) -> Result<BTreeSet<String>> {
        let root = &self.0;
        let old = i.root.join("caddy/site.crt");
        let key = i.private("tls-site.key");
        let cert = "tempo/tls/site.crt";
        let site = "tempo/tls/site.key";
        let mut next = wanted.clone();
        if old.exists() && key.exists() {
            atomic(&root.join(cert), &read(&old, false, 65536)?, true)?;
            atomic(&root.join(site), &read(&key, true, 65536)?, true)?;
            if self.ssl(&["verify", "-CAfile", "ca.crt", cert]).is_ok()
                && self.ssl(&["x509", "-in", cert, "-noout", "-checkend", "2592000"]).is_ok()
                && self.pair(cert, site).is_ok()
            {
                let current = parse_san(&self.ssl(&["x509", "-in", cert, "-noout", "-ext", "subjectAltName"])?);
                if current == wanted || !exact && wanted.is_subset(&current) {
                    return Ok(current);
                }
                if !exact && current.union(&wanted).count() <= MAX {
                    next.extend(current);
                }
            }
        }
        if next.len() > MAX {
            return Err(TLS);
        }
        let dns = next.iter().cloned().collect::<Vec<_>>().join(",");
        let extensions = format!(
            "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName={dns}\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n"
        );
        atomic(&root.join("site.ext"), extensions.as_bytes(), true)?;
        self.ssl(&["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", site])?;
        self.ssl(&["req", "-new", "-subj", "/O=Tempo/CN=Tempo", "-key", site, "-out", "site.csr"])?;
        let serial = format!("0x{}", Uuid::new_v4().simple());
        self.ssl(&[
            "x509",
            "-req",
            "-in",
            "site.csr",
            "-CA",
            "ca.crt",
            "-CAkey",
            "ca.key",
            "-set_serial",
            &serial,
            "-days",
            "397",
            "-sha256",
            "-extfile",
            "site.ext",
            "-out",
            cert,
        ])?;
        self.ssl(&["verify", "-CAfile", "ca.crt", cert])?;
        self.pair(cert, site)?;
        Ok(next)
    }
}
impl Drop for Work {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
pub(super) fn public(p: &Path, bytes: &[u8]) -> Result<()> {
    atomic(p, bytes, false)?;
    fs::set_permissions(p, fs::Permissions::from_mode(0o644)).map_err(|_| WRITE)
}
pub(super) fn san(name: &str) -> Result<String> {
    if let Ok(ip) = name.parse::<Ipv4Addr>() {
        return Ok(format!("IP:{ip}"));
    }
    if name.len() > 253
        || name.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        || name.split('.').any(|p| {
            p.is_empty()
                || p.len() > 63
                || p.starts_with('-')
                || p.ends_with('-')
                || !p.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
    {
        return Err(INVALID);
    }
    Ok(format!("DNS:{}", name.to_ascii_lowercase()))
}
fn parse_san(raw: &str) -> BTreeSet<String> {
    raw.split([',', '\n'])
        .filter_map(|s| {
            let v = s.trim();
            san(v.strip_prefix("DNS:").or_else(|| v.strip_prefix("IP Address:"))?).ok()
        })
        .collect()
}
pub(super) fn optional(path: &Path) -> Result<String> {
    if !path.try_exists().map_err(|_| READ)? {
        return Ok(String::new());
    }
    String::from_utf8(read(path, false, 65536)?).map_err(|_| READ)
}
fn names(i: &Instance) -> Result<(BTreeSet<String>, Option<Ipv4Addr>)> {
    let mut list = BTreeSet::from([san("tempo-serveur")?, san(i.field("lanHost"))?]);
    if i.disposable() {
        return Ok((list, None));
    }
    for addr in relay::host(None)? {
        list.insert(san(&addr.to_string())?);
    }
    for args in [vec!["hostname"], vec!["timeout", "2", "hostname", "-f"]] {
        if let Ok(name) = output(Command::new(args[0]).args(&args[1..]))
            && !matches!(name.as_str(), "localhost" | "localhost.localdomain")
            && let Ok(value) = san(&name)
        {
            list.insert(value);
        }
    }
    for line in optional(&i.root.join("caddy/adresses.conf"))?
        .lines()
        .map(|s| s.split('#').next().unwrap_or_default().trim())
        .filter(|s| !s.is_empty())
    {
        list.insert(san(line)?);
    }
    let mut gateway = None;
    for line in optional(&i.root.join("caddy/relais.conf"))?.lines() {
        if let Some(addr) = line.strip_prefix("passerelle=")
            && !addr.is_empty()
        {
            gateway = Some(addr.parse().map_err(|_| TLS)?)
        }
        if let Some(addrs) = line.strip_prefix("adresses=") {
            for a in addrs.split(',').filter(|s| !s.is_empty()) {
                let ip = a.parse::<Ipv4Addr>().map_err(|_| TLS)?;
                list.insert(format!("IP:{ip}"));
            }
        }
    }
    if list.len() > MAX {
        return Err(TLS);
    }
    Ok((list, gateway))
}
fn config(template: &str, port: u64, gateway: Option<Ipv4Addr>) -> Result<String> {
    let servers=gateway.map(|ip|format!("\tservers {{\n\t\tlistener_wrappers {{\n\t\t\tproxy_protocol {{\n\t\t\t\ttimeout 5s\n\t\t\t\tallow {ip}/32\n\t\t\t}}\n\t\t\ttls\n\t\t}}\n\t}}\n")).unwrap_or_default();
    let suffix = if port == 443 { String::new() } else { format!(":{port}") };
    if !template.contains("__TEMPO_SERVERS_BLOCK__") || !template.contains("__TEMPO_HTTPS_SUFFIX__") {
        return Err(TLS);
    }
    let result = template.replace("__TEMPO_SERVERS_BLOCK__", &servers).replace("__TEMPO_HTTPS_SUFFIX__", &suffix);
    if result.contains("__TEMPO_") {
        return Err(TLS);
    }
    Ok(result)
}
pub(super) fn valid(i: &Instance) -> Result<bool> {
    let (wanted, gateway) = names(i)?;
    let dir = i.root.join("caddy");
    let file = dir.join("site.crt");
    if file.is_symlink() || !file.is_file() || !i.private("tls-site.key").is_file() {
        return Ok(false);
    }
    let ssl = |args: &[&str]| output(Command::new("openssl").current_dir(&dir).args(args));
    if ssl(&["verify", "-CAfile", CA, "site.crt"]).is_err()
        || ssl(&["x509", "-noout", "-in", "site.crt", "-checkend", "2592000"]).is_err()
    {
        return Ok(false);
    }
    let san = parse_san(&ssl(&["x509", "-noout", "-in", "site.crt", "-ext", "subjectAltName"])?);
    let current = optional(&dir.join("Caddyfile"))?;
    let template = String::from_utf8(read(&i.current()?.join("deploy/linux/proxy/Caddyfile.in"), false, 500_000)?)
        .map_err(|_| TLS)?;
    Ok(wanted.is_subset(&san) && current == config(&template, i.state["httpsPort"].as_u64().ok_or(TLS)?, gateway)?)
}
fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;")
}
impl Docker {
    fn template(&self, name: &str) -> Result<String> {
        String::from_utf8(read(&self.pack.join("deploy/linux/proxy").join(name), false, 500_000)?).map_err(|_| TLS)
    }
    pub(super) fn proxy(&self, i: &Instance, exact: bool) -> Result<()> {
        let (wanted, gateway) = names(i)?;
        let work = Work::new(&i.root)?;
        let root = &work.0;
        let caddy = i.root.join("caddy");
        if !caddy.is_dir() || caddy.is_symlink() {
            return Err(DIR);
        }
        let port = i.state["httpsPort"].as_u64().ok_or(TLS)?;
        let conf = config(&self.template("Caddyfile.in")?, port, gateway)?;
        work.ca(i, self)?;
        for p in ["tempo/tls", "tempo/www"] {
            fs::create_dir_all(root.join(p)).map_err(|_| WRITE)?
        }
        let names = work.leaf(i, wanted, exact)?;
        let ca = read(&root.join("ca.crt"), false, 65536)?;
        public(&root.join("tempo/www/tempo-ca.crt"), &ca)?;
        let addresses = names
            .iter()
            .filter(|s| *s != "DNS:tempo-serveur")
            .filter_map(|s| s.split_once(':'))
            .map(|(_, a)| {
                let addr = if port == 443 { a.to_owned() } else { format!("{a}:{port}") };
                format!(r#"<li><a href="https://{addr}/">https://{addr}/</a></li>"#)
            })
            .collect::<String>();
        let mut page = self.template("certificat.html.in")?.replace("__ADDRESSES_HTML__", &addresses);
        for (placeholder, cert, opt) in [
            ("__CA_FINGERPRINT__", "ca.crt", "-fingerprint"),
            ("__CA_NAME__", "ca.crt", "-subject"),
            ("__CA_VALID_UNTIL__", "ca.crt", "-enddate"),
            ("__LEAF_VALID_UNTIL__", "tempo/tls/site.crt", "-enddate"),
        ] {
            let field = work.ssl(&["x509", "-in", cert, "-noout", "-sha256", opt])?;
            page = page.replace(placeholder, &escape(field.split_once('=').ok_or(TLS)?.1.trim()));
        }
        if ["__CA_", "__LEAF_", "__ADDRESSES_"].iter().any(|k| page.contains(k)) {
            return Err(TLS);
        }
        public(&root.join("tempo/www/certificat.html"), page.as_bytes())?;
        public(&root.join("Caddyfile"), conf.as_bytes())?;
        let (image, pull) = caddy_image(i)?;
        let mount = |name: &str, dest: &str| format!("type=bind,src={},dst={dest},readonly", root.join(name).display());
        call(
            self.cmd().args(["run", pull, "--rm", "--network", "none", "--env-file"]).arg(i.private("env.proxy")).args(
                [
                    "--mount",
                    &mount("Caddyfile", "/etc/caddy/Caddyfile"),
                    "--mount",
                    &mount("tempo", "/data/tempo"),
                    &image,
                    "caddy",
                    "validate",
                    "--config",
                    "/etc/caddy/Caddyfile",
                    "--adapter",
                    "caddyfile",
                ],
            ),
        )?;
        let active = caddy.join("Caddyfile");
        let crt = read(&root.join("tempo/tls/site.crt"), false, 65536)?;
        let key = read(&root.join("tempo/tls/site.key"), false, 65536)?;
        let changed = optional(&active)? != conf
            || optional(&caddy.join("site.crt"))?.as_bytes() != crt
            || optional(&caddy.join("certificat.html"))? != page;
        if changed {
            public(&active, conf.as_bytes())?;
            public(&caddy.join("certificat.html"), page.as_bytes())?;
            public(&caddy.join("site.crt"), &crt)?;
            atomic(&i.private("tls-site.key"), &key, false)?;
        }
        self.exec(i, &["up", "--no-start", "--no-deps", "proxy"])?;
        self.copy(i, "proxy", &root.join("tempo"), "/data")?;
        if changed {
            self.exec(i, &["up", "-d", "--force-recreate", "--no-deps", "proxy"])?;
        } else {
            self.exec(i, &["up", "-d", "--no-deps", "proxy"])?;
        }
        self.wait(i, "proxy")
    }
    pub(super) fn tls_health(&self, i: &Instance) -> Result<()> {
        let hostname = i.field("lanHost");
        let host = i.origin().trim_start_matches("https://").to_owned();
        let ca = i.root.join("caddy").join(CA);
        let tmp = format!("/tmp/tempo-ca-{}.crt", Uuid::new_v4().simple());
        // docker cp crée un fichier appartenant à root. Dans /tmp, le compte
        // applicatif doit créer lui-même la copie publique pour pouvoir l’effacer.
        let copied = self
            .compose(i)?
            .args(["exec", "-T", "tempo-prod", "tee", &tmp])
            .stdin(regular(&ca).map_err(|_| FAILED)?)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|_| FAILED)?;
        if !copied.success() {
            return Err(FAILED);
        }
        let probe = || -> Result<()> {
            let dest = if i.disposable() { "127.0.0.1" } else { "proxy" };
            let request = |path: &str, options: &[&str]| {
                let target = format!("https://{hostname}{path}");
                let mapping = format!("{hostname}:443:{dest}:443");
                let authority = format!("Host: {host}");
                let mut args = vec![
                    "exec",
                    "-T",
                    "tempo-prod",
                    "curl",
                    "--silent",
                    "--max-time",
                    "10",
                    "--cacert",
                    &tmp,
                    "--connect-to",
                    &mapping,
                    "-H",
                    &authority,
                    "-o",
                    "/dev/null",
                    "-w",
                    "%{http_code}",
                    &target,
                ];
                args.extend_from_slice(options);
                self.exec(i, &args)
            };
            let code = request("/login", &[])?;
            if code != "200"
                && !(i.first()
                    && matches!(code.as_str(), "302" | "303" | "307" | "308")
                    && request("/premiere-installation", &[])? == "200")
            {
                return Err(FAILED);
            }
            if request("/api/internal/identity/identities", &[])? != "404"
                || request("/demo", &[])? != "404"
                || request("/login", &["-H", "cookie: tempo_runtime=staging"])? != "401"
            {
                return Err(FAILED);
            }
            let selector = |origin: &str| {
                request("/__tempo/environment/dev", &["-D", "-", "-X", "POST", "-H", &format!("origin: {origin}")])
            };
            let own = selector(&i.origin())?.to_lowercase();
            if !own.lines().any(|s| {
                s.starts_with("set-cookie: tempo_runtime=dev;") && s.contains("secure") && s.contains("httponly")
            }) || selector("https://autre-site.invalid")?.to_lowercase().contains("set-cookie: tempo_runtime=")
            {
                return Err(FAILED);
            }
            let mapping = format!("203.0.113.9:80:{dest}:80");
            let http = |path: &str, extra: &[&str]| {
                let url = format!("http://203.0.113.9/{path}");
                let mut args = vec![
                    "exec",
                    "-T",
                    "tempo-prod",
                    "curl",
                    "--silent",
                    "--max-time",
                    "10",
                    "--connect-to",
                    &mapping,
                    &url,
                ];
                args.extend_from_slice(extra);
                self.exec(i, &args)
            };
            let port = if i.state["httpsPort"] == 443 { String::new() } else { format!(":{}", i.state["httpsPort"]) };
            if http("login", &["-o", "/dev/null", "-w", "%{http_code} %{redirect_url}"])?
                != format!("308 https://203.0.113.9{port}/login")
                || http("certificat", &["-o", "/dev/null", "-w", "%{http_code}"])? != "200"
                || http("tempo-ca.crt", &[])? != optional(&ca)?.trim()
            {
                return Err(FAILED);
            }
            Ok(())
        };
        let result = probe();
        self.exec(i, &["exec", "-T", "tempo-prod", "rm", "-f", "--", &tmp])?;
        result
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn address_filter() {
        for value in ["1.2.3.400", "-bad.example", "<invalid>", "local;bad", "example..com", "x\nname", "host:80"] {
            assert!(san(value).is_err())
        }
        assert_eq!(
            parse_san("X509v3 Subject Alternative Name:\n DNS:Tempo.lan, IP Address:192.0.2.1, DNS:tempo.lan"),
            BTreeSet::from(["DNS:tempo.lan".into(), "IP:192.0.2.1".into()])
        );
    }
    #[test]
    fn first_proxy_can_fetch_only_the_pinned_image_and_airgap_never_pulls() {
        let mut i = super::super::tests::instance(false);
        let pin = i.state["release"]["caddyImage"].clone();
        assert_eq!(caddy_image(&i).unwrap(), (pin.as_str().unwrap().into(), "--pull=missing"));
        i.state["release"]["caddyImage"] = json!("caddy:latest");
        assert!(caddy_image(&i).is_err());
        i.state["release"]["caddyImage"] = pin;
        i.root = std::env::temp_dir().join(Uuid::new_v4().simple().to_string());
        directory(&i.root, true).unwrap();
        atomic(&i.root.join("offline-images"), b"v1", true).unwrap();
        assert_eq!(caddy_image(&i).unwrap(), (format!("tempo-pinned/caddy:{}", "b".repeat(64)), "--pull=never"));
        fs::remove_dir_all(&i.root).unwrap();
    }
    #[test]
    fn trust_only_explicit_relay() {
        let template = "__TEMPO_SERVERS_BLOCK__\nredir https://{host}__TEMPO_HTTPS_SUFFIX__{uri}";
        let plain = config(template, 443, None).unwrap();
        assert!(!plain.contains("proxy_protocol") && !plain.contains(":443"));
        let relay = config(template, 8443, Some(Ipv4Addr::new(192, 0, 2, 1))).unwrap();
        assert!(relay.contains("allow 192.0.2.1/32") && relay.contains("{host}:8443{uri}"));
        assert!(config("__TEMPO_TOKEN__", 443, None).is_err());
    }
}
