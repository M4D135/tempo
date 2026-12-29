//! Libellés communs au rendu HTML et au rafraîchissement WebAssembly.
pub(super) fn compact_count(count: i64) -> String {
    if count > 9 { "9+".to_owned() } else { count.to_string() }
}

pub(super) fn notification_label(unread: i64) -> String {
    if unread > 0 { format!("Notifications — {unread} non lues") } else { "Notifications".to_owned() }
}
