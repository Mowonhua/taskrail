use super::*;
use rusqlite::Connection;
use serde_json::json;
use std::sync::{Arc, Barrier};
use tempfile::TempDir;

mod agent_bindings;
mod assets;
mod assignments;
mod authorization;
mod collab;

const TOPIC: &str = "8473139f-c3a4-4246-9aac-4202c4365368";
const OTHER: &str = "8473139f-c3a4-4246-9aac-4202c4365369";
const FIRST: &str = "0deb9d15-8453-49d6-8168-3f16ea3c27fc";
const SECOND: &str = "f36579b0-327e-4914-a3fb-d7b614d53870";
const OP: &str = "f7e71fac-27bb-4994-b563-1a1c8ef8684c";
const NEXT: &str = "5d144f4a-3792-4a4d-a137-f9069793e16b";

fn open(dir: &TempDir) -> TopicRepository {
    TopicRepository::open(dir.path().join("topics.sqlite3")).unwrap()
}

fn twins() -> CreateTopic {
    serde_json::from_value(json!({
        "id": TOPIC, "name": "项目", "text": "- [ ] 同\n- [ ] 同",
        "anchors": [
            {"id":FIRST,"from":0,"marker":2,"to":7,"parentId":null},
            {"id":SECOND,"from":8,"marker":10,"to":15,"parentId":null}
        ]
    }))
    .unwrap()
}

fn save(revision: u64, operation: &str, text: &str) -> SaveTopic {
    SaveTopic {
        id: TOPIC.into(),
        expected_revision: revision,
        operation_id: operation.into(),
        text: text.into(),
        anchors: vec![],
    }
}

fn archive(revision: u64) -> UpdateTopic {
    UpdateTopic {
        id: TOPIC.into(),
        expected_revision: revision,
        name: "新名".into(),
        icon: Some(Some("emoji:🌏".into())),
        archived: true,
    }
}

#[test]
fn update_icon_distinguishes_omission_null_and_value() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    let mut input = twins();
    input.icon = Some("emoji:🌏".into());
    repo.create_topic(LOCAL_ACTOR, input).unwrap();
    let update = |revision, icon| {
        let mut value = json!({
            "id": TOPIC, "expectedRevision": revision, "name": "改名", "archived": true
        });
        if let Some(icon) = icon {
            value["icon"] = icon;
        }
        repo.update_topic(LOCAL_ACTOR, commands::decode(value)?)
    };
    let renamed = update(1, None).unwrap();
    assert_eq!(renamed.icon.as_deref(), Some("emoji:🌏"));
    assert_eq!(
        update(1, Some(json!(null))).unwrap_err().code,
        "TOPIC_CONFLICT"
    );
    assert_eq!(
        repo.read_topic(LOCAL_ACTOR, TOPIC).unwrap().summary,
        renamed
    );
    assert_eq!(update(2, Some(json!(null))).unwrap().icon, None);
    assert_eq!(
        update(3, Some(json!(" "))).unwrap_err().code,
        "TOPIC_INVALID"
    );
    let changed = update(3, Some(json!("lucide:star"))).unwrap();
    assert_eq!(changed.icon.as_deref(), Some("lucide:star"));
    assert_eq!(changed.revision, 4);
    assert_eq!(
        open(&dir).read_topic(LOCAL_ACTOR, TOPIC).unwrap().summary,
        changed
    );
}

#[test]
fn identity_only_move_and_retry_survive_restart_and_later_edits() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    let doc = repo.create_topic(LOCAL_ACTOR, twins()).unwrap();
    let mut swapped = save(1, OP, &doc.text);
    swapped.anchors = doc.anchors;
    swapped.anchors[0].id = SECOND.into();
    swapped.anchors[1].id = FIRST.into();
    let moved = repo.save_topic(LOCAL_ACTOR, swapped.clone()).unwrap();
    assert_eq!(moved.summary.revision, 2);
    assert_eq!(moved.anchors[0].id, SECOND);
    assert_eq!(
        repo.update_topic(LOCAL_ACTOR, archive(1)).unwrap_err().code,
        "TOPIC_CONFLICT"
    );
    let updated = repo.update_topic(LOCAL_ACTOR, archive(2)).unwrap();
    assert_eq!(updated.revision, 3);
    let repo = open(&dir);
    assert_eq!(repo.save_topic(LOCAL_ACTOR, swapped).unwrap(), moved);
    assert_eq!(
        repo.save_topic(LOCAL_ACTOR, save(1, OP, "不同请求"))
            .unwrap_err()
            .code,
        "TOPIC_INVALID"
    );
    let current = repo.read_topic(LOCAL_ACTOR, TOPIC).unwrap();
    assert_eq!(current.summary, updated);
    assert_eq!(current.anchors, moved.anchors);
    let json = serde_json::to_value(current).unwrap();
    assert_eq!(json["archived"], true);
    assert_eq!(json["anchors"][0]["parentId"], json!(null));
    assert_eq!(json["revision"], 3);
}

#[test]
fn archived_body_and_operation_replay_require_owner() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    repo.create_topic("alice", twins()).unwrap();
    let input = save(
        1,
        OP,
        "正文\n\n# 归档\n<!-- taskrail:archive -->\n\n私人笔记",
    );
    repo.save_topic("alice", input.clone()).unwrap();
    repo.update_topic("alice", archive(2)).unwrap();
    assert!(repo.list_topics(LOCAL_ACTOR).unwrap().is_empty());
    assert!(repo.list_topics("alice").unwrap()[0].archived);
    for actor in [LOCAL_ACTOR, "bob", ""] {
        assert_eq!(
            repo.read_topic(actor, TOPIC).unwrap_err().code,
            "TOPIC_FORBIDDEN"
        );
        assert_eq!(
            repo.save_topic(actor, input.clone()).unwrap_err().code,
            "TOPIC_FORBIDDEN"
        );
        assert_eq!(
            repo.update_topic(actor, archive(3)).unwrap_err().code,
            "TOPIC_FORBIDDEN"
        );
        assert_eq!(
            repo.delete_topic(actor, TOPIC, 3).unwrap_err().code,
            "TOPIC_FORBIDDEN"
        );
    }
    assert_eq!(repo.read_topic("alice", TOPIC).unwrap().text, input.text);
}

#[test]
fn retired_ids_can_be_undone_but_never_reassigned() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    let doc = repo.create_topic(LOCAL_ACTOR, twins()).unwrap();
    let removed = save(1, OP, "");
    repo.save_topic(LOCAL_ACTOR, removed.clone()).unwrap();
    let other = || CreateTopic {
        id: OTHER.into(),
        ..twins()
    };
    assert_eq!(
        repo.create_topic(LOCAL_ACTOR, other()).unwrap_err().code,
        "TOPIC_INVALID"
    );
    let mut undo = save(2, NEXT, &doc.text);
    undo.anchors = doc.anchors;
    repo.save_topic(LOCAL_ACTOR, undo).unwrap();
    assert_eq!(
        repo.delete_topic(LOCAL_ACTOR, TOPIC, 2).unwrap_err().code,
        "TOPIC_CONFLICT"
    );
    repo.delete_topic(LOCAL_ACTOR, TOPIC, 3).unwrap();
    let repo = open(&dir);
    assert!(repo.list_topics(LOCAL_ACTOR).unwrap().is_empty());
    assert_eq!(
        repo.read_topic(LOCAL_ACTOR, TOPIC).unwrap_err().code,
        "TOPIC_NOT_FOUND"
    );
    assert_eq!(
        repo.save_topic(LOCAL_ACTOR, removed).unwrap_err().code,
        "TOPIC_NOT_FOUND"
    );
    assert_eq!(
        repo.create_topic(LOCAL_ACTOR, twins()).unwrap_err().code,
        "TOPIC_EXISTS"
    );
    assert_eq!(
        repo.create_topic(LOCAL_ACTOR, other()).unwrap_err().code,
        "TOPIC_INVALID"
    );
}

#[test]
fn only_one_concurrent_writer_can_advance_a_revision() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    repo.create_topic(LOCAL_ACTOR, twins()).unwrap();
    let barrier = Arc::new(Barrier::new(2));
    let writers = [OP, NEXT].map(|operation| {
        let repo = open(&dir);
        let barrier = barrier.clone();
        std::thread::spawn(move || {
            barrier.wait();
            repo.save_topic(LOCAL_ACTOR, save(1, operation, operation))
        })
    });
    let mut results = writers.map(|writer| writer.join().unwrap());
    results.sort_by_key(Result::is_err);
    assert_eq!(results[1].as_ref().unwrap_err().code, "TOPIC_CONFLICT");
    assert_eq!(
        results[0].as_ref().unwrap(),
        &repo.read_topic(LOCAL_ACTOR, TOPIC).unwrap()
    );
}

#[test]
fn failed_log_write_rolls_back_document_and_identity() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    let doc = repo
        .create_topic(
            LOCAL_ACTOR,
            CreateTopic {
                text: "原文".into(),
                anchors: vec![],
                ..twins()
            },
        )
        .unwrap();
    let conn = Connection::open(dir.path().join("topics.sqlite3")).unwrap();
    conn.execute_batch(
        "CREATE TRIGGER fail BEFORE INSERT ON topic_operations
        WHEN NEW.kind='save' BEGIN SELECT RAISE(ABORT,'rollback'); END;",
    )
    .unwrap();
    let input = SaveTopic {
        anchors: twins().anchors,
        ..save(1, OP, &twins().text)
    };
    assert_eq!(
        repo.save_topic(LOCAL_ACTOR, input).unwrap_err().code,
        "TOPIC_STORAGE"
    );
    assert_eq!(repo.read_topic(LOCAL_ACTOR, TOPIC).unwrap(), doc);
    repo.create_topic(
        LOCAL_ACTOR,
        CreateTopic {
            id: OTHER.into(),
            ..twins()
        },
    )
    .unwrap();
}

#[test]
fn lezer_utf16_parent_through_plain_list_and_invalid_boundaries() {
    let text = "🎵\n\n- [ ] 父\n  - 普通\n    - [X] 🌏";
    let anchors: Vec<TaskAnchor> = serde_json::from_value(json!([
        {"id":FIRST,"from":4,"marker":6,"to":31,"parentId":null},
        {"id":SECOND,"from":23,"marker":25,"to":31,"parentId":FIRST}
    ]))
    .unwrap();
    anchors::validate(text, &anchors).unwrap();
    for mutate in [
        |a: &mut Vec<TaskAnchor>| a[1].to -= 1,
        |a: &mut Vec<TaskAnchor>| a[1].marker += 1,
        |a: &mut Vec<TaskAnchor>| a[0].from = 1,
        |a: &mut Vec<TaskAnchor>| a[1].parent_id = None,
        |a: &mut Vec<TaskAnchor>| a[1].id = FIRST.into(),
        |a: &mut Vec<TaskAnchor>| a.swap(0, 1),
        |a: &mut Vec<TaskAnchor>| a.clear(),
    ] {
        let mut bad = anchors.clone();
        mutate(&mut bad);
        assert_eq!(
            anchors::validate(text, &bad).unwrap_err().code,
            "TOPIC_INVALID"
        );
    }
}

#[test]
fn lezer_ordered_list_and_quote_keep_lazy_continuations() {
    let text = "# 标题\n2. [ ] b\n- \n\n> - [X] a\n    - [ ] b";
    let anchors: Vec<TaskAnchor> = serde_json::from_value(json!([
        {"id":FIRST,"from":5,"marker":8,"to":16,"parentId":null},
        {"id":SECOND,"from":20,"marker":22,"to":39,"parentId":null}
    ]))
    .unwrap();
    anchors::validate(text, &anchors).unwrap();
}

#[test]
fn incomplete_marker_fences_math_and_indented_code_are_not_tasks() {
    let text = "- [ ]\n\n~~~md\n- [ ] code\n~~~\n\n$$\n- [ ] math\n$$\n\n    - [ ] code";
    anchors::validate(text, &[]).unwrap();
    anchors::validate("<div>示例</div>\n- [ ] hidden", &[]).unwrap();
    let mut fake = twins().anchors.remove(0);
    fake.from = text.find("- [ ] code").unwrap();
    fake.marker = fake.from + 2;
    fake.to = fake.from + 10;
    assert_eq!(
        anchors::validate(text, &[fake]).unwrap_err().code,
        "TOPIC_INVALID"
    );
}
