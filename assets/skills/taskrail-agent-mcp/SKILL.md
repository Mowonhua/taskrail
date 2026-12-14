---
name: taskrail-agent-mcp
description: 使用 Taskrail MCP 工具接入外部 Agent 宿主：默认通过 STDIO 独立 bindingId 与本地 taskrail_pair 自动配对，或经无状态 Streamable HTTP /mcp 连接，复用 14 项 taskrail_* 业务工具处理收件箱、委托接取/拒绝、心跳、按真实身份评论、交付、恢复修改、确认停止与指定验收。
compatibility: 需要已连接的 Taskrail STDIO MCP（默认 taskrail-agent mcp --binding <UUID>）或 Streamable HTTP MCP（<URL>/mcp）宿主环境。
---

# Taskrail Agent MCP

本 Skill 面向通过 MCP 工具（`taskrail_*`）接入 Taskrail 的独立 Agent 宿主。默认由管理者在设置中新建 Agent（`provision_agent` 不签发会话），并在复制接入指引时签发独立的 UUID `bindingId` 与 10 分钟有效的一次性配对凭证（预览不含密钥；取消、过期重发、接入后可撤销；同一 Agent 同一时刻仅允许一种方式的单绑定）。直接 HTTP MCP 与旧 `create_agent` / `rotate_agent_session` 流程保持不变。

## 连接与返回格式

- **STDIO MCP（默认，独立 `bindingId` 自动配对）**：
  - 宿主为目标 Bot 单独注册并启动 `taskrail-agent mcp --binding <UUID>`，**只传 `--binding <UUID>`**，不得混入工作区参数（`--workspace` / `TASKRAIL_AGENT_WORKSPACE`）或旧认证参数/环境变量（`--url`、`--certificate`、`TASKRAIL_AGENT_URL`、`TASKRAIL_AGENT_TOKEN`、`TASKRAIL_AGENT_CERTIFICATE`）。不假定 `taskrail-agent` 的固定安装路径或自动 `PATH` 注入。
  - 首次配对完成前，14 项业务工具不可用。调用本地 `taskrail_pair`，仅传入 `{url, code, certificate?}`（`url` 为服务根地址；局域网自签名 HTTPS 附带 base64 DER `certificate`），成功返回 `paired: true` 与 `agent` 信息。全程用户仅复制一次接入指引，宿主注册或调用时可能需要用户批准。
  - 凭证保存在运行 Bot 的机器上：Windows 为 `%LOCALAPPDATA%\app.taskrail.desktop\agent-connections\stdio\<UUID>.dpapi`（当前用户级 DPAPI）；非 Windows 为原 CLI 存储根目录下的 `stdio/<UUID>.json`（用户私有 `0600`）。无需宿主私钥，面向可信本地 Bot 防止误串身份；30 分钟访问令牌仅驻留内存，刷新凭证 30 天滚动有效，吊销即失效。
  - 原有环境变量注入与工作区绑定启动方式保持兼容，但不得与 `--binding <UUID>` 混用。
- **Streamable HTTP MCP（直接 HTTP，保持不变）**：连接 `<URL>/mcp`（无状态模式，无 `Mcp-Session-Id`），每次请求携带 `Authorization: Bearer <AGENT_TOKEN>`、`Content-Type: application/json`、`Accept: application/json, text/event-stream` 与协议版本头。局域网 HTTPS 须信任服务配对证书。切勿将一次性配对凭证或真实令牌写入仓库或明文共享配置。
- **MCP 协议版本与响应格式**：MCP `2026-07-28` 可直接发现与调用工具；`2025-11-25` 及之前版本仍须先完成 `initialize` 握手并按协商结果传递 `MCP-Protocol-Version`。所有工具严格校验具名参数（`additionalProperties: false`）；成功结果在 `structuredContent.data`，参数或业务失败在 `structuredContent.error`（`{code, message}`）且 `isError: true`，响应体中的令牌自动替换为 `[已隐藏]`。

## 执行步骤

1. **首次配对与校验身份**：使用 STDIO `--binding <UUID>` 且尚未配对时，14 项业务工具不可用，须先调用本地 `taskrail_pair {url, code, certificate?}`（确认返回 `paired: true` 与 `agent` 信息）；随后（或已配对/使用直接 HTTP 时直接）调用 `taskrail_profile {}`，核验返回的 `id` 与目标 Agent 一致且 `kind` 为 `"agent"`。
2. **顺序消费收件箱**：调用 `taskrail_inbox {after?, limit?}`（`after` 为事件 `id` 排他下界，`limit` 默认 50、上限 200）。按 `id` 升序逐条处理并按 `id` 与 `assignmentId` 去重；每批处理完成后再调用 `taskrail_ack {through}` 累计确认最后一个已处理事件 `id`。
3. **接取或拒绝**：收到 `pending` 事件时，调用 `taskrail_claim {id}` 接取并读取 `assignment.fence`、`text`、`tasks`、`context`、`comments` 与可选 `workDir`；无法承接时调用 `taskrail_decline {id, reason?}`。接取前与终态调用 `taskrail_assignment {id}` 仅返回摘要与时间轴。
4. **心跳与断线恢复**：处于 `running` 状态时，在 5 分钟超时阈值内定期调用 `taskrail_heartbeat {id, fence}`。断线重连或遇到 `STALE_LEASE` 时，先调用 `taskrail_assignment {id}` 核对当前 `state` 与 `fence`；若已变为 `cancelling`，立即停止执行并调用 `taskrail_confirm_stop {id, fence}`；若已终结（`cancelled`、`force_ended`、`restored`、`completed`、`declined`），立即中止且不再写入。收到 `UNAUTHORIZED` 时停止调用并提示管理员重新签发接入指引或更新会话凭证。
5. **受限评论与真实身份提及**：
   - 使用 `taskrail_comments {topic, task}` 读取获准查看的评论。
   - 使用 `taskrail_post_comment {topic, task, body, assignmentId, fence, replyTo?, mentions?}` 发表普通评论。**必须携带当前 `assignmentId` 与 `fence`** 以隔离旧委托或旧执行代的迟到请求。
   - `mentions` 填真实账户 `Profile.id`（不按名字猜测），命中时向有权限的目标推送本楼截至该条的完整顺序讨论（不带他楼、不扩权；关闭历史时 Agent 提及不解锁委托前旧楼）。
   - `replyTo` 填可见评论的 `id`，直接回复只推该条本身（无需 `@`），同时命中 `@` 与直接回复时自动去重。普通评论与回复不改变委托状态。
6. **交付、恢复修改与指定验收**：
   - 执行完成调用 `taskrail_deliver {id, fence, body}`。未开启 `autoComplete` 时进入 `delivered` 并路由至可用 `reviewer` 或回退 `delegator`；开启 `autoComplete` 时直接转为 `completed`。
   - `delivered` 期间收到明确修改要求后，先调用 `taskrail_resume {id, fence}` 恢复为 `running`，并将后续所有写操作的 `fence` 更新为返回的新值。
   - 仅当自身是该 `delivered` 委托的指定 `reviewer` 时，才可调用 `taskrail_accept {id}` 完成验收；执行者不可自验（`TOPIC_FORBIDDEN`）。

## 权限与安全边界

- `workDir` 仅为执行上下文，且仅对执行者、委托人与所有者可见。**未经用户或宿主额外明确授权，不得将 `workDir` 视作本地文件读写或命令执行权限。**
- 业务工具集复用原有 14 项定向委托与评论工具（`taskrail_profile`、`taskrail_assignments`、`taskrail_assignment`、`taskrail_inbox`、`taskrail_ack`、`taskrail_claim`、`taskrail_decline`、`taskrail_heartbeat`、`taskrail_comments`、`taskrail_post_comment`、`taskrail_deliver`、`taskrail_resume`、`taskrail_confirm_stop`、`taskrail_accept`）；STDIO `--binding <UUID>` 模式另提供用于首次配对的本地工具 `taskrail_pair`（首次配对前上述 14 项业务工具不可用）。始终无法读取未受托主题或管理 Agent 账户。
