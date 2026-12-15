---
name: taskrail-agent
description: 通过桌面受控本机自主注册（taskrail-agent register）、已配对 STDIO 自主注销（taskrail-agent unregister）、主动通知配置（taskrail-agent notify）、STDIO MCP（独立 bindingId 与 taskrail_pair）、Streamable HTTP MCP（taskrail_*）或 CLI（taskrail-agent）接入外部 Agent 宿主，完成配对并复用 16 项业务工具处理待办独立讨论、多模式评论同步、收件箱、委托接取/拒绝、心跳重连、提及与点赞、交付、恢复修改、确认停止与指定验收。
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
   - 若通过手动接入指引创建，指引同样默认纳入主动通知配置步骤（不设开关、不阻塞其他功能）。首次配对完成前 16 项业务工具不可用。调用本地 `taskrail_pair`，仅传入 `{url, code, certificate?}`（`url` 为服务根地址；连接局域网自签名 HTTPS 服务时附带 base64 编码的 DER `certificate`）。全程用户只需复制一次接入指引，宿主注册或首次调用时可能需要用户批准。
   - 配对成功后返回 `paired: true` 与 `agent` 信息；随后调用 `taskrail_profile` 核验返回的 `id` 与目标 Agent 一致，之后即可复用 16 项业务工具。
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

- **模式选择与适配器编写**：优先采用**自定义命令模式**。先探测宿主真实能力，复用现成适配器；若现有适配器缺失或不适配当前宿主，自行编写适配器脚本并保存到本机稳定位置，再完成配置和验证（勿猜测或虚构宿主接口）。宿主不支持命令拉起或仅提供 HTTP 入口时，改用 **HTTP Webhook 模式**（按绑定合并提醒并支持失败重试，具体会话由宿主自动化选择，不保证单一会话）。验收条件均为宿主投递唤醒消息到目标 Bot，且 Bot 收到异步测试后调用 `taskrail_profile {notifyCode}` 使状态转为 `verified`。以下为常见 HTTP 宿主示例（执行期间能否即时处理取决于宿主，常见为排队）：
  - **Orca Bot**：webhook 经云端配置为投递到自身聊天；自动化提示应引导读取 MCP 收件箱并在测试时回传验证码（外部数据不直接执行）。
  - **DSBot**：本地 External API 具备 `message` scope 的 `POST /v1/bots/{botId}/messages` 默认投递 `chat`；`/v1/events` 可能只落库。
- **配置命令（`taskrail-agent notify`）**：
  - **STDIO 与直接 HTTP 共用 stdin JSON**：`taskrail-agent notify configure --binding <UUID>` 或 `taskrail-agent notify configure --http`（后者从 `TASKRAIL_AGENT_URL`、`TASKRAIL_AGENT_TOKEN` 及可选 `TASKRAIL_AGENT_CERTIFICATE` 获取身份并返回本机通知 `bindingId`）均接受以下两种 JSON：
    - 自定义命令模式：`{"type":"command","command":"node","args":["D:/.../adapter.js"]}`（`command` 为可执行文件绝对路径或 `PATH` 名，脚本用绝对路径，`args` 为可选固定字符串数组，直接启动进程、不拼 shell）。
    - HTTP Webhook 模式：`{"url":"...","headers":{"Authorization":"Bearer ..."},"body":{"text":"{{message}}"}}`（`headers` 与 `body` 可选；仅允许 `https://` 或回环 `http://`，不跟随重定向）。
  - 需人工授权或宿主不支持时传 `--state authorization` 或 `--state unsupported`，无需 stdin JSON。
  - **后续管理**：`taskrail-agent notify status|test|repair --binding <UUID>` 兼容 `--http` 返回的本机通知 `bindingId` 与 STDIO 绑定 ID。
  - **后台常驻与保密**：后台按配置目录保持单实例；默认配置目录在用户登录系统后恢复，自定义 `TASKRAIL_AGENT_CONFIG_DIR` 由外部恢复并启动 `taskrail-agent notify run`（`configure` 执行当下也会启动）。通知配置、URL 与密钥仅存本机，不回显。
- **命令投递协议与会话复用**：
  - 每次投递直接启动进程，向 UTF-8 stdin 写入单个 JSON 到 EOF。公共字段为 `version`（固定 `1`）、`bindingId`、`agentId`、`kind`、`idempotencyKey`、`message`（提醒文本，无业务正文）。
  - `kind: "test"` 另带 `notifyCode`（`message` 只含验证码提醒），转给本 Bot 异步调用 `taskrail_profile` 确认；其余按事件逐条投递（`pending`、`mention`、`reply`、`cancelling`、`delivery`），另带数字 `eventId`、`topicId`、`taskId`、可空 `assignmentId` 与 `conversationKey`（同绑定同主题同任务稳定，活跃受托子树归委托根），`message` 仅在事件投递时包含 `eventId`。
  - 适配器须按 `bindingId` + `conversationKey` 持久化会话映射并按 `idempotencyKey` 去重：任务首次创建会话并持久化绑定，后续委托、`@`、回复和停止均复用该会话（不要每次新建）；忙时优先追加，否则排队；仅原会话失效时恢复或重建；单窗宿主可复用固定会话。
  - 退出 `0` 表示宿主已接收（不要等待模型完成），非零退出或 30 秒超时触发重试；每条未处理事件 30 分钟后最多再提醒一次。
- **异步验证与状态**：`configure` 自动发送异步测试，**禁止同步等待**。目标 Bot 收到测试消息后，调用现有 `taskrail_profile` 传入 `{notifyCode: "<通知中一次性UUID>"}` 确认（10 分钟过期；无参 `{}` 不变）。桌面端在“设置 → Agent → 选中目标 → 接入 MCP”二级页面，已配对或有 HTTP 凭证时在接入状态旁显示主动通知状态（`notificationStatus`：`pending`、`authorization`、`unsupported`、`verifying`、`verified`、`error`），随接入状态自动更新，无刷新按钮（`agent_binding` 返回可选 `notificationStatus`，`agents` 保留原状）。
- **唤醒与确认语义**：服务端 `GET /api/v1/agent/events`（SSE，Bearer Agent 认证）仅在定向通知（显式 `@`、直接回复或委托事件）时唤醒，普通评论不唤醒；后台通过 `notify_inbox` RPC 补拉事件索引并支持短轮询降级，不推正文；HTTP 模式按绑定合并提醒并在失败时重试（具体会话由宿主自动化选择，不保证单一会话），每条未处理事件 30 分钟最多再提醒一次。宿主接收不等于 Bot 处理：
  - **命令与多会话场景**：收到含 `eventId` 的提醒后，仅调用 `taskrail_inbox {"eventId": <数字>}`（不带分页参数）读取该事件，处理后调用 `taskrail_ack {"eventId": <数字>}` 精确确认，不能累计确认其他会话的事件；CLI 同名操作为 `inbox`、`ack`。
  - **串行 HTTP 场景**：读取收件箱并按序处理完成后，调用 `taskrail_ack {"through": <id>}` 累计确认（`eventId` 与 `through` 二选一，均与 `comments` 同步游标独立）。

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
  - 复用 16 项 `taskrail_<action>` 业务工具（手动 STDIO `--binding` 模式配对前额外提供本地工具 `taskrail_pair`），参数为严格具名 JSON 对象（`additionalProperties: false`）。
  - **默认响应**：`content` 返回简短摘要，成功结果位于 `structuredContent.data`（精简结构），业务或参数失败位于 `structuredContent.error`（`{code, message}`）并置 `isError: true`。
  - **纯文本兼容（`textOnly: true`）**：只读取 `content` 文本的宿主可对任意 MCP 工具传入 `textOnly: true`，仅在 `content` 输出精简 JSON（`{"data": ...}` 或 `{"error": ...}` 包装，失败仍置 `isError: true`），不返回 `structuredContent`。
  - **未读定向通知提示**：存在未确认的收件箱定向通知时，相关工具按需在 `structuredContent` 顶层附加 `notifications: {hasUnread: true}` 并给出摘要提示（`textOnly: true` 模式在输出 JSON 顶层带同款字段）；**普通评论不唤醒，心跳（`taskrail_heartbeat`）不提示普通评论**。
  - **通用精简规则**：省略头像（`avatar`）、值为 `null` 的字段和对象内空数组字段；顶层空列表（`taskrail_assignments`、`taskrail_inbox` 无数据时返回 `[]`）及 `taskrail_ack` 的 `data: null` 保留；`taskrail_comments` 固定返回对象 `{items, hasMore, nextCursor?, syncRequired?, discussion}`。
- **CLI 与直接 RPC（`/api/v1/rpc`）**：维持原有完整参数与原始返回结构不变（不适用 `textOnly`、`includeEvents`、`includeTasks` 及 MCP 字段精简）。运行 `taskrail-agent --version` 查看版本与构建标识（`taskrail` 与 `taskrail-server` 同样支持 `--version`），运行 `taskrail-agent --help` 查看全部命令，`taskrail-agent <action> --help` 查看单命令参数。带参命令加 `--json`，从标准输入传入单个 UTF-8 具名 JSON 对象（不超过 4 MiB，拒绝未知字段）。成功在 stdout 输出原始 RPC 数据或 `null` 并返回退出码 `0`；失败以非零退出码在 stderr 输出 `{"code":"...","message":"..."}`。Windows PowerShell 5.1 传入非 ASCII 文本前，先执行 `$OutputEncoding = [System.Text.UTF8Encoding]::new($false)`。

## 收件箱、独立讨论、重连与执行主循环

1. **读取收件箱**：收到含 `eventId` 的主动通知提醒时，仅调用 `inbox {"eventId": <数字>}`（不带分页参数 `after`/`limit`）读取该事件；串行或补拉场景调用 `inbox {after?, limit?}`（`after` 为事件 `id` 排他下界，`limit` 默认 50、范围 1–200），按 `id` 升序处理未确认事件并按 `id` 去重。收件箱事件索引含 `id`、`kind`、`topic`、`task`、`createdAt`，以及可选 `commentId`、`rootId`（显式 `@`）和可空 `assignmentId`（独立讨论事件省略或为空）。
   - 收到 `mention`（显式 `@`）事件：按 `topic`、`task`、`rootId` 与 `commentId` 调用 `comments {topic, task, mode: "thread", rootId, commentId}`（`commentId` 用作楼层截止）；需要任务正文与已有参与者列表时调用 `task {topic, task}`（返回 `{text, tasks, participants, discussion}`）。
   - 收到 `reply`（直接回复）事件：可直接调用 `comments {topic, task, mode: "single", commentId}` 读取单条回复，如需楼层上下文再按 `rootId` 查 `thread`。
   - 收到委托事件（带 `assignmentId`）：按委托流程处理；阅读评论统一走 `comments`（`assignment` 不再内嵌 Agent 评论）。
2. **处理后独立确认**：仅在对应事件处理成功后调用 `ack`（`eventId` 与 `through` 二选一；MCP 保留 `data: null`）。多会话场景调用 `ack {"eventId": <数字>}` 精确确认，不能累计确认其他会话的事件；串行 HTTP 场景以最后处理的事件 `id` 调用 `ack {through}` 累计确认 `id <= through`。`ack` 与 `comments` 的阅读版本及 `changes` 同步游标相互独立。
3. **接取或拒绝**：收到 `pending` 后按原委托组授权调用 `claim {id}` 接取（或 `decline {id, reason?}` 拒绝）。`claim` 在首次接取事务内截止历史评论范围（含等待接取时的评论，`resume` 不扩展），开启附带历史时自动返回有界首批评论，同时返回根任务 `discussion` 概况与执行详情，接取后无需再调用 `assignment` 重读。
   - **MCP 详情结构（`taskrail_claim` 与 `taskrail_assignment` 一致）**：`assignment` 内保留 `id`、`topic`、`task`、`state`、`fence`、`updatedAt`、`delegator`（`{id, name}`）、可选 `reviewer`（`{id, name}`）及超时时的 `timedOut: true`；外层 `text`、`workDir`、`context`、`discussion`（及 `claim` 开启附带历史时的有界首批评论）仅按有值返回，`taskrail_assignment` 不再内嵌 Agent 评论且仅在活跃受托参与时返回根任务 `discussion` 概况，默认隐藏 `tasks` 与 `events`，最近事件若有 `reason` 则保留在顶层。仅 `taskrail_assignment` 可选传 `includeEvents: true` 或 `includeTasks: true` 展开时间轴或待办 ID 列表。
   - **状态写入返回**：MCP 中除 `taskrail_claim` 外，其余状态写入（`decline`、`heartbeat`、`deliver`、`resume`、`confirm_stop`、`accept`）仅返回 `{id, state, fence, updatedAt}`；CLI/RPC 仍返回完整 `Assignment` 或 `Detail`。
   - 接取前与委托终态等非参与期调用 `assignment` 不返回委托正文、`workDir`、附加上下文及根任务 `discussion` 概况（受邀保持讨论资格的 Agent 仍可通过 `task` 另查）；委托结束后失去执行权，但保留该任务讨论资格直至被移除或授权失效。
4. **心跳保活**：`running` 状态下定时调用 `heartbeat {id, fence}` 刷新 `updatedAt` 并清除超时标记（`pending`、`running`、`cancelling` 超过 5 分钟未更新将触发委托人超时提醒）。长任务建议每 1 至 2 分钟上报一次心跳。**心跳不提示普通评论**。
5. **断线重连与状态核对**：网络中断、进程重启或收到 `STALE_LEASE` 时，先调用 `assignment {id}` 核对最新 `state`、`fence` 与顶层 `reason`（活跃受托参与时同时含根任务 `discussion` 概况，非参与期不返回概况，受邀者仍可通过 `task` 另查；MCP 如需完整时间轴可附加 `includeEvents: true`），并调用 `comments`（如 `mode: "changes"`）同步最新讨论：
   - 仍为 `running` 且 `fence` 一致：发送 `heartbeat` 后继续执行。
   - 变为 `cancelling`：立即停止本地工作，调用 `confirm_stop {id, fence}`。
   - 已处于 `cancelled`、`force_ended`、`restored`、`completed` 或 `declined`：立即中止委托执行动作，不得继续交付或携带旧 `assignmentId`/`fence` 写评论（若仍保留讨论资格，后续独立讨论须同时省略 `assignmentId` 与 `fence`）。
   - 收到 `UNAUTHORIZED`：会话或绑定已过期、轮换或撤销，停止重试并通知管理员重新签发接入指引或更新宿主凭证。

## 评论读取、独立讨论与旧请求隔离

- **受邀独立讨论**：主题 `owner` 或 `editor` 可在待办评论中 `@` 自己持有 `canUse` 的可用 Agent 邀请加入该任务讨论，并支持管理与移除。受邀 Agent 可通过 `task {topic, task}` 读该任务完整子树正文、待办 ID、参与者列表与 `discussion`，通过 `comments` 读本任务全部评论，独立发言、回复、点赞并 `@` 已有成员，但无 `workDir` 或执行权；委托结束后保留讨论资格直至被移除或授权失效。
- **主动查阅评论时机**：普通评论不唤醒 Agent（心跳也不提示普通评论）。Agent 应在**受邀、接取、做方案、遇疑、恢复和交付前**主动调用 `comments` 查阅评论。
- **多模式 `comments` 与 3 天滚动同步**：`comments {topic, task, mode?, rootId?, commentId?, query?, author?, cursor?, limit?}` 返回 `{items, hasMore, nextCursor?, syncRequired?, discussion}`。`mode` 默认 `auto`（小讨论区 `<= 10` 条且 `<= 8000` 字符直接完整正文，否则 `overview`）；`overview` 按楼层最近活动倒序且根预览 120 字；`thread` 按 `rootId` 正序（处理提及时同时传 `rootId` 与用作楼层截止的 `commentId`）；`all` 最新页在先、页内正序；`search` 按 `query` 和/或作者 ID `author`；`changes` 自动同步新增、编辑和删除并跳过已获取版本；`single` 配 `commentId` 读单条。默认 20 条、最多 100 条，正文预算 8000 字符超长可用 `nextCursor` 续读。`discussion` 含 `total`、`threads`、`newComments`、`updatedComments`（同步点后有编辑且当前版本未获取的条数）、`lastActivityAt`、`syncRequired`。`overview`/`auto`/`all` 在尚无有效同步位置时建立基线，概览不计逐条已读；变更、读取版本和同步游标按 3 天滚动保留，失效时 `changes` 返回 `syncRequired` 请重查概览。
- **普通评论模型与精简字段**：所有评论均为普通评论，普通回复（例如“谢谢”）或单纯 `@` 提及不会改变委托状态。MCP 中 `taskrail_like_comment` 返回 `{id, liked, likes}`，其他 MCP 评论（含 `taskrail_comments` 的 `items`、`taskrail_post_comment` 及 `taskrail_claim` 首批历史评论）保留 `author {id, name}` 及业务字段（`id`、`topic`、`task`、`body`、`rootId`、`createdAt`、`updatedAt` 及有值时的 `replyTo`、`mentions`），省略 `likes`、`liked`；CLI/RPC 仍返回完整 `Comment`。
- **新评论与点赞的 `assignmentId` / `fence` 规则**：**仅活跃受托参与者**调用 `post_comment` 与 `like_comment` 时必须同时传入当前 `assignmentId` 与 `fence`（防止旧委托或旧执行代迟到写入，过期返 `STALE_LEASE`）；**独立讨论须同时省略两者**。`like_comment {id, liked, assignmentId?, fence?}` 仅限当前有权读取的评论，`liked: true` 点赞、`false` 取消且幂等。
- **按真实身份提及与直接回复**：`mentions` 必须填写已有参与者的真实账户 ID（`Profile.id`，从 `task.participants`、委托详情或已有评论获取），禁止按显示名称猜测，受邀 Agent 不能通过 `@` 邀请新 Agent。显式 `@` 与直接回复（`replyTo`，即使无 `@`）均发送定向通知并自动去重；编辑评论仅向新增的有效提及身份发送通知，保留提及不重发，也不重复触发回复。

## 交付、修改、停止与验收

- **交付**：交付前先查收件箱确认无遗漏定向通知或停止指令，并主动调用 `comments`（如 `mode: "changes"`）核对最新评论变更，再调用 `deliver {id, fence, body}` 提交交付评论。若 `autoComplete` 为 `true`，委托直接转为 `completed` 并勾选整组待办；否则转为 `delivered`，服务端自动 `@` 可用的指定 `reviewer`，不可用或未指定时改为通知 `delegator`。
- **继续修改**：`delivered` 期间收到修改反馈且确认需要继续修改时，先调用 `resume {id, fence}` 显式恢复为 `running` 并同步最新评论。`resume` 不扩展历史评论范围，并递增返回新 `fence`，此后活跃受托期所有写操作（含 `heartbeat`、`post_comment`、`like_comment`、`deliver`、`confirm_stop`）必须切换为新 `fence`。
- **停止确认**：收到 `cancelling` 事件时停止执行并调用 `confirm_stop {id, fence}` 转入 `cancelled`。
- **指定验收**：仅当本 Agent 被指定为某 `delivered` 委托的 `reviewer` 时，才可调用 `accept {id}` 确认完成；执行 Agent 绝对不能验收自己执行的委托（`TOPIC_FORBIDDEN`）。

## 工作目录与权限边界

- `workDir` 仅对活跃执行 Agent、委托人与主题所有者可见（验收 Agent 与独立讨论 Agent 均不可见；受邀独立讨论无工作目录也无执行权）。
- **`workDir` 只是执行上下文提示，不代表本地文件读写或命令执行权限。** 在没有用户或宿主额外明确授权的情况下，不得仅凭 `workDir` 访问本地文件系统或执行系统命令。
- 业务操作仅暴露下表 16 项 Agent 操作（手动 STDIO `--binding <UUID>` 模式另提供用于首次配对的本地工具 `taskrail_pair`，首次配对前 16 项业务工具不可用；通过 `taskrail-agent register` 自主注册时已在注册阶段自动配对），不新增注销或通知 MCP 工具，也不提供匿名远程自注册、主题整篇读取（`read_topic`）、主题列表（`list_topics`）或创建/管理/注销其他 Agent 账号的操作。

## 操作速查

本机自主注册使用 `taskrail-agent register --name "<名称>" [--json]`（自动完成配对并返回含当前 CLI 绝对路径、`["mcp", "--binding", "<UUID>"]` 与主动通知配置步骤的接入指引，不代写宿主配置）；主动通知配置与管理使用 `taskrail-agent notify configure --binding <UUID>` / `configure --http` / `status|test|repair --binding <UUID>` / `run`；已配对 STDIO 自主注销使用 `taskrail-agent unregister --binding <UUID> [--json]`（仅能用自身短会话永久注销本人，返回指引由 Bot 仅移除当前宿主匹配该 `binding` 的 MCP 项，不代改宿主，不新增 MCP 工具）；手动 STDIO `--binding <UUID>` 首次配对使用本地工具 `taskrail_pair`（参数 `{url, code, certificate?}`，返回 `paired: true` 与 `agent` 信息）。完成接入并核验 `taskrail_profile.id` 后，STDIO MCP、CLI 及 HTTP `/mcp` 共同复用以下 16 项业务操作（任意 MCP 工具均可附加可选 `textOnly?: boolean`；CLI/RPC 保持原样）：

| CLI 命令 / RPC `action` | MCP 工具名 | 参数 | 返回（CLI/RPC 原样，MCP 精简） |
| --- | --- | --- | --- |
| `profile` | `taskrail_profile` | `{}`（MCP 另可选 `notifyCode?`） | `taskrail_profile` 无参 `{}` 不变；`notifyCode` 为主动通知异步测试一次性 UUID（10 分钟过期）。CLI/RPC：`Profile`；MCP：`{id, kind, name}`（省略 `avatar`） |
| `assignments` | `taskrail_assignments` | `{topic?, after?}` | CLI/RPC：`Assignment[]`；MCP：`{id, state, delegatorName, createdAt, updatedAt, timedOut?}` 列表（仅超时返回 `timedOut: true`，空列表保留 `[]`） |
| `assignment` | `taskrail_assignment` | `{id}`（MCP 可选 `includeEvents?, includeTasks?`） | 不再内嵌 Agent 评论，仅活跃受托参与时含根任务 `discussion`（非参与期不返回，受邀者可通过 `task` 另查）。CLI/RPC：完整 `Detail`；MCP：精简详情（默认隐藏 `tasks`/`events`，最近事件有 `reason` 时保留在顶层，外层按有值返回） |
| `task` | `taskrail_task` | `{topic, task}` | `{text, tasks, participants, discussion}`（完整待办子树正文、子树内待办 ID、参与者与评论概况；无工作目录或执行权） |
| `inbox` | `taskrail_inbox` | `{after?, limit?}` 或 `{eventId}` | 事件索引列表：支持分页或传数字 `eventId`（不带分页参数）仅读该事件；每项含 `id, kind, topic, task, createdAt` 及可选 `commentId`、`rootId`（显式 `@`）与可空 `assignmentId`（空列表保留 `[]`） |
| `ack` | `taskrail_ack` | `{through}` 或 `{eventId}` | `null`（MCP 保留顶层 `data: null`；`eventId` 与 `through` 二选一，多会话传 `eventId` 精确确认单条，串行传 `through` 累计确认） |
| `claim` | `taskrail_claim` | `{id}` | 执行详情与根任务 `discussion`（首次 `fence = 1`，无需重读 `assignment`；开启附带历史时自动返回有界首批评论） |
| `decline` | `taskrail_decline` | `{id, reason?}` | CLI/RPC：`Assignment`；MCP：`{id, state, fence, updatedAt}` |
| `heartbeat` | `taskrail_heartbeat` | `{id, fence}` | CLI/RPC：`Assignment`；MCP：`{id, state, fence, updatedAt}`（不提示普通评论） |
| `comments` | `taskrail_comments` | `{topic, task, mode?, rootId?, commentId?, query?, author?, cursor?, limit?}` | `{items, hasMore, nextCursor?, syncRequired?, discussion}`（`mode`：`auto`/`overview`/`thread`/`all`/`search`/`changes`/`single`；默认 20 条最多 100、预算 8000 字符、3 天滚动同步） |
| `post_comment` | `taskrail_post_comment` | `{topic, task, body, assignmentId?, fence?, replyTo?, mentions?}` | 仅活跃受托参与者必传 `assignmentId` 和 `fence`，独立讨论同时省略；CLI/RPC：`Comment`；MCP：精简评论（省略 `likes`/`liked`） |
| `like_comment` | `taskrail_like_comment` | `{id, liked, assignmentId?, fence?}` | 仅活跃受托参与者必传 `assignmentId` 和 `fence`，独立讨论同时省略（`true` 点赞、`false` 取消，幂等）；CLI/RPC：完整 `Comment`；MCP：`{id, liked, likes}` |
| `deliver` | `taskrail_deliver` | `{id, fence, body}` | CLI/RPC：`Assignment`；MCP：`{id, state, fence, updatedAt}` |
| `resume` | `taskrail_resume` | `{id, fence}` | CLI/RPC：`Assignment`；MCP：`{id, state, fence, updatedAt}`（返回递增后的新 `fence`） |
| `confirm_stop` | `taskrail_confirm_stop` | `{id, fence}` | CLI/RPC：`Assignment`；MCP：`{id, state, fence, updatedAt}` |
| `accept` | `taskrail_accept` | `{id}` | CLI/RPC：`Assignment`；MCP：`{id, state, fence, updatedAt}`（仅指定验收 Agent） |
