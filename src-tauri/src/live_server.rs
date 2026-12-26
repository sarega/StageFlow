use qrcode::render::svg;
use qrcode::QrCode;
use serde::{Deserialize, Serialize};
use std::net::UdpSocket;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, oneshot};

const REMOTE_HTML: &str = include_str!("../../remote.html");

#[derive(Serialize, Clone)]
pub struct LiveServerStatus {
    pub running: bool,
    pub url: String,
    pub ip: String,
    pub port: u16,
    pub pin: String,
    pub qr_svg: String,
    pub clients: usize,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct RemoteCommandPayload {
    pub action: String,
    pub item_id: Option<String>,
}

#[derive(Deserialize)]
struct CommandRequest {
    pin: String,
    action: String,
    #[serde(rename = "itemId")]
    item_id: Option<String>,
}

#[derive(Deserialize)]
struct PinRequest {
    pin: String,
}

struct SharedLive {
    latest_state: Mutex<String>,
    tx: broadcast::Sender<String>,
    pin: String,
    clients: AtomicUsize,
}

struct RunningServer {
    shutdown_tx: Option<oneshot::Sender<()>>,
    ip: String,
    port: u16,
    pin: String,
    qr_svg: String,
    shared: Arc<SharedLive>,
}

pub struct LiveServerManager {
    inner: Mutex<Option<RunningServer>>,
}

impl LiveServerManager {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(None),
        }
    }

    pub fn status(&self) -> LiveServerStatus {
        let guard = self.inner.lock().unwrap();
        if let Some(ref srv) = *guard {
            LiveServerStatus {
                running: true,
                url: format!("http://{}:{}", srv.ip, srv.port),
                ip: srv.ip.clone(),
                port: srv.port,
                pin: srv.pin.clone(),
                qr_svg: srv.qr_svg.clone(),
                clients: srv.shared.clients.load(Ordering::Relaxed),
            }
        } else {
            LiveServerStatus {
                running: false,
                url: String::new(),
                ip: String::new(),
                port: 0,
                pin: String::new(),
                qr_svg: String::new(),
                clients: 0,
            }
        }
    }

    pub fn broadcast(&self, state_json: String) {
        let guard = self.inner.lock().unwrap();
        if let Some(ref srv) = *guard {
            if let Ok(mut latest) = srv.shared.latest_state.lock() {
                *latest = state_json.clone();
            }
            let _ = srv.shared.tx.send(state_json);
        }
    }

    pub fn stop(&self) {
        let mut guard = self.inner.lock().unwrap();
        if let Some(mut srv) = guard.take() {
            if let Some(tx) = srv.shutdown_tx.take() {
                let _ = tx.send(());
            }
        }
    }

    pub async fn start(&self, app: AppHandle, preferred_port: u16) -> Result<LiveServerStatus, String> {
        {
            let guard = self.inner.lock().unwrap();
            if guard.is_some() {
                drop(guard);
                return Ok(self.status());
            }
        }

        // Try preferred port, then fallback ports
        let mut listener = None;
        let mut bound_port = preferred_port;
        for offset in 0..10u16 {
            let p = preferred_port.saturating_add(offset);
            if let Ok(l) = TcpListener::bind(("0.0.0.0", p)).await {
                listener = Some(l);
                bound_port = p;
                break;
            }
        }
        let listener = listener.ok_or_else(|| "Unable to bind local server port".to_string())?;

        let ip = detect_lan_ip().unwrap_or_else(|| "127.0.0.1".to_string());
        let url = format!("http://{}:{}", ip, bound_port);
        let pin = generate_4digit_pin();
        let qr_svg = generate_qr_svg(&url);

        let (tx, _rx) = broadcast::channel::<String>(32);
        let shared = Arc::new(SharedLive {
            latest_state: Mutex::new("{}".to_string()),
            tx,
            pin: pin.clone(),
            clients: AtomicUsize::new(0),
        });

        let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
        let shared_for_task = Arc::clone(&shared);
        let app_for_task = app.clone();

        tauri::async_runtime::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut shutdown_rx => {
                        break;
                    }
                    accept_res = listener.accept() => {
                        if let Ok((stream, _addr)) = accept_res {
                            let s_clone = Arc::clone(&shared_for_task);
                            let a_clone = app_for_task.clone();
                            tauri::async_runtime::spawn(async move {
                                handle_connection(stream, s_clone, a_clone).await;
                            });
                        }
                    }
                }
            }
        });

        {
            let mut guard = self.inner.lock().unwrap();
            *guard = Some(RunningServer {
                shutdown_tx: Some(shutdown_tx),
                ip,
                port: bound_port,
                pin,
                qr_svg,
                shared,
            });
        }

        Ok(self.status())
    }
}

fn detect_lan_ip() -> Option<String> {
    // Works even completely offline on a local Wi-Fi router (no packets actually sent on UDP connect)
    for target in ["192.168.1.1:80", "10.0.0.1:80", "8.8.8.8:80"] {
        if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
            if sock.connect(target).is_ok() {
                if let Ok(addr) = sock.local_addr() {
                    let ip = addr.ip().to_string();
                    if !ip.starts_with("127.") && ip != "0.0.0.0" {
                        return Some(ip);
                    }
                }
            }
        }
    }
    None
}

fn generate_4digit_pin() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(4242);
    format!("{:04}", (nanos % 9000) + 1000)
}

fn generate_qr_svg(url: &str) -> String {
    match QrCode::new(url.as_bytes()) {
        Ok(code) => code
            .render::<svg::Color>()
            .min_dimensions(220, 220)
            .dark_color(svg::Color("#0f172a"))
            .light_color(svg::Color("#ffffff"))
            .build(),
        Err(_) => String::new(),
    }
}

async fn write_response(stream: &mut TcpStream, status: &str, content_type: &str, body: &[u8]) {
    let header = format!(
        "HTTP/1.1 {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nCache-Control: no-cache\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n",
        status,
        content_type,
        body.len()
    );
    let _ = stream.write_all(header.as_bytes()).await;
    let _ = stream.write_all(body).await;
    let _ = stream.flush().await;
}

async fn handle_connection(mut stream: TcpStream, shared: Arc<SharedLive>, app: AppHandle) {
    let mut buf = vec![0u8; 8192];
    let n = match stream.read(&mut buf).await {
        Ok(n) if n > 0 => n,
        _ => return,
    };

    let req_str = String::from_utf8_lossy(&buf[..n]);
    let mut lines = req_str.lines();
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("/");

    let body = req_str
        .split("\r\n\r\n")
        .nth(1)
        .unwrap_or("")
        .trim();

    if method == "GET" && (path == "/" || path.starts_with("/?")) {
        write_response(&mut stream, "200 OK", "text/html; charset=utf-8", REMOTE_HTML.as_bytes()).await;
        return;
    }

    if method == "GET" && path == "/api/state" {
        let json = shared
            .latest_state
            .lock()
            .map(|s| s.clone())
            .unwrap_or_else(|_| "{}".to_string());
        write_response(&mut stream, "200 OK", "application/json; charset=utf-8", json.as_bytes()).await;
        return;
    }

    if method == "GET" && path == "/api/events" {
        let headers = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\nAccess-Control-Allow-Origin: *\r\n\r\n";
        if stream.write_all(headers.as_bytes()).await.is_err() {
            return;
        }
        shared.clients.fetch_add(1, Ordering::Relaxed);
        let _ = app.emit("live-clients-changed", shared.clients.load(Ordering::Relaxed));

        // Send initial state immediately
        let initial = shared
            .latest_state
            .lock()
            .map(|s| s.clone())
            .unwrap_or_else(|_| "{}".to_string());
        let first_msg = format!("data: {}\n\n", initial);
        if stream.write_all(first_msg.as_bytes()).await.is_err() {
            shared.clients.fetch_sub(1, Ordering::Relaxed);
            let _ = app.emit("live-clients-changed", shared.clients.load(Ordering::Relaxed));
            return;
        }

        let mut rx = shared.tx.subscribe();
        let mut ping = tokio::time::interval(std::time::Duration::from_secs(15));
        loop {
            tokio::select! {
                _ = ping.tick() => {
                    if stream.write_all(b": ping\n\n").await.is_err() {
                        break;
                    }
                }
                msg = rx.recv() => {
                    match msg {
                        Ok(data) => {
                            let frame = format!("data: {}\n\n", data);
                            if stream.write_all(frame.as_bytes()).await.is_err() {
                                break;
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(_) => break,
                    }
                }
            }
        }

        shared.clients.fetch_sub(1, Ordering::Relaxed);
        let _ = app.emit("live-clients-changed", shared.clients.load(Ordering::Relaxed));
        return;
    }

    if method == "POST" && path == "/api/verify-pin" {
        if let Ok(req) = serde_json::from_str::<PinRequest>(body) {
            if req.pin == shared.pin {
                write_response(&mut stream, "200 OK", "application/json", b"{\"ok\":true}").await;
                return;
            }
        }
        write_response(&mut stream, "403 Forbidden", "application/json", b"{\"ok\":false}").await;
        return;
    }

    if method == "POST" && path == "/api/command" {
        if let Ok(req) = serde_json::from_str::<CommandRequest>(body) {
            if req.pin == shared.pin {
                let _ = app.emit(
                    "remote-command",
                    RemoteCommandPayload {
                        action: req.action,
                        item_id: req.item_id,
                    },
                );
                write_response(&mut stream, "200 OK", "application/json", b"{\"ok\":true}").await;
                return;
            }
        }
        write_response(&mut stream, "403 Forbidden", "application/json", b"{\"ok\":false}").await;
        return;
    }

    write_response(&mut stream, "404 Not Found", "text/plain", b"Not Found").await;
}
