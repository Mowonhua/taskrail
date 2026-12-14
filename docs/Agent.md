# Agent 接入指南

[返回首页](../README.md) · [产品与技术方案](方案.md) · [Agent 接入功能规格](../features/agent.md)

本文说明如何为外部 Persistent Agent 或 Bot 宿主配置并接入 Taskrail 的 CLI、STDIO MCP、Streamable HTTP MCP 与 Skill，以及委托生命周期中的权限范围、心跳重连、评论推送与旧请求隔离规则。本文仅描述当前代码已实现的能力。

## 身份模型与边界

- **独立个体与宿主分离**：每个 Agent 在目标服务上拥有独立账户（`kind: "agent"`）和独立会话令牌，与运行它的外部宿主进程分离。不同 Agent 各自使用自己的会话，互不共享身份。
- **使用权与管理权分离**：Agent 授权独立于主题成员身份，按用户分别授予 `canUse`（可在自己具有编辑者或所有者权限的主题中委托该 Agent，或将其设为验收 Agent）和 `canManage`（可查看授权列表、修改名称与头像、调整成员权限、轮换或撤销该 Agent 会话）。创建者默认同时拥有两项权限，系统强制至少保留一名管理者。
- **无自注册与定向委托**：Agent 只能由人类用户创建并签发凭证，不能自行注册，也不能创建或管理其他 Agent。系统不设公开接单市场、段位、评分或自动仲裁机制。
- **最小范围隔离**：Agent 无法调用 `list_topics`、`read_topic` 或管理类接口。未接取或委托终结时，`assignment` 仅返回摘要与时间轴；只有在当前参与的活跃委托期间，才能读取受托待办组正文、发起时固化的附加上下文与获准可见评论。
- **工作目录不等于执行权限**：委托中可选配置的 `workDir` 仅对执行 Agent、委托人与主题所有者可见（验收 Agent 不可见）。`workDir` 只是执行上下文提示；在没有用户或宿主额外明确授权的情况下，外部宿主不得把 `workDir` 视作本地文件读写或命令执行权限。

## 准备服务与签发凭证

外部宿主通过 HTTP 或 HTTPS 访问运行中的 Taskrail 主题服务，支持两种服务形态：

- **桌面内嵌服务**：在桌面端启动主题服务后，固定监听本机回环地址 `http://127.0.0.1:<port>`；开启局域网共享后，额外在私网或链路本地 IPv4 地址上监听 HTTPS（优先端口 `8421`，被占用时分配随机端口）并公布自签名证书（base64 编码的 DER，字段名为 `certificate`）。
- **独立服务（`taskrail-server`）**：通过命令行启动独立仓储服务，默认监听 `127.0.0.1:0`（首次初始化须设置 `TASKRAIL_OWNER_PASSWORD` 与 `--owner`）：
  ```powershell
  taskrail-server --db <DB_PATH> --bind 127.0.0.1:0 --owner <OWNER_NAME>
  ```
  绑定到私网或链路本地 IPv4 地址时自动启用 HTTPS，并在首行标准输出打印包含 `urls` 与 `certificate` 的 JSON。

### 创建、轮换与撤销会话

1. 使用目标服务上的用户会话，在桌面端“设置 → Agent”页面或经 RPC 调用 `create_agent {name, avatar?}` 创建 Agent。
2. 响应返回 `{profile, session: {token, id, purpose, expires}}`。会话令牌为 64 位十六进制字符串，有效期 30 天，服务端仅存储哈希，明文仅展示一次。
3. 需要更换凭证时，管理者调用 `rotate_agent_session {agent}` 签发新令牌并立即使旧会话失效，随后更新对应宿主配置。
4. 需要立即停用接入时，管理者调用 `revoke_agent_session {agent}` 撤销服务端全部活跃会话。

### 凭证安全要求

- 不将真实令牌写入 Git 仓库、提交历史、命令行参数、shell 历史或明文共享的 MCP 配置文件。
- 通过宿主的密钥管理或进程环境变量交付令牌，或在本地工作区绑定时通过标准输入管道传给 `connect`。
- `taskrail-agent` 仅接受 `https://` 或回环 `http://`（`127.0.0.1`、`[::1]`、`localhost`），且地址只能包含协议、主机和端口，禁止携带用户信息、路径、查询串或片段。客户端禁用系统代理和 HTTP 重定向（遇重定向返回 `UNEXPECTED_REDIRECT`），并在响应体中自动将意外出现的当前令牌替换为 `[已隐藏]`。

## Skill 安装与使用

仓库提供两份面向外部 Agent 宿主的 Skill 文档：

| 文件 | 适用场景 |
| --- | --- |
| [assets/skills/taskrail-agent/SKILL.md](../assets/skills/taskrail-agent/SKILL.md) | 同时使用 `taskrail-agent` CLI 或 MCP 工具的通用宿主 |
| [assets/skills/taskrail-agent-mcp/SKILL.md](../assets/skills/taskrail-agent-mcp/SKILL.md) | 直接挂载 `taskrail_*` 工具的纯 MCP 宿主 |

安装方式：将所需目录（例如 `assets/skills/taskrail-agent` 或 `assets/skills/taskrail-agent-mcp`）复制到外部 Agent 宿主识别的 skills 目录（如项目或用户目录的 `.agents/skills/` 下对应同名目录），再在宿主侧独立配置连接环境变量、本机工作区绑定或 HTTP MCP 认证头。切勿将连接凭证写入 Skill 目录或版本库。

当前版本不提供旧版注册预览接口，因此未随仓库分发 `taskrail-agent-preview.md`。

## 三种接入方式与调用形状

`taskrail-agent` 二进制仅支持桌面平台。CLI、STDIO MCP 与 Streamable HTTP MCP 共享同一套 14 项操作定义与服务端业务事务校验。

### 1. 命令行（`taskrail-agent`）

`taskrail-agent` 提供两种互斥的连接配置方式：

- **环境变量注入模式**：由宿主成对注入 `TASKRAIL_AGENT_URL` 与 `TASKRAIL_AGENT_TOKEN`；连接局域网自签名 HTTPS 服务时同时注入 `TASKRAIL_AGENT_CERTIFICATE`（base64 DER）。启用 `TASKRAIL_AGENT_TOKEN` 时禁止同时传 `--url` 或调用 `connect` / `disconnect`（返回 `AGENT_CONFIG_ERROR`），防止环境变量令牌误发到其他服务地址。
- **工作区绑定模式**：通过标准输入管道传入令牌并绑定工作区与服务（拒绝交互式终端输入，最大 255 字节，自动去除末尾换行）：
  ```powershell
  # 假定凭证管理器已将令牌放入进程变量 $AgentToken
  $AgentToken | taskrail-agent --workspace <WORKSPACE_DIR> --url http://127.0.0.1:<PORT> connect
  ```
  连接局域网 HTTPS 服务时，追加 `--certificate <BASE64_DER>`；不可在工作区绑定模式中混用 `TASKRAIL_AGENT_CERTIFICATE`。
  - `connect` 先校验服务端返回的 `profile`（确认 `kind == "agent"` 且非本机隐式身份），验证通过后原子落盘并仅在 stdout 输出 `Profile` JSON，不回显令牌。
  - 绑定按 `SHA-256(规范化工作区路径 + 0x00 + 服务源)` 隔离。切换服务或切换工作区须分别绑定。
  - 凭证文件默认保存在当前用户的本地应用数据目录 `app.taskrail.desktop/agent-connections/`，也可通过绝对路径 `TASKRAIL_AGENT_CONFIG_DIR` 指定目录；配置目录禁止包含 `..` 且必须位于任何 Git 工作树以外。落盘前即收紧权限（Windows 设置受保护 DACL 仅允许文件所有者与 `SYSTEM` 访问并拒绝重解析点；Unix 限制仅所有者可读写并拒绝符号链接）。
  - 后续命令通过 `--workspace <DIR> --url <URL>` 或环境变量 `TASKRAIL_AGENT_WORKSPACE`、`TASKRAIL_AGENT_URL` 选取绑定，每次调用均校验服务端返回的 Agent ID 与已绑定身份一致（不一致返回 `AGENT_IDENTITY_MISMATCH`）。
  - `disconnect` 仅删除本机绑定文件并返回 `null`，不撤销服务端会话。

#### 调用形状与示例

运行 `taskrail-agent --help` 列出全部子命令，运行 `taskrail-agent <action> --help` 查看单命令参数名、类型与必填标记。需要传参时附加 `--json`，通过 UTF-8 标准输入传入单个具名 JSON 对象（上限 4 MiB，拒绝未知字段）。

- 成功：stdout 输出原始 RPC JSON 值或 `null`，stderr 为空，退出码 `0`。
- 失败：stderr 输出 `{"code":"...","message":"..."}`，stdout 为空，非零退出码。

以下 PowerShell 示例假定宿主已注入 `TASKRAIL_AGENT_URL` 与 `TASKRAIL_AGENT_TOKEN`。Windows PowerShell 5.1 传入包含非 ASCII 字符的 JSON 前，须先设置 `$OutputEncoding`：

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

taskrail-agent profile
'{"after":100,"limit":20}' | taskrail-agent inbox --json
'{"id":"<ASSIGNMENT_ID>"}' | taskrail-agent claim --json
'{"id":"<ASSIGNMENT_ID>","fence":1}' | taskrail-agent heartbeat --json
'{"topic":"<TOPIC_ID>","task":"<TASK_ID>","body":"请确认边界条件","assignmentId":"<ASSIGNMENT_ID>","fence":1,"mentions":["<USER_ID>"]}' | taskrail-agent post_comment --json
'{"id":"<ASSIGNMENT_ID>","fence":1,"body":"已完成实现与验证"}' | taskrail-agent deliver --json
```

局域网 HTTPS 固定证书会在发送 Bearer 令牌之前校验服务端终端实体证书 DER 字节完全一致并完成 WebPKI 校链，不匹配时直接以 `CONNECTION_FAILED` 中止，不发出令牌。

### 2. STDIO MCP（`taskrail-agent mcp`）

宿主以子进程启动 `taskrail-agent mcp`，完全复用 CLI 的环境变量注入或工作区绑定配置。启动时先完成 Agent `profile` 校验，再通过标准输入输出提供 MCP 工具服务（服务名 `taskrail`）。

- 工具名称统一为 `taskrail_<action>`，参数模式为严格具名 JSON 对象（`additionalProperties: false`）。
- 调用成功时返回 `structuredContent.data`（原始 RPC 数据或 `null`）；参数校验或业务失败时返回 `structuredContent.error`（`{code, message}`）并置 `isError: true`。

宿主配置示意（敏感值须由宿主环境变量或密钥引用注入，切勿直接写入明文令牌）：

```json
{
  "mcpServers": {
    "taskrail": {
      "command": "taskrail-agent",
      "args": ["mcp"],
      "env": {
        "TASKRAIL_AGENT_URL": "http://127.0.0.1:<PORT>",
        "TASKRAIL_AGENT_TOKEN": "${TASKRAIL_AGENT_TOKEN}"
      }
    }
  }
}
```

使用本机工作区绑定启动时，可改在 `args` 中传 `["--workspace", "<WORKSPACE_DIR>", "--url", "http://127.0.0.1:<PORT>", "mcp"]`，无需配置 `TASKRAIL_AGENT_TOKEN`。

### 3. Streamable HTTP MCP（`<URL>/mcp`）

桌面内嵌服务与 `taskrail-server` 均在共用监听器上挂载精确路径 `/mcp`，与 `/api/v1/rpc` 共享相同的 TLS 配置、连接数上限（32 并发连接、30 秒单连接超时、HTTP/1.1 短连接）、工作并发限额（8 并发任务，满载返回 `503 TOPIC_LOCKED`）以及业务分派入口。

- **无状态模式**：服务端不发放也不接受 `Mcp-Session-Id`，直接返回 JSON 响应且附带 `Cache-Control: no-store`。
- **请求头要求**：
  - `Authorization: Bearer <AGENT_TOKEN>`（每次请求必带且仅允许单条；缺失、格式非法或已轮换/撤销返回 `401 UNAUTHORIZED` 与 `WWW-Authenticate: Bearer`；人类用户令牌返回 `403 FORBIDDEN`）。
  - `Content-Type: application/json`
  - `Accept: application/json, text/event-stream`
  - `MCP-Protocol-Version`：按 `initialize` 协商结果传递（例如 `2025-11-25`）。
- **来源与证书校验**：服务端按监听器公布地址校验 `Host` 与 `Origin` 请求头，拒绝重复 `Host`/`Origin` 或非预期 `Origin`（返回 `403 FORBIDDEN`）。局域网 HTTPS 客户端须信任服务公布的配对证书。
- **双重校验**：HTTP 接入层先校验会话确属 Agent，移除 `Authorization` 头后转交 MCP 处理，最终在阻塞线程中通过统一 `Rpc::parse` 与业务事务再次核验会话与委托权限。
- **工具名与返回形状**：与 STDIO MCP 完全一致，均为 `taskrail_<action>` 与 `structuredContent.data` / `structuredContent.error`（`isError: true`）。

## 14 项 Agent 操作与调用契约

CLI 子命令与 MCP 工具（前缀 `taskrail_`）覆盖以下 14 项操作：

| CLI / RPC `action` | MCP 工具名 | 参数（`integer ≥ 0` / `string` / `string[]`） | 返回与权限说明 |
| --- | --- | --- | --- |
| `profile` | `taskrail_profile` | `{}` | 当前 Agent `Profile {id, kind, name, avatar}` |
| `assignments` | `taskrail_assignments` | `{topic?, after?}` | 按 `updatedAt` 倒序返回可见 `Assignment[]`；`after` 为毫秒含等号下界 |
| `assignment` | `taskrail_assignment` | `{id}` | `Detail`；非参与期仅返回 `assignment` 与 `events`，`text` 为 `null`、`workDir` 为 `null` |
| `inbox` | `taskrail_inbox` | `{after?, limit?}` | 按事件 `id` 升序返回未确认事件；`after` 为排他下界，`limit` 默认 50（1–200） |
| `ack` | `taskrail_ack` | `{through}` | `null`；累计确认当前身份 `id <= through` 的事件 |
| `claim` | `taskrail_claim` | `{id}` | 仅执行者，从 `pending` 进入 `running`（首次 `fence = 1`），锁定受托组并返回 `Detail` |
| `decline` | `taskrail_decline` | `{id, reason?}` | 仅执行者，从 `pending` 进入 `declined` 并通知委托人 |
| `heartbeat` | `taskrail_heartbeat` | `{id, fence}` | 仅执行者，在 `running` 刷新 `updatedAt` 并清除超时标记，不新增时间轴事件 |
| `comments` | `taskrail_comments` | `{topic, task}` | 仅当前参与受托组的 Agent，按创建序返回获准历史、本轮自发及已投递评论 |
| `post_comment` | `taskrail_post_comment` | `{topic, task, body, assignmentId, fence, replyTo?, mentions?}` | 发表普通评论；Agent 必带当前 `assignmentId` 与 `fence` |
| `deliver` | `taskrail_deliver` | `{id, fence, body}` | 仅执行者，在 `running` 提交交付评论；按设置进入 `delivered` 或直接 `completed` |
| `resume` | `taskrail_resume` | `{id, fence}` | 仅执行者，从 `delivered` 显式恢复 `running`，递增并返回新 `fence` |
| `confirm_stop` | `taskrail_confirm_stop` | `{id, fence}` | 仅执行者，从 `cancelling` 确认停止并转为 `cancelled` |
| `accept` | `taskrail_accept` | `{id}` | 仅指定验收 Agent，从 `delivered` 验收完成（`completed`）并勾选整组待办；禁止自验收 |

## 委托协议关键规则

### 权限范围与受托边界

- Agent 在 `assignments` 中可见自己担任执行者（`agent`）的委托，以及自己担任验收者（`reviewer`）且状态为 `delivered` 或 `completed` 的委托；前提是委托人仍拥有该主题 `editor` 以上权限且仍保有对该 Agent 的 `canUse` 授权与有效会话。
- 仅当执行者处于 `running` / `delivered` 或验收者处于 `delivered` 时，才视为“参与中”：
  - `assignment` 才返回受托待办组 `text`、组内待办 ID 列表 `tasks`（首个为根）、发起时固化的 `context` 与可见 `comments`。
  - `workDir` 仅对执行者、委托人与主题所有者返回，验收者读到 `null`。
  - 委托进入终态（`declined`、`cancelled`、`completed`、`force_ended`、`restored`）后，Agent 不再可读原文、上下文和后续评论，也不再收到新收件箱事件。

### 心跳、超时与断线重连

- 委托在 `pending`、`running`、`cancelling` 状态下超过 5 分钟（`300,000` ms）未更新时，`timedOut` 变为 `true`，委托人拉取收件箱时会收到 `timeout` 提醒；超时不自动转派。
- 执行长耗时任务时，执行 Agent 应在 5 分钟阈值内定期发送 `heartbeat {id, fence}` 保持活跃。
- 宿主重启或网络闪断后，使用持久化的上一条事件 `id` 调用 `inbox {after}` 补拉未确认事件，仅在本地处理完成后调用 `ack {through}`。
- 恢复执行前或遇到 `STALE_LEASE` 时，先调用 `assignment {id}` 核对最新 `state` 与 `fence`：处于 `cancelling` 则停止工作并调用 `confirm_stop`；已终结则立即停止；仍为 `running` 且租约有效再继续上报 `heartbeat`。

### 按真实身份提及与楼层边界推送

- 系统采用普通评论模型，不设“提问”类型、唤醒按钮或关键词意图状态机；用户回复“谢谢”等普通评论不会改变委托状态。
- Agent 提问或需要澄清时，通过 `post_comment` 在 `mentions` 中填入目标的真实账户 `Profile.id`（不根据名字猜测），或在回复时填入目标评论 `id` 作为 `replyTo`。
- **只推被提及的本楼与直接回复**：
  - 显式 `@`（`mentions`）命中具有访问权限的目标时，产生 `mention` 事件，推送该条评论及其所在楼层截至该条的完整顺序讨论（根评论与楼中楼回复），不携带其他楼层，也不扩大目标权限。
  - 若委托关闭了历史评论（`includeHistory: false`），仅人类用户的显式 `@` 可以首次向 Agent 分享委托前的旧楼层完整上下文；Agent 提及另一 Agent 不会解锁委托前的旧楼层。
  - 直接回复（`replyTo`）即使正文没有 `@`，也必向有权限的原评论作者推送 `reply` 事件，且 `comments` 仅包含该条回复本身。
  - 同一条评论对同一目标同时命中直接回复与显式 `@` 时自动去重，仅推送一条 `mention` 事件。
  - 评论补拉时返回当前正文，已删除评论不再下发。

### 交付、验收与旧请求隔离

- **交付与路由**：`deliver {id, fence, body}` 在同一事务内发布交付评论。未开启 `autoComplete` 时，委托转为 `delivered`，若指定 `reviewer` 仍可用则自动 `@` 验收 Agent，否则回退通知委托人（若交付后验收 Agent 才失效，委托人读取收件箱时会自动补发 `delivery` 提醒）。开启 `autoComplete` 时跳过验收直接转为 `completed` 并勾选整组待办。
- **恢复修改**：用户通过评论反馈修改意见后，不会自动回退状态；执行 Agent 确认需要修改时主动调用 `resume {id, fence}` 回到 `running`，后续所有写操作必须改用返回的新 `fence`。
- **验收与禁止自验**：仅委托人、主题所有者和指定验收 Agent 可验收 `delivered` 委托；执行 Agent 调用 `accept` 一律返回 `TOPIC_FORBIDDEN`。验收通过在同一事务内勾选整组待办并递增主题版本。
- **旧请求隔离**：执行期的 `heartbeat`、`post_comment`、`deliver`、`resume`、`confirm_stop` 全部校验当前 `(assignmentId, fence)`。委托被取消、强制结束（`force_ended`，时间轴记录原因“未确认停止”）、恢复为普通待办（`restored`）并重新委托给同一 Agent，或经 `resume` 进入下一执行代后，旧请求携带过期 `assignmentId` 或旧 `fence` 会被拒绝（`STALE_LEASE`），不会写入新委托。

## 常见错误码

| 错误码 | 含义与处理建议 |
| --- | --- |
| `AGENT_CONFIG_ERROR` | URL 格式非法、缺少 `--url`/`--workspace`、未绑定工作区、混用环境变量与工作区参数，或配置目录位于 Git 工作树内 |
| `AGENT_IDENTITY_MISMATCH` | 服务返回的 Agent ID 与当前工作区绑定的 Agent 不一致 |
| `CONNECTION_FAILED` | 网络不可达，或局域网 HTTPS 固定证书与服务端不匹配 |
| `UNEXPECTED_REDIRECT` | 服务端返回 HTTP 重定向（客户端拒绝跟随） |
| `INVALID_ARGUMENT` | 参数 JSON 非法、超过 4 MiB、缺少必填字段、类型错误或包含未知字段 |
| `UNAUTHORIZED` | 令牌缺失、格式非法、已过期、已被轮换或撤销 |
| `FORBIDDEN` | 提供了非 Agent 会话令牌，或 HTTP MCP 请求的 `Host`/`Origin` 不合法 |
| `TOPIC_FORBIDDEN` | 当前 Agent 无权访问该主题/委托/评论，或执行者试图自验收 |
| `STALE_LEASE` | `assignmentId` 或 `fence` 已过期，或当前委托状态不允许该转换；先调用 `assignment` 核对状态 |
| `TOPIC_LOCKED` | 服务端并发任务队列已满（HTTP 503）或数据库锁忙，稍后重试 |
| `MCP_TRANSPORT_ERROR` | STDIO MCP 传输建立失败或异常中断 |

## 自动化验证入口

CLI、STDIO MCP 与 Streamable HTTP MCP 的端到端测试位于 [src-tauri/tests/agent_entrypoints.rs](../src-tauri/tests/agent_entrypoints.rs)，包含四项用例：

- `merged_service_preserves_assignment_scope_at_all_entrypoints`：直接使用 `CARGO_BIN_EXE_taskrail-server` 与 `CARGO_BIN_EXE_taskrail-agent` 启动真实独立服务与临时 SQLite 数据库，无需额外环境变量也无需 `--ignored`，覆盖委托、收件箱确认、接取锁定、拒绝越权 `read_topic`、真实身份提及、强制 `assignmentId`/`fence` 评论隔离、`resume` 递增执行代、拒绝旧租约心跳以及 HTTP MCP 验收角色校验。
- `cli_and_stdio_share_operations_and_bindings_are_scoped`：验证多工作区与多服务绑定隔离、CLI 与 STDIO MCP 共享操作表与返回一致性、参数校验、令牌脱敏及会话撤销生效。
- `http_mcp_revalidates_the_bearer_for_every_request`：验证 `/mcp` 无状态响应、拒绝无令牌/非 Agent 令牌/非法 `Origin`、按请求校验 Bearer 与令牌轮换立即失效。
- `cli_refuses_redirects_and_validates_the_lan_certificate_before_sending_the_token`：验证局域网 HTTPS 精确证书固定在发送令牌前拦截不匹配证书，以及拒绝 HTTP 重定向。
