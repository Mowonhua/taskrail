// 文件职责：启动桌面进程；定义范围：Windows GUI 入口。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
#[cfg(all(windows, debug_assertions))]
mod dev_sync;

fn main() {
    #[cfg(not(target_os = "android"))]
    match std::env::args_os()
        .nth(1)
        .as_deref()
        .and_then(|arg| arg.to_str())
    {
        Some("--version" | "-V") => {
            println!("taskrail {}", env!("TASKRAIL_BUILD"));
            return;
        }
        #[cfg(all(windows, debug_assertions))]
        Some("--sync-cli") => {
            if let Err(error) = dev_sync::sync_tools() {
                eprintln!("{error}");
                std::process::exit(1);
            }
            return;
        }
        #[cfg(windows)]
        Some(flag @ ("--install-cli" | "--uninstall-cli")) => {
            if let Err(error) = taskrail_lib::cli_tools::installer(flag) {
                eprintln!("{error}");
                std::process::exit(1);
            }
            return;
        }
        _ => {}
    }
    #[cfg(all(windows, debug_assertions))]
    if let Err(error) = dev_sync::sync_tools() {
        eprintln!("Taskrail 开发版命令行同步失败：{error}");
    }
    taskrail_lib::run()
}
