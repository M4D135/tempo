//! Chrome communique sur deux descripteurs hérités. Toute requête est
//! interceptée avant le réseau et résolue par le routeur Axum en mémoire.
use super::*;
use axum::{body::Body, http::Request};
use base64::{Engine, engine::general_purpose::STANDARD};
use http_body_util::BodyExt;
use std::{
    io::{BufRead, BufReader, Read, Write},
    os::{
        fd::AsRawFd,
        unix::{fs::DirBuilderExt, net::UnixStream, process::CommandExt},
    },
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};
use tower::ServiceExt;
const ROOT: &str = "https://tempo.invalid";
const LIMIT: u64 = 32 << 20;
struct Profile(PathBuf);
impl Drop for Profile {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
pub(super) struct Browser {
    child: Child,
    _profile: Profile,
    input: BufReader<UnixStream>,
    output: UnixStream,
    id: u64,
    session: String,
    loaded: bool,
    status: u16,
    app: Router,
    cookie: String,
    override_request: Option<(String, String)>,
    dropped_punch: Option<String>,
}
impl Drop for Browser {
    fn drop(&mut self) {
        let _ = self.send("Browser.close", json!({}), false);
        for _ in 0..50 {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
fn executable() -> PathBuf {
    std::env::var_os("TEMPO_CHROME").map(PathBuf::from).unwrap_or_else(|| {
        if cfg!(target_os = "macos") {
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".into()
        } else {
            "chromium".into()
        }
    })
}
fn failure() -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "capture_browser", "Chrome n’a pas pu restituer la page demandée.")
}
impl Browser {
    pub(super) fn launch(app: Router, cookie: String) -> Result<Self> {
        let root = std::env::temp_dir().join(format!("tempo-browser-{}", Uuid::new_v4().simple()));
        fs::DirBuilder::new().mode(0o700).create(&root).map_err(|_| failure())?;
        let profile = Profile(root.clone());
        let (output, r) = UnixStream::pair().map_err(|_| failure())?;
        let (input, w) = UnixStream::pair().map_err(|_| failure())?;
        output.set_write_timeout(Some(Duration::from_secs(10))).map_err(|_| failure())?;
        input.set_read_timeout(Some(Duration::from_secs(25))).map_err(|_| failure())?;
        let rd = rustix::io::fcntl_dupfd_cloexec(&r, 5).map_err(|_| failure())?;
        drop(r);
        let wr = rustix::io::fcntl_dupfd_cloexec(&w, 5).map_err(|_| failure())?;
        drop(w);
        let (reader, writer) = (rd.as_raw_fd(), wr.as_raw_fd());
        let mut cmd = Command::new(executable());
        cmd.env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env("HOME", &root)
            .env("LANG", "fr_FR.UTF-8")
            .arg(format!("--user-data-dir={}", root.display()))
            .args([
                "--headless",
                "--remote-debugging-pipe",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-background-networking",
                "--disable-sync",
                "--disable-component-update",
                "--disable-default-apps",
                "--disable-extensions",
                "--disable-breakpad",
                "--disable-crash-reporter",
                "--disable-domain-reliability",
                "--disable-client-side-phishing-detection",
                "--disable-features=MediaRouter,OptimizationHints,Translate",
                "--host-resolver-rules=MAP * ~NOTFOUND",
                "--no-proxy-server",
                "--use-mock-keychain",
                "--password-store=basic",
                "about:blank",
                "--lang=fr-FR",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        // SAFETY: seuls des appels POSIX async-signal-safe après fork.
        // Les deux sources >= 5 restent ouvertes dans le parent jusqu'au spawn.
        unsafe {
            cmd.pre_exec(move || {
                if libc::dup2(reader, 3) < 0 || libc::dup2(writer, 4) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let child = cmd.spawn().map_err(|_| failure())?;
        drop((rd, wr));
        let mut browser = Self {
            child,
            _profile: profile,
            input: BufReader::new(input),
            output,
            id: 0,
            session: String::new(),
            loaded: false,
            status: 0,
            app,
            cookie,
            override_request: None,
            dropped_punch: None,
        };
        let tab = browser.call("Target.createTarget", json!({"url":"about:blank"}))?;
        let attached = browser.call("Target.attachToTarget", json!({"targetId":tab["targetId"],"flatten":true}))?;
        browser.session = attached["sessionId"].as_str().ok_or_else(failure)?.to_owned();
        browser.call("Fetch.enable", json!({"patterns":[{"urlPattern":"*","requestStage":"Request"}]}))?;
        browser.call("Page.enable", json!({}))?;
        browser.call("Emulation.setScriptExecutionDisabled", json!({"value":true}))?;
        Ok(browser)
    }
    fn send(&mut self, method: &str, params: Value, session: bool) -> Result<u64> {
        self.id += 1;
        let mut msg = json!({"id":self.id,"method":method,"params":params});
        if session && !self.session.is_empty() {
            msg["sessionId"] = json!(self.session)
        }
        let mut bytes = serde_json::to_vec(&msg).map_err(|_| failure())?;
        bytes.push(0);
        self.output.write_all(&bytes).map_err(|_| failure())?;
        Ok(self.id)
    }
    fn receive(&mut self) -> Result<Value> {
        let mut bytes = Vec::new();
        (&mut self.input).take(LIMIT).read_until(0, &mut bytes).map_err(|_| failure())?;
        if bytes.pop() != Some(0) {
            return Err(failure());
        }
        let message: Value = serde_json::from_slice(&bytes).map_err(|_| failure())?;
        if message["sessionId"].as_str() == Some(&self.session) {
            match message["method"].as_str() {
                Some("Page.loadEventFired") => self.loaded = true,
                Some("Fetch.requestPaused") => self.fulfill(&message["params"])?,
                _ => (),
            }
        }
        Ok(message)
    }
    pub(super) fn call(&mut self, method: &str, params: Value) -> Result<Value> {
        let id = self.send(method, params, true)?;
        let started = Instant::now();
        while started.elapsed() < Duration::from_secs(30) {
            let mut answer = self.receive()?;
            if answer["id"] == id {
                if !answer["result"].is_object() {
                    return Err(failure());
                }
                return Ok(answer["result"].take());
            }
        }
        Err(failure())
    }
    fn fulfill(&mut self, p: &Value) -> Result<()> {
        let req = &p["request"];
        let url = req["url"].as_str().unwrap_or_default();
        let Some(path) = url.strip_prefix(ROOT).filter(|s| s.starts_with('/') && !s.starts_with("//")) else {
            self.send("Fetch.failRequest", json!({"requestId":p["requestId"],"errorReason":"BlockedByClient"}), true)?;
            return Ok(());
        };
        let mut request =
            Request::builder().uri(path).header(header::HOST, "tempo.invalid").header(header::COOKIE, &self.cookie);
        let post = self.override_request.take_if(|(route, _)| route == path).map(|(_, body)| body);
        let post = match req["method"].as_str() {
            Some("POST")
                if matches!(path, "/api/v1/me/search" | "/api/v1/leave-assistance" | "/pointage")
                    || path == "/profil/navigation"
                        && matches!(
                            req["postData"].as_str(),
                            Some("action=fold&sidebar=collapsed" | "action=fold&sidebar=expanded")
                        )
                    || path == "/planning-equipe"
                        && req["postData"].as_str().is_some_and(|s| {
                            s.split('&').any(|p| matches!(p, "action=copy" | "action=edit" | "action=replace"))
                        })
                    || path == "/poser"
                        && req["postData"].as_str().is_some_and(|s| s.split('&').any(|p| p == "command=save")) =>
            {
                Some(req["postData"].as_str().ok_or_else(failure)?.to_string())
            }
            Some("GET") => post,
            _ => {
                return Err(failure());
            }
        };
        let punch = if path == "/pointage" && post.is_some() {
            request = request.header(header::ACCEPT, "application/json");
            post.clone()
        } else {
            None
        };
        let body = if let Some(form) = post {
            request = request
                .method(Method::POST)
                .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
                .header(header::ORIGIN, ROOT);
            Body::from(form)
        } else {
            Body::empty()
        };
        let request = request.body(body).map_err(|_| failure())?;
        let app = self.app.clone();
        let (parts, bytes) = tokio::runtime::Handle::current().block_on(async move {
            let reply = app.oneshot(request).await.map_err(|_| failure())?;
            let (parts, body) = reply.into_parts();
            let bytes = body.collect().await.map_err(|_| failure())?.to_bytes();
            Ok::<_, Problem>((parts, bytes))
        })?;
        if let Some(data) = punch {
            let reply = serde_json::from_slice::<Value>(&bytes).map_err(|_| failure())?;
            if !parts.status.is_success() || reply["replayed"] != self.dropped_punch.is_some() {
                return Err(failure());
            }
            if let Some(previous) = &self.dropped_punch {
                if previous != &data {
                    return Err(failure());
                }
            } else {
                self.dropped_punch = Some(data);
                self.send(
                    "Fetch.failRequest",
                    json!({"requestId":p["requestId"],"errorReason":"ConnectionReset"}),
                    true,
                )?;
                return Ok(());
            }
        }
        if p["resourceType"] == "Document" {
            self.status = parts.status.as_u16();
        }
        let headers = parts
            .headers
            .iter()
            .filter_map(|(name, v)| {
                if matches!(*name, header::SET_COOKIE | header::CONTENT_LENGTH | header::TRANSFER_ENCODING) {
                    return None;
                }
                Some(json!({"name":name.as_str(),"value":v.to_str().ok()?}))
            })
            .collect::<Vec<_>>();
        self.send(
            "Fetch.fulfillRequest",
            json!({"requestId":p["requestId"],"responseCode":parts.status.as_u16(),
            "responseHeaders":headers,"body":STANDARD.encode(bytes)}),
            true,
        )?;
        Ok(())
    }
    pub(super) fn viewport(&mut self, width: u32, height: u32, dark: bool) -> Result<()> {
        self.call(
            "Emulation.setDeviceMetricsOverride",
            json!({"width":width,"height":height,"deviceScaleFactor":1,"mobile":width<650}),
        )?;
        self.call(
            "Emulation.setEmulatedMedia",
            json!({"features":[{"name":"prefers-color-scheme","value":if dark{"dark"}else{"light"}},
            {"name":"prefers-reduced-motion","value":"reduce"}]}),
        )?;
        Ok(())
    }
    pub(super) fn open(&mut self, path: &str, form: Option<String>) -> Result<()> {
        if !path.starts_with('/') || path.starts_with("//") {
            return Err(failure());
        }
        self.override_request = form.map(|f| (path.to_owned(), f));
        self.loaded = false;
        self.status = 0;
        self.call("Page.navigate", json!({"url":format!("{ROOT}{path}")}))?;
        self.wait_loaded()
    }
    pub(super) fn follow(&mut self, selector: &str) -> Result<()> {
        self.loaded = false;
        self.status = 0;
        self.click(selector)?;
        self.wait_loaded()
    }
    fn wait_loaded(&mut self) -> Result<()> {
        let start = Instant::now();
        while !self.loaded && start.elapsed() < Duration::from_secs(35) {
            self.receive()?;
        }
        if !self.loaded || self.status != 200 || self.override_request.is_some() {
            return Err(failure());
        }
        Ok(())
    }
    pub(super) fn live(&mut self) -> Result<()> {
        self.call("Emulation.setScriptExecutionDisabled", json!({"value":false}))?;
        Ok(())
    }
    pub(super) fn wait_for(&mut self, selector: &str) -> Result<u64> {
        let start = Instant::now();
        loop {
            let doc = self.call("DOM.getDocument", json!({"depth":0}))?;
            let result = self.call("DOM.querySelector", json!({"nodeId":doc["root"]["nodeId"],"selector":selector}))?;
            if let Some(id) = result["nodeId"].as_u64().filter(|n| *n > 0) {
                return Ok(id);
            }
            if start.elapsed() > Duration::from_secs(5) {
                eprintln!("Contrôle navigateur incomplet · {selector}");
                return Err(Problem::rule(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "capture_wait",
                    "Élément interactif absent.",
                ));
            }
            std::thread::sleep(Duration::from_millis(25));
        }
    }
    fn box_model(&mut self, selector: &str) -> Result<Value> {
        let id = self.wait_for(selector)?;
        self.call("DOM.getBoxModel", json!({"nodeId":id}))
    }
    pub(super) fn element_size(&mut self, selector: &str) -> Result<(u64, u64)> {
        let geometry = self.box_model(selector)?;
        let size = |key: &str| geometry["model"][key].as_u64().filter(|n| *n > 0).ok_or_else(failure);
        Ok((size("width")?, size("height")?))
    }
    pub(super) fn vertical_span(&mut self, selector: &str) -> Result<(f64, f64)> {
        let geometry = self.box_model(selector)?;
        let border = &geometry["model"]["border"];
        let top = border[1].as_f64().ok_or_else(failure)?;
        let bottom = border[5].as_f64().filter(|y| *y > top).ok_or_else(failure)?;
        Ok((top, bottom))
    }
    pub(super) fn click(&mut self, selector: &str) -> Result<()> {
        let id = self.wait_for(selector)?;
        self.call("DOM.scrollIntoViewIfNeeded", json!({"nodeId":id}))?;
        let geometry = self.call("DOM.getBoxModel", json!({"nodeId":id}))?;
        let box_ = geometry["model"]["border"].as_array().filter(|a| a.len() == 8).ok_or_else(failure)?;
        let center = |index: usize| -> Result<f64> {
            Ok((box_[index].as_f64().ok_or_else(failure)? + box_[index + 4].as_f64().ok_or_else(failure)?) / 2.)
        };
        let (x, y) = (center(0)?, center(1)?);
        for kind in ["mousePressed", "mouseReleased"] {
            self.call("Input.dispatchMouseEvent", json!({"type":kind,"x":x,"y":y,"button":"left","clickCount":1}))?;
        }
        Ok(())
    }
    pub(super) fn frame(&mut self, selector: &str, position: Option<i64>) -> Result<()> {
        if selector.contains("[data-tempo=ready]") {
            self.wait_for(selector)?;
        }
        let doc = self.call("DOM.getDocument", json!({"depth":0}))?;
        let selected = self.call("DOM.querySelector", json!({"nodeId":doc["root"]["nodeId"],"selector":selector}))?;
        let id = selected["nodeId"].as_u64().filter(|n| *n > 0).ok_or_else(|| {
            Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "capture_content", "Contenu de la page incomplet.")
        })?;
        let metrics = self.call("Page.getLayoutMetrics", json!({}))?;
        let width = metrics["cssLayoutViewport"]["clientWidth"].as_f64().ok_or_else(failure)?;
        if metrics["cssContentSize"]["width"].as_f64().ok_or_else(failure)? > width + 1. {
            return Err(Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "capture_width", "Contenu trop large."));
        }
        let block = self.call("DOM.getBoxModel", json!({"nodeId":id}))?;
        if block["model"]["width"].as_i64().unwrap_or_default() <= 0 {
            return Err(failure());
        }
        if let Some(position) = position {
            let top = block["model"]["border"][1].as_f64().ok_or_else(failure)?;
            let scroll = (top - position as f64).max(0.);
            if scroll > 1. {
                let target = scroll.min(
                    (metrics["cssContentSize"]["height"].as_f64().ok_or_else(failure)?
                        - metrics["cssLayoutViewport"]["clientHeight"].as_f64().ok_or_else(failure)?)
                    .max(0.),
                );
                self.call(
                    "Input.dispatchMouseEvent",
                    json!({"type":"mouseWheel","x":width-30.,"y":12,"deltaX":0,"deltaY":scroll}),
                )?;
                let start = Instant::now();
                loop {
                    let layout = self.call("Page.getLayoutMetrics", json!({}))?;
                    if layout["cssLayoutViewport"]["pageY"].as_f64().ok_or_else(failure)? + 1. >= target {
                        break;
                    }
                    if start.elapsed() > Duration::from_secs(3) {
                        return Err(failure());
                    }
                    std::thread::sleep(Duration::from_millis(16));
                }
            }
        }
        Ok(())
    }
    pub(super) fn shot(&mut self, png: bool, quality: u8) -> Result<Vec<u8>> {
        let options = if png { json!({"format":"png"}) } else { json!({"format":"jpeg","quality":quality}) };
        let data = self.call("Page.captureScreenshot", options)?;
        STANDARD.decode(data["data"].as_str().ok_or_else(failure)?).map_err(|_| failure())
    }
}
