use super::*;
use std::cell::Cell;
use std::rc::Rc;

fn allocation(doc: &Document) -> Result {
    use web_sys::{HtmlInputElement, HtmlSelectElement};
    let Some(target) = doc.get_element_by_id("allocation-target") else { return Ok(()) };
    let scope = target.dyn_into::<HtmlSelectElement>()?;
    let year = element(doc, "allocation-year")?;
    let date = element(doc, "allocation-date")?.dyn_into::<HtmlInputElement>()?;
    let future = element(doc, "allocation-future")?;
    let today = date.get_attribute("value").ok_or(JsValue::NULL)?;
    let picker = year.clone();
    let refresh = move |reset: bool| {
        let option = picker.query_selector("option:checked")?.ok_or(JsValue::NULL)?;
        let start = option.get_attribute("data-start").ok_or(JsValue::NULL)?;
        let limit = option.get_attribute("data-limit").ok_or(JsValue::NULL)?;
        date.set_min(&start);
        date.set_max(&limit);
        if reset {
            date.set_value(&limit);
        }
        if start > today { future.remove_attribute("hidden") } else { future.set_attribute("hidden", "") }
    };
    refresh(false)?;
    listen(&year, "change", move |_: Event| refresh(true))?;
    let search = element(doc, "allocation-search")?.dyn_into::<HtmlInputElement>()?;
    let panel = element(doc, "allocation-users")?;
    let count = element(doc, "allocation-count")?;
    let nodes = panel.query_selector_all("input[name=userIds]")?;
    let mut people = Vec::new();
    for i in 0..nodes.length() {
        let input = nodes.get(i).ok_or(JsValue::NULL)?.dyn_into::<HtmlInputElement>()?;
        let label = input.parent_element().ok_or(JsValue::NULL)?;
        people.push((label.text_content().unwrap_or_default().to_lowercase(), label, input));
    }
    let update = Rc::new(move |action: Option<bool>| -> Result {
        let selecting = scope.value() == "selection";
        let query = search.value().trim().to_lowercase();
        let mut selected = 0;
        for (text, label, input) in &people {
            let visible = text.contains(&query);
            label.toggle_attribute_with_force("hidden", !visible)?;
            input.set_disabled(!selecting);
            if let Some(check) = action
                && (!check || visible)
            {
                input.set_checked(check);
            }
            selected += usize::from(input.checked());
        }
        count.set_text_content(Some(&selected.to_string()));
        scope.set_custom_validity(if selecting && !(1..=500).contains(&selected) {
            "Sélectionnez entre 1 et 500 personnes."
        } else {
            ""
        });
        Ok(())
    });
    update(None)?;
    for (id, event, action) in [
        ("allocation-target", "change", None),
        ("allocation-users", "input", None),
        ("allocation-all", "click", Some(true)),
        ("allocation-none", "click", Some(false)),
    ] {
        let refresh = update.clone();
        let control = element(doc, id)?;
        listen(&control, event, move |_: Event| refresh(action))?;
    }
    panel.set_attribute("data-ready", "")
}

fn installation(doc: &Document) -> Result {
    let Some(button) = doc.get_element_by_id("verify-installation") else { return Ok(()) };
    let code = element(doc, "installation-code")?.dyn_into::<web_sys::HtmlInputElement>()?;
    let status = element(doc, "installation-status")?;
    let stale = status.clone();
    listen(&code, "input", move |_: Event| {
        stale.set_text_content(None);
        Ok(())
    })?;
    let control = button.clone();
    listen(&button, "click", move |_: Event| {
        let data = web_sys::UrlSearchParams::new()?;
        let sent = code.value();
        data.append("code", &sent);
        let (control, field, status) = (control.clone(), code.clone(), status.clone());
        control.set_attribute("disabled", "")?;
        status.set_text_content(Some("Vérification en cours…"));
        wasm_bindgen_futures::spawn_local(async move {
            let answer = post("/premiere-installation/verifier", &data).await;
            let _ = control.remove_attribute("disabled");
            if sent != field.value() {
                return;
            }
            let message = match &answer {
                Ok((200, body)) if body["ok"] == true => "Code vérifié. Renseignez votre organisation et votre compte.",
                Ok((_, body)) => body["error"]
                    .as_str()
                    .or_else(|| body["detail"].as_str())
                    .unwrap_or("Vérification impossible. Réessayez."),
                Err(_) => "Vérification impossible. Vérifiez la connexion et réessayez.",
            };
            status.set_text_content(Some(message));
        });
        Ok(())
    })?;
    button.remove_attribute("hidden")
}

pub(super) fn setup(doc: &Document) -> Result {
    installation(doc)?;
    allocation(doc)?;
    if let Some(board) = doc.get_element_by_id("draft-grid") {
        let button = element(doc, "compact-grid")?;
        let label = button.clone();
        listen(&button, "click", move |_: Event| {
            let compact = board.toggle_attribute("data-compact")?;
            label.set_attribute("aria-pressed", if compact { "true" } else { "false" })
        })?;
        button.remove_attribute("hidden")?;
    }
    if let Some(panel) = doc.get_element_by_id("setup-panel") {
        let changed = Rc::new(Cell::new(false));
        for name in ["input", "change"] {
            let flag = changed.clone();
            listen(&panel, name, move |event: Event| {
                if let Some(control) = event.target().and_then(|e| e.dyn_into::<Element>().ok())
                    && let Some(form) = control.closest("form[method=post]")?
                {
                    form.set_attribute("data-edited", "")?;
                    flag.set(true);
                }
                Ok(())
            })?;
        }
        let flag = changed.clone();
        let page = panel.clone();
        listen(&panel, "submit", move |event: Event| {
            if let Some(form) = event.target().and_then(|e| e.dyn_into::<Element>().ok()) {
                form.remove_attribute("data-edited")?;
                flag.set(page.query_selector("form[data-edited]")?.is_some());
            }
            Ok(())
        })?;
        let win = web_sys::window().ok_or(JsValue::NULL)?;
        listen(&win, "beforeunload", move |event: Event| {
            if changed.get() {
                event.prevent_default()
            }
            Ok(())
        })?;
    }
    let forms = doc.query_selector_all("form.handover")?;
    for n in 0..forms.length() {
        let form = forms.get(n).ok_or(JsValue::NULL)?.dyn_into::<web_sys::HtmlFormElement>()?;
        handover(doc, &form)?;
    }
    Ok(())
}

/// Le serveur tranche la version et le droit de réponse. Seule sa confirmation
/// entraîne la navigation. Les deux décisions restent bloquées pendant le POST.
fn handover(doc: &Document, form: &web_sys::HtmlFormElement) -> Result {
    use web_sys::{FormData, SubmitEvent, UrlSearchParams};
    let path = form.get_attribute("action").ok_or(JsValue::NULL)?;
    if !(path.starts_with("/relais/") || path.starts_with("/demandes/") && path.ends_with("/relais")) {
        return Ok(());
    }
    let section = form.closest("section")?.ok_or(JsValue::NULL)?;
    let notice = doc.create_element("p")?;
    notice.set_attribute("role", "status")?;
    notice.set_attribute("hidden", "")?;
    form.append_child(&notice)?;
    let target = form.clone();
    listen(form, "submit", move |event: SubmitEvent| {
        event.prevent_default();
        if section.has_attribute("aria-busy") {
            return Ok(());
        }
        let Some(command) = event.submitter().and_then(|b| b.get_attribute("value")) else { return Ok(()) };
        let values = FormData::new_with_form(&target)?;
        let params = UrlSearchParams::new()?;
        params.append("action", &command);
        for k in ["version", "backupUserId", "handoverNote"] {
            if let Some(value) = values.get(k).as_string() {
                params.append(k, &value)
            }
        }
        let nodes = section.query_selector_all("form.handover :is(button,select,textarea):not([disabled])")?;
        let controls = (0..nodes.length()).filter_map(|i| nodes.get(i)?.dyn_into::<Element>().ok()).collect::<Vec<_>>();
        let notice = notice.clone();
        let section = section.clone();
        let path = path.clone();
        section.set_attribute("aria-busy", "true")?;
        for el in &controls {
            el.set_attribute("disabled", "")?
        }
        notice.set_text_content(Some("Enregistrement en cours…"));
        notice.remove_attribute("hidden")?;
        wasm_bindgen_futures::spawn_local(async move {
            let reply = post(&path, &params).await;
            let message = match &reply {
                Ok((200, data)) if data["ok"] == true => {
                    if let Some(win) = web_sys::window() {
                        let _ = win.location().reload();
                    }
                    return;
                }
                Ok((401, _)) => "Votre session a expiré. Reconnectez-vous.",
                Ok((_, data)) => data["detail"].as_str().unwrap_or("Vérifiez la passation avant de réessayer."),
                _ => "La confirmation n’est pas arrivée. Vérifiez le relais avant de réessayer.",
            };
            for el in controls {
                let _ = el.remove_attribute("disabled");
            }
            let _ = section.remove_attribute("aria-busy");
            let _ = notice.set_attribute("role", "alert");
            notice.set_text_content(Some(message));
        });
        Ok(())
    })
}
