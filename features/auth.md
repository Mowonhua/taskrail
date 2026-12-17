# 身份与授权

> 模块职责：服务账户初始化、密码与限时会话凭证、一次性设备配对、主题四级成员授权及 Agent 独立身份与分权授权。

## F-AUTH-001 服务账户、会话凭证与设备配对

在 SQLite 主题数据库中维护本机模式与独立服务模式的唯一服务所有者、邀请制用户注册、Argon2id 密码登录、按 SHA-256 摘要存储的限时会话凭证与一次性设备配对，并通过统一具名 RPC（`topic_rpc` 与 `/api/v1/rpc`）、固定证书 HTTPS 代理客户端、Windows DPAPI 与 Android Keystore 加密凭据库及前端 `ServicePanel` 连接全链路登录、扫码配对与多服务会话管理。`TopicRepository::open` 初始化本机无密码所有者 `local`，`TopicRepository::open_standalone` 与独立服务二进制 `taskrail-server` 仅在首次建库时写入独立服务所有者与密码，重复打开时不重置已有所有者密码且拒绝跨模式打开。通过 `TopicAccess` 与 `Rpc` 区分本机受信主体与网络会话 Bearer 令牌，按服务根地址、固定证书与账户 ID 隔离作用域，支持多设备独立登出、凭证列举、按标识撤销及重启凭据恢复。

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
| 主入口 | src-tauri/src/topics/client.rs::topic_rpc |
| 主入口 | src-tauri/src/topics/client/vault.rs::read_topic_connections |
| 主入口 | src-tauri/src/topics/client/vault.rs::write_topic_connections |
| 主入口 | src/lib/collaboration/ServicePanel.svelte::<module> |
| 关键实现 | src-tauri/src/topics/accounts.rs::TopicAccess |
| 关键实现 | src-tauri/src/topics/accounts.rs::TopicAccess.profile |
| 关键实现 | src-tauri/src/topics/accounts.rs::TopicAccess.update_profile |
| 关键实现 | src-tauri/src/topics/accounts.rs::TopicAccess.invite |
| 关键实现 | src-tauri/src/topics/accounts.rs::TopicAccess.pairing_code |
| 关键实现 | src-tauri/src/topics/accounts.rs::TopicAccess.credentials |
| 关键实现 | src-tauri/src/topics/accounts.rs::TopicAccess.revoke |
| 关键实现 | src-tauri/src/topics/accounts.rs::TopicAccess.logout |
| 关键实现 | src-tauri/src/topics/accounts.rs::initialize_owner |
| 关键实现 | src-tauri/src/topics/rpc.rs::Rpc |
| 关键实现 | src-tauri/src/topics/server/http.rs::Backend |
| 关键实现 | src-tauri/src/topics/client.rs::remote_rpc |
| 关键实现 | src-tauri/src/topics/client/vault.rs::PendingSessions |
| 关键实现 | src-tauri/src/topics/client/vault/windows.rs::dpapi |
| 关键实现 | src-tauri/src/topics/client/vault/android.rs::Vault |
| 关键实现 | src-tauri/plugins/mobile/android/src/main/java/ConnectionVault.kt::ConnectionVault |
| 关键实现 | src/lib/collaboration/client.ts::rpc |
| 关键实现 | src/lib/collaboration/connections.ts::serviceScopeKey |
| 关键实现 | src/lib/collaboration/connections.ts::encodePairingPayload |
| 关键实现 | src/lib/collaboration/connections.ts::decodePairingPayload |
| 关键实现 | src/lib/collaboration/vault.ts::ConnectionVault |
| 关键实现 | src/lib/session/service-topics.ts::ServiceTopics |
| 关键实现 | src-tauri/src/topics/schema.sql::<module> |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 仅服务所有者可签发一次性邀请凭证，普通用户调用 `invite` 返回 `TOPIC_FORBIDDEN`。受邀用户凭有效邀请码、合法且大小写不敏感唯一的姓名（禁止保留名 `local`）、可选头像与 12 至 128 字符密码注册后，密码以 Argon2id 摘要存储，会话令牌仅存 32 字节 SHA-256 摘要，邀请码消费后不可复用且不能直接当作会话令牌。用户可通过 `login` 在多设备独立登录并经 `update_profile` 更新姓名与头像，保持账户 ID 不变且各设备读取到同一资料，单设备登出或某条会话过期仅使该会话返回 `UNAUTHORIZED`，不影响其他设备会话 | src-tauri/src/topics/tests/authorization.rs::invited_accounts_keep_identity_and_sessions_expire_independently |
| S-02 | 约束 | 独立服务模式通过 `TopicRepository::open_standalone` 与独立服务二进制 `taskrail-server` 以受信初始姓名及 `TASKRAIL_OWNER_PASSWORD` 创建唯一服务所有者，拒绝空密码或非法密码，不将 `local` 视为有效主体（调用 `local().invite()` 返回 `TOPIC_FORBIDDEN`，网络请求携带空令牌或 `"local"` 返回 401 `UNAUTHORIZED`），且拒绝无邀请注册。重新以 `open_standalone` 打开已有库时忽略新传入的初始凭据、不重置既有所有者密码，尝试用本机模式 `TopicRepository::open` 打开独立服务库返回错误 | src-tauri/src/topics/tests/authorization.rs::standalone_bootstrap_does_not_grant_the_first_request_or_reset_the_owner, src-tauri/tests/topic_server.rs::standalone_requires_trusted_initialization_and_limits_each_session |
| S-03 | 正常 | 用户调用 `pairing_code` 生成一次性限时配对码，过期、已撤销或已兑换的配对码均无法再次兑换，且配对码不能当作会话令牌或邀请码使用。新设备经 `pair` 兑换后共享同一账户身份与可见主题，并沿用配对记录的凭证 ID，签发端通过 `credentials` 与 `revoke` 可在兑换前撤销配对码，也可在兑换后以同一 ID 撤销已配对设备会话（撤销后该设备访问返回 `UNAUTHORIZED`）。本机回环服务同样要求配对会话且停用后释放监听端口 | src-tauri/src/topics/tests/authorization.rs::one_use_pairing_can_be_revoked_before_and_after_exchange, src-tauri/src/topics/server/tests.rs::loopback_service_requires_pairing_and_releases_the_port |
| S-04 | 约束 | 仅本机内嵌调用享有隐式 `local` 身份，网络 HTTP `/api/v1/rpc` 与代理请求必须使用有效 Bearer 会话令牌，拒绝空令牌、伪造 `"local"` 令牌、非具名参数、未知字段（如伪造 `actor` 或 `owner`）及越权备份命令。原生远端代理仅允许 HTTPS 或本机回环根地址、禁止重定向，并在发送配对码前精确校验固定自签叶证书，浏览器预览拒绝调用原生身份 RPC（返回 `NATIVE_REQUIRED`），配对与登录仅向目标地址发送对应凭据而不附带旧会话令牌 | src-tauri/src/topics/rpc.rs::tests::requires_named_parameters_and_explicit_null_to_revoke, src-tauri/src/topics/rpc.rs::tests::only_the_embedded_caller_has_an_implicit_identity, src-tauri/src/topics/server/tests.rs::pinned_tls_checks_the_selected_certificate_before_sending_a_pair_code, src-tauri/src/topics/server/tests.rs::proxy_rejects_unsafe_targets_and_does_not_follow_redirects, src-tauri/tests/topic_server.rs::standalone_requires_trusted_initialization_and_limits_each_session, src/lib/collaboration/client.test.ts::协作服务 IPC > 浏览器预览没有本机身份\，原生请求保留错误码与消息, src/lib/collaboration/client.test.ts::协作服务 IPC > 配对和登录只向所选地址发送对应凭据 |
| S-05 | 约束 | 远端用户会话连接经系统原生加密存储持久化（Windows 使用 DPAPI `CryptProtectData` 落盘到 `credentials/topic-connections.dpapi`，Android 通过 `ConnectionVault.kt` 使用 `AndroidKeyStore` AES-256-GCM 落盘到无备份目录 `topic-connections.gcm`），不将服务地址或令牌写入普通配置。仅主窗口（`main`）可读写凭据库，写入时逐条核对 `PendingSessions` 刚签发的远端用户会话指纹与作用域，拒绝本机连接、Agent 账户、篡改字段、重复作用域或跨服务复用令牌。密文损坏或读取失败时阻断覆盖写入直至显式清空，前端 `ConnectionVault` 串行写回不可变快照 | src-tauri/src/topics/client/vault/tests.rs::encrypted_snapshot_survives_restart_removal_and_clear, src-tauri/src/topics/client/vault/tests.rs::corrupted_ciphertext_blocks_replacement_until_explicit_clear, src-tauri/src/topics/client/vault/tests.rs::only_main_can_store_authenticated_remote_user_sessions, src/lib/collaboration/client.test.ts::原生连接快照 > 读取失败禁止以空快照覆盖凭据\，成功后按调用顺序写回不可变快照 |
| S-06 | 正常 | 原生应用在“账户”中管理登录、注册、个人资料、设备会话、邀请码及退出登录，在“服务”中管理连接与设备配对。账户表单与配对表单在二级页面操作，退出登录、撤销凭证须确认。两页由 `ServicePanel` 按当前服务作用域处理，浏览器预览不伪造本机账户。桌面端手动开启局域网服务后生成仅含 HTTPS 地址、固定证书与一次性配对码的二维码（不含既有会话令牌），停用后清除二维码。支持扫码与粘贴配对、受邀注册（切换服务地址时清除旧密码与邀请码）、修改资料、签发并撤销邀请码、切换与断开连接（不上传本机主题）、注销所选会话及撤销当前设备会话后回退本机，重启后按加密凭据自动恢复已连接服务的远端身份与主题列表 | src/lib/collaboration/panels.spec.ts::服务与连接 > 预览不伪造本机账户, src/lib/collaboration/panels.spec.ts::服务与连接 > 手动开启局域网后二维码只包含 HTTPS 地址、证书和一次性配对码, src/lib/collaboration/panels.spec.ts::服务与连接 > 扫码和粘贴并列连接\，切换与断开不上传主题\，注销只撤销所选会话, src/lib/collaboration/panels.spec.ts::服务与连接 > 修改本机资料并签发独立邀请\，撤销后清除邀请码, src/lib/collaboration/panels.spec.ts::服务与连接 > 受邀注册清除上个地址的密码和邀请码\，撤销当前会话后回到本机, src/lib/session/app-integration.test.ts::主界面多服务接线 > 重启按凭据恢复列表和远端身份\，本机输入优先（已输入=true）, src/lib/session/app-integration.test.ts::主界面多服务接线 > 重启按凭据恢复列表和远端身份\，本机输入优先（已输入=false） |
| S-07 | 约束 | 账户与主题身份作用域按服务根地址、固定证书与账户 ID 唯一隔离（`serviceScopeKey` 与 `ServiceTopics.virtualId`），同账户轮换会话令牌后保持同一作用域与虚拟主题标识以恢复阅读位置与个人偏好，不同服务、不同证书或不同账户互不串用，错误作用域请求不进入 RPC。远端主题断开或退出账户后清除当前展示并阻断迟到读取与旧实例访问（返回 `SESSION_CHANGED`），仅同一账户可取回未提交离线草稿 | src/lib/collaboration/client.test.ts::协作服务 IPC > 服务、固定证书或账户变化隔离数据\，轮换会话保持同一作用域, src/lib/collaboration/client.test.ts::原生连接快照 > 虚拟 ID 区分身份与证书且不随凭据轮换\，错误作用域的请求不进入 RPC, src/lib/session/app-integration.test.ts::主界面多服务接线 > 编辑者只写绑定服务\，断开后清除活动正文\，重登恢复相同的个人主题标识, src/lib/session/app-integration.test.ts::主界面多服务接线 > 断开后忽略迟到的文档读取, src/lib/live/offline.test.ts::远端主题缓存 > 退出账户时丢弃迟到读取\，缓存只保留原账户的草稿 |
| S-08 | 正常 | 本机账户和独立服务所有者首次初始化、受邀用户注册时，未指定头像则随机组合预设发型、眼睛、嘴巴、肤色和背景并保存。重新登录或打开数据库沿用已保存的头像 | src-tauri/src/topics/tests/authorization.rs::default_avatars_are_stored_once_per_account |
| S-09 | 约束 | 服务端为各用户保存独立的随机标识，注册、登录和设备配对时返回同一账户的 `serviceKey`。原生客户端核对会话指纹后，使用标识的 SHA-256 摘要索引最新连接作用域。切换当前服务不改变该索引，移除对应连接时删除索引。Windows 将索引保存在加密凭据库，Unix 桌面端在仅限当前用户的文件中保存寻址信息，不落盘用户会话 | src-tauri/src/topics/client/vault/registration/tests.rs::remote_binding_tracks_authenticated_service_without_desktop, src-tauri/src/topics/client/vault/tests.rs::only_main_can_store_authenticated_remote_user_sessions |

## F-AUTH-002 主题成员与四级角色授权

在主题仓储同一数据库事务内维护私有默认访问与四级有序主题角色（`Viewer`、`Commenter`、`Editor`、`Owner`），通过 `topic_members`（含随机授权代次 `grant_id`）与 `authorize_with_grant` 统一校验成员读写、评论、归档、删除与成员管理权限，将正文与归档区作为整体受同一角色控制，并已接入统一 RPC、主界面编辑器只读隔离（`setTopicWritable`）、`SharePanel` 成员管理面板及离线写入的授权代次屏障。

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
| 主入口 | src-tauri/src/topics/members.rs::TopicAccess.member_candidates |
| 主入口 | src-tauri/src/topics/members.rs::TopicAccess.set_member |
| 主入口 | src/lib/collaboration/SharePanel.svelte::<module> |
| 关键实现 | src-tauri/src/topics/repository.rs::authorize |
| 关键实现 | src-tauri/src/topics/repository.rs::authorize_with_grant |
| 关键实现 | src-tauri/src/topics/repository.rs::TopicAccess.read_with_grant |
| 关键实现 | src-tauri/src/topics/repository.rs::TopicAccess.save_with_grant |
| 关键实现 | src-tauri/src/topics/members.rs::Member |
| 关键实现 | src-tauri/src/topics/members.rs::require_user |
| 关键实现 | src/lib/collaboration/client.ts::listTopicMembers |
| 关键实现 | src/lib/collaboration/client.ts::fetchTopicRole |
| 关键实现 | src/lib/collaboration/client.ts::setTopicMember |
| 关键实现 | src/lib/session/topic-permissions.ts::setTopicWritable |
| 关键实现 | src/lib/live/offline.ts::OfflineTopicPort |
| 关键实现 | src-tauri/src/topics/schema.sql::<module> |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 约束 | 主题默认仅所有者可见，非成员在 `list_topics` 中看不到该主题，访问 `read_topic` 或 `members` 返回 `TOPIC_FORBIDDEN`。仅主题所有者可调用 `member_candidates` 列出同服务中除本人和已有成员外的用户账户，或调用 `set_member` 授予或移除 `Viewer`、`Commenter`、`Editor` 角色，禁止修改所有者自身角色、禁止将他人设为 `Owner`，且仅允许添加用户类账户（非用户或 Agent 账户被拒绝） | src-tauri/src/topics/tests/authorization.rs::membership_applies_to_both_sections_and_revocation_blocks_replay, src-tauri/src/topics/tests/authorization.rs::agent_grants_are_independent_of_membership_and_of_each_other |
| S-02 | 正常 | 四级角色按 `Viewer < Commenter < Editor < Owner` 逐级授权，且正文与归档区作为整体受同一角色控制。`Viewer` 可列出主题、读取含归档区的完整正文、查询自身角色及成员列表但不可发表评论，`Commenter` 可发表与编辑删除本人评论但不可保存正文或改名，`Editor` 可保存正文、修改主题名称与图标并委托自己有权使用的 Agent 但不可切换归档状态、删除主题或管理成员，`Owner` 独占归档切换、删除主题与成员管理权限 | src-tauri/src/topics/tests/authorization.rs::membership_applies_to_both_sections_and_revocation_blocks_replay, src-tauri/src/topics/tests/assignments.rs::only_commenters_can_post_and_only_authors_can_change_their_comments |
| S-03 | 约束 | 降低成员角色（如从 `Editor` 降至 `Commenter`）或移除成员后权限立即生效，同时中断该成员正在进行的活动长轮询，被降权或移除成员无法再读取主题、保存修改或凭历史 `operationId` 重放此前已成功的保存操作（一律返回 `TOPIC_FORBIDDEN`） | src-tauri/src/topics/tests/authorization.rs::membership_applies_to_both_sections_and_revocation_blocks_replay, src-tauri/src/topics/tests/collab.rs::member_changes_and_revocation_interrupt_active_polls_without_document_updates |
| S-04 | 约束 | 成员记录维护随机授权代次 `grant_id`，仅在目标成员角色实际变更或撤权重邀时刷新，对同一成员重复写入相同角色、修改其他成员角色或重启数据库均保持不变。`read_topic` 返回当前 `grantId`，`save_topic` 携带 `expectedGrantId` 在写事务内强校验：成员被降权或撤权后即使随后重新授予 `Editor`，旧代次保存一律返回 `TOPIC_CONFLICT` 而不静默覆盖，需按新代次重读确认后方可提交，同代次重放仍保持幂等 | src-tauri/src/topics/tests/authorization.rs::member_grant_fences_offline_writes_across_role_changes_and_reinvites |
| S-05 | 约束 | 离线编辑期间若成员权限曾被撤销、降权或经撤权重邀刷新 `grantId`，重新上线或重开后不得自动合并写回旧草稿（包括版本未变、跨窗口刷新同版本授权、读写交错间授权变化及缺少授权代次的旧缓存草稿），必须保留双方内容并触发冲突确认，经用户明确选择保留当前编辑后才以新 `grantId` 提交。收到 `TOPIC_FORBIDDEN`、`TOPIC_NOT_FOUND` 或 `UNAUTHORIZED` 时立即清除界面展示并仅允许同账户取回未提交草稿 | src/lib/live/offline.test.ts::远端主题缓存 > 离线期间恢复编辑权\，同版本也要确认本机草稿\，断网重开可见两份, src/lib/live/offline.test.ts::远端主题缓存 > 其他窗口刷新同版本授权\，旧窗口输入仍绑定原授权（随后读到新版本=false）, src/lib/live/offline.test.ts::远端主题缓存 > 其他窗口刷新同版本授权\，旧窗口输入仍绑定原授权（随后读到新版本=true）, src/lib/live/offline.test.ts::远端主题缓存 > 读不到授权代次时不报告保存成功\，也不丢掉本地草稿, src/lib/live/offline.test.ts::远端主题缓存 > 旧缓存的草稿缺少授权代次时保留双方\，手动选择后再保存, src/lib/live/offline.test.ts::远端主题缓存 > 读写间授权变化\，事务拒绝后重读并保留草稿\，不换用新授权重试, src/lib/live/offline.test.ts::远端主题缓存 > TOPIC_FORBIDDEN 清除展示\，只有同账户可取回未提交稿, src/lib/live/offline.test.ts::远端主题缓存 > TOPIC_NOT_FOUND 清除展示\，只有同账户可取回未提交稿, src/lib/live/offline.test.ts::远端主题缓存 > UNAUTHORIZED 清除展示\，只有同账户可取回未提交稿, src/lib/live/offline.test.ts::远端主题缓存 > 降为只读后即使再次授权仍需确认\，注销阻断旧实例, src/lib/session/app-integration.test.ts::主界面多服务接线 > 离线编辑期间权限恢复\，重开后显示两份异段修改\，确认保留当前编辑才提交 |
| S-06 | 约束 | 主界面按当前主题角色通过 `setTopicWritable` 严格隔离只读边界：`viewer` 与 `commenter` 在正文、源码、快捷键、菜单操作与全部待办聚合中均不可写入或持久化归档，实时协作中降为只读后立即禁止重做。`SharePanel` 仅在服务连接与当前账户匹配主题所属作用域时读取成员，非所有者隐藏成员授权操作，所有者修改成员角色失败时还原界面选择并保留错误，移除成员显式发送 `role: null`，切换主题后丢弃前一主题迟到的用户查询结果 | src/lib/collaboration/panels.spec.ts::共享成员 > 错误服务或账户不读取成员\，非所有者不显示授权操作, src/lib/collaboration/panels.spec.ts::共享成员 > 添加评论者\，修改失败时还原权限并保留错误\，移除显式发送 null, src/lib/collaboration/panels.spec.ts::共享成员 > 切换主题后不使用前一主题迟到的账户查询结果, src/lib/session/app-integration.test.ts::主界面多服务接线 > viewer 同 UUID 可搜索和阅读\，正文、源码、快捷键与聚合均不可写, src/lib/session/app-integration.test.ts::主界面多服务接线 > commenter 同 UUID 可搜索和阅读\，正文、源码、快捷键与聚合均不可写, src/lib/session/app-integration.test.ts::主界面多服务接线 > 交付自动完成后仅可写成员持久化归档（editor）, src/lib/session/app-integration.test.ts::主界面多服务接线 > 交付自动完成后仅可写成员持久化归档（viewer）, src/lib/session/app-integration.test.ts::主界面多服务接线 > 活动主题接收远端事务后只撤销本人的历史\，降为只读后禁止重做 |
| S-07 | 约束 | 本机主题备份与事务恢复保留当前活跃库中既有主题成员角色与其他所有者的私人主题，且不在备份快照中泄露其他所有者主题正文、密码摘要或活跃会话令牌。对已撤销成员或已删除主题执行历史恢复后，不再自动复活已撤销的共享成员权限 | src-tauri/src/topics/tests/authorization.rs::local_restore_keeps_current_roles_and_other_owners_and_rejects_stale_writes |

## F-AUTH-003 Agent 身份隔离与分权授权

为 Agent 分配独立的 `AccountKind::Agent` 身份与可撤销的限时会话，隔离 Agent 与用户操作权限，并通过 `agent_grants` 表以两项相互独立的布尔授权分别控制用户的管理权（`can_manage`）与使用权（`can_use`）。新建 Agent 时默认为创建者同时授予管理权与使用权，并已接入统一 RPC、`AgentPanel` 管理界面、委托执行与验收权限校验及外部 Agent CLI 与 MCP 入口的身份边界校验。

创建提交：2c8a120

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-AUTH-001 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src-tauri/src/topics/agents.rs::TopicAccess.create_agent |
| 主入口 | src-tauri/src/topics/agents.rs::TopicAccess.provision_agent |
| 主入口 | src-tauri/src/topics/agent_bindings.rs::TopicAccess.agent_binding |
| 主入口 | src-tauri/src/topics/agent_bindings.rs::TopicAccess.issue_agent_pairing |
| 主入口 | src-tauri/src/topics/agent_bindings.rs::TopicAccess.cancel_agent_pairing |
| 主入口 | src-tauri/src/topics/agent_bindings.rs::TopicRepository.pair_agent |
| 主入口 | src-tauri/src/topics/agent_bindings.rs::TopicRepository.refresh_agent_binding |
| 主入口 | src-tauri/src/topics/agents.rs::TopicAccess.agents |
| 主入口 | src-tauri/src/topics/agents.rs::TopicAccess.agent_grants |
| 主入口 | src-tauri/src/topics/agents.rs::TopicAccess.agent_grant_candidates |
| 主入口 | src-tauri/src/topics/agents.rs::TopicAccess.set_agent_rights |
| 主入口 | src-tauri/src/topics/agents.rs::TopicAccess.update_agent |
| 主入口 | src-tauri/src/topics/agents.rs::TopicAccess.rotate_agent_session |
| 主入口 | src-tauri/src/topics/agents.rs::TopicAccess.revoke_agent_session |
| 主入口 | src-tauri/src/topics/agents.rs::TopicAccess.delete_agent |
| 主入口 | src-tauri/src/topics/agents.rs::TopicAccess.unregister_agent |
| 关键实现 | src-tauri/src/topics/agents.rs::delete_account |
| 主入口 | src/lib/collaboration/AgentPanel.svelte::<module> |
| 关键实现 | src-tauri/src/topics/agents.rs::AgentRights |
| 关键实现 | src-tauri/src/topics/agents.rs::AgentGrant |
| 关键实现 | src-tauri/src/topics/agents.rs::rights |
| 关键实现 | src-tauri/src/topics/agents.rs::require_manager |
| 关键实现 | src-tauri/src/topics/agent_bindings.rs::TopicRepository.exchange_agent_binding |
| 关键实现 | src-tauri/src/topics/delegation.rs::usable |
| 关键实现 | src-tauri/src/topics/delegation.rs::Work.delegate |
| 关键实现 | src-tauri/src/topics/delegation.rs::Assignment.permitted_agent |
| 关键实现 | src-tauri/src/agent_mcp.rs::McpService |
| 关键实现 | src/lib/collaboration/client.ts::createAgent |
| 关键实现 | src/lib/collaboration/client.ts::listAgents |
| 关键实现 | src/lib/collaboration/client.ts::listAgentGrants |
| 关键实现 | src/lib/collaboration/client.ts::listAgentGrantCandidates |
| 关键实现 | src/lib/collaboration/AccountSelect.svelte::<module> |
| 关键实现 | src/lib/collaboration/client.ts::setAgentRights |
| 关键实现 | src/lib/collaboration/client.ts::updateAgent |
| 关键实现 | src/lib/collaboration/client.ts::rotateAgentSession |
| 关键实现 | src/lib/collaboration/client.ts::revokeAgentSession |
| 关键实现 | src/lib/collaboration/client.ts::deleteAgent |
| 关键实现 | src/lib/assignments/assignment.ts::canDelegate |
| 关键实现 | src/lib/assignments/assignment.ts::delegateTask |
| 关键实现 | src/lib/assignments/discussion.svelte.ts::Discussion.refresh |
| 关键实现 | src-tauri/src/topics/schema.sql::<module> |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 约束 | 创建 Agent 时未指定头像则随机组合预设形状、眼睛和颜色并保存。`create_agent` 分配 `AccountKind::Agent` 独立身份并签发限时会话令牌。Agent 不能通过密码登录，不出现在 `find_user` 查询结果中，禁止作为成员加入主题，也禁止经用户会话、受信主体或 HTTP 接口执行列举读取创建主题、签发配对码、创建其他 Agent 或自行修改资料等用户操作（均返回 `TOPIC_FORBIDDEN`），仅能凭有效会话查询自身资料并访问受托范围。外部 CLI 与 HTTP MCP 入口严格按每次请求的 Bearer 令牌校验 Agent 身份，拒绝人类用户令牌（返回 403）及伪造 `"local"` 令牌（返回 401），不暴露用户主题读写与委托管理类工具 | src-tauri/src/topics/tests/authorization.rs::agent_grants_are_independent_of_membership_and_of_each_other, src-tauri/tests/topic_server.rs::standalone_requires_trusted_initialization_and_limits_each_session, src-tauri/tests/agent_entrypoints.rs::merged_service_preserves_assignment_scope_at_all_entrypoints, src-tauri/tests/agent_entrypoints.rs::http_mcp_revalidates_the_bearer_for_every_request, src-tauri/src/topics/tests/authorization.rs::default_avatars_are_stored_once_per_account |
| S-02 | 约束 | 新建 Agent 时默认为创建者同时授予管理权（`can_manage`）与使用权（`can_use`），创建者与后续管理者可分别调整或收窄两项权限。管理权与使用权是按用户分别授予的两项独立授权，且与主题成员身份相互独立：获得主题成员身份不会自动获得 Agent 授权，移除主题成员身份也不会影响已有的 Agent 授权，仅持有使用权的用户不可查看授权列表或候选账户、变更权限、修改 Agent 资料或轮换撤销会话（返回 `TOPIC_FORBIDDEN`） | src-tauri/src/topics/tests/authorization.rs::agent_grants_are_independent_of_membership_and_of_each_other, src-tauri/tests/topic_server.rs::standalone_requires_trusted_initialization_and_limits_each_session |
| S-03 | 正常 | 持有管理权的用户可通过 `agent_grants` 查看授权列表，通过 `agent_grant_candidates` 查询同服务中尚未获该 Agent 授权的用户账户，经 `set_agent_rights` 向用户类账户独立授予或收回管理权与使用权（拒绝向 Agent 账户授权，两项均清空时删除授权记录，且禁止移除最后一名管理者的管理权），经 `update_agent` 修改名称与头像并保持 Agent ID 不变，以及经 `rotate_agent_session` 与 `revoke_agent_session` 轮换或撤销 Agent 会话，旧会话经 RPC、CLI 与 MCP 访问随即失效并返回 `UNAUTHORIZED` | src-tauri/src/topics/tests/authorization.rs::agent_grants_are_independent_of_membership_and_of_each_other, src-tauri/tests/agent_entrypoints.rs::cli_and_stdio_share_operations_and_bindings_are_scoped |
| S-04 | 约束 | 仅具备主题 `Editor` 及以上角色的用户可发起委托，且目标执行 Agent 与指定验收 Agent 均须对当前委托人具备 `can_use` 使用权并持有有效 HTTP 会话或配对刷新凭证（无使用权或无有效凭证时 `Work::delegate` 返回 `TOPIC_FORBIDDEN`，前端仅列举并允许快捷键委托具备 `canUse` 权限的 Agent）。委托进行中若委托人被收回该 Agent 的 `can_use` 使用权（即使仍保留 `can_manage`）或 Agent 会话被撤销，Agent 对收件箱、委托列表、继续执行与评论的访问立即失效 | src-tauri/src/topics/tests/assignments.rs::reviewer_fallback_revocation_and_timeout_are_rechecked_on_reconnect, src-tauri/src/topics/tests/agent_bindings.rs::idle_binding_allows_delegation_and_review_until_refresh_expiration, src/lib/editor/task-rows.test.ts::默认快捷键只在授权且不与已有委托重叠时提交最小上下文 |
| S-05 | 正常 | 前端 `AgentPanel` 在二级页面新建或编辑 Agent。新建时预览随机预设头像，输入名称时保持不变，清除后重新随机，提交时保存当前选择。新建时只创建档案，可立即复制 STDIO 一次性接入指引或稍后从“接入 MCP”进入。手动生成或轮换 HTTP 凭证后在弹窗一次性展示，复制成功后清除明文，确认吊销后清除凭证。Agent 列表通过 `hasValidCredential` 表示是否存在有效 HTTP 会话或配对刷新凭证，吊销后可重新生成凭证。按用户独立授予管理权与使用权。添加成员弹窗沿用共享成员的可搜索头像下拉菜单，默认仅勾选使用权，选择账户且至少勾选一项权限后可提交，提交后生效，取消最后一项权限或移除成员须确认，唯一管理者不能取消管理权或被移除。当用户仅持有使用权时隐藏管理操作并以头像角标标明使用权，当管理权被服务端收回返回 `TOPIC_FORBIDDEN` 时立即清除界面中已展示的凭证与授权控件，切换服务连接后丢弃前一服务迟到的凭证轮换响应 | src/lib/collaboration/panels.spec.ts::Agent 管理 > 新建后可直接复制一次性指引并附同机 Windows 备用路径, src/lib/collaboration/panels.spec.ts::Agent 管理 > 新建个体\，轮换并吊销凭证\，为用户单独授予管理权, src/lib/collaboration/panels.spec.ts::Agent 管理 > 取消最后一项权限先确认移除\，唯一管理者保留管理权, src/lib/collaboration/panels.spec.ts::Agent 管理 > 管理权被服务端收回时立即清除之前显示的凭证和授权操作, src/lib/collaboration/panels.spec.ts::Agent 管理 > 切换服务后丢弃迟到的凭证\，只有使用权时隐藏管理操作 |
| S-06 | 约束 | 仅管理者能通过 `delete_agent` 指定要注销的 Agent。已配对的 STDIO Agent 可通过 `unregister_agent` 注销自身，必须同时匹配有效短会话与绑定 ID，不接受目标账号参数。仍参与执行或验收未结束委托时拒绝注销。注销后删除账号、登录凭证、成员授权、收件箱和点赞，释放名称。历史评论、委托和事件保留原 ID，署名显示为“已注销 Agent” | src-tauri/src/topics/tests/assignments.rs::delete_agent_preserves_history_and_releases_name, src-tauri/src/topics/tests/agent_bindings.rs::idle_binding_allows_delegation_and_review_until_refresh_expiration, src-tauri/tests/agent_entrypoints.rs::stdio_pairing_is_private_to_each_binding, src/lib/collaboration/panels.spec.ts::Agent 管理 > 仅在确认后注销所选 Agent 并切换到相邻个体 |
| S-07 | 约束 | `provision_agent` 创建档案并授予创建者管理权和使用权，凭证状态为 `none`。管理者可查询 `agent_binding`、签发 10 分钟 UUID 配对码并按 `bindingId` 取消待配对记录。重发替换旧码，取消历史标识不影响当前记录。有效 HTTP 凭证或已配对时签发返回 `TOPIC_CONFLICT`。状态为 `pending` 或 `paired` 时返回绑定 ID 与对应有效期，状态为 `http` 时返回 HTTP 会话有效期，状态为 `none` 时两字段均为 `null` | src-tauri/src/topics/tests/agent_bindings.rs::management_requires_rights_and_pending_codes_are_bound_and_replaceable, src-tauri/src/topics/tests/agent_bindings.rs::paired_refresh_preserves_other_sessions_and_rotation_revokes_every_credential |
| S-08 | 约束 | `pair_agent` 匿名请求在事务中匹配 `bindingId` 和配对码摘要，仅允许一次成功兑换。`refresh_agent_binding` 匿名请求轮换刷新令牌并将有效期延至当前时间后 30 天，保留其他有效短会话。两种请求均返回 Agent 档案、30 分钟会话和由 64 个十六进制字符组成的刷新令牌，数据库保存凭证摘要。无效、已过期或已撤销的凭证返回 `UNAUTHORIZED`，Agent 配对码与用户设备配对码不可互用 | src-tauri/src/topics/tests/agent_bindings.rs::management_requires_rights_and_pending_codes_are_bound_and_replaceable, src-tauri/src/topics/tests/agent_bindings.rs::paired_refresh_preserves_other_sessions_and_rotation_revokes_every_credential, src-tauri/src/topics/tests/agent_bindings.rs::pairing_and_refresh_each_allow_one_exchange_across_connections, src-tauri/tests/topic_server.rs::standalone_requires_trusted_initialization_and_limits_each_session |
| S-09 | 正常 | Agent 的配对刷新凭证有效时，名录的 `hasValidCredential` 为 `true`，有使用权的人可在短会话过期后继续选其执行或验收委托。Agent 刷新后可用新短会话执行业务。刷新凭证过期后名录与委托判断均视为无有效凭证 | src-tauri/src/topics/tests/agent_bindings.rs::idle_binding_allows_delegation_and_review_until_refresh_expiration |
| S-10 | 约束 | 撤销、轮换或注销立即清除 Agent 的待配对记录、刷新凭证及所有短会话。轮换后只签发新的 HTTP 会话。既有数据库打开时保留旧 Agent 会话。配对凭证留在活跃库中，主题备份恢复不影响当前凭证状态 | src-tauri/src/topics/tests/agent_bindings.rs::paired_refresh_preserves_other_sessions_and_rotation_revokes_every_credential, src-tauri/src/topics/tests/agent_bindings.rs::local_backups_exclude_pairing_credentials_and_restore_keeps_revocation |
| S-11 | 正常 | 仅在“接入 MCP”二级页为已配对或有 HTTP 凭证的 Agent 展示主动通知状态。随现有接入状态查询自动更新，无刷新按钮。`agent_binding` 返回可选 `notificationStatus`，缺省显示待配置。通知状态不影响原有 Agent 权限 | src/lib/collaboration/panels.spec.ts::Agent 管理 > 仅在接入 MCP 页自动更新当前 Agent 的主动通知状态, src-tauri/src/topics/tests/agent_bindings.rs::notifications_require_a_fresh_single_use_code_for_the_current_agent |
