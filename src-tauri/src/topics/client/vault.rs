use super::{decode, Remote, Result, TopicError};
use crate::topics::{AccountKind, Profile, SignedIn};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    sync::Mutex,
};
use tauri::{Manager, Webview};

#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
use windows::Vault;
#[cfg(target_os = "android")]
mod android;
#[cfg(target_os = "android")]
use android::Vault;
#[cfg(not(target_os = "android"))]
pub(crate) mod registration;
#[cfg(all(test, target_os = "windows"))]
mod tests;
#[cfg(all(unix, not(target_os = "android")))]
mod unix;
#[cfg(all(unix, not(target_os = "android")))]
use unix::Vault;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    connections: Vec<ServiceConnection>,
    selected: String,
    enabled: HashSet<String>,
}

impl Default for Snapshot {
    fn default() -> Self {
        Self {
            connections: Vec::new(),
            selected: crate::topics::LOCAL_ACTOR.to_owned(),
            enabled: HashSet::new(),
        }
    }
}

impl Snapshot {
    fn replace_connections(&mut self, connections: Vec<ServiceConnection>) {
        let exists =
            |id: &str| id == crate::topics::LOCAL_ACTOR || connections.iter().any(|c| c.id == id);
        self.enabled.retain(|id| exists(id));
        if !exists(&self.selected) {
            self.selected = crate::topics::LOCAL_ACTOR.to_owned();
            self.enabled.remove(&self.selected);
        }
        self.connections = connections;
    }
}

fn unavailable() -> TopicError {
    TopicError::new(
        "TOPIC_STORAGE",
        "无法安全读写服务连接，请检查系统凭据存储。",
    )
}

fn invalid() -> TopicError {
    TopicError::invalid("服务连接与登录会话不匹配。")
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum ConnectionKind {
    Remote,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ServiceConnection {
    id: String,
    kind: ConnectionKind,
    label: String,
    profile: Profile,
    remote: Remote,
    session_id: String,
    session_expires: i64,
}

impl Remote {
    fn scope(&self, account: &str) -> Result<String> {
        let origin = self.service_url()?.origin().ascii_serialization();
        if self.url != origin || account.trim().is_empty() {
            return Err(invalid());
        }
        serde_json::to_string(&(&self.url, &self.certificate, account)).map_err(|_| invalid())
    }
}

impl ServiceConnection {
    fn token(&self) -> Result<&str> {
        self.remote
            .token
            .as_deref()
            .filter(|token| !token.trim().is_empty())
            .ok_or_else(invalid)
    }
}

fn fingerprint(token: &str, session_id: &str, expires: i64) -> Result<[u8; 32]> {
    let bytes = serde_json::to_vec(&(token, session_id, expires)).map_err(|_| invalid())?;
    Ok(Sha256::digest(bytes).into())
}

fn validate(connections: &[ServiceConnection]) -> Result<()> {
    let mut scopes = HashSet::new();
    let mut tokens = HashSet::new();
    for item in connections {
        if item.profile.kind != AccountKind::User
            || item.id != item.remote.scope(&item.profile.id)?
            || item.session_id.trim().is_empty()
            || item.session_expires <= 0
            || !scopes.insert(&item.id)
            || !tokens.insert(item.token()?)
        {
            return Err(invalid());
        }
    }
    Ok(())
}

#[derive(Default)]
pub(crate) struct PendingSessions(Mutex<HashMap<String, [u8; 32]>>);

impl PendingSessions {
    // 只为本次远端认证结果保留摘要，避免将任意 IPC 传入的令牌绑定到另一服务。
    pub(super) fn remember(&self, remote: Remote, signed: &Value) -> Result<()> {
        let SignedIn { profile, session } = decode(signed.clone())?;
        if session.info.purpose != "session" || profile.kind != AccountKind::User {
            return Err(invalid());
        }
        let scope = remote.scope(&profile.id)?;
        let fingerprint = fingerprint(&session.token, &session.info.id, session.info.expires)?;
        self.0
            .lock()
            .map_err(|_| unavailable())?
            .insert(scope, fingerprint);
        Ok(())
    }
}

impl Vault {
    fn snapshot(&self) -> Result<Snapshot> {
        let Some(bytes) = self.load()? else {
            return Ok(Snapshot::default());
        };
        // 仅保存过连接列表的凭据库默认关闭自动注册。
        let snapshot: Snapshot = if bytes.first() == Some(&b'[') {
            Snapshot {
                connections: serde_json::from_slice(&bytes).map_err(|_| unavailable())?,
                ..Snapshot::default()
            }
        } else {
            serde_json::from_slice(&bytes).map_err(|_| unavailable())?
        };
        validate(&snapshot.connections).map_err(|_| unavailable())?;
        Ok(snapshot)
    }

    fn persist(&self, snapshot: &Snapshot) -> Result<()> {
        if snapshot.selected == crate::topics::LOCAL_ACTOR && snapshot.enabled.is_empty() {
            if snapshot.connections.is_empty() {
                return self.clear();
            }
            return self
                .save(&serde_json::to_vec(&snapshot.connections).map_err(|_| unavailable())?);
        }
        self.save(&serde_json::to_vec(snapshot).map_err(|_| unavailable())?)
    }

    fn read(&self) -> Result<Vec<ServiceConnection>> {
        Ok(self.snapshot()?.connections)
    }

    fn write(&self, pending: &PendingSessions, connections: Value) -> Result<()> {
        let next: Vec<ServiceConnection> = decode(connections)?;
        validate(&next)?;
        if next.is_empty() {
            let mut issued = pending.0.lock().map_err(|_| unavailable())?;
            match self.snapshot() {
                Ok(mut snapshot) => {
                    snapshot.replace_connections(next);
                    self.persist(&snapshot)?;
                }
                Err(_) => self.clear()?,
            }
            issued.clear();
            return Ok(());
        }
        let mut snapshot = self.snapshot()?;
        let current = &snapshot.connections;
        let mut issued = pending.0.lock().map_err(|_| unavailable())?;
        let mut accepted = Vec::new();
        for item in &next {
            let saved = current.iter().any(|old| {
                old.id == item.id
                    && old.session_id == item.session_id
                    && old.session_expires == item.session_expires
                    && old.remote.token == item.remote.token
            });
            if saved {
                continue;
            }
            let digest = fingerprint(item.token()?, &item.session_id, item.session_expires)?;
            if issued.get(&item.id) != Some(&digest)
                || current
                    .iter()
                    .any(|old| old.remote.token == item.remote.token)
            {
                return Err(invalid());
            }
            accepted.push(item.id.clone());
        }
        snapshot.replace_connections(next);
        self.persist(&snapshot)?;
        for id in accepted {
            issued.remove(&id);
        }
        Ok(())
    }
}

fn check_window(label: &str) -> Result<()> {
    if label != "main" {
        return Err(TopicError::new(
            "TOPIC_FORBIDDEN",
            "仅主窗口可以访问服务连接。",
        ));
    }
    Ok(())
}

async fn access<T: Send + 'static>(
    webview: Webview,
    operation: impl FnOnce(Vault, &PendingSessions) -> Result<T> + Send + 'static,
) -> Result<T> {
    check_window(webview.label())?;
    let app = webview.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<crate::FileState>();
        let _guard = state.gate.lock().map_err(|_| unavailable())?;
        operation(Vault::open(&app)?, &app.state::<PendingSessions>())
    })
    .await
    .map_err(|_| unavailable())?
}

#[tauri::command]
pub(crate) async fn read_topic_connections(webview: Webview) -> Result<Vec<ServiceConnection>> {
    access(webview, |vault, _| vault.read()).await
}

#[tauri::command]
pub(crate) async fn write_topic_connections(webview: Webview, connections: Value) -> Result<()> {
    access(webview, move |vault, pending| {
        vault.write(pending, connections)
    })
    .await
}
