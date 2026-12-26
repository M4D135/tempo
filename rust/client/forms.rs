use super::*;
use std::cell::Cell;
use std::rc::Rc;

pub(super) fn setup(doc: &Document) -> Result {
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
