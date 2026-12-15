use super::{config_error, target::Adapter, ToolError};
use crate::agent_cli::workspace::{
    connection_store, private_file, private_temp_file, resolve_store, Binding,
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Serialize, Deserialize)]
pub(super) struct Config {
    pub id: String,
    pub destination: String,
    pub agent: String,
    pub direct: Option<Binding>,
    pub target: Adapter,
    pub code: String,
    pub created: u64,
}

pub(super) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub(super) fn directory() -> Result<PathBuf, ToolError> {
    resolve_store(&connection_store()?.join("notify"))
}

pub(super) fn root() -> Result<PathBuf, ToolError> {
    let path = directory()?;
    fs::create_dir_all(&path).map_err(|_| storage())?;
    Ok(path)
}

pub(super) fn storage() -> ToolError {
    config_error("无法读写本机主动通知配置，请检查当前用户、绑定和目录权限。")
}

pub(super) fn targets(
    root: &Path,
) -> Result<impl Iterator<Item = (String, fs::DirEntry)>, ToolError> {
    let entries = fs::read_dir(root).map_err(|_| storage())?;
    Ok(entries.flatten().filter_map(|entry| {
        let name = entry.file_name();
        let id = name.to_str()?.strip_suffix(".target")?;
        uuid::Uuid::parse_str(id).ok()?;
        Some((id.to_owned(), entry))
    }))
}

pub(super) fn save(path: &Path, bytes: &[u8]) -> Result<(), ToolError> {
    let mut file = private_temp_file(path.parent().ok_or_else(storage)?).map_err(|_| storage())?;
    file.write_all(bytes)
        .and_then(|_| file.as_file().sync_all())
        .map_err(|_| storage())?;
    file.persist(path).map_err(|_| storage())?;
    Ok(())
}

pub(super) fn remove(root: &Path, id: &str) -> Result<(), ToolError> {
    for suffix in ["target", "state"] {
        if let Err(e) = fs::remove_file(root.join(format!("{id}.{suffix}"))) {
            if e.kind() != io::ErrorKind::NotFound {
                return Err(storage());
            }
        }
    }
    Ok(())
}

impl Config {
    pub fn save(&self, root: &Path) -> Result<(), ToolError> {
        let bytes = serde_json::to_vec(self).map_err(|_| storage())?;
        if bytes.len() > 128 * 1024 {
            return Err(config_error("通知配置不能超过 128 KiB。"));
        }
        #[cfg(windows)]
        let bytes = crate::dpapi::dpapi(&bytes, format!("notify:{}", self.id).as_bytes(), true)
            .map_err(|_| storage())?;
        save(&root.join(format!("{}.target", self.id)), &bytes)
    }

    pub fn load(root: &Path, id: &str) -> Result<Self, ToolError> {
        let path = root.join(format!("{id}.target"));
        let info = fs::symlink_metadata(&path).map_err(|_| storage())?;
        if !private_file(&info) || info.len() > 256 * 1024 {
            return Err(storage());
        }
        let bytes = fs::read(path).map_err(|_| storage())?;
        #[cfg(windows)]
        let bytes = crate::dpapi::dpapi(&bytes, format!("notify:{id}").as_bytes(), false)
            .map_err(|_| storage())?;
        let config: Self = serde_json::from_slice(&bytes).map_err(|_| storage())?;
        if config.id != id || config.agent.is_empty() {
            return Err(storage());
        }
        Ok(config)
    }
}
