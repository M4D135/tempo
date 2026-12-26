use axum::http::HeaderMap;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};
pub type Key = [u8; 32];
#[derive(Default)]
pub struct Limits(Mutex<Windows>);
#[derive(Default)]
struct Windows {
    changes: usize,
    entries: HashMap<Key, (u32, Instant)>,
}

pub fn key(scope: &str, actor: &str, route: &str) -> Key {
    Sha256::digest(format!("{scope}\0{actor}\0{route}")).into()
}
pub fn ip(h: &HeaderMap) -> String {
    h.get_all("x-forwarded-for")
        .iter()
        .next_back()
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.rsplit(',').next())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .unwrap_or("anon")
        .chars()
        .take(64)
        .collect()
}
impl Limits {
    pub fn count(&self, k: Key) -> u32 {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entries
            .get(&k)
            .filter(|(_, end)| *end > Instant::now())
            .map_or(0, |(n, _)| *n)
    }
    pub fn clear(&self, k: Key) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).entries.remove(&k);
    }
    pub fn take(&self, k: Key, max: u32, window: Duration) -> Result<u32, u64> {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        state.changes += 1;
        if state.changes >= 1000 {
            state.entries.retain(|_, (_, end)| *end > now);
            state.changes = 0;
        }
        let (n, end) = state.entries.entry(k).or_insert((0, now));
        if *end <= now {
            *n = 0;
            *end = now.checked_add(window).unwrap_or(now + Duration::from_secs(60));
        }
        *n = n.saturating_add(1);
        if *n > max {
            Err((end.saturating_duration_since(now).as_millis() as u64).div_ceil(1000).max(1))
        } else {
            Ok(*n)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn budget() {
        let l = Limits::default();
        let k = key("s", "a", "b");
        assert_eq!(l.count(k), 0);
        assert_eq!(l.take(k, 1, Duration::from_secs(1)), Ok(1));
        assert_eq!(l.take(k, 1, Duration::from_secs(1)), Err(1));
        assert_eq!(l.count(key("s", "a", "c")), 0);
        l.clear(k);
        assert_eq!(l.count(k), 0);
    }
}
