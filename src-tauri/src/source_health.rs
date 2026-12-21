//! Remembers which titles actually played (or failed) so Inicio can put titles with
//! working sources first. Keyed per title, not per provider: a movie that plays from
//! any source counts as healthy. Stored as a small JSON file next to the image cache
//! (no database schema change).

use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

const MAX_ENTRIES: usize = 6000;
/// A success is trusted for a week; a failure hides a title for a day.
const OK_TTL_SECS: i64 = 7 * 24 * 3600;
const FAIL_TTL_SECS: i64 = 24 * 3600;

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Entry {
    #[serde(default)]
    pub ok_at: i64,
    #[serde(default)]
    pub fail_at: i64,
    #[serde(default)]
    pub fails: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Tier {
    /// Played or answered recently.
    Verified = 0,
    /// Never checked.
    Unknown = 1,
    /// Failed recently and has not worked since.
    Failing = 2,
}

static STORE: Lazy<Mutex<HashMap<String, Entry>>> = Lazy::new(|| Mutex::new(load()));

fn file_path() -> PathBuf {
    let base = dirs::data_local_dir().unwrap_or_else(std::env::temp_dir);
    base.join("SuperTV-Tauri").join("source_health.json")
}

fn load() -> HashMap<String, Entry> {
    std::fs::read(file_path())
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

/// Same title from different providers shares one key: TMDB id when known,
/// otherwise normalized title + year.
pub fn key_for(tmdb_id: Option<i64>, kind: &str, title_key: &str, year: Option<&str>) -> String {
    match tmdb_id {
        Some(id) => format!("{kind}:t{id}"),
        None => format!("{kind}:{}|{}", title_key, year.unwrap_or("")),
    }
}

pub fn tier_at(e: Option<&Entry>, at: i64) -> Tier {
    let Some(e) = e else { return Tier::Unknown };
    let fresh_fail = e.fail_at > 0 && at - e.fail_at < FAIL_TTL_SECS && e.fail_at >= e.ok_at;
    if fresh_fail {
        return Tier::Failing;
    }
    if e.ok_at > 0 && at - e.ok_at < OK_TTL_SECS {
        return Tier::Verified;
    }
    Tier::Unknown
}

pub fn tier(key: &str) -> Tier {
    let at = now();
    STORE.lock().map(|m| tier_at(m.get(key), at)).unwrap_or(Tier::Unknown)
}

/// Seconds since the title was last checked either way (None = never).
pub fn last_checked_age(key: &str) -> Option<i64> {
    let at = now();
    STORE.lock().ok()?.get(key).map(|e| at - e.ok_at.max(e.fail_at))
}

pub fn snapshot() -> HashMap<String, Entry> {
    STORE.lock().map(|m| m.clone()).unwrap_or_default()
}

pub fn record(key: &str, ok: bool) {
    let at = now();
    if let Ok(mut m) = STORE.lock() {
        let e = m.entry(key.to_string()).or_default();
        if ok {
            e.ok_at = at;
            e.fails = 0;
        } else {
            e.fail_at = at;
            e.fails = e.fails.saturating_add(1);
        }
        if m.len() > MAX_ENTRIES {
            // Drop the stalest entries.
            let mut ages: Vec<(String, i64)> = m.iter().map(|(k, e)| (k.clone(), e.ok_at.max(e.fail_at))).collect();
            ages.sort_by_key(|(_, t)| *t);
            for (k, _) in ages.into_iter().take(m.len() - MAX_ENTRIES) {
                m.remove(&k);
            }
        }
    }
    schedule_save();
}

static SAVE_PENDING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Coalesces bursts of updates (the background checker records many at once).
fn schedule_save() {
    if SAVE_PENDING.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(|| {
        std::thread::sleep(std::time::Duration::from_secs(3));
        SAVE_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);
        let data = snapshot();
        if let Ok(json) = serde_json::to_vec(&data) {
            let path = file_path();
            if let Some(dir) = path.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            let tmp = path.with_extension("part");
            if std::fs::write(&tmp, json).is_ok() && std::fs::rename(&tmp, &path).is_err() {
                let _ = std::fs::remove_file(&tmp);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tiers_follow_the_latest_outcome() {
        let t = 1_000_000;
        assert_eq!(tier_at(None, t), Tier::Unknown);
        let ok = Entry { ok_at: t - 60, fail_at: 0, fails: 0 };
        assert_eq!(tier_at(Some(&ok), t), Tier::Verified);
        let failed = Entry { ok_at: t - 600, fail_at: t - 60, fails: 1 };
        assert_eq!(tier_at(Some(&failed), t), Tier::Failing);
        let recovered = Entry { ok_at: t - 10, fail_at: t - 60, fails: 0 };
        assert_eq!(tier_at(Some(&recovered), t), Tier::Verified);
        let old_fail = Entry { ok_at: 0, fail_at: t - FAIL_TTL_SECS - 1, fails: 3 };
        assert_eq!(tier_at(Some(&old_fail), t), Tier::Unknown);
        let old_ok = Entry { ok_at: t - OK_TTL_SECS - 1, fail_at: 0, fails: 0 };
        assert_eq!(tier_at(Some(&old_ok), t), Tier::Unknown);
    }

    #[test]
    fn same_title_shares_a_key_across_providers() {
        assert_eq!(key_for(Some(42), "movie", "x", None), key_for(Some(42), "movie", "otro", Some("2020")));
        assert_ne!(key_for(None, "movie", "duna", Some("2021")), key_for(None, "movie", "duna", Some("1984")));
    }
}
