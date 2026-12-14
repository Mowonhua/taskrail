use super::{
    client::{config_error, service_url, RpcClient, RpcEndpoint},
    workspace::{connection_store, private_file, private_temp_file, resolve_store},
};
use crate::{
    agent_tools::{valid_token, ToolError, ToolResult},
    topics::{AccountKind, Credential, Profile},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs::{self, File, TryLockError},
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::Mutex;
use uuid::Uuid;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Record {
    binding_id: String,
    agent_id: String,
    origin: String,
    #[serde(default)]
    desktop_local: bool,
    certificate: Option<String>,
    refresh_token: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Exchange {
    profile: Profile,
    session: Credential,
    refresh_token: String,
}

pub(super) struct Session {
    agent_id: String,
    client: RpcClient,
    expires: i64,
    local_url: Option<String>,
}

pub(crate) struct BoundAgent {
    id: String,
    file: PathBuf,
    session: Mutex<Option<Session>>,
}

fn invalid() -> ToolError {
    config_error("本机绑定无效或无法解密，请检查所选身份和运行账户。")
}

fn write_error() -> ToolError {
    config_error("无法保存本机绑定，请检查目录权限和可用空间。")
}

fn mismatch() -> ToolError {
    ToolError::new("AGENT_IDENTITY_MISMATCH", "当前身份与绑定不一致。")
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

pub(crate) fn stdio_store() -> Result<PathBuf, ToolError> {
    resolve_store(&connection_store()?.join("stdio"))
}

pub(crate) async fn cleanup_deleted(root: &Path, id: &str, agent: &str) -> Result<(), ToolError> {
    let binding = BoundAgent::new(id, root)?;
    if binding.file.try_exists().map_err(|_| invalid())?
        || binding
            .file
            .with_extension("lock")
            .try_exists()
            .map_err(|_| invalid())?
    {
        binding.remove_if_owned(agent).await?;
    }
    Ok(())
}

struct BindingLock<'a> {
    agent: &'a BoundAgent,
    _file: File,
}

impl Drop for BindingLock<'_> {
    fn drop(&mut self) {
        // 仍持有排他锁。等待者获取旧文件的锁后必须确认它仍是有效的路径。
        if matches!(self.agent.file.try_exists(), Ok(false)) {
            let _ = fs::remove_file(self.agent.file.with_extension("lock"));
        }
    }
}

impl BoundAgent {
    pub(super) fn new(id: &str, root: &Path) -> Result<Self, ToolError> {
        let uuid = Uuid::parse_str(id).map_err(|_| config_error("绑定 ID 须为完整 UUID。"))?;
        if uuid.to_string() != id || uuid.is_nil() {
            return Err(config_error("请使用接入指引中的小写连字符 UUID。"));
        }
        let extension = if cfg!(windows) { "dpapi" } else { "json" };
        Ok(Self {
            id: id.to_owned(),
            file: root.join(format!("{id}.{extension}")),
            session: Mutex::new(None),
        })
    }

    pub(super) async fn open(id: &str) -> Result<Self, ToolError> {
        Self::open_at(id, &stdio_store()?).await
    }

    pub(crate) async fn open_at(id: &str, root: &Path) -> Result<Self, ToolError> {
        let mut agent = Self::new(id, root)?;
        if agent.file.try_exists().map_err(|_| invalid())? {
            let session = agent.refresh(None).await?;
            *agent.session.get_mut() = Some(session);
        }
        Ok(agent)
    }

    pub(crate) async fn unregister(&self) -> Result<(String, bool), ToolError> {
        let guard = self.session.lock().await;
        let session = guard
            .as_ref()
            .ok_or_else(|| config_error("找不到已配对的本机绑定，无法注销。"))?;
        let result = session
            .client
            .call(json!({
                "action":"unregister_agent","params":{"bindingId":self.id}
            }))
            .await?;
        if !result.is_null() {
            return Err(config_error(
                "未收到有效的注销结果，请在 Agent 设置中核对。",
            ));
        }
        let removed = self.remove_if_owned(&session.agent_id).await.is_ok();
        Ok((session.agent_id.clone(), removed))
    }

    async fn remove_if_owned(&self, agent_id: &str) -> Result<(), ToolError> {
        let _lock = self.lock().await?;
        if !self.file.try_exists().map_err(|_| invalid())? {
            return Ok(());
        }
        if self.load()?.agent_id != agent_id {
            return Err(mismatch());
        }
        fs::remove_file(&self.file).map_err(|_| write_error())
    }

    pub(crate) async fn pending(&self) -> bool {
        self.session.lock().await.is_none()
    }

    pub(crate) async fn call(&self, request: Value) -> ToolResult {
        let mut guard = self.session.lock().await;
        if request["action"] == "pair" {
            if guard.is_some() {
                return Err(config_error("此进程已绑定身份，不能重复配对。"));
            }
            let (session, profile) = self.pair(&request["params"], None, false).await?;
            *guard = Some(session);
            return Ok(json!({"paired":true,"agent":profile}));
        }
        let session = guard.as_mut().ok_or_else(|| {
            ToolError::new("PAIRING_REQUIRED", "请先按接入指引调用 taskrail_pair。")
        })?;
        if let Some(origin) = &session.local_url {
            if &super::register::local_url().await? != origin {
                session.expires = 0;
            }
        }
        if session.expires <= now() + 60 {
            *session = self.refresh(Some(&session.agent_id)).await?;
        }
        let result = session.client.call(request.clone()).await;
        if matches!(&result, Err(e) if e.code == "UNAUTHORIZED") {
            // 仅在服务明确拒绝身份时重试。连接中断时不得重放交付、评论等写入。
            *session = self.refresh(Some(&session.agent_id)).await?;
            return session.client.call(request).await;
        }
        result
    }

    pub(super) async fn pair(
        &self,
        params: &Value,
        expected: Option<&str>,
        desktop_local: bool,
    ) -> Result<(Session, Profile), ToolError> {
        let url = service_url(params["url"].as_str().unwrap_or_default())?;
        let certificate = params["certificate"].as_str();
        let endpoint = RpcEndpoint::new(&url, certificate)?;
        let _lock = self.lock().await?;
        if self.file.try_exists().map_err(|_| invalid())? {
            return Err(config_error("此 ID 已有绑定，请重新启动 MCP。"));
        }
        let request =
            json!({"action":"pair_agent","params":{"bindingId":self.id,"code":params["code"]}});
        self.exchange(
            endpoint,
            request,
            url.origin().ascii_serialization(),
            certificate.map(String::from),
            expected,
            desktop_local,
        )
        .await
    }

    async fn refresh(&self, expected: Option<&str>) -> Result<Session, ToolError> {
        // 其他宿主进程可能刚完成轮换，持锁后重新读取磁盘中的最新凭证。
        let _lock = self.lock().await?;
        let record = self.load()?;
        if expected.is_some_and(|id| id != record.agent_id) {
            return Err(mismatch());
        }
        let desktop_local = record.desktop_local
            || super::register::owns_binding(&record.origin, &self.id, &record.agent_id).await;
        let origin = if desktop_local {
            super::register::local_url().await?
        } else {
            record.origin
        };
        let url = service_url(&origin)?;
        let endpoint = RpcEndpoint::new(&url, record.certificate.as_deref())?;
        let request = json!({"action":"refresh_agent_binding","params":{"bindingId":self.id,"refreshToken":record.refresh_token}});
        match self
            .exchange(
                endpoint,
                request,
                origin,
                record.certificate,
                Some(&record.agent_id),
                desktop_local,
            )
            .await
        {
            Ok((session, _)) => Ok(session),
            Err(error) => {
                if error.code == "UNAUTHORIZED" {
                    fs::remove_file(&self.file).map_err(|_| write_error())?;
                }
                Err(error)
            }
        }
    }

    async fn exchange(
        &self,
        endpoint: RpcEndpoint,
        request: Value,
        origin: String,
        certificate: Option<String>,
        expected: Option<&str>,
        desktop_local: bool,
    ) -> Result<(Session, Profile), ToolError> {
        let value = endpoint.send(request, None).await?;
        let exchange: Exchange = serde_json::from_value(value).map_err(|_| invalid())?;
        let profile = exchange.profile;
        if profile.kind != AccountKind::Agent
            || profile.id.is_empty()
            || expected.is_some_and(|id| id != profile.id)
        {
            return Err(mismatch());
        }
        if !valid_token(&exchange.refresh_token)
            || !valid_token(&exchange.session.token)
            || exchange.session.info.expires <= now()
        {
            return Err(invalid());
        }
        let desktop_local = desktop_local
            || (expected.is_none()
                && super::register::owns_binding(&origin, &self.id, &profile.id).await);
        let local_url = desktop_local.then(|| origin.clone());
        self.save(&Record {
            binding_id: self.id.clone(),
            agent_id: profile.id.clone(),
            origin,
            desktop_local,
            certificate,
            refresh_token: exchange.refresh_token,
        })?;
        let client = endpoint.authenticated(exchange.session.token);
        client.verified_profile(Some(&profile.id)).await?;
        Ok((
            Session {
                agent_id: profile.id.clone(),
                client,
                expires: exchange.session.info.expires,
                local_url,
            },
            profile,
        ))
    }

    async fn lock(&self) -> Result<BindingLock<'_>, ToolError> {
        fs::create_dir_all(self.file.parent().ok_or_else(write_error)?)
            .map_err(|_| write_error())?;
        let path = self.file.with_extension("lock");
        let start = std::time::Instant::now();
        loop {
            let file = File::options()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(&path)
                .map_err(|_| write_error())?;
            match file.try_lock() {
                Ok(()) => {
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::MetadataExt;
                        if file.metadata().map_err(|_| write_error())?.nlink() == 0 {
                            continue;
                        }
                    }
                    #[cfg(windows)]
                    if !path.try_exists().map_err(|_| write_error())? {
                        continue;
                    }
                    return Ok(BindingLock {
                        agent: self,
                        _file: file,
                    });
                }
                Err(TryLockError::WouldBlock) if start.elapsed() < Duration::from_secs(30) => {
                    drop(file);
                    tokio::time::sleep(Duration::from_millis(50)).await
                }
                Err(TryLockError::WouldBlock) => {
                    return Err(config_error("其他进程正在更新此绑定，请稍后重试。"))
                }
                Err(TryLockError::Error(_)) => return Err(write_error()),
            }
        }
    }

    fn load(&self) -> Result<Record, ToolError> {
        let metadata = fs::symlink_metadata(&self.file).map_err(|e| {
            if e.kind() == ErrorKind::NotFound {
                ToolError::unauthorized()
            } else {
                invalid()
            }
        })?;
        if !private_file(&metadata) || metadata.len() > 128 * 1024 {
            return Err(invalid());
        }
        let bytes = fs::read(&self.file).map_err(|_| invalid())?;
        #[cfg(windows)]
        let bytes =
            crate::dpapi::dpapi(&bytes, self.id.as_bytes(), false).map_err(|_| invalid())?;
        let record: Record = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
        if record.binding_id != self.id
            || record.agent_id.is_empty()
            || !valid_token(&record.refresh_token)
        {
            return Err(invalid());
        }
        Ok(record)
    }

    fn save(&self, record: &Record) -> Result<(), ToolError> {
        let bytes = serde_json::to_vec(record).map_err(|_| write_error())?;
        #[cfg(windows)]
        let bytes =
            crate::dpapi::dpapi(&bytes, self.id.as_bytes(), true).map_err(|_| write_error())?;
        let mut file = private_temp_file(self.file.parent().ok_or_else(write_error)?)
            .map_err(|_| write_error())?;
        file.write_all(&bytes)
            .and_then(|_| file.as_file().sync_all())
            .map_err(|_| write_error())?;
        file.persist(&self.file).map_err(|_| write_error())?;
        Ok(())
    }
}
