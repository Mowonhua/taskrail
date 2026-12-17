mod custom;

use super::{store, target::Adapter, ToolError, ToolResult};
use crate::storage::canonical_path;
use serde_json::json;
use std::{
    fs,
    path::{Path, PathBuf},
};

const ORCA: &[u8] = include_bytes!("adapters/orca.mjs");

fn orca_path(root: &Path) -> Result<PathBuf, ToolError> {
    let root = canonical_path(root, false).map_err(|_| store::storage())?;
    Ok(Path::new(&root).join("adapters").join("orca.mjs"))
}

fn install(path: &Path, contents: &[u8]) -> Result<(), ToolError> {
    let directory = path.parent().ok_or_else(store::storage)?;
    fs::create_dir_all(directory).map_err(|_| store::storage())?;
    if Path::new(&canonical_path(directory, false).map_err(|_| store::storage())?) != directory {
        return Err(store::storage());
    }
    if path
        .symlink_metadata()
        .is_ok_and(|meta| meta.is_file() && meta.len() == contents.len() as u64)
        && fs::read(path).is_ok_and(|current| current == contents)
    {
        return Ok(());
    }
    store::save(path, contents)
}

pub(super) fn list(root: &Path) -> ToolResult {
    let path = orca_path(root)?;
    install(&path, ORCA)?;
    let mut adapters = vec![json!({
        "id": "orca",
        "source": "official",
        "path": path,
        "requires": ["Node.js 18+", "运行中的本机 Orca 和支持 bot chats、agent send、orchestration send 的 Orca CLI"],
        "config": {"type":"command","command":"node","args":[path,"--bot","<Bot 名称>"]},
        "usage": "将 <Bot 名称> 替换为当前 Orca Bot 的真实名称。若后台 PATH 中没有 orca，在 args 末尾追加 --orca 和 CLI 可执行文件绝对路径。"
    })];
    let root = canonical_path(root, false).map_err(|_| store::storage())?;
    let directory = Path::new(&root).join("custom-adapters");
    let mut issues = Vec::new();
    match custom::directories(&directory) {
        Ok(entries) => {
            for entry in entries {
                match custom::read(&entry) {
                    Ok(adapter) => adapters.push(adapter),
                    Err(reason) => issues.push(json!({"directory":entry, "reason":reason})),
                }
            }
        }
        Err(reason) => issues.push(json!({"directory":directory, "reason":reason})),
    }
    Ok(json!({"adapters":adapters, "customDirectory":directory, "issues":issues}))
}

pub(super) fn refresh(root: &Path, target: &Adapter) -> Result<(), ToolError> {
    let Some(script) = target.args.first().map(Path::new) else {
        return Ok(());
    };
    if script.ends_with("adapters/orca.mjs") && script == orca_path(root)? {
        install(script, ORCA)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refresh_only_restores_the_bundled_script() {
        let root = tempfile::tempdir().unwrap();
        let script = orca_path(root.path()).unwrap();
        let target = |path: &Path| {
            serde_json::from_value(
                json!({"type":"command","command":"node","args":[path,"--bot","Bot"]}),
            )
            .unwrap()
        };
        let custom = root.path().join("custom/adapters/orca.mjs");
        fs::create_dir_all(custom.parent().unwrap()).unwrap();
        fs::write(&custom, "custom").unwrap();
        refresh(root.path(), &target(&custom)).unwrap();
        assert_eq!(fs::read(&custom).unwrap(), b"custom");
        assert!(!script.exists());
        refresh(root.path(), &target(&script)).unwrap();
        assert_eq!(fs::read(&script).unwrap(), ORCA);
    }
}
