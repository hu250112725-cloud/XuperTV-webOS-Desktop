use crate::providers::{clean_channel_logo_key, norm_search};
use chrono::{DateTime, Local, TimeZone, Utc};
use flate2::read::GzDecoder;
use quick_xml::events::Event;
use quick_xml::{Reader, XmlVersion};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;
use std::sync::RwLock;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EpgProgram {
    pub title: String,
    pub start_ts: i64,
    pub end_ts: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EpgNowNext {
    pub now_title: String,
    pub now_start: String,
    pub now_end: String,
    pub progress_pct: u8,
    pub next_title: Option<String>,
    pub next_start: Option<String>,
}

pub struct EpgStore {
    // key (normalized channel name/id) -> sorted programmes
    by_key: RwLock<HashMap<String, Vec<EpgProgram>>>,
    loaded_at: RwLock<Option<Instant>>,
    last_attempt: tokio::sync::Mutex<Option<Instant>>,
}

impl EpgStore {
    pub fn new() -> Self {
        Self {
            by_key: RwLock::new(HashMap::new()),
            loaded_at: RwLock::new(None),
            last_attempt: tokio::sync::Mutex::new(None),
        }
    }

    pub fn is_loaded(&self) -> bool {
        self.loaded_at.read().unwrap_or_else(|e| e.into_inner())
            .is_some_and(|time| time.elapsed() < Duration::from_secs(6 * 3600))
    }

    pub async fn load_default_guides(&self, client: &Client) {
        let mut attempt = self.last_attempt.lock().await;
        if self.is_loaded() || attempt.is_some_and(|time| time.elapsed() < Duration::from_secs(60)) {
            return;
        }
        *attempt = Some(Instant::now());
        let feeds = [
            ("epg_ar.xml.gz", "https://supertv-v3-worker.supertv-jeremy.workers.dev/api/epg?country=AR"),
            ("epg_co.xml.gz", "https://supertv-v3-worker.supertv-jeremy.workers.dev/api/epg?country=CO"),
            ("epg_mx.xml.gz", "https://supertv-v3-worker.supertv-jeremy.workers.dev/api/epg?country=MX"),
        ];

        let dir = epg_cache_dir();
        let (ar, co, mx) = tokio::join!(
            cached_guide(dir.join(feeds[0].0), download_feed(client, feeds[0].1)),
            cached_guide(dir.join(feeds[1].0), download_feed(client, feeds[1].1)),
            cached_guide(dir.join(feeds[2].0), download_feed(client, feeds[2].1)),
        );

        let mut merged = Guide::new();
        for parsed in [ar, co, mx].into_iter().flatten() {
            for (k, progs) in parsed {
                merged.entry(k).or_default().extend(progs);
            }
        }

        if merged.is_empty() { return; }
        for list in merged.values_mut() {
            list.sort_by_key(|p| p.start_ts);
            list.dedup_by(|a,b| a.start_ts == b.start_ts && a.end_ts == b.end_ts && a.title == b.title);
        }

        // Persist EPG programmes into SQLite FTS5 for <1ms live programme search!
        let mut sql_rows: Vec<(String, String, i64, i64)> = Vec::new();
        for (ch_key, list) in &merged {
            for p in list {
                sql_rows.push((ch_key.clone(), p.title.clone(), p.start_ts, p.end_ts));
            }
        }
        if !sql_rows.is_empty() {
            tokio::task::spawn_blocking(move || {
                let _ = crate::db::save_epg_programs_sqlite(&sql_rows);
            });
        }

        if let Ok(mut guard) = self.by_key.write() {
            *guard = merged;
        }
        if let Ok(mut f) = self.loaded_at.write() {
            *f = Some(Instant::now());
        }
    }

    pub fn query_batch(&self, titles: &[String]) -> HashMap<String, EpgNowNext> {
        let mut out = HashMap::new();
        let Ok(guard) = self.by_key.read() else {
            return out;
        };
        if guard.is_empty() {
            return out;
        }
        let now_ts = Utc::now().timestamp();

        for title in titles {
            if out.contains_key(title) {
                continue;
            }
            if let Some(progs) = find_channel_progs(&guard, title) {
                if let Some(nn) = compute_now_next(progs, now_ts) {
                    out.insert(title.clone(), nn);
                }
            }
        }
        out
    }
}

pub fn channel_key(title: &str) -> String {
    let key = clean_channel_logo_key(title).replace(' ', "");
    match key.as_str() {
        "cnninternational" | "cnnintl" | "cnninternacional" => "cnninternacional".into(),
        _ => key,
    }
}

#[test]
fn international_aliases_keep_distinct_feeds_separate() {
    let key = channel_key("cnninternacional");
    assert_eq!(channel_key("US: CNN International HD"), key);
    assert_eq!(channel_key("CNN Intl FHD"), key);
    assert_ne!(channel_key("CNN en Español"), key);
    assert_ne!(channel_key("CNN"), key);
    assert_ne!(channel_key("ESPN 2"), channel_key("ESPN"));
}

fn find_channel_progs<'a>(
    map: &'a HashMap<String, Vec<EpgProgram>>,
    title: &str,
) -> Option<&'a Vec<EpgProgram>> {
    let full = norm_search(title);
    if let Some(v) = map.get(&full) {
        return Some(v);
    }
    let full_c = full.replace(' ', "");
    if let Some(v) = map.get(&full_c) {
        return Some(v);
    }
    let clean = clean_channel_logo_key(title);
    if let Some(v) = map.get(&clean) {
        return Some(v);
    }
    let clean_c = clean.replace(' ', "");
    if let Some(v) = map.get(&clean_c) {
        return Some(v);
    }
    if let Some(v) = map.get(&channel_key(title)) { return Some(v); }
    let words: Vec<&str> = clean.split_whitespace().collect();
    if words.len() >= 2 {
        let two = format!("{} {}", words[0], words[1]);
        if let Some(v) = map.get(&two) {
            return Some(v);
        }
        let two_c = format!("{}{}", words[0], words[1]);
        if let Some(v) = map.get(&two_c) {
            return Some(v);
        }
    }
    None
}

fn format_local_hhmm(ts: i64) -> String {
    if let Some(dt) = DateTime::from_timestamp(ts, 0) {
        let local: DateTime<Local> = dt.with_timezone(&Local);
        return local.format("%H:%M").to_string();
    }
    String::new()
}

fn compute_now_next(progs: &[EpgProgram], now_ts: i64) -> Option<EpgNowNext> {
    let idx = progs
        .iter()
        .position(|p| p.start_ts <= now_ts && p.end_ts > now_ts)?;
    let cur = &progs[idx];
    let dur = (cur.end_ts - cur.start_ts).max(1);
    let elapsed = (now_ts - cur.start_ts).clamp(0, dur);
    let pct = ((elapsed * 100) / dur).clamp(0, 100) as u8;
    let next = progs.get(idx + 1).filter(|p| p.start_ts >= cur.end_ts - 60);
    Some(EpgNowNext {
        now_title: cur.title.clone(),
        now_start: format_local_hhmm(cur.start_ts),
        now_end: format_local_hhmm(cur.end_ts),
        progress_pct: pct,
        next_title: next.map(|p| p.title.clone()),
        next_start: next.map(|p| format_local_hhmm(p.start_ts)),
    })
}

fn epg_cache_dir() -> PathBuf {
    let base = dirs::data_local_dir().unwrap_or_else(std::env::temp_dir);
    let dir = base.join("SuperTV-Tauri").join("epg_cache");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

const MAX_FEED_BYTES: usize = 64 * 1024 * 1024;
const MAX_XML_BYTES: usize = 128 * 1024 * 1024;

type Guide = HashMap<String, Vec<EpgProgram>>;

async fn valid_guide(bytes: Vec<u8>) -> Option<(Guide, Vec<u8>)> {
    tokio::task::spawn_blocking(move || {
        let parsed = parse_xmltv(&bytes);
        (!parsed.is_empty()).then_some((parsed, bytes))
    }).await.ok().flatten()
}

async fn cached_guide(
    path: PathBuf,
    download: impl std::future::Future<Output = Option<Vec<u8>>>,
) -> Option<Guide> {
    if let Ok(meta) = tokio::fs::metadata(&path).await {
        let age = meta.modified().ok().and_then(|t| t.elapsed().ok());
        if meta.len() <= MAX_FEED_BYTES as u64 && age.is_some_and(|t| t < Duration::from_secs(6 * 3600)) {
            if let Ok(bytes) = tokio::fs::read(&path).await {
                if let Some((guide, _)) = valid_guide(bytes).await {
                    return Some(guide);
                }
            }
        }
    }
    // HTTP success alone does not imply a usable guide. Keep the last file on failure.
    let (guide, bytes) = valid_guide(download.await?).await?;
    // Write to a sibling temp file and rename so a crash never leaves a truncated cache.
    let tmp = path.with_extension("part");
    if tokio::fs::write(&tmp, bytes).await.is_ok() && tokio::fs::rename(&tmp, &path).await.is_err() {
        let _ = tokio::fs::remove_file(&tmp).await;
    }
    Some(guide)
}

async fn download_feed(client: &Client, url: &str) -> Option<Vec<u8>> {
    let mut resp = client.get(url).timeout(Duration::from_secs(18)).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    if resp.content_length().is_some_and(|n| n > MAX_FEED_BYTES as u64) { return None; }
    let mut bytes = Vec::new();
    while let Some(chunk) = resp.chunk().await.ok()? {
        if chunk.len() > MAX_FEED_BYTES - bytes.len() { return None; }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.is_empty() {
        return None;
    }
    Some(bytes)
}

/// Parses XMLTV timestamp like `20261214210000 -0300` or `20261214210000 +0000` into UNIX seconds.
fn parse_xmltv_ts(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.len() < 14 || !s.is_ascii() {
        return None;
    }
    let y: i32 = s[0..4].parse().ok()?;
    let mo: u32 = s[4..6].parse().ok()?;
    let d: u32 = s[6..8].parse().ok()?;
    let h: u32 = s[8..10].parse().ok()?;
    let mi: u32 = s[10..12].parse().ok()?;
    let se: u32 = s[12..14].parse().ok()?;
    let naive = chrono::NaiveDate::from_ymd_opt(y, mo, d)?.and_hms_opt(h, mi, se)?;
    let mut offset_secs: i64 = 0;
    let rest = s[14..].trim();
    if rest.starts_with('+') || rest.starts_with('-') {
        if rest.len() != 5 || !rest[1..].bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let sign: i64 = if rest.starts_with('-') { -1 } else { 1 };
        if let (Ok(oh), Ok(om)) = (rest[1..3].parse::<i64>(), rest[3..5].parse::<i64>()) {
            if oh > 23 || om > 59 { return None; }
            offset_secs = sign * (oh * 3600 + om * 60);
        }
    }
    let utc_dt = Utc.from_utc_datetime(&naive);
    Some(utc_dt.timestamp() - offset_secs)
}

fn parse_xmltv(raw_bytes: &[u8]) -> HashMap<String, Vec<EpgProgram>> {
    // Transparently gunzip if gzipped
    let mut out = Vec::new();
    let xml_data: &[u8] = if raw_bytes.starts_with(&[0x1F, 0x8B]) {
        let mut dec = GzDecoder::new(raw_bytes).take(MAX_XML_BYTES as u64 + 1);
        if dec.read_to_end(&mut out).is_err() || out.len() > MAX_XML_BYTES {
            return HashMap::new();
        }
        &out
    } else {
        raw_bytes
    };

    let now_ts = Utc::now().timestamp();
    let window_min = now_ts - 6 * 3600;
    let window_max = now_ts + 18 * 3600;

    let mut ch_aliases: HashMap<String, Vec<String>> = HashMap::new();
    let mut progs_by_id: HashMap<String, Vec<EpgProgram>> = HashMap::new();

    let mut reader = Reader::from_reader(xml_data);
    let mut display_name = String::new();
    let mut buf = Vec::with_capacity(4096);

    let mut complete = false;
    let mut cur_ch_id: Option<String> = None;
    let mut in_display_name = false;

    let mut cur_prog_ch: Option<String> = None;
    let mut cur_prog_start: i64 = 0;
    let mut cur_prog_end: i64 = 0;
    let mut in_prog_title = false;
    let mut cur_prog_title = String::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => match e.name().as_ref() {
                "channel" => {
                    cur_ch_id = e
                        .attributes()
                        .flatten()
                        .find(|a| a.key.as_ref() == "id")
                        .and_then(|a| a.normalized_value(XmlVersion::Implicit1_0).ok())
                        .map(|s| s.to_string());
                }
                "display-name" if cur_ch_id.is_some() => {
                    display_name.clear();
                    in_display_name = true;
                }
                "programme" => {
                    let mut ch = None;
                    let mut st = None;
                    let mut en = None;
                    for a in e.attributes().flatten() {
                        match a.key.as_ref() {
                            "channel" => ch = a.normalized_value(XmlVersion::Implicit1_0).ok().map(|s| s.to_string()),
                            "start" => st = a.normalized_value(XmlVersion::Implicit1_0).ok().and_then(|s| parse_xmltv_ts(&s)),
                            "stop" => en = a.normalized_value(XmlVersion::Implicit1_0).ok().and_then(|s| parse_xmltv_ts(&s)),
                            _ => {}
                        }
                    }
                    if let (Some(c), Some(s), Some(end)) = (ch, st, en) {
                        if end > s && end >= window_min && s <= window_max {
                            cur_prog_ch = Some(c);
                            cur_prog_start = s;
                            cur_prog_end = end;
                            cur_prog_title.clear();
                        }
                    }
                }
                "title" if cur_prog_ch.is_some() => {
                    in_prog_title = true;
                }
                _ => {}
            },
            Ok(event) if (in_display_name || in_prog_title)
                && matches!(event, Event::Text(_) | Event::CData(_) | Event::GeneralRef(_)) => {
                let target = if in_display_name { &mut display_name } else { &mut cur_prog_title };
                match event {
                    Event::Text(e) => target.push_str(&e.xml10_content()),
                    Event::CData(e) => target.push_str(&e.xml10_content()),
                    Event::GeneralRef(e) => {
                        if let Ok(Some(c)) = e.resolve_char_ref() {
                            target.push(c);
                        } else if let Some(text) = quick_xml::escape::resolve_predefined_entity(&e.xml10_content()) {
                            target.push_str(text);
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::End(ref e)) => match e.name().as_ref() {
                "channel" => {
                    cur_ch_id = None;
                    in_display_name = false;
                }
                "display-name" => {
                    if let Some(id) = &cur_ch_id {
                        let name = display_name.trim();
                        if !name.is_empty() {
                            ch_aliases.entry(id.clone()).or_default().push(name.to_string());
                        }
                    }
                    in_display_name = false;
                }
                "tv" => complete = true,
                "title" => in_prog_title = false,
                "programme" => {
                    if let Some(ch_id) = cur_prog_ch.take() {
                        if !cur_prog_title.trim().is_empty() {
                            progs_by_id.entry(ch_id).or_default().push(EpgProgram {
                                title: cur_prog_title.trim().to_string(),
                                start_ts: cur_prog_start,
                                end_ts: cur_prog_end,
                            });
                        }
                    }
                    in_prog_title = false;
                }
                _ => {}
            },
            Ok(Event::Eof) if complete => break,
            Ok(Event::Eof) => return HashMap::new(),
            Err(_) => return HashMap::new(),
            _ => {}
        }
        buf.clear();
    }

    let mut out: HashMap<String, Vec<EpgProgram>> = HashMap::new();
    for (id, progs) in progs_by_id {
        if progs.is_empty() {
            continue;
        }
        let mut keys = Vec::new();
        let base_id = id.split('.').next().unwrap_or(&id);
        keys.push(channel_key(base_id));
        keys.push(norm_search(base_id));
        keys.push(norm_search(base_id).replace(' ', ""));
        if let Some(aliases) = ch_aliases.get(&id) {
            for a in aliases {
                let n = norm_search(a);
                let c = clean_channel_logo_key(a);
                keys.push(n.clone());
                keys.push(n.replace(' ', ""));
                keys.push(c.clone());
                keys.push(c.replace(' ', ""));
            }
        }
        for k in keys {
            if k.len() >= 2 && !out.contains_key(&k) {
                out.insert(k, progs.clone());
            }
        }
    }
    out
}

#[cfg(test)]
mod feed_tests {
    use super::*;

    #[tokio::test]
    async fn invalid_feed_is_retried_and_only_complete_guides_are_cached() {
        let path = std::env::temp_dir().join(format!("supertv-epg-{}-{}.xml", std::process::id(), Utc::now().timestamp_micros()));
        let now = Utc::now();
        let start = now.format("%Y%m%d%H%M%S +0000");
        let end = (now + chrono::Duration::hours(1)).format("%Y%m%d%H%M%S +0000").to_string();
        let partial = format!(r#"<tv><programme start="{start}" stop="{end}" channel="cnn"><title>Noticias</title></programme>"#);
        assert!(cached_guide(path.clone(), async { Some(partial.as_bytes().to_vec()) }).await.is_none());
        assert!(!path.exists());
        std::fs::write(&path, b"<html>Unavailable</html>").unwrap();
        let valid = format!("{partial}</tv>").into_bytes();
        let guide = cached_guide(path.clone(), async { Some(valid.clone()) }).await.unwrap();
        assert_eq!(guide["cnn"][0].title, "Noticias");
        assert_eq!(std::fs::read(&path).unwrap(), valid);
        assert!(cached_guide(path.clone(), async { panic!("unexpected download") }).await.is_some());
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn guide_success_expires_and_empty_state_is_not_ready() {
        let store = EpgStore::new();
        assert!(!store.is_loaded());
        *store.loaded_at.write().unwrap() = Some(Instant::now());
        assert!(store.is_loaded());
        *store.loaded_at.write().unwrap() = Instant::now().checked_sub(Duration::from_secs(21601));
        assert!(!store.is_loaded());
    }

    #[test]
    fn validates_xmltv_offsets_before_slicing() {
        for invalid in ["202é0101200000 +0000", "20260101200000 +2400", "20260101200000 -0060"] {
            assert_eq!(parse_xmltv_ts(invalid), None);
        }
        assert_eq!(parse_xmltv_ts("20260101170000 -0300"), parse_xmltv_ts("20260101200000 +0000"));
    }

    #[test]
    fn plain_and_gzip_feeds_preserve_aliases_and_entities() {
        use std::io::Write;
        let now = Utc::now();
        let start = now.format("%Y%m%d%H%M%S +0000");
        let end = (now + chrono::Duration::hours(1)).format("%Y%m%d%H%M%S +0000").to_string();
        let xml = format!(r#"<tv><channel id="canal.a"><display-name>Noticias &amp; Cine</display-name></channel>
            <programme start="{start}" stop="{end}" channel="canal.a"><title>Acción &amp; Cine &#33; <![CDATA[HD]]></title></programme></tv>"#);
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        gz.write_all(xml.as_bytes()).unwrap();
        for input in [xml.into_bytes(), gz.finish().unwrap()] {
            let parsed = parse_xmltv(&input);
            assert_eq!(parsed[&norm_search("Noticias & Cine")][0].title, "Acción & Cine ! HD");
        }
    }
}
