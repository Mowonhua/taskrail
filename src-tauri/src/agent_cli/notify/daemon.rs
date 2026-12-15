use super::{
    startup,
    store::{self, now, Config},
    target::Delivery,
    Source, ToolError, ToolResult,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};
use tokio::{
    task::JoinHandle,
    time::{sleep, timeout, Instant},
};
use uuid::Uuid;

#[derive(Default, Serialize, Deserialize)]
struct State {
    destination: String,
    generation: String,
    status: String,
    checked: u64,
    test_sent: bool,
    remind_at: BTreeMap<i64, Option<u64>>,
    last_post: Option<u64>,
}

impl State {
    fn read(root: &Path, config: &Config) -> Self {
        let generation = format!("{:x}", Sha256::digest(&config.code));
        let mut state = fs::read(root.join(format!("{}.state", config.id)))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Self>(&bytes).ok())
            .filter(|s| s.destination == config.destination)
            .unwrap_or_else(|| Self {
                destination: config.destination.clone(),
                ..Self::default()
            });
        if state.generation != generation {
            state.generation = generation;
            state.status = "verifying".into();
            state.test_sent = false;
        }
        state
    }

    fn sent(&mut self, id: i64) {
        let sent = now();
        self.remind_at
            .entry(id)
            .and_modify(|due| *due = None)
            .or_insert(Some(sent + 1800));
        self.last_post = Some(sent);
    }

    fn save(&mut self, root: &Path, id: &str) -> Result<(), ToolError> {
        self.checked = now();
        let bytes = serde_json::to_vec(self).map_err(|_| store::storage())?;
        store::save(&root.join(format!("{id}.state")), &bytes)
    }
}

pub(super) fn status(root: &Path, id: &str) -> ToolResult {
    let running = startup::running(root);
    if !root.join(format!("{id}.target")).exists() {
        return Ok(json!({"bindingId":id,"configured":false,"running":running}));
    }
    let config = Config::load(root, id)?;
    let state = State::read(root, &config);
    let stale = now().saturating_sub(state.checked.max(config.created)) > 120;
    Ok(json!({"bindingId":id,"configured":true,"running":running,
        "notificationStatus":if stale || !running {"error"} else {&state.status},
        "lastNotificationAt":state.last_post}))
}

pub(super) async fn run(root: PathBuf) -> Result<(), ToolError> {
    let lock = startup::lock(&root)?;
    match lock.try_lock() {
        Ok(()) => {}
        Err(std::fs::TryLockError::WouldBlock) => return Ok(()),
        Err(_) => return Err(store::storage()),
    }
    let mut workers: HashMap<String, JoinHandle<()>> = HashMap::new();
    #[cfg(windows)]
    let installed = std::env::current_exe().ok().and_then(|exe| {
        if std::env::var_os("TASKRAIL_AGENT_CONFIG_DIR").is_some() {
            return None;
        }
        let dir = exe.parent()?;
        let root = if dir.ends_with("bin") {
            dir.parent()?
        } else {
            dir
        };
        if !root.join("taskrail-tools.json").is_file() {
            return None;
        }
        let version = fs::metadata(&exe).ok()?.modified().ok()?;
        Some((exe, version))
    });
    let mut idle = 0;
    loop {
        #[cfg(windows)]
        if let Some((exe, version)) = &installed {
            // 升级由安装端接续已登记的通知服务，卸载则只释放单例锁。
            if fs::metadata(exe).and_then(|m| m.modified()).ok().as_ref() != Some(version) {
                return Ok(());
            }
        }
        workers.retain(|_, worker| !worker.is_finished());
        let mut configured = false;
        for entry in fs::read_dir(&root).map_err(|_| store::storage())?.flatten() {
            let path = entry.path();
            if path.extension().is_none_or(|ext| ext != "target") {
                continue;
            }
            let Some(id) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if Uuid::parse_str(id).is_err() || workers.contains_key(id) {
                continue;
            }
            configured = true;
            let Ok(version) = entry.metadata().and_then(|m| m.modified()) else {
                continue;
            };
            let Ok(config) = Config::load(&root, id) else {
                continue;
            };
            workers.insert(
                id.to_owned(),
                tokio::spawn(monitor(root.clone(), config, path, version)),
            );
        }
        if workers.is_empty() {
            idle += 1;
            if idle >= 3 {
                if !configured {
                    startup::unregister();
                }
                return Ok(());
            }
        } else {
            idle = 0
        }
        sleep(Duration::from_secs(1)).await;
    }
}

struct Subscription {
    stream: Option<reqwest::Response>,
    reconnect: Instant,
    pending: Vec<u8>,
    received: Instant,
}

impl Subscription {
    fn new() -> Self {
        Self {
            stream: None,
            reconnect: Instant::now(),
            pending: Vec::new(),
            received: Instant::now(),
        }
    }

    async fn connect(&mut self, source: &Source) {
        if self.stream.is_some() || Instant::now() < self.reconnect {
            return;
        }
        self.reconnect = Instant::now() + Duration::from_secs(30);
        if let Ok(client) = source.client().await {
            if let Ok(Ok(response)) = timeout(Duration::from_secs(4), client.events()).await {
                self.stream = Some(response);
                self.pending.clear();
                self.received = Instant::now();
            }
        }
    }

    // SSE 只触发补拉，事件正文和游标均以当前身份的收件箱为准。
    async fn changed(&mut self) -> bool {
        let Some(stream) = &mut self.stream else {
            sleep(Duration::from_secs(1)).await;
            return false;
        };
        match timeout(Duration::from_secs(1), stream.chunk()).await {
            Ok(Ok(Some(chunk))) => {
                self.received = Instant::now();
                self.pending.extend_from_slice(&chunk);
                let mut changed = false;
                while let Some(end) = self.pending.iter().position(|b| *b == b'\n') {
                    changed |= self.pending[..end].starts_with(b"data:");
                    self.pending.drain(..=end);
                }
                if self.pending.len() <= 4096 {
                    return changed;
                }
            }
            Err(_) if self.received.elapsed() < Duration::from_secs(45) => return false,
            _ => {}
        }
        self.stream = None;
        true
    }
}

fn current(path: &Path, version: SystemTime) -> bool {
    fs::symlink_metadata(path)
        .and_then(|m| m.modified())
        .is_ok_and(|v| v == version)
}

async fn monitor(root: PathBuf, config: Config, path: PathBuf, version: SystemTime) {
    let Ok(delivery) = config.target.delivery() else {
        return;
    };
    let mut state = State::read(&root, &config);
    let mut retry = Duration::from_secs(2);
    while current(&path, version) {
        let result = listen(&root, &config, &path, version, &delivery, &mut state).await;
        let Err(error) = result else { return };
        if !current(&path, version) {
            return;
        }
        if error.code == "UNAUTHORIZED" && config.direct.is_some() {
            let _ = store::remove(&root, &config.id);
            return;
        }
        state.status = "error".into();
        let _ = state.save(&root, &config.id);
        for _ in 0..retry.as_secs() {
            sleep(Duration::from_secs(1)).await;
            if !current(&path, version) {
                return;
            }
        }
        retry = (retry * 2).min(Duration::from_secs(60));
    }
}

async fn listen(
    root: &Path,
    config: &Config,
    path: &Path,
    version: SystemTime,
    delivery: &Delivery<'_>,
    state: &mut State,
) -> Result<(), ToolError> {
    let source = Source::open(&config.id, config.direct.as_ref()).await?;
    let profile = source.call("profile", json!({})).await?;
    if profile["id"] != config.agent {
        return Err(ToolError::forbidden());
    }
    let mut sub = Subscription::new();
    let mut report = Instant::now();
    let mut pull = Instant::now();
    let mut retry = Duration::from_secs(2);
    let mut blocked_until = Instant::now();
    while current(path, version) {
        if Instant::now() >= report {
            let kind = if retry > Duration::from_secs(2) {
                "error"
            } else {
                "active"
            };
            let response = source.call("notify_status", json!({"status":kind})).await?;
            state.status = response["notificationStatus"]
                .as_str()
                .ok_or_else(store::storage)?
                .to_owned();
            report = Instant::now()
                + Duration::from_secs(if state.status == "verifying" { 3 } else { 30 });
            state.save(root, &config.id)?;
        }
        if matches!(state.status.as_str(), "authorization" | "unsupported") {
            sleep(Duration::from_secs(1)).await;
            continue;
        }
        if Instant::now() >= pull && Instant::now() >= blocked_until {
            sub.connect(&source).await;
            if !current(path, version) {
                return Ok(());
            }
            let testing = !state.test_sent && now().saturating_sub(config.created) < 600;
            let result = if testing {
                let message = format!(
                    "Taskrail 主动通知验证。请仅在绑定的目标 Bot 调用 taskrail_profile，传入 notifyCode 为 {}。无需回复验证码。",
                    config.code
                );
                let result = match delivery {
                    Delivery::Http(hook, http) => hook.post(http, &state.generation, &message).await,
                    Delivery::Command(adapter) => adapter.send(json!({
                        "version":1, "kind":"test", "bindingId":config.id, "agentId":config.agent,
                        "idempotencyKey":state.generation, "notifyCode":config.code, "message":message
                    })).await,
                };
                if result.is_ok() {
                    state.test_sent = true;
                }
                result
            } else {
                let events = inbox(&source).await?;
                if !current(path, version) {
                    return Ok(());
                }
                deliver(config, state, delivery, events, || current(path, version)).await
            };
            if !current(path, version) {
                return Ok(());
            }
            if let Err(error) = result {
                state.status = "error".into();
                blocked_until = Instant::now() + retry;
                retry = (retry * 2).min(Duration::from_secs(60));
                report = Instant::now();
                if error.code == "NOTIFY_AUTH" {
                    source
                        .call("notify_status", json!({"status":"authorization"}))
                        .await?;
                    state.status = "authorization".into();
                    retry = Duration::from_secs(2);
                    report = Instant::now() + Duration::from_secs(30);
                }
            } else {
                if retry > Duration::from_secs(2) {
                    report = Instant::now()
                }
                retry = Duration::from_secs(2);
            }
            state.save(root, &config.id)?;
            pull = Instant::now() + Duration::from_secs(if sub.stream.is_some() { 30 } else { 5 });
            if testing || blocked_until > Instant::now() {
                pull = blocked_until;
            }
        }
        if sub.changed().await {
            sleep(Duration::from_millis(300)).await;
            pull = Instant::now();
        }
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Event {
    id: i64,
    kind: String,
    topic: String,
    task: String,
    assignment_id: Option<String>,
    conversation_key: String,
}

impl Event {
    fn payload(&self, config: &Config, key: String) -> serde_json::Value {
        let label = match self.kind.as_str() {
            "cancelling" => "停止请求，请优先处理",
            "pending" => "新委托",
            "delivery" => "交付待验收",
            "reply" => "新回复",
            _ => "新提及",
        };
        let args = json!({"eventId": self.id});
        let message = format!(
            "Taskrail {label}。仅用 taskrail_inbox {args} 读取本条，若仍可见，处理后用 taskrail_ack {args} 单独确认。"
        );
        json!({
            "version": 1, "bindingId": config.id, "agentId": config.agent,
            "idempotencyKey": key, "kind": self.kind, "message": message,
            "eventId": self.id, "topicId": self.topic, "taskId": self.task,
            "assignmentId": self.assignment_id, "conversationKey": self.conversation_key,
        })
    }
}

async fn inbox(source: &Source) -> Result<Vec<Event>, ToolError> {
    let mut events = Vec::new();
    let mut after = 0;
    loop {
        let rows = source
            .call("notify_inbox", json!({"after":after,"limit":200}))
            .await?;
        let page: Vec<Event> = serde_json::from_value(rows).map_err(|_| store::storage())?;
        let len = page.len();
        for event in page {
            if event.id <= after {
                return Err(store::storage());
            }
            after = event.id;
            events.push(event);
        }
        if len < 200 {
            return Ok(events);
        }
    }
}

async fn deliver(
    config: &Config,
    state: &mut State,
    delivery: &Delivery<'_>,
    events: Vec<Event>,
    can_continue: impl Fn() -> bool,
) -> Result<(), ToolError> {
    let visible: HashSet<_> = events.iter().map(|event| event.id).collect();
    state.remind_at.retain(|id, _| visible.contains(id));
    let time = now();
    let mut fresh: Vec<_> = events
        .iter()
        .filter(|event| match state.remind_at.get(&event.id) {
            None => true,
            Some(Some(due)) => *due <= time,
            Some(None) => false,
        })
        .collect();
    if fresh.is_empty() {
        return Ok(());
    }
    match delivery {
        Delivery::Command(adapter) => {
            fresh.sort_by_key(|event| event.kind != "cancelling");
            let mut blocked = HashSet::new();
            let mut failure = None;
            for event in fresh {
                if !can_continue() {
                    break;
                }
                if blocked.contains(&event.conversation_key) {
                    continue;
                }
                let key = delivery_key(config, state, &[event]);
                if let Err(error) = adapter.send(event.payload(config, key)).await {
                    blocked.insert(&event.conversation_key);
                    failure = Some(error);
                    continue;
                }
                state.sent(event.id);
            }
            failure.map_or(Ok(()), Err)
        }
        Delivery::Http(hook, http) => {
            let key = delivery_key(config, state, &fresh);
            let message = if fresh.iter().any(|e| e.kind == "cancelling") {
                "Taskrail 有停止请求，请立即检查收件箱并优先处理。"
            } else if fresh.iter().any(|e| e.kind == "pending") {
                "Taskrail 有新的委托，请检查收件箱并处理。"
            } else if fresh.iter().any(|e| e.kind == "delivery") {
                "Taskrail 有交付等待验收，请检查收件箱。"
            } else {
                "Taskrail 有新的提及或回复，请检查收件箱并处理。"
            };
            hook.post(http, &key, message).await?;
            for event in fresh {
                state.sent(event.id);
            }
            Ok(())
        }
    }
}

fn delivery_key(config: &Config, state: &State, events: &[&Event]) -> String {
    let mut hash = Sha256::new();
    hash.update(&config.destination);
    for event in events {
        hash.update(event.id.to_be_bytes());
        hash.update([state.remind_at.contains_key(&event.id) as u8]);
    }
    format!("{:x}", hash.finalize())
}
