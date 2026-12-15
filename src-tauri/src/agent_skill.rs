use crate::storage::{self, file_identity, FileError};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{AppHandle, Manager, Webview};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

const SKILL: &str = include_str!("../../assets/skills/taskrail/SKILL.md");
static INSTALL_LOCK: Mutex<()> = Mutex::new(());
type Result<T> = std::result::Result<T, FileError>;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub(crate) enum Request {
    List,
    Browse { title: String },
    Install { root: String },
    Update { root: String, revision: String },
    Uninstall { root: String, revision: String },
    Forget { root: String },
    Open { root: String },
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Status {
    Absent,
    Current,
    Outdated,
    Modified,
    Missing,
    Unmanaged,
    Unavailable,
}

#[derive(Serialize)]
struct Location {
    root: String,
    path: PathBuf,
    global: bool,
    managed: bool,
    status: Status,
    revision: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct Overview {
    locations: Vec<Location>,
    selected: Option<String>,
}

struct Installs {
    file: PathBuf,
    global: String,
    records: BTreeMap<String, String>,
    bundled: String,
}

fn directory(root: &str) -> PathBuf {
    Path::new(root).join("taskrail")
}

fn conflict() -> FileError {
    FileError::new("SKILL_CONFLICT", "安装位置或文件已变化，请刷新后重试。")
}

fn revision(root: &str) -> Result<Option<String>> {
    let dir = directory(root);
    let file = dir.join("SKILL.md");
    for path in [&dir, &file] {
        let meta = match fs::symlink_metadata(path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(FileError::io(e)),
        };
        if (path == &dir && !meta.is_dir()) || (path == &file && !meta.is_file()) {
            return Err(conflict());
        }
        // 已登记的目录被替换成链接时，不能跟随它更新其他位置的副本。
        if file_identity(&storage::canonical_path(path, false)?)
            != file_identity(&path.to_string_lossy())
        {
            return Err(conflict());
        }
    }
    Ok(storage::read_optional_bytes(&file)?.map(|bytes| storage::fingerprint(&bytes)))
}

impl Installs {
    fn load(app: &AppHandle) -> Result<Self> {
        let paths = app.path();
        let file = paths
            .app_local_data_dir()
            .map_err(|_| conflict())?
            .join("agent-skills.json");
        let global = paths
            .home_dir()
            .map_err(|_| conflict())?
            .join(".agents")
            .join("skills");
        Self::read(file, global)
    }

    fn read(file: PathBuf, global: PathBuf) -> Result<Self> {
        let records: BTreeMap<String, String> = match storage::load_json(&file)? {
            None => BTreeMap::new(),
            Some(value) => serde_json::from_value(value)
                .map_err(|_| FileError::new("STATE_INVALID", "Skill 安装记录无效。"))?,
        };
        if records.keys().any(|root| !Path::new(root).is_absolute()) {
            return Err(FileError::new("STATE_INVALID", "Skill 安装路径无效。"));
        }
        Ok(Self {
            file,
            global: storage::canonical_path(&global, false)
                .unwrap_or_else(|_| global.to_string_lossy().into_owned()),
            records,
            bundled: storage::fingerprint(SKILL.as_bytes()),
        })
    }

    fn save(&self) -> Result<()> {
        storage::save_json(&self.file, &serde_json::json!(self.records))
    }

    fn locate(&self, root: &str) -> Location {
        let saved = self.records.get(root);
        let observed = revision(root);
        let status = match (&observed, saved) {
            (Err(_), _) => Status::Unavailable,
            (Ok(None), None) => Status::Absent,
            (Ok(None), Some(_)) => Status::Missing,
            (Ok(Some(_)), None) => Status::Unmanaged,
            (Ok(Some(hash)), Some(_)) if hash == &self.bundled => Status::Current,
            (Ok(Some(hash)), Some(last)) if hash == last => Status::Outdated,
            _ => Status::Modified,
        };
        Location {
            root: root.to_owned(),
            global: root == self.global,
            managed: saved.is_some(),
            path: directory(root),
            status,
            revision: observed.ok().flatten(),
        }
    }

    fn overview(&self, selected: Option<String>) -> Overview {
        let locations = std::iter::once(&self.global)
            .chain(self.records.keys().filter(|root| **root != self.global))
            .map(|root| self.locate(root))
            .collect();
        Overview {
            locations,
            selected,
        }
    }

    fn install(&mut self, root: &Path) -> Result<String> {
        fs::create_dir_all(root).map_err(FileError::io)?;
        let root = storage::canonical_path(root, false)?;
        let key = file_identity(&root);
        let existing = self
            .records
            .keys()
            .find(|p| file_identity(p) == key)
            .cloned();
        let root = existing.unwrap_or(root);
        if key == file_identity(&self.global) {
            self.global.clone_from(&root);
        }
        if self.records.contains_key(&root) && self.locate(&root).status != Status::Missing {
            return Ok(root);
        }
        let dir = directory(&root);
        fs::create_dir_all(&dir).map_err(FileError::io)?;
        if revision(&root)?.is_some() {
            return Err(FileError::new(
                "FILE_EXISTS",
                "该位置已有其他 SKILL.md，未覆盖。",
            ));
        }
        let path = dir.join("SKILL.md");
        storage::create(&path, SKILL)?;
        self.records.insert(root.clone(), self.bundled.clone());
        if let Err(error) = self.save() {
            if revision(&root).ok().flatten().as_ref() == Some(&self.bundled) {
                let _ = fs::remove_file(path);
            }
            return Err(error);
        }
        Ok(root)
    }

    fn uninstall(&mut self, root: &str, expected: &str) -> Result<()> {
        if !self.records.contains_key(root) || revision(root)?.as_deref() != Some(expected) {
            return Err(conflict());
        }
        let dir = directory(root);
        fs::remove_file(dir.join("SKILL.md")).map_err(FileError::io)?;
        let _ = fs::remove_dir(dir);
        self.records.remove(root);
        self.save()
    }

    fn update(&mut self, root: &str, expected: &str) -> Result<()> {
        if !self.records.contains_key(root) {
            return Err(conflict());
        }
        let path = directory(root).join("SKILL.md");
        let staged = storage::staged_file(&path, SKILL.as_bytes())?;
        if revision(root)?.as_deref() != Some(expected) {
            return Err(conflict());
        }
        staged.persist(&path).map_err(|e| FileError::io(e.error))?;
        self.records.insert(root.to_owned(), self.bundled.clone());
        self.save()
    }

    fn refresh(&mut self) {
        for (root, last) in self.records.clone() {
            if last != self.bundled && self.locate(&root).status == Status::Outdated {
                if let Err(error) = self.update(&root, &last) {
                    eprintln!("更新 Agent Skill 失败：{}", error.message);
                }
            }
        }
    }

    fn forget(&mut self, root: &str) -> Result<()> {
        if !self.records.contains_key(root)
            || !matches!(
                self.locate(root).status,
                Status::Missing | Status::Unavailable
            )
        {
            return Err(conflict());
        }
        self.records.remove(root);
        self.save()
    }
}

fn locked<T>(app: &AppHandle, run: impl FnOnce(&mut Installs) -> Result<T>) -> Result<T> {
    let _guard = INSTALL_LOCK.lock().map_err(|_| conflict())?;
    run(&mut Installs::load(app)?)
}

pub(crate) fn start(app: AppHandle) {
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(error) = locked(&app, |installs| {
            installs.refresh();
            Ok(())
        }) {
            eprintln!("加载 Agent Skill 安装记录失败：{}", error.message);
        }
    });
}

#[tauri::command]
pub(crate) async fn agent_skill(webview: Webview, request: Request) -> Result<Overview> {
    if webview.label() != "main" {
        return Err(FileError::new("FORBIDDEN", "仅主窗口可管理 Agent Skill。"));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let app = webview.app_handle();
        let picked = if let Request::Browse { title } = &request {
            app.dialog()
                .file()
                .set_parent(&webview.window())
                .set_title(title)
                .blocking_pick_folder()
                .map(|p| p.into_path().map_err(|_| conflict()))
                .transpose()?
        } else {
            None
        };
        locked(app, |installs| {
            let mut selected = None;
            match request {
                Request::List => {}
                Request::Browse { .. } => {
                    if let Some(root) = picked {
                        selected = Some(installs.install(&root)?);
                    }
                }
                Request::Install { root } => {
                    if root != installs.global && !installs.records.contains_key(&root) {
                        return Err(conflict());
                    }
                    selected = Some(installs.install(Path::new(&root))?);
                }
                Request::Update { root, revision } => installs.update(&root, &revision)?,
                Request::Uninstall { root, revision } => installs.uninstall(&root, &revision)?,
                Request::Forget { root } => installs.forget(&root)?,
                Request::Open { root } => {
                    if root != installs.global && !installs.records.contains_key(&root) {
                        return Err(conflict());
                    }
                    let folder = directory(&root);
                    if !folder.is_dir() {
                        return Err(conflict());
                    }
                    app.opener()
                        .open_path(folder.to_string_lossy(), None::<&str>)
                        .map_err(|e| FileError::new("SKILL_OPEN", e.to_string()))?;
                }
            }
            Ok(installs.overview(selected))
        })
    })
    .await
    .map_err(|_| conflict())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn load(base: &Path) -> Installs {
        Installs::read(base.join("state.json"), base.join(".agents/skills")).unwrap()
    }

    #[test]
    fn manages_independent_copies_and_missing_files() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path();
        let mut installs = load(base);
        let initial = installs.overview(None).locations;
        assert_eq!(initial.len(), 1);
        assert!(initial[0].global);
        assert_eq!(initial[0].status, Status::Absent);
        let global = installs.install(&base.join(".agents/skills")).unwrap();
        let custom = installs.install(&base.join("项目/skills")).unwrap();
        assert_eq!(
            installs
                .install(&base.join("项目/skills/../skills"))
                .unwrap(),
            custom
        );
        let mut installs = load(base);
        assert_eq!(installs.overview(None).locations.len(), 2);
        let path = directory(&custom).join("SKILL.md");
        assert_eq!(fs::read_to_string(&path).unwrap(), SKILL);
        let extra = directory(&custom).join("local.md");
        fs::write(&extra, "keep").unwrap();
        let hash = installs.bundled.clone();
        installs.uninstall(&custom, &hash).unwrap();
        assert!(!path.exists());
        assert!(extra.is_file());
        assert_eq!(installs.locate(&global).status, Status::Current);
        let file = directory(&global).join("SKILL.md");
        fs::remove_file(&file).unwrap();
        assert_eq!(installs.locate(&global).status, Status::Missing);
        installs.install(Path::new(&global)).unwrap();
        assert!(file.is_file());
        assert!(installs.forget(&global).is_err());
        fs::remove_file(&file).unwrap();
        installs.forget(&global).unwrap();
        assert!(load(base).records.is_empty());
    }

    #[test]
    fn refresh_skips_modified_and_unavailable_copies() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path();
        let mut installs = load(base);
        let broken = installs.install(&base.join("a")).unwrap();
        let edited = installs.install(&base.join("b")).unwrap();
        let old = installs.install(&base.join("c")).unwrap();
        for hash in installs.records.values_mut() {
            *hash = storage::fingerprint(b"previous");
        }
        installs.save().unwrap();
        let broken_file = directory(&broken).join("SKILL.md");
        fs::remove_file(&broken_file).unwrap();
        fs::create_dir(&broken_file).unwrap();
        let edited_file = directory(&edited).join("SKILL.md");
        fs::write(&edited_file, "local").unwrap();
        fs::write(directory(&old).join("SKILL.md"), "previous").unwrap();
        let mut installs = load(base);
        assert_eq!(installs.locate(&old).status, Status::Outdated);
        installs.refresh();
        assert_eq!(installs.locate(&broken).status, Status::Unavailable);
        assert_eq!(installs.locate(&edited).status, Status::Modified);
        assert_eq!(fs::read_to_string(&edited_file).unwrap(), "local");
        assert_eq!(installs.locate(&old).status, Status::Current);
        assert_eq!(load(base).records[&old], installs.bundled);
        installs
            .update(&edited, &storage::fingerprint(b"local"))
            .unwrap();
        assert_eq!(fs::read_to_string(&edited_file).unwrap(), SKILL);
    }

    #[test]
    fn rejects_unmanaged_files_and_stale_confirmations() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path();
        let root = base.join(".agents/skills");
        let file = root.join("taskrail/SKILL.md");
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, "mine").unwrap();
        let mut installs = load(base);
        assert_eq!(installs.locate(&installs.global).status, Status::Unmanaged);
        assert!(installs.install(&root).is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), "mine");
        fs::remove_file(&file).unwrap();
        let root = installs.install(&root).unwrap();
        let expected = installs.bundled.clone();
        fs::write(&file, "changed").unwrap();
        assert!(installs.update(&root, &expected).is_err());
        assert!(installs.uninstall(&root, &expected).is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), "changed");
        installs
            .uninstall(&root, &storage::fingerprint(b"changed"))
            .unwrap();
        assert!(!directory(&root).exists());
    }
}
