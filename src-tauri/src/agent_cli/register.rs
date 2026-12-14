use super::{
    binding::{stdio_store, BoundAgent},
    client::config_error,
    workspace::private_temp_file,
};
use crate::{
    agent_tools::{ToolError, ToolResult},
    registration_ipc,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    env, fs,
    io::{self, Write},
    path::Path,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ticket {
    binding_id: String,
    agent_id: String,
    desktop_local: bool,
    code: String,
    url: String,
    certificate: Option<String>,
}

async fn desktop(request: Value) -> ToolResult {
    let response = registration_ipc::request(request).await.map_err(|_| {
        ToolError::new(
            "DESKTOP_UNAVAILABLE",
            "无法联系 Taskrail 桌面程序。请确认程序正在运行，重试前请检查 Agent 列表。",
        )
    })?;
    if let Some(error) = response.get("error") {
        return Err(serde_json::from_value(error.clone())
            .unwrap_or_else(|_| config_error("桌面程序响应无效。")));
    }
    Ok(response)
}

pub(super) async fn owns_binding(origin: &str, binding: &str, agent: &str) -> bool {
    // 独立服务也可以监听回环地址，只有桌面数据库确认归属后才能切换端口。
    if !origin.starts_with("http://127.0.0.1:") {
        return false;
    }
    matches!(
        desktop(json!({"action":"owns_binding","binding":binding,"agent":agent})).await,
        Ok(Value::Bool(true))
    )
}

pub(super) async fn local_url() -> Result<String, ToolError> {
    let result = desktop(json!({"action":"local_endpoint"})).await?;
    result["url"]
        .as_str()
        .filter(|url| url.starts_with("http://127.0.0.1:"))
        .map(str::to_owned)
        .ok_or_else(|| config_error("无法获取本机服务地址。"))
}

pub(super) async fn register(name: &str, as_json: bool) -> Result<(), ToolError> {
    let executable = env::current_exe().map_err(|_| config_error("无法定位 taskrail-agent。"))?;
    let command = executable
        .to_str()
        .ok_or_else(|| config_error("程序路径必须为有效的 Unicode 文本。"))?;
    let directory = stdio_store()?;
    // 先确认能创建私有文件，避免在无法保存凭证时创建账户。
    fs::create_dir_all(&directory)
        .and_then(|_| private_temp_file(&directory))
        .map_err(|_| config_error("无法写入 Agent 绑定目录。"))?;
    let response = desktop(json!({"action":"register","name":name})).await?;
    let result = finish(response, command, &directory).await.map_err(|error| {
        ToolError::new(&error.code, "已创建 Agent，但未完成绑定。请在原服务的「设置 → Agent」中检查接入状态并重新配对。")
    })?;
    print_guide(result, as_json)
}

pub(super) async fn unregister(id: &str, as_json: bool) -> Result<(), ToolError> {
    let agent = BoundAgent::open(id).await?;
    let (agent_id, removed) = agent.unregister().await?;
    let mut guide = format!(
        "已注销 Taskrail Agent（{agent_id}）。请停止当前 Bot 对应的 MCP 服务，并仅移除启动参数为 mcp --binding {id} 的 taskrail-agent 配置。保留其他绑定。"
    );
    if !removed {
        guide.push_str(" 本机凭证清理未完成，请检查绑定目录权限。");
    }
    print_guide(
        json!({
            "agentId":agent_id, "bindingId":id, "unregistered":true,
            "credentialsRemoved":removed, "guide":guide,
        }),
        as_json,
    )
}

fn print_guide(result: Value, as_json: bool) -> Result<(), ToolError> {
    let mut output = io::stdout().lock();
    if as_json {
        writeln!(output, "{result}")
    } else {
        writeln!(output, "{}", result["guide"].as_str().unwrap_or_default())
    }
    .map_err(|_| {
        ToolError::new(
            "OUTPUT_FAILED",
            "操作已完成，但无法写入标准输出。请在 Agent 设置中确认结果。",
        )
    })
}

pub(crate) async fn finish(response: Value, command: &str, directory: &Path) -> ToolResult {
    let ticket: Ticket =
        serde_json::from_value(response).map_err(|_| config_error("接入指引无效。"))?;
    let agent = BoundAgent::new(&ticket.binding_id, directory)?;
    let params = json!({"url":ticket.url,"certificate":ticket.certificate,"code":ticket.code});
    let (_, profile) = agent
        .pair(&params, Some(&ticket.agent_id), ticket.desktop_local)
        .await?;
    let mcp = json!({"command":command,"args":["mcp","--binding",ticket.binding_id]});
    let config =
        serde_json::to_string_pretty(&json!({"mcpServers":{"taskrail":mcp}})).expect("JSON 配置");
    let guide = format!(
        "已注册 Taskrail Agent「{}」。请在当前 Bot 的独立 MCP 配置中添加以下 STDIO 服务，勿写入全局配置。\n\n{config}\n\n已完成配对。启动后调用 taskrail_profile，核对 kind 为 agent 且 id 为 {}。身份不符时请停止。",
        profile.name, profile.id
    );
    Ok(
        json!({"agentId":profile.id,"name":profile.name,"bindingId":ticket.binding_id,"mcp":mcp,"guide":guide}),
    )
}
