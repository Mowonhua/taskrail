use super::{unavailable, Result};
use crate::dpapi::dpapi;
use crate::storage;
use std::{fs, io::ErrorKind, path::PathBuf};
use tauri::{AppHandle, Manager};
const PURPOSE: &[u8] = b"app.taskrail.desktop/topic-connections/v1";

pub(super) struct Vault(pub(super) PathBuf);

impl Vault {
    pub(super) fn open(app: &AppHandle) -> Result<Self> {
        let root = app.path().app_local_data_dir().map_err(|_| unavailable())?;
        Ok(Self::at(root))
    }

    pub(super) fn at(root: PathBuf) -> Self {
        Self(root.join("credentials").join("topic-connections.dpapi"))
    }

    pub(super) fn load(&self) -> Result<Option<Vec<u8>>> {
        let bytes = storage::read_optional_bytes(&self.0).map_err(|_| unavailable())?;
        bytes
            .map(|data| dpapi(&data, PURPOSE, false).map_err(|_| unavailable()))
            .transpose()
    }

    pub(super) fn save(&self, bytes: &[u8]) -> Result<()> {
        let protected = dpapi(bytes, PURPOSE, true).map_err(|_| unavailable())?;
        fs::create_dir_all(self.0.parent().ok_or_else(unavailable)?).map_err(|_| unavailable())?;
        storage::staged_file(&self.0, &protected)
            .map_err(|_| unavailable())?
            .persist(&self.0)
            .map_err(|_| unavailable())?;
        Ok(())
    }

    pub(super) fn clear(&self) -> Result<()> {
        match fs::remove_file(&self.0) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(_) => Err(unavailable()),
        }
    }
}
