use super::*;

const PASSWORD: &str = "temporary-password";

fn register(repo: &TopicRepository, name: &str) -> SignedIn {
    let invite = repo.local().invite().unwrap();
    repo.register(&invite.token, name, PASSWORD, None).unwrap()
}

fn denied<T>(result: Result<T>) {
    assert_eq!(result.err().unwrap().code, "TOPIC_FORBIDDEN");
}

#[test]
fn default_avatars_are_stored_once_per_account() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    let local = repo.local().profile().unwrap();
    let user = register(&repo, "小林");
    let agent = repo.local().create_agent("小墨", None).unwrap();
    for profile in [&local, &user.profile] {
        assert!(profile.avatar.as_ref().unwrap().starts_with("avatar:user:"));
    }
    assert!(agent
        .profile
        .avatar
        .as_ref()
        .unwrap()
        .starts_with("avatar:agent:"));
    drop(repo);
    let repo = open(&dir);
    assert_eq!(repo.local().profile().unwrap(), local);
    for account in [user, agent] {
        assert_eq!(
            repo.session(&account.session.token).profile().unwrap(),
            account.profile
        );
    }
}

#[test]
fn invited_accounts_keep_identity_and_sessions_expire_independently() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    let local = repo.local();
    assert!(repo.register("", "小陈", PASSWORD, None).is_err());
    assert!(repo.login("本机用户", PASSWORD).is_err());
    assert!(repo.session(LOCAL_ACTOR).profile().is_err());
    let invite = local.invite().unwrap();
    assert!(repo
        .register(&invite.token, " Local ", PASSWORD, None)
        .is_err());
    assert!(repo.register(&invite.token, "小陈", "123", None).is_err());
    assert!(repo.session(&invite.token).profile().is_err());
    let first = repo
        .register(&invite.token, " 小陈 ", PASSWORD, Some("blue"))
        .unwrap();
    assert_ne!(first.profile.id, LOCAL_ACTOR);
    assert_eq!(first.profile.avatar.as_deref(), Some("blue"));
    assert!(repo
        .register(&invite.token, "小林", PASSWORD, None)
        .is_err());
    let user = repo.session(&first.session.token);
    denied(user.invite());
    assert!(repo.login("小陈", "wrong-password").is_err());
    let second = repo.login("小陈", PASSWORD).unwrap();
    let other_device = repo.session(&second.session.token);
    assert_eq!(second.profile, first.profile);
    assert!(user.update_profile("本机用户", None).is_err());
    let updated = user.update_profile("小林", None).unwrap();
    assert_eq!(updated.id, first.profile.id);
    assert_eq!(other_device.profile().unwrap(), updated);

    let conn = repo.connect().unwrap();
    let (file, digest): (Vec<u8>, Vec<u8>) = conn
        .query_row(
            "SELECT p.password_file,t.token_hash FROM opaque_passwords p
         JOIN account_tokens t ON p.account_id=t.account_id WHERE t.id=?1",
            [&first.session.info.id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    opaque_ke::ServerRegistration::<accounts::opaque::Suite>::deserialize(&file).unwrap();
    assert!(!file
        .windows(PASSWORD.len())
        .any(|part| part == PASSWORD.as_bytes()));
    let legacy_count: i64 = conn
        .query_row("SELECT count(*) FROM account_passwords", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(legacy_count, 0);
    assert_eq!(repo.login("小林", PASSWORD).unwrap().profile, updated);
    assert!(repo.login("小陈", PASSWORD).is_err());
    assert_eq!(digest.len(), 32);
    assert_ne!(digest, first.session.token.as_bytes());
    user.logout().unwrap();
    assert_eq!(user.create_topic(twins()).unwrap_err().code, "UNAUTHORIZED");
    other_device.create_topic(twins()).unwrap();
    assert!(local.list_topics().unwrap().is_empty());
    conn.execute(
        "UPDATE account_tokens SET expires=unixepoch() WHERE id=?1",
        [&second.session.info.id],
    )
    .unwrap();
    assert_eq!(other_device.list_topics().unwrap_err().code, "UNAUTHORIZED");
    assert_eq!(
        other_device.delete_topic(TOPIC, 1).unwrap_err().code,
        "UNAUTHORIZED"
    );
}

#[test]
fn standalone_bootstrap_does_not_grant_the_first_request_or_reset_the_owner() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("standalone.sqlite3");
    assert!(TopicRepository::open_standalone(&path, "远端", "").is_err());
    let repo = TopicRepository::open_standalone(&path, "远端", PASSWORD).unwrap();
    denied(repo.local().invite());
    assert!(repo.register("", "他人", PASSWORD, None).is_err());
    let owner = repo.login("远端", PASSWORD).unwrap();
    assert!(owner
        .profile
        .avatar
        .as_ref()
        .unwrap()
        .starts_with("avatar:user:"));
    assert_ne!(owner.profile.id, LOCAL_ACTOR);
    let invite = repo.session(&owner.session.token).invite().unwrap();
    assert!(repo
        .register(&invite.token, "远端", PASSWORD, None)
        .is_err());
    let guest = repo
        .register(&invite.token, "访客", PASSWORD, None)
        .unwrap();
    denied(repo.session(&guest.session.token).invite());
    assert!(TopicRepository::open(&path).is_err());
    let reopened = TopicRepository::open_standalone(&path, "他人", "new-secret-not-used").unwrap();
    assert_eq!(
        reopened.login("远端", PASSWORD).unwrap().profile,
        owner.profile
    );
    assert!(reopened.login("他人", "new-secret-not-used").is_err());
}

#[test]
fn one_use_pairing_can_be_revoked_before_and_after_exchange() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    let local = repo.local();
    let expired = local.pairing_code().unwrap();
    repo.connect()
        .unwrap()
        .execute("UPDATE account_tokens SET expires=unixepoch()", [])
        .unwrap();
    assert!(repo.pair(&expired.token).is_err());
    let revoked = local.pairing_code().unwrap();
    local.revoke(&revoked.info.id).unwrap();
    assert!(repo.pair(&revoked.token).is_err());
    let code = local.pairing_code().unwrap();
    assert!(repo.session(&code.token).profile().is_err());
    assert!(repo.register(&code.token, "他人", PASSWORD, None).is_err());
    let paired = repo.pair(&code.token).unwrap();
    assert!(repo.pair(&code.token).is_err());
    assert_eq!(paired.profile, local.profile().unwrap());
    let device = repo.session(&paired.session.token);
    assert_eq!(device.credentials().unwrap()[0].id, code.info.id);
    device.create_topic(twins()).unwrap();
    assert_eq!(local.list_topics().unwrap().len(), 1);
    local.revoke(&code.info.id).unwrap();
    assert_eq!(device.read_topic(TOPIC).unwrap_err().code, "UNAUTHORIZED");
}

#[test]
fn membership_applies_to_both_sections_and_revocation_blocks_replay() {
    use TopicRole::*;
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    let owner = repo.local();
    let signed = register(&repo, "读者");
    let reader = repo.session(&signed.session.token);
    let id = owner.find_user("读者").unwrap().unwrap().id;
    owner.create_topic(twins()).unwrap();
    assert_eq!(owner.role(TOPIC).unwrap(), Owner);
    assert!(reader.list_topics().unwrap().is_empty());
    denied(reader.read_topic(TOPIC));
    denied(reader.members(TOPIC));
    let candidates = owner.member_candidates(TOPIC).unwrap();
    assert_eq!(candidates.len(), 1);
    assert_eq!(candidates[0].id, id);
    denied(owner.set_member(TOPIC, LOCAL_ACTOR, None));
    denied(owner.set_member(TOPIC, &id, Some(Owner)));
    let body = "正文\n\n# 归档\n<!-- taskrail:archive -->\n\n私人笔记";
    owner.save_topic(save(1, OP, body)).unwrap();
    let edit = save(2, NEXT, "已编辑");
    for role in [Viewer, Commenter, Editor] {
        owner.set_member(TOPIC, &id, Some(role)).unwrap();
        denied(reader.member_candidates(TOPIC));
        denied(reader.archive_settings(TOPIC));
        assert!(reader.archive_topics().unwrap().is_empty());
        denied(reader.set_archive_retention(TOPIC, 30));
        denied(reader.clear_archive(TOPIC, 2));
        assert!(owner.member_candidates(TOPIC).unwrap().is_empty());
        let current = reader.role(TOPIC).unwrap();
        assert_eq!(current, role);
        assert_eq!(current.require(Commenter).is_ok(), role != Viewer);
        assert_eq!(reader.members(TOPIC).unwrap().len(), 2);
        assert_eq!(reader.read_topic(TOPIC).unwrap().text, body);
        assert_eq!(reader.list_topics().unwrap().len(), 1);
        denied(reader.update_topic(archive(2)));
        denied(reader.delete_topic(TOPIC, 2));
        denied(reader.set_member(TOPIC, &id, Some(Editor)));
        if role != Editor {
            denied(reader.save_topic(edit.clone()));
            denied(reader.update_topic(UpdateTopic {
                archived: false,
                ..archive(2)
            }));
        }
    }
    reader.save_topic(edit.clone()).unwrap();
    let renamed = reader
        .update_topic(UpdateTopic {
            archived: false,
            ..archive(3)
        })
        .unwrap();
    assert_eq!(renamed.name, "新名");
    assert_eq!(renamed.icon.as_deref(), Some("emoji:🌏"));
    owner.update_topic(archive(4)).unwrap();
    assert!(reader.read_topic(TOPIC).unwrap().summary.archived);
    denied(reader.update_topic(UpdateTopic {
        archived: false,
        ..archive(5)
    }));
    owner.set_member(TOPIC, &id, Some(Commenter)).unwrap();
    denied(reader.save_topic(edit.clone()));
    owner.set_member(TOPIC, &id, None).unwrap();
    assert!(reader.list_topics().unwrap().is_empty());
    denied(reader.read_topic(TOPIC));
    denied(reader.save_topic(edit));
    owner.delete_topic(TOPIC, 5).unwrap();
}

#[test]
fn member_grant_fences_offline_writes_across_role_changes_and_reinvites() {
    use TopicRole::*;
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    let owner = repo.local();
    let signed = register(&repo, "编辑者");
    let other = register(&repo, "旁观者");
    let member = &signed.profile.id;
    owner.create_topic(twins()).unwrap();
    let set = |role| owner.set_member(TOPIC, member, role).unwrap();
    let call = |action: &str, params| {
        rpc::Rpc::parse(json!({"action":action,"params":params}))?
            .execute(&repo, repo.session(&signed.session.token))
    };
    let read = || call("read_topic", json!({"id":TOPIC})).unwrap();
    let write = |grant: &serde_json::Value| {
        call(
            "save_topic",
            json!({"input":save(1, OP, "修改"),"expectedGrantId":grant}),
        )
    };
    set(Some(Editor));
    let first = read();
    assert_eq!(first["role"], "editor");
    assert_eq!(call("role", json!({"topic":TOPIC})).unwrap(), "editor");
    assert!(!first["grantId"].as_str().unwrap().is_empty());
    set(Some(Viewer));
    denied(write(&first["grantId"]));
    set(Some(Editor));
    let second = read();
    assert_ne!(first["grantId"], second["grantId"]);
    assert_eq!(write(&first["grantId"]).unwrap_err().code, "TOPIC_CONFLICT");
    set(None);
    denied(write(&second["grantId"]));
    set(Some(Editor));
    let third = read();
    assert_ne!(second["grantId"], third["grantId"]);
    assert_eq!(
        write(&second["grantId"]).unwrap_err().code,
        "TOPIC_CONFLICT"
    );
    assert_eq!(read()["revision"], 1);
    set(Some(Editor));
    owner
        .set_member(TOPIC, &other.profile.id, Some(Viewer))
        .unwrap();
    assert_eq!(read(), third);
    let reopened = open(&dir);
    let reader = reopened.session(&signed.session.token);
    assert_eq!(
        reader.read_with_grant(TOPIC).unwrap().grant_id,
        third["grantId"]
    );
    let saved = write(&third["grantId"]).unwrap();
    assert_eq!(saved["revision"], 2);
    assert_eq!(write(&third["grantId"]).unwrap(), saved);
    assert_eq!(read()["revision"], 2);
}

#[test]
fn local_restore_keeps_current_roles_and_other_owners_and_rejects_stale_writes() {
    let dir = tempfile::tempdir().unwrap();
    let store = backup::open(dir.path().into(), Arc::new(std::sync::Mutex::new(()))).unwrap();
    let repo = &store.repo;
    let owner = repo.local();
    let signed = register(repo, "成员");
    let user = repo.session(&signed.session.token);
    let member = &signed.profile.id;
    owner.create_topic(twins()).unwrap();
    owner
        .set_member(TOPIC, member, Some(TopicRole::Editor))
        .unwrap();
    user.create_topic(CreateTopic {
        id: OTHER.into(),
        text: "私人内容".into(),
        anchors: vec![],
        ..twins()
    })
    .unwrap();
    user.set_member(OTHER, LOCAL_ACTOR, Some(TopicRole::Viewer))
        .unwrap();
    let first = store.manual().unwrap();
    let bytes = std::fs::read(
        dir.path()
            .join(format!("topics/backups/{}.sqlite3", first.id)),
    )
    .unwrap();
    let raw = String::from_utf8_lossy(&bytes);
    for secret in [
        "私人内容",
        OTHER,
        "argon2",
        "account_tokens",
        &signed.session.token,
    ] {
        assert!(!raw.contains(secret));
    }

    let mut private = save(1, OP, "保留更新");
    private.id = OTHER.into();
    user.save_topic(private).unwrap();
    owner
        .set_member(TOPIC, member, Some(TopicRole::Viewer))
        .unwrap();
    owner.save_topic(save(1, NEXT, "新正文")).unwrap();
    let extra = uuid::Uuid::new_v4().to_string();
    owner
        .create_topic(CreateTopic {
            id: extra.clone(),
            text: String::new(),
            anchors: vec![],
            ..twins()
        })
        .unwrap();
    owner
        .set_member(&extra, member, Some(TopicRole::Viewer))
        .unwrap();
    let second = store.manual().unwrap();
    store.restore(&first.id).unwrap();
    assert_eq!(user.role(TOPIC).unwrap(), TopicRole::Viewer);
    assert_eq!(owner.role(OTHER).unwrap(), TopicRole::Viewer);
    assert_eq!(user.read_topic(OTHER).unwrap().text, "保留更新");
    assert_eq!(user.read_topic(TOPIC).unwrap().summary.revision, 3);
    assert!(owner.read_topic(&extra).is_err());
    for stale in [1, 2] {
        let edit = save(stale, &uuid::Uuid::new_v4().to_string(), "旧客户端");
        assert_eq!(owner.save_topic(edit).unwrap_err().code, "TOPIC_CONFLICT");
    }
    owner.set_member(TOPIC, member, None).unwrap();
    store.restore(&second.id).unwrap();
    denied(user.read_topic(TOPIC));
    denied(user.read_topic(&extra));
    assert_eq!(owner.read_topic(&extra).unwrap().summary.revision, 3);
    owner
        .set_member(TOPIC, member, Some(TopicRole::Viewer))
        .unwrap();
    owner.delete_topic(TOPIC, 4).unwrap();
    store.restore(&first.id).unwrap();
    denied(user.read_topic(TOPIC));
    assert_eq!(owner.members(TOPIC).unwrap().len(), 1);
}

#[test]
fn agent_grants_are_independent_of_membership_and_of_each_other() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    let owner = repo.local();
    let guest = register(&repo, "成员");
    let user = repo.session(&guest.session.token);
    let user_id = &guest.profile.id;
    let issued = owner.create_agent("小墨", Some("green")).unwrap();
    let id = &issued.profile.id;
    let agent = repo.session(&issued.session.token);
    assert_eq!(agent.profile().unwrap().kind, AccountKind::Agent);
    denied(user.rename_self("改名"));
    denied(agent.update_agent(id, "改名", None));
    assert!(owner.find_user("小墨").unwrap().is_none());
    let candidates = owner.agent_grant_candidates(id).unwrap();
    assert_eq!(candidates.len(), 1);
    assert_eq!(candidates[0].id, *user_id);
    assert!(repo.login("小墨", PASSWORD).is_err());
    let manage = AgentRights {
        can_manage: true,
        can_use: false,
    };
    let use_only = AgentRights {
        can_manage: false,
        can_use: true,
    };
    assert_eq!(
        owner.agents().unwrap()[0].rights,
        AgentRights {
            can_manage: true,
            can_use: true
        }
    );
    owner.set_agent_rights(id, LOCAL_ACTOR, manage).unwrap();
    assert_eq!(owner.agents().unwrap()[0].rights, manage);
    assert!(owner.set_agent_rights(id, LOCAL_ACTOR, use_only).is_err());
    assert!(owner.set_agent_rights(id, id, manage).is_err());
    owner.create_topic(twins()).unwrap();
    owner
        .set_member(TOPIC, user_id, Some(TopicRole::Editor))
        .unwrap();
    assert!(user.agents().unwrap().is_empty());
    assert!(owner
        .set_member(TOPIC, id, Some(TopicRole::Viewer))
        .is_err());
    denied(repo.create_topic(id, twins()));
    denied(agent.list_topics());
    denied(agent.read_topic(TOPIC));
    denied(agent.create_topic(twins()));
    denied(agent.pairing_code());
    denied(agent.create_agent("其他", None));
    denied(agent.update_profile("他人", None));
    owner.set_agent_rights(id, user_id, use_only).unwrap();
    assert_eq!(user.agents().unwrap()[0].rights, use_only);
    denied(user.set_agent_rights(id, user_id, manage));
    denied(user.update_agent(id, "篡改", None));
    denied(user.agent_grants(id));
    denied(user.agent_grant_candidates(id));
    assert!(owner.agent_grant_candidates(id).unwrap().is_empty());
    denied(user.rotate_agent_session(id));
    denied(user.revoke_agent_session(id));
    owner.set_member(TOPIC, user_id, None).unwrap();
    denied(user.read_topic(TOPIC));
    assert_eq!(user.agents().unwrap()[0].rights, use_only);
    owner.set_agent_rights(id, user_id, manage).unwrap();
    assert_eq!(user.agents().unwrap()[0].rights, manage);
    assert_eq!(user.agent_grants(id).unwrap().len(), 2);
    let renamed = user.update_agent(id, "新名", None).unwrap();
    assert_eq!(renamed.id, *id);
    assert_eq!(agent.profile().unwrap(), renamed);
    let rotated = user.rotate_agent_session(id).unwrap();
    assert_eq!(owner.agents().unwrap()[0].has_valid_credential, Some(true));
    assert_eq!(agent.profile().unwrap_err().code, "UNAUTHORIZED");
    let fresh = repo.session(&rotated.session.token);
    assert_eq!(fresh.profile().unwrap(), renamed);
    owner
        .set_agent_rights(id, user_id, AgentRights::default())
        .unwrap();
    assert!(user.agents().unwrap().is_empty());
    denied(user.revoke_agent_session(id));
    owner.revoke_agent_session(id).unwrap();
    assert_eq!(owner.agents().unwrap()[0].has_valid_credential, Some(false));
    assert_eq!(fresh.profile().unwrap_err().code, "UNAUTHORIZED");
}
