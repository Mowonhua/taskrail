use super::super::{
    backup::LocalStore,
    rpc::{Identity, Rpc},
    Result, TopicError, TopicRepository,
};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    body::{Bytes, Incoming},
    header::{AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE},
    server::conn::http1,
    service::service_fn,
    Method, Request, Response, StatusCode,
};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use std::{convert::Infallible, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpListener,
    sync::Semaphore,
    task::{spawn_blocking, JoinSet},
    time::timeout,
};
use tokio_rustls::TlsAcceptor;

pub(super) enum Backend {
    Embedded(Arc<LocalStore>),
    Standalone(TopicRepository),
}

impl Backend {
    fn call(&self, body: &[u8], token: String) -> Result<Value> {
        let value =
            serde_json::from_slice(body).map_err(|_| TopicError::invalid("无效的 JSON 请求。"))?;
        let rpc = Rpc::parse(value)?;
        match self {
            Self::Embedded(store) => rpc.embedded(store, Identity::Session(token)),
            Self::Standalone(repo) => rpc.execute(repo, repo.session(&token)),
        }
    }
}

fn response(status: StatusCode, body: Value) -> Response<Full<Bytes>> {
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json")
        .header(CACHE_CONTROL, "no-store")
        .body(Full::new(Bytes::from(body.to_string())))
        .expect("固定响应头有效")
}

fn error(error: TopicError) -> Response<Full<Bytes>> {
    let status = match error.code {
        "UNAUTHORIZED" | "INVALID_CREDENTIALS" => StatusCode::UNAUTHORIZED,
        "TOPIC_FORBIDDEN" => StatusCode::FORBIDDEN,
        "TOPIC_NOT_FOUND" | "TASK_NOT_FOUND" | "USER_NOT_FOUND" | "ROUTE_NOT_FOUND" => {
            StatusCode::NOT_FOUND
        }
        "TOPIC_CONFLICT" | "TOPIC_EXISTS" | "NAME_TAKEN" | "TASK_LOCKED" | "STALE_LEASE" => {
            StatusCode::CONFLICT
        }
        "TOPIC_STORAGE" => StatusCode::INTERNAL_SERVER_ERROR,
        "TOPIC_LOCKED" => StatusCode::SERVICE_UNAVAILABLE,
        "REQUEST_TOO_LARGE" => StatusCode::PAYLOAD_TOO_LARGE,
        _ => StatusCode::BAD_REQUEST,
    };
    response(status, json!(error))
}

async fn handle(
    req: Request<Incoming>,
    backend: Arc<Backend>,
    jobs: Arc<Semaphore>,
) -> Result<Response<Full<Bytes>>> {
    match (req.method(), req.uri().path()) {
        (&Method::GET, "/api/v1/health") => {
            return Ok(response(StatusCode::OK, json!({"service":"taskrail"})))
        }
        (&Method::POST, "/api/v1/rpc") => (),
        _ => return Err(TopicError::new("ROUTE_NOT_FOUND", "接口不存在。")),
    }
    let headers = req.headers();
    let mime = headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(';').next())
        .unwrap_or_default();
    if !mime.trim().eq_ignore_ascii_case("application/json") {
        return Err(TopicError::invalid("请使用 application/json。"));
    }
    let mut auth = headers.get_all(AUTHORIZATION).iter();
    let token = match auth.next() {
        None => String::new(),
        Some(value) => {
            let (_, token) = value
                .to_str()
                .ok()
                .and_then(|s| s.split_once(' '))
                .filter(|(s, t)| {
                    s.eq_ignore_ascii_case("bearer") && !t.is_empty() && auth.next().is_none()
                })
                .ok_or_else(super::super::accounts::unauthorized)?;
            token.to_owned()
        }
    };
    let body = Limited::new(req.into_body(), 16 * 1024 * 1024)
        .collect()
        .await
        .map_err(|_| TopicError::new("REQUEST_TOO_LARGE", "无法读取请求或请求过大。"))?
        .to_bytes();
    let permit = jobs
        .try_acquire_owned()
        .map_err(|_| TopicError::new("TOPIC_LOCKED", "服务正忙，请稍后重试。"))?;
    spawn_blocking(move || {
        let _permit = permit;
        backend
            .call(&body, token)
            .map(|data| response(StatusCode::OK, data))
    })
    .await
    .map_err(TopicError::storage)?
}

async fn serve_connection<S: AsyncRead + AsyncWrite + Unpin>(
    stream: S,
    backend: Arc<Backend>,
    jobs: Arc<Semaphore>,
) {
    let service = service_fn(move |request| {
        let call = handle(request, backend.clone(), jobs.clone());
        async move { Ok::<_, Infallible>(call.await.unwrap_or_else(error)) }
    });
    let _ = http1::Builder::new()
        .keep_alive(false)
        .serve_connection(TokioIo::new(stream), service)
        .await;
}

pub(super) async fn serve(
    listener: TcpListener,
    tls: Option<TlsAcceptor>,
    backend: Arc<Backend>,
) -> std::io::Result<()> {
    let mut connections = JoinSet::new();
    let jobs = Arc::new(Semaphore::new(8));
    loop {
        while connections.try_join_next().is_some() {}
        let (socket, peer) = match listener.accept().await {
            Ok(connection) => connection,
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::ConnectionAborted
                        | std::io::ErrorKind::ConnectionReset
                        | std::io::ErrorKind::Interrupted
                ) =>
            {
                continue
            }
            Err(e) => return Err(e),
        };
        if connections.len() >= 32
            || !(peer.ip().is_loopback()
                || matches!(peer.ip(), std::net::IpAddr::V4(ip) if tls.is_some() && (ip.is_private() || ip.is_link_local())))
        {
            continue;
        }
        let tls = tls.clone();
        let backend = backend.clone();
        let jobs = jobs.clone();
        connections.spawn(timeout(Duration::from_secs(30), async move {
            if let Some(tls) = tls {
                if let Ok(stream) = tls.accept(socket).await {
                    serve_connection(stream, backend, jobs).await;
                }
            } else {
                serve_connection(socket, backend, jobs).await;
            }
        }));
    }
}
