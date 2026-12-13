use super::*;
use crate::topics::rpc::{Identity, Rpc};
use serde_json::Value;
use std::{
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};

fn pull(revision: u64, event: Option<u64>, wait: u64) -> Rpc {
    Rpc::parse(json!({"action":"collab_pull","params":{
        "topic":TOPIC,"deviceId":"tab","afterRevision":revision,"afterEvent":event,"waitMs":wait
    }}))
    .unwrap()
}

fn presence(revision: u64, anchor: usize, head: usize) -> Rpc {
    Rpc::parse(json!({"action":"collab_presence","params":{
        "topic":TOPIC,"deviceId":"tab","revision":revision,"anchor":anchor,"head":head
    }}))
    .unwrap()
}

fn wait_for_poll(repo: &TopicRepository) {
    let until = Instant::now() + Duration::from_secs(5);
    while repo.collab.waiter_count() == 0 {
        assert!(Instant::now() < until, "长轮询未进入等待");
        thread::sleep(Duration::from_millis(5));
    }
}

fn paired(repo: &TopicRepository) -> Credential {
    let code = repo.local().pairing_code().unwrap();
    repo.pair(&code.token).unwrap().session
}

#[test]
fn paired_sessions_isolate_identical_device_ids_and_expire_stale_selections() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    let mut initial = twins();
    initial.text = "🌏甲".into();
    initial.anchors.clear();
    repo.local().create_topic(initial).unwrap();
    let a = paired(&repo);
    let b = paired(&repo);
    let snapshot = || pull(1, None, 0).execute(&repo, repo.local()).unwrap();
    let publish =
        |token: &str, anchor, head| presence(1, anchor, head).execute(&repo, repo.session(token));
    assert_eq!(publish(&a.token, 0, 1).unwrap_err().code, "TOPIC_INVALID");
    assert_eq!(publish(&a.token, 4, 2).unwrap_err().code, "TOPIC_INVALID");
    assert!(Rpc::parse(json!({"action":"collab_presence","params":{
        "topic":TOPIC,"deviceId":"tab","revision":1,"anchor":2,"head":0,"profile":{"id":"local"}
    }}))
    .is_err());
    publish(&a.token, 2, 0).unwrap();
    publish(&b.token, 3, 2).unwrap();
    let both = snapshot();
    let cursors = both["presence"].as_array().unwrap();
    assert_eq!(cursors.len(), 2);
    assert_ne!(cursors[0]["instanceId"], cursors[1]["instanceId"]);
    assert_eq!(cursors[0]["profile"]["id"], LOCAL_ACTOR);
    let from_b = pull(1, None, 0)
        .execute(&repo, repo.session(&b.token))
        .unwrap();
    assert_eq!(from_b["presence"], json!([cursors[0]]));
    assert_eq!(from_b["presence"][0]["anchor"], 2);
    assert_eq!(from_b["presence"][0]["head"], 0);
    repo.session(&a.token).logout().unwrap();
    assert_eq!(snapshot()["presence"], json!([cursors[1]]));
    repo.local().revoke(&b.info.id).unwrap();
    assert_eq!(snapshot()["presence"], json!([]));
    assert_eq!(publish(&b.token, 0, 0).unwrap_err().code, "UNAUTHORIZED");
    let c = paired(&repo);
    publish(&c.token, 0, 0).unwrap();
    Rpc::parse(json!({"action":"collab_leave","params":{"topic":TOPIC,"deviceId":"tab"}}))
        .unwrap()
        .execute(&repo, repo.session(&c.token))
        .unwrap();
    assert_eq!(snapshot()["presence"], json!([]));
    publish(&c.token, 0, 0).unwrap();
    repo.local().save_topic(save(1, OP, "更改")).unwrap();
    assert_eq!(snapshot()["presence"], json!([]));
    assert_eq!(publish(&c.token, 0, 0).unwrap_err().code, "TOPIC_CONFLICT");
}

#[test]
fn embedded_poll_observes_direct_saves_anchor_swaps_and_restore_without_blocking_it() {
    let dir = tempfile::tempdir().unwrap();
    let store = backup::open(dir.path().into(), Arc::new(Mutex::new(()))).unwrap();
    let repo = &store.repo;
    let initial = repo.local().create_topic(twins()).unwrap();
    let backup = store.manual().unwrap();
    let poll = |revision| {
        let start = pull(revision, None, 0)
            .embedded(&store, Identity::Local)
            .unwrap();
        assert!(start.get("document").is_none());
        let event = start["event"].as_u64().unwrap();
        assert!(event < (1_u64 << 53));
        let store = Arc::clone(&store);
        let handle = thread::spawn(move || {
            pull(revision, Some(event), 5000)
                .embedded(&store, Identity::Local)
                .unwrap()
        });
        wait_for_poll(repo);
        handle
    };
    let handle = poll(1);
    let mut swap = save(1, OP, &initial.text);
    swap.anchors = initial.anchors;
    swap.anchors[0].id = SECOND.into();
    swap.anchors[1].id = FIRST.into();
    repo.save_topic(LOCAL_ACTOR, swap.clone()).unwrap();
    let update = handle.join().unwrap();
    assert_eq!(update["document"]["anchors"][0]["id"], SECOND);
    assert_eq!(update["revision"], 2);
    repo.local().save_topic(swap).unwrap();
    let same = pull(2, update["event"].as_u64(), 10)
        .embedded(&store, Identity::Local)
        .unwrap();
    assert_eq!(same["changed"], false);
    assert!(same.get("document").is_none());
    let handle = poll(2);
    repo.update_topic(LOCAL_ACTOR, archive(2)).unwrap();
    let archived = handle.join().unwrap();
    assert_eq!(archived["document"]["name"], "新名");
    assert_eq!(archived["document"]["archived"], true);
    let handle = poll(3);
    store.restore(&backup.id).unwrap();
    let restored = handle.join().unwrap();
    assert_eq!(restored["document"]["archived"], false);
    assert_eq!(restored["document"]["anchors"][0]["id"], FIRST);
    assert_eq!(restored["revision"], 4);
    assert_eq!(repo.collab.waiter_count(), 0);
}

#[test]
fn member_changes_and_revocation_interrupt_active_polls_without_document_updates() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    repo.local().create_topic(twins()).unwrap();
    let invite = repo.local().invite().unwrap();
    let user = repo
        .register(&invite.token, "共享成员", "temporary-password", None)
        .unwrap();
    let token = &user.session.token;
    let role = |value| {
        repo.local()
            .set_member(TOPIC, &user.profile.id, value)
            .unwrap()
    };
    let request = || pull(1, None, 0).execute(&repo, repo.session(token));
    assert_eq!(request().unwrap_err().code, "TOPIC_FORBIDDEN");
    let agent = repo.local().create_agent("助手", None).unwrap();
    assert_eq!(
        pull(0, None, 0)
            .execute(&repo, repo.session(&agent.session.token))
            .unwrap_err()
            .code,
        "TOPIC_FORBIDDEN"
    );
    role(Some(TopicRole::Editor));
    let poll = |start: Value| {
        let clone = repo.clone();
        let token = token.clone();
        let handle = thread::spawn(move || {
            pull(1, start["event"].as_u64(), 5000).execute(&clone, clone.session(&token))
        });
        wait_for_poll(&repo);
        handle
    };
    let handle = poll(request().unwrap());
    role(Some(TopicRole::Viewer));
    let viewer = handle.join().unwrap().unwrap();
    assert_eq!(viewer["role"], "viewer");
    assert!(viewer.get("document").is_none());
    presence(1, 2, 3)
        .execute(&repo, repo.session(token))
        .unwrap();
    let peers = || pull(1, None, 0).execute(&repo, repo.local()).unwrap()["presence"].clone();
    assert_eq!(peers()[0]["profile"]["id"], user.profile.id);
    let handle = poll(viewer);
    role(None);
    assert_eq!(handle.join().unwrap().unwrap_err().code, "TOPIC_FORBIDDEN");
    assert_eq!(peers(), json!([]));
    role(Some(TopicRole::Viewer));
    assert_eq!(peers(), json!([]));
    let handle = poll(request().unwrap());
    repo.session(token).logout().unwrap();
    assert_eq!(handle.join().unwrap().unwrap_err().code, "UNAUTHORIZED");
    assert_eq!(repo.collab.waiter_count(), 0);
}

#[test]
fn standalone_restarts_resync_presence_and_activity_survives_without_revision_changes() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("standalone.sqlite3");
    let start =
        || TopicRepository::open_standalone(&path, "独立用户", "temporary-password").unwrap();
    let repo = start();
    let token = repo
        .login("独立用户", "temporary-password")
        .unwrap()
        .session
        .token;
    let call = |repo: &TopicRepository, rpc: Rpc| rpc.execute(repo, repo.session(&token)).unwrap();
    call(
        &repo,
        Rpc::parse(json!({"action":"create_topic","params":{"input":twins()}})).unwrap(),
    );
    let first = call(&repo, pull(0, None, 0));
    assert_eq!(first["document"]["id"], TOPIC);
    assert_eq!(first["role"], "owner");
    let event = first["event"].as_u64();
    let clone = repo.clone();
    let other_token = token.clone();
    let handle = thread::spawn(move || {
        pull(1, event, 5000)
            .execute(&clone, clone.session(&other_token))
            .unwrap()
    });
    wait_for_poll(&repo);
    repo.write(|tx| crate::topics::collab::touch(tx, TOPIC))
        .unwrap();
    let activity = handle.join().unwrap();
    assert_eq!(activity["changed"], true);
    assert!(activity.get("document").is_none());
    let event = activity["event"].as_u64();
    let paired = repo
        .pair(&repo.session(&token).pairing_code().unwrap().token)
        .unwrap();
    presence(1, 0, 1)
        .execute(&repo, repo.session(&paired.session.token))
        .unwrap();
    assert_eq!(
        call(&repo, pull(1, event, 0))["presence"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    drop(repo);
    let repo = start();
    let reset = call(&repo, pull(1, event, 5000));
    assert_eq!(reset["changed"], true);
    assert_eq!(reset["presence"], json!([]));
    assert!(reset.get("document").is_none());
    assert_eq!(call(&repo, pull(99, None, 0))["document"]["id"], TOPIC);
}
