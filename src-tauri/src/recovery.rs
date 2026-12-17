use crate::storage::{self, FileError};
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryDraft {
    pub path: String,
    pub text: String,
    pub base_revision: String,
    pub saved_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchors: Option<Vec<crate::topics::TaskAnchor>>,
}

pub fn validate(
    value: serde_json::Value,
    requested_path: &str,
) -> Result<RecoveryDraft, FileError> {
    let draft: RecoveryDraft = serde_json::from_value(value).map_err(|error| {
        FileError::new("RECOVERY_INVALID", format!("恢复草稿字段格式无效：{error}"))
    })?;
    if draft.path.trim().is_empty()
        || draft.base_revision.trim().is_empty()
        || draft.saved_at > 9_007_199_254_740_991
    {
        return Err(FileError::new(
            "RECOVERY_INVALID",
            "恢复草稿路径、基线或时间戳超出允许范围。",
        ));
    }
    if storage::file_identity(&draft.path) != storage::file_identity(requested_path) {
        return Err(FileError::new(
            "RECOVERY_INVALID",
            "恢复草稿属于另一文件，不能应用到当前文档。",
        ));
    }
    Ok(draft)
}

fn quarantine_invalid(path: &Path, bytes: &[u8], reason: &str) -> FileError {
    let backup = match storage::backup_corrupt_bytes(path, bytes) {
        Ok(backup) => backup,
        Err(error) => {
            return FileError::new(
                "RECOVERY_BACKUP_FAILED",
                format!(
                    "恢复草稿损坏，但无法完成备份；原草稿保留在 {}。原因：{}",
                    path.display(),
                    error.message
                ),
            )
        }
    };
    match storage::read_optional_bytes(path) {
        Ok(Some(current)) if current == bytes => {}
        _ => {
            return FileError::new(
                "RECOVERY_QUARANTINE_FAILED",
                format!(
                    "恢复草稿备份位于 {}，但活动文件已变化或不可读取，未执行删除。",
                    backup.display()
                ),
            )
        }
    }
    if let Err(error) = std::fs::remove_file(path) {
        return FileError::new(
            "RECOVERY_QUARANTINE_FAILED",
            format!(
                "恢复草稿备份位于 {}，但无法移出原活动文件 {}：{}",
                backup.display(),
                path.display(),
                error
            ),
        );
    }
    FileError::new(
        "RECOVERY_INVALID",
        format!("{reason} 原始数据已完整保留在备份：{}。", backup.display()),
    )
}

pub fn load(
    recovery_path: &Path,
    requested_path: &str,
) -> Result<Option<RecoveryDraft>, FileError> {
    let Some(bytes) = storage::read_optional_bytes(recovery_path)? else {
        return Ok(None);
    };
    let decoded = serde_json::from_slice(&bytes)
        .map_err(|error| {
            FileError::new(
                "RECOVERY_INVALID",
                format!("恢复草稿不是有效 JSON：{error}"),
            )
        })
        .and_then(|value| validate(value, requested_path));
    match decoded {
        Ok(draft) => Ok(Some(draft)),
        Err(error) => Err(quarantine_invalid(recovery_path, &bytes, &error.message)),
    }
}

pub fn save(recovery_path: &Path, draft: &RecoveryDraft) -> Result<(), FileError> {
    let value = serde_json::to_value(draft)
        .map_err(|error| FileError::new("RECOVERY_INVALID", error.to_string()))?;
    validate(value.clone(), &draft.path)?;
    load(recovery_path, &draft.path)?;
    storage::save_json(recovery_path, &value)
}

pub fn clear(recovery_path: &Path, requested_path: &str) -> Result<(), FileError> {
    if load(recovery_path, requested_path)?.is_none() {
        return Ok(());
    }
    match std::fs::remove_file(recovery_path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(FileError::io(error)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    fn draft() -> RecoveryDraft {
        RecoveryDraft {
            path: "D:/测试清单.md".into(),
            text: "尚未保存\n".into(),
            base_revision: "baseline".into(),
            saved_at: 123,
            anchors: None,
        }
    }
    fn backups(directory: &Path) -> Vec<std::path::PathBuf> {
        fs::read_dir(directory)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| {
                path.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .contains(".corrupt-")
            })
            .collect()
    }
    #[test]
    fn recovery_preserves_editor_anchors_and_accepts_legacy_drafts() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("draft.json");
        let mut value = serde_json::to_value(draft()).unwrap();
        assert!(value.get("anchors").is_none());
        fs::write(&path, serde_json::to_vec(&value).unwrap()).unwrap();
        assert_eq!(load(&path, &draft().path).unwrap(), Some(draft()));
        for anchors in [
            serde_json::json!([{
                "id": "0deb9d15-8453-49d6-8168-3f16ea3c27fc",
                "from": 0, "marker": 2, "to": 5, "parentId": null
            }]),
            serde_json::json!([]),
        ] {
            value["text"] = serde_json::json!("- [ ]");
            value["anchors"] = anchors;
            let draft = validate(value.clone(), &draft().path).unwrap();
            save(&path, &draft).unwrap();
            let restored = load(&path, &draft.path).unwrap().unwrap();
            assert_eq!(serde_json::to_value(restored).unwrap(), value);
        }
    }
    #[test]
    fn invalid_json_is_backed_up_verbatim_before_new_draft_and_clear() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("draft.json");
        let corrupt = b"{\"text\":\"unfinished\xff";
        fs::write(&path, corrupt).unwrap();
        let error = load(&path, &draft().path).unwrap_err();
        assert_eq!(error.code, "RECOVERY_INVALID");
        let protected = backups(directory.path());
        assert_eq!(protected.len(), 1);
        assert_eq!(fs::read(&protected[0]).unwrap(), corrupt);
        assert!(error.message.contains(&protected[0].display().to_string()));
        assert!(!path.exists());
        save(&path, &draft()).unwrap();
        assert_eq!(load(&path, &draft().path).unwrap(), Some(draft()));
        clear(&path, &draft().path).unwrap();
        assert_eq!(fs::read(&protected[0]).unwrap(), corrupt);
    }
    #[test]
    fn invalid_schema_and_wrong_file_identity_each_receive_unique_backup() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("draft.json");
        let cases = [
            serde_json::json!({"path": "D:/测试清单.md", "text": "草稿", "baseRevision": "base", "savedAt": 1, "anchors": [{}]}),
            serde_json::json!({"path": "D:/测试清单.md", "text": 7, "baseRevision": "base", "savedAt": 1}),
            serde_json::json!({"path": "D:/测试清单.md", "text": "text", "baseRevision": "", "savedAt": 1}),
            serde_json::json!({"path": "D:/测试清单.md", "text": "text", "baseRevision": "base", "savedAt": -1}),
            serde_json::json!({"path": "D:/测试清单.md", "text": "text", "baseRevision": "base", "savedAt": 1.5}),
            serde_json::json!({"path": "D:/测试清单.md", "text": "text", "baseRevision": "base", "savedAt": 9007199254740992_u64}),
            serde_json::json!({"path": "D:/另一清单.md", "text": "text", "baseRevision": "base", "savedAt": 1}),
            serde_json::json!({"path": "D:/测试清单.md", "text": "text", "baseRevision": "base"}),
        ];
        let mut originals = Vec::new();
        for value in cases {
            let bytes = serde_json::to_vec(&value).unwrap();
            fs::write(&path, &bytes).unwrap();
            assert_eq!(
                load(&path, &draft().path).unwrap_err().code,
                "RECOVERY_INVALID"
            );
            originals.push(bytes);
        }
        let protected = backups(directory.path());
        assert_eq!(protected.len(), originals.len());
        for original in originals {
            assert!(protected
                .iter()
                .any(|backup| fs::read(backup).unwrap() == original));
        }
    }
    #[test]
    fn clear_and_save_cannot_bypass_quarantine_of_unread_corruption() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("draft.json");
        fs::write(&path, b"corrupt before clear").unwrap();
        assert_eq!(
            clear(&path, &draft().path).unwrap_err().code,
            "RECOVERY_INVALID"
        );
        fs::write(&path, b"corrupt before save").unwrap();
        assert_eq!(save(&path, &draft()).unwrap_err().code, "RECOVERY_INVALID");
        assert!(!path.exists());
        save(&path, &draft()).unwrap();
        clear(&path, &draft().path).unwrap();
        assert_eq!(backups(directory.path()).len(), 2);
    }
    #[test]
    fn only_missing_recovery_is_none_and_empty_text_is_valid() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("missing").join("draft.json");
        assert!(load(&path, &draft().path).unwrap().is_none());
        let mut empty = draft();
        empty.text.clear();
        save(&path, &empty).unwrap();
        assert_eq!(load(&path, &empty.path).unwrap(), Some(empty));
        assert!(load(directory.path(), &draft().path).is_err());
    }
    #[cfg(windows)]
    #[test]
    fn windows_path_casing_and_separators_do_not_change_recovery_ownership() {
        let value = serde_json::to_value(draft()).unwrap();
        assert!(validate(value, "d:\\测试清单.md").is_ok());
    }
    #[cfg(windows)]
    #[test]
    fn locked_source_keeps_original_when_quarantine_cannot_finish() {
        use std::os::windows::fs::OpenOptionsExt;
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("draft.json");
        fs::write(&path, b"broken").unwrap();
        let lock = fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&path)
            .unwrap();
        let error = load(&path, &draft().path).unwrap_err();
        assert_eq!(error.code, "RECOVERY_QUARANTINE_FAILED");
        assert_eq!(fs::read(&path).unwrap(), b"broken");
        assert_eq!(backups(directory.path()).len(), 1);
        drop(lock);
    }

    #[cfg(windows)]
    #[test]
    fn denied_backup_creation_preserves_original_bytes_and_reports_failure() {
        use std::os::windows::process::CommandExt;
        fn directory_acl(path: &Path, operation: &str, entry: &str) -> bool {
            std::process::Command::new("icacls")
                .arg(path)
                .args([operation, entry])
                .creation_flags(0x08000000)
                .output()
                .expect("Windows icacls 必须可用于临时目录权限测试")
                .status
                .success()
        }
        struct RestoreTemporaryAcl<'a>(&'a Path);
        impl Drop for RestoreTemporaryAcl<'_> {
            fn drop(&mut self) {
                directory_acl(self.0, "/remove:d", "*S-1-1-0");
            }
        }
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("draft.json");
        fs::write(&path, b"only surviving corrupt bytes").unwrap();
        assert!(directory_acl(directory.path(), "/deny", "*S-1-1-0:(WD)"));
        let restore = RestoreTemporaryAcl(directory.path());
        let result = load(&path, &draft().path);
        let original = fs::read(&path).unwrap();
        drop(restore);
        let error = result.unwrap_err();
        assert_eq!(error.code, "RECOVERY_BACKUP_FAILED");
        assert_eq!(original, b"only surviving corrupt bytes");
        assert!(path.exists());
        assert!(backups(directory.path()).is_empty());
    }
}
