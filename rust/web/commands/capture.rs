//! Captures sur un jeu synthétique dans une base éphémère. Le navigateur
//! ne reçoit ni identifiant de session ni accès à la base de référence.
use super::*;
use axum::{body::Body, http::Request};
use chrono::{Datelike, Days};
use std::{
    fs,
    path::{Path, PathBuf},
};
use tower::ServiceExt;
mod browser;
mod horizon;
use browser::Browser;

struct Demo {
    route: Router,
    cookie: String,
    preview: String,
    date: chrono::NaiveDate,
    team: Option<String>,
}
pub(super) async fn run(c: &Config, name: &str, args: &[String]) -> Result<Value> {
    if c.environment != "dev" {
        return Err(invalid());
    }
    let opts = Options::parse(args, &["--out"], &["--mobile"])?;
    let dir = PathBuf::from(opts.get("--out").unwrap_or("public/screenshots"));
    let mobile = opts.has("--mobile");
    let temp = e2e::Temporary::new().await?;
    let result = async {
        let conf = temp.config()?;
        let pool = conf.pool.clone();
        let outcome = async {
            crate::migrations::apply(&pool).await.map_err(|_| invalid())?;
            let demo = Demo::prepare(conf, name).await?;
            let punches = || sqlx::query_scalar::<_, i64>(r#"SELECT count(*) FROM "AttendancePunch""#).fetch_one(&pool);
            let initial = punches().await?;
            let which = name.to_owned();
            let result = tokio::task::spawn_blocking(move || demo.render(&which, &dir, mobile))
                .await
                .map_err(|_| Problem::internal())??;
            if name == "capture-team-screens" && mobile && punches().await? != initial + 1 {
                return Err(Problem::internal());
            }
            Ok(result)
        }
        .await;
        pool.close().await;
        outcome
    }
    .await;
    temp.finish().await?;
    result
}
impl Demo {
    async fn prepare(mut c: Config, name: &str) -> Result<Self> {
        let today = Utc::now().with_timezone(&chrono_tz::Europe::Paris).date_naive();
        let pw = Uuid::new_v4().simple().to_string();
        let proof = identity::hash(pw.clone()).await?;
        let mut tx = c.pool.begin().await?;
        let date = today + Days::new(8 - u64::from(today.weekday().number_from_monday()));
        let team = if name == "capture-team-screens" {
            Some(horizon::prepare(&mut tx, &proof, date).await?)
        } else {
            seed::initialize(&mut tx, &proof, today).await?;
            None
        };
        let email = match name {
            "capture-team-screens" => horizon::EMAIL,
            "capture-docs" => "manager@tempo.local",
            "capture-screens" => "collaborateur@tempo.local",
            _ => return Err(invalid()),
        };
        let cp = if team.is_none() {
            sqlx::query_scalar::<_,String>(r#"SELECT l.id FROM "LeaveType" l JOIN "Organization" o ON o.id=l."organizationId" WHERE o.slug='novatech' AND l.code='CP'"#)
            .fetch_one(&mut *tx).await?
        } else {
            String::new()
        };
        tx.commit().await?;
        c.public_landing = true;
        let app = router(c);
        let form = url::form_urlencoded::Serializer::new(String::new())
            .extend_pairs([("email", email), ("password", &pw)])
            .finish();
        let request = Request::post("/login")
            .header(header::HOST, "tempo.invalid")
            .header(header::ORIGIN, "https://tempo.invalid")
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(Body::from(form))
            .map_err(|_| invalid())?;
        let response = app.clone().oneshot(request).await.map_err(|_| invalid())?;
        let cookie = response
            .headers()
            .get(header::SET_COOKIE)
            .and_then(|h| h.to_str().ok())
            .and_then(|s| s.split_once(';'))
            .map(|p| p.0.to_owned())
            .ok_or_else(invalid)?;
        let preview = format!(
            "command=preview&startPart=FULL&endPart=FULL&startDate={date}&endDate={}&leaveTypeId={cp}",
            date + Days::new(3)
        );
        Ok(Self { route: app, cookie, preview, date, team })
    }
    fn render(self, name: &str, dir: &Path, mobile: bool) -> Result<Value> {
        fs::create_dir_all(dir).map_err(|_| invalid())?;
        let mut chrome = Browser::launch(self.route, self.cookie)?;
        let mut files = vec![];
        let month = self.date.format("%Y-%m").to_string();
        let q = format!("/calendrier?mois={month}&vue=planning&equipe=toutes");
        let mut record = |b: &mut Browser,
                          file: String,
                          path: &str,
                          form: Option<String>,
                          selector: &str,
                          quality: u8|
         -> Result<()> {
            if !path.is_empty() {
                b.open(path, form)?;
            }
            let position = match selector {
                "#clock" => Some(65),
                "section.simulation" => Some(330),
                "table.cal" => Some(185),
                "[aria-label='Planning publié'] table" => Some(155),
                "form.features section[data-group=Planning]" => Some(230),
                _ => None,
            };
            b.frame(selector, position)?;
            let data = b.shot(file.ends_with(".png"), quality)?;
            let target = dir.join(&file);
            if target.is_symlink() || target.exists() && !target.is_file() {
                return Err(invalid());
            }
            let tmp = dir.join(format!(".capture-{}.tmp", Uuid::new_v4().simple()));
            let outcome = (|| {
                use std::io::Write;
                let mut out = fs::File::create_new(&tmp)?;
                out.write_all(&data)?;
                out.sync_all()?;
                fs::rename(&tmp, target)
            })();
            if outcome.is_err() {
                let _ = fs::remove_file(tmp);
                return Err(invalid());
            }
            files.push(file);
            Ok(())
        };
        if let Some(team) = self.team {
            let start = self.date;
            let end = start + Days::new(13);
            for theme in ["light", "dark"] {
                chrome.viewport(1440, 900, theme == "dark")?;
                for (file, path, selector) in [
                    (
                        "team-planning",
                        format!("/planning-equipe?equipe={team}&debut={start}&fin={end}"),
                        "[aria-label='Planning publié'] table",
                    ),
                    ("attendance", format!("/pointage?teamId={team}"), "[aria-label='Ma badgeuse'] strong.present"),
                    (
                        "team-setup",
                        format!("/admin/equipes/{team}/configuration?step=tools&date={start}&groupe=Planning"),
                        "form.features section[data-group=Planning]",
                    ),
                ] {
                    record(&mut chrome, format!("{file}-{theme}.jpg"), &path, None, selector, 85)?;
                }
            }
            if mobile {
                chrome.live()?;
                chrome.viewport(390, 844, false)?;
                chrome.open(&format!("/admin/equipes/{team}/configuration?step=tools&date={start}"), None)?;
                chrome.wait_for("html[data-tempo=ready] #setup-steps [aria-current=step]")?;
                chrome.click("[data-feature=leave]")?;
                chrome.wait_for(".profile-preview:not([hidden])")?;
                chrome.wait_for(".feature-tools button:disabled")?;
                chrome.click("[data-profile-action=close]")?;
                chrome.wait_for(".profile-preview[hidden]")?;
                chrome.click("[data-feature=attendance]")?;
                chrome.click("[data-profile-action=apply]:enabled")?;
                chrome.wait_for(".feature-tools button:enabled")?;
                chrome.wait_for(".features [name=leave_requests] option[value=false]:checked")?;
                chrome.open(&format!("/planning-equipe?equipe={team}&debut={start}&fin={end}"), None)?;
                chrome.follow("main button[value=copy]")?;
                chrome.wait_for("html[data-tempo=ready] #draft-grid [data-draft-shift]")?;
                chrome.click("#compact-grid")?;
                chrome.wait_for("#draft-grid[data-compact] [aria-pressed=true]")?;
                chrome.click("#compact-grid")?;
                record(&mut chrome, "planning-mobile.png".into(), "", None, "#draft-grid", 90)?;
                chrome.follow("#draft-grid button[data-draft-shift]")?;
                chrome.wait_for("main [name=start][type=time]")?;
                chrome.follow("main [value=replace]")?;
                chrome.wait_for("main section [name=suggested]")?;
                chrome.follow("main section button[value=edit]")?;
                chrome.wait_for("main [name=start]:focus")?;
                chrome.open(&format!("/pointage?teamId={team}"), None)?;
                chrome.wait_for("html[data-tempo=ready] .mobilebar a[href^='/pointage'][aria-current=page]")?;
                chrome.click("#privacy-note button")?;
                chrome.wait_for("main .calfilters select:focus")?;
                chrome.click(".mobilebar button")?;
                chrome.wait_for("#more-nav[open] [href='/calendrier']")?;
                chrome.click("#more-nav form button")?;
                chrome.click("#punch button[value=BREAK_START]")?;
                chrome.wait_for("#replay:not([hidden])")?;
                chrome.follow("#replay")?;
                chrome.wait_for("#clock strong.tentative")?;
                record(&mut chrome, "badgeuse-mobile.png".into(), "", None, "#clock", 90)?;
            }
        } else if name == "capture-docs" {
            chrome.viewport(1440, 900, false)?;
            for (file, path, selector) in [
                ("accueil", "/accueil", "#tableau"),
                ("calendrier-mois", &format!("/calendrier?mois={month}"), "table.cal"),
                ("calendrier-annee-equipe", &format!("/calendrier?mois={month}&periode=annee"), "table.cal"),
                ("pilotage", "/pilotage", "main h1"),
            ] {
                record(&mut chrome, format!("documentation-{file}.png"), path, None, selector, 90)?;
            }
        } else {
            for theme in ["light", "dark"] {
                chrome.viewport(1280, 720, theme == "dark")?;
                record(&mut chrome, format!("dashboard-desktop-{theme}.jpg"), "/accueil", None, "#tableau", 90)?;
                record(&mut chrome, format!("calendar-planning-{theme}.jpg"), &q, None, "table.cal", 90)?;
                record(
                    &mut chrome,
                    format!("leave-impact-{theme}.jpg"),
                    "/poser",
                    Some(self.preview.clone()),
                    "section.simulation",
                    90,
                )?;
            }
        }
        if mobile && name == "capture-screens" {
            chrome.live()?;
            chrome.viewport(1280, 720, false)?;
            record(
                &mut chrome,
                "landing-dark.jpg".into(),
                "/",
                None,
                "html[data-tempo=ready][data-scheme=dark] #ecrans img",
                90,
            )?;
            chrome.wait_for("button.scheme[title='Mode clair']")?;
            chrome.click("button.scheme")?;
            chrome.wait_for("button.scheme[title='Mode sombre']")?;
            chrome.wait_for("html[data-scheme=light] #ecrans img[src$='-light.jpg']")?;
            chrome.viewport(320, 720, true)?;
            record(
                &mut chrome,
                "landing-mobile.png".into(),
                "/",
                None,
                "html[data-tempo=ready][data-scheme=light] #ecrans img",
                90,
            )?;
            chrome.viewport(390, 844, false)?;
            for (file, path) in [("profil", "/profil"), ("accueil", "/accueil"), ("calendrier", &q)] {
                record(&mut chrome, format!("mobile-{file}.png"), path, None, "main h1", 90)?;
            }
            if name == "capture-screens" {
                chrome.click("button.find")?;
                chrome.wait_for("dialog[open] #query:focus")?;
                for (key, n) in [("ArrowDown", 40), ("Tab", 9)] {
                    chrome.call(
                        "Input.dispatchKeyEvent",
                        json!({"type":"keyDown","key":key,"code":key,"windowsVirtualKeyCode":n}),
                    )?;
                    chrome.wait_for("dialog[open] #query:focus")?;
                }
                chrome.call("Input.insertText", json!({"text":"Ro"}))?;
                chrome.call("Input.insertText", json!({"text":"bin"}))?;
                chrome.wait_for("#people a[aria-selected=true][href^='/calendrier?equipe=']")?;
                chrome.call(
                    "Input.dispatchKeyEvent",
                    json!({"type":"keyDown","key":"Escape","code":"Escape","windowsVirtualKeyCode":27}),
                )?;
                chrome.wait_for("button.find:focus")?;
                chrome.click(".mobilebar button")?;
                chrome.wait_for("#more-nav[open]")?;
                chrome.click("#more-nav form button")?;
                chrome.viewport(1280, 720, false)?;
                chrome.open("/profil", None)?;
                chrome.wait_for("html[data-tempo=ready] #profil-apparence .library:not([hidden])")?;
                for width in [390, 1024, 1440, 1280] {
                    chrome.viewport(width, 720, false)?;
                    let (_, badge_end) = chrome.vertical_span("#apparence button[aria-pressed=true] small")?;
                    let (label_start, _) = chrome.vertical_span("#apparence button[aria-pressed=true] .theme-label")?;
                    if badge_end > label_start {
                        eprintln!("Le badge du thème actif recouvre le libellé à {width} px.");
                        return Err(invalid());
                    }
                }
                chrome.click("#account-menu")?;
                chrome.wait_for("#account-panel:popover-open a[href='/profil']")?;
                chrome.click("#account-menu")?;
                chrome.click("#fold-nav")?;
                chrome.wait_for(".shell[data-collapsed] #fold-nav:enabled")?;
                chrome.click("#fold-nav")?;
                chrome.wait_for(".shell:not([data-collapsed]) #fold-nav:enabled")?;
                chrome.wait_for("#profil-apparence button[value=frame]:disabled")?;
                chrome.click("#profil-apparence input[name=zoom]")?;
                chrome.wait_for("#profil-apparence button[value=frame]:enabled")?;
                chrome.click("#profil-apparence .recenter")?;
                chrome.wait_for("#profil-apparence button[value=frame]:disabled")?;
                chrome.click("#profil-apparence [data-group='animals-nature']")?;
                chrome.click("#profil-apparence .results [data-emoji]")?;
                chrome.wait_for("#profil-apparence .results [data-emoji][aria-pressed=true]")?;
                // Les actions ne doivent pas comprimer le titre en une colonne étroite.
                chrome.viewport(1440, 960, true)?;
                chrome.open(&format!("/calendrier?mois={month}&affichage=planning&periode=trimestre"), None)?;
                chrome.wait_for("html[data-tempo=ready] #calendrier-surface")?;
                let (_, title_height) = chrome.element_size(".cal-title h1")?;
                let (_, description_height) = chrome.element_size(".cal-title p")?;
                if title_height > 48 || description_height > 56 {
                    return Err(invalid());
                }
                // Rejouer les 25 liens profonds de calendar-display, y compris les
                // périodes longues sur le petit écran.
                chrome.viewport(390, 844, false)?;
                for display in ["planning", "compact", "calendrier", "liste", "chaleur"] {
                    for period in ["semaine", "mois", "trimestre", "semestre", "annee"] {
                        let path = format!("/calendrier?mois={month}&affichage={display}&periode={period}");
                        chrome.open(&path, None)?;
                        chrome.frame("html[data-tempo=ready] #calendrier-surface", None)?;
                        // Les sélecteurs doivent aussi rester lisibles sans le bouton de sélection.
                        if chrome.element_size("#cal-options select[name=affichage]")?.0 < 120
                            || chrome.element_size("#cal-options select[name=periode]")?.0 < 82
                        {
                            return Err(invalid());
                        }
                        for (name, value) in [("affichage", display), ("periode", period)] {
                            chrome
                                .wait_for(&format!("#cal-options select[name={name}] option[value={value}]:checked"))?;
                        }
                    }
                }
                // Le destinataire peut être remplacé sans effacer le brouillon.
                chrome.open("/messagerie/envoyer", None)?;
                chrome.wait_for(
                    "html[data-tempo=ready] #recipients [role=combobox][aria-expanded=true][aria-activedescendant=recipient-0]:focus",
                )?;
                chrome.wait_for("#recipient-options:not([hidden]) #recipient-0[aria-selected=true]")?;
                chrome.wait_for(".compose-message [type=submit]:disabled")?;
                for (key, n) in [("ArrowDown", 40), ("Escape", 27)] {
                    chrome.call(
                        "Input.dispatchKeyEvent",
                        json!({"type":"keyDown","key":key,"code":key,"windowsVirtualKeyCode":n}),
                    )?;
                    if key == "ArrowDown" {
                        chrome.wait_for("#recipients [aria-expanded=true][aria-activedescendant=recipient-1]")?;
                    }
                }
                chrome.wait_for("#recipients [aria-expanded=false]:focus")?;
                let body = chrome.wait_for(".compose-message textarea")?;
                chrome.call("DOM.focus", json!({"nodeId":body}))?;
                let search = chrome.wait_for("#recipients [role=combobox]")?;
                chrome.call("DOM.focus", json!({"nodeId":search}))?;
                chrome.wait_for("#recipients [aria-expanded=true][aria-activedescendant=recipient-1]")?;
                chrome.call(
                    "Input.dispatchKeyEvent",
                    json!({"type":"keyDown","key":"Enter","code":"Enter","windowsVirtualKeyCode":13}),
                )?;
                chrome.wait_for("#recipient-1 input:checked")?;
                let body = chrome.wait_for(".compose-message textarea")?;
                chrome.call("DOM.focus", json!({"nodeId":body}))?;
                chrome.call("Input.insertText", json!({"text":"Brouillon de démonstration"}))?;
                chrome.wait_for(".compose-message [type=submit]:enabled")?;
                chrome.click(".selected-person button")?;
                chrome.wait_for(".compose-message [type=submit]:disabled")?;
                chrome.wait_for("#recipients [aria-expanded=true]:focus")?;
                chrome.wait_for(".compose-message textarea:not(:placeholder-shown)")?;
                chrome.viewport(1280, 720, false)?;
                chrome.open("/calendrier?mois=2031-02&affichage=chaleur&periode=annee", None)?;
                chrome.wait_for("html[data-tempo=ready] a[role=tab]")?;
                let first = chrome.wait_for("[data-date='2031-01-01']")?;
                chrome.call("DOM.focus", json!({"nodeId":first}))?;
                for (key, n, day) in [("ArrowRight", 39, "02"), ("ArrowDown", 40, "09")] {
                    chrome.call(
                        "Input.dispatchKeyEvent",
                        json!({"type":"keyDown","key":key,"code":key,"windowsVirtualKeyCode":n}),
                    )?;
                    chrome.wait_for(&format!("[data-date='2031-01-{day}']:focus"))?;
                }
                chrome.open("/calendrier?mois=2031-02&affichage=planning&periode=mois&selection=1", None)?;
                chrome.wait_for("table.cal .daily-totals .halves")?;
                chrome.click("#range-row [data-point='2031-02-04/M']")?;
                chrome.click("#range-row [data-point='2031-02-02/A']")?;
                chrome.wait_for("[data-point='2031-02-03/M'][aria-pressed=true]")?;
                chrome.wait_for("[data-point='2031-02-04/A'][aria-pressed=false]")?;
                let at = self.date + Days::new(98);
                chrome.open(&format!("/poser?start={at}&end={at}"), None)?;
                chrome.wait_for("html[data-tempo=ready] #wizard")?;
                chrome.click("#wizard [name=leaveTypeId]")?;
                chrome.wait_for("[data-step='2'] h2:focus")?;
                chrome.wait_for("#estimate[data-ready]")?;
                chrome.click("#next")?;
                chrome.wait_for("#impact p")?;
                chrome.click("#next")?;
                chrome.wait_for("[data-step='4'] h2:focus")?;
                chrome.click("[data-go='3']")?;
                chrome.click("#next")?;
                chrome.wait_for("[data-step='4'] h2:focus")?;
                chrome.click("#next")?;
                chrome.wait_for("#summary p")?;
                chrome.follow("#save-later")?;
                chrome.wait_for("a[href^='/poser?reprise=']")?;
                chrome.follow("a[href^='/poser?reprise=']")?;
                chrome.wait_for("html[data-tempo=ready] #wizard input[name=leaveTypeId]:checked")?;
                chrome.click("#next")?;
                chrome.wait_for(&format!("input[name=startDate][value='{at}']"))?;
            }
        }
        Ok(json!({"files":files}))
    }
}
