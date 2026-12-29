use super::*;
use web_sys::{HtmlElement, HtmlSelectElement, KeyboardEvent, PointerEvent};
fn target(e: &Event) -> Option<Element> {
    e.target()?.dyn_into().ok()
}

fn navigate(e: KeyboardEvent) -> Result {
    let Some(node) = target(&e) else { return Ok(()) };
    let (parent, selector, step) = if node.has_attribute("data-date") {
        (".months,.fullmonth", "a[data-date]", 7)
    } else if node.get_attribute("role").as_deref() == Some("tab") {
        ("[role=tablist]", "a", 1)
    } else {
        return Ok(());
    };
    let Some(parent) = node.closest(parent)? else { return Ok(()) };
    let nodes = parent.query_selector_all(selector)?;
    let Some(i) = (0..nodes.length()).find(|&n| nodes.get(n).is_some_and(|p| node.is_same_node(Some(&p)))) else {
        return Ok(());
    };
    let next = match e.key().as_str() {
        "ArrowUp" => i.saturating_sub(step),
        "ArrowDown" => i + step,
        "ArrowLeft" => i.saturating_sub(1),
        "ArrowRight" => i + 1,
        "Home" => 0,
        "End" => nodes.length() - 1,
        _ => return Ok(()),
    };
    e.prevent_default();
    if let Some(item) = nodes.get(next) {
        let button = item.dyn_into::<HtmlElement>()?;
        button.focus()?;
        if selector == "a" {
            button.click();
        }
    }
    Ok(())
}
#[derive(Clone)]
struct Range {
    row: Element,
    start: HtmlSelectElement,
    end: HtmlSelectElement,
    message: Element,
}
impl Range {
    fn pick(&self, first: &str, last: &str) -> Result {
        self.start.set_value(first);
        self.end.set_value(last);
        let a = self.start.selected_index();
        let b = self.end.selected_index();
        if a < 0 || b < 0 {
            return Ok(());
        }
        let (lo, hi) = (a.min(b) as u32, a.max(b) as u32);
        let buttons = self.row.query_selector_all("button[data-point]")?;
        for i in 0..buttons.length() {
            let button = buttons.get(i).ok_or(JsValue::NULL)?.dyn_into::<Element>()?;
            button.set_attribute("aria-pressed", if (lo..=hi).contains(&i) { "true" } else { "false" })?;
        }
        let label = |n| {
            buttons
                .get(n)
                .and_then(|b| b.dyn_into::<Element>().ok())
                .and_then(|el| el.get_attribute("aria-label"))
                .unwrap_or_default()
        };
        let text = if lo == hi { label(lo) } else { format!("Du {} au {}", label(lo), label(hi)) };
        self.message.set_text_content(Some(&text));
        Ok(())
    }
    fn setup(doc: &Document, row: Element) -> Result {
        let select = |s: &str| {
            doc.query_selector(s)?.ok_or(JsValue::NULL)?.dyn_into::<HtmlSelectElement>().map_err(JsValue::from)
        };
        let state = Self {
            row: row.clone(),
            start: select("#range select[name=debut]")?,
            end: select("#range select[name=fin]")?,
            message: element(doc, "range-status")?,
        };
        for field in [&state.start, &state.end] {
            let r = state.clone();
            listen(field, "change", move |_: Event| {
                r.row.remove_attribute("data-anchor")?;
                r.pick(&r.start.value(), &r.end.value())
            })?;
        }
        let r = state.clone();
        listen(&row, "pointerdown", move |e: PointerEvent| {
            if !e.is_primary() || e.button() != 0 {
                return Ok(());
            }
            if let Some(p) = target(&e).and_then(|b| b.get_attribute("data-point")) {
                r.row.set_attribute("data-drag", &p)?;
                r.row.set_attribute("data-id", &e.pointer_id().to_string())?;
                r.row.set_pointer_capture(e.pointer_id())?;
            }
            Ok(())
        })?;
        for name in ["pointermove", "pointerup", "pointercancel"] {
            let r = state.clone();
            let document = doc.clone();
            listen(&row, name, move |e: PointerEvent| {
                let Some(first) = r.row.get_attribute("data-drag") else { return Ok(()) };
                if r.row.get_attribute("data-id") != Some(e.pointer_id().to_string()) {
                    return Ok(());
                }
                let current = document
                    .element_from_point(e.client_x() as f32, e.client_y() as f32)
                    .and_then(|el| el.get_attribute("data-point"));
                if name == "pointermove" {
                    if let Some(last) = current
                        && first != last
                    {
                        r.row.set_attribute("data-moved", "1")?;
                        r.pick(&first, &last)?;
                    }
                    return Ok(());
                }
                r.row.remove_attribute("data-drag")?;
                let moved = r.row.has_attribute("data-moved");
                r.row.remove_attribute("data-moved")?;
                if name == "pointercancel" {
                    r.row.remove_attribute("data-anchor")?;
                    return Ok(());
                }
                if moved {
                    r.row.remove_attribute("data-anchor")?;
                    if let Some(last) = current {
                        r.pick(&first, &last)?;
                    }
                } else {
                    r.point(&first)?;
                }
                Ok(())
            })?;
        }
        let r = state.clone();
        listen(&row, "keydown", move |e: KeyboardEvent| {
            if matches!(e.key().as_str(), "Enter" | " ")
                && let Some(p) = target(&e).and_then(|el| el.get_attribute("data-point"))
            {
                e.prevent_default();
                r.point(&p)?;
            }
            Ok(())
        })?;
        row.remove_attribute("hidden")
    }
    fn point(&self, value: &str) -> Result {
        if let Some(first) = self.row.get_attribute("data-anchor") {
            self.row.remove_attribute("data-anchor")?;
            self.pick(&first, value)
        } else {
            self.row.set_attribute("data-anchor", value)?;
            self.pick(value, value)
        }
    }
}
// Le choix reste local, y compris si le navigateur refuse le stockage.
fn team_folds(calendar: &Element) -> Result {
    const KEY: &str = "tempo:calendrier:groupes-replies";
    let buttons = calendar.query_selector_all("button[data-calendar-group]")?;
    if buttons.length() == 0 {
        return Ok(());
    }
    let storage = web_sys::window().and_then(|w| w.local_storage().ok().flatten());
    let mut folded = storage
        .as_ref()
        .and_then(|s| s.get_item(KEY).ok().flatten())
        .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
        .unwrap_or_default();
    folded.truncate(200);
    let mut groups = Vec::new();
    for i in 0..buttons.length() {
        let button = buttons.get(i).ok_or(JsValue::NULL)?.dyn_into::<Element>()?;
        let id = button.get_attribute("data-calendar-group").ok_or(JsValue::NULL)?;
        button.remove_attribute("disabled")?;
        groups.push((id, button));
    }
    let toolbar = calendar.query_selector(".fold-groups")?;
    let render = move |folded: &[String], groups: &[(String, Element)]| -> Result {
        let mut count = 0;
        for (id, button) in groups {
            let closed = folded.contains(id);
            if closed {
                count += 1;
            }
            button.set_attribute("aria-expanded", if closed { "false" } else { "true" })?;
        }
        if let Some(bar) = &toolbar {
            bar.remove_attribute("hidden")?;
            for (action, disabled) in [("all", count == groups.len()), ("none", count == 0)] {
                if let Some(b) = bar.query_selector(&format!("[data-fold={action}]"))? {
                    b.toggle_attribute_with_force("disabled", disabled)?;
                }
            }
        }
        Ok(())
    };
    render(&folded, &groups)?;
    listen(calendar, "click", move |e: Event| {
        let Some(el) = target(&e) else { return Ok(()) };
        let Some(button) = el.closest("button[data-calendar-group],button[data-fold]")? else { return Ok(()) };
        let id = button.get_attribute("data-calendar-group");
        let collapse = button.get_attribute("data-fold").as_deref() == Some("all")
            || button.get_attribute("aria-expanded").as_deref() == Some("true");
        for (key, _) in &groups {
            if id.as_ref().is_some_and(|id| id != key) {
                continue;
            }
            folded.retain(|v| v != key);
            if collapse {
                folded.push(key.clone());
            }
        }
        render(&folded, &groups)?;
        if let Some(store) = &storage
            && let Ok(json) = serde_json::to_string(&folded[..folded.len().min(200)])
        {
            let _ = store.set_item(KEY, &json);
        }
        Ok(())
    })
}
pub(super) fn setup(doc: &Document) -> Result {
    let Some(calendar) = doc.get_element_by_id("calendrier-surface") else { return Ok(()) };
    team_folds(&calendar)?;
    share_button(doc)?;
    listen(doc, "keydown", navigate)?;
    if let Some(row) = doc.get_element_by_id("range-row") {
        Range::setup(doc, row)?;
    }
    // Afficher les filtres avant de calculer la position du jour courant.
    // La barre des équipes peut modifier la hauteur de la page.
    if let Some(form) = doc.get_element_by_id("cal-options") {
        if let Some(bar) = form.query_selector(".team-choices")?
            && let Some(picker) = form.query_selector("select[name=equipe]")?
        {
            let picker = picker.dyn_into::<HtmlSelectElement>()?;
            let parent = form.clone().dyn_into::<web_sys::HtmlFormElement>()?;
            listen(&bar, "click", move |e: Event| {
                if let Some(id) = target(&e).and_then(|b| b.get_attribute("data-team")) {
                    picker.set_value(&id);
                    parent.request_submit()?;
                }
                Ok(())
            })?;
            bar.remove_attribute("hidden")?;
        }
        let f = form.clone().dyn_into::<web_sys::HtmlFormElement>()?;
        listen(&form, "change", move |e: Event| {
            if let Some(el) = target(&e)
                && matches!(
                    el.get_attribute("name").as_deref(),
                    Some("affichage" | "periode" | "selection" | "equipe" | "filtre_nv")
                )
            {
                f.request_submit()?;
            }
            Ok(())
        })?;
    }
    if let Some(today) = calendar.query_selector("article[data-today]")? {
        let options = web_sys::ScrollIntoViewOptions::new();
        options.set_block(web_sys::ScrollLogicalPosition::Center);
        if web_sys::window().ok_or(JsValue::NULL)?.location().hash()?.is_empty()
            && doc.get_element_by_id("jour").is_none()
        {
            today.scroll_into_view_with_scroll_into_view_options(&options);
        }
        if let Some(link) = doc.get_element_by_id("list-today") {
            listen(&link, "click", move |e: Event| {
                let click = e.dyn_ref::<web_sys::MouseEvent>();
                if click.is_some_and(|c| c.ctrl_key() || c.meta_key() || c.shift_key() || c.alt_key()) {
                    return Ok(());
                }
                e.prevent_default();
                if let Some(date) = today.query_selector(".list-date a")? {
                    date.dyn_into::<HtmlElement>()?.focus()?;
                }
                today.scroll_into_view_with_scroll_into_view_options(&options);
                Ok(())
            })?;
        }
    }
    if let Some(today) = calendar.query_selector("table.cal th.today")?
        && let Some(viewport) = today.closest(".scroll")?
    {
        let sticky = today.parent_element().and_then(|row| row.first_element_child()).ok_or(JsValue::NULL)?;
        let table = today.closest("table")?.ok_or(JsValue::NULL)?.dyn_into::<HtmlElement>()?;
        let link = today.query_selector("a")?;
        let show_today = move || -> Result {
            // Les largeurs changent avec la période, le zoom et la marge du mode compact.
            table.style().remove_property("margin-inline-end")?;
            let end = viewport.scroll_width() - viewport.client_width();
            if end <= 0 {
                return Ok(());
            }
            let left = sticky.get_bounding_client_rect().right();
            let right = viewport.get_bounding_client_rect().left() + f64::from(viewport.client_width());
            let rect = today.get_bounding_client_rect();
            let context = ((right - left) / 4.0).min(rect.width() * 6.0).min((right - left - rect.width()).max(0.0));
            let current = f64::from(viewport.scroll_left());
            let limit = (rect.left() - context).min(left + f64::from(end) - current);
            // Commencer sur une vraie colonne, même en cas de première semaine partielle.
            let mut first = today.clone();
            while let Some(prev) = first.previous_element_sibling() {
                if prev == sticky || prev.get_bounding_client_rect().left() < limit - 0.5 {
                    break;
                }
                first = prev;
            }
            // Si le reliquat du mois précédent ne permet pas de lire son nom,
            // commencer sur la prochaine colonne entière, sans dépasser aujourd’hui.
            let labels = table.query_selector_all(".month-row th span")?;
            for i in 0..labels.length() {
                let Some(label) = labels.get(i).and_then(|n| n.dyn_into::<Element>().ok()) else { continue };
                let Some(month) = label.parent_element() else { continue };
                let edge = month.get_bounding_client_rect().right();
                let room = edge - first.get_bounding_client_rect().left();
                if room > 0.5 && room + 0.5 < label.get_bounding_client_rect().width() && edge <= rect.left() + 0.5 {
                    while first != today && first.get_bounding_client_rect().left() < edge - 0.5 {
                        let Some(next) = first.next_element_sibling() else { break };
                        first = next;
                    }
                    break;
                }
            }
            let delta = first.get_bounding_client_rect().left() - left;
            if current + delta > f64::from(end) {
                // Sans ce reliquat, le navigateur force le retour à une fraction de colonne.
                let margin = (right + delta - table.get_bounding_client_rect().right()).ceil();
                table.style().set_property("margin-inline-end", &format!("{margin}px"))?;
            }
            viewport.set_scroll_left((current + delta).max(0.0).round() as i32);
            Ok(())
        };
        if doc.get_element_by_id("jour").is_none() {
            show_today()?;
        }
        if let Some(button) = doc.get_element_by_id("grid-today") {
            listen(&button, "click", move |_: Event| {
                if let Some(link) = link.as_ref().and_then(|el| el.dyn_ref::<HtmlElement>()) {
                    link.focus()?;
                }
                show_today()
            })?;
            button.remove_attribute("hidden")?;
        }
    }
    Ok(())
}

async fn share_ics(link: &HtmlElement) -> Result<&'static str> {
    use wasm_bindgen_futures::JsFuture;
    use web_sys::{File, FilePropertyBag, Response, ShareData};
    let window = web_sys::window().ok_or(JsValue::NULL)?;
    let nav = window.navigator();
    let fallback = || {
        link.click();
        Ok("Ouvrez le fichier ICS téléchargé pour l’ajouter à votre calendrier.")
    };
    for method in ["share", "canShare"] {
        if !js_sys::Reflect::get(&nav, &JsValue::from_str(method))?.is_function() {
            return fallback();
        }
    }
    let url = link.get_attribute("href").ok_or(JsValue::NULL)?;
    let response = JsFuture::from(window.fetch_with_str(&url)).await?.dyn_into::<Response>()?;
    if !response.ok() || !response.headers().get("content-type")?.is_some_and(|s| s.starts_with("text/calendar")) {
        return Err(JsValue::NULL);
    }
    let parts = js_sys::Array::new();
    parts.push(&JsFuture::from(response.blob()?).await?);
    let options = FilePropertyBag::new();
    options.set_type("text/calendar;charset=utf-8");
    let file = File::new_with_blob_sequence_and_options(&parts, "tempo-absences.ics", &options)?;
    let data = ShareData::new();
    data.set_title("Calendrier Tempo");
    data.set_text("Absences de l’équipe exportées depuis Tempo");
    data.set_files(&js_sys::Array::of1(&file));
    if !nav.can_share_with_data(&data) {
        return fallback();
    }
    JsFuture::from(nav.share_with_data(&data)).await?;
    Ok("Calendrier envoyé à votre appareil.")
}

fn share_button(doc: &Document) -> Result {
    let Some(button) = doc.get_element_by_id("add-calendar") else { return Ok(()) };
    let link = element(doc, "download-ics")?.dyn_into::<HtmlElement>()?;
    let status = element(doc, "share-result")?;
    let target = button.clone();
    listen(&button, "click", move |_: Event| {
        target.set_attribute("disabled", "")?;
        let (target, link, status) = (target.clone(), link.clone(), status.clone());
        wasm_bindgen_futures::spawn_local(async move {
            let message = match share_ics(&link).await {
                Ok(s) => s,
                Err(e)
                    if js_sys::Reflect::get(&e, &JsValue::from_str("name"))
                        .ok()
                        .and_then(|v| v.as_string())
                        .as_deref()
                        == Some("AbortError") =>
                {
                    ""
                }
                Err(_) => "Impossible d’ouvrir le calendrier de cet appareil. Utilisez l’export ICS.",
            };
            status.set_text_content(Some(message));
            let _ = target.remove_attribute("disabled");
        });
        Ok(())
    })?;
    button.remove_attribute("hidden")
}
