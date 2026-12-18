use super::*;
use crate::{
    agent_cli::register::finish,
    topics::{backup, client::vault::PendingSessions, server::Service},
};
use std::{path::PathBuf, sync::Mutex};
use tempfile::tempdir;

fn verify_record(root: &std::path::Path, ticket: &Value) {
    let id = ticket["bindingId"].as_str().unwrap();
    let bytes = std::fs::read(root.join(format!("{id}.dpapi"))).unwrap();
    let bytes = crate::dpapi::dpapi(&bytes, id.as_bytes(), false).unwrap();
    let record: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(record.as_object().unwrap().len(), 4);
    assert_eq!(record["serviceId"], ticket["serviceId"]);
    assert_eq!(record["bindingId"], id);
    assert_eq!(record["agentId"], ticket["agentId"]);
    assert!(record["refreshToken"].is_string());
}

#[tokio::test]
async fn desktop_scope_is_persistent_and_never_falls_back_on_remote_failure() {
    let dir = tempdir().unwrap();
    let vault = Vault(dir.path().join("connections.dpapi"));
    let parent = dir.path().join("server");
    std::fs::create_dir(&parent).unwrap();
    let store = backup::open(parent, Arc::new(Mutex::new(()))).unwrap();
    let mut service = Service::default();
    service.start(store.clone(), false).await.unwrap();
    let url = service.loopback_url().unwrap();
    assert!(
        matches!(vault.snapshot().unwrap().target(), Err(e) if e.code == "REGISTRATION_DISABLED")
    );
    vault.set_registration("local".into(), Some(true)).unwrap();
    let pending = PendingSessions::default();
    let mut connections = Vec::new();
    for name in ["Alice", "Bob"] {
        let invitation = store.repo.local().invite().unwrap();
        let signed = store
            .repo
            .register(&invitation.token, name, "test password", None)
            .unwrap();
        let endpoint = json!({"url":url});
        pending
            .remember(serde_json::from_value(endpoint).unwrap(), &json!(signed))
            .unwrap();
        connections.push(json!({
            "id":json!([url,null,signed.profile.id]).to_string(), "kind":"remote", "label":name,
            "profile":signed.profile, "remote":{"url":url,"token":signed.session.token},
            "sessionId":signed.session.info.id, "sessionExpires":signed.session.info.expires,
        }));
    }
    vault.write(&pending, json!(connections), None).unwrap();
    let alice = connections[0]["id"].as_str().unwrap().to_owned();
    let bob = connections[1]["id"].as_str().unwrap().to_owned();
    assert!(!vault.set_registration(alice.clone(), None).unwrap().enabled);
    vault.set_registration(alice.clone(), Some(true)).unwrap();
    let reopened = Vault(vault.0.clone());
    let captured = reopened.snapshot().unwrap();
    assert_eq!(captured.setting().service_id, alice);
    assert!(!vault.set_registration(bob.clone(), None).unwrap().enabled);
    assert!(vault.set_registration(alice.clone(), Some(true)).is_err());
    let Destination::Remote(id, remote) = captured.target().unwrap() else {
        panic!("应使用远端账户");
    };
    let target = Target::Remote(id, remote);
    let ticket = target.register("Scout".into()).await.unwrap();
    assert_eq!(ticket["serviceId"].as_str().unwrap().len(), 64);
    assert_eq!(
        target.register("Scout".into()).await.unwrap_err().code,
        "NAME_TAKEN"
    );
    let output = finish(ticket.clone(), "taskrail-agent", dir.path())
        .await
        .unwrap();
    assert_eq!(output["agentId"], ticket["agentId"]);
    assert_eq!(
        output["mcp"]["args"],
        json!(["mcp", "--binding", ticket["bindingId"]])
    );
    for secret in [&connections[0]["remote"]["token"], &ticket["code"]] {
        assert!(!output.to_string().contains(secret.as_str().unwrap()));
    }
    let user = store
        .repo
        .session(connections[0]["remote"]["token"].as_str().unwrap());
    let agents = user.agents().unwrap();
    assert!(agents[0].rights.can_manage && agents[0].rights.can_use);
    assert_eq!(agents[0].has_valid_credential, Some(true));
    assert!(store.repo.local().agents().unwrap().is_empty());
    let file = dir
        .path()
        .join(format!("{}.dpapi", output["bindingId"].as_str().unwrap()));
    let request = json!({"action":"delete_agent","params":{"agent":output["agentId"]}});
    let state = Ok(store.clone());
    for (index, authorized) in [(1, false), (0, true)] {
        let result = crate::topics::client::delete_and_cleanup(
            &state,
            &pending,
            request.clone(),
            Some(connections[index]["remote"].clone()),
            dir.path(),
        )
        .await;
        assert_eq!(result.is_ok(), authorized);
        assert_eq!(file.exists(), !authorized);
        assert_eq!(file.with_extension("lock").exists(), !authorized);
    }
    user.logout().unwrap();
    assert_eq!(
        target.register("Forbidden".into()).await.unwrap_err().code,
        "UNAUTHORIZED"
    );
    assert!(store.repo.local().agents().unwrap().is_empty());
    assert!(vault.set_registration(alice, None).unwrap().enabled);
    vault
        .write(&pending, json!([connections[1]]), None)
        .unwrap();
    let reset = vault.snapshot().unwrap();
    assert_eq!(reset.selected, "local");
    assert!(!reset.setting().enabled);
}

#[tokio::test]
async fn remote_binding_tracks_authenticated_service_without_desktop() {
    use crate::{agent_cli::binding::BoundAgent, topics::client::vault::TEST_DATA_ROOT};

    let dir = tempdir().unwrap();
    let root = dir.path();
    let store = backup::open(root.into(), Arc::new(Mutex::new(()))).unwrap();
    let vault = Vault::at(root.to_owned());
    let pending = PendingSessions::default();
    let invitation = store.repo.local().invite().unwrap();
    store
        .repo
        .register(&invitation.token, "Alice", "test password", None)
        .unwrap();
    let connect = |service: &Service| {
        let url = service.loopback_url().unwrap();
        let signed = store.repo.login("Alice", "test password").unwrap();
        let id = json!([url, null, signed.profile.id]).to_string();
        pending
            .remember(
                serde_json::from_value(json!({"url":url})).unwrap(),
                &json!(signed),
            )
            .unwrap();
        vault.write(&pending, json!([{
            "id":id, "kind":"remote", "label":"Alice", "profile":signed.profile,
            "remote":{"url":url,"token":signed.session.token},
            "sessionId":signed.session.info.id, "sessionExpires":signed.session.info.expires,
        }]), None).unwrap();
        id
    };
    let mut first = Service::default();
    first.start(store.clone(), false).await.unwrap();
    let scope = connect(&first);
    vault.set_registration(scope.clone(), None).unwrap();
    vault.set_registration(scope, Some(true)).unwrap();
    let Destination::Remote(service_id, remote) = vault.snapshot().unwrap().target().unwrap()
    else {
        panic!("应使用远端账户");
    };
    let ticket = Target::Remote(service_id, remote)
        .register("Scout".into())
        .await
        .unwrap();
    let id = ticket["bindingId"].as_str().unwrap();
    finish(ticket.clone(), "taskrail-agent", root)
        .await
        .unwrap();
    verify_record(root, &ticket);
    vault.set_registration("local".into(), None).unwrap();

    TEST_DATA_ROOT.scope(root.to_owned(), async {
        let agent = BoundAgent::open_at(id, root).await.unwrap();
        let mut second = Service::default();
        second.start(store.clone(), false).await.unwrap();
        drop(first);
        connect(&second);
        let profile = json!({"action":"profile","params":{}});
        assert_eq!(agent.call(profile.clone()).await.unwrap()["id"], ticket["agentId"]);
        verify_record(root, &ticket);
        vault.write(&pending, json!([]), None).unwrap();
        assert_eq!(agent.call(profile).await.unwrap_err().code, "SERVICE_UNAVAILABLE");
        assert!(matches!(BoundAgent::open_at(id, root).await, Err(e) if e.code == "SERVICE_UNAVAILABLE"));
        connect(&second);
        let resumed = BoundAgent::open_at(id, root).await.unwrap();
        assert!(resumed.unregister().await.unwrap().1);
    }).await;
}

#[tokio::test]
async fn embedded_registration_uses_the_selected_user_session_and_loopback_address() {
    let dir = tempdir().unwrap();
    let store = backup::open(dir.path().into(), Arc::new(Mutex::new(()))).unwrap();
    let vault = Vault::at(dir.path().into());
    let pending = PendingSessions::default();
    let endpoint = json!({"url":EMBEDDED_URL});
    let owner_code = store.repo.local().pairing_code().unwrap();
    let owner = store.repo.pair(&owner_code.token).unwrap();
    assert!(pending
        .remember(
            serde_json::from_value(endpoint.clone()).unwrap(),
            &json!(owner)
        )
        .is_err());

    let invitation = store.repo.local().invite().unwrap();
    let signed = store
        .repo
        .register(&invitation.token, "Alice", "test password", None)
        .unwrap();
    pending
        .remember(serde_json::from_value(endpoint).unwrap(), &json!(signed))
        .unwrap();
    let id = json!([EMBEDDED_URL, null, signed.profile.id]).to_string();
    let connections = json!([{
        "id":id, "kind":"remote", "label":"Alice", "profile":signed.profile,
        "remote":{"url":EMBEDDED_URL,"token":signed.session.token},
        "sessionId":signed.session.info.id, "sessionExpires":signed.session.info.expires,
    }]);
    let directory = json!({"current":"local", "entries":[
        {"id":"local", "label":"本机", "url":EMBEDDED_URL, "account":id}
    ]});
    let setting = vault.write(&pending, connections, Some(directory)).unwrap();
    assert_eq!(setting.service_id, id);
    assert!(!setting.enabled);
    vault.set_registration(id, Some(true)).unwrap();
    let Destination::Local(token) = vault.snapshot().unwrap().target().unwrap() else {
        panic!("应使用本机会话");
    };
    let mut service = Service::default();
    service.start(store.clone(), false).await.unwrap();
    let url = service.loopback_url().unwrap();
    let target = Target::Local {
        store: store.clone(),
        url: url.clone(),
        token,
    };
    let ticket = target.register("Scout".into()).await.unwrap();
    assert_eq!(ticket["serviceId"], LOCAL_ACTOR);
    assert_eq!(ticket["url"], url);
    let user = store.repo.session(&signed.session.token);
    assert!(user.agents().unwrap()[0].rights.can_manage);
    assert!(store.repo.local().agents().unwrap().is_empty());
    user.logout().unwrap();
    assert_eq!(
        target.register("Forbidden".into()).await.unwrap_err().code,
        "UNAUTHORIZED"
    );
}

#[tokio::test]
async fn paired_binding_follows_desktop_restart_and_releases_name() {
    use crate::agent_cli::binding::BoundAgent;

    let dir = tempdir().unwrap();
    let store = backup::open(dir.path().into(), Arc::new(Mutex::new(()))).unwrap();
    let mut first = Service::default();
    first.start(store.clone(), false).await.unwrap();
    let original = Target::Local {
        store: store.clone(),
        url: first.loopback_url().unwrap(),
        token: None,
    };
    let ticket = original.register("小岚".into()).await.unwrap();
    let id = ticket["bindingId"].as_str().unwrap();
    let mut second = Service::default();
    second.start(store.clone(), false).await.unwrap();
    let current = Arc::new(Mutex::new(second.loopback_url().unwrap()));
    let path = PathBuf::from(format!(r"\\.\pipe\taskrail-test-{}", uuid::Uuid::new_v4()));
    let endpoint = path.clone();
    let address = current.clone();
    let database = store.clone();
    let listener = tokio::spawn(async move {
        registration_ipc::serve_at(&endpoint, move |input| {
            let store = database.clone();
            let url = address.lock().unwrap().clone();
            async move {
                match serde_json::from_value(input).unwrap() {
                    Request::OwnsBinding { binding, agent } => {
                        json!(store.repo.owns_agent_binding(&binding, &agent).unwrap())
                    }
                    Request::LocalEndpoint {} => json!({"url":url}),
                    Request::Register { .. } | Request::EnsureNotifications {} => panic!(),
                }
            }
        })
        .await
    });
    tokio::task::yield_now().await;
    registration_ipc::TEST_ENDPOINT
        .scope(path, async {
            let pairing = BoundAgent::open_at(id, dir.path()).await.unwrap();
            pairing
                .call(json!({
                    "action":"pair",
                    "params":{"url":ticket["url"], "code":ticket["code"]}
                }))
                .await
                .unwrap();
            verify_record(dir.path(), &ticket);
            assert!(!store.repo.owns_agent_binding(id, "other").unwrap());
            drop(first);
            let agent = BoundAgent::open_at(id, dir.path()).await.unwrap();
            let mut third = Service::default();
            third.start(store.clone(), false).await.unwrap();
            let url = third.loopback_url().unwrap();
            *current.lock().unwrap() = url.clone();
            drop(second);
            let profile = agent
                .call(json!({"action":"profile","params":{}}))
                .await
                .unwrap();
            assert_eq!(profile["id"], ticket["agentId"]);
            let reopened = BoundAgent::open_at(id, dir.path()).await.unwrap();
            let (removed, cleaned) = reopened.unregister().await.unwrap();
            assert_eq!(removed, ticket["agentId"]);
            assert!(cleaned);
            let target = Target::Local {
                store,
                url,
                token: None,
            };
            let next = target.register("小岚".into()).await.unwrap();
            assert_ne!(next["agentId"], ticket["agentId"]);
            finish(next, "taskrail-agent", dir.path()).await.unwrap();
        })
        .await;
    listener.abort();
}

#[tokio::test]
async fn local_registration_exchanges_a_private_ticket_over_the_user_pipe() {
    let dir = tempdir().unwrap();
    let store = backup::open(dir.path().into(), Arc::new(Mutex::new(()))).unwrap();
    let mut service = Service::default();
    assert!(service.loopback_url().is_none());
    service.start(store.clone(), false).await.unwrap();
    let url = service.loopback_url().unwrap();
    let path = PathBuf::from(format!(r"\\.\pipe\taskrail-test-{}", uuid::Uuid::new_v4()));
    let endpoint = path.clone();
    let target = Arc::new(Target::Local {
        store: store.clone(),
        url,
        token: None,
    });
    let listener = tokio::spawn(async move {
        registration_ipc::serve_at(&endpoint, move |input| {
            let target = target.clone();
            async move {
                let Request::Register { name } = serde_json::from_value(input).unwrap() else {
                    panic!()
                };
                target.register(name).await.unwrap()
            }
        })
        .await
    });
    tokio::task::yield_now().await;
    let request = json!({"action":"register","name":"小岚"});
    let ticket = registration_ipc::request_at(&path, request).await.unwrap();
    assert_eq!(ticket["serviceId"], LOCAL_ACTOR);
    let output = finish(
        ticket.clone(),
        "C:\\Taskrail\\taskrail-agent.exe",
        dir.path(),
    )
    .await
    .unwrap();
    let guide = output["guide"].as_str().unwrap();
    assert!(guide.contains("taskrail_profile") && guide.contains("小岚"));
    let binding = output["bindingId"].as_str().unwrap();
    let configure = format!("taskrail-agent notify configure --binding {binding}");
    assert!(guide.contains("主动通知"));
    assert!(guide.contains(output["agentId"].as_str().unwrap()));
    assert!(guide.contains("taskrail-agent notify adapters --help"));
    assert!(guide.contains(&configure));
    assert!(guide.contains("--state authorization"));
    assert!(guide.contains("--state unsupported"));
    assert!(guide.contains("notifyCode"));
    assert!(!guide.contains("adapter.json") && !guide.contains("conversationKey"));
    assert!(!guide.contains("taskrail_inbox") && !guide.contains("taskrail_ack"));
    assert!(!guide.contains("Webhook") && !guide.contains("{{message}}"));
    assert!(!guide.contains("--http"));
    let config =
        serde_json::to_string_pretty(&json!({"mcpServers":{"taskrail":output["mcp"]}})).unwrap();
    assert!(guide.contains(&config));
    assert!(!guide.contains("taskrail_pair") && !guide.contains(ticket["code"].as_str().unwrap()));
    assert!(dir
        .path()
        .join(format!("{}.dpapi", output["bindingId"].as_str().unwrap()))
        .is_file());
    assert!(store
        .repo
        .pair_agent(
            ticket["bindingId"].as_str().unwrap(),
            ticket["code"].as_str().unwrap()
        )
        .is_err());
    assert!(serde_json::from_value::<Request>(
        json!({"action":"register","name":"Other","url":"http://127.0.0.1"})
    )
    .is_err());
    assert!(
        serde_json::from_value::<Request>(json!({"action":"delete_agent","agent":"a"})).is_err()
    );
    let file = dir
        .path()
        .join(format!("{}.dpapi", output["bindingId"].as_str().unwrap()));
    assert!(crate::agent_cli::binding::cleanup_deleted(
        dir.path(),
        output["bindingId"].as_str().unwrap(),
        "other"
    )
    .await
    .is_err());
    assert!(file.exists());
    crate::topics::client::delete_and_cleanup(
        &Ok(store.clone()),
        &PendingSessions::default(),
        json!({"action":"delete_agent","params":{"agent":output["agentId"]}}),
        None,
        dir.path(),
    )
    .await
    .unwrap();
    assert!(!file.exists());
    assert!(!file.with_extension("lock").exists());
    listener.abort();
}
