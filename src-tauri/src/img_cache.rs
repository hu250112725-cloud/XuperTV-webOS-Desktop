use once_cell::sync::Lazy;
use reqwest::Client;
use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, VecDeque};
use std::hash::{Hash, Hasher};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;

const MAX_CACHE_BYTES: u64 = 120 * 1024 * 1024; // 120 MB cap (~6,000-8,000 compressed WebP posters)
const MAX_RAM_ENTRIES: usize = 2000;
const MAX_RAM_BYTES: usize = 64 * 1024 * 1024;
const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;
/// Downloads at most this big are sent to the page as-is; WebP compression for the disk
/// cache then runs in the background instead of delaying the first paint.
const FAST_PATH_BYTES: usize = 220 * 1024;
static FETCH_SLOTS: Semaphore = Semaphore::const_new(16);
const FAILED_TTL_SECS: u64 = 600; // 10 min negative cache for dead poster URLs
const EDGE_IMG_PROXY: &str = "https://supertv-v3-worker.supertv-jeremy.workers.dev/api/img";

/// In-memory cache with oldest-first eviction, bounded by entries and bytes.
#[derive(Default)]
struct RamCache {
    map: HashMap<String, (Vec<u8>, &'static str)>,
    order: VecDeque<String>,
    bytes: usize,
}

static RAM_CACHE: Lazy<Mutex<RamCache>> = Lazy::new(|| Mutex::new(RamCache::default()));
static FAILED_CACHE: Lazy<Mutex<HashMap<String, Instant>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static COMPRESS_SEMAPHORE: Lazy<Semaphore> = Lazy::new(|| Semaphore::new(4));
type KeyLock = Arc<tokio::sync::Mutex<()>>;
static IN_FLIGHT: Lazy<Mutex<HashMap<String, KeyLock>>> = Lazy::new(|| Mutex::new(HashMap::new()));

pub fn img_cache_dir() -> PathBuf {
    let base = dirs::data_local_dir().unwrap_or_else(std::env::temp_dir);
    let dir = base.join("SuperTV-Tauri").join("img_cache");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn cache_key(url: &str, max_width: u32) -> String {
    let mut h = DefaultHasher::new();
    url.hash(&mut h);
    format!("{:016x}_w{}.webp", h.finish(), max_width)
}

fn guess_mime(url: &str, bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
        return "image/png";
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return "image/jpeg";
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return "image/webp";
    }
    if bytes.starts_with(b"GIF8") {
        return "image/gif";
    }
    if bytes.starts_with(b"<svg") || bytes.starts_with(b"<?xml") || url.to_lowercase().ends_with(".svg") {
        return "image/svg+xml";
    }
    "image/jpeg"
}

fn compress_to_webp(bytes: &[u8], orig_mime: &'static str, max_width: u32) -> Option<Vec<u8>> {
    if orig_mime == "image/svg+xml" || orig_mime == "image/gif" {
        return None;
    }
    if orig_mime == "image/webp" && bytes.len() <= 35 * 1024 {
        return None;
    }
    let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes)).with_guessed_format().ok()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(64 * 1024 * 1024);
    reader.limits(limits);
    let mut img = reader.decode().ok()?;
    let mut resized = false;
    if max_width >= 120 && img.width() > max_width {
        let target_h = ((img.height() as u64 * max_width as u64) / img.width().max(1) as u64).max(1) as u32;
        img = img.resize(max_width, target_h, image::imageops::FilterType::Triangle);
        resized = true;
    }
    let quality = if max_width <= 400 { 76.0 } else { 78.0 };
    let encoder = webp::Encoder::from_image(&img).ok()?;
    let webp_bytes = encoder.encode(quality).to_vec();
    if !webp_bytes.is_empty() && (resized || webp_bytes.len() < bytes.len()) {
        Some(webp_bytes)
    } else {
        None
    }
}

fn ram_insert(key: String, bytes: &[u8], mime: &'static str) {
    if bytes.len() > 512 * 1024 {
        return; // only keep lightweight posters/logos in RAM
    }
    if let Ok(mut cache) = RAM_CACHE.lock() {
        if let Some((old, _)) = cache.map.remove(&key) {
            cache.bytes -= old.len();
            cache.order.retain(|k| k != &key);
        }
        while cache.map.len() >= MAX_RAM_ENTRIES || cache.bytes + bytes.len() > MAX_RAM_BYTES {
            let Some(oldest) = cache.order.pop_front() else { break };
            if let Some((old, _)) = cache.map.remove(&oldest) {
                cache.bytes -= old.len();
            }
        }
        cache.bytes += bytes.len();
        cache.order.push_back(key.clone());
        cache.map.insert(key, (bytes.to_vec(), mime));
    }
}

fn ram_get(key: &str) -> Option<(Vec<u8>, &'static str)> {
    RAM_CACHE.lock().ok().and_then(|c| c.map.get(key).cloned())
}

fn remember_failure(key: String) {
    if let Ok(mut f) = FAILED_CACHE.lock() {
        if f.len() > 1500 {
            f.clear();
        }
        f.insert(key, Instant::now());
    }
}

/// TMDB serves every image in several fixed widths. Asking for the smallest one that
/// still covers the requested width avoids downloading 500px–original files for a
/// 260px card (often 3–10× fewer bytes). Never upsizes; other hosts are untouched.
fn tmdb_sized_url(url: &str, max_width: u32) -> Option<String> {
    const SIZES: [(u32, &str); 5] = [(185, "w185"), (342, "w342"), (500, "w500"), (780, "w780"), (1280, "w1280")];
    let rest = url
        .strip_prefix("https://image.tmdb.org/t/p/")
        .or_else(|| url.strip_prefix("http://image.tmdb.org/t/p/"))?;
    let (size, file) = rest.split_once('/')?;
    if file.is_empty() || file.contains('/') {
        return None;
    }
    let current = if size == "original" {
        u32::MAX
    } else {
        size.strip_prefix('w')?.parse::<u32>().ok()?
    };
    let (want, label) = SIZES.iter().copied().find(|(w, _)| *w >= max_width)?;
    (want < current).then(|| format!("https://image.tmdb.org/t/p/{label}/{file}"))
}

fn compress_for_cache(raw: &[u8], mime: &'static str, max_width: u32) -> (Vec<u8>, &'static str) {
    match compress_to_webp(raw, mime, max_width) {
        Some(webp) => (webp, "image/webp"),
        None => (raw.to_vec(), mime),
    }
}

// Only public, unsigned HTTP poster paths may be sent to the external fallback.
fn can_proxy_image(raw: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(raw) else { return false };
    let Some(host) = url.domain() else { return false };
    let host = host.trim_end_matches('.');
    url.scheme() == "http" && url.username().is_empty() && url.password().is_none()
        && url.query().is_none() && url.fragment().is_none() && host.contains('.')
        && ![".local", ".localhost", ".internal", ".lan", ".home"].iter().any(|suffix| host.ends_with(suffix))
        && !url.path().to_ascii_lowercase().contains("%2f")
        && !url.path_segments().into_iter().flatten().any(|part| {
            matches!(part.to_ascii_lowercase().as_str(), "movie" | "live" | "series" | "stream")
        })
}

async fn fetch_bytes(client: &Client, url: &str) -> Result<Vec<u8>, String> {
    let mut resp = client
        .get(url)
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    if resp.content_length().is_some_and(|n| n > MAX_IMAGE_BYTES as u64) {
        return Err("Imagen demasiado grande".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|_| "No se pudo leer la imagen")? {
        if chunk.len() > MAX_IMAGE_BYTES - bytes.len() {
            return Err("Imagen demasiado grande".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.is_empty() {
        return Err("Imagen vacía o demasiado grande".to_string());
    }
    Ok(bytes)
}

pub async fn get_or_fetch_image(
    client: &Client,
    url: &str,
    max_width: u32,
) -> Result<(Vec<u8>, &'static str), String> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("URL inválida".to_string());
    }
    let max_width = if max_width == 0 { 260 } else { max_width.clamp(120, 1280) };
    let key = cache_key(url, max_width);

    // 1. Instant RAM hit (<0.1ms)
    if let Some(hit) = ram_get(&key) {
        return Ok(hit);
    }

    // 2. Negative cache hit (avoid stalling scroll on dead poster URLs)
    if let Ok(failed) = FAILED_CACHE.lock() {
        if let Some(ts) = failed.get(&key) {
            if ts.elapsed() < Duration::from_secs(FAILED_TTL_SECS) {
                return Err("Cached failure".to_string());
            }
        }
    }

    // 3. Disk cache hit
    let path = img_cache_dir().join(&key);
    if let Ok(bytes) = tokio::fs::read(&path).await {
        if !bytes.is_empty() {
            let mime = guess_mime(url, &bytes);
            ram_insert(key, &bytes, mime);
            return Ok((bytes, mime));
        }
    }

    // 4. Network. Cards that show the same poster share one download.
    let key_lock = {
        let mut inflight = IN_FLIGHT.lock().map_err(|_| "Cola cerrada")?;
        inflight.entry(key.clone()).or_default().clone()
    };
    let _same_key = key_lock.lock().await;
    let result = fetch_and_store(client, url, &key, &path, max_width).await;
    if let Ok(mut inflight) = IN_FLIGHT.lock() {
        if Arc::strong_count(&key_lock) <= 2 {
            inflight.remove(&key);
        }
    }
    result
}

async fn fetch_and_store(
    client: &Client,
    url: &str,
    key: &str,
    path: &std::path::Path,
    max_width: u32,
) -> Result<(Vec<u8>, &'static str), String> {
    if let Some(hit) = ram_get(key) {
        return Ok(hit); // another card finished this download while we waited
    }
    let _fetch = FETCH_SLOTS.acquire().await.map_err(|_| "Cola cerrada")?;

    // Smaller TMDB rendition first; the original URL is still tried if it fails.
    let sized = tmdb_sized_url(url, max_width);
    let mut fetched = match &sized {
        Some(small) => fetch_bytes(client, small).await,
        None => Err(String::new()),
    };
    if fetched.is_err() {
        fetched = fetch_bytes(client, url).await;
    }
    let raw_bytes = match fetched {
        Ok(b) => b,
        Err(first_err) => {
            // Fallback to the Cloudflare Edge image proxy for flaky http:// hosts.
            let proxied = can_proxy_image(url)
                .then(|| format!("{}?url={}", EDGE_IMG_PROXY, urlencoding::encode(url)));
            match proxied {
                Some(p) => match fetch_bytes(client, &p).await {
                    Ok(b) => b,
                    Err(_) => {
                        remember_failure(key.to_string());
                        return Err(first_err);
                    }
                },
                None => {
                    remember_failure(key.to_string());
                    return Err(first_err);
                }
            }
        }
    };
    drop(_fetch);

    let orig_mime = guess_mime(url, &raw_bytes);
    let path = path.to_path_buf();
    let key = key.to_string();

    // Fast path: a small, browser-ready file goes straight to the page; the smaller WebP
    // copy is made for the disk cache afterwards, off the critical path.
    if raw_bytes.len() <= FAST_PATH_BYTES && matches!(orig_mime, "image/jpeg" | "image/png" | "image/webp") {
        ram_insert(key.clone(), &raw_bytes, orig_mime);
        let raw = raw_bytes.clone();
        tauri::async_runtime::spawn(async move {
            let Ok(permit) = COMPRESS_SEMAPHORE.acquire().await else { return };
            let done = tokio::task::spawn_blocking(move || {
                let _permit = permit;
                compress_for_cache(&raw, orig_mime, max_width)
            })
            .await;
            if let Ok((bytes, mime)) = done {
                ram_insert(key, &bytes, mime);
                let _ = tokio::fs::write(&path, &bytes).await;
            }
        });
        return Ok((raw_bytes, orig_mime));
    }

    let permit = COMPRESS_SEMAPHORE.acquire().await.map_err(|_| "Compresión cerrada")?;
    let (bytes, mime) = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        compress_for_cache(&raw_bytes, orig_mime, max_width)
    })
    .await
    .map_err(|_| "No se pudo procesar la imagen")?;
    ram_insert(key, &bytes, mime);
    let _ = tokio::fs::write(&path, &bytes).await;
    Ok((bytes, mime))
}

/// Prunes oldest cached images in background if disk cache exceeds MAX_CACHE_BYTES.
pub fn prune_cache_if_needed() {
    tokio::task::spawn_blocking(|| {
        let dir = img_cache_dir();
        let Ok(rd) = std::fs::read_dir(&dir) else { return };
        let mut entries: Vec<(PathBuf, u64, std::time::SystemTime)> = Vec::new();
        let mut total: u64 = 0;
        for entry in rd.flatten() {
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    let path = entry.path();
                    // Files without the `.webp` cache suffix come from the legacy
                    // key format and are unreachable with the current cache_key().
                    if path.extension().and_then(|e| e.to_str()) != Some("webp") {
                        let _ = std::fs::remove_file(&path);
                        continue;
                    }
                    let len = meta.len();
                    total += len;
                    let mtime = meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH);
                    entries.push((path, len, mtime));
                }
            }
        }
        if total <= MAX_CACHE_BYTES {
            return;
        }
        entries.sort_by_key(|e| e.2);
        let target = MAX_CACHE_BYTES * 3 / 4;
        for (p, len, _) in entries {
            if total <= target {
                break;
            }
            if std::fs::remove_file(p).is_ok() {
                total = total.saturating_sub(len);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tmdb_requests_the_smallest_rendition_that_fits() {
        use super::tmdb_sized_url;
        let p = "https://image.tmdb.org/t/p/w500/abc.jpg";
        assert_eq!(tmdb_sized_url(p, 260).as_deref(), Some("https://image.tmdb.org/t/p/w342/abc.jpg"));
        assert_eq!(tmdb_sized_url(p, 160).as_deref(), Some("https://image.tmdb.org/t/p/w185/abc.jpg"));
        assert_eq!(tmdb_sized_url("https://image.tmdb.org/t/p/original/x.png", 400).as_deref(), Some("https://image.tmdb.org/t/p/w500/x.png"));
        assert_eq!(tmdb_sized_url(p, 500), None); // already the right size
        assert_eq!(tmdb_sized_url("https://image.tmdb.org/t/p/w185/abc.jpg", 260), None); // never upsizes
        assert_eq!(tmdb_sized_url("https://example.com/t/p/w500/abc.jpg", 260), None);
        assert_eq!(tmdb_sized_url("https://image.tmdb.org/t/p/w500/a/b.jpg", 260), None);
    }

    #[test]
    fn ram_cache_evicts_oldest_first() {
        use super::{ram_get, ram_insert};
        ram_insert("evict-a".into(), &[1; 8], "image/webp");
        ram_insert("evict-b".into(), &[2; 8], "image/webp");
        ram_insert("evict-a".into(), &[3; 8], "image/webp"); // re-insert replaces, no double count
        assert_eq!(ram_get("evict-a").unwrap().0, vec![3; 8]);
        assert!(ram_get("evict-b").is_some());
    }

    #[test]
    fn image_fallback_excludes_sensitive_and_local_links() {
        assert!(can_proxy_image("http://images.example.org/logos/banner.jpg"));
        for value in ["http://localhost/a", "http://127.0.0.1/a", "http://[::1]/a",
                      "http://user:pass@example.org/a", "http://example.org/a?key=x",
                      "http://example.org/movie/a/b/c", "http://files.local/image"] {
            assert!(!can_proxy_image(value));
        }
    }

    #[tokio::test]
    async fn declared_oversize_is_rejected_before_body() {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/test", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut conn, _) = listener.accept().unwrap();
            conn.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
            for line in BufReader::new(&conn).lines() {
                if line.unwrap().is_empty() { break; }
            }
            let _ = conn.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 8388609\r\n\r\n");
        });
        let client = Client::builder().no_proxy().build().unwrap();
        assert_eq!(fetch_bytes(&client, &url).await.unwrap_err(), "Imagen demasiado grande");
        server.join().unwrap();
    }
}

#[test]
fn compressed_poster_keeps_aspect_ratio_and_transparency() {
    let mut input = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgba8(520, 780).write_to(&mut input, image::ImageFormat::Png).unwrap();
    let bytes = compress_to_webp(input.get_ref(), "image/png", 260).unwrap();
    let img = image::load_from_memory(&bytes).unwrap();
    assert_eq!((img.width(), img.height()), (260,390));
    assert_eq!(img.to_rgba8().get_pixel(0,0)[3], 0);
}
