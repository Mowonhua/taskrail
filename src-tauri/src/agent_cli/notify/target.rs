use super::{config_error, ToolError};
use reqwest::{
    header::{HeaderMap, HeaderName, HeaderValue},
    Client,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeMap, env, path::Path, process::Stdio, time::Duration};
use tokio::{io::AsyncWriteExt, process::Command, time::timeout};
use url::{Host, Url};

#[derive(Serialize, Deserialize)]
#[serde(untagged)]
pub(super) enum Target {
    Http(Webhook),
    Command(Adapter),
}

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
    args: Vec<String>,
}

pub(super) enum Delivery<'a> {
    Http(&'a Webhook, Client),
    Command(&'a Adapter),
}

impl Target {
    pub(super) fn prepare(&mut self) -> Result<(), ToolError> {
        match self {
            Self::Http(hook) => hook.client().map(|_| ()),
            Self::Command(adapter) => adapter.resolve(),
        }
    }

    pub(super) fn delivery(&self) -> Result<Delivery<'_>, ToolError> {
        match self {
            Self::Http(hook) => Ok(Delivery::Http(hook, hook.client()?)),
            Self::Command(adapter) => Ok(Delivery::Command(adapter)),
        }
    }
}

impl Adapter {
    fn resolve(&mut self) -> Result<(), ToolError> {
        let invalid =
            || config_error("请指定可执行文件的绝对路径或 PATH 中的程序名，并检查固定参数。");
        let path = Path::new(&self.command);
        if self.command.trim().is_empty() || self.args.iter().any(|arg| arg.contains('\0')) {
            return Err(invalid());
        }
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
            if path.components().count() != 1 || path.file_name().is_none() {
                return Err(invalid());
            }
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

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Webhook {
    url: String,
    #[serde(default)]
    headers: BTreeMap<String, String>,
    #[serde(default = "default_body")]
    body: Value,
}

fn default_body() -> Value {
    json!({"text":"{{message}}"})
}

fn invalid() -> ToolError {
    config_error(
        "请检查通知地址、请求头和含 {{message}} 的 JSON 消息模板。仅允许 HTTPS 或本机回环 HTTP。",
    )
}

fn render(value: &mut Value, message: &str) -> bool {
    let mut found = false;
    match value {
        Value::String(s) if s.contains("{{message}}") => {
            *s = s.replace("{{message}}", message);
            found = true;
        }
        Value::Object(fields) => {
            for item in fields.values_mut() {
                found |= render(item, message);
            }
        }
        Value::Array(items) => {
            for item in items {
                found |= render(item, message);
            }
        }
        _ => {}
    }
    found
}

impl Webhook {
    fn client(&self) -> Result<Client, ToolError> {
        let url = Url::parse(&self.url).map_err(|_| invalid())?;
        let local = match url.host() {
            Some(Host::Ipv4(ip)) => ip.is_loopback(),
            Some(Host::Ipv6(ip)) => ip.is_loopback(),
            Some(Host::Domain("localhost")) => true,
            _ => false,
        };
        if !(url.scheme() == "https" || url.scheme() == "http" && local)
            || url.host().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
            || !self.body.is_object()
            || !render(&mut self.body.clone(), "")
        {
            return Err(invalid());
        }
        let mut headers = HeaderMap::new();
        for (key, value) in &self.headers {
            let name = HeaderName::from_bytes(key.as_bytes()).map_err(|_| invalid())?;
            if matches!(
                name.as_str(),
                "host"
                    | "content-length"
                    | "transfer-encoding"
                    | "connection"
                    | "upgrade"
                    | "idempotency-key"
                    | "proxy-authorization"
            ) || headers.contains_key(&name)
            {
                return Err(invalid());
            }
            let mut value = HeaderValue::from_str(value).map_err(|_| invalid())?;
            value.set_sensitive(true);
            headers.insert(name, value);
        }
        let _ = rustls::crypto::ring::default_provider().install_default();
        let mut builder = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .default_headers(headers)
            .timeout(Duration::from_secs(12));
        if url.host_str() == Some("localhost") {
            builder = builder.resolve_to_addrs(
                "localhost",
                &[
                    ([127, 0, 0, 1], 0).into(),
                    (std::net::Ipv6Addr::LOCALHOST, 0).into(),
                ],
            );
        }
        builder.build().map_err(|_| invalid())
    }

    pub(super) async fn post(
        &self,
        http: &Client,
        key: &str,
        message: &str,
    ) -> Result<(), ToolError> {
        let mut body = self.body.clone();
        render(&mut body, message);
        let response = http
            .post(&self.url)
            .header("Idempotency-Key", key)
            .json(&body)
            .send()
            .await
            .map_err(|_| ToolError::new("NOTIFY_FAILED", "通知请求未成功，请检查宿主连接。"))?;
        match response.status().as_u16() {
            200..=299 => Ok(()),
            401 | 403 => Err(ToolError::new("NOTIFY_AUTH", "通知目标需要授权。")),
            _ => Err(ToolError::new(
                "NOTIFY_FAILED",
                "宿主未接受通知，请检查通知配置。",
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_requires_explicit_type_and_fixed_arguments() {
        for invalid in [
            json!({"command":"node"}),
            json!({"type":"shell","command":"node"}),
            json!({"type":"command","command":"node","url":"https://example.org"}),
            json!({"type":"command","command":"node","args":"run"}),
        ] {
            assert!(serde_json::from_value::<Target>(invalid).is_err());
        }
        for invalid in ["", "../adapter", "node --version"] {
            let mut target: Target =
                serde_json::from_value(json!({"type":"command","command":invalid})).unwrap();
            assert!(target.prepare().is_err());
        }
    }

    #[test]
    fn target_restricts_transport_and_renders_json_values() {
        for url in [
            "http://example.org",
            "http://localhost.evil",
            "https://user@example.org",
            "file:///tmp/a",
        ] {
            let target: Target = serde_json::from_value(json!({"url":url})).unwrap();
            assert!(target.delivery().is_err());
        }
        let mut body = json!({"items":[{"text":"内容 {{message}}"}]});
        assert!(render(&mut body, "\"\n"));
        assert_eq!(body["items"][0]["text"], "内容 \"\n");
        for headers in [json!({"Host":"secret"}), json!({"Authorization":"X\nY"})] {
            let target: Target =
                serde_json::from_value(json!({"url":"https://example.org","headers":headers}))
                    .unwrap();
            assert!(target.delivery().is_err());
        }
    }
}
