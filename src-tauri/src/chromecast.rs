//! Minimal Google Cast (CASTV2) sender: mDNS discovery plus the Default Media
//! Receiver. The receiver plays the LAN stream URL served by `tv_cast`, so the
//! upstream URL and its headers never leave this computer.

use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, Mutex};
use tokio_rustls::rustls;

const DEFAULT_MEDIA_RECEIVER: &str = "CC1AD845";
const NS_CONNECTION: &str = "urn:x-cast:com.google.cast.tp.connection";
const NS_HEARTBEAT: &str = "urn:x-cast:com.google.cast.tp.heartbeat";
const NS_RECEIVER: &str = "urn:x-cast:com.google.cast.receiver";
const NS_MEDIA: &str = "urn:x-cast:com.google.cast.media";
const SENDER: &str = "sender-0";
const RECEIVER: &str = "receiver-0";
const MAX_FRAME: usize = 64 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CastDevice {
    pub name: String,
    pub ip: String,
    pub port: u16,
}

/* ───────────── mDNS discovery ───────────── */

pub async fn discover(timeout: Duration) -> Vec<CastDevice> {
    tokio::task::spawn_blocking(move || discover_blocking(timeout))
        .await
        .unwrap_or_default()
}

fn discover_blocking(timeout: Duration) -> Vec<CastDevice> {
    let Ok(sock) = UdpSocket::bind("0.0.0.0:0") else { return Vec::new() };
    let _ = sock.set_read_timeout(Some(Duration::from_millis(250)));
    let _ = sock.set_multicast_ttl_v4(4);
    // Queries from a port other than 5353 receive unicast ("legacy") answers.
    let query = build_mdns_query("_googlecast._tcp.local");
    let dest = SocketAddr::from((Ipv4Addr::new(224, 0, 0, 251), 5353));
    let deadline = Instant::now() + timeout;
    let mut devices: Vec<CastDevice> = Vec::new();
    let mut last_send: Option<Instant> = None;
    let mut buf = [0u8; 9000];
    while Instant::now() < deadline {
        if last_send.map_or(true, |t| t.elapsed() > Duration::from_millis(900)) {
            let _ = sock.send_to(&query, dest);
            last_send = Some(Instant::now());
        }
        if let Ok((n, from)) = sock.recv_from(&mut buf) {
            if let Some(dev) = parse_mdns_response(&buf[..n], from.ip()) {
                if !devices.iter().any(|d| d.ip == dev.ip) {
                    devices.push(dev);
                }
            }
        }
    }
    devices.sort_by(|a, b| a.name.cmp(&b.name));
    devices
}

fn build_mdns_query(name: &str) -> Vec<u8> {
    let mut q = vec![0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0];
    for label in name.split('.').filter(|l| !l.is_empty()) {
        q.push(label.len() as u8);
        q.extend_from_slice(label.as_bytes());
    }
    q.push(0);
    q.extend_from_slice(&[0, 12, 0, 1]); // PTR, IN
    q
}

fn read_name(msg: &[u8], mut pos: usize) -> Option<(String, usize)> {
    let mut labels = Vec::new();
    let mut end = None;
    for _ in 0..64 {
        let len = *msg.get(pos)? as usize;
        if len == 0 {
            return Some((labels.join("."), end.unwrap_or(pos + 1)));
        }
        if len & 0xC0 == 0xC0 {
            let ptr = ((len & 0x3F) << 8) | *msg.get(pos + 1)? as usize;
            end.get_or_insert(pos + 2);
            if ptr >= msg.len() {
                return None;
            }
            pos = ptr;
            continue;
        }
        let label = msg.get(pos + 1..pos + 1 + len)?;
        labels.push(String::from_utf8_lossy(label).into_owned());
        pos += 1 + len;
    }
    None
}

fn parse_mdns_response(msg: &[u8], from: IpAddr) -> Option<CastDevice> {
    if msg.len() < 12 || msg[2] & 0x80 == 0 {
        return None; // not a response
    }
    let count = |i: usize| u16::from_be_bytes([msg[i], msg[i + 1]]) as usize;
    let (qd, records) = (count(4), count(6) + count(8) + count(10));
    let mut pos = 12;
    for _ in 0..qd {
        pos = read_name(msg, pos)?.1 + 4;
    }
    let (mut is_cast, mut name, mut port, mut ip) = (false, None, 8009u16, None);
    for _ in 0..records {
        let (rname, next) = read_name(msg, pos)?;
        let head = msg.get(next..next + 10)?;
        let rtype = u16::from_be_bytes([head[0], head[1]]);
        let rdlen = u16::from_be_bytes([head[8], head[9]]) as usize;
        let rdata_at = next + 10;
        let rdata = msg.get(rdata_at..rdata_at + rdlen)?;
        if rname.to_ascii_lowercase().contains("_googlecast") {
            is_cast = true;
        }
        match rtype {
            16 => {
                let mut i = 0;
                while i < rdata.len() {
                    let l = rdata[i] as usize;
                    if let Some(entry) = rdata.get(i + 1..i + 1 + l) {
                        if let Some(v) = entry.strip_prefix(b"fn=") {
                            name = Some(String::from_utf8_lossy(v).into_owned());
                        }
                    }
                    i += 1 + l;
                }
            }
            33 if rdata.len() >= 6 => port = u16::from_be_bytes([rdata[4], rdata[5]]),
            1 if rdata.len() == 4 => ip = Some(Ipv4Addr::new(rdata[0], rdata[1], rdata[2], rdata[3]).to_string()),
            _ => {}
        }
        pos = rdata_at + rdlen;
    }
    if !is_cast {
        return None;
    }
    Some(CastDevice {
        name: name.filter(|n| !n.trim().is_empty()).unwrap_or_else(|| "Chromecast".into()),
        ip: ip.unwrap_or_else(|| from.to_string()),
        port: if port == 0 { 8009 } else { port },
    })
}

/* ───────────── CASTV2 framing (hand-rolled protobuf CastMessage) ───────────── */

fn put_varint(b: &mut Vec<u8>, mut v: u64) {
    loop {
        let byte = (v & 0x7F) as u8;
        v >>= 7;
        if v == 0 {
            b.push(byte);
            return;
        }
        b.push(byte | 0x80);
    }
}

fn put_str(b: &mut Vec<u8>, field: u8, s: &str) {
    b.push((field << 3) | 2);
    put_varint(b, s.len() as u64);
    b.extend_from_slice(s.as_bytes());
}

fn encode_message(src: &str, dst: &str, ns: &str, payload: &str) -> Vec<u8> {
    let mut b = vec![0x08, 0x00]; // protocol_version = CASTV2_1_0
    put_str(&mut b, 2, src);
    put_str(&mut b, 3, dst);
    put_str(&mut b, 4, ns);
    b.extend_from_slice(&[0x28, 0x00]); // payload_type = STRING
    put_str(&mut b, 6, payload);
    let mut out = (b.len() as u32).to_be_bytes().to_vec();
    out.extend(b);
    out
}

#[derive(Debug, Default, PartialEq)]
struct CastFrame {
    source: String,
    namespace: String,
    payload: String,
}

fn get_varint(b: &[u8], pos: &mut usize) -> Option<u64> {
    let mut v = 0u64;
    for shift in (0..64).step_by(7) {
        let byte = *b.get(*pos)?;
        *pos += 1;
        v |= ((byte & 0x7F) as u64) << shift;
        if byte & 0x80 == 0 {
            return Some(v);
        }
    }
    None
}

fn decode_message(b: &[u8]) -> Option<CastFrame> {
    let mut frame = CastFrame::default();
    let mut pos = 0;
    while pos < b.len() {
        let key = get_varint(b, &mut pos)?;
        match key & 7 {
            0 => {
                get_varint(b, &mut pos)?;
            }
            2 => {
                let len = get_varint(b, &mut pos)? as usize;
                let bytes = b.get(pos..pos.checked_add(len)?)?;
                pos += len;
                let text = String::from_utf8_lossy(bytes).into_owned();
                match key >> 3 {
                    2 => frame.source = text,
                    4 => frame.namespace = text,
                    6 => frame.payload = text,
                    _ => {}
                }
            }
            _ => return None,
        }
    }
    Some(frame)
}

async fn send<W: AsyncWrite + Unpin>(w: &mut W, dst: &str, ns: &str, payload: Value) -> Result<(), String> {
    w.write_all(&encode_message(SENDER, dst, ns, &payload.to_string()))
        .await
        .map_err(|e| format!("Chromecast: error de envío ({e})"))
}

async fn read_frame<R: AsyncRead + Unpin>(r: &mut R) -> Result<CastFrame, String> {
    let mut len = [0u8; 4];
    r.read_exact(&mut len).await.map_err(|_| "Chromecast cerró la conexión".to_string())?;
    let n = u32::from_be_bytes(len) as usize;
    if n > MAX_FRAME {
        return Err("Chromecast envió un mensaje demasiado grande".into());
    }
    let mut buf = vec![0u8; n];
    r.read_exact(&mut buf).await.map_err(|_| "Chromecast cerró la conexión".to_string())?;
    decode_message(&buf).ok_or_else(|| "Mensaje de Chromecast no válido".into())
}

/* ───────────── TLS (receivers use self-signed certificates) ───────────── */

#[derive(Debug)]
struct AcceptCastCert(Arc<rustls::crypto::CryptoProvider>);

impl rustls::client::danger::ServerCertVerifier for AcceptCastCert {
    fn verify_server_cert(
        &self,
        _end_entity: &rustls::pki_types::CertificateDer<'_>,
        _intermediates: &[rustls::pki_types::CertificateDer<'_>],
        _server_name: &rustls::pki_types::ServerName<'_>,
        _ocsp: &[u8],
        _now: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        // Only used for LAN Cast receivers addressed by IP; their certificates are self-signed.
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

fn is_lan_ip(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_private() || v4.is_link_local(),
        IpAddr::V6(_) => false,
    }
}

/* ───────────── Session ───────────── */

#[derive(Debug)]
enum CastCommand {
    Play,
    Pause,
    Seek(f64),
    Stop,
}

static SESSION: Lazy<Mutex<Option<mpsc::Sender<CastCommand>>>> = Lazy::new(|| Mutex::new(None));

pub fn content_type_for(url: &str) -> &'static str {
    let lower = url.to_ascii_lowercase();
    let path = lower.split('?').next().unwrap_or("");
    if path.ends_with(".m3u8") {
        "application/x-mpegURL"
    } else if path.ends_with(".ts") {
        "video/mp2t"
    } else if path.ends_with(".mkv") {
        "video/x-matroska"
    } else if path.ends_with(".webm") {
        "video/webm"
    } else {
        "video/mp4"
    }
}

/// Launches the Default Media Receiver on `ip:port` and loads `lan_url`.
pub async fn cast_media(
    ip: &str,
    port: u16,
    lan_url: &str,
    content_type: &str,
    title: &str,
    is_live: bool,
    start_sec: f64,
) -> Result<String, String> {
    let addr: IpAddr = ip.parse().map_err(|_| "Dirección de Chromecast no válida".to_string())?;
    if !is_lan_ip(&addr) {
        return Err("Solo se puede transmitir a dispositivos de la red local".into());
    }
    stop().await;

    // Cast receivers negotiate classic TLS 1.2; post-quantum key exchange is irrelevant here.
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(AcceptCastCert(provider)))
        .with_no_client_auth();
    let tcp = tokio::time::timeout(Duration::from_secs(5), TcpStream::connect((addr, port)))
        .await
        .map_err(|_| "Chromecast no respondió".to_string())?
        .map_err(|e| format!("No se pudo conectar con Chromecast ({e})"))?;
    let tls = tokio_rustls::TlsConnector::from(Arc::new(config))
        .connect(rustls::pki_types::ServerName::IpAddress(addr.into()), tcp)
        .await
        .map_err(|e| format!("Fallo TLS con Chromecast ({e})"))?;
    let (mut reader, mut writer) = tokio::io::split(tls);

    send(&mut writer, RECEIVER, NS_CONNECTION, json!({"type": "CONNECT"})).await?;
    send(&mut writer, RECEIVER, NS_RECEIVER, json!({"type": "LAUNCH", "appId": DEFAULT_MEDIA_RECEIVER, "requestId": 1})).await?;

    let handshake = async {
        let mut transport: Option<String> = None;
        loop {
            let frame = read_frame(&mut reader).await?;
            let msg: Value = serde_json::from_str(&frame.payload).unwrap_or(Value::Null);
            let kind = msg["type"].as_str().unwrap_or("");
            match (frame.namespace.as_str(), kind) {
                (NS_HEARTBEAT, "PING") => send(&mut writer, &frame.source, NS_HEARTBEAT, json!({"type": "PONG"})).await?,
                (NS_RECEIVER, "RECEIVER_STATUS") if transport.is_none() => {
                    let app = msg["status"]["applications"].as_array().and_then(|apps| {
                        apps.iter().find(|a| a["appId"].as_str() == Some(DEFAULT_MEDIA_RECEIVER))
                    });
                    if let Some(tid) = app.and_then(|a| a["transportId"].as_str()) {
                        let tid = tid.to_string();
                        send(&mut writer, &tid, NS_CONNECTION, json!({"type": "CONNECT"})).await?;
                        send(&mut writer, &tid, NS_MEDIA, json!({
                            "type": "LOAD",
                            "requestId": 2,
                            "autoplay": true,
                            "currentTime": if is_live { 0.0 } else { start_sec.max(0.0) },
                            "media": {
                                "contentId": lan_url,
                                "contentType": content_type,
                                "streamType": if is_live { "LIVE" } else { "BUFFERED" },
                                "metadata": {"metadataType": 0, "title": title},
                            },
                        })).await?;
                        transport = Some(tid);
                    }
                }
                (NS_RECEIVER, "LAUNCH_ERROR") => return Err("El Chromecast no pudo abrir el reproductor".to_string()),
                (NS_MEDIA, "LOAD_FAILED") | (NS_MEDIA, "LOAD_CANCELLED") => {
                    return Err("El Chromecast rechazó el vídeo (formato o red)".to_string())
                }
                (NS_MEDIA, "MEDIA_STATUS") => {
                    let session = msg["status"][0]["mediaSessionId"].as_i64();
                    if let (Some(t), Some(s)) = (transport.clone(), session) {
                        return Ok((t, s));
                    }
                }
                _ => {}
            }
        }
    };
    let (transport, media_session) = tokio::time::timeout(Duration::from_secs(20), handshake)
        .await
        .map_err(|_| "El Chromecast no confirmó la reproducción".to_string())??;

    let (tx, mut rx) = mpsc::channel::<CastCommand>(8);
    *SESSION.lock().await = Some(tx);
    let (in_tx, mut in_rx) = mpsc::channel::<CastFrame>(16);
    tokio::spawn(async move {
        while let Ok(frame) = read_frame(&mut reader).await {
            if in_tx.send(frame).await.is_err() {
                break;
            }
        }
    });
    tokio::spawn(async move {
        let mut media_session = media_session;
        let mut request_id = 10i64;
        let mut ping = tokio::time::interval(Duration::from_secs(5));
        loop {
            tokio::select! {
                frame = in_rx.recv() => {
                    let Some(frame) = frame else { break };
                    let msg: Value = serde_json::from_str(&frame.payload).unwrap_or(Value::Null);
                    match (frame.namespace.as_str(), msg["type"].as_str().unwrap_or("")) {
                        (NS_HEARTBEAT, "PING") => {
                            if send(&mut writer, &frame.source, NS_HEARTBEAT, json!({"type": "PONG"})).await.is_err() { break; }
                        }
                        (NS_MEDIA, "MEDIA_STATUS") => {
                            if let Some(s) = msg["status"][0]["mediaSessionId"].as_i64() { media_session = s; }
                        }
                        (NS_CONNECTION, "CLOSE") => break,
                        _ => {}
                    }
                }
                cmd = rx.recv() => {
                    request_id += 1;
                    let (payload, close) = match cmd {
                        Some(CastCommand::Play) => (json!({"type": "PLAY", "mediaSessionId": media_session, "requestId": request_id}), false),
                        Some(CastCommand::Pause) => (json!({"type": "PAUSE", "mediaSessionId": media_session, "requestId": request_id}), false),
                        Some(CastCommand::Seek(t)) => (json!({"type": "SEEK", "mediaSessionId": media_session, "currentTime": t.max(0.0), "requestId": request_id}), false),
                        Some(CastCommand::Stop) | None => (json!({"type": "STOP", "mediaSessionId": media_session, "requestId": request_id}), true),
                    };
                    let _ = send(&mut writer, &transport, NS_MEDIA, payload).await;
                    if close {
                        let _ = send(&mut writer, &transport, NS_CONNECTION, json!({"type": "CLOSE"})).await;
                        break;
                    }
                }
                _ = ping.tick() => {
                    if send(&mut writer, RECEIVER, NS_HEARTBEAT, json!({"type": "PING"})).await.is_err() { break; }
                }
            }
        }
        let _ = writer.shutdown().await;
    });
    Ok(format!("Reproduciendo «{title}» en Chromecast"))
}

async fn command(cmd: CastCommand) -> Result<(), String> {
    let guard = SESSION.lock().await;
    let tx = guard.as_ref().ok_or_else(|| "No hay una sesión de Chromecast activa".to_string())?;
    tx.send(cmd).await.map_err(|_| "La sesión de Chromecast terminó".to_string())
}

pub async fn control(action: &str, seek_sec: Option<f64>) -> Result<(), String> {
    match action {
        "play" => command(CastCommand::Play).await,
        "pause" => command(CastCommand::Pause).await,
        "seek" => command(CastCommand::Seek(seek_sec.unwrap_or(0.0))).await,
        "stop" => {
            stop().await;
            Ok(())
        }
        _ => Err("Acción de Chromecast no válida".into()),
    }
}

pub async fn stop() {
    if let Some(tx) = SESSION.lock().await.take() {
        let _ = tx.send(CastCommand::Stop).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cast_message_round_trip() {
        let bytes = encode_message(SENDER, RECEIVER, NS_RECEIVER, r#"{"type":"GET_STATUS"}"#);
        let len = u32::from_be_bytes(bytes[..4].try_into().unwrap()) as usize;
        assert_eq!(len, bytes.len() - 4);
        let frame = decode_message(&bytes[4..]).unwrap();
        assert_eq!(frame.source, SENDER);
        assert_eq!(frame.namespace, NS_RECEIVER);
        assert_eq!(frame.payload, r#"{"type":"GET_STATUS"}"#);
        assert!(decode_message(&[0x12, 0x50, 0x41]).is_none());
    }

    #[test]
    fn mdns_response_yields_friendly_name_port_and_address() {
        let mut m = vec![0, 0, 0x84, 0, 0, 0, 0, 3, 0, 0, 0, 0];
        let svc = |m: &mut Vec<u8>| {
            for l in ["Sala-123", "_googlecast", "_tcp", "local"] {
                m.push(l.len() as u8);
                m.extend_from_slice(l.as_bytes());
            }
            m.push(0);
        };
        // TXT with fn=
        svc(&mut m);
        let txt = b"\x0dfn=Sala de TV\x05md=CC";
        m.extend_from_slice(&[0, 16, 0, 1, 0, 0, 0, 120, 0, txt.len() as u8]);
        m.extend_from_slice(txt);
        // SRV port 8009 (name compressed to offset 12)
        m.extend_from_slice(&[0xC0, 12, 0, 33, 0, 1, 0, 0, 0, 120, 0, 8, 0, 0, 0, 0, 0x1F, 0x49, 0xC0, 12]);
        // A record
        m.extend_from_slice(&[0xC0, 12, 0, 1, 0, 1, 0, 0, 0, 120, 0, 4, 192, 168, 1, 40]);
        let dev = parse_mdns_response(&m, "10.0.0.9".parse().unwrap()).unwrap();
        assert_eq!(dev, CastDevice { name: "Sala de TV".into(), ip: "192.168.1.40".into(), port: 8009 });
        // Queries and unrelated services are ignored.
        let mut q = build_mdns_query("_googlecast._tcp.local");
        assert!(parse_mdns_response(&q, "10.0.0.9".parse().unwrap()).is_none());
        q[2] = 0x84;
        q[5] = 0;
        assert!(parse_mdns_response(&q, "10.0.0.9".parse().unwrap()).is_none());
    }

    #[test]
    fn only_lan_receivers_and_sensible_content_types() {
        assert!(is_lan_ip(&"192.168.0.5".parse().unwrap()));
        assert!(!is_lan_ip(&"8.8.8.8".parse().unwrap()));
        assert_eq!(content_type_for("http://x/a/index.m3u8?s=1"), "application/x-mpegURL");
        assert_eq!(content_type_for("http://x/movie.MKV"), "video/x-matroska");
        assert_eq!(content_type_for("http://x/stream?session=abc"), "video/mp4");
    }
}
