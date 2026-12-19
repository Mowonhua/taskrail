use super::{
    accounts::{Device, Registration},
    assets::UploadChunk,
    backup::LocalStore,
    collab::{Presence, Pull},
    commands::decode,
    AgentRights, CreateTopic, Result, SaveTopic, TopicAccess, TopicError, TopicRepository,
    TopicRole, UpdateTopic,
};
use super::{
    comments::{Edit, MentionSpan, Post},
    delegation::{Change, Delegate, Work},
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
    ServiceInfo {},
    OpaqueRegistrationStart {
        request: String,
    },
    OpaqueRegister {
        credential_id: String,
        upload: String,
        invite: String,
        name: String,
        avatar: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        device: Option<Device>,
    },
    OpaqueLoginStart {
        name: String,
        request: String,
    },
    OpaqueLoginFinish {
        challenge_id: String,
        finalization: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        device: Option<Device>,
    },
    OpaqueMigrate {
        challenge_id: String,
        finalization: String,
        credential_id: String,
        upload: String,
        device: Option<Device>,
    },
    OpaqueRecover {
        name: String,
        recovery_code: String,
        credential_id: String,
        upload: String,
    },
    OpaqueChangePassword {
        challenge_id: String,
        finalization: String,
        credential_id: String,
        upload: String,
    },
    OpaqueResetPassword {
        credential_id: String,
        upload: String,
    },
    OpaqueSetLocalPassword {
        credential_id: String,
        upload: String,
    },
    SetRegistrationPolicy {
        registration: Registration,
    },
    AccountInfo {},
    Users {},
    SetUserDisabled {
        account: String,
        disabled: bool,
    },
    RevokeUserSessions {
        account: String,
    },
    AccountClosure {},
    CloseAccount {
        version: String,
        choices: super::accounts::closure::Choices,
    },
    RenewRecoveryCode {},
    PairAgent {
        binding_id: String,
        code: String,
    },
    RefreshAgentBinding {
        binding_id: String,
        refresh_token: String,
    },
    Profile {},
    Rename {
        name: String,
    },
    NotifyStatus {
        status: String,
        challenge: Option<String>,
    },
    NotifyConfirm {
        code: String,
    },
    NotifyInbox {
        after: Option<i64>,
        limit: Option<usize>,
    },
    UpdateProfile {
        name: String,
        avatar: Option<String>,
    },
    Invite {},
    Credentials {},
    RevokeOtherSessions {},
    Revoke {
        id: String,
    },
    Logout {},
    FindUser {
        name: String,
    },
    ListTopics {},
    ArchiveTopics {},
    ClearArchives {
        topics: Vec<super::archive::Selection>,
    },
    SetArchiveRetentions {
        topics: Vec<super::archive::Selection>,
        days: u16,
    },
    ArchiveSettings {
        topic: String,
    },
    SetArchiveRetention {
        topic: String,
        days: u16,
    },
    ClearArchive {
        topic: String,
        expected_revision: u64,
    },
    ReadTopic {
        id: String,
    },
    CollabPull(Pull),
    CollabPresence(Presence),
    CollabLeave {
        topic: String,
        device_id: String,
    },
    VisualPlan(super::visuals::Plan),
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
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        visuals: Vec<super::visuals::Snapshot>,
        #[serde(skip_serializing_if = "Option::is_none")]
        expected_grant_id: Option<String>,
    },
    UpdateTopic {
        input: UpdateTopic,
    },
    DeleteTopic {
        id: String,
        expected_revision: u64,
    },
    MemberCandidates {
        topic: String,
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
    ProvisionAgent {
        name: String,
        avatar: Option<String>,
    },
    AgentBinding {
        agent: String,
    },
    IssueAgentPairing {
        agent: String,
    },
    CancelAgentPairing {
        agent: String,
        binding_id: String,
    },
    Agents {},
    AgentGrants {
        agent: String,
    },
    AgentGrantCandidates {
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
    DeleteAgent {
        agent: String,
    },
    UnregisterAgent {
        binding_id: String,
    },
    Delegate(Delegate),
    Assignments {
        topic: Option<String>,
        after: Option<i64>,
    },
    Assignment {
        id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        image: Option<usize>,
    },
    Claim {
        id: String,
    },
    Decline {
        id: String,
        reason: Option<String>,
    },
    Heartbeat {
        id: String,
        fence: i64,
    },
    Deliver {
        id: String,
        fence: i64,
        body: String,
    },
    Resume {
        id: String,
        fence: i64,
    },
    Accept {
        id: String,
    },
    Cancel {
        id: String,
    },
    ConfirmStop {
        id: String,
        fence: i64,
    },
    ForceEnd {
        id: String,
    },
    RestoreTodo {
        id: String,
    },
    TaskActivity {
        topic: String,
    },
    Comments(super::reading::Query),
    Task {
        topic: String,
        task: String,
    },
    DiscussionAgents {
        topic: String,
        task: String,
    },
    RemoveDiscussionAgent {
        topic: String,
        task: String,
        agent: String,
    },
    PostComment(Post),
    EditComment {
        id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        images: Option<Vec<super::visuals::Snapshot>>,
        body: String,
        mentions: Option<Vec<String>>,
        #[serde(default)]
        mention_spans: Vec<MentionSpan>,
        assignment_id: Option<String>,
        fence: Option<i64>,
    },
    DeleteComment {
        id: String,
        assignment_id: Option<String>,
        fence: Option<i64>,
    },
    LikeComment {
        id: String,
        liked: bool,
        assignment_id: Option<String>,
        fence: Option<i64>,
    },
    Inbox {
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<i64>,
        after: Option<i64>,
        limit: Option<usize>,
        #[serde(skip_serializing_if = "Option::is_none")]
        newest_first: Option<bool>,
    },
    Ack {
        #[serde(skip_serializing_if = "Option::is_none")]
        through: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<i64>,
    },
}

pub(super) enum Identity {
    Local,
    Session(String),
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
            || params
                .get("device")
                .is_some_and(|v| !v.is_null() && !v.is_object())
        {
            return Err(TopicError::invalid("请提供具名参数。"));
        }
        decode(value)
    }

    pub(super) fn embedded(self, store: &Arc<LocalStore>, identity: Identity) -> Result<Value> {
        let changed = matches!(
            self,
            Self::CreateTopic { .. }
                | Self::SaveTopic { .. }
                | Self::UpdateTopic { .. }
                | Self::SetArchiveRetention { .. }
                | Self::ClearArchive { .. }
                | Self::ClearArchives { .. }
                | Self::SetArchiveRetentions { .. }
                | Self::DeleteTopic { .. }
                | Self::Delegate(_)
                | Self::Claim { .. }
                | Self::Decline { .. }
                | Self::Deliver { .. }
                | Self::Resume { .. }
                | Self::Accept { .. }
                | Self::Cancel { .. }
                | Self::ConfirmStop { .. }
                | Self::ForceEnd { .. }
                | Self::RestoreTodo { .. }
                | Self::RemoveDiscussionAgent { .. }
                | Self::PostComment(_)
                | Self::EditComment { .. }
                | Self::LikeComment { .. }
                | Self::DeleteComment { .. }
        );
        let polling = matches!(self, Self::CollabPull(_));
        let run = |repo: &TopicRepository| {
            let access = match &identity {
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
            Self::ServiceInfo {} => Ok(repo.connect()?.query_row(
                "SELECT service_id, registration FROM service_settings WHERE singleton = 1",
                [],
                |row| {
                    Ok(serde_json::json!({
                        "serviceId": row.get::<_, String>(0)?,
                        "registration": row.get::<_, String>(1)?,
                    }))
                },
            )?),
            Self::OpaqueRegistrationStart { request } => {
                data(repo.opaque.start_registration(&request)?)
            }
            Self::OpaqueRegister {
                credential_id,
                upload,
                invite,
                name,
                avatar,
                device,
            } => {
                let record = repo.opaque.finish_registration(&credential_id, &upload)?;
                data(repo.register_record(record, &invite, &name, avatar.as_deref(), device)?)
            }
            Self::OpaqueLoginStart { name, request } => {
                data(repo.opaque_login_start(&name, &request)?)
            }
            Self::OpaqueLoginFinish {
                challenge_id,
                finalization,
                device,
            } => data(repo.opaque_login_finish(&challenge_id, &finalization, device, None)?),
            Self::OpaqueMigrate {
                challenge_id,
                finalization,
                credential_id,
                upload,
                device,
            } => data(repo.opaque_login_finish(
                &challenge_id,
                &finalization,
                device,
                Some((&credential_id, &upload)),
            )?),
            Self::OpaqueRecover {
                name,
                recovery_code,
                credential_id,
                upload,
            } => data(repo.opaque_recover(&name, &recovery_code, &credential_id, &upload)?),
            Self::OpaqueChangePassword {
                challenge_id,
                finalization,
                credential_id,
                upload,
            } => {
                access.opaque_update_password(
                    Some((&challenge_id, &finalization)),
                    &credential_id,
                    &upload,
                )?;
                Ok(Value::Null)
            }
            Self::OpaqueResetPassword {
                credential_id,
                upload,
            } => {
                access.opaque_update_password(None, &credential_id, &upload)?;
                Ok(Value::Null)
            }
            Self::OpaqueSetLocalPassword {
                credential_id,
                upload,
            } => {
                access.opaque_set_local_password(&credential_id, &upload)?;
                Ok(Value::Null)
            }
            Self::SetRegistrationPolicy { registration } => {
                access.set_registration_policy(registration)?;
                Ok(Value::Null)
            }
            Self::AccountInfo {} => data(access.account_info()?),
            Self::Users {} => data(access.users()?),
            Self::SetUserDisabled { account, disabled } => {
                access.set_user_disabled(&account, disabled)?;
                Ok(Value::Null)
            }
            Self::RevokeUserSessions { account } => {
                access.revoke_user_sessions(&account)?;
                Ok(Value::Null)
            }
            Self::AccountClosure {} => data(access.account_closure()?),
            Self::CloseAccount { version, choices } => {
                access.close_account(&version, choices)?;
                Ok(Value::Null)
            }
            Self::RenewRecoveryCode {} => data(access.renew_recovery_code()?),
            Self::PairAgent { binding_id, code } => data(repo.pair_agent(&binding_id, &code)?),
            Self::RefreshAgentBinding {
                binding_id,
                refresh_token,
            } => data(repo.refresh_agent_binding(&binding_id, &refresh_token)?),
            Self::Profile {} => data(access.profile()?),
            Self::Rename { name } => data(access.rename_self(&name)?),
            Self::NotifyStatus { status, challenge } => {
                access.notify_status(&status, challenge.as_deref())
            }
            Self::NotifyConfirm { code } => data(access.notify_confirm(&code)?),
            Self::UpdateProfile { name, avatar } => {
                data(access.update_profile(&name, avatar.as_deref())?)
            }
            Self::Invite {} => data(access.invite()?),
            Self::Credentials {} => data(access.credentials()?),
            Self::RevokeOtherSessions {} => {
                access.revoke_other_sessions()?;
                Ok(Value::Null)
            }
            Self::Revoke { id } => data(access.revoke(&id)?),
            Self::Logout {} => data(access.logout()?),
            Self::FindUser { name } => data(access.find_user(&name)?),
            Self::ListTopics {} => data(access.list_topics()?),
            Self::ArchiveTopics {} => data(access.archive_topics()?),
            Self::ClearArchives { topics } => data(access.clear_archives(&topics)?),
            Self::SetArchiveRetentions { topics, days } => {
                data(access.set_archive_retentions(&topics, days)?)
            }
            Self::ArchiveSettings { topic } => data(access.archive_settings(&topic)?),
            Self::SetArchiveRetention { topic, days } => {
                data(access.set_archive_retention(&topic, days)?)
            }
            Self::ClearArchive {
                topic,
                expected_revision,
            } => data(access.clear_archive(&topic, expected_revision)?),
            Self::ReadTopic { id } => data(access.read_with_grant(&id)?),
            Self::CollabPull(input) => data(access.collab_pull(input)?),
            Self::CollabPresence(input) => data(access.collab_presence(input)?),
            Self::CollabLeave { topic, device_id } => {
                data(access.collab_leave(&topic, &device_id)?)
            }
            Self::VisualPlan(plan) => data(access.visual_plan(plan)?),
            Self::PutTopicAsset(input) => data(access.put_topic_asset(input)?),
            Self::ReadTopicAsset { topic, id } => data(access.read_topic_asset(&topic, &id)?),
            Self::CreateTopic { input } => data(access.create_topic(input)?),
            Self::SaveTopic {
                input,
                expected_grant_id,
                visuals,
            } => data(access.save_with_grant(input, expected_grant_id.as_deref(), &visuals)?),
            Self::UpdateTopic { input } => data(access.update_topic(input)?),
            Self::DeleteTopic {
                id,
                expected_revision,
            } => data(access.delete_topic(&id, expected_revision)?),
            Self::MemberCandidates { topic } => data(access.member_candidates(&topic)?),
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
            Self::ProvisionAgent { name, avatar } => {
                data(access.provision_agent(&name, avatar.as_deref())?)
            }
            Self::AgentBinding { agent } => data(access.agent_binding(&agent)?),
            Self::IssueAgentPairing { agent } => data(access.issue_agent_pairing(&agent)?),
            Self::CancelAgentPairing { agent, binding_id } => {
                data(access.cancel_agent_pairing(&agent, &binding_id)?)
            }
            Self::Agents {} => data(access.agents()?),
            Self::AgentGrants { agent } => data(access.agent_grants(&agent)?),
            Self::AgentGrantCandidates { agent } => data(access.agent_grant_candidates(&agent)?),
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
            Self::DeleteAgent { agent } => data(access.delete_agent(&agent)?),
            Self::UnregisterAgent { binding_id } => data(access.unregister_agent(&binding_id)?),
            Self::RevokeAgentSession { agent } => data(access.revoke_agent_session(&agent)?),
            action => {
                let read_only = matches!(
                    action,
                    Self::Assignments { .. }
                        | Self::Assignment { .. }
                        | Self::TaskActivity { .. }
                        | Self::DiscussionAgents { .. }
                        | Self::Task { .. }
                        | Self::NotifyInbox { .. }
                );
                let reading = matches!(action, Self::Comments(_));
                let dispatch = |tx: &rusqlite::Transaction<'_>| {
                    let (actor, kind) = access.identity(tx)?;
                    let work = Work {
                        tx,
                        actor,
                        kind,
                        path: &repo.path,
                    };
                    match action {
                        Self::Delegate(input) => data(work.delegate(input)?),
                        Self::NotifyInbox { after, limit } => {
                            work.notify_inbox(after, limit).map(Value::Array)
                        }
                        Self::Assignments { topic, after } => {
                            data(work.assignments(topic.as_deref(), after)?)
                        }
                        Self::Assignment { id, image } => work.detail(&id, false, image),
                        Self::Claim { id } => work.change(&id, Change::Claim),
                        Self::Decline { id, reason } => work.change(&id, Change::Decline(reason)),
                        Self::Heartbeat { id, fence } => work.change(&id, Change::Heartbeat(fence)),
                        Self::Deliver { id, fence, body } => {
                            work.change(&id, Change::Deliver(fence, body))
                        }
                        Self::Resume { id, fence } => work.change(&id, Change::Resume(fence)),
                        Self::Accept { id } => work.change(&id, Change::Accept),
                        Self::Cancel { id } => work.change(&id, Change::Cancel),
                        Self::ConfirmStop { id, fence } => {
                            work.change(&id, Change::ConfirmStop(fence))
                        }
                        Self::ForceEnd { id } => work.change(&id, Change::ForceEnd),
                        Self::RestoreTodo { id } => work.change(&id, Change::RestoreTodo),
                        Self::TaskActivity { topic } => work.activity(&topic),
                        Self::Comments(q) => work.query_comments(q),
                        Self::Task { topic, task } => work.task_detail(&topic, &task),
                        Self::DiscussionAgents { topic, task } => {
                            work.discussion_agents(&topic, &task)
                        }
                        Self::RemoveDiscussionAgent { topic, task, agent } => {
                            work.remove_discussion_agent(&topic, &task, &agent)
                        }
                        Self::PostComment(input) => data(work.post(input)?),
                        Self::EditComment {
                            id,
                            images,
                            assignment_id,
                            fence,
                            body,
                            mentions,
                            mention_spans,
                        } => work.edit(
                            &id,
                            assignment_id.as_deref(),
                            fence,
                            Edit::Body {
                                body,
                                images,
                                mentions,
                                mention_spans,
                            },
                        ),
                        Self::DeleteComment {
                            id,
                            assignment_id,
                            fence,
                        } => work.edit(&id, assignment_id.as_deref(), fence, Edit::Delete),
                        Self::LikeComment {
                            id,
                            assignment_id,
                            fence,
                            liked,
                        } => work.edit(&id, assignment_id.as_deref(), fence, Edit::Like(liked)),
                        Self::Inbox {
                            event_id,
                            after,
                            limit,
                            newest_first,
                        } => work.inbox(event_id, after, limit, newest_first),
                        Self::Ack { through, event_id } => work.ack(through, event_id),
                        _ => Err(TopicError::invalid("不支持的委托操作。")),
                    }
                };
                if reading {
                    let mut conn = repo.connect()?;
                    let tx =
                        conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                    let result = dispatch(&tx)?;
                    tx.commit()?;
                    Ok(result)
                } else if read_only {
                    let mut connection = repo.connect()?;
                    let tx = connection.transaction()?;
                    dispatch(&tx)
                } else {
                    repo.write_work(dispatch)
                }
            }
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
            json!({"action":"register","params":{"invite":"x","name":"test","password":"test"}}),
            json!({"action":"login","params":{"name":"test","password":"test"}}),
            json!({"action":"set_registration_policy","params":{"registration":"unknown"}}),
            json!({"action":"opaque_login_start","params":{"name":"test","request":"x","password":"test"}}),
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
    fn service_identity_survives_reopen_and_embedded_sessions_do_not_borrow_owner() {
        let dir = tempfile::tempdir().unwrap();
        let open =
            || crate::topics::backup::open(dir.path().into(), Arc::new(Mutex::new(()))).unwrap();
        let store = open();
        let describe = |store: &Arc<LocalStore>| {
            Rpc::ServiceInfo {}
                .embedded(store, Identity::Session(String::new()))
                .unwrap()
        };
        let info = describe(&store);
        assert!(uuid::Uuid::parse_str(info["serviceId"].as_str().unwrap()).is_ok());
        let invite = store.repo.local().invite().unwrap();
        let user = store
            .repo
            .register(&invite.token, "独立用户", "temporary-password", None)
            .unwrap();
        let profile = Rpc::Profile {}
            .embedded(&store, Identity::Session(user.session.token))
            .unwrap();
        assert_eq!(profile["id"], user.profile.id);
        assert_ne!(profile["id"], "local");
        drop(store);
        assert_eq!(info, describe(&open()));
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
                    .embedded(&store, Identity::Session(token.into()))
                    .unwrap_err()
                    .code,
                "UNAUTHORIZED"
            );
        }
    }
}
