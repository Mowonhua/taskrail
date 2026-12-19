pub(crate) mod accounts;
mod agent_bindings;
mod agents;
mod anchors;
pub(crate) mod archive;
mod assets;
pub(crate) mod backup;
pub(crate) mod client;
mod collab;
pub(crate) mod commands;
mod comment_images;
mod comments;
mod delegation;
mod discussion;
mod members;
mod notifications;
mod reading;
mod repository;
mod rpc;
mod scope;
pub mod server;
#[cfg(test)]
mod tests;
mod visuals;

pub use accounts::{AccountKind, Credential, CredentialInfo, Profile, SignedIn, TopicAccess};
pub use agents::{AgentGrant, AgentRights};
pub use members::{Member, TopicRole};
pub use repository::TopicRepository;
use serde::{Deserialize, Serialize};

pub const LOCAL_ACTOR: &str = "local";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskAnchor {
    pub id: String,
    pub from: usize,
    pub marker: usize,
    pub to: usize,
    pub parent_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TopicSummary {
    #[serde(default, rename = "updateOrder")]
    pub update_order: u64,
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub archived: bool,
    pub revision: u64,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TopicDocument {
    #[serde(flatten)]
    pub summary: TopicSummary,
    pub text: String,
    pub anchors: Vec<TaskAnchor>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GrantedTopic {
    #[serde(flatten)]
    document: TopicDocument,
    role: TopicRole,
    grant_id: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateTopic {
    pub id: String,
    pub name: String,
    pub icon: Option<String>,
    pub text: String,
    pub anchors: Vec<TaskAnchor>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveTopic {
    pub id: String,
    pub expected_revision: u64,
    pub operation_id: String,
    pub text: String,
    pub anchors: Vec<TaskAnchor>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateTopic {
    pub id: String,
    pub expected_revision: u64,
    pub name: String,
    #[serde(
        default,
        deserialize_with = "decode_icon_change",
        skip_serializing_if = "Option::is_none"
    )]
    pub icon: Option<Option<String>>,
    pub archived: bool,
}

fn decode_icon_change<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Serialize)]
pub struct TopicError {
    pub code: &'static str,
    pub message: &'static str,
}

pub type Result<T> = std::result::Result<T, TopicError>;

impl TopicError {
    fn new(code: &'static str, message: &'static str) -> Self {
        Self { code, message }
    }

    fn invalid(message: &'static str) -> Self {
        Self::new("TOPIC_INVALID", message)
    }

    fn storage(error: impl std::fmt::Display) -> Self {
        eprintln!("主题存储错误：{error}");
        Self::new("TOPIC_STORAGE", "无法读写主题数据库。")
    }
}

impl From<rusqlite::Error> for TopicError {
    fn from(error: rusqlite::Error) -> Self {
        use rusqlite::ErrorCode::{DatabaseBusy, DatabaseLocked};
        match error.sqlite_error_code() {
            Some(DatabaseBusy | DatabaseLocked) => {
                Self::new("TOPIC_LOCKED", "主题数据库正忙，请稍后重试。")
            }
            _ => Self::storage(error),
        }
    }
}

impl From<std::io::Error> for TopicError {
    fn from(error: std::io::Error) -> Self {
        Self::storage(error)
    }
}

fn validate_id(id: &str) -> Result<()> {
    let uuid = uuid::Uuid::try_parse(id).map_err(|_| TopicError::invalid("无效的标识。"))?;
    if uuid.get_version_num() != 4
        || uuid.get_variant() != uuid::Variant::RFC4122
        || uuid.to_string() != id
    {
        return Err(TopicError::invalid("请使用小写 UUID v4 标识。"));
    }
    Ok(())
}
