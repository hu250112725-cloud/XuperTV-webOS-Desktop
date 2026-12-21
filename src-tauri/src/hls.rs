//! Offline download of HLS (m3u8) video-on-demand streams.
//!
//! Picks the best variant of a master playlist, fetches the segments in order
//! (a few ahead in parallel), decrypts AES-128 segments and appends everything
//! to one file. A small `.hls` sidecar records how far it got so a paused or
//! interrupted download resumes at the next segment.

use super::{Client, DownloadTracker, Duration, Ordering};
use reqwest::Url;
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use tokio::io::{AsyncSeekExt, AsyncWriteExt};

const PARALLEL: usize = 4;
const SEGMENT_TRIES: u32 = 4;

/// True when the URL points at an HLS playlist.
pub fn is_hls_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    let path = lower.split(['?', '#']).next().unwrap_or("");
    path.ends_with(".m3u8") || path.ends_with(".m3u") || path.contains(".m3u8/") || lower.contains("format=m3u8")
}

#[derive(Clone, Debug, PartialEq)]
struct KeyRef {
    url: Url,
    iv: Option<[u8; 16]>,
}

#[derive(Debug)]
struct Segment {
    url: Url,
    key: Option<KeyRef>,
    seq: u64,
}

#[derive(Debug)]
struct Media {
    init: Option<Url>,
    segments: Vec<Segment>,
}

/// Value of `NAME=` in an attribute list, with or without quotes.
fn attr(line: &str, name: &str) -> Option<String> {
    let mut rest = line.split_once(':').map(|(_, r)| r).unwrap_or(line);
    while !rest.is_empty() {
        let (key, after) = rest.split_once('=')?;
        let (value, next) = if let Some(quoted) = after.strip_prefix('"') {
            let end = quoted.find('"')?;
            (&quoted[..end], quoted[end + 1..].trim_start_matches(','))
        } else {
            match after.split_once(',') {
                Some((v, n)) => (v, n),
                None => (after, ""),
            }
        };
        if key.trim().eq_ignore_ascii_case(name) {
            return Some(value.to_string());
        }
        rest = next;
    }
    None
}

fn parse_iv(hex: &str) -> Option<[u8; 16]> {
    let hex = hex.trim().trim_start_matches("0x").trim_start_matches("0X");
    if hex.len() != 32 {
        return None;
    }
    let mut out = [0u8; 16];
    for (i, b) in out.iter_mut().enumerate() {
        *b = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}

/// For a master playlist: the highest-bandwidth variant. Err when audio comes as a separate track.
fn pick_variant(text: &str, base: &Url) -> Result<Option<Url>, String> {
    if !text.contains("#EXT-X-STREAM-INF") {
        return Ok(None);
    }
    let separate_audio: Vec<String> = text
        .lines()
        .filter(|l| l.starts_with("#EXT-X-MEDIA") && attr(l, "TYPE").as_deref() == Some("AUDIO") && attr(l, "URI").is_some())
        .filter_map(|l| attr(l, "GROUP-ID"))
        .collect();
    let mut best: Option<(u64, Url, Option<String>)> = None;
    let mut pending: Option<(u64, Option<String>)> = None;
    for line in text.lines().map(str::trim) {
        if line.starts_with("#EXT-X-STREAM-INF") {
            let bw = attr(line, "BANDWIDTH").and_then(|b| b.parse().ok()).unwrap_or(0);
            pending = Some((bw, attr(line, "AUDIO")));
        } else if !line.is_empty() && !line.starts_with('#') {
            if let Some((bw, audio)) = pending.take() {
                if let Ok(url) = base.join(line) {
                    if best.as_ref().map_or(true, |(b, _, _)| bw > *b) {
                        best = Some((bw, url, audio));
                    }
                }
            }
        }
    }
    let Some((_, url, audio)) = best else {
        return Err("La lista HLS no tiene ninguna calidad válida.".into());
    };
    if audio.is_some_and(|g| separate_audio.contains(&g)) {
        return Err("Esta fuente separa el audio del vídeo y no se puede guardar en un archivo. Prueba otra fuente.".into());
    }
    Ok(Some(url))
}

fn parse_media(text: &str, base: &Url) -> Result<Media, String> {
    if !text.trim_start().starts_with("#EXTM3U") {
        return Err("El servidor no devolvió una lista HLS válida.".into());
    }
    let mut seq: u64 = 0;
    let mut key: Option<KeyRef> = None;
    let mut init = None;
    let mut ended = false;
    let mut segments = Vec::new();
    for line in text.lines().map(str::trim) {
        if let Some(v) = line.strip_prefix("#EXT-X-MEDIA-SEQUENCE:") {
            seq = v.trim().parse().unwrap_or(0);
        } else if line.starts_with("#EXT-X-KEY") {
            match attr(line, "METHOD").as_deref() {
                Some("NONE") | None => key = None,
                Some("AES-128") => {
                    let uri = attr(line, "URI").ok_or("Clave HLS sin dirección.")?;
                    let url = base.join(&uri).map_err(|_| "Clave HLS con dirección inválida.")?;
                    key = Some(KeyRef { url, iv: attr(line, "IV").and_then(|v| parse_iv(&v)) });
                }
                Some(_) => return Err("Esta fuente usa un cifrado (DRM) que no se puede descargar.".into()),
            }
        } else if line.starts_with("#EXT-X-MAP") {
            if line.contains("BYTERANGE") {
                return Err("Formato HLS no compatible con la descarga.".into());
            }
            if init.is_none() {
                let uri = attr(line, "URI").ok_or("Segmento inicial sin dirección.")?;
                init = Some(base.join(&uri).map_err(|_| "Segmento inicial inválido.")?);
            }
        } else if line.starts_with("#EXT-X-BYTERANGE") {
            return Err("Formato HLS no compatible con la descarga.".into());
        } else if line == "#EXT-X-ENDLIST" {
            ended = true;
        } else if !line.is_empty() && !line.starts_with('#') {
            let url = base.join(line).map_err(|_| "Segmento con dirección inválida.")?;
            segments.push(Segment { url, key: key.clone(), seq });
            seq += 1;
        }
    }
    if !ended {
        return Err("Es una emisión en directo; solo se pueden descargar películas y episodios.".into());
    }
    if segments.is_empty() {
        return Err("La lista HLS no tiene segmentos.".into());
    }
    Ok(Media { init, segments })
}

fn request(client: &Client, url: &Url, headers: &[(String, String)], secs: u64) -> reqwest::RequestBuilder {
    let mut req = client.get(url.clone()).timeout(Duration::from_secs(secs));
    for (k, v) in headers {
        if !["range", "if-range"].iter().any(|h| k.eq_ignore_ascii_case(h)) {
            req = req.header(k.as_str(), v.as_str());
        }
    }
    req
}

async fn fetch(client: &Client, url: &Url, headers: &[(String, String)], secs: u64) -> Result<Vec<u8>, String> {
    let mut last = String::new();
    for attempt in 0..SEGMENT_TRIES {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_secs(1 << attempt)).await;
        }
        match request(client, url, headers, secs).send().await {
            Ok(resp) if resp.status().is_success() => match resp.bytes().await {
                Ok(b) => return Ok(b.to_vec()),
                Err(e) => last = format!("Error leyendo segmento: {}", e.without_url()),
            },
            Ok(resp) => {
                last = format!("El servidor respondió {}", resp.status());
                if matches!(resp.status().as_u16(), 401 | 403 | 404 | 410) {
                    break;
                }
            }
            Err(e) => last = format!("Error de conexión: {}", e.without_url()),
        }
    }
    Err(last)
}

async fn fetch_text(client: &Client, url: &Url, headers: &[(String, String)]) -> Result<String, String> {
    let bytes = fetch(client, url, headers, 30).await?;
    String::from_utf8(bytes).map_err(|_| "La lista HLS no es texto válido.".into())
}

async fn cancelled(t: &DownloadTracker) {
    while !t.cancel.load(Ordering::Relaxed) {
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

fn status(t: &DownloadTracker, message: String) {
    if let Ok(mut st) = t.status.lock() {
        *st = message;
    }
}

/// Resume marker next to a partial HLS download.
pub(super) fn sidecar_path(path: &Path) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(".hls");
    PathBuf::from(s)
}

/// (next segment, bytes written, segment count) from a previous run.
fn read_sidecar(path: &Path) -> Option<(usize, u64, usize)> {
    let text = std::fs::read_to_string(sidecar_path(path)).ok()?;
    let mut it = text.split_whitespace().map(|n| n.parse::<u64>().ok());
    Some((it.next()?? as usize, it.next()??, it.next()?? as usize))
}

/// Downloads the playlist at `url` into `path` (or its `.mp4` twin for fMP4 streams).
/// Returns the final path and its size.
pub(super) async fn download(
    client: &Client,
    url: &str,
    headers: &[(String, String)],
    path: &Path,
    t: &DownloadTracker,
    mut checkpoint: impl FnMut(u64, u64),
) -> Result<(PathBuf, u64), String> {
    status(t, "Leyendo la lista HLS...".into());
    let mut playlist_url = Url::parse(url).map_err(|_| "Dirección HLS inválida.")?;
    let mut text = fetch_text(client, &playlist_url, headers).await?;
    if let Some(variant) = pick_variant(&text, &playlist_url)? {
        text = fetch_text(client, &variant, headers).await?;
        playlist_url = variant;
    }
    let media = parse_media(&text, &playlist_url)?;
    let count = media.segments.len();

    // fMP4 streams are written as .mp4; transport streams keep .ts.
    let path = if media.init.is_some() { path.with_extension("mp4") } else { path.to_owned() };
    let (mut start, mut written) = match read_sidecar(&path) {
        Some((next, bytes, n)) if n == count && next <= count
            && std::fs::metadata(&path).map(|m| m.len() >= bytes).unwrap_or(false) => (next, bytes),
        _ => (0, 0),
    };
    let mut file = tokio::fs::OpenOptions::new()
        .create(true).write(true).truncate(false).open(&path).await
        .map_err(|e| format!("No se pudo crear el archivo: {e}"))?;
    file.set_len(written).await.map_err(|e| e.to_string())?;
    file.seek(std::io::SeekFrom::Start(written)).await.map_err(|e| e.to_string())?;
    t.downloaded_bytes.store(written, Ordering::Relaxed);

    if start == 0 {
        if let Some(init) = &media.init {
            let data = fetch(client, init, headers, 60).await?;
            file.write_all(&data).await.map_err(|e| format!("Error escribiendo disco: {e}"))?;
            written += data.len() as u64;
        }
    }

    let mut keys: HashMap<Url, [u8; 16]> = HashMap::new();
    let mut queue: VecDeque<tokio::task::JoinHandle<Result<Vec<u8>, String>>> = VecDeque::new();
    let mut next = start;
    let mut space_checked = false;
    let result: Result<(), String> = async {
        while start < count {
            while next < count && queue.len() < PARALLEL {
                let (c, h, u) = (client.clone(), headers.to_vec(), media.segments[next].url.clone());
                queue.push_back(tokio::spawn(async move { fetch(&c, &u, &h, 120).await }));
                next += 1;
            }
            let mut handle = queue.pop_front().expect("queue holds the next segment");
            let data = tokio::select! {
                r = &mut handle => r.map_err(|_| "La descarga se interrumpió.".to_string())??,
                _ = cancelled(t) => { handle.abort(); return Err("Descarga pausada".into()); }
            };
            let seg = &media.segments[start];
            let data = match &seg.key {
                None => data,
                Some(k) => {
                    let key = match keys.get(&k.url) {
                        Some(key) => *key,
                        None => {
                            let raw = fetch(client, &k.url, headers, 30).await?;
                            let key: [u8; 16] = raw.as_slice().try_into()
                                .map_err(|_| "La clave de cifrado HLS no es válida.".to_string())?;
                            keys.insert(k.url.clone(), key);
                            key
                        }
                    };
                    let iv = k.iv.unwrap_or_else(|| (seg.seq as u128).to_be_bytes());
                    aes128_cbc_decrypt(&key, &iv, &data)
                        .ok_or_else(|| "No se pudo descifrar un segmento.".to_string())?
                }
            };
            file.write_all(&data).await.map_err(|e| format!("Error escribiendo disco: {e}"))?;
            file.flush().await.map_err(|e| e.to_string())?;
            written += data.len() as u64;
            start += 1;
            let _ = std::fs::write(sidecar_path(&path), format!("{start} {written} {count}"));

            let estimate = written / start as u64 * count as u64;
            if !space_checked && start >= 3 {
                space_checked = true;
                if let Some(free) = super::transfer::available_bytes(&path) {
                    let remaining = estimate.saturating_sub(written);
                    if free < remaining {
                        return Err(format!(
                            "Espacio insuficiente. Faltan unos {:.0} MB para completar el vídeo.",
                            (remaining - free) as f64 / 1048576.
                        ));
                    }
                }
            }
            t.downloaded_bytes.store(written, Ordering::Relaxed);
            t.total_bytes.store(estimate.max(written), Ordering::Relaxed);
            status(t, format!("{:.0}% · segmento {start} de {count} · {:.1} MB",
                start as f64 / count as f64 * 100., written as f64 / 1048576.));
            if start % 10 == 0 || start == count {
                checkpoint(written, estimate.max(written));
            }
        }
        Ok(())
    }
    .await;
    for h in queue {
        h.abort();
    }
    result?;
    let _ = std::fs::remove_file(sidecar_path(&path));
    Ok((path, written))
}

// ---- AES-128 (FIPS-197) in CBC mode with PKCS#7 padding, as HLS uses it. ----

const SBOX: [u8; 256] = {
    let mut sbox = [0u8; 256];
    let mut p: u8 = 1;
    let mut q: u8 = 1;
    loop {
        // p * 3 and q / 3 in GF(2^8)
        p = p ^ (p << 1) ^ if p & 0x80 != 0 { 0x1b } else { 0 };
        q ^= q << 1;
        q ^= q << 2;
        q ^= q << 4;
        if q & 0x80 != 0 {
            q ^= 0x09;
        }
        let x = q ^ q.rotate_left(1) ^ q.rotate_left(2) ^ q.rotate_left(3) ^ q.rotate_left(4);
        sbox[p as usize] = x ^ 0x63;
        if p == 1 {
            break;
        }
    }
    sbox[0] = 0x63;
    sbox
};

const INV_SBOX: [u8; 256] = {
    let mut inv = [0u8; 256];
    let mut i = 0;
    while i < 256 {
        inv[SBOX[i] as usize] = i as u8;
        i += 1;
    }
    inv
};

fn xtime(b: u8) -> u8 {
    (b << 1) ^ if b & 0x80 != 0 { 0x1b } else { 0 }
}

fn gmul(mut a: u8, mut b: u8) -> u8 {
    let mut r = 0;
    while b != 0 {
        if b & 1 != 0 {
            r ^= a;
        }
        a = xtime(a);
        b >>= 1;
    }
    r
}

fn expand_key(key: &[u8; 16]) -> [[u8; 16]; 11] {
    let mut w = [[0u8; 4]; 44];
    for i in 0..4 {
        w[i].copy_from_slice(&key[i * 4..i * 4 + 4]);
    }
    let mut rcon = 1u8;
    for i in 4..44 {
        let mut t = w[i - 1];
        if i % 4 == 0 {
            t = [SBOX[t[1] as usize] ^ rcon, SBOX[t[2] as usize], SBOX[t[3] as usize], SBOX[t[0] as usize]];
            rcon = xtime(rcon);
        }
        for j in 0..4 {
            w[i][j] = w[i - 4][j] ^ t[j];
        }
    }
    let mut rounds = [[0u8; 16]; 11];
    for (r, round) in rounds.iter_mut().enumerate() {
        for c in 0..4 {
            round[c * 4..c * 4 + 4].copy_from_slice(&w[r * 4 + c]);
        }
    }
    rounds
}

fn add_round_key(s: &mut [u8; 16], k: &[u8; 16]) {
    for i in 0..16 {
        s[i] ^= k[i];
    }
}

#[cfg(test)]
fn encrypt_block(rk: &[[u8; 16]; 11], block: &mut [u8; 16]) {
    add_round_key(block, &rk[0]);
    for round in 1..11 {
        for b in block.iter_mut() {
            *b = SBOX[*b as usize];
        }
        let s = *block;
        for c in 0..4 {
            for r in 0..4 {
                block[c * 4 + r] = s[((c + r) % 4) * 4 + r];
            }
        }
        if round != 10 {
            for c in 0..4 {
                let col = [block[c * 4], block[c * 4 + 1], block[c * 4 + 2], block[c * 4 + 3]];
                for r in 0..4 {
                    block[c * 4 + r] = gmul(col[r], 2) ^ gmul(col[(r + 1) % 4], 3) ^ col[(r + 2) % 4] ^ col[(r + 3) % 4];
                }
            }
        }
        add_round_key(block, &rk[round]);
    }
}

fn decrypt_block(rk: &[[u8; 16]; 11], block: &mut [u8; 16]) {
    add_round_key(block, &rk[10]);
    for round in (0..10).rev() {
        let s = *block;
        for c in 0..4 {
            for r in 0..4 {
                block[((c + r) % 4) * 4 + r] = s[c * 4 + r];
            }
        }
        for b in block.iter_mut() {
            *b = INV_SBOX[*b as usize];
        }
        add_round_key(block, &rk[round]);
        if round != 0 {
            for c in 0..4 {
                let col = [block[c * 4], block[c * 4 + 1], block[c * 4 + 2], block[c * 4 + 3]];
                for r in 0..4 {
                    block[c * 4 + r] = gmul(col[r], 14) ^ gmul(col[(r + 1) % 4], 11)
                        ^ gmul(col[(r + 2) % 4], 13) ^ gmul(col[(r + 3) % 4], 9);
                }
            }
        }
    }
}

fn aes128_cbc_decrypt(key: &[u8; 16], iv: &[u8; 16], data: &[u8]) -> Option<Vec<u8>> {
    if data.is_empty() || data.len() % 16 != 0 {
        return None;
    }
    let rk = expand_key(key);
    let mut prev = *iv;
    let mut out = Vec::with_capacity(data.len());
    for chunk in data.chunks_exact(16) {
        let mut block: [u8; 16] = chunk.try_into().ok()?;
        let cipher = block;
        decrypt_block(&rk, &mut block);
        for i in 0..16 {
            block[i] ^= prev[i];
        }
        out.extend_from_slice(&block);
        prev = cipher;
    }
    let pad = *out.last()? as usize;
    if pad == 0 || pad > 16 || out.len() < pad || !out[out.len() - pad..].iter().all(|&b| b as usize == pad) {
        return None;
    }
    out.truncate(out.len() - pad);
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(s: &str) -> Vec<u8> {
        (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
    }

    #[test]
    fn aes_matches_fips197_vector() {
        let key: [u8; 16] = hex("000102030405060708090a0b0c0d0e0f").try_into().unwrap();
        let rk = expand_key(&key);
        let mut block: [u8; 16] = hex("00112233445566778899aabbccddeeff").try_into().unwrap();
        encrypt_block(&rk, &mut block);
        assert_eq!(block.to_vec(), hex("69c4e0d86a7b0430d8cdb78070b4c55a"));
        decrypt_block(&rk, &mut block);
        assert_eq!(block.to_vec(), hex("00112233445566778899aabbccddeeff"));
    }

    #[test]
    fn cbc_round_trip_with_padding() {
        let key = [7u8; 16];
        let iv = [9u8; 16];
        let rk = expand_key(&key);
        let plain = b"segmento de video HLS de prueba, 45 bytes!!".to_vec();
        let pad = 16 - plain.len() % 16;
        let mut padded = plain.clone();
        padded.extend(std::iter::repeat(pad as u8).take(pad));
        let mut prev = iv;
        let mut cipher = Vec::new();
        for chunk in padded.chunks_exact(16) {
            let mut b: [u8; 16] = chunk.try_into().unwrap();
            for i in 0..16 {
                b[i] ^= prev[i];
            }
            encrypt_block(&rk, &mut b);
            cipher.extend_from_slice(&b);
            prev = b;
        }
        assert_eq!(aes128_cbc_decrypt(&key, &iv, &cipher).unwrap(), plain);
        assert!(aes128_cbc_decrypt(&[8u8; 16], &iv, &cipher).map_or(true, |p| p != plain));
    }

    #[test]
    fn master_playlist_picks_best_muxed_variant() {
        let base = Url::parse("https://cdn.example.com/v/master.m3u8?t=1").unwrap();
        let master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nlow/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,CODECS=\"avc1.640028,mp4a.40.2\"\nhigh/index.m3u8\n";
        let url = pick_variant(master, &base).unwrap().unwrap();
        assert_eq!(url.as_str(), "https://cdn.example.com/v/high/index.m3u8");
        let split = "#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"aud\",URI=\"a.m3u8\"\n#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO=\"aud\"\nv.m3u8\n";
        assert!(pick_variant(split, &base).is_err());
        assert!(pick_variant("#EXTM3U\n#EXTINF:4,\na.ts\n", &base).unwrap().is_none());
    }

    #[test]
    fn media_playlist_keys_sequence_and_live() {
        let base = Url::parse("https://cdn.example.com/v/index.m3u8").unwrap();
        let vod = "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:5\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n#EXTINF:4,\nseg5.ts\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:4,\nseg6.ts\n#EXT-X-ENDLIST\n";
        let m = parse_media(vod, &base).unwrap();
        assert_eq!(m.segments.len(), 2);
        assert_eq!(m.segments[0].seq, 5);
        assert_eq!(m.segments[0].key.as_ref().unwrap().url.as_str(), "https://cdn.example.com/v/key.bin");
        assert!(m.segments[1].key.is_none());
        assert!(parse_media("#EXTM3U\n#EXTINF:4,\na.ts\n", &base).is_err(), "live has no ENDLIST");
        assert!(parse_media("#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"k\"\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST\n", &base).is_err());
        let fmp4 = "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:4,\na.m4s\n#EXT-X-ENDLIST\n";
        assert!(parse_media(fmp4, &base).unwrap().init.is_some());
    }

    #[test]
    fn detects_hls_urls() {
        assert!(is_hls_url("https://x.com/a/master.m3u8?token=1"));
        assert!(is_hls_url("https://x.com/hls2/a_,n,h,.urlset/master.m3u8"));
        assert!(!is_hls_url("https://x.com/movie.mp4"));
        assert!(!is_hls_url("https://x.com/m3u8-guide.html"));
    }

    fn encrypt(key: &[u8; 16], iv: &[u8; 16], plain: &[u8]) -> Vec<u8> {
        let rk = expand_key(key);
        let pad = 16 - plain.len() % 16;
        let mut padded = plain.to_vec();
        padded.extend(std::iter::repeat(pad as u8).take(pad));
        let mut prev = *iv;
        let mut out = Vec::new();
        for chunk in padded.chunks_exact(16) {
            let mut b: [u8; 16] = chunk.try_into().unwrap();
            for i in 0..16 {
                b[i] ^= prev[i];
            }
            encrypt_block(&rk, &mut b);
            out.extend_from_slice(&b);
            prev = b;
        }
        out
    }

    /// Serves a master playlist, an AES-128 media playlist and its segments over local HTTP.
    async fn serve(files: HashMap<&'static str, Vec<u8>>, fail_path: Option<&'static str>) -> (String, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let files = std::sync::Arc::new(files);
        let task = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { return };
                let files = files.clone();
                tokio::spawn(async move {
                    let mut req = Vec::new();
                    while !req.ends_with(b"\r\n\r\n") {
                        match sock.read_u8().await { Ok(b) => req.push(b), Err(_) => return }
                    }
                    let head = String::from_utf8_lossy(&req).to_string();
                    let path = head.split_whitespace().nth(1).unwrap_or("/").split('?').next().unwrap_or("/").to_string();
                    let resp = match files.get(path.as_str()) {
                        Some(body) if Some(path.as_str()) != fail_path => {
                            let mut r = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).into_bytes();
                            r.extend_from_slice(body);
                            r
                        }
                        _ => b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec(),
                    };
                    let _ = sock.write_all(&resp).await;
                });
            }
        });
        (base, task)
    }

    #[tokio::test]
    async fn downloads_decrypts_and_resumes_an_encrypted_stream() {
        let key = [3u8; 16];
        let segs: Vec<Vec<u8>> = (0..6).map(|i| vec![b'a' + i as u8; 1000 + i * 37]).collect();
        let mut files: HashMap<&'static str, Vec<u8>> = HashMap::new();
        files.insert("/master.m3u8", b"#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=900\nv/high.m3u8?tok=1\n".to_vec());
        let mut media = String::from("#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:10\n#EXT-X-KEY:METHOD=AES-128,URI=\"/k.bin\"\n");
        let names = ["/v/s0.ts", "/v/s1.ts", "/v/s2.ts", "/v/s3.ts", "/v/s4.ts", "/v/s5.ts"];
        for (i, seg) in segs.iter().enumerate() {
            media.push_str(&format!("#EXTINF:4,\ns{i}.ts\n"));
            let iv = ((10 + i) as u128).to_be_bytes();
            files.insert(names[i], encrypt(&key, &iv, seg));
        }
        media.push_str("#EXT-X-ENDLIST\n");
        files.insert("/v/high.m3u8", media.into_bytes());
        files.insert("/k.bin", key.to_vec());
        let path = std::env::temp_dir().join(format!("supertv-hls-test-{}.ts", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(sidecar_path(&path));
        let client = Client::builder().no_proxy().build().unwrap();
        let expected: Vec<u8> = segs.concat();

        // First run: segment 4 is missing, so it stops with the first four saved.
        let (base, server) = serve(files.clone(), Some("/v/s4.ts")).await;
        let t = DownloadTracker::default();
        let err = download(&client, &format!("{base}/master.m3u8"), &[], &path, &t, |_, _| {}).await;
        assert!(err.is_err());
        server.abort();
        let (next, bytes, count) = read_sidecar(&path).expect("resume marker");
        assert_eq!((next, count), (4, 6));
        assert_eq!(bytes as usize, segs[..4].iter().map(Vec::len).sum::<usize>());

        // Second run resumes at segment 4 and finishes.
        let (base, server) = serve(files, None).await;
        let t = DownloadTracker::default();
        let (out, size) = download(&client, &format!("{base}/master.m3u8"), &[], &path, &t, |_, _| {}).await.unwrap();
        server.abort();
        assert_eq!(out, path);
        assert_eq!(size as usize, expected.len());
        assert_eq!(std::fs::read(&path).unwrap(), expected);
        assert!(!sidecar_path(&path).exists());
        std::fs::remove_file(&path).unwrap();
    }
}