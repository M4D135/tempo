use super::*;
use docker::output;
use proxy::{optional, public, san};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::process::Command;
use std::time::Duration;

fn addresses(s: &str) -> Result<Vec<String>> {
    let mut list = vec![];
    for raw in s.lines() {
        let text = raw.split('#').next().unwrap_or_default().trim().to_ascii_lowercase();
        if !text.is_empty() && !list.contains(&text) {
            san(&text)?;
            list.push(text)
        }
    }
    Ok(list)
}
fn parse_response(s: &str) -> Option<Vec<Ipv4Addr>> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Answer {
        relais: String,
        version: u8,
        adresses: Vec<Ipv4Addr>,
    }
    let (headers, body) = s.split_once("\r\n\r\n")?;
    if !headers.starts_with("HTTP/1.1 200 ") && !headers.starts_with("HTTP/1.0 200 ") {
        return None;
    }
    let r: Answer = serde_json::from_str(body).ok()?;
    (r.relais == "tempo" && r.version == 1 && r.adresses.len() <= 16).then_some(r.adresses)
}
fn virtual_card(prefix: &str) -> bool {
    matches!(
        prefix,
        "52:54:00" | "08:00:27" | "00:50:56" | "00:0c:29" | "00:05:69" | "00:15:5d" | "00:16:3e" | "00:1c:42"
    )
}
pub(super) fn gateway(force: bool) -> Option<Ipv4Addr> {
    let route = output(Command::new("ip").args(["-4", "route", "show", "default"])).ok()?;
    let ip = route.split_whitespace().skip_while(|s| *s != "via").nth(1)?.parse::<Ipv4Addr>().ok()?;
    let mac = || {
        let text = output(Command::new("ip").args(["neigh", "show", &ip.to_string()])).ok()?;
        let addr = text.split_whitespace().skip_while(|s| *s != "lladdr").nth(1)?.to_lowercase();
        Some(addr)
    };
    let mut addr = mac();
    if addr.is_none() && force && output(Command::new("systemd-detect-virt").args(["--vm", "--quiet"])).is_ok() {
        let _ = TcpStream::connect_timeout(&SocketAddr::from((ip, 80)), Duration::from_secs(1));
        addr = mac();
    }
    virtual_card(addr?.get(..8)?).then_some(ip)
}
fn get<'a>(content: &'a str, name: &str) -> &'a str {
    content.lines().filter_map(|s| s.split_once('=')).find(|(k, _)| *k == name).map_or("", |(_, v)| v)
}
fn relay_reply(ip: Ipv4Addr) -> Option<Vec<Ipv4Addr>> {
    let t = Duration::from_secs(3);
    let mut stream = TcpStream::connect_timeout(&SocketAddr::from((ip, 80)), t).ok()?;
    stream.set_write_timeout(Some(t)).ok()?;
    stream.write_all(b"GET /__tempo/relais-hote HTTP/1.0\r\nHost: tempo-relais\r\nConnection: close\r\n\r\n").ok()?;
    let until = std::time::Instant::now() + t;
    let mut data = [0; 4096];
    let mut len = 0;
    while len < data.len() {
        stream.set_read_timeout(Some(until.checked_duration_since(std::time::Instant::now())?)).ok()?;
        let n = stream.read(&mut data[len..]).ok()?;
        if n == 0 {
            break;
        }
        len += n;
    }
    parse_response(std::str::from_utf8(&data[..len]).ok()?)
}
pub(super) fn discover(i: &Instance, force: bool) -> Result<()> {
    if i.disposable() {
        return Ok(());
    }
    let Some(ip) = gateway(force) else { return Ok(()) };
    let file = i.root.join("caddy/relais.conf");
    let known = optional(&file)?;
    let now = chrono::Utc::now().timestamp();
    let same = get(&known, "passerelle") == ip.to_string();
    if !force && !same && now.saturating_sub(get(&known, "essai").parse().unwrap_or(0)) < 900 {
        return Ok(());
    }
    if let Some(found) = relay_reply(ip) {
        let s = found.into_iter().map(|ip| ip.to_string()).collect::<Vec<_>>().join(",");
        if !same || get(&known, "adresses") != s {
            public(&file, format!("passerelle={ip}\nadresses={s}\nvu={now}\n").as_bytes())?
        }
    } else if !same {
        public(&file, format!("essai={now}\n").as_bytes())?
    }
    Ok(())
}
fn reachable(host: &str, relay: &[String], local: &[String], declared: &[String]) -> Vec<String> {
    let mut list = vec![];
    let main = (host.parse::<Ipv4Addr>().is_err() || local.iter().any(|a| a == host)).then(|| host.to_owned());
    for name in relay.iter().chain(main.iter()).chain(local.iter()).chain(declared.iter()) {
        if !list.contains(name) {
            list.push(name.clone())
        }
    }
    if list.is_empty() {
        list.push(host.into())
    }
    list
}
pub(super) fn run(i: &Instance, d: &Docker, opts: &Options) -> Result<String> {
    let path = i.root.join("caddy/adresses.conf");
    let mut names = addresses(&optional(&path)?)?;
    let changed = opts.has("ajouter") || opts.has("retirer");
    if opts.has("ajouter") && opts.has("retirer") {
        return Err(INVALID);
    }
    for operation in ["ajouter", "retirer"] {
        if opts.has(operation) {
            let name = opts.require(operation)?.to_ascii_lowercase();
            san(&name)?;
            if operation == "ajouter" {
                if !names.contains(&name) {
                    names.push(name)
                }
            } else {
                names.retain(|v| v != &name);
            }
        }
    }
    if changed || opts.has("appliquer") || opts.has("surveiller") {
        if changed {
            public(&path, format!("{}\n", names.join("\n")).as_bytes())?;
        }
        discover(i, !opts.has("surveiller"))?;
        d.proxy(i, opts.has("retirer"))?;
        d.tls_health(i)?;
    }
    let raw = optional(&i.root.join("caddy/relais.conf"))?;
    let relay = get(&raw, "adresses")
        .split(',')
        .filter_map(|s| s.parse::<Ipv4Addr>().ok())
        .map(|a| a.to_string())
        .collect::<Vec<_>>();
    let local = relay::host(None)?.into_iter().map(|ip| ip.to_string()).collect::<Vec<_>>();
    let list = reachable(i.field("lanHost"), &relay, &local, &names);
    let port = if i.state["httpsPort"] == 443 { String::new() } else { format!(":{}", i.state["httpsPort"]) };
    let urls = list.iter().map(|h| format!("https://{h}{port}")).collect::<Vec<_>>();
    Ok(format!("{}\n", json!({"origin":urls[0],"urls":urls,"declared":names})))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn declarations_priority_and_route_changes() {
        assert_eq!(addresses(" # note\nTEMPO.lan # ici\ntempo.lan\n 192.0.2.1").unwrap(), ["tempo.lan", "192.0.2.1"]);
        assert!(addresses("../../name").is_err());
        let local = ["192.0.2.4".into()];
        assert_eq!(reachable("192.0.2.3", &[], &local, &[]), local);
        assert_eq!(reachable("tempo.lan", &[], &local, &local), ["tempo.lan", "192.0.2.4"]);
        assert_eq!(reachable("tempo.lan", &local, &local, &[]), ["192.0.2.4", "tempo.lan"]);
        assert_eq!(reachable("192.0.2.3", &[], &[], &[]), ["192.0.2.3"]);
    }
    #[test]
    fn relay_protocol() {
        let good = "HTTP/1.0 200 OK\r\n\r\n{\"relais\":\"tempo\",\"version\":1,\"adresses\":[\"192.0.2.4\"]}";
        assert_eq!(parse_response(good).unwrap(), [Ipv4Addr::new(192, 0, 2, 4)]);
        for bad in [
            good.replace("200", "404"),
            good.replace("tempo", "x"),
            good.replace("192.", "256."),
            good.replace(":1,", ":2,"),
        ] {
            assert!(parse_response(&bad).is_none())
        }
        assert!(virtual_card("00:50:56") && !virtual_card("01:02:03"));
    }
}
