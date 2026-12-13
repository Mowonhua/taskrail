use super::*;
use crate::{
    storage::fingerprint,
    topics::rpc::{Identity, Rpc},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value;
use std::sync::Mutex;

const JPEG: &[u8] = &[255, 216, 255, 1, 2, 3];

fn put(topic: &str, offset: usize, bytes: &[u8]) -> Rpc {
    Rpc::parse(json!({"action":"put_topic_asset","params":{
        "topic":topic,"id":fingerprint(JPEG),"uploadId":OP,"mimeType":"image/jpeg",
        "size":JPEG.len(),"offset":offset,"base64":STANDARD.encode(bytes)
    }}))
    .unwrap()
}

fn read(topic: &str) -> Rpc {
    Rpc::parse(json!({"action":"read_topic_asset","params":{"topic":topic,"id":fingerprint(JPEG)}}))
        .unwrap()
}

fn canvas(asset: &Value) -> String {
    let document = json!({
        "version":1,"id":"画布","title":"预览","elements":[
            {"id":"1","type":"image","x":0,"y":0,"height":1,"width":1,"fileId":"original"}
        ],"files":{"original":asset}
    });
    format!("~~~canvas\r\n{document}\r\n~~~")
}

#[test]
fn local_backup_requires_upload_and_reference_and_restores_each_topic_grant() {
    let dir = tempfile::tempdir().unwrap();
    let store = backup::open(dir.path().into(), Arc::new(Mutex::new(()))).unwrap();
    let repo = &store.repo;
    let guest = repo
        .register(
            &repo.local().invite().unwrap().token,
            "另一账户",
            "isolated-test-password",
            None,
        )
        .unwrap();
    let user = repo.session(&guest.session.token);
    user.create_topic(twins()).unwrap();
    let asset = put(TOPIC, 0, JPEG)
        .execute(repo, repo.session(&guest.session.token))
        .unwrap()["asset"]
        .clone();
    let source = canvas(&asset);
    user.save_topic(save(1, OP, &source)).unwrap();
    let create = |id: &str, text: &str| {
        repo.local()
            .create_topic(CreateTopic {
                id: id.into(),
                text: text.into(),
                anchors: vec![],
                ..twins()
            })
            .unwrap();
    };
    create(OTHER, &source);
    let backup = || {
        let id = store.manual().unwrap().id;
        let path = dir.path().join(format!("topics/backups/{id}.sqlite3"));
        let count: i64 = Connection::open(&path)
            .unwrap()
            .query_row("SELECT count(*) FROM images", [], |row| row.get(0))
            .unwrap();
        (id, path, count)
    };
    assert_eq!(backup().2, 0);
    assert_eq!(
        read(OTHER).execute(repo, repo.local()).unwrap_err().code,
        "TOPIC_FORBIDDEN"
    );
    create(FIRST, "未发布图片");
    put(FIRST, 0, JPEG).execute(repo, repo.local()).unwrap();
    assert_eq!(backup().2, 0);
    create(SECOND, &source);
    for id in [OTHER, SECOND] {
        put(id, 0, JPEG).execute(repo, repo.local()).unwrap();
    }
    let (id, path, count) = backup();
    assert_eq!(count, 1);
    let fresh = tempfile::tempdir().unwrap();
    let restored = backup::open(fresh.path().into(), Arc::new(Mutex::new(()))).unwrap();
    let backups = fresh.path().join("topics/backups");
    std::fs::create_dir_all(&backups).unwrap();
    std::fs::copy(path, backups.join(format!("{id}.sqlite3"))).unwrap();
    restored.restore(&id).unwrap();
    let paired = restored
        .repo
        .pair(&restored.repo.local().pairing_code().unwrap().token)
        .unwrap();
    for id in [OTHER, SECOND] {
        let data = read(id)
            .execute(&restored.repo, restored.repo.session(&paired.session.token))
            .unwrap();
        assert_eq!(data["base64"], STANDARD.encode(JPEG));
    }
    assert_eq!(
        read(TOPIC).execute(repo, user).unwrap()["base64"],
        STANDARD.encode(JPEG)
    );
}

#[test]
fn restarting_does_not_grant_directory_images_without_an_actual_upload() {
    let dir = tempfile::tempdir().unwrap();
    let original = TopicRepository::open(dir.path().join("topics/local.sqlite3")).unwrap();
    let asset = crate::canvas_assets::put(&original.path, JPEG, "image/jpeg").unwrap();
    let source = canvas(&json!(asset));
    original
        .local()
        .create_topic(CreateTopic {
            text: source,
            anchors: vec![],
            ..twins()
        })
        .unwrap();
    drop(original);
    let store = backup::open(dir.path().into(), Arc::new(Mutex::new(()))).unwrap();
    let repo = &store.repo;
    let paired = repo
        .pair(&repo.local().pairing_code().unwrap().token)
        .unwrap();
    let image = || read(TOPIC).execute(repo, repo.session(&paired.session.token));
    assert_eq!(image().unwrap_err().code, "TOPIC_FORBIDDEN");
    put(TOPIC, 0, JPEG)
        .embedded(&store, Identity::Local)
        .unwrap();
    assert_eq!(image().unwrap()["base64"], STANDARD.encode(JPEG));
    let snapshot = store.manual().unwrap();
    std::fs::remove_file(dir.path().join("topics").join(asset.path)).unwrap();
    store.restore(&snapshot.id).unwrap();
    assert_eq!(image().unwrap()["base64"], STANDARD.encode(JPEG));
}

#[test]
fn upload_requires_bytes_for_each_topic_and_only_live_canvas_references_can_download() {
    let dir = tempfile::tempdir().unwrap();
    let store = backup::open(dir.path().into(), Arc::new(Mutex::new(()))).unwrap();
    let repo = &store.repo;
    repo.local().create_topic(twins()).unwrap();
    let asset = put(TOPIC, 0, JPEG)
        .embedded(&store, Identity::Local)
        .unwrap()["asset"]
        .clone();
    let source = canvas(&asset);
    let get = || read(TOPIC).embedded(&store, Identity::Local);
    assert_eq!(get().unwrap_err().code, "TOPIC_FORBIDDEN");
    let fake = format!("~~~~markdown\n{source}\n~~~~\n\n~~~canvas\n{}", asset);
    repo.local().save_topic(save(1, OP, &fake)).unwrap();
    assert_eq!(get().unwrap_err().code, "TOPIC_FORBIDDEN");
    let markdown = format!("- 图例\r\n  {}", source.replace("\r\n", "\r\n  "));
    repo.local().save_topic(save(2, NEXT, &markdown)).unwrap();
    let data = get().unwrap();
    assert_eq!(data["asset"], asset);
    assert_eq!(data["base64"], STANDARD.encode(JPEG));
    let other = CreateTopic {
        id: OTHER.into(),
        text: source,
        name: "第二个主题".into(),
        icon: None,
        anchors: vec![],
    };
    repo.local().create_topic(other).unwrap();
    assert_eq!(
        read(OTHER).execute(repo, repo.local()).unwrap_err().code,
        "TOPIC_FORBIDDEN"
    );
    let same_folder = TopicRepository::open(repo.path.with_file_name("another.sqlite3")).unwrap();
    same_folder
        .local()
        .create_topic(CreateTopic {
            id: TOPIC.into(),
            text: markdown,
            name: "另一个服务".into(),
            icon: None,
            anchors: vec![],
        })
        .unwrap();
    assert_eq!(
        read(TOPIC)
            .execute(&same_folder, same_folder.local())
            .unwrap_err()
            .code,
        "TOPIC_FORBIDDEN"
    );
    let reopened = TopicRepository::open(&repo.path).unwrap();
    assert_eq!(
        read(TOPIC).execute(&reopened, reopened.local()).unwrap(),
        data
    );
    repo.local()
        .save_topic(save(3, FIRST, "已删除画布"))
        .unwrap();
    assert_eq!(get().unwrap_err().code, "TOPIC_FORBIDDEN");
}

#[test]
fn chunk_order_digest_session_and_current_editor_role_are_checked_before_publication() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    repo.local().create_topic(twins()).unwrap();
    let guest = repo
        .register(
            &repo.local().invite().unwrap().token,
            "协作者",
            "temporary-password",
            None,
        )
        .unwrap();
    let user = repo.session(&guest.session.token);
    let other = repo.pair(&user.pairing_code().unwrap().token).unwrap();
    let role = |value| {
        repo.local()
            .set_member(TOPIC, &guest.profile.id, value)
            .unwrap()
    };
    let send = |offset, bytes: &[u8]| {
        put(TOPIC, offset, bytes).execute(&repo, repo.session(&guest.session.token))
    };
    let path = dir
        .path()
        .join(format!(".assets/{}.jpg", fingerprint(JPEG)));
    role(Some(TopicRole::Editor));
    assert_eq!(send(0, &JPEG[..3]).unwrap(), json!({"nextOffset":3}));
    assert_eq!(
        put(TOPIC, 3, &JPEG[3..])
            .execute(&repo, repo.session(&other.session.token))
            .unwrap_err()
            .code,
        "TOPIC_INVALID"
    );
    assert_eq!(send(1, &JPEG[1..]).unwrap_err().code, "TOPIC_INVALID");
    assert_eq!(send(3, &[1, 2, 4]).unwrap_err().code, "TOPIC_INVALID");
    assert!(!path.exists());
    send(0, &JPEG[..3]).unwrap();
    role(Some(TopicRole::Viewer));
    assert_eq!(send(3, &JPEG[3..]).unwrap_err().code, "TOPIC_FORBIDDEN");
    assert!(!path.exists());
    role(Some(TopicRole::Editor));
    send(0, &JPEG[..3]).unwrap();
    let receipt = send(3, &JPEG[3..]).unwrap();
    assert_eq!(receipt["nextOffset"], JPEG.len());
    assert_eq!(std::fs::read(path).unwrap(), JPEG);
    user.save_topic(save(1, NEXT, &canvas(&receipt["asset"])))
        .unwrap();
    role(Some(TopicRole::Viewer));
    assert_eq!(
        read(TOPIC)
            .execute(&repo, repo.session(&other.session.token))
            .unwrap()["base64"],
        STANDARD.encode(JPEG)
    );
    assert_eq!(send(0, JPEG).unwrap_err().code, "TOPIC_FORBIDDEN");
    role(None);
    assert_eq!(
        read(TOPIC).execute(&repo, user).unwrap_err().code,
        "TOPIC_FORBIDDEN"
    );
}

#[test]
fn uploads_reject_excess_bytes_spoofed_types_and_untrusted_paths() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    repo.local().create_topic(twins()).unwrap();
    let template = serde_json::to_value(put(TOPIC, 0, JPEG)).unwrap();
    for (key, value) in [
        ("size", json!(20 * 1024 * 1024 + 1)),
        ("offset", json!(u64::MAX)),
        ("mimeType", json!("image/png")),
        ("base64", json!(STANDARD.encode(vec![0u8; 256 * 1024 + 1]))),
        ("id", json!("../other")),
        ("path", json!("C:/test")),
    ] {
        let mut request = template.clone();
        request["params"][key] = value;
        assert_eq!(
            Rpc::parse(request)
                .and_then(|rpc| rpc.execute(&repo, repo.local()))
                .unwrap_err()
                .code,
            "TOPIC_INVALID"
        );
    }
    assert!(!dir.path().join(".assets").exists());
}
