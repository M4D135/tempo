use super::*;
fn options(s: &str) -> Result<Relay> {
    Relay::parse(&s.split_whitespace().map(str::to_string).collect::<Vec<_>>())
}
#[test]
fn arguments_and_ip() {
    for s in [
        "",
        "un",
        "--cible localhost",
        "--cible ::1",
        "--cible 10.1.1.1 --port-http",
        "--cible 10.1.1.1 --cible-http 0",
        "--cible 10.1.1.1 --port-http 65536",
        "--cible 10.1.1.1 --port-https -2",
        "--cible 10.1.1.1 --sonde-secondes 3601",
        "--cible 10.1.1.1 --other a",
    ] {
        assert!(options(s).is_err());
    }
    for s in ["1.2.3.4.", ".1.2.3", "0000.1.2.3", "256.1.1.1", "1.2.3", "1.+2.3.4"] {
        assert_eq!(ipv4(s), None)
    }
    let o = options("--cible ::FFFF:001.002.003.004").unwrap();
    assert_eq!(o.target, Ipv4Addr::new(1, 2, 3, 4));
    assert_eq!(o.host, "0.0.0.0");
    assert_eq!((o.http, o.https, o.upstream_http, o.upstream_https, o.interval.as_secs()), (80, 443, 80, 443, 30));
    let o=options("--cible 10.0.0.3 --ecoute 127.0.0.1 --port-http 0 --port-https 444 --cible-http 8080 --cible-https 8443 --sonde-secondes 1").unwrap();
    assert_eq!(o.host, "127.0.0.1");
    assert_eq!((o.http, o.https, o.upstream_http, o.upstream_https, o.interval.as_secs()), (0, 444, 8080, 8443, 1));
}
#[test]
fn ip_and_port_validation() {
    let local = "5.6.7.8:5678".parse().unwrap();
    assert_eq!(
        header("[::ffff:1.2.3.4]:1234".parse().unwrap(), local).unwrap(),
        "PROXY TCP4 1.2.3.4 5.6.7.8 1234 5678\r\n"
    );
    for bad in ["[::1]:789", "1.2.3.4:0"] {
        assert!(header(bad.parse().unwrap(), local).is_none());
        assert!(header(local, bad.parse().unwrap()).is_none());
    }
}
#[test]
fn subnet_fallback_and_sorting() {
    let mask = ipv4("255.255.255.0");
    let t = ipv4("192.0.2.1");
    let a = Ipv4Addr::new(192, 0, 2, 3);
    let b = Ipv4Addr::new(10, 0, 0, 9);
    let c = Ipv4Addr::new(10, 0, 0, 10);
    let mut cards = vec![("en1".into(), a, mask)];
    assert_eq!(addresses(cards.clone(), t), [a]);
    cards.extend([("en2".into(), c, mask), ("tun".into(), b, None), ("en3".into(), b, mask)]);
    assert_eq!(addresses(cards.clone(), t), [b, c]);
    assert_eq!(addresses(cards.clone(), None), [b, c, a]);
    assert_eq!(addresses(cards.clone(), ipv4("203.0.113.1")), [b, c, a]);
    cards[0].2 = None;
    assert_eq!(addresses(cards, t), [b, c, a]);
    assert!(addresses(EXCLUDED.map(|s| (format!("{s}10"), b, mask)), None).is_empty());
    assert!(
        addresses(["127.0.0.1", "169.254.1.1", "0.0.0.0"].map(|s| ("en".to_string(), ipv4(s).unwrap(), mask)), None)
            .is_empty()
    );
    assert_eq!(addresses((1..100).map(|i| ("en".to_string(), Ipv4Addr::new(10, 0, 0, i), mask)), None).len(), 16);
}
#[tokio::test]
async fn negotiated_protocol() {
    for (response, expected) in [
        ("HTTP/1.1 200 OK\r\n\r\ntempo-relais ok\r\n", Some(true)),
        ("HTTP/1.1 400 Bad\r\n\r\ntempo-relais ok\r\n", Some(false)),
        ("HTTP/1.0 200 OK\r\ntempo-relais 1\r\n\r\nhtml", Some(false)),
        ("HTTP/1.1 20", None),
        ("", None),
    ] {
        let (conn, mut target) = io::duplex(16);
        let (mode, ()) = tokio::join!(probe(conn), async move {
            let mut actual = vec![0; PROBE.len()];
            target.read_exact(&mut actual).await.unwrap();
            assert_eq!(actual,b"PROXY TCP4 192.0.2.1 192.0.2.2 40000 80\r\nGET /__tempo/relais HTTP/1.1\r\nHost: tempo-relais\r\nConnection: close\r\n\r\n");
            target.write_all(response.as_bytes()).await.unwrap();
        });
        assert_eq!(mode, expected);
    }
}
#[tokio::test]
async fn guest_request() {
    for path in ["GET /__tempo/relais-hote", "GET /other", "POST /__tempo/relais-hote"] {
        let (mut client, conn) = io::duplex(16);
        let (reply, result) = tokio::join!(
            async move {
                client.write_all(format!("{path} HTTP/1.1\r\nHost: host\r\n\r\n").as_bytes()).await.unwrap();
                let mut response = String::new();
                client.read_to_string(&mut response).await.unwrap();
                response
            },
            host_request(conn, || {
                assert_eq!(path, "GET /__tempo/relais-hote");
                vec![Ipv4Addr::new(192, 0, 2, 4)]
            })
        );
        result.unwrap();
        if path == "GET /__tempo/relais-hote" {
            assert!(reply.starts_with("HTTP/1.1 200"));
            let body = reply.split_once("\r\n\r\n").unwrap().1;
            assert_eq!(body, r#"{"relais":"tempo","version":1,"adresses":["192.0.2.4"]}"#);
            assert_eq!(
                serde_json::from_str::<Value>(body).unwrap(),
                json!({"relais":"tempo","version":1,"adresses":["192.0.2.4"]})
            );
        } else {
            assert_eq!(reply.as_bytes(), NOT_FOUND);
        }
    }
}
#[tokio::test]
async fn bidirectional_including_half_close() {
    for proxy in [true, false] {
        let line = "PROXY TCP4 1.2.3.4 5.6.7.8 1000 443\r\n";
        let (mut source, conn) = io::duplex(16);
        let (upstream, mut dest) = io::duplex(16);
        let (result, (), ()) = tokio::join!(
            forward(conn, upstream, proxy.then(|| line.to_owned())),
            async move {
                source.write_all(&[0, 255, 1, 2]).await.unwrap();
                source.shutdown().await.unwrap();
                let mut response = Vec::new();
                source.read_to_end(&mut response).await.unwrap();
                assert_eq!(response, [3, 0, 4]);
            },
            async move {
                let mut data = Vec::new();
                dest.read_to_end(&mut data).await.unwrap();
                let prefix = if proxy { line.as_bytes() } else { &[] };
                assert_eq!(data, [prefix, &[0, 255, 1, 2]].concat());
                dest.write_all(&[3, 0, 4]).await.unwrap();
            }
        );
        result.unwrap();
    }
}
