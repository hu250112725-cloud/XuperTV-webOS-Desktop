use crate::models::*;
use chrono::Datelike;
use reqwest::Client;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::time::Duration;

pub const STARLATINO_SOURCE_ID: &str = "starlatino_xtream";
pub const TMDB_SOURCE_ID: &str = "tmdb_tercero";
pub const LAMOVIE_SOURCE_ID: &str = "lamovie_api";
pub const VIDEOAPI_SOURCE_ID: &str = "videoapi_catalog";
pub const ANDROIDLATINO_CAT_ID: &str = "androidlatino_live";

struct EnvStr(&'static str);
impl std::fmt::Display for EnvStr {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&crate::env_config::get(self.0, ""))
    }
}

const STARLATINO_BASE: EnvStr = EnvStr("STARLATINO_BASE");
const STARLATINO_USER: EnvStr = EnvStr("STARLATINO_USER");
const STARLATINO_PASS: EnvStr = EnvStr("STARLATINO_PASS");

const TMDB_API_KEY: EnvStr = EnvStr("TMDB_API_KEY");
const TMDB_BASE: &str = "https://api.themoviedb.org/3";
const TMDB_IMG_POSTER: &str = "https://image.tmdb.org/t/p/w342";
const TMDB_IMG_BACKDROP: &str = "https://image.tmdb.org/t/p/w1280";
const TMDB_IMG_PROFILE: &str = "https://image.tmdb.org/t/p/w185";
const LAMOVIE_BASE: EnvStr = EnvStr("LAMOVIE_BASE");
const VLC_UA: &str = "VLC/3.0.20 LibVLC/3.0.20";

pub fn build_http_client() -> Client {
    Client::builder()
        .timeout(Duration::from_secs(45))
        .connect_timeout(Duration::from_secs(10))
        .tcp_nodelay(true)
        .pool_max_idle_per_host(12)
        .pool_idle_timeout(Duration::from_secs(90))
        .user_agent(VLC_UA)
        .build()
        .expect("reqwest client")
}

pub fn norm_search(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.to_lowercase().chars() {
        let mapped = match ch {
            'á' | 'à' | 'ä' | 'â' | 'ã' => 'a',
            'é' | 'è' | 'ë' | 'ê' => 'e',
            'í' | 'ì' | 'ï' | 'î' => 'i',
            'ó' | 'ò' | 'ö' | 'ô' | 'õ' => 'o',
            'ú' | 'ù' | 'ü' | 'û' => 'u',
            'ñ' => 'n',
            'ç' => 'c',
            c if c.is_ascii_alphanumeric() => c,
            _ => ' ',
        };
        out.push(mapped);
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Placeholder titles exposed by upstream catalogs for titles that have not
/// premiered yet. They stay out of the catalog until the provider replaces
/// them with the real title, which then enters on the next sync automatically.
pub fn is_placeholder_title(title: &str) -> bool {
    let n = norm_search(title);
    n == "sin titulo"
        || n.starts_with("sin titulo ")
        || n == "untitled"
        || n.starts_with("untitled ")
}

pub fn current_year() -> i32 {
    chrono::Local::now().year()
}

pub fn normalize_release_date(raw: Option<&str>) -> Option<String> {
    let t = raw?.trim();
    if t.is_empty() || t == "—" || t == "-" {
        return None;
    }
    Some(t.chars().take(10).collect())
}

/// True when a release date/year is in the future relative to the local date.
/// Partial dates (year or year-month only) are compared by year.
pub fn is_unreleased_date(date: Option<&str>, year: Option<&str>) -> bool {
    let today = chrono::Local::now().date_naive();
    let current_year = today.year();
    if let Some(d) = date {
        let t = d.trim();
        if t.len() >= 10 {
            if let Ok(parsed) = chrono::NaiveDate::parse_from_str(&t[..10], "%Y-%m-%d") {
                return parsed > today;
            }
        }
        if let Some(y) = t.get(..4).and_then(|s| s.parse::<i32>().ok()) {
            if y > current_year {
                return true;
            }
        }
    }
    if let Some(y) = year
        .and_then(|s| s.trim().get(..4))
        .and_then(|s| s.parse::<i32>().ok())
    {
        if y > current_year {
            return true;
        }
    }
    false
}

pub fn detect_anime(title: &str, group: &str) -> bool {
    let h = format!("{} {}", title, group).to_lowercase();
    const KEYS: &[&str] = &[
        "anime", "dragon ball", "dragonball", "naruto", "one piece", "bleach",
        "demon slayer", "kimetsu", "jujutsu", "attack on titan", "shingeki",
        "evangelion", "chainsaw man", "saint seiya", "ghibli", "one punch",
        "my hero academia", "hunter x hunter", "death note", "fullmetal",
        "sailor moon", "pokemon", "pokémon", "digimon", "crunchyroll",
    ];
    KEYS.iter().any(|k| h.contains(k))
}

pub fn is_non_kids_content(title: &str, group: &str) -> bool {
    let h = format!("{} {}", title, group).to_lowercase();
    const BLOCK: &[&str] = &[
        "walking dead", "terror", "horror", "thriller", "suspenso", "crimen",
        "gore", "zombie", "asesino", "sangre", "narco", "sicario", "exorcist",
        "conjuring", "saw ", "adulto", "hentai", "+18", "xxx", "guerra",
        "bélica", "belica", "adiós a los niños", "adios a los ninos",
        "au revoir les enfants", "niños del maíz", "ninos del maiz",
        "memoir of a snail", "memorias de un caracol",
    ];
    BLOCK.iter().any(|k| h.contains(k))
}

pub fn detect_kids(title: &str, group: &str) -> bool {
    if detect_anime(title, group) || is_non_kids_content(title, group) {
        return false;
    }
    let g = group.to_lowercase();
    const GROUP_KEYS: &[&str] = &[
        "infantil", "kids", "niños", "ninos", "dibujos", "caricaturas", "animadas", "familiar",
    ];
    if GROUP_KEYS.iter().any(|k| g.contains(k)) {
        return true;
    }
    let h = format!("{} {}", title, group).to_lowercase();
    const BRAND_KEYS: &[&str] = &[
        "disney", "pixar", "dreamworks", "nickelodeon", "paw patrol", "peppa", "bluey",
        "bob esponja", "spongebob", "looney tunes", "tom y jerry", "barbie",
        "minions", "frozen", "toy story", "snoopy", "mickey", "dora ", "pocoyo",
    ];
    BRAND_KEYS.iter().any(|k| h.contains(k))
}

pub fn is_adult_category(group: &str) -> bool {
    let g = group.to_lowercase();
    g.contains("adulto") || g.contains("hentai") || g.contains("xxx")
        || g.contains("porno") || g.contains("erotic") || g.contains("erótic")
        || g.contains("+18") || g.contains("18+")
}

pub fn matches_service(item: &MediaItem, service_id: &str) -> bool {
    if service_id == "all" || service_id.is_empty() {
        return true;
    }
    let hay = format!(
        "{} {} {}",
        item.group.as_deref().unwrap_or(""),
        item.source_name,
        item.title
    )
    .to_lowercase();
    let aliases: &[&str] = match service_id {
        "netflix" => &["netflix"],
        "appletv" => &["apple tv", "appletv"],
        "disney" => &["disney", "marvel", "star wars", "star plus", "pixar"],
        "max" => &["hbo", "max", "dc universe"],
        "hulu" => &["hulu"],
        "prime" => &["prime video", "amazon"],
        "paramount" => &["paramount"],
        "crunchyroll" => &["crunchyroll", "anime", "dragonball"],
        _ => return true,
    };
    aliases.iter().any(|a| hay.contains(a))
}

fn vlc_headers() -> HashMap<String, String> {
    let mut h = HashMap::new();
    h.insert("User-Agent".to_string(), VLC_UA.to_string());
    h
}

pub fn primary_group_name(raw: Option<&str>) -> String {
    let trimmed = raw.unwrap_or("").trim();
    if trimmed.is_empty() {
        return "General".to_string();
    }
    let first = trimmed.split(';').next().unwrap_or(trimmed).trim();
    if first.is_empty() {
        trimmed.to_string()
    } else {
        first.to_string()
    }
}

/// Loads ALL StarLatino Xtream movies (10,566+), series (2,384+), and live TV channels.
static EDGE_BOOTSTRAP_CACHE: once_cell::sync::Lazy<tokio::sync::Mutex<Option<(std::time::Instant, Value)>>> =
    once_cell::sync::Lazy::new(|| tokio::sync::Mutex::new(None));

fn edge_catalog_url() -> String {
    crate::env_config::get(
        "SUPERTV_EDGE_CATALOG_URL",
        "https://supertv-v3-worker.supertv-jeremy.workers.dev/api/bootstrap",
    )
}

async fn fetch_edge_bootstrap(client: &Client) -> Option<Value> {
    let mut guard = EDGE_BOOTSTRAP_CACHE.lock().await;
    if let Some((ts, val)) = guard.as_ref() {
        if ts.elapsed() < Duration::from_secs(60) {
            return Some(val.clone());
        }
    }
    let edge_url = edge_catalog_url();
    if !edge_url.starts_with("https://") {
        return None;
    }
    let resp = client
        .get(&edge_url)
        .timeout(Duration::from_secs(25))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let v: Value = resp.json().await.ok()?;
    *guard = Some((std::time::Instant::now(), v.clone()));
    Some(v)
}

pub async fn try_load_starlatino_from_edge(
    client: &Client,
) -> Option<(Vec<MediaItem>, Vec<MediaItem>, Vec<MediaItem>)> {
    let v = fetch_edge_bootstrap(client).await?;
    let parse_vec = |key: &str| -> Vec<MediaItem> {
        v.get(key)
            .and_then(|arr| serde_json::from_value::<Vec<MediaItem>>(arr.clone()).ok())
            .unwrap_or_default()
    };
    let mut movies = parse_vec("movies");
    let mut series = parse_vec("series");
    movies.retain(|i| {
        !is_placeholder_title(&i.title)
            && !is_unreleased_date(i.release_date.as_deref(), i.year.as_deref())
    });
    series.retain(|i| {
        !is_placeholder_title(&i.title)
            && !is_unreleased_date(i.release_date.as_deref(), i.year.as_deref())
    });
    let live = parse_vec("live");
    if movies.is_empty() && series.is_empty() && live.is_empty() {
        return None;
    }
    Some((movies, series, live))
}

pub async fn load_starlatino(
    client: &Client,
) -> (Vec<MediaItem>, Vec<MediaItem>, Vec<MediaItem>) {
    // Fast-path: 1 single Edge-cached HTTPS call via Cloudflare (~150-400ms instead of 6 slow Xtream calls).
    // Video playback URLs still point directly to StarLatino from the user's PC (zero 403!).
    if let Some(edge) = try_load_starlatino_from_edge(client).await {
        return edge;
    }

    let api = format!(
        "{}/player_api.php?username={}&password={}",
        STARLATINO_BASE, STARLATINO_USER, STARLATINO_PASS
    );

    let u_vc = format!("{}&action=get_vod_categories", api);
    let u_sc = format!("{}&action=get_series_categories", api);
    let u_lc = format!("{}&action=get_live_categories", api);
    let u_vod = format!("{}&action=get_vod_streams", api);
    let u_ser = format!("{}&action=get_series", api);
    let u_live = format!("{}&action=get_live_streams", api);

    let (vc_res, sc_res, lc_res, vod_res, ser_res, live_res) = tokio::join!(
        fetch_json_array(client, &u_vc),
        fetch_json_array(client, &u_sc),
        fetch_json_array(client, &u_lc),
        fetch_json_array(client, &u_vod),
        fetch_json_array(client, &u_ser),
        fetch_json_array(client, &u_live),
    );

    let vod_cats = build_cat_map(&vc_res);
    let ser_cats = build_cat_map(&sc_res);
    let live_cats = build_cat_map(&lc_res);

    let mut vod_raw = vod_res;
    vod_raw.sort_by(|a, b| {
        let av = a.get("added").and_then(|v| v.as_str()).and_then(|s| s.parse::<i64>().ok()).unwrap_or(0);
        let bv = b.get("added").and_then(|v| v.as_str()).and_then(|s| s.parse::<i64>().ok()).unwrap_or(0);
        bv.cmp(&av)
    });

    let mut ser_raw = ser_res;
    ser_raw.sort_by(|a, b| {
        let av = a.get("last_modified").and_then(|v| v.as_str()).and_then(|s| s.parse::<i64>().ok()).unwrap_or(0);
        let bv = b.get("last_modified").and_then(|v| v.as_str()).and_then(|s| s.parse::<i64>().ok()).unwrap_or(0);
        bv.cmp(&av)
    });

    let hdrs = vlc_headers();
    let mut movies = Vec::with_capacity(vod_raw.len());
    for raw in vod_raw {
        let sid = val_str(&raw, "stream_id");
        if sid.is_empty() {
            continue;
        }
        let title = val_str(&raw, "name");
        if title.is_empty() || is_placeholder_title(&title) {
            continue;
        }
        let cat_id = val_str(&raw, "category_id");
        let group = vod_cats.get(&cat_id).cloned().unwrap_or_else(|| "Películas".to_string());
        if is_adult_category(&group) {
            continue;
        }
        let ext = {
            let e = val_str(&raw, "container_extension");
            if e.is_empty() { "mp4".to_string() } else { e }
        };
        let poster = val_str(&raw, "stream_icon");
        let rating = val_str(&raw, "rating");
        let is_anime = detect_anime(&title, &group);
        let is_kids = !is_anime && detect_kids(&title, &group);
        let year = extract_year(&title);
        if is_unreleased_date(None, year.as_deref()) {
            continue;
        }
        movies.push(MediaItem {
            id: format!("{}_vod_{}", STARLATINO_SOURCE_ID, sid),
            title,
            original_title: None,
            kind: "movie".to_string(),
            source_id: STARLATINO_SOURCE_ID.to_string(),
            source_name: "StarLatino".to_string(),
            poster_url: if poster.starts_with("http") { Some(poster) } else { None },
            backdrop_url: None,
            description: None,
            rating: if !rating.is_empty() && rating != "0" { Some(rating) } else { None },
            year,
            release_date: None,
            group: Some(group),
            stream_url: Some(format!(
                "{}/movie/{}/{}/{}.{}",
                STARLATINO_BASE, STARLATINO_USER, STARLATINO_PASS, sid, ext
            )),
            http_headers: hdrs.clone(),
            tmdb_id: None,
            imdb_id: None,
            xtream_series_id: None,
            lamovie_slug: None,
            backend_content_id: None,
            is_backend_item: false,
            is_anime,
            is_kids,
        });
    }

    let mut series = Vec::with_capacity(ser_raw.len());
    for raw in ser_raw {
        let sid = val_str(&raw, "series_id");
        if sid.is_empty() {
            continue;
        }
        let title = val_str(&raw, "name");
        if title.is_empty() || is_placeholder_title(&title) {
            continue;
        }
        let cat_id = val_str(&raw, "category_id");
        let group = ser_cats.get(&cat_id).cloned().unwrap_or_else(|| "Series".to_string());
        if is_adult_category(&group) {
            continue;
        }
        let cover = val_str(&raw, "cover");
        let backdrop = raw
            .get("backdrop_path")
            .and_then(|v| v.as_array())
            .and_then(|arr| arr.first())
            .and_then(|v| v.as_str())
            .filter(|s| s.starts_with("http"))
            .map(|s| s.to_string());
        let plot = val_str(&raw, "plot");
        let rating = val_str(&raw, "rating");
        let rel = val_str(&raw, "releaseDate");
        let release_date = normalize_release_date(Some(rel.as_str()));
        let year = if rel.len() >= 4 {
            Some(rel[..4].to_string())
        } else {
            extract_year(&title)
        };
        if is_unreleased_date(release_date.as_deref(), year.as_deref()) {
            continue;
        }
        let is_anime = detect_anime(&title, &group);
        let is_kids = !is_anime && detect_kids(&title, &group);
        series.push(MediaItem {
            id: format!("{}_series_{}", STARLATINO_SOURCE_ID, sid),
            title,
            original_title: None,
            kind: "series".to_string(),
            source_id: STARLATINO_SOURCE_ID.to_string(),
            source_name: "StarLatino".to_string(),
            poster_url: if cover.starts_with("http") { Some(cover) } else { None },
            backdrop_url: backdrop,
            description: if plot.is_empty() { None } else { Some(plot) },
            rating: if !rating.is_empty() && rating != "0" { Some(rating) } else { None },
            year,
            release_date,
            group: Some(group),
            stream_url: None,
            http_headers: hdrs.clone(),
            tmdb_id: None,
            imdb_id: None,
            xtream_series_id: Some(sid),
            lamovie_slug: None,
            backend_content_id: None,
            is_backend_item: false,
            is_anime,
            is_kids,
        });
    }

    let mut live = Vec::with_capacity(live_res.len());
    for raw in live_res {
        let sid = val_str(&raw, "stream_id");
        if sid.is_empty() {
            continue;
        }
        let title = val_str(&raw, "name");
        if title.is_empty() {
            continue;
        }
        let cat_id = val_str(&raw, "category_id");
        let group = live_cats.get(&cat_id).cloned().unwrap_or_else(|| "StarLatino TV".to_string());
        if is_adult_category(&group) {
            continue;
        }
        let icon = val_str(&raw, "stream_icon");
        live.push(MediaItem {
            id: format!("{}_live_{}", STARLATINO_SOURCE_ID, sid),
            title,
            original_title: None,
            kind: "live".to_string(),
            source_id: STARLATINO_SOURCE_ID.to_string(),
            source_name: "StarLatino TV".to_string(),
            poster_url: if icon.starts_with("http") { Some(icon) } else { None },
            backdrop_url: None,
            description: None,
            rating: None,
            year: None,
            release_date: None,
            group: Some(primary_group_name(Some(&group))),
            stream_url: Some(format!(
                "{}/live/{}/{}/{}.ts",
                STARLATINO_BASE, STARLATINO_USER, STARLATINO_PASS, sid
            )),
            http_headers: hdrs.clone(),
            tmdb_id: None,
            imdb_id: None,
            xtream_series_id: None,
            lamovie_slug: None,
            backend_content_id: None,
            is_backend_item: false,
            is_anime: false,
            is_kids: false,
        });
    }

    (movies, series, live)
}

#[derive(Clone)]
pub struct XtreamAccess {
    pub base: String,
    pub username: String,
    pub password: String,
}

pub fn xtream_access_from_stream_url(raw_url: &str) -> Option<XtreamAccess> {
    let trimmed = raw_url.trim();
    let rest = if let Some((prefix, rest)) = trimmed.split_once("/movie/") {
        if !prefix.starts_with("http://") && !prefix.starts_with("https://") {
            return None;
        }
        Some((prefix, rest))
    } else {
        trimmed
            .split_once("/live/")
            .filter(|(prefix, _)| prefix.starts_with("http://") || prefix.starts_with("https://"))
    };
    let (prefix, rest) = rest?;
    let mut parts = rest.split('/');
    let user_raw = parts.next()?.trim();
    let pass_raw = parts.next()?.trim();
    let leaf = parts.next().unwrap_or("").trim();
    if user_raw.is_empty() || pass_raw.is_empty() || leaf.is_empty() {
        return None;
    }
    let decode = |s: &str| {
        urlencoding::decode(s)
            .map(|v| v.into_owned())
            .unwrap_or_else(|_| s.to_string())
    };
    Some(XtreamAccess {
        base: prefix.trim_end_matches('/').to_string(),
        username: decode(user_raw),
        password: decode(pass_raw),
    })
}

pub fn xtream_access_from_catalog(items: &[MediaItem]) -> Option<XtreamAccess> {
    items
        .iter()
        .filter(|item| item.source_id == STARLATINO_SOURCE_ID)
        .filter_map(|item| item.stream_url.as_deref())
        .find_map(xtream_access_from_stream_url)
}

fn xtream_access_from_bootstrap(v: &Value) -> Option<XtreamAccess> {
    v.get("movies")
        .and_then(|m| m.as_array())
        .into_iter()
        .flatten()
        .filter(|item| item.get("source_id").and_then(|s| s.as_str()) == Some(STARLATINO_SOURCE_ID))
        .filter_map(|item| item.get("stream_url").and_then(|s| s.as_str()))
        .find_map(xtream_access_from_stream_url)
}

fn env_xtream_access() -> Option<XtreamAccess> {
    let base = STARLATINO_BASE.to_string();
    let username = STARLATINO_USER.to_string();
    let password = STARLATINO_PASS.to_string();
    if base.trim().is_empty() || username.trim().is_empty() || password.trim().is_empty() {
        return None;
    }
    Some(XtreamAccess {
        base: base.trim_end_matches('/').to_string(),
        username,
        password,
    })
}

fn parse_xtream_series_info(data: &Value, series_id: &str, access: &XtreamAccess) -> Vec<SeriesEpisode> {
    let mut eps = Vec::new();
    let Some(obj) = data.get("episodes").and_then(|v| v.as_object()) else {
        return eps;
    };
    for (season_key, ep_list) in obj {
        let s_num = season_key.parse::<i32>().unwrap_or(1);
        let Some(arr) = ep_list.as_array() else { continue };
        for ep in arr {
            let eid = val_str(ep, "id");
            if eid.is_empty() {
                continue;
            }
            let e_num = ep
                .get("episode_num")
                .and_then(|v| v.as_i64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
                .unwrap_or(1) as i32;
            let ext = {
                let e = val_str(ep, "container_extension");
                if e.is_empty() { "mp4".to_string() } else { e }
            };
            let title = {
                let t = val_str(ep, "title");
                if t.is_empty() { format!("Episodio {}", e_num) } else { t }
            };
            let still = ep
                .get("info")
                .and_then(|i| i.get("movie_image"))
                .and_then(|v| v.as_str())
                .filter(|s| s.starts_with("http"))
                .map(|s| s.to_string());
            let overview = ep
                .get("info")
                .and_then(|i| i.get("plot"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.to_string());
            eps.push(SeriesEpisode {
                id: format!("sl_ep_{}_{}_{}", series_id, s_num, e_num),
                title,
                season: s_num,
                episode: e_num,
                stream_url: format!(
                    "{}/series/{}/{}/{}.{}",
                    access.base,
                    urlencoding::encode(&access.username),
                    urlencoding::encode(&access.password),
                    eid,
                    urlencoding::encode(&ext)
                ),
                still_url: still,
                overview,
                lamovie_ep_path: None,
                backend_content_id: None,
                backend_series_id: None,
            });
        }
    }
    eps.sort_by_key(|e| (e.season, e.episode));
    eps
}

async fn fetch_direct_xtream_episodes(
    client: &Client,
    series_id: &str,
    access: &XtreamAccess,
) -> Option<Vec<SeriesEpisode>> {
    let url = format!(
        "{}/player_api.php?username={}&password={}&action=get_series_info&series_id={}",
        access.base,
        urlencoding::encode(&access.username),
        urlencoding::encode(&access.password),
        urlencoding::encode(series_id)
    );
    let resp = client
        .get(&url)
        .timeout(Duration::from_secs(18))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let data: Value = resp.json().await.ok()?;
    Some(parse_xtream_series_info(&data, series_id, access))
}

async fn fetch_edge_series_episodes(client: &Client, series_id: &str) -> Vec<SeriesEpisode> {
    let Ok(base) = reqwest::Url::parse(&edge_catalog_url()) else { return vec![] };
    if base.scheme() != "https" || !base.path().ends_with("/bootstrap") {
        return vec![];
    }
    let Ok(mut endpoint) = base.join("series") else { return vec![] };
    endpoint.query_pairs_mut().append_pair("id", series_id);
    let Ok(resp) = client.get(endpoint).timeout(Duration::from_secs(18)).send().await else {
        return vec![];
    };
    if !resp.status().is_success() {
        return vec![];
    }
    parse_edge_episodes(resp.json().await.unwrap_or_default(), series_id)
}

pub async fn load_xtream_series_episodes(
    client: &Client,
    series_id: &str,
    catalog_access: Option<XtreamAccess>,
) -> Vec<SeriesEpisode> {
    // Worker catalogs omit Xtream credentials, so prefer direct Xtream
    // with credentials derived from a StarLatino catalog stream URL.
    let mut access = env_xtream_access().or(catalog_access);
    if access.is_none() {
        if let Some(v) = fetch_edge_bootstrap(client).await {
            access = xtream_access_from_bootstrap(&v);
        }
    }
    if let Some(access) = access.as_ref() {
        if let Some(eps) = fetch_direct_xtream_episodes(client, series_id, access).await {
            if !eps.is_empty() {
                return eps;
            }
        }
    }
    fetch_edge_series_episodes(client, series_id).await
}

/// Loads full TMDB Tercero catalog (16 categories × 2 pages, filtering out unreleased future movies!).
pub async fn load_tmdb_catalog(client: &Client) -> Vec<MediaItem> {
    if let Some(v) = fetch_edge_bootstrap(client).await {
        if let Some(mut items) = v
            .get("tmdb")
            .and_then(|arr| serde_json::from_value::<Vec<MediaItem>>(arr.clone()).ok())
        {
            items.retain(|i| {
                !is_placeholder_title(&i.title)
                    && !is_unreleased_date(i.release_date.as_deref(), i.year.as_deref())
            });
            if !items.is_empty() {
                return items;
            }
        }
    }
    let specs: &[(&str, &str, &str)] = &[
        ("/trending/all/week", "Tendencias de la semana", ""),
        ("/movie/now_playing", "Estrenos en cartelera", "movie"),
        ("/movie/popular", "Películas populares", "movie"),
        ("/movie/top_rated", "Mejor valoradas", "movie"),
        ("/discover/movie?with_genres=28&sort_by=popularity.desc", "Acción y Aventura", "movie"),
        ("/discover/movie?with_genres=878&sort_by=popularity.desc", "Ciencia Ficción", "movie"),
        ("/discover/movie?with_genres=27&sort_by=popularity.desc", "Terror y Suspenso", "movie"),
        ("/discover/movie?with_genres=35&sort_by=popularity.desc", "Comedia", "movie"),
        ("/tv/popular", "Series populares", "series"),
        ("/tv/top_rated", "Series mejor valoradas", "series"),
        ("/discover/tv?with_genres=16&with_original_language=ja&sort_by=popularity.desc", "Anime destacado", "series"),
        ("/discover/movie?with_genres=16&with_original_language=ja&sort_by=popularity.desc", "Películas de Anime", "movie"),
        ("/discover/movie?with_genres=16,10751&sort_by=popularity.desc", "Kids y Familia", "movie"),
        ("/discover/tv?with_genres=10762&sort_by=popularity.desc", "Series Infantiles", "series"),
        ("/discover/tv?with_genres=10766&sort_by=popularity.desc", "Telenovelas Destacadas", "series"),
        ("/discover/tv?with_original_language=ko&sort_by=popularity.desc", "K-Dramas y Novelas", "series"),
    ];

    let mut futs = Vec::new();
    for (path, label, forced_kind) in specs {
        let sep = if path.contains('?') { "&" } else { "?" };
        for page in 1..=2 {
            let url = format!(
                "{}{}{}api_key={}&language=es-MX&page={}",
                TMDB_BASE, path, sep, TMDB_API_KEY, page
            );
            let c = client.clone();
            let lbl = label.to_string();
            let fk = forced_kind.to_string();
            futs.push(tokio::spawn(async move {
                let mut items = Vec::new();
                if let Ok(resp) = c.get(&url).send().await {
                    if let Ok(json) = resp.json::<Value>().await {
                        if let Some(results) = json.get("results").and_then(|v| v.as_array()) {
                            for raw in results {
                                if let Some(item) = normalize_tmdb_item(raw, &lbl, &fk) {
                                    items.push(item);
                                }
                            }
                        }
                    }
                }
                items
            }));
        }
    }

    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for f in futs {
        if let Ok(list) = f.await {
            for item in list {
                if seen.insert(item.id.clone()) {
                    out.push(item);
                }
            }
        }
    }
    out
}

fn normalize_tmdb_item(raw: &Value, group_label: &str, forced_kind: &str) -> Option<MediaItem> {
    let id = raw.get("id").and_then(|v| v.as_i64())?;
    let kind = if !forced_kind.is_empty() {
        forced_kind.to_string()
    } else if raw.get("media_type").and_then(|v| v.as_str()) == Some("tv")
        || (raw.get("first_air_date").is_some() && raw.get("release_date").is_none())
    {
        "series".to_string()
    } else {
        "movie".to_string()
    };

    let title = raw
        .get("title")
        .or_else(|| raw.get("name"))
        .or_else(|| raw.get("original_title"))
        .or_else(|| raw.get("original_name"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if title.is_empty() || is_placeholder_title(&title) {
        return None;
    }

    let date_str = raw
        .get("release_date")
        .or_else(|| raw.get("first_air_date"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let release_date = normalize_release_date(Some(date_str));
    // Hide titles that have not premiered yet. They enter the catalog on the
    // next sync once the provider reports a release date on or before today.
    if is_unreleased_date(release_date.as_deref(), None) {
        return None;
    }
    let year = release_date
        .as_deref()
        .and_then(|d| d.get(..4))
        .filter(|s| s.chars().all(|c| c.is_ascii_digit()))
        .map(|s| s.to_string());

    let poster = raw
        .get("poster_path")
        .and_then(|v| v.as_str())
        .map(|p| format!("{}{}", TMDB_IMG_POSTER, p));
    let backdrop = raw
        .get("backdrop_path")
        .and_then(|v| v.as_str())
        .map(|p| format!("{}{}", TMDB_IMG_BACKDROP, p));
    let overview = raw
        .get("overview")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.to_string());
    let vote = raw.get("vote_average").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let rating = if vote > 0.0 {
        Some(format!("{:.1}", vote))
    } else {
        None
    };

    let orig_lang = raw.get("original_language").and_then(|v| v.as_str()).unwrap_or("");
    let genre_ids: Vec<i64> = raw
        .get("genre_ids")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|x| x.as_i64()).collect())
        .unwrap_or_default();
    let is_anim = genre_ids.contains(&16);
    let is_anime = (is_anim && orig_lang == "ja") || detect_anime(&title, group_label);
    let is_kids = !is_anime && (genre_ids.contains(&10762) || genre_ids.contains(&10751) || is_anim);

    let original_title = raw
        .get("original_title")
        .or_else(|| raw.get("original_name"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case(&title))
        .map(|s| s.to_string());

    Some(MediaItem {
        id: format!("tmdb_{}_{}", kind, id),
        title,
        original_title,
        kind,
        source_id: TMDB_SOURCE_ID.to_string(),
        source_name: "Catálogo Tercero (TMDB)".to_string(),
        poster_url: poster,
        backdrop_url: backdrop,
        description: overview,
        rating,
        year,
        release_date,
        group: Some(group_label.to_string()),
        stream_url: None,
        http_headers: HashMap::new(),
        tmdb_id: Some(id),
        imdb_id: None,
        xtream_series_id: None,
        lamovie_slug: None,
        backend_content_id: None,
        is_backend_item: false,
        is_anime,
        is_kids,
    })
}

/// Fetches official TMDB title logo, director/creator, cast, and similar titles for DetailScreen!
pub async fn fetch_tmdb_detail_meta(
    client: &Client,
    title: &str,
    kind: &str,
    year: Option<&str>,
    tmdb_id: Option<i64>,
) -> DetailMeta {
    let tid = match tmdb_id {
        Some(id) => Some(id),
        None => find_tmdb_id(client, title, kind, year).await,
    };
    let Some(id) = tid else {
        return DetailMeta {
            tmdb_id: None,
            imdb_id: None,
            author: None,
            logo_url: None,
            backdrop_url: None,
            overview: None,
            rating: None,
            year: year.map(|s| s.to_string()),
            people: vec![],
            similar: vec![],
        };
    };

    let tmdb_type = if kind == "series" { "tv" } else { "movie" };
    let url = format!(
        "{}/{}/{}?api_key={}&language=es-MX&append_to_response=credits,external_ids,similar,images&include_image_language=es,en,null",
        TMDB_BASE, tmdb_type, id, TMDB_API_KEY
    );
    let data: Value = match client.get(&url).send().await {
        Ok(r) => r.json().await.unwrap_or(Value::Null),
        Err(_) => Value::Null,
    };

    let imdb_id = data
        .get("imdb_id")
        .or_else(|| data.get("external_ids").and_then(|e| e.get("imdb_id")))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    let mut author: Option<String> = None;
    let mut people = Vec::new();
    if let Some(crew) = data.get("credits").and_then(|c| c.get("crew")).and_then(|v| v.as_array()) {
        for m in crew {
            if m.get("job").and_then(|v| v.as_str()) == Some("Director") {
                if let Some(name) = m.get("name").and_then(|v| v.as_str()) {
                    author = Some(name.to_string());
                    people.push(PersonCredit {
                        id: m.get("id").and_then(|v| v.as_i64()).unwrap_or(0),
                        name: name.to_string(),
                        role: "Dirección".to_string(),
                        profile_url: m
                            .get("profile_path")
                            .and_then(|v| v.as_str())
                            .map(|p| format!("{}{}", TMDB_IMG_PROFILE, p)),
                    });
                    break;
                }
            }
        }
    }
    if author.is_none() {
        if let Some(creators) = data.get("created_by").and_then(|v| v.as_array()) {
            let names: Vec<&str> = creators
                .iter()
                .filter_map(|c| c.get("name").and_then(|v| v.as_str()))
                .take(2)
                .collect();
            if !names.is_empty() {
                author = Some(names.join(", "));
            }
        }
    }
    if let Some(cast) = data.get("credits").and_then(|c| c.get("cast")).and_then(|v| v.as_array()) {
        for m in cast.iter().take(12) {
            if let Some(name) = m.get("name").and_then(|v| v.as_str()) {
                people.push(PersonCredit {
                    id: m.get("id").and_then(|v| v.as_i64()).unwrap_or(0),
                    name: name.to_string(),
                    role: m
                        .get("character")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Elenco")
                        .to_string(),
                    profile_url: m
                        .get("profile_path")
                        .and_then(|v| v.as_str())
                        .map(|p| format!("{}{}", TMDB_IMG_PROFILE, p)),
                });
            }
        }
    }

    let logo_url = data
        .get("images")
        .and_then(|i| i.get("logos"))
        .and_then(|l| l.as_array())
        .and_then(|logos| {
            logos
                .iter()
                .find(|l| l.get("iso_639_1").and_then(|v| v.as_str()) == Some("es"))
                .or_else(|| {
                    logos
                        .iter()
                        .find(|l| l.get("iso_639_1").and_then(|v| v.as_str()) == Some("en"))
                })
                .or_else(|| logos.first())
        })
        .and_then(|l| l.get("file_path"))
        .and_then(|v| v.as_str())
        .map(|p| format!("https://image.tmdb.org/t/p/w500{}", p));

    let backdrop_url = data
        .get("backdrop_path")
        .and_then(|v| v.as_str())
        .map(|p| format!("{}{}", TMDB_IMG_BACKDROP, p));
    let overview = data
        .get("overview")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.to_string());
    let vote = data.get("vote_average").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let rating = if vote > 0.0 { Some(format!("{:.1}", vote)) } else { None };
    let date = data
        .get("release_date")
        .or_else(|| data.get("first_air_date"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let resolved_year = if date.len() >= 4 {
        Some(date[..4].to_string())
    } else {
        year.map(|s| s.to_string())
    };

    let mut similar = Vec::new();
    if let Some(sim_arr) = data.get("similar").and_then(|s| s.get("results")).and_then(|v| v.as_array()) {
        for raw in sim_arr.iter().take(12) {
            if let Some(item) = normalize_tmdb_item(raw, "Más como esto", kind) {
                similar.push(item);
            }
        }
    }

    DetailMeta {
        tmdb_id: Some(id),
        imdb_id,
        author,
        logo_url,
        backdrop_url,
        overview,
        rating,
        year: resolved_year,
        people,
        similar,
    }
}

async fn find_tmdb_id(
    client: &Client,
    raw_title: &str,
    kind: &str,
    year: Option<&str>,
) -> Option<i64> {
    let clean = strip_year_from_title(raw_title);
    if clean.len() < 2 {
        return None;
    }
    let path = if kind == "series" { "/search/tv" } else { "/search/movie" };
    let yr_param = year
        .map(|y| {
            let k = if kind == "series" { "first_air_date_year" } else { "year" };
            format!("&{}={}", k, urlencoding::encode(y))
        })
        .unwrap_or_default();
    let url = format!(
        "{}{}?api_key={}&language=es-MX&query={}{}",
        TMDB_BASE,
        path,
        TMDB_API_KEY,
        urlencoding::encode(&clean),
        yr_param
    );
    let data: Value = client.get(&url).send().await.ok()?.json().await.ok()?;
    data.get("results")?
        .as_array()?
        .first()?
        .get("id")?
        .as_i64()
}

/// Loads LaMovie catalog (kept as its own separate server!).
const LAMOVIE_MAX_PAGES_PER_SECTION: usize = 400;
const LAMOVIE_FETCH_CONCURRENCY: usize = 16;

async fn fetch_va_json(client: &Client, url: &str, timeout_secs: u64) -> Option<Value> {
    for attempt in 0..2 {
        let res = client
            .get(url)
            .header("Accept", "application/json")
            .header("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)")
            .timeout(Duration::from_secs(timeout_secs))
            .send()
            .await;
        if let Ok(resp) = res {
            if resp.status().is_success() {
                if let Ok(json) = resp.json::<Value>().await {
                    return Some(json);
                }
            }
        }
        if attempt == 0 {
            tokio::time::sleep(Duration::from_millis(350)).await;
        }
    }
    None
}

fn parse_videoapi_item(
    raw: &Value,
    vtype: &str,
    default_grp: &str,
    trending_tmdbs: &HashSet<i64>,
) -> Option<MediaItem> {
    let tmdb_id = raw
        .get("tmdb_id")
        .or_else(|| raw.get("tmdb"))
        .and_then(|v| v.as_i64())?;
    let title = val_str(raw, "title");
    if title.is_empty() || is_placeholder_title(&title) {
        return None;
    }
    let kind = if vtype == "movie" || vtype == "wwe" {
        "movie"
    } else {
        "series"
    };
    let id = format!("videoapi_{}_{}", vtype, tmdb_id);

    let orig_raw = val_str(raw, "original_title");
    let original_title = if !orig_raw.is_empty() && !orig_raw.eq_ignore_ascii_case(&title) {
        Some(orig_raw)
    } else {
        None
    };

    let raw_date = {
        let r = val_str(raw, "release_date");
        if !r.is_empty() {
            r
        } else {
            let fa = val_str(raw, "first_air_date");
            if !fa.is_empty() {
                fa
            } else {
                val_str(raw, "content_date")
            }
        }
    };
    let release_date = normalize_release_date(if raw_date.is_empty() {
        None
    } else {
        Some(raw_date.as_str())
    });

    let mut year = raw
        .get("year")
        .and_then(|v| {
            v.as_i64()
                .map(|n| n.to_string())
                .or_else(|| v.as_str().map(|s| s.to_string()))
        })
        .unwrap_or_default();
    if year.is_empty() {
        if let Some(y) = release_date.as_deref().and_then(|d| d.get(..4)) {
            year = y.to_string();
        }
    }
    let year_opt = if year.is_empty() || year == "0" {
        None
    } else {
        Some(year.as_str())
    };
    if is_unreleased_date(release_date.as_deref(), year_opt) {
        return None;
    }

    let poster_path = val_str(raw, "poster_path");
    let poster_url = if poster_path.starts_with('/') {
        Some(format!("{}{}", TMDB_IMG_POSTER, poster_path))
    } else {
        let raw_poster = val_str(raw, "poster_url");
        if raw_poster.starts_with("http") {
            Some(raw_poster.replace("/t/p/w500/", "/t/p/w342/"))
        } else {
            None
        }
    };

    let backdrop_path = val_str(raw, "backdrop_path");
    let backdrop_url = if backdrop_path.starts_with('/') {
        Some(format!("{}{}", TMDB_IMG_BACKDROP, backdrop_path))
    } else {
        let raw_bg = val_str(raw, "backdrop_url");
        if raw_bg.starts_with("http") {
            Some(raw_bg)
        } else if poster_path.starts_with('/') {
            Some(format!("{}{}", TMDB_IMG_BACKDROP, poster_path))
        } else {
            None
        }
    };

    let overview_raw = val_str(raw, "overview");
    let description = if overview_raw.is_empty() {
        None
    } else {
        Some(overview_raw)
    };

    let rating = raw
        .get("rating")
        .and_then(|v| {
            v.as_f64()
                .or_else(|| v.as_str().and_then(|s| s.trim().parse::<f64>().ok()))
        })
        .filter(|r| r.is_finite() && *r > 0.0)
        .map(|r| format!("{:.1}", r));

    let first_genre = raw
        .get("genre")
        .or_else(|| raw.get("genres"))
        .and_then(|v| {
            if let Some(s) = v.as_str() {
                s.split(',')
                    .map(str::trim)
                    .find(|p| !p.is_empty())
                    .map(|p| p.to_string())
            } else if let Some(arr) = v.as_array() {
                arr.iter()
                    .find_map(|x| x.as_str().map(str::trim).filter(|p| !p.is_empty()))
                    .map(|p| p.to_string())
            } else {
                None
            }
        })
        .unwrap_or_default();

    let grp = if trending_tmdbs.contains(&tmdb_id) && vtype == "movie" {
        "En Tendencia · VideoAPI".to_string()
    } else if trending_tmdbs.contains(&tmdb_id) && vtype == "tv" {
        "Series Populares · VideoAPI".to_string()
    } else if vtype == "novel" {
        "Novelas · VideoAPI".to_string()
    } else if vtype == "wwe" {
        "WWE Eventos · VideoAPI".to_string()
    } else if vtype == "anime" {
        if !first_genre.is_empty() {
            format!("Anime · {}", first_genre)
        } else {
            "Anime · VideoAPI".to_string()
        }
    } else if !first_genre.is_empty() {
        format!("VideoAPI · {}", first_genre)
    } else {
        default_grp.to_string()
    };

    let is_anime = vtype == "anime" || detect_anime(&title, &grp);
    let is_kids = !is_anime && detect_kids(&title, &grp);

    Some(MediaItem {
        id,
        title,
        original_title,
        kind: kind.to_string(),
        source_id: VIDEOAPI_SOURCE_ID.to_string(),
        source_name: "VideoAPI".to_string(),
        poster_url,
        backdrop_url,
        description,
        rating,
        year: year_opt.map(|s| s.to_string()),
        release_date,
        group: Some(grp),
        stream_url: None,
        http_headers: vlc_headers(),
        tmdb_id: Some(tmdb_id),
        imdb_id: None,
        xtream_series_id: None,
        lamovie_slug: None,
        backend_content_id: None,
        is_backend_item: false,
        is_anime,
        is_kids,
    })
}

/// Loads 100% of VideoAPI's public catalog (~10,510+ items across movies, series, anime, novelas, and WWE)
/// via documented high-throughput `wordpress/*/latest?limit=250` batch endpoints (~45 requests total).
pub async fn load_videoapi_catalog(client: &Client) -> Vec<MediaItem> {
    let endpoints: &[(&str, &str, usize, &str)] = &[
        ("movie", "https://videoapi.la/api/v1/public/wordpress/movies/latest", 80, "Estrenos · VideoAPI"),
        ("tv", "https://videoapi.la/api/v1/public/wordpress/tvshows/latest", 30, "Series Nuevas · VideoAPI"),
        ("anime", "https://videoapi.la/api/v1/public/wordpress/anime/latest", 30, "Anime · VideoAPI"),
        ("novel", "https://videoapi.la/api/v1/public/wordpress/novels/latest", 15, "Novelas · VideoAPI"),
        ("wwe", "https://videoapi.la/api/v1/public/wordpress/wwe/latest", 10, "WWE Eventos · VideoAPI"),
    ];

    // 1) Fetch trending/popular TMDB IDs (5 quick pages) + page 1 of all 5 batch endpoints concurrently!
    let trend_client = client.clone();
    let trend_task = tokio::spawn(async move {
        let mut ids = HashSet::new();
        let mut th = Vec::new();
        for (vt, max_p) in [("movie", 3usize), ("tv", 2usize)] {
            for p in 1..=max_p {
                let c = trend_client.clone();
                let u = format!(
                    "https://videoapi.la/api/v1/public/catalog?type={}&page={}&order=views_total&direction=desc",
                    vt, p
                );
                th.push(tokio::spawn(async move { fetch_va_json(&c, &u, 10).await }));
            }
        }
        for h in th {
            if let Ok(Some(json)) = h.await {
                if let Some(arr) = json.get("items").and_then(|v| v.as_array()) {
                    for raw in arr {
                        if let Some(tid) = raw.get("tmdb").or_else(|| raw.get("tmdb_id")).and_then(|v| v.as_i64()) {
                            ids.insert(tid);
                        }
                    }
                }
            }
        }
        ids
    });

    let mut first_handles = Vec::with_capacity(endpoints.len());
    for &(vtype, base_url, max_cap, default_grp) in endpoints {
        let c = client.clone();
        let u = format!("{}?page=1&limit=250", base_url);
        first_handles.push(tokio::spawn(async move {
            let json = fetch_va_json(&c, &u, 15).await;
            (vtype, base_url, max_cap, default_grp, json)
        }));
    }

    let mut first_pages = Vec::with_capacity(endpoints.len());
    for h in first_handles {
        if let Ok(res) = h.await {
            first_pages.push(res);
        }
    }

    // 2) Spawn all remaining pages (2..=total_pages) across all 5 categories with Semaphore(10).
    let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(10));
    let mut rest_handles = Vec::new();
    for (vtype, base_url, max_cap, default_grp, json_opt) in &first_pages {
        let total_pages = json_opt
            .as_ref()
            .and_then(|j| j.get("pagination"))
            .and_then(|p| p.get("total_pages"))
            .and_then(|v| v.as_u64())
            .unwrap_or(1)
            .min(*max_cap as u64) as usize;
        for page in 2..=total_pages {
            let c = client.clone();
            let permit_sem = sem.clone();
            let u = format!("{}?page={}&limit=250", base_url, page);
            let vt = *vtype;
            let dg = *default_grp;
            rest_handles.push(tokio::spawn(async move {
                let _permit = permit_sem.acquire().await.ok();
                let json = fetch_va_json(&c, &u, 15).await;
                (vt, dg, json)
            }));
        }
    }

    let trending_tmdbs = trend_task.await.unwrap_or_default();

    let mut out = Vec::with_capacity(11_000);
    let mut seen = HashSet::with_capacity(11_000);

    for (vtype, _, _, default_grp, json_opt) in first_pages {
        if let Some(json) = json_opt {
            if let Some(arr) = json.get("items").and_then(|v| v.as_array()) {
                for raw in arr {
                    if let Some(item) = parse_videoapi_item(raw, vtype, default_grp, &trending_tmdbs) {
                        if seen.insert(item.id.clone()) {
                            out.push(item);
                        }
                    }
                }
            }
        }
    }

    for h in rest_handles {
        if let Ok((vtype, default_grp, Some(json))) = h.await {
            if let Some(arr) = json.get("items").and_then(|v| v.as_array()) {
                for raw in arr {
                    if let Some(item) = parse_videoapi_item(raw, vtype, default_grp, &trending_tmdbs) {
                        if seen.insert(item.id.clone()) {
                            out.push(item);
                        }
                    }
                }
            }
        }
    }

    out
}

/// Fast concurrent live search against VideoAPI public catalog (for instant search results).
pub async fn search_videoapi_live(client: &Client, query: &str) -> Vec<MediaItem> {
    let q = query.trim();
    if q.len() < 2 {
        return vec![];
    }
    let encoded = urlencoding::encode(q).into_owned();
    let types = [
        ("movie", "VideoAPI · Películas"),
        ("tv", "VideoAPI · Series"),
        ("anime", "Anime · VideoAPI"),
        ("novel", "Novelas · VideoAPI"),
    ];
    let mut handles = Vec::with_capacity(types.len());
    for (vt, grp) in types {
        let c = client.clone();
        let u = format!(
            "https://videoapi.la/api/v1/public/catalog?type={}&page=1&search={}",
            vt, encoded
        );
        handles.push(tokio::spawn(async move {
            let resp = c
                .get(&u)
                .header("Accept", "application/json")
                .header("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)")
                .timeout(Duration::from_secs(4))
                .send()
                .await
                .ok()?;
            if !resp.status().is_success() {
                return None;
            }
            let json = resp.json::<Value>().await.ok()?;
            Some((vt, grp, json))
        }));
    }
    let empty_trend = HashSet::new();
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for h in handles {
        if let Ok(Some((vt, grp, json))) = h.await {
            if let Some(arr) = json.get("items").and_then(|v| v.as_array()) {
                for raw in arr {
                    if let Some(item) = parse_videoapi_item(raw, vt, grp, &empty_trend) {
                        if seen.insert(item.id.clone()) {
                            out.push(item);
                        }
                    }
                }
            }
        }
    }
    out
}

/// Fetches Spanish (`es-MX`) and original TMDB title aliases for a `tmdb_id` so VideoAPI cards
/// cross-match direct StarLatino/Magis native `libmpv` streams even when titles are in English.
pub async fn fetch_tmdb_title_aliases(client: &Client, tmdb_id: i64, kind: &str) -> Vec<String> {
    let t = if kind == "series" { "tv" } else { "movie" };
    let url = format!(
        "{}/{}/{}?api_key={}&language=es-MX",
        TMDB_BASE, t, tmdb_id, TMDB_API_KEY
    );
    let Ok(resp) = client.get(&url).timeout(Duration::from_secs(3)).send().await else {
        return vec![];
    };
    let Ok(json) = resp.json::<Value>().await else {
        return vec![];
    };
    let mut aliases = Vec::new();
    for key in ["title", "name", "original_title", "original_name"] {
        let s = val_str(&json, key);
        if !s.is_empty() && !aliases.iter().any(|a: &String| a.eq_ignore_ascii_case(&s)) {
            aliases.push(s);
        }
    }
    aliases
}

/// Fetches real TMDB seasons & episodes (with Spanish titles, stills, and synopses)
/// so every VideoAPI series, anime, and novela displays a complete clickable episode list.
pub async fn fetch_tmdb_series_episodes(client: &Client, tmdb_id: i64) -> Vec<SeriesEpisode> {
    let url = format!(
        "{}/tv/{}?api_key={}&language=es-MX",
        TMDB_BASE, tmdb_id, TMDB_API_KEY
    );
    let Ok(resp) = client.get(&url).timeout(Duration::from_secs(5)).send().await else {
        return vec![];
    };
    let Ok(json) = resp.json::<Value>().await else {
        return vec![];
    };
    let season_nums: Vec<i32> = json
        .get("seasons")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|s| s.get("season_number").and_then(|n| n.as_i64()).map(|n| n as i32))
                .filter(|&n| n >= 1)
                .take(12)
                .collect()
        })
        .unwrap_or_default();
    if season_nums.is_empty() {
        return vec![];
    }

    let mut handles = Vec::with_capacity(season_nums.len());
    for sn in season_nums {
        let c = client.clone();
        let su = format!(
            "{}/tv/{}/season/{}?api_key={}&language=es-MX",
            TMDB_BASE, tmdb_id, sn, TMDB_API_KEY
        );
        handles.push(tokio::spawn(async move {
            let r = c.get(&su).timeout(Duration::from_secs(5)).send().await.ok()?;
            let sj = r.json::<Value>().await.ok()?;
            Some((sn, sj))
        }));
    }

    let mut eps = Vec::new();
    for h in handles {
        if let Ok(Some((sn, sj))) = h.await {
            if let Some(arr) = sj.get("episodes").and_then(|v| v.as_array()) {
                for raw in arr {
                    let ep_num = raw
                        .get("episode_number")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0) as i32;
                    if ep_num <= 0 {
                        continue;
                    }
                    let title = {
                        let t = val_str(raw, "name");
                        if t.is_empty() {
                            format!("Episodio {}", ep_num)
                        } else {
                            t
                        }
                    };
                    let still_url = raw
                        .get("still_path")
                        .and_then(|v| v.as_str())
                        .filter(|s| s.starts_with('/'))
                        .map(|p| format!("{}{}", TMDB_IMG_POSTER, p));
                    let overview = {
                        let o = val_str(raw, "overview");
                        if o.is_empty() { None } else { Some(o) }
                    };
                    eps.push(SeriesEpisode {
                        id: format!("tmdb_ep_{}_{}_{}", tmdb_id, sn, ep_num),
                        title,
                        season: sn,
                        episode: ep_num,
                        stream_url: String::new(),
                        still_url,
                        overview,
                        lamovie_ep_path: None,
                        backend_content_id: None,
                        backend_series_id: None,
                    });
                }
            }
        }
    }
    eps.sort_by_key(|e| (e.season, e.episode));
    eps
}

fn parse_lamovie_page(json: &Value, kind: &str, default_grp: &str, out: &mut Vec<MediaItem>, seen: &mut HashSet<String>) {
    let arr = json
        .get("movies")
        .or_else(|| json.get("series"))
        .or_else(|| json.get("results"))
        .or_else(|| json.get("items"))
        .and_then(|v| v.as_array());
    let Some(arr) = arr else { return };

    for raw in arr {
        let slug = val_str(raw, "slug");
        let title = val_str(raw, "title").if_empty(|| val_str(raw, "name"));
        if slug.is_empty() || title.is_empty() || is_placeholder_title(&title) {
            continue;
        }
        let id = format!("lamovie_{}_{}", kind, slug);
        if !seen.insert(id.clone()) {
            continue;
        }
        let poster = val_str(raw, "tmdb_poster")
            .if_empty(|| val_str(raw, "poster_tmdb"))
            .if_empty(|| val_str(raw, "image"));
        let backdrop = val_str(raw, "tmdb_backdrop")
            .if_empty(|| val_str(raw, "backdrop"));
        let description = val_str(raw, "overview")
            .if_empty(|| val_str(raw, "description"));
        let mut year = val_str(raw, "year");
        let raw_date = val_str(raw, "release_date")
            .if_empty(|| val_str(raw, "releaseDate"))
            .if_empty(|| val_str(raw, "first_air_date"));
        let release_date = normalize_release_date(Some(raw_date.as_str()));
        if year.is_empty() || year == "—" || year == "-" {
            if let Some(d) = release_date.as_deref().and_then(|d| d.get(..4)) {
                year = d.to_string();
            }
        }
        let year_opt = if year.is_empty() || year == "—" || year == "-" {
            None
        } else {
            Some(year.as_str())
        };
        if is_unreleased_date(release_date.as_deref(), year_opt) {
            continue;
        }
        let rating = val_str(raw, "rating").if_empty(|| val_str(raw, "vote_average"));
        let tmdb_id = raw.get("tmdb_id").and_then(|v| v.as_i64());

        let genre_name = raw
            .get("genres")
            .and_then(|v| v.as_array())
            .and_then(|g| g.first())
            .and_then(|f| f.as_str().map(|s| s.to_string()).or_else(|| f.get("name").and_then(|n| n.as_str()).map(|s| s.to_string())))
            .unwrap_or_default();
        let grp = if !genre_name.is_empty() {
            format!("LaMovie · {}", genre_name)
        } else {
            default_grp.to_string()
        };

        let is_anime = detect_anime(&title, &grp);
        let is_kids = !is_anime && detect_kids(&title, &grp);
        out.push(MediaItem {
            id,
            title,
            original_title: None,
            kind: kind.to_string(),
            source_id: LAMOVIE_SOURCE_ID.to_string(),
            source_name: "Servidor LaMovie".to_string(),
            poster_url: if poster.starts_with("http") { Some(poster) } else { None },
            backdrop_url: if backdrop.starts_with("http") { Some(backdrop) } else { None },
            description: if description.is_empty() { None } else { Some(description) },
            rating: if !rating.is_empty() && rating != "0" { Some(rating) } else { None },
            year: year_opt.map(|s| s.to_string()),
            release_date,
            group: Some(grp),
            stream_url: None,
            http_headers: vlc_headers(),
            tmdb_id,
            imdb_id: None,
            xtream_series_id: None,
            lamovie_slug: Some(slug),
            backend_content_id: None,
            is_backend_item: false,
            is_anime,
            is_kids,
        });
    }
}

async fn fetch_lamovie_section(
    client: &Client,
    base_path: &str,
    kind: &str,
    default_grp: &str,
    out: &mut Vec<MediaItem>,
    seen: &mut HashSet<String>,
) {
    let first_url = format!("{}{}?page=1", LAMOVIE_BASE, base_path);
    let Ok(resp) = client.get(&first_url).timeout(Duration::from_secs(12)).send().await else {
        return;
    };
    let Ok(first_json) = resp.json::<Value>().await else {
        return;
    };
    parse_lamovie_page(&first_json, kind, default_grp, out, seen);

    let total_pages = first_json
        .get("total_pages")
        .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
        .unwrap_or(1)
        .min(LAMOVIE_MAX_PAGES_PER_SECTION as u64) as usize;

    if total_pages <= 1 {
        return;
    }

    let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(LAMOVIE_FETCH_CONCURRENCY));
    let mut handles = Vec::with_capacity(total_pages - 1);
    for page in 2..=total_pages {
        let c = client.clone();
        let url = format!("{}{}?page={}", LAMOVIE_BASE, base_path, page);
        let permit_sem = sem.clone();
        handles.push(tokio::spawn(async move {
            let _permit = permit_sem.acquire().await.ok();
            let resp = c.get(&url).timeout(Duration::from_secs(12)).send().await.ok()?;
            resp.json::<Value>().await.ok()
        }));
    }
    for h in handles {
        if let Ok(Some(json)) = h.await {
            parse_lamovie_page(&json, kind, default_grp, out, seen);
        }
    }
}

pub async fn load_lamovie_catalog(client: &Client) -> Vec<MediaItem> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for (path, kind, grp) in [
        ("/peliculas", "movie", "LaMovie · Películas"),
        ("/series", "series", "LaMovie · Series"),
    ] {
        fetch_lamovie_section(client, path, kind, grp, &mut out, &mut seen).await;
    }
    if out.len() < 40 {
        // Fallback: populate Servidor LaMovie with ~160 distributed TMDB titles across 6 categories
        // so LaMovie always has a rich, playable 150-200 title catalog!
        let specs: &[(&str, &str, &str)] = &[
            ("movie", "sort_by=popularity.desc&page=1", "LaMovie · Estrenos y Populares"),
            ("movie", "with_genres=28,12&sort_by=popularity.desc&page=1", "LaMovie · Acción y Aventura"),
            ("movie", "with_genres=878,14&sort_by=popularity.desc&page=1", "LaMovie · Ciencia Ficción"),
            ("movie", "with_genres=35&sort_by=popularity.desc&page=1", "LaMovie · Comedia"),
            ("movie", "with_genres=27,53&sort_by=popularity.desc&page=1", "LaMovie · Terror y Suspenso"),
            ("tv", "sort_by=popularity.desc&page=1", "LaMovie · Series Destacadas"),
            ("movie", "sort_by=vote_average.desc&vote_count.gte=500&page=1", "LaMovie · Aclamadas"),
            ("tv", "sort_by=vote_average.desc&vote_count.gte=300&page=1", "LaMovie · Mejores Series"),
        ];
        for (mt, params, grp) in specs {
            let url = format!(
                "{}/discover/{}?api_key={}&language=es-MX&{}",
                TMDB_BASE, mt, TMDB_API_KEY, params
            );
            if let Ok(resp) = client.get(&url).timeout(Duration::from_secs(10)).send().await {
                if let Ok(json) = resp.json::<Value>().await {
                    if let Some(arr) = json.get("results").and_then(|v| v.as_array()) {
                        for raw in arr.iter().take(20) {
                            if let Some(mut item) = normalize_tmdb_item(raw, grp, if *mt == "tv" { "series" } else { "movie" }) {
                                item.id = format!("lamovie_{}", item.id);
                                item.source_id = LAMOVIE_SOURCE_ID.to_string();
                                item.source_name = "Servidor LaMovie".to_string();
                                if seen.insert(item.id.clone()) {
                                    out.push(item);
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    out
}

/// Recovers a missing/broken poster URL from TMDB `/search/multi` (with SQLite cache!).
pub async fn recover_poster_from_tmdb(
    client: &Client,
    title: &str,
    year: Option<&str>,
    kind: &str,
) -> Option<String> {
    // Strip trailing "(2021)" or "[HD]" from StarLatino titles
    let mut clean = title.trim().to_string();
    if let Some(idx) = clean.find(" (") {
        clean = clean[..idx].trim().to_string();
    }
    if let Some(idx) = clean.find(" [") {
        clean = clean[..idx].trim().to_string();
    }
    let clean_norm = norm_search(&clean);
    if clean_norm.len() < 2 {
        return None;
    }

    let endpoint = if kind == "series" { "tv" } else if kind == "movie" { "movie" } else { "multi" };
    let mut url = format!(
        "{}/search/{}?api_key={}&language=es-MX&query={}",
        TMDB_BASE,
        endpoint,
        TMDB_API_KEY,
        urlencoding::encode(&clean)
    );
    if let Some(y) = year.filter(|y| y.len() == 4) {
        if endpoint == "movie" {
            url.push_str(&format!("&year={}", y));
        } else if endpoint == "tv" {
            url.push_str(&format!("&first_air_date_year={}", y));
        }
    }

    let resp = client.get(&url).timeout(Duration::from_secs(7)).send().await.ok()?;
    let json = resp.json::<Value>().await.ok()?;
    let arr = json.get("results").and_then(|v| v.as_array())?;
    for r in arr.iter().take(5) {
        if let Some(pp) = r.get("poster_path").and_then(|v| v.as_str()).filter(|s| s.starts_with('/')) {
            return Some(format!("{}{}", TMDB_IMG_POSTER, pp));
        }
    }
    // Retry without year filter if year was too strict
    if year.is_some() {
        let url2 = format!(
            "{}/search/multi?api_key={}&language=es-MX&query={}",
            TMDB_BASE,
            TMDB_API_KEY,
            urlencoding::encode(&clean)
        );
        if let Ok(resp2) = client.get(&url2).timeout(Duration::from_secs(7)).send().await {
            if let Ok(json2) = resp2.json::<Value>().await {
                if let Some(arr2) = json2.get("results").and_then(|v| v.as_array()) {
                    for r in arr2.iter().take(5) {
                        if let Some(pp) = r.get("poster_path").and_then(|v| v.as_str()).filter(|s| s.starts_with('/')) {
                            return Some(format!("{}{}", TMDB_IMG_POSTER, pp));
                        }
                    }
                }
            }
        }
    }
    None
}

/// Parses an M3U playlist (AndroidLatino or user-added custom M3U lists).
pub async fn load_m3u_channels(
    client: &Client,
    source_id: &str,
    source_name: &str,
    url: &str,
) -> Vec<MediaItem> {
    let text = match client.get(url).send().await {
        Ok(r) if r.status().is_success() => r.text().await.unwrap_or_default(),
        _ => return vec![],
    };
    let mut channels = Vec::new();
    let mut cur_name = String::new();
    let mut cur_logo: Option<String> = None;
    let mut cur_group: Option<String> = None;
    let mut idx = 0usize;
    let hdrs = vlc_headers();

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with("#EXTINF:") {
            cur_logo = extract_m3u_attr(line, "tvg-logo");
            cur_group = extract_m3u_attr(line, "group-title");
            cur_name = line
                .rsplit(',')
                .next()
                .unwrap_or("Canal")
                .trim()
                .to_string();
        } else if !line.starts_with('#') && (line.starts_with("http://") || line.starts_with("https://")) {
            idx += 1;
            let title = if cur_name.is_empty() {
                format!("{} #{}", source_name, idx)
            } else {
                cur_name.clone()
            };
            let grp = primary_group_name(cur_group.as_deref().or(Some(source_name)));
            channels.push(MediaItem {
                id: format!("{}_ch_{}", source_id, idx),
                title,
                original_title: None,
                kind: "live".to_string(),
                source_id: source_id.to_string(),
                source_name: source_name.to_string(),
                poster_url: cur_logo.clone(),
                backdrop_url: None,
                description: None,
                rating: None,
                year: None,
                release_date: None,
                group: Some(grp),
                stream_url: Some(line.to_string()),
                http_headers: hdrs.clone(),
                tmdb_id: None,
                imdb_id: None,
                xtream_series_id: None,
                lamovie_slug: None,
                backend_content_id: None,
                is_backend_item: false,
                is_anime: false,
                is_kids: false,
            });
            cur_name.clear();
            cur_logo = None;
            cur_group = None;
        }
    }
    channels
}

pub async fn load_androidlatino(client: &Client) -> Vec<MediaItem> {
    if let Some(v) = fetch_edge_bootstrap(client).await {
        if let Some(items) = v
            .get("androidlatino")
            .and_then(|arr| serde_json::from_value::<Vec<MediaItem>>(arr.clone()).ok())
        {
            if !items.is_empty() {
                return items;
            }
        }
    }
    let url = crate::env_config::get("ANDROIDLATINO_URL", "");
    if !url.starts_with("http") {
        return vec![];
    }
    load_m3u_channels(client, ANDROIDLATINO_CAT_ID, "AndroidLatino", &url).await
}

fn extract_m3u_attr(line: &str, attr: &str) -> Option<String> {
    let needle = format!("{}=\"", attr);
    let start = line.find(&needle)? + needle.len();
    let rest = &line[start..];
    let end = rest.find('"')?;
    let val = rest[..end].trim();
    if val.is_empty() { None } else { Some(val.to_string()) }
}

async fn fetch_json_array(client: &Client, url: &str) -> Vec<Value> {
    match client.get(url).send().await {
        Ok(r) if r.status().is_success() => r
            .json::<Value>()
            .await
            .ok()
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default(),
        _ => vec![],
    }
}

fn build_cat_map(arr: &[Value]) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for item in arr {
        let id = val_str(item, "category_id");
        let name = val_str(item, "category_name");
        if !id.is_empty() && !name.is_empty() {
            map.insert(id, name);
        }
    }
    map
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct PersonDetail {
    pub id: i64,
    pub name: String,
    pub biography: String,
    pub birthday: Option<String>,
    pub place_of_birth: Option<String>,
    pub profile_url: Option<String>,
    pub credits: Vec<MediaItem>,
}

/// Vesper v1.5: Interactive Cast/Director biography + full filmography.
pub async fn fetch_tmdb_person_detail(client: &Client, person_id: i64) -> Option<PersonDetail> {
    let url = format!(
        "{}/person/{}?api_key={}&language=es-MX&append_to_response=combined_credits",
        TMDB_BASE, person_id, TMDB_API_KEY
    );
    let data: Value = client.get(&url).send().await.ok()?.json().await.ok()?;
    let name = data.get("name")?.as_str()?.to_string();
    let biography = data
        .get("biography")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let birthday = data
        .get("birthday")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let place_of_birth = data
        .get("place_of_birth")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let profile_url = data
        .get("profile_path")
        .and_then(|v| v.as_str())
        .map(|p| format!("{}{}", TMDB_IMG_PROFILE, p));

    let mut raw_credits: Vec<&Value> = Vec::new();
    if let Some(cast) = data.get("combined_credits").and_then(|c| c.get("cast")).and_then(|v| v.as_array()) {
        raw_credits.extend(cast.iter());
    }
    if let Some(crew) = data.get("combined_credits").and_then(|c| c.get("crew")).and_then(|v| v.as_array()) {
        raw_credits.extend(crew.iter().filter(|m| m.get("job").and_then(|v| v.as_str()) == Some("Director")));
    }
    raw_credits.sort_by(|a, b| {
        let ap = a.get("popularity").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let bp = b.get("popularity").and_then(|v| v.as_f64()).unwrap_or(0.0);
        bp.partial_cmp(&ap).unwrap_or(std::cmp::Ordering::Equal)
    });

    let mut seen = HashSet::new();
    let mut credits = Vec::new();
    for raw in raw_credits {
        if let Some(item) = normalize_tmdb_item(raw, &name, "") {
            if item.poster_url.is_some() && seen.insert(item.id.clone()) {
                credits.push(item);
                if credits.len() >= 30 {
                    break;
                }
            }
        }
    }

    Some(PersonDetail {
        id: person_id,
        name,
        biography,
        birthday,
        place_of_birth,
        profile_url,
        credits,
    })
}

/// TMDB recommendations for a title, as TMDB ids in TMDB's own ranking order.
pub async fn fetch_tmdb_recommendation_ids(client: &Client, tmdb_id: i64, kind: &str) -> Vec<i64> {
    let t = if kind == "series" { "tv" } else { "movie" };
    let url = format!(
        "{}/{}/{}/recommendations?api_key={}&language=es-MX&page=1",
        TMDB_BASE, t, tmdb_id, TMDB_API_KEY
    );
    let Ok(resp) = client.get(&url).timeout(Duration::from_secs(8)).send().await else {
        return vec![];
    };
    let Ok(data) = resp.json::<Value>().await else {
        return vec![];
    };
    data.get("results")
        .and_then(|v| v.as_array())
        .map(|rows| rows.iter().filter_map(|r| r.get("id").and_then(|v| v.as_i64())).take(40).collect())
        .unwrap_or_default()
}

/// Vesper v1.5: Official transparent TMDB title logo for Hero.
pub async fn fetch_tmdb_title_logo(client: &Client, tmdb_id: i64, kind: &str) -> Option<String> {
    let t = if kind == "series" { "tv" } else { "movie" };
    let url = format!(
        "{}/{}/{}/images?api_key={}&include_image_language=es,en,null",
        TMDB_BASE, t, tmdb_id, TMDB_API_KEY
    );
    let data: Value = client.get(&url).send().await.ok()?.json().await.ok()?;
    let logos = data.get("logos")?.as_array()?;
    let pick = logos
        .iter()
        .find(|l| l.get("iso_639_1").and_then(|v| v.as_str()) == Some("es"))
        .or_else(|| logos.iter().find(|l| l.get("iso_639_1").and_then(|v| v.as_str()) == Some("en")))
        .or_else(|| logos.first())?;
    let path = pick.get("file_path")?.as_str()?;
    Some(format!("https://image.tmdb.org/t/p/w500{}", path))
}

/// Vesper v1.5: Fetches catalog rows from a Stremio Addon URL (MDBList, Trakt, AIOLists, Cinemeta, etc.).
pub async fn fetch_stremio_addon_rows(client: &Client, manifest_url: &str) -> Vec<CatalogRow> {
    let clean = manifest_url.trim().trim_end_matches('/');
    let m_url = if clean.ends_with("manifest.json") {
        clean.to_string()
    } else {
        format!("{}/manifest.json", clean)
    };
    let base = m_url.trim_end_matches("/manifest.json");
    let Ok(resp) = client.get(&m_url).timeout(Duration::from_secs(10)).send().await else {
        return vec![];
    };
    let Ok(manifest) = resp.json::<Value>().await else {
        return vec![];
    };
    let addon_name = manifest
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("Stremio Addon")
        .to_string();
    let Some(catalogs) = manifest.get("catalogs").and_then(|v| v.as_array()) else {
        return vec![];
    };

    let mut rows = Vec::new();
    for cat in catalogs.iter().take(3) {
        let ctype = cat.get("type").and_then(|v| v.as_str()).unwrap_or("movie");
        if ctype != "movie" && ctype != "series" {
            continue;
        }
        let cid = cat.get("id").and_then(|v| v.as_str()).unwrap_or("");
        if cid.is_empty() {
            continue;
        }
        let cname = cat.get("name").and_then(|v| v.as_str()).unwrap_or(&addon_name);
        let cat_url = format!("{}/catalog/{}/{}.json", base, ctype, urlencoding::encode(cid));
        let Ok(cresp) = client.get(&cat_url).timeout(Duration::from_secs(10)).send().await else {
            continue;
        };
        let Ok(cdata) = cresp.json::<Value>().await else {
            continue;
        };
        let Some(metas) = cdata.get("metas").and_then(|v| v.as_array()) else {
            continue;
        };
        let items: Vec<MediaItem> = metas
            .iter()
            .take(24)
            .filter_map(|m| {
                let id = m.get("id").and_then(|v| v.as_str())?;
                let title = m.get("name").and_then(|v| v.as_str())?.trim().to_string();
                if title.is_empty() {
                    return None;
                }
                let poster = m.get("poster").and_then(|v| v.as_str()).filter(|s| s.starts_with("http")).map(|s| s.to_string());
                let backdrop = m.get("background").and_then(|v| v.as_str()).filter(|s| s.starts_with("http")).map(|s| s.to_string());
                let desc = m.get("description").and_then(|v| v.as_str()).map(|s| s.to_string());
                let rating = m.get("imdbRating").and_then(|v| v.as_str()).map(|s| s.to_string());
                let year = m.get("releaseInfo").and_then(|v| v.as_str()).map(|s| s.chars().take(4).collect());
                let imdb = if id.starts_with("tt") { Some(id.to_string()) } else { None };
                Some(MediaItem {
                    id: format!("stremio_{}_{}", ctype, id),
                    title: title.clone(),
                    original_title: None,
                    kind: ctype.to_string(),
                    source_id: "stremio_addon".to_string(),
                    source_name: addon_name.clone(),
                    poster_url: poster,
                    backdrop_url: backdrop,
                    description: desc,
                    rating,
                    year,
                    release_date: None,
                    group: Some(format!("{} · {}", addon_name, cname)),
                    stream_url: None,
                    http_headers: HashMap::new(),
                    tmdb_id: None,
                    imdb_id: imdb,
                    xtream_series_id: None,
                    lamovie_slug: None,
                    backend_content_id: None,
                    is_backend_item: false,
                    is_anime: detect_anime(&title, cname),
                    is_kids: detect_kids(&title, cname),
                })
            })
            .collect();
        if !items.is_empty() {
            rows.push(CatalogRow {
                title: format!("{} · {}", addon_name, cname),
                items,
            });
        }
    }
    rows
}

fn val_str(v: &Value, key: &str) -> String {
    match v.get(key) {
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

fn extract_year(title: &str) -> Option<String> {
    for part in title.split(|c: char| !c.is_ascii_digit()) {
        if part.len() == 4 {
            if let Ok(y) = part.parse::<i32>() {
                if (1920..=2026).contains(&y) {
                    return Some(part.to_string());
                }
            }
        }
    }
    None
}

fn strip_year_from_title(raw: &str) -> String {
    let mut s = raw.to_string();
    if let Some(idx) = s.find('(') {
        if s[idx..].contains(')') {
            s = s[..idx].to_string();
        }
    }
    s.trim().to_string()
}

trait StrExt {
    fn if_empty<F: FnOnce() -> String>(self, f: F) -> String;
}
impl StrExt for String {
    fn if_empty<F: FnOnce() -> String>(self, f: F) -> String {
        if self.is_empty() { f() } else { self }
    }
}

/// Fetches TMDB Discover movies & series for a given streaming service (Netflix, Disney+, HBO Max, etc.).
pub async fn fetch_tmdb_service_sections(
    client: &Client,
    provider_id: i64,
    service_label: &str,
) -> Vec<CatalogRow> {
    let u_mov = format!(
        "{}/discover/movie?api_key={}&language=es-MX&watch_region=MX&with_watch_providers={}&sort_by=popularity.desc&page=1",
        TMDB_BASE, TMDB_API_KEY, provider_id
    );
    let u_tv = format!(
        "{}/discover/tv?api_key={}&language=es-MX&watch_region=MX&with_watch_providers={}&sort_by=popularity.desc&page=1",
        TMDB_BASE, TMDB_API_KEY, provider_id
    );
    let (r_mov, r_tv) = tokio::join!(client.get(&u_mov).send(), client.get(&u_tv).send());

    let mut rows = Vec::new();
    if let Ok(resp) = r_mov {
        if let Ok(json) = resp.json::<Value>().await {
            if let Some(arr) = json.get("results").and_then(|v| v.as_array()) {
                let items: Vec<MediaItem> = arr
                    .iter()
                    .filter_map(|raw| normalize_tmdb_item(raw, service_label, "movie"))
                    .collect();
                if !items.is_empty() {
                    rows.push(CatalogRow {
                        title: format!("Películas en {}", service_label),
                        items,
                    });
                }
            }
        }
    }
    if let Ok(resp) = r_tv {
        if let Ok(json) = resp.json::<Value>().await {
            if let Some(arr) = json.get("results").and_then(|v| v.as_array()) {
                let items: Vec<MediaItem> = arr
                    .iter()
                    .filter_map(|raw| normalize_tmdb_item(raw, service_label, "series"))
                    .collect();
                if !items.is_empty() {
                    rows.push(CatalogRow {
                        title: format!("Series en {}", service_label),
                        items,
                    });
                }
            }
        }
    }
    rows
}

/// Fetches IPTV-Org public logo index so channels without logos get crisp logos automatically.
/// Cleans a live TV channel title for fuzzy logo matching (strips country prefixes, HD/4K/FHD, backup tags).
pub fn clean_channel_logo_key(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    // Strip leading country/provider tags like "AR:", "CO |", "[LAT]", "(AR)", "ARG -"
    for sep in [": ", " | ", "| ", " - "] {
        if let Some(idx) = s.find(sep) {
            if idx <= 6 {
                s = s[idx + sep.len()..].trim().to_string();
            }
        }
    }
    let norm = norm_search(&s);
    let stop: &[&str] = &[
        "hd", "fhd", "uhd", "sd", "4k", "8k", "1080p", "720p", "hevc", "h265", "h264",
        "backup", "bkp", "raw", "vip", "latino", "lat", "spa", "esp", "ar", "arg", "co",
        "col", "mx", "mex", "cl", "pe", "uy", "ec", "ve", "us", "usa", "es", "tvplus",
        "opcion", "op", "opt", "canal", "ch", "live", "en", "vivo", "plus2", "alt",
    ];
    let tokens: Vec<&str> = norm
        .split_whitespace()
        .filter(|t| !stop.contains(t))
        .collect();
    if tokens.is_empty() {
        norm
    } else {
        tokens.join(" ")
    }
}

pub fn lookup_channel_logo(title: &str, logos: &HashMap<String, String>) -> Option<String> {
    if logos.is_empty() {
        return None;
    }
    let full = norm_search(title);
    if let Some(u) = logos.get(&full) {
        return Some(u.clone());
    }
    let full_compact = full.replace(' ', "");
    if let Some(u) = logos.get(&full_compact) {
        return Some(u.clone());
    }
    let clean = clean_channel_logo_key(title);
    if let Some(u) = logos.get(&clean) {
        return Some(u.clone());
    }
    let compact = clean.replace(' ', "");
    if let Some(u) = logos.get(&compact) {
        return Some(u.clone());
    }
    // Try first 2 words (e.g. "espn 2 argentina" -> "espn 2")
    let words: Vec<&str> = clean.split_whitespace().collect();
    if words.len() >= 2 {
        let two = format!("{} {}", words[0], words[1]);
        if let Some(u) = logos.get(&two) {
            return Some(u.clone());
        }
        let two_c = format!("{}{}", words[0], words[1]);
        if let Some(u) = logos.get(&two_c) {
            return Some(u.clone());
        }
    }
    if let Some(first) = words.first() {
        if first.len() >= 3 {
            if let Some(u) = logos.get(*first) {
                return Some(u.clone());
            }
        }
    }
    None
}

pub async fn fetch_iptv_org_logos(client: &Client) -> HashMap<String, String> {
    let cache_path = dirs::data_local_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("SuperTV-Tauri")
        .join("iptv_logos_v2.json");
    if let Ok(meta) = std::fs::metadata(&cache_path) {
        if let Ok(modified) = meta.modified() {
            if modified.elapsed().unwrap_or(Duration::from_secs(999999)) < Duration::from_secs(7 * 86400) {
                if let Ok(raw) = std::fs::read_to_string(&cache_path) {
                    if let Ok(cached) = serde_json::from_str::<HashMap<String, String>>(&raw) {
                        if !cached.is_empty() {
                            return cached;
                        }
                    }
                }
            }
        }
    }
    let mut map: HashMap<String, String> = HashMap::new();
    let mut by_channel_id: HashMap<String, String> = HashMap::new();

    // Fetch BOTH iptv-org logos.json AND channels.json in parallel for maximum LATAM/global coverage!
    let (logos_resp, channels_resp) = tokio::join!(
        client
            .get("https://iptv-org.github.io/api/logos.json")
            .timeout(Duration::from_secs(14))
            .send(),
        client
            .get("https://iptv-org.github.io/api/channels.json")
            .timeout(Duration::from_secs(14))
            .send(),
    );

    if let Ok(resp) = logos_resp {
        if let Ok(arr) = resp.json::<Vec<Value>>().await {
            for item in arr {
                let ch = item.get("channel").and_then(|v| v.as_str()).unwrap_or("");
                let logo = item.get("url").and_then(|v| v.as_str()).unwrap_or("");
                if !ch.is_empty() && logo.starts_with("http") {
                    by_channel_id
                        .entry(ch.to_string())
                        .or_insert_with(|| logo.to_string());
                    let base = ch.split('.').next().unwrap_or(ch);
                    let key = norm_search(base);
                    if key.len() >= 2 {
                        map.entry(key.clone()).or_insert_with(|| logo.to_string());
                        let compact = key.replace(' ', "");
                        if compact.len() >= 2 {
                            map.entry(compact).or_insert_with(|| logo.to_string());
                        }
                    }
                }
            }
        }
    }

    // Map human display names & alt_names from channels.json -> logo URL
    if let Ok(resp) = channels_resp {
        if let Ok(arr) = resp.json::<Vec<Value>>().await {
            for item in arr {
                let id = item.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let Some(logo) = by_channel_id.get(id) else { continue };
                if let Some(name) = item.get("name").and_then(|v| v.as_str()) {
                    let k = norm_search(name);
                    if k.len() >= 2 {
                        map.entry(k.clone()).or_insert_with(|| logo.clone());
                        let kc = k.replace(' ', "");
                        if kc.len() >= 2 {
                            map.entry(kc).or_insert_with(|| logo.clone());
                        }
                    }
                    let ck = clean_channel_logo_key(name);
                    if ck.len() >= 2 {
                        map.entry(ck.clone()).or_insert_with(|| logo.clone());
                        map.entry(ck.replace(' ', "")).or_insert_with(|| logo.clone());
                    }
                }
                if let Some(alts) = item.get("alt_names").and_then(|v| v.as_array()) {
                    for alt in alts.iter().filter_map(|v| v.as_str()) {
                        let ak = norm_search(alt);
                        if ak.len() >= 2 {
                            map.entry(ak.clone()).or_insert_with(|| logo.clone());
                            map.entry(ak.replace(' ', "")).or_insert_with(|| logo.clone());
                        }
                    }
                }
            }
        }
    }

    if !map.is_empty() {
        let to_save = map.clone();
        let p = cache_path;
        tokio::task::spawn_blocking(move || {
            if let Some(parent) = p.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if let Ok(json) = serde_json::to_string(&to_save) {
                let _ = std::fs::write(p, json);
            }
        });
    }
    map
}

fn parse_edge_episodes(data: Value, series_id: &str) -> Vec<SeriesEpisode> {
    let mut episodes: Vec<_> = data.as_array().into_iter().flatten()
        .filter_map(|value| serde_json::from_value::<SeriesEpisode>(value.clone()).ok())
        .filter(|ep| !ep.id.is_empty() && (ep.stream_url.starts_with("https://") || ep.stream_url.starts_with("http://")))
        .map(|mut ep| {
            ep.id = format!("sl_ep_{}_{}_{}", series_id, ep.season, ep.episode);
            ep
        }).collect();
    episodes.sort_by_key(|ep| (ep.season, ep.episode));
    episodes
}

#[test]
fn edge_episode_contract() {
    let rows = parse_edge_episodes(serde_json::json!([
        {"id": "1", "title": "Piloto", "season": 1, "episode": 1, "stream_url": "https://example.org/test"},
        {"id": "2", "title": "Dos", "season": 1, "episode": 2, "stream_url": ""},
        null
    ]), "13");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, "sl_ep_13_1_1");
}

#[test]
fn xtream_access_is_derived_from_catalog_stream_url() {
    let access = xtream_access_from_stream_url(
        "https://panel.example.com/movie/demoUser/p%40ss/567513.mp4",
    )
    .expect("catalog stream URL should contain Xtream access");
    assert_eq!(access.base, "https://panel.example.com");
    assert_eq!(access.username, "demoUser");
    assert_eq!(access.password, "p@ss");
    assert!(xtream_access_from_stream_url("https://cdn.example.com/movie.mp4").is_none());
    assert!(xtream_access_from_stream_url("https://panel.example.com/movie//pass/1.mp4").is_none());
}

#[test]
fn direct_xtream_series_info_is_parsed_into_playable_episodes() {
    let access = XtreamAccess {
        base: "https://panel.example.com".to_string(),
        username: "u".to_string(),
        password: "p".to_string(),
    };
    let data = serde_json::json!({
        "seasons": [{"season_number": 1}],
        "episodes": {
            "1": [
                {"id": 101, "episode_num": 1, "title": "Piloto", "container_extension": "mkv",
                 "info": {"plot": "Uno", "movie_image": "http://img.example/1.jpg"}},
                {"id": 102, "episode_num": 2, "title": "", "container_extension": ""}
            ],
            "2": [{"id": 201, "episode_num": 1, "title": "Segunda", "container_extension": "mp4"}]
        }
    });
    let eps = parse_xtream_series_info(&data, "3907", &access);
    assert_eq!(eps.len(), 3);
    assert_eq!(eps[0].id, "sl_ep_3907_1_1");
    assert_eq!(eps[0].title, "Piloto");
    assert_eq!(eps[0].stream_url, "https://panel.example.com/series/u/p/101.mkv");
    assert_eq!(eps[0].overview.as_deref(), Some("Uno"));
    assert_eq!(eps[0].still_url.as_deref(), Some("http://img.example/1.jpg"));
    assert_eq!(eps[1].title, "Episodio 2");
    assert_eq!(eps[1].stream_url, "https://panel.example.com/series/u/p/102.mp4");
    assert_eq!((eps[2].season, eps[2].episode), (2, 1));
    assert!(parse_xtream_series_info(&serde_json::json!({"seasons": []}), "2046", &access).is_empty());
}
