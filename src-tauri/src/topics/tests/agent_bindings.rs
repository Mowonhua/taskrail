use super::*;
use crate::topics::{accounts::token_hash, rpc::Rpc};
use serde_json::Value;
use uuid::Uuid;

fn rpc(repo: &TopicRepository, token: Option<&str>, action: &str, params: Value) -> Result<Value> {
    let access = match token {
        Some(token) => repo.session(token),
        None => repo.local(),
    };
    Rpc::parse(json!({"action":action,"params":params}))?.execute(repo, access)
}

fn call(repo: &TopicRepository, action: &str, params: Value) -> Value {
    rpc(repo, None, action, params).unwrap()
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap()
}

fn pair_params(pairing: &Value) -> Value {
    json!({"bindingId":pairing["bindingId"],"code":pairing["code"]})
}

fn refresh_params(pairing: &Value, signed: &Value) -> Value {
    json!({"bindingId":pairing["bindingId"],"refreshToken":signed["refreshToken"]})
}

fn session(signed: &Value) -> &str {
    text(&signed["session"]["token"])
}

#[test]
fn notifications_require_a_fresh_single_use_code_for_the_current_agent() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    let first = repo.local().create_agent("A", None).unwrap();
    let other = repo.local().create_agent("B", None).unwrap();
    let token = Some(first.session.token.as_str());
    let status = || {
        let listed = call(&repo, "agents", json!({}))[0]["notificationStatus"].clone();
        let binding = call(&repo, "agent_binding", json!({"agent":first.profile.id}));
        assert_eq!(
            binding["notificationStatus"].as_str().unwrap_or("pending"),
            listed
        );
        listed
    };
    let report = |params| rpc(&repo, token, "notify_status", params);
    let confirm =
        |token: Option<&str>, code: &str| rpc(&repo, token, "notify_confirm", json!({"code":code}));
    let active = || report(json!({"status":"active"})).unwrap();
    assert_eq!(status(), "pending");
    assert_eq!(active(), json!({"notificationStatus":"pending"}));
    for state in ["authorization", "unsupported"] {
        report(json!({"status":state})).unwrap();
        assert_eq!(status(), state);
    }
    let code = Uuid::new_v4().to_string();
    let start = json!({"status":"verifying","challenge":code});
    assert_eq!(
        rpc(&repo, None, "notify_status", start.clone())
            .unwrap_err()
            .code,
        "TOPIC_FORBIDDEN"
    );
    assert_eq!(confirm(None, &code).unwrap_err().code, "TOPIC_FORBIDDEN");
    assert!(report(json!({"status":"verified"})).is_err());
    assert!(report(json!({"status":"active","agent":other.profile.id})).is_err());
    assert_eq!(
        report(start).unwrap(),
        json!({"notificationStatus":"verifying"})
    );
    assert!(!call(&repo, "agents", json!({})).to_string().contains(&code));
    let conn = repo.connect().unwrap();
    let hash: Vec<u8> = conn
        .query_row("SELECT challenge_hash FROM agent_notifications", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(hash.as_slice(), &token_hash(&code));
    let stale = || {
        conn.execute(
            "UPDATE agent_notifications SET last_seen=unixepoch()-121",
            [],
        )
        .unwrap()
    };
    stale();
    assert_eq!(status(), "error");
    assert_eq!(active()["notificationStatus"], "verifying");
    assert!(confirm(Some(&other.session.token), &code).is_err());
    conn.execute(
        "UPDATE agent_notifications SET challenge_expires=unixepoch()",
        [],
    )
    .unwrap();
    assert!(confirm(token, &code).is_err());
    assert_eq!(active()["notificationStatus"], "error");
    let next = Uuid::new_v4().to_string();
    report(json!({"status":"verifying","challenge":next})).unwrap();
    assert!(confirm(token, &code).is_err());
    assert_eq!(confirm(token, &next).unwrap(), json!(first.profile));
    assert!(confirm(token, &next).is_err());
    assert_eq!(status(), "verified");
    stale();
    assert_eq!(status(), "error");
    assert_eq!(active()["notificationStatus"], "verified");
    assert_eq!(
        report(json!({"status":"error"})).unwrap(),
        json!({"notificationStatus":"error"})
    );
    assert_eq!(active()["notificationStatus"], "verified");
    let rotated = repo
        .local()
        .rotate_agent_session(&first.profile.id)
        .unwrap();
    assert_eq!(status(), "pending");
    assert!(report(json!({"status":"active"})).is_err());
    assert!(confirm(Some(&rotated.session.token), &next).is_err());
}

#[test]
fn management_requires_rights_and_pending_codes_are_bound_and_replaceable() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    let profile = call(&repo, "provision_agent", json!({"name":"待配对"}));
    assert_eq!(profile["kind"], "agent");
    assert!(profile.get("session").is_none());
    let id = text(&profile["id"]);
    let agent = json!({"agent":id});
    let status = || call(&repo, "agent_binding", agent.clone());
    let issue = || call(&repo, "issue_agent_pairing", agent.clone());
    let cancel = |pairing: &Value| {
        call(
            &repo,
            "cancel_agent_pairing",
            json!({"agent":id,"bindingId":pairing["bindingId"]}),
        )
    };
    let other = repo
        .register(
            &repo.local().invite().unwrap().token,
            "成员",
            "test-password",
            None,
        )
        .unwrap();
    repo.local()
        .set_agent_rights(
            id,
            &other.profile.id,
            AgentRights {
                can_use: true,
                can_manage: false,
            },
        )
        .unwrap();
    for (action, params) in [
        ("agent_binding", agent.clone()),
        ("issue_agent_pairing", agent.clone()),
        (
            "cancel_agent_pairing",
            json!({"agent":id,"bindingId":Uuid::new_v4().to_string()}),
        ),
    ] {
        assert_eq!(
            rpc(&repo, Some(&other.session.token), action, params)
                .unwrap_err()
                .code,
            "TOPIC_FORBIDDEN"
        );
    }
    let empty = json!({"state":"none","bindingId":null,"expires":null});
    assert_eq!(status(), empty);
    let first = issue();
    let second = issue();
    validate_id(text(&second["bindingId"])).unwrap();
    validate_id(text(&second["code"])).unwrap();
    assert_eq!(
        status(),
        json!({"state":"pending","bindingId":second["bindingId"],"expires":second["expires"]})
    );
    assert_eq!(
        repo.local().agents().unwrap()[0].has_valid_credential,
        Some(false)
    );
    let connection = repo.connect().unwrap();
    let (hash, ttl): (Vec<u8>, i64) = connection
        .query_row(
            "SELECT token_hash,expires-unixepoch() FROM agent_bindings WHERE id=?1",
            [text(&second["bindingId"])],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(hash.as_slice(), &token_hash(text(&second["code"])));
    assert!((590..=600).contains(&ttl));
    for params in [
        pair_params(&first),
        json!({"bindingId":second["bindingId"],"code":first["code"]}),
        json!({"bindingId":first["bindingId"],"code":second["code"]}),
        json!({"bindingId":"invalid","code":second["code"]}),
    ] {
        assert_eq!(
            rpc(&repo, Some(""), "pair_agent", params).unwrap_err().code,
            "UNAUTHORIZED"
        );
    }
    assert!(cancel(&first).is_null());
    assert_eq!(status()["bindingId"], second["bindingId"]);
    assert!(cancel(&second).is_null());
    assert_eq!(status(), empty);
    assert_eq!(
        rpc(&repo, Some(""), "pair_agent", pair_params(&second))
            .unwrap_err()
            .code,
        "UNAUTHORIZED"
    );
    let expired = issue();
    connection
        .execute("UPDATE agent_bindings SET expires=unixepoch()", [])
        .unwrap();
    assert_eq!(status(), empty);
    assert_eq!(
        rpc(&repo, Some(""), "pair_agent", pair_params(&expired))
            .unwrap_err()
            .code,
        "UNAUTHORIZED"
    );
    let pending = issue();
    let device = call(&repo, "invite", json!({}));
    assert_eq!(
        rpc(
            &repo,
            Some(""),
            "pair_agent",
            json!({"bindingId":pending["bindingId"],"code":device["token"]})
        )
        .unwrap_err()
        .code,
        "UNAUTHORIZED"
    );
    assert_eq!(
        repo.register(
            pending["code"].as_str().unwrap(),
            "访客",
            "temporary-password",
            None
        )
        .err()
        .unwrap()
        .code,
        "INVALID_CREDENTIALS"
    );
    let member = repo
        .register(
            device["token"].as_str().unwrap(),
            "访客",
            "temporary-password",
            None,
        )
        .unwrap();
    assert_eq!(member.profile.name, "访客");
    assert_eq!(status()["bindingId"], pending["bindingId"]);
}

#[test]
fn paired_refresh_preserves_other_sessions_and_rotation_revokes_every_credential() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    let legacy = repo.local().create_agent("HTTP", None).unwrap();
    let legacy_agent = json!({"agent":legacy.profile.id});
    let connection = repo.connect().unwrap();
    connection.execute_batch(
        "DROP VIEW agent_notification_status; DROP TABLE agent_notifications;
         DROP VIEW active_agent_connections; DROP TABLE agent_binding_sessions; DROP TABLE agent_bindings;",
    ).unwrap();
    let repo = open(&dir);
    assert_eq!(
        repo.session(&legacy.session.token).profile().unwrap(),
        legacy.profile
    );
    assert_eq!(
        call(&repo, "agents", json!({}))[0]["notificationStatus"],
        "pending"
    );
    assert_eq!(
        call(&repo, "agent_binding", legacy_agent.clone()),
        json!({"state":"http","bindingId":null,"expires":legacy.session.info.expires})
    );
    assert_eq!(
        rpc(&repo, None, "issue_agent_pairing", legacy_agent)
            .unwrap_err()
            .code,
        "TOPIC_CONFLICT"
    );

    let profile = repo.local().provision_agent("STDIO", None).unwrap();
    let agent = json!({"agent":profile.id});
    let issue = || rpc(&repo, None, "issue_agent_pairing", agent.clone());
    let pending = issue().unwrap();
    let first = rpc(&repo, Some(""), "pair_agent", pair_params(&pending)).unwrap();
    let challenge = Uuid::new_v4().to_string();
    repo.session(session(&first))
        .notify_status("verifying", Some(&challenge))
        .unwrap();
    let refresh = text(&first["refreshToken"]);
    assert_eq!(first["profile"], serde_json::to_value(&profile).unwrap());
    assert_eq!(refresh.len(), 64);
    assert!(refresh
        .bytes()
        .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()));
    assert_eq!(first["session"]["purpose"], "session");
    assert_eq!(
        repo.session(refresh).profile().unwrap_err().code,
        "UNAUTHORIZED"
    );
    assert_eq!(
        repo.session(session(&first))
            .list_topics()
            .unwrap_err()
            .code,
        "TOPIC_FORBIDDEN"
    );
    assert_eq!(
        rpc(&repo, Some(""), "pair_agent", pair_params(&pending))
            .unwrap_err()
            .code,
        "UNAUTHORIZED"
    );
    assert_eq!(issue().unwrap_err().code, "TOPIC_CONFLICT");
    assert!(call(
        &repo,
        "cancel_agent_pairing",
        json!({"agent":profile.id,"bindingId":pending["bindingId"]})
    )
    .is_null());

    let (refresh_hash, session_hash, session_ttl, refresh_ttl): (Vec<u8>, Vec<u8>, i64, i64) = connection.query_row(
        "SELECT b.token_hash,s.token_hash,s.expires-unixepoch(),b.expires-unixepoch()
         FROM agent_bindings b JOIN agent_binding_sessions s ON s.binding_id=b.id WHERE b.agent_id=?1",
        [&profile.id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    ).unwrap();
    assert_eq!(refresh_hash.as_slice(), &token_hash(refresh));
    assert_eq!(session_hash.as_slice(), &token_hash(session(&first)));
    assert!((1790..=1800).contains(&session_ttl));
    assert!((2_591_990..=2_592_000).contains(&refresh_ttl));
    connection
        .execute(
            "UPDATE agent_bindings SET expires=unixepoch()+3600 WHERE agent_id=?1",
            [&profile.id],
        )
        .unwrap();

    let reopened = open(&dir);
    let next = rpc(
        &reopened,
        Some(""),
        "refresh_agent_binding",
        refresh_params(&pending, &first),
    )
    .unwrap();
    assert_ne!(first["refreshToken"], next["refreshToken"]);
    assert_ne!(first["session"]["id"], next["session"]["id"]);
    assert_eq!(
        repo.session(session(&next))
            .notify_confirm(&challenge)
            .unwrap(),
        profile
    );
    assert_eq!(repo.session(session(&first)).profile().unwrap(), profile);
    assert_eq!(
        rpc(
            &repo,
            Some(""),
            "refresh_agent_binding",
            refresh_params(&pending, &first)
        )
        .unwrap_err()
        .code,
        "UNAUTHORIZED"
    );
    let status = call(&repo, "agent_binding", agent.clone());
    assert_eq!(status["state"], "paired");
    assert_eq!(status["bindingId"], pending["bindingId"]);
    assert!(
        status["expires"].as_i64().unwrap()
            > next["session"]["expires"].as_i64().unwrap() + 2_500_000
    );
    let newest = rpc(
        &repo,
        Some(""),
        "refresh_agent_binding",
        refresh_params(&pending, &next),
    )
    .unwrap();
    repo.session(session(&next)).logout().unwrap();
    assert_eq!(
        repo.session(session(&next)).profile().unwrap_err().code,
        "UNAUTHORIZED"
    );
    assert_eq!(repo.session(session(&newest)).profile().unwrap(), profile);
    let http = repo.local().rotate_agent_session(&profile.id).unwrap();
    assert_eq!(
        repo.session(&http.session.token)
            .notify_status("active", None)
            .unwrap()["notificationStatus"],
        "pending"
    );
    for revoked in [&first, &newest] {
        assert_eq!(
            repo.session(session(revoked)).profile().unwrap_err().code,
            "UNAUTHORIZED"
        );
    }
    assert_eq!(
        rpc(
            &repo,
            Some(""),
            "refresh_agent_binding",
            refresh_params(&pending, &newest)
        )
        .unwrap_err()
        .code,
        "UNAUTHORIZED"
    );
    assert_eq!(
        repo.session(&http.session.token).profile().unwrap(),
        profile
    );
    assert_eq!(call(&repo, "agent_binding", agent.clone())["state"], "http");
    repo.local().revoke_agent_session(&profile.id).unwrap();
    assert_eq!(
        repo.session(&http.session.token)
            .profile()
            .unwrap_err()
            .code,
        "UNAUTHORIZED"
    );

    let pending = issue().unwrap();
    let signed = rpc(&repo, Some(""), "pair_agent", pair_params(&pending)).unwrap();
    repo.local().revoke_agent_session(&profile.id).unwrap();
    assert_eq!(
        repo.session(session(&signed)).profile().unwrap_err().code,
        "UNAUTHORIZED"
    );
    assert_eq!(
        rpc(
            &repo,
            Some(""),
            "refresh_agent_binding",
            refresh_params(&pending, &signed)
        )
        .unwrap_err()
        .code,
        "UNAUTHORIZED"
    );
    let pending = issue().unwrap();
    let signed = rpc(&repo, Some(""), "pair_agent", pair_params(&pending)).unwrap();
    repo.local().delete_agent(&profile.id).unwrap();
    assert_eq!(
        repo.session(session(&signed)).profile().unwrap_err().code,
        "UNAUTHORIZED"
    );
    for table in [
        "agent_bindings",
        "agent_binding_sessions",
        "agent_notifications",
    ] {
        assert!(!connection
            .prepare(&format!("SELECT 1 FROM {table}"))
            .unwrap()
            .exists([])
            .unwrap());
    }
}

#[test]
fn pairing_and_refresh_each_allow_one_exchange_across_connections() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    let agent = repo.local().provision_agent("并发配对", None).unwrap();
    let pending = call(&repo, "issue_agent_pairing", json!({"agent":agent.id}));
    let exchange = |action: &str, params: Value| {
        let start = Barrier::new(2);
        let other = open(&dir);
        let call = |repo: &TopicRepository| {
            start.wait();
            rpc(repo, Some(""), action, params.clone())
        };
        let [one, two] = std::thread::scope(|threads| {
            let worker = threads.spawn(|| call(&other));
            [call(&repo), worker.join().unwrap()]
        });
        match (one, two) {
            (Ok(signed), Err(error)) | (Err(error), Ok(signed)) => {
                assert_eq!(error.code, "UNAUTHORIZED");
                signed
            }
            _ => panic!("预期恰有一个成功请求"),
        }
    };
    let paired = exchange("pair_agent", pair_params(&pending));
    let refreshed = exchange("refresh_agent_binding", refresh_params(&pending, &paired));
    for signed in [&paired, &refreshed] {
        assert_eq!(repo.session(session(signed)).profile().unwrap(), agent);
    }
}

#[test]
fn idle_binding_allows_delegation_and_review_until_refresh_expiration() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    repo.local().create_topic(twins()).unwrap();
    let reviewer = repo.local().provision_agent("验收", None).unwrap();
    let worker = repo.local().provision_agent("执行", None).unwrap();
    let pair = |agent: &Profile| {
        let pending = call(&repo, "issue_agent_pairing", json!({"agent":agent.id}));
        let signed = rpc(&repo, Some(""), "pair_agent", pair_params(&pending)).unwrap();
        (pending, signed)
    };
    let (worker_binding, worker_signed) = pair(&worker);
    let (reviewer_binding, reviewer_signed) = pair(&reviewer);
    let connection = repo.connect().unwrap();
    connection
        .execute("UPDATE agent_binding_sessions SET expires=unixepoch()", [])
        .unwrap();
    for signed in [&worker_signed, &reviewer_signed] {
        assert_eq!(
            repo.session(session(signed)).profile().unwrap_err().code,
            "UNAUTHORIZED"
        );
    }
    assert!(repo
        .local()
        .agents()
        .unwrap()
        .iter()
        .all(|entry| entry.has_valid_credential == Some(true)));
    let input = |task, revision| json!({"topic":TOPIC,"task":task,"agent":worker.id,"reviewer":reviewer.id,"expectedRevision":revision});
    let assignment = call(&repo, "delegate", input(FIRST, 1));
    let worker_refreshed = rpc(
        &repo,
        Some(""),
        "refresh_agent_binding",
        refresh_params(&worker_binding, &worker_signed),
    )
    .unwrap();
    let worker_token = Some(session(&worker_refreshed));
    let unregister = |binding: &Value| json!({"bindingId":binding["bindingId"]});
    for token in [None, worker_token] {
        assert_eq!(
            rpc(
                &repo,
                token,
                "unregister_agent",
                unregister(&reviewer_binding)
            )
            .unwrap_err()
            .code,
            "TOPIC_FORBIDDEN"
        );
    }
    assert!(rpc(
        &repo,
        worker_token,
        "unregister_agent",
        json!({"bindingId":worker_binding["bindingId"],"agent":reviewer.id})
    )
    .is_err());
    assert_eq!(
        rpc(
            &repo,
            worker_token,
            "unregister_agent",
            unregister(&worker_binding)
        )
        .unwrap_err()
        .code,
        "TOPIC_INVALID"
    );
    let claimed = rpc(&repo, worker_token, "claim", json!({"id":assignment["id"]})).unwrap();
    rpc(
        &repo,
        worker_token,
        "deliver",
        json!({"id":assignment["id"],"fence":claimed["assignment"]["fence"],"body":"已完成"}),
    )
    .unwrap();
    let reviewer_refreshed = rpc(
        &repo,
        Some(""),
        "refresh_agent_binding",
        refresh_params(&reviewer_binding, &reviewer_signed),
    )
    .unwrap();
    assert_eq!(
        rpc(
            &repo,
            Some(session(&reviewer_refreshed)),
            "unregister_agent",
            unregister(&reviewer_binding)
        )
        .unwrap_err()
        .code,
        "TOPIC_INVALID"
    );
    let accepted = rpc(
        &repo,
        Some(session(&reviewer_refreshed)),
        "accept",
        json!({"id":assignment["id"]}),
    )
    .unwrap();
    assert_eq!(accepted["state"], "completed");
    connection
        .execute(
            "UPDATE agent_bindings SET expires=unixepoch() WHERE agent_id=?1",
            [&reviewer.id],
        )
        .unwrap();
    assert_eq!(
        rpc(&repo, None, "delegate", input(SECOND, 2))
            .unwrap_err()
            .code,
        "TOPIC_FORBIDDEN"
    );
    assert_eq!(
        rpc(
            &repo,
            Some(""),
            "refresh_agent_binding",
            refresh_params(&reviewer_binding, &reviewer_refreshed)
        )
        .unwrap_err()
        .code,
        "UNAUTHORIZED"
    );
    assert_eq!(
        repo.session(session(&reviewer_refreshed))
            .profile()
            .unwrap_err()
            .code,
        "UNAUTHORIZED"
    );
    assert_eq!(
        repo.local()
            .agents()
            .unwrap()
            .into_iter()
            .find(|entry| entry.profile.id == reviewer.id)
            .unwrap()
            .has_valid_credential,
        Some(false)
    );
}

#[test]
fn local_backups_exclude_pairing_credentials_and_restore_keeps_revocation() {
    let dir = tempfile::tempdir().unwrap();
    let store = backup::open(dir.path().into(), Arc::new(std::sync::Mutex::new(()))).unwrap();
    let repo = &store.repo;
    repo.local().create_topic(twins()).unwrap();
    let agent = repo.local().provision_agent("备份隔离", None).unwrap();
    let pending = call(repo, "issue_agent_pairing", json!({"agent":agent.id}));
    let signed = rpc(repo, Some(""), "pair_agent", pair_params(&pending)).unwrap();
    let backup = store.manual().unwrap();
    let path = dir
        .path()
        .join(format!("topics/backups/{}.sqlite3", backup.id));
    let snapshot = Connection::open(path).unwrap();
    assert!(!snapshot.prepare(
        "SELECT 1 FROM sqlite_schema WHERE name IN ('agent_bindings','agent_binding_sessions','active_agent_connections')",
    ).unwrap().exists([]).unwrap());

    repo.local().revoke_agent_session(&agent.id).unwrap();
    store.restore(&backup.id).unwrap();
    assert_eq!(
        call(repo, "agent_binding", json!({"agent":agent.id}))["state"],
        "none"
    );
    assert_eq!(
        repo.session(session(&signed)).profile().unwrap_err().code,
        "UNAUTHORIZED"
    );
    assert_eq!(
        rpc(
            repo,
            Some(""),
            "refresh_agent_binding",
            refresh_params(&pending, &signed)
        )
        .unwrap_err()
        .code,
        "UNAUTHORIZED"
    );
}
