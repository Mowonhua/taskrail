use std::{
    env, io,
    path::{Path, PathBuf},
};
use windows_sys::Win32::{
    System::Environment::ExpandEnvironmentStringsW,
    UI::WindowsAndMessaging::{
        SendMessageTimeoutW, HWND_BROADCAST, SMTO_ABORTIFHUNG, WM_SETTINGCHANGE,
    },
};
use winreg::{
    enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, REG_EXPAND_SZ, REG_SZ},
    types::{FromRegValue, ToRegValue},
    RegKey,
};

const KEY: &str = r"Software\Taskrail\CommandLine";
const MANAGED: &str = "ManagedBin";

fn optional<T>(value: io::Result<T>) -> io::Result<Option<T>> {
    match value {
        Ok(value) => Ok(Some(value)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn expand(value: &str) -> String {
    if !value.contains('%') {
        return value.to_owned();
    }
    let input: Vec<_> = value.encode_utf16().chain([0]).collect();
    let mut output = vec![0; 32768];
    let size = unsafe {
        ExpandEnvironmentStringsW(input.as_ptr(), output.as_mut_ptr(), output.len() as u32)
    } as usize;
    if size == 0 || size > output.len() {
        return value.to_owned();
    }
    String::from_utf16_lossy(&output[..size - 1])
}

fn normalized(value: &str) -> String {
    expand(value.trim().trim_matches('"'))
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase()
}

pub(super) fn same(left: &Path, right: &Path) -> bool {
    normalized(&left.to_string_lossy()) == normalized(&right.to_string_lossy())
}

fn matches_entry(entry: &str, bin: &str) -> bool {
    normalized(entry) == normalized(bin)
}

// PATH 可能含环境变量、引号及空项。只移除本次安装登记的目录，保留其他项原文及顺序。
fn without(path: &str, bin: &str) -> String {
    path.split(';')
        .filter(|part| !matches_entry(part, bin))
        .collect::<Vec<_>>()
        .join(";")
}

fn find(path: &str) -> Option<PathBuf> {
    env::split_paths(&expand(path))
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join("taskrail-agent.exe"))
        .find(|file| file.is_file())
}

fn read(key: &RegKey) -> io::Result<(String, bool)> {
    let Some(value) = optional(key.get_raw_value("Path"))? else {
        return Ok((String::new(), true));
    };
    if !matches!(value.vtype, REG_SZ | REG_EXPAND_SZ) || value.bytes.len() % 2 != 0 {
        return Err(io::Error::other("无法识别 PATH 格式"));
    }
    let text = String::from_reg_value(&value)?;
    if text.contains(['\0', '\u{fffd}']) {
        return Err(io::Error::other("PATH 含无效字符"));
    }
    Ok((text, value.vtype == REG_EXPAND_SZ))
}

pub(super) struct Environment {
    user: RegKey,
    machine_path: String,
}

pub(super) struct Search {
    pub registered: bool,
    pub resolved: Option<PathBuf>,
    pub shadowed_by_machine: bool,
    pub restart_required: bool,
}

impl Environment {
    pub fn notification(&self, root: &Path, install: bool) -> io::Result<bool> {
        use winreg::enums::{KEY_QUERY_VALUE, KEY_SET_VALUE};
        const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
        const NAME: &str = "TaskrailAgentNotify";
        let Some(key) = optional(
            self.user
                .open_subkey_with_flags(RUN, KEY_QUERY_VALUE | KEY_SET_VALUE),
        )?
        else {
            return Ok(false);
        };
        let Some(value): Option<String> = optional(key.get_value(NAME))? else {
            return Ok(false);
        };
        let command = |dir: &Path| format!("\"{}\" notify start", dir.join(super::AGENT).display());
        let next = command(&root.join("bin"));
        if !value.eq_ignore_ascii_case(&next) && !value.eq_ignore_ascii_case(&command(root)) {
            return Ok(false);
        }
        if install {
            key.set_value(NAME, &next)?
        } else {
            key.delete_value(NAME)?
        }
        Ok(true)
    }

    pub fn current() -> io::Result<Self> {
        let machine = RegKey::predef(HKEY_LOCAL_MACHINE)
            .open_subkey(r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment")?;
        Ok(Self {
            user: RegKey::predef(HKEY_CURRENT_USER),
            machine_path: read(&machine)?.0,
        })
    }

    pub fn search(&self, bin: &Path) -> io::Result<Search> {
        let path = match optional(self.user.open_subkey("Environment"))? {
            Some(key) => read(&key)?.0,
            None => String::new(),
        };
        let registered = path
            .split(';')
            .any(|entry| matches_entry(entry, &bin.to_string_lossy()));
        let machine = find(&self.machine_path);
        let shadowed_by_machine = machine
            .as_ref()
            .is_some_and(|file| !same(file, &bin.join("taskrail-agent.exe")));
        let resolved = machine.or_else(|| find(&path));
        let process = find(&env::var("PATH").unwrap_or_default());
        let restart_required = match (&process, &resolved) {
            (Some(left), Some(right)) => !same(left, right),
            (None, None) => false,
            _ => true,
        };
        Ok(Search {
            registered,
            resolved,
            shadowed_by_machine,
            restart_required,
        })
    }

    pub fn change(&self, bin: &Path, install: bool) -> io::Result<bool> {
        let bin = bin
            .to_str()
            .filter(|s| !s.contains(';'))
            .ok_or_else(|| io::Error::other("安装路径不适合写入 PATH"))?;
        let (metadata, _) = self.user.create_subkey(KEY)?;
        let previous: Option<String> = optional(metadata.get_value(MANAGED))?;
        let owned = previous
            .as_deref()
            .is_some_and(|old| matches_entry(old, bin));
        if !install && !owned {
            return Ok(false);
        }
        let (env_key, _) = self.user.create_subkey("Environment")?;
        let (before, expandable) = read(&env_key)?;
        let mut after = before.clone();
        if let Some(old) = previous.as_deref() {
            if !owned || !install {
                after = without(&after, old);
            }
        }
        let mut manage = false;
        if install {
            let exists = after.split(';').any(|entry| matches_entry(entry, bin));
            manage = owned || !exists;
            if !exists
                || find(&after)
                    .is_some_and(|file| !same(&file, &Path::new(bin).join("taskrail-agent.exe")))
            {
                let rest = without(&after, bin);
                after = if rest.is_empty() {
                    bin.into()
                } else {
                    format!("{bin};{rest}")
                };
            }
        }
        if after != before {
            if after.encode_utf16().count() >= 32767 {
                return Err(io::Error::other("用户 PATH 过长"));
            }
            if after.is_empty() {
                optional(env_key.delete_value("Path"))?;
            } else {
                let mut value = after.to_reg_value();
                if expandable {
                    value.vtype = REG_EXPAND_SZ;
                }
                env_key.set_raw_value("Path", &value)?;
            }
        }
        if manage {
            metadata.set_value(MANAGED, &bin)?;
        } else {
            optional(metadata.delete_value(MANAGED))?;
            drop(metadata);
            let _ = self.user.delete_subkey(KEY);
        }
        Ok(after != before)
    }
}

pub(super) fn broadcast() {
    let name: Vec<_> = "Environment\0".encode_utf16().collect();
    unsafe {
        SendMessageTimeoutW(
            HWND_BROADCAST,
            WM_SETTINGCHANGE,
            0,
            name.as_ptr() as isize,
            SMTO_ABORTIFHUNG,
            2000,
            std::ptr::null_mut(),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use uuid::Uuid;

    fn isolated(test: impl FnOnce(&Environment)) {
        let name = format!(r"Software\TaskrailTest-{}", Uuid::new_v4());
        let hive = RegKey::predef(HKEY_CURRENT_USER);
        let (user, _) = hive.create_subkey(&name).unwrap();
        let env = Environment {
            user,
            machine_path: String::new(),
        };
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| test(&env)));
        drop(env);
        hive.delete_subkey_all(name).unwrap();
        if let Err(payload) = result {
            std::panic::resume_unwind(payload)
        }
    }

    #[test]
    fn manages_only_its_own_entry_and_preserves_expandable_path() {
        isolated(|env| {
            let (key, _) = env.user.create_subkey("Environment").unwrap();
            let before = r#"%LOCALAPPDATA%\Tools;;"D:\My Apps";"#;
            let mut raw = before.to_reg_value();
            raw.vtype = REG_EXPAND_SZ;
            key.set_raw_value("Path", &raw).unwrap();
            let first = Path::new(r"C:\Taskrail\bin");
            let next = Path::new(r"D:\Taskrail\bin");
            assert!(env.change(first, true).unwrap());
            assert!(!env.change(first, true).unwrap());
            assert!(env.change(next, true).unwrap());
            assert!(!env.change(first, false).unwrap());
            assert_eq!(
                read(&key).unwrap(),
                (format!("{};{before}", next.display()), true)
            );
            assert!(env.change(next, false).unwrap());
            assert_eq!(read(&key).unwrap(), (before.to_owned(), true));
            let custom = r#"C:\Other;"d:\TASKRAIL\BIN\""#;
            key.set_value("Path", &custom).unwrap();
            assert!(!env.change(next, true).unwrap());
            assert!(!env.change(next, false).unwrap());
            assert_eq!(read(&key).unwrap(), (custom.to_owned(), false));
        });
    }

    #[test]
    fn resolves_path_without_running_untrusted_tools() {
        isolated(|env| {
            let temp = tempfile::tempdir().unwrap();
            let bin = temp.path().join("bin");
            fs::create_dir(&bin).unwrap();
            for dir in [temp.path(), &bin] {
                fs::write(dir.join(super::super::AGENT), "invalid").unwrap();
            }
            let (key, _) = env.user.create_subkey("Environment").unwrap();
            key.set_value("Path", &temp.path().to_str().unwrap())
                .unwrap();
            assert_eq!(
                env.search(&bin).unwrap().resolved.unwrap(),
                temp.path().join(super::super::AGENT)
            );
            assert!(env.change(&bin, true).unwrap());
            assert_eq!(
                env.search(&bin).unwrap().resolved.unwrap(),
                bin.join(super::super::AGENT)
            );
            let machine = Environment {
                user: env.user.open_subkey("").unwrap(),
                machine_path: temp.path().display().to_string(),
            };
            assert!(machine.search(&bin).unwrap().shadowed_by_machine);
        });
    }

    #[test]
    fn login_changes_only_for_the_installed_agent() {
        isolated(|env| {
            let (run, _) = env
                .user
                .create_subkey(r"Software\Microsoft\Windows\CurrentVersion\Run")
                .unwrap();
            let root = Path::new(r"C:\Taskrail");
            let name = "TaskrailAgentNotify";
            run.set_value(name, &r#""C:\Other\taskrail-agent.exe" notify start"#)
                .unwrap();
            assert!(!env.notification(root, false).unwrap());
            run.set_value(name, &r#""C:\Taskrail\taskrail-agent.exe" notify start"#)
                .unwrap();
            assert!(env.notification(root, true).unwrap());
            assert_eq!(
                run.get_value::<String, _>(name).unwrap(),
                r#""C:\Taskrail\bin\taskrail-agent.exe" notify start"#
            );
            assert!(env.notification(root, false).unwrap());
            assert!(optional(run.get_raw_value(name)).unwrap().is_none());
        });
    }
}
