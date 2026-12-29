use super::*;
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

// Conserver le formulaire GET natif lorsque le client WebAssembly est indisponible.
fn personal_download(doc: &Document) -> Result {
    use web_sys::{HtmlButtonElement, HtmlInputElement};
    let Some(form) = doc.get_element_by_id("personal-download") else { return Ok(()) };
    let from = element(doc, "download-from")?.dyn_into::<HtmlInputElement>()?;
    let to = element(doc, "download-to")?.dyn_into::<HtmlInputElement>()?;
    let status = element(doc, "download-status")?;
    let error = element(doc, "download-error")?;
    let button = form.query_selector("button[type=submit]")?.ok_or(JsValue::NULL)?.dyn_into::<HtmlButtonElement>()?;
    let refresh = {
        let (from, to, button, error) = (from.clone(), to.clone(), button.clone(), error.clone());
        move |_: Event| {
            // Si une borne est vide, valueAsNumber renvoie NaN et la période reste ouverte.
            let invalid = from.value_as_number() > to.value_as_number();
            let message = if invalid { "La fin de la période doit suivre son début." } else { "" };
            error.set_text_content(Some(message));
            error.toggle_attribute_with_force("hidden", !invalid)?;
            button.set_disabled(invalid || button.get_attribute("aria-busy").as_deref() == Some("true"));
            to.set_custom_validity(message);
            Ok(())
        }
    };
    refresh(Event::new("input")?)?;
    listen(&form, "input", refresh)?;
    listen(&form, "submit", move |event: Event| {
        event.prevent_default();
        if button.disabled() {
            return Ok(());
        }
        let params = web_sys::UrlSearchParams::new()?;
        for field in [&from, &to] {
            if !field.value().is_empty() {
                params.append(&field.name(), &field.value());
            }
        }
        let query = String::from(params.to_string());
        button.set_attribute("aria-busy", "true")?;
        button.set_disabled(true);
        error.set_attribute("hidden", "")?;
        status.remove_attribute("hidden")?;
        let (button, status, error, to) = (button.clone(), status.clone(), error.clone(), to.clone());
        wasm_bindgen_futures::spawn_local(async move {
            let result = request_csv(&query).await;
            button.set_disabled(!to.validity().valid());
            let _ = button.set_attribute("aria-busy", "false");
            let _ = status.set_attribute("hidden", "");
            if let Err(cause) = result
                && !button.disabled()
            {
                error.set_text_content(Some(
                    cause.as_string().as_deref().unwrap_or("Le téléchargement a échoué. Réessayez."),
                ));
                let _ = error.remove_attribute("hidden");
            }
        });
        Ok(())
    })
}

async fn request_csv(query: &str) -> Result {
    use wasm_bindgen_futures::JsFuture;
    use web_sys::{Blob, HtmlElement, Request, RequestInit, RequestMode, RequestRedirect, Response, Url};
    let window = web_sys::window().ok_or(JsValue::NULL)?;
    let init = RequestInit::new();
    init.set_mode(RequestMode::SameOrigin);
    init.set_redirect(RequestRedirect::Error);
    let req = Request::new_with_str_and_init(&format!("/api/v1/exports/demandes?{query}"), &init)?;
    let response: Response = JsFuture::from(window.fetch_with_request(&req)).await?.dyn_into()?;
    if !response.ok() {
        let body = JsFuture::from(response.text()?).await?.as_string().unwrap_or_default();
        let problem: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
        return Err(JsValue::from_str(
            problem["detail"].as_str().unwrap_or("L’export est indisponible. Réessayez dans un instant."),
        ));
    }
    let kind = response.headers().get("content-type")?.unwrap_or_default();
    if kind.split(';').next() != Some("text/csv") {
        return Err(JsValue::NULL);
    }
    let blob: Blob = JsFuture::from(response.blob()?).await?.dyn_into()?;
    let link = window.document().ok_or(JsValue::NULL)?.create_element("a")?.dyn_into::<HtmlElement>()?;
    link.set_attribute("download", "tempo-demandes-personnelles.csv")?;
    let url = Url::create_object_url_with_blob(&blob)?;
    let download = link.set_attribute("href", &url).map(|_| link.click());
    let cleanup = url.clone();
    let later = Closure::once_into_js(move || {
        let _ = Url::revoke_object_url(&cleanup);
    });
    if window.set_timeout_with_callback_and_timeout_and_arguments_0(later.unchecked_ref(), 1000).is_err() {
        Url::revoke_object_url(&url)?;
    }
    download
}

fn preview_event(event: Event) -> Result {
    let Some(input) = event.target().and_then(|e| e.dyn_into::<web_sys::HtmlInputElement>().ok()) else {
        return Ok(());
    };
    let Some(form) = input.closest("form.event-editor")? else { return Ok(()) };
    match input.name().as_str() {
        "active" => {
            let active = input.checked();
            let text = if active { "Actif" } else { "Inactif" };
            if let Some(label) = form.query_selector(".active-label")? {
                label.set_text_content(Some(text));
            }
            if let Some(pill) = form.query_selector("h3 b")? {
                pill.set_text_content(Some(text));
                pill.class_list().toggle_with_force("active", active)?;
            }
        }
        "emoji" => {
            if let Some(glyph) = form.query_selector(".event-glyph")? {
                glyph.set_text_content(Some(&input.value()));
            }
        }
        "color" => {
            if let Some(icon) = form.query_selector("h3 [data-color]")? {
                icon.set_attribute("data-color", &input.value())?;
                if let Some(rect) = icon.query_selector("rect")? {
                    rect.set_attribute("fill", &input.value())?;
                }
            }
        }
        _ => {}
    }
    Ok(())
}

// Sans le module, la confirmation reste un formulaire distinct dans un accordéon.
fn account_refusals(doc: &Document) -> Result {
    use web_sys::{HtmlDialogElement, HtmlTextAreaElement};
    let rows = doc.query_selector_all("section.account-request")?;
    for i in 0..rows.length() {
        let row = rows.get(i).ok_or(JsValue::NULL)?.dyn_into::<Element>()?;
        let find = |s: &str| row.query_selector(s)?.ok_or(JsValue::NULL);
        let dialog = find(".account-refusal")?.dyn_into::<HtmlDialogElement>()?;
        let open = find(".open-refusal")?;
        let cancel = find(".cancel-refusal")?;
        let note = find(".refusal-form textarea")?.dyn_into::<HtmlTextAreaElement>()?;
        let show = dialog.clone();
        let draft = note.clone();
        listen(&open, "click", move |_: Event| {
            if !show.open() {
                draft.set_value("");
                show.show_modal()?;
            }
            Ok(())
        })?;
        let dismiss = dialog.clone();
        listen(&cancel, "click", move |_: Event| {
            dismiss.close();
            Ok(())
        })?;
        // L’événement close peut arriver après la réouverture au clavier.
        let closed = dialog.clone();
        listen(&dialog, "close", move |_: Event| {
            if !closed.open() {
                note.set_value("");
            }
            Ok(())
        })?;
        let form = find(".refusal-form")?;
        dialog.append_child(&form)?;
        find(".refusal-fallback")?.remove();
        cancel.remove_attribute("hidden")?;
        open.remove_attribute("hidden")?;
    }
    Ok(())
}

fn roster_values(form: &Element) -> Result<String> {
    let values = web_sys::FormData::new_with_form(form.dyn_ref().ok_or(JsValue::NULL)?)?;
    Ok(web_sys::UrlSearchParams::new_with_str_sequence_sequence(&values)?.to_string().into())
}

fn guard_setup(panel: Element) -> Result {
    let initial = panel.query_selector(".roster-editor form[method=post]")?.as_ref().map(roster_values).transpose()?;
    for name in ["input", "change"] {
        let page = panel.clone();
        let initial = initial.clone();
        listen(&panel, name, move |event: Event| {
            let Some(control) = event.target().and_then(|e| e.dyn_into::<Element>().ok()) else { return Ok(()) };
            let Some(form) = control.closest("form[method=post]")? else { return Ok(()) };
            if let Some(before) = &initial
                && form.closest(".roster-editor")?.is_some()
            {
                let pending = roster_values(&form)? != *before;
                form.toggle_attribute_with_force("data-edited", pending)?;
                if let Some(notice) = page.query_selector("#roster-pending")? {
                    notice.toggle_attribute_with_force("hidden", !pending)?;
                }
                let buttons = page.query_selector_all("button[name=action][value=assignment]")?;
                for i in 0..buttons.length() {
                    let button = buttons.get(i).ok_or(JsValue::NULL)?.dyn_into::<Element>()?;
                    button.toggle_attribute_with_force("disabled", pending)?;
                }
            } else {
                form.set_attribute("data-edited", "")?;
            }
            Ok(())
        })?;
    }
    let page = panel.clone();
    listen(&panel, "submit", move |event: Event| {
        if let Some(form) = event.target().and_then(|e| e.dyn_into::<Element>().ok()) {
            if form.query_selector("button[name=action][value=assignment]")?.is_some()
                && page.query_selector(".roster-editor form[data-edited]")?.is_some()
            {
                event.prevent_default();
                return Ok(());
            }
            form.remove_attribute("data-edited")?;
        }
        Ok(())
    })?;
    let win = web_sys::window().ok_or(JsValue::NULL)?;
    listen(&win, "beforeunload", move |event: Event| {
        if panel.query_selector("form[data-edited]")?.is_some() {
            event.prevent_default();
        }
        Ok(())
    })
}

pub(super) fn setup(doc: &Document) -> Result {
    account_refusals(doc)?;
    if doc.query_selector("form.event-editor")?.is_some() {
        listen(doc, "input", preview_event)?;
    }
    personal_download(doc)?;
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
    let setup = doc.get_element_by_id("setup-panel");
    let roster = doc.query_selector(".roster-editor#organisation")?.and_then(|el| el.parent_element());
    if let Some(panel) = setup.or(roster) {
        guard_setup(panel)?;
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
