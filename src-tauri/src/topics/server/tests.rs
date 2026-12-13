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
async fn loopback_service_requires_pairing_and_releases_the_port() {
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
    let code = store.repo.local().pairing_code().unwrap();
    let signed = remote_rpc(
        json!({"url":url}),
        json!({"action":"pair","params":{"code":code.token}}),
    )
    .await
    .unwrap();
    let remote = json!({"url":url,"token":signed["session"]["token"]});
    assert_eq!(
        remote_rpc(remote.clone(), profile.clone()).await.unwrap()["id"],
        "local"
    );
    store.repo.local().revoke(&code.info.id).unwrap();
    assert!(remote_rpc(remote, profile).await.is_err());
    service.stop().await;
    assert!(!service.info().running);
    TcpListener::bind(address).await.unwrap();
}

#[tokio::test]
async fn pinned_tls_checks_the_selected_certificate_before_sending_a_pair_code() {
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
    let code = store.repo.local().pairing_code().unwrap();
    let request = json!({"action":"pair","params":{"code":code.token}});
    assert!(
        remote_rpc(json!({"url":url,"certificate":wrong}), request.clone())
            .await
            .is_err()
    );
    let signed = remote_rpc(json!({"url":url,"certificate":certificate}), request)
        .await
        .unwrap();
    assert_eq!(signed["profile"]["id"], "local");
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn proxy_rejects_unsafe_targets_and_does_not_follow_redirects() {
    let request =
        json!({"action":"login","params":{"name":"测试","password":"temporary-password"}});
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
