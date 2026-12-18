use super::{invalid, unavailable, Snapshot, Vault, EMBEDDED_URL};
use crate::{
    agent_tools::{ToolError, ToolResult},
    registration_ipc,
    topics::{
        backup::LocalStore,
        client::{remote_rpc, Remote},
        rpc::{Identity, Rpc},
        server::ServiceState,
        AccountKind, Profile, Result, TopicError, LOCAL_ACTOR,
    },
    FileState,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager};

enum Destination {
    Local(Option<String>),
    Remote(String, Remote),
}

impl Snapshot {
    fn target(self) -> Result<Destination> {
        if self.selected.is_empty() || !self.enabled.contains(&self.selected) {
            return Err(TopicError::new(
                "REGISTRATION_DISABLED",
                "当前服务未允许 Agent 自动注册。请在 Taskrail 的「设置 → 服务」中开启。",
            ));
        }
        if self.selected == LOCAL_ACTOR {
            return Ok(Destination::Local(None));
        }
        let connection = self
            .connections
            .into_iter()
            .find(|item| item.id == self.selected)
            .ok_or_else(invalid)?;
        if connection.remote.url == EMBEDDED_URL {
            return Ok(Destination::Local(Some(connection.token()?.to_owned())));
        }
        let id = self
            .agent_services
            .into_iter()
            .find(|(_, scope)| *scope == self.selected)
            .map(|(id, _)| id)
            .ok_or_else(|| {
                TopicError::new("SERVICE_UNAVAILABLE", "请在当前服务重新登录后注册 Agent。")
            })?;
        Ok(Destination::Remote(id, connection.remote))
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Register {
        name: String,
    },
    LocalEndpoint {},
    #[cfg(windows)]
    EnsureNotifications {},
    OwnsBinding {
        binding: String,
        agent: String,
    },
}

enum Target {
    Local {
        store: Arc<LocalStore>,
        url: String,
        token: Option<String>,
    },
    Remote(String, Remote),
}

impl Target {
    async fn execute(&self, rpc: Rpc) -> ToolResult {
        match self {
            Self::Local { store, token, .. } => {
                let store = store.clone();
                let identity = token.clone().map_or(Identity::Local, Identity::Session);
                Ok(
                    tokio::task::spawn_blocking(move || rpc.embedded(&store, identity))
                        .await
                        .map_err(|_| unavailable())??,
                )
            }
            Self::Remote(_, remote) => {
                remote_rpc(json!(remote), json!(rpc))
                    .await
                    .map_err(|error| match error.code.as_str() {
                        "NAME_TAKEN" => ToolError::new(
                            "NAME_TAKEN",
                            "名称已被使用，请选择新名称或使用已有绑定。",
                        ),
                        "UNAUTHORIZED" => ToolError::new(
                            "UNAUTHORIZED",
                            "当前服务的登录已失效，请在 Taskrail 重新登录。",
                        ),
                        "TOPIC_FORBIDDEN" => ToolError::forbidden(),
                        "TOPIC_INVALID" => {
                            ToolError::new("TOPIC_INVALID", "请检查 Agent 名称和服务版本。")
                        }
                        _ => ToolError::new(
                            "REGISTRATION_FAILED",
                            "当前服务请求失败，请检查连接并在 Agent 列表确认创建结果。",
                        ),
                    })
            }
        }
    }

    async fn register(&self, name: String) -> ToolResult {
        let profile: Profile = serde_json::from_value(
            self.execute(Rpc::ProvisionAgent { name, avatar: None })
                .await?,
        )
        .map_err(|_| invalid())?;
        if profile.kind != AccountKind::Agent || profile.id.is_empty() {
            return Err(invalid().into());
        }
        let ticket = self
            .execute(Rpc::IssueAgentPairing {
                agent: profile.id.clone(),
            })
            .await
            .map_err(|_| {
                ToolError::new(
                    "AGENT_CREATED",
                    "已创建 Agent，但未能签发配对码。请在「设置 → Agent」中接入。",
                )
            })?;
        let (service_id, url, certificate) = match self {
            Self::Local { url, .. } => (LOCAL_ACTOR, url, None),
            Self::Remote(id, remote) => (id.as_str(), &remote.url, remote.certificate.as_ref()),
        };
        Ok(json!({
            "agentId":profile.id, "name":profile.name, "bindingId":ticket["bindingId"],
            "code":ticket["code"], "url":url, "certificate":certificate,
            "serviceId":service_id,
        }))
    }
}

async fn local_endpoint(app: &AppHandle) -> Result<String> {
    app.state::<ServiceState>()
        .lock()
        .await
        .loopback_url()
        .ok_or_else(|| TopicError::new("SERVICE_STOPPED", "请在「设置 → 服务」中开启本机服务。"))
}

async fn handle(app: AppHandle, input: Value) -> ToolResult {
    let request: Request = serde_json::from_value(input).map_err(|_| invalid())?;
    let name = match request {
        Request::Register { name } => name,
        Request::LocalEndpoint {} => return Ok(json!({"url":local_endpoint(&app).await?})),
        #[cfg(windows)]
        Request::EnsureNotifications {} => {
            return crate::agent_cli::notify::ensure_desktop()
                .await
                .map(Value::Bool);
        }
        Request::OwnsBinding { binding, agent } => {
            let store = app.state::<Result<Arc<LocalStore>>>().inner().clone()?;
            let owned = tokio::task::spawn_blocking(move || {
                store.repo.owns_agent_binding(&binding, &agent)
            })
            .await
            .map_err(|_| unavailable())??;
            return Ok(json!(owned));
        }
    };
    let desktop = app.clone();
    let (service_id, destination) = tokio::task::spawn_blocking(move || {
        let state = desktop.state::<FileState>();
        let _guard = state.gate.lock().map_err(|_| unavailable())?;
        let snapshot = Vault::open(&desktop)?.snapshot()?;
        Ok::<_, TopicError>((snapshot.selected.clone(), snapshot.target()?))
    })
    .await
    .map_err(|_| unavailable())??;
    let target = match destination {
        Destination::Remote(id, remote) => Target::Remote(id, remote),
        Destination::Local(token) => Target::Local {
            store: app.state::<Result<Arc<LocalStore>>>().inner().clone()?,
            url: local_endpoint(&app).await?,
            token,
        },
    };
    let result = target.register(name).await?;
    let _ = app.emit_to(
        "main",
        "agent-registered",
        json!({
            "serviceId": service_id, "agentId":result["agentId"], "name":result["name"],
        }),
    );
    Ok(result)
}

pub(crate) fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let result = registration_ipc::serve(move |input| {
            let app = app.clone();
            async move {
                handle(app, input)
                    .await
                    .unwrap_or_else(|error| json!({"error":error}))
            }
        })
        .await;
        if let Err(error) = result {
            eprintln!("Agent 本机注册通道不可用：{error}");
        }
    });
}

#[cfg(all(windows, test))]
mod tests;
