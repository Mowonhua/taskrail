use super::{
    client::{config_error, service_url, RpcEndpoint},
    register,
    workspace::{connection_store, private_file, private_temp_file},
};
use crate::{
    agent_tools::ToolError,
    topics::{client::vault::agent_services, LOCAL_ACTOR},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{fs, io::Write, path::PathBuf};

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Address {
    pub(super) url: String,
    pub(super) certificate: Option<String>,
}

fn unavailable() -> ToolError {
    ToolError::new(
        "SERVICE_UNAVAILABLE",
        "找不到绑定的服务配置，请在 Taskrail 中检查原服务连接。",
    )
}

fn direct_path(id: &str) -> Result<PathBuf, ToolError> {
    let digest = id.strip_prefix("direct-").ok_or_else(unavailable)?;
    if digest.len() != 64 || !digest.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(unavailable());
    }
    Ok(connection_store()?
        .join("services")
        .join(format!("{digest}.json")))
}

impl Address {
    pub(super) fn endpoint(&self) -> Result<RpcEndpoint, ToolError> {
        RpcEndpoint::new(&service_url(&self.url)?, self.certificate.as_deref())
    }

    fn from_scope(scope: &str) -> Result<Self, ToolError> {
        let (url, certificate, _): (String, Option<String>, String) =
            serde_json::from_str(scope).map_err(|_| unavailable())?;
        Ok(Self { url, certificate })
    }

    pub(super) async fn resolve(id: &str) -> Result<Self, ToolError> {
        if id == LOCAL_ACTOR {
            return Ok(Self {
                url: register::local_url().await?,
                certificate: None,
            });
        }
        if id.starts_with("direct-") {
            return Self::read_direct(id);
        }
        let services = agent_services().map_err(|_| unavailable())?;
        Self::from_scope(services.get(id).ok_or_else(unavailable)?)
    }

    pub(super) async fn pairing_service(
        &self,
        binding: &str,
        agent: &str,
    ) -> Result<String, ToolError> {
        if register::owns_binding(binding, agent).await {
            return Ok(LOCAL_ACTOR.to_owned());
        }
        let services = agent_services().map_err(|_| unavailable())?;
        let mut matching = services
            .iter()
            .filter(|(_, scope)| Self::from_scope(scope).is_ok_and(|address| address == *self));
        if let Some((id, _)) = matching.next() {
            if matching.next().is_none() {
                return Ok(id.clone());
            }
        }
        // 未经桌面端选择账户的直连配对不能猜测多个同址账户中的任意一个。
        self.save_direct()
    }

    pub(super) fn save_direct(&self) -> Result<String, ToolError> {
        let failed = || config_error("无法保存 Agent 服务配置。");
        let bytes = serde_json::to_vec(self).map_err(|_| failed())?;
        let id = format!("direct-{:x}", Sha256::digest(&bytes));
        let path = direct_path(&id)?;
        let root = path.parent().ok_or_else(failed)?;
        fs::create_dir_all(root).map_err(|_| failed())?;
        #[cfg(windows)]
        let bytes = crate::dpapi::dpapi(&bytes, id.as_bytes(), true).map_err(|_| failed())?;
        let mut file = private_temp_file(root).map_err(|_| failed())?;
        file.write_all(&bytes).map_err(|_| failed())?;
        file.as_file().sync_all().map_err(|_| failed())?;
        file.persist(path).map_err(|_| failed())?;
        Ok(id)
    }

    pub(super) fn read_direct(id: &str) -> Result<Self, ToolError> {
        let path = direct_path(id)?;
        let metadata = fs::symlink_metadata(&path).map_err(|_| unavailable())?;
        if !private_file(&metadata) || metadata.len() > 128 * 1024 {
            return Err(unavailable());
        }
        let bytes = fs::read(path).map_err(|_| unavailable())?;
        #[cfg(windows)]
        let bytes = crate::dpapi::dpapi(&bytes, id.as_bytes(), false).map_err(|_| unavailable())?;
        if id != format!("direct-{:x}", Sha256::digest(&bytes)) {
            return Err(unavailable());
        }
        serde_json::from_slice(&bytes).map_err(|_| unavailable())
    }
}
