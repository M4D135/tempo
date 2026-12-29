//! Actualise uniquement les pastilles de la navigation autorisée par le serveur.
use super::*;
use std::{cell::Cell, rc::Rc};
use wasm_bindgen_futures::{JsFuture, spawn_local};
use web_sys::{RequestCache, RequestInit, RequestMode, RequestRedirect, Response, VisibilityState};

#[path = "../counter_labels.rs"]
mod counter_labels;
use counter_labels::{compact_count, notification_label};

#[derive(Debug, PartialEq)]
struct Counters {
    notifications: i64,
    messages: i64,
    approvals: i64,
}

impl Counters {
    fn parse(body: &str) -> Option<Self> {
        let data: serde_json::Value = serde_json::from_str(body).ok()?;
        let count = |key: &str| data.get(key)?.as_i64().filter(|n| *n >= 0);
        Some(Self {
            notifications: count("unreadNotifications")?,
            messages: count("unreadMessages")?,
            approvals: count("pendingApprovals")?,
        })
    }

    fn update(&self, doc: &Document) -> Result {
        if let Some(bell) = doc.query_selector(".topactions a.bell")? {
            bell.set_attribute("aria-label", &notification_label(self.notifications))?;
            badge(doc, &bell, self.notifications, true)?;
        }
        if let Some(more) = doc.query_selector(".mobilebar button[aria-controls='more-nav']")? {
            badge(doc, &more, self.messages.saturating_add(self.approvals), true)?;
        }
        for (path, total) in [("/messagerie", self.messages), ("/validations", self.approvals)] {
            let links =
                doc.query_selector_all(&format!(":is(.navitems,#more-nav) > a:not(.shortcut)[href='{path}']"))?;
            for i in 0..links.length() {
                let link = links.get(i).ok_or(JsValue::NULL)?.dyn_into::<Element>()?;
                badge(doc, &link, total, false)?;
            }
        }
        Ok(())
    }
}

fn badge(doc: &Document, owner: &Element, total: i64, compact: bool) -> Result {
    let existing = owner.query_selector(":scope > .count")?;
    if total == 0 {
        if let Some(el) = existing {
            el.remove();
        }
        return Ok(());
    }
    let el = match existing {
        Some(el) => el,
        None => {
            let el = doc.create_element(if owner.tag_name() == "BUTTON" { "b" } else { "span" })?;
            el.set_class_name("count");
            owner.append_child(&el)?;
            el
        }
    };
    let value = if compact { compact_count(total) } else { total.to_string() };
    el.set_text_content(Some(&value));
    Ok(())
}

async fn read() -> Result<Counters> {
    let opts = RequestInit::new();
    opts.set_cache(RequestCache::NoStore);
    opts.set_mode(RequestMode::SameOrigin);
    opts.set_redirect(RequestRedirect::Error);
    let response: Response =
        JsFuture::from(web_sys::window().ok_or(JsValue::NULL)?.fetch_with_str_and_init("/api/v1/me/counters", &opts))
            .await?
            .dyn_into()?;
    if !response.ok() {
        return Err(JsValue::NULL);
    }
    let body = JsFuture::from(response.text()?).await?.as_string().ok_or(JsValue::NULL)?;
    Counters::parse(&body).ok_or(JsValue::NULL)
}

pub(super) fn setup(doc: &Document) -> Result {
    // Ces deux tableaux ont déjà leur propre actualisation dans clock.rs.
    if doc.query_selector(".topactions a.bell")?.is_none() || doc.query_selector("#clock,#team-now")?.is_some() {
        return Ok(());
    }
    let busy = Rc::new(Cell::new(false));
    let page = doc.clone();
    let refresh = move || {
        if page.visibility_state() != VisibilityState::Visible || busy.replace(true) {
            return;
        }
        let busy = busy.clone();
        let page = page.clone();
        spawn_local(async move {
            let reply = read().await;
            busy.set(false);
            if let Ok(counts) = reply
                && page.visibility_state() == VisibilityState::Visible
            {
                let _ = counts.update(&page);
            }
        });
    };
    let timer = Closure::<dyn FnMut()>::new(refresh.clone());
    web_sys::window()
        .ok_or(JsValue::NULL)?
        .set_interval_with_callback_and_timeout_and_arguments_0(timer.as_ref().unchecked_ref(), 180_000)?;
    timer.forget();
    listen(doc, "visibilitychange", move |_: Event| {
        refresh();
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counters_change_together_or_keep_the_previous_display() {
        for n in [0, 1, 9, 10, 100, 0] {
            let body = format!(r#"{{"pendingApprovals":2,"unreadMessages":3,"unreadNotifications":{n}}}"#);
            assert_eq!(Counters::parse(&body), Some(Counters { notifications: n, messages: 3, approvals: 2 }));
        }
        for invalid in [
            "{}",
            "<html>",
            r#"{"unreadNotifications":1,"unreadMessages":3}"#,
            r#"{"pendingApprovals":-1,"unreadMessages":3,"unreadNotifications":1}"#,
        ] {
            assert_eq!(Counters::parse(invalid), None);
        }
    }
}
