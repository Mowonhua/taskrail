#![cfg(not(target_os = "android"))]

use base64::{engine::general_purpose::STANDARD, Engine};
use http_body_util::{BodyExt, Full};
use hyper::{
    body::{Bytes, Incoming},
    header::{AUTHORIZATION, CONTENT_TYPE, LOCATION},
    server::conn::http1,
    service::service_fn,
    Request, Response, StatusCode,
};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use std::{
    convert::Infallible,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Output, Stdio},
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc, Arc, Mutex,
    },
    time::Duration,
};
use taskrail_lib::{
    agent_mcp::{McpBody, McpService},
    topics::{TopicError, TopicRepository},
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpListener,
    task::JoinHandle,
};
use tokio_rustls::TlsAcceptor;

type Calls = Arc<Mutex<Vec<(String, Value)>>>;

struct Server {
    url: String,
    calls: Calls,
    task: JoinHandle<()>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn response(status: StatusCode, data: Value) -> Response<McpBody> {
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json")
        .body(Full::new(Bytes::from(data.to_string())).boxed())
        .unwrap()
}

fn invalid(code: &'static str) -> TopicError {
    TopicError {
        code,
        message: "测试服务拒绝调用",
    }
}

async fn route(
    request: Request<Incoming>,
    repo: TopicRepository,
    mcp: McpService,
    calls: Calls,
) -> Result<Response<McpBody>, Infallible> {
    if request.uri().path() == "/mcp" {
        return Ok(mcp.handle(request).await);
    }
    assert_eq!(request.method(), hyper::Method::POST);
    assert_eq!(request.uri().path(), "/api/v1/rpc");
    let token = request.headers()[AUTHORIZATION]
        .to_str()
        .unwrap()
        .strip_prefix("Bearer ")
        .unwrap()
        .to_owned();
    let request: Value =
        serde_json::from_slice(&request.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let result = tokio::task::spawn_blocking(move || rpc(&repo, &calls, &token, request))
        .await
        .unwrap();
    Ok(match result {
        Ok(data) => response(StatusCode::OK, data),
        Err(error) => response(StatusCode::FORBIDDEN, json!(error)),
    })
}

fn rpc(
    repo: &TopicRepository,
    calls: &Calls,
    token: &str,
    request: Value,
) -> taskrail_lib::topics::Result<Value> {
    let profile = repo.session(token).profile()?;
    calls
        .lock()
        .unwrap()
        .push((profile.id.clone(), request.clone()));
    let params = &request["params"];
    Ok(match request["action"].as_str().unwrap() {
        "profile" => json!(profile),
        "inbox" => json!([{"id":15, "kind":"pending", "assignmentId":"assignment-1"}]),
        "ack" => Value::Null,
        "assignment" if params["id"] == "denied" => return Err(invalid("TOPIC_FORBIDDEN")),
        "assignment" if params["id"] == "echo" => json!({"echo":token}),
        "claim" => json!({"assignment":{"id":params["id"],"fence":7}, "workDir":"context-only"}),
        "heartbeat" if params["fence"] != 7 => return Err(invalid("STALE_LEASE")),
        "heartbeat" | "deliver" | "resume" | "confirm_stop" => json!({
            "id":params["id"],"state":"running","fence":7,"updatedAt":42,"agent":profile
        }),
        "post_comment" if params["fence"] != 7 || params["assignmentId"] != "assignment-1" => {
            return Err(invalid("STALE_LEASE"))
        }
        "accept" if profile.name != "Reviewer" => return Err(invalid("TOPIC_FORBIDDEN")),
        _ => json!({"params":params,"actor":profile.id}),
    })
}

async fn start(repo: TopicRepository, tls: Option<TlsAcceptor>) -> Server {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let scheme = if tls.is_some() { "https" } else { "http" };
    let url = format!("{scheme}://{}", listener.local_addr().unwrap());
    let calls: Calls = Default::default();
    let dispatch_repo = repo.clone();
    let dispatch_calls = calls.clone();
    let mcp = McpService::new(
        repo.clone(),
        &[url.parse().unwrap()],
        move |token, request| rpc(&dispatch_repo, &dispatch_calls, token, request),
    )
    .unwrap();
    let server_calls = calls.clone();
    let task = tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let repo = repo.clone();
            let mcp = mcp.clone();
            let calls = server_calls.clone();
            let tls = tls.clone();
            tokio::spawn(async move {
                if let Some(tls) = tls {
                    if let Ok(socket) = tls.accept(socket).await {
                        serve(socket, repo, mcp, calls).await;
                    }
                } else {
                    serve(socket, repo, mcp, calls).await;
                }
            });
        }
    });
    Server { url, calls, task }
}

async fn serve(
    socket: impl AsyncRead + AsyncWrite + Unpin,
    repo: TopicRepository,
    mcp: McpService,
    calls: Calls,
) {
    let handler =
        service_fn(move |request| route(request, repo.clone(), mcp.clone(), calls.clone()));
    let _ = http1::Builder::new()
        .serve_connection(TokioIo::new(socket), handler)
        .await;
}

fn cli() -> Command {
    let mut cli = Command::new(env!("CARGO_BIN_EXE_taskrail-agent"));
    for key in [
        "TASKRAIL_AGENT_TOKEN",
        "TASKRAIL_AGENT_URL",
        "TASKRAIL_AGENT_CERTIFICATE",
        "TASKRAIL_AGENT_WORKSPACE",
        "TASKRAIL_AGENT_CONFIG_DIR",
    ] {
        cli.env_remove(key);
    }
    cli
}

fn env_cli(url: &str, token: &str) -> Command {
    let mut cli = cli();
    cli.env("TASKRAIL_AGENT_URL", url)
        .env("TASKRAIL_AGENT_TOKEN", token);
    cli
}

fn bound_cli(store: &Path, workspace: &Path, url: &str) -> Command {
    let mut cli = cli();
    cli.env("TASKRAIL_AGENT_CONFIG_DIR", store)
        .arg("--workspace")
        .arg(workspace)
        .arg("--url")
        .arg(url);
    cli
}

fn cli_input(mut command: Command, input: &str) -> Output {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.as_bytes())
        .unwrap();
    child.wait_with_output().unwrap()
}

fn result(output: Output) -> Value {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output.stderr.is_empty());
    serde_json::from_slice(&output.stdout).unwrap()
}

fn assert_error(output: Output, code: &str, token: &str) {
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(!String::from_utf8_lossy(&output.stderr).contains(token));
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stderr).unwrap()["code"],
        code
    );
}

fn request(id: u64, method: &str, params: Value) -> Value {
    json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})
}

fn initialize() -> Value {
    request(
        1,
        "initialize",
        json!({
            "protocolVersion":"2025-11-25","clientInfo":{"name":"taskrail-test","version":"1"},"capabilities":{}
        }),
    )
}

fn tool(id: u64, action: &str, args: Value) -> Value {
    request(
        id,
        "tools/call",
        json!({"name":format!("taskrail_{action}"),"arguments":args}),
    )
}

struct StdioMcp {
    child: Child,
    stdin: ChildStdin,
    stdout: mpsc::Receiver<String>,
}

fn lines(output: impl Read + Send + 'static) -> mpsc::Receiver<String> {
    let mut reader = BufReader::new(output);
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        while reader.read_line(&mut line).unwrap_or(0) > 0 {
            if sender.send(std::mem::take(&mut line)).is_err() {
                break;
            }
        }
    });
    receiver
}

impl StdioMcp {
    fn spawn(mut command: Command) -> Self {
        command.arg("mcp");
        Self::start(command)
    }

    fn start(mut command: Command) -> Self {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stdout = lines(child.stdout.take().unwrap());
        Self {
            stdin: child.stdin.take().unwrap(),
            child,
            stdout,
        }
    }

    fn notify(&mut self, value: Value) {
        writeln!(self.stdin, "{value}").unwrap();
    }

    fn exchange(&mut self, request: Value) -> Value {
        let id = request["id"].clone();
        self.notify(request);
        let line = self.stdout.recv_timeout(Duration::from_secs(15)).unwrap();
        let response: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(response["id"], id);
        response
    }
}

struct LinkedServer(Child);

impl Drop for LinkedServer {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

async fn service_rpc(
    client: &reqwest::Client,
    url: &str,
    token: Option<&str>,
    action: &str,
    params: Value,
) -> reqwest::Response {
    let mut request = client
        .post(format!("{url}/api/v1/rpc"))
        .json(&json!({"action":action,"params":params}));
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    request.send().await.unwrap()
}

async fn data(response: reqwest::Response) -> Value {
    let status = response.status();
    let value: Value = response.json().await.unwrap();
    assert!(
        status.is_success(),
        "HTTP {status}，错误码 {}",
        value["code"]
    );
    value
}

fn http_client() -> reqwest::Client {
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(15))
        .build()
        .unwrap()
}

async fn launch_service(dir: &Path) -> (LinkedServer, String, reqwest::Client, Value) {
    let server_path = env!("CARGO_BIN_EXE_taskrail-server");
    let password = format!("Test-{}", uuid::Uuid::new_v4());
    let mut server = LinkedServer(
        Command::new(server_path)
            .arg("--db")
            .arg(dir.join("test.sqlite"))
            .args(["--bind", "127.0.0.1:0", "--owner", "Test Owner"])
            .env("TASKRAIL_OWNER_PASSWORD", &password)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let startup = lines(server.0.stdout.take().unwrap())
        .recv_timeout(Duration::from_secs(20))
        .unwrap();
    let info: Value = serde_json::from_str(&startup).unwrap();
    let url = info["urls"][0].as_str().unwrap();
    let address: url::Url = url.parse().unwrap();
    assert_eq!(address.host_str(), Some("127.0.0.1"));

    let client = http_client();
    let owner = data(
        service_rpc(
            &client,
            url,
            None,
            "login",
            json!({"name":"Test Owner","password":password}),
        )
        .await,
    )
    .await;
    (server, url.to_owned(), client, owner)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn merged_service_preserves_assignment_scope_at_all_entrypoints() {
    let dir = tempfile::tempdir().unwrap();
    let (_server, url, client, owner) = launch_service(dir.path()).await;
    let url = url.as_str();
    let owner_token = owner["session"]["token"].as_str().unwrap();
    let executor = data(
        service_rpc(
            &client,
            url,
            Some(owner_token),
            "create_agent",
            json!({"name":"Executor"}),
        )
        .await,
    )
    .await;
    let executor_token = executor["session"]["token"].as_str().unwrap();
    let reviewer = data(
        service_rpc(
            &client,
            url,
            Some(owner_token),
            "create_agent",
            json!({"name":"Reviewer"}),
        )
        .await,
    )
    .await;
    let reviewer_token = reviewer["session"]["token"].as_str().unwrap();
    let topic = uuid::Uuid::new_v4().to_string();
    let task = uuid::Uuid::new_v4().to_string();
    let topic_doc = data(
        service_rpc(
            &client,
            url,
            Some(owner_token),
            "create_topic",
            json!({"input":{
                "id":topic,"name":"Transport test","text":"- [ ] Task\n\nPrivate note",
                "anchors":[{"id":task,"from":0,"marker":2,"to":10}]
            }}),
        )
        .await,
    )
    .await;
    let assignment = data(service_rpc(&client, url, Some(owner_token), "delegate", json!({
        "topic":topic,"task":task,"agent":executor["profile"]["id"],"reviewer":reviewer["profile"]["id"],
        "expectedRevision":topic_doc["revision"],"includeHistory":false
    })).await).await;
    let id = &assignment["id"];

    let cli = |action: &str, params: Value| {
        let mut command = env_cli(url, executor_token);
        command.args([action, "--json"]);
        cli_input(command, &params.to_string())
    };
    let inbox = result(cli("inbox", json!({"limit":1})));
    assert_eq!(&inbox[0]["assignmentId"], id);
    assert_eq!(
        result(cli("ack", json!({"through":inbox[0]["id"]}))),
        Value::Null
    );
    let mut host = StdioMcp::spawn(env_cli(url, executor_token));
    host.exchange(initialize());
    host.notify(json!({"jsonrpc":"2.0","method":"notifications/initialized"}));
    let claim = host.exchange(tool(10, "claim", json!({"id":id})));
    let claimed = &claim["result"]["structuredContent"]["data"];
    assert_eq!(claimed.as_object().unwrap().len(), 2);
    assert_eq!(claimed["assignment"]["task"], task);
    assert_eq!(claimed["assignment"]["topic"], topic);
    assert_eq!(claimed["assignment"]["fence"], 1);
    assert!(!claim["result"]["content"].to_string().contains("Task"));
    for key in ["agent", "includeHistory", "autoComplete", "timedOut"] {
        assert!(claimed["assignment"].get(key).is_none());
    }
    let list = host.exchange(tool(11, "assignments", json!({})));
    let entry = &list["result"]["structuredContent"]["data"][0];
    assert_eq!(&entry["id"], id);
    assert!(entry["updatedAt"].is_number());
    assert!(entry["delegatorName"].is_string());
    assert_eq!(entry.as_object().unwrap().len(), 5);
    assert_eq!(claimed["text"], "- [ ] Task");
    let fence = &claimed["assignment"]["fence"];
    assert_eq!(
        service_rpc(
            &client,
            url,
            Some(executor_token),
            "read_topic",
            json!({"id":topic})
        )
        .await
        .status(),
        StatusCode::FORBIDDEN
    );
    let comment = data(
        service_rpc(
            &client,
            url,
            Some(owner_token),
            "post_comment",
            json!({
                "topic":topic,"task":task,"body":"请补充结果","mentions":[executor["profile"]["id"]]
            }),
        )
        .await,
    )
    .await;
    let notice = result(cli("inbox", json!({"after":inbox[0]["id"]})));
    assert_eq!(notice[0]["comments"][0]["id"], comment["id"]);

    let index = host.exchange(tool(12, "inbox", json!({})));
    let event = &index["result"]["structuredContent"]["data"][0];
    assert_eq!(event["commentId"], comment["id"]);
    assert_eq!(event.as_object().unwrap().len(), 5);
    let detail = host.exchange(tool(
        13,
        "assignment",
        json!({"id":id,"includeEvents":true,"includeTasks":true,"textOnly":true}),
    ));
    assert!(detail["result"].get("structuredContent").is_none());
    let payload: Value =
        serde_json::from_str(detail["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    let view = &payload["data"];
    assert_eq!(payload["notifications"]["hasUnread"], true);
    assert_eq!(view["tasks"][0], task);
    assert_eq!(view["events"][1]["state"], "running");
    assert_eq!(view["comments"][0]["id"], event["commentId"]);
    assert_eq!(view["comments"][0]["author"].as_object().unwrap().len(), 2);
    for key in ["avatar", "likes", "liked", "null"] {
        assert!(!payload.to_string().contains(key));
    }
    let mut like = json!({"id":comment["id"],"liked":true,"assignmentId":id,"fence":fence});
    let liked = host.exchange(tool(16, "like_comment", like.clone()));
    assert_eq!(
        liked["result"]["structuredContent"]["data"],
        json!({"id":comment["id"],"liked":true,"likes":1})
    );
    assert_eq!(result(cli("like_comment", like.clone()))["likes"], 1);
    like["liked"] = json!(false);
    assert_eq!(result(cli("like_comment", like.clone()))["likes"], 0);
    like["liked"] = json!("false");
    let invalid = host.exchange(tool(17, "like_comment", like));
    assert_eq!(
        invalid["result"]["structuredContent"]["error"]["code"],
        "INVALID_ARGUMENT"
    );
    let params = json!({"topic":topic,"task":task,"body":"补充说明","replyTo":comment["id"],"mentions":[owner["profile"]["id"]]});
    let missing = host.exchange(tool(2, "post_comment", params.clone()));
    assert_eq!(
        missing["result"]["structuredContent"]["error"]["code"],
        "INVALID_ARGUMENT"
    );
    let mut params = params;
    params["assignmentId"] = json!(uuid::Uuid::new_v4().to_string());
    params["fence"] = fence.clone();
    let stale = host.exchange(tool(3, "post_comment", params.clone()));
    assert_eq!(
        stale["result"]["structuredContent"]["error"]["code"],
        "STALE_LEASE"
    );
    params["assignmentId"] = id.clone();
    let reply = host.exchange(tool(4, "post_comment", params));
    assert_eq!(
        reply["result"]["structuredContent"]["data"]["replyTo"],
        comment["id"]
    );

    assert_eq!(
        result(cli("deliver", json!({"id":id,"fence":fence,"body":"结果"})))["state"],
        "delivered"
    );
    let resumed = result(cli("resume", json!({"id":id,"fence":fence})));
    assert_ne!(&resumed["fence"], fence);
    assert_error(
        cli("heartbeat", json!({"id":id,"fence":fence})),
        "STALE_LEASE",
        executor_token,
    );
    assert_eq!(
        result(cli(
            "deliver",
            json!({"id":id,"fence":resumed["fence"],"body":"新结果"})
        ))["state"],
        "delivered"
    );

    let denied: Value = mcp(
        &client,
        url,
        Some(executor_token),
        tool(5, "accept", json!({"id":id})),
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(
        denied["result"]["structuredContent"]["error"]["code"],
        "TOPIC_FORBIDDEN"
    );
    let accepted: Value = mcp(
        &client,
        url,
        Some(reviewer_token),
        tool(6, "accept", json!({"id":id})),
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(
        accepted["result"]["structuredContent"]["data"]
            .as_object()
            .unwrap()
            .len(),
        4
    );
    assert_eq!(
        accepted["result"]["structuredContent"]["data"]["state"],
        "completed"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn stdio_pairing_is_private_to_each_binding() {
    let dir = tempfile::tempdir().unwrap();
    let (_server, url, client, owner) = launch_service(dir.path()).await;
    let token = owner["session"]["token"].as_str().unwrap();
    let rpc = |action: &'static str, params: Value| {
        service_rpc(&client, &url, Some(token), action, params)
    };
    let store = dir.path().join("connections");
    let command = |id: &str| {
        let mut command = env_cli(&url, token);
        command
            .current_dir(dir.path())
            .env("TASKRAIL_AGENT_CONFIG_DIR", &store)
            .args(["mcp", "--binding", id]);
        command
    };
    assert_error(
        command("../invalid").output().unwrap(),
        "AGENT_CONFIG_ERROR",
        token,
    );
    let start = |id: &str| {
        let mut host = StdioMcp::start(command(id));
        host.exchange(initialize());
        host.notify(json!({"jsonrpc":"2.0","method":"notifications/initialized"}));
        host
    };
    let profile = |host: &mut StdioMcp| {
        host.exchange(tool(9, "profile", json!({})))["result"]["structuredContent"].clone()
    };
    let mut agents = Vec::new();
    for name in ["First", "Second"] {
        let mut agent = data(rpc("provision_agent", json!({"name":name})).await).await;
        agent.as_object_mut().unwrap().remove("avatar");
        let target = json!({"agent":agent["id"]});
        let pairing = data(rpc("issue_agent_pairing", target.clone()).await).await;
        let id = pairing["bindingId"].as_str().unwrap();
        let code = pairing["code"].as_str().unwrap();
        let args = json!({"url":url,"code":code});
        let mut host = start(id);
        assert_eq!(profile(&mut host)["error"]["code"], "PAIRING_REQUIRED");
        let listed = host.exchange(request(2, "tools/list", json!({})));
        assert!(listed["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["name"] == "taskrail_pair"));
        let wrong = host.exchange(tool(
            3,
            "pair",
            json!({"url":url,"code":uuid::Uuid::new_v4().to_string()}),
        ));
        assert_eq!(wrong["result"]["isError"], true);
        let paired = host.exchange(tool(4, "pair", args.clone()));
        assert_eq!(
            paired["result"]["structuredContent"]["data"],
            json!({"paired":true,"agent":agent})
        );
        assert!(!paired.to_string().contains(code));
        assert_eq!(profile(&mut host)["data"], agent);
        assert_eq!(
            host.exchange(tool(5, "pair", args))["result"]["isError"],
            true
        );
        assert_eq!(
            data(rpc("agent_binding", target).await).await["state"],
            "paired"
        );
        let mut file = store.join("stdio").join(id);
        file.set_extension(if cfg!(windows) { "dpapi" } else { "json" });
        let bytes = std::fs::read(&file).unwrap();
        assert!(!bytes
            .windows(code.len())
            .any(|chunk| chunk == code.as_bytes()));
        #[cfg(windows)]
        assert!(serde_json::from_slice::<Value>(&bytes).is_err());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&file).unwrap().permissions().mode() & 0o077,
                0
            );
        }
        drop(host);
        let mut restarted = start(id);
        assert_eq!(profile(&mut restarted)["data"], agent);
        assert_eq!(
            restarted.exchange(request(6, "tools/list", json!({})))["result"]["tools"]
                .as_array()
                .unwrap()
                .len(),
            15
        );
        assert_ne!(std::fs::read(&file).unwrap(), bytes);
        agents.push((agent, id.to_owned(), file, restarted));
    }
    let [(first, first_id, file, mut a), (second, second_id, other_file, mut b)] =
        agents.try_into().ok().unwrap();
    let mut concurrent = start(&first_id);
    assert_eq!(profile(&mut concurrent)["data"], first);
    assert_eq!(profile(&mut a)["data"], first);
    drop(concurrent);
    let saved = std::fs::read(&file).unwrap();
    std::fs::copy(&other_file, &file).unwrap();
    assert_error(
        command(&first_id).output().unwrap(),
        "AGENT_CONFIG_ERROR",
        token,
    );
    std::fs::write(&file, saved).unwrap();
    data(rpc("revoke_agent_session", json!({"agent":first["id"]})).await).await;
    assert_eq!(profile(&mut a)["error"]["code"], "UNAUTHORIZED");
    assert!(!file.exists());
    assert!(!file.with_extension("lock").exists());
    assert_eq!(profile(&mut b)["data"], second);

    let unregister = |id: &str| {
        env_cli(&url, token)
            .env("TASKRAIL_AGENT_CONFIG_DIR", &store)
            .args(["unregister", "--binding", id, "--json"])
            .output()
            .unwrap()
    };
    assert_error(unregister(&first_id), "AGENT_CONFIG_ERROR", token);
    assert_eq!(profile(&mut b)["data"], second);
    let deleted = result(unregister(&second_id));
    assert_eq!(deleted["agentId"], second["id"]);
    assert_eq!(deleted["credentialsRemoved"], true);
    assert!(deleted["guide"].as_str().unwrap().contains(&second_id));
    assert!(!deleted.to_string().contains(token));
    assert!(!other_file.exists());
    assert!(!other_file.with_extension("lock").exists());
    assert_eq!(profile(&mut b)["error"]["code"], "UNAUTHORIZED");
    assert!(!other_file.with_extension("lock").exists());
    let remaining = data(rpc("agents", json!({})).await).await;
    assert_eq!(remaining.as_array().unwrap().len(), 1);
    assert_eq!(remaining[0]["profile"]["id"], first["id"]);
}

impl Drop for StdioMcp {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

async fn notification_receiver() -> (
    String,
    tokio::sync::mpsc::UnboundedReceiver<(String, Value)>,
) {
    let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}/bot", socket.local_addr().unwrap());
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    tokio::spawn(async move {
        let mut failed = false;
        while let Ok((connection, _)) = socket.accept().await {
            let dispatch = service_fn(|request: Request<Incoming>| {
                assert_eq!(request.uri().path(), "/bot");
                assert_eq!(request.headers()[AUTHORIZATION], "Bearer host-private");
                let key = request.headers()["Idempotency-Key"]
                    .to_str()
                    .unwrap()
                    .to_owned();
                let tx = tx.clone();
                async move {
                    let data: Value = serde_json::from_slice(
                        &request.into_body().collect().await.unwrap().to_bytes(),
                    )
                    .unwrap();
                    tx.send((key, data)).unwrap();
                    let status = if failed {
                        StatusCode::ACCEPTED
                    } else {
                        StatusCode::SERVICE_UNAVAILABLE
                    };
                    Ok::<_, Infallible>(response(status, json!({})))
                }
            });
            let _ = http1::Builder::new()
                .keep_alive(false)
                .serve_connection(TokioIo::new(connection), dispatch)
                .await;
            failed = true;
            if tx.is_closed() {
                break;
            }
        }
    });
    (address, rx)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn notify_verifies_retries_and_wakes_without_consuming_the_inbox() {
    let dir = tempfile::tempdir().unwrap();
    let (_server, url, client, owner) = launch_service(dir.path()).await;
    let owner_token = owner["session"]["token"].as_str();
    let rpc = |action: &'static str, params: Value| {
        service_rpc(&client, &url, owner_token, action, params)
    };
    let agent = data(rpc("provision_agent", json!({"name":"Listener"})).await).await;
    let ticket = data(rpc("issue_agent_pairing", json!({"agent":agent["id"]})).await).await;
    let id = ticket["bindingId"].as_str().unwrap();
    let config = dir.path().join("connections");
    let command = || {
        let mut cmd = cli();
        cmd.env("TASKRAIL_AGENT_CONFIG_DIR", &config);
        cmd
    };
    let mut cmd = command();
    cmd.args(["mcp", "--binding", id]);
    let mut bot = StdioMcp::start(cmd);
    bot.exchange(initialize());
    bot.notify(json!({"jsonrpc":"2.0","method":"notifications/initialized"}));
    let paired = bot.exchange(tool(2, "pair", json!({"url":url,"code":ticket["code"]})));
    assert_eq!(
        paired["result"]["structuredContent"]["data"]["paired"],
        true
    );
    let (endpoint, mut notifications) = notification_receiver().await;
    let mut configure = command();
    configure.args(["notify", "configure", "--binding", id]);
    let body = json!({"url":endpoint,"headers":{"Authorization":"Bearer host-private"}});
    let receipt = result(cli_input(configure, &body.to_string()));
    assert_eq!(receipt["notificationStatus"], "verifying");
    assert!(!receipt.to_string().contains(&endpoint));
    assert!(!receipt.to_string().contains("host-private"));
    async fn get(
        rx: &mut tokio::sync::mpsc::UnboundedReceiver<(String, Value)>,
    ) -> (String, Value) {
        tokio::time::timeout(Duration::from_secs(10), rx.recv())
            .await
            .unwrap()
            .unwrap()
    }
    let first = get(&mut notifications).await;
    let retried = get(&mut notifications).await;
    assert_eq!(first, retried);
    let code = first.1["text"]
        .as_str()
        .unwrap()
        .split_once("为 ")
        .unwrap()
        .1
        .split('。')
        .next()
        .unwrap();
    let verify = bot.exchange(tool(3, "profile", json!({"notifyCode":code})));
    assert_eq!(
        verify["result"]["structuredContent"]["data"]["id"],
        agent["id"]
    );
    assert_eq!(
        data(rpc("agents", json!({})).await).await[0]["notificationStatus"],
        "verified"
    );
    let topic = uuid::Uuid::new_v4().to_string();
    let task = uuid::Uuid::new_v4().to_string();
    let doc = data(
        rpc(
            "create_topic",
            json!({"input":{
                "id": topic, "name":"Private name", "text":"- [ ] Task\n\nPrivate note",
                "anchors":[{"id":task,"from":0,"marker":2,"to":10}]
            }}),
        )
        .await,
    )
    .await;
    let assignment = data(
        rpc(
            "delegate",
            json!({
                "topic":topic, "task":task, "agent":agent["id"],
                "expectedRevision":doc["revision"], "includeHistory":false
            }),
        )
        .await,
    )
    .await;
    let pending = get(&mut notifications).await;
    assert!(pending.1["text"].as_str().unwrap().contains("委托"));
    assert!(!pending.1.to_string().contains("Private"));
    let unread = bot.exchange(tool(4, "inbox", json!({})));
    assert_eq!(
        unread["result"]["structuredContent"]["data"][0]["kind"],
        "pending"
    );
    let claim = bot.exchange(tool(5, "claim", json!({"id":assignment["id"]})));
    let fence = &claim["result"]["structuredContent"]["data"]["assignment"]["fence"];
    data(
        rpc(
            "post_comment",
            json!({"topic":topic,"task":task,"body":"private comment","mentions":[agent["id"]]}),
        )
        .await,
    )
    .await;
    let comment = get(&mut notifications).await;
    assert_ne!(comment.0, pending.0);
    assert!(!comment.1.to_string().contains("private comment"));
    let heartbeat = bot.exchange(tool(
        6,
        "heartbeat",
        json!({"id":assignment["id"],"fence":fence}),
    ));
    assert_eq!(
        heartbeat["result"]["structuredContent"]["notifications"]["hasUnread"],
        true
    );
    let retest = result(
        command()
            .args(["notify", "test", "--binding", id])
            .output()
            .unwrap(),
    );
    assert_eq!(retest["notificationStatus"], "verifying");
    let challenge = get(&mut notifications).await;
    assert!(challenge.1["text"].as_str().unwrap().contains("notifyCode"));
    assert_ne!(challenge.0, first.0);
    assert!(
        tokio::time::timeout(Duration::from_millis(1000), notifications.recv())
            .await
            .is_err()
    );
    data(rpc("revoke_agent_session", json!({"agent":agent["id"]})).await).await;
    let _ = bot.exchange(tool(7, "profile", json!({})));
    assert!(!config.join("notify").join(format!("{id}.target")).exists());
    tokio::time::timeout(Duration::from_secs(8), async {
        let lock = std::fs::File::open(config.join("notify/daemon.lock")).unwrap();
        while lock.try_lock().is_err() {
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
    })
    .await
    .unwrap();
}

async fn mcp(
    client: &reqwest::Client,
    url: &str,
    token: Option<&str>,
    payload: Value,
) -> reqwest::Response {
    let mut call = client
        .post(format!("{url}/mcp"))
        .header("Accept", "application/json, text/event-stream")
        .header("MCP-Protocol-Version", "2025-11-25")
        .json(&payload);
    if let Some(token) = token {
        call = call.bearer_auth(token);
    }
    call.send().await.unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn cli_and_stdio_share_operations_and_bindings_are_scoped() {
    let dir = tempfile::tempdir().unwrap();
    let store = dir.path().join("bindings");
    let workspace = |name: &str| -> PathBuf {
        let folder = dir.path().join(name);
        std::fs::create_dir(&folder).unwrap();
        folder
    };
    let first = workspace("first");
    let second = workspace("second");
    let repo = TopicRepository::open(dir.path().join("one.sqlite")).unwrap();
    let remote = TopicRepository::open(dir.path().join("two.sqlite")).unwrap();
    let executor = repo.local().create_agent("Executor", None).unwrap();
    let reviewer = repo.local().create_agent("Reviewer", None).unwrap();
    let other = remote.local().create_agent("Other", None).unwrap();
    let server = start(repo.clone(), None).await;
    let other_server = start(remote, None).await;

    for (workspace, url, signed_in) in [
        (&first, &server.url, &executor),
        (&second, &server.url, &reviewer),
        (&first, &other_server.url, &other),
    ] {
        let mut command = bound_cli(&store, workspace, url);
        command.arg("connect");
        let output = cli_input(command, &signed_in.session.token);
        assert!(!String::from_utf8_lossy(&output.stdout).contains(&signed_in.session.token));
        assert_eq!(result(output)["id"], signed_in.profile.id);
    }
    assert_eq!(std::fs::read_dir(&first).unwrap().count(), 0);
    assert_eq!(std::fs::read_dir(&second).unwrap().count(), 0);
    assert_error(
        bound_cli(&store, &second, &other_server.url)
            .arg("profile")
            .output()
            .unwrap(),
        "AGENT_CONFIG_ERROR",
        &reviewer.session.token,
    );
    assert_eq!(
        result(
            bound_cli(&store, &first, &other_server.url)
                .arg("profile")
                .output()
                .unwrap()
        )["id"],
        other.profile.id
    );
    let help = cli().args(["claim", "--help"]).output().unwrap();
    assert!(help.status.success());
    assert!(String::from_utf8_lossy(&help.stdout).contains("--json"));

    let mut host = StdioMcp::spawn(bound_cli(&store, &first, &server.url));
    assert_eq!(
        host.exchange(initialize())["result"]["serverInfo"]["name"],
        "taskrail"
    );
    host.notify(json!({"jsonrpc":"2.0","method":"notifications/initialized"}));
    let tools = host.exchange(request(2, "tools/list", json!({})));
    let tools = tools["result"]["tools"].as_array().unwrap();
    let like = tools
        .iter()
        .find(|tool| tool["name"] == "taskrail_like_comment")
        .unwrap();
    assert_eq!(
        like["inputSchema"]["properties"]["liked"]["type"],
        "boolean"
    );
    assert_eq!(
        like["inputSchema"]["required"],
        json!(["id", "liked", "assignmentId", "fence"])
    );
    let post = tools
        .iter()
        .find(|tool| tool["name"] == "taskrail_post_comment")
        .unwrap();
    assert_eq!(post["inputSchema"]["additionalProperties"], false);
    assert_eq!(
        post["inputSchema"]["required"],
        json!(["topic", "task", "body", "assignmentId", "fence"])
    );
    for forbidden in [
        "taskrail_delegate",
        "taskrail_read_topic",
        "taskrail_create_agent",
    ] {
        assert!(!tools.iter().any(|tool| tool["name"] == forbidden));
    }
    assert_eq!(
        host.exchange(tool(3, "profile", json!({})))["result"]["structuredContent"]["data"]["id"],
        executor.profile.id
    );
    assert_eq!(
        host.exchange(tool(
            4,
            "claim",
            json!({"id":"assignment-1","actor":"local"})
        ))["result"]["structuredContent"]["error"]["code"],
        "INVALID_ARGUMENT"
    );

    for (id, action, params) in [
        (5, "inbox", json!({"after":10,"limit":5})),
        (6, "ack", json!({"through":15})),
        (7, "claim", json!({"id":"assignment-1"})),
        (8, "heartbeat", json!({"id":"assignment-1","fence":7})),
        (9, "comments", json!({"topic":"topic-1","task":"task-1"})),
        (
            10,
            "post_comment",
            json!({"topic":"topic-1","task":"task-1","body":"请补充结果","assignmentId":"assignment-1","fence":7,"replyTo":"comment-1","mentions":[reviewer.profile.id]}),
        ),
        (
            11,
            "deliver",
            json!({"id":"assignment-1","fence":7,"body":"已完成"}),
        ),
        (12, "resume", json!({"id":"assignment-1","fence":7})),
        (13, "confirm_stop", json!({"id":"assignment-1","fence":7})),
    ] {
        let stdio = host.exchange(tool(id, action, params.clone()));
        let mut command = bound_cli(&store, &first, &server.url);
        command.args([action, "--json"]);
        let cli = result(cli_input(command, &params.to_string()));
        let data = &stdio["result"]["structuredContent"]["data"];
        assert!(!stdio["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("assignment-1"));
        if matches!(action, "heartbeat" | "deliver" | "resume" | "confirm_stop") {
            assert_eq!(
                data,
                &json!({"id":"assignment-1","state":"running","fence":7,"updatedAt":42})
            );
            assert!(cli.get("agent").is_some());
        } else {
            assert_eq!(data, &cli);
        }
        assert!(server.calls.lock().unwrap().contains(&(
            executor.profile.id.clone(),
            json!({"action":action,"params":params})
        )));
    }
    let missing = host.exchange(tool(
        18,
        "post_comment",
        json!({"topic":"topic-1","task":"task-1","body":"回复","fence":7}),
    ));
    assert_eq!(
        missing["result"]["structuredContent"]["error"]["code"],
        "INVALID_ARGUMENT"
    );
    let reassigned = host.exchange(tool(
        19,
        "post_comment",
        json!({"topic":"topic-1","task":"task-1","body":"迟到回复","assignmentId":"older","fence":7}),
    ));
    assert_eq!(
        reassigned["result"]["structuredContent"]["error"]["code"],
        "STALE_LEASE"
    );
    let stale = host.exchange(tool(
        14,
        "heartbeat",
        json!({"id":"assignment-1","fence":6}),
    ));
    assert_eq!(stale["result"]["isError"], true);
    assert_eq!(
        stale["result"]["structuredContent"]["error"]["code"],
        "STALE_LEASE"
    );
    let mut command = bound_cli(&store, &second, &server.url);
    command.args(["accept", "--json"]);
    assert_eq!(
        result(cli_input(command, r#"{"id":"assignment-1"}"#))["actor"],
        reviewer.profile.id
    );
    let denied = host.exchange(tool(15, "accept", json!({"id":"assignment-1"})));
    assert_eq!(
        denied["result"]["structuredContent"]["error"]["code"],
        "TOPIC_FORBIDDEN"
    );
    let echo = host.exchange(tool(16, "assignment", json!({"id":"echo"})));
    assert!(!echo.to_string().contains(&executor.session.token));
    assert_eq!(
        echo["result"]["structuredContent"]["data"]["echo"],
        "[已隐藏]"
    );
    repo.local()
        .revoke_agent_session(&executor.profile.id)
        .unwrap();
    assert_eq!(
        host.exchange(tool(17, "inbox", json!({})))["result"]["structuredContent"]["error"]["code"],
        "UNAUTHORIZED"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn http_mcp_revalidates_the_bearer_for_every_request() {
    let dir = tempfile::tempdir().unwrap();
    let repo = TopicRepository::open(dir.path().join("db.sqlite")).unwrap();
    let human = repo
        .register(
            &repo.local().invite().unwrap().token,
            "Human",
            "temporary-test-password",
            None,
        )
        .unwrap();
    let executor = repo.local().create_agent("Executor", None).unwrap();
    let reviewer = repo.local().create_agent("Reviewer", None).unwrap();
    let server = start(repo.clone(), None).await;
    let client = http_client();
    let url = &server.url;
    assert_error(
        env_cli(url, &human.session.token)
            .arg("profile")
            .output()
            .unwrap(),
        "FORBIDDEN",
        &human.session.token,
    );
    let unauthorized = mcp(&client, url, None, initialize()).await;
    assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(unauthorized.headers()["www-authenticate"], "Bearer");
    assert_eq!(
        mcp(&client, url, Some("local"), initialize())
            .await
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        mcp(&client, url, Some(&human.session.token), initialize())
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    let initialized = mcp(&client, url, Some(&executor.session.token), initialize()).await;
    assert_eq!(initialized.status(), StatusCode::OK);
    assert!(initialized.headers().get("mcp-session-id").is_none());
    assert_eq!(
        initialized.json::<Value>().await.unwrap()["result"]["serverInfo"]["name"],
        "taskrail"
    );
    let listed: Value = mcp(
        &client,
        url,
        Some(&executor.session.token),
        request(2, "tools/list", json!({})),
    )
    .await
    .json()
    .await
    .unwrap();
    assert!(listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .any(|tool| tool["name"] == "taskrail_claim"));
    for (agent, id) in [(&executor, 3), (&reviewer, 4)] {
        let call: Value = mcp(
            &client,
            url,
            Some(&agent.session.token),
            tool(id, "profile", json!({})),
        )
        .await
        .json()
        .await
        .unwrap();
        assert_eq!(
            call["result"]["structuredContent"]["data"]["id"],
            agent.profile.id
        );
    }
    let forged: Value = mcp(
        &client,
        url,
        Some(&executor.session.token),
        tool(5, "claim", json!({"id":"assignment-1","actor":"local"})),
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(
        forged["result"]["structuredContent"]["error"]["code"],
        "INVALID_ARGUMENT"
    );
    let denials: Value = mcp(
        &client,
        url,
        Some(&executor.session.token),
        tool(6, "assignment", json!({"id":"denied"})),
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(
        denials["result"]["structuredContent"]["error"]["code"],
        "TOPIC_FORBIDDEN"
    );
    let origin = client
        .post(format!("{url}/mcp"))
        .header("Origin", "https://wrong.invalid")
        .header("Accept", "application/json, text/event-stream")
        .bearer_auth(&executor.session.token)
        .json(&initialize())
        .send()
        .await
        .unwrap();
    assert_eq!(origin.status(), StatusCode::FORBIDDEN);
    repo.local()
        .rotate_agent_session(&executor.profile.id)
        .unwrap();
    assert_eq!(
        mcp(
            &client,
            url,
            Some(&executor.session.token),
            tool(7, "inbox", json!({}))
        )
        .await
        .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        mcp(
            &client,
            url,
            Some(&reviewer.session.token),
            tool(8, "inbox", json!({}))
        )
        .await
        .status(),
        StatusCode::OK
    );
    assert!(!server
        .calls
        .lock()
        .unwrap()
        .iter()
        .any(|(_, request)| request["action"] == "claim"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn cli_refuses_redirects_and_validates_the_lan_certificate_before_sending_the_token() {
    let dir = tempfile::tempdir().unwrap();
    let repo = TopicRepository::open(dir.path().join("db.sqlite")).unwrap();
    let executor = repo.local().create_agent("Executor", None).unwrap();
    let token = &executor.session.token;
    let lan = rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()]).unwrap();
    let private_key = rustls::pki_types::PrivatePkcs8KeyDer::from(lan.key_pair.serialize_der());
    let tls = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_no_client_auth()
    .with_single_cert(vec![lan.cert.der().clone()], private_key.into())
    .unwrap();
    let secure = start(repo, Some(TlsAcceptor::from(Arc::new(tls)))).await;
    let wrong = rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()]).unwrap();
    assert_error(
        env_cli(&secure.url, token)
            .env(
                "TASKRAIL_AGENT_CERTIFICATE",
                STANDARD.encode(wrong.cert.der().as_ref()),
            )
            .arg("profile")
            .output()
            .unwrap(),
        "CONNECTION_FAILED",
        token,
    );
    assert!(secure.calls.lock().unwrap().is_empty());
    assert_eq!(
        result(
            env_cli(&secure.url, token)
                .env(
                    "TASKRAIL_AGENT_CERTIFICATE",
                    STANDARD.encode(lan.cert.der().as_ref())
                )
                .arg("profile")
                .output()
                .unwrap()
        )["id"],
        executor.profile.id
    );

    let redirect = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let destination = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let redirect_url = format!("http://{}", redirect.local_addr().unwrap());
    let destination_url = format!("http://{}/api/v1/rpc", destination.local_addr().unwrap());
    let received = Arc::new(AtomicUsize::new(0));
    let receiver = received.clone();
    let target = tokio::spawn(async move {
        if let Ok((socket, _)) = destination.accept().await {
            receiver.fetch_add(1, Ordering::SeqCst);
            drop(socket);
        }
    });
    let redirector = tokio::spawn(async move {
        let (socket, _) = redirect.accept().await.unwrap();
        let redirect = service_fn(move |_req: Request<Incoming>| {
            let reply = Response::builder()
                .status(StatusCode::TEMPORARY_REDIRECT)
                .header(LOCATION, &destination_url)
                .body(Full::new(Bytes::new()))
                .unwrap();
            async move { Ok::<_, Infallible>(reply) }
        });
        let _ = http1::Builder::new()
            .serve_connection(TokioIo::new(socket), redirect)
            .await;
    });
    assert_error(
        env_cli(&redirect_url, token)
            .arg("profile")
            .output()
            .unwrap(),
        "UNEXPECTED_REDIRECT",
        token,
    );
    assert_eq!(received.load(Ordering::SeqCst), 0);
    redirector.abort();
    target.abort();
}
