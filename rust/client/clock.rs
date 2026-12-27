//! Le même événement et le même état sont conservés jusqu’à la réponse du
//! serveur. Aucun rejeu automatique de pointage.
use super::*;
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};
use wasm_bindgen_futures::{JsFuture, spawn_local};
use web_sys::{FormData, HtmlFormElement, Response, UrlSearchParams};

#[derive(Default)]
struct State {
    pending: RefCell<Option<UrlSearchParams>>,
    sending: Cell<bool>,
    edited: Cell<bool>,
    refreshing: Cell<bool>,
}
fn window() -> Result<web_sys::Window> {
    web_sys::window().ok_or(JsValue::NULL)
}
fn submit(doc: &Document, state: &Rc<State>) -> Result {
    let notice = element(doc, "clock-status")?;
    let replay = element(doc, "replay")?;
    let reload = element(doc, "reload-clock")?;
    let params = state.pending.borrow().clone().ok_or(JsValue::NULL)?;
    if state.sending.replace(true) {
        return Ok(());
    }
    replay.set_attribute("hidden", "")?;
    let buttons = doc.query_selector_all("#punch button")?;
    for i in 0..buttons.length() {
        if let Some(el) = buttons.get(i) {
            el.dyn_into::<Element>()?.set_attribute("disabled", "")?;
        }
    }
    notice.set_text_content(Some("Confirmation en cours…"));
    let state = state.clone();
    spawn_local(async move {
        let result = post("/pointage", &params).await;
        state.sending.set(false);
        match result {
            Ok((401, _)) => {
                let _ = window().and_then(|w| w.location().replace("/login"));
            }
            Ok((200, data)) if data["path"].as_str().is_some_and(|p| p.starts_with("/pointage?result=attendance_")) => {
                notice.set_text_content(Some("Confirmé par le serveur."));
                let _ = reload.remove_attribute("hidden");
                let _ = window().and_then(|w| w.location().replace(data["path"].as_str().unwrap()));
            }
            Ok((400..=499, data)) => {
                notice.set_text_content(Some(
                    data["detail"].as_str().unwrap_or("Vérifiez votre état avant de choisir une nouvelle action."),
                ));
                let _ = reload.remove_attribute("hidden");
            }
            _ => {
                notice.set_text_content(Some("La confirmation n’est pas arrivée. L’action a pu être enregistrée."));
                let _ = replay.remove_attribute("hidden");
            }
        }
    });
    Ok(())
}
fn refresh(doc: &Document, state: &Rc<State>) -> Result {
    let w = window()?;
    if doc.hidden()
        || !w.navigator().on_line()
        || state.edited.get()
        || state.pending.borrow().is_some()
        || doc.query_selector("dialog[open], main details[open], main form:focus-within")?.is_some()
        || state.refreshing.replace(true)
    {
        return Ok(());
    }
    let state = state.clone();
    let doc = doc.clone();
    spawn_local(async move {
        let answer = JsFuture::from(w.fetch_with_str("/api/v1/me/counters")).await;
        state.refreshing.set(false);
        if let Ok(value) = answer
            && let Some(r) = value.dyn_ref::<Response>()
            && !doc.hidden()
            && w.navigator().on_line()
            && state.pending.borrow().is_none()
        {
            if r.status() == 401 {
                let _ = w.location().replace("/login");
            } else if r.ok()
                && !state.edited.get()
                && doc
                    .query_selector("dialog[open], main details[open], main form:focus-within")
                    .ok()
                    .flatten()
                    .is_none()
            {
                let _ = w.location().reload();
            }
        }
    });
    Ok(())
}
/// La durée affichée peut avancer entre deux lectures, pendant une minute
/// au plus. Les envois s’appuient exclusivement sur le dernier état serveur.
fn estimates(doc: &Document) -> Result {
    let Some(stale) = doc.get_element_by_id("clock-stale") else { return Ok(()) };
    let active = doc.query_selector("#clock [data-running-ms]")?.and_then(|el| {
        let start = el.get_attribute("data-running-ms")?.parse::<u64>().ok()?;
        Some((el, start))
    });
    let w = window()?;
    let Some(performance) = w.performance() else { return Ok(()) };
    let start = performance.now();
    let timer = Closure::<dyn FnMut()>::new(move || {
        let elapsed = (performance.now() - start) as u64;
        if let Some((el, base)) = &active {
            let minutes = base.saturating_add(elapsed.min(60_000)) / 60_000;
            el.set_text_content(Some(&format!("{} h {:02} min", minutes / 60, minutes % 60)));
        }
        if elapsed >= 90_000 {
            let _ = stale.remove_attribute("hidden");
        }
    });
    w.set_interval_with_callback_and_timeout_and_arguments_0(timer.as_ref().unchecked_ref(), 15_000)?;
    timer.forget();
    Ok(())
}

pub(super) fn setup(doc: &Document) -> Result {
    if let Some(note) = doc.get_element_by_id("privacy-note")
        && let Some(button) = note.query_selector("button")?
    {
        button.remove_attribute("hidden")?;
        let page = doc.clone();
        listen(&button, "click", move |_: Event| {
            if let Some(name) = note.get_attribute("data-cookie")
                && name.starts_with("tempo-texte-vu_")
                && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                && let Some(version) = note.get_attribute("data-version")
                && let Some(html) = page.dyn_ref::<web_sys::HtmlDocument>()
            {
                let secure = if window()?.location().protocol()? == "https:" { "; Secure" } else { "" };
                let value: String = js_sys::encode_uri_component(&version).into();
                let _ = html.set_cookie(&format!("{name}={value}; Path=/; Max-Age=31536000; SameSite=Lax{secure}"));
            }
            note.remove();
            if let Some(next) = page.query_selector("main .calfilters select")?.or(page.query_selector("main h1")?) {
                next.dyn_into::<web_sys::HtmlElement>()?.focus()?;
            }
            Ok(())
        })?;
    }
    let board = doc.get_element_by_id("team-now").is_some();
    if !board && doc.get_element_by_id("clock").is_none() {
        return Ok(());
    }
    estimates(doc)?;
    let state = Rc::new(State::default());
    if let Some(form) = doc.get_element_by_id("punch") {
        let f = form.clone().dyn_into::<HtmlFormElement>()?;
        let (page, s) = (doc.clone(), state.clone());
        listen(&form, "click", move |e: Event| {
            let button = e.target().ok_or(JsValue::NULL)?.dyn_into::<Element>()?;
            if button.get_attribute("name").as_deref() != Some("kind") {
                return Ok(());
            }
            e.prevent_default();
            if s.pending.borrow().is_some() {
                return Ok(());
            }
            let values = FormData::new_with_form(&f)?;
            let params = UrlSearchParams::new()?;
            for key in ["teamId", "operation", "eventId", "snapshotToken"] {
                params.append(key, &values.get(key).as_string().ok_or(JsValue::NULL)?);
            }
            params.append("kind", &button.get_attribute("value").ok_or(JsValue::NULL)?);
            *s.pending.borrow_mut() = Some(params);
            submit(&page, &s)
        })?;
        let (page, s) = (doc.clone(), state.clone());
        let again = element(doc, "replay")?;
        listen(&again, "click", move |_: Event| submit(&page, &s))?;
    }
    let edited = state.clone();
    listen(doc, "input", move |_: Event| {
        edited.edited.set(true);
        Ok(())
    })?;
    let w = window()?;
    let refresh_now = {
        let (page, s) = (doc.clone(), state.clone());
        move |_: Event| refresh(&page, &s)
    };
    listen(&w, "focus", refresh_now.clone())?;
    listen(doc, "visibilitychange", refresh_now)?;
    let page = doc.clone();
    let timer = Closure::<dyn FnMut()>::new(move || {
        let _ = refresh(&page, &state);
    });
    w.set_interval_with_callback_and_timeout_and_arguments_0(timer.as_ref().unchecked_ref(), 60000)?;
    timer.forget();
    Ok(())
}
