use super::{
    http::{serve, Backend},
    tls, Service,
};
use crate::topics::{backup, client::remote_rpc};
use serde_json::json;
use std::{
    net::Ipv4Addr,
    sync::{Arc, Mutex},
};
use tokio::net::TcpListener;

#[tokio::test]
async fn agent_events_recheck_sessions_and_wake_only_the_recipient_after_commit() {
    use crate::topics::{rpc::Rpc, TopicError};
    use std::time::Duration;
    use tokio::time::{advance, pause, resume, timeout};

    let dir = tempfile::tempdir().unwrap();
    let store = backup::open(dir.path().into(), Arc::new(Mutex::new(()))).unwrap();
    let repo = &store.repo;
    let agent = repo.local().create_agent("执行", None).unwrap();
    let other = repo.local().create_agent("旁观", None).unwrap();
    let user = repo
        .pair(&repo.local().pairing_code().unwrap().token)
        .unwrap();
    let mut service = Service::default();
    let info = service.start(store.clone(), false).await.unwrap();
    let url = format!("{}/api/v1/agent/events", info.urls[0]);
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let request = |token: &str| client.get(&url).bearer_auth(token).send();
    assert_eq!(client.get(&url).send().await.unwrap().status(), 401);
    assert_eq!(request(&user.session.token).await.unwrap().status(), 403);
    let mut events = request(&agent.session.token).await.unwrap();
    assert_eq!(events.headers()["content-type"], "text/event-stream");
    let wait = Duration::from_secs(5);
    let frame = timeout(wait, events.chunk())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(&frame[..], b"event: ready\ndata: {}\n\n");
    let mut updates = repo.inbox_events.subscribe();
    repo.session(&agent.session.token)
        .notify_status("active", None)
        .unwrap();
    assert!(updates.try_recv().is_err());

    let delegate = |agent: &str| {
        let topic = uuid::Uuid::new_v4().to_string();
        let task = uuid::Uuid::new_v4().to_string();
        repo.local()
            .create_topic(
                serde_json::from_value(json!({
                    "id":topic, "name":"私密", "text":"- [ ] A",
                    "anchors":[{"id":task,"from":0,"marker":2,"to":7}]
                }))
                .unwrap(),
            )
            .unwrap();
        Rpc::parse(json!({"action":"delegate","params":{
            "topic":topic,"task":task,"agent":agent,"expectedRevision":1
        }}))
        .unwrap()
        .execute(repo, repo.local())
        .unwrap();
    };
    delegate(&other.profile.id);
    assert_eq!(updates.try_recv().unwrap(), other.profile.id);
    let rollback: crate::topics::Result<()> = repo.write_work(|tx| {
        tx.execute(
            "INSERT INTO topic_inbox(recipient,topic_id,task,kind,created_at)
             SELECT ?1,topic_id,task,kind,created_at FROM topic_inbox",
            [&agent.profile.id],
        )?;
        Err(TopicError::invalid("撤回"))
    });
    assert_eq!(rollback.unwrap_err().code, "TOPIC_INVALID");
    assert!(updates.try_recv().is_err());
    pause();
    advance(Duration::from_secs(31)).await;
    resume();
    let frame = timeout(wait, events.chunk())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(&frame[..], b": keep-alive\n\n");
    delegate(&agent.profile.id);
    let frame = timeout(wait, events.chunk())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(&frame[..], b"event: inbox\ndata: {}\n\n");
    repo.local()
        .revoke_agent_session(&agent.profile.id)
        .unwrap();
    pause();
    advance(Duration::from_secs(16)).await;
    resume();
    assert!(timeout(wait, events.chunk())
        .await
        .unwrap()
        .unwrap()
        .is_none());
    assert_eq!(request(&agent.session.token).await.unwrap().status(), 401);

    let mut streams = Vec::new();
    for _ in 0..32 {
        let response = request(&other.session.token).await.unwrap();
        assert_eq!(response.status(), 200);
        streams.push(response);
    }
    assert_eq!(request(&other.session.token).await.unwrap().status(), 503);
    let profile = remote_rpc(
        json!({"url":info.urls[0],"token":other.session.token}),
        json!({"action":"profile","params":{}}),
    )
    .await
    .unwrap();
    assert_eq!(profile["id"], other.profile.id);
    service.stop().await;
    let mut open = streams.pop().unwrap();
    timeout(wait, async {
        while let Ok(Some(_)) = open.chunk().await {}
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn loopback_service_requires_authentication_and_releases_the_port() {
    let dir = tempfile::tempdir().unwrap();
    let store = backup::open(dir.path().into(), Arc::new(Mutex::new(()))).unwrap();
    let mut service = Service::default();
    assert!(!service.info().running);
    let info = service.start(store.clone(), false).await.unwrap();
    assert!(info.running && !info.lan && info.certificate.is_none());
    assert_eq!(
        info.urls,
        service.start(store.clone(), false).await.unwrap().urls
    );
    let url = &info.urls[0];
    let address = url.strip_prefix("http://").unwrap();
    assert!(address.starts_with("127.0.0.1:"));
    let profile = json!({"action":"profile","params":{}});
    let error = remote_rpc(json!({"url":url,"token":"local"}), profile.clone())
        .await
        .unwrap_err();
    assert_eq!(json!(error)["code"], "UNAUTHORIZED");
    use crate::topics::client::{dispatch, vault::PendingSessions};
    let pending = PendingSessions::default();
    let state = Ok(store.clone());
    let password = "local password";
    let login = json!({"action":"login","params":{"name":"本机用户","password":password}});
    assert!(
        dispatch(&state, &pending, login.clone(), Some(json!({"url":url})))
            .await
            .is_err()
    );
    dispatch(
        &state,
        &pending,
        json!({"action":"set_local_password","params":{"password":password}}),
        None,
    )
    .await
    .unwrap();
    let signed = dispatch(&state, &pending, login, Some(json!({"url":url})))
        .await
        .unwrap();
    let remote = json!({"url":url,"token":signed["session"]["token"]});
    assert_eq!(
        remote_rpc(remote.clone(), profile.clone()).await.unwrap()["id"],
        "local"
    );
    store
        .repo
        .local()
        .revoke(signed["session"]["id"].as_str().unwrap())
        .unwrap();
    assert!(remote_rpc(remote, profile).await.is_err());
    service.stop().await;
    assert!(!service.info().running);
    TcpListener::bind(address).await.unwrap();
}

#[tokio::test]
async fn pinned_tls_checks_the_selected_certificate_before_sign_in() {
    let dir = tempfile::tempdir().unwrap();
    let store = backup::open(dir.path().into(), Arc::new(Mutex::new(()))).unwrap();
    let ip = Ipv4Addr::LOCALHOST;
    let (acceptor, certificate) = tls::identity(&store.repo, &[ip.into()]).unwrap();
    assert_eq!(
        certificate,
        tls::identity(&store.repo, &[ip.into()]).unwrap().1
    );
    let backup = store.manual().unwrap();
    let snapshot = rusqlite::Connection::open(
        dir.path()
            .join(format!("topics/backups/{}.sqlite3", backup.id)),
    )
    .unwrap();
    assert!(!snapshot
        .prepare("SELECT 1 FROM sqlite_schema WHERE name='topic_service_tls'")
        .unwrap()
        .exists([])
        .unwrap());
    let other = rcgen::generate_simple_self_signed(vec![ip.to_string()]).unwrap();
    use base64::{engine::general_purpose::STANDARD, Engine};
    let wrong = STANDARD.encode(other.cert.der());
    let socket = TcpListener::bind((ip, 0)).await.unwrap();
    let url = format!("https://{}", socket.local_addr().unwrap());
    let server = tokio::spawn(serve(
        socket,
        Some(acceptor),
        Arc::new(Backend::Embedded(store.clone())),
    ));
    let request = json!({"action":"service_info","params":{}});
    assert!(
        remote_rpc(json!({"url":url,"certificate":wrong}), request.clone())
            .await
            .is_err()
    );
    let signed = remote_rpc(json!({"url":url,"certificate":certificate}), request)
        .await
        .unwrap();
    assert_eq!(signed["registration"], "invite");

    use crate::topics::client::{dispatch, vault::PendingSessions};
    use sha2::{Digest, Sha256};
    let request = json!({"action":"service_info","params":{}});
    let pin = |der: &str| {
        let digest = Sha256::digest(STANDARD.decode(der).unwrap());
        json!({"url":url,"certificate":format!("sha256:{}", STANDARD.encode(digest))})
    };
    let pending = PendingSessions::default();
    let state = Ok(store);
    let error = dispatch(&state, &pending, request.clone(), Some(pin(&wrong)))
        .await
        .unwrap_err();
    assert_eq!(json!(error)["code"], "TOPIC_NETWORK");
    let signed = dispatch(&state, &pending, request, Some(pin(&certificate)))
        .await
        .unwrap();
    assert!(signed.get("serviceKey").is_none());
    assert_eq!(signed["verifiedCertificate"], certificate);
    let profile = json!({"action":"profile","params":{}});
    assert!(remote_rpc(pin(&certificate), profile.clone())
        .await
        .is_err());
    let registration = json!({"action":"register","params":{
        "name":"测试用户", "password":"temporary-password",
        "invite": state.as_ref().unwrap().repo.local().invite().unwrap().token
    }});
    let account = dispatch(
        &state,
        &pending,
        registration,
        Some(json!({"url":url,"certificate":certificate})),
    )
    .await
    .unwrap();
    let remote = json!({"url":url,"certificate":certificate,"token":account["session"]["token"]});
    assert_eq!(
        remote_rpc(remote, profile).await.unwrap()["name"],
        "测试用户"
    );
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn proxy_rejects_unsafe_targets_and_does_not_follow_redirects() {
    let request = json!({"action":"service_info","params":{}});
    for remote in [
        json!({"url":"http://192.168.1.1"}),
        json!({"url":"http://127.0.0.1","certificate":"base64"}),
        json!({"url":"https://user@localhost"}),
        json!({"url":"http://localhost/another"}),
        json!({"url":"https://localhost?service=x"}),
    ] {
        let error = remote_rpc(remote, request.clone()).await.unwrap_err();
        assert_eq!(json!(error)["code"], "TOPIC_INVALID");
    }
    let target = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    target.set_nonblocking(true).unwrap();
    let address = target.local_addr().unwrap();
    let redirect = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let url = format!("http://{}", redirect.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        use std::io::{Read, Write};
        let (mut socket, _) = redirect.accept().unwrap();
        let mut buf = [0; 4096];
        assert!(socket.read(&mut buf).unwrap() > 0);
        write!(socket,"HTTP/1.1 307 Temporary Redirect\r\nLocation: http://{address}/api/v1/rpc\r\nContent-Length: 0\r\n\r\n").unwrap();
    });
    let error = remote_rpc(json!({"url":url,"token":"test"}), request)
        .await
        .unwrap_err();
    server.join().unwrap();
    assert_eq!(json!(error)["code"], "TOPIC_PROTOCOL");
    assert_eq!(
        target.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}
