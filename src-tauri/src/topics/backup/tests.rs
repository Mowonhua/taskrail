use super::*;
use crate::topics::{rpc::Rpc, CreateTopic, SaveTopic, LOCAL_ACTOR};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::json;

const ID: &str = "8473139f-c3a4-4246-9aac-4202c4365368";

fn store() -> (tempfile::TempDir, Arc<LocalStore>) {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path().to_owned(), Arc::new(Mutex::new(()))).unwrap();
    store
        .repo
        .create_topic(
            LOCAL_ACTOR,
            CreateTopic {
                id: ID.into(),
                name: "记录".into(),
                icon: None,
                text: "一".into(),
                anchors: vec![],
            },
        )
        .unwrap();
    (dir, store)
}

fn edit(store: &LocalStore) {
    store
        .repo
        .save_topic(
            LOCAL_ACTOR,
            SaveTopic {
                id: ID.into(),
                expected_revision: 1,
                operation_id: "f7e71fac-27bb-4994-b563-1a1c8ef8684c".into(),
                text: "二".into(),
                anchors: vec![],
            },
        )
        .unwrap();
}

fn attach_image(store: &LocalStore, bytes: &[u8]) -> (canvas_assets::CanvasAsset, String) {
    let receipt = Rpc::parse(json!({"action":"put_topic_asset","params":{
        "topic":ID,"id":storage::fingerprint(bytes),"uploadId":uuid::Uuid::new_v4().to_string(),
        "mimeType":"image/jpeg","size":bytes.len(),"offset":0,"base64":STANDARD.encode(bytes)
    }}))
    .unwrap()
    .execute(&store.repo, store.repo.local())
    .unwrap();
    let asset: canvas_assets::CanvasAsset =
        serde_json::from_value(receipt["asset"].clone()).unwrap();
    let canvas = json!({
        "id":"画布","title":"图片","version":1,"elements":[],"files":{"original":asset}
    });
    let text = format!("一\n\n~~~canvas\n{canvas}\n~~~");
    let conn = store.repo.connect().unwrap();
    conn.execute("UPDATE topics SET text=?1 WHERE id=?2", [text.as_str(), ID])
        .unwrap();
    (asset, text)
}

#[test]
fn archive_policy_round_trips_and_older_snapshots_restore_permanent_retention() {
    let (_dir, store) = store();
    let conn = store.repo.connect().unwrap();
    conn.execute_batch("DROP TABLE topic_archive").unwrap();
    let old = store.manual().unwrap();
    conn.execute_batch(include_str!("../schema.sql")).unwrap();
    let owner = store.repo.local();
    owner.set_archive_retention(ID, 90).unwrap();
    let backup = store.manual().unwrap();
    store.restore(&old.id).unwrap();
    assert_eq!(owner.archive_settings(ID).unwrap().days, 0);
    store.restore(&backup.id).unwrap();
    assert_eq!(owner.archive_settings(ID).unwrap().days, 90);
}

#[test]
fn wal_snapshot_preserves_local_data_and_safety_copy_without_credentials() {
    let (dir, store) = store();
    let reader = store.repo.connect().unwrap();
    reader
        .execute_batch("BEGIN; SELECT * FROM topics;")
        .unwrap();
    let conn = store.repo.connect().unwrap();
    conn.execute_batch(
        "CREATE TABLE comments(topic_id TEXT PRIMARY KEY, body TEXT);
         CREATE TABLE delegations(topic_id TEXT PRIMARY KEY, state TEXT);
         CREATE TABLE sessions(secret TEXT);
         INSERT INTO comments SELECT id,'留言' FROM topics;
         INSERT INTO delegations SELECT id,'待验收' FROM topics;
         INSERT INTO sessions VALUES ('private-session');
         UPDATE topics SET name='WAL 修改';",
    )
    .unwrap();
    let document = dir.path().join("topics/local.sqlite3");
    let jpeg = [255, 216, 255, 1];
    let (asset, text) = attach_image(&store, &jpeg);
    let config = dir.path().join("config.json");
    let view = json!({"mode":"todo","cursor":5,"scrollTop":20,"folded":["清单"]});
    let mut theme: Value =
        serde_json::from_str(include_str!("../../../../themes/liquid-glass.json")).unwrap();
    theme["id"] = json!("custom-glass");
    theme["name"] = json!("明 / 暗");
    storage::save_json(
        &config,
        &json!({
            "projects":[{"path":"C:/private-project.md"}],
            "preferences":{"theme":"dark", "token":"private-token", "fontFamily":"C:/private-font"},
            "projectViews":{(ID):view}, "customThemes":[theme], "account":{"key":"private-key"}
        }),
    )
    .unwrap();
    let backup = store.manual().unwrap();
    let path = store
        .directory()
        .unwrap()
        .join(format!("{}.sqlite3", backup.id));
    assert_eq!(fs::metadata(&path).unwrap().len(), backup.size);
    assert!(!String::from_utf8_lossy(&fs::read(path).unwrap()).contains("private-"));
    edit(&store);
    conn.execute_batch(
        "DELETE FROM comments; DELETE FROM delegations; UPDATE sessions SET secret='new';",
    )
    .unwrap();
    fs::remove_file(dir.path().join("topics").join(&asset.path)).unwrap();
    storage::save_json(
        &config,
        &json!({
            "projects":[{"path":"C:/keep.md"}],
            "preferences":{"theme":"light","token":"keep"}, "account":{"key":"keep"}
        }),
    )
    .unwrap();
    store.restore(&backup.id).unwrap();
    let doc = store.repo.read_topic(LOCAL_ACTOR, ID).unwrap();
    assert_eq!(
        (
            doc.summary.name.as_str(),
            doc.text.as_str(),
            doc.summary.revision
        ),
        ("WAL 修改", text.as_str(), 3)
    );
    assert_eq!(canvas_assets::read(&document, &asset).unwrap(), jpeg);
    assert_eq!(
        store.config().unwrap().unwrap(),
        json!({
            "projects":[{"path":"C:/keep.md"}],
            "preferences":{"theme":"dark","token":"keep"}, "account":{"key":"keep"},
            "projectViews":{(ID):view}, "customThemes":[theme]
        })
    );
    let row: (String, String, String) = conn
        .query_row(
            "SELECT body,state,secret FROM comments,delegations,sessions",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(row, ("留言".into(), "待验收".into(), "new".into()));
    let safety = store
        .list()
        .unwrap()
        .into_iter()
        .find(|b| b.id != backup.id)
        .unwrap();
    assert!(!safety.automatic);
    store.restore(&safety.id).unwrap();
    assert_eq!(store.repo.read_topic(LOCAL_ACTOR, ID).unwrap().text, "二");
    assert_eq!(
        store.config().unwrap().unwrap()["preferences"]["theme"],
        "light"
    );
    assert_eq!(canvas_assets::read(&document, &asset).unwrap(), jpeg);
}

#[test]
fn invalid_id_corruption_and_failed_transaction_keep_live_data() {
    let (_dir, store) = store();
    let backup = store.manual().unwrap();
    edit(&store);
    let before = store.repo.read_topic(LOCAL_ACTOR, ID).unwrap();
    let conn = store.repo.connect().unwrap();
    conn.execute_batch(
        "CREATE TRIGGER fail BEFORE INSERT ON topics BEGIN SELECT RAISE(ABORT,'failure'); END;",
    )
    .unwrap();
    assert_eq!(store.restore(&backup.id).unwrap_err().code, "TOPIC_STORAGE");
    assert_eq!(store.repo.read_topic(LOCAL_ACTOR, ID).unwrap(), before);
    assert_eq!(store.list().unwrap().len(), 2);
    conn.execute_batch("DROP TRIGGER fail").unwrap();
    assert_eq!(store.restore("../local").unwrap_err().code, "TOPIC_INVALID");
    fs::write(
        store
            .directory()
            .unwrap()
            .join(format!("{}.sqlite3", backup.id)),
        b"corrupt",
    )
    .unwrap();
    assert_eq!(store.restore(&backup.id).unwrap_err().code, "TOPIC_INVALID");
    assert_eq!(store.repo.read_topic(LOCAL_ACTOR, ID).unwrap(), before);
}

#[test]
fn changed_columns_and_in_flight_restore_cannot_overwrite_newer_edits() {
    let (_dir, store) = store();
    let conn = store.repo.connect().unwrap();
    conn.execute_batch("CREATE TABLE comments(topic_id TEXT, body TEXT)")
        .unwrap();
    let backup = store.manual().unwrap();
    edit(&store);
    conn.execute_batch("ALTER TABLE comments RENAME COLUMN body TO content")
        .unwrap();
    assert_eq!(store.restore(&backup.id).unwrap_err().code, "TOPIC_INVALID");
    let _restoring = store.writers.write().unwrap();
    let stale = store.mutate(|repo| repo.delete_topic(LOCAL_ACTOR, ID, 2));
    assert_eq!(stale.unwrap_err().code, "TOPIC_LOCKED");
    assert_eq!(store.repo.read_topic(LOCAL_ACTOR, ID).unwrap().text, "二");
}

#[test]
fn restoring_an_older_snapshot_does_not_release_task_ids_to_other_topics() {
    let (_dir, store) = store();
    let snapshot = store.manual().unwrap();
    let local = store.repo.local();
    let task = uuid::Uuid::new_v4().to_string();
    let input = |id| CreateTopic {
        id,
        name: "清单".into(),
        icon: None,
        text: "- [ ] A".into(),
        anchors: vec![TaskAnchor {
            id: task.clone(),
            from: 0,
            marker: 2,
            to: 7,
            parent_id: None,
        }],
    };
    local
        .create_topic(input(uuid::Uuid::new_v4().to_string()))
        .unwrap();
    store.restore(&snapshot.id).unwrap();
    assert_eq!(
        local
            .create_topic(input(uuid::Uuid::new_v4().to_string()))
            .unwrap_err()
            .code,
        "TOPIC_INVALID"
    );
}

#[test]
fn rotation_only_expires_automatic_snapshots_after_success() {
    let (_dir, store) = store();
    let manual = store.manual().unwrap();
    for day in 1..=8 {
        store.automatic(day * DAY).unwrap();
    }
    store.automatic(8 * DAY + 1).unwrap();
    let backups = store.list().unwrap();
    assert_eq!(backups.len(), 8);
    assert_eq!(backups[0].id, manual.id);
    assert_eq!(backups.last().unwrap().created_at, 2 * DAY);
    let (asset, _) = attach_image(&store, &[255, 216, 255, 1]);
    fs::write(store.root.join("topics").join(asset.path), b"broken").unwrap();
    assert!(store.automatic(9 * DAY).is_err());
    assert_eq!(store.list().unwrap().len(), 8);
}
