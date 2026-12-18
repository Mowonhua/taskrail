use super::{decode, invalid, Remote, Result, ServiceConnection, EMBEDDED_URL, LOCAL_ACTOR};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Directory {
    current: String,
    entries: Vec<Entry>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    id: String,
    label: String,
    url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    certificate: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    account: Option<String>,
}

impl Entry {
    fn matches(&self, remote: &Remote) -> bool {
        self.url == remote.url && self.certificate == remote.certificate
    }

    fn validate(&self, connections: &[ServiceConnection]) -> Result<&str> {
        if self.label.trim().is_empty() || self.label.chars().any(char::is_control) {
            return Err(invalid());
        }
        let local = self.id == LOCAL_ACTOR;
        if local != (self.url == EMBEDDED_URL) {
            return Err(invalid());
        }
        if !local {
            let valid_id = match self.id.strip_prefix("legacy:") {
                Some(key) => !key.trim().is_empty() && !key.chars().any(char::is_control),
                None => uuid::Uuid::parse_str(&self.id)
                    .is_ok_and(|uuid| !uuid.is_nil() && uuid.to_string() == self.id),
            };
            if !valid_id {
                return Err(invalid());
            }
        }
        let endpoint = Remote {
            url: self.url.clone(),
            certificate: self.certificate.clone(),
            token: None,
        };
        endpoint.validate_endpoint()?;
        if let Some(pin) = &endpoint.certificate {
            if endpoint.uses_fingerprint() {
                return Err(invalid());
            }
            let _ = rustls::crypto::ring::default_provider().install_default();
            super::super::pinned_tls(pin)?;
        }
        let Some(id) = self.account.as_deref() else {
            return Ok(if local { LOCAL_ACTOR } else { "" });
        };
        if (local && id == LOCAL_ACTOR)
            || connections
                .iter()
                .any(|c| c.id == id && self.matches(&c.remote))
        {
            return Ok(id);
        }
        Err(invalid())
    }
}

impl Directory {
    pub(super) fn parse(value: Value) -> Result<Self> {
        let entries = value["entries"].as_array().ok_or_else(invalid)?;
        if entries.iter().any(|entry| {
            !entry.is_object()
                || entry.get("account").is_some_and(Value::is_null)
                || entry.get("certificate").is_some_and(Value::is_null)
        }) {
            return Err(invalid());
        }
        decode(value)
    }

    pub(super) fn validate(&self, connections: &[ServiceConnection]) -> Result<&str> {
        let mut ids = HashSet::new();
        let mut endpoints = HashSet::new();
        let mut selected = None;
        for entry in &self.entries {
            if !ids.insert(entry.id.as_str()) || !endpoints.insert((&entry.url, &entry.certificate))
            {
                return Err(invalid());
            }
            let account = entry.validate(connections)?;
            if entry.id == self.current {
                selected = Some(account);
            }
        }
        if !ids.contains(LOCAL_ACTOR)
            || connections
                .iter()
                .any(|c| !endpoints.contains(&(&c.remote.url, &c.remote.certificate)))
        {
            return Err(invalid());
        }
        selected.ok_or_else(invalid)
    }

    pub(super) fn select(&mut self, id: &str, connections: &[ServiceConnection]) -> Result<()> {
        let target = if id == LOCAL_ACTOR {
            self.entries
                .iter_mut()
                .find(|entry| entry.id == LOCAL_ACTOR)
        } else {
            let connection = connections
                .iter()
                .find(|c| c.id == id)
                .ok_or_else(invalid)?;
            self.entries
                .iter_mut()
                .find(|entry| entry.matches(&connection.remote))
        }
        .ok_or_else(invalid)?;
        self.current.clone_from(&target.id);
        target.account = Some(id.to_owned());
        Ok(())
    }

    // 旧客户端只传连接列表，保留已保存的服务和未登录条目。
    pub(super) fn reconcile(
        &mut self,
        connections: &[ServiceConnection],
        fallback: bool,
    ) -> Result<()> {
        for entry in &mut self.entries {
            if entry
                .account
                .as_deref()
                .is_some_and(|id| id != LOCAL_ACTOR && !connections.iter().any(|c| c.id == id))
            {
                entry.account = None;
            }
        }
        for connection in connections {
            let remote = &connection.remote;
            if !self.entries.iter().any(|entry| entry.matches(remote)) {
                let key = serde_json::to_string(&(&remote.url, &remote.certificate))
                    .map_err(|_| invalid())?;
                self.entries.push(Entry {
                    id: format!("legacy:{key}"),
                    label: connection.label.clone(),
                    url: remote.url.clone(),
                    certificate: remote.certificate.clone(),
                    account: Some(connection.id.clone()),
                });
            }
        }
        if fallback {
            self.select(LOCAL_ACTOR, connections)?;
        }
        Ok(())
    }
}
