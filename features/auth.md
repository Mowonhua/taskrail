# 身份与授权

> 模块职责：服务账户初始化、密码与限时会话凭证、一次性设备配对、主题四级成员授权及 Agent 独立身份与分权授权。

## F-AUTH-001 服务账户、会话凭证与设备配对

在 SQLite 主题数据库中维护本机模式与独立服务模式的唯一服务所有者、邀请制用户注册、Argon2id 密码登录、按 SHA-256 摘要存储的限时会话凭证与一次性设备配对。`TopicRepository::open` 初始化本机无密码所有者 `local`，`TopicRepository::open_standalone` 仅在首次建库时写入独立服务所有者与密码，重复打开时不重置已有所有者密码且拒绝跨模式打开。通过 `TopicAccess` 区分原生受信主体与网络会话凭证，支持多设备独立登出、凭证列举、按标识撤销及配对前后的统一撤销。当前仅完成 Rust 仓储与身份授权层，尚未接入 HTTP 服务、认证 Tauri 命令或前端登录与配对界面。

创建提交：9c3d244

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src-tauri/src/topics/repository.rs::TopicRepository.open |
| 主入口 | src-tauri/src/topics/repository.rs::TopicRepository.open_standalone |
| 主入口 | src-tauri/src/topics/accounts.rs::TopicRepository.register |
| 主入口 | src-tauri/src/topics/accounts.rs::TopicRepository.login |
| 主入口 | src-tauri/src/topics/accounts.rs::TopicRepository.pair |
| 主入口 | src-tauri/src/topics/accounts.rs::TopicRepository.session |
| 主入口 | src-tauri/src/topics/accounts.rs::TopicRepository.local |
| 关键实现 | src-tauri/src/topics/accounts.rs::TopicAccess |
| 关键实现 | src-tauri/src/topics/accounts.rs::TopicAccess.profile |
| 关键实现 | src-tauri/src/topics/accounts.rs::TopicAccess.update_profile |
| 关键实现 | src-tauri/src/topics/accounts.rs::TopicAccess.invite |
| 关键实现 | src-tauri/src/topics/accounts.rs::TopicAccess.pairing_code |
| 关键实现 | src-tauri/src/topics/accounts.rs::TopicAccess.credentials |
| 关键实现 | src-tauri/src/topics/accounts.rs::TopicAccess.revoke |
| 关键实现 | src-tauri/src/topics/accounts.rs::TopicAccess.logout |
| 关键实现 | src-tauri/src/topics/accounts.rs::initialize_owner |
| 关键实现 | src-tauri/src/topics/schema.sql::<module> |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 仅服务所有者可签发一次性邀请凭证，普通用户调用 `invite` 返回 `TOPIC_FORBIDDEN`。受邀用户凭有效邀请码、合法且大小写不敏感唯一的姓名（禁止保留名 `local`）、可选头像与 12 至 128 字符密码注册后，密码以 Argon2id 摘要存储，会话令牌仅存 32 字节 SHA-256 摘要，邀请码消费后不可复用且不能直接当作会话令牌。用户可通过 `login` 在多设备独立登录并经 `update_profile` 更新姓名与头像，保持账户 ID 不变且各设备读取到同一资料，单设备登出或某条会话过期仅使该会话返回 `UNAUTHORIZED`，不影响其他设备会话 | src-tauri/src/topics/tests/authorization.rs::invited_accounts_keep_identity_and_sessions_expire_independently |
| S-02 | 约束 | 独立服务模式通过 `TopicRepository::open_standalone` 以服务端配置的初始姓名与密码创建唯一服务所有者，拒绝空密码或非法密码，不将 `local` 视为有效主体（调用 `local().invite()` 返回 `TOPIC_FORBIDDEN`），且拒绝无邀请注册。重新以 `open_standalone` 打开已有库时忽略新传入的初始凭据、不重置既有所有者密码，尝试用本机模式 `TopicRepository::open` 打开独立服务库返回错误 | src-tauri/src/topics/tests/authorization.rs::standalone_bootstrap_does_not_grant_the_first_request_or_reset_the_owner |
| S-03 | 正常 | 用户调用 `pairing_code` 生成一次性限时配对码，过期、已撤销或已兑换的配对码均无法再次兑换，且配对码不能当作会话令牌或邀请码使用。新设备经 `pair` 兑换后共享同一账户身份与可见主题，并沿用配对记录的凭证 ID，签发端通过 `credentials` 与 `revoke` 可在兑换前撤销配对码，也可在兑换后以同一 ID 撤销已配对设备会话（撤销后该设备访问返回 `UNAUTHORIZED`） | src-tauri/src/topics/tests/authorization.rs::one_use_pairing_can_be_revoked_before_and_after_exchange |

## F-AUTH-002 主题成员与四级角色授权

在主题仓储同一数据库事务内维护私有默认访问与四级有序主题角色（`Viewer`、`Commenter`、`Editor`、`Owner`），通过 `topic_members` 与 `authorize` 统一校验成员读写、归档、删除与成员管理权限，并将正文与归档区作为整体受同一角色控制。当前仅完成 Rust 仓储与角色鉴权层，尚未接入成员管理 HTTP 接口、Tauri 命令或前端共享协作界面。

创建提交：9c3d244

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-AUTH-001 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src-tauri/src/topics/members.rs::TopicRole |
| 主入口 | src-tauri/src/topics/members.rs::TopicAccess.find_user |
| 主入口 | src-tauri/src/topics/members.rs::TopicAccess.role |
| 主入口 | src-tauri/src/topics/members.rs::TopicAccess.members |
| 主入口 | src-tauri/src/topics/members.rs::TopicAccess.set_member |
| 关键实现 | src-tauri/src/topics/repository.rs::authorize |
| 关键实现 | src-tauri/src/topics/members.rs::Member |
| 关键实现 | src-tauri/src/topics/members.rs::require_user |
| 关键实现 | src-tauri/src/topics/schema.sql::<module> |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 约束 | 主题默认仅所有者可见，非成员在 `list_topics` 中看不到该主题，访问 `read_topic` 或 `members` 返回 `TOPIC_FORBIDDEN`。仅主题所有者可调用 `set_member` 授予或移除 `Viewer`、`Commenter`、`Editor` 角色，禁止修改所有者自身角色、禁止将他人设为 `Owner`，且仅允许添加用户类账户（非用户或 Agent 账户被拒绝） | src-tauri/src/topics/tests/authorization.rs::membership_applies_to_both_sections_and_revocation_blocks_replay, src-tauri/src/topics/tests/authorization.rs::agent_grants_are_independent_of_membership_and_of_each_other |
| S-02 | 正常 | 四级角色按 `Viewer < Commenter < Editor < Owner` 逐级授权，且正文与归档区作为整体受同一角色控制。`Viewer` 可列出主题、读取含归档区的完整正文、查询自身角色及成员列表，`Commenter` 满足评论角色门槛但仍不可保存正文或改名，`Editor` 可保存正文并修改主题名称与图标但不可切换归档状态、删除主题或管理成员，`Owner` 独占归档切换、删除主题与成员管理权限 | src-tauri/src/topics/tests/authorization.rs::membership_applies_to_both_sections_and_revocation_blocks_replay |
| S-03 | 约束 | 降低成员角色（如从 `Editor` 降至 `Commenter`）或移除成员后权限立即生效，被降权或移除成员无法再读取主题、保存修改或凭历史 `operationId` 重放此前已成功的保存操作（一律返回 `TOPIC_FORBIDDEN`） | src-tauri/src/topics/tests/authorization.rs::membership_applies_to_both_sections_and_revocation_blocks_replay |

## F-AUTH-003 Agent 身份隔离与分权授权

为 Agent 分配独立的 `AccountKind::Agent` 身份与可撤销的限时会话，隔离 Agent 与用户操作权限，并通过 `agent_grants` 表以两项相互独立的布尔授权分别控制用户的管理权（`can_manage`）与使用权（`can_use`）。当前仅完成 Rust 仓储与权限分离层，尚未接入 Agent 管理 HTTP 接口、CLI/MCP 协议、前端界面或待办委托流程。

创建提交：2c8a120

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-AUTH-001 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src-tauri/src/topics/agents.rs::TopicAccess.create_agent |
| 主入口 | src-tauri/src/topics/agents.rs::TopicAccess.agents |
| 主入口 | src-tauri/src/topics/agents.rs::TopicAccess.agent_grants |
| 主入口 | src-tauri/src/topics/agents.rs::TopicAccess.set_agent_rights |
| 主入口 | src-tauri/src/topics/agents.rs::TopicAccess.update_agent |
| 主入口 | src-tauri/src/topics/agents.rs::TopicAccess.rotate_agent_session |
| 主入口 | src-tauri/src/topics/agents.rs::TopicAccess.revoke_agent_session |
| 关键实现 | src-tauri/src/topics/agents.rs::AgentRights |
| 关键实现 | src-tauri/src/topics/agents.rs::AgentGrant |
| 关键实现 | src-tauri/src/topics/agents.rs::rights |
| 关键实现 | src-tauri/src/topics/agents.rs::require_manager |
| 关键实现 | src-tauri/src/topics/schema.sql::<module> |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 约束 | 创建 Agent 分配 `AccountKind::Agent` 独立身份并签发限时会话令牌。Agent 不能通过密码登录，不出现在 `find_user` 查询结果中，禁止作为成员加入主题，也禁止经用户会话或受信主体入口执行列举读取创建主题、签发配对码、创建其他 Agent 或自行修改资料等用户操作（均返回 `TOPIC_FORBIDDEN`），仅能凭有效会话查询自身资料 | src-tauri/src/topics/tests/authorization.rs::agent_grants_are_independent_of_membership_and_of_each_other |
| S-02 | 约束 | Agent 的管理权（`can_manage`）与使用权（`can_use`）是按用户分别授予的两项独立授权，且与主题成员身份相互独立。获得主题成员身份不会自动获得 Agent 授权，移除主题成员身份也不会影响已有的 Agent 授权。仅持有使用权的用户不可查看授权列表、变更权限、修改 Agent 资料或轮换撤销会话（返回 `TOPIC_FORBIDDEN`） | src-tauri/src/topics/tests/authorization.rs::agent_grants_are_independent_of_membership_and_of_each_other |
| S-03 | 正常 | 持有管理权的用户可通过 `agent_grants` 查看授权列表，经 `set_agent_rights` 向用户类账户独立授予或收回管理权与使用权（拒绝向 Agent 账户授权，两项均清空时删除授权记录，且禁止移除最后一名管理者的管理权），经 `update_agent` 修改名称与头像并保持 Agent ID 不变，以及经 `rotate_agent_session` 与 `revoke_agent_session` 轮换或撤销 Agent 会话，旧会话随即失效并返回 `UNAUTHORIZED` | src-tauri/src/topics/tests/authorization.rs::agent_grants_are_independent_of_membership_and_of_each_other |
