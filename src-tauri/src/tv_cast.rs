use once_cell::sync::Lazy;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::net::{SocketAddr, UdpSocket};
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CastSessionInfo {
    pub lan_ip: String,
    pub port: u16,
    pub pin_code: String,
    pub tv_url: String,
    pub direct_tv_url: String,
    pub stream_url: String,
    pub title: String,
    pub is_live: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DlnaDevice {
    pub name: String,
    pub location: String,
    pub control_url: String,
}

#[derive(Debug, Clone, Default)]
struct CastMediaState {
    port: u16,
    lan_ip: String,
    pin_code: String,
    serial: u64,
    token: String,
    title: String,
    stream_url: String,
    http_headers: HashMap<String, String>,
    is_live: bool,
    paused: bool,
    seek_sec: f64,
}

static CAST_STATE: Lazy<Arc<RwLock<CastMediaState>>> =
    Lazy::new(|| Arc::new(RwLock::new(CastMediaState::default())));
static CAST_SERVER_STARTED: Lazy<tokio::sync::Mutex<bool>> =
    Lazy::new(|| tokio::sync::Mutex::new(false));

fn detect_lan_ipv4() -> String {
    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("8.8.8.8:80").is_ok() {
            if let Ok(SocketAddr::V4(v4)) = sock.local_addr() {
                let ip = v4.ip().to_string();
                if !ip.starts_with("127.") {
                    return ip;
                }
            }
        }
    }
    "127.0.0.1".to_string()
}

fn session_keys() -> Result<(String, String), String> {
    let mut bytes = [0u8; 20];
    getrandom::fill(&mut bytes).map_err(|_| "No se pudo crear la sesión de TV")?;
    let pin = 1000 + u32::from_le_bytes(bytes[..4].try_into().unwrap()) % 9000;
    let token = bytes[4..].iter().map(|b| format!("{b:02x}")).collect();
    Ok((pin.to_string(), token))
}

impl CastMediaState {
    fn permits_stream(&self, query: &str) -> bool {
        !self.token.is_empty() && query.split('&').any(|pair| pair.strip_prefix("session=") == Some(&self.token))
    }
}

pub fn stop_session() {
    if let Ok(mut g) = CAST_STATE.write() {
        g.token.clear();
        g.pin_code.clear();
        g.http_headers.clear();
        g.stream_url.clear();
        g.title.clear();
        g.serial = g.serial.saturating_add(1);
    }
}

async fn ensure_server_running(client: Client) -> Result<(String, u16, String), String> {
    let mut started = CAST_SERVER_STARTED.lock().await;
    if *started {
        let g = CAST_STATE.read().map_err(|e| e.to_string())?;
        return Ok((g.lan_ip.clone(), g.port, g.pin_code.clone()));
    }

    let listener = TcpListener::bind("0.0.0.0:0")
        .await
        .map_err(|e| format!("No se pudo abrir servidor LAN de TV: {}", e))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let lan_ip = detect_lan_ipv4();
    let pin_code = String::new();

    {
        let mut g = CAST_STATE.write().map_err(|e| e.to_string())?;
        g.port = port;
        g.lan_ip = lan_ip.clone();
        g.pin_code = pin_code.clone();
    }

    let state_arc = Arc::clone(&CAST_STATE);
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                continue;
            };
            let st = Arc::clone(&state_arc);
            let cl = client.clone();
            tokio::spawn(async move {
                let _ = handle_connection(stream, st, cl).await;
            });
        }
    });

    *started = true;
    Ok((lan_ip, port, pin_code))
}

pub async fn start_session(
    client: &Client,
    title: String,
    stream_url: String,
    http_headers: HashMap<String, String>,
    is_live: bool,
    position_sec: f64,
) -> Result<CastSessionInfo, String> {
    let (lan_ip, port, _) = ensure_server_running(client.clone()).await?;
    let (pin_code, token) = session_keys()?;
    {
        let mut g = CAST_STATE.write().map_err(|e| e.to_string())?;
        g.serial = g.serial.saturating_add(1);
        g.pin_code = pin_code.clone();
        g.token = token.clone();
        g.title = title.clone();
        g.stream_url = stream_url;
        g.http_headers = http_headers;
        g.is_live = is_live;
        g.paused = false;
        g.seek_sec = position_sec.max(0.0);
    }

    Ok(CastSessionInfo {
        tv_url: format!("http://{}:{}/tv", lan_ip, port),
        direct_tv_url: format!("http://{}:{}/tv?code={}", lan_ip, port, pin_code),
        stream_url: format!("http://{}:{}/stream?session={}", lan_ip, port, token),
        lan_ip,
        port,
        pin_code,
        title,
        is_live,
    })
}

pub fn sync_state(paused: Option<bool>, seek_sec: Option<f64>) {
    if let Ok(mut g) = CAST_STATE.write() {
        if let Some(p) = paused {
            g.paused = p;
        }
        if let Some(s) = seek_sec {
            g.seek_sec = s.max(0.0);
        }
    }
}

async fn handle_connection(
    mut stream: TcpStream,
    state: Arc<RwLock<CastMediaState>>,
    client: Client,
) -> Result<(), String> {
    let mut buf = vec![0u8; 8192];
    let n = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut buf))
        .await
        .map_err(|_| "timeout".to_string())?
        .map_err(|e| e.to_string())?;
    if n == 0 {
        return Ok(());
    }
    let req_str = String::from_utf8_lossy(&buf[..n]);
    let mut lines = req_str.lines();
    let req_line = lines.next().unwrap_or("");
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("GET");
    let raw_target = parts.next().unwrap_or("/");
    let (path, query) = raw_target.split_once('?').unwrap_or((raw_target, ""));

    let mut range_hdr: Option<String> = None;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("range") {
                range_hdr = Some(v.trim().to_string());
            }
        }
    }

    if method == "OPTIONS" {
        let resp = "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nAccess-Control-Allow-Headers: Range\r\nConnection: close\r\n\r\n";
        let _ = stream.write_all(resp.as_bytes()).await;
        return Ok(());
    }

    if path == "/" || path == "/tv" {
        let html = build_tv_receiver_html();
        let hdr = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
            html.len()
        );
        let _ = stream.write_all(hdr.as_bytes()).await;
        let _ = stream.write_all(html.as_bytes()).await;
        return Ok(());
    }

    if path == "/api/state" {
        let code_param = query
            .split('&')
            .filter_map(|p| p.split_once('='))
            .find(|(k, _)| *k == "code")
            .map(|(_, v)| v)
            .unwrap_or("");
        let (ok, payload) = {
            let g = state.read().map_err(|e| e.to_string())?;
            if g.token.is_empty() || code_param != g.pin_code {
                (false, r#"{"ok":false,"error":"Código incorrecto"}"#.to_string())
            } else {
                let json = serde_json::json!({
                    "ok": true,
                    "serial": g.serial,
                    "title": g.title,
                    "is_live": g.is_live,
                    "paused": g.paused,
                    "seek_sec": g.seek_sec,
                    "is_hls": g.stream_url.to_lowercase().contains(".m3u8"),
                    "stream_path": format!("/stream?session={}", g.token),
                });
                (true, json.to_string())
            }
        };
        let status = if ok { "200 OK" } else { "403 Forbidden" };
        let hdr = format!(
            "HTTP/1.1 {}\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            status,
            payload.len()
        );
        let _ = stream.write_all(hdr.as_bytes()).await;
        let _ = stream.write_all(payload.as_bytes()).await;
        return Ok(());
    }

    if path == "/stream" {
        let source = {
            let g = state.read().map_err(|e| e.to_string())?;
            g.permits_stream(query).then(|| (g.stream_url.clone(), g.http_headers.clone(), g.serial))
        };
        let Some((target_url, hdrs, serial)) = source else {
            let _ = stream.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
            return Ok(());
        };
        if !target_url.starts_with("http") {
            let _ = stream
                .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await;
            return Ok(());
        }

        let mut req = if method == "HEAD" {
            client.head(&target_url)
        } else {
            client.get(&target_url)
        };
        req = req.header("User-Agent", "VLC/3.0.20 LibVLC/3.0.20");
        for (k, v) in &hdrs {
            if !k.eq_ignore_ascii_case("host") {
                req = req.header(k.as_str(), v.as_str());
            }
        }
        if let Some(ref r) = range_hdr {
            req = req.header("Range", r.as_str());
        }

        let Ok(mut upstream) = req.send().await else {
            let _ = stream
                .write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await;
            return Ok(());
        };

        let status_code = upstream.status().as_u16();
        let reason = upstream.status().canonical_reason().unwrap_or("OK");
        let content_type = upstream
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or(if target_url.to_lowercase().contains(".m3u8") {
                "application/vnd.apple.mpegurl"
            } else {
                "video/mp4"
            })
            .to_string();

        let mut out_hdr = format!(
            "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nAccept-Ranges: bytes\r\n",
            status_code, reason, content_type
        );
        if let Some(cl) = upstream.headers().get("content-length").and_then(|v| v.to_str().ok()) {
            out_hdr.push_str(&format!("Content-Length: {}\r\n", cl));
        }
        if let Some(cr) = upstream.headers().get("content-range").and_then(|v| v.to_str().ok()) {
            out_hdr.push_str(&format!("Content-Range: {}\r\n", cr));
        }
        out_hdr.push_str("Connection: close\r\n\r\n");

        if stream.write_all(out_hdr.as_bytes()).await.is_err() {
            return Ok(());
        }
        if method == "HEAD" {
            return Ok(());
        }
        while let Ok(Some(chunk)) = upstream.chunk().await {
            if !state.read().is_ok_and(|g| g.serial == serial) || stream.write_all(&chunk).await.is_err() {
                break;
            }
        }
        return Ok(());
    }

    let _ = stream
        .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        .await;
    Ok(())
}

fn build_tv_receiver_html() -> &'static str {
    r#"<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Super TV · Receptor Smart TV</title>
<script src="https://cdn.jsdelivr.net/npm/hls.js@1"></script>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{background:#07080B;color:#F6F7FA;font-family:system-ui,-apple-system,Segoe UI,sans-serif;height:100vh;display:flex;flex-direction:column;overflow:hidden}
  #pair{margin:auto;text-align:center;background:#101319;border:1px solid rgba(255,255,255,.14);border-radius:20px;padding:32px;max-width:420px;width:90%}
  h1{font-size:22px;margin-bottom:8px;color:#FFB36B}
  p{font-size:14px;color:rgba(255,255,255,.7);margin-bottom:18px}
  input{width:100%;font-size:32px;letter-spacing:10px;text-align:center;padding:12px;border-radius:12px;border:1px solid rgba(255,255,255,.2);background:#171B23;color:#fff;margin-bottom:14px}
  button{width:100%;padding:14px;border:0;border-radius:12px;background:#FFB36B;color:#101114;font-weight:800;font-size:16px;cursor:pointer}
  #err{color:#F87171;font-size:13px;margin-top:10px;min-height:18px}
  #playerWrap{display:none;position:relative;flex:1;background:#000}
  video{width:100%;height:100%;object-fit:contain;background:#000}
  #bar{position:absolute;top:0;left:0;right:0;padding:16px 24px;background:linear-gradient(180deg,rgba(0,0,0,.85),transparent);display:flex;justify-content:space-between;align-items:center;pointer-events:none}
  #title{font-size:18px;font-weight:800}
  #badge{font-size:12px;padding:4px 10px;border-radius:999px;background:rgba(74,222,128,.2);color:#4ADE80;border:1px solid rgba(74,222,128,.5)}
</style>
</head>
<body>
<div id="pair">
  <h1>SUPER TV · Smart TV</h1>
  <p>Ingresa el código de 4 dígitos que aparece en tu PC para recibir el video.</p>
  <input id="code" maxlength="4" inputmode="numeric" placeholder="0000" autofocus>
  <button id="go">Conectar TV</button>
  <div id="err"></div>
</div>
<div id="playerWrap">
  <video id="vid" controls autoplay playsinline></video>
  <div id="bar"><div id="title">Super TV</div><div id="badge">Conectado a PC</div></div>
</div>
<script>
let pin = new URLSearchParams(location.search).get('code') || '';
let lastSerial = 0, hls = null;
const vid = document.getElementById('vid');
const pair = document.getElementById('pair');
const wrap = document.getElementById('playerWrap');
const err = document.getElementById('err');
async function poll(){
  if(!pin) return;
  try{
    const r = await fetch('/api/state?code=' + encodeURIComponent(pin));
    const d = await r.json();
    if(!d.ok){ err.textContent = d.error || 'Código inválido'; return; }
    pair.style.display = 'none';
    wrap.style.display = 'block';
    document.getElementById('title').textContent = d.title || 'Super TV';
    if(d.serial !== lastSerial){
      lastSerial = d.serial;
      if(hls){ hls.destroy(); hls = null; }
      if(d.is_hls && window.Hls && Hls.isSupported()){
        hls = new Hls(); hls.loadSource(d.stream_path); hls.attachMedia(vid);
        hls.on(Hls.Events.MANIFEST_PARSED, ()=>{ if(d.seek_sec>5 && !d.is_live) vid.currentTime = d.seek_sec; vid.play().catch(()=>{}); });
      } else {
        vid.src = d.stream_path;
        vid.onloadedmetadata = ()=>{ if(d.seek_sec>5 && !d.is_live) vid.currentTime = d.seek_sec; vid.play().catch(()=>{}); };
        vid.play().catch(()=>{});
      }
    }
    if(d.paused && !vid.paused) vid.pause();
    if(!d.paused && vid.paused && vid.readyState >= 2) vid.play().catch(()=>{});
  }catch(_){}
}
document.getElementById('go').onclick = ()=>{ pin = document.getElementById('code').value.trim(); poll(); };
document.getElementById('code').onkeydown = (e)=>{ if(e.key==='Enter'){ pin = e.target.value.trim(); poll(); } };
if(pin){ document.getElementById('code').value = pin; poll(); }
setInterval(poll, 1600);
</script>
</body>
</html>"#
}

fn extract_xml_tag(xml: &str, tag: &str) -> Option<String> {
    let open = format!("<{}>", tag);
    let close = format!("</{}>", tag);
    let start = xml.find(&open)? + open.len();
    let end = xml[start..].find(&close)? + start;
    Some(xml[start..end].trim().to_string())
}

fn resolve_control_url(location: &str, control: &str) -> String {
    if control.starts_with("http://") || control.starts_with("https://") {
        return control.to_string();
    }
    let Some(scheme_end) = location.find("://") else {
        return control.to_string();
    };
    let rest = &location[scheme_end + 3..];
    let host_end = rest.find('/').map(|i| scheme_end + 3 + i).unwrap_or(location.len());
    let base = &location[..host_end];
    if control.starts_with('/') {
        format!("{}{}", base, control)
    } else {
        format!("{}/{}", base, control)
    }
}

pub async fn scan_dlna_devices(client: &Client) -> Vec<DlnaDevice> {
    let locations: Vec<String> = tokio::task::spawn_blocking(|| {
        let mut locs = HashSet::new();
        let Ok(sock) = UdpSocket::bind("0.0.0.0:0") else {
            return Vec::new();
        };
        let _ = sock.set_read_timeout(Some(Duration::from_millis(350)));
        let req = "M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 1\r\nST: urn:schemas-upnp-org:service:AVTransport:1\r\n\r\n";
        let _ = sock.send_to(req.as_bytes(), "239.255.255.250:1900");
        let _ = sock.send_to(req.as_bytes(), "239.255.255.250:1900");

        let deadline = std::time::Instant::now() + Duration::from_millis(1400);
        let mut buf = [0u8; 2048];
        while std::time::Instant::now() < deadline {
            match sock.recv_from(&mut buf) {
                Ok((n, _)) => {
                    let msg = String::from_utf8_lossy(&buf[..n]);
                    for line in msg.lines() {
                        if let Some((k, v)) = line.split_once(':') {
                            if k.trim().eq_ignore_ascii_case("location") {
                                let u = v.trim().to_string();
                                if u.starts_with("http") {
                                    locs.insert(u);
                                }
                            }
                        }
                    }
                }
                Err(_) => continue,
            }
        }
        locs.into_iter().collect()
    })
    .await
    .unwrap_or_default();

    let mut devices = Vec::new();
    for loc in locations.into_iter().take(12) {
        let Ok(resp) = client.get(&loc).timeout(Duration::from_secs(3)).send().await else {
            continue;
        };
        let Ok(xml) = resp.text().await else {
            continue;
        };
        if !xml.contains("AVTransport") {
            continue;
        }
        let name = extract_xml_tag(&xml, "friendlyName").unwrap_or_else(|| "Smart TV".to_string());
        if let Some(av_pos) = xml.find("AVTransport") {
            if let Some(ctrl_rel) = extract_xml_tag(&xml[av_pos..], "controlURL") {
                let control_url = resolve_control_url(&loc, &ctrl_rel);
                devices.push(DlnaDevice {
                    name,
                    location: loc,
                    control_url,
                });
            }
        }
    }
    devices
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

pub async fn cast_to_dlna(
    client: &Client,
    control_url: &str,
    stream_lan_url: &str,
    title: &str,
) -> Result<String, String> {
    let didl = format!(
        "&lt;DIDL-Lite xmlns=&quot;urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/&quot; xmlns:dc=&quot;http://purl.org/dc/elements/1.1/&quot; xmlns:upnp=&quot;urn:schemas-upnp-org:metadata-1-0/upnp/&quot;&gt;&lt;item id=&quot;0&quot; parentID=&quot;-1&quot; restricted=&quot;1&quot;&gt;&lt;dc:title&gt;{}&lt;/dc:title&gt;&lt;upnp:class&gt;object.item.videoItem&lt;/upnp:class&gt;&lt;res protocolInfo=&quot;http-get:*:video/mp4:*&quot;&gt;{}&lt;/res&gt;&lt;/item&gt;&lt;/DIDL-Lite&gt;",
        xml_escape(title),
        xml_escape(stream_lan_url)
    );
    let set_uri_body = format!(
        r#"<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:SetAVTransportURI xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID><CurrentURI>{}</CurrentURI><CurrentURIMetaData>{}</CurrentURIMetaData></u:SetAVTransportURI></s:Body></s:Envelope>"#,
        xml_escape(stream_lan_url),
        didl
    );

    let r1 = client
        .post(control_url)
        .header("Content-Type", "text/xml; charset=\"utf-8\"")
        .header(
            "SOAPACTION",
            "\"urn:schemas-upnp-org:service:AVTransport:1#SetAVTransportURI\"",
        )
        .body(set_uri_body)
        .timeout(Duration::from_secs(6))
        .send()
        .await
        .map_err(|e| format!("Error enviando a Smart TV: {}", e))?;

    if !r1.status().is_success() {
        return Err(format!("Smart TV rechazó el enlace (HTTP {})", r1.status()));
    }

    let play_body = r#"<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:Play xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID><Speed>1</Speed></u:Play></s:Body></s:Envelope>"#;
    let _ = client
        .post(control_url)
        .header("Content-Type", "text/xml; charset=\"utf-8\"")
        .header(
            "SOAPACTION",
            "\"urn:schemas-upnp-org:service:AVTransport:1#Play\"",
        )
        .body(play_body)
        .timeout(Duration::from_secs(6))
        .send()
        .await;

    Ok("Transmitiendo al televisor Smart TV".to_string())
}

pub fn open_windows_wireless_cast(mode: &str) -> Result<String, String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let uri = if mode == "bluetooth" {
            "ms-settings:bluetooth"
        } else {
            "ms-settings:connecteddevices"
        };
        std::process::Command::new("explorer.exe")
            .arg(uri)
            .creation_flags(0x08000000)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok("Panel de conexión inalámbrica de Windows abierto".to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = mode;
        Err("Disponible solo en Windows".to_string())
    }
}

#[test]
fn only_current_cast_session_can_request_video() {
    let (_, token) = session_keys().unwrap();
    let query = format!("session={token}");
    let mut media = CastMediaState::default();
    assert!(!media.permits_stream(""));
    media.token = token;
    assert!(media.permits_stream(&query));
    media.token = session_keys().unwrap().1;
    assert!(!media.permits_stream(&query));
}
