use sha2::{Digest, Sha256};
use std::{env, fs, path::Path, process::Command};

fn git(args: &[&str]) -> Option<String> {
    let output = Command::new("git").args(args).output().ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

fn revision() -> String {
    // 工作树的 HEAD 和共享分支引用可能不在同一个 Git 目录。
    let branch = git(&["symbolic-ref", "-q", "HEAD"]);
    for name in ["HEAD", "logs/HEAD", "packed-refs"]
        .into_iter()
        .chain(branch.as_deref())
    {
        if let Some(path) = git(&["rev-parse", "--git-path", name]) {
            if Path::new(&path).is_file() {
                println!("cargo:rerun-if-changed={path}");
            }
        }
    }
    git(&["rev-parse", "--short=8", "HEAD"]).unwrap_or_else(|| "nogit".into())
}

fn hash_source(path: &Path, hash: &mut Sha256) -> std::io::Result<()> {
    if path.is_dir() {
        let mut files = fs::read_dir(path)?
            .map(|entry| entry.map(|file| file.path()))
            .collect::<Result<Vec<_>, _>>()?;
        files.sort();
        for file in files {
            hash_source(&file, hash)?;
        }
    } else {
        let bytes = fs::read(path)?;
        hash.update(path.to_string_lossy().replace('\\', "/"));
        hash.update([0]);
        hash.update((bytes.len() as u64).to_le_bytes());
        hash.update(bytes);
    }
    Ok(())
}

fn emit_build_id() {
    let mut hash = Sha256::new();
    for source in [
        "Cargo.toml",
        "Cargo.lock",
        "build.rs",
        "tauri.conf.json",
        "icons/icon.ico",
        "icons/icon.png",
        "capabilities",
        "src",
        "../src",
        "../package.json",
        "../package-lock.json",
        "../index.html",
        "../vite.config.ts",
    ] {
        println!("cargo:rerun-if-changed={source}");
        hash_source(Path::new(source), &mut hash)
            .unwrap_or_else(|error| panic!("无法计算 {source} 的构建摘要：{error}"));
    }
    let digest = format!("{:x}", hash.finalize());
    println!(
        "cargo:rustc-env=TASKRAIL_BUILD={} ({}+{})",
        env!("CARGO_PKG_VERSION"),
        revision(),
        &digest[..12]
    );
}

fn main() {
    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap();
    if target_os == "android" {
        println!(
            "cargo:rustc-env=TASKRAIL_BUILD={}",
            env!("CARGO_PKG_VERSION")
        );
        println!("cargo:rerun-if-changed=icons/icon.ico");
        println!("cargo:rerun-if-changed=icons/icon.png");
    } else {
        emit_build_id();
    }
    tauri_build::build();
    if target_os == "windows" && env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        // Rust 单元测试也使用命名导出的窗口子类 API，
        // 因此所有 Windows 链接目标都需要 Common Controls v6 的激活清单。
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'");
        // 各二进制目标已由 Tauri 嵌入清单，禁止链接器重复生成。
        println!("cargo:rustc-link-arg-bin=taskrail=/MANIFEST:NO");
        println!("cargo:rustc-link-arg-bin=taskrail-server=/MANIFEST:NO");
        println!("cargo:rustc-link-arg-bin=taskrail-agent=/MANIFEST:NO");
    }
}
