//! Préparation locale des réglages. La validation et l’écriture restent soumises
//! à l’envoi explicite du formulaire versionné.
use super::*;
use web_sys::{EventInit, HtmlInputElement, HtmlSelectElement};

fn get(root: &Element, query: &str) -> Result<Element> {
    root.query_selector(query)?.ok_or(JsValue::NULL)
}
fn input(root: &Element, name: &str) -> Result<HtmlInputElement> {
    Ok(get(root, &format!("input[name='{name}']"))?.dyn_into()?)
}
fn each(root: &Element, query: &str, mut work: impl FnMut(Element) -> Result) -> Result {
    let rows = root.query_selector_all(query)?;
    for i in 0..rows.length() {
        work(rows.get(i).ok_or(JsValue::NULL)?.dyn_into()?)?
    }
    Ok(())
}
fn changed(control: &Element) -> Result {
    let options = EventInit::new();
    options.set_bubbles(true);
    control.dispatch_event(&Event::new_with_event_init_dict("change", &options)?)?;
    Ok(())
}
fn feature_value(row: &Element) -> Result<String> {
    let choice = match row.query_selector("select")? {
        Some(select) => select.dyn_into::<HtmlSelectElement>()?.value(),
        None => "keep".into(),
    };
    Ok(if choice == "keep" { row.get_attribute("data-current").ok_or(JsValue::NULL)? } else { choice })
}
fn feature_totals(form: &Element) -> Result {
    let mut enabled = std::collections::BTreeSet::new();
    let mut edits = 0;
    let group = get(form, "#feature-group")?.dyn_into::<HtmlSelectElement>()?.value();
    each(form, "section[data-key]", |row| {
        let value = feature_value(&row)?;
        let modified = row.get_attribute("data-current").as_deref() != Some(&value);
        edits += usize::from(modified);
        if let Some(source) = row.query_selector("[data-source]")? {
            let initial = source.get_attribute("data-source");
            source.set_text_content(if modified { Some("Modification à enregistrer") } else { initial.as_deref() });
        }
        let active =
            value == "true" || (value == "inherit" && row.get_attribute("data-initial").as_deref() == Some("true"));
        let parent_enabled = row.get_attribute("data-parent").is_none_or(|k| enabled.contains(&k));
        let blocked = row.query_selector("[data-company-block]")?;
        let effective = active && parent_enabled && blocked.is_none();
        if effective {
            enabled.insert(row.get_attribute("data-key").ok_or(JsValue::NULL)?);
        }
        let badge = get(&row, "h3 span")?;
        badge.class_list().toggle_with_force("active", effective)?;
        badge.set_text_content(Some(if effective { "Actif" } else { "Désactivé" }));
        if let Some(hint) = blocked {
            hint.toggle_attribute_with_force("hidden", value == "false")?;
        }
        if let Some(hint) = row.query_selector("[data-parent-block]")? {
            hint.toggle_attribute_with_force("hidden", parent_enabled)?;
        }
        row.toggle_attribute_with_force(
            "hidden",
            !group.is_empty() && row.get_attribute("data-group").as_deref() != Some(&group),
        )?;
        Ok(())
    })?;
    let count = enabled.len();
    let label = if count == 1 { "outil actif" } else { "outils actifs" };
    get(form, ".feature-count")?.set_text_content(Some(&format!("{count} {label} dans l’aperçu")));
    let status = if edits == 0 { "Aucune modification".into() } else { format!("{edits} choix à enregistrer") };
    get(form, ".feature-tools span")?.set_text_content(Some(&status));
    get(form, ".feature-tools button")?.toggle_attribute_with_force("disabled", edits == 0)?;
    Ok(())
}
fn feature_profile(form: &Element, button: &Element, apply: bool) -> Result {
    let key = button.get_attribute("data-feature").ok_or(JsValue::NULL)?;
    let which = key.as_str();
    let panel = get(form, ".profile-preview")?;
    get(&panel, "h3")?.set_text_content(button.text_content().as_deref());
    get(&panel, ".description")?.set_text_content(button.get_attribute("data-description").as_deref());
    let list = get(&panel, "ul")?;
    list.set_text_content(None);
    let mut blocked = Vec::new();
    let mut edits = 0;
    each(form, "section[data-key]", |row| {
        let Some(el) = row.query_selector("select")? else { return Ok(()) };
        let select = el.dyn_into::<HtmlSelectElement>()?;
        let enabled = match select.name().as_str() {
            "leave_requests"
            | "leave_assistance"
            | "handovers"
            | "balance_adjustments"
            | "balance_projection"
            | "skills_watch" => which != "attendance",
            "team_planning" | "shift_swaps" | "shift_equity" | "shift_handovers" => {
                matches!(which, "office" | "cycles" | "complete")
            }
            "rotation_groups" => matches!(which, "cycles" | "complete"),
            "attendance" | "attendance_web" | "attendance_corrections" | "attendance_review" => {
                matches!(which, "attendance" | "complete")
            }
            _ => return Ok(()),
        };
        let value = if enabled { "true" } else { "false" };
        let label = row.get_attribute("data-label").ok_or(JsValue::NULL)?;
        if select.query_selector(&format!("option[value={value}]"))?.is_none() {
            blocked.push(label);
        } else if feature_value(&row)? != value {
            edits += 1;
            if apply {
                select.set_value(value);
            } else {
                let item = form.owner_document().ok_or(JsValue::NULL)?.create_element("li")?;
                let action = if enabled { "Activer" } else { "Désactiver" };
                item.set_text_content(Some(&format!("{action} · {label}")));
                list.append_child(&item)?;
            }
        }
        Ok(())
    })?;
    if apply {
        get(form, ".profile-result")?
            .set_text_content(Some(&format!("{edits} réglages préparés. Vérifiez vos choix puis enregistrez.")));
        feature_totals(form)?;
    } else {
        get(form, ".profile-result")?.set_text_content(None);
        if edits == 0 {
            list.set_text_content(Some("Ces choix correspondent déjà au formulaire."));
        }
        let warning = if blocked.is_empty() {
            String::new()
        } else {
            format!("Désactivés par l’entreprise et conservés tels quels : {}.", blocked.join(", "))
        };
        get(&panel, ".blocked")?.set_text_content(Some(&warning));
        get(&panel, "[data-profile-action=apply]")?.toggle_attribute_with_force("disabled", edits == 0)?;
        panel.remove_attribute("hidden")?;
    }
    Ok(())
}
fn close_profile(form: &Element) -> Result {
    get(form, ".profile-preview")?.set_attribute("hidden", "")?;
    each(form, "[data-feature]", |b| b.set_attribute("aria-pressed", "false"))
}

type Slot = (&'static str, &'static str, &'static str, &'static str);
const OFFICE: &[Slot] = &[("AM", "Matin", "09:00", "12:00"), ("PM", "Après-midi", "13:00", "17:00")];
const CYCLE: &[Slot] =
    &[("M", "Matin", "06:00", "14:00"), ("A", "Après-midi", "14:00", "22:00"), ("N", "Nuit", "22:00", "06:00")];
fn preset(root: &Element, which: &str) -> Result {
    let (slots, days) = match which {
        "office" => (OFFICE, "AM AM AM AM AM - -"),
        "2x8" => (&CYCLE[..2], "M M A A - -"),
        "3x8" => (CYCLE, "M M A A N N - - - -"),
        _ => return Ok(()),
    };
    let count = |name| -> Result<usize> { input(root, name)?.value().parse().map_err(|_| JsValue::NULL) };
    let n = count("slotCount")?;
    let mut old = Vec::new();
    for i in 0..n {
        old.push(input(root, &format!("s{i}.code"))?.value());
    }
    let mut missing = 0;
    for i in 0..count("positionCount")? {
        let minimum = |j| input(root, &format!("p{i}.min{j}"));
        let mut values = Vec::new();
        for j in 0..n {
            values.push(minimum(j)?.value());
        }
        let used = !input(root, &format!("p{i}.code"))?.value().is_empty();
        for j in 0..n {
            let field = minimum(j)?;
            let (value, label) = if let Some(&(code, label, _, _)) = slots.get(j) {
                let equivalent = match code {
                    "M" => "AM",
                    "A" => "PM",
                    "AM" => "M",
                    "PM" => "A",
                    _ => "",
                };
                let index = old
                    .iter()
                    .position(|v| v == code)
                    .or_else(|| old.iter().position(|v| !equivalent.is_empty() && v == equivalent));
                (index.map_or("", |k| values[k].as_str()), label)
            } else {
                ("", "le nouveau créneau")
            };
            get(root, &format!("[data-minimum='p{i}.min{j}']"))?.set_text_content(Some(label));
            field.set_value(value);
            let needed = used && j < slots.len() && value.is_empty();
            field.set_required(needed);
            if needed {
                missing += 1;
            }
        }
    }
    for i in 0..n {
        let (code, label, from, to) = slots.get(i).copied().unwrap_or_default();
        for (key, value) in
            [("code", code), ("label", label), ("from", from), ("to", to), ("rest", "0"), ("breaks", "")]
        {
            input(root, &format!("s{i}.{key}"))?.set_value(value);
        }
        get(root, &format!("select[name='s{i}.tomorrow']"))?
            .dyn_into::<HtmlSelectElement>()?
            .set_value(if code == "N" { "1" } else { "0" });
        if let Ok(remove) = input(root, &format!("s{i}.remove")) {
            remove.set_checked(false)
        }
        let heading = if code.is_empty() { "Nouveau créneau".to_string() } else { format!("Créneau {code}") };
        get(root, &format!("[data-slot='{i}'] > legend"))?.set_text_content(Some(&heading));
    }
    let mode = get(root, "select[name=mode]")?.dyn_into::<HtmlSelectElement>()?;
    mode.set_value(if which == "office" { "OFFICE" } else { "CYCLE" });
    input(root, "cycle.days")?.set_value(days);
    input(root, "cycle.anchor")?.set_value(&input(root, "effectiveFrom")?.value());
    changed(&mode)?;
    if missing > 0 {
        get(root, ".position-settings")?.set_attribute("open", "")?;
    }
    get(root,".preset-result")?.set_text_content(Some(&format!("Exemple appliqué au formulaire. Minimums à renseigner : {missing}. Vérifiez les cycles nommés et les besoins datés avant d’enregistrer.")));
    Ok(())
}

pub(super) fn search_name(name: &str) -> String {
    let text = String::from(js_sys::JsString::from(name.trim()).normalize("NFD")).to_lowercase();
    text.replace(|c: char| ('\u{300}'..='\u{36f}').contains(&c), "")
}

fn groups(form: Element) -> Result {
    let tools = get(&form, ".members-tools")?;
    let search = get(&tools, "input")?.dyn_into::<HtmlInputElement>()?;
    let list = form.clone();
    let count = get(&tools, "output")?;
    let clear = get(&tools, "[data-members=clear]")?;
    let select_all = get(&tools, "[data-members=all]")?;
    let owner = form.clone();
    let update = move |_: Event| {
        let n = owner.query_selector_all(".member input:checked")?.length();
        let text =
            if n > 1 { format!("{n} personnes sélectionnées") } else { format!("{n} personne sélectionnée") };
        count.set_text_content(Some(&text));
        clear.toggle_attribute_with_force("disabled", n == 0)?;
        select_all.toggle_attribute_with_force("disabled", owner.query_selector(".member:not([hidden])")?.is_none())?;
        Ok(())
    };
    listen(&form, "change", update)?;
    let filter = search.clone();
    listen(&search, "input", move |_: Event| {
        let q = search_name(&filter.value());
        each(&list, ".member", |label| {
            let visible = search_name(&label.text_content().unwrap_or_default()).contains(&q);
            label.toggle_attribute_with_force("hidden", !visible)?;
            Ok(())
        })?;
        changed(&list)
    })?;
    let list = form.clone();
    listen(&tools, "click", move |e: Event| {
        let Some(key) =
            e.target().and_then(|t| t.dyn_into::<Element>().ok()).and_then(|el| el.get_attribute("data-members"))
        else {
            return Ok(());
        };
        let select = key == "all";
        let selector = if select { ".member:not([hidden]) input" } else { ".member input" };
        each(&list, selector, |el| {
            el.dyn_ref::<HtmlInputElement>().ok_or(JsValue::NULL)?.set_checked(select);
            Ok(())
        })?;
        changed(&list)
    })?;
    tools.remove_attribute("hidden")?;
    changed(&form)
}

fn permissions(root: Element) -> Result {
    let control = get(&root, "input[type=search]")?.dyn_into::<HtmlInputElement>()?;
    let field = control.clone();
    listen(&control, "input", move |_: Event| {
        let query = field.value().trim().to_lowercase();
        let mut found = false;
        each(&root, "section", |section| {
            let title = get(&section, "h2")?.text_content().unwrap_or_default().to_lowercase();
            let mut any = false;
            each(&section, "article", |row| {
                let text = get(&row, "div")?.text_content().unwrap_or_default().to_lowercase();
                let matched = title.contains(&query) || text.contains(&query);
                row.toggle_attribute_with_force("hidden", !matched)?;
                any |= matched;
                Ok(())
            })?;
            section.toggle_attribute_with_force("hidden", !any)?;
            found |= any;
            Ok(())
        })?;
        get(&root, "[role=status]")?.toggle_attribute_with_force("hidden", found)?;
        Ok(())
    })?;
    control.remove_attribute("hidden")
}

fn decisions(doc: &Document, bar: Element) -> Result {
    let list = element(doc, "decision-list")?;
    let kind = get(&bar, "select")?.dyn_into::<HtmlSelectElement>()?;
    let urgent = input(&bar, "urgent")?;
    let empty = get(&bar, ".empty-decisions")?;
    let reset = get(&empty, "button")?;
    let status = get(&bar, "[role=status]")?;
    let k = kind.clone();
    let u = urgent.clone();
    listen(&reset, "click", move |_: Event| {
        k.set_value("all");
        u.set_checked(false);
        k.focus()?;
        changed(&k)
    })?;
    let apply = move |_: Event| {
        let value = kind.value();
        let only = urgent.checked();
        let mut total = 0;
        let mut visible = 0;
        each(&list, "article", |row| {
            let show = (value == "all" || row.get_attribute("data-kind").as_deref() == Some(&value))
                && (!only || row.has_attribute("data-urgent"));
            row.toggle_attribute_with_force("hidden", !show)?;
            total += 1;
            visible += i32::from(show);
            Ok(())
        })?;
        let plural = if visible > 1 { "s" } else { "" };
        let count = if value == "all" && !only { total.to_string() } else { format!("{visible} sur {total}") };
        status.set_text_content(Some(&format!("{count} décision{plural} affichée{plural}")));
        empty.toggle_attribute_with_force("hidden", visible != 0)?;
        list.toggle_attribute_with_force("hidden", visible == 0)?;
        Ok(())
    };
    listen(&bar, "change", apply)?;
    changed(&bar)?;
    element(doc, "decision-links")?.set_attribute("hidden", "")?;
    bar.remove_attribute("hidden")
}

fn replacement(form: Element) -> Result {
    let shift = get(&form, "select[name=shiftId]")?.dyn_into::<HtmlSelectElement>()?;
    let person = get(&form, "select[name=candidateId]")?.dyn_into::<HtmlSelectElement>()?;
    let target = form.clone();
    listen(&form, "change", move |_: Event| {
        let owner = get(&shift, "option:checked")?.get_attribute("data-owner");
        if owner.as_deref() == Some(person.value().as_str()) {
            person.set_value("")
        }
        each(&person, "option", |el| {
            let current = owner.is_some() && el.get_attribute("value") == owner;
            el.toggle_attribute_with_force("disabled", current)?;
            el.toggle_attribute_with_force("hidden", current)?;
            Ok(())
        })?;
        get(&target, "button[value=suggest]")?.toggle_attribute_with_force("disabled", shift.value().is_empty())?;
        get(&target, "button[value=preview]")?
            .toggle_attribute_with_force("disabled", shift.value().is_empty() || person.value().is_empty())?;
        Ok(())
    })?;
    changed(&form)
}

// Les requêtes déjà filtrées côté serveur restent modifiables par le formulaire GET.
fn current_team(doc: &Document, form: Element) -> Result {
    let list = element(doc, "team-people")?;
    let query = input(&form, "query")?;
    let state = get(&form, "select")?.dyn_into::<HtmlSelectElement>()?;
    if !query.value().is_empty() || !state.value().is_empty() {
        return Ok(());
    }
    let board = element(doc, "team-now")?;
    let apply = move |_: Event| {
        let needle = search_name(&query.value());
        let value = state.value();
        let mut counts = std::collections::BTreeMap::<String, usize>::new();
        let (mut visible, mut pending) = (0usize, 0usize);
        each(&list, "[data-state]", |el| {
            let code = el.get_attribute("data-state").unwrap_or_default();
            let found = el.get_attribute("data-name").unwrap_or_default().contains(&needle);
            let show = found && (value.is_empty() || code == value);
            if found {
                *counts.entry(code).or_default() += 1;
                pending += el.get_attribute("data-pending").and_then(|n| n.parse::<usize>().ok()).unwrap_or_default();
            }
            el.toggle_attribute_with_force("hidden", !show)?;
            visible += usize::from(show);
            Ok(())
        })?;
        let count = |key: &str| counts.get(key).copied().unwrap_or_default();
        let (working, paused) = (count("WORKING"), count("BREAK"));
        for (id, text) in [
            ("#now-open", (working + paused).to_string()),
            ("#now-present", format!("{working} en service · {paused} en pause")),
            ("#now-expected", count("EXPECTED").to_string()),
            ("#now-pending", pending.to_string()),
            ("#now-visible", visible.to_string()),
            ("#now-caption", if visible > 1 { "personnes affichées" } else { "personne affichée" }.to_owned()),
        ] {
            get(&board, id)?.set_text_content(Some(&text))
        }
        each(&state, "option[data-label]", |opt| {
            let code = opt.get_attribute("value").unwrap_or_default();
            let n = if code.is_empty() { counts.values().sum() } else { count(&code) };
            let label = opt.get_attribute("data-label").unwrap_or_default();
            opt.set_text_content(Some(&format!("{label} ({n})")));
            Ok(())
        })?;
        get(&list, "[role=status]")?.toggle_attribute_with_force("hidden", visible > 0)?;
        Ok(())
    };
    listen(&form, "input", apply)?;
    get(&form, "button")?.set_attribute("hidden", "")
}

fn member_search(doc: &Document, form: Element) -> Result {
    let list = element(doc, "member-list")?;
    let field = input(&form, "q")?;
    if !field.value().is_empty() {
        return Ok(());
    }
    listen(&form, "input", move |_: Event| {
        let term = field.value().trim().to_lowercase();
        let mut found = false;
        each(&list, ".member-row", |row| {
            let text = get(&row, "summary")?.text_content().unwrap_or_default();
            let show = text.to_lowercase().contains(&term);
            row.toggle_attribute_with_force("hidden", !show)?;
            found |= show;
            Ok(())
        })?;
        get(&list, "[role=status]")?.toggle_attribute_with_force("hidden", found)?;
        Ok(())
    })
}

// Sans le client, chaque volet reste accessible par son titre.
#[path = "../banner_ink.rs"]
mod banner_ink;

fn is_valid_hex_color(value: &str) -> bool {
    value.len() == 7 && value.starts_with('#') && value.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
}

// Fond inférieur : 1 - 0.45, comme mixWithBlack(base, 0.45) de l'original.
fn banner_preview(form: Element) -> Result {
    let preview = get(&form, ".banner-preview")?.dyn_into::<web_sys::HtmlElement>()?;
    let viewport = get(&preview, ".banner-preview__viewport")?;
    let title = get(&preview, ".banner-preview__title")?;
    let separator = get(&preview, ".banner-preview__separator")?;
    let message_text = get(&preview, ".banner-preview__text")?;
    let sr_only = get(&preview, ".sr-only")?;
    let team_color = preview.get_attribute("data-team-color").unwrap_or_default();
    let scope = form.closest("details[data-team]")?.ok_or(JsValue::NULL)?;
    let state = scope.query_selector(".banner-state")?;
    let label = input(&form, "label")?;
    let bg = input(&form, "bgColor")?;
    let ink = input(&form, "textColor")?;
    let enabled = input(&form, "enabled")?;
    let size = input(&form, "fontScale")?;
    let font = get(&form, "select[name=fontFamily]")?.dyn_into::<HtmlSelectElement>()?;
    let height = get(&form, "select[name=height]")?.dyn_into::<HtmlSelectElement>()?;
    let update = move |_: Event| {
        let color = |el: &HtmlInputElement| {
            let value = el.value();
            is_valid_hex_color(&value).then_some(value)
        };
        let custom_bg = color(&bg);
        let custom_ink = color(&ink);
        let (calculated_ink, bottom) =
            banner_ink::preview::preview_colors(&team_color, custom_bg.as_deref(), custom_ink.as_deref());
        let style = preview.style();
        if let Some((top, bottom)) = custom_bg.zip(bottom) {
            style.set_property("--led-bg-top", &top)?;
            style.set_property("--led-bg-bottom", &bottom)?;
        } else {
            style.remove_property("--led-bg-top")?;
            style.remove_property("--led-bg-bottom")?;
        }
        if is_valid_hex_color(&team_color) {
            style.set_property("--led-accent", &team_color)?;
        }
        style.set_property("--led-ink", &calculated_ink)?;
        let scale = size.value_as_number();
        let scale = if scale.is_finite() { scale.clamp(70.0, 160.0) / 100.0 } else { 1.0 };
        style.set_property("--led-font-scale", &scale.to_string())?;
        let preview_title = label.value().trim().to_owned();
        let preview_message = message_text.text_content().unwrap_or_default().trim().to_owned();
        let full_text =
            if preview_title.is_empty() { preview_message } else { format!("{preview_title} — {preview_message}") };
        let duration_seconds = ((full_text.encode_utf16().count() as f64 * 0.24).round().clamp(18.0, 46.0)) as u32;
        preview.style().set_property("--led-duration", &format!("{duration_seconds}s"))?;
        preview.set_attribute("data-font", &font.value())?;
        preview.set_attribute("data-height", &height.value())?;
        title.set_text_content(Some(&preview_title));
        separator.toggle_attribute_with_force("hidden", preview_title.is_empty())?;
        viewport.set_attribute("aria-label", &full_text)?;
        sr_only.set_text_content(Some(&full_text));
        if let Some(state) = &state {
            state.set_text_content(Some(if enabled.checked() { "Visible" } else { "Masqué" }));
            state.class_list().toggle_with_force("visible", enabled.checked())?;
        }
        preview.remove_attribute("hidden")
    };
    update(Event::new("input")?)?;
    listen(&form, "input", update.clone())?;
    listen(&form, "change", update.clone())?;
    listen(&form, "click", update)?;
    let Some(count) = scope.query_selector(".selection-count")? else { return Ok(()) };
    let mut tags = Vec::new();
    each(&form, "option[data-tags]", |option| {
        let value = option.get_attribute("data-tags").ok_or(JsValue::NULL)?;
        tags.push(
            serde_json::from_str::<[Option<String>; 5]>(&value)
                .map_err(|_| JsValue::NULL)?
                .map(|s| s.unwrap_or_default().trim().to_owned()),
        );
        Ok(())
    })?;
    let doc = form.owner_document().ok_or(JsValue::NULL)?;
    let total = get(&form, ".draw-total")?;
    let mut groups = Vec::new();
    each(&form, ".draw-values", |host| {
        let i = groups.len();
        let fallback = get(&host, "textarea")?.dyn_into::<web_sys::HtmlTextAreaElement>()?;
        let initial = host.get_attribute("data-selected").ok_or(JsValue::NULL)?;
        let selected = serde_json::from_str::<Vec<String>>(&initial).map_err(|_| JsValue::NULL)?;
        // Conserver les anciens critères même si le dernier message correspondant a disparu.
        let mut options =
            tags.iter().map(|row| row[i].clone()).filter(|v| !v.is_empty()).chain(selected.iter().cloned()).collect();
        french_order(&mut options);
        let list = doc.create_element("fieldset")?;
        let legend = doc.create_element("legend")?;
        legend.set_text_content(get(&host, "label")?.first_child().and_then(|n| n.text_content()).as_deref());
        list.append_child(&legend)?;
        let mut checks = Vec::new();
        for v in options {
            let label = doc.create_element("label")?;
            let check = doc.create_element("input")?.dyn_into::<HtmlInputElement>()?;
            check.set_type("checkbox");
            check.set_name(&fallback.name());
            check.set_value(&v);
            check.set_checked(selected.contains(&v));
            let caption = doc.create_element("span")?;
            caption.set_text_content(Some(&v));
            label.append_child(&check)?;
            label.append_child(&caption)?;
            list.append_child(&label)?;
            checks.push((check, v.to_lowercase()));
        }
        groups.push(checks);
        get(&host, "label")?.remove();
        host.append_child(&list)?;
        Ok(())
    })?;
    let flag = doc.create_element("input")?.dyn_into::<HtmlInputElement>()?;
    flag.set_type("hidden");
    flag.set_name("filterChoices");
    flag.set_value("1");
    form.append_child(&flag)?;
    get(&form, ".draw-help")?.remove();
    let tags: Vec<_> = tags.into_iter().map(|row| row.map(|s| s.to_lowercase())).collect();
    let manual = get(&form, "[name=manualMessageId]")?.dyn_into::<HtmlSelectElement>()?;
    let mode = get(&form, "[name=mode]")?.dyn_into::<HtmlSelectElement>()?;
    let no_match = get(&form, ".manual-choice [role=alert]")?;
    let surprise = get(&form, "[data-surprise]")?;
    surprise.remove_attribute("hidden")?;
    let recount = move |event: Event| {
        let filters = groups
            .iter()
            .map(|group| {
                group.iter().filter(|(check, _)| check.checked()).map(|(_, value)| value.as_str()).collect::<Vec<_>>()
            })
            .collect::<Vec<_>>();
        let amount = filters.iter().map(Vec::len).sum::<usize>();
        total.set_text_content(Some(&if amount == 0 { "aucun".into() } else { amount.to_string() }));
        let eligible = tags
            .iter()
            .enumerate()
            .filter(|(_, row)| {
                row.iter().zip(&filters).all(|(value, allowed)| allowed.is_empty() || allowed.contains(&value.as_str()))
            })
            .map(|(i, _)| i + 1)
            .collect::<Vec<_>>();
        let n = eligible.len();
        let choose = event.type_() == "click";
        no_match.toggle_attribute_with_force("hidden", !choose || n > 0)?;
        if choose && n > 0 {
            let i = (js_sys::Math::random() * n as f64) as usize;
            mode.set_value("MANUAL");
            manual.set_selected_index(eligible[i] as i32);
        }
        let fixed = mode.value() == "MANUAL";
        manual.set_disabled(!fixed);
        manual.set_required(fixed);
        let plural = if n > 1 { "s" } else { "" };
        count.set_text_content(Some(&format!("{n} message{plural} disponible{plural} avec ces critères")));
        Ok(())
    };
    recount(Event::new("input")?)?;
    listen(&form, "input", recount.clone())?;
    listen(&surprise, "click", recount)
}

fn french_order(values: &mut Vec<String>) {
    let locales = js_sys::Array::of1(&"fr".into());
    let options = js_sys::Object::new();
    values.sort_by(|a, b| {
        js_sys::JsString::from(a.as_str()).locale_compare(b, &locales, &options).cmp(&0).then(a.cmp(b))
    });
    values.dedup();
}
fn catalog(doc: &Document, root: Element) -> Result {
    let bar = get(&root, ".catalog-filters")?;
    let search = get(&bar, "input")?.dyn_into::<HtmlInputElement>()?;
    let mut selectors = Vec::new();
    each(&bar, "select", |node| {
        selectors.push(node.dyn_into::<HtmlSelectElement>()?);
        Ok(())
    })?;
    let [owner, theme, tone, country]: [HtmlSelectElement; 4] = selectors.try_into().map_err(|_| JsValue::NULL)?;
    let mut cards = Vec::new();
    each(&root, ".catalog-card", |card| {
        let fields = card.get_attribute("data-fields").ok_or(JsValue::NULL)?;
        let data = serde_json::from_str::<[Option<String>; 7]>(&fields)
            .map_err(|_| JsValue::NULL)?
            .map(Option::unwrap_or_default);
        let scope = card.get_attribute("data-owner").ok_or(JsValue::NULL)?;
        let text = data.each_ref().map(|s| s.trim().to_lowercase());
        cards.push((card, scope, data, text));
        Ok(())
    })?;
    for (select, i) in [(&theme, 1), (&tone, 2), (&country, 5)] {
        let mut values = cards.iter().map(|(_, _, data, _)| data[i].clone()).filter(|v| !v.is_empty()).collect();
        french_order(&mut values);
        for value in values {
            let option = doc.create_element("option")?;
            option.set_attribute("value", &value)?;
            option.set_text_content(Some(&value));
            select.append_child(&option)?;
        }
    }
    let count = get(&root, "#catalog-count")?;
    let empty = get(&root, ".catalog-empty")?;
    let apply = move |_: Event| {
        let query = search.value().trim().to_lowercase();
        let scope = owner.value();
        let filters = [(theme.value(), 1), (tone.value(), 2), (country.value(), 5)];
        let mut total = 0;
        for (card, team, data, text) in &cards {
            let show = (scope.is_empty() || &scope == team)
                && filters.iter().all(|(value, i)| value.is_empty() || value == &data[*i])
                && (query.is_empty() || text.iter().any(|field| field.contains(&query)));
            card.toggle_attribute_with_force("hidden", !show)?;
            total += usize::from(show);
        }
        count.set_text_content(Some(&total.to_string()));
        empty.toggle_attribute_with_force("hidden", total != 0)?;
        Ok(())
    };
    apply(Event::new("input")?)?;
    listen(&bar, "input", apply)?;
    bar.remove_attribute("hidden")
}

fn banner_scope(doc: &Document, scope: Element) -> Result {
    let panels = element(doc, "banner-panels")?;
    each(&panels, ".banner-ink", bind_color)?;
    each(&panels, ".banner-scale", |label| {
        let slider = input(&label, "fontScale")?;
        let output = get(&label, "output")?;
        let source = slider.clone();
        listen(&slider, "input", move |_: Event| {
            output.set_text_content(Some(&format!("{} %", source.value())));
            Ok(())
        })?;
        slider.set_type("range");
        Ok(())
    })?;
    each(&panels, "form:has(.banner-preview)", banner_preview)?;
    let select = scope.clone().dyn_into::<HtmlSelectElement>()?;
    let apply = move |_: Event| {
        let team = select.value();
        each(&panels, "details[data-team]", |panel| {
            let show = panel.get_attribute("data-team").as_deref() == Some(team.as_str());
            panel.toggle_attribute_with_force("hidden", !show)?;
            panel.toggle_attribute_with_force("open", show)?;
            Ok(())
        })
    };
    listen(&scope, "change", apply)?;
    changed(&scope)?;
    get(&element(doc, "contenu")?, "label[for=banner-scope]")?.remove_attribute("hidden")?;
    scope.remove_attribute("hidden")
}

#[derive(Clone)]
struct Recipients {
    search: HtmlInputElement,
    list: Element,
    selected: Element,
}
impl Recipients {
    fn close(&self) -> Result {
        self.list.set_attribute("hidden", "")?;
        self.search.remove_attribute("aria-activedescendant")?;
        self.search.set_attribute("aria-expanded", "false")
    }
    fn activate(&self, row: Option<&Element>) -> Result {
        if let Some(old) = self.list.query_selector("[aria-selected=true]")? {
            old.set_attribute("aria-selected", "false")?;
        }
        if let Some(active) = row {
            active.set_attribute("aria-selected", "true")?;
            self.search.set_attribute("aria-activedescendant", &active.id())
        } else {
            self.search.remove_attribute("aria-activedescendant")
        }
    }
    fn open(&self, delta: i32) -> Result {
        let text = self.search.value().trim().to_lowercase();
        let mut matches = Vec::new();
        each(&self.list, "label", |row| {
            let show = matches.len() < 20
                && row.get_attribute("data-search").unwrap_or_default().to_lowercase().contains(&text);
            row.toggle_attribute_with_force("hidden", !show)?;
            if show {
                matches.push(row)
            }
            Ok(())
        })?;
        get(&self.list, "[role=status]")?.toggle_attribute_with_force("hidden", !matches.is_empty())?;
        self.list.remove_attribute("hidden")?;
        self.search.set_attribute("aria-expanded", "true")?;
        if matches.is_empty() {
            return self.search.remove_attribute("aria-activedescendant");
        }
        let previous = matches
            .iter()
            .position(|row| row.get_attribute("aria-selected").as_deref() == Some("true"))
            .unwrap_or_default();
        let index = (previous as i32 + delta).rem_euclid(matches.len() as i32) as usize;
        let active = &matches[index];
        self.activate(Some(active))?;
        if delta != 0 {
            let bounds = self.list.get_bounding_client_rect();
            let item = active.get_bounding_client_rect();
            if item.top() < bounds.top() || item.bottom() > bounds.bottom() {
                active.scroll_into_view_with_bool(delta < 0)
            }
        } else {
            self.list.set_scroll_top(0)
        }
        Ok(())
    }
    fn choose(&self) -> Result {
        let Some(row) = self.list.query_selector("label:has(input:checked)")? else { return Ok(()) };
        self.close()?;
        self.activate(None)?;
        self.search.set_value("");
        self.search.set_attribute("hidden", "")?;
        let name = get(&row, "span")?.text_content();
        get(&self.selected, "span")?.set_text_content(name.as_deref());
        self.selected.remove_attribute("hidden")?;
        get(&self.selected, "button")?.dyn_into::<web_sys::HtmlElement>()?.focus()
    }
    fn key(&self, e: web_sys::KeyboardEvent) -> Result {
        match e.key().as_str() {
            "Escape" => self.close()?,
            "ArrowUp" | "ArrowDown" => self.open(if e.key() == "ArrowUp" { -1 } else { 1 })?,
            "Enter" if !self.list.has_attribute("hidden") => {
                if let Some(row) = self.list.query_selector("label[aria-selected=true]:not([hidden])")? {
                    input(&row, "recipientId")?.click()
                }
            }
            _ => return Ok(()),
        }
        e.prevent_default();
        Ok(())
    }
}
fn message_editor(form: &Element) -> Result {
    let send = get(form, "button[type=submit]")?;
    let body = get(form, "textarea")?.dyn_into::<web_sys::HtmlTextAreaElement>()?;
    let fields = form.clone();
    let update = move |_: Event| {
        send.toggle_attribute_with_force("disabled", !fields.matches(":valid")? || body.value().trim().is_empty())?;
        Ok(())
    };
    listen(form, "input", update.clone())?;
    listen(form, "change", update)?;
    changed(form)
}
fn recipients(root: Element) -> Result {
    let form = root.closest("form")?.ok_or(JsValue::NULL)?;
    let search = get(&root, "input[type=search]")?.dyn_into::<HtmlInputElement>()?;
    let list = get(&root, ".recipient-list")?;
    let selected = get(&root, ".selected-person")?;
    let picker = Recipients { search: search.clone(), list: list.clone(), selected: selected.clone() };
    message_editor(&form)?;
    search.set_attribute("role", "combobox")?;
    search.set_attribute("aria-autocomplete", "list")?;
    search.set_attribute("aria-controls", &list.id())?;
    list.set_attribute("role", "listbox")?;
    list.set_attribute("aria-label", "Personnes disponibles")?;
    each(&list, "input", |radio| radio.set_attribute("tabindex", "-1"))?;
    each(&list, "label", |row| {
        row.set_attribute("role", "option")?;
        row.set_attribute("aria-selected", "false")
    })?;
    let p = picker.clone();
    listen(&list, "mouseover", move |event: Event| {
        if let Some(target) = event.target().and_then(|t| t.dyn_into::<Element>().ok())
            && let Some(row) = target.closest("label[role=option]")?
        {
            p.activate(Some(&row))?;
        }
        Ok(())
    })?;
    picker.close()?;
    search.remove_attribute("hidden")?;
    let p = picker.clone();
    listen(&search, "input", move |_: Event| {
        p.activate(None)?;
        p.open(0)
    })?;
    for event in ["focus", "click"] {
        let p = picker.clone();
        listen(&search, event, move |_: Event| p.open(0))?;
    }
    // Le premier focus ouvre les mêmes suggestions qu’un retour au champ.
    if list.query_selector("input:checked")?.is_some() {
        picker.choose()?
    } else {
        search.focus()?;
    }
    let p = picker.clone();
    listen(&search, "keydown", move |e| p.key(e))?;
    let p = picker.clone();
    listen(&search, "blur", move |_: Event| p.close())?;
    listen(&list, "mousedown", |e: Event| {
        e.prevent_default();
        Ok(())
    })?;
    let p = picker.clone();
    listen(&list, "change", move |_: Event| p.choose())?;
    let remove = get(&selected, "button")?;
    listen(&remove, "click", move |_: Event| {
        if let Some(radio) = picker.list.query_selector("input:checked")? {
            radio.dyn_into::<HtmlInputElement>()?.set_checked(false)
        }
        picker.selected.set_attribute("hidden", "")?;
        picker.search.remove_attribute("hidden")?;
        changed(&picker.search)?;
        picker.search.focus()
    })?;
    changed(&form)
}

fn adjustment(form: Element) -> Result {
    let quantity = input(&form, "quantity")?;
    let date = input(&form, "effectiveDate")?;
    let reason = get(&form, "textarea[name=reason]")?.dyn_into::<web_sys::HtmlTextAreaElement>()?;
    let submit = get(&form, "button")?.dyn_into::<web_sys::HtmlButtonElement>()?;
    let subtract = get(&form, "input[value=remove]")?.dyn_into::<HtmlInputElement>()?;
    let output = get(&form, "output")?;
    let current = get(&output, ".current")?;
    let preview = get(&output, ".projected")?;
    let fields = form.clone();
    let update = move |_: Event| {
        let balance = get(&fields, "option:checked")?
            .get_attribute("data-available")
            .and_then(|v| v.parse::<f64>().ok())
            .ok_or(JsValue::NULL)?;
        let amount = quantity.value_as_number();
        let valid = amount.is_finite() && quantity.validity().valid();
        submit.set_disabled(!valid || !date.validity().valid() || reason.value().trim().chars().count() < 3);
        let delta = if valid { amount } else { 0.0 };
        let projected = if subtract.checked() { balance - delta } else { balance + delta };
        current.set_text_content(Some(&format!("{balance} j").replace('.', ",")));
        preview.set_text_content(Some(&format!("{projected} j").replace('.', ",")));
        preview.class_list().toggle_with_force("negative", projected < 0.0)?;
        output.remove_attribute("hidden")
    };
    listen(&form, "input", update.clone())?;
    listen(&form, "change", update)?;
    changed(&form)
}

// Le HTML seul associe chaque radio au formulaire qui la suit. Une fois
// le sélecteur actif, les formulaires occupent leur propre ligne de grille.
fn leave_types(settings: Element) -> Result {
    let list = get(&settings, ".type-list")?;
    let mut panels = Vec::new();
    each(&list, "section", |panel| {
        let choice = input(&panel.previous_element_sibling().ok_or(JsValue::NULL)?, "selected-type")?;
        let privacy = get(&panel, "select[name=privacyLevel]")?.dyn_into::<HtmlSelectElement>()?;
        let rest = input(&panel, "countsAsRest")?;
        let source = privacy.clone();
        let sync = move |_: Event| {
            let private = source.value() != "PUBLIC";
            if private {
                rest.set_checked(false);
            }
            rest.set_disabled(private);
            rest.parent_element().ok_or(JsValue::NULL)?.toggle_attribute_with_force("hidden", private)?;
            Ok(())
        };
        sync(Event::new("change")?)?;
        listen(&privacy, "change", sync)?;
        settings.append_child(&panel)?;
        panels.push((choice, panel));
        Ok(())
    })?;
    let select = move |_: Event| {
        for (radio, panel) in &panels {
            panel.toggle_attribute_with_force("hidden", !radio.checked())?;
        }
        Ok(())
    };
    select(Event::new("change")?)?;
    listen(&list, "change", select)
}
fn bind_color(root: Element) -> Result {
    let fallback = root.get_attribute("data-default").ok_or(JsValue::NULL)?;
    let color = get(&root, "input[name]")?.dyn_into::<HtmlInputElement>()?;
    let swatch = get(&root, "input[type=color]")?.dyn_into::<HtmlInputElement>()?;
    let reset = get(&root, "button")?;
    let target = color.clone();
    let choice = swatch.clone();
    listen(&swatch, "input", move |_: Event| {
        target.set_value(&choice.value());
        changed(&target)
    })?;
    let target = swatch.clone();
    let source = color.clone();
    listen(&color, "input", move |_: Event| {
        let text = source.value();
        if text.is_empty() {
            target.set_value(&fallback)
        } else if text.len() == 7 && text.starts_with('#') && text.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit) {
            target.set_value(&text)
        }
        Ok(())
    })?;
    listen(&reset, "click", move |_: Event| {
        color.set_value("");
        color.dispatch_event(&Event::new("input")?)?;
        changed(&color)
    })?;
    swatch.remove_attribute("hidden")?;
    reset.remove_attribute("hidden")
}

fn document_outline(doc: &Document) -> Result {
    let Some(sidebar) = doc.query_selector(".docs>aside")? else { return Ok(()) };
    let mut sections = Vec::new();
    each(&sidebar, "ol a", |link| {
        if let Some(href) = link.get_attribute("href")
            && let Some(id) = href.strip_prefix('#')
            && let Some(section) = doc.get_element_by_id(id)
        {
            sections.push((link, section));
        }
        Ok(())
    })?;
    let mut current: Option<Element> = None;
    let mut update = move || {
        let Some((link, _)) = sections.iter().find(|(_, section)| section.get_bounding_client_rect().bottom() > 96.0)
        else {
            return Ok(());
        };
        if current.as_ref() != Some(link) {
            if let Some(old) = current.replace(link.clone()) {
                old.remove_attribute("aria-current")?;
            }
            link.set_attribute("aria-current", "location")?;
        }
        Ok(())
    };
    update()?;
    listen(doc, "scroll", move |_: Event| update())
}

fn planning_period(form: &Element) -> Result {
    let start = input(form, "debut")?;
    let end = input(form, "fin")?;
    // Les deux bornes sont incluses. Le contrôle date fait le calcul en jours civils.
    let limit = start.clone_node()?.dyn_into::<HtmlInputElement>()?;
    let field = start.clone();
    let update = move |_: Event| {
        let value = start.value();
        end.set_min(&value);
        end.remove_attribute("max")?;
        if !value.is_empty() {
            // valueAsNumber pour type=date est le nombre de millisecondes depuis minuit UTC.
            limit.set_value_as_number(start.value_as_number() + 61.0 * 86_400_000.0);
            end.set_max(&limit.value());
        }
        Ok(())
    };
    listen(&field, "input", update.clone())?;
    listen(&field, "change", update)?;
    changed(&field)
}

fn role_editor(form: Element) -> Result {
    let panel = form.closest("details")?.ok_or(JsValue::NULL)?;
    let kind = get(&form, "[name=kind]")?.dyn_into::<HtmlSelectElement>()?;
    let level = input(&form, "level")?;
    let source = kind.clone();
    listen(&kind, "change", move |_: Event| {
        if source.value() == "APP" {
            level.set_value("0")
        }
        Ok(())
    })?;
    let cancel = get(&form, "button[type=reset]")?;
    cancel.remove_attribute("hidden")?;
    listen(&form, "reset", move |_: Event| {
        for nested in ["details.role-icon", "details[open]"] {
            if let Some(el) = panel.query_selector(nested)? {
                el.remove_attribute("open")?;
            }
        }
        panel.remove_attribute("open")?;
        get(&panel, "summary")?.dyn_into::<web_sys::HtmlElement>()?.focus()
    })
}

pub(super) fn setup(doc: &Document) -> Result {
    if let Some(root) = doc.query_selector("main:has(.role-new)")? {
        each(&root, "form.role-fields", role_editor)?;
    }
    if let Some(form) = doc.get_element_by_id("planning-period") {
        planning_period(&form)?;
    }
    if let Some(form) = doc.get_element_by_id("record-absence") {
        let start = input(&form, "startDate")?;
        let end = input(&form, "endDate")?;
        let single = get(&form, ".single-day")?;
        let multiple = get(&form, ".multi-day")?;
        let update = move |_: Event| {
            let same = start.value() == end.value();
            single.toggle_attribute_with_force("hidden", !same)?;
            multiple.toggle_attribute_with_force("hidden", same)?;
            Ok(())
        };
        listen(&form, "input", update.clone())?;
        listen(&form, "change", update)?;
        changed(&form)?;
    }
    if let Some(form) = doc.get_element_by_id("celebrations") {
        let picker = get(&form, ".glyph-picker")?;
        let symbol = input(&form, "birthdayEmoji")?;
        let refresh = {
            let symbol = symbol.clone();
            let buttons = picker.clone();
            let preview = get(&form, ".birthday strong span")?;
            move |_: Event| {
                preview.set_text_content(Some(&symbol.value()));
                each(&buttons, "button[data-symbol]", |button| {
                    let active = button.get_attribute("data-symbol").as_deref() == Some(symbol.value().as_str());
                    button.set_attribute("aria-pressed", if active { "true" } else { "false" })
                })
            }
        };
        listen(&symbol, "input", refresh)?;
        each(&picker, "button[data-symbol]", |button| {
            let emoji = button.get_attribute("data-symbol").ok_or(JsValue::NULL)?;
            let field = symbol.clone();
            listen(&button, "click", move |_: Event| {
                field.set_value(&emoji);
                field.dispatch_event(&Event::new("input")?)?;
                changed(&field)
            })
        })?;
        symbol.dispatch_event(&Event::new("input")?)?;
        picker.remove_attribute("hidden")?;
        bind_color(get(&form, ".birthday-ink")?)?;
    }
    for id in ["school-zone", "guide-select"] {
        let Some(select) = doc.get_element_by_id(id) else { continue };
        let picker = select.clone().dyn_into::<HtmlSelectElement>()?;
        let form = picker.form().ok_or(JsValue::NULL)?;
        let target = form.clone();
        listen(&select, "change", move |_: Event| target.request_submit())?;
        if id == "school-zone" {
            element(doc, "save-school-zone")?.set_attribute("hidden", "")?;
        } else {
            form.remove_attribute("hidden")?;
            document_outline(doc)?;
        }
    }
    if let Some(reply) = doc.query_selector(".reply-message")? {
        message_editor(&reply)?;
    }
    if let Some(root) = doc.get_element_by_id("recipients") {
        recipients(root)?
    }
    if let Some(form) = doc.get_element_by_id("adjust-request") {
        adjustment(form)?
    }
    if let Some(form) = doc.get_element_by_id("member-search") {
        member_search(doc, form)?
    }
    if let Some(root) = doc.get_element_by_id("daily-catalog") {
        catalog(doc, root)?;
    }
    if let Some(scope) = doc.get_element_by_id("banner-scope") {
        banner_scope(doc, scope)?
    }
    if let Some(form) = doc.get_element_by_id("team-search") {
        current_team(doc, form)?
    }
    let Some(main) = doc.get_element_by_id("contenu") else { return Ok(()) };
    if let Some(form) = doc.get_element_by_id("replacement") {
        replacement(form)?
    }
    if let Some(root) = doc.get_element_by_id("permissions") {
        permissions(root)?
    }
    if let Some(bar) = doc.get_element_by_id("decision-filter") {
        decisions(doc, bar)?
    }
    each(&main, "form.rotation", groups)?;
    each(&main, ".team-color, .type-color", |root| {
        let color = input(&root, "color")?;
        let swatch = color.clone();
        let value = get(&root, "output, code")?;
        let upper = value.tag_name() == "OUTPUT";
        listen(&color, "input", move |_: Event| {
            let text = swatch.value();
            value.set_text_content(Some(&if upper { text.to_ascii_uppercase() } else { text }));
            Ok(())
        })
    })?;
    if let Some(settings) = main.query_selector(".type-settings")? {
        leave_types(settings)?;
    }
    if let Some(form) = main.query_selector("form.features:has(.feature-count)")? {
        feature_totals(&form)?;
        get(&main, "#feature-filter")?.set_attribute("hidden", "")?;
        get(&form, ".save-features")?.set_attribute("hidden", "")?;
        get(&form, ".feature-tools")?.remove_attribute("hidden")?;
        let source = form.clone();
        listen(&form, "change", move |_: Event| {
            close_profile(&source)?;
            feature_totals(&source)
        })?;
    }
    each(&main, ".presets", |bar| {
        let form = bar.closest("form")?.ok_or(JsValue::NULL)?;
        listen(&bar, "click", move |event: Event| {
            let Some(b) = event.target().and_then(|t| t.dyn_into::<Element>().ok()) else { return Ok(()) };
            if b.has_attribute("data-feature") {
                close_profile(&form)?;
                b.set_attribute("aria-pressed", "true")?;
                feature_profile(&form, &b, false)?;
            }
            if let Some(action) = b.get_attribute("data-profile-action") {
                if action == "apply" {
                    let selected = get(&form, "[data-feature][aria-pressed=true]")?;
                    feature_profile(&form, &selected, true)?;
                }
                close_profile(&form)?;
            }
            if let Some(key) = b.get_attribute("data-preset") {
                let panel = get(&form, ".confirm-preset")?;
                panel.set_attribute("data-choice", &key)?;
                let example = match key.as_str() {
                    "office" => "Bureau · 9 h – 12 h et 13 h – 17 h",
                    "2x8" => "2×8 · 6 h – 14 h et 14 h – 22 h",
                    _ => "3×8 · 6 h – 14 h, 14 h – 22 h et 22 h – 6 h",
                };
                get(&panel,"p")?.set_text_content(Some(&format!("{example}. Remplacer les créneaux, pauses et le cycle par défaut du formulaire en conservant les postes et les règles ?")));
                panel.remove_attribute("hidden")?;
            }
            if let Some(action) = b.get_attribute("data-confirm") {
                let panel = get(&form, ".confirm-preset")?;
                if action == "apply" {
                    preset(&form, &panel.get_attribute("data-choice").unwrap_or_default())?;
                }
                panel.set_attribute("hidden", "")?;
            }
            Ok(())
        })?;
        bar.remove_attribute("hidden")
    })
}
