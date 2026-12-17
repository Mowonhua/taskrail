# Agent 接入

> 模块职责：桌面端管理本机 Skill 和命令行工具，外部 Agent 宿主通过 CLI 与两种 MCP 接入，后台服务向独立 Bot 投递定向通知。身份授权与委托内核分别见 auth.md 和 assignments.md。

## F-AGT-001 Agent 命令行与工作区连接管理

桌面端提供 `taskrail-agent` 命令行入口，支持环境变量注入（`TASKRAIL_AGENT_URL`、`TASKRAIL_AGENT_TOKEN` 及可选 `TASKRAIL_AGENT_CERTIFICATE`）与按工作区及服务源隔离的本机连接绑定（`connect`、`disconnect`），在验证 Agent 身份、固定局域网 HTTPS 证书并拒绝重定向的前提下，通过 `--json` 标准输入调用 16 项定向委托与评论操作并对响应中的令牌脱敏。

创建提交：63d7aa2

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-AUTH-003, F-AGT-002, F-ASN-002, F-ASN-005 |
| 触发 | F-AGT-005 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src-tauri/src/bin/taskrail-agent.rs::main |
| 主入口 | src-tauri/src/agent_cli.rs::run |
| 关键实现 | src-tauri/src/agent_cli.rs::command |
| 关键实现 | src-tauri/src/agent_cli.rs::run_command |
| 关键实现 | src-tauri/src/agent_cli/register.rs::unregister |
| 关键实现 | src-tauri/src/agent_cli/binding.rs::BoundAgent.unregister |
| 关键实现 | src-tauri/src/agent_cli/client.rs::service_url |
| 关键实现 | src-tauri/src/agent_cli/client.rs::RpcClient |
| 关键实现 | src-tauri/src/agent_cli/client.rs::PinnedCertificate |
| 关键实现 | src-tauri/src/agent_cli/workspace.rs::WorkspaceConnection |
| 关键实现 | src-tauri/src/agent_cli/workspace.rs::resolve_store |
| 关键实现 | src-tauri/src/agent_tools.rs::ACTIONS |
| 关键实现 | src-tauri/src/agent_tools.rs::Action |
| 关键实现 | src-tauri/src/agent_tools.rs::redact_secret |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | `connect` 从标准输入管道读取令牌并验证 Agent 身份，按规范化工作区路径与服务源分别持久化到外部配置目录。绑定仅保存服务标识、Agent ID 和令牌，直连服务地址和证书保存在独立的服务配置中，stdout 仅输出 `Profile` 且不回显令牌；访问未绑定该服务的工作区时返回 `AGENT_CONFIG_ERROR` | src-tauri/tests/agent_entrypoints.rs::cli_and_stdio_share_operations_and_bindings_are_scoped |
| S-02 | 正常 | 顶层 `--help` 列出命令和用途。子命令的 `--help` 说明参数和 `--json` 用法。`comments --help` 另列自动选取模式的条件、排序规则和分页限制。命令行调用 16 项 Agent 操作（含真实独立服务下的 `task`、`comments`、`inbox`、`ack`、`claim`、`deliver`、`resume`、`like_comment`、`heartbeat` 与 `accept`），成功在 stdout 输出原始 RPC 数据；`resume` 后递增 `fence`，使用旧 `fence` 发送心跳返回 `STALE_LEASE` | src-tauri/tests/agent_entrypoints.rs::invited_agent_reads_discussion_and_recovers_expired_sync, src-tauri/tests/agent_entrypoints.rs::cli_and_stdio_share_operations_and_bindings_are_scoped, src-tauri/tests/agent_entrypoints.rs::merged_service_preserves_assignment_scope_at_all_entrypoints |
| S-03 | 约束 | 环境变量模式向非 Agent 会话返回 `FORBIDDEN`；连接局域网 HTTPS 时先校验固定证书 DER 精确匹配与证书链，不匹配者在发出令牌前即以 `CONNECTION_FAILED` 中止，匹配者放行；服务端返回 HTTP 重定向时以 `UNEXPECTED_REDIRECT` 拒绝且不跟随 | src-tauri/tests/agent_entrypoints.rs::http_mcp_revalidates_the_bearer_for_every_request, src-tauri/tests/agent_entrypoints.rs::cli_refuses_redirects_and_validates_the_lan_certificate_before_sending_the_token |
| S-04 | 边界 | `disconnect` 移除本机绑定并返回 `null`；`TASKRAIL_AGENT_CONFIG_DIR` 拒绝含 `..` 或位于 Git 工作树内的路径；`connect` 拒绝交互式终端输入；设置 `TASKRAIL_AGENT_TOKEN` 时禁止同时使用 `--url`、`connect` 或 `disconnect`；服务端返回与绑定不符的 Agent ID 时返回 `AGENT_IDENTITY_MISMATCH` | - |
| S-05 | 正常 | `taskrail-agent unregister --binding <UUID>` 仅使用已配对的本机绑定注销自身，不使用环境会话或工作区。桌面端更换回环端口后仍可用原绑定注销并释放名称。成功后清理对应凭证，返回仅移除该绑定 MCP 配置的指引；`--json` 包含 `agentId`、`bindingId`、`unregistered`、`credentialsRemoved`、`guide`。命令不写宿主配置，也不新增 MCP 工具 | src-tauri/tests/agent_entrypoints.rs::stdio_pairing_is_private_to_each_binding, src-tauri/src/topics/client/vault/registration/tests.rs::paired_binding_follows_desktop_restart_and_releases_name |

## F-AGT-002 STDIO MCP 接入

桌面端 `taskrail-agent mcp --binding <UUID>` 为独立 Bot 配对并恢复身份。省略绑定参数时沿用环境变量或工作区连接配置。两种方式均对 16 项业务工具执行严格具名参数校验、身份校验、结构化返回与令牌脱敏。

创建提交：63d7aa2

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-AGT-001, F-AGT-004, F-AUTH-001 |
| 依赖 | F-AUTH-003, F-ASN-002, F-ASN-005, F-AGT-005, F-AGT-006 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src-tauri/src/agent_cli.rs::run_command |
| 关键实现 | src-tauri/src/agent_mcp.rs::ToolServer |
| 关键实现 | src-tauri/src/agent_mcp.rs::ToolServer.initialize |
| 关键实现 | src-tauri/src/agent_cli/binding.rs::BoundAgent |
| 关键实现 | src-tauri/src/agent_cli/service.rs::Address.resolve |
| 关键实现 | src-tauri/src/topics/client/vault.rs::agent_services |
| 关键实现 | src-tauri/src/agent_tools.rs::ACTIONS |
| 关键实现 | src-tauri/src/agent_tools.rs::Action.tool |
| 关键实现 | src-tauri/src/agent_tools.rs::Action.request |
| 关键实现 | src-tauri/src/agent_tools.rs::redact_secret |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 宿主完成 `initialize` 与 `tools/list` 后获取 16 项 `taskrail_<action>` 工具（不包含 `taskrail_delegate`、`taskrail_read_topic`、`taskrail_create_agent` 等非 Agent 能力），`inputSchema` 禁止未知字段，工具调用与 CLI 共用业务参数校验和分派，默认在 `structuredContent.data` 返回精简结果，`content` 仅给摘要 | src-tauri/tests/agent_entrypoints.rs::cli_and_stdio_share_operations_and_bindings_are_scoped |
| S-02 | 约束 | 传入未知参数或缺失 `post_comment` 必填 `assignmentId`/`fence` 返回 `INVALID_ARGUMENT`；传入旧 `assignmentId` 或过期 `fence` 返回 `STALE_LEASE` 且 `isError` 为 `true`；非指定验收者调用 `taskrail_accept` 返回 `TOPIC_FORBIDDEN` | src-tauri/tests/agent_entrypoints.rs::cli_and_stdio_share_operations_and_bindings_are_scoped, src-tauri/tests/agent_entrypoints.rs::merged_service_preserves_assignment_scope_at_all_entrypoints |
| S-03 | 异常 | 响应体中意外回显当前会话令牌时自动替换为 `[已隐藏]`；管理员在服务端撤销该 Agent 会话后，已建立的 STDIO MCP 进程后续工具调用返回 `UNAUTHORIZED` | src-tauri/tests/agent_entrypoints.rs::cli_and_stdio_share_operations_and_bindings_are_scoped |
| S-04 | 正常 | 仅未配对的 STDIO 绑定在初始化时提示调用 `taskrail_pair`。已配对的绑定重连时省略配对提示。全新 UUID 只允许通过本地 `taskrail_pair` 提交根地址、配对码和可选证书。匹配的凭证只能兑换一次，返回 Agent 信息，同一进程可继续调用业务工具。HTTP 和普通 STDIO 不开放配对工具 | src-tauri/tests/agent_entrypoints.rs::stdio_pairing_is_private_to_each_binding |
| S-05 | 约束 | 每个进程按唯一绑定 ID 选择 `stdio` 下的文件，Windows 以当前用户 DPAPI 加密，其他桌面系统仅所有者可读写。重启后校验身份并自动续期，撤销或异地注销后拒绝调用。刷新遭明确拒绝时清理对应凭证；凭证移除后在持有排他锁时清理锁文件。缺失、损坏或身份不符时禁止回退到其他身份，不向工具返回配对码、访问令牌或刷新凭证 | src-tauri/tests/agent_entrypoints.rs::stdio_pairing_is_private_to_each_binding |
| S-06 | 正常 | 收件箱和委托列表只返回索引，状态写入返回编号、状态、执行代和更新时间。接取直接返回执行详情，单查可用 `includeTasks`、`includeEvents` 补充任务编号和流水。默认保留最近事件的原因，省略头像、空字段、调度配置及未超时标记。传 `textOnly: true` 只返回文本 JSON | src-tauri/tests/agent_entrypoints.rs::merged_service_preserves_assignment_scope_at_all_entrypoints, src-tauri/tests/agent_entrypoints.rs::cli_and_stdio_share_operations_and_bindings_are_scoped |
| S-07 | 边界 | 独立绑定仅保存 `serviceId`、`bindingId`、`agentId` 和 `refreshToken`。本机服务标识为 `local`，通过桌面 IPC 获取当前端口。手动配对时按绑定 ID 与 Agent ID 核对本机归属，远端地址与证书唯一匹配已保存的服务时引用该服务，否则使用独立直连配置 | src-tauri/src/topics/client/vault/registration/tests.rs::paired_binding_follows_desktop_restart_and_releases_name, src-tauri/tests/agent_entrypoints.rs::stdio_pairing_is_private_to_each_binding |
| S-08 | 正常 | 桌面端关闭时，远程绑定仍按服务标识读取本机服务配置。原服务同一账户在新地址认证并保存连接后，运行中的 MCP、重连和注销均使用新地址及对应证书。删除该连接后返回 `SERVICE_UNAVAILABLE`，保留绑定，不切换到其他服务；恢复连接后可以续用 | src-tauri/src/topics/client/vault/registration/tests.rs::remote_binding_tracks_authenticated_service_without_desktop |
| S-09 | 正常 | CLI 与两种 MCP 入口通过 `like_comment` 对可读评论幂等点赞和取消，携带评论 ID、布尔值 `liked`，仅活跃受托参与者需附当前 `assignmentId` 和 `fence`。MCP 仅返回 `id`、`liked` 和 `likes` | src-tauri/tests/agent_entrypoints.rs::merged_service_preserves_assignment_scope_at_all_entrypoints |
| S-10 | 正常 | 心跳、委托详情、评论读取及发布成功后，若有可见未处理事件，在摘要提示并返回顶层 `notifications.hasUnread`，纯文本 JSON 保留同一字段。提示查询失败不影响原操作结果 | src-tauri/tests/agent_entrypoints.rs::merged_service_preserves_assignment_scope_at_all_entrypoints, src-tauri/tests/agent_entrypoints.rs::notify_verifies_retries_and_wakes_without_consuming_the_inbox |
| S-11 | 正常 | CLI 与两种 MCP 可通过 task 获取完整待办、参与者及概况。Agent 收件箱以 topic、task、commentId 定位，提及时附 rootId。MCP 初始化说明按身份、通知、讨论、执行和返回格式分段。`comments` 工具说明各模式的参数、续读方式和同步失效后的查询方式。独立讨论无需租约。普通评论不触发心跳提醒 | src-tauri/tests/agent_entrypoints.rs::invited_agent_reads_discussion_and_recovers_expired_sync, src-tauri/tests/agent_entrypoints.rs::notify_verifies_retries_and_wakes_without_consuming_the_inbox, src-tauri/tests/agent_entrypoints.rs::cli_and_stdio_share_operations_and_bindings_are_scoped |

## F-AGT-003 Streamable HTTP MCP 服务端接入

桌面内嵌服务与独立 `taskrail-server` 在共用 HTTP/HTTPS 监听器的精确路径 `/mcp` 挂载无状态 `McpService`，按每次请求核验 Agent Bearer 会话与来源头，将 16 项 `taskrail_<action>` 工具分派到统一 `Backend::dispatch` 业务事务，并在响应中附加 `Cache-Control: no-store` 与令牌脱敏。

创建提交：b3e3820

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-ASN-002, F-ASN-005, F-AGT-005 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src-tauri/src/topics/server/http.rs::handle |
| 主入口 | src-tauri/src/agent_mcp.rs::McpService.handle |
| 关键实现 | src-tauri/src/agent_mcp.rs::McpService |
| 关键实现 | src-tauri/src/agent_mcp.rs::McpService.new |
| 关键实现 | src-tauri/src/agent_mcp.rs::ToolServer |
| 关键实现 | src-tauri/src/topics/server/http.rs::Backend.mcp |
| 关键实现 | src-tauri/src/topics/server/http.rs::Backend.dispatch |
| 关键实现 | src-tauri/src/topics/server/http.rs::serve |
| 关键实现 | src-tauri/src/agent_tools.rs::ACTIONS |
| 关键实现 | src-tauri/src/agent_tools.rs::redact_secret |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | `/mcp` 以无状态 JSON 模式处理 `initialize`、`tools/list` 与 `tools/call`，不发放 `Mcp-Session-Id`，通过与 `/api/v1/rpc` 相同的业务分派按当前 Bearer 身份执行 16 项 `taskrail_<action>` 工具，与 STDIO 共用精简结果及 `textOnly` 选项 | src-tauri/tests/agent_entrypoints.rs::http_mcp_revalidates_the_bearer_for_every_request, src-tauri/tests/agent_entrypoints.rs::merged_service_preserves_assignment_scope_at_all_entrypoints |
| S-02 | 约束 | 每次请求前置校验 `Authorization: Bearer` 会话：缺失、格式非法或已轮换令牌返回 `401 UNAUTHORIZED` 并带 `WWW-Authenticate: Bearer`；人类用户会话返回 `403 FORBIDDEN`；单个 Agent 令牌轮换不影响其他 Agent 会话 | src-tauri/tests/agent_entrypoints.rs::http_mcp_revalidates_the_bearer_for_every_request |
| S-03 | 约束 | 拒绝非公布源的 `Origin` 请求并返回 `403 FORBIDDEN`；拒绝工具未知参数返回 `INVALID_ARGUMENT`；越权读取或执行者自验收返回 `TOPIC_FORBIDDEN`，指定验收 Agent 经 `/mcp` 调用 `taskrail_accept` 成功将已交付委托转为 `completed` | src-tauri/tests/agent_entrypoints.rs::http_mcp_revalidates_the_bearer_for_every_request, src-tauri/tests/agent_entrypoints.rs::merged_service_preserves_assignment_scope_at_all_entrypoints |
| S-04 | 边界 | `/mcp` 与 `/api/v1/rpc` 共享监听器 32 并发连接、30 秒超时与 8 并发任务信号量（满载返回 `503 TOPIC_LOCKED`），拒绝重复 `Host` 或 `Origin` 头（`403 FORBIDDEN`），响应附带 `Cache-Control: no-store` 且对响应体中的会话令牌脱敏为 `[已隐藏]` | - |
| S-05 | 正常 | HTTP MCP 与 STDIO 共用 `taskrail_profile` 可选验证码和未读提示，工具总数保持不变。使用环境注入的 HTTP Agent 身份执行 `notify configure --http`，后续按返回的本机通知绑定 ID 管理 | - |

## F-AGT-004 桌面代理的 Agent 自动注册

运行在同一系统用户下的 Bot 可执行 `taskrail-agent register --name <名称>`，由桌面程序使用用户明确选中的服务和账户创建 Agent。注册成功后自动建立独立的 STDIO 身份绑定并返回 MCP 接入指引。

创建提交：70ad5d3

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-AUTH-001, F-AUTH-003, F-SYN-002, F-AGT-002, F-AGT-005 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src-tauri/src/agent_cli/register.rs::register |
| 关键实现 | src-tauri/src/agent_cli/register.rs::finish |
| 关键实现 | src-tauri/src/agent_cli/register.rs::registration_guide |
| 关键实现 | src/lib/collaboration/agent-guide.json::steps |
| 关键实现 | src-tauri/src/registration_ipc.rs::serve |
| 关键实现 | src-tauri/src/registration_ipc.rs::request |
| 关键实现 | src-tauri/src/topics/client/vault/registration.rs::handle |
| 关键实现 | src-tauri/src/topics/client/vault/registration.rs::Target.register |
| 关键实现 | src-tauri/src/topics/client/vault/registration.rs::Vault.set_registration |
| 关键实现 | src-tauri/src/topics/client/vault.rs::Snapshot.replace_connections |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 约束 | 同一系统用户通过本机专用通道注册，CLI 只提供名称，不可指定服务地址、工作区或人类账户。Windows 仅使用本地命名管道，Unix 使用私有目录下的域套接字。拒绝超长、无效或超时请求，不开放远端匿名注册接口 | src-tauri/src/registration_ipc/windows.rs::accepts_only_local_named_pipe_paths, src-tauri/src/registration_ipc/unix.rs::rejects_shared_and_symlinked_socket_directories, src-tauri/src/registration_ipc.rs::rejects_oversized_and_invalid_frames_without_passing_them_to_the_handler, src-tauri/src/registration_ipc.rs::times_out_partial_frames_and_stalled_handlers, src-tauri/src/topics/client/vault/registration/tests.rs::local_registration_exchanges_a_private_ticket_over_the_user_pipe |
| S-02 | 约束 | 授权按服务地址、证书与登录账户隔离，初始关闭。注册开始时固定目标和会话，切换服务不影响在途注册。未授权、重名或远端会话失效时拒绝注册，不接管已有身份或回退到本机。移除连接时清除其授权，移除当前连接时关闭自动注册。新账号的管理权和使用权授予目标服务上的创建者 | src-tauri/src/topics/client/vault/registration/tests.rs::desktop_scope_is_persistent_and_never_falls_back_on_remote_failure |
| S-03 | 正常 | 桌面代理建号、签发一次性配对码，CLI 兑换并核对 Agent 身份，沿用独立绑定的本机凭证保管与刷新方式。默认输出携带可执行文件绝对路径的接入指引。已配对的 Bot 跳过一次性配对步骤，按与界面复制相同的模板核对身份、配置主动通知并异步验证，`--json` 输出 `agentId`、`name`、`bindingId`、`mcp`、`guide`，不含人类会话、配对码或刷新凭证。已绑定身份不随开关或服务选择改变，自动注册的本机绑定重新向桌面程序解析回环端口 | src-tauri/src/topics/client/vault/registration/tests.rs::local_registration_exchanges_a_private_ticket_over_the_user_pipe, src-tauri/src/topics/client/vault/registration/tests.rs::desktop_scope_is_persistent_and_never_falls_back_on_remote_failure |

## F-AGT-005 独立 Bot 主动通知

通过本地自定义命令将定向收件箱事件通知给当前 Agent 绑定的 Bot。命令适配器按任务维护宿主会话，Taskrail 按 Agent 身份确认送达与处理状态。

创建提交：6f49cc9

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-AUTH-003, F-ASN-002, F-AGT-001 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src-tauri/src/agent_cli/notify.rs::run |
| 关键实现 | src-tauri/src/agent_cli/notify.rs::command |
| 关键实现 | src-tauri/src/agent_cli/notify/adapters.rs::list |
| 关键实现 | src-tauri/src/agent_cli/notify/adapters/custom.rs::read |
| 关键实现 | src-tauri/src/agent_cli/notify/adapters.rs::refresh |
| 关键实现 | src-tauri/src/agent_cli/notify/adapters/orca.mjs::deliver |
| 关键实现 | src/lib/collaboration/AgentMcpPanel.svelte::guide |
| 关键实现 | src/lib/collaboration/agent-guide.json::steps |
| 关键实现 | src-tauri/src/agent_cli/notify/daemon.rs::listen |
| 关键实现 | src-tauri/src/agent_cli/notify/daemon.rs::deliver |
| 关键实现 | src-tauri/src/agent_cli/notify/startup.rs::ensure |
| 关键实现 | src-tauri/src/agent_cli/notify/startup.rs::ensure_desktop |
| 关键实现 | src-tauri/src/agent_cli/notify/startup.rs::supervise |
| 关键实现 | src-tauri/src/cli_tools.rs::notification_agent |
| 关键实现 | src-tauri/src/agent_cli/notify/store.rs::Config |
| 关键实现 | src-tauri/src/agent_cli/notify/target.rs::Adapter.send |
| 关键实现 | src-tauri/src/agent_cli/notify/daemon.rs::Event.payload |
| 关键实现 | src-tauri/src/topics/server/events.rs::Events.run |
| 关键实现 | src-tauri/src/topics/notifications.rs::TopicAccess.notify_confirm |
| 关键实现 | src-tauri/src/topics/comments.rs::Work.notify_inbox |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 自动注册、STDIO 和 HTTP 共用三步接入指引。Bot 依次配置专属 MCP、核验身份、配置主动通知。身份不符时停止接入。指引默认要求 Bot 配置主动通知，不提供开关。宿主需要授权或不支持主动通知时，Bot 可上报原因并继续接取、讨论和交付。MCP 在初始化时提供收件箱操作说明 | src-tauri/src/topics/client/vault/registration/tests.rs::local_registration_exchanges_a_private_ticket_over_the_user_pipe, src/lib/collaboration/panels.spec.ts::Agent 管理 > 新建后可直接复制一次性指引并附同机 Windows 备用路径, src/lib/collaboration/panels.spec.ts::Agent 管理 > 新建个体\，轮换并吊销凭证\，为用户单独授予管理权, src-tauri/tests/agent_entrypoints.rs::invited_agent_reads_discussion_and_recovers_expired_sync |
| S-02 | 约束 | `notify configure` 仅接受指定 type 为 command 的命令配置，拒绝 URL 目标和混合字段。配置仅存本机，Windows 使用 DPAPI。通知不传输委托正文、评论内容或登录凭证 | src-tauri/src/agent_cli/notify/target.rs::tests::command_requires_explicit_type_and_fixed_arguments, src-tauri/tests/agent_entrypoints.rs::command_adapter_routes_task_events_and_retries_without_cross_ack |
| S-03 | 正常 | 每个用户的通知配置目录仅运行一个后台进程。默认目录随登录恢复，Windows 桌面端运行时负责启动并在进程退出后按需恢复，调用方退出不影响后台。桌面端未运行时 CLI 可独立启动，自定义目录由外部管理。支持 `status`、`test` 和 `repair`，单个绑定断线独立重试 | src-tauri/src/agent_cli/notify/startup.rs::tests::desktop_keeps_the_lock_after_the_request_and_recovers_only_valid_targets, src-tauri/tests/agent_entrypoints.rs::notify_verifies_retries_and_wakes_without_consuming_the_inbox |
| S-04 | 正常 | 配置后异步发送以 `【Taskrail 验证通知】` 开头的测试消息。仅匹配身份在十分钟内通过 `taskrail_profile` 回传一次性 `notifyCode` 后才标记验证成功。上报中断达两分钟后显示异常，保活恢复不代替验证码确认，撤销或轮换清除验证状态 | src-tauri/src/topics/tests/agent_bindings.rs::notifications_require_a_fresh_single_use_code_for_the_current_agent, src-tauri/tests/agent_entrypoints.rs::notify_verifies_retries_and_wakes_without_consuming_the_inbox |
| S-05 | 正常 | `GET /api/v1/agent/events` 只允许 Agent 订阅自身事件，保活时复核身份，独立限制流连接数。提交后定向唤醒，启动与重连时通过 `notify_inbox` 补拉可见事件索引，流不可用时短轮询 | src-tauri/src/topics/server/tests.rs::agent_events_recheck_sessions_and_wake_only_the_recipient_after_commit, src-tauri/src/topics/tests/assignments.rs::explicit_mentions_deliver_one_floor_and_replies_only_one_message |
| S-06 | 边界 | 逐条投递，停止请求优先。业务通知以 `【Taskrail 自动通知】` 开头，后接事件提示和事件编号（如 `eventId 为 23。`）。同一会话前一条失败时暂缓后续投递，失败退避重试时保持该条幂等键不变。投递成功后记录事件，重测保留记录，30 分钟仍未处理时最多再提醒一次。STDIO 和 HTTP MCP 的 `instructions` 说明该前缀表示自动投递的事件提醒，并指引 Bot 按 `eventId` 读取单条事件，查无事件时忽略，处理后按同一编号单独确认。仅顺序处理整个收件箱时使用 `through` 累计确认。通知服务不调用 `ack` | src-tauri/tests/agent_entrypoints.rs::notify_verifies_retries_and_wakes_without_consuming_the_inbox, src-tauri/tests/agent_entrypoints.rs::command_adapter_routes_task_events_and_retries_without_cross_ack, src-tauri/tests/agent_entrypoints.rs::invited_agent_reads_discussion_and_recovers_expired_sync |
| S-07 | 正常 | Bot 运行 `notify adapters`，优先选用匹配宿主的官方适配器，其次选用可信的本机适配器。若无匹配项，Bot 探测宿主能力，按 `notify adapters --help` 创建适配器后重新查询。帮助提供目录结构、声明示例、投递字段、会话复用和重试规则。同一宿主的 Bot 共用脚本。每个 Bot 用固定参数指定投递目标，单独配置并验证通知 | src-tauri/src/topics/client/vault/registration/tests.rs::local_registration_exchanges_a_private_ticket_over_the_user_pipe, src/lib/collaboration/panels.spec.ts::Agent 管理 > 新建后可直接复制一次性指引并附同机 Windows 备用路径, src/lib/collaboration/panels.spec.ts::Agent 管理 > 新建个体\，轮换并吊销凭证\，为用户单独授予管理权, src-tauri/tests/agent_entrypoints.rs::custom_adapter_discovery_is_local_and_isolates_invalid_manifests |
| S-08 | 正常 | 本地命令以固定参数直接启动，从标准输入接收单次验证或单个事件 JSON。退出成功仅表示接收，失败或超时以相同幂等键重试，不传正文和凭证。验证仍由目标 Bot 异步完成 | src-tauri/src/agent_cli/notify/target.rs::tests::command_requires_explicit_type_and_fixed_arguments, src-tauri/tests/agent_entrypoints.rs::command_adapter_routes_task_events_and_retries_without_cross_ack |
| S-09 | 正常 | 无需绑定即可用 `notify adapters` 获取随 CLI 提供的官方脚本绝对路径、依赖与配置模板。发现时和通知后台加载对应绑定时恢复或更新脚本，保留自定义命令配置 | src-tauri/tests/agent_entrypoints.rs::official_orca_adapter_is_shared_and_routes_by_bot_and_binding, src-tauri/src/agent_cli/notify/adapters.rs::tests::refresh_only_restores_the_bundled_script |
| S-10 | 正常 | Orca 官方适配器将验证通知发送至指定 Bot 的 Home Chat。按绑定、Bot 和 conversationKey 持久化任务会话，委托、提及、回复和停止复用同一会话，忙时优先追加或排队，仅原会话失效时重建。按 idempotencyKey 去重，发送失败返回非零供后台重试 | src-tauri/tests/agent_entrypoints.rs::official_orca_adapter_is_shared_and_routes_by_bot_and_binding |
| S-11 | 正常 | `notify adapters` 返回当前配置下的 customDirectory 和带来源的统一列表。官方在前，自定义按目录名排序，同名可共存。只读声明并检查路径，将 args 首项解析为目录内脚本的绝对路径，不执行脚本、不改自定义文件 | src-tauri/tests/agent_entrypoints.rs::custom_adapter_discovery_is_local_and_isolates_invalid_manifests, src-tauri/tests/agent_entrypoints.rs::command_adapter_routes_task_events_and_retries_without_cross_ack |
| S-12 | 异常 | 单个自定义目录的声明缺失、无效、标识不符或脚本路径越界时，跳过该项并在 issues 中说明原因，不影响官方和其他有效项 | src-tauri/tests/agent_entrypoints.rs::custom_adapter_discovery_is_local_and_isolates_invalid_manifests |

## F-AGT-006 Windows 命令行工具安装与管理

Windows 安装器和开发版分别维护 Agent 与独立服务端工具。桌面设置显示当前构建、工具状态和 Agent 路径，提供本机修复。

创建提交：8ba4143

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-AGT-001 |
| 触发 | F-AGT-005 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src/lib/SystemSettings.svelte::<module> |
| 主入口 | src-tauri/installer/cli.nsh::<module> |
| 主入口 | src-tauri/src/main.rs::main |
| 关键实现 | src-tauri/build.rs::emit_build_id |
| 关键实现 | src-tauri/src/dev_sync.rs::sync_tools |
| 关键实现 | src-tauri/src/cli_tools.rs::installer |
| 关键实现 | src-tauri/src/cli_tools.rs::cli_status |
| 关键实现 | src-tauri/src/cli_tools.rs::cli_repair |
| 关键实现 | src-tauri/src/cli_tools.rs::cli_agent_path |
| 关键实现 | src-tauri/src/cli_tools/files.rs::Manifest.restore |
| 关键实现 | src-tauri/src/cli_tools/path.rs::Environment.change |
| 关键实现 | src-tauri/src/cli_tools/path.rs::Environment.search |
| 关键实现 | src-tauri/src/cli_tools/path.rs::Environment.notification |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | Windows 正式 NSIS 安装和更新在根目录保留两个工具原件，部署 bin 副本，三程序版本及构建标识一致。当前用户 PATH 自动登记一次，迁移和卸载仅清理自己登记的路径 | scripts/check-windows-cli.ps1::<module>, src-tauri/src/cli_tools/path.rs::tests::manages_only_its_own_entry_and_preserves_expandable_path |
| S-02 | 正常 | 系统页按更新、命令行工具、Agent Skill、数据备份的顺序显示带图标的入口。进入系统页时自动检测工具版本和 PATH。二级页面显示 Agent 的绝对路径和实际命中路径，支持复制。修复仅在异常且可修复时显示，完成后重检并提示重启宿主 | src/lib/session/app-integration.test.ts::命令行工具设置 > 自动检测正式版\，展示冲突路径并按需修复 |
| S-03 | 约束 | 检测不运行 PATH 中找到的其他程序。用户路径优先级可修复，系统路径优先冲突时提示使用绝对路径，保留系统 PATH 和第三方程序 | src-tauri/src/cli_tools/path.rs::tests::resolves_path_without_running_untrusted_tools |
| S-04 | 异常 | 工具缺失或损坏时从同构建的本机原件恢复。待恢复文件全部通过摘要校验才替换，原件损坏提示重装。卸载保留其他文件 | src-tauri/src/cli_tools/files.rs::tests::restore_verifies_both_sources_and_preserves_other_files |
| S-05 | 边界 | 更换运行中的程序时保留现有 MCP 和独立服务进程，重启后使用新版。升级接续本安装登记的主动通知，卸载清除对应登录项 | src-tauri/src/cli_tools/files.rs::tests::replaces_running_image_without_terminating_process, src-tauri/src/cli_tools/path.rs::tests::login_changes_only_for_the_installed_agent |
| S-06 | 正常 | Windows 仓库内调试版 GUI 启动时按需构建并替换旧工具，开发版设置只检测，不登记用户 PATH | src/lib/session/app-integration.test.ts::命令行工具设置 > 开发版即使缺少二进制也只检测 |
| S-07 | 约束 | 浏览器和 Android 隐藏入口，不发起原生检测 | src/lib/session/app-integration.test.ts::命令行工具设置 > Windows 浏览器 隐藏入口且不检测, src/lib/session/app-integration.test.ts::命令行工具设置 > Android 应用 隐藏入口且不检测 |

## F-AGT-007 桌面 Agent Skill 安装管理

桌面端内置唯一的 taskrail 协作指南，按本机用户管理多个独立副本。安装无需连接服务、登录账户或安装命令行工具。

创建提交：2e9f93a

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src/lib/AgentSkill.svelte::<module> |
| 主入口 | src-tauri/src/agent_skill.rs::agent_skill |
| 关键实现 | src-tauri/src/agent_skill.rs::Installs.install |
| 关键实现 | src-tauri/src/agent_skill.rs::Installs.refresh |
| 关键实现 | src-tauri/src/agent_skill.rs::Installs.uninstall |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 设置的系统页提供 Agent Skill 入口，浏览器和 Android 隐藏入口 | src/lib/session/app-integration.test.ts::命令行工具设置 > 从系统页安装多处 Skill 并确认覆盖本地修改, src/lib/session/app-integration.test.ts::命令行工具设置 > Windows 浏览器 隐藏入口且不检测, src/lib/session/app-integration.test.ts::命令行工具设置 > Android 应用 隐藏入口且不检测 |
| S-02 | 正常 | 唯一预设为 ~/.agents/skills，可另选多个根目录，安装到各自的 taskrail/SKILL.md。重复选择同一实际目录定位到已有记录 | src-tauri/src/agent_skill.rs::tests::manages_independent_copies_and_missing_files, src/lib/session/app-integration.test.ts::命令行工具设置 > 从系统页安装多处 Skill 并确认覆盖本地修改 |
| S-03 | 正常 | 启动时仅更新未修改的受管副本。某处失败不阻止其他位置更新。手动修改的文件可查看位置或确认覆盖 | src-tauri/src/agent_skill.rs::tests::refresh_skips_modified_and_unavailable_copies, src/lib/session/app-integration.test.ts::命令行工具设置 > 从系统页安装多处 Skill 并确认覆盖本地修改 |
| S-04 | 边界 | 卸载只删除目标受管文件并清理空目录，保留其他文件。文件缺失可重新安装或移除记录 | src-tauri/src/agent_skill.rs::tests::manages_independent_copies_and_missing_files |
| S-05 | 约束 | 首次安装不接管已有同名文件，确认后文件又发生变化时拒绝覆盖或删除 | src-tauri/src/agent_skill.rs::tests::rejects_unmanaged_files_and_stale_confirmations |
