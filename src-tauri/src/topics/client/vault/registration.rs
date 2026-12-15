use super::{access, invalid, unavailable, Snapshot, Vault};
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
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, Webview};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RegistrationSetting {
    service_id: String,
    enabled: bool,
}

impl Snapshot {
    fn setting(&self) -> RegistrationSetting {
        RegistrationSetting {
            service_id: self.selected.clone(),
            enabled: self.enabled.contains(&self.selected),
        }
    }

    fn target(self) -> Result<Option<(String, Remote)>> {
        if !self.enabled.contains(&self.selected) {
            return Err(TopicError::new(
                "REGISTRATION_DISABLED",
                "当前服务未允许 Agent 自动注册。请在 Taskrail 的「设置 → 服务」中开启。",
            ));
        }
        if self.selected == LOCAL_ACTOR {
            return Ok(None);
        }
        let id = self
            .agent_services
            .into_iter()
            .find(|(_, scope)| *scope == self.selected)
            .map(|(id, _)| id)
            .ok_or_else(|| {
                TopicError::new("SERVICE_UNAVAILABLE", "请在当前服务重新登录后注册 Agent。")
            })?;
        self.connections
            .into_iter()
            .find(|item| item.id == self.selected)
            .map(|item| Some((id, item.remote)))
            .ok_or_else(invalid)
    }
}

impl Vault {
    fn set_registration(&self, id: String, enabled: Option<bool>) -> Result<RegistrationSetting> {
        let mut snapshot = self.snapshot()?;
        if id != LOCAL_ACTOR && !snapshot.connections.iter().any(|item| item.id == id) {
            return Err(invalid());
        }
        if let Some(allow) = enabled {
            if id != snapshot.selected {
                return Err(TopicError::new(
                    "TOPIC_CONFLICT",
                    "当前服务已切换，请重新打开服务设置。",
                ));
            }
            if allow {
                snapshot.enabled.insert(id);
            } else {
                snapshot.enabled.remove(&id);
            }
        } else {
            snapshot.selected = id;
        }
        self.persist(&snapshot)?;
        Ok(snapshot.setting())
    }
}

#[tauri::command]
pub(crate) async fn read_agent_registration(webview: Webview) -> Result<RegistrationSetting> {
    access(webview, |vault, _| Ok(vault.snapshot()?.setting())).await
}

#[tauri::command]
pub(crate) async fn set_agent_registration(
    webview: Webview,
    service_id: String,
    enabled: Option<bool>,
) -> Result<RegistrationSetting> {
    access(webview, move |vault, _| {
        vault.set_registration(service_id, enabled)
    })
    .await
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
    Local { store: Arc<LocalStore>, url: String },
    Remote(String, Remote),
}

impl Target {
    async fn execute(&self, rpc: Rpc) -> ToolResult {
        match self {
            Self::Local { store, .. } => {
                let store = store.clone();
                Ok(
                    tokio::task::spawn_blocking(move || rpc.embedded(&store, Identity::Local))
                        .await
                        .map_err(|_| unavailable())??,
                )
            }
            Self::Remote(_, remote) => {
                remote_rpc(json!(remote), json!(rpc))
                    .await
                    .map_err(|error| {
                        // 远端响应不直接转发给本地调用方。
                        match error.code.as_str() {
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
                        }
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
    // 注册目标和人类登录会话取自同一份已验证的快照，后续切换不改变本次请求。
    let desktop = app.clone();
    let (service_id, remote) = tokio::task::spawn_blocking(move || {
        let state = desktop.state::<FileState>();
        let _guard = state.gate.lock().map_err(|_| unavailable())?;
        let snapshot = Vault::open(&desktop)?.snapshot()?;
        Ok::<_, TopicError>((snapshot.selected.clone(), snapshot.target()?))
    })
    .await
    .map_err(|_| unavailable())??;
    let target = match remote {
        Some((id, remote)) => Target::Remote(id, remote),
        None => Target::Local {
            store: app.state::<Result<Arc<LocalStore>>>().inner().clone()?,
            url: local_endpoint(&app).await?,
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
