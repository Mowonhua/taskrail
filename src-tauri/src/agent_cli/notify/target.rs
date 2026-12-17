use super::{config_error, ToolError};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{env, path::Path, process::Stdio, time::Duration};
use tokio::{io::AsyncWriteExt, process::Command, time::timeout};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Transport {
    Command,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Adapter {
    r#type: Transport,
    command: String,
    #[serde(default)]
    pub(super) args: Vec<String>,
}

pub(super) fn valid_arguments(command: &str, args: &[String]) -> bool {
    let path = Path::new(command);
    !command.trim().is_empty()
        && !command.contains('\0')
        && path.file_name().is_some()
        && (path.is_absolute() || path.components().count() == 1)
        && !args.iter().any(|arg| arg.contains('\0'))
}

impl Adapter {
    pub(super) fn resolve(&mut self) -> Result<(), ToolError> {
        let invalid =
            || config_error("请指定可执行文件的绝对路径或 PATH 中的程序名，并检查固定参数。");
        if !valid_arguments(&self.command, &self.args) {
            return Err(invalid());
        }
        let path = Path::new(&self.command);
        #[cfg(windows)]
        let path = {
            let mut exe = path.to_owned();
            if exe.extension().is_none() {
                exe.set_extension("exe");
            }
            if !exe
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
            {
                return Err(invalid());
            }
            exe
        };
        let file = if path.is_absolute() {
            path.to_path_buf()
        } else {
            env::split_paths(&env::var_os("PATH").ok_or_else(invalid)?)
                .filter(|dir| dir.is_absolute())
                .map(|dir| dir.join(&path))
                .find(|file| file.is_file())
                .ok_or_else(invalid)?
        };
        if !file.is_file() {
            return Err(invalid());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if file.metadata().map_err(|_| invalid())?.permissions().mode() & 0o111 == 0 {
                return Err(invalid());
            }
        }
        self.command = file.into_os_string().into_string().map_err(|_| invalid())?;
        Ok(())
    }

    pub(super) async fn send(&self, payload: Value) -> Result<(), ToolError> {
        let mut command = Command::new(&self.command);
        command
            .args(&self.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        for (name, _) in env::vars_os() {
            let key = name.to_string_lossy().to_ascii_uppercase();
            if key.starts_with("TASKRAIL_") {
                command.env_remove(name);
            }
        }
        #[cfg(windows)]
        command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
        let run = async {
            let mut child = command.spawn()?;
            let mut input = child.stdin.take().expect("已配置标准输入管道");
            input.write_all(payload.to_string().as_bytes()).await?;
            drop(input);
            child.wait().await
        };
        match timeout(Duration::from_secs(30), run).await {
            Ok(Ok(status)) if status.success() => Ok(()),
            _ => Err(ToolError::new(
                "NOTIFY_FAILED",
                "本地通知命令未成功接收消息。",
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn command_requires_explicit_type_and_fixed_arguments() {
        for invalid in [
            json!({"url":"https://example.org"}),
            json!({"command":"node"}),
            json!({"type":"shell","command":"node"}),
            json!({"type":"command","command":"node","url":"https://example.org"}),
            json!({"type":"command","command":"node","args":"run"}),
        ] {
            assert!(serde_json::from_value::<Adapter>(invalid).is_err());
        }
        for invalid in ["", "../adapter", "node --version"] {
            let mut target: Adapter =
                serde_json::from_value(json!({"type":"command","command":invalid})).unwrap();
            assert!(target.resolve().is_err());
        }
    }
}
