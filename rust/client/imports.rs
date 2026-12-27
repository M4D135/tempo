//! Conserver la sélection dans la page le temps des aperçus. Chaque requête
//! renvoie le fichier complet au serveur, qui vérifie son empreinte et les droits.
//! La confirmation reste un envoi natif, sans tentative automatique.
use super::*;
use wasm_bindgen_futures::{JsFuture, spawn_local};
use web_sys::{
    DomParser, FileList, FormData, HtmlFormElement, HtmlInputElement, RequestInit, RequestMode, RequestRedirect,
    Response, SubmitEvent, SupportedType,
};

const FILE: &str = "input[type=file][name=file]";

pub(super) fn setup(doc: &Document) -> Result {
    let Some(form) = doc.query_selector("form.import")? else { return Ok(()) };
    let main = form.closest("main")?.ok_or(JsValue::NULL)?;
    let panel = main.clone();
    listen(&main, "submit", move |event: SubmitEvent| {
        let Some(form) = event.target().and_then(|el| el.dyn_into::<HtmlFormElement>().ok()) else { return Ok(()) };
        if !form.matches("form.import")? {
            return Ok(());
        }
        if panel.has_attribute("aria-busy") {
            event.prevent_default();
            return Ok(());
        }
        let Some(button) = event.submitter() else { return Ok(()) };
        let Some(action) = button.get_attribute("value") else { return Ok(()) };
        if !matches!(action.as_str(), "inspect" | "preview") {
            return Ok(());
        }
        let path = form.get_attribute("action").ok_or(JsValue::NULL)?;
        if !matches!(path.as_str(), "/admin/import-planning" | "/admin/import-utilisateurs") {
            return Ok(());
        }
        let input = form.query_selector(FILE)?.ok_or(JsValue::NULL)?.dyn_into::<HtmlInputElement>()?;
        let files = input.files().ok_or(JsValue::NULL)?;
        let data = FormData::new_with_form(&form)?;
        data.append_with_str("action", &action)?;
        let status = match form.query_selector("[role=status]")? {
            Some(el) => el,
            None => {
                let el = form.owner_document().ok_or(JsValue::NULL)?.create_element("p")?;
                el.set_attribute("role", "status")?;
                form.append_child(&el)?;
                el
            }
        };
        status.set_text_content(Some("Analyse en cours…"));
        panel.set_attribute("aria-busy", "true")?;
        button.set_attribute("disabled", "")?;
        event.prevent_default();
        let panel = panel.clone();
        spawn_local(async move {
            let result = preview(&panel, &path, &data, &files).await;
            let _ = panel.remove_attribute("aria-busy");
            let _ = button.remove_attribute("disabled");
            if let Err(e) = result {
                status.set_text_content(Some(
                    &e.as_string().unwrap_or_else(|| "Analyse impossible. Vérifiez le fichier et réessayez.".into()),
                ));
            }
        });
        Ok(())
    })
}

async fn preview(panel: &Element, path: &str, data: &FormData, files: &FileList) -> Result {
    let init = RequestInit::new();
    init.set_method("POST");
    init.set_body(data);
    init.set_mode(RequestMode::SameOrigin);
    init.set_redirect(RequestRedirect::Error);
    let response: Response =
        JsFuture::from(web_sys::window().ok_or(JsValue::NULL)?.fetch_with_str_and_init(path, &init))
            .await?
            .dyn_into()?;
    let text = JsFuture::from(response.text()?).await?.as_string().ok_or(JsValue::NULL)?;
    if !response.ok() {
        let problem: serde_json::Value = serde_json::from_str(&text).map_err(|_| JsValue::NULL)?;
        return Err(problem["detail"].as_str().map(JsValue::from_str).unwrap_or(JsValue::NULL));
    }
    let next = DomParser::new()?.parse_from_string(&text, SupportedType::TextHtml)?;
    let content = element(&next, "contenu")?;
    let title = content.query_selector("h1")?.ok_or(JsValue::NULL)?.dyn_into::<web_sys::HtmlElement>()?;
    let fields = content.query_selector_all("form.import input[type=file][name=file]")?;
    for i in 0..fields.length() {
        let input = fields.get(i).ok_or(JsValue::NULL)?.dyn_into::<HtmlInputElement>()?;
        input.set_files(Some(files));
        if input.files().is_some_and(|f| f.length() == 1)
            && let Some(label) = input.closest("label")?
        {
            label.set_attribute("hidden", "")?;
        }
    }
    let document = panel.owner_document().ok_or(JsValue::NULL)?;
    document.set_title(&next.title());
    panel.replace_children_with_node_0();
    while let Some(child) = content.first_child() {
        panel.append_child(&child)?;
    }
    title.set_tab_index(-1);
    title.focus()?;
    title.scroll_into_view();
    Ok(())
}
