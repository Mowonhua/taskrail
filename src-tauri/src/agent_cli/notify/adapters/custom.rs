use super::super::target::valid_arguments;
use crate::storage::canonical_path;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    fs,
    path::{Component, Path, PathBuf},
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    id: String,
    requires: Vec<String>,
    command: String,
    args: Vec<String>,
}

pub(super) fn directories(root: &Path) -> Result<Vec<PathBuf>, &'static str> {
    let unavailable = "无法访问自定义适配器目录";
    fs::create_dir_all(root).map_err(|_| unavailable)?;
    if Path::new(&canonical_path(root, false).map_err(|_| unavailable)?) != root {
        return Err("自定义适配器目录不能重定向到其他位置");
    }
    let mut directories = Vec::new();
    for entry in fs::read_dir(root).map_err(|_| unavailable)? {
        let entry = entry.map_err(|_| unavailable)?;
        if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
            directories.push(entry.path());
        }
    }
    directories.sort();
    Ok(directories)
}

pub(super) fn read(directory: &Path) -> Result<Value, &'static str> {
    let invalid = "适配器目录无效或指向其他位置";
    if Path::new(&canonical_path(directory, false).map_err(|_| invalid)?) != directory {
        return Err(invalid);
    }
    let file = directory.join("adapter.json");
    let unavailable = "缺少或无法读取 adapter.json";
    let meta = file.symlink_metadata().map_err(|_| unavailable)?;
    if !meta.is_file() || meta.len() > 128 * 1024 {
        return Err("adapter.json 须为不超过 128 KiB 的普通文件");
    }
    let bytes = fs::read(file).map_err(|_| unavailable)?;
    let mut manifest: Manifest = serde_json::from_slice(&bytes)
        .map_err(|_| "adapter.json 格式无效，请检查 id、requires、command 和 args")?;
    if manifest.id.trim().is_empty() || directory.file_name() != Some(manifest.id.as_ref()) {
        return Err("id 必须与适配器目录名一致");
    }
    if !valid_arguments(&manifest.command, &manifest.args) {
        return Err("command 须为可执行文件绝对路径或 PATH 名称，参数不能包含空字符");
    }
    let invalid_script = "args[0] 须为适配器目录内已有脚本的相对路径";
    let script = manifest.args.first_mut().ok_or(invalid_script)?;
    let relative = Path::new(script);
    if relative
        .components()
        .any(|part| !matches!(part, Component::Normal(_) | Component::CurDir))
    {
        return Err(invalid_script);
    }
    let path = canonical_path(&directory.join(relative), false).map_err(|_| invalid_script)?;
    if !Path::new(&path).starts_with(directory) || !Path::new(&path).is_file() {
        return Err(invalid_script);
    }
    *script = path.clone();
    Ok(json!({
        "id": manifest.id,
        "source": "custom",
        "path": path,
        "requires": manifest.requires,
        "config": {"type":"command","command":manifest.command,"args":manifest.args}
    }))
}
