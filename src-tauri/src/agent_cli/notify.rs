mod adapters;
mod daemon;
mod startup;
mod store;
mod target;

#[cfg(windows)]
pub(crate) use startup::{ensure_desktop, supervise};

use super::{
    binding::BoundAgent,
    client::{config_error, service_url, RpcClient},
    get_env, read_parameters,
    service::Address,
    workspace::Binding,
};
use crate::agent_tools::{ToolError, ToolResult};
use clap::{Arg, ArgAction, ArgMatches, Command};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::Path;
use store::{now, Config};
use uuid::Uuid;

pub(super) fn command() -> Command {
    let binding = Arg::new("binding")
        .long("binding")
        .value_name("UUID")
        .required(true);
    Command::new("notify").about("为当前 Bot 配置和验证主动通知").subcommand_required(true)
        .subcommand(Command::new("adapters")
            .about("列出官方和本机自定义适配器、配置模板与自定义目录")
            .after_help(r#"官方脚本随 CLI 更新。将自定义脚本和 adapter.json 放入返回的 customDirectory/<宿主标识>/ 后重新查询。
声明示例 {"id":"openclaw","requires":["Node.js 18+"],"command":"node","args":["adapter.mjs","--bot","<Bot 名称>"]}
id 与目录名一致，args 首项为目录内脚本的相对路径。核对来源和依赖，替换占位符后仅将 config 传给 notify configure。"#))
        .subcommand(Command::new("configure")
            .about("从标准输入读取命令配置 JSON，启动后台通知并异步验证")
            .after_help(r#"本地命令 {"type":"command","command":"node","args":["D:/bots/notify.js"]}，从 stdin 接收一条 JSON，30 秒内退出 0 表示已接收。"#)
            .arg(binding.clone().required(false).required_unless_present("http"))
            .arg(Arg::new("http").long("http").action(ArgAction::SetTrue).conflicts_with("binding")
                .help("使用 TASKRAIL_AGENT_URL、TASKRAIL_AGENT_TOKEN 和可选固定证书配置直接 HTTP 身份"))
            .arg(Arg::new("state").long("state").value_parser(["authorization","unsupported"])
                .help("宿主尚需授权或不支持时报告原因，保留 MCP 能力")))
        .subcommand(Command::new("status").about("检查通知状态，不输出命令和凭据").arg(binding.clone()))
        .subcommand(Command::new("test").about("异步发送一次新的通知验证").arg(binding.clone()))
        .subcommand(Command::new("repair").about("恢复后台运行和登录启动并重新验证").arg(binding))
        .subcommand(Command::new("start").hide(true))
        .subcommand(Command::new("resume").hide(true))
        .subcommand(Command::new("run").about("以前台方式运行本用户的通知服务"))
}

pub(super) fn cleanup(binding_file: &Path, id: &str) -> Result<(), ToolError> {
    if let Some(root) = binding_file.parent().and_then(Path::parent) {
        store::remove(&root.join("notify"), id)?;
    }
    Ok(())
}

enum Source {
    Paired(BoundAgent),
    Http(RpcClient),
}

impl Source {
    async fn open(id: &str, direct: Option<&Binding>) -> Result<Self, ToolError> {
        match direct {
            Some(binding) => {
                let address = Address::read_direct(&binding.service_id)?;
                let client = address.endpoint()?.authenticated(binding.token.clone());
                client.verified_profile(Some(&binding.agent)).await?;
                Ok(Self::Http(client))
            }
            None => {
                let agent = BoundAgent::open(id).await?;
                if agent.pending().await {
                    return Err(config_error("请先完成绑定配对。"));
                }
                Ok(Self::Paired(agent))
            }
        }
    }

    async fn call(&self, action: &str, params: Value) -> ToolResult {
        let request = json!({"action":action,"params":params});
        match self {
            Self::Paired(agent) => agent.call(request).await,
            Self::Http(client) => client.call(request).await,
        }
    }

    async fn client(&self) -> Result<RpcClient, ToolError> {
        match self {
            Self::Paired(agent) => agent.current_client().await,
            Self::Http(client) => Ok(client.clone()),
        }
    }
}

async fn direct_binding() -> Result<(String, Binding), ToolError> {
    let url = service_url(&get_env("TASKRAIL_AGENT_URL")?.unwrap_or_default())?;
    let token = get_env("TASKRAIL_AGENT_TOKEN")?.ok_or_else(ToolError::unauthorized)?;
    let certificate = get_env("TASKRAIL_AGENT_CERTIFICATE")?;
    let client = RpcClient::new(&url, certificate.as_deref(), token.clone())?;
    let profile = client.verified_profile(None).await?;
    let agent = profile["id"].as_str().expect("已核对身份").to_owned();
    let service_id = Address {
        url: url.origin().ascii_serialization(),
        certificate,
    }
    .save_direct()?;
    let digest = Sha256::digest(format!("{service_id}:{agent}"));
    let id = Uuid::from_slice(&digest[..16])
        .expect("16 字节")
        .to_string();
    Ok((
        id,
        Binding {
            service_id,
            agent,
            token,
        },
    ))
}

pub(super) async fn run(args: &ArgMatches) -> ToolResult {
    let (action, params) = args.subcommand().expect("通知子命令");
    let root = store::root()?;
    if action == "adapters" {
        return adapters::list(&root);
    }
    if action == "start" || action == "resume" {
        if action == "resume" {
            // 被替换的常驻进程在下次检查后释放单例锁。其他安装的服务仍在运行时复用它。
            for _ in 0..50 {
                if !startup::running(&root) {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
        }
        startup::ensure(&root).await?;
        return Ok(Value::Null);
    }
    if action == "run" {
        daemon::run(root).await?;
        return Ok(Value::Null);
    }
    let (id, mut direct) = if action == "configure" && params.get_flag("http") {
        let (id, binding) = direct_binding().await?;
        (id, Some(binding))
    } else {
        let id = params.get_one::<String>("binding").expect("绑定标识");
        BoundAgent::new(id, &root)?;
        (id.clone(), None)
    };
    if action == "status" {
        return daemon::status(&root, &id);
    }
    let previous = if action == "configure" {
        None
    } else {
        let mut previous = Config::load(&root, &id)?;
        direct = previous.direct.take();
        Some(previous)
    };
    let source = Source::open(&id, direct.as_ref()).await?;
    let profile = source.call("profile", json!({})).await?;
    let agent = profile["id"]
        .as_str()
        .ok_or_else(ToolError::unauthorized)?
        .to_owned();
    if action == "configure" {
        if let Some(state) = params.get_one::<String>("state") {
            source
                .call("notify_status", json!({"status":state}))
                .await?;
            store::remove(&root, &id)?;
            return Ok(json!({"bindingId":id,"notificationStatus":state}));
        }
    }
    let (mut target, destination) = if let Some(previous) = previous {
        if previous.agent != agent {
            return Err(ToolError::unauthorized());
        }
        (previous.target, previous.destination)
    } else {
        if std::io::IsTerminal::is_terminal(&std::io::stdin()) {
            return Err(config_error("请通过管道输入通知配置 JSON。"));
        }
        let target = serde_json::from_value(Value::Object(read_parameters()?)).map_err(|_| {
            config_error("请指定 type=command、可执行文件 command 和可选的 args 字符串数组。")
        })?;
        (target, Uuid::new_v4().to_string())
    };
    target.resolve()?;
    let config = Config {
        id: id.clone(),
        destination,
        agent,
        direct,
        target,
        code: Uuid::new_v4().to_string(),
        created: now(),
    };
    source
        .call(
            "notify_status",
            json!({"status":"verifying","challenge":config.code}),
        )
        .await?;
    config.save(&root)?;
    startup::ensure(&root).await?;
    Ok(
        json!({"bindingId":id,"notificationStatus":"verifying","guide":"验证消息将在后台发送，无需等待。"}),
    )
}
