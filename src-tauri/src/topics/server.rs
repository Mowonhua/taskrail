#[cfg(not(target_os = "android"))]
mod desktop;
#[cfg(not(target_os = "android"))]
mod events;
#[cfg(not(target_os = "android"))]
mod http;
#[cfg(all(test, not(target_os = "android")))]
mod tests;
#[cfg(not(target_os = "android"))]
mod tls;
#[cfg(not(target_os = "android"))]
pub use desktop::run_standalone;

use super::{backup::LocalStore, Result, TopicError};
use serde::Serialize;
use std::sync::Arc;
use tauri::{async_runtime::Mutex, State};

#[derive(Default, Serialize)]
pub(crate) struct ServiceInfo {
    running: bool,
    lan: bool,
    urls: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    certificate: Option<String>,
}

#[derive(Default)]
pub(crate) struct Service {
    #[cfg(not(target_os = "android"))]
    listeners: Vec<desktop::Listener>,
}

pub(crate) type ServiceState = Mutex<Service>;

#[cfg(target_os = "android")]
impl Service {
    fn info(&self) -> ServiceInfo {
        ServiceInfo::default()
    }

    async fn start(&mut self, _: Arc<LocalStore>, _: bool) -> Result<ServiceInfo> {
        Err(TopicError::new(
            "TOPIC_UNSUPPORTED",
            "请在桌面端开启主题服务。",
        ))
    }

    async fn stop(&mut self) {}
}

#[tauri::command]
pub(crate) async fn topic_service_info(service: State<'_, ServiceState>) -> Result<ServiceInfo> {
    Ok(service.lock().await.info())
}

#[tauri::command]
pub(crate) async fn start_topic_service(
    service: State<'_, ServiceState>,
    state: State<'_, Result<Arc<LocalStore>>>,
    lan: bool,
) -> Result<ServiceInfo> {
    service
        .lock()
        .await
        .start(state.inner().clone()?, lan)
        .await
}

#[tauri::command]
pub(crate) async fn stop_topic_service(service: State<'_, ServiceState>) -> Result<ServiceInfo> {
    let mut service = service.lock().await;
    service.stop().await;
    Ok(service.info())
}
