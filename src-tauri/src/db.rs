use crate::models::{LiveCategory, MediaItem};
use crate::providers::norm_search;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WatchProgressRow {
    pub profile_id: String,
    pub item_id: String,
    pub title: String,
    pub kind: String,
    pub poster_url: Option<String>,
    pub season: i32,
    pub episode: i32,
    pub position_sec: f64,
    pub duration_sec: f64,
    pub updated_at: i64,
    pub item_json: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OfflineDownloadRow {
    pub id: String,
    pub title: String,
    pub poster_url: Option<String>,
    pub stream_url: String,
    pub file_path: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub status: String, // "downloading" | "paused" | "completed" | "error"
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EpgSearchHit {
    pub channel_key: String,
    pub title: String,
    pub start_ts: i64,
    pub end_ts: i64,
    pub is_live_now: bool,
}

pub fn db_path() -> PathBuf {
    let base = dirs::data_local_dir().unwrap_or_else(std::env::temp_dir);
    base.join("SuperTV-Tauri").join("supertv.db")
}

fn open_db() -> Result<Connection, String> {
    let p = db_path();
    if let Some(parent) = p.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let conn = Connection::open(p).map_err(|e| e.to_string())?;
    conn.execute_batch(
        "PRAGMA journal_mode=WAL;
         PRAGMA synchronous=NORMAL;
         PRAGMA temp_store=MEMORY;
         CREATE TABLE IF NOT EXISTS vod_items (
             id TEXT PRIMARY KEY,
             title_norm TEXT NOT NULL,
             kind TEXT NOT NULL,
             source_id TEXT NOT NULL,
             json TEXT NOT NULL
         );
         CREATE VIRTUAL TABLE IF NOT EXISTS vod_fts USING fts5(
             id UNINDEXED,
             title_norm,
             grp_norm,
             tokenize='unicode61 remove_diacritics 2'
         );
         CREATE TABLE IF NOT EXISTS live_categories (
             ord INTEGER NOT NULL,
             id TEXT PRIMARY KEY,
             name TEXT NOT NULL,
             cnt INTEGER NOT NULL,
             is_magis INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS live_channels (
             cat_id TEXT NOT NULL,
             ord INTEGER NOT NULL,
             id TEXT NOT NULL,
             title_norm TEXT NOT NULL,
             json TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_live_cat ON live_channels(cat_id, ord);

         CREATE TABLE IF NOT EXISTS watch_progress (
             profile_id TEXT NOT NULL,
             item_id TEXT NOT NULL,
             title TEXT NOT NULL,
             kind TEXT NOT NULL,
             poster_url TEXT,
             season INTEGER NOT NULL DEFAULT 0,
             episode INTEGER NOT NULL DEFAULT 0,
             position_sec REAL NOT NULL DEFAULT 0,
             duration_sec REAL NOT NULL DEFAULT 0,
             updated_at INTEGER NOT NULL,
             item_json TEXT NOT NULL,
             PRIMARY KEY (profile_id, item_id)
         );
         CREATE INDEX IF NOT EXISTS idx_watch_recent ON watch_progress(profile_id, updated_at DESC);

         CREATE TABLE IF NOT EXISTS server_stats (
             source_key TEXT PRIMARY KEY,
             success_count INTEGER NOT NULL DEFAULT 0,
             fail_count INTEGER NOT NULL DEFAULT 0,
             avg_latency_ms REAL NOT NULL DEFAULT 1000.0,
             last_ok_ts INTEGER NOT NULL DEFAULT 0
         );

         CREATE TABLE IF NOT EXISTS epg_programs (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             channel_key TEXT NOT NULL,
             title TEXT NOT NULL,
             title_norm TEXT NOT NULL,
             start_ts INTEGER NOT NULL,
             end_ts INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_epg_time ON epg_programs(start_ts, end_ts);
         CREATE VIRTUAL TABLE IF NOT EXISTS epg_fts USING fts5(
             prog_id UNINDEXED,
             channel_key,
             title_norm,
             tokenize='unicode61 remove_diacritics 2'
         );

         CREATE TABLE IF NOT EXISTS downloads (
             id TEXT PRIMARY KEY,
             title TEXT NOT NULL,
             poster_url TEXT,
             stream_url TEXT NOT NULL,
             file_path TEXT NOT NULL,
             downloaded_bytes INTEGER NOT NULL DEFAULT 0,
             total_bytes INTEGER NOT NULL DEFAULT 0,
             status TEXT NOT NULL DEFAULT 'paused',
             updated_at INTEGER NOT NULL
         );

         CREATE TABLE IF NOT EXISTS kv_store (
             k TEXT PRIMARY KEY,
             v TEXT NOT NULL
         );

         CREATE TABLE IF NOT EXISTS image_cache (
             url TEXT PRIMARY KEY,
             local_path TEXT NOT NULL,
             mime TEXT NOT NULL,
             size_bytes INTEGER NOT NULL,
             last_used_ts INTEGER NOT NULL
         );",
    )
    .map_err(|e| e.to_string())?;
    Ok(conn)
}

const CATALOG_SHRINK_DENOMINATOR: usize = 4;
const CATALOG_SHRINK_MIN_NUMERATOR: usize = 3;

fn catalog_rewrite_is_safe(
    existing_vod: usize,
    existing_live: usize,
    new_vod: usize,
    new_live: usize,
) -> bool {
    if new_vod == 0 && new_live == 0 {
        return false;
    }
    let keeps_vod = existing_vod == 0
        || new_vod.saturating_mul(CATALOG_SHRINK_DENOMINATOR)
            >= existing_vod.saturating_mul(CATALOG_SHRINK_MIN_NUMERATOR);
    let keeps_live = existing_live == 0
        || new_live.saturating_mul(CATALOG_SHRINK_DENOMINATOR)
            >= existing_live.saturating_mul(CATALOG_SHRINK_MIN_NUMERATOR);
    keeps_vod && keeps_live
}

pub fn catalog_replacement_is_safe(new_vod: usize, new_live: usize) -> bool {
    let Ok(conn) = open_db() else { return false };
    let existing_vod: usize = conn
        .query_row("SELECT COUNT(*) FROM vod_items", [], |r| r.get::<_, i64>(0))
        .map(|n| n.max(0) as usize)
        .unwrap_or(0);
    let existing_live: usize = conn
        .query_row("SELECT COUNT(*) FROM live_channels", [], |r| r.get::<_, i64>(0))
        .map(|n| n.max(0) as usize)
        .unwrap_or(0);
    catalog_rewrite_is_safe(existing_vod, existing_live, new_vod, new_live)
}

pub fn save_catalog_sqlite(
    vod: &[MediaItem],
    live_categories: &[LiveCategory],
    live_by_cat: &HashMap<String, Vec<MediaItem>>,
) -> Result<(), String> {
    if vod.is_empty() && live_by_cat.is_empty() {
        return Ok(());
    }
    let mut conn = open_db()?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let existing_vod: usize = tx
        .query_row("SELECT COUNT(*) FROM vod_items", [], |r| r.get::<_, i64>(0))
        .map_err(|e| e.to_string())?
        .max(0) as usize;
    let existing_live: usize = tx
        .query_row("SELECT COUNT(*) FROM live_channels", [], |r| r.get::<_, i64>(0))
        .map_err(|e| e.to_string())?
        .max(0) as usize;
    let new_live: usize = live_by_cat.values().map(Vec::len).sum();
    if !catalog_rewrite_is_safe(existing_vod, existing_live, vod.len(), new_live) {
        return Ok(());
    }

    tx.execute("DELETE FROM vod_items", []).map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM vod_fts", []).map_err(|e| e.to_string())?;
    {
        let mut stmt_item = tx
            .prepare("INSERT OR REPLACE INTO vod_items (id, title_norm, kind, source_id, json) VALUES (?1, ?2, ?3, ?4, ?5)")
            .map_err(|e| e.to_string())?;
        let mut stmt_fts = tx
            .prepare("INSERT INTO vod_fts (id, title_norm, grp_norm) VALUES (?1, ?2, ?3)")
            .map_err(|e| e.to_string())?;

        for item in vod {
            if let Ok(json) = serde_json::to_string(item) {
                let tn = norm_search(&item.title);
                let tn_fts = match item.original_title.as_deref() {
                    Some(ot) if !ot.trim().is_empty() => format!("{} {}", tn, norm_search(ot)),
                    _ => tn.clone(),
                };
                let gn = format!(
                    "{} {}",
                    norm_search(item.group.as_deref().unwrap_or("")),
                    norm_search(&item.source_name)
                );
                let _ = stmt_item.execute(params![item.id, tn, item.kind, item.source_id, json]);
                let _ = stmt_fts.execute(params![item.id, tn_fts, gn.trim()]);
            }
        }
    }

    tx.execute("DELETE FROM live_categories", []).map_err(|e| e.to_string())?;
    {
        let mut stmt_cat = tx
            .prepare("INSERT OR REPLACE INTO live_categories (ord, id, name, cnt, is_magis) VALUES (?1, ?2, ?3, ?4, ?5)")
            .map_err(|e| e.to_string())?;
        for (i, c) in live_categories.iter().enumerate() {
            let _ = stmt_cat.execute(params![
                i as i64,
                c.id,
                c.name,
                c.count as i64,
                if c.is_magis { 1i64 } else { 0i64 }
            ]);
        }
    }

    tx.execute("DELETE FROM live_channels", []).map_err(|e| e.to_string())?;
    {
        let mut stmt_ch = tx
            .prepare("INSERT INTO live_channels (cat_id, ord, id, title_norm, json) VALUES (?1, ?2, ?3, ?4, ?5)")
            .map_err(|e| e.to_string())?;
        for (cat_id, list) in live_by_cat {
            for (i, ch) in list.iter().enumerate() {
                if let Ok(json) = serde_json::to_string(ch) {
                    let tn = norm_search(&ch.title);
                    let _ = stmt_ch.execute(params![cat_id, i as i64, ch.id, tn, json]);
                }
            }
        }
    }

    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

pub fn load_catalog_sqlite() -> Option<(Vec<MediaItem>, Vec<LiveCategory>, HashMap<String, Vec<MediaItem>>)> {
    let conn = open_db().ok()?;

    let mut vod = Vec::new();
    {
        let mut stmt = conn.prepare("SELECT json FROM vod_items").ok()?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0)).ok()?;
        for row in rows.flatten() {
            if let Ok(item) = serde_json::from_str::<MediaItem>(&row) {
                vod.push(item);
            }
        }
    }

    let mut live_categories = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT id, name, cnt, is_magis FROM live_categories ORDER BY ord ASC")
            .ok()?;
        let rows = stmt
            .query_map([], |r| {
                Ok(LiveCategory {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    count: r.get::<_, i64>(2)? as usize,
                    is_magis: r.get::<_, i64>(3)? != 0,
                })
            })
            .ok()?;
        for row in rows.flatten() {
            live_categories.push(row);
        }
    }

    let mut live_by_cat: HashMap<String, Vec<MediaItem>> = HashMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT cat_id, json FROM live_channels ORDER BY cat_id, ord ASC")
            .ok()?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .ok()?;
        for (cat_id, json) in rows.flatten() {
            if let Ok(ch) = serde_json::from_str::<MediaItem>(&json) {
                live_by_cat.entry(cat_id).or_default().push(ch);
            }
        }
    }

    if vod.is_empty() && live_categories.is_empty() {
        return None;
    }
    Some((vod, live_categories, live_by_cat))
}

/// Ultra-fast (<2ms) FTS5 prefix search across all cached VOD titles & groups.
/// Runs strict AND first (exact multi-word matches), then fills remaining slots with OR
/// so multi-word queries still return rich results from ALL APIs (Magis, StarLatino, VideoAPI, LaMovie, TMDB).
pub fn search_vod_fts5(query: &str, limit: usize) -> Vec<MediaItem> {
    let clean = norm_search(query);
    let tokens: Vec<String> = clean
        .split_whitespace()
        .filter(|t| t.len() >= 2)
        .map(|t| format!("{}*", t.replace('"', "")))
        .collect();
    if tokens.is_empty() {
        return vec![];
    }
    let Ok(conn) = open_db() else {
        return vec![];
    };
    let Ok(mut stmt) = conn.prepare(
        "SELECT v.json FROM vod_fts f
         JOIN vod_items v ON v.id = f.id
         WHERE vod_fts MATCH ?1
         ORDER BY bm25(vod_fts)
         LIMIT ?2",
    ) else {
        return vec![];
    };

    let mut out = Vec::with_capacity(limit);
    let mut seen = std::collections::HashSet::new();

    let and_expr = tokens.join(" AND ");
    if let Ok(rows) = stmt.query_map(params![and_expr, limit as i64], |r| r.get::<_, String>(0)) {
        for j in rows.flatten() {
            if let Ok(item) = serde_json::from_str::<MediaItem>(&j) {
                if seen.insert(item.id.clone()) {
                    out.push(item);
                }
            }
        }
    }

    if out.len() < limit && tokens.len() > 1 {
        let or_expr = tokens.join(" OR ");
        let rem = (limit - out.len()) as i64;
        if let Ok(rows) = stmt.query_map(params![or_expr, rem + 40], |r| r.get::<_, String>(0)) {
            for j in rows.flatten() {
                if out.len() >= limit {
                    break;
                }
                if let Ok(item) = serde_json::from_str::<MediaItem>(&j) {
                    if seen.insert(item.id.clone()) {
                        out.push(item);
                    }
                }
            }
        }
    }

    out
}

/* ───────── 1. WATCH PROGRESS ("SEGUIR VIENDO" PER PROFILE) ───────── */
pub fn save_watch_progress(row: &WatchProgressRow) -> Result<(), String> {
    let conn = open_db()?;
    conn.execute(
        "INSERT OR REPLACE INTO watch_progress
         (profile_id, item_id, title, kind, poster_url, season, episode, position_sec, duration_sec, updated_at, item_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            row.profile_id,
            row.item_id,
            row.title,
            row.kind,
            row.poster_url,
            row.season,
            row.episode,
            row.position_sec,
            row.duration_sec,
            row.updated_at,
            row.item_json,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn list_watch_progress(profile_id: &str, limit: usize) -> Vec<WatchProgressRow> {
    let Ok(conn) = open_db() else { return vec![] };
    let Ok(mut stmt) = conn.prepare(
        "SELECT profile_id, item_id, title, kind, poster_url, season, episode, position_sec, duration_sec, updated_at, item_json
         FROM watch_progress
         WHERE profile_id = ?1 AND position_sec >= 15
         ORDER BY updated_at DESC
         LIMIT ?2",
    ) else {
        return vec![];
    };
    let Ok(rows) = stmt.query_map(params![profile_id, limit as i64], |r| {
        Ok(WatchProgressRow {
            profile_id: r.get(0)?,
            item_id: r.get(1)?,
            title: r.get(2)?,
            kind: r.get(3)?,
            poster_url: r.get(4)?,
            season: r.get(5)?,
            episode: r.get(6)?,
            position_sec: r.get(7)?,
            duration_sec: r.get(8)?,
            updated_at: r.get(9)?,
            item_json: r.get(10)?,
        })
    }) else {
        return vec![];
    };
    rows.flatten().collect()
}

fn delete_watch_progress_in(
    conn: &Connection,
    profile_id: &str,
    item_id: &str,
) -> Result<usize, String> {
    conn.execute(
        "DELETE FROM watch_progress WHERE profile_id = ?1 AND item_id = ?2",
        params![profile_id, item_id],
    )
    .map_err(|e| e.to_string())
}

pub fn delete_watch_progress(profile_id: &str, item_id: &str) -> Result<(), String> {
    let conn = open_db()?;
    delete_watch_progress_in(&conn, profile_id, item_id).map(|_| ())
}

fn clear_watch_progress_in(conn: &Connection, profile_id: &str) -> Result<usize, String> {
    conn.execute(
        "DELETE FROM watch_progress WHERE profile_id = ?1",
        params![profile_id],
    )
    .map_err(|e| e.to_string())
}

pub fn clear_watch_progress(profile_id: &str) -> Result<(), String> {
    let conn = open_db()?;
    clear_watch_progress_in(&conn, profile_id).map(|_| ())
}

pub fn get_watch_progress(profile_id: &str, item_id: &str) -> Option<WatchProgressRow> {
    let conn = open_db().ok()?;
    conn.query_row(
        "SELECT profile_id, item_id, title, kind, poster_url, season, episode, position_sec, duration_sec, updated_at, item_json
         FROM watch_progress WHERE profile_id = ?1 AND item_id = ?2",
        params![profile_id, item_id],
        |r| {
            Ok(WatchProgressRow {
                profile_id: r.get(0)?,
                item_id: r.get(1)?,
                title: r.get(2)?,
                kind: r.get(3)?,
                poster_url: r.get(4)?,
                season: r.get(5)?,
                episode: r.get(6)?,
                position_sec: r.get(7)?,
                duration_sec: r.get(8)?,
                updated_at: r.get(9)?,
                item_json: r.get(10)?,
            })
        },
    )
    .ok()
}

/* ───────── 2. SMART SERVER / CHANNEL RANKING ───────── */
pub fn record_server_outcome(source_key: &str, success: bool, latency_ms: f64) {
    let Ok(conn) = open_db() else { return };
    let now = chrono::Utc::now().timestamp();
    let existing: Option<(i64, i64, f64)> = conn
        .query_row(
            "SELECT success_count, fail_count, avg_latency_ms FROM server_stats WHERE source_key = ?1",
            params![source_key],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .ok();
    let (succ, fail, avg) = match existing {
        Some((s, f, a)) => {
            if success {
                (s + 1, f, a * 0.7 + latency_ms.clamp(50.0, 15000.0) * 0.3)
            } else {
                (s, f + 1, a)
            }
        }
        None => {
            if success {
                (1, 0, latency_ms.clamp(50.0, 15000.0))
            } else {
                (0, 1, 5000.0)
            }
        }
    };
    let _ = conn.execute(
        "INSERT OR REPLACE INTO server_stats (source_key, success_count, fail_count, avg_latency_ms, last_ok_ts)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![source_key, succ, fail, avg, if success { now } else { 0 }],
    );
}

pub fn get_server_scores() -> HashMap<String, f64> {
    let mut out = HashMap::new();
    let Ok(conn) = open_db() else { return out };
    let Ok(mut stmt) = conn.prepare("SELECT source_key, success_count, fail_count, avg_latency_ms FROM server_stats") else {
        return out;
    };
    let Ok(rows) = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, i64>(2)?,
            r.get::<_, f64>(3)?,
        ))
    }) else {
        return out;
    };
    for (key, s, f, lat) in rows.flatten() {
        let total = (s + f).max(1) as f64;
        let reliability = (s as f64 + 1.0) / (total + 2.0); // Laplace smoothing
        let speed_bonus = (3000.0 / (lat.max(100.0) + 500.0)).min(2.0);
        out.insert(key, reliability * 100.0 + speed_bonus * 15.0);
    }
    out
}

/* ───────── 3. EPG IN SQLITE + FTS5 PROGRAM SEARCH ───────── */
pub fn save_epg_programs_sqlite(entries: &[(String, String, i64, i64)]) -> Result<(), String> {
    let mut conn = open_db()?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM epg_programs", []).map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM epg_fts", []).map_err(|e| e.to_string())?;
    {
        let mut stmt_p = tx
            .prepare("INSERT INTO epg_programs (channel_key, title, title_norm, start_ts, end_ts) VALUES (?1, ?2, ?3, ?4, ?5)")
            .map_err(|e| e.to_string())?;
        let mut stmt_f = tx
            .prepare("INSERT INTO epg_fts (prog_id, channel_key, title_norm) VALUES (?1, ?2, ?3)")
            .map_err(|e| e.to_string())?;
        for (ch_key, title, start_ts, end_ts) in entries {
            let tn = norm_search(title);
            if stmt_p.execute(params![ch_key, title, tn, start_ts, end_ts]).is_ok() {
                let rowid = tx.last_insert_rowid();
                let _ = stmt_f.execute(params![rowid, ch_key, tn]);
            }
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

pub fn search_epg_programs_fts5(query: &str, now_ts: i64, limit: usize) -> Vec<EpgSearchHit> {
    let clean = norm_search(query);
    let tokens: Vec<String> = clean
        .split_whitespace()
        .filter(|t| !t.is_empty())
        .map(|t| format!("{}*", t.replace('"', "")))
        .collect();
    if tokens.is_empty() {
        return vec![];
    }
    let fts_expr = tokens.join(" AND ");
    let Ok(conn) = open_db() else { return vec![] };
    let Ok(mut stmt) = conn.prepare(
        "SELECT p.channel_key, p.title, p.start_ts, p.end_ts
         FROM epg_fts f
         JOIN epg_programs p ON p.id = f.prog_id
         WHERE epg_fts MATCH ?1 AND p.end_ts >= ?2
         ORDER BY (CASE WHEN p.start_ts <= ?2 AND p.end_ts > ?2 THEN 0 ELSE 1 END), p.start_ts ASC
         LIMIT ?3",
    ) else {
        return vec![];
    };
    let Ok(rows) = stmt.query_map(params![fts_expr, now_ts, limit as i64], |r| {
        let start_ts: i64 = r.get(2)?;
        let end_ts: i64 = r.get(3)?;
        Ok(EpgSearchHit {
            channel_key: r.get(0)?,
            title: r.get(1)?,
            start_ts,
            end_ts,
            is_live_now: start_ts <= now_ts && end_ts > now_ts,
        })
    }) else {
        return vec![];
    };
    let mut seen_titles = std::collections::HashSet::new();
    let mut out = Vec::new();
    for hit in rows.flatten() {
        let dedup_key = format!("{}|{}", norm_search(&hit.title), hit.start_ts);
        if seen_titles.insert(dedup_key) {
            out.push(hit);
        }
    }
    out
}

/* ───────── 4. OFFLINE DOWNLOADS LIBRARY (PAUSE / RESUME) ───────── */
pub fn upsert_download(row: &OfflineDownloadRow) -> Result<(), String> {
    let conn = open_db()?;
    conn.execute(
        "INSERT OR REPLACE INTO downloads
         (id, title, poster_url, stream_url, file_path, downloaded_bytes, total_bytes, status, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            row.id,
            row.title,
            row.poster_url,
            row.stream_url,
            row.file_path,
            row.downloaded_bytes as i64,
            row.total_bytes as i64,
            row.status,
            row.updated_at,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// A download that was running when the app closed or crashed is not running any
/// more: show it as paused so Offline offers to resume it instead of a stuck bar.
pub fn mark_interrupted_downloads() -> usize {
    let Ok(conn) = open_db() else { return 0 };
    conn.execute("UPDATE downloads SET status = 'paused' WHERE status = 'downloading'", [])
        .unwrap_or(0)
}

pub fn list_downloads() -> Vec<OfflineDownloadRow> {
    let Ok(conn) = open_db() else { return vec![] };
    let Ok(mut stmt) = conn.prepare(
        "SELECT id, title, poster_url, stream_url, file_path, downloaded_bytes, total_bytes, status, updated_at
         FROM downloads ORDER BY updated_at DESC",
    ) else {
        return vec![];
    };
    let Ok(rows) = stmt.query_map([], |r| {
        Ok(OfflineDownloadRow {
            id: r.get(0)?,
            title: r.get(1)?,
            poster_url: r.get(2)?,
            stream_url: r.get(3)?,
            file_path: r.get(4)?,
            downloaded_bytes: r.get::<_, i64>(5)? as u64,
            total_bytes: r.get::<_, i64>(6)? as u64,
            status: r.get(7)?,
            updated_at: r.get(8)?,
        })
    }) else {
        return vec![];
    };
    rows.flatten().collect()
}

pub fn delete_download_row(id: &str) -> Option<String> {
    let conn = open_db().ok()?;
    let fp: Option<String> = conn
        .query_row("SELECT file_path FROM downloads WHERE id = ?1", params![id], |r| r.get(0))
        .ok();
    let _ = conn.execute("DELETE FROM downloads WHERE id = ?1", params![id]);
    fp
}

/* ───────── 5. UNIFIED KV STORE (ALL SETTINGS/PROFILES IN SUPERTV.DB) ───────── */
pub fn kv_set(k: &str, v: &str) -> Result<(), String> {
    let conn = open_db()?;
    conn.execute(
        "INSERT OR REPLACE INTO kv_store (k, v) VALUES (?1, ?2)",
        params![k, v],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn read_value(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row("SELECT v FROM kv_store WHERE k = ?1", [key], |row| row.get(0)).ok()
}

pub fn kv_get(key: &str) -> Option<String> {
    // A cold cache is a miss. Avoid schema setup and loading unrelated settings for each poster.
    let conn = Connection::open_with_flags(db_path(), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    read_value(&conn, key)
}

#[test]
fn poster_lookup_matches_only_the_requested_key() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch("CREATE TABLE kv_store(k TEXT PRIMARY KEY, v TEXT NOT NULL);
        INSERT INTO kv_store VALUES ('poster:movie:2026:A', 'one'), ('poster:series:2026:A', 'two');").unwrap();
    assert_eq!(read_value(&conn, "poster:series:2026:A").as_deref(), Some("two"));
    assert_eq!(read_value(&conn, "poster:movie:2025:A"), None);
}

pub fn kv_get_all() -> HashMap<String, String> {
    let mut out = HashMap::new();
    let Ok(conn) = open_db() else { return out };
    let Ok(mut stmt) = conn.prepare("SELECT k, v FROM kv_store") else {
        return out;
    };
    let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) else {
        return out;
    };
    for (k, v) in rows.flatten() {
        out.insert(k, v);
    }
    out
}

// VACUUM INTO reads a consistent snapshot, including committed WAL pages.
pub fn snapshot_into(src: &std::path::Path, dest: &std::path::Path) -> Result<(), String> {
    let conn = Connection::open_with_flags(src, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    let dest = dest.to_str().ok_or("Ruta de copia no válida")?;
    conn.execute("VACUUM INTO ?1", [dest]).map_err(|e| e.to_string())?;
    Ok(())
}

#[test]
fn snapshot_includes_wal_and_preserves_existing_backup() {
    let dir = std::env::temp_dir().join(format!("supertv-wal-{}-{}", std::process::id(), chrono::Utc::now().timestamp_micros()));
    std::fs::create_dir(&dir).unwrap();
    let src = dir.join("active.db");
    let dst = dir.join("snapshot.db");
    let live = Connection::open(&src).unwrap();
    live.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE items(id INTEGER); INSERT INTO items VALUES(7);").unwrap();
    snapshot_into(&src, &dst).unwrap();
    live.execute_batch("INSERT INTO items VALUES(8);").unwrap();
    assert!(snapshot_into(&src, &dst).is_err());
    let backup = Connection::open(&dst).unwrap();
    assert_eq!(backup.query_row("SELECT SUM(id) FROM items", [], |row| row.get::<_, i64>(0)).unwrap(), 7);
    drop(backup);
    drop(live);
    std::fs::remove_file(src).unwrap();
    std::fs::remove_file(dst).unwrap();
    std::fs::remove_dir(dir).unwrap();
}

#[cfg(test)]
mod catalog_guard_tests {
    use super::catalog_rewrite_is_safe;

    #[test]
    fn empty_and_partial_rewrites_are_rejected() {
        assert!(!catalog_rewrite_is_safe(13114, 3220, 0, 0));
        assert!(!catalog_rewrite_is_safe(13114, 3220, 600, 160));
        assert!(!catalog_rewrite_is_safe(13114, 3220, 6000, 3220));
        assert!(!catalog_rewrite_is_safe(13114, 3220, 13114, 0));
    }

    #[test]
    fn full_and_initial_catalog_rewrites_are_allowed() {
        assert!(catalog_rewrite_is_safe(0, 0, 13114, 3220));
        assert!(catalog_rewrite_is_safe(13114, 3220, 13114, 3220));
        assert!(catalog_rewrite_is_safe(13114, 3220, 14000, 3400));
        assert!(catalog_rewrite_is_safe(13114, 3220, 10000, 2500));
    }
}

#[cfg(test)]
mod watch_progress_delete_tests {
    use super::{clear_watch_progress_in, delete_watch_progress_in};
    use rusqlite::{params, Connection};

    fn seeded_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE watch_progress (
                profile_id TEXT NOT NULL,
                item_id TEXT NOT NULL,
                PRIMARY KEY (profile_id, item_id)
            );",
        )
        .unwrap();
        for (profile, item) in [
            ("p1", "movie_a"),
            ("p1", "movie_b"),
            ("p2", "movie_a"),
        ] {
            conn.execute(
                "INSERT INTO watch_progress (profile_id, item_id) VALUES (?1, ?2)",
                params![profile, item],
            )
            .unwrap();
        }
        conn
    }

    fn entries(conn: &Connection) -> Vec<(String, String)> {
        let mut stmt = conn
            .prepare("SELECT profile_id, item_id FROM watch_progress ORDER BY profile_id, item_id")
            .unwrap();
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    }

    #[test]
    fn delete_removes_only_the_selected_item_and_profile() {
        let conn = seeded_db();
        assert_eq!(delete_watch_progress_in(&conn, "p1", "movie_a").unwrap(), 1);
        assert_eq!(delete_watch_progress_in(&conn, "p1", "movie_a").unwrap(), 0);
        assert_eq!(
            entries(&conn),
            vec![
                ("p1".to_string(), "movie_b".to_string()),
                ("p2".to_string(), "movie_a".to_string())
            ]
        );
    }

    #[test]
    fn clear_removes_only_the_selected_profile() {
        let conn = seeded_db();
        assert_eq!(clear_watch_progress_in(&conn, "p1").unwrap(), 2);
        assert_eq!(clear_watch_progress_in(&conn, "p1").unwrap(), 0);
        assert_eq!(
            entries(&conn),
            vec![("p2".to_string(), "movie_a".to_string())]
        );
    }
}

/// Probe without renaming the user's database or deleting WAL files on a busy disk.
fn probe_database(conn: &Connection) -> Result<(), String> {
    let status: String = conn.query_row("PRAGMA quick_check(1)", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if status != "ok" {
        return Err("SQLite informó un error de integridad. Conserva la base y sus archivos auxiliares.".into());
    }
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    tx.execute("INSERT OR REPLACE INTO kv_store(k,v) VALUES ('__health_probe','ok')", [])
        .map_err(|e| e.to_string())?;
    tx.rollback().map_err(|e| e.to_string())
}

pub fn health_check() -> Result<String, String> {
    let conn = open_db()?;
    probe_database(&conn).map_err(|e| format!("No se pudo verificar SQLite. Reintenta. {e}"))?;
    if let Some(parent) = db_path().parent() {
        std::fs::create_dir_all(parent.join("img_cache"))
            .map_err(|e| format!("No se pudo crear caché de imágenes: {e}"))?;
    }
    Ok("SQLite y caché local listos".to_string())
}

#[test]
fn check_retries_locked_database_and_preserves_values() {
    let dir = std::env::temp_dir().join(format!("supertv-test-{}-{}", std::process::id(), chrono::Utc::now().timestamp_micros()));
    std::fs::create_dir(&dir).unwrap();
    let path = dir.join("test.db");
    {
        let writer = Connection::open(&path).unwrap();
        writer.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE kv_store(k TEXT PRIMARY KEY, v TEXT);
            INSERT INTO kv_store VALUES ('__health_probe','previous'); BEGIN IMMEDIATE;").unwrap();
        let reader = Connection::open(&path).unwrap();
        reader.busy_timeout(std::time::Duration::ZERO).unwrap();
        assert!(probe_database(&reader).is_err());
        writer.execute_batch("COMMIT").unwrap();
        probe_database(&reader).unwrap();
        assert_eq!(read_value(&reader, "__health_probe").as_deref(), Some("previous"));
    }
    std::fs::remove_file(path).unwrap();
    std::fs::remove_dir(dir).unwrap();
}
