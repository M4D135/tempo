//! L’aperçu reprend le repère SVG 0..100 du portrait enregistré.
//! Le catalogue est chargé une seule fois, uniquement sur les pages d’édition.
use super::*;
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};
use wasm_bindgen_futures::{JsFuture, spawn_local};
use web_sys::{HtmlInputElement, PointerEvent, Response, Url};

fn find(root: &Element, selector: &str) -> Result<Element> {
    root.query_selector(selector)?.ok_or(JsValue::NULL)
}
fn input(root: &Element, name: &str) -> Result<HtmlInputElement> {
    Ok(find(root, &format!("input[name={name}]"))?.dyn_into()?)
}
fn pressed(root: &Element, selector: &str, key: &str, current: &str) -> Result {
    let list = root.query_selector_all(selector)?;
    for i in 0..list.length() {
        let el = list.get(i).ok_or(JsValue::NULL)?.dyn_into::<Element>()?;
        let active = el.get_attribute(key).is_some_and(|s| s.eq_ignore_ascii_case(current));
        el.set_attribute("aria-pressed", if active { "true" } else { "false" })?;
    }
    Ok(())
}
#[derive(Clone, Copy)]
struct Drag {
    id: i32,
    x: f64,
    y: f64,
    scale: f64,
}
struct Studio {
    root: Element,
    preview: Element,
    zoom: HtmlInputElement,
    x: HtmlInputElement,
    y: HtmlInputElement,
    emoji: HtmlInputElement,
    color: HtmlInputElement,
    search: HtmlInputElement,
    group: RefCell<String>,
    limit: Cell<usize>,
    drag: Cell<Option<Drag>>,
    catalog: Rc<RefCell<String>>,
}
impl Studio {
    fn new(root: Element, catalog: Rc<RefCell<String>>) -> Result<Self> {
        Ok(Self {
            preview: find(&root, ".preview")?,
            zoom: input(&root, "zoom")?,
            x: input(&root, "offsetX")?,
            y: input(&root, "offsetY")?,
            emoji: input(&root, "emojiValue")?,
            color: input(&root, "color")?,
            search: find(&root, "input[type=search]")?.dyn_into()?,
            group: RefCell::default(),
            limit: Cell::new(120),
            drag: Cell::default(),
            catalog,
            root,
        })
    }
    // Ne proposer le cadrage seul que pour l’avatar enregistré.
    fn frame_action(&self) -> Result {
        let changed = [&self.zoom, &self.x, &self.y, &self.color]
            .iter()
            .any(|field| !field.value().eq_ignore_ascii_case(&field.default_value()));
        let same = self.emoji.value() == self.emoji.default_value()
            && (!self.emoji.value().is_empty()
                || self.preview.query_selector("image:not([data-local]):not([display=none])")?.is_some());
        let local = self.preview.query_selector("image[data-local]")?.is_some();
        find(&self.root, "button[value=frame]")?.toggle_attribute_with_force("disabled", !changed || !same || local)?;
        Ok(())
    }
    fn frame(&self) -> Result {
        let zoom = self.zoom.value_as_number();
        find(&self.root, "output")?.set_text_content(Some(&format!("{} %", (zoom * 100.).round())));
        let crop = find(&self.preview, ".preview-crop")?;
        crop.set_attribute("data-x", &format!("{}%", self.x.value()))?;
        crop.set_attribute("data-y", &format!("{}%", self.y.value()))?;
        crop.set_attribute("data-zoom", &self.zoom.value())?;
        find(&self.preview, "g")?.set_attribute(
            "transform",
            &format!(
                "translate({} {}) scale({zoom}) translate(-50 -50)",
                50. + self.x.value_as_number(),
                50. + self.y.value_as_number()
            ),
        )?;
        self.frame_action()
    }
    fn recolor(&self) -> Result {
        self.preview.set_attribute("data-color", &self.color.value())?;
        find(&self.preview, "svg.portrait")?.set_attribute("data-color", &self.color.value())?;
        find(&self.preview, "rect")?.set_attribute("fill", &self.color.value())?;
        find(&self.preview, ".aura circle")?.set_attribute("fill", &self.color.value())?;
        pressed(&self.root, "button[data-color]", "data-color", &self.color.value())?;
        self.frame_action()
    }
    fn clear_upload(&self) -> Result {
        if let Some(img) = self.preview.query_selector("image[data-local]")? {
            if let Some(link) = img.get_attribute("href") {
                Url::revoke_object_url(&link)?
            }
            img.remove();
        }
        find(&self.root, ".image-status")?.set_text_content(None);
        self.frame_action()?;
        find(&self.root, "button[value=image]")?.set_attribute("disabled", "")?;
        Ok(())
    }
    fn upload(&self, field: &HtmlInputElement) -> Result {
        self.clear_upload()?;
        self.mark_emoji()?;
        let Some(file) = field.files().and_then(|files| files.get(0)) else { return Ok(()) };
        let message = find(&self.root, ".image-status")?;
        if file.size() == 0.
            || file.size() > 5. * 1024. * 1024.
            || !matches!(file.type_().as_str(), "image/png" | "image/jpeg" | "image/gif" | "image/webp")
        {
            field.set_value("");
            message.set_text_content(Some("Choisissez une image PNG, JPEG, GIF ou WebP de 5 Mo maximum."));
            return Ok(());
        }
        let doc = self.root.owner_document().ok_or(JsValue::NULL)?;
        let img = doc.create_element_ns(Some("http://www.w3.org/2000/svg"), "image")?;
        for (attr, value) in
            [("width", "100"), ("height", "100"), ("preserveAspectRatio", "xMidYMid slice"), ("data-local", "")]
        {
            img.set_attribute(attr, value)?;
        }
        img.set_attribute("href", &Url::create_object_url_with_blob(&file)?)?;
        find(&self.preview, "g")?.append_child(&img)?;
        find(&self.root, "button[value=frame]")?.set_attribute("disabled", "")?;
        find(&self.root, "button[value=image]")?.remove_attribute("disabled")?;
        message.set_text_content(Some("Aperçu local. Ajustez le cadrage puis envoyez l’image."));
        self.mark_emoji()
    }
    fn choose(&self, glyph: String) -> Result {
        self.clear_upload()?;
        input(&self.root, "avatar")?.set_value("");
        self.emoji.set_value(&glyph);
        find(&self.preview, ".preview-crop")?.set_attribute("data-emoji", &glyph)?;
        let face = find(&self.preview, "svg.portrait")?;
        face.class_list().remove_1("initials")?;
        face.class_list().add_1("emoji-face")?;
        let text = find(&self.preview, "text")?;
        text.remove_attribute("display")?;
        text.set_text_content(Some(&glyph));
        if let Some(img) = self.preview.query_selector("image")? {
            img.set_attribute("display", "none")?;
        }
        self.mark_emoji()?;
        self.frame_action()
    }
    fn mark_emoji(&self) -> Result {
        let local = self.preview.query_selector("image[data-local]")?.is_some();
        let glyph = if local { String::new() } else { self.emoji.value() };
        find(&self.root, ".preview-emoji")?
            .toggle_attribute_with_force("disabled", self.emoji.value().trim().is_empty())?;
        pressed(&self.root, "button[data-emoji]", "data-emoji", &glyph)
    }
    fn filter(&self) -> Result {
        let query = String::from(js_sys::JsString::from(self.search.value()).normalize("NFD"))
            .to_lowercase()
            .replace(['\u{300}', '\u{301}', '\u{302}', '\u{303}', '\u{308}', '\u{327}'], "");
        let terms = query.split_whitespace().collect::<Vec<_>>();
        let group = self.group.borrow();
        let initial = terms.is_empty() && group.is_empty();
        pressed(&self.root, "[data-group]", "data-group", if terms.is_empty() { group.as_str() } else { "-" })?;
        let selection = find(&self.root, ".selection")?;
        selection.toggle_attribute_with_force("hidden", !initial)?;
        let results = find(&self.root, ".results")?;
        results.set_text_content(None);
        let doc = results.owner_document().ok_or(JsValue::NULL)?;
        let mut count = 0;
        if !initial {
            for line in self.catalog.borrow().lines() {
                let mut fields = line.splitn(4, '\t');
                let (Some(category), Some(glyph), Some(name), Some(index)) =
                    (fields.next(), fields.next(), fields.next(), fields.next())
                else {
                    continue;
                };
                if (terms.is_empty() && category != *group) || !terms.iter().all(|term| index.contains(term)) {
                    continue;
                }
                count += 1;
                if count > self.limit.get() {
                    continue;
                }
                let b = doc.create_element("button")?;
                b.set_attribute("type", "button")?;
                b.set_class_name("secondary");
                b.set_attribute("title", name)?;
                b.set_attribute("aria-label", &format!("Choisir {name}"))?;
                b.set_attribute("data-emoji", glyph)?;
                b.set_text_content(Some(glyph));
                results.append_child(&b)?;
            }
        }
        let label = format!("{count} emoji{}", if count > 1 { "s" } else { "" });
        let status = find(&self.root, ".results-count")?;
        status.set_text_content(if initial {
            None
        } else if self.catalog.borrow().is_empty() {
            Some("Catalogue indisponible. Vous pouvez coller un emoji.")
        } else {
            Some(&label)
        });
        find(&self.root, ".more")?.toggle_attribute_with_force("hidden", count <= self.limit.get())?;
        self.mark_emoji()
    }
    fn bind(self: &Rc<Self>) -> Result {
        self.recolor()?;
        let file = input(&self.root, "avatar")?;
        let selected = file.clone();
        let ui = self.clone();
        self.upload(&file)?;
        listen(&file, "change", move |_: Event| ui.upload(&selected))?;
        for s in [".library", ".colors", ".recenter", ".preview-emoji"] {
            find(&self.root, s)?.remove_attribute("hidden")?;
        }
        let ui = self.clone();
        listen(&self.root, "input", move |event: Event| {
            let Some(el) = event.target().and_then(|t| t.dyn_into::<HtmlInputElement>().ok()) else { return Ok(()) };
            match el.name().as_str() {
                "zoom" | "offsetX" | "offsetY" => ui.frame(),
                "color" => ui.recolor(),
                "emojiValue" => ui.choose(el.value()),
                _ if el == ui.search => {
                    ui.limit.set(120);
                    ui.filter()
                }
                _ => Ok(()),
            }
        })?;
        let ui = self.clone();
        listen(&self.root, "click", move |e: Event| {
            let Some(el) = e.target().and_then(|t| t.dyn_into::<Element>().ok()) else { return Ok(()) };
            let Some(b) = el.closest("button[type=button]")? else { return Ok(()) };
            if b.class_list().contains("preview-emoji") {
                ui.choose(ui.emoji.value().trim().to_owned())?;
                ui.preview.dyn_ref::<web_sys::HtmlElement>().ok_or(JsValue::NULL)?.focus()?;
                ui.preview.scroll_into_view();
                return Ok(());
            }
            if let Some(s) = b.get_attribute("data-emoji") {
                return ui.choose(s);
            }
            if let Some(s) = b.get_attribute("data-color") {
                ui.color.set_value(&s);
                return ui.recolor();
            }
            if let Some(s) = b.get_attribute("data-group") {
                ui.search.set_value("");
                ui.group.replace(s);
                ui.limit.set(120);
                return ui.filter();
            }
            if b.class_list().contains("more") {
                ui.limit.set(ui.limit.get() + 120);
                return ui.filter();
            }
            if b.class_list().contains("recenter") {
                ui.zoom.set_value("1");
                ui.x.set_value("0");
                ui.y.set_value("0");
                return ui.frame();
            }
            Ok(())
        })?;
        let ui = self.clone();
        listen(&self.preview, "pointerdown", move |e: PointerEvent| {
            if !e.is_primary() || e.button() != 0 {
                return Ok(());
            }
            let scale = 100. / ui.preview.get_bounding_client_rect().width().max(1.);
            ui.preview.set_pointer_capture(e.pointer_id())?;
            ui.drag.set(Some(Drag {
                id: e.pointer_id(),
                scale,
                x: ui.x.value_as_number() - f64::from(e.client_x()) * scale,
                y: ui.y.value_as_number() - f64::from(e.client_y()) * scale,
            }));
            Ok(())
        })?;
        let ui = self.clone();
        listen(&self.preview, "pointermove", move |e: PointerEvent| {
            if let Some(d) = ui.drag.get().filter(|d| d.id == e.pointer_id()) {
                ui.x.set_value_as_number((d.x + f64::from(e.client_x()) * d.scale).round().clamp(-100., 100.));
                ui.y.set_value_as_number((d.y + f64::from(e.client_y()) * d.scale).round().clamp(-100., 100.));
                ui.frame()?;
            }
            Ok(())
        })?;
        for event in ["lostpointercapture", "pointercancel", "pointerup"] {
            let ui = self.clone();
            listen(&self.preview, event, move |e: PointerEvent| {
                if ui.drag.get().is_some_and(|d| d.id == e.pointer_id()) {
                    ui.drag.set(None)
                }
                Ok(())
            })?;
        }
        Ok(())
    }
}
async fn load() -> Result<String> {
    let res = JsFuture::from(web_sys::window().ok_or(JsValue::NULL)?.fetch_with_str("/emoji.tsv"))
        .await?
        .dyn_into::<Response>()?;
    if !res.ok() {
        return Err(JsValue::NULL);
    }
    JsFuture::from(res.text()?).await?.as_string().ok_or(JsValue::NULL)
}
pub(super) fn setup(doc: &Document) -> Result {
    let forms = doc.query_selector_all("details.avatar form")?;
    if forms.length() == 0 {
        return Ok(());
    }
    let catalog = Rc::new(RefCell::new(String::new()));
    let mut editors = Vec::new();
    for i in 0..forms.length() {
        let root = forms.get(i).ok_or(JsValue::NULL)?.dyn_into::<Element>()?;
        let editor = Rc::new(Studio::new(root, catalog.clone())?);
        editor.bind()?;
        editors.push(editor);
    }
    spawn_local(async move {
        if let Ok(data) = load().await {
            catalog.replace(data);
            for ui in editors {
                let _ = ui.filter();
            }
        }
    });
    Ok(())
}
