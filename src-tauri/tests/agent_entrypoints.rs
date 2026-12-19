#![cfg(not(target_os = "android"))]

mod support;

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
use support::{data, opaque_login, opaque_register, service_rpc};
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

const SERVICE_DB_NAME: &str = "test.sqlite";
const SERVICE_OWNER_NAME: &str = "Test Owner";
const SERVICE_OWNER_PASSWORD: &str = "temporary-owner-password";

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
        "post_comment"
            if params.get("assignmentId").is_some()
                && (params["fence"] != 7 || params["assignmentId"] != "assignment-1") =>
        {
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
    let mut server = LinkedServer(
        Command::new(server_path)
            .arg("--db")
            .arg(dir.join(SERVICE_DB_NAME))
            .args(["--bind", "127.0.0.1:0", "--owner", SERVICE_OWNER_NAME])
            .env("TASKRAIL_OWNER_PASSWORD", SERVICE_OWNER_PASSWORD)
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
    let owner = opaque_login(&client, url, SERVICE_OWNER_NAME, SERVICE_OWNER_PASSWORD)
        .await
        .unwrap();
    (server, url.to_owned(), client, owner)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn assignment_visuals_cross_mcp_and_cli_without_json_or_duplicate_payloads() {
    use sha2::{Digest, Sha256};
    let dir = tempfile::tempdir().unwrap();
    let (_server, url, client, owner) = launch_service(dir.path()).await;
    let token = owner["session"]["token"].as_str().unwrap();
    let owner_call = |action: &'static str, params: Value| {
        service_rpc(&client, &url, Some(token), action, params)
    };
    let agent = data(owner_call("create_agent", json!({"name":"视觉"})).await).await;
    let agent_token = agent["session"]["token"].as_str().unwrap();
    let topic = uuid::Uuid::new_v4().to_string();
    let task = uuid::Uuid::new_v4().to_string();
    let text = "- [ ] 图\n  ```canvas\n  {\"id\":\"a\",\"version\":1,\"title\":\"示意\",\"elements\":[],\"files\":{}}\n  ```";
    let doc = data(owner_call("create_topic",json!({"input":{
        "id":topic,"name":"视觉测试","text":text,"anchors":[{"id":task,"from":0,"marker":2,"to":text.encode_utf16().count()}]
    }})).await).await;
    let plan = data(owner_call("visual_plan", json!({"topic":topic,"task":task})).await).await;
    let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    let bytes = STANDARD.decode(png).unwrap();
    let upload = data(owner_call("put_topic_asset",json!({
        "topic":topic,"comment":true,"id":format!("{:x}",Sha256::digest(&bytes)),"base64":png,"mimeType":"image/png",
        "uploadId":uuid::Uuid::new_v4().to_string(),"offset":0,"size":bytes.len()
    })).await).await;
    let comment = data(owner_call("post_comment",json!({
        "topic":topic, "task":task, "body":"", "images":[{"key":"screenshot","preview":upload["asset"]}]
    })).await).await;
    let assigned = data(owner_call("delegate",json!({"topic":topic,"task":task,"agent":agent["profile"]["id"],
        "expectedRevision":doc["revision"],"visuals":[{"key":plan[0]["key"],"preview":upload["asset"]}]
    })).await).await;
    let id = &assigned["id"];
    let mut host = StdioMcp::spawn(env_cli(&url, agent_token));
    host.exchange(initialize());
    host.notify(json!({"jsonrpc":"2.0","method":"notifications/initialized"}));
    let claim = host.exchange(tool(10, "claim", json!({"id":id})));
    let result_data = &claim["result"];
    assert_eq!(result_data["content"][2]["type"], "image");
    assert_eq!(result_data["content"][2]["data"], png);
    assert!(!result_data["structuredContent"].to_string().contains(png));
    assert!(!claim.to_string().contains("elements"));
    assert_eq!(result_data["content"][4]["data"], png);
    assert_eq!(
        result_data["structuredContent"]["data"]["attachments"][1]["commentId"],
        comment["id"]
    );
    let query = json!({"topic":topic,"task":task,"commentId":comment["id"],"mode":"single"});
    let page = host.exchange(tool(13, "comments", query.clone()));
    assert_eq!(page["result"]["content"][2]["data"], png);
    let mut detail = query.clone();
    detail["image"] = json!(1);
    let http_image: Value = mcp(
        &client,
        &url,
        Some(agent_token),
        tool(14, "comments", detail),
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(http_image["result"]["content"][2]["data"], png);
    let mut read = env_cli(&url, agent_token);
    read.env("TASKRAIL_AGENT_CONFIG_DIR", dir.path().join("agent"))
        .args(["comments", "--json"]);
    let cached = result(cli_input(read, &query.to_string()));
    assert_eq!(
        std::fs::read(cached["attachments"][0]["path"].as_str().unwrap()).unwrap(),
        bytes
    );
    let only = host.exchange(tool(11, "assignment", json!({"id":id,"textOnly":true})));
    assert!(!only.to_string().contains(png));
    assert!(only.to_string().contains("attachments"));
    let http: Value = mcp(
        &client,
        &url,
        Some(agent_token),
        tool(12, "assignment", json!({"id":id,"image":1})),
    )
    .await
    .json()
    .await
    .unwrap();
    assert_eq!(http["result"]["content"][2]["data"], png);
    let mut command = env_cli(&url, agent_token);
    command
        .env("TASKRAIL_AGENT_CONFIG_DIR", dir.path().join("agent"))
        .args(["assignment", "--json"]);
    let cli = result(cli_input(command, &json!({"id":id}).to_string()));
    assert!(!cli.to_string().contains(png));
    let path = Path::new(cli["attachments"][0]["path"].as_str().unwrap());
    assert!(path.is_absolute());
    assert_eq!(std::fs::read(path).unwrap(), bytes);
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
    let history = data(
        service_rpc(
            &client,
            url,
            Some(owner_token),
            "post_comment",
            json!({
                "topic":topic,"task":task,"body":"接取前的普通评论"
            }),
        )
        .await,
    )
    .await;
    let assignment = data(service_rpc(&client, url, Some(owner_token), "delegate", json!({
        "topic":topic,"task":task,"agent":executor["profile"]["id"],"reviewer":reviewer["profile"]["id"],
        "expectedRevision":topic_doc["revision"],"includeHistory":true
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
    assert_eq!(claimed["assignment"]["task"], task);
    assert_eq!(claimed["assignment"]["topic"], topic);
    assert_eq!(claimed["assignment"]["fence"], 1);
    assert!(!claim["result"]["content"].to_string().contains("Task"));
    for key in ["agent", "includeHistory", "autoComplete", "timedOut"] {
        assert!(claimed["assignment"].get(key).is_none());
    }
    assert_eq!(claimed["discussion"]["total"], 1);
    assert_eq!(claimed["comments"][0]["id"], history["id"]);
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
    assert_eq!(notice[0]["commentId"], comment["id"]);
    assert!(notice[0].get("comments").is_none());

    let index = host.exchange(tool(12, "inbox", json!({})));
    let event = &index["result"]["structuredContent"]["data"][0];
    assert_eq!(event["commentId"], comment["id"]);
    assert_eq!(event["rootId"], comment["id"]);
    assert_eq!(event["topic"], topic);
    assert_eq!(event["task"], task);
    assert_eq!(&event["assignmentId"], id);
    assert!(event.get("comments").is_none());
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
    assert_eq!(view["discussion"]["total"], 2);
    assert!(view.get("comments").is_none());
    assert!(result(cli("assignment", json!({"id":id})))["comments"]
        .as_array()
        .is_none_or(Vec::is_empty));
    let page = host.exchange(tool(14, "comments", json!({"topic":topic,"task":task})));
    let page = &page["result"]["structuredContent"]["data"];
    assert_eq!(page["items"][0]["id"], history["id"]);
    assert_eq!(page["items"][1]["id"], event["commentId"]);
    assert_eq!(page["items"][1]["author"].as_object().unwrap().len(), 2);
    assert_eq!(page["hasMore"], false);
    for key in ["avatar", "likes", "liked"] {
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
    let mut partial = params.clone();
    partial["fence"] = fence.clone();
    let missing = host.exchange(tool(2, "post_comment", partial));
    assert_eq!(
        missing["result"]["structuredContent"]["error"]["code"],
        "INVALID_ARGUMENT"
    );
    assert_eq!(
        host.exchange(tool(18, "post_comment", params.clone()))["result"]["isError"],
        true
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
    assert_error(
        cli(
            "like_comment",
            json!({"id":comment["id"],"liked":true,"assignmentId":id,"fence":fence}),
        ),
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
async fn invited_agent_reads_discussion_and_recovers_expired_sync() {
    let dir = tempfile::tempdir().unwrap();
    let (_server, url, client, owner) = launch_service(dir.path()).await;
    let owner_token = owner["session"]["token"].as_str();
    let owner_rpc = |action: &'static str, params: Value| {
        service_rpc(&client, &url, owner_token, action, params)
    };
    let signed_in = data(owner_rpc("create_agent", json!({"name":"Consultant"})).await).await;
    let agent = &signed_in["profile"]["id"];
    let token = signed_in["session"]["token"].as_str().unwrap();
    let topic = uuid::Uuid::new_v4().to_string();
    let task = uuid::Uuid::new_v4().to_string();
    let child = uuid::Uuid::new_v4().to_string();
    let scope = json!({"topic":topic,"task":task});
    data(
        owner_rpc(
            "create_topic",
            json!({"input":{
                "id":topic,"name":"Discussion","text":"- [ ] P\n  - [ ] A\n\nPrivate note",
                "anchors":[
                    {"id":task,"from":0,"marker":2,"to":17},
                    {"id":child,"from":10,"marker":12,"to":17,"parentId":task}
                ]
            }}),
        )
        .await,
    )
    .await;
    let cli = |action: &str, params: Value| {
        let mut command = env_cli(&url, token);
        command.args([action, "--json"]);
        cli_input(command, &params.to_string())
    };
    let http = |id, action: &str, args| mcp(&client, &url, Some(token), tool(id, action, args));
    assert_error(cli("task", scope.clone()), "TOPIC_FORBIDDEN", token);
    let root = data(
        owner_rpc(
            "post_comment",
            json!({"topic":topic,"task":task,"body":"讨论背景"}),
        )
        .await,
    )
    .await;
    let mention = data(
        owner_rpc("post_comment", json!({
            "topic":topic,"task":task,"body":"请看看方案","replyTo":root["id"],"mentions":[agent]
        })).await,
    )
    .await;

    let index = result(cli("inbox", json!({})));
    let event = &index[0];
    assert_eq!(event["kind"], "mention");
    assert_eq!(event["topic"], topic);
    assert_eq!(event["task"], task);
    assert_eq!(event["commentId"], mention["id"]);
    assert_eq!(event["rootId"], root["id"]);
    assert_eq!(event.get("assignmentId"), Some(&Value::Null));
    assert!(event.get("comments").is_none());

    let initialized: Value = mcp(&client, &url, Some(token), initialize())
        .await
        .json()
        .await
        .unwrap();
    let instructions = initialized["result"]["instructions"].as_str().unwrap();
    assert!(!instructions.contains("taskrail_pair"));
    let sections: Vec<_> = instructions.split("\n\n").collect();
    assert_eq!(sections.len(), 5);
    assert!(sections[0].contains("taskrail_profile"));
    let notification = sections[1];
    assert!(notification.contains("【Taskrail 自动通知】"));
    assert!(notification.contains("taskrail_inbox 仅传 eventId"));
    assert!(notification.contains("taskrail_ack 仅传同一 eventId"));
    assert!(notification.contains("through"));
    assert!(sections[2].contains("主动查看") && sections[2].contains("changes"));
    assert!(sections[3].contains("STALE_LEASE") && sections[3].contains("fence"));
    assert!(sections[4].contains("textOnly"));
    let http_task: Value = http(2, "task", scope.clone()).await.json().await.unwrap();
    let detail = &http_task["result"]["structuredContent"]["data"];
    assert_eq!(detail["text"], "- [ ] P\n  - [ ] A");
    assert_eq!(detail["tasks"], json!([task, child]));
    assert_eq!(detail["discussion"]["total"], 2);
    assert!(detail["participants"]
        .as_array()
        .unwrap()
        .iter()
        .any(|person| person["id"] == *agent));
    assert_eq!(result(cli("task", scope.clone()))["tasks"], detail["tasks"]);

    let mut host = StdioMcp::spawn(env_cli(&url, token));
    let stdio = host.exchange(initialize());
    assert_eq!(stdio["result"]["instructions"], instructions);
    host.notify(json!({"jsonrpc":"2.0","method":"notifications/initialized"}));
    let stdio_index = host.exchange(tool(2, "inbox", json!({})));
    assert_eq!(
        stdio_index["result"]["structuredContent"]["data"][0],
        *event
    );
    let mut thread = json!({
        "topic":topic,"task":task,"mode":"thread","rootId":event["rootId"],
        "commentId":event["commentId"],"limit":1
    });
    let first = host.exchange(tool(3, "comments", thread.clone()));
    let page = &first["result"]["structuredContent"]["data"];
    assert_eq!(page["items"][0]["id"], root["id"]);
    assert_eq!(page["hasMore"], true);
    thread["cursor"] = page["nextCursor"].clone();
    let second: Value = http(3, "comments", thread).await.json().await.unwrap();
    let page = &second["result"]["structuredContent"]["data"];
    assert_eq!(page["items"][0]["id"], mention["id"]);
    assert_eq!(page["hasMore"], false);
    result(cli("ack", json!({"through":event["id"]})));

    assert_eq!(
        result(cli(
            "like_comment",
            json!({"id":mention["id"],"liked":true})
        ))["liked"],
        true
    );
    let posted: Value = http(
        4,
        "post_comment",
        json!({
            "topic":topic,"task":task,"body":"我来看看","replyTo":mention["id"]
        }),
    )
    .await
    .json()
    .await
    .unwrap();
    let posted = &posted["result"]["structuredContent"]["data"];
    assert_eq!(posted["replyTo"], mention["id"]);
    result(cli(
        "comments",
        json!({"topic":topic,"task":task,"mode":"overview"}),
    ));
    let plain = data(
        owner_rpc(
            "post_comment",
            json!({"topic":topic,"task":task,"body":"普通评论"}),
        )
        .await,
    )
    .await;
    let reply = data(
        owner_rpc(
            "post_comment",
            json!({
                "topic":topic,"task":task,"body":"直接给 Agent 的回复","replyTo":posted["id"]
            }),
        )
        .await,
    )
    .await;
    let inbox = result(cli("inbox", json!({})));
    assert_eq!(inbox.as_array().unwrap().len(), 1);
    assert_eq!(inbox[0]["kind"], "reply");
    assert_eq!(inbox[0]["commentId"], reply["id"]);
    assert!(inbox[0]["rootId"].is_null());
    let single = result(cli(
        "comments",
        json!({
            "topic":topic,"task":task,"mode":"single","commentId":inbox[0]["commentId"]
        }),
    ));
    assert_eq!(single["items"].as_array().unwrap().len(), 1);
    assert_eq!(single["items"][0]["id"], reply["id"]);

    let changes = json!({"topic":topic,"task":task,"mode":"changes"});
    let delta = result(cli("comments", changes.clone()));
    assert_eq!(delta["items"].as_array().unwrap().len(), 1);
    assert_eq!(delta["items"][0]["id"], plain["id"]);
    data(owner_rpc("edit_comment", json!({"id":root["id"],"body":"背景有更新"})).await).await;
    data(owner_rpc("delete_comment", json!({"id":plain["id"]})).await).await;
    let delta = host.exchange(tool(4, "comments", changes.clone()));
    let items = delta["result"]["structuredContent"]["data"]["items"]
        .as_array()
        .unwrap();
    assert!(items
        .iter()
        .any(|item| item["id"] == root["id"] && item["body"] == "背景有更新"));
    assert!(items
        .iter()
        .any(|item| item["id"] == plain["id"] && item["change"] == "deleted"));
    {
        let conn = rusqlite::Connection::open(dir.path().join("test.sqlite")).unwrap();
        assert_eq!(
            conn.execute(
                "UPDATE discussion_sync SET synced_at = 1 WHERE agent = ?1 AND task = ?2",
                rusqlite::params![agent.as_str().unwrap(), task],
            )
            .unwrap(),
            1
        );
    }
    let expired: Value = http(5, "comments", changes.clone())
        .await
        .json()
        .await
        .unwrap();
    let summary = expired["result"]["content"][0]["text"].as_str().unwrap();
    assert!(summary.starts_with("评论同步已失效。"));
    let expired = &expired["result"]["structuredContent"]["data"];
    assert_eq!(expired["items"], json!([]));
    assert_eq!(expired["hasMore"], false);
    assert_eq!(expired["syncRequired"], true);
    assert_eq!(expired["discussion"]["syncRequired"], true);
    result(cli(
        "comments",
        json!({"topic":topic,"task":task,"mode":"overview"}),
    ));
    assert_eq!(result(cli("comments", changes))["items"], json!([]));

    data(
        owner_rpc(
            "remove_discussion_agent",
            json!({"topic":topic,"task":task,"agent":agent}),
        )
        .await,
    )
    .await;
    assert_eq!(result(cli("inbox", json!({}))), json!([]));
    assert_error(cli("task", scope), "TOPIC_FORBIDDEN", token);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn agent_renames_itself_through_cli_and_http_mcp() {
    let dir = tempfile::tempdir().unwrap();
    let (_server, url, client, owner) = launch_service(dir.path()).await;
    let owner_token = owner["session"]["token"].as_str().unwrap();
    let create = |name: &'static str| {
        service_rpc(
            &client,
            &url,
            Some(owner_token),
            "create_agent",
            json!({"name":name}),
        )
    };
    let agent = data(create("Executor").await).await;
    let reviewer = data(create("Reviewer").await).await;
    let token = agent["session"]["token"].as_str().unwrap();
    let renamed = result(
        env_cli(&url, token)
            .args(["rename", "新执行者"])
            .output()
            .unwrap(),
    );
    assert_eq!(renamed["id"], agent["profile"]["id"]);
    assert_eq!(renamed["name"], "新执行者");
    assert_eq!(renamed["avatar"], agent["profile"]["avatar"]);
    let mut duplicate = env_cli(&url, token);
    duplicate.args(["rename", "--json"]);
    assert_error(
        cli_input(duplicate, r#"{"name":"reviewer"}"#),
        "NAME_TAKEN",
        token,
    );

    let rename = |id, args| mcp(&client, &url, Some(token), tool(id, "rename", args));
    let rejected: Value = rename(22, json!({"name":"越权","agent":reviewer["profile"]["id"]}))
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(
        rejected["result"]["structuredContent"]["error"]["code"],
        "INVALID_ARGUMENT"
    );
    let renamed: Value = rename(23, json!({"name":"新名称"}))
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(
        renamed["result"]["structuredContent"]["data"]["name"],
        "新名称"
    );

    let current = result(env_cli(&url, token).arg("profile").output().unwrap());
    assert_eq!(current["name"], "新名称");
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
    let start = |id: &str, needs_pairing: bool| {
        let mut host = StdioMcp::start(command(id));
        let response = host.exchange(initialize());
        let instructions = response["result"]["instructions"].as_str().unwrap();
        assert_eq!(instructions.contains("taskrail_pair"), needs_pairing);
        assert!(instructions.contains("taskrail_profile"));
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
        let mut host = start(id, true);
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
        agent["name"] = json!(format!("{name} 新名"));
        let renamed = host.exchange(tool(7, "rename", json!({"name":agent["name"]})));
        assert_eq!(renamed["result"]["structuredContent"]["data"], agent);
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
        let mut restarted = start(id, false);
        assert_eq!(profile(&mut restarted)["data"], agent);
        assert_eq!(
            restarted.exchange(request(6, "tools/list", json!({})))["result"]["tools"]
                .as_array()
                .unwrap()
                .len(),
            17
        );
        assert_ne!(std::fs::read(&file).unwrap(), bytes);
        agents.push((agent, id.to_owned(), file, restarted));
    }
    let [(first, first_id, file, mut a), (second, second_id, other_file, mut b)] =
        agents.try_into().ok().unwrap();
    let mut concurrent = start(&first_id, false);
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

fn discover_adapters(config: &Path) -> Value {
    result(
        cli()
            .env("TASKRAIL_AGENT_CONFIG_DIR", config)
            .args(["notify", "adapters"])
            .output()
            .unwrap(),
    )
}

#[test]
fn custom_adapter_discovery_is_local_and_isolates_invalid_manifests() {
    use std::fs;

    let help = cli()
        .args(["notify", "adapters", "--help"])
        .output()
        .unwrap();
    assert!(help.status.success());
    let help = String::from_utf8(help.stdout).unwrap();
    for field in [
        "customDirectory",
        "adapter.json",
        "args[0]",
        "notifyCode",
        "eventId",
        "conversationKey",
        "idempotencyKey",
    ] {
        assert!(help.contains(field), "适配器帮助缺少 {field}");
    }

    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("本机 配置");
    let empty = discover_adapters(&config);
    let root = Path::new(empty["customDirectory"].as_str().unwrap());
    assert!(root.is_absolute() && root.is_dir());
    assert_eq!(
        root.canonicalize().unwrap(),
        config
            .join("notify/custom-adapters")
            .canonicalize()
            .unwrap()
    );
    assert_eq!(empty["issues"], json!([]));
    let marker = dir.path().join("executed");
    let script = format!("require('fs').writeFileSync({}, 'ran')", json!(marker));
    let write = |id: &str, script_path: &Path| {
        let folder = root.join(id);
        fs::create_dir_all(folder.join("scripts")).unwrap();
        fs::write(folder.join("scripts/测试 adapter.cjs"), &script).unwrap();
        let manifest = json!({"id":id,"requires":["Node.js"],"command":"node",
            "args":[script_path,"--bot","<Bot 名称>"]});
        fs::write(folder.join("adapter.json"), manifest.to_string()).unwrap();
    };
    let relative = Path::new("scripts/测试 adapter.cjs");
    write("orca", relative);
    write("alpha", relative);
    write("outside", Path::new("../alpha/scripts/测试 adapter.cjs"));
    write("absolute", &root.join("orca").join(relative));
    write("missing", Path::new("missing.cjs"));
    fs::create_dir(root.join("broken")).unwrap();
    fs::write(root.join("broken/adapter.json"), "{").unwrap();
    fs::create_dir(root.join("mismatch")).unwrap();
    fs::copy(
        root.join("alpha/adapter.json"),
        root.join("mismatch/adapter.json"),
    )
    .unwrap();
    fs::create_dir(root.join("empty")).unwrap();

    let listing = discover_adapters(&config);
    let items = listing["adapters"].as_array().unwrap();
    assert_eq!(items.len(), 3);
    assert_eq!(items[0]["source"], "official");
    assert_eq!(items[0]["id"], "orca");
    for (item, id) in items[1..].iter().zip(["alpha", "orca"]) {
        let path = root.join(id).join(relative);
        assert_eq!(item["source"], "custom");
        assert_eq!(item["id"], id);
        assert_eq!(item["requires"], json!(["Node.js"]));
        assert_eq!(Path::new(item["path"].as_str().unwrap()), path);
        assert_eq!(
            item["config"]["args"],
            json!([item["path"], "--bot", "<Bot 名称>"])
        );
        assert_eq!(fs::read_to_string(path).unwrap(), script);
    }
    let issues = listing["issues"].as_array().unwrap();
    assert_eq!(issues.len(), 6);
    assert!(issues
        .iter()
        .all(|issue| issue["directory"].is_string() && issue["reason"].is_string()));
    assert_eq!(discover_adapters(&config), listing);
    assert!(!marker.exists());
    assert_eq!(
        discover_adapters(&dir.path().join("other"))["adapters"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn official_orca_adapter_is_shared_and_routes_by_bot_and_binding() {
    let dir = tempfile::tempdir().unwrap();
    let discover = || discover_adapters(&dir.path().join("通知 配置"));
    let listing = discover();
    let adapter = &listing["adapters"][0];
    assert_eq!(adapter["id"], "orca");
    let path = Path::new(adapter["path"].as_str().unwrap());
    assert!(path.is_absolute());
    assert_eq!(
        path.canonicalize().unwrap(),
        dir.path()
            .join("通知 配置/notify/adapters/orca.mjs")
            .canonicalize()
            .unwrap()
    );
    assert_eq!(
        adapter["config"],
        json!({"type":"command","command":"node","args":[path,"--bot","<Bot 名称>"]})
    );
    let original = std::fs::read(path).unwrap();
    std::fs::write(path, "stale").unwrap();
    assert_eq!(discover(), listing);
    assert_eq!(std::fs::read(path).unwrap(), original);

    let mock = dir.path().join("Orca 模拟.json");
    let read = || serde_json::from_slice::<Value>(&std::fs::read(&mock).unwrap()).unwrap();
    let write = |state: Value| std::fs::write(&mock, state.to_string()).unwrap();
    write(json!({"chats":[],"sent":[]}));
    let send = |bot: &str, binding: &str, kind: &str, key: &str| {
        let mut command = Command::new("node");
        command
            .args(["--require", "./tests/fixtures/orca-cli.cjs"])
            .arg(path)
            .args(["--bot", bot, "--orca"])
            .arg(&mock)
            .env("MOCK_ORCA", &mock)
            .env("ORCA_TERMINAL_HANDLE", "parent");
        let mut event = json!({"version":1,"agentId":"agent","bindingId":binding,
            "kind":kind,"message":key,"idempotencyKey":key});
        if kind == "test" {
            event["notifyCode"] = json!(key);
        } else {
            event["conversationKey"] = json!("topic:task");
        }
        cli_input(command, &event.to_string()).status.success()
    };
    assert!(send("小 林", "a", "test", "code"));
    assert!(send("小 林", "a", "pending", "1"));
    assert!(send("小 林", "a", "pending", "1"));
    assert!(send("小满", "a", "pending", "1"));
    assert!(send("小 林", "b", "pending", "1"));
    assert!(send("小 林", "a", "mention", "2"));
    let mut state = read();
    assert_eq!(
        state["sent"],
        json!([
            ["orca_session_id:home-小 林", "code", true],
            ["小 林", "1"],
            ["小满", "1"],
            ["小 林", "1"],
            ["orca_session_id:1", "2", true]
        ])
    );
    state["fail"] = json!(true);
    write(state.clone());
    assert!(!send("小 林", "a", "reply", "3"));
    assert_eq!(read(), state);
    state["fail"] = json!(false);
    state["busy"] = json!(true);
    write(state);
    assert!(send("小 林", "a", "reply", "3"));
    let mut state = read();
    assert_eq!(state["sent"][5], json!(["orca_session_id:1", "3", false]));
    state["chats"][0]["closed"] = json!(true);
    state["noHome"] = json!(true);
    write(state);
    assert!(!send("小 林", "a", "test", "another code"));
    assert!(send("小 林", "a", "cancelling", "4"));
    assert_eq!(read()["chats"].as_array().unwrap().len(), 4);
    let mut state = read();
    state["hidden"] = json!(true);
    write(state);
    assert!(!send("小满", "c", "pending", "5"));
    assert!(!send("小满", "c", "pending", "5"));
    let mut state = read();
    state["hidden"] = json!(false);
    write(state);
    assert!(send("小满", "c", "pending", "5"));
    assert_eq!(read()["chats"].as_array().unwrap().len(), 5);
}

fn command_adapter(dir: &Path) -> (Value, PathBuf) {
    let script = dir.join("测试 adapter.cjs");
    let log = dir.join("events.jsonl");
    std::fs::write(
        &script,
        r#"
        const fs = require('node:fs');
        const event = JSON.parse(fs.readFileSync(0, 'utf8'));
        if (process.env.TASKRAIL_AGENT_TOKEN || process.argv[3] !== 'a & b') process.exit(2);
        const log = process.argv[2];
        const first = !fs.existsSync(log);
        fs.appendFileSync(log, JSON.stringify(event) + '\n');
        if (first) process.exit(1);
    "#,
    )
    .unwrap();
    let target = json!({"type":"command","command":"node","args":[script,log,"a & b"]});
    (target, log)
}

async fn notification(path: &Path, index: usize) -> Value {
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            if let Ok(text) = std::fs::read_to_string(path) {
                if let Some(line) = text.lines().nth(index) {
                    return serde_json::from_str(line).unwrap();
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap()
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
    let (target, log) = command_adapter(dir.path());
    let mut configure = command();
    configure.args(["notify", "configure", "--binding", id]);
    let receipt = result(cli_input(configure, &target.to_string()));
    assert_eq!(receipt["notificationStatus"], "verifying");
    assert_eq!(receipt["guide"], "验证消息将在后台发送，无需等待。");
    let first = notification(&log, 0).await;
    assert_eq!(first, notification(&log, 1).await);
    let code = &first["notifyCode"];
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
    let pending = notification(&log, 2).await;
    assert_eq!(
        pending["message"],
        format!(
            "【Taskrail 自动通知】有新的任务委托给你。eventId 为 {}。",
            pending["eventId"]
        )
    );
    assert!(!pending.to_string().contains("Private"));
    let unread = bot.exchange(tool(4, "inbox", json!({})));
    assert_eq!(
        unread["result"]["structuredContent"]["data"][0]["kind"],
        "pending"
    );
    let claim = bot.exchange(tool(5, "claim", json!({"id":assignment["id"]})));
    let detail = &claim["result"]["structuredContent"]["data"];
    let fence = &detail["assignment"]["fence"];
    assert!(detail.get("comments").is_none());
    assert_eq!(detail["discussion"]["total"], 0);
    assert_eq!(
        detail["discussion"].get("lastActivityAt"),
        Some(&Value::Null)
    );
    let ack = bot.exchange(tool(
        8,
        "ack",
        json!({"through":unread["result"]["structuredContent"]["data"][0]["id"]}),
    ));
    assert_ne!(ack["result"]["isError"], true);
    data(
        rpc(
            "post_comment",
            json!({"topic":topic,"task":task,"body":"ordinary comment"}),
        )
        .await,
    )
    .await;
    let heartbeat = bot.exchange(tool(
        9,
        "heartbeat",
        json!({"id":assignment["id"],"fence":fence}),
    ));
    assert!(heartbeat["result"]["structuredContent"]
        .get("notifications")
        .is_none());
    assert!(
        tokio::time::timeout(Duration::from_millis(750), notification(&log, 3))
            .await
            .is_err()
    );
    data(
        rpc(
            "post_comment",
            json!({"topic":topic,"task":task,"body":"private comment","mentions":[agent["id"]]}),
        )
        .await,
    )
    .await;
    let comment = notification(&log, 3).await;
    assert_ne!(comment["idempotencyKey"], pending["idempotencyKey"]);
    assert!(!comment.to_string().contains("private comment"));
    let heartbeat = bot.exchange(tool(
        6,
        "heartbeat",
        json!({"id":assignment["id"],"fence":fence}),
    ));
    assert_eq!(
        heartbeat["result"]["structuredContent"]["notifications"]["hasUnread"],
        true
    );
    assert_eq!(
        heartbeat["result"]["content"][0]["text"],
        "heartbeat 成功。收件箱有未处理事件。"
    );
    let retest = result(
        command()
            .args(["notify", "test", "--binding", id])
            .output()
            .unwrap(),
    );
    assert_eq!(retest["notificationStatus"], "verifying");
    let challenge = notification(&log, 4).await;
    let message = challenge["message"].as_str().unwrap();
    assert!(message.starts_with("【Taskrail 验证通知】"));
    assert!(message.contains("notifyCode"));
    assert_ne!(challenge["idempotencyKey"], first["idempotencyKey"]);
    assert!(
        tokio::time::timeout(Duration::from_millis(1000), notification(&log, 5))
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

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn command_adapter_routes_task_events_and_retries_without_cross_ack() {
    let dir = tempfile::tempdir().unwrap();
    let (_server, url, client, owner) = launch_service(dir.path()).await;
    let owner_token = owner["session"]["token"].as_str();
    let rpc = |action: &'static str, params: Value| {
        service_rpc(&client, &url, owner_token, action, params)
    };
    let signed_in = data(rpc("create_agent", json!({"name":"Adapter"})).await).await;
    let agent = &signed_in["profile"]["id"];
    let token = signed_in["session"]["token"].as_str().unwrap();
    let config = dir.path().join("config");
    let configure = || {
        let mut cmd = env_cli(&url, token);
        cmd.env("TASKRAIL_AGENT_CONFIG_DIR", &config)
            .args(["notify", "configure", "--http"]);
        cmd
    };
    let listing = discover_adapters(&config);
    let folder = Path::new(listing["customDirectory"].as_str().unwrap()).join("test");
    std::fs::create_dir(&folder).unwrap();
    let (expected, log) = command_adapter(&folder);
    let manifest = json!({"id":"test","requires":["Node.js"],"command":"node",
        "args":["测试 adapter.cjs",log,"a & b"]});
    std::fs::write(folder.join("adapter.json"), manifest.to_string()).unwrap();
    let target = &discover_adapters(&config)["adapters"][1]["config"];
    assert_eq!(target, &expected);
    assert!(!log.exists());
    assert_error(
        cli_input(configure(), r#"{"url":"https://example.org"}"#),
        "AGENT_CONFIG_ERROR",
        token,
    );
    let receipt = result(cli_input(configure(), &target.to_string()));
    assert_eq!(receipt["notificationStatus"], "verifying");
    assert!(!receipt.to_string().contains("adapter.cjs"));
    let test = notification(&log, 0).await;
    assert_eq!(test, notification(&log, 1).await);
    assert_eq!(test["kind"], "test");
    assert_eq!(test["bindingId"], receipt["bindingId"]);
    assert_eq!(&test["agentId"], agent);
    assert!(test["idempotencyKey"].is_string());
    let call =
        |id, action: &'static str, args| mcp(&client, &url, Some(token), tool(id, action, args));
    data(mcp(&client, &url, Some(token), initialize()).await).await;
    let verify = data(call(2, "profile", json!({"notifyCode":test["notifyCode"]})).await).await;
    assert_eq!(&verify["result"]["structuredContent"]["data"]["id"], agent);

    let topic = uuid::Uuid::new_v4().to_string();
    let task = uuid::Uuid::new_v4().to_string();
    let child = uuid::Uuid::new_v4().to_string();
    let other = uuid::Uuid::new_v4().to_string();
    let doc = data(
        rpc(
            "create_topic",
            json!({"input":{
                "id":topic,"name":"Private","text":"- [ ] P\n  - [ ] A\n- [ ] B",
                "anchors":[{"id":task,"from":0,"marker":2,"to":17},
                           {"id":child,"from":10,"marker":12,"to":17,"parentId":task},
                           {"id":other,"from":18,"marker":20,"to":25}]
            }}),
        )
        .await,
    )
    .await;
    let assignment = data(
        rpc(
            "delegate",
            json!({"topic":topic,"task":task,"agent":agent,
                "expectedRevision":doc["revision"],"includeHistory":false}),
        )
        .await,
    )
    .await;
    let pending = notification(&log, 2).await;
    assert_eq!(pending["kind"], "pending");
    assert_eq!(pending["assignmentId"], assignment["id"]);
    assert_eq!(pending["taskId"], task);
    assert!(pending["conversationKey"].is_string());
    data(call(3, "claim", json!({"id":assignment["id"]})).await).await;
    for target in [&task, &child, &other] {
        data(
            rpc(
                "post_comment",
                json!({"topic":topic,"task":target,
                    "body":"Private","mentions":[agent]}),
            )
            .await,
        )
        .await;
    }
    let first = notification(&log, 3).await;
    let second = notification(&log, 4).await;
    for event in [&first, &second] {
        assert_eq!(event["kind"], "mention");
        assert_eq!(event["conversationKey"], pending["conversationKey"]);
        assert_eq!(event["topicId"], topic);
        assert!(!event.to_string().contains("Private"));
        assert!(!event.to_string().contains(token));
        assert_eq!(
            event["message"],
            format!(
                "【Taskrail 自动通知】有人在讨论中 @ 了你。eventId 为 {}。",
                event["eventId"]
            )
        );
    }
    assert_eq!(second["taskId"], child);
    assert_ne!(first["idempotencyKey"], second["idempotencyKey"]);
    let independent = notification(&log, 5).await;
    assert_ne!(independent["conversationKey"], pending["conversationKey"]);
    assert_eq!(independent["taskId"], other);
    assert!(independent["assignmentId"].is_null());
    let exact = json!({"eventId":independent["eventId"]});
    let single = data(call(4, "inbox", exact.clone()).await).await;
    assert_eq!(
        single["result"]["structuredContent"]["data"][0]["id"],
        independent["eventId"]
    );
    let ack = data(call(5, "ack", exact).await).await;
    assert_ne!(ack["result"]["isError"], true);
    let left = data(call(6, "inbox", json!({})).await).await;
    let items = left["result"]["structuredContent"]["data"]
        .as_array()
        .unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["id"], first["eventId"]);
    assert_eq!(items[1]["id"], second["eventId"]);
    data(rpc("cancel", json!({"id":assignment["id"]})).await).await;
    let stop = notification(&log, 6).await;
    assert_eq!(stop["kind"], "cancelling");
    assert_eq!(stop["conversationKey"], pending["conversationKey"]);
    result(
        configure()
            .args(["--state", "unsupported"])
            .output()
            .unwrap(),
    );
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
    let help = |args: &[&str]| {
        let output = cli().args(args).arg("--help").output().unwrap();
        assert!(output.status.success());
        String::from_utf8(output.stdout).unwrap()
    };
    let claim_help = help(&["claim"]);
    assert!(claim_help.contains("--json") && claim_help.contains("workDir"));
    let index = help(&[]);
    assert!(index.contains("comments") && index.contains("claim"));
    assert!(!index.contains("nextCursor") && !index.contains("workDir"));
    let comments_help = help(&["comments"]);
    assert!(comments_help.contains("nextCursor") && comments_help.contains("8000"));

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
    assert_eq!(like["inputSchema"]["required"], json!(["id", "liked"]));
    let post = tools
        .iter()
        .find(|tool| tool["name"] == "taskrail_post_comment")
        .unwrap();
    assert_eq!(post["inputSchema"]["additionalProperties"], false);
    assert_eq!(
        post["inputSchema"]["required"],
        json!(["topic", "task", "body"])
    );
    assert_eq!(
        post["inputSchema"]["dependentRequired"],
        json!({"assignmentId":["fence"],"fence":["assignmentId"]})
    );
    let comments = tools
        .iter()
        .find(|tool| tool["name"] == "taskrail_comments")
        .unwrap();
    let props = &comments["inputSchema"]["properties"];
    let description = comments["description"].as_str().unwrap();
    assert!(description.contains("syncRequired") && description.contains("nextCursor"));
    assert!(!description.contains("8000"));
    for mode in props["mode"]["enum"].as_array().unwrap() {
        assert!(description.contains(mode.as_str().unwrap()));
    }
    assert_eq!(props["mode"]["default"], "auto");
    assert_eq!(
        props["mode"]["enum"],
        json!(["auto", "overview", "thread", "all", "search", "changes", "single"])
    );
    for key in ["rootId", "commentId", "query", "author", "cursor"] {
        assert_eq!(props[key]["type"], "string");
    }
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
        (
            9,
            "comments",
            json!({"topic":"topic-1","task":"task-1","mode":"search","query":"结果","author":reviewer.profile.id,"cursor":"next-page","limit":4}),
        ),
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
        (20, "task", json!({"topic":"topic-1","task":"task-1"})),
        (
            21,
            "post_comment",
            json!({"topic":"topic-1","task":"task-1","body":"独立讨论"}),
        ),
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
    let (service, url, client, owner) = launch_service(dir.path()).await;
    let owner_token = owner["session"]["token"].as_str().unwrap();
    let invite =
        data(service_rpc(&client, &url, Some(owner_token), "invite", json!({})).await).await;
    let human = opaque_register(
        &client,
        &url,
        invite["token"].as_str().unwrap(),
        "Human",
        "temporary-test-password",
    )
    .await;
    let human_token = human["session"]["token"].as_str().unwrap();
    drop(service);

    let repo = TopicRepository::open_standalone(
        dir.path().join(SERVICE_DB_NAME),
        SERVICE_OWNER_NAME,
        SERVICE_OWNER_PASSWORD,
    )
    .unwrap();
    let owner_access = repo.session(owner_token);
    let executor = owner_access.create_agent("Executor", None).unwrap();
    let reviewer = owner_access.create_agent("Reviewer", None).unwrap();
    let server = start(repo.clone(), None).await;
    let url = &server.url;
    assert_error(
        env_cli(url, human_token).arg("profile").output().unwrap(),
        "FORBIDDEN",
        human_token,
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
        mcp(&client, url, Some(human_token), initialize())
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
    owner_access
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
