//! Relais de l'installation en VM. Le service n'est démarré que par une
//! invocation explicite. Les échanges de contrôle côté invité restent isolés.
use super::*;
use socket2::{SockRef, TcpKeepalive};
use std::{
    collections::{BTreeMap, BTreeSet},
    net::{IpAddr, Ipv4Addr, SocketAddr},
    time::Duration,
};
use tokio::{
    io::{self, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::{self, timeout},
};
const PROBE:&[u8]=b"PROXY TCP4 192.0.2.1 192.0.2.2 40000 80\r\nGET /__tempo/relais HTTP/1.1\r\nHost: tempo-relais\r\nConnection: close\r\n\r\n";
const NOT_FOUND: &[u8] = b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
const WAIT: Duration = Duration::from_secs(3);
const UNAVAILABLE: &str = "Relais indisponible.";
#[derive(Clone)]
struct Relay {
    target: Ipv4Addr,
    host: String,
    https: u16,
    http: u16,
    upstream_https: u16,
    upstream_http: u16,
    interval: Duration,
}
fn ipv4(raw: &str) -> Option<Ipv4Addr> {
    let s = raw.trim();
    let mut fields = s.strip_prefix("::ffff:").or_else(|| s.strip_prefix("::FFFF:")).unwrap_or(s).split('.');
    let mut addr = [0; 4];
    for item in &mut addr {
        let part = fields.next()?;
        if part.len() > 3 || !part.bytes().all(|n| n.is_ascii_digit()) {
            return None;
        }
        *item = part.parse::<u8>().ok()?;
    }
    fields.next().is_none().then(|| Ipv4Addr::from(addr))
}
fn v4(addr: IpAddr) -> Option<Ipv4Addr> {
    match addr {
        IpAddr::V4(a) => Some(a),
        IpAddr::V6(a) => a.to_ipv4_mapped(),
    }
}
impl Relay {
    fn parse(args: &[String]) -> Result<Self> {
        let mut fields = BTreeMap::new();
        for pair in args.chunks(2) {
            let [k, v] = pair else { return Err(INVALID) };
            if !matches!(
                k.as_str(),
                "--cible"
                    | "--ecoute"
                    | "--port-https"
                    | "--port-http"
                    | "--cible-https"
                    | "--cible-http"
                    | "--sonde-secondes"
            ) || fields.insert(k.as_str(), v.trim()).is_some()
                || v.trim().is_empty()
            {
                return Err(INVALID);
            }
        }
        let number = |key: &str, default: u16, min: u16, max: u16| -> Result<u16> {
            let v = fields.get(key).map(|s| s.parse::<u16>()).transpose().map_err(|_| INVALID)?.unwrap_or(default);
            if !(min..=max).contains(&v) {
                return Err(INVALID);
            }
            Ok(v)
        };
        Ok(Self {
            target: ipv4(fields.get("--cible").ok_or(INVALID)?).ok_or(INVALID)?,
            host: fields.get("--ecoute").copied().unwrap_or("0.0.0.0").to_string(),
            https: number("--port-https", 443, 0, 65535)?,
            http: number("--port-http", 80, 0, 65535)?,
            upstream_https: number("--cible-https", 443, 1, 65535)?,
            upstream_http: number("--cible-http", 80, 1, 65535)?,
            interval: Duration::from_secs(number("--sonde-secondes", 30, 1, 3600)? as u64),
        })
    }
}
const EXCLUDED: [&str; 12] =
    ["lo", "docker", "br-", "veth", "virbr", "vnet", "vboxnet", "vmnet", "cni", "flannel", "lxc", "podman"];
fn addresses(
    interfaces: impl IntoIterator<Item = (String, Ipv4Addr, Option<Ipv4Addr>)>,
    target: Option<Ipv4Addr>,
) -> Vec<Ipv4Addr> {
    let mut normal = BTreeSet::new();
    let mut secondary = BTreeSet::new();
    for (name, addr, mask) in interfaces {
        let lower = name.to_ascii_lowercase();
        if addr.is_loopback()
            || addr.is_link_local()
            || addr.is_unspecified()
            || EXCLUDED.iter().any(|p| lower.starts_with(p))
        {
            continue;
        }
        if target.zip(mask).is_some_and(|(t, m)| addr & m == t & m) {
            secondary.insert(addr);
        } else {
            normal.insert(addr);
        }
    }
    if normal.is_empty() {
        normal = secondary;
    }
    normal.into_iter().take(16).collect()
}
pub(super) fn host(target: Option<Ipv4Addr>) -> Result<Vec<Ipv4Addr>> {
    let cards = if_addrs::get_if_addrs().map_err(|_| UNAVAILABLE)?;
    Ok(addresses(
        cards.into_iter().filter_map(|c| match c.addr {
            if_addrs::IfAddr::V4(a) => Some((c.name, a.ip, Some(a.netmask))),
            _ => None,
        }),
        target,
    ))
}
fn header(client: SocketAddr, local: SocketAddr) -> Option<String> {
    if client.port() == 0 || local.port() == 0 {
        return None;
    }
    Some(format!("PROXY TCP4 {} {} {} {}\r\n", v4(client.ip())?, v4(local.ip())?, client.port(), local.port()))
}
fn probe_mode(data: &[u8]) -> Option<bool> {
    let text = String::from_utf8_lossy(data);
    let status = text.strip_prefix("HTTP/1.")?.as_bytes();
    if status.len() < 5
        || !status[0].is_ascii_digit()
        || status[1] != b' '
        || !status[2..5].iter().all(u8::is_ascii_digit)
    {
        return None;
    }
    Some(
        &status[2..5] == b"200"
            && text
                .split_once("\r\n\r\n")
                .is_some_and(|(_, body)| body.split("\r\n").any(|s| s.starts_with("tempo-relais "))),
    )
}
async fn probe<S: AsyncWrite + AsyncRead + Unpin>(mut conn: S) -> Option<bool> {
    conn.write_all(PROBE).await.ok()?;
    let mut response = Vec::new();
    conn.take(4096).read_to_end(&mut response).await.ok()?;
    probe_mode(&response)
}
fn tune(s: &TcpStream) {
    let _ = s.set_nodelay(true);
    let _ = SockRef::from(s).set_tcp_keepalive(&TcpKeepalive::new().with_time(Duration::from_secs(60)));
}
async fn detect(addr: SocketAddr) -> Option<bool> {
    timeout(WAIT, async {
        let c = TcpStream::connect(addr).await.ok()?;
        tune(&c);
        probe(c).await
    })
    .await
    .ok()
    .flatten()
}
async fn host_request<S: AsyncRead + AsyncWrite + Unpin>(
    mut stream: S,
    ips: impl FnOnce() -> Vec<Ipv4Addr>,
) -> io::Result<()> {
    let permitted = timeout(WAIT, async {
        let mut data = [0; 4096];
        let mut len = 0;
        while len < data.len() {
            let Ok(n) = stream.read(&mut data[len..]).await else { return false };
            if n == 0 {
                return false;
            }
            len += n;
            if data[..len].windows(4).any(|s| s == b"\r\n\r\n") {
                return [b"GET /__tempo/relais-hote HTTP/1.0\r\n", b"GET /__tempo/relais-hote HTTP/1.1\r\n"]
                    .iter()
                    .any(|prefix| data[..len].starts_with(*prefix));
            }
        }
        false
    })
    .await
    .unwrap_or(false);
    if permitted {
        // Les versions antérieures reconnaissent aussi l'ordre des champs.
        #[derive(serde::Serialize)]
        struct Answer {
            relais: &'static str,
            version: u8,
            adresses: Vec<Ipv4Addr>,
        }
        let data = serde_json::to_string(&Answer { relais: "tempo", version: 1, adresses: ips() })
            .map_err(io::Error::other)?;
        let reply = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{data}",
            data.len()
        );
        stream.write_all(reply.as_bytes()).await?;
    } else {
        stream.write_all(NOT_FOUND).await?;
    }
    stream.shutdown().await
}
async fn forward<A: AsyncRead + AsyncWrite + Unpin, B: AsyncRead + AsyncWrite + Unpin>(
    mut client: A,
    mut upstream: B,
    line: Option<String>,
) -> io::Result<()> {
    if let Some(h) = line {
        upstream.write_all(h.as_bytes()).await?;
    }
    io::copy_bidirectional(&mut client, &mut upstream).await?;
    Ok(())
}
async fn connect(stream: TcpStream, peer: SocketAddr, https: bool, dest: SocketAddr, proxy: bool) -> io::Result<()> {
    if v4(peer.ip()) == v4(dest.ip()) {
        if !https {
            return host_request(stream, || host(v4(dest.ip())).unwrap_or_default()).await;
        }
        return Ok(());
    }
    let connection = timeout(Duration::from_secs(10), TcpStream::connect(dest)).await??;
    tune(&stream);
    tune(&connection);
    let line = if proxy { header(peer, stream.local_addr()?) } else { None };
    forward(stream, connection, line).await
}
pub async fn relay(args: &[String], shutdown: impl Future<Output = ()>) -> Result<()> {
    let opts = Relay::parse(args)?;
    let http = TcpListener::bind((opts.host.as_str(), opts.http)).await.map_err(|_| UNAVAILABLE)?;
    let https = TcpListener::bind((opts.host.as_str(), opts.https)).await.map_err(|_| UNAVAILABLE)?;
    let a = SocketAddr::from((opts.target, opts.upstream_http));
    let b = SocketAddr::from((opts.target, opts.upstream_https));
    for (listener, addr) in [(&http, a), (&https, b)] {
        eprintln!("Relais Tempo {} → {addr}", listener.local_addr().map_err(|_| UNAVAILABLE)?);
    }
    let mut mode = detect(a).await.unwrap_or(false);
    let mut clients = tokio::task::JoinSet::new();
    let mut checks = tokio::task::JoinSet::new();
    let mut tick = time::interval(opts.interval);
    tick.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
    tick.tick().await;
    let mut last = None::<std::time::Instant>;
    tokio::pin!(shutdown);
    loop {
        let (conn, secure, to) = tokio::select! {
            _=&mut shutdown=>break,
            _=tick.tick()=>{if checks.is_empty(){checks.spawn(detect(a));}continue}
            Some(outcome)=checks.join_next(),if !checks.is_empty()=>{
                if let Ok(Some(value))=outcome&&mode!=value{mode=value;eprintln!("Transmission de l’adresse du client · {mode}");}
                continue
            }
            Some(result)=clients.join_next(),if !clients.is_empty()=>{
                if !matches!(result,Ok(Ok(())))&&last.is_none_or(|t|t.elapsed()>=Duration::from_secs(30)){
                    eprintln!("Connexion au serveur Tempo interrompue.");last=Some(std::time::Instant::now());
                }continue
            }
            s=http.accept()=>(s,false,a),
            s=https.accept()=>(s,true,b)
        };
        let (stream, peer) = conn.map_err(|_| UNAVAILABLE)?;
        clients.spawn(connect(stream, peer, secure, to, mode));
    }
    checks.shutdown().await;
    clients.shutdown().await;
    Ok(())
}

#[cfg(test)]
mod tests;
