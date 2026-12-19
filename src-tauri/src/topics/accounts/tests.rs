use super::*;
use crate::topics::rpc::Rpc;
use base64::{engine::general_purpose::STANDARD, Engine};
use opaque::Suite;
use opaque_ke::{
    ClientLogin, ClientLoginFinishParameters, ClientRegistration,
    ClientRegistrationFinishParameters, CredentialResponse, RegistrationResponse,
};
use rand::rngs::OsRng;
use serde_json::{json, Value};

const PASSWORD: &str = "temporary-password";

fn rpc(access: TopicAccess<'_>, action: &str, params: Value) -> Result<Value> {
    Rpc::parse(json!({"action":action,"params":params}))?.execute(access.repo, access)
}

fn upload(repo: &TopicRepository, password: &str) -> Value {
    let password = password.as_bytes();
    let client = ClientRegistration::<Suite>::start(&mut OsRng, password).unwrap();
    let start = rpc(
        repo.session(""),
        "opaque_registration_start",
        json!({"request": STANDARD.encode(client.message.serialize())}),
    )
    .unwrap();
    let id = start["credentialId"].as_str().unwrap();
    crate::topics::validate_id(id).unwrap();
    let bytes = STANDARD
        .decode(start["response"].as_str().unwrap())
        .unwrap();
    let finish = client
        .state
        .finish(
            &mut OsRng,
            password,
            RegistrationResponse::deserialize(&bytes).unwrap(),
            ClientRegistrationFinishParameters::default(),
        )
        .unwrap();
    json!({"credentialId":id,"upload":STANDARD.encode(finish.message.serialize())})
}

fn login_proof(repo: &TopicRepository, name: &str, password: &str) -> Result<Value> {
    let password = password.as_bytes();
    let client = ClientLogin::<Suite>::start(&mut OsRng, password).unwrap();
    let start = rpc(
        repo.session(""),
        "opaque_login_start",
        json!({"name":name,"request":STANDARD.encode(client.message.serialize())}),
    )?;
    let bytes = STANDARD
        .decode(start["response"].as_str().unwrap())
        .unwrap();
    let finish = client
        .state
        .finish(
            &mut OsRng,
            password,
            CredentialResponse::deserialize(&bytes).unwrap(),
            ClientLoginFinishParameters::default(),
        )
        .map_err(|_| invalid_credentials())?;
    Ok(
        json!({"challengeId":start["challengeId"],"finalization":STANDARD.encode(finish.message.serialize())}),
    )
}

impl TopicRepository {
    pub fn login(&self, name: &str, password: &str) -> Result<SignedIn> {
        let proof = login_proof(self, name, password)?;
        let signed = rpc(self.session(""), "opaque_login_finish", proof)?;
        Ok(serde_json::from_value(signed).unwrap())
    }
}

fn guest(repo: &TopicRepository) -> SignedIn {
    let invite = repo.local().invite().unwrap();
    repo.register(&invite.token, "访客", PASSWORD, None)
        .unwrap()
}

fn change_request(mut upload: Value, proof: &Value) -> Value {
    upload["challengeId"] = proof["challengeId"].clone();
    upload["finalization"] = proof["finalization"].clone();
    upload
}

#[test]
fn recovery_rotates_codes_and_invalidates_password_sessions_and_challenges_atomically() {
    let dir = tempfile::tempdir().unwrap();
    let repo = TopicRepository::open(dir.path().join("topics.sqlite3")).unwrap();
    let signed = guest(&repo);
    let actor = &signed.profile.id;
    let token = &signed.session.token;
    let original = signed.recovery_code.unwrap();
    let conn = repo.connect().unwrap();
    let digest: Vec<u8> = conn
        .query_row(
            "SELECT recovery_hash FROM account_security WHERE account_id=?1",
            [actor],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(digest, token_hash(&original));
    let renewed = rpc(repo.session(token), "renew_recovery_code", json!({})).unwrap();
    let current = renewed["recoveryCode"].as_str().unwrap();
    assert_ne!(current, original);
    let other = repo.login("访客", PASSWORD).unwrap();
    let stale = login_proof(&repo, "访客", PASSWORD).unwrap();
    let recover = |mut request: Value, code: &str| {
        request["name"] = json!("访客");
        request["recoveryCode"] = json!(code);
        rpc(repo.session(""), "opaque_recover", request)
    };
    let next = upload(&repo, "recovered-password");
    assert_eq!(
        recover(next.clone(), &original).unwrap_err().code,
        "INVALID_CREDENTIALS"
    );
    assert_eq!(
        recover(json!({"credentialId":"","upload":""}), current)
            .unwrap_err()
            .code,
        "INVALID_CREDENTIALS"
    );
    assert_eq!(repo.session(token).profile().unwrap(), signed.profile);
    conn.execute(
        "INSERT INTO account_passwords VALUES (?1,'legacy')",
        [actor],
    )
    .unwrap();
    let rotated = recover(next, current).unwrap();
    assert_ne!(rotated["recoveryCode"].as_str().unwrap(), current);
    assert_eq!(
        recover(upload(&repo, PASSWORD), current).unwrap_err().code,
        "INVALID_CREDENTIALS"
    );
    for revoked in [token, &other.session.token] {
        assert_eq!(
            repo.session(revoked).profile().unwrap_err().code,
            "UNAUTHORIZED"
        );
    }
    assert_eq!(
        rpc(repo.session(""), "opaque_login_finish", stale)
            .unwrap_err()
            .code,
        "INVALID_CREDENTIALS"
    );
    assert!(repo.login("访客", PASSWORD).is_err());
    assert_eq!(
        repo.login("访客", "recovered-password").unwrap().profile,
        signed.profile
    );
    let legacy: i64 = conn
        .query_row(
            "SELECT count(*) FROM account_passwords WHERE account_id=?1",
            [actor],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(legacy, 0);
}

#[test]
fn password_changes_require_matching_proofs_and_resets_require_eligible_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let repo = TopicRepository::open(dir.path().join("topics.sqlite3")).unwrap();
    rpc(
        repo.local(),
        "opaque_set_local_password",
        upload(&repo, PASSWORD),
    )
    .unwrap();
    let owner = repo.login("本机用户", PASSWORD).unwrap();
    let owner_token = &owner.session.token;
    let first = guest(&repo);
    let token = &first.session.token;
    let other = repo.login("访客", PASSWORD).unwrap();
    let next = upload(&repo, "new-temporary-password");
    let mut targeted = next.clone();
    targeted["account"] = json!(first.profile.id);
    assert_eq!(
        rpc(repo.session(owner_token), "opaque_reset_password", targeted)
            .unwrap_err()
            .code,
        "TOPIC_INVALID"
    );
    assert_eq!(
        rpc(repo.session(""), "opaque_reset_password", next.clone())
            .unwrap_err()
            .code,
        "UNAUTHORIZED"
    );
    let foreign = login_proof(&repo, "本机用户", PASSWORD).unwrap();
    assert_eq!(
        rpc(
            repo.session(token),
            "opaque_change_password",
            change_request(next.clone(), &foreign)
        )
        .unwrap_err()
        .code,
        "INVALID_CREDENTIALS"
    );
    let stale = login_proof(&repo, "访客", PASSWORD).unwrap();
    assert_eq!(
        rpc(repo.session(token), "opaque_reset_password", next).unwrap(),
        Value::Null
    );
    assert_eq!(repo.session(token).profile().unwrap(), first.profile);
    assert_eq!(
        repo.session(&other.session.token)
            .profile()
            .unwrap_err()
            .code,
        "UNAUTHORIZED"
    );
    let changed = upload(&repo, "changed-password");
    assert_eq!(
        rpc(
            repo.session(token),
            "opaque_change_password",
            change_request(changed.clone(), &stale)
        )
        .unwrap_err()
        .code,
        "INVALID_CREDENTIALS"
    );
    let another = repo.login("访客", "new-temporary-password").unwrap();
    let proof = login_proof(&repo, "访客", "new-temporary-password").unwrap();
    assert_eq!(
        rpc(
            repo.session(token),
            "opaque_change_password",
            change_request(changed, &proof)
        )
        .unwrap(),
        Value::Null
    );
    assert_eq!(repo.session(token).profile().unwrap(), first.profile);
    assert!(repo.session(&another.session.token).profile().is_err());
    assert_eq!(
        repo.login("访客", "changed-password").unwrap().profile,
        first.profile
    );

    let owner_proof = login_proof(&repo, "本机用户", PASSWORD).unwrap();
    let request = change_request(upload(&repo, "changed-owner-password"), &owner_proof);
    assert_eq!(
        rpc(repo.local(), "opaque_change_password", request.clone())
            .unwrap_err()
            .code,
        "TOPIC_FORBIDDEN"
    );
    rpc(repo.session(owner_token), "opaque_change_password", request).unwrap();
    assert_eq!(repo.session(owner_token).profile().unwrap(), owner.profile);
    assert_eq!(
        repo.login("本机用户", "changed-owner-password")
            .unwrap()
            .profile,
        owner.profile
    );
}

#[test]
fn close_account_is_self_only_and_permanent() {
    let dir = tempfile::tempdir().unwrap();
    let repo = TopicRepository::open(dir.path().join("topics.sqlite3")).unwrap();
    let user = guest(&repo);
    let other = repo.login("访客", PASSWORD).unwrap();
    let access = repo.session(&user.session.token);
    let preview = rpc(
        repo.session(&user.session.token),
        "account_closure",
        json!({}),
    )
    .unwrap();
    let version = preview["version"].as_str().unwrap();
    assert!(repo
        .local()
        .close_account(version, Default::default())
        .is_err());
    assert!(rpc(
        repo.local(),
        "close_account",
        json!({"account":user.profile.id})
    )
    .is_err());
    let agent = access.create_agent("助手", None).unwrap();
    assert!(access.close_account(version, Default::default()).is_err());
    access.delete_agent(&agent.profile.id).unwrap();
    rpc(
        access,
        "close_account",
        json!({"version":version,"choices":{}}),
    )
    .unwrap();
    assert!(repo
        .session(&other.session.token)
        .account_closure()
        .is_err());
    assert!(repo.local().users().unwrap().is_empty());
    assert!(repo
        .local()
        .set_user_disabled(&user.profile.id, false)
        .is_err());
    assert!(repo.login("访客", PASSWORD).is_err());
    assert_ne!(guest(&repo).profile.id, user.profile.id);
}

#[test]
fn closure_checks_the_preview_and_resolves_all_owned_topics_atomically() {
    use crate::topics::{CreateTopic, TopicRole};
    let dir = tempfile::tempdir().unwrap();
    let repo = TopicRepository::open(dir.path().join("topics.sqlite3")).unwrap();
    let user = guest(&repo);
    let access = || repo.session(&user.session.token);
    let create = |owner: TopicAccess<'_>| {
        let id = Uuid::new_v4().to_string();
        owner
            .create_topic(CreateTopic {
                id: id.clone(),
                name: "主题".into(),
                icon: None,
                text: "内容".into(),
                anchors: vec![],
            })
            .unwrap();
        id
    };
    let private = create(access());
    let shared = create(access());
    let removed = create(access());
    let joined = create(repo.local());
    repo.local()
        .set_member(&joined, &user.profile.id, Some(TopicRole::Editor))
        .unwrap();
    let preview = || rpc(access(), "account_closure", json!({})).unwrap();
    let before = preview();
    for id in [&shared, &removed] {
        access()
            .set_member(id, LOCAL_ACTOR, Some(TopicRole::Viewer))
            .unwrap();
    }
    let close = |plan: &Value, choices: Value| {
        rpc(
            access(),
            "close_account",
            json!({"version":plan["version"], "choices":choices}),
        )
    };
    assert!(close(&before, json!({})).is_err());
    let plan = preview();
    assert_eq!(plan["topics"].as_array().unwrap().len(), 3);
    assert!(close(&plan, json!({})).is_err());
    let mut choices = json!({
        (shared.clone()): {"action":"transfer","account":user.profile.id},
        (removed.clone()): {"action":"delete"}
    });
    assert!(close(&plan, choices.clone()).is_err());
    assert_eq!(access().list_topics().unwrap().len(), 4);
    choices[&shared]["account"] = json!(LOCAL_ACTOR);
    close(&plan, choices).unwrap();
    assert_eq!(repo.local().role(&shared).unwrap(), TopicRole::Owner);
    assert_eq!(repo.local().members(&shared).unwrap().len(), 1);
    assert_eq!(repo.local().members(&joined).unwrap().len(), 1);
    for id in [private, removed] {
        assert_eq!(repo.local().role(&id).unwrap_err().code, "TOPIC_NOT_FOUND");
    }
}

#[test]
fn owner_controls_only_other_users_and_disable_survives_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("topics.sqlite3");
    let repo = TopicRepository::open(&path).unwrap();
    let user = guest(&repo);
    let agent = repo.local().create_agent("助手", None).unwrap();
    let account = &user.profile.id;
    let list = |disabled: bool| json!([{"profile":user.profile,"disabled":disabled}]);
    assert_eq!(rpc(repo.local(), "users", json!({})).unwrap(), list(false));
    for token in [&agent.session.token, &user.session.token] {
        for (action, params) in [
            ("users", json!({})),
            (
                "set_user_disabled",
                json!({"account":account,"disabled":true}),
            ),
            ("revoke_user_sessions", json!({"account":account})),
        ] {
            assert_eq!(
                rpc(repo.session(token), action, params).unwrap_err().code,
                "TOPIC_FORBIDDEN"
            );
        }
    }
    for target in [LOCAL_ACTOR, &agent.profile.id] {
        assert_eq!(
            repo.local()
                .set_user_disabled(target, true)
                .unwrap_err()
                .code,
            "TOPIC_FORBIDDEN"
        );
        assert_eq!(
            repo.local().revoke_user_sessions(target).unwrap_err().code,
            "TOPIC_FORBIDDEN"
        );
    }

    let token = &user.session.token;
    let code = repo.session(token).pairing_code().unwrap();
    let stale = login_proof(&repo, "访客", PASSWORD).unwrap();
    rpc(
        repo.local(),
        "set_user_disabled",
        json!({"account":account,"disabled":true}),
    )
    .unwrap();
    assert_eq!(
        repo.session(token).profile().unwrap_err().code,
        "UNAUTHORIZED"
    );
    assert!(repo.login("访客", PASSWORD).is_err());
    let mut recovery = upload(&repo, "recovered-password");
    recovery["name"] = json!("访客");
    recovery["recoveryCode"] = json!(user.recovery_code);
    assert_eq!(
        rpc(repo.session(""), "opaque_recover", recovery)
            .unwrap_err()
            .code,
        "INVALID_CREDENTIALS"
    );
    rpc(
        repo.local(),
        "set_user_disabled",
        json!({"account":account,"disabled":false}),
    )
    .unwrap();
    assert_eq!(
        rpc(repo.session(""), "opaque_login_finish", stale)
            .unwrap_err()
            .code,
        "INVALID_CREDENTIALS"
    );
    assert!(repo.pair(&code.token).is_err());
    assert!(repo.session(token).profile().is_err());
    let enabled = repo.login("访客", PASSWORD).unwrap();
    rpc(
        repo.local(),
        "revoke_user_sessions",
        json!({"account":account}),
    )
    .unwrap();
    assert!(repo.session(&enabled.session.token).profile().is_err());
    assert_eq!(repo.login("访客", PASSWORD).unwrap().profile, user.profile);
    repo.local().set_user_disabled(account, true).unwrap();
    drop(repo);
    let reopened = TopicRepository::open(&path).unwrap();
    assert_eq!(
        rpc(reopened.local(), "users", json!({})).unwrap(),
        list(true)
    );
    assert_eq!(
        reopened.session(&agent.session.token).profile().unwrap(),
        agent.profile
    );
}

#[test]
fn credentials_track_device_activity_and_preserve_legacy_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let repo = TopicRepository::open(dir.path().join("topics.sqlite3")).unwrap();
    let first = guest(&repo);
    let id = &first.session.info.id;
    let conn = repo.connect().unwrap();
    conn.execute("DELETE FROM session_devices WHERE token_id=?1", [id])
        .unwrap();
    let mut proof = login_proof(&repo, "访客", PASSWORD).unwrap();
    proof["device"] = json!({"name":"手机","platform":"android"});
    let second = rpc(repo.session(""), "opaque_login_finish", proof).unwrap();
    let token = second["session"]["token"].as_str().unwrap();
    let sessions = || rpc(repo.session(token), "credentials", json!({})).unwrap();
    let listed = sessions();
    assert_eq!(
        listed[0],
        json!({"id":id,"purpose":"session","expires":first.session.info.expires})
    );
    assert_eq!(listed[1]["deviceName"], "手机");
    assert_eq!(listed[1]["platform"], "android");
    assert!(listed[1].get("token").is_none());
    let legacy = repo.session(&first.session.token);
    legacy.profile().unwrap();
    assert!(sessions()[0]["lastActiveAt"].is_i64());
    assert!(sessions()[0].get("createdAt").is_none());
    let recent: i64 = conn
        .query_row(
            "UPDATE session_devices SET last_active_at=unixepoch()-30
             WHERE token_id=?1 RETURNING last_active_at",
            [id],
            |row| row.get(0),
        )
        .unwrap();
    legacy.profile().unwrap();
    assert_eq!(sessions()[0]["lastActiveAt"], recent);
    conn.execute(
        "UPDATE session_devices SET last_active_at=1 WHERE token_id=?1",
        [id],
    )
    .unwrap();
    legacy.profile().unwrap();
    assert!(sessions()[0]["lastActiveAt"].as_i64().unwrap() > recent);
    let invite = repo.local().invite().unwrap();
    rpc(repo.session(token), "revoke_other_sessions", json!({})).unwrap();
    assert_eq!(legacy.profile().unwrap_err().code, "UNAUTHORIZED");
    assert_eq!(sessions(), json!([listed[1]]));
    assert_eq!(repo.local().credentials().unwrap()[0].id, invite.info.id);
}

#[test]
fn registration_obeys_the_policy_at_finish_and_binds_each_id_once() {
    let dir = tempfile::tempdir().unwrap();
    let repo = TopicRepository::open(dir.path().join("topics.sqlite3")).unwrap();
    let policy = |value: &str| {
        rpc(
            repo.local(),
            "set_registration_policy",
            json!({"registration":value}),
        )
        .unwrap()
    };
    let register = |mut params: Value| {
        params["invite"] = json!("");
        params["name"] = json!("访客");
        rpc(repo.session(""), "opaque_register", params)
    };
    assert_eq!(
        rpc(repo.session(""), "service_info", json!({})).unwrap()["registration"],
        "invite"
    );
    let blocked = upload(&repo, PASSWORD);
    policy("closed");
    assert_eq!(register(blocked).unwrap_err().code, "TOPIC_FORBIDDEN");
    let mut ready = upload(&repo, PASSWORD);
    ready["device"] = json!({"name":"书房电脑","platform":"windows"});
    policy("open");
    let mut oversized = upload(&repo, PASSWORD);
    oversized["device"] = json!({"name":"x".repeat(129),"platform":"windows"});
    assert_eq!(register(oversized).unwrap_err().code, "TOPIC_INVALID");
    let signed = register(ready.clone()).unwrap();
    assert_eq!(signed["session"]["deviceName"], "书房电脑");
    assert_eq!(signed["session"]["platform"], "windows");
    assert!(signed["session"]["createdAt"].as_i64().unwrap() > 0);
    assert_eq!(
        signed["session"]["createdAt"],
        signed["session"]["lastActiveAt"]
    );
    assert!(!signed["recoveryCode"].as_str().unwrap().is_empty());
    assert_eq!(register(ready).unwrap_err().code, "INVALID_CREDENTIALS");
    let token = signed["session"]["token"].as_str().unwrap();
    assert_eq!(
        rpc(repo.session(token), "account_info", json!({})).unwrap(),
        json!({"owner":false,"hasPassword":true})
    );
    assert_eq!(
        rpc(
            repo.session(token),
            "set_registration_policy",
            json!({"registration":"closed"})
        )
        .unwrap_err()
        .code,
        "TOPIC_FORBIDDEN"
    );
    let logged = repo.login("访客", PASSWORD).unwrap();
    assert!(logged.recovery_code.is_none());
    assert_eq!(
        signed["serviceKey"].as_str(),
        Some(logged.service_key.as_deref().unwrap())
    );
}

#[test]
fn replacing_a_local_password_invalidates_sessions_and_unfinished_logins() {
    let dir = tempfile::tempdir().unwrap();
    let repo = TopicRepository::open(dir.path().join("topics.sqlite3")).unwrap();
    let info = |access| rpc(access, "account_info", json!({}));
    let finish = |proof| rpc(repo.session(""), "opaque_login_finish", proof);
    assert_eq!(info(repo.session("")).unwrap_err().code, "UNAUTHORIZED");
    assert_eq!(
        info(repo.local()).unwrap(),
        json!({"owner":true,"hasPassword":false})
    );
    rpc(
        repo.local(),
        "opaque_set_local_password",
        upload(&repo, PASSWORD),
    )
    .unwrap();
    let proof = login_proof(&repo, "本机用户", PASSWORD).unwrap();
    let signed = finish(proof.clone()).unwrap();
    assert_eq!(finish(proof).unwrap_err().code, "INVALID_CREDENTIALS");
    let token = signed["session"]["token"].as_str().unwrap();
    assert_eq!(
        info(repo.session(token)).unwrap(),
        json!({"owner":true,"hasPassword":true})
    );

    let next = upload(&repo, "new-temporary-password");
    for access in [repo.local(), repo.session(token)] {
        assert_eq!(
            rpc(access, "opaque_reset_password", next.clone())
                .unwrap_err()
                .code,
            "TOPIC_FORBIDDEN"
        );
    }
    assert_eq!(
        rpc(repo.session(token), "renew_recovery_code", json!({}))
            .unwrap_err()
            .code,
        "TOPIC_FORBIDDEN"
    );
    assert_eq!(
        rpc(
            repo.session(token),
            "opaque_set_local_password",
            next.clone()
        )
        .unwrap_err()
        .code,
        "TOPIC_FORBIDDEN"
    );
    let stale = login_proof(&repo, "本机用户", PASSWORD).unwrap();
    rpc(repo.local(), "opaque_set_local_password", next).unwrap();
    assert_eq!(info(repo.session(token)).unwrap_err().code, "UNAUTHORIZED");
    assert_eq!(finish(stale).unwrap_err().code, "INVALID_CREDENTIALS");
    let proof = login_proof(&repo, "本机用户", "new-temporary-password").unwrap();
    let mut invalid = proof.clone();
    let mut bytes = STANDARD
        .decode(invalid["finalization"].as_str().unwrap())
        .unwrap();
    bytes[0] ^= 1;
    invalid["finalization"] = json!(STANDARD.encode(bytes));
    assert_eq!(finish(invalid).unwrap_err().code, "INVALID_CREDENTIALS");
    assert_eq!(finish(proof).unwrap_err().code, "INVALID_CREDENTIALS");
    let logged = repo.login("本机用户", "new-temporary-password").unwrap();
    assert_eq!(logged.profile.id, LOCAL_ACTOR);
}

#[test]
fn unknown_names_return_fresh_challenges_with_stable_oprf_evaluations() {
    let dir = tempfile::tempdir().unwrap();
    let repo = TopicRepository::open(dir.path().join("topics.sqlite3")).unwrap();
    let client = ClientLogin::<Suite>::start(&mut OsRng, PASSWORD.as_bytes()).unwrap();
    let request = STANDARD.encode(client.message.serialize());
    let start = |name: &str| {
        let reply = rpc(
            repo.session(""),
            "opaque_login_start",
            json!({"name":name,"request":request}),
        )
        .unwrap();
        let bytes = STANDARD
            .decode(reply["response"].as_str().unwrap())
            .unwrap();
        CredentialResponse::<Suite>::deserialize(&bytes).unwrap();
        (reply["challengeId"].clone(), bytes)
    };
    let (first, a) = start("Missing");
    let (second, b) = start("missing");
    assert_ne!(first, second);
    assert_eq!(a[..32], b[..32]);
    assert_ne!(a[32..], b[32..]);
    assert_eq!(
        rpc(
            repo.session(""),
            "opaque_login_finish",
            json!({"challengeId":first,"finalization":STANDARD.encode([0u8;64])})
        )
        .unwrap_err()
        .code,
        "INVALID_CREDENTIALS"
    );
}
