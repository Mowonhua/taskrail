use super::super::{
    backup::LocalStore,
    rpc::{Identity, Rpc},
    Result, TopicError, TopicRepository,
};
use super::events::Events;
use crate::agent_mcp::{McpBody, McpService};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    body::{Bytes, Incoming},
    header::{AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE},
    server::conn::http1,
    service::service_fn,
    HeaderMap, Method, Request, Response, StatusCode,
};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use std::{convert::Infallible, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpListener,
    sync::{mpsc, OwnedSemaphorePermit, Semaphore},
    task::{spawn_blocking, JoinSet},
    time::{timeout_at, Instant},
};
use tokio_rustls::TlsAcceptor;

pub(super) enum Backend {
    Embedded(Arc<LocalStore>),
    Standalone(TopicRepository),
}

impl Backend {
    fn dispatch(&self, value: Value, token: String) -> Result<Value> {
        let rpc = Rpc::parse(value)?;
        match self {
            Self::Embedded(store) => rpc.embedded(store, Identity::Session(token)),
            Self::Standalone(repo) => rpc.execute(repo, repo.session(&token)),
        }
    }

    fn repo(&self) -> &TopicRepository {
        match self {
            Self::Embedded(store) => &store.repo,
            Self::Standalone(repo) => repo,
        }
    }

    fn mcp(self: &Arc<Self>, origin: url::Url) -> std::io::Result<McpService> {
        let backend = self.clone();
        McpService::new(self.repo().clone(), &[origin], move |token, request| {
            backend.dispatch(request, token.to_owned())
        })
        .ok_or_else(|| std::io::Error::other("缺少 MCP 服务地址。"))
    }
}

fn response(status: StatusCode, body: Value) -> Response<McpBody> {
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json")
        .header(CACHE_CONTROL, "no-store")
        .body(Full::new(Bytes::from(body.to_string())).boxed())
        .expect("固定响应头有效")
}

fn error(error: TopicError) -> Response<McpBody> {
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

#[derive(Clone)]
struct Limits {
    jobs: Arc<Semaphore>,
    events: Arc<Semaphore>,
}

fn permit(limit: Arc<Semaphore>) -> Result<OwnedSemaphorePermit> {
    limit
        .try_acquire_owned()
        .map_err(|_| TopicError::new("TOPIC_LOCKED", "服务正忙，请稍后重试。"))
}

fn bearer(headers: &HeaderMap) -> Result<String> {
    let mut auth = headers.get_all(AUTHORIZATION).iter();
    let Some(value) = auth.next() else {
        return Ok(String::new());
    };
    let (_, token) = value
        .to_str()
        .ok()
        .and_then(|s| s.split_once(' '))
        .filter(|(s, t)| s.eq_ignore_ascii_case("bearer") && !t.is_empty() && auth.next().is_none())
        .ok_or_else(super::super::accounts::unauthorized)?;
    Ok(token.to_owned())
}

async fn handle(
    req: Request<Incoming>,
    backend: Arc<Backend>,
    mcp: McpService,
    limits: Limits,
    stream: mpsc::Sender<Events>,
) -> Result<Response<McpBody>> {
    match (req.method(), req.uri().path()) {
        (_, "/mcp") => {
            let _permit = permit(limits.jobs)?;
            return Ok(mcp.handle(req).await);
        }
        (&Method::GET, "/api/v1/agent/events") => {
            let token = bearer(req.headers())?;
            let (events, response) =
                Events::open(backend.repo(), token, permit(limits.events)?).await?;
            stream
                .try_send(events)
                .map_err(|_| TopicError::invalid("连接已关闭。"))?;
            return Ok(response);
        }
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
    let token = bearer(headers)?;
    let body = Limited::new(req.into_body(), 16 * 1024 * 1024)
        .collect()
        .await
        .map_err(|_| TopicError::new("REQUEST_TOO_LARGE", "无法读取请求或请求过大。"))?
        .to_bytes();
    let permit = permit(limits.jobs)?;
    spawn_blocking(move || {
        let _permit = permit;
        let value =
            serde_json::from_slice(&body).map_err(|_| TopicError::invalid("无效的 JSON 请求。"))?;
        backend
            .dispatch(value, token)
            .map(|data| response(StatusCode::OK, data))
    })
    .await
    .map_err(TopicError::storage)?
}

async fn serve_connection<S: AsyncRead + AsyncWrite + Unpin>(
    stream: S,
    backend: Arc<Backend>,
    mcp: McpService,
    limits: Limits,
    socket_permit: OwnedSemaphorePermit,
    deadline: Instant,
) {
    let (stream_tx, mut stream_rx) = mpsc::channel(1);
    let service = service_fn(move |request| {
        let call = handle(
            request,
            backend.clone(),
            mcp.clone(),
            limits.clone(),
            stream_tx.clone(),
        );
        async move { Ok::<_, Infallible>(call.await.unwrap_or_else(error)) }
    });
    let connection = http1::Builder::new()
        .keep_alive(false)
        .serve_connection(TokioIo::new(stream), service);
    tokio::pin!(connection);
    let events = tokio::select! {
        _ = timeout_at(deadline, &mut connection) => return,
        Some(events) = stream_rx.recv() => events,
    };
    // 只有鉴权成功且已取得独立名额的事件流可以脱离普通连接的超时与限额。
    drop(socket_permit);
    tokio::select! {
        _ = &mut connection => (),
        _ = events.run() => {
            let _ = tokio::time::timeout(Duration::from_secs(1), &mut connection).await;
        },
    }
}

pub(super) async fn serve(
    listener: TcpListener,
    tls: Option<TlsAcceptor>,
    backend: Arc<Backend>,
) -> std::io::Result<()> {
    let scheme = if tls.is_some() { "https" } else { "http" };
    let origin = url::Url::parse(&format!("{scheme}://{}", listener.local_addr()?))
        .map_err(std::io::Error::other)?;
    let mcp = backend.mcp(origin)?;
    let mut connections = JoinSet::new();
    let repo = backend.repo().clone();
    connections.spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(86400)).await;
            let repo = repo.clone();
            if let Err(err) =
                tokio::task::spawn_blocking(move || repo.write(super::super::reading::purge))
                    .await
                    .unwrap_or_else(|e| Err(TopicError::storage(e)))
            {
                eprintln!("清理讨论阅读记录失败：{err:?}");
            }
        }
    });
    let sockets = Arc::new(Semaphore::new(32));
    let limits = Limits {
        jobs: Arc::new(Semaphore::new(8)),
        events: Arc::new(Semaphore::new(32)),
    };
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
        let Ok(socket_permit) = sockets.clone().try_acquire_owned() else {
            continue;
        };
        if !(peer.ip().is_loopback()
            || matches!(peer.ip(), std::net::IpAddr::V4(ip) if tls.is_some() && (ip.is_private() || ip.is_link_local())))
        {
            continue;
        }
        let tls = tls.clone();
        let backend = backend.clone();
        let mcp = mcp.clone();
        let limits = limits.clone();
        let deadline = Instant::now() + Duration::from_secs(30);
        connections.spawn(async move {
            if let Some(tls) = tls {
                if let Ok(Ok(stream)) = timeout_at(deadline, tls.accept(socket)).await {
                    serve_connection(stream, backend, mcp, limits, socket_permit, deadline).await;
                }
            } else {
                serve_connection(socket, backend, mcp, limits, socket_permit, deadline).await;
            }
        });
    }
}
