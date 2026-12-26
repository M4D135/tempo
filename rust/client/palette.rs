use super::*;
use std::cell::Cell;
use wasm_bindgen_futures::{JsFuture, spawn_local};
use web_sys::{
    HtmlDialogElement, HtmlElement, HtmlInputElement, KeyboardEvent, Request, RequestInit, Response, UrlSearchParams,
};

thread_local! {static GENERATION:Cell<u64>=const{Cell::new(0)};}
fn elements(doc: &Document, s: &str) -> Result<Vec<HtmlElement>> {
    let found = doc.query_selector_all(s)?;
    Ok((0..found.length()).filter_map(|i| found.get(i)?.dyn_into().ok()).collect())
}
fn active(doc: &Document, delta: i32, scroll: bool) -> Result {
    let items = elements(doc, "#results [role=option]:not([hidden])")?;
    let input = element(doc, "query")?;
    let count = items.len();
    element(doc, "matches")?.set_text_content(Some(&match count {
        0 => "Aucun résultat".to_owned(),
        1 => "1 résultat".to_owned(),
        n => format!("{n} résultats"),
    }));
    if count == 0 {
        return input.remove_attribute("aria-activedescendant");
    }
    let current = items.iter().position(|v| v.get_attribute("aria-selected").as_deref() == Some("true")).unwrap_or(0);
    let next = if delta == 0 { 0 } else { (current as i32 + delta).rem_euclid(count as i32) as usize };
    for (i, item) in items.iter().enumerate() {
        let id = format!("cmd-{i}");
        if item.id().is_empty() || item.id().starts_with("cmd-") {
            item.set_id(&id)
        }
        item.set_attribute("aria-selected", if i == next { "true" } else { "false" })?;
        if i == next {
            input.set_attribute("aria-activedescendant", &item.id())?;
            if scroll {
                item.scroll_into_view_with_bool(delta < 0);
            }
        }
    }
    Ok(())
}
async fn people(doc: Document, q: String, id: u64) -> Result {
    let window = web_sys::window().ok_or(JsValue::NULL)?;
    if !GENERATION.with(|g| g.get() == id) {
        return Ok(());
    }
    let body = UrlSearchParams::new()?;
    body.append("q", &q);
    let init = RequestInit::new();
    init.set_method("POST");
    init.set_body(&body);
    let request = Request::new_with_str_and_init("/api/v1/me/search", &init)?;
    let response: Response = JsFuture::from(window.fetch_with_request(&request)).await?.dyn_into()?;
    if !response.ok() {
        return Ok(());
    }
    let results = JsFuture::from(response.json()?).await?;
    if !GENERATION.with(|g| g.get() == id) || !js_sys::Array::is_array(&results) {
        return Ok(());
    }
    let parent = element(&doc, "people")?;
    let selected = doc.query_selector("#results [aria-selected=true]:not([hidden])")?;
    for person in js_sys::Array::from(&results).iter().take(6) {
        let s = |k: &str| js_sys::Reflect::get(&person, &k.into()).ok()?.as_string();
        let Some(url) = s("url").filter(|p| p.starts_with("/calendrier?equipe=")) else { continue };
        let Some(mut label) = s("name") else { continue };
        if let Some(team) = s("team") {
            label.push_str(" · ");
            label.push_str(&team)
        }
        let item = doc.create_element("a")?;
        item.set_attribute("href", &url)?;
        item.set_attribute("role", "option")?;
        item.set_attribute("tabindex", "-1")?;
        if let Some(path) = s("image").filter(|p| p.starts_with("/avatars/")) {
            let img = doc.create_element("img")?;
            for (k, v) in [("alt", ""), ("width", "26"), ("height", "26"), ("src", path.as_str())] {
                img.set_attribute(k, v)?;
            }
            item.append_child(&img)?;
        } else if let Some(icon) = s("emoji") {
            label = format!("{icon} {label}")
        }
        let text = doc.create_element("span")?;
        text.set_text_content(Some(&label));
        item.append_child(&text)?;
        parent.append_child(&item)?;
    }
    active(&doc, 0, false)?;
    if let Some(el) = selected
        && let Some(i) =
            elements(&doc, "#results [role=option]:not([hidden])")?.iter().position(|v| v.is_same_node(Some(&el)))
    {
        active(&doc, i as i32, false)?;
    }
    Ok(())
}
fn filter(doc: &Document, q: &str) -> Result {
    let q = q.trim().to_lowercase();
    element(doc, "people")?.set_text_content(None);
    let id = GENERATION.with(|g| {
        g.set(g.get() + 1);
        g.get()
    });
    for item in elements(doc, "#results > [role=option]")? {
        item.set_hidden(!item.text_content().unwrap_or_default().to_lowercase().contains(&q));
        item.remove_attribute("aria-selected")?;
        if item.id().starts_with("cmd-") {
            item.remove_attribute("id")?
        }
    }
    element(doc, "results")?.set_scroll_top(0);
    active(doc, 0, false)?;
    if q.chars().count() >= 2 {
        let doc = doc.clone();
        let handler = Closure::once_into_js(move || {
            spawn_local(async move {
                let _ = people(doc, q, id).await;
            })
        });
        web_sys::window()
            .ok_or(JsValue::NULL)?
            .set_timeout_with_callback_and_timeout_and_arguments_0(handler.unchecked_ref(), 180)?;
    }
    Ok(())
}
pub(super) fn setup(doc: &Document) -> Result {
    let Some(trigger) = doc.query_selector("button.find")? else { return Ok(()) };
    let trigger: HtmlElement = trigger.dyn_into()?;
    let dialog: HtmlDialogElement = element(doc, "palette")?.dyn_into()?;
    let query: HtmlInputElement = element(doc, "query")?.dyn_into()?;
    let open = {
        let (doc, d, q) = (doc.clone(), dialog.clone(), query.clone());
        move || {
            q.set_value("");
            d.show_modal()?;
            q.focus()?;
            filter(&doc, "")
        }
    };
    let show = open.clone();
    listen(&trigger, "click", move |_: Event| show())?;
    let back = trigger.clone();
    listen(&dialog, "close", move |_: Event| {
        GENERATION.with(|g| g.set(g.get() + 1));
        back.focus()
    })?;
    let (page, input) = (doc.clone(), query.clone());
    listen(&query, "input", move |_: Event| filter(&page, &input.value()))?;
    let page = doc.clone();
    let d = dialog.clone();
    let switch = element(doc, "switch-theme")?;
    listen(&switch, "click", move |_: Event| {
        d.close();
        if let Some(b) = page.query_selector("button.scheme")? {
            b.dyn_into::<HtmlElement>()?.click();
        }
        Ok(())
    })?;
    let page = doc.clone();
    listen(doc, "keydown", move |e: KeyboardEvent| {
        if e.is_composing() {
            return Ok(());
        }
        let k = e.key();
        if (e.meta_key() || e.ctrl_key()) && k.eq_ignore_ascii_case("k") {
            e.prevent_default();
            if dialog.open() {
                dialog.close();
                return Ok(());
            }
            return open();
        }
        if !dialog.open() {
            return Ok(());
        }
        match k.as_str() {
            "ArrowUp" | "ArrowDown" => {
                e.prevent_default();
                active(&page, if k == "ArrowUp" { -1 } else { 1 }, true)?;
            }
            "Tab" => {
                e.prevent_default();
                query.focus()?;
            }
            "Enter" => {
                e.prevent_default();
                if let Some(item) = page.query_selector("#results [aria-selected=true]:not([hidden])")? {
                    item.dyn_into::<HtmlElement>()?.click();
                }
            }
            "Escape" => {
                e.prevent_default();
                dialog.close();
            }
            _ => (),
        }
        Ok(())
    })?;
    trigger.set_hidden(false);
    Ok(())
}
