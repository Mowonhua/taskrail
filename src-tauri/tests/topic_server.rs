#![cfg(not(target_os = "android"))]

use reqwest::Client;
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader},
    process::{Child, Command, Stdio},
    time::Duration,
};

struct Server {
    child: Child,
    url: String,
    client: Client,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Server {
    async fn rpc(&self, token: &str, action: &str, params: Value, status: u16) -> Value {
        let mut request = self
            .client
            .post(format!("{}/api/v1/rpc", self.url))
            .json(&json!({"action":action,"params":params}));
        if !token.is_empty() {
            request = request.bearer_auth(token);
        }
        let response = request.send().await.unwrap();
        let actual = response.status().as_u16();
        let body: Value = response.json().await.unwrap();
        assert_eq!(actual, status, "{action}");
        if status != 200 {
            assert!(body["code"].is_string() && body["message"].is_string());
        }
        body
    }
}

fn token(signed: &Value) -> &str {
    signed["session"]["token"].as_str().unwrap()
}

#[tokio::test]
async fn standalone_requires_trusted_initialization_and_limits_each_session() {
    let dir = tempfile::tempdir().unwrap();
    let password = "temporary-password";
    let mut command = Command::new(env!("CARGO_BIN_EXE_taskrail-server"));
    command
        .arg("--db")
        .arg(dir.path().join("db.sqlite3"))
        .args(["--bind", "127.0.0.1:0", "--owner", "所有者"])
        .env_remove("TASKRAIL_OWNER_PASSWORD")
        .stdout(Stdio::piped());
    assert!(!command.output().unwrap().status.success());
    let _ = rustls::crypto::ring::default_provider().install_default();
    let mut server = Server {
        child: command
            .env("TASKRAIL_OWNER_PASSWORD", password)
            .spawn()
            .unwrap(),
        client: Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap(),
        url: String::new(),
    };
    let mut line = String::new();
    BufReader::new(server.child.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let info: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(info["lan"], false);
    assert!(info.get("certificate").is_none());
    server.url = info["urls"][0].as_str().unwrap().to_owned();
    assert!(server.url.starts_with("http://127.0.0.1:"));
    let health: Value = server
        .client
        .get(format!("{}/api/v1/health", server.url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health, json!({"service":"taskrail"}));
    for bearer in ["", "local"] {
        assert_eq!(
            server.rpc(bearer, "list_topics", json!({}), 401).await["code"],
            "UNAUTHORIZED"
        );
    }
    server
        .rpc(
            "",
            "login",
            json!({"name":"所有者","password":"wrong"}),
            401,
        )
        .await;
    let owner = server
        .rpc(
            "",
            "login",
            json!({"name":"所有者","password":password}),
            200,
        )
        .await;
    let admin = token(&owner);
    server
        .rpc(admin, "restore_topic_backup", json!({"id":"x"}), 400)
        .await;
    server
        .rpc(admin, "profile", json!({"actor":"local"}), 400)
        .await;
    let id = uuid::Uuid::new_v4().to_string();
    let doc = server
        .rpc(
            admin,
            "create_topic",
            json!({"input":{"id":id,"name":"我的主题","text":"初稿","anchors":[]}}),
            200,
        )
        .await;
    assert_eq!(doc["revision"], 1);
    let invite = server.rpc(admin, "invite", json!({}), 200).await;
    let guest = server
        .rpc(
            "",
            "register",
            json!({"name":"成员","password":password,"invite":invite["token"]}),
            200,
        )
        .await;
    let user = token(&guest);
    assert_eq!(
        server.rpc(user, "list_topics", json!({}), 200).await,
        json!([])
    );
    server.rpc(user, "read_topic", json!({"id":id}), 403).await;
    let edit = json!({"input":{"id":id,"expectedRevision":1,"operationId":uuid::Uuid::new_v4().to_string(),"text":"修订","anchors":[]}});
    for role in ["viewer", "editor"] {
        assert!(server
            .rpc(
                admin,
                "set_member",
                json!({"topic":id,"account":guest["profile"]["id"],"role":role}),
                200
            )
            .await
            .is_null());
        assert_eq!(
            server.rpc(user, "role", json!({"topic":id}), 200).await,
            role
        );
        server
            .rpc(
                user,
                "save_topic",
                edit.clone(),
                if role == "viewer" { 403 } else { 200 },
            )
            .await;
    }
    let code = server.rpc(user, "pairing_code", json!({}), 200).await;
    let pair = json!({"code":code["token"]});
    let device = server.rpc("", "pair", pair.clone(), 200).await;
    assert_eq!(device["profile"], guest["profile"]);
    server.rpc("", "pair", pair, 401).await;
    assert_eq!(
        server
            .rpc(token(&device), "read_topic", json!({"id":id}), 200)
            .await["text"],
        "修订"
    );
    server
        .rpc(user, "revoke", json!({"id":code["id"]}), 200)
        .await;
    server.rpc(token(&device), "profile", json!({}), 401).await;
    let agent = server
        .rpc(user, "create_agent", json!({"name":"小墨"}), 200)
        .await;
    assert_eq!(
        server.rpc(user, "agents", json!({}), 200).await[0]["rights"],
        json!({"canUse":true,"canManage":true})
    );
    server
        .rpc(token(&agent), "read_topic", json!({"id":id}), 403)
        .await;
    let profile = server
        .rpc(user, "provision_agent", json!({"name":"配对助手"}), 200)
        .await;
    let agent_id = json!({"agent":profile["id"]});
    server.rpc("", "agent_binding", agent_id.clone(), 401).await;
    let pairing = server
        .rpc(user, "issue_agent_pairing", agent_id.clone(), 200)
        .await;
    let pair = json!({"bindingId":pairing["bindingId"],"code":pairing["code"]});
    let paired = server.rpc("", "pair_agent", pair.clone(), 200).await;
    assert_eq!(paired["profile"], profile);
    assert_eq!(
        server.rpc("", "pair_agent", pair, 401).await["code"],
        "UNAUTHORIZED"
    );
    let refresh = json!({"bindingId":pairing["bindingId"],"refreshToken":paired["refreshToken"]});
    let refreshed = server
        .rpc("", "refresh_agent_binding", refresh.clone(), 200)
        .await;
    assert_ne!(refreshed["refreshToken"], paired["refreshToken"]);
    assert_eq!(
        server.rpc(token(&paired), "profile", json!({}), 200).await,
        profile
    );
    server
        .rpc(token(&refreshed), "read_topic", json!({"id":id}), 403)
        .await;
    server
        .rpc(user, "revoke_agent_session", agent_id, 200)
        .await;
    server
        .rpc(token(&refreshed), "profile", json!({}), 401)
        .await;
    server
        .rpc(
            "",
            "refresh_agent_binding",
            json!({"bindingId":pairing["bindingId"],"refreshToken":refreshed["refreshToken"]}),
            401,
        )
        .await;
    server
        .rpc(
            admin,
            "set_member",
            json!({"topic":id,"account":guest["profile"]["id"],"role":null}),
            200,
        )
        .await;
    server.rpc(user, "read_topic", json!({"id":id}), 403).await;
    server.rpc(user, "logout", json!({}), 200).await;
    server.rpc(user, "profile", json!({}), 401).await;
}
