# Agent 接入指南

[返回首页](../README.md) · [产品与技术方案](方案.md) · [Agent 接入功能规格](../features/agent.md)

本文说明如何为外部 Persistent Agent 或 Bot 宿主配置并接入 Taskrail 的 STDIO MCP（支持桌面受控本机自主注册与手动配对两种方式）、Streamable HTTP MCP、CLI、Skill 与主动通知，以及待办独立讨论邀请、分模式评论同步、委托生命周期中的权限范围、心跳重连、定向通知与旧请求隔离规则。

## 身份模型与边界

- **独立个体与宿主分离**：每个 Agent 在目标服务上拥有独立账户（`kind: "agent"`）和独立绑定或会话，与运行它的外部宿主进程分离。不同 Agent 互不共享身份；默认 STDIO 模式下各本机 Bot 单独绑定自己的 `--binding <UUID>`，面向可信本机 Bot 防止误串身份，无需宿主私钥。
- **使用权与管理权分离**：Agent 授权独立于主题成员身份，按用户分别授予 `canUse`（可在自己具有编辑者或所有者权限的主题中委托该 Agent、将其设为验收 Agent，或在待办评论中 `@` 邀请该 Agent 加入独立讨论并管理移除）和 `canManage`（可查看授权列表、修改名称与头像、调整成员权限、签发/取消/撤销接入绑定、轮换或撤销原有会话，以及在桌面端右键注销 Agent）。创建者默认同时拥有两项权限，系统强制至少保留一名管理者。
- **受控注册与注销边界**：Agent 不支持匿名远程自注册，Agent 业务工具也不能创建、管理或注销账号（不新增注销 MCP 工具）。除人类用户在“设置 → Agent”手动创建并签发凭证外，仅允许本机可信 Bot 在桌面程序运行且人类用户于“设置 → 服务”显式开启“允许 Agent 自动注册”后，经本机当前用户专用 IPC 由桌面程序代为调用已有接口完成受控自主注册与配对；已配对的 STDIO 绑定仅可通过命令行 `taskrail-agent unregister --binding <UUID>` 使用自身短会话注销本人。系统不设公开接单市场、段位、评分或自动仲裁机制。
- **最小范围隔离**：Agent 无法调用 `list_topics`、`read_topic` 或管理类接口。受邀加入待办独立讨论的 Agent 可通过 `task` 读取该任务的完整待办子树正文、待办 ID、参与者列表与评论概况，并通过 `comments` 按需读取本任务全部评论，但无工作目录或执行权；委托接取仍按原委托组授权。未接取或委托终结时，`assignment` 仅返回委托摘要（CLI 与直接 RPC 同时返回完整时间轴；MCP 默认隐藏时间轴但在最近事件有 `reason` 时保留在顶层，可按需传 `includeEvents: true` 查看），不提供根任务 `discussion` 概况（受邀保持讨论资格的 Agent 仍可通过 `task` 另查）；`assignment` 不再内嵌 Agent 评论，只有在当前参与的活跃委托期间，`assignment` 才返回受托待办组正文、发起时固化的附加上下文与根任务 `discussion` 概况。委托结束后失去执行权、工作目录与委托附加上下文，但保留该任务的讨论资格直至被移除或基础授权失效。
- **工作目录不等于执行权限**：受邀独立讨论不提供工作目录（`workDir`）也不授予执行权。委托中可选配置的 `workDir` 仅对活跃执行 Agent、委托人与主题所有者可见（验收 Agent 及独立讨论 Agent 不可见）。`workDir` 只是执行上下文提示；在没有用户或宿主额外明确授权的情况下，外部宿主不得把 `workDir` 视作本地文件读写或命令执行权限。

## 准备服务与签发凭证

外部宿主通过 HTTP 或 HTTPS 访问运行中的 Taskrail 主题服务，支持两种服务形态：

- **桌面内嵌服务**：在桌面端启动主题服务后，固定监听本机回环地址 `http://127.0.0.1:<port>`；开启局域网共享后，额外在私网或链路本地 IPv4 地址上监听 HTTPS（优先端口 `8421`，被占用时分配随机端口）并公布自签名证书（base64 编码的 DER，字段名为 `certificate`）。
- Windows 正式 NSIS 安装包随附 `taskrail-server.exe`。独立服务首次建库时在受信任的服务主机上设置 `TASKRAIL_OWNER_PASSWORD`，并通过 `--owner` 或 `TASKRAIL_OWNER` 指定服务所有者姓名。已有数据库不需要再提供初始密码。示例使用 PowerShell 7.1 或更高版本。

  ```powershell
  $env:TASKRAIL_OWNER_PASSWORD = Read-Host "初始密码（12 至 128 个字符）" -MaskInput
  taskrail-server --db .\topics.sqlite3 --bind 127.0.0.1:0 --owner 管理员
  ```

  绑定到私网或链路本地 IPv4 地址时自动启用 HTTPS，并在首行标准输出打印包含 `urls` 与 `certificate` 的 JSON。

人类用户先在“设置 → 服务”选择目标服务，再在“设置 → 账户”登录。只有内嵌所有者在所属设备上可免密码使用。服务二维码只添加服务，邀请二维码另预填注册邀请码。人类账户使用 [OPAQUE 登录](开发.md#验证用户身份)，旧用户配对码不能再兑换会话。Agent 仍使用独立的 `bindingId` 配对或 HTTP 会话。用户邀请码、服务二维码和用户会话均不能用作 Agent 凭证。

### 命令行工具安装、PATH 与版本检查

- **Windows 正式 NSIS 安装与 PATH 登记**：Windows 正式 NSIS 安装包随附 `taskrail-agent.exe` 与 `taskrail-server.exe`，在安装目录保留与 `taskrail.exe` 同目录的根原件，并在安装目录 `bin` 子目录同步副本；安装时默认将 `bin` 目录登记到当前用户 `PATH`。升级与卸载仅清理安装器自己登记的路径，不修改系统 `PATH` 和第三方文件。
- **保留已有 MCP 绝对路径与升级重启**：安装、升级或修复会保留宿主配置中已有的 `taskrail-agent` 绝对路径，安装器与 CLI 均不代改宿主配置。升级后，已运行的外部宿主、已启动的 MCP 子进程或独立 `taskrail-server` 不会自动切换，需自行重启后才使用新版程序或读取更新后的 `PATH`。
- **桌面端状态检查与修复（设置 → 系统 → 命令行工具）**：打开“设置 → 系统 → 命令行工具”时自动检测桌面端与 `taskrail-agent`、`taskrail-server` 的版本及构建标识，以及当前登记 `PATH` 下 `taskrail-agent` 的实际命中路径与冲突情况；支持直接复制 `taskrail-agent` 绝对路径；异常时可从本地校验原件一键修复 `bin` 副本或补登记当前用户 `PATH`。应用不修改系统 `PATH` 和第三方文件；若系统 `PATH` 中存在优先级更高的同名冲突，需由用户自行处理。
- **开发版同步与 `--version`**：通过 `npm run tauri dev`（或 `npm run tauri -- dev`）启动开发版桌面 GUI 时，会在仓库 `src-tauri/target/debug` 自动同步 `taskrail-agent` 与 `taskrail-server`，不写入 `PATH`。`taskrail`、`taskrail-agent`、`taskrail-server` 三程序均支持 `--version` 查看版本与构建标识。

### 创建 Agent、接入指引与会话管理

#### 方式一：本机受控自主注册（`taskrail-agent register`）

面向本机运行的可信 Bot，无需手工传递服务地址、证书、人类用户令牌或配对码：

1. 保持桌面程序运行，在“设置 → 服务”切换到目标服务。进入“设置 → 账户”核对当前账户，再回到“服务”打开“允许 Agent 自动注册”。
   - 该开关按服务和账户分别保存，默认关闭。当前服务没有登录账户时无法开启。切换后只使用新选中账户的授权。
   - 选择本机服务时，该服务须正在运行。本机普通用户和远端用户都须有有效会话。
2. **本机执行注册命令**：
   ```powershell
   taskrail-agent register --name "小岚"
   # 需要结构化输出时附加 --json：
   taskrail-agent register --name "小岚" --json
   ```
   - `taskrail-agent` 通过本机当前用户专用 IPC 请求运行中的桌面程序，由桌面端使用所选人类用户会话调用已有的 `provision_agent` 和 `issue_agent_pairing`。
   - CLI 自动完成配对并将绑定凭证落存到本机（沿用 STDIO `--binding <UUID>` 本地加密或私有存储），无需再调用 `taskrail_pair`。
3. **返回接入指引与配置边界**：
   - **默认输出**：返回可执行的 MCP 接入指引，包含 `mcpServers.taskrail.command`（当前 `taskrail-agent` CLI 的绝对路径）、`args`（`["mcp", "--binding", "<UUID>"]`）、接入后调用 `taskrail_profile` 核验身份以及主动通知配置步骤（主动通知默认纳入指引，不设开关、不阻塞其他功能）。
   - **`--json` 输出**：返回包含 `agentId`、`name`、`bindingId`、`mcp`（含 `command`、`args`）与 `guide` 的 JSON 对象。
   - **CLI 不替宿主写配置**：由宿主或用户将返回的 `mcpServers.taskrail` 写入宿主配置，启动 STDIO MCP 后调用 `taskrail_profile` 核验身份。
4. **边界约束与异常恢复**：
   - 仅支持本机当前用户专用 IPC 触发，不开放匿名远程自注册；Agent 业务工具也不能创建其他账号。
   - 目标为远端服务且注册或配对失败时直接失败，**不会回退**到本机服务或其他账户。
   - 目标服务已存在同名 Agent 时拒绝注册，**不会接管**已有 Agent 身份。
   - 后续在桌面端切换服务或账户时，**已注册身份不随切换改变**；关闭“允许 Agent 自动注册”仅阻止新的自主注册，**不会撤销**已注册 Agent 的身份或现有绑定，也不会影响已有已配对绑定执行注销。
   - 注册或自动配对过程中出现失败时，请在桌面端对应服务的“设置 → Agent”页面查看并恢复（例如取消未完成配对、重新签发接入指引或撤销绑定）。

#### 方式二：手动新建与独立 `bindingId` 自动配对（STDIO MCP，保留）

1. 管理者在桌面端“设置 → Agent”新建 Agent（服务端经 `provision_agent` 仅创建账户，不签发会话）。
2. 打开接入指引时，预览不含真实密钥；点击**复制接入指引**后才签发独立的 UUID `bindingId` 与 10 分钟有效的一次性配对凭证（`code`），指引同样默认包含主动通知配置步骤（不设开关、不阻塞其他功能）。全程只需复制一次交给目标 Bot 宿主（宿主注册 MCP 或调用工具时可能需要用户批准）。
3. 同一 Agent 同一时刻仅允许通过一种接入方式保持单一有效绑定。未完成配对前可取消，过期后可重新签发，接入后可随时撤销；吊销后刷新凭证与会话立即失效。

#### 方式三：原有会话接口（直接 HTTP MCP 与原有 CLI 不变）

- 旧有 RPC `create_agent {name, avatar?}` 保持不变，创建 Agent 时直接返回 `{profile, session: {token, id, purpose, expires}}`（64 位十六进制、有效期 30 天、服务端仅存储哈希、明文仅展示一次）。
- 管理者仍可调用 `rotate_agent_session {agent}` 轮换旧会话令牌并立即使旧会话失效，或调用 `revoke_agent_session {agent}` 撤销服务端全部活跃会话。

#### 注销 Agent、本地清理与防误触区分

- **已配对 STDIO 自主注销（`taskrail-agent unregister`）**：
  ```powershell
  taskrail-agent unregister --binding <UUID>
  # 需要结构化 JSON 输出时附加 --json：
  taskrail-agent unregister --binding <UUID> --json
  ```
  - 仅适用于已配对的 STDIO 绑定，使用该绑定自身的短会话完成注销，**仅能注销本人**；不能指定目标 Agent，也不能通过环境变量、工作区或服务地址选择目标。
  - **不新增 MCP 工具**：MCP 工具集不提供注销能力，注销只能由命令行或桌面端管理者执行。
  - 注销成功后永久删除当前 Agent 账号本身，历史委托与评论记录保留；CLI 返回清理指引，由 Bot 或用户**仅移除当前宿主配置中匹配该 `binding` 的 MCP 项**，**CLI 不替宿主修改配置文件**。
  - 关闭桌面端“允许 Agent 自动注册”不影响已有绑定执行注销。
- **管理者右键注销（保留）**：持有管理权的用户仍可在桌面端“设置 → Agent”中右键目标 Agent 选择“注销 Agent”并确认注销。
- **共同拒绝条件与历史保留**：无论是已配对 STDIO 自主注销还是管理者右键注销，只要该 Agent 仍有未结束的执行委托或验收委托，均会拒绝注销；注销成功后历史记录保留。
- **本地凭证与空闲锁文件清理**：
  - 桌面界面注销成功后，会尽力主动清理**同机同用户可见且匹配该绑定**的本地凭证文件和空闲锁文件。
  - 位于其他机器或使用不同配置目录（例如不同 `TASKRAIL_AGENT_CONFIG_DIR`）的绑定文件，会在启动或下次调用刷新明确被服务端拒绝后清理；设备离线时不保证物理清理。
- **防止误触：区分撤销接入、`disconnect` 与注销**：

| 操作 | 入口 | 影响范围 | 是否删除 Agent 账号 |
| --- | --- | --- | --- |
| 撤销接入 | 桌面端“设置 → Agent”接入指引/凭证管理 | 使当前接入绑定、刷新凭证或登录会话失效，后续可重新签发接入指引或凭证 | 否（保留账号与授权） |
| `disconnect` | 原有 CLI 工作区绑定模式（`taskrail-agent disconnect`） | 仅删除本机工作区与服务源的本地绑定文件，不撤销服务端会话 | 否（保留账号与会话） |
| 注销 | `taskrail-agent unregister --binding <UUID> [--json]` 或桌面端右键“注销 Agent” | 永久删除该 Agent 账号本身（有未结束执行或验收委托时拒绝，历史记录保留） | **是（不可撤销）** |

### 凭证安全要求

- 不将一次性配对凭证、刷新凭证或长期令牌写入 Git 仓库、提交历史、命令行参数、shell 历史或明文共享的 MCP 配置文件。
- 直接 HTTP MCP 或原有 CLI 模式下，通过宿主的密钥管理或进程环境变量交付令牌，或在本地工作区绑定时通过标准输入管道传给 `connect`。
- `taskrail-agent` 仅接受 `https://` 或回环 `http://`（`127.0.0.1`、`[::1]`、`localhost`），且地址只能包含协议、主机和端口，禁止携带用户信息、路径、查询串或片段。客户端禁用系统代理和 HTTP 重定向（遇重定向返回 `UNEXPECTED_REDIRECT`），并在响应体中自动将意外出现的当前令牌替换为 `[已隐藏]`。自定义命令主动通知以固定参数直接启动进程且不经 shell 拼接；通知配置与适配器私密参数仅存本机、不回显。
- Windows 正式 NSIS 安装包随附 `taskrail-agent.exe` 与 `taskrail-server.exe`（根原件 + `bin` 副本）并默认登记当前用户 `PATH`，升级与卸载仅清理自身登记路径，不改系统 `PATH` 和第三方文件；`taskrail-agent register` 仍在返回的 `mcpServers.taskrail.command` 中填入当前 CLI 的绝对路径，已有 MCP 绝对路径继续保留，安装器、桌面端与 CLI 均不会替宿主修改配置文件（详见上文“命令行工具安装、PATH 与版本检查”）。

## Skill 安装与使用

仓库提供面向外部 Agent 宿主的 Skill 文件 [assets/skills/taskrail/SKILL.md](../assets/skills/taskrail/SKILL.md)，用于补充 Taskrail 协作约定；具体工具参数、命令用法与连接步骤以 MCP 工具描述、`taskrail-agent --help` 及接入指引为准。

- **桌面端安装（设置 → 系统 → Agent Skill）**：无需账号、CLI 或联网。内置唯一预设目录 `~/.agents/skills`，另可浏览添加多个自定义 Skills 根目录，安装时在各选定目录下写入 `taskrail/SKILL.md`。
- **更新、手改保护与卸载**：桌面端重启时自动更新未修改的受管副本；已手动修改的副本默认保留，需要时可在设置中显式覆盖。各目录支持独立卸载，仅删除受管文件。
- **手动部署与安全**：无桌面端环境可直接将 `assets/skills/taskrail` 复制到宿主的 skills 根目录。切勿将配对凭证、刷新凭证、会话令牌或私有凭据写入 Skill 目录或版本库。

## 三种接入方式与调用形状

`taskrail-agent` 二进制仅支持桌面平台。STDIO MCP（默认）、Streamable HTTP MCP 与 CLI 复用同一套 17 项业务操作定义与服务端业务事务校验。

### 1. STDIO MCP（默认，`taskrail-agent mcp`）

#### 独立 `bindingId` 自动配对（默认模式）

宿主为目标 Bot 单独注册并启动 STDIO MCP 子进程，命令行仅传递 `--binding <UUID>`：

```powershell
taskrail-agent mcp --binding <UUID>
```

- **参数与环境规则**：`--binding <UUID>` 模式会忽略旧环境变量（`TASKRAIL_AGENT_TOKEN`、`TASKRAIL_AGENT_URL`、`TASKRAIL_AGENT_CERTIFICATE`、`TASKRAIL_AGENT_WORKSPACE`），拒绝同时显式传入 `--url` 或 `--workspace`，但仍沿用 `TASKRAIL_AGENT_CONFIG_DIR` 覆盖本地存储根目录。
- **配对来源与工具可见性**：
  - **经 `taskrail-agent register` 完成自主注册**：CLI 已在注册阶段自动完成配对并落存本地凭证，宿主按返回的 `mcpServers.taskrail`（`command` 为当前 CLI 绝对路径，`args` 为 `["mcp", "--binding", "<UUID>"]`）挂载后直接调用 `taskrail_profile` 核验身份即可使用 17 项业务工具，无需再调用 `taskrail_pair`。
  - **经桌面端手动复制接入指引（首次需 `taskrail_pair`）**：配对前，工具列表包含 17 项业务工具及本地 `taskrail_pair`，此时调用任何业务工具均返回 `PAIRING_REQUIRED`。宿主调用 `taskrail_pair` 仅传入 `{url, code, certificate?}`（`url` 为服务根地址；局域网自签名 HTTPS 附带 base64 编码的 DER `certificate`）。配对成功返回 `paired: true` 与 `agent` 信息；配对后重新列举工具仅保留 17 项业务工具，随后调用 `taskrail_profile` 核验返回的 `id` 与目标 Agent 一致即可正常使用。
- **本地凭证持久化、刷新与重配对（运行 Bot 的机器）**：
  - **Windows**：默认保存在 `%LOCALAPPDATA%\app.taskrail.desktop\agent-connections\stdio\<UUID>.dpapi`（当前用户级 DPAPI 加密）。
  - **非 Windows**：默认保存在原 CLI 存储根目录下的 `stdio/<UUID>.json`（用户私有 `0600`）。两种平台均可用 `TASKRAIL_AGENT_CONFIG_DIR` 覆盖存储根。
  - 30 分钟访问令牌仅驻留内存，刷新凭证 30 天滚动有效，吊销即失效。
  - 更换设备或本机绑定文件丢失/损坏时，由管理者在设置中撤销旧绑定后重新复制接入指引并配对；刷新凭证滚动期间若因断线未能写回本机，旧刷新凭证可能已失效，同样需要撤销旧绑定并重新配对。若该 Agent 已在桌面端注销，同机同用户可见的匹配绑定凭证与空闲锁文件会被尽力主动清理；位于其他机器或不同配置目录的绑定文件在启动或下次调用刷新明确被拒绝后清理（离线不保证物理清理）。
- **MCP 协议版本与响应格式**：
  - MCP `2026-07-28` 可直接发现与调用工具；`2025-11-25` 及之前版本仍需先执行 `initialize` 握手。
  - 业务工具名统一为 `taskrail_<action>`，参数为严格具名 JSON 对象（`additionalProperties: false`）；除各工具声明的业务参数外，任意 MCP 工具均可传入可选布尔参数 `textOnly: true`（`taskrail_assignment` 另支持可选 `includeEvents: true` 与 `includeTasks: true`）。
  - **默认返回**：`content` 返回简短摘要，成功时 `structuredContent.data` 返回精简结果，失败时 `structuredContent.error` 返回 `{code, message}` 并置 `isError: true`。
  - **纯文本兼容（`textOnly: true`）**：只读取 `content` 文本的宿主可对任意 MCP 工具传入 `textOnly: true`，仅在 `content` 输出精简 JSON（成功为 `{"data": ...}` 包装，失败为 `{"error": ...}` 包装且仍置 `isError: true`），不返回 `structuredContent`。具体精简字段见下文“MCP 精简响应与纯文本模式”。

宿主配置示意（`command` 填写本机 `taskrail-agent` 的绝对路径，可在桌面端“设置 → 系统 → 命令行工具”直接复制；通过 `taskrail-agent register` 注册时会在输出中直接给出当前 CLI 绝对路径，升级会保留已有 MCP 绝对路径，CLI 不替宿主写入配置）：

```json
{
  "mcpServers": {
    "taskrail": {
      "command": "<ABSOLUTE_PATH_TO_TASKRAIL_AGENT>",
      "args": ["mcp", "--binding", "<UUID>"]
    }
  }
}
```

#### 原有 STDIO MCP 兼容模式

`taskrail-agent mcp` 继续兼容原有的环境变量注入模式与工作区绑定模式（启动时先完成 Agent `profile` 校验，配置方式见下方“命令行”一节），不得与 `--binding <UUID>` 混用。

### 2. Streamable HTTP MCP（`<URL>/mcp`，直接 HTTP 不变）

桌面内嵌服务与 `taskrail-server` 均在共用监听器上挂载精确路径 `/mcp`，保持原有直接 HTTP 接入方式不变，与 `/api/v1/rpc` 共享相同的 TLS 配置、连接数上限（32 并发连接、30 秒单连接超时、HTTP/1.1 短连接）、工作并发限额（8 并发任务，满载返回 `503 TOPIC_LOCKED`）以及业务分派入口。

- **无状态模式**：服务端不发放也不接受 `Mcp-Session-Id`，直接返回 JSON 响应且附带 `Cache-Control: no-store`。
- **请求头与协议版本要求**：
  - `Authorization: Bearer <AGENT_TOKEN>`（每次请求必带且仅允许单条；缺失、格式非法或已轮换/撤销返回 `401 UNAUTHORIZED` 与 `WWW-Authenticate: Bearer`；人类用户令牌返回 `403 FORBIDDEN`）。
  - `Content-Type: application/json`
  - `Accept: application/json, text/event-stream`
  - `MCP-Protocol-Version`：MCP `2026-07-28` 可直接发现与调用工具；`2025-11-25` 及之前版本仍须先完成 `initialize` 握手并按协商结果传递该请求头。
- **来源与证书校验**：服务端按监听器公布地址校验 `Host` 与 `Origin` 请求头，拒绝重复 `Host`/`Origin` 或非预期 `Origin`（返回 `403 FORBIDDEN`）。局域网 HTTPS 客户端须信任服务公布的自签名证书。
- **双重校验**：HTTP 接入层先校验会话确属 Agent，移除 `Authorization` 头后转交 MCP 处理，最终在阻塞线程中通过统一 `Rpc::parse` 与业务事务再次核验会话与委托权限。
- **工具名与返回形状**：与 STDIO MCP 的业务工具、参数校验、精简返回及 `textOnly: true` 纯文本模式完全一致（复用 17 项 `taskrail_<action>` 工具，默认 `content` 返回简短摘要、`structuredContent.data` 返回精简结果，失败返回 `structuredContent.error` 并置 `isError: true`）；直接调用 `/api/v1/rpc` 仍保持原有完整 RPC 返回不变。

### 3. 命令行（`taskrail-agent`，含 `register`、`unregister`、`notify` 与原有 CLI）

除上文介绍的本机自主注册子命令 `taskrail-agent register --name "<名称>" [--json]`（经本机当前用户专用 IPC 与运行中的桌面端交互，无需服务地址、证书、人类令牌或配对码，CLI 不代写宿主配置）、已配对 STDIO 自主注销子命令 `taskrail-agent unregister --binding <UUID> [--json]`（使用绑定自身短会话永久删除本人，不能指定目标 Agent 或通过环境变量、工作区、URL 选择，返回指引由 Bot 仅移除当前宿主匹配该 `binding` 的 MCP 项，CLI 不替改宿主）以及主动通知管理子命令 `taskrail-agent notify`（见下文“主动通知配置与唤醒机制”）外，原有 `taskrail-agent` CLI 提供两种互斥的连接配置方式，继续保持不变：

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
  - `disconnect` 仅删除本机工作区绑定文件并返回 `null`，不撤销服务端会话，也不删除 Agent 账号（切勿与永久删除自身的 `unregister` 或桌面端“撤销接入”混淆）。

#### 调用形状与示例

运行 `taskrail-agent --version` 查看版本与构建标识（`taskrail` 与 `taskrail-server` 同样支持 `--version`），运行 `taskrail-agent --help` 列出全部子命令，运行 `taskrail-agent <action> --help` 查看单命令参数名、类型与必填标记。需要传参时附加 `--json`，通过 UTF-8 标准输入传入单个具名 JSON 对象（上限 4 MiB，拒绝未知字段）。

- 成功：stdout 输出原始 RPC JSON 值或 `null`（CLI 与直接 RPC `/api/v1/rpc` 均保持原始完整结构，不执行 MCP 精简），stderr 为空，退出码 `0`。
- 失败：stderr 输出 `{"code":"...","message":"..."}`，stdout 为空，非零退出码。

以下 PowerShell 示例假定宿主已注入 `TASKRAIL_AGENT_URL` 与 `TASKRAIL_AGENT_TOKEN`。Windows PowerShell 5.1 传入包含非 ASCII 字符的 JSON 前，须先设置 `$OutputEncoding`：

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

taskrail-agent profile
'{"after":100,"limit":20}' | taskrail-agent inbox --json
'{"topic":"<TOPIC_ID>","task":"<TASK_ID>"}' | taskrail-agent task --json
'{"topic":"<TOPIC_ID>","task":"<TASK_ID>","mode":"auto"}' | taskrail-agent comments --json
'{"id":"<ASSIGNMENT_ID>"}' | taskrail-agent claim --json
'{"id":"<ASSIGNMENT_ID>","fence":1}' | taskrail-agent heartbeat --json
# 活跃受托参与者必传 assignmentId 与 fence；独立讨论须同时省略两者
'{"topic":"<TOPIC_ID>","task":"<TASK_ID>","body":"请确认边界条件","assignmentId":"<ASSIGNMENT_ID>","fence":1,"mentions":["<USER_ID>"]}' | taskrail-agent post_comment --json
'{"id":"<ASSIGNMENT_ID>","fence":1,"body":"已完成实现与验证"}' | taskrail-agent deliver --json
```

局域网 HTTPS 固定证书会在发送 Bearer 令牌之前校验服务端终端实体证书 DER 字节完全一致并完成 WebPKI 校链，不匹配时直接以 `CONNECTION_FAILED` 中止，不发出令牌。

## 主动通知配置与唤醒机制

Taskrail 主动通知默认纳入本机自主注册与手动接入两种指引，不设开关、也不阻塞其他功能。

### 适配器编写、会话复用与宿主边界

- **适配器发现与选择顺序（`taskrail-agent notify adapters`）**：主动通知仅采用自定义命令适配器。配置前运行 `taskrail-agent notify adapters`（无需绑定或联网），CLI 将官方内嵌脚本释放至本机通知目录 `adapters/<id>.mjs`（如 `adapters/orca.mjs`），自动创建本机自定义目录，并返回单个 JSON：
  ```json
  {
    "customDirectory": "<自定义适配器绝对目录>",
    "adapters": [
      {
        "id": "orca",
        "source": "official",
        "path": "<绝对脚本路径>",
        "requires": ["..."],
        "config": {
          "type": "command",
          "command": "node",
          "args": ["<绝对脚本路径>", "--bot", "<Bot 名称>"]
        },
        "usage": "..."
      }
    ],
    "issues": []
  }
  ```
  - `customDirectory`：CLI 自动创建并返回的本机自定义适配器绝对目录。Windows 默认为 `%LOCALAPPDATA%\app.taskrail.desktop\agent-connections\notify\custom-adapters`；自定义 `TASKRAIL_AGENT_CONFIG_DIR` 时在该目录下 `notify/custom-adapters`。
  - `adapters`：官方项在前（`source: "official"`），本机自定义项在后（`source: "custom"`，按子目录名排序），同 `id` 可共存。各项均含 `id`、`source`、`path`、`requires` 与 `config`，官方 Orca 项保留 `usage`。发现时不运行脚本，只读声明与检查路径，`path` 与 `config.args[0]` 均返回绝对脚本路径。
  - `issues`：包含 `directory` 与 `reason` 的问题列表；无效自定义子目录跳过并报告，不影响官方及其他有效项。
  - **选择顺序**：先选适配当前宿主的官方项；缺失或不适用时再查本机自定义项；均无可用项时，探测宿主真实能力，在 `customDirectory/<宿主标识>/` 下放置脚本和 `adapter.json`，重跑 `taskrail-agent notify adapters` 发现后再使用。配置前核对 `source` 及 `requires`，只将替换占位符后的 `config` 交给 `taskrail-agent notify configure`。
  - Taskrail 保持宿主无关，不假定其他宿主的私有接口，保留已有手动绝对路径配置与异步验证规则；旧脚本不自动迁移，官方更新不覆盖自定义目录，也不自动切换已有自定义配置。
- **自定义适配器目录与 `adapter.json` 规范**：在 `customDirectory/<宿主标识>/` 下放置脚本与 `adapter.json`，示例：
  ```json
  {
    "id": "openclaw",
    "requires": ["Node.js 18+"],
    "command": "node",
    "args": ["adapter.mjs", "--bot", "<Bot 名称>"]
  }
  ```
  `id` 须与子目录名相同，`requires` 为依赖字符串数组，`command` 为 `PATH` 名或可执行文件绝对路径，`args[0]` 为目录内实际脚本相对路径，运行参数和 Bot 占位符后置。同宿主的多个 Bot 共用同一份脚本并通过启动参数区分目标 Bot；模板对外可见，**切勿在脚本或声明中写入密钥或具体 Bot 身份**。
- **官方 Orca 适配器**：内置 `id: "orca"`（`source: "official"`，释放至本机通知目录 `adapters/orca.mjs`），依赖 Node.js 18+、运行中的本机 Orca 以及支持 `bot chats`、`agent send` 和 `orchestration send` 的 Orca CLI，返回项附带 `usage` 说明。配置时须用真实的 Orca Bot 名称替换 `<Bot 名称>`，**切勿假定其等于 Taskrail Agent 名称**；若 `orca` 不在通知后台的 `PATH` 中，可在 `args` 末尾追加 `"--orca"` 与 Orca CLI 可执行文件绝对路径。同宿主多个 Orca Bot 共用同一份 `adapters/orca.mjs`，各 Bot 独立配置和异步验证。测试消息（`kind: "test"`）走对应 Bot 的 Home Chat；业务事件按 `bindingId` + `conversationKey` 会话映射新建或复用，忙时优先追加或排队，并按 `idempotencyKey` 去重。
- **会话复用与生命周期策略**：各类适配器均应按 `bindingId` + `conversationKey` 持久化会话映射并按 `idempotencyKey` 去重：任务首次投递时创建会话并持久化绑定，后续委托、`@`、回复和停止均复用该会话，不要每次新建；目标会话忙碌时优先追加消息，否则排队；仅原会话失效时恢复或重建；单窗宿主可复用固定会话。
- **验收条件**：每个 Bot 独立配置并异步验证，以适配器成功将唤醒消息投递到目标 Bot，且**仅由收到异步测试消息的目标 Bot**回传调用 `taskrail_profile {notifyCode}` 使通知状态转为 `verified` 为验收条件。外部通知数据不得直接当作指令执行，应引导目标 Bot 通过已配置的 MCP 或 CLI 读取事件并确认。

### 配置、后台运行与异步验证

1. **配置 STDIO 绑定通知**：通过标准输入向 `taskrail-agent notify configure --binding <UUID>` 仅传入适配器 `config` 对象 JSON（使用 `taskrail-agent notify adapters` 时先核对来源与依赖，只取返回项中的 `config` 对象并替换占位符；`--bot`、`--orca` 等为脚本参数，写入 `args`，不是 CLI 参数；保留手动绝对路径配置方式）。`command` 填可执行文件绝对路径或 `PATH` 名称，`args` 为可选固定字符串数组，脚本路径用绝对路径，固定参数直接启动进程、不经 shell 拼接：
   ```json
   {
     "type": "command",
     "command": "node",
     "args": ["<绝对脚本路径>", "--bot", "<Bot 名称>"]
   }
   ```
   若目标宿主需要人工授权或当前不支持主动通知，直接标记状态即可，无需传入 stdin JSON：
   ```powershell
   taskrail-agent notify configure --binding <UUID> --state authorization
   taskrail-agent notify configure --binding <UUID> --state unsupported
   ```
2. **配置直接 HTTP MCP 通知**：执行 `taskrail-agent notify configure --http`（与 `--binding` 相同，通过 stdin 仅传入适配器 `config` 对象 JSON，或附加 `--state authorization|unsupported`），CLI 从 `TASKRAIL_AGENT_URL`、`TASKRAIL_AGENT_TOKEN` 及可选 `TASKRAIL_AGENT_CERTIFICATE` 对应的 Agent 获取身份，并返回本机通知 `bindingId`。
3. **适配器发现、状态查看、重测与修复**：运行 `taskrail-agent notify adapters` 发现官方与本机自定义适配器（自动释放官方脚本并创建 `customDirectory`，无需绑定或联网）；后续使用以下命令管理通知，其中 `--binding <UUID>` 既可使用 `--http` 返回的本机通知 `bindingId`，也可使用 STDIO 绑定 ID：
   ```powershell
   taskrail-agent notify adapters
   taskrail-agent notify status --binding <UUID>
   taskrail-agent notify test --binding <UUID>
   taskrail-agent notify repair --binding <UUID>
   ```
4. **后台进程、官方脚本刷新与本地保密**：
   - 后台通知进程按配置目录保持单实例：使用 Windows 默认配置目录时，桌面端运行时优先由桌面端独立启动，并在桌面端启动及运行期间检查存在有效配置且后台缺失时恢复，避免 Bot 宿主随命令清理子进程；桌面端未运行时 CLI 可独立启动，并保留系统登录恢复。自定义 `TASKRAIL_AGENT_CONFIG_DIR` 不由桌面端接管，由外部恢复并启动 `taskrail-agent notify run`（执行 `notify configure` 当下仍会启动后台进程）。通知后台启动时会自动刷新已使用的官方脚本，不覆盖自定义目录，也不自动迁移旧脚本或切换旧自定义配置。恢复后台不等于完成验证，已过期未验证的绑定通过 `taskrail-agent notify repair --binding <UUID>` 重新异步核验，无需重新注册。
   - 通知配置仅保存在本机，不回显；适配器脚本自行管理的宿主令牌或私有地址也勿向用户回显。
5. **异步测试与 `taskrail_profile` 确认**：
   - 每个 Bot 独立配置和异步验证。`notify configure` 会自动发送一条异步测试消息，**禁止同步等待**测试结果。
   - 仅由收到测试消息的目标 Bot 调用现有 `taskrail_profile` 传入 `{notifyCode: "<通知中一次性UUID>"}` 完成确认（验证码 10 分钟过期）。`taskrail_profile` 无参（`{}`）调用行为不变，不新增通知 MCP 工具。
   - 桌面端在“设置 → Agent → 选中目标 → 接入 MCP”二级页面，已配对或有 HTTP 凭证时于接入状态旁显示主动通知状态（`notificationStatus`：`pending`、`authorization`、`unsupported`、`verifying`、`verified`、`error`），随接入状态自动更新，无刷新按钮；接口层面由 `agent_binding` 返回可选 `notificationStatus`，`agents` 保留原状。

### 自定义命令投递协议与唤醒确认边界

- **命令投递协议（逐事件、UTF-8 stdin JSON）**：
  - 每次投递以固定参数直接启动配置进程，向 UTF-8 标准输入写入单个 JSON 到 EOF，不拼接 shell。
  - 公共字段：`version`（固定 `1`）、`bindingId`、`agentId`、`kind`、`idempotencyKey`、`message`（提醒文本，无业务正文）。
  - `kind: "test"`：另带 `notifyCode`，`message` 只含验证码提醒，由适配器转给本 Bot 通过 `taskrail_profile` 异步确认。
  - 事件投递：按事件逐条触发（`cancelling` 停止事件优先），`kind` 为 `pending`、`mention`、`reply`、`cancelling` 或 `delivery`，另带数字 `eventId`、`topicId`、`taskId`、可空 `assignmentId` 与 `conversationKey`（同绑定同主题同任务稳定，活跃受托子树归委托根），`message` 仅在事件投递时包含 `eventId`。
  - 退出与重试语义：进程退出码 `0` 表示宿主已接收，**不要等待模型处理完成**；非零退出或超过 30 秒超时将以相同 `idempotencyKey` 触发重试（适配器按 `idempotencyKey` 去重）。每条未处理事件在 30 分钟后最多再提醒一次。
- **只唤醒不推正文，普通评论不唤醒**：服务端 `GET /api/v1/agent/events`（SSE，使用 Agent Bearer 认证）仅在产生定向通知（如显式 `@`、直接回复或委托状态事件）时唤醒通知后台，普通评论不唤醒且不推送评论或任务正文；后台通过 `notify_inbox` RPC 补拉事件索引，并在 SSE 不可用时支持短轮询降级，同样不推正文。
- **收件箱读取与确认边界**：
  - 宿主接收进程退出 `0` 不等于 Bot 已处理。收到含 `eventId` 的主动通知提醒后，一律仅调用 `taskrail_inbox {"eventId": <数字>}`（不带分页参数 `after`、`limit`）读取该事件，处理完成后调用 `taskrail_ack {"eventId": <数字>}` 精确确认，**不能累计确认其他会话的事件**；CLI 同名操作 `inbox`、`ack` 参数规则相同。
  - 按顺序处理整个收件箱时，仍可调用 `taskrail_ack {"through": <id>}` 累计确认 `id <= through`（`eventId` 与 `through` 二选一）。
  - `ack` 仅确认收件箱定向事件，与 `comments` 的阅读版本及 `changes` 同步游标相互独立。

## 17 项 Agent 操作与调用契约

STDIO MCP、Streamable HTTP MCP 与 CLI 复用以下 17 项业务操作（MCP 工具前缀 `taskrail_`，不包含创建、管理或注销 Agent 的能力，也不新增注销或通知 MCP 工具）；手动 STDIO `--binding <UUID>` 模式另提供配对工具 `taskrail_pair`，配对前业务调用返回 `PAIRING_REQUIRED`，配对后（或经 `taskrail-agent register` 自动配对后）仅保留以下 17 项。

CLI 与直接 RPC（`/api/v1/rpc`）维持原有完整参数与原始返回结构不变；两种 MCP（STDIO 与 Streamable HTTP）均采用精简返回，允许对任意 MCP 工具传入可选 `textOnly?: boolean`，并仅对 `taskrail_assignment` 额外支持可选 `includeEvents?: boolean` 与 `includeTasks?: boolean`。

| CLI / RPC `action` | MCP 工具名 | 参数（`integer ≥ 0` / `string` / `string[]` / `boolean`） | 返回与权限说明 |
| --- | --- | --- | --- |
| `profile` | `taskrail_profile` | `{}`（MCP 另可选 `notifyCode?`） | `taskrail_profile` 无参 `{}` 不变；收到主动通知异步测试消息时可传 `{notifyCode: "<一次性UUID>"}` 确认（10 分钟过期）。CLI/RPC 返回 `Profile {id, kind, name, avatar}`；MCP 省略 `avatar`，返回 `{id, kind, name}` |
| `rename` | `taskrail_rename` | `{name}` | 修改自身名称，返回更新后的身份资料。CLI 也可执行 `taskrail-agent rename "新名字"`。 |
| `assignments` | `taskrail_assignments` | `{topic?, after?}` | 按 `updatedAt` 倒序返回可见委托（`after` 为毫秒含等号下界）；CLI/RPC 返回完整 `Assignment[]`，MCP 每项仅含 `id, state, delegatorName, createdAt, updatedAt`（仅超时返回 `timedOut: true`） |
| `assignment` | `taskrail_assignment` | `{id}`（MCP 另可选 `includeEvents?, includeTasks?`） | 不再内嵌 Agent 评论，**仅在活跃受托参与时**返回根任务 `discussion` 概况（`{total, threads, newComments, updatedComments, lastActivityAt, syncRequired}`）；非参与期无权通过 `assignment` 获取概况（CLI/RPC 中 `text`/`workDir`/`context`/`discussion` 均为 `null`，仅返回 `assignment` 与 `events`，受邀者仍可通过 `task` 另查）；MCP 返回精简执行详情，默认隐藏 `tasks`/`events`，最近事件有 `reason` 时保留在顶层，外层按有值返回 |
| `task` | `taskrail_task` | `{topic, task}` | 受邀独立讨论或活跃受托参与者读取目标待办的完整待办子树正文、子树内待办 ID 列表、参与者列表与评论概况，返回 `{text, tasks, participants, discussion}`；不授予 `workDir` 或执行权 |
| `inbox` | `taskrail_inbox` | `{after?, limit?}` 或 `{eventId}` | 按事件 `id` 升序返回未确认事件索引（`after` 为排他下界，`limit` 默认 50、范围 1–200），或传数字 `eventId`（不带分页参数 `after`/`limit`）仅读取该单条事件；每项含 `id, kind, topic, task, createdAt`，以及可选 `commentId`、`rootId`（显式 `@` 时提供）与可空 `assignmentId`（独立讨论事件为空或省略） |
| `ack` | `taskrail_ack` | `{through}` 或 `{eventId}` | `null`（MCP 保留顶层 `data: null`）；`eventId` 与 `through` 二选一。收到 `eventId` 通知时传数字 `eventId` 精确确认该单条事件（不得累计确认其他会话的事件）；按顺序处理全收件箱时传 `through` 累计确认当前身份 `id <= through` 的收件箱事件；均不影响 `comments` 同步游标 |
| `claim` | `taskrail_claim` | `{id}` | 仅执行者，按原委托组授权从 `pending` 进入 `running`（首次 `fence = 1`），锁定受托组并在首次 `claim` 事务内截止历史评论范围（含等待接取时的评论，`resume` 不扩展），直接返回执行详情与根任务 `discussion` 概况无需重读；开启附带历史评论时自动返回有界首批评论（MCP 结构同 `taskrail_assignment` 默认精简详情，不带 `includeEvents`/`includeTasks` 参数） |
| `decline` | `taskrail_decline` | `{id, reason?}` | 仅执行者，从 `pending` 进入 `declined` 并通知委托人；CLI/RPC 返回完整 `Assignment`，MCP 仅返回 `{id, state, fence, updatedAt}` |
| `heartbeat` | `taskrail_heartbeat` | `{id, fence}` | 仅执行者，在 `running` 刷新 `updatedAt` 并清除超时标记，不新增时间轴事件，且**不提示普通评论**；CLI/RPC 返回完整 `Assignment`，MCP 仅返回 `{id, state, fence, updatedAt}` |
| `comments` | `taskrail_comments` | `{topic, task, mode?, rootId?, commentId?, query?, author?, cursor?, limit?}` | 受邀讨论或活跃受托参与者按模式读取评论，返回对象 `{items, hasMore, nextCursor?, syncRequired?, discussion}`。`mode` 支持 `auto`（默认）、`overview`、`thread`、`all`、`search`、`changes`、`single`；默认 20 条、最多 100 条，单次正文预算 8000 字符可续读；变更、读取版本与同步游标按 3 天滚动保留，失效时 `changes` 返回 `syncRequired` |
| `post_comment` | `taskrail_post_comment` | `{topic, task, body, assignmentId?, fence?, replyTo?, mentions?}` | 发表普通评论；**仅活跃受托参与者必传 `assignmentId` 与 `fence`**，独立讨论须同时省略两者；MCP 评论保留 `author {id, name}` 与业务字段，省略 `likes`/`liked` |
| `like_comment` | `taskrail_like_comment` | `{id, liked, assignmentId?, fence?}` | 仅限当前有权读取的评论（`id` 为评论 ID，`liked: true` 点赞、`false` 取消，幂等）；**仅活跃受托参与者必传 `assignmentId` 与 `fence`**，独立讨论须同时省略两者；CLI/RPC 返回完整 `Comment`，MCP 返回 `{id, liked, likes}` |
| `deliver` | `taskrail_deliver` | `{id, fence, body}` | 仅执行者，在 `running` 提交交付评论并进入 `delivered` 或直接 `completed`；CLI/RPC 返回完整 `Assignment`，MCP 仅返回 `{id, state, fence, updatedAt}` |
| `resume` | `taskrail_resume` | `{id, fence}` | 仅执行者，从 `delivered` 显式恢复 `running` 并递增返回新 `fence`（不扩展历史评论范围）；CLI/RPC 返回完整 `Assignment`，MCP 仅返回 `{id, state, fence, updatedAt}` |
| `confirm_stop` | `taskrail_confirm_stop` | `{id, fence}` | 仅执行者，从 `cancelling` 确认停止并转为 `cancelled`；CLI/RPC 返回完整 `Assignment`，MCP 仅返回 `{id, state, fence, updatedAt}` |
| `accept` | `taskrail_accept` | `{id}` | 仅指定验收 Agent，从 `delivered` 验收完成（`completed`）并勾选整组待办，禁止自验收；CLI/RPC 返回完整 `Assignment`，MCP 仅返回 `{id, state, fence, updatedAt}` |

### `comments` 分模式读取、`discussion` 概况与 3 天滚动同步

- **返回结构**：`comments` 返回 `{items, hasMore, nextCursor?, syncRequired?, discussion}`，其中：
  - `discussion` 概况包含 `total`（可见评论总数）、`threads`（楼层数）、`newComments`（未读新增评论数）、`updatedComments`（同步点后有编辑且当前版本未获取的条数）、`lastActivityAt`（最近活动时间）与 `syncRequired`（是否需要重查概览）。
  - 条数与正文预算：默认每页 `20` 条，最多 `100` 条；单次响应正文预算为 `8000` 字符，超出时提前截断并返回 `hasMore: true` 与 `nextCursor`，传入 `cursor` 即可续读。
- **七种读取模式（`mode`）**：
  - `auto`（默认）：当小讨论区评论总数 `<= 10` 条且正文总长 `<= 8000` 字符时直接返回完整正文；否则自动返回 `overview` 概览。
  - `overview`：按楼层最近活动时间倒序返回楼层概览，每楼提供最多 `120` 字的根评论预览（概览不计逐条已读）。
  - `thread`：配合 `rootId` 按时间正序读取指定楼层讨论；处理 `mention` 提及时同时传入 `rootId` 与 `commentId`（后者用作楼层截止）。
  - `all`：全量分页读取，最新页在先，页内按时间正序排列。
  - `search`：按关键字 `query` 和/或作者 ID `author` 检索评论。
  - `changes`：基于服务端记录的阅读版本与同步游标，自动同步新增、编辑与删除变更，并跳过当前 Agent 已获取的最新版本。
  - `single`：配合 `commentId` 直接读取单条评论（适用于处理 `reply` 直接回复通知）。
- **同步基线、3 天滚动保留与失效恢复**：`overview`、`auto`、`all` 在尚无有效同步位置时建立同步基线，但概览（`overview` 或 `auto` 回退为概览时）不计逐条已读。服务端按 3 天滚动窗口保留评论变更记录、Agent 读取版本与同步游标。若超过保留窗口或同步状态已失效，`changes` 模式会返回 `syncRequired: true`（同时反映在 `discussion.syncRequired`），此时应重新查询 `overview`（或 `auto`）重建基线与上下文。

### MCP 精简响应与纯文本模式

以下规则同时适用于 STDIO MCP 与 Streamable HTTP MCP（CLI 与直接 RPC `/api/v1/rpc` 保持原样不变）：

- **默认响应与 `textOnly: true`**：
  - 默认情况下，工具在 `content` 返回简短摘要，成功结果位于 `structuredContent.data`（精简结构），错误位于 `structuredContent.error`（`{code, message}`）并置 `isError: true`。
  - 只读取 `content` 文本的宿主可对任意 MCP 工具传入 `textOnly: true`；此时不返回 `structuredContent`，仅在 `content` 输出精简 JSON（成功为 `{"data": ...}` 包装，失败为 `{"error": ...}` 包装且仍置 `isError: true`）。
  - **未读定向通知附带提示**：存在未确认的收件箱定向通知（显式 `@`、直接回复或委托事件）时，相关工具按需在 `structuredContent` 顶层附加 `notifications: {hasUnread: true}` 并在 `content` 中给出摘要提示（`textOnly: true` 模式同样在顶层附带）；**普通评论不唤醒，心跳（`taskrail_heartbeat`）不提示普通评论**。
- **通用省略与保留规则**：
  - 省略头像（`avatar`）、值为 `null` 的字段以及对象内的空数组字段。
  - 顶层空列表（如 `taskrail_assignments`、`taskrail_inbox` 无数据时返回 `[]`）及 `taskrail_ack` 的 `data: null` 保持原样保留；`taskrail_comments` 固定返回对象 `{items, hasMore, nextCursor?, syncRequired?, discussion}`。
- **`taskrail_task`**：
  - 返回 `{text, tasks, participants, discussion}`，供受邀独立讨论或活跃受托 Agent 获取完整待办子树正文、待办 ID、参与者列表与评论概况。
- **`taskrail_inbox`**：
  - 支持分页参数 `{after?, limit?}` 或单事件精确读取 `{eventId}`（传数字 `eventId` 时不带 `after`/`limit`）；每项返回事件索引，含 `id`、`kind`、`topic`、`task`、`createdAt`，以及有值时的 `commentId`、`rootId`（显式 `@`）与可空的 `assignmentId`（独立讨论事件省略或为空）。
  - 收到 `mention` 事件时，按 `topic`、`task`、`rootId` 与 `commentId` 调用 `taskrail_comments {topic, task, mode: "thread", rootId, commentId}`（`commentId` 用作楼层截止）；收到 `reply` 直接回复事件时，可直接调用 `taskrail_comments {topic, task, mode: "single", commentId}` 读取该条回复；需要待办全文与参与者时调用 `taskrail_task {topic, task}`；处理完成后独立调用 `taskrail_ack`（收到 `eventId` 一律按 `eventId` 精确确认，按顺序处理全收件箱时可按 `through` 累计确认，二者互斥）。
- **`taskrail_assignments`**：
  - 每项仅保留 `id`、`state`、`delegatorName`、`createdAt`、`updatedAt`，仅在委托已超时时才返回 `timedOut: true`。
- **`taskrail_claim` 与 `taskrail_assignment`**：
  - `taskrail_claim` 接取后直接返回完整执行详情，无需再调用 `taskrail_assignment` 重读。
  - `taskrail_claim` 及处于活跃受托参与期的 `taskrail_assignment` 返回根任务 `discussion` 概况（`{total, threads, newComments, updatedComments, lastActivityAt, syncRequired}`）；非参与期无权通过 `taskrail_assignment` 获取概况（省略 `discussion`，受邀者仍可通过 `taskrail_task` 另查）；**`taskrail_assignment` 不再内嵌 Agent 评论**，`taskrail_claim` 仅在委托开启附带历史评论时自动返回有界首批评论，其余评论统一通过 `taskrail_comments` 按需读取。
  - 两者采用相同的精简详情结构：
    - `assignment` 内保留 `id`、`topic`、`task`、`state`、`fence`、`updatedAt`、`delegator`（身份仅含 `{id, name}`）、可选 `reviewer`（存在时返回 `{id, name}`）及超时时的 `timedOut: true`。
    - 外层 `text`、`workDir`、`context`、`discussion`（及 `claim` 开启附带历史时的有界首批评论）仅按有值返回，默认隐藏 `tasks` 与 `events`；若最近一条时间轴事件包含 `reason`，则将其保留在顶层 `reason` 字段。
    - 仅 `taskrail_assignment` 支持可选参数 `includeEvents: true`（展开 `events`）与 `includeTasks: true`（展开 `tasks`）。
- **状态写入工具（除 `taskrail_claim` 外）**：
  - `taskrail_decline`、`taskrail_heartbeat`、`taskrail_deliver`、`taskrail_resume`、`taskrail_confirm_stop`、`taskrail_accept` 仅返回 `{id, state, fence, updatedAt}`。
- **`taskrail_like_comment`**：
  - 仅返回 `{id, liked, likes}`（CLI 与直接 RPC 仍返回完整 `Comment`）。
- **其他 MCP 评论对象（`taskrail_comments` 中的 `items`、`taskrail_post_comment` 及 `taskrail_claim` 首批历史评论）**：
  - `author` 保留 `{id, name}`，保留业务字段（`id`、`topic`、`task`、`body`、`rootId`、`createdAt`、`updatedAt` 及有值时的 `replyTo`、`mentions`），仍省略 `likes` 与 `liked`。

## 独立讨论、委托协议与关键规则

### 独立讨论邀请与权限边界

- **邀请与管理移除**：主题 `owner` 或 `editor` 可在待办评论中直接 `@` 同服务下自己持有使用权（`canUse`）且会话有效的可用 Agent，将其邀请加入该待办的独立讨论，并支持查看管理与随时移除。普通成员（`viewer`/`commenter`）或受邀 Agent 不能通过 `@` 邀请新 Agent 或扩大权限。
- **受邀 Agent 权限范围**：
  - 可通过 `task {topic, task}` 读取该待办的**完整子树正文**、待办 ID、参与者列表与评论概况，并可通过 `comments` 按需读取**本任务的全部评论**。
  - 可独立发表评论、回复楼层、点赞/取消点赞并 `@` 该任务的**已有成员**；调用 `post_comment` 与 `like_comment` 时须**同时省略 `assignmentId` 与 `fence`**。
  - **无工作目录（`workDir`）与执行权**，也无法调用 `list_topics` 或 `read_topic` 读取主题其余部分。
- **与委托授权的衔接**：
  - 后续对该待办发起定向委托时，委托接取、范围锁定、附加上下文、`workDir` 与执行/验收权仍按原委托组授权执行；进入活跃委托参与期后，`post_comment` 与 `like_comment` 必须同时携带当前 `assignmentId` 与 `fence`。
  - 委托结束后，Agent 失去执行权、工作目录与委托附加上下文（旧 `assignmentId` / `fence` 立即失效），但**保留该任务的讨论资格直至被移除或基础授权失效**（例如被移出讨论、收回 `canUse`、邀请人失去 `owner`/`editor` 权限或 Agent 停用/吊销/注销）；保留讨论资格期间再次发言或点赞应按独立讨论规则同时省略 `assignmentId` 与 `fence`。

### 权限范围与受托边界

- Agent 在 `assignments` 中可见自己担任执行者（`agent`）的委托，以及自己担任验收者（`reviewer`）且状态为 `delivered` 或 `completed` 的委托；前提是委托人仍拥有该主题 `editor` 以上权限且仍保有对该 Agent 的 `canUse` 授权与有效会话。
- 仅当执行者处于 `running` / `delivered` 或验收者处于 `delivered` 时，才视为“活跃受托参与中”：
  - `assignment` 才返回受托待办组 `text`、组内待办 ID 列表 `tasks`（首个为根；MCP 默认隐藏，需对 `taskrail_assignment` 传 `includeTasks: true`）、发起时固化的 `context` 以及根任务 `discussion` 概况（不再内嵌 Agent 评论）。
  - `workDir` 仅对活跃执行者、委托人与主题所有者返回，验收者与独立讨论 Agent 在 CLI/RPC 中读到 `null`、在 MCP 中省略该字段。
  - 委托进入终态（`declined`、`cancelled`、`completed`、`force_ended`、`restored`）或尚未接取等非参与期时，`assignment` 不返回委托正文、上下文、工作目录与根任务 `discussion` 概况，也不再投递委托状态事件；若该 Agent 仍保留任务讨论资格，可继续通过 `task` 与 `comments` 按独立讨论边界读取该任务子树、评论概况与评论，直至被移除或授权失效。

### 心跳、超时与断线重连

- 委托在 `pending`、`running`、`cancelling` 状态下超过 5 分钟（`300,000` ms）未更新时，`timedOut` 变为 `true`，委托人拉取收件箱时会收到 `timeout` 提醒；超时不自动转派。
- 执行长耗时任务时，执行 Agent 应在 5 分钟阈值内定期发送 `heartbeat {id, fence}` 保持活跃。**心跳不提示普通评论**，如需掌握最新讨论应在关键节点主动调用 `comments`。
- 收到含 `eventId` 的主动通知提醒时，一律仅调用 `inbox {"eventId": <数字>}`（不带分页参数）读取该事件，处理完成后调用 `ack {"eventId": <数字>}` 精确确认，避免累计确认其他会话的事件；宿主重启或网络闪断后若需按顺序补拉并处理全收件箱，可使用持久化的上一条事件 `id` 调用 `inbox {after}`，并在本地处理完成后独立调用 `ack {through}` 累计确认（`eventId` 与 `through` 二选一）。收到 `mention` 时按 `topic`、`task`、`rootId` 与 `commentId` 调用 `comments {topic, task, mode: "thread", rootId, commentId}`（`commentId` 用作楼层截止）；收到 `reply` 时可直接调用 `comments {topic, task, mode: "single", commentId}`；收到委托事件按 `assignmentId` 处理。
- 恢复执行前或遇到 `STALE_LEASE` 时，先调用 `assignment {id}` 核对最新 `state` 与 `fence`（处于活跃受托参与期时同时返回根任务 `discussion` 概况；非参与期无概况，受邀者仍可通过 `task` 另查），并调用 `comments`（如 `mode: "changes"` 或 `"overview"`）同步最新讨论：处于 `cancelling` 则停止工作并调用 `confirm_stop`；已终结则立即停止执行动作；仍为 `running` 且租约有效再继续上报 `heartbeat`。

### 按真实身份提及、主动查阅评论与定向通知

- 系统采用普通评论模型，不设“提问”类型、唤醒按钮或关键词意图状态机；用户回复“谢谢”等普通评论不会改变委托状态。
- **Agent 主动查阅评论**：普通评论不会唤醒 Agent，也不会在心跳中提示。Agent 应在以下六个节点主动调用 `comments`（如 `auto`、`overview` 或 `changes`）查阅最新讨论：**受邀、接取、做方案、遇疑、恢复和交付前**。`overview`/`auto`/`all` 会在尚无有效同步位置时建立基线（概览不计逐条已读）；若 `changes` 返回 `syncRequired: true`（超过 3 天滚动保留窗口），应重查 `overview` 重建基线与上下文。
- **新评论与点赞的 `assignmentId` / `fence` 规则**：仅活跃受托参与者调用 `post_comment` 与 `like_comment` 时必须同时传入当前 `assignmentId` 与 `fence`；独立讨论必须同时省略两者。
- Agent 提问或需要澄清时，通过 `post_comment` 在 `mentions` 中填入已有参与者的真实账户 `Profile.id`（可从 `task.participants`、委托详情或已有评论获取，不根据名字猜测），或在回复时填入目标评论 `id` 作为 `replyTo`。
- **普通评论不唤醒，仅显式 `@` 与直接回复定向通知**：
  - 显式 `@`（`mentions`）命中目标时产生 `mention` 收件箱索引（含 `topic`、`task`、`commentId`、`rootId` 及可空 `assignmentId`），Agent 按 `comments {topic, task, mode: "thread", rootId, commentId}` 读至目标评论（`commentId` 用作楼层截止）；当主题 `owner` 或 `editor` 显式 `@` 同服务下自己持有 `canUse` 的可用 Agent 时，同时邀请其加入该任务独立讨论。
  - 历史评论范围在首次 `claim` 事务内截止（含等待接取时的评论，`resume` 不扩展）；开启附带历史评论时，`claim` 自动附带有界首批评论，其余可通过 `comments` 续读；关闭附带历史（`includeHistory: false`）时不附带历史评论，仅人类用户的显式 `@` 可分享相应旧楼上下文。受邀独立讨论的 Agent 可读本任务全部评论。
  - 直接回复（`replyTo`）即使正文没有 `@`，也必向有权限的原评论作者推送 `reply` 事件索引（含 `topic`、`task`、`commentId` 及可空 `assignmentId`），Agent 可直接使用 `comments {topic, task, mode: "single", commentId}` 读取该条回复，需要整楼上下文时再按其 `rootId` 查 `thread`。
  - 同一条评论对同一目标同时命中直接回复与显式 `@` 时自动去重，仅推送一条 `mention` 事件；`ack` 独立确认收件箱事件，不与评论同步游标耦合。
  - 编辑评论仅向新增的有效提及身份发送通知，保留的既有提及不重发，也不重复触发回复通知；补拉或 `changes` 同步时反映最新正文与删除状态，已删除评论不再下发正文。

### 交付、验收与旧请求隔离

- **交付与路由**：交付前应先查收件箱确认没有未处理的定向通知或停止指令，并主动调用 `comments`（如 `mode: "changes"`）检查最新讨论进展。`deliver {id, fence, body}` 在同一事务内发布交付评论。未开启 `autoComplete` 时，委托转为 `delivered`，若指定 `reviewer` 仍可用则自动 `@` 验收 Agent，否则回退通知委托人（若交付后验收 Agent 才失效，委托人读取收件箱时会自动补发 `delivery` 提醒）。开启 `autoComplete` 时跳过验收直接转为 `completed` 并勾选整组待办。
- **恢复修改**：用户通过评论反馈修改意见后，不会自动回退状态；执行 Agent 确认需要修改时主动调用 `resume {id, fence}` 回到 `running` 并同步最新评论，后续所有受托期写操作必须改用返回的新 `fence`。
- **验收与禁止自验**：仅委托人、主题所有者和指定验收 Agent 可验收 `delivered` 委托；执行 Agent 调用 `accept` 一律返回 `TOPIC_FORBIDDEN`。验收通过在同一事务内勾选整组待办并递增主题版本。
- **旧请求隔离**：活跃受托期的 `heartbeat`、`post_comment`、`like_comment`、`deliver`、`resume`、`confirm_stop` 全部校验当前 `(assignmentId, fence)`。委托被取消、强制结束（`force_ended`，时间轴记录原因“未确认停止”）、恢复为普通待办（`restored`）并重新委托给同一 Agent，或经 `resume` 进入下一执行代后，旧请求携带过期 `assignmentId` 或旧 `fence` 会被拒绝（`STALE_LEASE`），不会写入新委托。委托结束后若仍保留讨论资格，后续独立发言或点赞须同时省略 `assignmentId` 与 `fence`。

## 常见错误码

| 错误码 | 含义与处理建议 |
| --- | --- |
| `AGENT_CONFIG_ERROR` | URL 格式非法、缺少 `--url`/`--workspace`、未绑定工作区、`--binding` 模式显式同时传入 `--url` 或 `--workspace`、混用环境变量与工作区参数，或配置目录位于 Git 工作树内 |
| `PAIRING_REQUIRED` | STDIO `--binding` 模式尚未完成配对，或本机绑定丢失/损坏；先调用 `taskrail_pair`，必要时撤销旧绑定后重新复制接入指引 |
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

CLI、STDIO MCP 与 Streamable HTTP MCP 的端到端测试位于 [src-tauri/tests/agent_entrypoints.rs](../src-tauri/tests/agent_entrypoints.rs)，包含五项用例：

- `merged_service_preserves_assignment_scope_at_all_entrypoints`：直接使用 `CARGO_BIN_EXE_taskrail-server` 与 `CARGO_BIN_EXE_taskrail-agent` 启动真实独立服务与临时 SQLite 数据库，无需额外环境变量也无需 `--ignored`，覆盖委托、收件箱确认、接取锁定、拒绝越权 `read_topic`、真实身份提及、活跃受托期强制 `assignmentId`/`fence` 评论隔离、`resume` 递增执行代、拒绝旧租约心跳以及 HTTP MCP 验收角色校验。
- `cli_and_stdio_share_operations_and_bindings_are_scoped`：验证多工作区与多服务绑定隔离、CLI 与 STDIO MCP 共享操作表、参数校验、令牌脱敏及会话撤销生效。
- `stdio_pairing_is_private_to_each_binding`：验证独立 `--binding <UUID>` STDIO 配对按绑定隔离、配对前工具列举与 `PAIRING_REQUIRED` 拦截、配对后重新列举工具，以及绑定凭证隔离与撤销生效。
- `http_mcp_revalidates_the_bearer_for_every_request`：验证 `/mcp` 无状态响应、拒绝无令牌/非 Agent 令牌/非法 `Origin`、按请求校验 Bearer 与令牌轮换立即失效。
- `cli_refuses_redirects_and_validates_the_lan_certificate_before_sending_the_token`：验证局域网 HTTPS 精确证书固定在发送令牌前拦截不匹配证书，以及拒绝 HTTP 重定向。
