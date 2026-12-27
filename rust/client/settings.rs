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
fn feature_profile(form: &Element, which: &str) -> Result {
    let mut skipped = 0;
    let mut edits = 0;
    each(form, "section select", |el| {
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
        if select.query_selector(&format!("option[value={value}]"))?.is_none() {
            skipped += 1;
            return Ok(());
        }
        select.set_value(value);
        changed(&select)?;
        edits += 1;
        Ok(())
    })?;
    let warning = if skipped > 0 { " Les outils bloqués par l’entreprise restent désactivés." } else { "" };
    get(form, ".profile-result")?
        .set_text_content(Some(&format!("{edits} réglages préparés.{warning} Vérifiez vos choix puis enregistrez.")));
    Ok(())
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
        input(root, &format!("s{i}.tomorrow"))?.set_checked(code == "N");
        if let Ok(remove) = input(root, &format!("s{i}.remove")) {
            remove.set_checked(false)
        }
        get(root, &format!("[data-slot='{i}'] legend"))?.set_text_content(Some(if code.is_empty() {
            "Nouveau créneau"
        } else {
            label
        }));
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

fn groups(form: Element) -> Result {
    let tools = get(&form, ".members-tools")?;
    let search = get(&tools, "input")?.dyn_into::<HtmlInputElement>()?;
    let list = form.clone();
    let filter = search.clone();
    listen(&search, "input", move |_: Event| {
        let q = filter.value().to_lowercase();
        each(&list, ".member", |label| {
            let visible = label.text_content().unwrap_or_default().to_lowercase().contains(&q);
            label.toggle_attribute_with_force("hidden", !visible)?;
            Ok(())
        })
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
    tools.remove_attribute("hidden")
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
    let reset = get(&bar, "button")?;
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
        let count = if visible == 0 {
            "Aucune décision pour ces filtres".to_string()
        } else if value == "all" && !only {
            format!("{total} décision{plural}")
        } else {
            format!("{visible} sur {total} décision{plural}")
        };
        status.set_text_content(Some(&count));
        reset.toggle_attribute_with_force("hidden", visible != 0)?;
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
    let apply = move |_: Event| {
        let text = String::from(js_sys::JsString::from(query.value().trim()).normalize("NFD")).to_lowercase();
        let needle = text.replace(|c: char| ('\u{300}'..='\u{36f}').contains(&c), "");
        let value = state.value();
        let mut count = 0;
        each(&list, "[data-state]", |el| {
            let show = (value.is_empty() || el.get_attribute("data-state").as_deref() == Some(&value))
                && el.get_attribute("data-name").unwrap_or_default().contains(&needle);
            el.toggle_attribute_with_force("hidden", !show)?;
            count += usize::from(show);
            Ok(())
        })?;
        get(&list, "[role=status]")?.toggle_attribute_with_force("hidden", count > 0)?;
        Ok(())
    };
    listen(&form, "input", apply)
}

pub(super) fn setup(doc: &Document) -> Result {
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
    each(&main, ".presets", |bar| {
        let form = bar.closest("form")?.ok_or(JsValue::NULL)?;
        listen(&bar, "click", move |event: Event| {
            let Some(b) = event.target().and_then(|t| t.dyn_into::<Element>().ok()) else { return Ok(()) };
            if let Some(key) = b.get_attribute("data-feature") {
                feature_profile(&form, &key)?;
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
