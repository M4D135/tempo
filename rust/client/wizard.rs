//! Chaque retour en arrière invalide les aides en attente, même si les
//! dates n'ont pas changé. Les saisies privées restent hors des simulations.
use super::*;
use serde_json::Value;
use std::{cell::Cell, rc::Rc};
use wasm_bindgen_futures::{JsFuture, spawn_local};
use web_sys::{
    FormData, HtmlElement, HtmlFormElement, HtmlInputElement, HtmlSelectElement, Request, RequestInit, Response,
    UrlSearchParams,
};

const FIELDS: [&str; 6] = ["leaveTypeId", "startDate", "endDate", "startPart", "endPart", "version"];
#[derive(Clone)]
struct Wizard {
    doc: Document,
    form: HtmlFormElement,
    step: Rc<Cell<usize>>,
    revision: Rc<Cell<u64>>,
}
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn quantity(v: &Value) -> String {
    let n = v.as_f64().unwrap_or_default();
    format!(
        "{} jour{} décompté{}",
        n.to_string().replace('.', ","),
        if n >= 2. { "s" } else { "" },
        if n >= 2. { "s" } else { "" }
    )
}
fn field(f: &FormData, k: &str) -> String {
    f.get(k).as_string().unwrap_or_default()
}
impl Wizard {
    fn all(&self, selector: &str) -> Result<Vec<Element>> {
        let nodes = self.form.query_selector_all(selector)?;
        Ok((0..nodes.length()).filter_map(|i| nodes.get(i)?.dyn_into().ok()).collect())
    }
    fn one(&self, selector: &str) -> Result<Element> {
        self.form.query_selector(selector)?.ok_or(JsValue::NULL)
    }
    fn message(&self, id: &str, label: &str) {
        if let Some(el) = self.doc.get_element_by_id(id) {
            el.set_text_content(Some(label));
        }
    }
    fn line(&self, id: &str, label: &str) -> Result {
        let p = self.doc.create_element("p")?;
        p.set_text_content(Some(label));
        element(&self.doc, id)?.append_child(&p)?;
        Ok(())
    }
    fn date(&self, name: &str) -> Result<HtmlInputElement> {
        Ok(self.one(&format!("[name={name}]"))?.dyn_into::<HtmlInputElement>()?)
    }
    fn invalidate(&self) -> u64 {
        let rev = self.revision.get() + 1;
        self.revision.set(rev);
        rev
    }
    fn update(&self, n: usize, focus: bool) -> Result {
        let data = FormData::new_with_form(&self.form)?;
        if n > 1 && field(&data, "leaveTypeId").is_empty() {
            self.one("input[type=radio]")?.dyn_into::<HtmlInputElement>()?.report_validity();
            return Ok(());
        }
        if n > 2
            && self.step.get() == 2
            && (!self.date("startDate")?.report_validity() || !self.date("endDate")?.report_validity())
        {
            return Ok(());
        }
        self.invalidate();
        self.step.set(n);
        for (i, p) in self.all("section[data-step]")?.iter().enumerate() {
            p.dyn_ref::<HtmlElement>().ok_or(JsValue::NULL)?.set_hidden(i + 1 != n);
        }
        for (i, p) in self.all("[data-go]")?.iter().enumerate() {
            if i + 1 == n {
                p.set_attribute("aria-current", "step")?;
            } else {
                p.remove_attribute("aria-current")?;
            }
            if i + 1 > n {
                p.set_attribute("disabled", "")?;
            } else {
                p.remove_attribute("disabled")?;
            }
        }
        for (id, hide) in [("steps", false), ("prev", n == 1), ("next", n == 5), ("save-later", n == 1)] {
            element(&self.doc, id)?.dyn_into::<HtmlElement>()?.set_hidden(hide);
        }
        if focus {
            self.one(&format!("[data-step='{n}'] h2"))?.dyn_into::<HtmlElement>()?.focus()?;
        }
        if n <= 3 {
            for id in ["alternatives", "impact", "estimate", "availability"] {
                self.message(id, "")
            }
            for opt in self.all("[data-name]")? {
                opt.set_text_content(opt.get_attribute("data-name").as_deref());
                opt.remove_attribute("data-availability")?;
            }
        }
        if n == 2 || n == 3 {
            self.request("preview")?;
        }
        if n == 4 && self.doc.get_element_by_id("availability").is_some() {
            self.request("backups")?;
        }
        if n == 5 {
            self.message("summary", "");
            if let Some(label) = self.one("input[name=leaveTypeId]:checked + span")?.text_content() {
                self.line("summary", &label)?;
            }
            self.line("summary", &format!("Du {} au {}", field(&data, "startDate"), field(&data, "endDate")))?;
            if let Some(name) = self.one("[name=backupUserId] option:checked")?.get_attribute("data-name") {
                self.line("summary", &name)?;
            }
            for k in ["publicComment", "handoverNote"] {
                let s = field(&data, k);
                if !s.is_empty() {
                    self.line("summary", &s)?;
                }
            }
        }
        Ok(())
    }
    fn request(&self, kind: &'static str) -> Result {
        let values = FormData::new_with_form(&self.form)?;
        let slot = match kind {
            "alternatives" => "alternatives",
            "backups" => "availability",
            _ if self.step.get() == 3 => "impact",
            _ => "estimate",
        };
        let rev = self.invalidate();
        self.message(slot, "");
        element(&self.doc, slot)?.remove_attribute("data-ready")?;
        if ["startDate", "endDate", "leaveTypeId"].iter().any(|k| field(&values, k).is_empty()) {
            return Ok(());
        }
        let params = UrlSearchParams::new()?;
        for key in FIELDS {
            if values.has(key) {
                params.append(key, &field(&values, key));
            }
        }
        params.append("command", kind);
        if let Some(id) = self.form.get_attribute("data-exclude") {
            params.append("exclude", &id)
        }
        self.message(
            slot,
            match kind {
                "backups" => "Vérification des disponibilités…",
                "alternatives" => "Recherche en cours…",
                _ => "Calcul en cours…",
            },
        );
        let this = self.clone();
        let cb = Closure::once_into_js(move || {
            spawn_local(async move {
                if this.revision.get() != rev {
                    return;
                }
                let res = fetch(&params).await;
                if this.revision.get() != rev {
                    return;
                }
                this.message(slot, "");
                let rendered = res.and_then(|v| {
                    if let Some(msg) = v["detail"].as_str() {
                        this.message(slot, msg);
                        return Ok(());
                    }
                    match kind {
                        "backups" => this.backups(&v),
                        "alternatives" => this.alternatives(&v),
                        _ => this.preview(slot, &v),
                    }
                });
                if rendered.is_err() {
                    this.message(slot, "Calcul indisponible. Vous pouvez réessayer ou sauvegarder le brouillon.")
                }
            })
        });
        web_sys::window().ok_or(JsValue::NULL)?.set_timeout_with_callback_and_timeout_and_arguments_0(
            cb.unchecked_ref(),
            if kind == "preview" { 160 } else { 0 },
        )?;
        Ok(())
    }
    fn preview(&self, slot: &str, v: &Value) -> Result {
        let n = &v["duration"]["chargedDays"];
        if !n.is_number() {
            return Err(JsValue::NULL);
        }
        if slot == "estimate" {
            self.message(slot, &quantity(n));
            element(&self.doc, slot)?.set_attribute("data-ready", "1")?;
            return Ok(());
        }
        self.line(slot, &quantity(n))?;
        let balance = &v["balance"];
        if let Some(x) = balance["projected"].as_f64() {
            self.line(slot, &format!("Solde après la demande · {} j", x.to_string().replace('.', ",")))?;
        }
        if !text(&balance["message"]).is_empty() {
            self.line(slot, text(&balance["message"]))?
        }
        if let Some(x) = v["coverage"]["worst"]["available"].as_i64() {
            self.line(slot, &format!("Effectif minimal disponible · {x}"))?
        }
        for notice in v["policyNotices"].as_array().into_iter().flatten() {
            self.line(slot, text(notice))?;
        }
        for alert in v["coverage"]["alerts"].as_array().into_iter().flatten() {
            self.line(slot, text(&alert["message"]))?;
        }
        Ok(())
    }
    fn alternatives(&self, v: &Value) -> Result {
        let rows = v.as_array().ok_or(JsValue::NULL)?;
        if rows.is_empty() {
            self.message("alternatives", "Aucune autre période compatible dans les deux semaines voisines.")
        }
        for r in rows {
            let (a, b) = (text(&r["startDate"]), text(&r["endDate"]));
            self.line(
                "alternatives",
                &format!("Du {a} au {b} · {} · aucune alerte de couverture", quantity(&r["chargedDays"])),
            )?;
            let action = self.doc.create_element("button")?;
            action.set_attribute("type", "button")?;
            action.set_text_content(Some("Choisir ces dates"));
            action.set_attribute("data-first", a)?;
            action.set_attribute("data-last", b)?;
            element(&self.doc, "alternatives")?.append_child(&action)?;
        }
        Ok(())
    }
    fn backups(&self, v: &Value) -> Result {
        if v["canView"] != true {
            self.message("availability", "Votre accès au calendrier ne permet pas de vérifier les disponibilités.");
            return Ok(());
        }
        let list = v["colleagues"].as_array().ok_or(JsValue::NULL)?;
        for opt in self.all("[data-name]")? {
            let Some(person) = list.iter().find(|p| p["id"].as_str() == opt.get_attribute("value").as_deref()) else {
                continue;
            };
            let (short, long) = if person["availabilityKnown"] != true || person["total"] == 0 {
                ("disponibilité inconnue", "Le calendrier du relais ne permet pas de vérifier ses disponibilités.")
            } else if person["available"] == person["total"] {
                ("disponible sur toute la période", "Ce relais est disponible sur les demi-journées de votre absence.")
            } else {
                (
                    "disponibilité partielle ou incertaine",
                    "Vérifiez les périodes d’absence de cette personne avant de proposer le relais.",
                )
            };
            let name = opt.get_attribute("data-name").unwrap_or_default();
            opt.set_text_content(Some(&format!("{name} — {short}")));
            opt.set_attribute("data-availability", long)?;
        }
        self.selected()
    }
    fn selected(&self) -> Result {
        let opt = self.one("[name=backupUserId] option:checked")?;
        let msg = opt.get_attribute("data-availability").unwrap_or_default();
        self.message("availability", &msg);
        Ok(())
    }
}
async fn fetch(params: &UrlSearchParams) -> Result<Value> {
    let init = RequestInit::new();
    init.set_method("POST");
    init.set_body(params);
    let req = Request::new_with_str_and_init("/api/v1/leave-assistance", &init)?;
    let res: Response =
        JsFuture::from(web_sys::window().ok_or(JsValue::NULL)?.fetch_with_request(&req)).await?.dyn_into()?;
    let data = JsFuture::from(res.text()?).await?.as_string().ok_or(JsValue::NULL)?;
    serde_json::from_str(&data).map_err(|_| JsValue::NULL)
}
pub(super) fn setup(doc: &Document) -> Result {
    let Some(form) = doc.get_element_by_id("wizard") else { return Ok(()) };
    let form = form.dyn_into::<HtmlFormElement>()?;
    let w =
        Wizard { doc: doc.clone(), form: form.clone(), step: Rc::new(Cell::new(1)), revision: Rc::new(Cell::new(0)) };
    let initial = form.get_attribute("data-initial").and_then(|v| v.parse().ok()).unwrap_or(1);
    let this = w.clone();
    listen(&form, "change", move |e: Event| {
        let el = e.target().ok_or(JsValue::NULL)?.dyn_into::<Element>()?;
        match el.get_attribute("name").as_deref() {
            Some("leaveTypeId") => this.update(2, true)?,
            Some("startDate" | "endDate" | "startPart" | "endPart") => {
                let start = this.date("startDate")?;
                let end = this.date("endDate")?;
                if !start.value().is_empty() && (end.value().is_empty() || end.value() < start.value()) {
                    end.set_value(&start.value());
                }
                this.request("preview")?;
            }
            Some("backupUserId") => this.selected()?,
            _ => (),
        }
        Ok(())
    })?;
    let this = w.clone();
    listen(&form, "click", move |e: Event| {
        let target = e.target().ok_or(JsValue::NULL)?.dyn_into::<Element>()?;
        let n = this.step.get();
        if let Some(step) = target.get_attribute("data-go").and_then(|v| v.parse::<usize>().ok()).filter(|&i| i <= n) {
            return this.update(step, true);
        }
        if target.id() == "next" && n < 5 {
            return this.update(n + 1, true);
        }
        if target.id() == "prev" && n > 1 {
            return this.update(n - 1, true);
        }
        if target.get_attribute("value").as_deref() == Some("alternatives") {
            e.prevent_default();
            return this.request("alternatives");
        }
        if let (Some(a), Some(b)) = (target.get_attribute("data-first"), target.get_attribute("data-last")) {
            this.date("startDate")?.set_value(&a);
            this.date("endDate")?.set_value(&b);
            this.form
                .query_selector("[name=backupUserId]")?
                .ok_or(JsValue::NULL)?
                .dyn_into::<HtmlSelectElement>()?
                .set_value("");
            this.update(2, true)?;
        }
        Ok(())
    })?;
    w.update(initial, false)?;
    for el in w.all(".fallback")? {
        el.set_attribute("hidden", "")?;
    }
    Ok(())
}
