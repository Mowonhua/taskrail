use super::{
    assets::UploadChunk,
    backup::LocalStore,
    collab::{Presence, Pull},
    commands::decode,
    AgentRights, CreateTopic, Result, SaveTopic, TopicAccess, TopicError, TopicRepository,
    TopicRole, UpdateTopic,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;

#[derive(Deserialize, Serialize)]
#[serde(
    tag = "action",
    content = "params",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(super) enum Rpc {
    Register {
        invite: String,
        name: String,
        password: String,
        avatar: Option<String>,
    },
    Login {
        name: String,
        password: String,
    },
    Pair {
        code: String,
    },
    Profile {},
    UpdateProfile {
        name: String,
        avatar: Option<String>,
    },
    Invite {},
    PairingCode {},
    Credentials {},
    Revoke {
        id: String,
    },
    Logout {},
    FindUser {
        name: String,
    },
    ListTopics {},
    ReadTopic {
        id: String,
    },
    CollabPull(Pull),
    CollabPresence(Presence),
    CollabLeave {
        topic: String,
        device_id: String,
    },
    PutTopicAsset(UploadChunk),
    ReadTopicAsset {
        topic: String,
        id: String,
    },
    CreateTopic {
        input: CreateTopic,
    },
    SaveTopic {
        input: SaveTopic,
    },
    UpdateTopic {
        input: UpdateTopic,
    },
    DeleteTopic {
        id: String,
        expected_revision: u64,
    },
    Members {
        topic: String,
    },
    Role {
        topic: String,
    },
    SetMember {
        topic: String,
        account: String,
        #[serde(deserialize_with = "Deserialize::deserialize")]
        role: Option<TopicRole>,
    },
    CreateAgent {
        name: String,
        avatar: Option<String>,
    },
    Agents {},
    AgentGrants {
        agent: String,
    },
    SetAgentRights {
        agent: String,
        user: String,
        rights: AgentRights,
    },
    UpdateAgent {
        agent: String,
        name: String,
        avatar: Option<String>,
    },
    RotateAgentSession {
        agent: String,
    },
    RevokeAgentSession {
        agent: String,
    },
}

pub(super) enum Identity<'a> {
    Local,
    Session(&'a str),
}

fn data(value: impl Serialize) -> Result<Value> {
    serde_json::to_value(value).map_err(TopicError::storage)
}

impl Rpc {
    pub(super) fn parse(value: Value) -> Result<Self> {
        let params = value
            .get("params")
            .and_then(Value::as_object)
            .ok_or_else(|| TopicError::invalid("请提供具名参数。"))?;
        if ["input", "rights"]
            .iter()
            .any(|key| params.get(*key).is_some_and(|v| !v.is_object()))
        {
            return Err(TopicError::invalid("请提供具名参数。"));
        }
        decode(value)
    }

    pub(super) fn embedded(self, store: &Arc<LocalStore>, identity: Identity<'_>) -> Result<Value> {
        let changed = matches!(
            self,
            Self::CreateTopic { .. }
                | Self::SaveTopic { .. }
                | Self::UpdateTopic { .. }
                | Self::DeleteTopic { .. }
        );
        let polling = matches!(self, Self::CollabPull(_));
        let run = |repo: &TopicRepository| {
            let access = match identity {
                Identity::Local => repo.local(),
                Identity::Session(token) => repo.session(token),
            };
            self.execute(repo, access)
        };
        // 长轮询只读 WAL 快照，等待期间不能占用恢复屏障。
        if polling {
            return run(&store.repo);
        }
        let result = store.mutate(run)?;
        if changed {
            store.schedule();
        }
        Ok(result)
    }

    pub(super) fn execute(self, repo: &TopicRepository, access: TopicAccess<'_>) -> Result<Value> {
        match self {
            Self::Register {
                invite,
                name,
                password,
                avatar,
            } => data(repo.register(&invite, &name, &password, avatar.as_deref())?),
            Self::Login { name, password } => data(repo.login(&name, &password)?),
            Self::Pair { code } => data(repo.pair(&code)?),
            Self::Profile {} => data(access.profile()?),
            Self::UpdateProfile { name, avatar } => {
                data(access.update_profile(&name, avatar.as_deref())?)
            }
            Self::Invite {} => data(access.invite()?),
            Self::PairingCode {} => data(access.pairing_code()?),
            Self::Credentials {} => data(access.credentials()?),
            Self::Revoke { id } => data(access.revoke(&id)?),
            Self::Logout {} => data(access.logout()?),
            Self::FindUser { name } => data(access.find_user(&name)?),
            Self::ListTopics {} => data(access.list_topics()?),
            Self::ReadTopic { id } => data(access.read_topic(&id)?),
            Self::CollabPull(input) => data(access.collab_pull(input)?),
            Self::CollabPresence(input) => data(access.collab_presence(input)?),
            Self::CollabLeave { topic, device_id } => {
                data(access.collab_leave(&topic, &device_id)?)
            }
            Self::PutTopicAsset(input) => data(access.put_topic_asset(input)?),
            Self::ReadTopicAsset { topic, id } => data(access.read_topic_asset(&topic, &id)?),
            Self::CreateTopic { input } => data(access.create_topic(input)?),
            Self::SaveTopic { input } => data(access.save_topic(input)?),
            Self::UpdateTopic { input } => data(access.update_topic(input)?),
            Self::DeleteTopic {
                id,
                expected_revision,
            } => data(access.delete_topic(&id, expected_revision)?),
            Self::Members { topic } => data(access.members(&topic)?),
            Self::Role { topic } => data(access.role(&topic)?),
            Self::SetMember {
                topic,
                account,
                role,
            } => data(access.set_member(&topic, &account, role)?),
            Self::CreateAgent { name, avatar } => {
                data(access.create_agent(&name, avatar.as_deref())?)
            }
            Self::Agents {} => data(access.agents()?),
            Self::AgentGrants { agent } => data(access.agent_grants(&agent)?),
            Self::SetAgentRights {
                agent,
                user,
                rights,
            } => data(access.set_agent_rights(&agent, &user, rights)?),
            Self::UpdateAgent {
                agent,
                name,
                avatar,
            } => data(access.update_agent(&agent, &name, avatar.as_deref())?),
            Self::RotateAgentSession { agent } => data(access.rotate_agent_session(&agent)?),
            Self::RevokeAgentSession { agent } => data(access.revoke_agent_session(&agent)?),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Mutex;

    #[test]
    fn requires_named_parameters_and_explicit_null_to_revoke() {
        for value in [
            json!({"action":"profile","params":[]}),
            json!({"action":"profile","params":{"actor":"local"}}),
            json!({"action":"profile","params":{},"token":"local"}),
            json!({"action":"set_member","params":{"topic":"t","account":"a"}}),
            json!({"action":"restore_topic_backup","params":{"id":"x"}}),
            json!({"action":"create_topic","params":{"input":{"id":"x","name":"a","text":"","anchors":[],"owner":"local"}}}),
            json!({"action":"delete_topic","params":{"id":"t","expected_revision":1}}),
        ] {
            assert!(Rpc::parse(value.clone()).is_err(), "{value}");
        }
        let revoke =
            json!({"action":"set_member","params":{"topic":"t","account":"a","role":null}});
        assert_eq!(data(Rpc::parse(revoke.clone()).unwrap()).unwrap(), revoke);
        let update = json!({"action":"update_topic","params":{"input":{"id":"t","name":"a","expectedRevision":1,"archived":false}}});
        assert_eq!(data(Rpc::parse(update.clone()).unwrap()).unwrap(), update);
    }

    #[test]
    fn only_the_embedded_caller_has_an_implicit_identity() {
        let dir = tempfile::tempdir().unwrap();
        let store =
            crate::topics::backup::open(dir.path().into(), Arc::new(Mutex::new(()))).unwrap();
        let profile = || Rpc::parse(json!({"action":"profile","params":{}})).unwrap();
        assert_eq!(
            profile().embedded(&store, Identity::Local).unwrap()["id"],
            "local"
        );
        for token in ["", "local"] {
            assert_eq!(
                profile()
                    .embedded(&store, Identity::Session(token))
                    .unwrap_err()
                    .code,
                "UNAUTHORIZED"
            );
        }
    }
}
