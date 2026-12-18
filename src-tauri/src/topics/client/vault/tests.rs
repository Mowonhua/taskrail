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
    vault.write(&pending, json!([first, second]), None).unwrap();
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
    assert!(reopened.snapshot().unwrap().directory.is_none());
    let pending = PendingSessions::default();
    assert!(json!(reopened.read().unwrap()) == json!([first, second]));
    let mut updated = second.clone();
    updated["profile"]["name"] = json!("新名称");
    reopened.write(&pending, json!([updated]), None).unwrap();
    assert!(json!(vault.read().unwrap()) == json!([updated]));
    assert!(vault.write(&pending, json!([first, second]), None).is_err());
    reopened.write(&pending, json!([]), None).unwrap();
    assert!(!path.exists());
    assert!(vault.read().unwrap().is_empty());
    vault.write(&pending, json!([]), None).unwrap();
}

#[test]
fn verified_relogin_reuses_drafts_across_addresses_but_not_across_services() {
    let dir = tempdir().unwrap();
    let repo = TopicRepository::open(dir.path().join("one.sqlite3")).unwrap();
    let other = TopicRepository::open(dir.path().join("two.sqlite3")).unwrap();
    let vault = Vault(dir.path().join("connections"));
    let pending = PendingSessions::default();
    let url = "https://one.invalid";
    let first = paired(&repo, &pending, url);
    let old = first["id"].as_str().unwrap();
    vault.write(&pending, json!([first]), None).unwrap();
    let mut legacy = vault.snapshot().unwrap();
    legacy.topic_owners.clear();
    legacy.active_scopes.clear();
    vault.persist(&legacy).unwrap();
    let local = json!({"id":"local","label":"本机","url":EMBEDDED_URL});
    let signed_out = json!({"current":"local","entries":[local]});
    vault.write(&pending, json!([]), Some(signed_out)).unwrap();
    let moved = paired(&repo, &pending, "https://moved.invalid");
    let unrelated = paired(&other, &pending, url);
    let current = moved["id"].as_str().unwrap();
    let directory = json!({"current":"local","entries":[local,
        {"id":"legacy:one","label":"原服务","url":"https://moved.invalid","account":current},
        {"id":"legacy:two","label":"其他服务","url":url,"account":old}
    ]});
    let settings = vault
        .write(&pending, json!([moved, unrelated]), Some(directory))
        .unwrap();
    assert_eq!(
        settings.topic_scopes[current],
        format!("{:x}", Sha256::digest(old.as_bytes()))
    );
    assert_ne!(settings.topic_scopes[current], settings.topic_scopes[old]);
    assert_eq!(
        vault.snapshot().unwrap().setting().topic_scopes,
        settings.topic_scopes
    );
}

#[test]
fn expired_legacy_array_cannot_give_its_cache_to_a_new_server_at_the_same_address() {
    let dir = tempdir().unwrap();
    let old = TopicRepository::open(dir.path().join("old.sqlite3")).unwrap();
    let other = TopicRepository::open(dir.path().join("other.sqlite3")).unwrap();
    let vault = Vault(dir.path().join("credentials"));
    let url = "https://one.invalid";
    let mut original = paired(&old, &PendingSessions::default(), url);
    original["sessionExpires"] = json!(1);
    vault
        .save(&serde_json::to_vec(&[original]).unwrap())
        .unwrap();
    let pending = PendingSessions::default();
    let local = json!({"id":"local","label":"本机","url":EMBEDDED_URL});
    let directory =
        json!({"current":"local","entries":[local,{"id":"legacy:one","label":"旧地址","url":url}]});
    vault
        .write(&pending, json!([]), Some(directory.clone()))
        .unwrap();
    let signed = paired(&other, &pending, url);
    let id = signed["id"].as_str().unwrap();
    let settings = vault
        .write(&pending, json!([signed]), Some(directory))
        .unwrap();
    assert_ne!(
        settings.topic_scopes[id],
        format!("{:x}", Sha256::digest(id.as_bytes()))
    );
}

#[test]
fn multiple_legacy_addresses_keep_distinct_scopes_and_removal_disables_fallback() {
    let dir = tempdir().unwrap();
    let repo = TopicRepository::open(dir.path().join("test.sqlite3")).unwrap();
    let vault = Vault(dir.path().join("credentials"));
    let pending = PendingSessions::default();
    let first = paired(&repo, &pending, "https://first.invalid");
    let second = paired(&repo, &pending, "https://second.invalid");
    let a = first["id"].as_str().unwrap();
    let b = second["id"].as_str().unwrap();
    vault
        .set_registration(LOCAL_ACTOR.into(), Some(true))
        .unwrap();
    vault.write(&pending, json!([first, second]), None).unwrap();
    let mut legacy = vault.snapshot().unwrap();
    legacy.active_scopes.clear();
    legacy.topic_owners.clear();
    vault.persist(&legacy).unwrap();
    let renewed = paired(&repo, &pending, "https://first.invalid");
    let result = vault
        .write(&pending, json!([renewed, second]), None)
        .unwrap();
    for id in [a, b] {
        assert_eq!(
            result.topic_scopes[id],
            format!("{:x}", Sha256::digest(id.as_bytes()))
        );
    }
    vault.set_registration(a.to_owned(), None).unwrap();
    let directory =
        json!({"current":"local","entries":[{"id":"local","label":"本机","url":EMBEDDED_URL}]});
    let fallback = vault.write(&pending, json!([]), Some(directory)).unwrap();
    assert_eq!(fallback.service_id, LOCAL_ACTOR);
    assert!(!fallback.enabled);
}

#[test]
fn directory_and_sessions_change_together_or_not_at_all() {
    let dir = tempdir().unwrap();
    let repo = TopicRepository::open(dir.path().join("test.sqlite3")).unwrap();
    let vault = Vault(dir.path().join("connections"));
    let pending = PendingSessions::default();
    let url = "https://one.invalid";
    let connection = paired(&repo, &pending, url);
    let id = connection["id"].as_str().unwrap();
    let service = uuid::Uuid::new_v4().to_string();
    let mut directory = json!({"current":service, "entries":[
        {"id":"local", "label":"本机", "url":EMBEDDED_URL, "account":"local"},
        {"id":service, "label":"远端", "url":url, "account":id},
        {"id":"legacy:two", "label":"旧服务", "url":"https://two.invalid"}
    ]});
    vault
        .set_registration(LOCAL_ACTOR.into(), Some(true))
        .unwrap();
    let before = fs::read(&vault.0).unwrap();
    for (entry, field, value) in [
        (0_usize, "certificate", json!("YWJj")),
        (0, "account", Value::Null),
        (1, "account", json!("local")),
        (1, "url", json!("https://other.invalid")),
        (1, "certificate", json!("YWJj")),
        (2, "account", json!(id)),
        (2, "id", json!(service)),
        (2, "url", json!(url)),
        (2, "id", json!("legacy:")),
        (2, "token", json!("secret")),
    ] {
        let mut invalid = directory.clone();
        invalid["entries"][entry][field] = value;
        assert_eq!(
            vault
                .write(&pending, json!([connection]), Some(invalid))
                .unwrap_err()
                .code,
            "TOPIC_INVALID"
        );
    }
    assert_eq!(fs::read(&vault.0).unwrap(), before);
    let setting = vault
        .write(&pending, json!([connection]), Some(directory.clone()))
        .unwrap();
    assert_eq!(setting.service_id, id);
    assert!(!setting.enabled);
    vault.set_registration(id.into(), Some(true)).unwrap();
    let reopened = Vault(vault.0.clone());
    assert_eq!(json!(reopened.snapshot().unwrap().directory), directory);
    reopened.set_registration(LOCAL_ACTOR.into(), None).unwrap();
    let local = reopened.write(&pending, json!([connection]), None).unwrap();
    assert_eq!(local.service_id, LOCAL_ACTOR);
    assert_eq!(
        json!(reopened.snapshot().unwrap().directory)["current"],
        LOCAL_ACTOR
    );
    assert!(reopened.set_registration(id.into(), None).unwrap().enabled);
    assert!(reopened
        .write(&pending, json!([]), Some(directory.clone()))
        .is_err());
    assert!(reopened.snapshot().unwrap().setting().enabled);
    directory["entries"][1]
        .as_object_mut()
        .unwrap()
        .remove("account");
    let setting = reopened
        .write(&pending, json!([]), Some(directory.clone()))
        .unwrap();
    assert_eq!(setting.service_id, "");
    assert!(!setting.enabled);
    assert!(reopened
        .set_registration(String::new(), Some(true))
        .is_err());
    let snapshot = vault.snapshot().unwrap();
    assert!(!snapshot.enabled.contains(id));
    assert!(snapshot.agent_services.is_empty());
    assert_eq!(json!(snapshot.directory), directory);
}

#[test]
fn corrupted_ciphertext_blocks_replacement_until_explicit_clear() {
    let dir = tempdir().unwrap();
    let repo = TopicRepository::open(dir.path().join("test.sqlite3")).unwrap();
    let vault = Vault(dir.path().join("connections"));
    let pending = PendingSessions::default();
    let item = paired(&repo, &pending, "https://one.invalid");
    vault.write(&pending, json!([item]), None).unwrap();
    let mut bytes = fs::read(&vault.0).unwrap();
    bytes.truncate(bytes.len() / 2);
    fs::write(&vault.0, &bytes).unwrap();
    assert_eq!(vault.read().err().unwrap().code, "TOPIC_STORAGE");
    assert_eq!(
        vault.write(&pending, json!([item]), None).unwrap_err().code,
        "TOPIC_STORAGE"
    );
    assert!(fs::read(&vault.0).unwrap() == bytes);
    vault.write(&pending, json!([]), None).unwrap();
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
        .write(&PendingSessions::default(), json!([first]), None)
        .is_err());
    vault.write(&pending, json!([first]), None).unwrap();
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
            vault
                .write(&pending, json!([wrong]), None)
                .unwrap_err()
                .code,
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
            vault
                .write(&pending, json!([wrong]), None)
                .unwrap_err()
                .code,
            "TOPIC_INVALID"
        );
    }
    assert!(vault.write(&pending, json!([first, second]), None).is_err());
    assert!(fs::read(&vault.0).unwrap() == before);
    vault.write(&pending, json!([second]), None).unwrap();
    assert!(vault.write(&pending, json!([first]), None).is_err());
    assert!(json!(vault.read().unwrap()) == json!([second]));
}
