use super::{unavailable, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::json;
use tauri::{plugin::PluginHandle, AppHandle, Manager, Wry};
use tauri_plugin_taskrail_mobile::Mobile;

pub(super) struct Vault(PluginHandle<Wry>);

impl Vault {
    pub(super) fn open(app: &AppHandle) -> Result<Self> {
        let mobile = app.try_state::<Mobile<Wry>>().ok_or_else(unavailable)?;
        Ok(Self(mobile.0.clone()))
    }

    pub(super) fn load(&self) -> Result<Option<Vec<u8>>> {
        let encoded: Option<String> = self
            .0
            .run_mobile_plugin("loadConnections", ())
            .map_err(|_| unavailable())?;
        encoded
            .map(|s| STANDARD.decode(s).map_err(|_| unavailable()))
            .transpose()
    }

    pub(super) fn save(&self, bytes: &[u8]) -> Result<()> {
        self.0
            .run_mobile_plugin(
                "saveConnections",
                json!({"snapshot": STANDARD.encode(bytes)}),
            )
            .map_err(|_| unavailable())
    }

    pub(super) fn clear(&self) -> Result<()> {
        self.0
            .run_mobile_plugin("clearConnections", ())
            .map_err(|_| unavailable())
    }
}
