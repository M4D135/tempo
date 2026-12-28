//! Filtres et saisie progressive des périodes. L’autorité reste la transaction serveur.
use super::*;
use web_sys::{FormData, HtmlFormElement, HtmlInputElement, HtmlSelectElement, UrlSearchParams};

fn one(e: &Element, sel: &str) -> Result<Element> {
    e.query_selector(sel)?.ok_or(JsValue::NULL)
}
fn input(e: &Element, sel: &str) -> Result<HtmlInputElement> {
    one(e, sel)?.dyn_into().map_err(Into::into)
}
fn matching(e: &Element, sel: &str) -> Result<Vec<Element>> {
    let nodes = e.query_selector_all(sel)?;
    Ok((0..nodes.length()).filter_map(|i| nodes.get(i)?.dyn_into::<Element>().ok()).collect())
}
fn visible(e: &Element, show: bool) -> Result {
    e.toggle_attribute_with_force("hidden", !show)?;
    Ok(())
}
fn filter(root: &Element) -> Result {
    let name = settings::search_name(&input(root, "#qualification-search")?.value());
    let selected = one(root, "#qualification-filter")?.dyn_into::<HtmlSelectElement>()?.value();
    let mut found = false;
    for card in matching(root, ".qualification")? {
        let included = (selected == "all" || card.get_attribute("data-status").as_deref() == Some(&selected))
            && settings::search_name(&card.get_attribute("data-search").unwrap_or_default()).contains(&name);
        visible(&card, included)?;
        found |= included;
    }
    visible(&one(root, "#qualification-empty")?, !found)
}
fn refresh(form: &Element) -> Result {
    let unlimited = input(form, "[name=unbounded]")?.checked();
    visible(&one(form, ".period-editor")?, !unlimited)?;
    let rows = matching(form, ".validity-period")?;
    for (i, row) in rows.iter().enumerate() {
        let remove = one(row, "[data-remove-period]")?;
        remove.set_text_content(Some(&format!("Retirer la période {}", i + 1)));
        visible(&remove, true)?;
    }
    visible(&one(form, ".no-period")?, rows.is_empty())?;
    let add = one(form, "[data-add-period]")?;
    add.toggle_attribute_with_force("disabled", rows.len() >= 50)?;
    visible(&add, true)
}
fn append(form: &Element, model: &Element, today: &str) -> Result {
    let rows = one(form, ".periods")?;
    if rows.query_selector_all(".validity-period")?.length() >= 50 {
        return Ok(());
    }
    let row = model.clone_node_with_deep(true)?.dyn_into::<Element>()?;
    let start = input(&row, "[name=startsOn]")?;
    let last = rows
        .query_selector(".validity-period:last-child [name=endsOn]")?
        .and_then(|el| el.dyn_into::<HtmlInputElement>().ok())
        .map(|e| e.value_as_number())
        .filter(|v| v.is_finite());
    // Un contrôle de date exprime un jour civil à minuit UTC.
    if let Some(end) = last {
        start.set_value_as_number(end + 86_400_000.)
    } else {
        start.set_value(today)
    }
    rows.append_child(&row)?;
    start.focus()?;
    Ok(())
}
fn parameters(form: &HtmlFormElement) -> Result<UrlSearchParams> {
    let data = FormData::new_with_form(form)?;
    let params = UrlSearchParams::new()?;
    for key in ["action", "skillId", "userId", "expectedVersion", "unbounded", "startsOn", "endsOn"] {
        for value in data.get_all(key) {
            params.append(key, &value.as_string().ok_or(JsValue::NULL)?)
        }
    }
    Ok(params)
}
fn changed(form: &HtmlFormElement, baseline: &str) -> Result {
    refresh(form)?;
    let dirty = parameters(form)?.to_string().as_string().as_deref() != Some(baseline);
    form.toggle_attribute_with_force("data-dirty", dirty)?;
    one(form, "[type=submit]")?.toggle_attribute_with_force("disabled", !dirty)?;
    visible(&one(form, ".validity-result")?, false)
}
fn editor(form: HtmlFormElement, model: Element, today: String) -> Result {
    for line in matching(&form, ".manual-periods")? {
        line.remove()
    }
    let baseline = parameters(&form)?.to_string().as_string().ok_or(JsValue::NULL)?;
    changed(&form, &baseline)?;
    let f = form.clone();
    let initial = baseline.clone();
    listen(&form, "input", move |_: Event| changed(&f, &initial))?;
    let f = form.clone();
    listen(&form, "click", move |ev: Event| {
        let target = ev.target().ok_or(JsValue::NULL)?.dyn_into::<Element>()?;
        if target.has_attribute("data-remove-period") {
            target.closest(".validity-period")?.ok_or(JsValue::NULL)?.remove();
        } else if target.has_attribute("data-add-period") {
            append(&f, &model, &today)?;
        } else {
            return Ok(());
        }
        changed(&f, &baseline)
    })?;
    let f = form.clone();
    listen(&form, "submit", move |ev: Event| {
        ev.prevent_default();
        if f.has_attribute("aria-busy") || !f.has_attribute("data-dirty") {
            return Ok(());
        }
        let params = parameters(&f)?;
        let result = one(&f, ".validity-result")?;
        let controls = matching(&f, "input:enabled,button:enabled")?;
        f.set_attribute("aria-busy", "true")?;
        for c in &controls {
            c.set_attribute("disabled", "")?
        }
        visible(&result, true)?;
        result.set_text_content(Some("Enregistrement en cours…"));
        let target = f.clone();
        wasm_bindgen_futures::spawn_local(async move {
            let reply = post("/admin/competences", &params).await;
            let _ = target.remove_attribute("aria-busy");
            for c in controls {
                let _ = c.remove_attribute("disabled");
            }
            let fallback =
                "La réponse n’a pas été confirmée. Rechargez pour vérifier la qualification avant de recommencer.";
            match reply {
                Ok((200, v)) if v["saved"] == true => {
                    let _ = target.remove_attribute("data-dirty");
                    result.set_text_content(Some("Validité enregistrée."));
                    if let Ok(button) = one(&target, "[type=submit]") {
                        let _ = button.set_attribute("disabled", "");
                    }
                    if let (Some(win), Ok(Some(card))) = (web_sys::window(), target.closest(".qualification")) {
                        let _ = win.location().set_hash(&card.id());
                        let _ = win.location().reload();
                    }
                }
                Ok((401, _)) => result.set_text_content(Some("Session expirée. Reconnectez-vous.")),
                Ok((_, v)) => result.set_text_content(Some(v["detail"].as_str().unwrap_or(fallback))),
                Err(_) => result.set_text_content(Some(fallback)),
            }
        });
        Ok(())
    })
}
pub(super) fn setup(doc: &Document) -> Result {
    let Some(root) = doc.get_element_by_id("qualifications") else { return Ok(()) };
    let model = one(&root, "#period-model .validity-period")?;
    let today = root.get_attribute("data-today").ok_or(JsValue::NULL)?;
    for el in matching(&root, "form.validity-editor")? {
        editor(el.dyn_into()?, model.clone(), today.clone())?;
    }
    for id in ["qualification-filter", "qualification-search"] {
        let r = root.clone();
        listen(&element(doc, id)?.into(), "input", move |_: Event| filter(&r))?;
    }
    let win = web_sys::window().ok_or(JsValue::NULL)?;
    if let Some(id) = win.location().hash()?.strip_prefix("#qualification-")
        && let Some(card) = doc.get_element_by_id(&format!("qualification-{id}"))
        && card.class_list().contains("qualification")
    {
        one(&card, "details")?.set_attribute("open", "")?;
    }
    visible(&one(&root, ".validity-filters")?, true)?;
    filter(&root)?;
    listen(&win, "beforeunload", move |event: Event| {
        if root.query_selector("[data-dirty]")?.is_some() {
            event.prevent_default()
        }
        Ok(())
    })
}
