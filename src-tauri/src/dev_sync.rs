use std::{env, fs, io, os::windows::io::AsRawHandle, path::Path, process::Command};
use windows_sys::Win32::Storage::FileSystem::{
    GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
};

const TOOLS: [&str; 2] = ["taskrail-agent", "taskrail-server"];

fn matches_build(dir: &Path, name: &str) -> bool {
    let file = format!("{name}.exe");
    taskrail_lib::cli_tools::probe(&dir.join(&file), &file)
        .is_ok_and(|version| version == env!("TASKRAIL_BUILD"))
}

fn locked_hard_link(path: &Path) -> bool {
    if !path.is_file() || fs::File::options().write(true).open(path).is_ok() {
        return false;
    }
    let Ok(file) = fs::File::open(path) else {
        return true;
    };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let result = unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) };
    result == 0 || info.nNumberOfLinks > 1
}

pub fn sync_tools() -> io::Result<()> {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let target = manifest.join("target");
    let debug = target.join("debug");
    if !manifest.join("Cargo.toml").is_file()
        || !debug.is_dir()
        || env::current_exe()?.canonicalize()?.parent() != Some(debug.canonicalize()?.as_path())
    {
        return Ok(());
    }
    let stage = target.join("dev-tools");
    fs::create_dir_all(&stage)?;
    let lock = fs::File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(stage.join("sync.lock"))?;
    lock.lock()?;

    // 正在运行的旧映像要等对应进程退出后才能删除。
    let mut isolate = false;
    for entry in fs::read_dir(&stage)? {
        let path = entry?.path();
        if path.extension().is_some_and(|ext| ext == "old") {
            if locked_hard_link(&path) {
                isolate = true;
            } else {
                let _ = fs::remove_file(&path);
            }
        }
    }
    let outdated: Vec<_> = TOOLS
        .into_iter()
        .filter(|name| !matches_build(&debug, name))
        .collect();
    if outdated.is_empty() {
        return Ok(());
    }

    // 旧版 Cargo 产物可能和 deps 中的 EXE 共享文件，进程退出前不能复用该目录。
    let mut cargo = Command::new(env!("CARGO"));
    cargo
        .current_dir(manifest)
        .args(["build", "-j", "8", "--locked"]);
    for &name in &outdated {
        isolate |= locked_hard_link(&debug.join(format!("{name}.exe")));
        cargo.args(["--bin", name]);
    }
    let status = cargo
        .arg("--target-dir")
        .arg(&stage)
        .env(
            "CARGO_BUILD_BUILD_DIR",
            if isolate { &stage } else { &target },
        )
        .status()?;
    if !status.success() {
        return Err(io::Error::other(format!("Cargo 构建失败（{status}）")));
    }
    let built = stage.join("debug");
    for name in &outdated {
        if !matches_build(&built, name) {
            return Err(io::Error::other(format!("{name} 与桌面构建标识不一致")));
        }
    }
    for name in outdated {
        let file = format!("{name}.exe");
        // 复制以断开 Cargo 与 deps 中间产物的硬链接，避免下一次链接仍被旧进程阻塞。
        let pending = stage.join(&file);
        fs::copy(built.join(&file), &pending)?;
        taskrail_lib::cli_tools::replace(&pending, &debug.join(&file))?;
    }
    Ok(())
}
