use super::*;
use wasm_bindgen_futures::spawn_local;
use web_sys::UrlSearchParams;

// web-sys ne renvoie pas la promesse de ces deux méthodes. Lancer l’appel
// pendant le clic et attendre sa réponse sans anticiper fullscreenchange.
// Un refus du navigateur doit laisser le bouton dans son état courant.
fn fullscreen(target: &JsValue, method: &str) -> Result {
    let action = js_sys::Reflect::get(target, &method.into())?.dyn_into::<js_sys::Function>()?;
    let result = action.call0(target)?;
    if let Ok(promise) = result.dyn_into::<js_sys::Promise>() {
        spawn_local(async move {
            let _ = wasm_bindgen_futures::JsFuture::from(promise).await;
        });
    }
    Ok(())
}

pub(super) fn setup(doc: &Document) -> Result {
    if let Some(print) = doc.get_element_by_id("print-page") {
        print.remove_attribute("hidden")?;
        listen(&print, "click", move |_: Event| web_sys::window().ok_or(JsValue::NULL)?.print())?;
    }
    if let Some(select) = doc.get_element_by_id("environment") {
        let picker = select.clone().dyn_into::<web_sys::HtmlSelectElement>()?;
        let form = picker.form().ok_or(JsValue::NULL)?;
        listen(&select, "change", move |_: Event| {
            let target = picker.value();
            if matches!(target.as_str(), "prod" | "dev" | "staging") {
                form.set_action(&format!("/__tempo/environment/{target}"));
                form.request_submit()?;
            }
            Ok(())
        })?;
        doc.get_element_by_id("environment-control").ok_or(JsValue::NULL)?.remove_attribute("hidden")?;
        doc.get_element_by_id("environment-fallback").ok_or(JsValue::NULL)?.set_attribute("hidden", "")?;
    }
    if let Some(full) = doc.get_element_by_id("fullscreen").filter(|_| doc.fullscreen_enabled()) {
        full.remove_attribute("hidden")?;
        let d = doc.clone();
        listen(&full, "click", move |_: Event| {
            if d.fullscreen_element().is_some() {
                fullscreen(&d, "exitFullscreen")?;
            } else if let Some(target) = d.get_element_by_id("calendrier-surface").or_else(|| d.document_element()) {
                fullscreen(&target, "requestFullscreen")?;
            }
            Ok(())
        })?;
        let d = doc.clone();
        listen(doc, "fullscreenchange", move |_: Event| {
            let active = d.fullscreen_element().is_some();
            let title = if active { "Quitter le plein écran" } else { "Plein écran" };
            full.set_attribute("title", title)?;
            full.set_attribute("aria-label", title)?;
            full.set_attribute("aria-pressed", if active { "true" } else { "false" })
        })?;
    }
    if let Some(fold) = doc.get_element_by_id("fold-nav") {
        fold.remove_attribute("hidden")?;
        let shell = doc.query_selector(".shell")?.ok_or(JsValue::NULL)?;
        let button = fold.clone();
        listen(&fold, "click", move |_: Event| {
            let collapse = !shell.has_attribute("data-collapsed");
            if collapse {
                shell.set_attribute("data-collapsed", "true")?
            } else {
                shell.remove_attribute("data-collapsed")?
            }
            button.set_attribute("aria-expanded", if collapse { "false" } else { "true" })?;
            let label = if collapse { "Déployer" } else { "Replier" };
            button.set_attribute("title", &format!("{label} le menu"))?;
            if let Some(span) = button.query_selector("span")? {
                span.set_text_content(Some(label))
            }
            let data = UrlSearchParams::new()?;
            data.set("action", "fold");
            data.set("sidebar", if collapse { "collapsed" } else { "expanded" });
            let b = button.clone();
            b.set_attribute("disabled", "")?;
            spawn_local(async move {
                let result = post("/profil/navigation", &data).await;
                let _ = b.remove_attribute("disabled");
                if !matches!(result, Ok((200, _))) {
                    let _ = b.set_attribute("title", "Préférence du menu non enregistrée. Réessayez.");
                }
            });
            Ok(())
        })?;
    }
    Ok(())
}
