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
    let login_result = if env::var_os("TASKRAIL_AGENT_CONFIG_DIR").is_none() {
        login(&exe)
    } else {
        Ok(())
    };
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
    login_result.map_err(|_| failed())
}
