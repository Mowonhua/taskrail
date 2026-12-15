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
    service_id: String,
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

pub(super) async fn owns_binding(binding: &str, agent: &str) -> bool {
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
        .pair(&params, Some((&ticket.agent_id, &ticket.service_id)))
        .await?;
    let mcp = json!({"command":command,"args":["mcp","--binding",ticket.binding_id]});
    let config =
        serde_json::to_string_pretty(&json!({"mcpServers":{"taskrail":mcp}})).expect("JSON 配置");
    let guide = registration_guide(&profile.name, &profile.id, &ticket.binding_id, &config);
    Ok(
        json!({"agentId":profile.id,"name":profile.name,"bindingId":ticket.binding_id,"mcp":mcp,"guide":guide}),
    )
}

#[derive(Deserialize)]
struct GuideStep {
    only: Option<String>,
    text: String,
    example: Option<String>,
}

#[derive(Deserialize)]
struct GuideTemplate {
    #[serde(rename = "notifyCommand")]
    notify_command: std::collections::HashMap<String, String>,
    steps: Vec<GuideStep>,
}

fn registration_guide(name: &str, agent: &str, binding: &str, config: &str) -> String {
    let template: GuideTemplate = serde_json::from_str(include_str!(
        "../../../src/lib/collaboration/agent-guide.json"
    ))
    .expect("MCP 接入指引格式无效");
    let command = template.notify_command["stdio"].replace("{bindingId}", binding);
    template
        .steps
        .into_iter()
        .filter(|step| matches!(step.only.as_deref(), None | Some("stdio" | "registered")))
        .map(|step| {
            let mut text = step
                .text
                .replace("{agentId}", agent)
                .replace("{command}", &command)
                .replace("{name}", name);
            if let Some(example) = step.example {
                text.push('\n');
                text.push_str(&example.replace("{config}", config));
            }
            text
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}
