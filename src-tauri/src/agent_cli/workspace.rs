use super::client::config_error;
use crate::agent_tools::ToolError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
};
use url::Url;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Binding {
    pub(super) origin: String,
    pub(super) certificate: Option<String>,
    pub(super) agent: String,
    pub(super) token: String,
}

pub(super) struct WorkspaceConnection {
    file: PathBuf,
    origin: String,
}

impl WorkspaceConnection {
    pub(super) fn new(workspace: Option<&Path>, url: &Url) -> Result<Self, ToolError> {
        let workspace = workspace
            .ok_or_else(|| config_error("请指定 --workspace 或 TASKRAIL_AGENT_WORKSPACE。"))?;
        let workspace = fs::canonicalize(workspace)
            .ok()
            .filter(|path| path.is_dir())
            .ok_or_else(|| config_error("Agent 工作区须为现有目录。"))?;
        let store = connection_store()?;
        let origin = url.origin().ascii_serialization();
        let mut scope = Sha256::new();
        scope.update(workspace.as_os_str().as_encoded_bytes());
        scope.update([0]);
        scope.update(origin.as_bytes());
        let file = store.join(format!("{:x}.json", scope.finalize()));
        Ok(Self { file, origin })
    }

    pub(super) fn load(&self) -> Result<Binding, ToolError> {
        let invalid = || config_error("工作区的 Agent 连接配置无效。");
        let metadata = fs::symlink_metadata(&self.file).map_err(|error| {
            if error.kind() == io::ErrorKind::NotFound {
                config_error("该工作区尚未绑定此服务，请先使用 connect。")
            } else {
                invalid()
            }
        })?;
        if !private_file(&metadata) {
            return Err(invalid());
        }
        let file = fs::File::open(&self.file).map_err(|_| invalid())?;
        let binding: Binding =
            serde_json::from_reader(file.take(64 * 1024)).map_err(|_| invalid())?;
        if binding.origin != self.origin || binding.agent.is_empty() {
            return Err(invalid());
        }
        Ok(binding)
    }

    pub(super) fn save(&self, binding: Binding) -> Result<(), ToolError> {
        let failed = || config_error("无法保存工作区的 Agent 连接配置。");
        let parent = self.file.parent().expect("连接配置文件位于配置目录");
        fs::create_dir_all(parent).map_err(|_| failed())?;
        let mut file = private_temp_file(parent).map_err(|_| failed())?;
        serde_json::to_writer(&mut file, &binding).map_err(|_| failed())?;
        file.flush()
            .and_then(|_| file.as_file().sync_all())
            .map_err(|_| failed())?;
        file.persist(&self.file).map_err(|_| failed())?;
        Ok(())
    }

    pub(super) fn remove(&self) -> Result<(), ToolError> {
        match fs::remove_file(&self.file) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err(config_error("无法清除工作区的 Agent 连接配置。")),
        }
    }
}

pub(super) fn connection_store() -> Result<PathBuf, ToolError> {
    let store = env::var_os("TASKRAIL_AGENT_CONFIG_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            dirs::data_local_dir()
                .map(|path| path.join("app.taskrail.desktop").join("agent-connections"))
        })
        .filter(|path| path.is_absolute())
        .ok_or_else(|| config_error("无法确定 Agent 连接配置目录。"))?;
    resolve_store(&store)
}

pub(super) fn resolve_store(path: &Path) -> Result<PathBuf, ToolError> {
    let invalid = || config_error("Agent 连接配置目录须位于 Git 工作树以外。");
    if path.components().any(|part| part == Component::ParentDir) {
        return Err(invalid());
    }
    for ancestor in path.ancestors() {
        let actual = match fs::canonicalize(ancestor) {
            Ok(actual) => actual,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(_) => return Err(invalid()),
        };
        let store = actual.join(path.strip_prefix(ancestor).map_err(|_| invalid())?);
        if store
            .ancestors()
            .any(|ancestor| ancestor.join(".git").symlink_metadata().is_ok())
        {
            return Err(invalid());
        }
        return Ok(store);
    }
    Err(invalid())
}

pub(super) fn private_file(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    let private = {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 == 0
    };
    #[cfg(unix)]
    let private = {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o077 == 0
    };
    metadata.is_file() && private
}

#[cfg(not(windows))]
pub(super) fn private_temp_file(directory: &Path) -> io::Result<tempfile::NamedTempFile> {
    tempfile::NamedTempFile::new_in(directory)
}

#[cfg(windows)]
pub(super) fn private_temp_file(directory: &Path) -> io::Result<tempfile::NamedTempFile> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_GENERIC_READ, FILE_GENERIC_WRITE, WRITE_DAC,
    };

    let file = tempfile::Builder::new().make_in(directory, |path| {
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .access_mode(FILE_GENERIC_READ | FILE_GENERIC_WRITE | WRITE_DAC)
            .open(path)
    })?;
    restrict_connection_acl(file.as_file())?;
    Ok(file)
}
#[cfg(windows)]
fn restrict_connection_acl(file: &fs::File) -> io::Result<()> {
    use std::{
        os::windows::io::AsRawHandle,
        ptr::{null, null_mut},
    };
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::{
            Authorization::{
                ConvertStringSecurityDescriptorToSecurityDescriptorW, SetSecurityInfo,
                SDDL_REVISION_1, SE_FILE_OBJECT,
            },
            GetSecurityDescriptorDacl, DACL_SECURITY_INFORMATION,
            PROTECTED_DACL_SECURITY_INFORMATION,
        },
    };

    // 在写入任何凭证前收紧这个临时文件的 ACL。原子替换将连同 ACL 一起移入目标路径。
    unsafe {
        let mut descriptor = null_mut();
        // OW 是文件所有者，SY 是本机系统账户。P 禁止从父目录继承其他访问权限。
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            windows_sys::core::w!("D:P(A;;FA;;;OW)(A;;FA;;;SY)"),
            SDDL_REVISION_1,
            &mut descriptor,
            null_mut(),
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let mut present = 0;
        let mut defaulted = 0;
        let mut acl = null_mut();
        let result =
            if GetSecurityDescriptorDacl(descriptor, &mut present, &mut acl, &mut defaulted) == 0 {
                Err(io::Error::last_os_error())
            } else {
                let status = SetSecurityInfo(
                    file.as_raw_handle(),
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                    null_mut(),
                    null_mut(),
                    acl,
                    null(),
                );
                if status == 0 {
                    Ok(())
                } else {
                    Err(io::Error::from_raw_os_error(status as i32))
                }
            };
        LocalFree(descriptor);
        result
    }
}
