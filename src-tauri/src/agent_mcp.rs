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
        CallToolRequestParams, CallToolResponse, Implementation, InitializeRequestParams,
        ListToolsResult, PaginatedRequestParams, ServerCapabilities, ServerConfig,
    },
    service::{RequestContext, RoleServer},
    transport::streamable_http_server::{
        session::never::NeverSessionManager, StreamableHttpServerConfig, StreamableHttpService,
    },
    ErrorData, ServerHandler,
};
use serde_json::{json, Value};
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

impl ToolServer {
    async fn needs_pairing(&self) -> bool {
        match self {
            Self::Bound(agent) => agent.pending().await,
            _ => false,
        }
    }

    async fn dispatch(
        &self,
        request: Value,
        context: &RequestContext<RoleServer>,
    ) -> Result<ToolResult, ErrorData> {
        Ok(match self {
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
        })
    }
}

impl ServerHandler for ToolServer {
    fn get_info(&self) -> ServerConfig {
        let workflow = concat!(
            "身份\n接入或重连后，用 taskrail_profile 核对身份。\n\n",
            "通知\n【Taskrail 自动通知】仅作提醒。",
            "调用 taskrail_inbox 仅传 eventId。若返回空列表，忽略通知。",
            "处理后调用 taskrail_ack 仅传同一 eventId。",
            "仅顺序处理整个收件箱时可用 through 累计确认。\n\n",
            "讨论\n受邀后，用 taskrail_task 查看待办和参与者。普通评论不触发通知。",
            "受邀、接取、制定方案、遇到疑问、恢复执行及交付前，主动查看 taskrail_comments。",
            "首次用 auto，后续用 changes。\n\n",
            "执行\n使用当前 fence，运行期间定期上报心跳。交付前检查收件箱。",
            "重连或遇到 STALE_LEASE 时，停止旧操作，用 taskrail_assignment 核对状态和 fence。\n\n",
            "返回格式\n宿主仅读取文本时，传入 textOnly:true。",
        );
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("taskrail", env!("CARGO_PKG_VERSION")))
            .with_instructions(workflow)
    }

    async fn initialize(
        &self,
        request: InitializeRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<ServerConfig, ErrorData> {
        context.peer.set_peer_info(request.clone());
        let mut info = self.negotiate_initialize(&request)?;
        if self.needs_pairing().await {
            info.instructions
                .get_or_insert_default()
                .insert_str(0, "先按接入指引调用 taskrail_pair 完成配对。\n\n");
        }
        Ok(info)
    }

    async fn list_tools(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        let mut tools: Vec<_> = ACTIONS.iter().map(|action| action.tool()).collect();
        if self.needs_pairing().await {
            tools.push(PAIR.tool());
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
        let code = if action.name == "profile" {
            args.remove("notifyCode")
        } else {
            None
        };
        let input = view
            .extract(action.name, &mut args)
            .and_then(|()| action.request(args))
            .and_then(|request| match code {
                None => Ok(request),
                Some(Value::String(code)) if uuid::Uuid::parse_str(&code).is_ok() => {
                    Ok(json!({"action":"notify_confirm","params":{"code":code}}))
                }
                _ => Err(ToolError::new("INVALID_ARGUMENT", "通知验证码须为 UUID。")),
            });
        let result = match input {
            Err(error) => Err(error),
            Ok(request) => self.dispatch(request, &context).await?,
        };
        if result.is_ok()
            && matches!(
                action.name,
                "heartbeat" | "assignment" | "comments" | "post_comment"
            )
        {
            // 写入已经提交，提示查询失败不能使宿主误以为需要重放写入。
            let query = json!({"action":"notify_inbox","params":{"limit":1}});
            if let Ok(Ok(Value::Array(rows))) = self.dispatch(query, &context).await {
                view.unread = !rows.is_empty();
            }
        }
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
