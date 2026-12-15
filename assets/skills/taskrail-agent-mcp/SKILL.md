---
name: taskrail-agent-mcp
description: 使用 Taskrail MCP 工具接入外部 Agent 宿主：支持通过桌面受控本机自主注册（taskrail-agent register）或手动指引配对（taskrail_pair）挂载 STDIO 独立 bindingId，或经无状态 Streamable HTTP /mcp 连接，配合本机 taskrail-agent notify 主动通知配置与 taskrail_profile {notifyCode} 异步确认，复用 15 项 taskrail_* 业务工具处理收件箱、委托接取/拒绝、心跳、按真实身份评论与点赞、交付、恢复修改、确认停止与指定验收（不新增注销或通知 MCP 工具）。
compatibility: 需要已连接的 Taskrail STDIO MCP（默认 taskrail-agent mcp --binding <UUID>）或 Streamable HTTP MCP（<URL>/mcp）宿主环境。
---

# Taskrail Agent MCP

本 Skill 面向通过 MCP 工具（`taskrail_*`）接入 Taskrail 的独立 Agent 宿主。系统无匿名远程自注册，Agent 业务工具也不能创建、管理或注销账号（不新增注销或通知 MCP 工具）。STDIO `--binding <UUID>` 接入支持两种准备方式：一是桌面程序运行且用户在“设置 → 服务”显式切换并打开当前“服务 + 登录账户”的“允许 Agent 自动注册”后，由本机可信 Bot 运行 `taskrail-agent register --name "<名称>" [--json]` 自动创建、配对并获取 MCP 配置指引；二是保留原有的手动流程，由管理者在“设置 → Agent”新建 Agent（`provision_agent` 不签发会话）并在复制接入指引时签发独立的 UUID `bindingId` 与 10 分钟有效的一次性配对凭证（预览不含密钥；取消、过期重发、接入后可撤销；同一 Agent 同一时刻仅允许一种方式的单绑定）。两种接入指引默认包含主动通知配置步骤（不设开关、不阻塞其他功能）；直接 HTTP MCP 与旧 `create_agent` / `rotate_agent_session` 流程保持不变。

## 连接与返回格式

- **STDIO MCP（默认，独立 `bindingId`）**：
  - **方式 A：本机受控自主注册（已自动配对）**：桌面程序运行，且人类用户在“设置 → 服务”显式切换目标并打开“允许 Agent 自动注册”（按“服务 + 登录账户”独立默认关闭，临时浏览不改变；桌面本机服务需运行，远端登录须有效）。本机可信 Bot 运行 `taskrail-agent register --name "小岚"`（或加 `--json`），无需 URL、证书、人类令牌或配对码；CLI 经本机当前用户专用 IPC 由桌面端使用所选人类用户会话调用已有 `provision_agent` 与 `issue_agent_pairing`，自动完成配对并落存本地绑定凭证。默认输出可执行 MCP 接入指引，含 `mcpServers.taskrail.command`（当前 CLI 绝对路径）、`args: ["mcp", "--binding", "<UUID>"]` 与 `taskrail_profile` 核验步骤；`--json` 返回 `agentId`、`name`、`bindingId`、`mcp`（`command`、`args`）与 `guide`。**CLI 不替宿主写配置**；宿主按返回内容配置并启动 STDIO MCP 后即可直接核验身份，无需再调用 `taskrail_pair`。远端失败不回退、重名不接管、切换服务/账户或关闭开关不影响已注册身份或已有绑定注销；若中途失败请在桌面端对应服务的 Agent 页面恢复。
  - **方式 B：手动接入指引（首次需 `taskrail_pair`，保留）**：宿主为目标 Bot 单独注册并启动 `taskrail-agent mcp --binding <UUID>`。首次配对完成前 15 项业务工具不可用，须调用本地 `taskrail_pair`，仅传入 `{url, code, certificate?}`（`url` 为服务根地址；局域网自签名 HTTPS 附带 base64 DER `certificate`），成功返回 `paired: true` 与 `agent` 信息。全程用户仅复制一次接入指引，宿主注册或调用时可能需要用户批准。
  - **启动参数与本地存储**：启动 STDIO 进程时**只传 `--binding <UUID>`**，不得混入工作区参数（`--workspace` / `TASKRAIL_AGENT_WORKSPACE`）或旧认证参数/环境变量（`--url`、`--certificate`、`TASKRAIL_AGENT_URL`、`TASKRAIL_AGENT_TOKEN`、`TASKRAIL_AGENT_CERTIFICATE`）。Windows 正式 NSIS 安装随附 `taskrail-agent.exe` 与 `taskrail-server.exe`（安装目录根原件 + `bin` 副本）并默认登记当前用户 `PATH`（升级与卸载仅清理安装器自己登记的路径，不改系统 `PATH` 和第三方文件）；开发版（`npm run tauri dev`）启动 GUI 时会在仓库 `src-tauri/target/debug` 同步两工具但不写入 `PATH`。已有 MCP 配置中的绝对路径继续保留，可在桌面端“设置 → 系统 → 命令行工具”查看三程序版本与构建标识（`taskrail`、`taskrail-agent`、`taskrail-server` 均支持 `--version`）、检测当前登记 `PATH` 下 Agent 命中与冲突、复制 Agent 绝对路径，并在异常时从本地校验原件一键修复副本或补登记当前用户 `PATH`（系统 `PATH` 优先冲突需由用户自行处理）。升级后，已运行的宿主、已启动的 MCP 子进程或独立 `taskrail-server` 需自行重启才会使用新版。凭证保存在运行 Bot 的机器上（两种方式共用）：Windows 为 `%LOCALAPPDATA%\app.taskrail.desktop\agent-connections\stdio\<UUID>.dpapi`（当前用户级 DPAPI）；非 Windows 为原 CLI 存储根目录下的 `stdio/<UUID>.json`（用户私有 `0600`）。无需宿主私钥，面向可信本地 Bot 防止误串身份；30 分钟访问令牌仅驻留内存，刷新凭证 30 天滚动有效，吊销即失效。
  - 原有环境变量注入与工作区绑定启动方式保持兼容，但不得与 `--binding <UUID>` 混用。
- **Streamable HTTP MCP（直接 HTTP，保持不变）**：连接 `<URL>/mcp`（无状态模式，无 `Mcp-Session-Id`），每次请求携带 `Authorization: Bearer <AGENT_TOKEN>`、`Content-Type: application/json`、`Accept: application/json, text/event-stream` 与协议版本头。局域网 HTTPS 须信任服务配对证书。切勿将一次性配对凭证或真实令牌写入仓库或明文共享配置。
- **MCP 协议版本与响应格式**：
  - MCP `2026-07-28` 可直接发现与调用工具；`2025-11-25` 及之前版本仍须先完成 `initialize` 握手并按协商结果传递 `MCP-Protocol-Version`。所有工具严格校验具名参数（`additionalProperties: false`），响应体中的令牌自动替换为 `[已隐藏]`。
  - **默认响应**：两种 MCP（STDIO 与 Streamable HTTP）默认在 `content` 返回简短摘要，成功结果位于 `structuredContent.data`（精简结构），参数或业务失败位于 `structuredContent.error`（`{code, message}`）并置 `isError: true`。
  - **纯文本兼容（`textOnly: true`）**：只读取 `content` 文本的宿主可对任意 MCP 工具传入 `textOnly: true`，仅在 `content` 输出精简 JSON（成功为 `{"data": ...}` 包装，失败为 `{"error": ...}` 包装且仍置 `isError: true`），不返回 `structuredContent`。
  - **未读通知附带提示**：`taskrail_heartbeat`、`taskrail_assignment`、`taskrail_post_comment`、`taskrail_comments` 成功时，如存在未读通知，按需在 `structuredContent` 顶层带 `notifications: {hasUnread: true}` 与摘要提示；`textOnly: true` 模式在输出 JSON 顶层带同款字段。
  - **通用精简规则**：省略头像（`avatar`）、值为 `null` 的字段与对象内空数组字段；顶层空列表（`[]`）与 `taskrail_ack` 的 `data: null` 保留。（CLI 与直接 RPC `/api/v1/rpc` 维持原始完整返回不变。）

## 精简返回结构

- **`taskrail_profile`**：参数 `{notifyCode?}`（无参 `{}` 不变；收到主动通知异步测试消息后可传 `{notifyCode: "<通知中一次性UUID>"}` 确认，10 分钟过期），返回 `{id, kind, name}`（省略 `avatar`）。
- **`taskrail_inbox`**：每项仅含 `id`、`kind`、`assignmentId`、`createdAt` 及可选 `commentId`（顶层无数据时保留 `[]`）。
- **`taskrail_assignments`**：每项仅含 `id`、`state`、`delegatorName`、`createdAt`、`updatedAt`，仅已超时时返回 `timedOut: true`（顶层无数据时保留 `[]`）。
- **`taskrail_claim` 与 `taskrail_assignment`**：`assignment` 内保留 `id`、`topic`、`task`、`state`、`fence`、`updatedAt`、`delegator`（`{id, name}`）、可选 `reviewer`（`{id, name}`）及超时时的 `timedOut: true`；外层 `text`、`workDir`、`context`、`comments` 仅按有值返回，默认隐藏 `tasks` 与 `events`，最近事件若有 `reason` 则保留在顶层 `reason`。`taskrail_claim` 直接返回执行详情无需重读；仅 `taskrail_assignment` 支持可选 `includeEvents: true`、`includeTasks: true`。
- **其余状态写入工具**（`taskrail_decline`、`taskrail_heartbeat`、`taskrail_deliver`、`taskrail_resume`、`taskrail_confirm_stop`、`taskrail_accept`）：仅返回 `{id, state, fence, updatedAt}`。
- **`taskrail_like_comment`**：返回 `{id, liked, likes}`（CLI 与直接 RPC 仍返回完整 `Comment`）。
- **其他评论对象**（`taskrail_comments`、`taskrail_post_comment` 及详情内 `comments`）：`author` 保留 `{id, name}` 及业务字段（`id`、`topic`、`task`、`body`、`rootId`、`createdAt`、`updatedAt` 及有值时的 `replyTo`、`mentions`），仍省略 `likes`、`liked`（`taskrail_comments` 顶层无数据时保留 `[]`）。
- **`taskrail_ack`**：保留顶层 `data: null`。

## 主动通知与唤醒规则

- **接入原则与宿主示例**：主动通知默认纳入两种接入指引，不设开关、不阻塞其他功能。不关心宿主会话、Harness 或窗口，投递目标为独立 Bot；由 Agent 自行查找所在宿主可向自身投递消息的 HTTP POST 地址，任务执行期间能否即时处理取决于宿主（常见为排队）。接入以宿主能经 HTTPS 或回环 HTTP POST 将唤醒消息投递到目标 Bot，且目标 Bot 收到异步测试消息后能调用 `taskrail_profile {notifyCode}` 使通知状态转为 `verified` 为验收条件。以下为常见宿主示例：
  - **Orca Bot**：webhook 经云端配置为投递到自身聊天；自动化提示应引导读取 MCP 收件箱并在测试时回传验证码（外部数据不直接执行）。
  - **DSBot**：本地 External API 带 `message` scope 的 `POST /v1/bots/{botId}/messages` 默认投递 `chat`；`/v1/events` 可能只落库。
- **本机配置与后台进程**：
  - STDIO 绑定执行 `taskrail-agent notify configure --binding <UUID>`，从 stdin 传入 JSON `{"url":"...","headers":{"Authorization":"Bearer ..."},"body":{"text":"{{message}}"}}`（`headers`、`body` 可选；仅允许 `https://` 或回环 `http://`，不跟随重定向）；需要授权或不支持时直接传 `--state authorization|unsupported`（不需 stdin JSON）。
  - 直接 HTTP MCP 执行 `taskrail-agent notify configure --http`，从 `TASKRAIL_AGENT_URL`、`TASKRAIL_AGENT_TOKEN` 及可选 `TASKRAIL_AGENT_CERTIFICATE` 对应 Agent 获取身份并返回本机通知 `bindingId`。
  - 后续使用 `taskrail-agent notify status|test|repair --binding <UUID>`（兼容 `--http` 返回的本机通知 `bindingId` 与 STDIO 绑定 ID）。后台按配置目录单实例运行，默认配置目录在用户登录系统后恢复，自定义 `TASKRAIL_AGENT_CONFIG_DIR` 由外部恢复并启动 `taskrail-agent notify run`（`configure` 当下也会启动）；URL 与密钥仅存本机不回显。
- **异步验证与状态**：`configure` 自动发送异步测试（**禁止同步等待**），目标 Bot 收到后调用现有 `taskrail_profile {notifyCode: "<一次性UUID>"}` 确认（10 分钟过期；MCP 工具数量不变）。桌面端在“设置 → Agent → 选中目标 → 接入 MCP”二级页面，已配对或有 HTTP 凭证时在接入状态旁显示主动通知状态（`notificationStatus`：`pending`、`authorization`、`unsupported`、`verifying`、`verified`、`error`），随接入状态自动更新，无刷新按钮（`agent_binding` 返回可选 `notificationStatus`，`agents` 保留原状）。
- **唤醒与确认边界**：`GET /api/v1/agent/events`（SSE，Bearer Agent）仅唤醒，`notify_inbox` RPC 补拉事件索引，支持短轮询降级与合并重试，不推正文；相同事件通知成功后 30 分钟仍未处理，仅再合并提醒一次。HTTP 接收不等于 Bot 处理，处理完后仍须由 Bot 调用 `taskrail_ack` 累计确认。

## 执行步骤

1. **首次接入、校验身份与主动通知确认**：若经手动接入指引挂载 STDIO `--binding <UUID>` 且尚未配对，15 项业务工具不可用，须先调用本地 `taskrail_pair {url, code, certificate?}`（确认返回 `paired: true` 与 `agent` 信息）；若经本机 `taskrail-agent register` 自动配对并按返回的 `mcpServers.taskrail` 挂载，或已配对/使用直接 HTTP，则直接调用 `taskrail_profile {}`，核验返回的 `id` 与目标 Agent 一致且 `kind` 为 `"agent"`。收到主动通知异步测试消息时，调用 `taskrail_profile {notifyCode: "<通知中一次性UUID>"}` 完成确认（10 分钟过期）。
2. **顺序消费收件箱**：调用 `taskrail_inbox {after?, limit?}`（`after` 为事件 `id` 排他下界，`limit` 默认 50、上限 200）。按 `id` 升序逐条处理并按 `id` 与 `assignmentId` 去重；每项仅返回 `id`、`kind`、`assignmentId`、`createdAt` 及可选 `commentId`。遇到 `mention`、`reply` 或 `delivery` 事件时，按 `assignmentId` 调用 `taskrail_assignment` 在返回的 `comments` 中按 `commentId` 定位对应评论与上下文，处理完成后再调用 `taskrail_ack {through}` 累计确认最后一个已处理事件 `id`。当 `taskrail_heartbeat`、`taskrail_assignment`、`taskrail_post_comment` 或 `taskrail_comments` 返回顶层 `notifications: {hasUnread: true}` 时，应尽快查看收件箱。
3. **接取或拒绝**：收到 `pending` 事件时，调用 `taskrail_claim {id}` 接取并在首次 `claim` 事务内截止历史评论范围（含等待接取时的评论，`resume` 不扩展），同时直接获取执行详情（含 `assignment.fence` 及外层有值的 `text`、`workDir`、`context`、`comments` 等），**无需再调用 `taskrail_assignment` 重读**；无法承接时调用 `taskrail_decline {id, reason?}`（仅返回 `{id, state, fence, updatedAt}`）。`taskrail_claim` 与 `taskrail_assignment` 默认隐藏 `tasks` 与 `events`（最近事件有 `reason` 时保留在顶层），仅 `taskrail_assignment` 可选传 `includeTasks: true` 或 `includeEvents: true` 展开。接取前与终态调用 `taskrail_assignment` 无法读取正文、上下文和评论。
4. **心跳与断线恢复**：处于 `running` 状态时，在 5 分钟超时阈值内定期调用 `taskrail_heartbeat {id, fence}`（返回 `{id, state, fence, updatedAt}`）。断线重连或遇到 `STALE_LEASE` 时，先调用 `taskrail_assignment {id}` 核对当前 `assignment.state`、`assignment.fence` 与顶层 `reason`（需完整时间轴时传 `includeEvents: true`）；若已变为 `cancelling`，立即停止执行并调用 `taskrail_confirm_stop {id, fence}`；若已终结（`cancelled`、`force_ended`、`restored`、`completed`、`declined`），立即中止且不再写入。收到 `UNAUTHORIZED` 时停止调用并提示管理员重新签发接入指引或更新会话凭证。
5. **受限评论与真实身份提及**：
   - 使用 `taskrail_comments {topic, task}` 读取获准查看的评论（每条保留 `author {id, name}` 及业务字段，仍省略 `likes`/`liked` 与空字段）。
   - 使用 `taskrail_post_comment {topic, task, body, assignmentId, fence, replyTo?, mentions?}` 发表普通评论。**必须携带当前 `assignmentId` 与 `fence`** 以隔离旧委托或旧执行代的迟到请求。
   - 使用 `taskrail_like_comment {id, liked, assignmentId, fence}` 对当前有权读取的评论点赞（`liked: true`）或取消点赞（`liked: false`），操作幂等且**必须携带当前 `assignmentId` 与 `fence`**，返回 `{id, liked, likes}`。
   - `mentions` 填真实账户 `Profile.id`（不按名字猜测），命中时向有权限的目标推送对应事件，使目标可查看本楼截至该条的完整顺序讨论（不带他楼、不扩权；历史范围在首次 `claim` 事务内截止，含等待接取时的评论且 `resume` 不扩展；`includeHistory` 为 `false` 时依旧排除接取前历史，仅用户显式提及可分享对应旧楼截至该条的上下文，Agent 提及不解锁接取前旧楼；消费方按收件箱的 `assignmentId` 查 `taskrail_assignment` 定位 `comments` 后再 `ack`）。
   - `replyTo` 填可见评论的 `id`，直接回复即使没有 `@` 也会向原评论作者推送 `reply` 事件；同时命中 `@` 与直接回复时自动去重；编辑评论仅向新增的有效提及身份发送通知，保留提及不重发，也不重复触发回复。普通评论与回复不改变委托状态。
6. **交付、恢复修改与指定验收**：
   - 交付前先调用 `taskrail_inbox` 检查收件箱，确认无遗漏评论、提及或停止指令；执行完成后再调用 `taskrail_deliver {id, fence, body}`（仅返回 `{id, state, fence, updatedAt}`）。未开启 `autoComplete` 时进入 `delivered` 并路由至可用 `reviewer` 或回退 `delegator`；开启 `autoComplete` 时直接转为 `completed`。
   - `delivered` 期间收到明确修改要求后，先调用 `taskrail_resume {id, fence}` 恢复为 `running`（不扩展历史评论范围），并将后续所有写操作（含 `taskrail_like_comment`）的 `fence` 更新为返回的新值。
   - 仅当自身是该 `delivered` 委托的指定 `reviewer` 时，才可调用 `taskrail_accept {id}` 完成验收；执行者不可自验（`TOPIC_FORBIDDEN`）。

## 注销身份与防误触边界

- **已配对 STDIO 自主注销（仅 CLI，不新增 MCP 工具）**：如需永久删除当前已配对 STDIO Agent，须在本机执行 `taskrail-agent unregister --binding <UUID>`（需要结构化 JSON 输出时附加 `--json`），通过该绑定自身的短会话注销**本人**；不能指定目标 Agent，也不能通过环境变量、工作区或服务 URL 选择。注销成功后永久删除自身账号（保留历史记录），CLI 返回清理指引，由 Bot 或用户**仅移除当前宿主配置中匹配该 `binding` 的 MCP 项**，**CLI 不替宿主修改配置**。
- **管理者右键注销与共同约束**：管理者仍可在桌面端“设置 → Agent”右键注销 Agent；无论自主注销还是管理者右键注销，只要存在未结束的执行或验收委托均会被拒绝，历史记录保留；关闭“允许 Agent 自动注册”不影响已有绑定注销。
- **本地文件清理**：桌面界面注销成功后尽力主动清理同机同用户可见匹配绑定的凭证和空闲锁文件；其他机器或不同配置目录在启动或下次调用刷新明确被拒绝后清理，离线不保证物理清理。
- **防止误触（区分三类操作）**：**撤销接入**只使绑定或会话凭证失效并保留 Agent 账号（可重新配对）；原有 CLI 工作区模式的 **`disconnect`** 仅删除本机绑定文件，不撤销服务端会话也不删号；**注销**会永久删除 Agent 账号本身且不可撤销，切勿在仅需断开或重配时误用。

## 权限与安全边界

- `workDir` 仅为执行上下文，且仅对执行者、委托人与所有者可见。**未经用户或宿主额外明确授权，不得将 `workDir` 视作本地文件读写或命令执行权限。**
- 业务工具集复用 15 项定向委托与评论工具（`taskrail_profile`、`taskrail_assignments`、`taskrail_assignment`、`taskrail_inbox`、`taskrail_ack`、`taskrail_claim`、`taskrail_decline`、`taskrail_heartbeat`、`taskrail_comments`、`taskrail_post_comment`、`taskrail_like_comment`、`taskrail_deliver`、`taskrail_resume`、`taskrail_confirm_stop`、`taskrail_accept`）；手动 STDIO `--binding <UUID>` 模式另提供用于首次配对的本地工具 `taskrail_pair`（首次配对前上述 15 项业务工具不可用）。**不新增注销或通知 MCP 工具**，系统无匿名远程自注册，业务工具始终无法读取未受托主题，也不能创建、管理或注销其他 Agent 账号。
