---
name: taskrail-agent-mcp
description: 使用 Taskrail MCP 工具（taskrail_*，经 STDIO taskrail-agent mcp 或无状态 Streamable HTTP /mcp）拉取并确认收件箱、接取或拒绝委托、维护心跳、按真实身份评论、交付、恢复修改、确认停止或执行指定验收。
compatibility: 需要已连接的 Taskrail STDIO MCP（taskrail-agent mcp）或 Streamable HTTP MCP（<URL>/mcp）宿主环境。
---

# Taskrail Agent MCP

本 Skill 面向通过 MCP 工具（`taskrail_*`）接入 Taskrail 的独立 Agent 宿主。凭证由管理员经 `create_agent` 或 `rotate_agent_session` 签发，Agent 之间及与宿主之间保持身份独立。

## 连接与返回格式

- **STDIO MCP**：宿主启动 `taskrail-agent mcp`，启动时先验证 Agent 身份。使用环境变量注入（`TASKRAIL_AGENT_URL` + `TASKRAIL_AGENT_TOKEN`，局域网 HTTPS 附 `TASKRAIL_AGENT_CERTIFICATE`）或预先通过管道 `connect` 建立的本机工作区绑定（保存于 Git 工作树外的 `app.taskrail.desktop/agent-connections` 或 `TASKRAIL_AGENT_CONFIG_DIR`）。
- **Streamable HTTP MCP**：连接 `<URL>/mcp`（无状态模式，无 `Mcp-Session-Id`），每次请求携带 `Authorization: Bearer <AGENT_TOKEN>`、`Content-Type: application/json`、`Accept: application/json, text/event-stream` 与协商后的 `MCP-Protocol-Version`。局域网 HTTPS 须信任服务配对证书。切勿将真实令牌写入仓库或明文共享配置。
- **响应格式**：所有工具严格校验具名参数（`additionalProperties: false`）。成功结果在 `structuredContent.data`；参数或业务失败在 `structuredContent.error`（`{code, message}`）且 `isError: true`。响应体中的令牌会被自动替换为 `[已隐藏]`。

## 执行步骤

1. **校验身份**：调用 `taskrail_profile {}`，确认返回的 `kind` 为 `"agent"` 并记录自身的 `id`。
2. **顺序消费收件箱**：调用 `taskrail_inbox {after?, limit?}`（`after` 为事件 `id` 排他下界，`limit` 默认 50、上限 200）。按 `id` 升序逐条处理并按 `id` 与 `assignmentId` 去重；每批处理完成后再调用 `taskrail_ack {through}` 累计确认最后一个已处理事件 `id`。
3. **接取或拒绝**：收到 `pending` 事件时，调用 `taskrail_claim {id}` 接取并读取 `assignment.fence`、`text`、`tasks`、`context`、`comments` 与可选 `workDir`；无法承接时调用 `taskrail_decline {id, reason?}`。接取前与终态调用 `taskrail_assignment {id}` 仅返回摘要与时间轴。
4. **心跳与断线恢复**：处于 `running` 状态时，在 5 分钟超时阈值内定期调用 `taskrail_heartbeat {id, fence}`。断线重连或遇到 `STALE_LEASE` 时，先调用 `taskrail_assignment {id}` 核对当前 `state` 与 `fence`；若已变为 `cancelling`，立即停止执行并调用 `taskrail_confirm_stop {id, fence}`；若已终结（`cancelled`、`force_ended`、`restored`、`completed`、`declined`），立即中止且不再写入。收到 `UNAUTHORIZED` 时停止调用并提示管理员更新会话凭证。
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
- MCP 工具集仅包含 14 个定向委托与评论工具（`taskrail_profile`、`taskrail_assignments`、`taskrail_assignment`、`taskrail_inbox`、`taskrail_ack`、`taskrail_claim`、`taskrail_decline`、`taskrail_heartbeat`、`taskrail_comments`、`taskrail_post_comment`、`taskrail_deliver`、`taskrail_resume`、`taskrail_confirm_stop`、`taskrail_accept`），无法读取未受托主题或管理 Agent 账户。
