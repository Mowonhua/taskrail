pub(crate) mod binding;
mod client;
pub(crate) mod notify;
pub(crate) mod register;
mod service;
mod workspace;

use crate::{
    agent_mcp::ToolServer,
    agent_tools::{ToolError, ACTIONS},
};
use clap::{builder::PathBufValueParser, Arg, ArgAction, Command};
use client::{config_error, service_url, RpcClient};
use rmcp::ServiceExt;
use serde_json::{json, Map, Value};
use std::{
    env,
    io::{self, IsTerminal, Read, Write},
    path::PathBuf,
    sync::Arc,
};
use workspace::{Binding, WorkspaceConnection};

fn command() -> Command {
    let mut command = Command::new("taskrail-agent")
        .version(env!("TASKRAIL_BUILD"))
        .about("Taskrail Agent 命令行与 STDIO MCP")
        .long_about("使用 taskrail-agent mcp --binding <UUID> 为独立 Bot 配对或恢复身份。CLI 和普通 STDIO 也可使用 --workspace 与 --url 选取本机连接，或由宿主注入 TASKRAIL_AGENT_URL 和 TASKRAIL_AGENT_TOKEN。")
        .arg_required_else_help(true)
        .subcommand_required(true)
        .arg(Arg::new("workspace")
            .long("workspace")
            .global(true)
            .value_name("DIR")
            .value_parser(PathBufValueParser::new())
            .help("连接所属工作区，也可设置 TASKRAIL_AGENT_WORKSPACE"))
        .arg(Arg::new("url")
            .long("url")
            .global(true)
            .value_name("URL")
            .help("选定服务地址，也可设置 TASKRAIL_AGENT_URL"))
        .subcommand(notify::command())
        .subcommand(Command::new("register")
            .about("通过桌面程序注册并配对，返回当前 Bot 的 MCP 接入与主动通知配置指引")
            .after_help("注册目标取自「设置 → 服务」，不接受 --url、--workspace 或环境变量指定的服务。注册后按指引运行 notify configure，为当前 Bot 配置本地命令适配器。")
            .arg(Arg::new("name").long("name").required(true).value_name("NAME").help("Agent 名称"))
            .arg(Arg::new("json").long("json").action(ArgAction::SetTrue).help("输出带 MCP 启动配置和接入指引的 JSON")))
        .subcommand(Command::new("unregister")
            .about("永久注销当前 STDIO 绑定的 Agent 并返回 MCP 移除指引")
            .arg(Arg::new("binding").long("binding").required(true).value_name("UUID").help("当前 Bot 的独立绑定 ID"))
            .arg(Arg::new("json").long("json").action(ArgAction::SetTrue).help("输出 JSON 注销结果和移除指引")))
        .subcommand(Command::new("connect")
            .about("从标准输入读取 Agent 会话令牌并绑定工作区与服务")
            .arg(Arg::new("certificate")
                .long("certificate")
                .value_name("BASE64_DER")
                .help("服务公布的局域网 HTTPS 证书")))
        .subcommand(Command::new("disconnect").about("移除当前工作区与服务的本机绑定"))
        .subcommand(Command::new("mcp")
            .about("为宿主启动 STDIO MCP")
            .arg(Arg::new("binding")
                .long("binding")
                .value_name("UUID")
                .help("按独立绑定 ID 配对或恢复 Bot 身份")));
    for action in ACTIONS {
        let mut subcommand = Command::new(action.name)
            .about(action.summary)
            .long_about(action.description)
            .after_help(action.parameters_help())
            .arg(
                Arg::new("json")
                    .long("json")
                    .action(ArgAction::SetTrue)
                    .help("从标准输入读取参数 JSON 对象"),
            );
        if action.name == "rename" {
            subcommand = subcommand.arg(
                Arg::new("name")
                    .value_name("新名称")
                    .required_unless_present("json")
                    .conflicts_with("json"),
            );
        }
        command = command.subcommand(subcommand);
    }
    command
}

fn get_env(key: &str) -> Result<Option<String>, ToolError> {
    env::var_os(key)
        .map(|value| {
            value
                .into_string()
                .map_err(|_| config_error("Agent 连接环境变量须为 UTF-8。"))
        })
        .transpose()
}

fn read_token() -> Result<String, ToolError> {
    let stdin = io::stdin();
    if stdin.is_terminal() {
        return Err(config_error("请从宿主或凭证管理器通过管道传入令牌。"));
    }
    let mut token = String::new();
    stdin
        .lock()
        .take(256)
        .read_to_string(&mut token)
        .map_err(|_| ToolError::unauthorized())?;
    if token.len() == 256 {
        return Err(ToolError::unauthorized());
    }
    Ok(token.trim_end_matches(['\r', '\n']).to_owned())
}

fn read_parameters() -> Result<Map<String, Value>, ToolError> {
    let invalid = || {
        ToolError::new(
            "INVALID_ARGUMENT",
            "标准输入须为不超过 4 MiB 的参数 JSON 对象。",
        )
    };
    const LIMIT: usize = 4 * 1024 * 1024;
    let mut bytes = Vec::new();
    io::stdin()
        .lock()
        .take((LIMIT + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| invalid())?;
    if bytes.len() > LIMIT {
        return Err(invalid());
    }
    serde_json::from_slice(&bytes).map_err(|_| invalid())
}

fn print(value: Value) -> Result<(), ToolError> {
    writeln!(io::stdout().lock(), "{value}")
        .map_err(|_| ToolError::new("OUTPUT_FAILED", "无法写入标准输出。"))
}

pub async fn run() -> Result<(), String> {
    run_command().await.map_err(|error| error.to_string())
}

async fn run_command() -> Result<(), ToolError> {
    let args = command().get_matches();
    let (name, params) = args.subcommand().expect("已选择子命令");
    if name == "notify" {
        if args.contains_id("workspace") || args.contains_id("url") {
            return Err(config_error(
                "通知使用独立绑定或 --http，不能与 --workspace 或 --url 混用。",
            ));
        }
        return print(notify::run(params).await?);
    }
    if name == "register" {
        if args.contains_id("workspace") || args.contains_id("url") {
            return Err(config_error(
                "自动注册使用桌面程序当前服务，不能同时指定 --url 或 --workspace。",
            ));
        }
        let name = params.get_one::<String>("name").expect("必填名称");
        return register::register(name, params.get_flag("json")).await;
    }
    if name == "unregister" {
        if args.contains_id("workspace") || args.contains_id("url") {
            return Err(config_error("独立绑定不能与 --workspace 或 --url 混用。"));
        }
        let id = params.get_one::<String>("binding").expect("必填绑定 ID");
        return register::unregister(id, params.get_flag("json")).await;
    }
    let request = ACTIONS
        .iter()
        .find(|action| action.name == name)
        .map(|action| {
            let parameters = if params.get_flag("json") {
                read_parameters()?
            } else if name == "rename" {
                let name = params.get_one::<String>("name").expect("必填新名称");
                Map::from_iter([("name".into(), Value::String(name.clone()))])
            } else {
                Map::new()
            };
            action.request(parameters)
        })
        .transpose()?;

    if name == "mcp" {
        if let Some(id) = params.get_one::<String>("binding") {
            if args.contains_id("workspace") || args.contains_id("url") {
                return Err(config_error("独立绑定不能与 --workspace 或 --url 混用。"));
            }
            let agent = binding::BoundAgent::open(id).await?;
            return serve(ToolServer::Bound(Arc::new(agent))).await;
        }
    }

    let env_url = get_env("TASKRAIL_AGENT_URL")?;
    let env_token = get_env("TASKRAIL_AGENT_TOKEN")?;
    let env_cert = get_env("TASKRAIL_AGENT_CERTIFICATE")?;
    let selected_url = args.get_one::<String>("url");
    if env_token.is_some() && (selected_url.is_some() || matches!(name, "connect" | "disconnect")) {
        return Err(config_error(
            "通过环境注入的令牌只与 TASKRAIL_AGENT_URL 一起使用。",
        ));
    }
    let url = service_url(
        selected_url
            .map(String::as_str)
            .or(env_url.as_deref())
            .ok_or_else(|| config_error("请指定 --url 或 TASKRAIL_AGENT_URL。"))?,
    )?;
    let (client, profile) = if let Some(token) = env_token {
        let client = RpcClient::new(&url, env_cert.as_deref(), token)?;
        let profile = client.verified_profile(None).await?;
        (client, profile)
    } else {
        if env_cert.is_some() {
            return Err(config_error("TASKRAIL_AGENT_CERTIFICATE 用于环境注入连接。保存连接时请用 connect --certificate。"));
        }
        let workspace = args
            .get_one::<PathBuf>("workspace")
            .cloned()
            .or_else(|| env::var_os("TASKRAIL_AGENT_WORKSPACE").map(PathBuf::from));
        let connection = WorkspaceConnection::new(workspace.as_deref(), &url)?;
        match name {
            "connect" => {
                let certificate = params.get_one::<String>("certificate").cloned();
                let token = read_token()?;
                let client = RpcClient::new(&url, certificate.as_deref(), token.clone())?;
                let profile = client.verified_profile(None).await?;
                connection.save(Binding {
                    service_id: service::Address {
                        url: url.origin().ascii_serialization(),
                        certificate,
                    }
                    .save_direct()?,
                    agent: profile["id"].as_str().expect("Agent 标识已校验").to_owned(),
                    token,
                })?;
                return print(profile);
            }
            "disconnect" => {
                connection.remove()?;
                return print(json!(null));
            }
            _ => {
                let binding = connection.load()?;
                let address = service::Address::read_direct(&binding.service_id)?;
                if address.url != url.origin().ascii_serialization() {
                    return Err(config_error("工作区绑定与指定服务不匹配。"));
                }
                let client = RpcClient::new(&url, address.certificate.as_deref(), binding.token)?;
                let profile = client.verified_profile(Some(&binding.agent)).await?;
                (client, profile)
            }
        }
    };
    if name == "mcp" {
        let service = ToolServer::Stdio(Arc::new(move |request| {
            let client = client.clone();
            Box::pin(async move { client.call(request).await })
        }));
        return serve(service).await;
    }
    if name == "profile" {
        return print(profile);
    }
    let mut data = client
        .call(request.expect("操作子命令已生成 RPC 请求"))
        .await?;
    if matches!(name, "claim" | "assignment" | "comments") {
        cache_images(&mut data);
    }
    print(data)
}

fn cache_images(data: &mut Value) {
    let Some(items) = data.get_mut("attachments").and_then(Value::as_array_mut) else {
        return;
    };
    for item in items {
        let Some(Value::String(encoded)) =
            item.as_object_mut().and_then(|map| map.remove("base64"))
        else {
            continue;
        };
        match cache_image(item, &encoded) {
            Some(path) => item["path"] = json!(path),
            None => item["status"] = json!("unavailable"),
        }
    }
}

fn cache_image(item: &Value, encoded: &str) -> Option<PathBuf> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let mime = item["mimeType"].as_str()?;
    if encoded.len() > crate::canvas_assets::MAX_IMAGE_BYTES.div_ceil(3) * 4 {
        return None;
    }
    let bytes = STANDARD.decode(encoded).ok()?;
    let document = workspace::connection_store().ok()?.join("image-cache");
    std::fs::create_dir_all(&document).ok()?;
    let asset = crate::canvas_assets::put(&document.join("attachments.md"), &bytes, mime).ok()?;
    Some(document.join(asset.path))
}

async fn serve(service: ToolServer) -> Result<(), ToolError> {
    let running = service
        .serve(rmcp::transport::stdio())
        .await
        .map_err(|_| ToolError::new("MCP_TRANSPORT_ERROR", "无法建立 STDIO MCP 连接。"))?;
    running
        .waiting()
        .await
        .map_err(|_| ToolError::new("MCP_TRANSPORT_ERROR", "STDIO MCP 连接异常结束。"))?;
    Ok(())
}
