use super::{Client, DownloadTracker, Duration, Instant, Ordering};
use std::path::Path;
use tokio::io::AsyncWriteExt;

fn byte_range(range: Option<&str>, offset: u64, length: u64) -> Option<(u64, u64)> {
    let (span, total) = range?.strip_prefix("bytes ")?.split_once('/')?;
    let (start, end) = span.split_once('-')?;
    let total = total.parse::<u64>().ok()?;
    let end = end.parse::<u64>().ok()?.checked_add(1)?;
    (start.parse::<u64>().ok()? == offset
        && offset < end
        && end <= total
        && (length == 0 || end - offset == length))
        .then_some((end, total))
}

fn status(t: &DownloadTracker, message: String) {
    if let Ok(mut st) = t.status.lock() {
        *st = message;
    }
}

async fn cancelled(t: &DownloadTracker) {
    while !t.cancel.load(Ordering::Relaxed) {
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

async fn retry(
    t: &DownloadTracker,
    n: &mut u32,
    why: &str,
    after: Option<u64>,
) -> Result<(), String> {
    if *n >= 6 {
        return Err(format!(
            "{why}. Se conservaron los datos descargados. Reanuda desde Offline."
        ));
    }
    *n += 1;
    let delay = (1u64 << (*n - 1)).min(16).max(after.unwrap_or(0));
    if delay > 120 {
        return Err(format!(
            "{why}. El servidor pide esperar {delay} s. Reanuda más tarde."
        ));
    }
    let mb = t.downloaded_bytes.load(Ordering::Relaxed) as f64 / 1048576.;
    status(
        t,
        format!("{why} · {mb:.1} MB · intento {n}/6 en {delay} s"),
    );
    tokio::select! {
        _=cancelled(t)=>Err("Descarga pausada".into()),
        _=tokio::time::sleep(Duration::from_secs(delay))=>Ok(())
    }
}

#[cfg(windows)]
pub(super) fn available_bytes(path: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetDiskFreeSpaceExW(
            dir: *const u16,
            available: *mut u64,
            total: *mut u64,
            free: *mut u64,
        ) -> i32;
    }
    let dir: Vec<u16> = path
        .parent()?
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    let mut available = 0;
    // NUL-terminated directory and a writable u64 live for the duration of the call.
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            dir.as_ptr(),
            &mut available,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    (ok != 0).then_some(available)
}

#[cfg(not(windows))]
pub(super) fn available_bytes(_: &Path) -> Option<u64> {
    None
}

fn check_space(available: Option<u64>, remaining: u64) -> Result<(), String> {
    if let Some(free) = available {
        if free < remaining {
            return Err(format!(
                "Espacio insuficiente. Faltan {:.1} MB para completar el vídeo.",
                (remaining - free) as f64 / 1048576.
            ));
        }
    }
    Ok(())
}

#[test]
fn resume_counts_remaining_only() {
    assert!(check_space(Some(5), 5).is_ok());
    assert!(check_space(Some(4), 5).is_err());
}

const RANGE_CHUNK: u64 = 8 * 1024 * 1024;
// Tests use tiny files, so any progress counts there.
const PROGRESS_RESETS_RETRIES: u64 = if cfg!(test) { 1 } else { 256 * 1024 };

pub(super) async fn transfer(
    client: &Client,
    url: &str,
    headers: &[(String, String)],
    path: &Path,
    t: &DownloadTracker,
    mut checkpoint: impl FnMut(u64, u64),
) -> Result<u64, String> {
    let mut failures = 0;
    let mut last_save = Instant::now();
    let mut last_ui = None;
    let mut speed_start = Instant::now();
    let mut baseline = t.downloaded_bytes.load(Ordering::Relaxed);
    let mut speed = 0.;
    let mut validator = None;
    // Some servers drop long connections every few MB. After the first drop the file is
    // fetched in bounded ranges, each short enough to finish before the server cuts it.
    let mut chunked = false;
    loop {
        if t.cancel.load(Ordering::Relaxed) {
            return Err("Descarga pausada".into());
        }
        let offset = t.downloaded_bytes.load(Ordering::Relaxed);
        let mut request = client
            .get(url)
            .timeout(Duration::from_secs(21600))
            .header("Accept-Encoding", "identity");
        for (key, value) in headers {
            if !["range", "if-range", "accept-encoding"]
                .iter()
                .any(|k| key.eq_ignore_ascii_case(k))
            {
                request = request.header(key.as_str(), value.as_str());
            }
        }
        if offset > 0 || chunked {
            let range = if chunked {
                format!("bytes={offset}-{}", offset + RANGE_CHUNK - 1)
            } else {
                format!("bytes={offset}-")
            };
            request = request.header("Range", range);
            if let Some(tag) = &validator {
                request = request.header("If-Range", tag);
            }
            if offset > 0 && last_ui.is_none() {
                status(
                    t,
                    format!("Reanudando · {:.1} MB", offset as f64 / 1048576.),
                );
            }
        }
        let sent = tokio::select! {
            _=cancelled(t)=>return Err("Descarga pausada".into()),
            result=tokio::time::timeout(Duration::from_secs(25),request.send())=>result,
        };
        let mut response = match sent {
            Ok(Ok(r)) => r,
            _ => {
                retry(t, &mut failures, "Sin respuesta", None).await?;
                continue;
            }
        };
        let code = response.status();
        if code.is_server_error() || matches!(code.as_u16(), 408 | 429) {
            let delay = response
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok()?.parse().ok());
            drop(response);
            retry(t, &mut failures, &format!("HTTP {}", code.as_u16()), delay).await?;
            continue;
        }
        if !code.is_success() {
            return Err(format!(
                "El servidor rechazó la descarga (HTTP {})",
                code.as_u16()
            ));
        }
        if offset > 0 && code == reqwest::StatusCode::OK {
            return Err("El servidor no permite reanudar o cambió el archivo. Se conservó la parte descargada. Para empezar de cero, bórrala en Offline.".into());
        }
        let mime = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        if mime.contains("mpegurl") || mime.starts_with("text/html") || mime.contains("dash+xml") {
            return Err("Esta fuente no es un archivo directo. Prueba otro servidor.".into());
        }
        let tag = response
            .headers()
            .get("etag")
            .filter(|v| !v.as_bytes().starts_with(b"W/"))
            .cloned();
        if validator.is_some() && tag.is_some() && tag != validator {
            return Err("El servidor cambió el archivo durante la descarga.".into());
        }
        if validator.is_none() {
            validator = tag;
        }
        let len = response.content_length().unwrap_or(0);
        let (end, total) = match code {
            reqwest::StatusCode::PARTIAL_CONTENT => byte_range(
                response
                    .headers()
                    .get("content-range")
                    .and_then(|v| v.to_str().ok()),
                offset,
                len,
            )
            .ok_or("Rango de descarga incorrecto")?,
            reqwest::StatusCode::OK => (len, len),
            _ => return Err("Respuesta de descarga incompleta".into()),
        };
        let expected = t.total_bytes.load(Ordering::Relaxed);
        if expected > 0 && expected != total {
            return Err("El tamaño del archivo cambió al reanudar.".into());
        }
        t.total_bytes.store(total, Ordering::Relaxed);
        if total > 0 {
            check_space(available_bytes(path), total - offset)?;
        }
        let mut file = tokio::fs::OpenOptions::new()
            .create(offset == 0)
            .append(true)
            .open(path)
            .await
            .map_err(|e| e.to_string())?;
        if file.metadata().await.map_err(|e| e.to_string())?.len() != offset {
            return Err("El archivo local cambió durante la descarga.".into());
        }
        let mut cur = offset;
        let mut interrupted = false;
        let mut paused = false;
        let mut cancel = std::pin::pin!(cancelled(t));
        loop {
            let next = tokio::select! {
                _=&mut cancel=>{paused=true;break;},
                result=tokio::time::timeout(Duration::from_secs(45),response.chunk())=>result,
            };
            let chunk = match next {
                Ok(Ok(Some(bytes))) => bytes,
                Ok(Ok(None)) => break,
                _ => {
                    interrupted = true;
                    break;
                }
            };
            if t.cancel.load(Ordering::Relaxed) {
                paused = true;
                break;
            }
            if end > 0 && chunk.len() as u64 > end - cur {
                return Err("El servidor envió más datos de los anunciados.".into());
            }
            file.write_all(&chunk)
                .await
                .map_err(|e| format!("Error de disco: {e}"))?;
            cur += chunk.len() as u64;
            t.downloaded_bytes.store(cur, Ordering::Relaxed);
            let now = Instant::now();
            if last_ui.is_none_or(|last| now.duration_since(last) >= Duration::from_millis(450)) {
                let elapsed = now.duration_since(speed_start).as_secs_f64();
                if elapsed >= 1.0 {
                    speed = (cur - baseline) as f64 / elapsed;
                    baseline = cur;
                    speed_start = now;
                }
                let mut text = if total > 0 {
                    format!("{}%", (cur as f64 * 100. / total as f64).floor() as u64)
                } else {
                    format!("{:.1} MB", cur as f64 / 1048576.)
                };
                if speed > 0. {
                    text += &format!(" · {:.2} MB/s", speed / 1048576.);
                    if total > cur {
                        let seconds = ((total - cur) as f64 / speed).ceil() as u64;
                        text += &format!(" · ~{}:{:02}", seconds / 60, seconds % 60);
                    }
                }
                status(t, text);
                last_ui = Some(now);
            }
            if last_save.elapsed() >= Duration::from_secs(3) {
                checkpoint(cur, total);
                last_save = now;
            }
        }
        file.flush().await.map_err(|e| e.to_string())?;
        drop(file);
        drop(response);
        if paused {
            return Err("Descarga pausada".into());
        }
        if cur == 0 && !interrupted {
            return Err("El servidor no envió datos".into());
        }
        if (total > 0 && cur == total) || (total == 0 && !interrupted) {
            return Ok(cur);
        }
        // A complete bounded 206 is normal pagination, not a dropped connection.
        if end > 0 && cur == end {
            continue;
        }
        if interrupted {
            chunked = true;
        }
        // Only attempts that brought nothing count towards giving up: a server that
        // keeps cutting the connection but lets the file advance is still usable.
        if cur.saturating_sub(offset) >= PROGRESS_RESETS_RETRIES {
            failures = 0;
        }
        retry(
            t,
            &mut failures,
            if interrupted {
                "Se cortó la conexión"
            } else {
                "Respuesta incompleta"
            },
            None,
        )
        .await?;
        last_ui = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;
    #[test]
    fn validate_download_ranges() {
        assert_eq!(
            byte_range(Some("bytes 20-99/100"), 20, 80),
            Some((100, 100))
        );
        assert_eq!(byte_range(Some("bytes 20-89/100"), 20, 70), Some((90, 100)));
        assert_eq!(byte_range(Some("bytes 20-100/100"), 20, 81), None);
        assert_eq!(byte_range(Some("bytes 0-99/100"), 20, 100), None);
        assert_eq!(byte_range(None, 20, 80), None);
    }
    async fn simulate(name: &str, parts: Vec<&'static str>) -> (Result<u64, String>, Vec<u8>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let path = std::env::temp_dir().join(format!(
            "supertv-transfer-{}-{name}-{}",
            std::process::id(),
            rand_id()
        ));
        let task = tokio::spawn(async move {
            for (i, part) in parts.iter().enumerate() {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut req = Vec::new();
                while !req.ends_with(b"\r\n\r\n") {
                    req.push(sock.read_u8().await.unwrap());
                }
                if i > 0 {
                    assert!(String::from_utf8_lossy(&req)
                        .to_lowercase()
                        .contains("range: bytes=3-"));
                }
                sock.write_all(part.as_bytes()).await.unwrap();
            }
        });
        let result = transfer(
            &Client::builder().no_proxy().build().unwrap(),
            &url,
            &[],
            &path,
            &DownloadTracker::default(),
            |_, _| {},
        )
        .await;
        task.await.unwrap();
        let bytes = std::fs::read(&path).unwrap();
        std::fs::remove_file(path).unwrap();
        (result, bytes)
    }
    fn rand_id() -> u64 {
        let mut bytes = [0; 8];
        getrandom::fill(&mut bytes).unwrap();
        u64::from_le_bytes(bytes)
    }
    const CUT: &str = "HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nabc";
    #[tokio::test]
    async fn resumes_after_cut() {
        let(r,b)=simulate("resume",vec![CUT,"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 3-5/6\r\nContent-Length: 3\r\n\r\ndef"]).await;
        assert_eq!(r.unwrap(), 6);
        assert_eq!(b, b"abcdef");
    }
    #[tokio::test]
    async fn ignored_range_keeps_partial() {
        let (r, b) = simulate(
            "ignored",
            vec![CUT, "HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nabcdef"],
        )
        .await;
        assert!(r.is_err());
        assert_eq!(b, b"abc");
    }
    #[tokio::test]
    async fn retry_limit_and_pause() {
        let t = DownloadTracker::default();
        let mut n = 6;
        assert!(retry(&t, &mut n, "error", None).await.is_err());
        t.cancel.store(true, Ordering::Relaxed);
        n = 0;
        assert!(retry(&t, &mut n, "error", None).await.is_err());
    }

    /// Server that honours Range but drops every connection after a few bytes.
    #[tokio::test]
    async fn survives_a_server_that_keeps_cutting_the_connection() {
        let body: Vec<u8> = (0..64u8).collect();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let served = body.clone();
        let server = tokio::spawn(async move {
            let mut ranges = Vec::new();
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { break };
                let mut req = Vec::new();
                while !req.ends_with(b"\r\n\r\n") {
                    req.push(sock.read_u8().await.unwrap());
                }
                let head = String::from_utf8_lossy(&req).to_lowercase();
                let range = head.lines().find_map(|l| l.strip_prefix("range: bytes=")).map(str::to_string);
                ranges.push(range.clone());
                let (start, last) = match range.as_deref().and_then(|r| r.split_once('-')) {
                    Some((s, e)) => {
                        let s: usize = s.trim().parse().unwrap();
                        let e = e.trim().parse::<usize>().map(|e| e.min(63)).unwrap_or(63);
                        (s, e)
                    }
                    None => (0, 63),
                };
                let head = if range.is_some() {
                    format!("HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {start}-{last}/64\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", last + 1 - start)
                } else {
                    "HTTP/1.1 200 OK\r\nContent-Length: 64\r\nConnection: close\r\n\r\n".to_string()
                };
                sock.write_all(head.as_bytes()).await.unwrap();
                // Only 6 bytes per connection, then the server hangs up.
                let stop = (start + 6).min(last + 1);
                sock.write_all(&served[start..stop]).await.unwrap();
                drop(sock);
                if stop == 64 {
                    break;
                }
            }
            ranges
        });
        let path = std::env::temp_dir().join(format!("supertv-transfer-{}-cuts-{}", std::process::id(), rand_id()));
        let result = transfer(
            &Client::builder().no_proxy().build().unwrap(),
            &url,
            &[],
            &path,
            &DownloadTracker::default(),
            |_, _| {},
        )
        .await;
        let ranges = server.await.unwrap();
        let bytes = std::fs::read(&path).unwrap();
        std::fs::remove_file(&path).unwrap();
        assert_eq!(result.unwrap(), 64);
        assert_eq!(bytes, body);
        assert!(ranges.len() > 6, "more cuts than the old retry limit: {}", ranges.len());
        assert!(ranges[1].as_deref().is_some_and(|r| r.starts_with("6-") && r.len() > 2), "bounded range after the first cut: {:?}", ranges[1]);
    }
}