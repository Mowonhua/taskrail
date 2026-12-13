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
    let (hash, digest): (String, Vec<u8>) = conn
        .query_row(
            "SELECT p.password_hash,t.token_hash FROM account_passwords p
         JOIN account_tokens t ON p.account_id=t.account_id WHERE t.id=?1",
            [&first.session.info.id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert!(hash.starts_with("$argon2id$"));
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
    denied(owner.set_member(TOPIC, LOCAL_ACTOR, None));
    denied(owner.set_member(TOPIC, &id, Some(Owner)));
    let body = "正文\n\n# 归档\n<!-- taskrail:archive -->\n\n私人笔记";
    owner.save_topic(save(1, OP, body)).unwrap();
    let edit = save(2, NEXT, "已编辑");
    for role in [Viewer, Commenter, Editor] {
        owner.set_member(TOPIC, &id, Some(role)).unwrap();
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
