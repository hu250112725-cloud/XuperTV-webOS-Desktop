//! Playback-only remote. The QR grants temporary access to one private LAN address.
use once_cell::sync::Lazy;
use std::{
    collections::VecDeque,
    net::{IpAddr, Ipv4Addr, UdpSocket},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

#[derive(Default)]
struct Control {
    peer: Option<IpAddr>,
    actions: VecDeque<String>,
    status: String,
}
struct Session {
    state: Arc<Mutex<Control>>,
    task: tokio::task::JoinHandle<()>,
}
static ACTIVE: Lazy<Mutex<Option<Session>>> = Lazy::new(|| Mutex::new(None));

#[tauri::command]
pub fn mobile_stop() {
    if let Ok(mut slot) = ACTIVE.lock() {
        if let Some(session) = slot.take() {
            session.task.abort();
        }
    }
}

#[tauri::command]
pub fn mobile_sync(status: String) -> Option<Vec<String>> {
    let slot = ACTIVE.lock().ok()?;
    let session = slot.as_ref()?;
    if session.task.is_finished() {
        return None;
    }
    let mut data = session.state.lock().ok()?;
    data.status = status.chars().take(96).collect();
    Some(data.actions.drain(..).collect())
}

#[tauri::command]
pub async fn mobile_start() -> Result<String, String> {
    // UDP route lookup only. No packet is sent.
    let unavailable = "Conecta el equipo a una red privada para vincular el móvil.";
    let ip = {
        let socket = UdpSocket::bind("0.0.0.0:0").map_err(|_| unavailable)?;
        socket.connect("192.168.1.1:80").map_err(|_| unavailable)?;
        match socket.local_addr().map_err(|_| unavailable)?.ip() {
            IpAddr::V4(ip) if ip.is_private() => ip,
            _ => return Err(unavailable.into()),
        }
    };
    let listener = TcpListener::bind((ip, 0)).await.map_err(|_| unavailable)?;
    let host = listener.local_addr().map_err(|_| unavailable)?.to_string();
    let mut bytes = [0u8; 24];
    getrandom::fill(&mut bytes).map_err(|_| "No se pudo vincular el mando.")?;
    let token: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let link = format!("http://{host}/#{token}");
    let state = Arc::new(Mutex::new(Control::default()));
    let shared = state.clone();
    let task = tokio::spawn(async move {
        let started = Instant::now();
        loop {
            let paired = shared.lock().map(|g| g.peer.is_some()).unwrap_or(false);
            let expiry = if paired { 7200 } else { 120 };
            let Some(left) = Duration::from_secs(expiry).checked_sub(started.elapsed()) else {
                break;
            };
            let Ok(Ok((mut stream, addr))) = tokio::time::timeout(left, listener.accept()).await
            else {
                break;
            };
            if !private_peer(addr.ip()) {
                continue;
            }
            let _ = tokio::time::timeout(
                Duration::from_secs(2).min(left),
                serve(&mut stream, addr.ip(), &host, &token, &shared),
            )
            .await;
        }
    });
    let mut slot = ACTIVE.lock().map_err(|_| "Mando ocupado")?;
    if let Some(old) = slot.replace(Session { state, task }) {
        old.task.abort();
    }
    Ok(link)
}

fn private_peer(ip: IpAddr) -> bool {
    matches!(ip,IpAddr::V4(v) if Ipv4Addr::is_private(&v))
}

fn process<'a>(
    req: &str,
    peer: IpAddr,
    host: &str,
    token: &str,
    data: &'a mut Control,
) -> Option<(&'static str, &'a str)> {
    let mut lines = req.lines();
    let mut parts = lines.next()?.split_whitespace();
    let method = parts.next()?;
    let path = parts.next()?;
    let mut valid_host = false;
    let mut valid_token = false;
    let mut same_origin = false;
    for line in lines.take_while(|l| !l.is_empty()) {
        let (k, v) = line.split_once(':')?;
        match k.to_ascii_lowercase().as_str() {
            "host" => valid_host = v.trim() == host,
            "origin" => same_origin = v.trim().strip_prefix("http://") == Some(host),
            "x-pair" => valid_token = !token.is_empty() && v.trim() == token,
            _ => {}
        }
    }
    if !valid_host || !private_peer(peer) {
        return None;
    }
    if method == "GET" && path == "/" {
        return Some(("text/html", include_str!("mobile.html")));
    }
    if method != "POST" || !same_origin || !valid_token || data.peer.is_some_and(|ip| ip != peer) {
        return None;
    }
    match path {
        "/status" => data.peer = Some(peer),
        "/play" | "/back" | "/forward" | "/mute" | "/up" | "/down" | "/next"
            if data.peer == Some(peer) && data.actions.len() < 8 =>
        {
            data.actions.push_back(path[1..].into())
        }
        _ => return None,
    }
    Some(("text/plain", &data.status))
}

async fn serve(
    stream: &mut TcpStream,
    peer: IpAddr,
    host: &str,
    token: &str,
    state: &Mutex<Control>,
) -> std::io::Result<()> {
    let mut buf = [0u8; 4096];
    let mut n = 0;
    while n < buf.len() {
        let size = stream.read(&mut buf[n..]).await?;
        if size == 0 {
            return Ok(());
        }
        n += size;
        if buf[..n].windows(4).any(|x| x == b"\r\n\r\n") {
            break;
        }
    }
    if !buf[..n].windows(4).any(|x| x == b"\r\n\r\n") {
        return Ok(());
    }
    let response = {
        let Ok(mut data) = state.lock() else {
            return Ok(());
        };
        let (code, kind, body) = match process(
            &String::from_utf8_lossy(&buf[..n]),
            peer,
            host,
            token,
            &mut data,
        ) {
            Some((mime, text)) => ("200 OK", mime, text),
            None => ("403 Forbidden", "text/plain", ""),
        };
        format!("HTTP/1.1 {code}\r\nContent-Type: {kind}; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'; connect-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'\r\nConnection: close\r\n\r\n{body}",body.len())
    };
    stream.write_all(response.as_bytes()).await
}

#[test]
fn mobile_pairing_lifecycle() {
    let mut c = Control::default();
    let p = "192.168.0.2".parse().unwrap();
    let req = "POST /status HTTP/1.1\r\nHost: lan\r\nOrigin: http://lan\r\nX-Pair: local\r\n\r\n";
    assert!(process(req, p, "lan", "other", &mut c).is_none());
    assert!(process(req, p, "lan", "local", &mut c).is_some());
    let play = req.replace("/status", "/play");
    assert!(process(
        &play,
        "192.168.0.3".parse().unwrap(),
        "lan",
        "local",
        &mut c
    )
    .is_none());
    assert!(process(&play, p, "lan", "local", &mut c).is_some());
    assert_eq!(c.actions.pop_front().as_deref(), Some("play"));
}
