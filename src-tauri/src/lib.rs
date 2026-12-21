mod transfer;
mod chromecast;
mod source_health;
mod adblock;
mod hls;
mod db;
mod env_config;
mod epg;
mod fast_stream;
mod gpu_detect;
mod hub;
mod img_cache;
mod magis_backend;
mod media_controls;
mod models;
mod mpv_player;
mod preflight;
mod providers;
mod tv_cast;
mod mobile;
mod updater;

use magis_backend::{MagisBackend, MAGIS_SOURCE_ID};
use models::*;
use mpv_player::MpvController;
use providers::*;
use reqwest::Client;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{Manager, PhysicalPosition, PhysicalSize, State, WebviewWindow, WindowEvent};
use tokio::io::AsyncWriteExt;
use tokio::sync::RwLock;

#[derive(Default)]
struct DownloadTracker {
    active: AtomicBool,
    cancel: AtomicBool,
    downloaded_bytes: AtomicU64,
    total_bytes: AtomicU64,
    status: std::sync::Mutex<String>,
    file_path: std::sync::Mutex<Option<String>>,
}

#[derive(serde::Serialize)]
struct DownloadProgress {
    active: bool,
    downloaded_mb: f64,
    total_mb: f64,
    percent: f64,
    status: String,
    file_path: Option<String>,
}

#[derive(serde::Serialize)]
struct ChannelProbeResult {
    id: String,
    alive: bool,
}

type GridKey = (String, String, String, chrono::NaiveDate);
#[derive(Default)]
struct SectionGrid(std::sync::Mutex<Option<(GridKey, Vec<MediaItem>)>>);

impl SectionGrid {
    fn page(&self, key: GridKey, offset: usize, limit: usize, build: impl FnOnce() -> Vec<MediaItem>)
        -> Result<(Vec<MediaItem>, usize), String> {
        let mut cached = self.0.lock().map_err(|_| "No se pudo consultar el catálogo")?;
        if !cached.as_ref().is_some_and(|(existing, _)| existing == &key) {
            *cached = Some((key, build()));
        }
        let (_, items) = cached.as_ref().expect("grid initialized above");
        let start = offset.min(items.len());
        let end = start.saturating_add(limit.clamp(20, 250)).min(items.len());
        Ok((items[start..end].to_vec(), items.len()))
    }
}

struct CatalogStore {
    grid: SectionGrid,
    vod: Vec<MediaItem>,
    live_by_cat: HashMap<String, Vec<MediaItem>>,
    live_categories: Vec<LiveCategory>,
    custom_m3u: Vec<CustomM3uSource>,
    iptv_logos: HashMap<String, String>,
}

pub struct AppState {
    client: Client,
    mpv: Arc<MpvController>,
    mpv2: Arc<MpvController>,
    /// Extra players for the 4-channel mosaic (slots 3 and 4).
    mpv_extra: [Arc<MpvController>; 2],
    magis: Arc<MagisBackend>,
    download: Arc<DownloadTracker>,
    epg: Arc<epg::EpgStore>,
    smtc: Arc<media_controls::SmtcController>,
    hub: Arc<hub::AppHub>,
    fast_stream: Arc<fast_stream::FastStreamEngine>,
    gpu: gpu_detect::DetectedGpuInfo,
    live_prefetch: Arc<RwLock<HashMap<String, (Instant, StreamServer)>>>,
    pip_active: AtomicBool,
    pip_saved_bounds: std::sync::Mutex<Option<(i32, i32, u32, u32, bool, bool)>>,
    store: Arc<RwLock<CatalogStore>>,
    app: std::sync::OnceLock<tauri::AppHandle>,
}

/// Run a libmpv operation. On Windows, window creation and the DWM positioning
/// calls must run on the UI thread that owns the native popup window; running
/// them on a Tokio blocking thread caused cross-thread SetWindowPos deadlocks.
/// On macOS/Linux keep libmpv off the main thread (Cocoa deadlock fix).
async fn run_mpv_task<F, T>(state: &AppState, f: F) -> Result<T, String>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    #[cfg(windows)]
    {
        let app = state
            .app
            .get()
            .cloned()
            .ok_or_else(|| "Aplicación no inicializada".to_string())?;
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            let _ = tx.send(f());
        })
        .map_err(|e| e.to_string())?;
        rx.await.map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = state;
        tokio::task::spawn_blocking(f)
            .await
            .map_err(|e| e.to_string())
    }
}

fn custom_m3u_path() -> PathBuf {
    let base = dirs::data_local_dir().unwrap_or_else(std::env::temp_dir);
    base.join("SuperTV-Tauri").join("custom_m3u.json")
}

fn load_saved_m3u() -> Vec<CustomM3uSource> {
    let p = custom_m3u_path();
    std::fs::read_to_string(p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_custom_m3u(list: &[CustomM3uSource]) {
    let p = custom_m3u_path();
    if let Some(parent) = p.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(list) {
        let _ = std::fs::write(p, json);
    }
}

fn apply_missing_logos(channels: &mut [MediaItem], logos: &HashMap<String, String>) {
    if logos.is_empty() {
        return;
    }
    for ch in channels.iter_mut() {
        if ch.poster_url.as_deref().unwrap_or("").is_empty() {
            if let Some(url) = lookup_channel_logo(&ch.title, logos) {
                ch.poster_url = Some(url);
            }
        }
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
struct DiskCatalogCache {
    vod: Vec<MediaItem>,
    live_by_cat: HashMap<String, Vec<MediaItem>>,
    live_categories: Vec<LiveCategory>,
}

fn catalog_cache_path() -> PathBuf {
    let base = dirs::data_local_dir().unwrap_or_else(std::env::temp_dir);
    base.join("SuperTV-Tauri").join("catalog_cache_v1.json")
}

#[tauri::command]
async fn check_app_update(state: State<'_, AppState>) -> Result<updater::UpdateCheckResult, String> {
    updater::check_for_updates(&state.client).await
}

#[tauri::command]
async fn install_app_update(
    state: State<'_, AppState>,
    app: tauri::AppHandle,
    download_url: String,
) -> Result<String, String> {
    let msg = updater::download_and_launch_update(&state.client, &download_url).await?;
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(900)).await;
        app.exit(0);
    });
    Ok(msg)
}

fn core_counts_complete(
    starlatino_movies: usize,
    starlatino_series: usize,
    starlatino_live: usize,
    tmdb_items: usize,
    android_live: usize,
) -> bool {
    starlatino_movies >= 1000
        && starlatino_series >= 200
        && starlatino_live >= 100
        && tmdb_items > 0
        && android_live >= 100
}

#[tauri::command]
async fn load_instant_snapshot() -> Result<Option<CatalogSnapshot>, String> {
    let snap = tokio::task::spawn_blocking(|| {
        let raw = db::kv_get("instant_home_snapshot_v2")?;
        serde_json::from_str::<CatalogSnapshot>(&raw).ok()
    })
    .await
    .ok()
    .flatten();
    Ok(snap)
}

#[tauri::command]
async fn load_cached_catalog(state: State<'_, AppState>) -> Result<Option<CatalogSnapshot>, String> {
    let custom_lists = load_saved_m3u();
    // 1) Try ultra-fast SQLite cache first, fallback to legacy JSON if migrating
    let loaded = tokio::task::spawn_blocking(move || {
        if let Some(sql_data) = db::load_catalog_sqlite() {
            return Some(sql_data);
        }
        let path = catalog_cache_path();
        let raw = std::fs::read_to_string(&path).ok()?;
        let c = serde_json::from_str::<DiskCatalogCache>(&raw).ok()?;
        Some((c.vod, c.live_categories, c.live_by_cat))
    })
    .await
    .ok()
    .flatten();

    let Some((vod, live_categories, live_by_cat)) = loaded else {
        return Ok(None);
    };
    if vod.is_empty() && live_categories.is_empty() {
        return Ok(None);
    }

    {
        let mut guard = state.store.write().await;
        guard.grid = SectionGrid::default();
        guard.vod = vod;
        guard.live_by_cat = live_by_cat;
        guard.live_categories = live_categories;
        guard.custom_m3u = custom_lists;
    }

    // Kick off EPG background loading immediately
    let epg_arc = Arc::clone(&state.epg);
    let client_epg = state.client.clone();
    tokio::spawn(async move {
        epg_arc.load_default_guides(&client_epg).await;
    });
    img_cache::prune_cache_if_needed();

    let snap = build_snapshot(&state, "home", "primary", "all", 13).await?;
    Ok(Some(snap))
}

#[tauri::command]
async fn load_all_catalogs(state: State<'_, AppState>) -> Result<CatalogSnapshot, String> {
    let custom_lists = load_saved_m3u();

    // Magis cold-start + full catalog run concurrently with the other
    // providers. Starting the local bridge can take seconds, so waiting for
    // LaMovie/StarLatino before touching Magis would leave it idle.
    let magis_backend = state.magis.clone();
    let magis_client = state.client.clone();
    let magis_task = tokio::spawn(async move {
        let mut vod = Vec::new();
        let mut live_categories = Vec::new();
        if !magis_backend.start(&magis_client).await {
            return (vod, live_categories);
        }

        // Load FULL Magis Live categories first (lets Magis finish its single
        // cold-start auth cleanly!), then load home roots + complete MovieZone
        // catalog in parallel.
        let cats = magis_backend.load_live_categories(&magis_client).await;
        let has_native_magis = cats.iter().any(|c| {
            let raw = c.id.strip_prefix("magis_").unwrap_or(&c.id);
            !raw.starts_with("fb_") && !raw.starts_with("tvplus") && !raw.starts_with("custom_")
        });
        live_categories = if !has_native_magis {
            let _ = magis_backend.reset_identity(&magis_client).await;
            let refreshed = magis_backend.load_live_categories(&magis_client).await;
            if refreshed.is_empty() { cats } else { refreshed }
        } else {
            cats
        };

        let (home_res, catalog_res) = tokio::join!(
            async {
                tokio::join!(
                    magis_backend.load_home(&magis_client, "featured", 1),
                    magis_backend.load_home(&magis_client, "movies", 1),
                    magis_backend.load_home(&magis_client, "movies", 2),
                    magis_backend.load_home(&magis_client, "series", 1),
                    magis_backend.load_home(&magis_client, "series", 2),
                    magis_backend.load_home(&magis_client, "anime", 1),
                    magis_backend.load_home(&magis_client, "kids", 1),
                    magis_backend.load_home(&magis_client, "free", 1),
                )
            },
            async {
                tokio::join!(
                    magis_backend.load_catalog_all(&magis_client, "movies"),
                    magis_backend.load_catalog_all(&magis_client, "tvshows"),
                    magis_backend.load_catalog_all(&magis_client, "animes"),
                    magis_backend.load_catalog_all(&magis_client, "kids"),
                )
            },
        );
        let (m_feat, m_mov1, m_mov2, m_ser1, m_ser2, m_ani, m_kids, m_free) = home_res;
        let (cp_movies, cp_tvshows, cp_animes, cp_kids) = catalog_res;

        for batch in [
            m_feat, m_mov1, m_mov2, m_ser1, m_ser2, m_ani, m_kids, m_free,
            cp_movies, cp_tvshows, cp_animes, cp_kids,
        ] {
            vod.extend(batch);
        }
        (vod, live_categories)
    });

    let (sl_res, tmdb_items, va_items, lm_items, mut al_live, logos_map) = tokio::join!(
        load_starlatino(&state.client),
        load_tmdb_catalog(&state.client),
        load_videoapi_catalog(&state.client),
        load_lamovie_catalog(&state.client),
        load_androidlatino(&state.client),
        fetch_iptv_org_logos(&state.client),
    );
    let (sl_movies, sl_series, mut sl_live) = sl_res;

    let (magis_vod, magis_live_cats) = magis_task.await.unwrap_or_default();

    let fresh_core = core_counts_complete(
        sl_movies.len(),
        sl_series.len(),
        sl_live.len(),
        tmdb_items.len(),
        al_live.len(),
    );

    apply_missing_logos(&mut al_live, &logos_map);
    apply_missing_logos(&mut sl_live, &logos_map);

    let mut vod = Vec::with_capacity(
        magis_vod.len()
            + tmdb_items.len()
            + va_items.len()
            + sl_movies.len()
            + sl_series.len()
            + lm_items.len(),
    );
    let mut seen = HashSet::new();
    for item in magis_vod
        .into_iter()
        .chain(tmdb_items.into_iter())
        .chain(va_items.into_iter())
        .chain(sl_movies.into_iter())
        .chain(sl_series.into_iter())
        .chain(lm_items.into_iter())
    {
        if seen.insert(item.id.clone()) {
            vod.push(item);
        }
    }

    let mut live_by_cat: HashMap<String, Vec<MediaItem>> = HashMap::new();
    let mut live_categories = Vec::new();

    // Exact Flutter order (_withBuiltInLiveCategories): AndroidLatino, StarLatino TV, Custom M3U, then all 44 Magis/XuperTV categories!
    if !al_live.is_empty() {
        live_categories.push(LiveCategory {
            id: ANDROIDLATINO_CAT_ID.to_string(),
            name: "AndroidLatino".to_string(),
            count: al_live.len(),
            is_magis: false,
        });
        live_by_cat.insert(ANDROIDLATINO_CAT_ID.to_string(), al_live);
    }
    if !sl_live.is_empty() {
        live_categories.push(LiveCategory {
            id: STARLATINO_SOURCE_ID.to_string(),
            name: "StarLatino TV".to_string(),
            count: sl_live.len(),
            is_magis: false,
        });
        live_by_cat.insert(STARLATINO_SOURCE_ID.to_string(), sl_live);
    }

    for src in &custom_lists {
        let mut chs = load_m3u_channels(&state.client, &src.id, &src.name, &src.url).await;
        apply_missing_logos(&mut chs, &logos_map);
        if !chs.is_empty() {
            live_categories.push(LiveCategory {
                id: src.id.clone(),
                name: src.name.clone(),
                count: chs.len(),
                is_magis: false,
            });
            live_by_cat.insert(src.id.clone(), chs);
        }
    }

    for cat in magis_live_cats {
        live_categories.push(cat);
    }

    let live_total: usize = live_by_cat.values().map(Vec::len).sum();
    if !fresh_core || !db::catalog_replacement_is_safe(vod.len(), live_total) {
        if let Some((cached_vod, cached_cats, cached_live)) = db::load_catalog_sqlite() {
            let vod_count = cached_vod.len();
            let live_cat_count = cached_cats.len();
            {
                let mut guard = state.store.write().await;
                guard.grid = SectionGrid::default();
                guard.vod = cached_vod;
                guard.live_by_cat = cached_live;
                guard.live_categories = cached_cats;
                guard.custom_m3u = custom_lists;
                guard.iptv_logos = logos_map;
            }
            state.hub.emit(hub::HubEvent::CatalogReady {
                vod_count,
                live_cats: live_cat_count,
            });
            return build_snapshot(&state, "home", "primary", "all", 13).await;
        }
    }

    let vod_save = vod.clone();
    let cats_save = live_categories.clone();
    let live_save = live_by_cat.clone();
    // Wait for the transactional SQLite rewrite: a full Magis+LaMovie sync is
    // large and returning before it commits could leave the previous partial
    // catalog on disk if the app is closed shortly afterwards.
    let _ = tokio::task::spawn_blocking(move || {
        db::save_catalog_sqlite(&vod_save, &cats_save, &live_save)
    })
    .await;

    state.hub.emit(hub::HubEvent::CatalogReady {
        vod_count: vod.len(),
        live_cats: live_categories.len(),
    });

    {
        let mut guard = state.store.write().await;
        guard.grid = SectionGrid::default();
        guard.vod = vod;
        guard.live_by_cat = live_by_cat;
        guard.live_categories = live_categories;
        guard.custom_m3u = custom_lists;
        guard.iptv_logos = logos_map;
    }

    build_snapshot(&state, "home", "primary", "all", 13).await
}

#[tauri::command]
async fn get_catalog_view(
    state: State<'_, AppState>,
    section: String,
    source_filter: String,
    service_filter: String,
    max_rows: usize,
) -> Result<CatalogSnapshot, String> {
    build_snapshot(&state, &section, &source_filter, &service_filter, max_rows).await
}

fn is_playable_item(item: &MediaItem) -> bool {
    item.source_id == STARLATINO_SOURCE_ID
        || item.source_id == MAGIS_SOURCE_ID
        || item.source_id == VIDEOAPI_SOURCE_ID
}

/// Health keys for a title: by TMDB id and by title+year, so a result recorded from
/// one provider's card also applies to the merged card shown on Inicio.
fn health_keys(item: &MediaItem) -> Vec<String> {
    let title_key = match_title_key(&item.title);
    let year = item_year(item);
    let mut keys = Vec::with_capacity(2);
    if item.tmdb_id.is_some() {
        keys.push(source_health::key_for(item.tmdb_id, &item.kind, &title_key, year.as_deref()));
    }
    if !title_key.is_empty() {
        keys.push(source_health::key_for(None, &item.kind, &title_key, year.as_deref()));
    }
    keys
}

/// Verified if any key worked recently; failing only if a key failed and none worked.
fn health_tier(item: &MediaItem) -> source_health::Tier {
    use source_health::Tier;
    let tiers: Vec<Tier> = health_keys(item).iter().map(|k| source_health::tier(k)).collect();
    if tiers.contains(&Tier::Verified) {
        Tier::Verified
    } else if tiers.contains(&Tier::Failing) {
        Tier::Failing
    } else {
        Tier::Unknown
    }
}

fn record_health(item: &MediaItem, ok: bool) {
    for k in health_keys(item) {
        source_health::record(&k, ok);
    }
}

/// Inside a row: titles that played recently first, unchecked next, failing last.
/// Failing titles are dropped when the row still has enough to show.
fn rank_row_by_health(items: Vec<MediaItem>) -> Vec<MediaItem> {
    use source_health::Tier;
    let mut tagged: Vec<(Tier, usize, MediaItem)> =
        items.into_iter().enumerate().map(|(i, it)| (health_tier(&it), i, it)).collect();
    tagged.sort_by_key(|(t, i, _)| (*t, *i));
    let healthy = tagged.iter().filter(|(t, _, _)| *t != Tier::Failing).count();
    tagged
        .into_iter()
        .filter(|(t, _, _)| *t != Tier::Failing || healthy < 8)
        .map(|(_, _, it)| it)
        .collect()
}

#[tauri::command]
fn report_title_health(item: MediaItem, ok: bool) {
    if item.kind == "movie" || item.kind == "series" {
        record_health(&item, ok);
    }
}

/// Checks in the background whether the titles shown on Inicio still have a source
/// that answers, so the next build of Inicio can put working titles first.
/// Cheap checks only: a 1-byte request for direct links, the VideoAPI "exists" API,
/// and one Magis resolve. Titles checked in the last 12 h are skipped.
#[tauri::command]
async fn verify_home_sources(state: State<'_, AppState>) -> Result<usize, String> {
    static RUNNING: AtomicBool = AtomicBool::new(false);
    if RUNNING.swap(true, Ordering::SeqCst) {
        return Ok(0);
    }
    let candidates: Vec<MediaItem> = {
        let guard = state.store.read().await;
        let rows = build_home_curated_rows(&guard.vod, "primary", "all", current_year());
        let mut seen = HashSet::new();
        rows.into_iter()
            .flat_map(|r| r.items.into_iter().take(16))
            .filter(|it| seen.insert(it.id.clone()))
            .filter(|it| {
                health_keys(it)
                    .iter()
                    .all(|k| source_health::last_checked_age(k).is_none_or(|age| age > 12 * 3600))
            })
            .take(90)
            .collect()
    };
    let client = state.client.clone();
    let magis = state.magis.clone();
    let checked = std::sync::atomic::AtomicUsize::new(0);
    let slots = Arc::new(tokio::sync::Semaphore::new(6));
    let mut tasks = Vec::new();
    for item in candidates {
        let client = client.clone();
        let magis = magis.clone();
        let slots = slots.clone();
        tasks.push(tauri::async_runtime::spawn(async move {
            let _slot = slots.acquire_owned().await.ok()?;
            let ok = probe_item_source(&client, &magis, &item).await?;
            record_health(&item, ok);
            Some(())
        }));
    }
    for t in tasks {
        if let Ok(Some(())) = t.await {
            checked.fetch_add(1, Ordering::Relaxed);
        }
    }
    RUNNING.store(false, Ordering::SeqCst);
    Ok(checked.into_inner())
}

/// Some(true) = answers, Some(false) = dead, None = could not tell (left as unknown).
async fn probe_item_source(client: &reqwest::Client, magis: &Arc<MagisBackend>, item: &MediaItem) -> Option<bool> {
    if item.source_id == VIDEOAPI_SOURCE_ID {
        let tid = item.tmdb_id?;
        let vtype = if item.kind == "series" { if item.is_anime { "anime" } else { "tv" } } else { "movie" };
        let url = format!("https://videoapi.la/api/v1/public/exists/{}/{}", vtype, tid);
        let resp = client.get(&url).header("Accept", "application/json").timeout(Duration::from_secs(4)).send().await.ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let json: serde_json::Value = resp.json().await.ok()?;
        return json.get("exists").and_then(|v| v.as_bool());
    }
    if item.source_id == MAGIS_SOURCE_ID && item.kind == "movie" {
        let cid = item.backend_content_id.as_deref()?;
        if !magis.is_ready() {
            return None;
        }
        let res = tokio::time::timeout(Duration::from_secs(8), magis.resolve_vod(client, cid, None, &item.title, None)).await.ok()?;
        return Some(res.is_ok());
    }
    let url = item.stream_url.as_deref().filter(|u| u.starts_with("http"))?;
    let mut req = client.get(url).header("Range", "bytes=0-0").timeout(Duration::from_secs(4));
    for (k, v) in &item.http_headers {
        req = req.header(k.as_str(), v.as_str());
    }
    match req.send().await {
        Ok(r) if r.status().is_success() => Some(true),
        Ok(r) if r.status().as_u16() == 404 || r.status().as_u16() == 410 => Some(false),
        Ok(_) => None,  // 403/5xx can be temporary or need the player's session
        Err(e) if e.is_timeout() => None,
        Err(_) => Some(false),
    }
}

fn source_priority(source_id: &str) -> u8 {
    match source_id {
        MAGIS_SOURCE_ID => 0,
        STARLATINO_SOURCE_ID => 1,
        VIDEOAPI_SOURCE_ID => 2,
        _ => 3,
    }
}

fn catalog_item_visible(item: &MediaItem) -> bool {
    !is_placeholder_title(&item.title)
        && !is_unreleased_date(item.release_date.as_deref(), item.year.as_deref())
}

fn item_year(item: &MediaItem) -> Option<String> {
    if let Some(y) = item
        .year
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "—" && *s != "-")
    {
        return Some(y.chars().take(4).collect());
    }
    if let Some(d) = item.release_date.as_deref() {
        if let Some(y) = d.get(..4).filter(|s| s.chars().all(|c| c.is_ascii_digit())) {
            return Some(y.to_string());
        }
    }
    // StarLatino titles often append the year in parentheses, e.g. "(2026)".
    // Only use plausible release years to avoid treating "2049" as a date.
    let max_year = current_year();
    let chars: Vec<char> = item.title.chars().collect();
    let mut found = None;
    let mut i = 0;
    while i < chars.len() {
        if chars[i].is_ascii_digit() {
            let start = i;
            while i < chars.len() && chars[i].is_ascii_digit() {
                i += 1;
            }
            if i - start == 4 {
                let candidate: String = chars[start..i].iter().collect();
                if let Ok(y) = candidate.parse::<i32>() {
                    let prev_ok = start == 0 || !chars[start - 1].is_alphanumeric();
                    let next_ok = i == chars.len() || !chars[i].is_alphanumeric();
                    if prev_ok && next_ok && (1900..=max_year).contains(&y) {
                        found = Some(candidate);
                    }
                }
            }
            continue;
        }
        i += 1;
    }
    found
}

fn match_title_key(title: &str) -> String {
    let n = norm_search(title);
    let parts: Vec<&str> = n.split_whitespace().collect();
    if parts.len() > 1 {
        if let Some(last) = parts.last() {
            if last.len() == 4 && last.chars().all(|c| c.is_ascii_digit()) {
                if let Ok(y) = last.parse::<i32>() {
                    if (1900..=2100).contains(&y) {
                        return parts[..parts.len() - 1].join(" ");
                    }
                }
            }
        }
    }
    n
}

fn rating_value(item: &MediaItem) -> f64 {
    item.rating
        .as_deref()
        .map(|s| s.trim().replace(',', "."))
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|r| r.is_finite() && *r > 0.0)
        .unwrap_or(0.0)
}

fn merge_missing_metadata(dst: &mut MediaItem, src: &MediaItem) {
    if dst.original_title.is_none() {
        dst.original_title = src.original_title.clone();
    }
    if dst.release_date.is_none() {
        dst.release_date = src.release_date.clone();
    }
    if dst.year.is_none() {
        dst.year = src.year.clone().or_else(|| item_year(src));
    }
    if dst.description.is_none() {
        dst.description = src.description.clone();
    }
    if dst.rating.is_none() {
        dst.rating = src.rating.clone();
    }
    if dst.poster_url.is_none() {
        dst.poster_url = src.poster_url.clone();
    }
    if dst.backdrop_url.is_none() {
        dst.backdrop_url = src.backdrop_url.clone();
    }
    if dst.tmdb_id.is_none() {
        dst.tmdb_id = src.tmdb_id;
    }
}

/// Compare newest-first: release date descending, then year descending,
/// then numeric rating descending, then title.
fn cmp_newest(a: &MediaItem, b: &MediaItem) -> std::cmp::Ordering {
    let da = a.release_date.as_deref().unwrap_or("");
    let db = b.release_date.as_deref().unwrap_or("");
    db.cmp(da)
        .then_with(|| item_year(b).cmp(&item_year(a)))
        .then_with(|| {
            rating_value(b)
                .partial_cmp(&rating_value(a))
                .unwrap_or(std::cmp::Ordering::Equal)
        })
        .then_with(|| a.title.cmp(&b.title))
}

fn cmp_rating(a: &MediaItem, b: &MediaItem) -> std::cmp::Ordering {
    rating_value(b)
        .partial_cmp(&rating_value(a))
        .unwrap_or(std::cmp::Ordering::Equal)
        .then_with(|| cmp_newest(a, b))
}

fn is_curated_duplicate_group(title: &str, year: i32) -> bool {
    let n = norm_search(title);
    let y = year.to_string();
    (n.contains("estreno") && n.contains(&y))
        || n.contains("peliculas mas populares")
        || n.contains("peliculas populares")
        || n.contains("tendencias")
        || n.contains("en tendencia")
        || n.contains("mejor valorad")
}

const CURATED_ROW_ITEMS: usize = 28;

fn build_home_curated_rows(
    all_items: &[MediaItem],
    source_filter: &str,
    service_filter: &str,
    year: i32,
) -> Vec<CatalogRow> {
    build_home_curated_rows_with_limit(
        all_items,
        source_filter,
        service_filter,
        year,
        CURATED_ROW_ITEMS,
    )
}

fn build_home_curated_rows_with_limit(
    all_items: &[MediaItem],
    source_filter: &str,
    service_filter: &str,
    year: i32,
    row_limit: usize,
) -> Vec<CatalogRow> {
    let source_allowed = |item: &MediaItem| -> bool {
        match source_filter {
            "starlatino" => item.source_id == STARLATINO_SOURCE_ID,
            "magis" => item.source_id == MAGIS_SOURCE_ID,
            "videoapi" => item.source_id == VIDEOAPI_SOURCE_ID,
            _ => is_playable_item(item),
        }
    };

    // Remember which titles/TMDB IDs are marked as trending/popular in VideoAPI
    // before deduplicating against StarLatino/Magis direct-play cards.
    let mut va_trend_tmdbs: HashSet<i64> = HashSet::new();
    let mut va_trend_keys: HashSet<String> = HashSet::new();
    for item in all_items
        .iter()
        .filter(|i| i.source_id == VIDEOAPI_SOURCE_ID && catalog_item_visible(i))
    {
        let g = norm_search(item.group.as_deref().unwrap_or(""));
        if g.contains("tendencia") || g.contains("popular") {
            if let Some(tid) = item.tmdb_id {
                va_trend_tmdbs.insert(tid);
            }
            let k = match_title_key(&item.title);
            if !k.is_empty() {
                va_trend_keys.insert(k);
            }
        }
    }

    // Playable movie cards across StarLatino + Magis + VideoAPI, deduplicated
    // with StarLatino > Magis > VideoAPI priority while merging rich metadata.
    let mut pool_by_key: HashMap<(String, String), MediaItem> = HashMap::new();
    for item in all_items.iter().filter(|i| {
        i.kind == "movie"
            && source_allowed(i)
            && catalog_item_visible(i)
            && matches_service(i, service_filter)
    }) {
        let key = (
            match_title_key(&item.title),
            item_year(item).unwrap_or_default(),
        );
        if key.0.is_empty() {
            continue;
        }
        match pool_by_key.get_mut(&key) {
            Some(existing) => {
                let prefer_new =
                    source_priority(&item.source_id) < source_priority(&existing.source_id);
                if prefer_new {
                    let mut chosen = item.clone();
                    merge_missing_metadata(&mut chosen, existing);
                    *existing = chosen;
                } else {
                    merge_missing_metadata(existing, item);
                }
            }
            None => {
                pool_by_key.insert(key, item.clone());
            }
        }
    }
    let pool: Vec<MediaItem> = pool_by_key.into_values().collect();
    if pool.is_empty() {
        return Vec::new();
    }

    let mut title_index: HashMap<String, Vec<usize>> = HashMap::new();
    let mut tmdb_index: HashMap<i64, usize> = HashMap::new();
    for (idx, item) in pool.iter().enumerate() {
        title_index
            .entry(match_title_key(&item.title))
            .or_default()
            .push(idx);
        if let Some(tid) = item.tmdb_id {
            tmdb_index.entry(tid).or_insert(idx);
        }
    }

    let tmdb_movies: Vec<&MediaItem> = all_items
        .iter()
        .filter(|i| {
            i.source_id == TMDB_SOURCE_ID
                && i.kind == "movie"
                && catalog_item_visible(i)
                && matches_service(i, service_filter)
        })
        .collect();

    let find_tmdb_match = |tmdb: &MediaItem| -> Option<usize> {
        if let Some(tid) = tmdb.tmdb_id {
            if let Some(&idx) = tmdb_index.get(&tid) {
                return Some(idx);
            }
        }
        let key = match_title_key(&tmdb.title);
        let idxs = title_index.get(&key)?;
        if let Some(ty) = item_year(tmdb) {
            if let Some(idx) = idxs
                .iter()
                .copied()
                .find(|idx| item_year(&pool[*idx]).as_deref() == Some(ty.as_str()))
            {
                return Some(idx);
            }
        }
        idxs.first().copied()
    };

    let mut rows: Vec<CatalogRow> = Vec::new();

    // 1) Estrenos y Más Nuevas <year>: newest release_date first across Magis + VideoAPI + StarLatino.
    let year_s = year.to_string();
    let prev_year_s = (year - 1).to_string();
    let mut new_idx: Vec<usize> = pool
        .iter()
        .enumerate()
        .filter(|(_, item)| {
            let y = item_year(item);
            y.as_deref() == Some(year_s.as_str()) || y.as_deref() == Some(prev_year_s.as_str())
        })
        .map(|(idx, _)| idx)
        .collect();
    new_idx.sort_by(|&a, &b| {
        let ia = &pool[a];
        let ib = &pool[b];
        let ya_cur = item_year(ia).as_deref() == Some(year_s.as_str());
        let yb_cur = item_year(ib).as_deref() == Some(year_s.as_str());
        yb_cur.cmp(&ya_cur).then_with(|| {
            let da = ia.release_date.as_deref();
            let db = ib.release_date.as_deref();
            match (da, db) {
                (Some(x), Some(y)) => y.cmp(x).then_with(|| cmp_newest(ia, ib)),
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (None, None) => cmp_newest(ia, ib),
            }
        })
    });
    new_idx.truncate(row_limit);
    if !new_idx.is_empty() {
        rows.push(CatalogRow {
            title: format!("Estrenos y Más Nuevas {}", year),
            items: new_idx.into_iter().map(|i| pool[i].clone()).collect(),
        });
    }

    // 2) En Tendencia Hoy: TMDB trending + VideoAPI trending + Magis/StarLatino hot groups.
    let mut trend_idx: Vec<usize> = Vec::new();
    let mut used_trend: HashSet<usize> = HashSet::new();
    for tmdb in tmdb_movies.iter().filter(|i| {
        let g = norm_search(i.group.as_deref().unwrap_or(""));
        g.contains("tendencia")
    }) {
        if let Some(idx) = find_tmdb_match(tmdb) {
            if used_trend.insert(idx) {
                trend_idx.push(idx);
            }
        }
    }
    let hot_rank = |item: &MediaItem| -> Option<u8> {
        let g = norm_search(item.group.as_deref().unwrap_or(""));
        let is_va_hot = item
            .tmdb_id
            .map(|tid| va_trend_tmdbs.contains(&tid))
            .unwrap_or(false)
            || va_trend_keys.contains(&match_title_key(&item.title));
        if g.contains("tendencia") || is_va_hot {
            Some(0)
        } else if g.contains("taquilla") || g.contains("destacad") {
            Some(1)
        } else if g.contains("popular") {
            Some(2)
        } else {
            None
        }
    };
    let mut hot: Vec<(u8, usize)> = pool
        .iter()
        .enumerate()
        .filter_map(|(idx, item)| hot_rank(item).map(|rank| (rank, idx)))
        .collect();
    hot.sort_by(|(ra, a), (rb, b)| ra.cmp(rb).then_with(|| cmp_newest(&pool[*a], &pool[*b])));
    for (_, idx) in hot {
        if trend_idx.len() >= row_limit {
            break;
        }
        if used_trend.insert(idx) {
            trend_idx.push(idx);
        }
    }
    if trend_idx.len() < row_limit {
        let mut fallback: Vec<usize> = (0..pool.len()).collect();
        // Rating first: newest-first filled every row with the current year's releases.
        fallback.sort_by(|&a, &b| cmp_rating(&pool[a], &pool[b]));
        for idx in fallback {
            if trend_idx.len() >= row_limit {
                break;
            }
            if used_trend.insert(idx) {
                trend_idx.push(idx);
            }
        }
    }
    if !trend_idx.is_empty() {
        rows.push(CatalogRow {
            title: "En Tendencia Hoy".to_string(),
            items: trend_idx.iter().map(|&i| pool[i].clone()).collect(),
        });
    }

    // 3) Más Populares: Popular TMDB + VideoAPI views + Magis/StarLatino popular movies.
    let mut pop_idx: Vec<usize> = Vec::new();
    let mut used_pop: HashSet<usize> = HashSet::new();
    for tmdb in tmdb_movies.iter().filter(|i| {
        let g = norm_search(i.group.as_deref().unwrap_or(""));
        g.contains("popular")
    }) {
        if let Some(idx) = find_tmdb_match(tmdb) {
            if used_pop.insert(idx) {
                pop_idx.push(idx);
            }
        }
    }
    let mut pop_pool: Vec<(u8, usize)> = pool
        .iter()
        .enumerate()
        .filter_map(|(idx, item)| {
            let g = norm_search(item.group.as_deref().unwrap_or(""));
            let is_va_hot = item
                .tmdb_id
                .map(|tid| va_trend_tmdbs.contains(&tid))
                .unwrap_or(false)
                || va_trend_keys.contains(&match_title_key(&item.title));
            let r = if g.contains("popular") {
                0
            } else if is_va_hot && !used_trend.contains(&idx) {
                1
            } else if rating_value(item) >= 7.0 && !used_trend.contains(&idx) {
                2
            } else if !used_trend.contains(&idx) {
                3
            } else {
                return None;
            };
            Some((r, idx))
        })
        .collect();
    pop_pool.sort_by(|(ra, a), (rb, b)| ra.cmp(rb).then_with(|| cmp_rating(&pool[*a], &pool[*b])));
    for (_, idx) in pop_pool {
        if pop_idx.len() >= row_limit {
            break;
        }
        if used_pop.insert(idx) {
            pop_idx.push(idx);
        }
    }
    if !pop_idx.is_empty() {
        rows.push(CatalogRow {
            title: "Más Populares".to_string(),
            items: pop_idx.into_iter().map(|i| pool[i].clone()).collect(),
        });
    }

    // 4) Series Nuevas y en Tendencia across Magis + VideoAPI + StarLatino.
    let mut series_by_key: HashMap<(String, String), MediaItem> = HashMap::new();
    for item in all_items.iter().filter(|i| {
        i.kind == "series"
            && source_allowed(i)
            && catalog_item_visible(i)
            && matches_service(i, service_filter)
    }) {
        let key = (
            match_title_key(&item.title),
            item_year(item).unwrap_or_default(),
        );
        if key.0.is_empty() {
            continue;
        }
        match series_by_key.get_mut(&key) {
            Some(existing) => {
                let prefer_new =
                    source_priority(&item.source_id) < source_priority(&existing.source_id);
                if prefer_new {
                    let mut chosen = item.clone();
                    merge_missing_metadata(&mut chosen, existing);
                    *existing = chosen;
                } else {
                    merge_missing_metadata(existing, item);
                }
            }
            None => {
                series_by_key.insert(key, item.clone());
            }
        }
    }
    let mut series_pool: Vec<MediaItem> = series_by_key.into_values().collect();
    series_pool.sort_by(|a, b| {
        let a_hot = a
            .tmdb_id
            .map(|tid| va_trend_tmdbs.contains(&tid))
            .unwrap_or(false)
            || norm_search(a.group.as_deref().unwrap_or("")).contains("tendencia");
        let b_hot = b
            .tmdb_id
            .map(|tid| va_trend_tmdbs.contains(&tid))
            .unwrap_or(false)
            || norm_search(b.group.as_deref().unwrap_or("")).contains("tendencia");
        b_hot.cmp(&a_hot).then_with(|| cmp_newest(a, b))
    });
    series_pool.truncate(row_limit);
    if !series_pool.is_empty() {
        rows.push(CatalogRow {
            title: "Series Nuevas y en Tendencia".to_string(),
            items: series_pool,
        });
    }

    // 5) Mejor Valoradas: TMDB top-rated playable matches first, then highest numeric ratings.
    let mut top_idx: Vec<usize> = Vec::new();
    let mut used_top: HashSet<usize> = HashSet::new();
    for tmdb in tmdb_movies.iter().filter(|i| {
        norm_search(i.group.as_deref().unwrap_or("")).contains("mejor valorad")
    }) {
        if let Some(idx) = find_tmdb_match(tmdb) {
            if used_top.insert(idx) {
                top_idx.push(idx);
            }
        }
    }
    let mut rated: Vec<usize> = pool
        .iter()
        .enumerate()
        .filter(|(_, item)| rating_value(item) > 0.0)
        .map(|(idx, _)| idx)
        .collect();
    rated.sort_by(|&a, &b| cmp_rating(&pool[a], &pool[b]));
    for idx in rated {
        if top_idx.len() >= row_limit {
            break;
        }
        if used_top.insert(idx) {
            top_idx.push(idx);
        }
    }
    if !top_idx.is_empty() {
        rows.push(CatalogRow {
            title: "Mejor Valoradas".to_string(),
            items: top_idx.into_iter().map(|i| pool[i].clone()).collect(),
        });
    }

    prioritize_working_titles(rows, row_limit)
}

/// Puts titles whose source worked recently first in every row, and opens Inicio with
/// "Listas para ver ahora" (any year, best rated) once enough titles are confirmed.
fn prioritize_working_titles(rows: Vec<CatalogRow>, row_limit: usize) -> Vec<CatalogRow> {
    let mut rows: Vec<CatalogRow> = rows
        .into_iter()
        .map(|r| CatalogRow { title: r.title, items: rank_row_by_health(r.items) })
        .filter(|r| !r.items.is_empty())
        .collect();
    let mut seen = HashSet::new();
    let mut ready: Vec<MediaItem> = rows
        .iter()
        .flat_map(|r| r.items.iter())
        .filter(|it| health_tier(it) == source_health::Tier::Verified && seen.insert(it.id.clone()))
        .cloned()
        .collect();
    ready.sort_by(cmp_rating);
    ready.truncate(row_limit);
    if ready.len() >= 6 {
        rows.insert(0, CatalogRow { title: "Listas para ver ahora".to_string(), items: ready });
    }
    rows
}

async fn build_snapshot(
    state: &State<'_, AppState>,
    section: &str,
    source_filter: &str,
    service_filter: &str,
    max_rows: usize,
) -> Result<CatalogSnapshot, String> {
    let guard = state.store.read().await;
    let year = current_year();

    let starlatino_count = guard
        .vod
        .iter()
        .filter(|i| i.source_id == STARLATINO_SOURCE_ID && catalog_item_visible(i))
        .count();
    let tmdb_count = guard
        .vod
        .iter()
        .filter(|i| i.source_id == TMDB_SOURCE_ID && catalog_item_visible(i))
        .count();
    let lamovie_count = guard
        .vod
        .iter()
        .filter(|i| i.source_id == LAMOVIE_SOURCE_ID && catalog_item_visible(i))
        .count();
    let magis_count = guard
        .vod
        .iter()
        .filter(|i| i.source_id == MAGIS_SOURCE_ID && catalog_item_visible(i))
        .count();
    let videoapi_count = guard
        .vod
        .iter()
        .filter(|i| i.source_id == VIDEOAPI_SOURCE_ID && catalog_item_visible(i))
        .count();

    let filtered: Vec<&MediaItem> = guard
        .vod
        .iter()
        .filter(|item| catalog_item_visible(item))
        .filter(|item| match source_filter {
            "starlatino" => item.source_id == STARLATINO_SOURCE_ID,
            "lamovie" => item.source_id == LAMOVIE_SOURCE_ID,
            "tmdb" => item.source_id == TMDB_SOURCE_ID,
            "magis" => item.source_id == MAGIS_SOURCE_ID,
            "videoapi" => item.source_id == VIDEOAPI_SOURCE_ID,
            // Default Inicio only shows real playable cards; metadata-only
            // sources stay available through their explicit source filter.
            _ if section == "home" => is_playable_item(item),
            _ => item.source_id != LAMOVIE_SOURCE_ID,
        })
        .filter(|item| matches_service(item, service_filter))
        .filter(|item| match section {
            "movies" => item.kind == "movie" && !item.is_anime && !item.is_kids,
            "series" => item.kind == "series" && !item.is_anime && !item.is_kids,
            "anime" => item.is_anime,
            "kids" => item.is_kids,
            "novelas" => {
                let g = item.group.as_deref().unwrap_or("").to_lowercase();
                g.contains("novela") || g.contains("telenovela") || g.contains("drama")
            }
            _ => true,
        })
        .collect();

    let total_movies = guard
        .vod
        .iter()
        .filter(|i| i.kind == "movie" && catalog_item_visible(i))
        .count();
    let total_series = guard
        .vod
        .iter()
        .filter(|i| i.kind == "series" && catalog_item_visible(i))
        .count();
    let total_anime = guard
        .vod
        .iter()
        .filter(|i| i.is_anime && catalog_item_visible(i))
        .count();
    let total_kids = guard
        .vod
        .iter()
        .filter(|i| i.is_kids && catalog_item_visible(i))
        .count();
    let total_live: usize = guard.live_by_cat.values().map(|v| v.len()).sum();

    // Featured banner: prefer titles that played recently, never ones failing now.
    let mut hero_pool: Vec<(source_health::Tier, usize, &MediaItem)> = filtered
        .iter()
        .filter(|i| i.backdrop_url.is_some() && i.poster_url.is_some())
        .take(60)
        .enumerate()
        .map(|(n, i)| (health_tier(i), n, *i))
        .filter(|(t, _, _)| *t != source_health::Tier::Failing)
        .collect();
    hero_pool.sort_by_key(|(t, n, _)| (*t, *n));
    let hero: Vec<MediaItem> = hero_pool.into_iter().take(8).map(|(_, _, i)| i.clone()).collect();

    let curated_rows = if section == "home" && source_filter != "tmdb" && source_filter != "lamovie" {
        build_home_curated_rows(&guard.vod, source_filter, service_filter, year)
    } else {
        Vec::new()
    };
    let skip_duplicate_groups = !curated_rows.is_empty();

    let mut groups_order: Vec<String> = Vec::new();
    let mut grouped: HashMap<String, Vec<MediaItem>> = HashMap::new();
    for item in &filtered {
        let g = item
            .group
            .as_deref()
            .unwrap_or("Destacados")
            .trim()
            .to_string();
        if !grouped.contains_key(&g) {
            groups_order.push(g.clone());
        }
        let bucket = grouped.entry(g).or_default();
        if bucket.len() < 28 {
            bucket.push((*item).clone());
        }
    }

    let limit = if max_rows == 0 { 80 } else { max_rows };
    let mut rows: Vec<CatalogRow> = Vec::with_capacity(limit.min(80));
    for row in curated_rows {
        if rows.len() >= limit {
            break;
        }
        rows.push(row);
    }
    // Interleave groups across Magis, StarLatino, and VideoAPI so Inicio and sections stay balanced
    let mut magis_grps: Vec<String> = Vec::new();
    let mut sl_grps: Vec<String> = Vec::new();
    let mut va_grps: Vec<String> = Vec::new();
    let mut other_grps: Vec<String> = Vec::new();
    for title in groups_order {
        if skip_duplicate_groups && is_curated_duplicate_group(&title, year) {
            continue;
        }
        let first_src = grouped
            .get(&title)
            .and_then(|v| v.first())
            .map(|i| i.source_id.as_str())
            .unwrap_or("");
        match first_src {
            MAGIS_SOURCE_ID => magis_grps.push(title),
            STARLATINO_SOURCE_ID => sl_grps.push(title),
            VIDEOAPI_SOURCE_ID => va_grps.push(title),
            _ => other_grps.push(title),
        }
    }
    let mut balanced_order: Vec<String> = Vec::new();
    let max_len = magis_grps
        .len()
        .max(sl_grps.len())
        .max(va_grps.len())
        .max(other_grps.len());
    for idx in 0..max_len {
        if let Some(t) = magis_grps.get(idx) {
            balanced_order.push(t.clone());
        }
        if let Some(t) = sl_grps.get(idx) {
            balanced_order.push(t.clone());
        }
        if let Some(t) = va_grps.get(idx) {
            balanced_order.push(t.clone());
        }
        if let Some(t) = other_grps.get(idx) {
            balanced_order.push(t.clone());
        }
    }

    for title in balanced_order {
        if rows.len() >= limit {
            break;
        }
        let Some(items) = grouped.remove(&title) else {
            continue;
        };
        if items.len() < 2 {
            continue;
        }
        rows.push(CatalogRow { title, items });
    }

    let snap = CatalogSnapshot {
        total_movies,
        total_series,
        total_anime,
        total_kids,
        total_live,
        starlatino_count,
        tmdb_count,
        lamovie_count,
        magis_count,
        videoapi_count,
        magis_ready: state.magis.is_ready(),
        live_categories: guard.live_categories.clone(),
        hero,
        rows,
    };

    if section == "home"
        && source_filter == "primary"
        && service_filter == "all"
        && !snap.rows.is_empty()
    {
        let snap_clone = snap.clone();
        tokio::task::spawn_blocking(move || {
            if let Ok(json) = serde_json::to_string(&snap_clone) {
                let _ = db::kv_set("instant_home_snapshot_v2", &json);
            }
        });
    }

    Ok(snap)
}

#[tauri::command]
async fn get_section_grid_page(
    state: State<'_, AppState>,
    section: String,
    source_filter: String,
    service_filter: String,
    offset: usize,
    limit: usize,
) -> Result<(Vec<MediaItem>, usize), String> {
    let guard = state.store.read().await;
    let key = (section.clone(), source_filter.clone(), service_filter.clone(), chrono::Utc::now().date_naive());
    guard.grid.page(key, offset, limit, || build_grid(&guard.vod, section, source_filter, service_filter))
}

fn build_grid(vod: &[MediaItem], section: String, source_filter: String, service_filter: String) -> Vec<MediaItem> {
    let mut by_key: HashMap<(String, String), MediaItem> = HashMap::new();
    for item in vod
        .iter()
        .filter(|i| catalog_item_visible(i))
        .filter(|item| match source_filter.as_str() {
            "starlatino" => item.source_id == STARLATINO_SOURCE_ID,
            "lamovie" => item.source_id == LAMOVIE_SOURCE_ID,
            "tmdb" => item.source_id == TMDB_SOURCE_ID,
            "magis" => item.source_id == MAGIS_SOURCE_ID,
            "videoapi" => item.source_id == VIDEOAPI_SOURCE_ID,
            _ => item.source_id != LAMOVIE_SOURCE_ID,
        })
        .filter(|item| matches_service(item, &service_filter))
        .filter(|item| match section.as_str() {
            "anime" => item.is_anime,
            "kids" => item.is_kids && !is_non_kids_content(&item.title, item.group.as_deref().unwrap_or("")),
            _ => false,
        })
    {
        let key = (
            canonical_match_key(&item.title),
            item_year(item).unwrap_or_default(),
        );
        if key.0.is_empty() {
            continue;
        }
        match by_key.get_mut(&key) {
            Some(existing) => {
                if source_priority(&item.source_id) < source_priority(&existing.source_id) {
                    let mut chosen = item.clone();
                    merge_missing_metadata(&mut chosen, existing);
                    *existing = chosen;
                } else {
                    merge_missing_metadata(existing, item);
                }
            }
            None => {
                by_key.insert(key, item.clone());
            }
        }
    }

    let mut all: Vec<MediaItem> = by_key.into_values().collect();
    all.sort_by(|a, b| {
        let a_has_poster = a.poster_url.is_some();
        let b_has_poster = b.poster_url.is_some();
        b_has_poster
            .cmp(&a_has_poster)
            .then_with(|| cmp_newest(a, b))
            .then_with(|| a.id.cmp(&b.id))
    });
    all
}

#[tauri::command]
async fn get_row_items_full(
    state: State<'_, AppState>,
    row_title: String,
    section: String,
    source_filter: String,
    service_filter: String,
) -> Result<Vec<MediaItem>, String> {
    let guard = state.store.read().await;
    let year = current_year();
    let target_norm = norm_search(&row_title);

    if section == "home" && source_filter != "tmdb" && source_filter != "lamovie" {
        let curated = build_home_curated_rows_with_limit(
            &guard.vod,
            &source_filter,
            &service_filter,
            year,
            250,
        );
        if let Some(found) = curated
            .into_iter()
            .find(|r| norm_search(&r.title) == target_norm)
        {
            return Ok(found.items);
        }
    }

    let mut seen_keys: HashSet<String> = HashSet::new();
    let mut out: Vec<MediaItem> = Vec::new();
    for item in guard
        .vod
        .iter()
        .filter(|i| catalog_item_visible(i))
        .filter(|item| match source_filter.as_str() {
            "starlatino" => item.source_id == STARLATINO_SOURCE_ID,
            "lamovie" => item.source_id == LAMOVIE_SOURCE_ID,
            "tmdb" => item.source_id == TMDB_SOURCE_ID,
            "magis" => item.source_id == MAGIS_SOURCE_ID,
            "videoapi" => item.source_id == VIDEOAPI_SOURCE_ID,
            _ if section == "home" => is_playable_item(item),
            _ => item.source_id != LAMOVIE_SOURCE_ID,
        })
        .filter(|item| matches_service(item, &service_filter))
        .filter(|item| match section.as_str() {
            "movies" => item.kind == "movie" && !item.is_anime && !item.is_kids,
            "series" => item.kind == "series" && !item.is_anime && !item.is_kids,
            "anime" => item.is_anime,
            "kids" => item.is_kids,
            "novelas" => {
                let g = item.group.as_deref().unwrap_or("").to_lowercase();
                g.contains("novela") || g.contains("telenovela") || g.contains("drama")
            }
            _ => true,
        })
    {
        let g = item.group.as_deref().unwrap_or("Destacados").trim();
        if norm_search(g) == target_norm {
            let dedupe_key = format!(
                "{}|{}",
                match_title_key(&item.title),
                item_year(item).unwrap_or_default()
            );
            if seen_keys.insert(dedupe_key) {
                out.push(item.clone());
                if out.len() >= 250 {
                    break;
                }
            }
        }
    }
    Ok(out)
}

#[tauri::command]
async fn get_service_sections(
    state: State<'_, AppState>,
    provider_id: i64,
    service_label: String,
) -> Result<Vec<CatalogRow>, String> {
    Ok(fetch_tmdb_service_sections(&state.client, provider_id, &service_label).await)
}

#[tauri::command]
async fn get_popular_items(state: State<'_, AppState>) -> Result<Vec<MediaItem>, String> {
    let guard = state.store.read().await;
    let out: Vec<MediaItem> = guard
        .vod
        .iter()
        .filter(|i| {
            i.poster_url.is_some()
                && i.source_id != LAMOVIE_SOURCE_ID
                && catalog_item_visible(i)
        })
        .take(100)
        .cloned()
        .collect();
    Ok(out)
}

#[derive(serde::Serialize)]
struct RecommendationRow {
    seed_id: String,
    seed_title: String,
    items: Vec<MediaItem>,
}

/// Picks catalog titles similar to what the profile watched. TMDB recommendations
/// are only used to rank titles that already exist in the local catalog, so every
/// suggestion can be opened; when TMDB has nothing, falls back to the same group.
fn pick_recommendations(
    vod: &[MediaItem],
    seed: &MediaItem,
    ranked_tmdb: &[i64],
    exclude: &HashSet<String>,
    kids_only: bool,
) -> Vec<MediaItem> {
    let eligible = |c: &&MediaItem| {
        c.id != seed.id
            && c.kind == seed.kind
            && c.poster_url.is_some()
            && !exclude.contains(&c.id)
            && (!kids_only || c.is_kids)
            && catalog_item_visible(c)
    };
    let mut seen_tmdb = HashSet::new();
    let mut out: Vec<MediaItem> = Vec::new();
    for tid in ranked_tmdb {
        if let Some(c) = vod.iter().filter(eligible).find(|c| c.tmdb_id == Some(*tid)) {
            if seen_tmdb.insert(*tid) {
                out.push(c.clone());
            }
        }
        if out.len() >= 20 {
            return out;
        }
    }
    if out.len() < 6 {
        if let Some(group) = seed.group.as_deref().filter(|g| !g.trim().is_empty()) {
            for c in vod.iter().filter(eligible) {
                if out.len() >= 20 {
                    break;
                }
                if c.group.as_deref() == Some(group)
                    && !out.iter().any(|o| o.id == c.id || (o.tmdb_id.is_some() && o.tmdb_id == c.tmdb_id))
                {
                    out.push(c.clone());
                }
            }
        }
    }
    out
}

#[tauri::command]
async fn get_recommendations(
    state: State<'_, AppState>,
    seeds: Vec<MediaItem>,
    exclude_ids: Vec<String>,
    kids_only: bool,
) -> Result<Vec<RecommendationRow>, String> {
    let exclude: HashSet<String> = exclude_ids.into_iter().take(500).collect();
    let mut rows = Vec::new();
    for seed in seeds.into_iter().filter(|s| s.kind == "movie" || s.kind == "series").take(3) {
        let ranked = match seed.tmdb_id {
            Some(t) => providers::fetch_tmdb_recommendation_ids(&state.client, t, &seed.kind).await,
            None => vec![],
        };
        let items = {
            let guard = state.store.read().await;
            pick_recommendations(&guard.vod, &seed, &ranked, &exclude, kids_only)
        };
        if items.len() >= 4 {
            rows.push(RecommendationRow { seed_id: seed.id, seed_title: seed.title, items });
        }
    }
    Ok(rows)
}

// A single missing, extra, replaced or transposed letter. Only used after an FTS miss.
fn near_title(query: &str, title: &str) -> bool {
    let (a,b) = (query.as_bytes(),title.as_bytes());
    if !title.is_ascii() || a.len().abs_diff(b.len()) > 1 {return false;}
    let i = a.iter().zip(b).take_while(|(x,y)| x==y).count();
    if i == a.len().min(b.len()) {return true;}
    if a.len() > b.len() {return a[i+1..]==b[i..];}
    if b.len() > a.len() {return b[i+1..]==a[i..];}
    a[i+1..]==b[i+1..] || (i+1<a.len() && a[i]==b[i+1] && a[i+1]==b[i] && a[i+2..]==b[i+2..])
}

#[test]
fn search_typo_examples() {
    assert!(near_title("ray gnun","ray gunn"));
    assert!(near_title("interstelar","interstellar"));
    assert!(near_title("dunaa","duna"));
    assert!(!near_title("ray gun","ray ban"));
}

#[tauri::command]
async fn search_catalog(state: State<'_, AppState>, query: String) -> Result<Vec<MediaItem>, String> {
    let norm_q = norm_search(&query);
    if norm_q.len() < 2 {
        return Ok(vec![]);
    }
    let tokens: Vec<&str> = norm_q.split(' ').filter(|t| t.len() >= 2).collect();

    let q_for_fts = query.clone();
    let fts_items = tokio::task::spawn_blocking(move || db::search_vod_fts5(&q_for_fts, 220))
        .await.unwrap_or_default();
    let local_items: Vec<MediaItem> = if !fts_items.is_empty() {
        fts_items
            .into_iter()
            .filter(catalog_item_visible)
            .collect()
    } else {
        let guard = state.store.read().await;
        let mut exact = Vec::new();
        let mut partial = Vec::new();
        let mut similar = Vec::new();
        let fuzzy = (5..=64).contains(&norm_q.len()) && norm_q.is_ascii();
        for item in &guard.vod {
            if !catalog_item_visible(item) {
                continue;
            }
            let hay = norm_search(&format!(
                "{} {} {} {}",
                item.title,
                item.original_title.as_deref().unwrap_or(""),
                item.group.as_deref().unwrap_or(""),
                item.source_name
            ));
            if hay.contains(&norm_q) {
                exact.push(item.clone());
                if exact.len() >= 120 {
                    break;
                }
            } else if !tokens.is_empty() && tokens.iter().all(|t| hay.contains(t)) {
                if partial.len() < 120 {
                    partial.push(item.clone());
                }
            }
            if fuzzy && exact.is_empty() && partial.is_empty() && similar.len() < 30
                && near_title(&norm_q, &norm_search(&item.title)) {
                similar.push(item.clone());
            }
        }
        exact.extend(partial);
        if exact.is_empty() { return Ok(similar); }
        exact
    };

    let mut seen = HashSet::new();
    let mut merged = Vec::new();
    for it in local_items {
        if seen.insert(it.id.clone()) {
            merged.push(it);
        }
        if merged.len() >= 200 {
            break;
        }
    }
    merged.sort_by(|a, b| {
        let na = norm_search(&a.title);
        let nb = norm_search(&b.title);
        let ra: u8 = if na == norm_q {
            0
        } else if na.starts_with(&norm_q) {
            1
        } else if na.contains(&norm_q) {
            2
        } else {
            3
        };
        let rb: u8 = if nb == norm_q {
            0
        } else if nb.starts_with(&norm_q) {
            1
        } else if nb.contains(&norm_q) {
            2
        } else {
            3
        };
        ra.cmp(&rb)
            .then_with(|| source_priority(&a.source_id).cmp(&source_priority(&b.source_id)))
    });
    Ok(merged)
}

#[tauri::command]
async fn search_remote_catalog(state: State<'_, AppState>, query: String) -> Result<Vec<MediaItem>, String> {
    if query.trim().chars().count() < 2 {
        return Ok(vec![]);
    }
    let (mut remote, extra) = tokio::join!(
        state.magis.search_vod(&state.client, &query),
        providers::search_videoapi_live(&state.client, &query),
    );
    remote.extend(extra);
    Ok(remote)
}

#[tauri::command]
async fn get_live_channels(
    state: State<'_, AppState>,
    category_id: String,
    group_filter: Option<String>,
    query: Option<String>,
) -> Result<(Vec<MediaItem>, Vec<String>), String> {
    // Lazy-load Magis live category on first click!
    if category_id.starts_with("magis_") {
        let needs_load = {
            let guard = state.store.read().await;
            guard.live_by_cat.get(&category_id).is_none_or(Vec::is_empty)
        };
        if needs_load {
            if !state.magis.is_ready() {
                let _ = state.magis.start(&state.client).await;
            }
            if state.magis.is_ready() {
                let cat_name = {
                    let guard = state.store.read().await;
                    guard
                        .live_categories
                        .iter()
                        .find(|c| c.id == category_id)
                        .map(|c| c.name.clone())
                        .unwrap_or_else(|| "TV en vivo".to_string())
                };
                let mut chs = state
                    .magis
                    .load_live_channels(&state.client, &category_id, &cat_name)
                    .await;
                let mut guard = state.store.write().await;
                let logos = guard.iptv_logos.clone();
                apply_missing_logos(&mut chs, &logos);
                if let Some(c) = guard.live_categories.iter_mut().find(|c| c.id == category_id) {
                    c.count = chs.len();
                }
                guard.live_by_cat.insert(category_id.clone(), chs);
            }
        }
    }

    let guard = state.store.read().await;
    let list = guard
        .live_by_cat
        .get(&category_id)
        .cloned()
        .unwrap_or_default();

    let mut groups_set: HashSet<String> = HashSet::new();
    for ch in &list {
        if let Some(g) = &ch.group {
            let clean = primary_group_name(Some(g));
            if !clean.is_empty() && clean != "-" && clean != "General" {
                groups_set.insert(clean);
            }
        }
    }
    let mut groups: Vec<String> = groups_set.into_iter().collect();
    groups.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()));

    let q_norm = query.as_deref().map(norm_search).unwrap_or_default();
    let filtered: Vec<MediaItem> = list
        .into_iter()
        .filter(|ch| {
            if let Some(ref gf) = group_filter {
                if !gf.is_empty() && primary_group_name(ch.group.as_deref()) != *gf {
                    return false;
                }
            }
            if !q_norm.is_empty() && !norm_search(&ch.title).contains(&q_norm) {
                return false;
            }
            true
        })
        .collect();

    Ok((filtered, groups))
}

const LIVE_PREFETCH_TTL_SECS: u64 = 90;

async fn cache_live_result(
    live_prefetch: &Arc<RwLock<HashMap<String, (Instant, StreamServer)>>>,
    channel_id: &str,
    srv: &StreamServer,
) {
    let mut guard = live_prefetch.write().await;
    if guard.len() > 40 {
        guard.retain(|_, (ts, _)| ts.elapsed() < Duration::from_secs(LIVE_PREFETCH_TTL_SECS));
    }
    guard.insert(channel_id.to_string(), (Instant::now(), srv.clone()));
}

async fn resolve_live_inner(
    client: &Client,
    magis: &Arc<MagisBackend>,
    store: &Arc<RwLock<CatalogStore>>,
    live_prefetch: &Arc<RwLock<HashMap<String, (Instant, StreamServer)>>>,
    fast_stream: &Arc<fast_stream::FastStreamEngine>,
    channel: &MediaItem,
    retry: bool,
    record_telemetry: bool,
) -> Result<StreamServer, String> {
    let started = Instant::now();
    // 0ms Instant Zapping hit from the background pre-resolver cache.
    if !retry {
        let cached = {
            let guard = live_prefetch.read().await;
            guard.get(&channel.id).and_then(|(ts, srv)| {
                if ts.elapsed() < Duration::from_secs(LIVE_PREFETCH_TTL_SECS) {
                    Some(srv.clone())
                } else {
                    None
                }
            })
        };
        if let Some(srv) = cached {
            if record_telemetry {
                fast_stream.record_live_resolve(0, true);
            }
            return Ok(srv);
        }
    }

    let resolved = if channel.is_backend_item && magis.is_ready() {
        if retry {
            magis.abort_media(client).await;
        }
        match magis.resolve_live(client, channel).await {
            Ok(srv) => Ok(srv),
            Err(err) => {
                // If Magis/TvPlus failed (e.g. [sin playlist]), try exact title match in StarLatino/AndroidLatino
                let target = norm_search(&channel.title);
                let mut alt_srv = None;
                if !target.is_empty() {
                    let guard = store.read().await;
                    for (cat_id, list) in &guard.live_by_cat {
                        if cat_id.starts_with("magis_") {
                            continue;
                        }
                        if let Some(alt) = list.iter().find(|c| {
                            c.stream_url.as_deref().is_some_and(|u| u.starts_with("http"))
                                && norm_search(&c.title) == target
                        }) {
                            if let Some(ref alt_url) = alt.stream_url {
                                alt_srv = Some(StreamServer {
                                    id: format!("live_alt_{}", alt.id),
                                    label: format!("{} (respaldo)", alt.source_name),
                                    language: "Latino".to_string(),
                                    stream_url: alt_url.clone(),
                                    http_headers: alt.http_headers.clone(),
                                    verified: true,
                                });
                                break;
                            }
                        }
                    }
                }
                alt_srv.ok_or(err)
            }
        }
    } else {
        let url = channel.stream_url.clone().unwrap_or_default();
        if url.starts_with("http") {
            Ok(StreamServer {
                id: format!("live_{}", channel.id),
                label: channel.source_name.clone(),
                language: "Latino".to_string(),
                stream_url: url,
                http_headers: channel.http_headers.clone(),
                verified: true,
            })
        } else {
            Err("Sin señal disponible para este canal.".to_string())
        }
    };

    let elapsed = started.elapsed().as_millis() as u64;
    match resolved {
        Ok(srv) => {
            if record_telemetry {
                fast_stream.record_live_resolve(elapsed, false);
            }
            cache_live_result(live_prefetch, &channel.id, &srv).await;
            Ok(srv)
        }
        Err(err) => {
            if record_telemetry {
                fast_stream.record_live_resolve(elapsed, false);
            }
            Err(err)
        }
    }
}

#[tauri::command]
async fn resolve_live_channel(
    state: State<'_, AppState>,
    channel: MediaItem,
    is_retry: Option<bool>,
) -> Result<StreamServer, String> {
    resolve_live_inner(
        &state.client,
        &state.magis,
        &state.store,
        &state.live_prefetch,
        &state.fast_stream,
        &channel,
        is_retry.unwrap_or(false),
        true,
    )
    .await
}

/// Zero-Latency Zapping: resolve the first channel inline (so the initial channel
/// is warm) and pre-resolve the next two neighbors in the background.
#[tauri::command]
async fn prefetch_live_channels(
    state: State<'_, AppState>,
    channels: Vec<MediaItem>,
) -> Result<Option<StreamServer>, String> {
    let mut iter = channels.into_iter();
    let first = iter.next();
    let mut first_srv = None;

    if let Some(ch) = first {
        first_srv = resolve_live_inner(
            &state.client,
            &state.magis,
            &state.store,
            &state.live_prefetch,
            &state.fast_stream,
            &ch,
            false,
            true,
        )
        .await
        .ok();
    }

    for ch in iter.take(2) {
        let client = state.client.clone();
        let magis = Arc::clone(&state.magis);
        let store = Arc::clone(&state.store);
        let cache = Arc::clone(&state.live_prefetch);
        let fast = Arc::clone(&state.fast_stream);
        tokio::spawn(async move {
            let _ = resolve_live_inner(&client, &magis, &store, &cache, &fast, &ch, false, false)
                .await;
        });
    }

    Ok(first_srv)
}

#[tauri::command]
async fn get_epg_now_next(
    state: State<'_, AppState>,
    titles: Vec<String>,
) -> Result<HashMap<String, epg::EpgNowNext>, String> {
    if !state.epg.is_loaded() {
        let epg_arc = Arc::clone(&state.epg);
        let client_epg = state.client.clone();
        tokio::spawn(async move {
            epg_arc.load_default_guides(&client_epg).await;
        });
    }
    Ok(state.epg.query_batch(&titles))
}

#[tauri::command]
fn get_detected_gpu(state: State<'_, AppState>) -> gpu_detect::DetectedGpuInfo {
    state.gpu.clone()
}

#[tauri::command]
fn set_now_playing_os(
    state: State<'_, AppState>,
    title: String,
    subtitle: String,
    cover_url: Option<String>,
    playing: bool,
) {
    if title.trim().is_empty() || !playing {
        state.hub.emit(hub::HubEvent::PlaybackStopped);
    } else {
        state.hub.emit(hub::HubEvent::PlaybackStarted {
            title,
            subtitle,
            cover_url,
            source_key: None,
            latency_ms: 400.0,
        });
    }
}

#[tauri::command]
fn toggle_pip_mode(state: State<'_, AppState>, window: WebviewWindow) -> Result<bool, String> {
    #[cfg(not(desktop))]
    {
        let _ = (state, window);
        return Ok(false);
    }
    #[cfg(desktop)]
    {
        let currently_pip = state.pip_active.load(Ordering::SeqCst);
        if !currently_pip {
            let was_max = window.is_maximized().unwrap_or(false);
            let was_full = window.is_fullscreen().unwrap_or(false);
            if let (Ok(pos), Ok(size)) = (window.outer_position(), window.inner_size()) {
                if let Ok(mut saved) = state.pip_saved_bounds.lock() {
                    *saved = Some((pos.x, pos.y, size.width, size.height, was_max, was_full));
                }
            }
            let _ = window.set_fullscreen(false);
            let _ = window.unmaximize();
            let _ = window.set_decorations(false);
            let _ = window.set_resizable(true);
            let _ = window.set_min_size(Some(PhysicalSize::new(240u32, 135u32)));
            let _ = window.set_always_on_top(true);
            let pip_w: u32 = 480;
            let pip_h: u32 = 270;
            let _ = window.set_size(PhysicalSize::new(pip_w, pip_h));
            if let Ok(Some(mon)) = window.current_monitor() {
                let ms = mon.size();
                let mp = mon.position();
                let x = mp.x + (ms.width as i32) - (pip_w as i32) - 24;
                let y = mp.y + (ms.height as i32) - (pip_h as i32) - 64;
                let _ = window.set_position(PhysicalPosition::new(x, y));
            }
            state.pip_active.store(true, Ordering::SeqCst);
            state.mpv.sync_bounds();
            Ok(true)
        } else {
            let _ = window.set_always_on_top(false);
            let _ = window.set_decorations(true);
            let _ = window.set_min_size(Some(tauri::LogicalSize::new(1024.0, 640.0)));
            if let Ok(mut saved) = state.pip_saved_bounds.lock() {
                if let Some((x, y, w, h, was_max, was_full)) = saved.take() {
                    if was_full {
                        let _ = window.set_fullscreen(true);
                    } else if was_max {
                        let _ = window.maximize();
                    } else {
                        let _ = window.set_size(PhysicalSize::new(w, h));
                        let _ = window.set_position(PhysicalPosition::new(x, y));
                    }
                }
            }
            state.pip_active.store(false, Ordering::SeqCst);
            state.mpv.sync_bounds();
            Ok(false)
        }
    }
}

#[tauri::command]
fn pip_start_drag(window: WebviewWindow) -> Result<(), String> {
    #[cfg(desktop)]
    {
        window.start_dragging().map_err(|e| e.to_string())
    }
    #[cfg(not(desktop))]
    {
        let _ = window;
        Ok(())
    }
}

#[tauri::command]
fn pip_start_resize(window: WebviewWindow, dir: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{PostMessageW, WM_SYSCOMMAND};
        let edge: usize = match dir.as_str() {
            "w" => 1,
            "e" => 2,
            "n" => 3,
            "nw" => 4,
            "ne" => 5,
            "s" => 6,
            "sw" => 7,
            _ => 8, // "se"
        };
        if let Ok(hwnd) = window.hwnd() {
            unsafe {
                // SC_SIZE (0xF000) + edge starts native Windows borderless resize cleanly
                PostMessageW(hwnd.0 as _, WM_SYSCOMMAND, 0xF000 + edge, 0);
            }
        }
    }
    #[cfg(not(windows))]
    let _ = (window, dir);
    Ok(())
}

#[tauri::command]
async fn magis_reset_identity(state: State<'_, AppState>) -> Result<Vec<LiveCategory>, String> {
    if !state.magis.is_ready() {
        let ok = state.magis.start(&state.client).await;
        if !ok {
            return Err("Motor Magis local no está activo.".to_string());
        }
    }
    state.magis.reset_identity(&state.client).await?;
    let magis_cats = state.magis.load_live_categories(&state.client).await;
    let mut guard = state.store.write().await;
    // Clear stale Magis channel caches so fresh identity channels load cleanly
    guard.live_by_cat.retain(|k, _| !k.starts_with("magis_"));
    // Keep exact Flutter order: AndroidLatino, StarLatino TV, custom M3U, then all fresh Magis categories!
    let mut merged: Vec<LiveCategory> = guard
        .live_categories
        .iter()
        .filter(|c| !c.is_magis)
        .cloned()
        .collect();
    merged.extend(magis_cats);
    guard.live_categories = merged.clone();
    Ok(merged)
}

#[tauri::command]
async fn add_custom_m3u(
    state: State<'_, AppState>,
    name: String,
    url: String,
) -> Result<LiveCategory, String> {
    let clean_name = name.trim().to_string();
    let clean_url = url.trim().to_string();
    if clean_name.is_empty() || !clean_url.starts_with("http") {
        return Err("Ingresá un nombre y un enlace HTTP/HTTPS válido.".to_string());
    }
    let id = format!(
        "custom_m3u_{}",
        clean_name
            .to_lowercase()
            .replace(|c: char| !c.is_ascii_alphanumeric(), "_")
    );
    let mut channels = load_m3u_channels(&state.client, &id, &clean_name, &clean_url).await;
    if channels.is_empty() {
        return Err("No se encontraron canales válidos en esa lista M3U.".to_string());
    }
    let mut guard = state.store.write().await;
    let logos = guard.iptv_logos.clone();
    apply_missing_logos(&mut channels, &logos);
    let cat = LiveCategory {
        id: id.clone(),
        name: clean_name.clone(),
        count: channels.len(),
        is_magis: false,
    };
    guard.custom_m3u.retain(|s| s.id != id);
    guard.custom_m3u.push(CustomM3uSource {
        id: id.clone(),
        name: clean_name,
        url: clean_url,
    });
    save_custom_m3u(&guard.custom_m3u);
    guard.live_categories.retain(|c| c.id != id);
    guard.live_categories.push(cat.clone());
    guard.live_by_cat.insert(id, channels);
    Ok(cat)
}

#[tauri::command]
async fn get_detail_meta(
    state: State<'_, AppState>,
    title: String,
    kind: String,
    year: Option<String>,
    tmdb_id: Option<i64>,
) -> Result<DetailMeta, String> {
    Ok(fetch_tmdb_detail_meta(&state.client, &title, &kind, year.as_deref(), tmdb_id).await)
}

static SL_LOADING: AtomicBool = AtomicBool::new(false);
static SL_LAST_TRY: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);

/// Loads the StarLatino catalog in the background when it is missing. It used to run
/// inline on every resolve: with StarLatino down, each title waited up to the 45 s HTTP
/// timeout and the UI gave up at 12 s ("La fuente no respondió"). Now a title is
/// resolved with whatever is loaded, and the catalog is retried at most every 10 min.
fn ensure_starlatino_vod_background(state: &AppState) {
    let store = state.store.clone();
    let client = state.client.clone();
    let now = chrono::Utc::now().timestamp();
    if now - SL_LAST_TRY.load(Ordering::Relaxed) < 600 || SL_LOADING.swap(true, Ordering::SeqCst) {
        return;
    }
    SL_LAST_TRY.store(now, Ordering::Relaxed);
    tauri::async_runtime::spawn(async move {
        let has_sl = store.read().await.vod.iter().any(|i| i.source_id == STARLATINO_SOURCE_ID);
        if !has_sl {
            load_starlatino_into(&store, &client).await;
        }
        SL_LOADING.store(false, Ordering::SeqCst);
    });
}

async fn load_starlatino_into(store: &Arc<RwLock<CatalogStore>>, client: &reqwest::Client) {
    let (sl_movies, sl_series, _) =
        if let Some(edge) = providers::try_load_starlatino_from_edge(client).await {
            edge
        } else {
            providers::load_starlatino(client).await
        };
    if !sl_movies.is_empty() || !sl_series.is_empty() {
        let mut guard = store.write().await;
        guard.grid = SectionGrid::default();
        let mut existing: HashSet<String> = guard.vod.iter().map(|i| i.id.clone()).collect();
        for it in sl_movies.into_iter().chain(sl_series.into_iter()) {
            if existing.insert(it.id.clone()) {
                guard.vod.push(it);
            }
        }
    }
}

fn canonical_match_key(title: &str) -> String {
    let mut s = title.trim().to_string();
    // Strip trailing parenthetical/bracketed tags like "(2012)", "[HD]", "(Latino)", "(Sub)"
    loop {
        let trimmed = s.trim_end();
        if trimmed.ends_with(')') {
            if let Some(open) = trimmed.rfind('(') {
                let inside = trimmed[open + 1..trimmed.len() - 1].trim().to_lowercase();
                let is_year = inside.len() == 4 && inside.chars().all(|c| c.is_ascii_digit());
                let is_tag = inside.contains("latino")
                    || inside.contains("castellano")
                    || inside.contains("sub")
                    || inside.contains("esp")
                    || inside.contains("hd")
                    || inside.contains("4k")
                    || inside.contains("1080")
                    || inside.contains("720")
                    || inside.contains("cam")
                    || inside.contains("dual");
                if is_year || is_tag {
                    s = trimmed[..open].trim().to_string();
                    continue;
                }
            }
        }
        if trimmed.ends_with(']') {
            if let Some(open) = trimmed.rfind('[') {
                s = trimmed[..open].trim().to_string();
                continue;
            }
        }
        break;
    }
    match_title_key(&s)
}

#[tauri::command]
async fn get_series_episodes(
    state: State<'_, AppState>,
    xtream_series_id: Option<String>,
    backend_content_id: Option<String>,
    title: String,
    tmdb_id: Option<i64>,
    original_title: Option<String>,
) -> Result<Vec<SeriesEpisode>, String> {
    if let Some(sid) = xtream_series_id.filter(|s| !s.is_empty()) {
        let access = xtream_access_from_catalog(&state.store.read().await.vod);
        let episodes = load_xtream_series_episodes(&state.client, &sid, access).await;
        if !episodes.is_empty() { return Ok(episodes); }
    }
    if let Some(cid) = backend_content_id.filter(|s| !s.is_empty()) {
        if state.magis.is_ready() {
            let eps = state.magis.load_series_episodes(&state.client, &cid).await;
            if !eps.is_empty() {
                return Ok(eps);
            }
        }
    }
    ensure_starlatino_vod_background(&state);
    // Strict cross-match TMDB/VideoAPI series by tmdb_id or exact canonical title key against StarLatino & Magis
    let mut target_keys: Vec<String> = Vec::new();
    let k1 = canonical_match_key(&title);
    if !k1.is_empty() {
        target_keys.push(k1);
    }
    if let Some(ref ot) = original_title {
        let k2 = canonical_match_key(ot);
        if !k2.is_empty() && !target_keys.contains(&k2) {
            target_keys.push(k2);
        }
    }

    let (matched_sid, matched_magis_cid) = {
        let guard = state.store.read().await;
        let matches_item = |i: &MediaItem| -> bool {
            if tmdb_id.is_some() && i.tmdb_id == tmdb_id {
                return true;
            }
            let cand_key = canonical_match_key(&i.title);
            let cand_orig = i
                .original_title
                .as_deref()
                .map(canonical_match_key)
                .unwrap_or_default();
            target_keys.iter().any(|tk| {
                !tk.is_empty() && (cand_key == *tk || (!cand_orig.is_empty() && cand_orig == *tk))
            })
        };
        let sl = guard
            .vod
            .iter()
            .find(|i| i.kind == "series" && !is_adult_category(i.group.as_deref().unwrap_or("")) && i.xtream_series_id.is_some() && matches_item(i))
            .and_then(|i| i.xtream_series_id.clone());
        let mg = if sl.is_none() {
            guard
                .vod
                .iter()
                .find(|i| {
                    i.kind == "series"
                        && i.source_id == MAGIS_SOURCE_ID
                        && i.backend_content_id.is_some()
                        && matches_item(i)
                })
                .and_then(|i| i.backend_content_id.clone())
        } else {
            None
        };
        (sl, mg)
    };
    if let Some(sid) = matched_sid {
        let access = xtream_access_from_catalog(&state.store.read().await.vod);
        let eps = load_xtream_series_episodes(&state.client, &sid, access).await;
        if !eps.is_empty() {
            return Ok(eps);
        }
    }
    if let Some(magis_cid) = matched_magis_cid {
        if state.magis.is_ready() {
            let eps = state.magis.load_series_episodes(&state.client, &magis_cid).await;
            if !eps.is_empty() {
                return Ok(eps);
            }
        }
    }
    if let Some(tid) = tmdb_id {
        let tmdb_eps = fetch_tmdb_series_episodes(&state.client, tid).await;
        if !tmdb_eps.is_empty() {
            return Ok(tmdb_eps);
        }
    }
    Ok(vec![])
}

#[tauri::command]
async fn resolve_episode(
    state: State<'_, AppState>,
    episode: SeriesEpisode,
    series_title: String,
    force_refresh: Option<bool>,
) -> Result<Vec<StreamServer>, String> {
    let ep_key = format!("ep_{}", episode.id);
    if force_refresh.unwrap_or(false) {
        state.fast_stream.invalidate(&ep_key);
    } else if let Some(cached) = state.fast_stream.get_cached(&ep_key) {
        state.fast_stream.record_resolve(0, true, cached.len());
        return Ok(cached);
    }
    if episode.stream_url.starts_with("http") {
        return Ok(vec![StreamServer {
            id: format!("ep_{}", episode.id),
            label: "StarLatino · Directo Latino".to_string(),
            language: "Latino".to_string(),
            stream_url: episode.stream_url,
            http_headers: HashMap::new(),
            verified: true,
        }]);
    }
    if let Some(ref cid) = episode.backend_content_id {
        if state.magis.is_ready() {
            if let Ok(srv) = state
                .magis
                .resolve_vod(
                    &state.client,
                    cid,
                    episode.backend_series_id.as_deref(),
                    &series_title,
                    Some(episode.episode),
                )
                .await
            {
                return Ok(vec![srv]);
            }
        }
    }
    if let Some(srv) = state
        .magis
        .resolve_by_title(&state.client, &series_title, None, true, episode.season, episode.episode)
        .await
    {
        return Ok(vec![srv]);
    }
    Err("No se encontró un stream activo para este episodio.".to_string())
}

fn detect_stream_lang(title: &str, group: Option<&str>) -> (&'static str, u8) {
    let hay = format!("{} {}", title, group.unwrap_or("")).to_lowercase();
    if hay.contains("castellano")
        || hay.contains("españa")
        || hay.contains("espana")
        || hay.contains("[esp]")
        || hay.contains("(esp)")
        || hay.contains(" spain")
    {
        ("Castellano", 2)
    } else if hay.contains("subtitul")
        || hay.contains("vose")
        || hay.contains("[sub]")
        || hay.contains("(sub)")
        || hay.contains("ingles")
        || hay.contains("english")
    {
        ("Subtitulado", 1)
    } else {
        ("Latino", 0)
    }
}

fn is_year_token(token: &str) -> bool {
    token.len() == 4
        && token.chars().all(|c| c.is_ascii_digit())
        && token.parse::<u16>().map(|y| (1900..=2100).contains(&y)).unwrap_or(false)
}

fn is_release_tag_token(token: &str) -> bool {
    matches!(
        token,
        "cam" | "ts" | "hd" | "4k" | "sub" | "subs" | "latino" | "castellano"
            | "subtitulada" | "subtitulado" | "completa" | "pelicula" | "movie"
            | "rip" | "dvdrip" | "hdrip" | "brrip" | "bluray" | "web" | "webrip"
            | "1080p" | "720p" | "480p" | "hdts" | "hdcam"
    )
}

fn normalized_title_base(title: &str) -> String {
    let mut cleaned = title.trim().to_string();
    loop {
        let trimmed = cleaned.trim_end();
        if trimmed.ends_with(')') {
            if let Some(open) = trimmed.rfind('(') {
                let inside = &trimmed[open + 1..trimmed.len() - 1];
                let tokens: Vec<String> = norm_search(inside)
                    .split_whitespace()
                    .map(str::to_string)
                    .collect();
                let is_edition_group = !tokens.is_empty()
                    && tokens
                        .iter()
                        .all(|t| is_year_token(t) || is_release_tag_token(t));
                if is_edition_group {
                    cleaned = trimmed[..open].trim_end().to_string();
                    continue;
                }
            }
        }
        let trimmed = cleaned.trim_end();
        if let Some(last) = trimmed.split_whitespace().last() {
            let last_norm = norm_search(last);
            if is_release_tag_token(&last_norm) {
                if let Some(pos) = trimmed.rfind(char::is_whitespace) {
                    cleaned = trimmed[..pos].trim_end().to_string();
                } else {
                    cleaned.clear();
                }
                continue;
            }
        }
        break;
    }
    norm_search(&cleaned)
}

#[cfg(test)]
fn cross_catalog_title_matches(target_title: &str, candidate_title: &str) -> bool {
    let target = normalized_title_base(target_title);
    !target.is_empty() && target == normalized_title_base(candidate_title)
}

fn years_compatible(item_year: Option<&str>, cand_year: Option<&str>) -> bool {
    match (item_year, cand_year) {
        (Some(a), Some(b)) => {
            let ai = a.parse::<i32>().unwrap_or(0);
            let bi = b.parse::<i32>().unwrap_or(0);
            ai == 0 || bi == 0 || (ai - bi).abs() <= 1
        }
        _ => true,
    }
}

// A catalogue match is not a health check. Never start a stream for the home carousel.
fn matches_catalog_item(item: &MediaItem, base: &str, candidate: &MediaItem) -> bool {
    if item.kind != candidate.kind || candidate.source_id == TMDB_SOURCE_ID {
        return false;
    }
    let same = match (item.tmdb_id, candidate.tmdb_id) {
        (Some(a), Some(b)) if a > 0 && b > 0 => a == b,
        _ => !base.is_empty()
            && years_compatible(item.year.as_deref(), candidate.year.as_deref())
            && base == normalized_title_base(&candidate.title),
    };
    same && !is_adult_category(candidate.group.as_deref().unwrap_or(""))
}

fn listed_movie(item: &MediaItem, vod: &[MediaItem]) -> Option<bool> {
    let base = normalized_title_base(&item.title);
    let mut result = None;
    for candidate in vod {
        if candidate.kind != "movie" || candidate.source_id == TMDB_SOURCE_ID {
            continue;
        }
        result = Some(false);
        if matches_catalog_item(item, &base, candidate) {
            return Some(true);
        }
    }
    result
}

#[tauri::command]
async fn movie_in_lists(state: State<'_, AppState>, item: MediaItem) -> Result<Option<bool>, String> {
    let store = state.store.read().await;
    Ok(listed_movie(&item, &store.vod))
}

#[tauri::command]
async fn resolve_playable(
    state: State<'_, AppState>,
    item: MediaItem,
    force_refresh: Option<bool>,
) -> Result<Vec<StreamServer>, String> {
    let t0 = Instant::now();
    if force_refresh.unwrap_or(false) {
        state.fast_stream.invalidate(&item.id);
    } else if let Some(cached) = state.fast_stream.get_cached(&item.id) {
        state.fast_stream.record_resolve(0, true, cached.len());
        return Ok(cached);
    }
    // (match_tier, lang_prio, StreamServer):
    // match_tier 0 = clicked item's own direct stream / backend_id / tmdb_id exact match
    // match_tier 1 = exact canonical title + matching year (within ±1)
    // match_tier 2 = exact canonical title when one side lacks year metadata
    let mut ranked: Vec<(u8, u8, StreamServer)> = Vec::new();
    if let Some(ref u) = item.stream_url {
        if u.starts_with("http") {
            let (lang, prio) = detect_stream_lang(&item.title, item.group.as_deref());
            ranked.push((
                0,
                prio,
                StreamServer {
                    id: format!("direct_{}", item.id),
                    label: format!("{} · {} HD", item.source_name, lang),
                    language: lang.to_string(),
                    stream_url: u.clone(),
                    http_headers: item.http_headers.clone(),
                    verified: true,
                },
            ));
        }
    }

    if item.is_backend_item && state.magis.is_ready() {
        if let Some(ref cid) = item.backend_content_id {
            if let Ok(srv) = state
                .magis
                .resolve_vod(&state.client, cid, None, &item.title, None)
                .await
            {
                ranked.push((0, 0, srv));
            }
        }
    }

    ensure_starlatino_vod_background(&state);

    // Strict cross-match against StarLatino & Magis by tmdb_id OR exact canonical title key + year guard!
    // Never use loose token substring matching (prevents "Avengers (2012)" from matching "The Avengers (1998)" or sequels).
    let item_yr = item_year(&item).and_then(|y| y.parse::<i32>().ok());
    let mut raw_aliases: Vec<String> = vec![item.title.clone()];
    if let Some(ref ot) = item.original_title {
        if !ot.trim().is_empty() && !raw_aliases.iter().any(|a| a.eq_ignore_ascii_case(ot)) {
            raw_aliases.push(ot.clone());
        }
    }

    let scan_vod_matches = |vod: &[MediaItem],
                            keys: &[String],
                            ranked: &mut Vec<(u8, u8, StreamServer)>,
                            matched_magis_cid: &mut Option<String>| {
        for cand in vod {
            if cand.kind != item.kind || is_adult_category(cand.group.as_deref().unwrap_or("")) {
                continue;
            }
            let tmdb_hit = item.tmdb_id.is_some() && cand.tmdb_id == item.tmdb_id;
            let cand_yr = item_year(cand).and_then(|y| y.parse::<i32>().ok());
            let (year_ok, year_confirmed) = match (item_yr, cand_yr) {
                (Some(ai), Some(bi)) => ((ai - bi).abs() <= 1, (ai - bi).abs() <= 1),
                _ => (true, false),
            };
            if !tmdb_hit && !year_ok {
                continue;
            }
            let c_key = canonical_match_key(&cand.title);
            let c_orig = cand
                .original_title
                .as_deref()
                .map(canonical_match_key)
                .unwrap_or_default();
            let exact_title_hit = keys.iter().any(|tk| {
                !tk.is_empty() && (c_key == *tk || (!c_orig.is_empty() && c_orig == *tk))
            });

            if !tmdb_hit && !exact_title_hit {
                continue;
            }

            let match_tier: u8 = if tmdb_hit {
                0
            } else if year_confirmed {
                1
            } else {
                2
            };

            if cand.source_id == MAGIS_SOURCE_ID && matched_magis_cid.is_none() {
                if let Some(ref cid) = cand.backend_content_id {
                    *matched_magis_cid = Some(cid.clone());
                }
                continue;
            }

            if cand.source_id != STARLATINO_SOURCE_ID {
                continue;
            }
            let Some(ref u) = cand.stream_url else { continue };
            if ranked.iter().any(|(_, _, s)| s.stream_url == *u) {
                continue;
            }
            let (lang, prio) = detect_stream_lang(&cand.title, cand.group.as_deref());
            ranked.push((
                match_tier,
                prio,
                StreamServer {
                    id: format!("sl_match_{}", cand.id),
                    label: format!("StarLatino · {}", lang),
                    language: lang.to_string(),
                    stream_url: u.clone(),
                    http_headers: cand.http_headers.clone(),
                    verified: true,
                },
            ));
            if ranked.len() >= 10 {
                break;
            }
        }
    };

    let mut target_keys: Vec<String> = raw_aliases
        .iter()
        .map(|s| canonical_match_key(s))
        .filter(|s| !s.is_empty())
        .collect();
    let mut matched_magis_cid: Option<String> = None;
    if !target_keys.is_empty() || item.tmdb_id.is_some() {
        let guard = state.store.read().await;
        scan_vod_matches(&guard.vod, &target_keys, &mut ranked, &mut matched_magis_cid);
    }

    // Signal booster: if no direct match yet and we have a tmdb_id, fetch Spanish/original aliases from TMDB
    if ranked.is_empty() && matched_magis_cid.is_none() {
        if let Some(tid) = item.tmdb_id {
            let tmdb_aliases = fetch_tmdb_title_aliases(&state.client, tid, &item.kind).await;
            let mut added_new = false;
            for al in tmdb_aliases {
                if !raw_aliases.iter().any(|a| a.eq_ignore_ascii_case(&al)) {
                    raw_aliases.push(al.clone());
                }
                let k = canonical_match_key(&al);
                if !k.is_empty() && !target_keys.contains(&k) {
                    target_keys.push(k);
                    added_new = true;
                }
            }
            if added_new {
                let guard = state.store.read().await;
                scan_vod_matches(&guard.vod, &target_keys, &mut ranked, &mut matched_magis_cid);
            }
        }
    }

    // Cross-catalog rescue via Magis (always Latino!) if no Latino server found yet.
    // Bounded so one slow provider cannot make the whole lookup miss the UI deadline.
    let item_yr_str = item_year(&item);
    let magis_budget = Duration::from_secs(if ranked.is_empty() { 8 } else { 5 });
    let _ = tokio::time::timeout(magis_budget, async {
    if !ranked.iter().any(|(_, p, _)| *p == 0) && state.magis.is_ready() {
        let mut magis_added = false;
        if let Some(ref cid) = matched_magis_cid {
            if let Ok(srv) = state
                .magis
                .resolve_vod(&state.client, cid, None, &item.title, None)
                .await
            {
                ranked.push((1, 0, srv));
                magis_added = true;
            }
        }
        if !magis_added {
            for alias in raw_aliases.iter().take(2) {
                if let Some(srv) = state
                    .magis
                    .resolve_by_title(
                        &state.client,
                        alias,
                        item_yr_str.as_deref(),
                        item.kind == "series",
                        1,
                        1,
                    )
                    .await
                {
                    ranked.push((1, 0, srv));
                    break;
                }
            }
        }
    }
    })
    .await;

    // Sort: Exact Match Tier FIRST (0 -> 1 -> 2), then Language (Latino -> Sub -> Castellano),
    // then learned SQLite server reliability & speed!
    let scores = tokio::task::spawn_blocking(db::get_server_scores)
        .await
        .unwrap_or_default();
    ranked.sort_by(|(ma, pa, sa), (mb, pb, sb)| {
        ma.cmp(mb)
            .then_with(|| pa.cmp(pb))
            .then_with(|| {
                let ka = sa.label.split('·').next().unwrap_or(&sa.label).trim();
                let kb = sb.label.split('·').next().unwrap_or(&sb.label).trim();
                let score_a = scores.get(ka).copied().unwrap_or(50.0);
                let score_b = scores.get(kb).copied().unwrap_or(50.0);
                score_b.partial_cmp(&score_a).unwrap_or(std::cmp::Ordering::Equal)
            })
    });
    let servers: Vec<StreamServer> = ranked.into_iter().map(|(_, _, s)| s).collect();

    if servers.is_empty() {
        // VideoAPI may still have it (the UI tries it next); only a title with
        // nothing anywhere ends up marked as failing, from the UI's report.
        Err("El catálogo no proporcionó una fuente directa para este título. Prueba otra ficha o un episodio.".to_string())
    } else {
        let elapsed = t0.elapsed().as_millis() as u64;
        state.fast_stream.put_cached(item.id.clone(), servers.clone());
        state.fast_stream.record_resolve(elapsed, false, servers.len());
        Ok(servers)
    }
}

#[tauri::command]
async fn prefetch_vod_servers(state: State<'_, AppState>, item: MediaItem) -> Result<(), String> {
    if state.fast_stream.get_cached(&item.id).is_some() {
        return Ok(());
    }
    let _ = resolve_playable(state, item, None).await;
    Ok(())
}

#[tauri::command]
async fn prefetch_episode_servers(
    state: State<'_, AppState>,
    episode: SeriesEpisode,
    series_title: String,
) -> Result<(), String> {
    let key = format!("ep_{}", episode.id);
    if state.fast_stream.get_cached(&key).is_some() {
        return Ok(());
    }
    if let Ok(srvs) = resolve_episode(state.clone(), episode, series_title, None).await {
        state.fast_stream.put_cached(key, srvs);
    }
    Ok(())
}

#[tauri::command]
async fn mpv_set_buffer_profile(state: State<'_, AppState>, profile: String) -> Result<(), String> {
    let mpv = state.mpv.clone();
    let mpv2 = state.mpv2.clone();
    let extra = state.mpv_extra.clone();
    let fs = state.fast_stream.clone();
    run_mpv_task(state.inner(), move || {
        mpv.set_buffer_profile(&profile);
        mpv2.set_buffer_profile(&profile);
        extra.iter().for_each(|m| m.set_buffer_profile(&profile));
        fs.set_buffer_profile(&profile);
    })
    .await
}

#[tauri::command]
async fn mpv_open(
    window: WebviewWindow,
    state: State<'_, AppState>,
    url: String,
    user_agent: Option<String>,
    referer: Option<String>,
    http_headers: Option<HashMap<String, String>>,
    is_live: bool,
    muted: bool,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    start_sec: Option<f64>,
    fill_window: Option<bool>,
) -> Result<u64, String> {
    #[cfg(windows)]
    let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as isize;
    #[cfg(not(windows))]
    let hwnd: isize = 0;
    let res_dir = window.app_handle().path().resource_dir().ok();
    let mpv = state.mpv.clone();
    run_mpv_task(state.inner(), move || {
        mpv.ensure_init(hwnd, res_dir)?;
        mpv.set_rect(x, y, w, h, true, fill_window.unwrap_or(false));
        mpv.open_with_headers(
            &url,
            user_agent.as_deref(),
            referer.as_deref(),
            http_headers.as_ref(),
            is_live,
            muted,
            start_sec,
        )?;
        Ok(mpv.playback_serial())
    })
    .await?
}

#[tauri::command]
async fn mpv_set_rect(state: State<'_, AppState>, x: i32, y: i32, w: i32, h: i32, visible: bool, fill_window: Option<bool>) -> Result<(), String> {
    let mpv = state.mpv.clone();
    run_mpv_task(state.inner(), move || mpv.set_rect(x, y, w, h, visible, fill_window.unwrap_or(false))).await
}

#[tauri::command]
async fn mpv_stop(state: State<'_, AppState>) -> Result<(), String> {
    let mpv = state.mpv.clone();
    run_mpv_task(state.inner(), move || mpv.stop()).await
}

#[tauri::command]
async fn mpv_toggle_pause(state: State<'_, AppState>) -> Result<(), String> {
    let mpv = state.mpv.clone();
    run_mpv_task(state.inner(), move || mpv.toggle_pause()).await
}

#[tauri::command]
async fn mpv_set_mute(state: State<'_, AppState>, muted: bool) -> Result<(), String> {
    let mpv = state.mpv.clone();
    run_mpv_task(state.inner(), move || mpv.set_mute(muted)).await
}

#[tauri::command]
async fn mpv_seek(state: State<'_, AppState>, seconds: f64, relative: bool) -> Result<(), String> {
    let mpv = state.mpv.clone();
    run_mpv_task(state.inner(), move || mpv.seek(seconds, relative)).await
}

#[tauri::command]
async fn mpv_set_volume(state: State<'_, AppState>, volume: f64) -> Result<(), String> {
    let mpv = state.mpv.clone();
    run_mpv_task(state.inner(), move || mpv.set_volume(volume)).await
}

#[tauri::command]
async fn mpv_set_speed(state: State<'_, AppState>, rate: f64) -> Result<(), String> {
    let mpv = state.mpv.clone();
    run_mpv_task(state.inner(), move || mpv.set_speed(rate)).await
}

#[tauri::command]
async fn mpv_set_fit_mode(state: State<'_, AppState>, mode: i32) -> Result<(), String> {
    let mpv = state.mpv.clone();
    run_mpv_task(state.inner(), move || mpv.set_fit_mode(mode)).await
}

#[tauri::command]
async fn mpv_set_audio_delay(state: State<'_, AppState>, sec: f64) -> Result<(), String> {
    let mpv = state.mpv.clone();
    run_mpv_task(state.inner(), move || mpv.set_audio_delay(sec)).await
}

#[tauri::command]
async fn mpv_set_audio_preset(state: State<'_, AppState>, preset: String) -> Result<String, String> {
    let mpv = state.mpv.clone();
    run_mpv_task(state.inner(), move || mpv.set_audio_preset(&preset)).await?
}

#[tauri::command]
async fn mpv_set_sub_delay(state: State<'_, AppState>, sec: f64) -> Result<(), String> {
    let mpv = state.mpv.clone();
    run_mpv_task(state.inner(), move || mpv.set_sub_delay(sec)).await
}

#[tauri::command]
async fn mpv_add_sub_url(state: State<'_, AppState>, url: String) -> Result<(), String> {
    let mpv = state.mpv.clone();
    run_mpv_task(state.inner(), move || mpv.add_sub_url(&url)).await
}

#[tauri::command]
async fn mpv_set_audio(state: State<'_, AppState>, id: i64) -> Result<(), String> {
    let mpv = state.mpv.clone();
    run_mpv_task(state.inner(), move || mpv.set_audio_track(id)).await
}

#[tauri::command]
async fn check_videoapi_exists(
    state: State<'_, AppState>,
    vtype: String,
    tmdb_id: i64,
    season: Option<i32>,
    episode: Option<i32>,
) -> Result<bool, String> {
    let url = match (season, episode) {
        (Some(s), Some(e)) if vtype == "tv" || vtype == "anime" || vtype == "novel" => format!(
            "https://videoapi.la/api/v1/public/exists/{}/{}/{}/{}",
            vtype, tmdb_id, s, e
        ),
        _ => format!(
            "https://videoapi.la/api/v1/public/exists/{}/{}",
            vtype, tmdb_id
        ),
    };
    let Ok(resp) = state
        .client
        .get(&url)
        .header("Accept", "application/json")
        .timeout(Duration::from_secs(4))
        .send()
        .await
    else {
        return Err("No se pudo consultar VideoAPI".into());
    };
    if !resp.status().is_success() {
        return Err("No se pudo consultar VideoAPI".into());
    }
    let Ok(json) = resp.json::<serde_json::Value>().await else {
        return Err("No se pudo consultar VideoAPI".into());
    };
    json.get("exists").and_then(|v| v.as_bool()).ok_or_else(|| "Respuesta de VideoAPI no válida".into())
}

#[tauri::command]
async fn resolve_magis_quality(
    state: State<'_, AppState>,
    item: MediaItem,
    quality: String,
) -> Result<StreamServer, String> {
    if !state.magis.is_ready() {
        return Err("Motor Magis no conectado".to_string());
    }
    let cid = if let Some(ref c) = item.backend_content_id {
        c.clone()
    } else {
        let target = norm_search(&item.title);
        let guard = state.store.read().await;
        guard
            .vod
            .iter()
            .find(|cand| {
                cand.source_id == MAGIS_SOURCE_ID
                    && cand.kind == item.kind
                    && cand.backend_content_id.is_some()
                    && ((item.tmdb_id.is_some() && cand.tmdb_id == item.tmdb_id)
                        || norm_search(&cand.title) == target)
            })
            .and_then(|c| c.backend_content_id.clone())
            .ok_or_else(|| "Este título no ofrece cambio de resolución en Magis".to_string())?
    };
    state
        .magis
        .resolve_vod_with_quality(&state.client, &cid, None, &item.title, None, &quality)
        .await
}

#[tauri::command]
async fn mpv_set_video_track(state: State<'_, AppState>, id: i64) -> Result<(), String> {
    let mpv = state.mpv.clone();
    run_mpv_task(state.inner(), move || mpv.set_video_track(id)).await
}

#[tauri::command]
async fn mpv_set_sub_scale(state: State<'_, AppState>, scale: f64) -> Result<(), String> {
    let mpv = state.mpv.clone();
    run_mpv_task(state.inner(), move || mpv.set_sub_scale(scale)).await
}

#[tauri::command]
async fn tv_cast_start_session(
    state: State<'_, AppState>,
    title: String,
    stream_url: String,
    http_headers: HashMap<String, String>,
    is_live: bool,
    position_sec: f64,
) -> Result<tv_cast::CastSessionInfo, String> {
    tv_cast::start_session(
        &state.client,
        title,
        stream_url,
        http_headers,
        is_live,
        position_sec,
    )
    .await
}

#[tauri::command]
fn tv_cast_stop_session() {
    tv_cast::stop_session();
}

#[tauri::command]
fn tv_cast_sync_state(paused: Option<bool>, seek_sec: Option<f64>) {
    tv_cast::sync_state(paused, seek_sec);
}

#[tauri::command]
async fn tv_cast_scan_dlna(state: State<'_, AppState>) -> Result<Vec<tv_cast::DlnaDevice>, String> {
    Ok(tv_cast::scan_dlna_devices(&state.client).await)
}

#[tauri::command]
async fn tv_cast_send_dlna(
    state: State<'_, AppState>,
    control_url: String,
    stream_lan_url: String,
    title: String,
) -> Result<String, String> {
    tv_cast::cast_to_dlna(&state.client, &control_url, &stream_lan_url, &title).await
}

#[tauri::command]
fn tv_cast_open_wireless(mode: String) -> Result<String, String> {
    tv_cast::open_windows_wireless_cast(&mode)
}

#[tauri::command]
async fn chromecast_scan() -> Vec<chromecast::CastDevice> {
    chromecast::discover(Duration::from_secs(3)).await
}

/// `lan_url` is the session-scoped URL from `tv_cast_start_session`; `source_url`
/// only decides the content type and is never sent to the receiver.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn chromecast_cast(
    ip: String,
    port: u16,
    lan_url: String,
    source_url: String,
    title: String,
    is_live: bool,
    start_sec: f64,
) -> Result<String, String> {
    if !lan_url.contains("/stream?session=") {
        return Err("Primero hay que iniciar la sesión de transmisión".into());
    }
    let content_type = chromecast::content_type_for(&source_url);
    chromecast::cast_media(&ip, port, &lan_url, content_type, &title, is_live, start_sec).await
}

#[tauri::command]
async fn chromecast_control(action: String, seek_sec: Option<f64>) -> Result<(), String> {
    chromecast::control(&action, seek_sec).await
}

fn recording_path(title: &str) -> Result<PathBuf, String> {
    let base = dirs::video_dir()
        .or_else(dirs::download_dir)
        .unwrap_or_else(std::env::temp_dir)
        .join("SuperTV")
        .join("Grabaciones");
    std::fs::create_dir_all(&base).map_err(|e| format!("No se pudo crear la carpeta de grabaciones: {e}"))?;
    let safe: String = title
        .chars()
        .map(|c| if c.is_alphanumeric() || c == ' ' || c == '-' { c } else { '_' })
        .collect::<String>()
        .trim()
        .chars()
        .take(60)
        .collect();
    let stamp = chrono::Local::now().format("%Y-%m-%d_%H-%M-%S");
    let name = if safe.is_empty() { "canal".to_string() } else { safe };
    Ok(base.join(format!("{name}_{stamp}.ts")))
}

/// Starts recording the main player stream when `title` is given; stops it otherwise.
#[tauri::command]
async fn mpv_record(state: State<'_, AppState>, title: Option<String>) -> Result<Option<String>, String> {
    let mpv = state.mpv.clone();
    match title {
        Some(t) => {
            let path = recording_path(&t)?.to_string_lossy().to_string();
            let target = path.clone();
            run_mpv_task(state.inner(), move || mpv.set_stream_record(Some(&target))).await??;
            Ok(Some(path))
        }
        None => {
            run_mpv_task(state.inner(), move || mpv.set_stream_record(None)).await??;
            Ok(None)
        }
    }
}

#[tauri::command]
async fn mpv_timeshift(state: State<'_, AppState>, action: String) -> Result<f64, String> {
    let mpv = state.mpv.clone();
    run_mpv_task(state.inner(), move || mpv.live_timeshift(&action)).await?
}

#[derive(serde::Serialize)]
struct ServerProbe {
    url: String,
    ok: bool,
    ms: Option<u64>,
}

/// Probes up to eight VOD servers in parallel (first byte only) so the fastest
/// responsive one can be tried first. Local proxy URLs are reported as unknown.
#[tauri::command]
async fn probe_vod_servers(state: State<'_, AppState>, servers: Vec<StreamServer>) -> Result<Vec<ServerProbe>, String> {
    let mut handles = Vec::new();
    for srv in servers.into_iter().take(8) {
        let client = state.client.clone();
        handles.push(tokio::spawn(async move {
            let url = srv.stream_url;
            if url.contains("127.0.0.1") || url.contains("localhost") || !url.starts_with("http") {
                return ServerProbe { url, ok: true, ms: None };
            }
            let started = Instant::now();
            let mut req = client.get(&url).header("Range", "bytes=0-0").timeout(Duration::from_millis(2500));
            for (k, v) in &srv.http_headers {
                req = req.header(k.as_str(), v.as_str());
            }
            match req.send().await {
                Ok(r) if r.status().is_success() || r.status().as_u16() == 206 => {
                    ServerProbe { url, ok: true, ms: Some(started.elapsed().as_millis() as u64) }
                }
                _ => ServerProbe { url, ok: false, ms: None },
            }
        }));
    }
    let mut out = Vec::with_capacity(handles.len());
    for h in handles {
        if let Ok(p) = h.await {
            out.push(p);
        }
    }
    Ok(out)
}

#[derive(serde::Serialize)]
struct OnlineSubtitle {
    file_id: i64,
    language: String,
    release: String,
    downloads: i64,
    hearing_impaired: bool,
}

const OPENSUBTITLES_API: &str = "https://api.opensubtitles.com/api/v1";
const OPENSUBTITLES_UA: &str = "SuperTV v3.1";

fn opensubtitles_key(api_key: &str) -> Result<String, String> {
    let key = api_key.trim();
    if key.len() < 8 || !key.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err("Configura una clave de API de OpenSubtitles válida en Ajustes".into());
    }
    Ok(key.to_string())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn search_online_subtitles(
    state: State<'_, AppState>,
    api_key: String,
    query: Option<String>,
    imdb_id: Option<String>,
    tmdb_id: Option<i64>,
    season: Option<i32>,
    episode: Option<i32>,
    languages: String,
) -> Result<Vec<OnlineSubtitle>, String> {
    let key = opensubtitles_key(&api_key)?;
    let langs: String = languages
        .split(',')
        .map(|l| l.trim().to_ascii_lowercase())
        .filter(|l| !l.is_empty() && l.len() <= 5 && l.chars().all(|c| c.is_ascii_alphabetic() || c == '-'))
        .collect::<Vec<_>>()
        .join(",");
    let is_episode = season.is_some() && episode.is_some();
    let mut params: Vec<(String, String)> = vec![("languages".into(), if langs.is_empty() { "es".into() } else { langs })];
    let imdb = imdb_id.map(|i| i.trim_start_matches("tt").to_string()).filter(|i| i.chars().all(|c| c.is_ascii_digit()) && !i.is_empty());
    match (imdb, tmdb_id) {
        (Some(i), _) => params.push((if is_episode { "parent_imdb_id" } else { "imdb_id" }.into(), i)),
        (None, Some(t)) => params.push((if is_episode { "parent_tmdb_id" } else { "tmdb_id" }.into(), t.to_string())),
        (None, None) => {
            let q = query.unwrap_or_default();
            if q.trim().len() < 2 {
                return Err("Falta el título para buscar subtítulos".into());
            }
            params.push(("query".into(), q.trim().to_string()));
        }
    }
    if let (Some(s), Some(e)) = (season, episode) {
        params.push(("season_number".into(), s.to_string()));
        params.push(("episode_number".into(), e.to_string()));
    }
    params.sort();
    let resp = state
        .client
        .get(format!("{OPENSUBTITLES_API}/subtitles"))
        .query(&params)
        .header("Api-Key", key)
        .header("User-Agent", OPENSUBTITLES_UA)
        .header("Accept", "application/json")
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|_| "No se pudo conectar con OpenSubtitles".to_string())?;
    match resp.status().as_u16() {
        200 => {}
        401 | 403 => return Err("OpenSubtitles rechazó la clave de API".into()),
        429 => return Err("OpenSubtitles: demasiadas búsquedas, espera un momento".into()),
        s => return Err(format!("OpenSubtitles respondió HTTP {s}")),
    }
    let json: serde_json::Value = resp.json().await.map_err(|_| "Respuesta de OpenSubtitles no válida".to_string())?;
    let mut out: Vec<OnlineSubtitle> = json["data"]
        .as_array()
        .map(|rows| {
            rows.iter()
                .filter_map(|row| {
                    let a = &row["attributes"];
                    let file_id = a["files"].get(0)?["file_id"].as_i64()?;
                    Some(OnlineSubtitle {
                        file_id,
                        language: a["language"].as_str().unwrap_or("").to_string(),
                        release: a["release"].as_str().unwrap_or("").chars().take(120).collect(),
                        downloads: a["download_count"].as_i64().unwrap_or(0),
                        hearing_impaired: a["hearing_impaired"].as_bool().unwrap_or(false),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    out.sort_by(|a, b| b.downloads.cmp(&a.downloads));
    out.truncate(30);
    Ok(out)
}

/// Downloads one subtitle file to a temp folder and loads it into the main player.
#[tauri::command]
async fn load_online_subtitle(state: State<'_, AppState>, api_key: String, file_id: i64) -> Result<String, String> {
    let key = opensubtitles_key(&api_key)?;
    let resp = state
        .client
        .post(format!("{OPENSUBTITLES_API}/download"))
        .header("Api-Key", key)
        .header("User-Agent", OPENSUBTITLES_UA)
        .header("Accept", "application/json")
        .json(&serde_json::json!({ "file_id": file_id }))
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|_| "No se pudo conectar con OpenSubtitles".to_string())?;
    match resp.status().as_u16() {
        200 => {}
        401 | 403 => return Err("OpenSubtitles rechazó la clave de API".into()),
        406 | 429 => return Err("Se agotó la cuota diaria de descargas de OpenSubtitles".into()),
        s => return Err(format!("OpenSubtitles respondió HTTP {s}")),
    }
    let json: serde_json::Value = resp.json().await.map_err(|_| "Respuesta de OpenSubtitles no válida".to_string())?;
    let link = json["link"].as_str().ok_or_else(|| "OpenSubtitles no devolvió el archivo".to_string())?;
    if !link.starts_with("https://") {
        return Err("Enlace de subtítulo no válido".into());
    }
    let bytes = state
        .client
        .get(link)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|_| "No se pudo descargar el subtítulo".to_string())?
        .bytes()
        .await
        .map_err(|_| "No se pudo descargar el subtítulo".to_string())?;
    if bytes.is_empty() || bytes.len() > 5 * 1024 * 1024 {
        return Err("El subtítulo descargado no es válido".into());
    }
    let ext = json["file_name"]
        .as_str()
        .and_then(|n| n.rsplit('.').next())
        .filter(|e| ["srt", "ass", "ssa", "vtt", "sub"].contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or("srt")
        .to_ascii_lowercase();
    let dir = std::env::temp_dir().join("SuperTV-subs");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!("{file_id}.{ext}"));
    tokio::fs::write(&path, &bytes).await.map_err(|e| e.to_string())?;
    let target = path.to_string_lossy().to_string();
    let mpv = state.mpv.clone();
    run_mpv_task(state.inner(), move || mpv.add_sub_url(&target)).await?;
    Ok(json["file_name"].as_str().unwrap_or("Subtítulo").chars().take(80).collect())
}

#[tauri::command]
async fn mpv_set_sub(state: State<'_, AppState>, id: i64) -> Result<(), String> {
    let mpv = state.mpv.clone();
    run_mpv_task(state.inner(), move || mpv.set_sub_track(id)).await
}

#[tauri::command]
async fn mpv_set_gpu(state: State<'_, AppState>, mode: String) -> Result<(), String> {
    let mpv = state.mpv.clone();
    run_mpv_task(state.inner(), move || mpv.set_gpu_mode(&mode)).await
}

#[tauri::command]
async fn mpv_apply_scaling(state: State<'_, AppState>, opts: ScalingOptions) -> Result<String, String> {
    let mpv = state.mpv.clone();
    run_mpv_task(state.inner(), move || mpv.apply_scaling(&opts)).await?
}

#[tauri::command]
async fn mpv_apply_custom_shaders(
    state: State<'_, AppState>,
    items: Vec<(String, f32)>,
) -> Result<String, String> {
    let mpv = state.mpv.clone();
    run_mpv_task(state.inner(), move || mpv.apply_custom_shaders(&items)).await?
}

#[tauri::command]
async fn mpv_status(state: State<'_, AppState>) -> Result<PlayerStatus, String> {
    let mpv = state.mpv.clone();
    run_mpv_task(state.inner(), move || mpv.get_status()).await
}

#[tauri::command]
fn toggle_fullscreen(window: WebviewWindow, state: State<'_, AppState>) -> Result<bool, String> {
    #[cfg(desktop)]
    {
        let cur = window.is_fullscreen().unwrap_or(false);
        let next = !cur;
        window.set_fullscreen(next).map_err(|e| e.to_string())?;
        state.mpv.sync_bounds();
        state.mpv2.sync_bounds();
        state.mpv_extra.iter().for_each(|m| m.sync_bounds());
        Ok(next)
    }
    #[cfg(not(desktop))]
    {
        let _ = (window, state);
        Ok(true)
    }
}

#[tauri::command]
async fn get_person_detail(
    state: State<'_, AppState>,
    person_id: i64,
) -> Result<Option<PersonDetail>, String> {
    Ok(fetch_tmdb_person_detail(&state.client, person_id).await)
}

#[tauri::command]
async fn get_hero_logo(
    state: State<'_, AppState>,
    tmdb_id: i64,
    kind: String,
) -> Result<Option<String>, String> {
    Ok(fetch_tmdb_title_logo(&state.client, tmdb_id, &kind).await)
}

#[tauri::command]
async fn recover_missing_poster(
    state: State<'_, AppState>,
    title: String,
    year: Option<String>,
    kind: String,
) -> Result<Option<String>, String> {
    let cache_key = format!("poster:{kind}:{}:{}", year.as_deref().unwrap_or_default(), norm_search(&title));
    let cached = {
        let k = cache_key.clone();
        tokio::task::spawn_blocking(move || db::kv_get(&k))
            .await
            .ok()
            .flatten()
    };
    if let Some(val) = cached {
        return Ok(if val.starts_with("http") { Some(val) } else { None });
    }
    let found = recover_poster_from_tmdb(&state.client, &title, year.as_deref(), &kind).await;
    // The provider also returns None on connection errors. Do not persist a transient miss.
    if let Some(to_store) = found.clone() {
        tokio::task::spawn_blocking(move || {
            let _ = db::kv_set(&cache_key, &to_store);
        });
    }
    Ok(found)
}

#[tauri::command]
async fn load_stremio_addon(
    state: State<'_, AppState>,
    manifest_url: String,
) -> Result<Vec<CatalogRow>, String> {
    Ok(fetch_stremio_addon_rows(&state.client, &manifest_url).await)
}

#[tauri::command]
async fn probe_live_channels(
    state: State<'_, AppState>,
    channels: Vec<(String, String)>,
) -> Result<Vec<ChannelProbeResult>, String> {
    let client = state.client.clone();
    let sem = Arc::new(tokio::sync::Semaphore::new(10));
    let mut handles = Vec::with_capacity(channels.len());
    for (id, url) in channels {
        let c = client.clone();
        let s = Arc::clone(&sem);
        handles.push(tokio::spawn(async move {
            let _permit = s.acquire().await;
            // Probe without Range header (many IPTV panels reject Range with 403/405!)
            // reqwest::send() resolves immediately when HTTP status headers arrive,
            // without downloading the live stream body.
            let ok = match c
                .get(&url)
                .timeout(std::time::Duration::from_secs(5))
                .send()
                .await
            {
                Ok(r) => {
                    let st = r.status().as_u16();
                    st >= 200 && st < 400
                }
                Err(_) => false,
            };
            ChannelProbeResult { id, alive: ok }
        }));
    }
    let mut out = Vec::with_capacity(handles.len());
    for h in handles {
        if let Ok(r) = h.await {
            out.push(r);
        }
    }
    Ok(out)
}

#[tauri::command]
fn preflight_is_verified() -> bool {
    preflight::is_verified()
}

#[tauri::command]
fn preflight_mark_verified() -> Result<(), String> {
    preflight::mark_verified()
}

#[tauri::command]
async fn preflight_check_item(
    app: tauri::AppHandle,
    id: String,
) -> Result<preflight::PreflightCheckResult, String> {
    let res_dir = app.path().resource_dir().ok();
    tokio::task::spawn_blocking(move || preflight::check_item(&id, res_dir.as_ref()))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn preflight_install_item(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<preflight::PreflightCheckResult, String> {
    let res_dir = app.path().resource_dir().ok();
    let client = state.client.clone();
    preflight::install_item(&client, &id, res_dir.as_ref()).await
}

#[tauri::command]
fn get_download_progress(state: State<'_, AppState>) -> DownloadProgress {
    let dl = state.download.downloaded_bytes.load(Ordering::Relaxed);
    let tot = state.download.total_bytes.load(Ordering::Relaxed);
    let active = state.download.active.load(Ordering::Relaxed);
    let pct = if tot > 0 {
        (dl as f64 / tot as f64 * 100.0).min(100.0)
    } else {
        0.0
    };
    DownloadProgress {
        active,
        downloaded_mb: dl as f64 / (1024.0 * 1024.0),
        total_mb: tot as f64 / (1024.0 * 1024.0),
        percent: pct,
        status: state
            .download
            .status
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default(),
        file_path: state
            .download
            .file_path
            .lock()
            .ok()
            .and_then(|g| g.clone()),
    }
}

#[tauri::command]
fn cancel_download(state: State<'_, AppState>) {
    state.download.cancel.store(true, Ordering::Relaxed);
}

#[tauri::command]
async fn download_stream(
    state: State<'_, AppState>,
    url: String,
    title: String,
) -> Result<String, String> {
    if state.download.active.swap(true, Ordering::SeqCst) {
        return Err("Ya hay una descarga en curso.".to_string());
    }
    state.download.cancel.store(false, Ordering::Relaxed);
    state.download.downloaded_bytes.store(0, Ordering::Relaxed);
    state.download.total_bytes.store(0, Ordering::Relaxed);
    if let Ok(mut s) = state.download.status.lock() {
        *s = "Conectando...".to_string();
    }
    if let Ok(mut p) = state.download.file_path.lock() {
        *p = None;
    }

    let dl_dir = dirs::download_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("SuperTV");
    if let Err(e) = std::fs::create_dir_all(&dl_dir) {
        state.download.active.store(false, Ordering::SeqCst);
        return Err(e.to_string());
    }
    let safe: String = title
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == ' ' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .take(80)
        .collect();
    let ext = if url.to_lowercase().contains(".mkv") {
        "mkv"
    } else if url.to_lowercase().contains(".ts") {
        "ts"
    } else {
        "mp4"
    };
    let out_path = dl_dir.join(format!("{}.{}", safe.trim(), ext));
    let out_str = out_path.to_string_lossy().into_owned();

    let client = state.client.clone();
    let tracker = Arc::clone(&state.download);
    let url_clone = url.clone();
    let out_path_clone = out_path.clone();

    tokio::spawn(async move {
        let res = async {
            let mut resp = client
                .get(&url_clone)
                .timeout(std::time::Duration::from_secs(7200))
                .send()
                .await
                .map_err(|e| format!("Error de conexión: {}", e.without_url()))?;
            if !resp.status().is_success() {
                return Err(format!("HTTP {}", resp.status()));
            }
            if let Some(len) = resp.content_length() {
                tracker.total_bytes.store(len, Ordering::Relaxed);
            }
            let mut file = tokio::fs::OpenOptions::new().write(true).create_new(true).open(&out_path_clone)
                .await
                .map_err(|e| format!("No se pudo crear archivo: {}", e))?;

            while let Some(chunk) = resp
                .chunk()
                .await
                .map_err(|e| format!("Error leyendo stream: {}", e.without_url()))?
            {
                if tracker.cancel.load(Ordering::Relaxed) {
                    drop(file);
                    let _ = tokio::fs::remove_file(&out_path_clone).await;
                    return Err("Descarga cancelada".to_string());
                }
                file.write_all(&chunk)
                    .await
                    .map_err(|e| format!("Error escribiendo disco: {}", e))?;
                let cur = tracker
                    .downloaded_bytes
                    .fetch_add(chunk.len() as u64, Ordering::Relaxed)
                    + chunk.len() as u64;
                let tot = tracker.total_bytes.load(Ordering::Relaxed);
                let mb = cur as f64 / (1024.0 * 1024.0);
                if let Ok(mut st) = tracker.status.lock() {
                    if tot > 0 {
                        let pct = (cur as f64 / tot as f64 * 100.0).min(100.0);
                        *st = format!("{:.0}% ({:.1} MB)", pct, mb);
                    } else {
                        *st = format!("{:.1} MB", mb);
                    }
                }
            }
            file.flush().await.map_err(|e| e.to_string())?;
            Ok(out_path_clone.to_string_lossy().into_owned())
        }
        .await;

        match res {
            Ok(p) => {
                if let Ok(mut fp) = tracker.file_path.lock() {
                    *fp = Some(p);
                }
                if let Ok(mut st) = tracker.status.lock() {
                    *st = "Descargado".to_string();
                }
            }
            Err(err) => {
                if let Ok(mut st) = tracker.status.lock() {
                    *st = err;
                }
            }
        }
        tracker.active.store(false, Ordering::SeqCst);
    });

    Ok(out_str)
}

#[tauri::command]
async fn mpv_get_stats(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let mpv = state.mpv.clone();
    let gpu_name = state.gpu.name.clone();
    let tele = state.fast_stream.get_telemetry();
    let live = state.fast_stream.get_live_telemetry();
    run_mpv_task(state.inner(), move || {
        let mut v = mpv.get_stats();
        if let Some(obj) = v.as_object_mut() {
            obj.insert("gpu_name".to_string(), serde_json::json!(gpu_name));
            obj.insert("resolve_ms".to_string(), serde_json::json!(tele.resolve_ms));
            obj.insert("cache_hit".to_string(), serde_json::json!(tele.cache_hit));
            obj.insert(
                "live_resolve_ms".to_string(),
                serde_json::json!(live.resolve_ms),
            );
            obj.insert(
                "live_cache_hit".to_string(),
                serde_json::json!(live.cache_hit),
            );
        }
        v
    })
    .await
}

/* ───────── SECOND NATIVE LIBMPV FOR DUAL-SCREEN LIVE TV ("VISTA DOBLE") ───────── */
#[tauri::command]
async fn mpv2_open(
    state: State<'_, AppState>,
    window: WebviewWindow,
    url: String,
    user_agent: Option<String>,
    referer: Option<String>,
    http_headers: Option<HashMap<String, String>>,
    muted: Option<bool>,
    x: Option<i32>,
    y: Option<i32>,
    w: Option<i32>,
    h: Option<i32>,
    fill_window: Option<bool>,
) -> Result<(), String> {
    #[cfg(windows)]
    let hwnd = window.hwnd().map_err(|e| format!("HWND error: {}", e))?.0 as isize;
    #[cfg(not(windows))]
    let hwnd: isize = 0;
    let res_dir = window.app_handle().path().resource_dir().ok();
    let mpv2 = state.mpv2.clone();
    run_mpv_task(state.inner(), move || {
        mpv2.ensure_init(hwnd, res_dir)?;
        if let (Some(x), Some(y), Some(w), Some(h)) = (x, y, w, h) {
            mpv2.set_rect(x, y, w, h, true, fill_window.unwrap_or(false));
        }
        mpv2.open_with_headers(
            &url,
            user_agent.as_deref(),
            referer.as_deref(),
            http_headers.as_ref(),
            true,
            muted.unwrap_or(true),
            None,
        )
    })
    .await?
}

#[tauri::command]
async fn mpv2_set_rect(state: State<'_, AppState>, x: i32, y: i32, w: i32, h: i32, visible: bool, fill_window: Option<bool>) -> Result<(), String> {
    let mpv2 = state.mpv2.clone();
    run_mpv_task(state.inner(), move || mpv2.set_rect(x, y, w, h, visible, fill_window.unwrap_or(false))).await
}

#[tauri::command]
async fn mpv2_set_mute(state: State<'_, AppState>, muted: bool) -> Result<(), String> {
    let mpv2 = state.mpv2.clone();
    run_mpv_task(state.inner(), move || mpv2.set_mute(muted)).await
}

#[tauri::command]
async fn mpv2_stop(state: State<'_, AppState>) -> Result<(), String> {
    let mpv2 = state.mpv2.clone();
    run_mpv_task(state.inner(), move || mpv2.stop()).await
}

/* ───────── EXTRA PLAYERS FOR THE 4-CHANNEL MOSAIC (slots 3 and 4) ───────── */
fn mosaic_player(state: &AppState, slot: u8) -> Result<Arc<MpvController>, String> {
    match slot {
        3 => Ok(state.mpv_extra[0].clone()),
        4 => Ok(state.mpv_extra[1].clone()),
        _ => Err("Casilla de mosaico no válida".into()),
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn mpvx_open(
    state: State<'_, AppState>,
    window: WebviewWindow,
    slot: u8,
    url: String,
    user_agent: Option<String>,
    referer: Option<String>,
    http_headers: Option<HashMap<String, String>>,
    muted: Option<bool>,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
) -> Result<(), String> {
    #[cfg(windows)]
    let hwnd = window.hwnd().map_err(|e| format!("HWND error: {}", e))?.0 as isize;
    #[cfg(not(windows))]
    let hwnd: isize = 0;
    let res_dir = window.app_handle().path().resource_dir().ok();
    let player = mosaic_player(state.inner(), slot)?;
    run_mpv_task(state.inner(), move || {
        player.ensure_init(hwnd, res_dir)?;
        player.set_rect(x, y, w, h, true, false);
        player.open_with_headers(
            &url,
            user_agent.as_deref(),
            referer.as_deref(),
            http_headers.as_ref(),
            true,
            muted.unwrap_or(true),
            None,
        )
    })
    .await?
}

#[tauri::command]
async fn mpvx_set_rect(state: State<'_, AppState>, slot: u8, x: i32, y: i32, w: i32, h: i32, visible: bool) -> Result<(), String> {
    let player = mosaic_player(state.inner(), slot)?;
    run_mpv_task(state.inner(), move || player.set_rect(x, y, w, h, visible, false)).await
}

#[tauri::command]
async fn mpvx_set_mute(state: State<'_, AppState>, slot: u8, muted: bool) -> Result<(), String> {
    let player = mosaic_player(state.inner(), slot)?;
    run_mpv_task(state.inner(), move || player.set_mute(muted)).await
}

#[tauri::command]
async fn mpvx_stop(state: State<'_, AppState>, slot: u8) -> Result<(), String> {
    let player = mosaic_player(state.inner(), slot)?;
    run_mpv_task(state.inner(), move || player.stop()).await
}

/* ───────── SQLITE: WATCH PROGRESS, SERVER RANKING, EPG SEARCH, KV, OFFLINE DOWNLOADS ───────── */
#[tauri::command]
async fn save_watch_progress(row: db::WatchProgressRow) -> Result<(), String> {
    tokio::task::spawn_blocking(move || db::save_watch_progress(&row))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn get_watch_progress_list(profile_id: String) -> Result<Vec<db::WatchProgressRow>, String> {
    tokio::task::spawn_blocking(move || db::list_watch_progress(&profile_id, 24))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_item_watch_progress(
    profile_id: String,
    item_id: String,
) -> Result<Option<db::WatchProgressRow>, String> {
    tokio::task::spawn_blocking(move || db::get_watch_progress(&profile_id, &item_id))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn delete_watch_progress(profile_id: String, item_id: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || db::delete_watch_progress(&profile_id, &item_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn clear_watch_progress(profile_id: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || db::clear_watch_progress(&profile_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn record_server_outcome(source_key: String, success: bool, latency_ms: f64) -> Result<(), String> {
    tokio::task::spawn_blocking(move || db::record_server_outcome(&source_key, success, latency_ms))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn search_epg_live(query: String) -> Result<Vec<db::EpgSearchHit>, String> {
    let now_ts = chrono::Utc::now().timestamp();
    tokio::task::spawn_blocking(move || db::search_epg_programs_fts5(&query, now_ts, 40))
        .await
        .map_err(|e| e.to_string())
}

/// Finds the best matching Live TV channel across ALL loaded categories for an EPG channel key!
#[tauri::command]
async fn find_channel_by_epg_key(
    state: State<'_, AppState>,
    channel_key: String,
) -> Result<Option<(String, MediaItem)>, String> {
    let key = epg::channel_key(&channel_key);
    if key.len() < 2 {
        return Ok(None);
    }
    let guard = state.store.read().await;
    let mut best = None;
    for (cat_id, list) in &guard.live_by_cat {
        for ch in list {
            if epg::channel_key(&ch.title) != key {
                continue;
            }
            if ch.stream_url.as_deref().is_some_and(|u| u.starts_with("http://") || u.starts_with("https://")) {
                return Ok(Some((cat_id.clone(), ch.clone())));
            }
            if ch.is_backend_item && best.is_none() {
                best = Some((cat_id.clone(), ch.clone()));
            }
        }
    }
    Ok(best)
}

#[tauri::command]
async fn kv_save(key: String, value: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || db::kv_set(&key, &value))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn kv_load_all() -> Result<HashMap<String, String>, String> {
    tokio::task::spawn_blocking(db::kv_get_all)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn export_sqlite_backup() -> Result<String, String> {
    tokio::task::spawn_blocking(|| {
        let src = db::db_path();
        let dst_dir = dirs::download_dir().unwrap_or_else(std::env::temp_dir).join("SuperTV");
        std::fs::create_dir_all(&dst_dir).map_err(|e| e.to_string())?;
        let stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S-%6f");
        let dst = dst_dir.join(format!("supertv_backup_{stamp}.db"));
        db::snapshot_into(&src, &dst)?;
        Ok(dst.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn list_offline_downloads() -> Result<Vec<db::OfflineDownloadRow>, String> {
    tokio::task::spawn_blocking(db::list_downloads)
        .await
        .map_err(|e| e.to_string())
}

/// Ads/trackers blocked so far in this session and whether blocking is on.
/// Health per title for the catalog filter: 0 = unknown, 1 = works, 2 = failed recently.
#[tauri::command]
fn title_health_tiers(items: Vec<MediaItem>) -> Vec<u8> {
    use source_health::Tier;
    items
        .iter()
        .take(3000)
        .map(|i| match health_tier(i) {
            Tier::Verified => 1,
            Tier::Failing => 2,
            Tier::Unknown => 0,
        })
        .collect()
}

#[tauri::command]
fn adblock_status() -> (bool, u64, u8, u64) {
    let (mode, seen) = adblock::diagnostics();
    (adblock::is_enabled(), adblock::blocked_count(), mode, seen)
}

#[tauri::command]
fn adblock_set(enabled: bool) {
    adblock::set_enabled(enabled);
}

fn downloads_dir() -> std::path::PathBuf {
    dirs::download_dir().unwrap_or_else(std::env::temp_dir).join("SuperTV")
}

#[derive(serde::Serialize)]
struct DownloadsOverview {
    free_bytes: Option<u64>,
    used_bytes: u64,
    files: usize,
}

/// Free space on the downloads drive and space used by SuperTV downloads.
#[tauri::command]
async fn downloads_overview() -> Result<DownloadsOverview, String> {
    tokio::task::spawn_blocking(|| {
        let dir = downloads_dir();
        let _ = std::fs::create_dir_all(&dir);
        let rows = db::list_downloads();
        let used_bytes = rows
            .iter()
            .filter_map(|r| std::fs::metadata(&r.file_path).ok())
            .map(|m| m.len())
            .sum();
        DownloadsOverview { free_bytes: transfer::available_bytes(&dir), used_bytes, files: rows.len() }
    })
    .await
    .map_err(|e| e.to_string())
}

/// Opens the fixed SuperTV downloads folder in the file explorer.
#[tauri::command]
fn open_downloads_folder() -> Result<(), String> {
    let dir = downloads_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    let opener = "explorer";
    #[cfg(target_os = "macos")]
    let opener = "open";
    #[cfg(all(unix, not(target_os = "macos")))]
    let opener = "xdg-open";
    std::process::Command::new(opener).arg(&dir).spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
async fn pause_offline_download(state: State<'_, AppState>) -> Result<(), String> {
    state.download.cancel.store(true, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
async fn delete_offline_download(id: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        if let Some(fp) = db::delete_download_row(&id) {
            let dir = dirs::download_dir().unwrap_or_else(std::env::temp_dir).join("SuperTV");
            let path = std::path::Path::new(&fp);
            if path.parent() == Some(dir.as_path()) && !db::list_downloads().iter().any(|r| r.file_path == fp) {
                let _ = std::fs::remove_file(path);
                // HLS leftovers: the resume marker, and the .mp4 twin of an unfinished fMP4 stream.
                if path.extension().is_some_and(|e| e == "ts") {
                    let twin = path.with_extension("mp4");
                    let marker = hls::sidecar_path(&twin);
                    let unfinished = marker.exists();
                    let _ = std::fs::remove_file(&marker);
                    let owned = db::list_downloads().iter().any(|r| std::path::Path::new(&r.file_path) == twin);
                    if unfinished && !owned {
                        let _ = std::fs::remove_file(&twin);
                    }
                }
                let _ = std::fs::remove_file(hls::sidecar_path(path));
            }
        }
    })
    .await
    .map_err(|e| e.to_string())
}

/// Resumable offline download (supports HTTP Range: bytes=<offset>- and persists progress to SQLite!)
#[tauri::command]
async fn start_resumable_download(
    state: State<'_, AppState>,
    id: String,
    title: String,
    poster_url: Option<String>,
    url: String,
    http_headers: Option<HashMap<String, String>>,
) -> Result<String, String> {
    let parsed = reqwest::Url::parse(&url).map_err(|_| "URL de descarga inválida")?;
    // Same User-Agent / Referer the player uses; some servers refuse plain requests.
    let mut dl_headers: Vec<(String, String)> = http_headers
        .unwrap_or_default()
        .into_iter()
        .filter(|(k, v)| !k.trim().is_empty() && !v.contains(['\r', '\n']))
        .take(16)
        .collect();
    // "Reintentar" in Offline sends no headers; reuse the ones the download started with
    // (Referer / User-Agent), which some servers require. Kept in memory only.
    {
        static DOWNLOAD_HEADERS: std::sync::OnceLock<std::sync::Mutex<HashMap<String, Vec<(String, String)>>>> =
            std::sync::OnceLock::new();
        let map = DOWNLOAD_HEADERS.get_or_init(Default::default);
        if let Ok(mut map) = map.lock() {
            let key = format!("{id}\n{url}");
            if dl_headers.is_empty() {
                if let Some(saved) = map.get(&key) {
                    dl_headers = saved.clone();
                }
            } else {
                if map.len() > 200 {
                    map.clear();
                }
                map.insert(key, dl_headers.clone());
            }
        }
    }
    if !matches!(parsed.scheme(), "https" | "http") || id.trim().is_empty() {
        return Err("Origen de descarga inválido".into());
    }
    if state.download.active.swap(true, Ordering::SeqCst) {
        return Err("Ya hay una descarga en curso. Páusala primero para iniciar otra.".to_string());
    }
    state.download.cancel.store(false, Ordering::SeqCst);

    let dl_dir = dirs::download_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("SuperTV");
    if let Err(e) = tokio::fs::create_dir_all(&dl_dir).await {
        state.download.active.store(false, Ordering::SeqCst);
        return Err(e.to_string());
    }
    let safe_name: String = title.chars().take(96)
        .map(|c| if c.is_ascii_alphanumeric() || c == ' ' || c == '-' { c } else { '_' })
        .collect();
    let is_hls = hls::is_hls_url(&url);
    let ext = match parsed.path().rsplit('.').next() {
        _ if is_hls => "ts",
        Some("mkv") => "mkv",
        Some("ts") => "ts",
        _ => "mp4",
    };
    use sha2::{Digest, Sha256};
    let key: String = Sha256::digest(id.as_bytes()).iter().take(10).map(|b| format!("{b:02x}")).collect();
    let mut out_path = dl_dir.join(format!("{}-{}.{}", safe_name.trim(), key, ext));
    // A legacy partial file may be reused only by its sole owner.
    let rows = tokio::task::spawn_blocking(db::list_downloads).await.unwrap_or_default();
    if let Some(row) = rows.iter().find(|r| r.id == id && r.stream_url == url) {
        let path = std::path::Path::new(&row.file_path);
        if path.parent() == Some(dl_dir.as_path()) && rows.iter().filter(|r| r.file_path == row.file_path).count() == 1 {
            out_path = path.to_owned();
        }
    }
    if out_path.is_symlink() || rows.iter().any(|r| std::path::Path::new(&r.file_path) == out_path && (r.id != id || r.stream_url != url)) {
        state.download.active.store(false, Ordering::SeqCst);
        return Err("El destino ya pertenece a otra descarga".into());
    }
    if let Ok(mut fp) = state.download.file_path.lock() {
        *fp = None;
    }
    let out_str = out_path.to_string_lossy().into_owned();

    // Check existing partial bytes on disk for true HTTP Range resume!
    let existing_bytes = std::fs::metadata(&out_path).map(|m| m.len()).unwrap_or(0);
    state.download.downloaded_bytes.store(existing_bytes, Ordering::SeqCst);
    state.download.total_bytes.store(0, Ordering::SeqCst);
    if let Ok(mut st) = state.download.status.lock() {
        *st = if existing_bytes > 0 {
            format!("Reanudando ({:.1} MB)...", existing_bytes as f64 / (1024.0 * 1024.0))
        } else {
            "Iniciando descarga...".to_string()
        };
    }

    let client = state.client.clone();
    let tracker = Arc::clone(&state.download);
    let out_path_clone = out_path.clone();
    let dl_id = id.clone();
    let dl_title = title.clone();
    let dl_poster = poster_url.clone();
    let dl_url = url.clone();

    tokio::spawn(async move {
        let now = chrono::Utc::now().timestamp();
        let _ = db::upsert_download(&db::OfflineDownloadRow {
            id: dl_id.clone(),
            title: dl_title.clone(),
            poster_url: dl_poster.clone(),
            stream_url: dl_url.clone(),
            file_path: out_path_clone.to_string_lossy().into_owned(),
            downloaded_bytes: existing_bytes,
            total_bytes: 0,
            status: "downloading".to_string(),
            updated_at: now,
        });

        let res: Result<String, String> = async {
            let mut row = db::OfflineDownloadRow {
                id:dl_id.clone(), title:dl_title.clone(), poster_url:dl_poster.clone(),
                stream_url:dl_url.clone(), file_path:out_path_clone.to_string_lossy().into_owned(),
                downloaded_bytes:existing_bytes, total_bytes:0, status:"downloading".into(),
                updated_at:now,
            };
            let save = |row: &mut db::OfflineDownloadRow, cur: u64, total: u64| {
                row.downloaded_bytes = cur;
                row.total_bytes = total;
                row.updated_at = chrono::Utc::now().timestamp();
                let _ = db::upsert_download(row);
            };
            let size = if is_hls {
                let (final_path, size) = hls::download(&client, &dl_url, &dl_headers, &out_path_clone, &tracker, |cur, total| {
                    save(&mut row, cur, total)
                }).await?;
                row.file_path = final_path.to_string_lossy().into_owned();
                size
            } else {
                transfer::transfer(&client, &dl_url, &dl_headers, &out_path_clone, &tracker, |cur, total| {
                    save(&mut row, cur, total)
                }).await?
            };
            row.downloaded_bytes=size;
            row.total_bytes=size;
            row.status="completed".into();
            row.updated_at=chrono::Utc::now().timestamp();
            db::upsert_download(&row)?;
            Ok(row.file_path)
        }
        .await;

        match res {
            Ok(p) => {
                if let Ok(mut fp) = tracker.file_path.lock() {
                    *fp = Some(p);
                }
                if let Ok(mut st) = tracker.status.lock() {
                    *st = "Descargado".to_string();
                }
            }
            Err(err) => {
                let _ = db::upsert_download(&db::OfflineDownloadRow {
                    id: dl_id, title: dl_title, poster_url: dl_poster, stream_url: dl_url,
                    file_path: out_path_clone.to_string_lossy().into_owned(),
                    downloaded_bytes: tracker.downloaded_bytes.load(Ordering::Relaxed),
                    total_bytes: tracker.total_bytes.load(Ordering::Relaxed),
                    status: if tracker.cancel.load(Ordering::Relaxed) { "paused" } else { "error" }.into(),
                    updated_at: chrono::Utc::now().timestamp(),
                });
                if let Ok(mut st) = tracker.status.lock() {
                    *st = err;
                }
            }
        }
        tracker.active.store(false, Ordering::SeqCst);
    });

    Ok(out_str)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mpv = Arc::new(MpvController::new());
    let mpv2 = Arc::new(MpvController::new());
    let mpv_extra = [Arc::new(MpvController::new()), Arc::new(MpvController::new())];
    let mpv_extra_ev = mpv_extra.clone();
    let magis = Arc::new(MagisBackend::new());
    let smtc = Arc::new(media_controls::SmtcController::new());
    let epg_store = Arc::new(epg::EpgStore::new());
    let app_hub = Arc::new(hub::AppHub::new());
    let client = build_http_client();
    let img_client = client.clone();
    let hub_client = client.clone();
    let detected_gpu = gpu_detect::detect_primary_gpu();
    let gpu_for_hub = detected_gpu.clone();
    let mpv_ev = Arc::clone(&mpv);
    let mpv2_ev = Arc::clone(&mpv2);
    let magis_ev = Arc::clone(&magis);
    let smtc_setup = Arc::clone(&smtc);
    let epg_setup = Arc::clone(&epg_store);
    let hub_setup = Arc::clone(&app_hub);

    let state = AppState {
        client,
        mpv,
        mpv2,
        mpv_extra,
        magis,
        download: Arc::new(DownloadTracker::default()),
        epg: epg_store,
        smtc,
        hub: app_hub,
        fast_stream: Arc::new(fast_stream::FastStreamEngine::new()),
        gpu: detected_gpu,
        live_prefetch: Arc::new(RwLock::new(HashMap::new())),
        pip_active: AtomicBool::new(false),
        pip_saved_bounds: std::sync::Mutex::new(None),
        store: Arc::new(RwLock::new(CatalogStore {
            grid: SectionGrid::default(),
            vod: vec![],
            live_by_cat: HashMap::new(),
            live_categories: vec![],
            custom_m3u: vec![],
            iptv_logos: HashMap::new(),
        })),
        app: std::sync::OnceLock::new(),
    };

    tauri::Builder::default()
        .manage(state)
        .register_asynchronous_uri_scheme_protocol("supertvimg", move |_ctx, request, responder| {
            let uri_str = request.uri().to_string();
            let query = uri_str.split_once('?').map(|(_, q)| q).unwrap_or("");
            let mut raw_u = String::new();
            let mut max_w: u32 = 260;
            for pair in query.split('&') {
                if let Some((k, v)) = pair.split_once('=') {
                    if k == "u" {
                        if let Ok(decoded) = urlencoding::decode(v) {
                            raw_u = decoded.into_owned();
                        }
                    } else if k == "w" {
                        max_w = v.parse::<u32>().unwrap_or(260).clamp(120, 1280);
                    }
                }
            }
            let c = img_client.clone();
            tauri::async_runtime::spawn(async move {
                match img_cache::get_or_fetch_image(&c, &raw_u, max_w).await {
                    Ok((bytes, mime)) => {
                        let resp = tauri::http::Response::builder()
                            .status(200)
                            .header("Content-Type", mime)
                            .header("X-Content-Type-Options", "nosniff")
                            .header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox")
                            .header("Cache-Control", "private, max-age=604800, immutable")
                            .body(bytes)
                            .unwrap();
                        responder.respond(resp);
                    }
                    Err(_) => {
                        let resp = tauri::http::Response::builder()
                            .status(404)
                            .header("Access-Control-Allow-Origin", "*")
                            .body(Vec::new())
                            .unwrap();
                        responder.respond(resp);
                    }
                }
            });
        })
        .on_page_load(|webview, _| {
            // Second chance in case the webview was not ready during setup (no-op once installed).
            if webview.label() == "main" {
                let _ = webview.with_webview(adblock::hook);
            }
        })
        .setup(move |app| {
            std::thread::spawn(db::mark_interrupted_downloads);
            if let Some(main) = app.get_webview_window("main") {
                let _ = main.with_webview(adblock::hook);
            }
            if let Some(st) = app.try_state::<AppState>() {
                let _ = st.app.set(app.handle().clone());
            }
            #[cfg(windows)]
            if let Some(win) = app.get_webview_window("main") {
                if let Ok(hwnd) = win.hwnd() {
                    smtc_setup.attach(app.handle().clone(), hwnd.0 as isize);
                }
            }
            hub_setup.spawn_coordinator(
                app.handle().clone(),
                hub_client,
                Arc::clone(&smtc_setup),
                Arc::clone(&epg_setup),
            );
            hub_setup.emit(hub::HubEvent::GpuProfileDetected { info: gpu_for_hub });
            Ok(())
        })
        .on_window_event(move |_window, event| match event {
            WindowEvent::Moved(_)
            | WindowEvent::Resized(_)
            | WindowEvent::Focused(_)
            | WindowEvent::ScaleFactorChanged { .. } => {
                mpv_ev.sync_bounds();
                mpv2_ev.sync_bounds();
                mpv_extra_ev.iter().for_each(|m| m.sync_bounds());
            }
            WindowEvent::Destroyed => {
                mpv_ev.shutdown();
                mpv2_ev.shutdown();
                mpv_extra_ev.iter().for_each(|m| m.shutdown());
                magis_ev.shutdown();
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            check_app_update,
            install_app_update,
            load_instant_snapshot,
            load_cached_catalog,
            load_all_catalogs,
            get_catalog_view,
            get_section_grid_page,
            get_row_items_full,
            get_service_sections,
            get_popular_items,
            search_catalog,
            search_remote_catalog,
            get_live_channels,
            resolve_live_channel,
            prefetch_live_channels,
            get_epg_now_next,
            search_epg_live,
            find_channel_by_epg_key,
            get_detected_gpu,
            set_now_playing_os,
            toggle_pip_mode,
            pip_start_drag,
            pip_start_resize,
            mpv_get_stats,
            mpv2_open,
            mpv2_set_rect,
            mpv2_set_mute,
            mpv2_stop,
            mpvx_open,
            mpvx_set_rect,
            mpvx_set_mute,
            mpvx_stop,
            save_watch_progress,
            get_watch_progress_list,
            get_item_watch_progress,
            delete_watch_progress,
            clear_watch_progress,
            record_server_outcome,
            kv_save,
            kv_load_all,
            export_sqlite_backup,
            list_offline_downloads,
            pause_offline_download,
            downloads_overview,
            title_health_tiers,
            adblock_status,
            adblock_set,
            open_downloads_folder,
            delete_offline_download,
            start_resumable_download,
            probe_live_channels,
            get_person_detail,
            get_hero_logo,
            recover_missing_poster,
            load_stremio_addon,
            magis_reset_identity,
            add_custom_m3u,
            get_detail_meta,
            get_series_episodes,
            resolve_episode,
            movie_in_lists,
            resolve_playable,
            prefetch_vod_servers,
            prefetch_episode_servers,
            mpv_set_buffer_profile,
            mpv_open,
            mpv_set_rect,
            mpv_stop,
            mpv_toggle_pause,
            mpv_set_mute,
            mpv_seek,
            mpv_set_volume,
            mpv_set_speed,
            mpv_set_fit_mode,
            mpv_set_audio_delay,
            mpv_set_audio_preset,
            mpv_set_sub_delay,
            mpv_add_sub_url,
            mpv_set_audio,
            mpv_set_sub,
            mpv_set_sub_scale,
            mpv_set_video_track,
            check_videoapi_exists,
            resolve_magis_quality,
            mobile::mobile_start,
            mobile::mobile_stop,
            mobile::mobile_sync,
            tv_cast_start_session,
            tv_cast_sync_state,
            tv_cast_stop_session,
            tv_cast_scan_dlna,
            tv_cast_send_dlna,
            tv_cast_open_wireless,
            chromecast_scan,
            chromecast_cast,
            chromecast_control,
            mpv_record,
            mpv_timeshift,
            probe_vod_servers,
            get_recommendations,
            report_title_health,
            verify_home_sources,
            search_online_subtitles,
            load_online_subtitle,
            mpv_set_gpu,
            mpv_apply_scaling,
            mpv_apply_custom_shaders,
            mpv_status,
            toggle_fullscreen,
            download_stream,
            get_download_progress,
            cancel_download,
            preflight_is_verified,
            preflight_mark_verified,
            preflight_check_item,
            preflight_install_item,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Super TV Tauri");
}

#[cfg(test)]
mod catalog_guard_tests {
    use super::core_counts_complete;

    #[test]
    fn partial_core_responses_are_rejected() {
        assert!(!core_counts_complete(0, 0, 0, 0, 0));
        assert!(!core_counts_complete(500, 0, 0, 160, 0));
        assert!(!core_counts_complete(10596, 2395, 2459, 0, 761));
        assert!(!core_counts_complete(10596, 2395, 2459, 123, 0));
    }

    #[test]
    fn complete_edge_shape_is_accepted() {
        assert!(core_counts_complete(10596, 2395, 2459, 123, 761));
    }
}

#[cfg(test)]
mod recommendation_tests {
    use super::{pick_recommendations, MediaItem};
    use std::collections::HashSet;

    fn item(id: &str, kind: &str, tmdb: Option<i64>, group: &str, kids: bool) -> MediaItem {
        serde_json::from_value(serde_json::json!({
            "id": id, "title": format!("Título {id}"), "kind": kind, "year": "2020",
            "source_id": "test", "source_name": "Test", "http_headers": {},
            "poster_url": "https://img/p.jpg", "tmdb_id": tmdb, "group": group,
            "is_anime": false, "is_kids": kids
        }))
        .unwrap()
    }

    #[test]
    fn ranks_by_tmdb_then_falls_back_to_group_and_respects_filters() {
        let seed = item("s", "movie", Some(1), "Acción", false);
        let vod = vec![
            seed.clone(),
            item("a", "movie", Some(30), "Drama", false),
            item("b", "movie", Some(20), "Acción", true),
            item("b2", "movie", Some(20), "Acción", false), // duplicate TMDB id
            item("c", "series", Some(10), "Acción", false),  // other kind
            item("d", "movie", None, "Acción", false),
            item("seen", "movie", Some(40), "Acción", false),
        ];
        let exclude: HashSet<String> = ["seen".to_string()].into();
        let out = pick_recommendations(&vod, &seed, &[20, 10, 30, 40], &exclude, false);
        let ids: Vec<&str> = out.iter().map(|i| i.id.as_str()).collect();
        assert_eq!(ids, ["b", "a", "d"]);
        let kids = pick_recommendations(&vod, &seed, &[20, 30], &exclude, true);
        assert_eq!(kids.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(), ["b"]);
    }
}

#[cfg(test)]
mod catalog_matching_tests {
    use super::{
        cross_catalog_title_matches, normalized_title_base, years_compatible,
    };
    use crate::providers::is_adult_category;

    #[test]
    fn movie_match_rejects_partials_and_sequels() {
        let mut item: super::MediaItem = serde_json::from_value(serde_json::json!({
            "id":"movie", "title":"Socias por accidente", "kind":"movie", "year":"2026",
            "source_id":"test", "source_name":"Test", "http_headers":{},
            "is_anime":false,"is_kids":false
        })).unwrap();
        let target = item.clone();
        let base = normalized_title_base(&target.title);
        for title in ["Socias", "Socias por accidente 2", "Por accidente"] {
            item.title = title.into();
            assert!(!super::matches_catalog_item(&target, &base, &item));
        }
        item.title = "Socias por accidente (2026) HD".into();
        assert!(super::matches_catalog_item(&target, &base, &item));
    }

    #[test]
    fn tmdb_list_match_is_independent_of_provider_health() {
        use super::{listed_movie, MediaItem, TMDB_SOURCE_ID};
        let movie: MediaItem = serde_json::from_value(serde_json::json!({
            "id":"test", "title":"Yo soy Rocky", "kind":"movie", "year":"2026",
            "source_id":TMDB_SOURCE_ID, "source_name":"TMDB", "tmdb_id":12,
            "http_headers":{}, "is_anime":false, "is_kids":false
        })).unwrap();
        assert_eq!(listed_movie(&movie, std::slice::from_ref(&movie)), None);
        let mut other = movie.clone();
        other.source_id = "list".into();
        other.tmdb_id = Some(23);
        let check = |it: &MediaItem| listed_movie(&movie, std::slice::from_ref(it));
        assert_eq!(check(&other), Some(false));
        other.tmdb_id = None;
        other.title = "Yo soy Rocky (2026) HD".into();
        assert_eq!(check(&other), Some(true));
        other.year = Some("1999".into());
        assert_eq!(check(&other), Some(false));
        other.title = "Translated".into();
        other.tmdb_id = Some(12);
        assert_eq!(check(&other), Some(true));
        other.group = Some("Adultos".into());
        assert_eq!(check(&other), Some(false));
        other.kind = "series".into();
        assert_eq!(check(&other), None);
    }

    #[test]
    fn adult_cross_match_candidate_is_rejected() {
        assert!(is_adult_category("Adultos ❌❌❌"));
        assert!(!is_adult_category("⭐️ Estrenos 2026 ⭐️"));
        assert!(!is_adult_category("Infantil"));
        assert!(!cross_catalog_title_matches(
            "Hermanastras (2026)",
            "Hermanastras compartiendo cama con hermanastro cachondo"
        ));
        assert!(cross_catalog_title_matches("Hermanastras", "Hermanastras (2026)"));
        assert!(cross_catalog_title_matches("Hermanastras (2026)", "Hermanastras"));
    }

    #[test]
    fn title_base_strips_years_and_release_tags() {
        assert_eq!(normalized_title_base("Hermanastras (2026)"), "hermanastras");
        assert_eq!(normalized_title_base("Duna (2026) CAM"), "duna");
        assert_eq!(normalized_title_base("El Grinch: Un cuento animado (2018)"), "el grinch un cuento animado");
        assert_eq!(normalized_title_base("Matrix Reloaded 1080p HD"), "matrix reloaded");
        assert_eq!(normalized_title_base("(2026)"), "");
        assert!(!cross_catalog_title_matches("Hermanastras (2026)", "Hermanastras 2"));
        assert!(years_compatible(Some("2026"), None));
        assert!(years_compatible(Some("2026"), Some("2025")));
        assert!(!years_compatible(Some("2026"), Some("2020")));
    }
}

#[test]
fn grid_paging_reuses_sorted_results_and_isolates_kids() {
    let grid = SectionGrid::default();
    let key = |section: &str| (section.to_string(), "primary".into(), "all".into(), chrono::Utc::now().date_naive());
    let items: Vec<MediaItem> = (0..130).map(|i| serde_json::from_value(serde_json::json!({
        "id":i.to_string(),"title":format!("Viaje número {i}"), "kind":"movie",
        "source_id":"test","source_name":"test","http_headers":{},"is_anime":true,
        "is_kids":true, "group":if i==0 {"Terror"} else {"Familia"}
    })).unwrap()).collect();
    let build = |section: &str| build_grid(&items, section.into(), "primary".into(), "all".into());
    let (first, total) = grid.page(key("anime"), 0, 100, || build("anime")).unwrap();
    let (next, _) = grid.page(key("anime"), 100, 100, || panic!("rebuilt page")).unwrap();
    assert_eq!((first.len(),next.len(),total), (100,30,130));
    assert!(!first.iter().any(|a| next.iter().any(|b| a.id == b.id)));
    let (kids, count) = grid.page(key("kids"), 0, 250, || build("kids")).unwrap();
    assert_eq!(count,129);
    assert!(kids.iter().all(|it| it.id != "0"));
    assert!(grid.page(key("kids"), usize::MAX, 250, || unreachable!()).unwrap().0.is_empty());
}
