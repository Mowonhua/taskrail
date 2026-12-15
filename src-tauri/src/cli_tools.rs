mod files;
mod path;
#[cfg(debug_assertions)]
pub use files::{probe, replace};

use files::{Manifest, AGENT, SERVER};
use path::Environment;
use serde::Serialize;
use std::{
    env, io,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::Webview;

const BUILD: &str = env!("TASKRAIL_BUILD");
static MANAGEMENT: Mutex<()> = Mutex::new(());

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CliStatus {
    development: bool,
    build: &'static str,
    agent_path: PathBuf,
    agent_build: Option<String>,
    server_build: Option<String>,
    installation: &'static str,
    path_status: &'static str,
    resolved_path: Option<PathBuf>,
    repairable: bool,
    restart_required: bool,
}

fn home() -> io::Result<PathBuf> {
    let mut file = env::current_exe()?;
    file.pop();
    Ok(file)
}

fn development(root: &Path) -> bool {
    cfg!(debug_assertions) || !root.join("uninstall.exe").is_file()
}

pub(crate) fn notification_agent() -> io::Result<PathBuf> {
    let root = home()?;
    let (dir, digest) = if development(&root) {
        (root, None)
    } else {
        (files::bin(&root)?, Some(Manifest::load(&root)?.agent))
    };
    if files::check(&dir, AGENT, digest.as_deref()).1 != "ok" {
        return Err(io::Error::other(
            "请检查 Taskrail Agent 命令行工具是否与桌面端匹配。",
        ));
    }
    Ok(dir.join(AGENT))
}

fn status(root: &Path, registry: Option<&Environment>) -> io::Result<CliStatus> {
    let bin = if registry.is_some() {
        files::bin(root)?
    } else {
        root.to_owned()
    };
    let manifest = registry.and_then(|_| Manifest::load(root).ok());
    let inspect = |name, expected| {
        if registry.is_some() && manifest.is_none() {
            (None, "invalid")
        } else {
            files::check(&bin, name, expected)
        }
    };
    let (agent_build, agent) = inspect(AGENT, manifest.as_ref().map(|m| m.agent.as_str()));
    let (server_build, server) = inspect(SERVER, manifest.as_ref().map(|m| m.server.as_str()));
    let installation = if agent != "ok" { agent } else { server };
    let mut result = CliStatus {
        development: registry.is_none(),
        build: BUILD,
        agent_path: bin.join(AGENT),
        agent_build,
        server_build,
        installation,
        path_status: "development",
        resolved_path: None,
        repairable: false,
        restart_required: false,
    };
    if let Some(registry) = registry {
        let search = registry.search(&bin)?;
        result.path_status = match search.resolved.as_deref() {
            Some(actual) if !path::same(actual, &result.agent_path) => "conflict",
            Some(_) if search.registered => "ok",
            _ => "missing",
        };
        result.restart_required = search.restart_required;
        result.resolved_path = search.resolved;
        result.repairable = if installation != "ok" {
            manifest.is_some_and(|m| m.can_restore(root))
        } else {
            !search.registered || (result.path_status == "conflict" && !search.shadowed_by_machine)
        };
    }
    Ok(result)
}

fn apply(root: &Path, registry: &Environment, manifest: &Manifest) -> io::Result<bool> {
    use std::{
        os::windows::process::CommandExt,
        process::{Command, Stdio},
    };
    let replaced = manifest.restore(root)?;
    let changed = registry.change(&files::bin(root)?, true)?;
    if changed {
        path::broadcast()
    }
    if replaced && registry.notification(root, true)? {
        Command::new(root.join("bin").join(AGENT))
            .args(["notify", "resume"])
            .env_remove("TASKRAIL_AGENT_CONFIG_DIR")
            .creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
    }
    Ok(changed || replaced)
}

fn manage(repair: bool) -> io::Result<CliStatus> {
    let _guard = MANAGEMENT
        .lock()
        .map_err(|_| io::Error::other("工具管理暂不可用"))?;
    let root = home()?;
    if development(&root) {
        if repair {
            return Err(io::Error::other("开发版不会修改用户 PATH"));
        }
        return status(&root, None);
    }
    let registry = Environment::current()?;
    let changed = repair && apply(&root, &registry, &Manifest::load(&root)?)?;
    let mut result = status(&root, Some(&registry))?;
    result.restart_required |= changed;
    Ok(result)
}

fn check_main(webview: &Webview) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("仅主窗口可管理命令行工具。".into());
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn cli_agent_path(webview: Webview) -> Result<PathBuf, String> {
    check_main(&webview)?;
    let root = home().map_err(|e| e.to_string())?;
    let dir = if development(&root) {
        root
    } else {
        files::bin(&root).map_err(|e| e.to_string())?
    };
    let path = dir.join(AGENT);
    if path.is_file() {
        Ok(path)
    } else {
        Err("找不到 Agent 命令行工具。".into())
    }
}

async fn dispatch(webview: Webview, repair: bool) -> Result<CliStatus, String> {
    check_main(&webview)?;
    tauri::async_runtime::spawn_blocking(move || manage(repair))
        .await
        .map_err(|_| "命令行工具检查失败。".to_string())?
        .map_err(|e| format!("无法管理命令行工具：{e}"))
}

#[tauri::command]
pub(crate) async fn cli_status(webview: Webview) -> Result<CliStatus, String> {
    dispatch(webview, false).await
}

#[tauri::command]
pub(crate) async fn cli_repair(webview: Webview) -> Result<CliStatus, String> {
    dispatch(webview, true).await
}

pub fn installer(flag: &str) -> io::Result<()> {
    let root = home()?;
    if development(&root) {
        return Ok(());
    }
    let registry = Environment::current()?;
    match flag {
        "--install-cli" => {
            let manifest = Manifest::install(&root)?;
            apply(&root, &registry, &manifest)?;
        }
        "--uninstall-cli" => {
            let bin = files::bin(&root)?;
            files::remove(&root)?;
            registry.notification(&root, false)?;
            if registry.change(&bin, false)? {
                path::broadcast()
            }
        }
        _ => return Err(io::ErrorKind::InvalidInput.into()),
    }
    Ok(())
}
