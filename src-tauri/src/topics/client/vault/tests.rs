use super::*;
use crate::topics::TopicRepository;
use serde_json::json;
use std::fs;
use tempfile::tempdir;

fn paired(repo: &TopicRepository, pending: &PendingSessions, url: &str) -> Value {
    let code = repo.local().pairing_code().unwrap();
    let signed = serde_json::to_value(repo.pair(&code.token).unwrap()).unwrap();
    pending
        .remember(decode(json!({"url": url})).unwrap(), &signed)
        .unwrap();
    json!({
        "id": format!(r#"["{url}",null,"local"]"#),
        "kind": "remote",
        "label": "配对设备",
        "profile": signed["profile"],
        "remote": { "url": url, "token": signed["session"]["token"] },
        "sessionId": signed["session"]["id"],
        "sessionExpires": signed["session"]["expires"],
    })
}

#[test]
fn encrypted_snapshot_survives_restart_removal_and_clear() {
    let dir = tempdir().unwrap();
    let repo = TopicRepository::open(dir.path().join("test.sqlite3")).unwrap();
    let path = dir.path().join("credentials/topic-connections.dpapi");
    let vault = Vault(path.clone());
    let pending = PendingSessions::default();
    let first = paired(&repo, &pending, "https://one.invalid");
    let second = paired(&repo, &pending, "http://127.0.0.1:4200");
    assert!(vault.read().unwrap().is_empty());
    vault.write(&pending, json!([first, second])).unwrap();
    let bytes = fs::read(&path).unwrap();
    for value in [
        &first["remote"]["token"],
        &second["remote"]["token"],
        &first["id"],
    ] {
        let plain = value.as_str().unwrap().as_bytes();
        assert!(!bytes.windows(plain.len()).any(|part| part == plain));
    }
    assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
    let reopened = Vault(path.clone());
    let pending = PendingSessions::default();
    assert!(json!(reopened.read().unwrap()) == json!([first, second]));
    let mut updated = second.clone();
    updated["profile"]["name"] = json!("新名称");
    reopened.write(&pending, json!([updated])).unwrap();
    assert!(json!(vault.read().unwrap()) == json!([updated]));
    assert!(vault.write(&pending, json!([first, second])).is_err());
    reopened.write(&pending, json!([])).unwrap();
    assert!(!path.exists());
    assert!(vault.read().unwrap().is_empty());
    vault.write(&pending, json!([])).unwrap();
}

#[test]
fn corrupted_ciphertext_blocks_replacement_until_explicit_clear() {
    let dir = tempdir().unwrap();
    let repo = TopicRepository::open(dir.path().join("test.sqlite3")).unwrap();
    let vault = Vault(dir.path().join("connections"));
    let pending = PendingSessions::default();
    let item = paired(&repo, &pending, "https://one.invalid");
    vault.write(&pending, json!([item])).unwrap();
    let mut bytes = fs::read(&vault.0).unwrap();
    bytes.truncate(bytes.len() / 2);
    fs::write(&vault.0, &bytes).unwrap();
    assert_eq!(vault.read().err().unwrap().code, "TOPIC_STORAGE");
    assert_eq!(
        vault.write(&pending, json!([item])).unwrap_err().code,
        "TOPIC_STORAGE"
    );
    assert!(fs::read(&vault.0).unwrap() == bytes);
    vault.write(&pending, json!([])).unwrap();
    assert!(vault.read().unwrap().is_empty());
}

#[test]
fn only_main_can_store_authenticated_remote_user_sessions() {
    assert_eq!(check_window("preview").unwrap_err().code, "TOPIC_FORBIDDEN");
    check_window("main").unwrap();
    let dir = tempdir().unwrap();
    let repo = TopicRepository::open(dir.path().join("test.sqlite3")).unwrap();
    let vault = Vault(dir.path().join("connections"));
    let pending = PendingSessions::default();
    let url = "https://one.invalid";
    let first = paired(&repo, &pending, url);
    assert!(vault
        .write(&PendingSessions::default(), json!([first]))
        .is_err());
    vault.write(&pending, json!([first])).unwrap();
    let second = paired(&repo, &pending, url);
    let before = fs::read(&vault.0).unwrap();
    for (field, value) in [
        ("/kind", json!("local")),
        ("/profile/kind", json!("agent")),
        ("/profile/id", json!("someone")),
        ("/remote/token", first["remote"]["token"].clone()),
        ("/sessionId", first["sessionId"].clone()),
        ("/sessionExpires", json!(1)),
    ] {
        let mut wrong = second.clone();
        *wrong.pointer_mut(field).unwrap() = value;
        assert_eq!(
            vault.write(&pending, json!([wrong])).unwrap_err().code,
            "TOPIC_INVALID"
        );
    }
    let mut moved = second.clone();
    moved["remote"]["url"] = json!("https://two.invalid");
    moved["id"] = json!(r#"["https://two.invalid",null,"local"]"#);
    let mut repinned = second.clone();
    repinned["remote"]["certificate"] = json!("YWJj");
    repinned["id"] = json!(r#"["https://one.invalid","YWJj","local"]"#);
    let mut extra = second.clone();
    extra["remote"]["code"] = json!("unused");
    let mut password = second.clone();
    password["password"] = json!("unused");
    for wrong in [moved, repinned, extra, password] {
        assert_eq!(
            vault.write(&pending, json!([wrong])).unwrap_err().code,
            "TOPIC_INVALID"
        );
    }
    assert!(vault.write(&pending, json!([first, second])).is_err());
    assert!(fs::read(&vault.0).unwrap() == before);
    vault.write(&pending, json!([second])).unwrap();
    assert!(vault.write(&pending, json!([first])).is_err());
    assert!(json!(vault.read().unwrap()) == json!([second]));
}
