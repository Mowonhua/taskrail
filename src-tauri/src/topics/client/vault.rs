use super::{decode, Remote, Result, TopicError};
use crate::topics::{AccountKind, Profile, SignedIn, LOCAL_ACTOR};
use directory::Directory;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    sync::Mutex,
};
use tauri::{Manager, Webview};

mod directory;
pub(super) const EMBEDDED_URL: &str = "taskrail://embedded";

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
    #[serde(default)]
    agent_services: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    topic_owners: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    active_scopes: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    directory: Option<Directory>,
    connections: Vec<ServiceConnection>,
    selected: String,
    enabled: HashSet<String>,
}

impl Default for Snapshot {
    fn default() -> Self {
        Self {
            agent_services: HashMap::new(),
            topic_owners: HashMap::new(),
            active_scopes: HashMap::new(),
            directory: None,
            connections: Vec::new(),
            selected: LOCAL_ACTOR.to_owned(),
            enabled: HashSet::new(),
        }
    }
}

impl Snapshot {
    fn bind_topic_scope(&mut self, key: &str, id: &str) {
        let default = format!("{:x}", Sha256::digest(id.as_bytes()));
        let previous = self.active_scopes.remove(id);
        let available = |scope: &str| !self.active_scopes.values().any(|used| used == scope);
        let owned = |scope: &str| {
            self.topic_owners
                .get(scope)
                .is_some_and(|owner| owner == key)
        };
        let scope = previous
            .filter(|scope| owned(scope) || !self.topic_owners.contains_key(scope))
            .or_else(|| {
                self.topic_owners
                    .iter()
                    .filter(|(scope, owner)| owner.as_str() == key && available(scope))
                    .map(|(scope, _)| scope)
                    .min()
                    .cloned()
            })
            .unwrap_or_else(|| {
                if !self.topic_owners.contains_key(&default) && available(&default) {
                    default
                } else {
                    format!("{:x}", Sha256::digest(uuid::Uuid::new_v4().as_bytes()))
                }
            });
        self.topic_owners.insert(scope.clone(), key.to_owned());
        self.active_scopes.insert(id.to_owned(), scope);
    }

    fn replace_connections(
        &mut self,
        connections: Vec<ServiceConnection>,
        directory: Option<Directory>,
    ) -> Result<()> {
        let exists = |id: &str| id == LOCAL_ACTOR || connections.iter().any(|c| c.id == id);
        let fallback = !self.selected.is_empty() && !exists(&self.selected);
        self.agent_services.retain(|_, scope| exists(scope));
        self.active_scopes.retain(|id, scope| {
            if exists(id) {
                return true;
            }
            // 旧连接数组不含账户密钥。保留无归属的前缀，防止新服务认领历史草稿。
            self.topic_owners.entry(scope.clone()).or_default();
            false
        });
        self.enabled.retain(|id| exists(id));
        if let Some(directory) = directory {
            self.directory = Some(directory);
        } else {
            if fallback {
                self.selected = LOCAL_ACTOR.to_owned();
            }
            if let Some(directory) = &mut self.directory {
                directory.reconcile(&connections, fallback)?;
            }
        }
        if let Some(directory) = &self.directory {
            self.selected = directory.validate(&connections)?.to_owned();
        }
        if fallback {
            self.enabled.remove(&self.selected);
        }
        self.connections = connections;
        Ok(())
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
    fn validate_endpoint(&self) -> Result<()> {
        if self.url == EMBEDDED_URL {
            if self.certificate.is_some() {
                return Err(invalid());
            }
        } else if self.url != self.service_url()?.origin().ascii_serialization() {
            return Err(invalid());
        }
        Ok(())
    }

    fn scope(&self, account: &str) -> Result<String> {
        self.validate_endpoint()?;
        if account.trim().is_empty() || (self.url == EMBEDDED_URL && account == LOCAL_ACTOR) {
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

struct PendingSession {
    fingerprint: [u8; 32],
    service_id: String,
}

#[derive(Default)]
pub(crate) struct PendingSessions(Mutex<HashMap<String, PendingSession>>);

impl PendingSessions {
    pub(super) fn remember(&self, remote: Remote, signed: &Value) -> Result<()> {
        let signed: SignedIn = decode(signed.clone())?;
        let session = signed.session;
        if session.info.purpose != "session" || signed.profile.kind != AccountKind::User {
            return Err(invalid());
        }
        let scope = remote.scope(&signed.profile.id)?;
        let key = signed.service_key.ok_or_else(invalid)?;
        let uuid = uuid::Uuid::parse_str(&key).map_err(|_| invalid())?;
        if uuid.is_nil() {
            return Err(invalid());
        }
        let service_id = format!("{:x}", Sha256::digest(uuid.as_bytes()));
        let fingerprint = fingerprint(&session.token, &session.info.id, session.info.expires)?;
        self.0.lock().map_err(|_| unavailable())?.insert(
            scope,
            PendingSession {
                fingerprint,
                service_id,
            },
        );
        Ok(())
    }
}

impl Vault {
    fn snapshot(&self) -> Result<Snapshot> {
        let Some(bytes) = self.load()? else {
            return Ok(Snapshot::default());
        };
        let mut snapshot: Snapshot = if bytes.first() == Some(&b'[') {
            Snapshot {
                connections: serde_json::from_slice(&bytes).map_err(|_| unavailable())?,
                ..Snapshot::default()
            }
        } else {
            serde_json::from_slice(&bytes).map_err(|_| unavailable())?
        };
        validate(&snapshot.connections).map_err(|_| unavailable())?;
        if let Some(directory) = &snapshot.directory {
            let selected = directory
                .validate(&snapshot.connections)
                .map_err(|_| unavailable())?;
            if selected != snapshot.selected {
                return Err(unavailable());
            }
        }
        // 旧快照只有 Agent 的最新地址索引。同一账户的其他已保存地址仍各用原来的缓存。
        for connection in &snapshot.connections {
            snapshot
                .active_scopes
                .entry(connection.id.clone())
                .or_insert_with(|| format!("{:x}", Sha256::digest(connection.id.as_bytes())));
        }
        for (key, id) in &snapshot.agent_services {
            if let Some(scope) = snapshot.active_scopes.get(id) {
                snapshot
                    .topic_owners
                    .entry(scope.clone())
                    .or_insert_with(|| key.clone());
            }
        }
        Ok(snapshot)
    }

    fn persist(&self, snapshot: &Snapshot) -> Result<()> {
        if snapshot.directory.is_none()
            && snapshot.agent_services.is_empty()
            && snapshot.selected == LOCAL_ACTOR
            && snapshot.enabled.is_empty()
        {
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

    fn write(
        &self,
        pending: &PendingSessions,
        connections: Value,
        directory: Option<Value>,
    ) -> Result<RegistrationSetting> {
        let next: Vec<ServiceConnection> = decode(connections)?;
        validate(&next)?;
        let directory = directory.map(Directory::parse).transpose()?;
        let clear = next.is_empty() && directory.is_none();
        let mut issued = pending.0.lock().map_err(|_| unavailable())?;
        let mut snapshot = match self.snapshot() {
            Ok(snapshot) => snapshot,
            Err(_) if clear => {
                self.clear()?;
                issued.clear();
                return Ok(Snapshot::default().setting());
            }
            Err(error) => return Err(error),
        };
        let current = &snapshot.connections;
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
            let verified = issued.get(&item.id).ok_or_else(invalid)?;
            if verified.fingerprint != digest
                || current
                    .iter()
                    .any(|old| old.remote.token == item.remote.token)
            {
                return Err(invalid());
            }
            if item.remote.url != EMBEDDED_URL {
                snapshot.agent_services.retain(|_, scope| scope != &item.id);
                snapshot
                    .agent_services
                    .insert(verified.service_id.clone(), item.id.clone());
            }
            accepted.push(item.id.clone());
        }
        snapshot.replace_connections(next, directory)?;
        for id in &accepted {
            let verified = issued.get(id).ok_or_else(invalid)?;
            snapshot.bind_topic_scope(&verified.service_id, id);
        }
        self.persist(&snapshot)?;
        if clear {
            issued.clear();
        }
        for id in accepted {
            issued.remove(&id);
        }
        Ok(snapshot.setting())
    }
}

#[cfg(all(test, not(target_os = "android")))]
tokio::task_local! {
    pub(crate) static TEST_DATA_ROOT: std::path::PathBuf;
}

#[cfg(not(target_os = "android"))]
pub(crate) fn agent_services() -> Result<HashMap<String, String>> {
    let root = dirs::data_local_dir()
        .ok_or_else(unavailable)?
        .join("app.taskrail.desktop");
    #[cfg(test)]
    let root = TEST_DATA_ROOT.try_with(Clone::clone).unwrap_or(root);
    let Some(bytes) = Vault::at(root).load()? else {
        return Ok(HashMap::new());
    };
    if bytes.first() == Some(&b'[') {
        return Ok(HashMap::new());
    }
    #[derive(Deserialize)]
    struct Index {
        #[serde(default)]
        agent_services: HashMap<String, String>,
    }
    let index: Index = serde_json::from_slice(&bytes).map_err(|_| unavailable())?;
    Ok(index.agent_services)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RegistrationSetting {
    service_id: String,
    enabled: bool,
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    topic_scopes: HashMap<String, String>,
}

impl Snapshot {
    fn setting(&self) -> RegistrationSetting {
        RegistrationSetting {
            service_id: self.selected.clone(),
            enabled: !self.selected.is_empty() && self.enabled.contains(&self.selected),
            topic_scopes: self.active_scopes.clone(),
        }
    }
}

impl Vault {
    fn set_registration(&self, id: String, enabled: Option<bool>) -> Result<RegistrationSetting> {
        let mut snapshot = self.snapshot()?;
        if id != LOCAL_ACTOR && !snapshot.connections.iter().any(|item| item.id == id) {
            return Err(invalid());
        }
        if let Some(allow) = enabled {
            if cfg!(target_os = "android") {
                return Err(invalid());
            }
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
            if let Some(directory) = &mut snapshot.directory {
                directory.select(&id, &snapshot.connections)?;
            }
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DirectorySnapshot {
    directory: Option<Directory>,
    topic_scopes: HashMap<String, String>,
}

#[tauri::command]
pub(crate) async fn read_service_directory(webview: Webview) -> Result<DirectorySnapshot> {
    access(webview, |vault, _| {
        let snapshot = vault.snapshot()?;
        Ok(DirectorySnapshot {
            directory: snapshot.directory,
            topic_scopes: snapshot.active_scopes,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn write_topic_connections(
    webview: Webview,
    connections: Value,
    directory: Option<Value>,
) -> Result<RegistrationSetting> {
    access(webview, move |vault, pending| {
        vault.write(pending, connections, directory)
    })
    .await
}
