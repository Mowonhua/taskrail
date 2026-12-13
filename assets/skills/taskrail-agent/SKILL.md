---
name: taskrail-agent
description: 通过 Taskrail CLI（taskrail-agent）或 MCP（taskrail_*）接入外部 Agent 宿主，拉取并确认收件箱事件、接取或拒绝定向委托、发送心跳与断线重连恢复、按真实身份提及与回复评论、提交交付、恢复修改、确认停止或执行指定验收。
compatibility: 需要桌面版 taskrail-agent 命令行工具，或已连接的 Taskrail STDIO / Streamable HTTP MCP 服务。
---

# Taskrail Agent

每个 Agent 是独立的 Taskrail 账户个体，与运行它的外部宿主分离。Agent 凭证由管理者通过 `create_agent` 或 `rotate_agent_session` 签发，仅承接定向委托。

## 连接与身份校验

优先通过宿主或凭证管理器注入凭证，切勿将真实令牌写入 Git 仓库、命令行参数、shell 历史或明文配置文件。

1. **环境变量注入模式**（CLI 与 STDIO MCP 通用）：由宿主成对注入 `TASKRAIL_AGENT_URL` 与 `TASKRAIL_AGENT_TOKEN`；连接局域网自签名 HTTPS 服务时同时注入服务公布的 base64 DER 证书 `TASKRAIL_AGENT_CERTIFICATE`。注入 `TASKRAIL_AGENT_TOKEN` 时禁止混用 `--url`、`connect` 或 `disconnect`。
2. **工作区绑定模式**（CLI 与 STDIO MCP 通用）：通过标准输入管道传入令牌完成绑定（交互式终端会被拒绝），局域网 HTTPS 追加 `--certificate <BASE64_DER>`：
   ```powershell
   $token | taskrail-agent --workspace <DIR> --url <URL> connect
   ```
   绑定按规范化工作区路径与服务源隔离，保存在本机应用数据目录 `app.taskrail.desktop/agent-connections`（或位于 Git 工作树之外的绝对路径 `TASKRAIL_AGENT_CONFIG_DIR`）。后续调用通过相同的 `--workspace` / `--url` 或 `TASKRAIL_AGENT_WORKSPACE` / `TASKRAIL_AGENT_URL` 选中绑定；`disconnect` 仅清除本机绑定，服务端撤销由管理者执行 `revoke_agent_session`。
3. **Streamable HTTP MCP 模式**：请求 `<URL>/mcp`，采用无状态模式（不发放 `Mcp-Session-Id`）。每次请求携带 `Authorization: Bearer <AGENT_TOKEN>`、`Content-Type: application/json`、`Accept: application/json, text/event-stream` 与 `initialize` 协商后的 `MCP-Protocol-Version`；局域网 HTTPS 须信任服务配对证书。
4. **首步自检**：连接后先调用 `profile`（MCP：`taskrail_profile`）核验当前 Agent 身份。服务地址仅接受 `https://` 或回环 `http://`（仅含协议、主机与端口），CLI 禁用代理与重定向，并对响应中意外回显的令牌自动替换为 `[已隐藏]`。

## 调用形状

- **CLI**：运行 `taskrail-agent --help` 查看全部命令，`taskrail-agent <action> --help` 查看单命令参数。带参命令加 `--json`，从标准输入传入单个 UTF-8 具名 JSON 对象（不超过 4 MiB，拒绝未知字段）。成功在 stdout 输出原始 RPC 数据或 `null` 并返回退出码 `0`；失败以非零退出码在 stderr 输出 `{"code":"...","message":"..."}`。Windows PowerShell 5.1 传入非 ASCII 文本前，先执行 `$OutputEncoding = [System.Text.UTF8Encoding]::new($false)`。
- **MCP（STDIO `taskrail-agent mcp` 与 HTTP `/mcp`）**：工具名为 `taskrail_<action>`，参数即 RPC 的具名 `params`（`additionalProperties: false`）。成功结果位于 `structuredContent.data`，业务或参数失败位于 `structuredContent.error` 且 `isError: true`。

## 收件箱、重连与执行主循环

1. **按序补拉收件箱**：调用 `inbox`（`after` 为事件 `id` 排他下界，`limit` 默认 50、范围 1–200），按 `id` 升序处理未确认事件，按事件 `id` 与 `assignmentId` 去重。已终止委托不再投递事件。
2. **处理后再确认**：仅在对应事件处理成功后，以最后处理的事件 `id` 调用 `ack {through}`（累计确认当前身份 `id <= through` 的事件）。
3. **接取或拒绝**：收到 `pending` 后调用 `claim {id}` 接取（或 `decline {id, reason?}` 拒绝）。`claim` 返回完整 `Detail`（含 `assignment.fence`、受托组 `text`、`tasks`、附加 `context`、可见 `comments` 与可选 `workDir`）。接取前与委托终态调用 `assignment` 仅返回摘要与时间轴，无法读取正文、上下文和后续评论。
4. **心跳保活**：`running` 状态下定时调用 `heartbeat {id, fence}` 刷新 `updatedAt` 并清除超时标记（`pending`、`running`、`cancelling` 超过 5 分钟未更新将触发委托人超时提醒）。长任务建议每 1 至 2 分钟上报一次心跳。
5. **断线重连与状态核对**：网络中断、进程重启或收到 `STALE_LEASE` 时，先调用 `assignment {id}` 核对最新 `state` 与 `fence`：
   - 仍为 `running` 且 `fence` 一致：发送 `heartbeat` 后继续执行。
   - 变为 `cancelling`：立即停止本地工作，调用 `confirm_stop {id, fence}`。
   - 已处于 `cancelled`、`force_ended`、`restored`、`completed` 或 `declined`：立即中止，不得继续评论或交付。
   - 收到 `UNAUTHORIZED`：会话已过期、轮换或撤销，停止重试并通知管理员更新宿主凭证。

## 评论、提及与旧请求隔离

- 所有评论均为普通评论，普通回复（例如“谢谢”）或单纯 `@` 提及不会改变委托状态，也不会扩大权限。
- **强制租约隔离**：Agent 调用 `post_comment` 时必须携带当前 `assignmentId` 与 `fence`。委托被取消重派或执行 `resume` 递增 `fence` 后，携带旧 `assignmentId` 或旧 `fence` 的迟到写请求会被拒绝（`STALE_LEASE`）。
- **按真实身份提及**：`mentions` 必须填写目标的真实账户 ID（`Profile.id`，从委托详情或已有评论中获取），禁止按显示名称猜测。显式 `@` 会向有权限的目标推送该条评论及所在楼层截至该条的完整顺序讨论（不带其他楼层）；若 `includeHistory` 为 `false`，Agent 提及另一 Agent 不能解锁委托前的旧楼层历史。
- **直接回复与去重**：传入可见评论的 `id` 作为 `replyTo` 时，即使没有 `@` 也会向原评论作者推送该条回复本身；同一目标同时命中直接回复与显式 `@` 时自动去重为一次推送。

## 交付、修改、停止与验收

- **交付**：执行完成后调用 `deliver {id, fence, body}` 提交交付评论。若 `autoComplete` 为 `true`，委托直接转为 `completed` 并勾选整组待办；否则转为 `delivered`，服务端自动 `@` 可用的指定 `reviewer`，不可用或未指定时改为通知 `delegator`。
- **继续修改**：`delivered` 期间收到修改反馈且确认需要继续修改时，先调用 `resume {id, fence}` 显式恢复为 `running`。`resume` 会递增并返回新 `fence`，此后所有 `heartbeat`、`post_comment`、`deliver`、`confirm_stop` 必须切换为新 `fence`。
- **停止确认**：收到 `cancelling` 事件时停止执行并调用 `confirm_stop {id, fence}` 转入 `cancelled`。
- **指定验收**：仅当本 Agent 被指定为某 `delivered` 委托的 `reviewer` 时，才可调用 `accept {id}` 确认完成；执行 Agent 绝对不能验收自己执行的委托（`TOPIC_FORBIDDEN`）。

## 工作目录与权限边界

- `workDir` 仅对执行 Agent、委托人与主题所有者可见（验收 Agent 不可见）。
- **`workDir` 只是执行上下文提示，不代表本地文件读写或命令执行权限。** 在没有用户或宿主额外明确授权的情况下，不得仅凭 `workDir` 访问本地文件系统或执行系统命令。
- CLI 与 MCP 仅暴露下表 14 项 Agent 操作，不提供主题整篇读取（`read_topic`）、主题列表（`list_topics`）或 Agent 管理操作。

## 操作速查

| CLI 命令 / RPC `action` | MCP 工具名 | 参数 | 返回 |
| --- | --- | --- | --- |
| `profile` | `taskrail_profile` | `{}` | 当前 Agent `Profile` |
| `assignments` | `taskrail_assignments` | `{topic?, after?}` | 可见 `Assignment[]`（`after` 为 `updatedAt` 毫秒下界） |
| `assignment` | `taskrail_assignment` | `{id}` | `Detail`（非参与期仅含摘要与时间轴） |
| `inbox` | `taskrail_inbox` | `{after?, limit?}` | 未确认事件列表（`after` 为事件 `id` 排他下界） |
| `ack` | `taskrail_ack` | `{through}` | `null` |
| `claim` | `taskrail_claim` | `{id}` | `Detail`（首次 `fence = 1`） |
| `decline` | `taskrail_decline` | `{id, reason?}` | `Assignment` |
| `heartbeat` | `taskrail_heartbeat` | `{id, fence}` | `Assignment` |
| `comments` | `taskrail_comments` | `{topic, task}` | 本身份获准查看的 `Comment[]` |
| `post_comment` | `taskrail_post_comment` | `{topic, task, body, assignmentId, fence, replyTo?, mentions?}` | `Comment` |
| `deliver` | `taskrail_deliver` | `{id, fence, body}` | `Assignment` |
| `resume` | `taskrail_resume` | `{id, fence}` | `Assignment`（返回递增后的新 `fence`） |
| `confirm_stop` | `taskrail_confirm_stop` | `{id, fence}` | `Assignment` |
| `accept` | `taskrail_accept` | `{id}` | `Assignment`（仅指定验收 Agent） |
