use super::{config_error, ToolError};
use reqwest::{
    header::{HeaderMap, HeaderName, HeaderValue},
    Client,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeMap, time::Duration};
use url::{Host, Url};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Target {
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

impl Target {
    pub(super) fn client(&self) -> Result<Client, ToolError> {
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
    fn target_restricts_transport_and_renders_json_values() {
        for url in [
            "http://example.org",
            "http://localhost.evil",
            "https://user@example.org",
            "file:///tmp/a",
        ] {
            let target: Target = serde_json::from_value(json!({"url":url})).unwrap();
            assert!(target.client().is_err());
        }
        let mut body = json!({"items":[{"text":"内容 {{message}}"}]});
        assert!(render(&mut body, "\"\n"));
        assert_eq!(body["items"][0]["text"], "内容 \"\n");
        for headers in [json!({"Host":"secret"}), json!({"Authorization":"X\nY"})] {
            let target: Target =
                serde_json::from_value(json!({"url":"https://example.org","headers":headers}))
                    .unwrap();
            assert!(target.client().is_err());
        }
    }
}
