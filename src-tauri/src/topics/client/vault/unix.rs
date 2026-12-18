use super::{unavailable, Result, Snapshot};
use crate::{storage, topics::LOCAL_ACTOR};
use std::{fs, io::ErrorKind, path::PathBuf, sync::Mutex};
use tauri::{AppHandle, Manager};

static SESSION: Mutex<Option<Vec<u8>>> = Mutex::new(None);

pub(super) struct Vault(PathBuf);

impl Vault {
    pub(super) fn open(app: &AppHandle) -> Result<Self> {
        let root = app.path().app_local_data_dir().map_err(|_| unavailable())?;
        Ok(Self::at(root))
    }

    pub(super) fn at(root: PathBuf) -> Self {
        Self(root.join("agent-registration.local"))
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
            Some(bytes) => {
                let disk: Snapshot = serde_json::from_slice(&bytes).map_err(|_| unavailable())?;
                if !disk.connections.is_empty()
                    || disk.selected != LOCAL_ACTOR
                    || disk.enabled.iter().any(|id| id != LOCAL_ACTOR)
                {
                    return Err(unavailable());
                }
                Ok(Some(bytes))
            }
        }
    }

    pub(super) fn save(&self, bytes: &[u8]) -> Result<()> {
        let mut session = SESSION.lock().map_err(|_| unavailable())?;
        let mut disk = Snapshot::default();
        if bytes.first() != Some(&b'[') {
            let snapshot: Snapshot = serde_json::from_slice(bytes).map_err(|_| unavailable())?;
            if snapshot.selected == LOCAL_ACTOR && snapshot.enabled.contains(LOCAL_ACTOR) {
                disk.enabled.insert(LOCAL_ACTOR.to_string());
            }
            disk.agent_services = snapshot.agent_services;
            disk.topic_owners = snapshot.topic_owners;
            for scope in snapshot.active_scopes.into_values() {
                disk.topic_owners.entry(scope).or_default();
            }
        }
        if !disk.enabled.is_empty()
            || !disk.agent_services.is_empty()
            || !disk.topic_owners.is_empty()
        {
            fs::create_dir_all(self.0.parent().ok_or_else(unavailable)?)
                .map_err(|_| unavailable())?;
            let data = serde_json::to_vec(&disk).map_err(|_| unavailable())?;
            storage::staged_file(&self.0, &data)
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
