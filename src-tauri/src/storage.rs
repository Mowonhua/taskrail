use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::path::PathBuf;
use std::{fs, io::Write};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileSnapshot {
    pub path: String,
    pub text: String,
    pub revision: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct FileError {
    pub code: &'static str,
    pub message: String,
}

pub fn canonical_path(path: &Path, create: bool) -> Result<String, FileError> {
    let resolved = match fs::canonicalize(path) {
        Ok(resolved) => resolved,
        Err(error) if create && error.kind() == std::io::ErrorKind::NotFound => {
            let name = path
                .file_name()
                .ok_or_else(|| FileError::new("FILE_PATH", "文件名无效。"))?;
            let parent = path
                .parent()
                .filter(|value| !value.as_os_str().is_empty())
                .unwrap_or(Path::new("."));
            fs::canonicalize(parent).map_err(FileError::io)?.join(name)
        }
        Err(error) => return Err(FileError::io(error)),
    };
    let identity = resolved.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        if let Some(unc) = identity.strip_prefix(r"\\?\UNC\") {
            return Ok(format!(r"\\{unc}"));
        }
        if let Some(local) = identity.strip_prefix(r"\\?\") {
            return Ok(local.to_owned());
        }
    }
    Ok(identity)
}

impl FileError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
    pub fn io(error: std::io::Error) -> Self {
        let code = match error.kind() {
            std::io::ErrorKind::NotFound => "FILE_NOT_FOUND",
            std::io::ErrorKind::PermissionDenied => "FILE_PERMISSION",
            std::io::ErrorKind::AlreadyExists => "FILE_EXISTS",
            _ => "FILE_IO",
        };
        Self::new(code, error.to_string())
    }
}

pub fn fingerprint(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub fn file_identity(path: &str) -> String {
    let identity = path.replace('\\', "/");
    #[cfg(windows)]
    let identity = identity.to_lowercase();
    identity
}

pub fn read_optional_bytes(path: &Path) -> Result<Option<Vec<u8>>, FileError> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(FileError::io(error)),
    }
}

pub fn backup_corrupt_bytes(path: &Path, bytes: &[u8]) -> Result<PathBuf, FileError> {
    let parent = path
        .parent()
        .filter(|value| !value.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut backup = tempfile::Builder::new()
        .prefix(".taskrail.corrupt-")
        .suffix(".backup")
        .tempfile_in(parent)
        .map_err(FileError::io)?;
    backup.write_all(bytes).map_err(FileError::io)?;
    backup.as_file().sync_all().map_err(FileError::io)?;
    let (_file, backup_path) = backup.keep().map_err(|error| FileError::io(error.error))?;
    sync_parent(&backup_path)?;
    Ok(backup_path)
}

fn snapshot(path: &Path, bytes: &[u8]) -> Result<FileSnapshot, FileError> {
    let body = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
    let text = std::str::from_utf8(body)
        .map_err(|error| FileError::new("FILE_ENCODING", error.to_string()))?;
    Ok(FileSnapshot {
        path: path.to_string_lossy().into_owned(),
        text: text.replace("\r\n", "\n"),
        revision: fingerprint(bytes),
    })
}

fn preserve_newlines(original: &str, normalized: &str) -> String {
    if !original.contains("\r\n") {
        return normalized.to_owned();
    }
    let old_normalized = original.replace("\r\n", "\n");
    if !original.replace("\r\n", "").contains('\n') {
        return normalized.replace('\n', "\r\n");
    }
    let old_lines: Vec<&str> = original.split_inclusive('\n').collect();
    let new_lines: Vec<&str> = normalized.split_inclusive('\n').collect();
    let diff = similar::TextDiff::from_lines(old_normalized.as_str(), normalized);
    let mut output = String::with_capacity(normalized.len() + old_lines.len());
    for operation in diff.ops() {
        let old_range = operation.old_range();
        for (offset, new_index) in operation.new_range().enumerate() {
            let old_index = (old_range.start + offset)
                .min(old_range.end.saturating_sub(1))
                .min(old_lines.len().saturating_sub(1));
            let old_line = old_lines.get(old_index).copied().unwrap_or("");
            if operation.tag() == similar::DiffTag::Equal {
                output.push_str(old_line);
                continue;
            }
            let new_line = new_lines[new_index];
            if old_line.ends_with("\r\n") {
                output.push_str(&new_line.replace('\n', "\r\n"));
                continue;
            }
            output.push_str(new_line);
        }
    }
    output
}

pub(crate) fn staged_file(path: &Path, bytes: &[u8]) -> Result<tempfile::NamedTempFile, FileError> {
    let parent = path
        .parent()
        .filter(|value| !value.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(FileError::io)?;
    temporary.write_all(bytes).map_err(FileError::io)?;
    temporary.as_file().sync_all().map_err(FileError::io)?;
    Ok(temporary)
}

pub(crate) fn sync_parent(path: &Path) -> Result<(), FileError> {
    #[cfg(unix)]
    fs::File::open(path.parent().unwrap_or(Path::new(".")))
        .and_then(|directory| directory.sync_all())
        .map_err(FileError::io)?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

pub fn read(path: &Path) -> Result<FileSnapshot, FileError> {
    snapshot(path, &fs::read(path).map_err(FileError::io)?)
}

pub fn write(path: &Path, text: &str, expected_revision: &str) -> Result<FileSnapshot, FileError> {
    let original = fs::read(path).map_err(FileError::io)?;
    if fingerprint(&original) != expected_revision {
        return Err(FileError::new(
            "FILE_CONFLICT",
            "磁盘文件已变化，保留未保存内容。",
        ));
    }
    let original_text = std::str::from_utf8(&original)
        .map_err(|error| FileError::new("FILE_ENCODING", error.to_string()))?;
    let normalized = text.replace("\r\n", "\n");
    let body = preserve_newlines(
        original_text
            .strip_prefix('\u{feff}')
            .unwrap_or(original_text),
        &normalized,
    );
    let mut bytes = Vec::with_capacity(body.len() + 3);
    if original.starts_with(&[0xef, 0xbb, 0xbf]) {
        bytes.extend_from_slice(&[0xef, 0xbb, 0xbf]);
    }
    bytes.extend_from_slice(body.as_bytes());
    let temporary = staged_file(path, &bytes)?;
    if fingerprint(&fs::read(path).map_err(FileError::io)?) != expected_revision {
        return Err(FileError::new("FILE_CONFLICT", "保存期间磁盘文件已变化。"));
    }
    temporary
        .persist(path)
        .map_err(|error| FileError::io(error.error))?;
    sync_parent(path)?;
    snapshot(path, &bytes)
}

pub fn create(path: &Path, text: &str) -> Result<FileSnapshot, FileError> {
    let temporary = staged_file(path, text.as_bytes())?;
    temporary
        .persist_noclobber(path)
        .map_err(|error| FileError::io(error.error))?;
    sync_parent(path)?;
    snapshot(path, text.as_bytes())
}

pub fn save_json(path: &Path, value: &serde_json::Value) -> Result<(), FileError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(FileError::io)?;
    }
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|error| FileError::new("STATE_INVALID", error.to_string()))?;
    staged_file(path, &bytes)?
        .persist(path)
        .map_err(|error| FileError::io(error.error))?;
    sync_parent(path)
}

pub fn load_json(path: &Path) -> Result<Option<serde_json::Value>, FileError> {
    let Some(bytes) = read_optional_bytes(path)? else {
        return Ok(None);
    };
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|error| FileError::new("STATE_INVALID", error.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn canonical_identity_resolves_parent_segments_for_existing_and_new_files() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::create_dir(directory.path().join("nested")).unwrap();
        let path = directory.path().join("tasks.md");
        let alias = directory.path().join("nested").join("..").join("tasks.md");
        assert_eq!(
            canonical_path(&path, true).unwrap(),
            canonical_path(&alias, true).unwrap()
        );
        create(&path, "tasks").unwrap();
        assert_eq!(
            canonical_path(&path, false).unwrap(),
            canonical_path(&alias, false).unwrap()
        );
    }
    #[test]
    fn save_preserves_bom_crlf_and_returns_lf_snapshot() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("中文清单.md");
        std::fs::write(&path, b"\xef\xbb\xbf- [ ] old\r\n").unwrap();
        let original = read(&path).unwrap();
        assert_eq!(original.text, "- [ ] old\n");
        let saved = write(&path, "- [x] 完成\n", &original.revision).unwrap();
        assert_eq!(saved.text, "- [x] 完成\n");
        assert_eq!(
            std::fs::read(&path).unwrap(),
            "\u{feff}- [x] 完成\r\n".as_bytes()
        );
        assert_ne!(saved.revision, original.revision);
    }
    #[test]
    fn saving_a_mixed_newline_document_only_changes_the_edited_line() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("mixed.md");
        std::fs::write(&path, "# 标题\r\n- [ ] one\n- [ ] two\r\nend").unwrap();
        let original = read(&path).unwrap();
        let unchanged = write(&path, &original.text, &original.revision).unwrap();
        assert_eq!(unchanged.revision, original.revision);
        write(
            &path,
            "# 标题\n- [x] one\n- [ ] two\nend",
            &unchanged.revision,
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "# 标题\r\n- [x] one\n- [ ] two\r\nend"
        );
    }
    #[test]
    fn stale_snapshot_and_external_edit_never_overwrite_disk() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("list.md");
        let original = create(&path, "first").unwrap();
        let saved = write(&path, "second", &original.revision).unwrap();
        assert_eq!(
            write(&path, "stale", &original.revision).unwrap_err().code,
            "FILE_CONFLICT"
        );
        std::fs::write(&path, "external").unwrap();
        assert_eq!(
            write(&path, "third", &saved.revision).unwrap_err().code,
            "FILE_CONFLICT"
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "external");
    }
    #[test]
    fn create_refuses_existing_file_and_invalid_utf8_is_reported() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("list.md");
        create(&path, "first").unwrap();
        assert_eq!(
            create(&path, "replacement").unwrap_err().code,
            "FILE_EXISTS"
        );
        std::fs::write(&path, [0xff, 0xfe]).unwrap();
        assert_eq!(read(&path).unwrap_err().code, "FILE_ENCODING");
    }
    #[test]
    fn recovery_survives_restart_and_corrupt_config_is_not_missing() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("recovery").join("draft.json");
        assert!(load_json(&path).unwrap().is_none());
        let draft = serde_json::json!({"path":"D:/中文.md", "text":"未保存", "baseRevision":"abc", "savedAt":123});
        save_json(&path, &draft).unwrap();
        assert_eq!(load_json(&path).unwrap(), Some(draft));
        std::fs::write(&path, "invalid").unwrap();
        assert_eq!(load_json(&path).unwrap_err().code, "STATE_INVALID");
    }
}
