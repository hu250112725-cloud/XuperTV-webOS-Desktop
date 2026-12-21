use crate::models::{LiveCategory, MediaItem, SeriesEpisode, StreamServer};
use crate::providers::{
    detect_anime, detect_kids, is_placeholder_title, is_unreleased_date, norm_search,
    normalize_release_date,
};
use reqwest::Client;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

pub const MAGIS_SOURCE_ID: &str = "supertv_local";

struct MagisProcess {
    child: Child,
    port: u16,
    token: String,
    ready: bool,
}

pub struct MagisBackend {
    inner: Mutex<Option<MagisProcess>>,
}

impl Drop for MagisBackend {
    fn drop(&mut self) {
        self.shutdown();
    }
}

impl MagisBackend {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(None),
        }
    }

    pub fn is_ready(&self) -> bool {
        self.inner
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|p| p.ready))
            .unwrap_or(false)
    }

    fn endpoint(&self) -> Option<(u16, String)> {
        self.inner
            .lock()
            .ok()
            .and_then(|g| g.as_ref().filter(|p| p.ready).map(|p| (p.port, p.token.clone())))
    }

    pub async fn start(&self, client: &Client) -> bool {
        if self.is_ready() {
            return true;
        }
        let Some(svc_dir) = find_service_dir() else {
            return false;
        };

        let port = pick_free_port().unwrap_or(8931);
        let relay_port = pick_free_port().unwrap_or(8932);
        let token = format!(
            "{:016x}{:016x}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos() as u64)
                .unwrap_or(0xdeadbeef),
            std::process::id() as u64 ^ 0x9e3779b97f4a7c15
        );

        let host_pid = std::process::id();
        // Zombie-proof bootstrap identical to supertv_backend.dart:
        // Captures real process.exit before index.js overrides it and watches host PID.
        let bootstrap_js = format!(
            "const _realExit=process.exit.bind(process);\
             const _die=()=>{{try{{_realExit(0)}}catch(_){{}}try{{process.kill(process.pid,'SIGKILL')}}catch(_){{}}}};\
             process.stdin.resume();\
             process.stdin.on('end',_die);\
             process.stdin.on('close',_die);\
             setInterval(()=>{{try{{process.kill({},0)}}catch(e){{_die()}}}},2000).unref();\
             require('./index.js');",
            host_pid
        );

        let mut cmd = Command::new("node");
        cmd.args(["-e", &bootstrap_js])
            .current_dir(&svc_dir)
            .env("XUPER_SERVICE_PORT", port.to_string())
            .env("XUPER_RELAY_PORT", relay_port.to_string())
            .env("XUPER_API_TOKEN", &token)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        if let Some(ud) = find_userdata_dir() {
            cmd.env("XUPER_USERDATA_DIR", ud);
        }

        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let Ok(child) = cmd.spawn() else {
            return false;
        };

        {
            if let Ok(mut guard) = self.inner.lock() {
                *guard = Some(MagisProcess {
                    child,
                    port,
                    token: token.clone(),
                    ready: false,
                });
            }
        }

        for _ in 0..40 {
            if let Ok(resp) = call_raw(client, port, &token, "ping", json!({}), 2).await {
                if resp.get("returnValue").and_then(|v| v.as_bool()) == Some(true) {
                    if let Ok(mut guard) = self.inner.lock() {
                        if let Some(p) = guard.as_mut() {
                            p.ready = true;
                        }
                    }
                    return true;
                }
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        false
    }

    pub fn shutdown(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(mut proc) = guard.take() {
                let pid = proc.child.id();
                let _ = proc.child.kill();
                #[cfg(windows)]
                {
                    const CREATE_NO_WINDOW: u32 = 0x08000000;
                    let _ = Command::new("taskkill")
                        .args(["/PID", &pid.to_string(), "/T", "/F"])
                        .creation_flags(CREATE_NO_WINDOW)
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .status();
                }
            }
        }
    }

    pub async fn call(&self, client: &Client, method: &str, payload: Value, timeout_sec: u64) -> Result<Value, String> {
        let Some((port, token)) = self.endpoint() else {
            return Err("Motor Magis/SuperTV local no iniciado".to_string());
        };
        call_raw(client, port, &token, method, payload, timeout_sec).await
    }

    pub async fn reset_identity(&self, client: &Client) -> Result<Value, String> {
        self.call(client, "setSession", json!({"action": "reset"}), 30).await
    }

    pub async fn abort_media(&self, client: &Client) {
        let _ = self.call(client, "abortMedia", json!({}), 4).await;
    }

    pub async fn load_live_categories(&self, client: &Client) -> Vec<LiveCategory> {
        let Ok(data) = self.call(client, "liveCategories", json!({}), 35).await else {
            return vec![];
        };
        let Some(arr) = data.get("categories").and_then(|v| v.as_array()) else {
            return vec![];
        };
        arr.iter()
            .filter_map(|c| {
                let id = c
                    .get("id")
                    .or_else(|| c.get("columnId"))
                    .or_else(|| c.get("code"))
                    .and_then(|v| v.as_str().map(|s| s.to_string()).or_else(|| v.as_i64().map(|n| n.to_string())))
                    .unwrap_or_default();
                if id.is_empty() {
                    return None;
                }
                let name = c
                    .get("name")
                    .or_else(|| c.get("title"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("Categoría")
                    .to_string();
                Some(LiveCategory {
                    id: format!("magis_{}", id),
                    name,
                    count: 0,
                    is_magis: true,
                })
            })
            .collect()
    }

    pub async fn load_live_channels(
        &self,
        client: &Client,
        raw_col_id: &str,
        cat_name: &str,
    ) -> Vec<MediaItem> {
        let col = raw_col_id.strip_prefix("magis_").unwrap_or(raw_col_id);
        let Ok(data) = self
            .call(
                client,
                "liveChannels",
                json!({"columnId": col, "pageNum": 1, "pageSize": 250}),
                18,
            )
            .await
        else {
            return vec![];
        };
        let Some(arr) = data
            .get("channels")
            .or_else(|| data.get("items"))
            .and_then(|v| v.as_array())
        else {
            return vec![];
        };
        arr.iter()
            .filter_map(|ch| {
                let code = ch
                    .get("channelCode")
                    .or_else(|| ch.get("code"))
                    .or_else(|| ch.get("id"))
                    .and_then(|v| v.as_str().map(|s| s.to_string()).or_else(|| v.as_i64().map(|n| n.to_string())))
                    .unwrap_or_default();
                let title = ch
                    .get("name")
                    .or_else(|| ch.get("title"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("Canal")
                    .trim()
                    .to_string();
                if title.is_empty() {
                    return None;
                }
                let poster = ch
                    .get("poster")
                    .or_else(|| ch.get("logo"))
                    .or_else(|| ch.get("icon"))
                    .and_then(|v| v.as_str())
                    .filter(|s| s.starts_with("http"))
                    .map(|s| s.to_string());
                let stream_url = ch
                    .get("streamUrl")
                    .or_else(|| ch.get("url"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                let group = ch
                    .get("group")
                    .or_else(|| ch.get("category"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(cat_name)
                    .to_string();
                Some(MediaItem {
                    id: format!("supertv_live_{}", if !code.is_empty() { code.clone() } else { title.clone() }),
                    title: title.clone(),
                    original_title: None,
                    kind: "live".to_string(),
                    source_id: MAGIS_SOURCE_ID.to_string(),
                    source_name: "Super TV".to_string(),
                    poster_url: poster,
                    backdrop_url: None,
                    description: None,
                    rating: None,
                    year: None,
                    release_date: None,
                    group: Some(group.clone()),
                    stream_url,
                    http_headers: HashMap::new(),
                    tmdb_id: None,
                    imdb_id: None,
                    xtream_series_id: None,
                    lamovie_slug: None,
                    backend_content_id: if code.is_empty() { None } else { Some(code) },
                    is_backend_item: true,
                    is_anime: detect_anime(&title, &group),
                    is_kids: detect_kids(&title, &group),
                })
            })
            .collect()
    }

    pub async fn resolve_live(&self, client: &Client, item: &MediaItem) -> Result<StreamServer, String> {
        let code = item.backend_content_id.as_deref().unwrap_or("").trim();
        let raw_url = item.stream_url.as_deref().unwrap_or("").trim();
        let mut payload = json!({
            "name": item.title,
        });
        if !raw_url.is_empty() {
            payload["streamUrl"] = json!(raw_url);
        }
        if !code.is_empty() {
            payload["channelCode"] = json!(code);
        }
        if let Some(ua) = item.http_headers.get("User-Agent").or_else(|| item.http_headers.get("user-agent")) {
            payload["userAgent"] = json!(ua);
        }
        if let Some(rf) = item.http_headers.get("Referer").or_else(|| item.http_headers.get("referer")) {
            payload["referrer"] = json!(rf);
        }

        let data = self.call(client, "resolveLive", payload, 20).await?;
        if data.get("returnValue").and_then(|v| v.as_bool()) == Some(false) {
            if raw_url.starts_with("http") {
                return Ok(StreamServer {
                    id: format!("live_direct_{}", item.id),
                    label: item.source_name.clone(),
                    language: "Latino".to_string(),
                    stream_url: raw_url.to_string(),
                    http_headers: item.http_headers.clone(),
                    verified: true,
                });
            }
            return Err(data
                .get("errorText")
                .and_then(|v| v.as_str())
                .unwrap_or("No se pudo conectar al canal")
                .to_string());
        }

        let proxy_url = data
            .get("proxyPath")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let direct_url = data
            .get("url")
            .or_else(|| data.get("streamUrl"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();

        // Prefer local proxyPath (handles headers, redirects, and connection serialization)
        let chosen = if proxy_url.starts_with("http") {
            proxy_url
        } else if direct_url.starts_with("http") {
            direct_url
        } else if raw_url.starts_with("http") {
            raw_url.to_string()
        } else {
            return Err("Sin señal disponible para este canal.".to_string());
        };

        let mut headers = item.http_headers.clone();
        if let Some(obj) = data.get("headers").and_then(|v| v.as_object()) {
            for (k, v) in obj {
                if let Some(s) = v.as_str() {
                    headers.insert(k.clone(), s.to_string());
                }
            }
        }

        Ok(StreamServer {
            id: format!("magis_live_{}", if !code.is_empty() { code } else { &item.id }),
            label: "Super TV / Magis Live".to_string(),
            language: "Latino".to_string(),
            stream_url: chosen,
            http_headers: headers,
            verified: true,
        })
    }

    pub async fn load_home(&self, client: &Client, root: &str, page_num: i32) -> Vec<MediaItem> {
        let Ok(data) = self
            .call(client, "home", json!({"root": root, "pageNum": page_num}), 18)
            .await
        else {
            return vec![];
        };
        let Some(arr) = data.get("items").and_then(|v| v.as_array()) else {
            return vec![];
        };
        arr.iter()
            .filter_map(|m| map_magis_vod(m, root))
            .collect()
    }

    pub async fn load_catalog_page(&self, client: &Client, post_type: &str, page: i32) -> Vec<MediaItem> {
        let Ok(data) = self
            .call(
                client,
                "catalogPage",
                json!({"postType": post_type, "page": page, "orderBy": "latest"}),
                22,
            )
            .await
        else {
            return vec![];
        };
        let Some(arr) = data.get("items").and_then(|v| v.as_array()) else {
            return vec![];
        };
        arr.iter()
            .filter_map(|m| map_magis_vod(m, post_type))
            .collect()
    }

    /// Load every page reported by the Magis catalog (`lastPage`), not a small
    /// fixed cap: movies alone have 255 pages (7.6k titles) and truncating at
    /// 12 pages silently erased most of the catalog on the next sync.
    pub async fn load_catalog_all(&self, client: &Client, post_type: &str) -> Vec<MediaItem> {
        const MAGIS_CATALOG_MAX_PAGES: usize = 300;
        const MAGIS_FETCH_CONCURRENCY: usize = 10;

        let Some((port, token)) = self.endpoint() else {
            return Vec::new();
        };
        let first = match call_raw(
            client,
            port,
            &token,
            "catalogPage",
            json!({"postType": post_type, "page": 1, "orderBy": "latest"}),
            22,
        )
        .await
        {
            Ok(v) => v,
            Err(_) => return Vec::new(),
        };

        let mut out = Vec::new();
        let mut seen = HashSet::new();
        let push_items = |data: &Value, out: &mut Vec<MediaItem>, seen: &mut HashSet<String>| {
            if let Some(arr) = data.get("items").and_then(|v| v.as_array()) {
                for m in arr {
                    if let Some(it) = map_magis_vod(m, post_type) {
                        if seen.insert(it.id.clone()) {
                            out.push(it);
                        }
                    }
                }
            }
        };
        push_items(&first, &mut out, &mut seen);

        let as_usize = |v: Option<&Value>| -> Option<usize> {
            let v = v?;
            v.as_u64()
                .map(|n| n as usize)
                .or_else(|| v.as_str().and_then(|s| s.parse::<usize>().ok()))
        };
        let first_len = first
            .get("items")
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0);
        let last_page = as_usize(first.get("lastPage"))
            .or_else(|| {
                let total = as_usize(first.get("total"))?;
                if first_len == 0 {
                    None
                } else {
                    Some((total + first_len - 1) / first_len)
                }
            })
            .unwrap_or(1)
            .clamp(1, MAGIS_CATALOG_MAX_PAGES);
        if last_page <= 1 || first_len == 0 {
            return out;
        }

        let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(MAGIS_FETCH_CONCURRENCY));
        let mut set = tokio::task::JoinSet::new();
        let post_type_owned = post_type.to_string();
        for page in 2..=last_page {
            let client = client.clone();
            let token = token.clone();
            let pt = post_type_owned.clone();
            let sem = sem.clone();
            set.spawn(async move {
                let _permit = sem.acquire_owned().await.ok();
                let mut data = None;
                for attempt in 0..2 {
                    if let Ok(v) = call_raw(
                        &client,
                        port,
                        &token,
                        "catalogPage",
                        json!({"postType": pt, "page": page as i64, "orderBy": "latest"}),
                        22,
                    )
                    .await
                    {
                        if v.get("items").and_then(|x| x.as_array()).is_some() {
                            data = Some(v);
                            break;
                        }
                    }
                    if attempt == 0 {
                        tokio::time::sleep(Duration::from_millis(250)).await;
                    }
                }
                (page, data)
            });
        }

        let mut pages: Vec<(usize, Option<Value>)> = Vec::with_capacity(last_page);
        while let Some(res) = set.join_next().await {
            if let Ok(pair) = res {
                pages.push(pair);
            }
        }
        pages.sort_by_key(|(page, _)| *page);
        for (_, data) in pages {
            if let Some(data) = data {
                push_items(&data, &mut out, &mut seen);
            }
        }
        out
    }

    pub async fn search_vod(&self, client: &Client, query: &str) -> Vec<MediaItem> {
        if !self.is_ready() || query.trim().is_empty() {
            return vec![];
        }
        let q = query.trim();
        let (r1, r2) = tokio::join!(
            self.call(client, "search", json!({"value": q, "pageNum": 1}), 14),
            self.call(client, "catalogPage", json!({"query": q, "page": 1}), 14),
        );
        let mut out = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for res in [r1, r2] {
            if let Ok(data) = res {
                if let Some(arr) = data.get("items").and_then(|v| v.as_array()) {
                    for m in arr {
                        if let Some(item) = map_magis_vod(m, "movies") {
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

    pub async fn load_series_episodes(&self, client: &Client, cid: &str) -> Vec<SeriesEpisode> {
        let Ok(detail) = self.call(client, "detail", json!({"contentId": cid}), 20).await else {
            return vec![];
        };
        let mut out: Vec<SeriesEpisode> = Vec::new();
        let mut seen_keys: HashSet<(i32, i32)> = HashSet::new();
        let as_i32 = |v: &Value| -> Option<i32> {
            v.as_i64()
                .map(|n| n as i32)
                .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i32>().ok()))
        };
        let add_ep = |out: &mut Vec<SeriesEpisode>,
                      seen_keys: &mut HashSet<(i32, i32)>,
                      ep: &Value,
                      default_season: i32,
                      season_override: Option<i32>,
                      series_ref: &str| {
            let ep_id = ep
                .get("contentId")
                .or_else(|| ep.get("id"))
                .and_then(|v| {
                    v.as_str()
                        .map(|s| s.to_string())
                        .or_else(|| v.as_i64().map(|n| n.to_string()))
                })
                .unwrap_or_default();
            if ep_id.is_empty() {
                return;
            }
            let season = season_override
                .or_else(|| ep.get("season").or_else(|| ep.get("seasonNum")).and_then(as_i32))
                .unwrap_or(default_season);
            let num = ep
                .get("episode")
                .or_else(|| ep.get("episodeNumber"))
                .or_else(|| ep.get("episodeIndex"))
                .or_else(|| ep.get("number"))
                .and_then(as_i32)
                .unwrap_or_else(|| {
                    out.iter()
                        .filter(|e| e.season == season)
                        .map(|e| e.episode)
                        .max()
                        .unwrap_or(0)
                        + 1
                });
            if !seen_keys.insert((season, num)) {
                return;
            }
            let title = ep
                .get("title")
                .or_else(|| ep.get("name"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| format!("Episodio {}", num));
            out.push(SeriesEpisode {
                id: ep_id.clone(),
                title,
                season,
                episode: num,
                stream_url: String::new(),
                still_url: ep
                    .get("picture")
                    .or_else(|| ep.get("poster"))
                    .or_else(|| ep.get("still"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
                overview: ep
                    .get("synopsis")
                    .or_else(|| ep.get("description"))
                    .or_else(|| ep.get("overview"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
                lamovie_ep_path: None,
                backend_content_id: Some(ep_id),
                backend_series_id: Some(series_ref.to_string()),
            });
        };

        let seasons_arr = detail
            .get("seasons")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let is_mz = cid.starts_with("mz_");
        let has_dict_seasons = seasons_arr.iter().any(|s| s.is_object());
        let mut int_seasons: Vec<i32> = Vec::new();
        for s in &seasons_arr {
            if let Some(n) = as_i32(s) {
                if n >= 1 && !int_seasons.contains(&n) {
                    int_seasons.push(n);
                }
            }
        }
        let top_episodes = |detail: &Value| -> Vec<Value> {
            detail
                .get("episodes")
                .or_else(|| detail.get("episodeList"))
                .or_else(|| detail.get("items"))
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default()
        };

        if is_mz || (!has_dict_seasons && !int_seasons.is_empty()) {
            // MovieZone catalog series expose numbered seasons. `detail` only
            // includes the first season, so fetch every reported season.
            if int_seasons.is_empty() {
                for ep in top_episodes(&detail) {
                    add_ep(&mut out, &mut seen_keys, &ep, 1, None, cid);
                }
            } else {
                for s_num in int_seasons {
                    if let Ok(s_data) = self
                        .call(client, "catalogEpisodes", json!({"contentId": cid, "season": s_num}), 18)
                        .await
                    {
                        if let Some(arr) = s_data
                            .get("episodes")
                            .or_else(|| s_data.get("items"))
                            .and_then(|v| v.as_array())
                        {
                            for ep in arr {
                                add_ep(&mut out, &mut seen_keys, ep, s_num, Some(s_num), cid);
                            }
                        }
                    }
                }
            }
        } else if has_dict_seasons {
            // Hex-ID Magis series: each entry in `seasons` is itself a
            // content ID. Its `detail` response holds that season's episodes,
            // and resolution needs the season ID as `seriesContentId`.
            let mut used_nums: HashSet<i32> = HashSet::new();
            for s in &seasons_arr {
                let Some(obj) = s.as_object() else {
                    continue;
                };
                let Some(sid) = obj
                    .get("id")
                    .or_else(|| obj.get("contentId"))
                    .and_then(|v| {
                        v.as_str()
                            .map(|x| x.trim().to_string())
                            .or_else(|| v.as_i64().map(|n| n.to_string()))
                    })
                    .filter(|x| !x.is_empty())
                else {
                    continue;
                };
                let raw_num = obj
                    .get("number")
                    .or_else(|| obj.get("season"))
                    .or_else(|| obj.get("seasonNum"))
                    .and_then(as_i32)
                    .filter(|n| *n >= 1)
                    .unwrap_or(1);
                // Some packs repeat a season number (e.g. two "Temporada 2"
                // entries). Keep each entry distinct instead of merging them.
                let mut s_num = raw_num;
                while used_nums.contains(&s_num) {
                    s_num += 1;
                }
                used_nums.insert(s_num);

                let mut eps = Vec::new();
                if let Ok(sd) = self
                    .call(client, "detail", json!({"contentId": sid}), 20)
                    .await
                {
                    eps = top_episodes(&sd);
                }
                if eps.is_empty() {
                    if let Some(inline) = obj.get("episodes").and_then(|v| v.as_array()) {
                        eps = inline.clone();
                    }
                }
                for ep in &eps {
                    add_ep(&mut out, &mut seen_keys, ep, s_num, Some(s_num), &sid);
                }
            }
            if out.is_empty() {
                for ep in top_episodes(&detail) {
                    add_ep(&mut out, &mut seen_keys, &ep, 1, None, cid);
                }
            }
        } else {
            let default_season = detail
                .get("item")
                .and_then(|i| i.get("season"))
                .and_then(as_i32)
                .unwrap_or(1);
            for ep in top_episodes(&detail) {
                add_ep(&mut out, &mut seen_keys, &ep, default_season, None, cid);
            }
        }

        out.sort_by_key(|e| (e.season, e.episode));
        out
    }

    pub async fn resolve_vod(
        &self,
        client: &Client,
        content_id: &str,
        series_id: Option<&str>,
        title: &str,
        episode_num: Option<i32>,
    ) -> Result<StreamServer, String> {
        self.resolve_vod_with_quality(client, content_id, series_id, title, episode_num, "1080")
            .await
    }

    pub async fn resolve_vod_with_quality(
        &self,
        client: &Client,
        content_id: &str,
        series_id: Option<&str>,
        title: &str,
        episode_num: Option<i32>,
        quality: &str,
    ) -> Result<StreamServer, String> {
        let q = match quality {
            "480" | "720" | "1080" => quality,
            _ => "1080",
        };
        let mut payload = json!({
            "contentId": content_id,
            "title": title,
            "quality": q,
        });
        if let Some(sid) = series_id {
            payload["seriesContentId"] = json!(sid);
        }
        if let Some(en) = episode_num {
            payload["episodeNumber"] = json!(en);
        }
        let data = self.call(client, "resolve", payload, 25).await?;
        if data.get("returnValue").and_then(|v| v.as_bool()) == Some(false) {
            return Err(data
                .get("errorText")
                .and_then(|v| v.as_str())
                .unwrap_or("No se pudo resolver el video en Magis")
                .to_string());
        }
        let direct_url = data
            .get("url")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let proxy_url = data
            .get("proxyPath")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let chosen = if direct_url.starts_with("http") {
            direct_url
        } else if proxy_url.starts_with("http") {
            proxy_url
        } else {
            return Err("No se pudo resolver stream en Magis".to_string());
        };
        let mut headers = HashMap::new();
        if let Some(obj) = data.get("headers").and_then(|v| v.as_object()) {
            for (k, v) in obj {
                if let Some(s) = v.as_str() {
                    headers.insert(k.clone(), s.to_string());
                }
            }
        }
        Ok(StreamServer {
            id: format!("magis_vod_{}_{}", content_id, q),
            label: format!("Super TV / Magis {}p (Latino)", q),
            language: "Latino".to_string(),
            stream_url: chosen,
            http_headers: headers,
            verified: true,
        })
    }

    pub async fn resolve_by_title(
        &self,
        client: &Client,
        title: &str,
        expected_year: Option<&str>,
        is_series: bool,
        season: i32,
        episode: i32,
    ) -> Option<StreamServer> {
        if !self.is_ready() {
            return None;
        }
        let clean = title.split('(').next().unwrap_or(title).trim();
        let data = self
            .call(client, "search", json!({"value": clean, "pageNum": 1}), 15)
            .await
            .ok()?;
        let arr = data.get("items").and_then(|v| v.as_array())?;
        let target_norm = norm_search(clean);
        let want_yr = expected_year.and_then(|y| y.get(..4)).and_then(|y| y.parse::<i32>().ok());
        let matched = arr.iter().find(|m| {
            let ct = m
                .get("title")
                .or_else(|| m.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let ct_clean = ct.split('(').next().unwrap_or(ct).trim();
            let cn = norm_search(ct_clean);
            if cn.is_empty() || cn != target_norm {
                return false;
            }
            if let Some(wy) = want_yr {
                let cy = m
                    .get("year")
                    .or_else(|| m.get("releaseDate"))
                    .and_then(|v| {
                        v.as_i64()
                            .map(|n| n as i32)
                            .or_else(|| v.as_str().and_then(|s| s.get(..4)).and_then(|s| s.parse().ok()))
                    });
                if let Some(cy_val) = cy {
                    if (wy - cy_val).abs() > 1 {
                        return false;
                    }
                }
            }
            true
        })?;
        let cid = matched
            .get("contentId")
            .or_else(|| matched.get("id"))
            .and_then(|v| v.as_str().map(|s| s.to_string()).or_else(|| v.as_i64().map(|n| n.to_string())))?;

        if !is_series {
            return self.resolve_vod(client, &cid, None, clean, None).await.ok();
        }
        let eps = self.load_series_episodes(client, &cid).await;
        let ep = eps
            .iter()
            .find(|e| e.season == season && e.episode == episode)
            .or_else(|| eps.first())?;
        let series_ref = ep.backend_series_id.as_deref().unwrap_or(&cid);
        self.resolve_vod(
            client,
            ep.backend_content_id.as_deref().unwrap_or(&ep.id),
            Some(series_ref),
            clean,
            Some(ep.episode),
        )
        .await
        .ok()
    }
}

fn map_magis_vod(m: &Value, default_root: &str) -> Option<MediaItem> {
    let cid = m
        .get("contentId")
        .or_else(|| m.get("id"))
        .and_then(|v| v.as_str().map(|s| s.to_string()).or_else(|| v.as_i64().map(|n| n.to_string())))?;
    let title = m
        .get("title")
        .or_else(|| m.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if title.is_empty() || is_placeholder_title(&title) {
        return None;
    }
    let release_date = normalize_release_date(
        m.get("releaseDate")
            .or_else(|| m.get("release_date"))
            .or_else(|| m.get("first_air_date"))
            .and_then(|v| v.as_str()),
    );
    let mut year = m
        .get("year")
        .and_then(|v| v.as_str().map(|s| s.trim().to_string()).or_else(|| v.as_i64().map(|n| n.to_string())))
        .filter(|s| !s.is_empty() && s != "—" && s != "-");
    if year.is_none() {
        if let Some(d) = release_date.as_deref() {
            if let Some(y) = d.get(..4).filter(|s| s.chars().all(|c| c.is_ascii_digit())) {
                year = Some(y.to_string());
            }
        }
    }
    if is_unreleased_date(release_date.as_deref(), year.as_deref()) {
        return None;
    }
    let kind_str = format!(
        "{} {} {} {}",
        m.get("kind").and_then(|v| v.as_str()).unwrap_or(""),
        m.get("type").and_then(|v| v.as_str()).unwrap_or(""),
        m.get("contentType").and_then(|v| v.as_str()).unwrap_or(""),
        default_root
    )
    .to_lowercase();
    let is_series = kind_str.contains("serie")
        || kind_str.contains("tvshow")
        || kind_str.contains("drama")
        || kind_str.contains("novela")
        || cid.starts_with("mz_tvshows_")
        || cid.starts_with("mz_animes_");
    let poster = m
        .get("poster")
        .or_else(|| m.get("cover"))
        .or_else(|| m.get("image"))
        .and_then(|v| v.as_str())
        .filter(|s| s.starts_with("http"))
        .map(|s| s.to_string());
    let backdrop = m
        .get("backdrop")
        .or_else(|| m.get("background"))
        .or_else(|| m.get("banner"))
        .and_then(|v| v.as_str())
        .filter(|s| s.starts_with("http"))
        .map(|s| s.to_string())
        .or_else(|| poster.clone());
    let group = m
        .get("row")
        .or_else(|| m.get("category"))
        .or_else(|| m.get("genre"))
        .or_else(|| m.get("group"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(if default_root == "animes" || default_root == "anime" {
            "Magis · Anime"
        } else if default_root == "kids" {
            "Magis · Kids"
        } else if is_series {
            "Magis · Series"
        } else {
            "Magis · Películas"
        })
        .to_string();

    let is_anime = default_root == "animes"
        || default_root == "anime"
        || cid.starts_with("mz_animes_")
        || detect_anime(&title, &group);
    let is_kids = !is_anime && (default_root == "kids" || detect_kids(&title, &group));

    let original_title = m
        .get("originalTitle")
        .or_else(|| m.get("original_title"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case(&title))
        .map(|s| s.to_string());

    Some(MediaItem {
        id: format!("magis_{}", cid),
        title,
        original_title,
        kind: if is_series { "series".to_string() } else { "movie".to_string() },
        source_id: MAGIS_SOURCE_ID.to_string(),
        source_name: "Super TV".to_string(),
        poster_url: poster,
        backdrop_url: backdrop,
        description: m.get("synopsis").or_else(|| m.get("description")).or_else(|| m.get("plot")).and_then(|v| v.as_str()).map(|s| s.to_string()),
        rating: m.get("score").or_else(|| m.get("rating")).and_then(|v| v.as_str().map(|s| s.to_string()).or_else(|| v.as_f64().map(|n| format!("{:.1}", n)))),
        year,
        release_date,
        group: Some(group),
        stream_url: None,
        http_headers: HashMap::new(),
        tmdb_id: None,
        imdb_id: None,
        xtream_series_id: None,
        lamovie_slug: None,
        backend_content_id: Some(cid),
        is_backend_item: true,
        is_anime,
        is_kids,
    })
}

async fn call_raw(
    client: &Client,
    port: u16,
    token: &str,
    method: &str,
    payload: Value,
    timeout_sec: u64,
) -> Result<Value, String> {
    let q = urlencoding::encode(&payload.to_string()).into_owned();
    let url = format!("http://127.0.0.1:{}/{}/{}?q={}", port, token, method, q);
    let resp = client
        .get(&url)
        .timeout(Duration::from_secs(timeout_sec))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    resp.json::<Value>().await.map_err(|e| e.to_string())
}

fn pick_free_port() -> Option<u16> {
    TcpListener::bind("127.0.0.1:0")
        .ok()
        .and_then(|l| l.local_addr().ok())
        .map(|a| a.port())
}

fn find_service_dir() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    let env_dir = crate::env_config::get("XUPER_SERVICE_DIR", "");
    if !env_dir.is_empty() {
        candidates.push(PathBuf::from(env_dir));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("service"));
            candidates.push(dir.join("resources").join("service"));
        }
    }
    let profile = std::env::var("USERPROFILE").unwrap_or_default();
    if !profile.is_empty() {
        candidates.push(PathBuf::from(&profile).join(r"Desktop\XuperTV-3.1.96-PC\data\resources\app\service"));
    }
    candidates.into_iter().find(|d| d.join("index.js").exists())
}

fn find_userdata_dir() -> Option<PathBuf> {
    let appdata = std::env::var("APPDATA").ok()?;
    for name in ["Super TV", "XuperTV 3.1.96", "XuperTV"] {
        let p = PathBuf::from(&appdata).join(name);
        if p.exists() {
            return Some(p);
        }
    }
    None
}
