mod response;

use crate::{
    agent_cli::binding::BoundAgent,
    agent_tools::{redact_secret, valid_token, ToolError, ToolResult, ACTIONS, PAIR},
    topics::{self, AccountKind, TopicRepository},
};
use http::request::Parts;
use http_body_util::{combinators::BoxBody, BodyExt, Full};
use hyper::{
    body::{Bytes, Incoming},
    header, HeaderMap, Request, Response, StatusCode,
};
use rmcp::{
    model::{
        CallToolRequestParams, CallToolResponse, Implementation, ListToolsResult,
        PaginatedRequestParams, ServerCapabilities, ServerConfig,
    },
    service::{RequestContext, RoleServer},
    transport::streamable_http_server::{
        session::never::NeverSessionManager, StreamableHttpServerConfig, StreamableHttpService,
    },
    ErrorData, ServerHandler,
};
use serde_json::Value;
use std::{convert::Infallible, future::Future, pin::Pin, sync::Arc};
use url::Url;

type StdioCall = dyn Fn(Value) -> Pin<Box<dyn Future<Output = ToolResult> + Send>> + Send + Sync;
type SessionRpc = dyn Fn(&str, Value) -> topics::Result<Value> + Send + Sync;

#[derive(Clone)]
pub(crate) enum ToolServer {
    Stdio(Arc<StdioCall>),
    Bound(Arc<BoundAgent>),
    Http(Arc<SessionRpc>),
}

impl ServerHandler for ToolServer {
    fn get_info(&self) -> ServerConfig {
        let workflow = "先用 taskrail_profile 核对身份，再按顺序处理收件箱并确认已处理的最后一个编号。接取后使用返回的 fence，运行中定期发送心跳。评论、交付、恢复执行和停止确认是独立动作。仅读取文本的宿主请传 textOnly:true。";
        let instructions = match self {
            Self::Bound(_) => {
                format!("首次绑定如需配对，仅按接入指引调用 taskrail_pair。{workflow}")
            }
            _ => workflow.to_owned(),
        };
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("taskrail", env!("CARGO_PKG_VERSION")))
            .with_instructions(instructions)
    }

    async fn list_tools(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        let mut tools: Vec<_> = ACTIONS.iter().map(|action| action.tool()).collect();
        if let Self::Bound(agent) = self {
            if agent.pending().await {
                tools.push(PAIR.tool());
            }
        }
        Ok(ListToolsResult::with_all_items(tools))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let pair = matches!(self, Self::Bound(_)).then_some(&PAIR);
        let action = ACTIONS
            .iter()
            .chain(pair)
            .find(|action| request.name.strip_prefix("taskrail_") == Some(action.name))
            .ok_or_else(|| ErrorData::invalid_params("未知 Taskrail 工具。", None))?;
        let mut args = request.arguments.unwrap_or_default();
        let mut view = response::View::default();
        let input = view
            .extract(action.name, &mut args)
            .and_then(|()| action.request(args));
        let result = match input {
            Err(error) => Err(error),
            Ok(request) => match self {
                Self::Stdio(call) => call(request).await,
                Self::Bound(agent) => agent.call(request).await,
                Self::Http(dispatch) => {
                    let token = context
                        .extensions
                        .get::<Parts>()
                        .and_then(|parts| parts.extensions.get::<AgentToken>())
                        .ok_or_else(|| ErrorData::internal_error("缺少 Agent 会话上下文。", None))?
                        .clone();
                    let dispatch = dispatch.clone();
                    tokio::task::spawn_blocking(move || {
                        let mut value = dispatch(&token.0, request).map_err(ToolError::from)?;
                        redact_secret(&mut value, &token.0);
                        Ok(value)
                    })
                    .await
                    .unwrap_or_else(|_| {
                        Err(ToolError::new("INTERNAL_ERROR", "无法执行 Taskrail 请求。"))
                    })
                }
            },
        };
        Ok(view.render(action.name, result).into())
    }
}

pub type McpBody = BoxBody<Bytes, Infallible>;

#[derive(Clone)]
pub struct McpService {
    repository: TopicRepository,
    service: StreamableHttpService<ToolServer, NeverSessionManager>,
}

impl McpService {
    /// origins 使用服务公布的地址。dispatch 在阻塞线程调用，须通过同一 RPC 入口按令牌解析业务会话。
    pub fn new(
        repository: TopicRepository,
        origins: &[Url],
        dispatch: impl Fn(&str, Value) -> topics::Result<Value> + Send + Sync + 'static,
    ) -> Option<Self> {
        if origins.is_empty() {
            return None;
        }
        let config = StreamableHttpServerConfig::default()
            .with_json_response(true)
            .with_legacy_session_mode(false)
            .with_allowed_hosts(
                origins
                    .iter()
                    .map(|url| url[url::Position::BeforeHost..url::Position::AfterPort].to_owned()),
            )
            .with_allowed_origins(origins.iter().map(|url| url.origin().ascii_serialization()))
            .enforce_origin_validation();
        let handler = ToolServer::Http(Arc::new(dispatch));
        let service = StreamableHttpService::new(
            move || Ok(handler.clone()),
            Arc::new(NeverSessionManager::default()),
            config,
        );
        Some(Self {
            repository,
            service,
        })
    }

    pub async fn handle(&self, mut request: Request<Incoming>) -> Response<McpBody> {
        let unauthorized = || {
            let mut response = response(StatusCode::UNAUTHORIZED, ToolError::unauthorized());
            response.headers_mut().insert(
                header::WWW_AUTHENTICATE,
                hyper::header::HeaderValue::from_static("Bearer"),
            );
            response
        };
        if request.uri().path() != "/mcp" {
            return response(
                StatusCode::NOT_FOUND,
                ToolError::new("ROUTE_NOT_FOUND", "接口不存在。"),
            );
        }
        let Some(token) = bearer(request.headers()) else {
            return unauthorized();
        };
        if [header::HOST, header::ORIGIN]
            .iter()
            .any(|name| request.headers().get_all(name).iter().count() > 1)
        {
            return response(
                StatusCode::FORBIDDEN,
                ToolError::new("FORBIDDEN", "无效的来源请求头。"),
            );
        }
        let repo = self.repository.clone();
        let checked = token.clone();
        match tokio::task::spawn_blocking(move || repo.session(&checked.0).profile()).await {
            Ok(Ok(profile)) if profile.kind == AccountKind::Agent => {}
            Ok(Ok(_)) => return response(StatusCode::FORBIDDEN, ToolError::forbidden()),
            Ok(Err(error)) if error.code == "UNAUTHORIZED" => return unauthorized(),
            Ok(Err(error)) => return response(StatusCode::SERVICE_UNAVAILABLE, error.into()),
            Err(_) => {
                return response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    ToolError::new("INTERNAL_ERROR", "无法验证 Agent 会话。"),
                )
            }
        }
        request.headers_mut().remove(header::AUTHORIZATION);
        request.extensions_mut().insert(token);
        let mut result = self.service.handle(request).await;
        result.headers_mut().insert(
            header::CACHE_CONTROL,
            hyper::header::HeaderValue::from_static("no-store"),
        );
        result
    }
}

#[derive(Clone)]
struct AgentToken(Arc<str>);

fn bearer(headers: &HeaderMap) -> Option<AgentToken> {
    let mut values = headers.get_all(header::AUTHORIZATION).iter();
    let (scheme, token) = values.next()?.to_str().ok()?.split_once(' ')?;
    (scheme.eq_ignore_ascii_case("Bearer") && valid_token(token) && values.next().is_none())
        .then(|| AgentToken(token.into()))
}

fn response(status: StatusCode, error: ToolError) -> Response<McpBody> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Full::new(Bytes::from(error.to_string())).boxed())
        .expect("固定响应头有效")
}
