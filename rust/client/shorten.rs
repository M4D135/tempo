//! L'action reste un formulaire classique si le navigateur n'a pas chargé le module.
use super::*;
use wasm_bindgen_futures::spawn_local;
use web_sys::{
    FormData, HtmlButtonElement, HtmlDialogElement, HtmlFormElement, HtmlInputElement, HtmlSelectElement,
    UrlSearchParams,
};

pub(super) fn setup(doc: &Document) -> Result {
    let Some(open) = doc.get_element_by_id("shorten-open") else { return Ok(()) };
    let dialog = element(doc, "shorten")?.dyn_into::<HtmlDialogElement>()?;
    let form = element(doc, "shorten-form")?.dyn_into::<HtmlFormElement>()?;
    let date = element(doc, "shorten-date")?.dyn_into::<HtmlInputElement>()?;
    let part = element(doc, "shorten-part")?.dyn_into::<HtmlSelectElement>()?;
    let submit = element(doc, "shorten-submit")?.dyn_into::<HtmlButtonElement>()?;
    let error = element(doc, "shorten-error")?;
    let (d, p, button, notice) = (date.clone(), part.clone(), submit.clone(), error.clone());
    let morning = form.get_attribute("data-part").as_deref() == Some("MORNING");
    let edit = move |_: Event| {
        let v = d.value();
        let same = v == d.max() && (morning || p.value() != "MORNING");
        button.set_disabled(d.disabled() || v.is_empty() || same);
        notice.set_attribute("hidden", "")
    };
    listen(&date, "input", edit.clone())?;
    listen(&part, "change", edit)?;
    let target = form.clone();
    listen(&form, "submit", move |event: Event| {
        event.prevent_default();
        if submit.disabled() {
            return Ok(());
        }
        let params = UrlSearchParams::new()?;
        let data = FormData::new_with_form(&target)?;
        for k in ["action", "version", "newEndDate", "newEndPart"] {
            params.append(k, &data.get(k).as_string().ok_or(JsValue::NULL)?)
        }
        let path = target.get_attribute("action").ok_or(JsValue::NULL)?;
        if !path.starts_with("/demandes/") || !path.ends_with("/raccourcir") {
            return Ok(());
        }
        let (button, notice, d, p) = (submit.clone(), error.clone(), date.clone(), part.clone());
        d.set_disabled(true);
        p.set_disabled(true);
        button.set_disabled(true);
        notice.set_attribute("hidden", "")?;
        spawn_local(async move {
            let answer = post(&path, &params).await;
            let detail = match &answer {
                Ok((200, data)) if data["ok"] == true => {
                    if let Some(win) = web_sys::window() {
                        let _ = win.location().reload();
                    }
                    return;
                }
                Ok((401, _)) => "Votre session a expiré. Reconnectez-vous.",
                Ok((_, data)) => data["detail"].as_str().unwrap_or("Vérifiez les dates proposées."),
                _ => "La confirmation n’est pas arrivée. Vérifiez la demande avant de réessayer.",
            };
            notice.set_text_content(Some(detail));
            let _ = notice.remove_attribute("hidden");
            d.set_disabled(false);
            p.set_disabled(false);
            button.set_disabled(false);
        });
        Ok(())
    })?;
    form.set_no_validate(true);
    element(doc, "shorten-fields")?.append_child(&form)?;
    element(doc, "shorten-fallback")?.remove();
    listen(&open, "click", move |_: Event| dialog.show_modal())?;
    open.remove_attribute("hidden")
}
