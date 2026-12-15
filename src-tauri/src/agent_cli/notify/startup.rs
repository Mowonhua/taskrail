use super::{config_error, ToolError};
use std::{
    env,
    fs::File,
    io,
    path::Path,
    process::{Command, Stdio},
    time::Duration,
};

fn failed() -> ToolError {
    config_error("无法启动通知服务或登记登录启动，请检查程序路径和权限后运行 notify repair。")
}

#[cfg(windows)]
fn login(exe: &Path) -> io::Result<()> {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    let (key, _) = RegKey::predef(HKEY_CURRENT_USER)
        .create_subkey(r"Software\Microsoft\Windows\CurrentVersion\Run")?;
    key.set_value(
        "TaskrailAgentNotify",
        &format!("\"{}\" notify start", exe.display()),
    )
}

#[cfg(target_os = "macos")]
fn login(exe: &Path) -> io::Result<()> {
    let dir = dirs::home_dir()
        .ok_or(io::ErrorKind::NotFound)?
        .join("Library/LaunchAgents");
    std::fs::create_dir_all(&dir)?;
    let path = exe
        .to_str()
        .ok_or(io::ErrorKind::InvalidInput)?
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    std::fs::write(
        dir.join("app.taskrail.notify.plist"),
        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>Label</key><string>app.taskrail.notify</string>
<key>ProgramArguments</key><array><string>{path}</string><string>notify</string><string>run</string></array>
<key>RunAtLoad</key><true/></dict></plist>"#
        ),
    )
}

#[cfg(all(unix, not(target_os = "macos")))]
fn login(exe: &Path) -> io::Result<()> {
    let dir = dirs::config_dir()
        .ok_or(io::ErrorKind::NotFound)?
        .join("autostart");
    std::fs::create_dir_all(&dir)?;
    let path = exe
        .to_str()
        .filter(|p| !p.contains(['\n', '\r']))
        .ok_or(io::ErrorKind::InvalidInput)?;
    let escaped = path
        .replace('\\', "\\\\\\\\")
        .replace('"', "\\\\\"")
        .replace('$', "\\\\$")
        .replace(char::from(96), "\\\\\u{60}")
        .replace('%', "%%");
    std::fs::write(dir.join("taskrail-notify.desktop"),format!(
        "[Desktop Entry]\nType=Application\nName=Taskrail Agent\nExec=\"{escaped}\" notify run\nTerminal=false\n"))
}

pub(super) fn unregister() {
    if env::var_os("TASKRAIL_AGENT_CONFIG_DIR").is_some() {
        return;
    }
    #[cfg(windows)]
    {
        use winreg::{
            enums::{HKEY_CURRENT_USER, KEY_SET_VALUE},
            RegKey,
        };
        if let Ok(key) = RegKey::predef(HKEY_CURRENT_USER).open_subkey_with_flags(
            r"Software\Microsoft\Windows\CurrentVersion\Run",
            KEY_SET_VALUE,
        ) {
            let _ = key.delete_value("TaskrailAgentNotify");
        }
    }
    #[cfg(target_os = "macos")]
    if let Some(home) = dirs::home_dir() {
        let _ = std::fs::remove_file(home.join("Library/LaunchAgents/app.taskrail.notify.plist"));
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    if let Some(dir) = dirs::config_dir() {
        let _ = std::fs::remove_file(dir.join("autostart/taskrail-notify.desktop"));
    }
}

pub(super) fn lock(root: &Path) -> Result<File, ToolError> {
    File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(root.join("daemon.lock"))
        .map_err(|_| failed())
}

pub(super) fn running(root: &Path) -> bool {
    lock(root).is_ok_and(|f| matches!(f.try_lock(), Err(std::fs::TryLockError::WouldBlock)))
}

pub(super) async fn ensure(root: &Path) -> Result<(), ToolError> {
    let exe = env::current_exe().map_err(|_| failed())?;
    let default_store = env::var_os("TASKRAIL_AGENT_CONFIG_DIR").is_none();
    let login_result = if default_store { login(&exe) } else { Ok(()) };
    ensure_running(root, &exe, default_store).await?;
    login_result.map_err(|_| failed())
}

async fn ensure_running(root: &Path, exe: &Path, prefer_desktop: bool) -> Result<(), ToolError> {
    if cfg!(windows) && prefer_desktop && !running(root) {
        // Bot 宿主可能在命令返回后回收整棵进程树，优先让桌面进程启动后台。
        let request =
            crate::registration_ipc::request(serde_json::json!({"action":"ensure_notifications"}));
        if let Ok(Ok(response)) = tokio::time::timeout(Duration::from_secs(10), request).await {
            match response.as_bool() {
                Some(true) if running(root) => return Ok(()),
                Some(false) => {}
                _ => return Err(failed()),
            }
        }
    }
    if !running(root) {
        let mut cmd = Command::new(exe);
        cmd.args(["notify", "run"])
            .current_dir(env::temp_dir())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .env_remove("TASKRAIL_AGENT_TOKEN")
            .env_remove("TASKRAIL_AGENT_URL")
            .env_remove("TASKRAIL_AGENT_CERTIFICATE");
        #[cfg(windows)]
        {
            use std::os::windows::{io::AsRawHandle, process::CommandExt};
            use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};
            // Windows 会把调用方可继承的管道句柄一起传给子进程，导致宿主一直等不到 CLI 输出 EOF。
            for handle in [
                io::stdin().as_raw_handle(),
                io::stdout().as_raw_handle(),
                io::stderr().as_raw_handle(),
            ] {
                if !handle.is_null() {
                    unsafe {
                        SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0);
                    }
                }
            }
            cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        let mut child = cmd.spawn().map_err(|_| failed())?;
        for _ in 0..50 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            if running(root) {
                break;
            }
            if child.try_wait().map_err(|_| failed())?.is_some() {
                return Err(failed());
            }
        }
        if !running(root) {
            return Err(failed());
        }
    }
    Ok(())
}

#[cfg(windows)]
pub(crate) async fn ensure_desktop() -> Result<bool, ToolError> {
    static STARTING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    if env::var_os("TASKRAIL_AGENT_CONFIG_DIR").is_some() {
        return Ok(false);
    }
    let _guard = STARTING.lock().await;
    let root = super::store::directory()?;
    if !needs_start(&root)? {
        return Ok(false);
    }
    let exe = tokio::task::spawn_blocking(crate::cli_tools::notification_agent)
        .await
        .map_err(|_| failed())?
        .map_err(|err| config_error(&err.to_string()))?;
    ensure_running(&root, &exe, false).await?;
    Ok(true)
}

#[cfg(windows)]
fn needs_start(root: &Path) -> Result<bool, ToolError> {
    if !root.is_dir() || running(root) {
        return Ok(false);
    }
    Ok(super::store::targets(root)?.any(|(id, _)| super::store::Config::load(root, &id).is_ok()))
}

#[cfg(windows)]
pub(crate) async fn supervise() {
    if env::var_os("TASKRAIL_AGENT_CONFIG_DIR").is_some() {
        return;
    }
    loop {
        let delay = match ensure_desktop().await {
            Ok(_) => 5,
            Err(error) => {
                eprintln!("通知后台恢复失败：{}", error.message);
                30
            }
        };
        tokio::time::sleep(Duration::from_secs(delay)).await;
    }
}

#[cfg(all(windows, test))]
mod tests {
    use super::*;
    use crate::registration_ipc;
    use serde_json::json;
    use std::sync::{Arc, Mutex};
    use uuid::Uuid;

    #[tokio::test]
    async fn desktop_keeps_the_lock_after_the_request_and_recovers_only_valid_targets() {
        use super::super::store::{self, Config};

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let id = Uuid::new_v4().to_string();
        assert!(!needs_start(root).unwrap());
        store::save(&root.join(format!("{id}.target")), b"invalid").unwrap();
        assert!(!needs_start(root).unwrap());
        let config = Config {
            id: id.clone(),
            agent: "test".into(),
            destination: "test".into(),
            direct: None,
            target: serde_json::from_value(json!({"type":"command","command":"node"})).unwrap(),
            code: Uuid::new_v4().to_string(),
            created: store::now(),
        };
        config.save(root).unwrap();
        assert!(needs_start(root).unwrap());

        let pipe = std::path::PathBuf::from(format!(r"\\.\pipe\taskrail-test-{id}"));
        let endpoint = pipe.clone();
        let held = Arc::new(Mutex::new(None));
        let daemon = held.clone();
        let directory = root.to_owned();
        let listener = tokio::spawn(async move {
            registration_ipc::serve_at(&endpoint, move |input| {
                assert_eq!(input, json!({"action":"ensure_notifications"}));
                let file = lock(&directory).unwrap();
                file.try_lock().unwrap();
                *daemon.lock().unwrap() = Some(file);
                std::future::ready(json!(true))
            })
            .await
        });
        tokio::task::yield_now().await;
        let missing = root.join("not-an-executable.exe");
        registration_ipc::TEST_ENDPOINT
            .scope(pipe, async {
                ensure_running(root, &missing, true).await.unwrap();
                ensure_running(root, &missing, true).await.unwrap();
            })
            .await;
        assert!(running(root));
        assert!(!needs_start(root).unwrap());
        held.lock().unwrap().take();
        assert!(needs_start(root).unwrap());
        store::remove(root, &id).unwrap();
        assert!(!needs_start(root).unwrap());
        listener.abort();
    }
}
