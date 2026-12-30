use crate::storage::Store;
mod library;
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Request, State},
    http::{Method, StatusCode as Code, Uri, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use hyper_util::{rt::TokioIo, service::TowerToHyperService};
pub(crate) use library::remember_groups;
use serde_json::{Value, json};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{
    net::TcpListener,
    sync::{Mutex, oneshot},
    task::{JoinHandle, JoinSet},
};

const ASSETS: &[(&str, &str, &[u8])] = include!(concat!(env!("OUT_DIR"), "/assets.rs"));
struct Auth {
    code: Option<String>,
    token: Option<String>,
    playback: Option<(i64, String)>,
    expires: Instant,
    failures: u8,
    reset: Instant,
}
struct Site {
    db: Arc<Store>,
    user: i64,
    root: String,
    host: String,
    origin: String,
    auth: Mutex<Auth>,
}
type Shared = Arc<Site>;
fn secret() -> Result<String, Code> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| Code::INTERNAL_SERVER_ERROR)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}
async fn gate(State(site): State<Shared>, req: Request, next: Next) -> Result<Response, Code> {
    let h = req.headers();
    if h.get(header::HOST).is_none_or(|v| v != site.host.as_str())
        || h.get(header::ORIGIN)
            .is_some_and(|v| v != site.origin.as_str())
        || (req.method() == Method::POST && !h.contains_key(header::ORIGIN))
        || h.get("sec-fetch-site")
            .is_some_and(|v| v != "same-origin" && v != "none")
    {
        return Err(Code::FORBIDDEN);
    }
    let path = req.uri().path();
    if path.starts_with("/api/") && path != "/api/pair" {
        let auth = site.auth.lock().await;
        let bearer = h
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "));
        let playback = auth.playback.as_ref().is_some_and(|(id, key)| {
            path == format!("/api/file/{id}")
                && h.get(header::COOKIE)
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|cookies| {
                        cookies
                            .split(';')
                            .any(|v| v.trim().strip_prefix("tg_play=") == Some(key.as_str()))
                    })
        });
        if auth.token.is_none()
            || (!playback && bearer != auth.token.as_deref())
            || Instant::now() >= auth.expires
        {
            return Err(Code::UNAUTHORIZED);
        }
    }
    let mut response = next.run(req).await;
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    headers.insert("x-content-type-options", "nosniff".parse().unwrap());
    headers.insert("content-security-policy","default-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'".parse().unwrap());
    Ok(response)
}
async fn pair(State(site): State<Shared>, body: String) -> Result<Json<Value>, Code> {
    let mut a = site.auth.lock().await;
    let now = Instant::now();
    if now >= a.reset {
        a.failures = 0;
        a.reset = now + Duration::from_secs(60)
    }
    if a.failures >= 5 {
        return Err(Code::TOO_MANY_REQUESTS);
    }
    if now >= a.expires || a.code.as_deref() != Some(&body) {
        a.failures += 1;
        return Err(Code::UNAUTHORIZED);
    }
    let token = secret()?;
    a.code = None;
    a.token = Some(token.clone());
    a.expires = now + Duration::from_secs(1800);
    Ok(Json(json!({"token":token})))
}
async fn disconnect(State(site): State<Shared>) -> Code {
    let mut auth = site.auth.lock().await;
    auth.token = None;
    auth.playback = None;
    Code::NO_CONTENT
}
async fn asset(uri: Uri) -> Response {
    match ASSETS.iter().find(|(path, _, _)| *path == uri.path()) {
        Some((_, mime, data)) => ([(header::CONTENT_TYPE, *mime)], *data).into_response(),
        None => Code::NOT_FOUND.into_response(),
    }
}
fn routes(site: Shared) -> Router {
    Router::new()
        .route("/api/pair", post(pair))
        .route("/api/disconnect", post(disconnect))
        .route("/api/speed", get(library::speed))
        .route("/api/groups", get(library::groups))
        .route("/api/media", get(library::media))
        .route("/api/thumbnail/{id}", get(library::thumbnail))
        .route("/api/file/{id}", get(library::file))
        .route("/api/play/{id}", post(library::play))
        .fallback(get(asset))
        .layer(DefaultBodyLimit::max(128))
        .layer(middleware::from_fn_with_state(site.clone(), gate))
        .with_state(site)
}
#[cfg(test)]
mod tests;
#[derive(Default)]
pub struct Service(Mutex<Option<Server>>);
struct Server {
    #[cfg(test)]
    site: Shared,
    url: String,
    shutdown: oneshot::Sender<()>,
    task: JoinHandle<()>,
}
mod lan;
async fn serve_socket<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static>(
    socket: T,
    router: Router,
) {
    let svc = TowerToHyperService::new(router);
    let _ = hyper::server::conn::http1::Builder::new()
        .timer(hyper_util::rt::TokioTimer::new())
        .header_read_timeout(Duration::from_secs(10))
        .serve_connection(TokioIo::new(socket), svc)
        .await;
}
impl Server {
    async fn start(
        db: Arc<Store>,
        user: i64,
        root: String,
        port: u16,
        secure: Option<(std::net::Ipv4Addr, tokio_rustls::TlsAcceptor)>,
    ) -> Result<(Self, String), &'static str> {
        let (ip, tls, scheme) = match secure {
            Some((ip, tls)) => (ip, Some(tls), "https"),
            None => (std::net::Ipv4Addr::LOCALHOST, None, "http"),
        };
        let listener = TcpListener::bind((ip, port))
            .await
            .map_err(|_| "地址不可用或端口被占用，请核对本机 IP、换端口或选 0 自动分配")?;
        let host = listener
            .local_addr()
            .map_err(|_| "读取监听地址失败")?
            .to_string();
        let url = format!("{scheme}://{host}");
        let code = secret().map_err(|_| "生成配对码失败")?;
        let now = Instant::now();
        let auth = Mutex::new(Auth {
            code: Some(code.clone()),
            token: None,
            playback: None,
            expires: now + Duration::from_secs(300),
            failures: 0,
            reset: now + Duration::from_secs(60),
        });
        let site = Arc::new(Site {
            db,
            user,
            root,
            host,
            origin: url.clone(),
            auth,
        });
        let router = routes(site.clone());
        let (shutdown, mut stop) = oneshot::channel();
        let task = tokio::spawn(async move {
            let mut connections = JoinSet::new();
            loop {
                tokio::select! {biased;
                _=&mut stop=>break,
                Some(_)=connections.join_next(),if !connections.is_empty()=>{},
                incoming=listener.accept(),if connections.len()<32=>{
                let Ok((socket,peer))=incoming else{break};
                if tls.is_some() && !matches!(peer.ip(),std::net::IpAddr::V4(v) if v.is_private() || v.is_loopback()){continue}
                let socket=crate::network::Lan(socket,!peer.ip().is_loopback());
                let router=router.clone();let tls=tls.clone();
                connections.spawn(async move{
                    if let Some(tls)=tls {
                        if let Ok(Ok(secure))=tokio::time::timeout(Duration::from_secs(10),tls.accept(socket)).await{serve_socket(secure,router).await;}
                    }else{serve_socket(socket,router).await;}
                });
                }
                }
            }
            drop(listener);
            connections.shutdown().await;
        });
        Ok((
            Self {
                #[cfg(test)]
                site,
                url,
                shutdown,
                task,
            },
            code,
        ))
    }
    async fn stop(self) {
        let _ = self.shutdown.send(());
        let _ = self.task.await;
    }
}
#[tauri::command]
pub async fn web_control(
    app: tauri::AppHandle,
    service: tauri::State<'_, Service>,
    action: String,
    port: u16,
    lan: Option<String>,
) -> Result<Value, &'static str> {
    let mut slot = service.0.lock().await;
    if slot.as_ref().is_some_and(|s| s.task.is_finished()) {
        slot.take();
    }
    match action.as_str() {
        "status" => {}
        "stop" => {
            if let Some(server) = slot.take() {
                server.stop().await
            }
        }
        "start" if slot.is_none() => {
            if ASSETS.is_empty() {
                return Err("请先构建前端资源");
            }
            let secure = if let Some(ip) = lan {
                let handle = app.clone();
                Some(
                    tokio::task::spawn_blocking(move || lan::configure(handle, ip))
                        .await
                        .map_err(|_| "载入证书失败")??,
                )
            } else {
                None
            };
            let (db, user, root) = crate::links::download::context(&app)?;
            let (server, code) = Server::start(db, user, root, port, secure).await?;
            let reply = json!({"running":true,"url":server.url,"code":code});
            *slot = Some(server);
            return Ok(reply);
        }
        "start" => return Err("Web 已启动"),
        _ => return Err("操作无效"),
    }
    Ok(match slot.as_ref() {
        Some(s) => json!({"running":true,"url":s.url}),
        None => json!({"running":false}),
    })
}
