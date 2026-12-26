//! Améliorations progressives de l’interface HTML de Tempo.
use wasm_bindgen::{JsCast, prelude::*};
use web_sys::{Document, Element, Event, EventTarget};
type Result<T = ()> = std::result::Result<T, JsValue>;

fn listen<T: JsCast + 'static>(
    target: &EventTarget,
    name: &str,
    mut handler: impl FnMut(T) -> Result + 'static,
) -> Result {
    let f = Closure::<dyn FnMut(Event)>::new(move |event: Event| {
        if let Ok(value) = event.dyn_into::<T>() {
            let _ = handler(value);
        }
    });
    target.add_event_listener_with_callback(name, f.as_ref().unchecked_ref())?;
    f.forget();
    Ok(())
}
fn scheme(document: &Document, button: &Element, dark: bool) -> Result {
    let root = document.document_element().ok_or(JsValue::NULL)?;
    let color = if dark { "dark" } else { "light" };
    root.set_attribute("data-scheme", color)?;
    button.set_attribute("aria-label", if dark { "Passer en mode clair" } else { "Passer en mode sombre" })?;
    button.set_text_content(Some(if dark { "☀" } else { "☾" }));
    button.remove_attribute("hidden")?;
    let images = document.query_selector_all("img[data-capture]")?;
    for n in 0..images.length() {
        let el = images.get(n).ok_or(JsValue::NULL)?.dyn_into::<Element>()?;
        if let Some(name) = el.get_attribute("data-capture")
            && matches!(name.as_str(), "attendance" | "team-setup" | "team-planning")
        {
            let path = format!("/screenshots/{name}-{color}.jpg");
            if el.get_attribute("src").as_deref() != Some(&path) {
                el.set_attribute("src", &path)?;
            }
        }
    }
    Ok(())
}
#[wasm_bindgen(start)]
pub fn start() -> Result {
    let win = web_sys::window().ok_or(JsValue::NULL)?;
    let document = win.document().ok_or(JsValue::NULL)?;
    let root = document.document_element().ok_or(JsValue::NULL)?;
    if let Some(button) = document.query_selector("button.scheme")? {
        let storage = win.local_storage().ok().flatten();
        let dark = storage.as_ref().and_then(|s| s.get_item("tempo-theme").ok().flatten()).as_deref() != Some("light");
        scheme(&document, &button, dark)?;
        let doc = document.clone();
        let target = button.clone();
        listen(&button, "click", move |_: Event| {
            let dark =
                doc.document_element().ok_or(JsValue::NULL)?.get_attribute("data-scheme").as_deref() != Some("dark");
            scheme(&doc, &target, dark)?;
            if let Some(s) = &storage {
                let _ = s.set_item("tempo-theme", if dark { "dark" } else { "light" });
            }
            Ok(())
        })?;
    }
    for (name, attribute) in [("theme", "data-theme"), ("police", "data-font")] {
        if let Some(select) = document.query_selector(&format!("#apparence select[name={name}]"))? {
            let html = root.clone();
            let input = select.clone().dyn_into::<web_sys::HtmlSelectElement>()?;
            listen(&select, "change", move |_: Event| html.set_attribute(attribute, &input.value()))?;
        }
    }
    if let Some(trigger) = document.query_selector(".mobilebar button")? {
        let more = element(&document, "more-nav")?.dyn_into::<web_sys::HtmlDialogElement>()?;
        listen(&trigger, "click", move |_: Event| more.show_modal())?;
    }
    forms::setup(&document)?;
    shorten::setup(&document)?;
    clock::setup(&document)?;
    wizard::setup(&document)?;
    calendar::setup(&document)?;
    palette::setup(&document)?;
    root.set_attribute("data-tempo", "ready")
}
mod calendar;
mod clock;
mod forms;
mod palette;
mod shorten;
mod wizard;
fn element(doc: &Document, id: &str) -> Result<Element> {
    doc.get_element_by_id(id).ok_or(JsValue::NULL)
}

async fn post(path: &str, data: &web_sys::UrlSearchParams) -> Result<(u16, serde_json::Value)> {
    use wasm_bindgen_futures::JsFuture;
    use web_sys::{Request, RequestInit, Response};
    let init = RequestInit::new();
    init.set_method("POST");
    init.set_body(data);
    let req = Request::new_with_str_and_init(path, &init)?;
    req.headers().set("Accept", "application/json")?;
    let response: Response =
        JsFuture::from(web_sys::window().ok_or(JsValue::NULL)?.fetch_with_request(&req)).await?.dyn_into()?;
    let status = response.status();
    if status == 401 {
        return Ok((status, serde_json::Value::Null));
    }
    let raw = JsFuture::from(response.text()?).await?.as_string().ok_or(JsValue::NULL)?;
    let value = serde_json::from_str(&raw).map_err(|_| JsValue::NULL)?;
    Ok((status, value))
}
