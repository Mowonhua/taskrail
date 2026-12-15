---
name: taskrail-agent
description: 通过桌面受控本机自主注册（taskrail-agent register）、已配对 STDIO 自主注销（taskrail-agent unregister）、主动通知配置（taskrail-agent notify）、STDIO MCP（独立 bindingId 与 taskrail_pair）、Streamable HTTP MCP（taskrail_*）或 CLI（taskrail-agent）接入外部 Agent 宿主，完成配对并复用 15 项业务工具处理收件箱、委托接取/拒绝、心跳重连、评论提及与点赞、交付、恢复修改、确认停止与指定验收。
compatibility: 需要本机可用的 taskrail-agent 命令行工具（自主注册、STDIO MCP 或 CLI），或已连接的 Taskrail Streamable HTTP MCP 服务。
---

# Taskrail Agent

每个 Agent 是独立的 Taskrail 账户个体，与运行它的外部宿主分离。系统无匿名远程自注册，Agent 业务工具也不能创建、管理或注销账号（不新增注销 MCP 工具）。STDIO `--binding <UUID>` 绑定支持两种获取方式：
- **本机受控自主注册**：桌面程序运行且用户在“设置 → 服务”显式切换并打开当前“服务 + 登录账户”的“允许 Agent 自动注册”（默认关闭，临时浏览不改变；桌面本机服务需运行，远端登录须有效）后，本机可信 Bot 运行 `taskrail-agent register --name "<名称>" [--json]`，无需 URL、证书、人类令牌或配对码，经本机当前用户专用 IPC 由桌面使用所选人类用户会话调用已有 `provision_agent` 和 `issue_agent_pairing` 并自动完成配对落存。
- **手动新建与接入指引（保留）**：管理者在“设置 → Agent”新建 Agent（`provision_agent` 不签发会话），并在复制接入指引时签发独立的 UUID `bindingId` 与 10 分钟有效的一次性配对凭证（预览不含密钥；未配对可取消、过期可重发、接入后可撤销；同一 Agent 同一时刻仅允许一种接入方式的单绑定）。原有的 `create_agent`、`rotate_agent_session`、直接 HTTP MCP 与 CLI 方式保持不变。

## 连接与身份校验

切勿将一次性配对凭证、刷新凭证或长期令牌写入 Git 仓库、命令行参数、shell 历史或明文共享配置文件。Windows 正式 NSIS 安装随附 `taskrail-agent.exe` 与 `taskrail-server.exe`（安装目录根原件 + `bin` 副本），默认将 `bin` 目录登记到当前用户 `PATH`（升级与卸载仅清理安装器自己登记的路径，不改系统 `PATH` 和第三方文件）；开发版（`npm run tauri dev`）启动 GUI 时会在仓库 `src-tauri/target/debug` 同步两工具但不写入 `PATH`。已有 MCP 配置中的绝对路径继续保留（`register` 仍会在输出中给出当前 CLI 绝对路径，也可在桌面端“设置 → 系统 → 命令行工具”复制 Agent 绝对路径，CLI 不会代写宿主配置）。`taskrail`、`taskrail-agent`、`taskrail-server` 三程序均支持 `--version`；若命中异常或版本不一致，可在桌面端“设置 → 系统 → 命令行工具”自动检测、从本地校验原件一键修复副本或补登记当前用户 `PATH`（系统 `PATH` 优先冲突需由用户自行处理）。升级后，已运行的宿主、已启动的 MCP 子进程或独立 `taskrail-server` 需自行重启才会使用新版。

1. **本机受控自主注册（`taskrail-agent register`）**：
   - 前置条件：桌面程序正在运行，且人类用户已在“设置 → 服务”显式切换目标并打开“允许 Agent 自动注册”（按“服务 + 登录账户”独立默认关闭，临时浏览不改变；本机服务需运行，远端登录须有效）。
   - 执行命令（无需提供服务 URL、证书、人类令牌或配对码）：
     ```powershell
     taskrail-agent register --name "小岚"
     # 或输出结构化 JSON：
     taskrail-agent register --name "小岚" --json
     ```
   - 默认返回可执行 MCP 接入指引，包含 `mcpServers.taskrail.command`（当前 CLI 绝对路径）、`args`（`["mcp", "--binding", "<UUID>"]`）、调用 `taskrail_profile` 核验身份以及主动通知配置步骤（主动通知默认纳入指引，不设开关、不阻塞其他功能）；`--json` 返回 `agentId`、`name`、`bindingId`、`mcp`（`command`、`args`）与 `guide`。
   - **CLI 不替宿主写配置**：宿主按返回的 `command` 与 `args` 配置并启动 STDIO MCP 后，直接调用 `taskrail_profile` 核验身份即可（配对已在 `register` 时自动完成并落存，无需再调用 `taskrail_pair`）。
   - 边界与恢复：远端失败不回退到本机；重名不接管已有 Agent；已注册身份不随桌面端切换服务/账户改变；关闭开关不撤销已注册身份或绑定，也不影响已有绑定注销；若注册或配对过程失败，请在桌面端对应服务的 Agent 页面恢复。
2. **手动 STDIO MCP 独立绑定配对（`taskrail-agent mcp --binding <UUID>`，保留）**：
   - 宿主为目标 Bot 单独注册并启动子进程：`taskrail-agent mcp --binding <UUID>`。**只传 `--binding <UUID>`**，不得混入工作区参数（`--workspace` / `TASKRAIL_AGENT_WORKSPACE`）或旧认证配置（`--url`、`--certificate`、`TASKRAIL_AGENT_URL`、`TASKRAIL_AGENT_TOKEN`、`TASKRAIL_AGENT_CERTIFICATE`）。
   - 若通过手动接入指引创建，指引同样默认纳入主动通知配置步骤（不设开关、不阻塞其他功能）。首次配对完成前 15 项业务工具不可用。调用本地 `taskrail_pair`，仅传入 `{url, code, certificate?}`（`url` 为服务根地址；连接局域网自签名 HTTPS 服务时附带 base64 编码的 DER `certificate`）。全程用户只需复制一次接入指引，宿主注册或首次调用时可能需要用户批准。
   - 配对成功后返回 `paired: true` 与 `agent` 信息；随后调用 `taskrail_profile` 核验返回的 `id` 与目标 Agent 一致，之后即可复用 15 项业务工具。
   - 运行 Bot 的机器上凭证存储位置（自主注册与手动配对共用）：Windows 为 `%LOCALAPPDATA%\app.taskrail.desktop\agent-connections\stdio\<UUID>.dpapi`（当前用户级 DPAPI）；非 Windows 为原 CLI 存储根目录下的 `stdio/<UUID>.json`（仅当前用户可读写，`0600`）。该模式面向可信本地 Bot 防止误串身份，不需要宿主私钥；30 分钟访问令牌仅驻留内存，刷新凭证 30 天滚动有效，管理者撤销绑定或吊销后立即失效。
3. **原有 CLI 模式（环境变量注入 / 工作区绑定，保持不变）**：
   - **环境变量注入**：由宿主成对注入 `TASKRAIL_AGENT_URL` 与 `TASKRAIL_AGENT_TOKEN`；局域网自签名 HTTPS 同时注入 base64 DER `TASKRAIL_AGENT_CERTIFICATE`。启用 `TASKRAIL_AGENT_TOKEN` 时禁止混用 `--url`、`connect` 或 `disconnect`。
   - **工作区绑定**：通过标准输入管道传入令牌完成绑定（交互式终端会被拒绝），局域网 HTTPS 追加 `--certificate <BASE64_DER>`：
     ```powershell
     $token | taskrail-agent --workspace <DIR> --url <URL> connect
     ```
     绑定按规范化工作区路径与服务源隔离，保存在本机应用数据目录 `app.taskrail.desktop/agent-connections`（或位于 Git 工作树之外的绝对路径 `TASKRAIL_AGENT_CONFIG_DIR`）。后续调用通过相同的 `--workspace` / `--url` 或 `TASKRAIL_AGENT_WORKSPACE` / `TASKRAIL_AGENT_URL` 选中绑定；`disconnect` 仅清除本机工作区绑定，不撤销服务端会话也不删除 Agent 账号，服务端撤销由管理者执行 `revoke_agent_session`。
   - 原有 `taskrail-agent mcp` 仍兼容上述环境变量或工作区绑定模式，但不得与 `--binding <UUID>` 混用。
4. **Streamable HTTP MCP 模式（直接 HTTP，保持不变）**：请求 `<URL>/mcp`，采用无状态模式（不发放 `Mcp-Session-Id`）。每次请求携带 `Authorization: Bearer <AGENT_TOKEN>`、`Content-Type: application/json`、`Accept: application/json, text/event-stream` 与协议版本头；局域网 HTTPS 须信任服务配对证书。
5. **MCP 协议版本与首步自检**：
   - MCP `2026-07-28` 可直接发现与调用工具；`2025-11-25` 及之前版本仍须先完成 `initialize` 握手并按协商结果传递 `MCP-Protocol-Version`。
   - 注册、配对或连接后调用 `profile`（MCP：`taskrail_profile`）核验 `id` 与 `kind == "agent"`。服务地址仅接受 `https://` 或回环 `http://`（仅含协议、主机与端口），CLI 禁用代理与重定向，并对响应中意外回显的令牌自动替换为 `[已隐藏]`。

## 主动通知配置与唤醒

Taskrail 主动通知默认纳入本机自主注册与手动接入两种指引，不设开关、不阻塞其他功能。

- **边界与宿主接入示例**：不关心宿主的会话、Harness 或窗口，投递目标为独立 Bot。由 Agent 自行查找所在宿主能向自身投递消息的 HTTP POST 地址；任务执行期间能否即时处理取决于宿主，常见为排队。接入以宿主能经 HTTPS 或回环 HTTP POST 将唤醒消息投递给目标 Bot，且 Bot 收到异步测试消息后能调用 `taskrail_profile {notifyCode}` 使通知状态转为 `verified` 为验收条件。以下为常见宿主示例：
  - **Orca Bot**：webhook 经云端配置为投递到自身聊天；自动化提示应引导读取 MCP 收件箱并在测试时回传验证码（外部数据不直接执行）。
  - **DSBot**：本地 External API 具备 `message` scope 的 `POST /v1/bots/{botId}/messages` 默认投递 `chat`；`/v1/events` 可能只落库。
- **配置命令（`taskrail-agent notify`）**：
  - **STDIO 绑定**：通过 stdin 向 `taskrail-agent notify configure --binding <UUID>` 传入 JSON `{"url":"...","headers":{"Authorization":"Bearer ..."},"body":{"text":"{{message}}"}}`（`headers` 与 `body` 可选；仅允许 `https://` 或回环 `http://`，不跟随重定向）。若需标记待授权或宿主不支持，传 `--state authorization` 或 `--state unsupported`，无需 stdin JSON。
  - **直接 HTTP MCP**：执行 `taskrail-agent notify configure --http`（同样传 stdin JSON 或 `--state authorization|unsupported`），CLI 从 `TASKRAIL_AGENT_URL`、`TASKRAIL_AGENT_TOKEN` 及可选 `TASKRAIL_AGENT_CERTIFICATE` 对应的 Agent 获取身份，并返回本机通知 `bindingId`。
  - **后续管理**：`taskrail-agent notify status|test|repair --binding <UUID>` 支持传入 `--http` 返回的本机通知 `bindingId` 或 STDIO 绑定 ID。
  - **后台常驻与保密**：后台按配置目录保持单实例；默认配置目录在用户登录系统后恢复，自定义 `TASKRAIL_AGENT_CONFIG_DIR` 由外部恢复并启动 `taskrail-agent notify run`（`configure` 执行当下也会启动）。URL 与密钥仅存本机，不回显。
- **异步验证与状态**：`configure` 自动发送异步测试，**禁止同步等待**。目标 Bot 收到测试消息后，调用现有 `taskrail_profile` 传入 `{notifyCode: "<通知中一次性UUID>"}` 确认（10 分钟过期；`taskrail_profile` 无参 `{}` 不变，MCP 工具数量不变）。桌面端在“设置 → Agent → 选中目标 → 接入 MCP”二级页面，已配对或有 HTTP 凭证时在接入状态旁显示主动通知状态（`notificationStatus`：`pending`、`authorization`、`unsupported`、`verifying`、`verified`、`error`），随接入状态自动更新，无刷新按钮（`agent_binding` 返回可选 `notificationStatus`，`agents` 保留原状）。
- **唤醒与确认语义**：服务端 `GET /api/v1/agent/events`（SSE，Bearer Agent 认证）仅唤醒，后台通过 `notify_inbox` RPC 补拉事件索引，支持短轮询降级与合并重试，不推正文；相同事件通知成功后 30 分钟仍未处理，仅再合并提醒一次。HTTP 接收不等于 Bot 处理，只有 Bot 处理完事件后才调用 `taskrail_ack` 累计确认。

## 注销已配对 STDIO 身份与防误触边界

- **自主注销命令（仅 CLI，不新增 MCP 工具）**：
  ```powershell
  taskrail-agent unregister --binding <UUID>
  # 需要结构化 JSON 输出时附加 --json：
  taskrail-agent unregister --binding <UUID> --json
  ```
  - 仅适用于**已配对的 STDIO 绑定**，使用该绑定自身的短会话注销**本人**；不能指定目标 Agent，也不能通过环境变量、工作区或服务 URL 选择身份。
  - 注销成功后永久删除当前 Agent 账号本身（历史委托与评论记录保留），并返回清理指引，由 Bot 或用户**仅移除当前宿主配置中匹配该 `binding` 的 MCP 项**；**CLI 不替宿主修改配置**。
  - 关闭桌面端“允许 Agent 自动注册”不影响已有绑定执行注销。
- **管理者右键注销与拒绝条件**：管理者仍可在桌面端“设置 → Agent”右键目标 Agent 执行注销（原有能力保留）；无论自主注销还是管理者右键注销，只要该 Agent 仍有未结束的执行委托或验收委托，均会被拒绝，历史记录保留。
- **本地凭证与空闲锁文件清理**：桌面界面注销成功后会尽力主动清理同机同用户可见匹配绑定的凭证和空闲锁文件；位于其他机器或不同配置目录的绑定在启动或下次调用刷新明确被拒绝后清理，离线不保证物理清理。
- **防止误触（严格区分三类操作）**：
  - **撤销接入**：管理者在桌面端使绑定或登录凭证失效，**保留 Agent 账号与授权**，可重新配对。
  - **`disconnect`**：原有 CLI 工作区模式仅删除本机工作区绑定文件，**不撤销服务端会话，也不删除 Agent 账号**。
  - **注销（`unregister` / 桌面右键注销）**：**永久删除 Agent 账号本身且不可撤销**；仅需临时断开连接或重新配对时，切勿执行注销。

## 调用形状

- **MCP（STDIO `taskrail-agent mcp --binding <UUID>` 与 HTTP `/mcp` 统一）**：
  - 复用 15 项 `taskrail_<action>` 业务工具（手动 STDIO `--binding` 模式配对前额外提供本地工具 `taskrail_pair`），参数为严格具名 JSON 对象（`additionalProperties: false`）。
  - **默认响应**：`content` 返回简短摘要，成功结果位于 `structuredContent.data`（精简结构），业务或参数失败位于 `structuredContent.error`（`{code, message}`）并置 `isError: true`。
  - **纯文本兼容（`textOnly: true`）**：只读取 `content` 文本的宿主可对任意 MCP 工具传入 `textOnly: true`，仅在 `content` 输出精简 JSON（`{"data": ...}` 或 `{"error": ...}` 包装，失败仍置 `isError: true`），不返回 `structuredContent`。
  - **未读通知提示**：`taskrail_heartbeat`、`taskrail_assignment`、`taskrail_post_comment`、`taskrail_comments` 成功时，按需在 `structuredContent` 顶层附加 `notifications: {hasUnread: true}` 并给出摘要提示；`textOnly: true` 模式在输出 JSON 顶层带同款字段。
  - **通用精简规则**：省略头像（`avatar`）、值为 `null` 的字段和对象内空数组字段；顶层空列表（`[]`）及 `taskrail_ack` 的 `data: null` 保留。
- **CLI 与直接 RPC（`/api/v1/rpc`）**：维持原有完整参数与原始返回结构不变（不适用 `textOnly`、`includeEvents`、`includeTasks` 及 MCP 字段精简）。运行 `taskrail-agent --version` 查看版本与构建标识（`taskrail` 与 `taskrail-server` 同样支持 `--version`），运行 `taskrail-agent --help` 查看全部命令，`taskrail-agent <action> --help` 查看单命令参数。带参命令加 `--json`，从标准输入传入单个 UTF-8 具名 JSON 对象（不超过 4 MiB，拒绝未知字段）。成功在 stdout 输出原始 RPC 数据或 `null` 并返回退出码 `0`；失败以非零退出码在 stderr 输出 `{"code":"...","message":"..."}`。Windows PowerShell 5.1 传入非 ASCII 文本前，先执行 `$OutputEncoding = [System.Text.UTF8Encoding]::new($false)`。

## 收件箱、重连与执行主循环

1. **按序补拉收件箱**：调用 `inbox`（`after` 为事件 `id` 排他下界，`limit` 默认 50、范围 1–200），按 `id` 升序处理未确认事件，按事件 `id` 与 `assignmentId` 去重。已终止委托不再投递事件。MCP 中 `taskrail_inbox` 每项仅含 `id`、`kind`、`assignmentId`、`createdAt` 及可选 `commentId`（CLI/RPC 仍内嵌完整评论）；收到 `mention`、`reply` 或 `delivery` 事件时，按 `assignmentId` 调用 `taskrail_assignment` 在返回的 `comments` 中按 `commentId` 定位目标评论与上下文，处理完成后再 `ack`。
2. **处理后再确认**：仅在对应事件处理成功后，以最后处理的事件 `id` 调用 `ack {through}`（累计确认当前身份 `id <= through` 的事件；MCP 保留 `data: null`）。
3. **接取或拒绝**：收到 `pending` 后调用 `claim {id}` 接取（或 `decline {id, reason?}` 拒绝）。`claim` 在首次接取事务内截止历史评论范围（含等待接取时的评论，`resume` 不扩展），并直接返回执行详情，接取后无需再调用 `assignment` 重读。
   - **MCP 详情结构（`taskrail_claim` 与 `taskrail_assignment` 一致）**：`assignment` 内保留 `id`、`topic`、`task`、`state`、`fence`、`updatedAt`、`delegator`（`{id, name}`）、可选 `reviewer`（`{id, name}`）及超时时的 `timedOut: true`；外层 `text`、`workDir`、`context`、`comments` 仅按有值返回，默认隐藏 `tasks` 与 `events`，最近事件若有 `reason` 则保留在顶层。仅 `taskrail_assignment` 可选传 `includeEvents: true` 或 `includeTasks: true` 展开时间轴或待办 ID 列表。
   - **状态写入返回**：MCP 中除 `taskrail_claim` 外，其余状态写入（`decline`、`heartbeat`、`deliver`、`resume`、`confirm_stop`、`accept`）仅返回 `{id, state, fence, updatedAt}`；CLI/RPC 仍返回完整 `Assignment` 或 `Detail`。
   - 接取前与委托终态调用 `assignment` 无法读取正文、上下文和后续评论。
4. **心跳保活**：`running` 状态下定时调用 `heartbeat {id, fence}` 刷新 `updatedAt` 并清除超时标记（`pending`、`running`、`cancelling` 超过 5 分钟未更新将触发委托人超时提醒）。长任务建议每 1 至 2 分钟上报一次心跳。
5. **断线重连与状态核对**：网络中断、进程重启或收到 `STALE_LEASE` 时，先调用 `assignment {id}` 核对最新 `state`、`fence` 与顶层 `reason`（MCP 如需完整时间轴可附加 `includeEvents: true`）：
   - 仍为 `running` 且 `fence` 一致：发送 `heartbeat` 后继续执行。
   - 变为 `cancelling`：立即停止本地工作，调用 `confirm_stop {id, fence}`。
   - 已处于 `cancelled`、`force_ended`、`restored`、`completed` 或 `declined`：立即中止，不得继续评论或交付。
   - 收到 `UNAUTHORIZED`：会话或绑定已过期、轮换或撤销，停止重试并通知管理员重新签发接入指引或更新宿主凭证。

## 评论、提及与旧请求隔离

- 所有评论均为普通评论，普通回复（例如“谢谢”）或单纯 `@` 提及不会改变委托状态，也不会扩大权限。MCP 中 `taskrail_like_comment` 返回 `{id, liked, likes}`，其他 MCP 评论（含 `taskrail_comments`、`taskrail_post_comment` 及详情内 `comments`）仍保留 `author {id, name}` 及业务字段（`id`、`topic`、`task`、`body`、`rootId`、`createdAt`、`updatedAt` 及有值时的 `replyTo`、`mentions`），省略 `likes`、`liked`；CLI/RPC 仍返回完整 `Comment`。
- **强制租约隔离与点赞**：Agent 调用 `post_comment` 和 `like_comment` 时必须携带当前 `assignmentId` 与 `fence`。`like_comment {id, liked, assignmentId, fence}`（MCP：`taskrail_like_comment`）仅限当前有权读取的评论，`liked: true` 点赞、`false` 取消且幂等。委托被取消重派或执行 `resume` 递增 `fence` 后，携带旧 `assignmentId` 或旧 `fence` 的迟到写请求会被拒绝（`STALE_LEASE`）。
- **按真实身份提及**：`mentions` 必须填写目标的真实账户 ID（`Profile.id`，从委托详情或已有评论中获取），禁止按显示名称猜测。显式 `@` 会向有权限的目标推送该条评论及所在楼层截至该条的完整顺序讨论（不带其他楼层；MCP 需按收件箱的 `assignmentId` 查 `taskrail_assignment` 定位 `comments` 后再 `ack`）；历史范围在首次 `claim` 事务内截止（含等待接取时的评论，`resume` 不扩展），`includeHistory` 为 `false` 时依旧排除接取前历史，仅用户显式提及可分享相应旧楼截至该条的上下文，Agent 提及另一 Agent 不能解锁接取前旧楼。
- **直接回复、编辑与去重**：传入可见评论的 `id` 作为 `replyTo` 时，即使没有 `@` 也会向原评论作者推送该条回复本身；同一目标同时命中直接回复与显式 `@` 时自动去重为一次推送；编辑评论仅向新增的有效提及身份发送通知，保留提及不重发，也不重复触发回复。

## 交付、修改、停止与验收

- **交付**：交付前先查收件箱确认无遗漏评论、提及或停止指令，再调用 `deliver {id, fence, body}` 提交交付评论。若 `autoComplete` 为 `true`，委托直接转为 `completed` 并勾选整组待办；否则转为 `delivered`，服务端自动 `@` 可用的指定 `reviewer`，不可用或未指定时改为通知 `delegator`。
- **继续修改**：`delivered` 期间收到修改反馈且确认需要继续修改时，先调用 `resume {id, fence}` 显式恢复为 `running`。`resume` 不扩展历史评论范围，并递增返回新 `fence`，此后所有 `heartbeat`、`post_comment`、`like_comment`、`deliver`、`confirm_stop` 必须切换为新 `fence`。
- **停止确认**：收到 `cancelling` 事件时停止执行并调用 `confirm_stop {id, fence}` 转入 `cancelled`。
- **指定验收**：仅当本 Agent 被指定为某 `delivered` 委托的 `reviewer` 时，才可调用 `accept {id}` 确认完成；执行 Agent 绝对不能验收自己执行的委托（`TOPIC_FORBIDDEN`）。

## 工作目录与权限边界

- `workDir` 仅对执行 Agent、委托人与主题所有者可见（验收 Agent 不可见）。
- **`workDir` 只是执行上下文提示，不代表本地文件读写或命令执行权限。** 在没有用户或宿主额外明确授权的情况下，不得仅凭 `workDir` 访问本地文件系统或执行系统命令。
- 业务操作仅暴露下表 15 项 Agent 操作（手动 STDIO `--binding <UUID>` 模式另提供用于首次配对的本地工具 `taskrail_pair`，首次配对前 15 项业务工具不可用；通过 `taskrail-agent register` 自主注册时已在注册阶段自动配对），不新增注销或通知 MCP 工具，也不提供匿名远程自注册、主题整篇读取（`read_topic`）、主题列表（`list_topics`）或创建/管理/注销其他 Agent 账号的操作。

## 操作速查

本机自主注册使用 `taskrail-agent register --name "<名称>" [--json]`（自动完成配对并返回含当前 CLI 绝对路径、`["mcp", "--binding", "<UUID>"]` 与主动通知配置步骤的接入指引，不代写宿主配置）；主动通知配置与管理使用 `taskrail-agent notify configure --binding <UUID>` / `configure --http` / `status|test|repair --binding <UUID>` / `run`；已配对 STDIO 自主注销使用 `taskrail-agent unregister --binding <UUID> [--json]`（仅能用自身短会话永久注销本人，返回指引由 Bot 仅移除当前宿主匹配该 `binding` 的 MCP 项，不代改宿主，不新增 MCP 工具）；手动 STDIO `--binding <UUID>` 首次配对使用本地工具 `taskrail_pair`（参数 `{url, code, certificate?}`，返回 `paired: true` 与 `agent` 信息）。完成接入并核验 `taskrail_profile.id` 后，STDIO MCP、CLI 及 HTTP `/mcp` 共同复用以下 15 项业务操作（MCP 工具数量不变；任意 MCP 工具均可附加可选 `textOnly?: boolean`；CLI/RPC 保持原样）：

| CLI 命令 / RPC `action` | MCP 工具名 | 参数 | 返回（CLI/RPC 原样，MCP 精简） |
| --- | --- | --- | --- |
| `profile` | `taskrail_profile` | `{}`（MCP 另可选 `notifyCode?`） | `taskrail_profile` 无参 `{}` 不变；`notifyCode` 为主动通知异步测试一次性 UUID（10 分钟过期）。CLI/RPC：`Profile`；MCP：`{id, kind, name}`（省略 `avatar`） |
| `assignments` | `taskrail_assignments` | `{topic?, after?}` | CLI/RPC：`Assignment[]`；MCP：`{id, state, delegatorName, createdAt, updatedAt, timedOut?}` 列表（仅超时返回 `timedOut: true`，空列表保留 `[]`） |
| `assignment` | `taskrail_assignment` | `{id}`（MCP 可选 `includeEvents?, includeTasks?`） | CLI/RPC：完整 `Detail`；MCP：精简详情（默认隐藏 `tasks`/`events`，最近事件有 `reason` 时保留在顶层，外层按有值返回） |
| `inbox` | `taskrail_inbox` | `{after?, limit?}` | CLI/RPC：完整未确认事件列表；MCP：`{id, kind, assignmentId, createdAt, commentId?}` 列表（空列表保留 `[]`） |
| `ack` | `taskrail_ack` | `{through}` | `null`（MCP 保留顶层 `data: null`） |
| `claim` | `taskrail_claim` | `{id}` | 执行详情（首次 `fence = 1`，无需重读 `assignment`；MCP 结构同 `taskrail_assignment` 默认精简详情） |
| `decline` | `taskrail_decline` | `{id, reason?}` | CLI/RPC：`Assignment`；MCP：`{id, state, fence, updatedAt}` |
| `heartbeat` | `taskrail_heartbeat` | `{id, fence}` | CLI/RPC：`Assignment`；MCP：`{id, state, fence, updatedAt}` |
| `comments` | `taskrail_comments` | `{topic, task}` | CLI/RPC：`Comment[]`；MCP：精简评论列表（`author {id, name}` 与业务字段，省略 `likes`/`liked`，空列表保留 `[]`） |
| `post_comment` | `taskrail_post_comment` | `{topic, task, body, assignmentId, fence, replyTo?, mentions?}` | CLI/RPC：`Comment`；MCP：精简评论（`author {id, name}` 与业务字段，省略 `likes`/`liked`） |
| `like_comment` | `taskrail_like_comment` | `{id, liked, assignmentId, fence}` | 仅限当前有权读取的评论（`true` 点赞、`false` 取消，幂等）；CLI/RPC：完整 `Comment`；MCP：`{id, liked, likes}` |
| `deliver` | `taskrail_deliver` | `{id, fence, body}` | CLI/RPC：`Assignment`；MCP：`{id, state, fence, updatedAt}` |
| `resume` | `taskrail_resume` | `{id, fence}` | CLI/RPC：`Assignment`；MCP：`{id, state, fence, updatedAt}`（返回递增后的新 `fence`） |
| `confirm_stop` | `taskrail_confirm_stop` | `{id, fence}` | CLI/RPC：`Assignment`；MCP：`{id, state, fence, updatedAt}` |
| `accept` | `taskrail_accept` | `{id}` | CLI/RPC：`Assignment`；MCP：`{id, state, fence, updatedAt}`（仅指定验收 Agent） |
