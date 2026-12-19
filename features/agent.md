# Agent 接入

> 模块职责：桌面端管理本机 Skill 和命令行工具，外部 Agent 宿主通过 CLI 与两种 MCP 接入，后台服务向独立 Bot 投递定向通知。身份授权与委托内核分别见 auth.md 和 assignments.md。

## F-AGT-001 Agent 命令行与工作区连接管理

提供 `taskrail-agent` 命令行入口，支持环境变量注入与按工作区及服务源隔离的本机连接绑定（`connect`/`disconnect`/`unregister`），在验证 Agent 身份、校验固定 TLS 证书并拒绝重定向后通过 `--json` 调用 17 项 Agent 操作并脱敏令牌。

### 行为规则

- S-01 `connect` 仅从标准输入管道读取令牌并验证 Agent 身份，按规范化工作区路径与服务源持久化到外部配置目录（绑定仅保存服务标识、Agent ID 与令牌，直连服务地址与证书存于独立服务配置），stdout 仅输出 `Profile` 且不回显令牌；未绑定该服务的工作区访问返回 `AGENT_CONFIG_ERROR`。
- S-02 顶层与子命令 `--help` 说明命令、参数与 `--json` 用法（`comments --help` 另列自动选取条件、排序与分页限制）；命令行支持 17 项 Agent 操作并在 stdout 输出 RPC 数据（委托图片保存到本机缓存并返回绝对路径）；`resume` 递增 `fence`，旧 `fence` 心跳返回 `STALE_LEASE`。
- S-03 环境变量模式拒绝非 Agent 会话（返回 `FORBIDDEN`）；连接局域网 HTTPS 前先校验固定 DER 证书精确匹配与证书链，不匹配者在发出令牌前即以 `CONNECTION_FAILED` 中止；遇到 HTTP 重定向以 `UNEXPECTED_REDIRECT` 拒绝且不跟随。
- S-04 `disconnect` 移除本机绑定并返回 `null`；`TASKRAIL_AGENT_CONFIG_DIR` 拒绝含 `..` 或位于 Git 工作树内的路径；`connect` 拒绝交互式终端输入；设置 `TASKRAIL_AGENT_TOKEN` 时禁止同时使用 `--url`、`connect` 或 `disconnect`；服务端返回与绑定不符的 Agent ID 时返回 `AGENT_IDENTITY_MISMATCH`。
- S-05 `taskrail-agent unregister --binding <UUID>` 仅使用对应已配对本机绑定注销自身（不读环境会话或工作区），桌面端更换回环端口后仍可注销并释放名称；成功后清理对应凭证并返回仅移除该绑定 MCP 配置的指引（`--json` 含 `agentId`、`bindingId`、`unregistered`、`credentialsRemoved`、`guide`），不改写宿主配置也不新增 MCP 工具。
- S-06 CLI 支持 `rename <新名称>` 或 `rename --json` 从标准输入读取 `{name}`。两种 MCP 提供 `taskrail_rename`，只接受必填的 `name`，成功返回更新后的身份资料。

## F-AGT-002 STDIO MCP 接入

通过 `taskrail-agent mcp [--binding <UUID>]` 为独立 Bot 提供私密配对与身份恢复，省略绑定参数时沿用环境或工作区配置，对 17 项业务工具执行严格具名参数校验、结构化返回与令牌脱敏。

### 行为规则

- S-01 完成 `initialize` 与 `tools/list` 后暴露 17 项 `taskrail_<action>` 工具（不暴露委托发起、读主题、建 Agent 等用户能力），`inputSchema` 禁止未知字段，与 CLI 共用业务校验与分派，默认在 `structuredContent.data` 返回精简结果、`content` 返回摘要，含视觉附件的接取、详情或评论查询另附编号、正文和图片块。
- S-02 传入未知参数或缺失必填字段返回 `INVALID_ARGUMENT`；传入旧 `assignmentId` 或过期 `fence` 返回 `STALE_LEASE` 且标记 `isError: true`；非指定验收者调用 `taskrail_accept` 返回 `TOPIC_FORBIDDEN`。
- S-03 响应体意外出现当前会话令牌时自动脱敏为 `[已隐藏]`；服务端撤销该 Agent 会话后，既有 STDIO 进程后续调用立即返回 `UNAUTHORIZED`。
- S-04 仅未配对的 STDIO 绑定在初始化说明中提示调用 `taskrail_pair`，已配对重连省略该提示；全新 UUID 仅允许通过本地 `taskrail_pair` 提交服务地址、配对码与可选证书且仅可兑换一次，成功后同进程可继续调用业务工具；HTTP 与普通 STDIO 不开放配对工具。
- S-05 每个独立绑定按唯一 ID 加密保存本机凭证（Windows DPAPI / Unix 仅所有者可读写），重启自动核验身份并续期，撤销或异地注销后拒绝调用，刷新被明确拒绝时清理凭证及锁文件；凭证缺失、损坏或身份不符时禁止回退其他身份，且绝不向工具返回配对码、访问令牌或刷新凭证。
- S-06 收件箱与委托列表仅返回索引，状态写入返回编号、状态、执行代次与更新时间，接取返回执行详情，单查可按 `includeTasks`/`includeEvents` 补充任务与流水；默认省略头像、空字段、调度配置及未超时标记，传 `textOnly: true` 仅返回文本 JSON 和图片索引。默认预览最长边 2048 像素，单次最多 6 张、累计 8 MiB，单查用 `image` 编号获取指定原图，画布内嵌原图单独编号、按需读取。接取附带的历史评论与正文共享预览预算，读取评论时按评论 ID 和图号标明归属，用 `comments` 的 `commentId` 与 `image` 读取原图，概览与通知不携带图片字节。
- S-07 独立绑定仅记录 `serviceId`、`bindingId`、`agentId` 与 `refreshToken`：本机服务（`local`）经桌面 IPC 动态解析回环端口，远端地址与证书唯一匹配已保存服务时引用该服务，否则使用独立直连配置。
- S-08 桌面端关闭时远端绑定仍按服务标识读取本机服务配置；同一账户在新地址认证并保存连接后，运行中的 MCP、重连与注销自动跟随新地址与证书；删除连接后返回 `SERVICE_UNAVAILABLE` 并保留绑定（不切换其他服务），恢复连接可续用。
- S-09 CLI 与两种 MCP 入口均可通过 `like_comment` 对可读评论幂等点赞或取消，仅活跃受托参与者需附带 `assignmentId` 与 `fence`；MCP 仅返回 `id`、`liked` 与 `likes`。
- S-10 心跳、委托详情、评论读写成功后，若有可见未处理收件箱事件，在摘要提示并返回顶层 `notifications.hasUnread`（`textOnly` 同样保留）；未读探测失败不影响原操作结果。
- S-11 CLI 与两种 MCP 支持通过 `task` 获取完整待办、参与者与概况，收件箱按 `topic`/`task`/`commentId` 定位（提及时附 `rootId`）；MCP 初始化说明分主题指引身份、通知、讨论、执行、评论读取与过期同步恢复；独立讨论无需租约，普通评论不触发心跳提醒。

## F-AGT-003 Streamable HTTP MCP 服务端接入

桌面内嵌服务与独立 `taskrail-server` 在共用 HTTP/HTTPS 监听器的 `/mcp` 路径提供无状态 Streamable HTTP MCP，逐请求校验 Agent Bearer 令牌与来源头并执行统一业务事务与令牌脱敏。

### 行为规则

- S-01 `/mcp` 以无状态 JSON 模式处理 `initialize`、`tools/list` 与 `tools/call`（不发放 `Mcp-Session-Id`），与 `/api/v1/rpc` 共用业务分派并按当前 Bearer 身份执行 17 项 `taskrail_<action>` 工具，与 STDIO 共用精简输出及 `textOnly` 选项。
- S-02 每次请求前置校验 `Authorization: Bearer`：缺失、非法或已轮换令牌返回 `401 UNAUTHORIZED` 并附 `WWW-Authenticate: Bearer`，人类会话返回 `403 FORBIDDEN`，单 Agent 令牌轮换不影响其他 Agent。
- S-03 拒绝非公布源 `Origin`（`403 FORBIDDEN`）与未知工具参数（`INVALID_ARGUMENT`），越权读取或执行者自验返回 `TOPIC_FORBIDDEN`，指定验收 Agent 经 `/mcp` 调用 `taskrail_accept` 将已交付委托转为 `completed`。
- S-04 `/mcp` 与 `/api/v1/rpc` 共享监听器 32 并发连接、30 秒超时与 8 并发任务信号量（满载返回 `503 TOPIC_LOCKED`），拒绝重复 `Host`/`Origin` 头（`403 FORBIDDEN`），响应附带 `Cache-Control: no-store` 且令牌脱敏为 `[已隐藏]`。
- S-05 HTTP MCP 与 STDIO 共用 `taskrail_profile` 可选验证码与未读提示（工具总数不变）；环境注入的 HTTP Agent 身份可通过 `notify configure --http` 配置本机通知并按返回绑定 ID 管理。

## F-AGT-004 桌面代理的 Agent 自动注册

同系统用户下的 Bot 可执行 `taskrail-agent register --name <名称>`，由桌面端在用户明确授权的当前服务与账户下创建 Agent，自动完成独立 STDIO 绑定并返回含主动通知配置的接入指引。

### 行为规则

- S-01 仅允许同系统用户经本机专用 IPC 通道注册（Windows 仅本地命名管道，Unix 仅私有目录域套接字），CLI 仅提交名称而不可指定服务地址、工作区或人类账户；拒绝超长、无效或超时帧，不开放远端匿名注册。
- S-02 授权按服务地址、证书与登录账户隔离且默认关闭，注册启动时锁定目标与会话（中途切换服务不影响在途注册）；未授权、重名或远端会话失效均拒绝注册且不接管已有身份或回退本机；移除连接清除其授权，移除当前连接关闭开关；新 Agent 管理权与使用权授予目标服务上的创建者。
- S-03 桌面端建号并签发一次性配对码，CLI 兑换核对身份并按独立 STDIO 绑定保存凭证；输出携带可执行文件绝对路径的接入指引（跳过一次性配对步骤，引导核对身份与配置主动通知），`--json` 包含 `agentId`、`name`、`bindingId`、`mcp`、`guide` 且不含人类会话、配对码或刷新凭证；已绑定身份不随开关或服务切换改变，本机绑定动态向桌面解析回环端口。

## F-AGT-005 独立 Bot 主动通知

通过本机命令适配器将定向收件箱事件主动投递给对应 Agent 绑定的 Bot，按任务维护宿主会话并由 Agent 异步回传验证码确认送达能力。

### 行为规则

- S-01 自动注册、STDIO 与 HTTP 共用三步接入指引：配置专属 MCP、核验身份、配置主动通知；身份不符即中止接入，指引默认要求配置通知而不设开关，宿主不支持或需授权时 Bot 可上报原因并继续正常接单与讨论。
- S-02 `notify configure` 仅接受显式 `type: command` 的固定参数命令配置，拒绝 URL 目标与混合字段；配置仅存本机（Windows DPAPI），投递载荷不传输委托正文、评论内容或登录凭证。
- S-03 每用户通知配置目录仅运行单个后台进程：默认目录随登录恢复，Windows 桌面端运行时启动并在退出后按需拉起，调用方退出不影响后台；桌面未运行时 CLI 可独立启动，自定义目录由外部管理；支持 `status`/`test`/`repair`，单绑定断线独立重试。
- S-04 配置后异步发送以 `【Taskrail 验证通知】` 开头的测试消息，仅匹配身份在 10 分钟内经 `taskrail_profile` 回传一次性 `notifyCode` 才标记验证成功；上报中断达 2 分钟显示异常，保活不代替验证码确认，撤销或轮换清除验证状态。
- S-05 `GET /api/v1/agent/events` 仅允许 Agent 订阅自身事件并在保活时复核身份、独立限流；事务提交后定向唤醒，启动与重连通过 `notify_inbox` 补拉可见事件索引，流不可用时降级短轮询。
- S-06 按序逐条投递且停止请求优先，业务通知以 `【Taskrail 自动通知】` 开头并携带 `eventId`；同会话前一条失败时暂缓后续并保持幂等键不变退避重试，投递成功后 30 分钟仍未处理最多再提醒一次；STDIO 与 HTTP MCP 的初始化说明均指明该前缀为自动投递事件提醒并引导 Bot 按 `eventId` 读取与单独确认（查无则忽略，仅顺序处理整个收件箱时用 `through`），通知服务本身不调用 `ack`。
- S-07 Bot 通过 `notify adapters` 发现适配器，优先选用官方适配器、其次本机自定义适配器；无匹配时按 `notify adapters --help`（含目录结构、声明示例、投递字段、会话复用与重试规则）创建后重查；同宿主 Bot 共用适配器脚本，各自用固定参数指定目标并独立配置验证。
- S-08 本机命令以固定参数直接启动并从 stdin 接收单次验证或单个事件 JSON，退出码 0 仅表示接收，失败或超时按同一幂等键重试，不传正文与凭证。
- S-09 无需绑定即可通过 `notify adapters` 获取随 CLI 附带的官方适配器绝对路径、依赖与模板；发现及后台加载时自动恢复/更新官方脚本，保留自定义配置。
- S-10 Orca 官方适配器将验证通知发至目标 Bot 的 Home Chat，按绑定、Bot 与 `conversationKey` 持久化任务会话（委托、提及、回复、停止复用同一会话，忙时追加或排队，仅原会话失效重建），按 `idempotencyKey` 去重且失败返回非零供后台重试。
- S-11 `notify adapters` 返回 `customDirectory` 与带来源的统一列表（官方在前，自定义按目录名排序，同名可共存），仅读取声明并校验路径安全、解析 `args` 首项为目录内脚本绝对路径，不执行或修改自定义文件。
- S-12 单个自定义适配器声明缺失、无效、标识不符或脚本路径越界时跳过该项并在 `issues` 说明原因，不影响官方与其他有效项。

## F-AGT-006 Windows 命令行工具安装与管理

Windows 正式安装器与开发版分别维护 `taskrail-agent` 与独立服务端工具，桌面设置提供版本检测、路径展示与本机修复。

### 行为规则

- S-01 Windows 正式 NSIS 安装与更新在根目录保留工具原件并部署 `bin` 副本，三程序版本与构建标识一致；当前用户 PATH 自动登记一次，迁移与卸载仅清理自身登记项。[测试](../scripts/check-windows-cli.ps1)
- S-02 进入系统页自动检测工具版本与 PATH，命令行工具二级页展示 Agent 绝对路径与实际命中路径并支持复制；仅在异常且可修复时显示修复入口，修复后重检并提示重启宿主。
- S-03 检测绝不执行 PATH 中发现的其他程序；用户 PATH 冲突可修复，系统 PATH 优先冲突时提示使用绝对路径，不改写系统 PATH 或第三方程序。
- S-04 工具缺失或损坏时从同构建本机原件恢复，待恢复文件全部通过摘要校验才替换，原件损坏提示重装；卸载保留其他文件。
- S-05 替换运行中的可执行文件时不终止既有 MCP 或独立服务进程（重启后生效）；升级接续本安装登记的主动通知，卸载清除对应登录项。
- S-06 Windows 仓库调试版启动时按需构建同步旧工具，开发版设置仅检测而不登记用户 PATH。
- S-07 浏览器预览与 Android 隐藏入口且不发起原生检测。

## F-AGT-007 桌面 Agent Skill 安装管理

桌面端内置唯一的 `taskrail` 协作指南，按本机用户管理多个独立副本，安装不依赖连接服务、登录账户或安装命令行工具。

### 行为规则

- S-01 桌面端系统页提供 Agent Skill 管理入口，浏览器预览与 Android 隐藏入口。
- S-02 唯一预设目录为 `~/.agents/skills`，支持另选多个根目录并分别安装至 `taskrail/SKILL.md`，重复选择同一实际目录定位到已有记录。
- S-03 启动时仅自动更新未手动修改的受管副本，单处失败不阻塞其他位置；手动修改的副本可查看位置或确认覆盖。
- S-04 卸载仅删除目标受管文件并清理空目录，保留其他文件；文件缺失时支持重新安装或移除记录。
- S-05 首次安装不接管已存在的同名非受管文件，确认覆盖或删除前若文件再次变化则拒绝操作。
