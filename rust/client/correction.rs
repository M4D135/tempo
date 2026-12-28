//! L’éditeur garde le même format et la même validation que le formulaire sans script.
use super::*;
use std::{cell::Cell, rc::Rc};
use web_sys::{HtmlInputElement, HtmlSelectElement, HtmlTextAreaElement, UrlSearchParams};

fn find(root: &Element, selector: &str) -> Result<Element> {
    root.query_selector(selector)?.ok_or(JsValue::NULL)
}
fn input(root: &Element, selector: &str) -> Result<HtmlInputElement> {
    find(root, selector)?.dyn_into().map_err(Into::into)
}
fn duration(milliseconds: Option<i64>, delta: bool) -> String {
    let Some(ms) = milliseconds else { return "—".into() };
    let sign = if ms < 0 {
        "−"
    } else if delta && ms > 0 {
        "+"
    } else {
        ""
    };
    let minutes = ms.unsigned_abs() / 60000;
    let seconds = ms.unsigned_abs() / 1000 % 60;
    let mut time = format!("{sign}{} h {:02} min", minutes / 60, minutes % 60);
    if seconds > 0 {
        time.push_str(&format!(" {seconds} s"));
    }
    time
}

struct Editor {
    form: Element,
    rows: Element,
    source: HtmlTextAreaElement,
    original: String,
    generation: Cell<u64>,
    dirty: Cell<bool>,
}

impl Editor {
    fn append(&self, kind: &str, date: &str, time: &str) -> Result {
        let row = find(&self.form, "#punch-model")?.clone_node_with_deep(true)?.dyn_into::<Element>()?;
        row.remove_attribute("id")?;
        row.remove_attribute("hidden")?;
        let select = find(&row, "select")?.dyn_into::<HtmlSelectElement>()?;
        select.set_value(kind);
        input(&row, "[type=date]")?.set_value(date);
        let control = input(&row, "[type=time]")?;
        if time.len() == 18 && matches!(time.as_bytes()[12], b'+' | b'-') {
            let wall = time.get(..12).ok_or(JsValue::NULL)?;
            control.set_value(wall);
            row.set_attribute("data-local", &format!("{date}T{}", control.value()))?;
            row.set_attribute("data-stamp", &format!("{date}T{time}"))?;
        } else {
            control.set_value(time);
        }
        self.rows.append_child(&row)?;
        Ok(())
    }
    fn fill(&self, lines: &str) -> Result {
        self.rows.set_text_content(None);
        for line in lines.lines() {
            let (kind, stamp) = line.split_once(' ').ok_or(JsValue::NULL)?;
            let (date, time) = stamp.split_once('T').ok_or(JsValue::NULL)?;
            self.append(kind, date, time)?;
        }
        Ok(())
    }
    fn message(&self, text: &str) -> Result {
        find(&self.form, "#punch-result")?.set_text_content(Some(text));
        Ok(())
    }
    fn sync(self: &Rc<Self>, immediate: bool) -> Result {
        let generation = self.generation.get() + 1;
        self.generation.set(generation);
        find(&self.form, "[type=submit]")?.set_attribute("disabled", "")?;
        find(&self.form, "#punch-preview")?.set_attribute("hidden", "")?;
        let rows = self.rows.query_selector_all(".punch-row")?;
        find(&self.form, "[data-add]")?.toggle_attribute_with_force("disabled", rows.length() >= 64)?;
        let mut points = Vec::new();
        let mut complete = true;
        for i in 0..rows.length() {
            let row = rows.get(i).ok_or(JsValue::NULL)?.dyn_into::<Element>()?;
            find(&row, "[data-remove]")?.set_attribute("aria-label", &format!("Retirer l’événement {}", i + 1))?;
            let kind = find(&row, "select")?.dyn_into::<HtmlSelectElement>()?.value();
            let date = input(&row, "[type=date]")?.value();
            let time = input(&row, "[type=time]")?.value();
            complete &= !kind.is_empty() && !date.is_empty() && !time.is_empty();
            let local = format!("{date}T{time}");
            let stamp = if row.get_attribute("data-local").as_deref() == Some(&local) {
                row.get_attribute("data-stamp").ok_or(JsValue::NULL)?
            } else {
                local
            };
            find(&row, "label span")?.set_text_content(Some(&format!("Événement {}", i + 1)));
            points.push(format!("{kind} {stamp}"));
        }
        self.source.set_value(&points.join("\n"));
        if !complete {
            return self.message("Complétez la date et l’heure de chaque événement.");
        }
        self.message("Vérification en cours…")?;
        let editor = self.clone();
        let verify = move || {
            if editor.generation.get() == generation {
                wasm_bindgen_futures::spawn_local(async move {
                    if editor.preview(generation).await.is_err() && editor.generation.get() == generation {
                        let _ = editor.message("Vérification indisponible. Réessayez avant de transmettre.");
                    }
                });
            }
        };
        if immediate {
            verify()
        } else {
            let callback = Closure::once_into_js(verify);
            web_sys::window()
                .ok_or(JsValue::NULL)?
                .set_timeout_with_callback_and_timeout_and_arguments_0(callback.unchecked_ref(), 400)?;
        }
        Ok(())
    }
    async fn preview(&self, generation: u64) -> Result {
        let data = UrlSearchParams::new()?;
        data.set("operation", "preview-correction");
        for name in ["teamId", "workDate", "fingerprint"] {
            data.set(name, &input(&self.form, &format!("input[name={name}]"))?.value());
        }
        data.set("points", &self.source.value());
        let (status, json) = post("/pointage", &data).await?;
        if self.generation.get() != generation {
            return Ok(());
        }
        if status == 401 {
            return self.message("Session expirée. Reconnectez-vous.");
        }
        if status != 200 {
            return self.message(json["detail"].as_str().unwrap_or("Impossible de vérifier cette proposition."));
        }
        let table = find(&self.form, "#punch-preview")?;
        for key in ["workedMilliseconds", "breakMilliseconds", "nightMilliseconds"] {
            let cells = table.query_selector_all(&format!("tr[data-metric={key}] td"))?;
            let before = json["before"][key].as_i64();
            let after = json["after"][key].as_i64();
            let delta = after.zip(before).map(|(a, b)| a - b);
            for (i, value) in [before, after, delta].into_iter().enumerate() {
                cells.get(i as u32).ok_or(JsValue::NULL)?.set_text_content(Some(&duration(value, i == 2)));
            }
        }
        table.remove_attribute("hidden")?;
        find(&self.form, "[type=submit]")?.remove_attribute("disabled")?;
        self.message(if self.source.value().is_empty() {
            "Aucun événement. Cette proposition ramène le temps réalisé à zéro."
        } else if json["before"]["complete"] == false {
            "Avant correction, seuls les segments terminés sont comptés."
        } else {
            "Proposition vérifiée. Justifiez-la avant de la transmettre."
        })
    }

    fn action(self: &Rc<Self>, button: Element) -> Result {
        if button.has_attribute("data-preview") {
            return self.sync(true);
        }
        if button.has_attribute("data-add") {
            let kind = if self.rows.query_selector(".punch-row")?.is_none() { "IN" } else { "OUT" };
            self.append(kind, &input(&self.form, "[name=workDate]")?.value(), "")?;
            input(&self.rows, ".punch-row:last-child [type=time]")?.focus()?;
        } else if button.has_attribute("data-remove") {
            button.closest(".punch-row")?.ok_or(JsValue::NULL)?.remove();
        } else if button.has_attribute("data-original") {
            self.fill(&self.original)?;
        } else if let Some(start) = button.get_attribute("data-start") {
            let end = button.get_attribute("data-end").ok_or(JsValue::NULL)?;
            self.fill(&format!("IN {start}\nOUT {end}"))?;
        } else {
            return Ok(());
        }
        self.dirty.set(true);
        self.sync(false)
    }
}
pub(super) fn setup(document: &Document) -> Result {
    let Some(form) = document.get_element_by_id("edit-punches") else { return Ok(()) };
    let source = find(&form, "[name=points]")?.dyn_into::<HtmlTextAreaElement>()?;
    let rows = find(&form, "#punch-rows")?;
    let editor = Rc::new(Editor {
        form: form.clone(),
        rows: rows.clone(),
        original: source.default_value()?,
        source,
        generation: Cell::new(0),
        dirty: Cell::new(false),
    });
    if editor.fill(&editor.source.value()).is_err() {
        return Ok(());
    }
    let e = editor.clone();
    listen(&form, "input", move |ev: Event| {
        e.dirty.set(true);
        if ev.target().and_then(|t| t.dyn_into::<Element>().ok()).is_some_and(|el| rows.contains(Some(&el))) {
            e.sync(false)?;
        }
        Ok(())
    })?;
    let e = editor.clone();
    listen(&form, "click", move |ev: Event| {
        if let Some(button) = ev.target().ok_or(JsValue::NULL)?.dyn_into::<Element>()?.closest("button[type=button]")? {
            e.action(button)?;
        }
        Ok(())
    })?;
    let e = editor.clone();
    let details = form.closest("details")?.ok_or(JsValue::NULL)?.dyn_into::<web_sys::HtmlDetailsElement>()?;
    let panel = details.clone();
    listen(&details, "toggle", move |_: Event| {
        if panel.open() && e.generation.get() == 0 {
            e.sync(true)?
        }
        Ok(())
    })?;
    let e = editor.clone();
    listen(&form, "submit", move |_: Event| {
        e.dirty.set(false);
        Ok(())
    })?;
    let win = web_sys::window().ok_or(JsValue::NULL)?;
    listen(&win, "beforeunload", move |ev: Event| {
        if editor.dirty.get() {
            ev.prevent_default()
        }
        Ok(())
    })?;
    find(&form, "#manual-points")?.set_attribute("hidden", "")?;
    find(&form, "#punch-editor")?.remove_attribute("hidden")?;
    find(&form, "[type=submit]")?.set_attribute("disabled", "")
}
