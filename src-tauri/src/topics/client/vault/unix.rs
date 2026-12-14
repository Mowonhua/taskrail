use super::{unavailable, Result, Snapshot};
use crate::{storage, topics::LOCAL_ACTOR};
use std::{fs, io::ErrorKind, path::PathBuf, sync::Mutex};
use tauri::{AppHandle, Manager};

// 没有原生加密凭据库的桌面平台只在进程内保留远端会话，磁盘上仅记录本机授权。
static SESSION: Mutex<Option<Vec<u8>>> = Mutex::new(None);

pub(super) struct Vault(PathBuf);

impl Vault {
    pub(super) fn open(app: &AppHandle) -> Result<Self> {
        let root = app.path().app_local_data_dir().map_err(|_| unavailable())?;
        Ok(Self(root.join("agent-registration.local")))
    }

    pub(super) fn load(&self) -> Result<Option<Vec<u8>>> {
        if let Some(bytes) = SESSION.lock().map_err(|_| unavailable())?.as_ref() {
            return Ok(Some(bytes.clone()));
        }
        match storage::read_optional_bytes(&self.0).map_err(|_| unavailable())? {
            None => Ok(None),
            Some(marker) if marker == b"enabled" => {
                let mut snapshot = Snapshot::default();
                snapshot.enabled.insert(LOCAL_ACTOR.to_owned());
                Ok(Some(
                    serde_json::to_vec(&snapshot).map_err(|_| unavailable())?,
                ))
            }
            _ => Err(unavailable()),
        }
    }

    pub(super) fn save(&self, bytes: &[u8]) -> Result<()> {
        let mut session = SESSION.lock().map_err(|_| unavailable())?;
        let local = if bytes.first() == Some(&b'[') {
            false
        } else {
            let snapshot: Snapshot = serde_json::from_slice(bytes).map_err(|_| unavailable())?;
            snapshot.selected == LOCAL_ACTOR && snapshot.enabled.contains(LOCAL_ACTOR)
        };
        if local {
            fs::create_dir_all(self.0.parent().ok_or_else(unavailable)?)
                .map_err(|_| unavailable())?;
            storage::staged_file(&self.0, b"enabled")
                .map_err(|_| unavailable())?
                .persist(&self.0)
                .map_err(|_| unavailable())?;
        } else {
            self.remove_marker()?;
        }
        *session = Some(bytes.to_vec());
        Ok(())
    }

    fn remove_marker(&self) -> Result<()> {
        match fs::remove_file(&self.0) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(_) => Err(unavailable()),
        }
    }

    pub(super) fn clear(&self) -> Result<()> {
        self.remove_marker()?;
        *SESSION.lock().map_err(|_| unavailable())? = None;
        Ok(())
    }
}
