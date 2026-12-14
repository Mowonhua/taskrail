# Agent 接入

> 模块职责：外部 Agent 宿主经桌面命令行、工作区连接管理、STDIO MCP 与 Streamable HTTP MCP 接入 Taskrail 服务，不包含 Agent 授权模型、委托内核及编辑器界面。

## F-AGT-001 Agent 命令行与工作区连接管理

桌面端提供 `taskrail-agent` 命令行入口，支持环境变量注入（`TASKRAIL_AGENT_URL`、`TASKRAIL_AGENT_TOKEN` 及可选 `TASKRAIL_AGENT_CERTIFICATE`）与按工作区及服务源隔离的本机连接绑定（`connect`、`disconnect`），在验证 Agent 身份、固定局域网 HTTPS 证书并拒绝重定向的前提下，通过 `--json` 标准输入调用 14 项定向委托与评论操作并对响应中的令牌脱敏。

创建提交：63d7aa2

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src-tauri/src/bin/taskrail-agent.rs::main |
| 主入口 | src-tauri/src/agent_cli.rs::run |
| 关键实现 | src-tauri/src/agent_cli.rs::command |
| 关键实现 | src-tauri/src/agent_cli.rs::run_command |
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
| S-01 | 正常 | `connect` 从标准输入管道读取令牌并验证 Agent 身份，按规范化工作区路径与服务源分别持久化到外部配置目录而不写入工作区目录，stdout 仅输出 `Profile` 且不回显令牌；访问未绑定该服务的工作区时返回 `AGENT_CONFIG_ERROR` | src-tauri/tests/agent_entrypoints.rs::cli_and_stdio_share_operations_and_bindings_are_scoped |
| S-02 | 正常 | `--help` 展示命令与 `--json` 用法，命令行调用 14 项 Agent 操作（含真实独立服务下的 `inbox`、`ack`、`claim`、`deliver`、`resume`、`heartbeat` 与 `accept`），成功在 stdout 输出原始 RPC 数据；`resume` 后递增 `fence`，使用旧 `fence` 发送心跳返回 `STALE_LEASE` | src-tauri/tests/agent_entrypoints.rs::cli_and_stdio_share_operations_and_bindings_are_scoped, src-tauri/tests/agent_entrypoints.rs::merged_service_preserves_assignment_scope_at_all_entrypoints |
| S-03 | 约束 | 环境变量模式向非 Agent 会话返回 `FORBIDDEN`；连接局域网 HTTPS 时先校验固定证书 DER 精确匹配与证书链，不匹配者在发出令牌前即以 `CONNECTION_FAILED` 中止，匹配者放行；服务端返回 HTTP 重定向时以 `UNEXPECTED_REDIRECT` 拒绝且不跟随 | src-tauri/tests/agent_entrypoints.rs::http_mcp_revalidates_the_bearer_for_every_request, src-tauri/tests/agent_entrypoints.rs::cli_refuses_redirects_and_validates_the_lan_certificate_before_sending_the_token |
| S-04 | 边界 | `disconnect` 移除本机绑定并返回 `null`；`TASKRAIL_AGENT_CONFIG_DIR` 拒绝含 `..` 或位于 Git 工作树内的路径；`connect` 拒绝交互式终端输入；设置 `TASKRAIL_AGENT_TOKEN` 时禁止同时使用 `--url`、`connect` 或 `disconnect`；服务端返回与绑定不符的 Agent ID 时返回 `AGENT_IDENTITY_MISMATCH` | - |

## F-AGT-002 STDIO MCP 接入

桌面端 `taskrail-agent mcp --binding <UUID>` 为独立 Bot 配对并恢复身份。省略绑定参数时沿用环境变量或工作区连接配置。两种方式均对 14 项业务工具执行严格具名参数校验、身份校验、结构化返回与令牌脱敏。

创建提交：63d7aa2

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-AGT-001 |
| 依赖 | F-AUTH-003 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src-tauri/src/agent_cli.rs::run_command |
| 关键实现 | src-tauri/src/agent_mcp.rs::ToolServer |
| 关键实现 | src-tauri/src/agent_cli/binding.rs::BoundAgent |
| 关键实现 | src-tauri/src/agent_tools.rs::ACTIONS |
| 关键实现 | src-tauri/src/agent_tools.rs::Action.tool |
| 关键实现 | src-tauri/src/agent_tools.rs::Action.request |
| 关键实现 | src-tauri/src/agent_tools.rs::redact_secret |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 宿主完成 `initialize` 与 `tools/list` 后获取 14 项 `taskrail_<action>` 工具（不包含 `taskrail_delegate`、`taskrail_read_topic`、`taskrail_create_agent` 等非 Agent 能力），`inputSchema` 禁止未知字段，工具调用返回 `structuredContent.data` 且结果与 CLI 同形一致 | src-tauri/tests/agent_entrypoints.rs::cli_and_stdio_share_operations_and_bindings_are_scoped |
| S-02 | 约束 | 传入未知参数或缺失 `post_comment` 必填 `assignmentId`/`fence` 返回 `INVALID_ARGUMENT`；传入旧 `assignmentId` 或过期 `fence` 返回 `STALE_LEASE` 且 `isError` 为 `true`；非指定验收者调用 `taskrail_accept` 返回 `TOPIC_FORBIDDEN` | src-tauri/tests/agent_entrypoints.rs::cli_and_stdio_share_operations_and_bindings_are_scoped, src-tauri/tests/agent_entrypoints.rs::merged_service_preserves_assignment_scope_at_all_entrypoints |
| S-03 | 异常 | 响应体中意外回显当前会话令牌时自动替换为 `[已隐藏]`；管理员在服务端撤销该 Agent 会话后，已建立的 STDIO MCP 进程后续工具调用返回 `UNAUTHORIZED` | src-tauri/tests/agent_entrypoints.rs::cli_and_stdio_share_operations_and_bindings_are_scoped |
| S-04 | 正常 | 全新 UUID 只允许通过本地 `taskrail_pair` 提交根地址、配对码和可选证书。匹配的凭证只能兑换一次，返回 Agent 信息，同一进程可继续调用业务工具。HTTP 和普通 STDIO 不开放配对工具 | src-tauri/tests/agent_entrypoints.rs::stdio_pairing_is_private_to_each_binding |
| S-05 | 约束 | 每个进程按唯一绑定 ID 选择 `stdio` 下的文件，Windows 以当前用户 DPAPI 加密，其他桌面系统仅所有者可读写。重启后校验身份并自动续期，撤销后拒绝调用。缺失、损坏或身份不符时禁止回退到其他身份，不向工具返回配对码、访问令牌或刷新凭证 | src-tauri/tests/agent_entrypoints.rs::stdio_pairing_is_private_to_each_binding |

## F-AGT-003 Streamable HTTP MCP 服务端接入

桌面内嵌服务与独立 `taskrail-server` 在共用 HTTP/HTTPS 监听器的精确路径 `/mcp` 挂载无状态 `McpService`，按每次请求核验 Agent Bearer 会话与来源头，将 14 项 `taskrail_<action>` 工具分派到统一 `Backend::dispatch` 业务事务，并在响应中附加 `Cache-Control: no-store` 与令牌脱敏。

创建提交：b3e3820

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
| S-01 | 正常 | `/mcp` 以无状态 JSON 模式处理 `initialize`、`tools/list` 与 `tools/call`，不发放 `Mcp-Session-Id`，通过与 `/api/v1/rpc` 相同的业务分派按当前 Bearer 身份执行 14 项 `taskrail_<action>` 工具并返回 `structuredContent.data` | src-tauri/tests/agent_entrypoints.rs::http_mcp_revalidates_the_bearer_for_every_request, src-tauri/tests/agent_entrypoints.rs::merged_service_preserves_assignment_scope_at_all_entrypoints |
| S-02 | 约束 | 每次请求前置校验 `Authorization: Bearer` 会话：缺失、格式非法或已轮换令牌返回 `401 UNAUTHORIZED` 并带 `WWW-Authenticate: Bearer`；人类用户会话返回 `403 FORBIDDEN`；单个 Agent 令牌轮换不影响其他 Agent 会话 | src-tauri/tests/agent_entrypoints.rs::http_mcp_revalidates_the_bearer_for_every_request |
| S-03 | 约束 | 拒绝非公布源的 `Origin` 请求并返回 `403 FORBIDDEN`；拒绝工具未知参数返回 `INVALID_ARGUMENT`；越权读取或执行者自验收返回 `TOPIC_FORBIDDEN`，指定验收 Agent 经 `/mcp` 调用 `taskrail_accept` 成功将已交付委托转为 `completed` | src-tauri/tests/agent_entrypoints.rs::http_mcp_revalidates_the_bearer_for_every_request, src-tauri/tests/agent_entrypoints.rs::merged_service_preserves_assignment_scope_at_all_entrypoints |
| S-04 | 边界 | `/mcp` 与 `/api/v1/rpc` 共享监听器 32 并发连接、30 秒超时与 8 并发任务信号量（满载返回 `503 TOPIC_LOCKED`），拒绝重复 `Host` 或 `Origin` 头（`403 FORBIDDEN`），响应附带 `Cache-Control: no-store` 且对响应体中的会话令牌脱敏为 `[已隐藏]` | - |
