use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Write},
    os::windows::{ffi::OsStrExt, fs::MetadataExt, process::CommandExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Storage::FileSystem::{ReplaceFileW, FILE_ATTRIBUTE_REPARSE_POINT},
    System::Threading::CREATE_NO_WINDOW,
};

pub const AGENT: &str = "taskrail-agent.exe";
pub const SERVER: &str = "taskrail-server.exe";
const MANIFEST: &str = "taskrail-tools.json";

pub fn bin(root: &Path) -> io::Result<PathBuf> {
    let dir = root.join("bin");
    match fs::symlink_metadata(&dir) {
        Ok(m) if !m.is_dir() || m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 => {
            Err(io::Error::other("命令行工具目录不是普通目录"))
        }
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(dir),
    }
}

fn file(path: &Path) -> io::Result<fs::File> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_file() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(io::Error::other("命令行工具路径异常"));
    }
    fs::File::open(path)
}

fn hash(path: &Path) -> io::Result<String> {
    let mut hash = Sha256::new();
    io::copy(&mut file(path)?, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()))
}

// 只探测安装器随附的原件、通过摘要校验的副本或本项目的开发产物。绝不运行 PATH 中找到的其他程序。
pub fn probe(path: &Path, name: &str) -> io::Result<String> {
    file(path)?;
    let mut child = Command::new(path)
        .arg("--version")
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .env_remove("TASKRAIL_DB")
        .env_remove("TASKRAIL_BIND")
        .env_remove("TASKRAIL_OWNER")
        .env_remove("TASKRAIL_OWNER_PASSWORD")
        .spawn()?;
    let start = Instant::now();
    loop {
        if child.try_wait()?.is_some() {
            break;
        }
        if start.elapsed() > Duration::from_secs(3) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(io::ErrorKind::TimedOut.into());
        }
        thread::sleep(Duration::from_millis(15));
    }
    let output = child.wait_with_output()?;
    let text = String::from_utf8_lossy(&output.stdout);
    let prefix = name.trim_end_matches(".exe");
    let version = text
        .trim()
        .strip_prefix(prefix)
        .and_then(|s| s.strip_prefix(' '));
    version
        .filter(|v| output.status.success() && !v.is_empty() && v.len() < 128)
        .map(str::to_owned)
        .ok_or_else(|| io::Error::other("无法识别命令行工具版本"))
}

#[derive(Serialize, Deserialize)]
pub struct Manifest {
    build: String,
    pub agent: String,
    pub server: String,
}

impl Manifest {
    pub fn install(root: &Path) -> io::Result<Self> {
        for name in [AGENT, SERVER] {
            if probe(&root.join(name), name)? != super::BUILD {
                return Err(io::Error::other("安装包中的工具版本与桌面端不一致"));
            }
        }
        let manifest = Self {
            build: super::BUILD.to_owned(),
            agent: hash(&root.join(AGENT))?,
            server: hash(&root.join(SERVER))?,
        };
        let mut temp = tempfile::NamedTempFile::new_in(root)?;
        serde_json::to_writer(&mut temp, &manifest)?;
        temp.flush()?;
        temp.persist(root.join(MANIFEST))?;
        Ok(manifest)
    }

    pub fn load(root: &Path) -> io::Result<Self> {
        let manifest: Self = serde_json::from_reader(file(&root.join(MANIFEST))?)?;
        if manifest.build != super::BUILD {
            return Err(io::Error::other("修复文件与桌面端版本不一致"));
        }
        Ok(manifest)
    }

    pub fn can_restore(&self, root: &Path) -> bool {
        hash(&root.join(AGENT)).is_ok_and(|s| s == self.agent)
            && hash(&root.join(SERVER)).is_ok_and(|s| s == self.server)
    }

    pub fn restore(&self, root: &Path) -> io::Result<bool> {
        let bin = bin(root)?;
        fs::create_dir_all(&bin)?;
        cleanup(&bin)?;
        let mut pending = Vec::new();
        for (name, expected) in [(AGENT, &self.agent), (SERVER, &self.server)] {
            let target = bin.join(name);
            if hash(&target).as_ref().is_ok_and(|s| s == expected)
                && probe(&target, name).is_ok_and(|s| s == self.build)
            {
                continue;
            }
            let mut temp = tempfile::NamedTempFile::new_in(&bin)?;
            io::copy(&mut file(&root.join(name))?, &mut temp)?;
            temp.as_file().sync_all()?;
            if &hash(temp.path())? != expected {
                return Err(io::Error::other("修复原件校验失败，请重新安装 Taskrail"));
            }
            pending.push((temp.into_temp_path(), target));
        }
        let changed = !pending.is_empty();
        for (temp, target) in pending {
            replace(&temp, &target)?;
        }
        Ok(changed)
    }
}

pub fn replace(source: &Path, target: &Path) -> io::Result<()> {
    if !target.try_exists()? {
        return fs::rename(source, target);
    }
    let backup = source.with_file_name(format!(
        "{}.{}.old",
        target.file_stem().unwrap().to_string_lossy(),
        uuid::Uuid::new_v4()
    ));
    let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
    // ReplaceFileW 允许旧映像继续运行。备份路径与目标在同一卷上。
    if unsafe {
        ReplaceFileW(
            wide(target).as_ptr(),
            wide(source).as_ptr(),
            wide(&backup).as_ptr(),
            0,
            std::ptr::null(),
            std::ptr::null(),
        )
    } == 0
    {
        let error = io::Error::last_os_error();
        if !target.exists() && backup.exists() {
            let _ = fs::rename(backup, target);
        }
        return Err(error);
    }
    let _ = fs::remove_file(backup);
    Ok(())
}

pub fn check(dir: &Path, name: &str, expected: Option<&str>) -> (Option<String>, &'static str) {
    let path = dir.join(name);
    if !path.exists() {
        return (None, "missing");
    }
    if let Some(digest) = expected {
        if !hash(&path).is_ok_and(|s| s == digest) {
            return (None, "invalid");
        }
    }
    match probe(&path, name) {
        Ok(version) if version == super::BUILD => (Some(version), "ok"),
        Ok(version) => (Some(version), "outdated"),
        Err(_) => (None, "invalid"),
    }
}

pub fn remove(root: &Path) -> io::Result<()> {
    let bin = bin(root)?;
    for name in [AGENT, SERVER] {
        let target = bin.join(name);
        if !target.try_exists()? {
            continue;
        }
        if fs::remove_file(&target).is_err() {
            let old = target.with_extension(format!("{}.old", uuid::Uuid::new_v4()));
            fs::rename(&target, &old)?;
            let _ = fs::remove_file(old);
        }
    }
    cleanup(&bin)?;
    let _ = fs::remove_dir(bin);
    let _ = fs::remove_file(root.join(MANIFEST));
    Ok(())
}

fn cleanup(bin: &Path) -> io::Result<()> {
    if !bin.try_exists()? {
        return Ok(());
    }
    for entry in fs::read_dir(bin)? {
        let path = entry?.path();
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let Some(id) = name
            .strip_prefix("taskrail-agent.")
            .or_else(|| name.strip_prefix("taskrail-server."))
            .and_then(|s| s.strip_suffix(".old"))
        else {
            continue;
        };
        if uuid::Uuid::parse_str(id).is_ok() {
            let _ = fs::remove_file(path);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn restore_verifies_both_sources_and_preserves_other_files() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let bin = bin(root).unwrap();
        fs::create_dir(&bin).unwrap();
        fs::write(bin.join("other.txt"), "other").unwrap();
        fs::write(root.join(AGENT), "agent").unwrap();
        fs::write(root.join(SERVER), "server").unwrap();
        let manifest = Manifest {
            build: super::super::BUILD.into(),
            agent: hash(&root.join(AGENT)).unwrap(),
            server: hash(&root.join(SERVER)).unwrap(),
        };
        assert_eq!(check(&bin, AGENT, Some(&manifest.agent)).1, "missing");
        fs::write(bin.join(AGENT), "old").unwrap();
        fs::write(root.join(SERVER), "broken").unwrap();
        assert_eq!(check(&bin, AGENT, Some(&manifest.agent)).1, "invalid");
        assert!(!manifest.can_restore(root));
        assert!(manifest.restore(root).is_err());
        assert_eq!(fs::read(bin.join(AGENT)).unwrap(), b"old");
        fs::write(root.join(SERVER), "server").unwrap();
        assert!(manifest.restore(root).unwrap());
        assert_eq!(hash(&bin.join(AGENT)).unwrap(), manifest.agent);
        assert_eq!(hash(&bin.join(SERVER)).unwrap(), manifest.server);
        remove(root).unwrap();
        assert_eq!(fs::read(bin.join("other.txt")).unwrap(), b"other");
        assert!(!bin.join(AGENT).exists());
    }

    #[test]
    fn replaces_running_image_without_terminating_process() {
        let temp = tempfile::tempdir().unwrap();
        let target = temp.path().join(AGENT);
        let next = temp.path().join("new");
        let cmd = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join(r"System32\cmd.exe");
        fs::copy(cmd, &target).unwrap();
        fs::write(&next, b"new").unwrap();
        let mut child = Command::new(&target)
            .args(["/d", "/q"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let result = replace(&next, &target);
        let running = child.try_wait().unwrap().is_none();
        drop(child.stdin.take());
        child.wait().unwrap();
        result.unwrap();
        assert!(running);
        assert_eq!(fs::read(target).unwrap(), b"new");
        cleanup(temp.path()).unwrap();
        assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 1);
    }
}
