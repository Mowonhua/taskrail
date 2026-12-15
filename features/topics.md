# 主题持久化

> 模块职责：本机与独立服务 SQLite 主题仓储、统一具名 RPC 分派、本机备份恢复与图片隔离、异步持久化端口、浏览器 IndexedDB 预览存储及主题导入迁移。

## F-TOP-001 本机与统一主题仓储及具名 RPC

应用启动时通过 `topics::backup::open` 在应用数据目录打开由 `LocalStore` 包装的 `topics/local.sqlite3`（WAL 模式并开启外键约束），与独立服务端共用同一 `TopicRepository` 内核及具名 RPC 分派（`Rpc::parse`、`Rpc::execute`、`Rpc::embedded` 与 Tauri `topic_rpc`），并保留桌面与 Android 共用的六个直接主题命令 `list_topics`、`read_topic`、`create_topic`、`save_topic`、`update_topic` 和 `delete_topic`。仓储经 `TopicAccess` 在单个 `IMMEDIATE` 事务内执行主题成员四级角色鉴权、成员授权代次防护、乐观版本并发控制、保存操作幂等重放、UTF-16 坐标与列表层级校验、受托待办组锁定保护及跨主题待办身份归属登记。写命令经 `LocalStore.mutate` 串行避让进行中的恢复事务，并在成功后触发后台每日自动备份调度与实时协作事件通知。

创建提交：ab3e85c

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-AUTH-001, F-AUTH-002 |
| 触发 | F-TOP-003 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src-tauri/src/topics/commands.rs::list_topics |
| 主入口 | src-tauri/src/topics/commands.rs::read_topic |
| 主入口 | src-tauri/src/topics/commands.rs::create_topic |
| 主入口 | src-tauri/src/topics/commands.rs::save_topic |
| 主入口 | src-tauri/src/topics/commands.rs::update_topic |
| 主入口 | src-tauri/src/topics/commands.rs::delete_topic |
| 主入口 | src-tauri/src/topics/client.rs::topic_rpc |
| 主入口 | src-tauri/src/topics/rpc.rs::Rpc.parse |
| 主入口 | src-tauri/src/topics/rpc.rs::Rpc.execute |
| 主入口 | src-tauri/src/topics/rpc.rs::Rpc.embedded |
| 关键实现 | src-tauri/src/lib.rs::run |
| 关键实现 | src-tauri/src/topics/backup.rs::LocalStore.mutate |
| 关键实现 | src-tauri/src/topics/repository.rs::TopicRepository |
| 关键实现 | src-tauri/src/topics/repository.rs::TopicRepository.read_with_grant |
| 关键实现 | src-tauri/src/topics/repository.rs::TopicRepository.save_with_grant |
| 关键实现 | src-tauri/src/topics/repository.rs::authorize |
| 关键实现 | src-tauri/src/topics/accounts.rs::TopicAccess |
| 关键实现 | src-tauri/src/topics/anchors.rs::validate |
| 关键实现 | src-tauri/src/topics/scope.rs::check_save |
| 关键实现 | src-tauri/src/topics/mod.rs::UpdateTopic |
| 关键实现 | src-tauri/src/topics/mod.rs::TopicError |
| 关键实现 | src-tauri/src/topics/schema.sql::<module> |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | `create_topic` 创建版本 1 主题，仅交换同名待办锚点身份时，`save_topic` 递增版本号并持久化新身份顺序，重启后 `read_topic` 读取与 `update_topic` 更新结果保持一致 | src-tauri/src/topics/tests.rs::identity_only_move_and_retry_survive_restart_and_later_edits |
| S-02 | 正常 | 以同一 `operationId` 重放完全相同的保存请求时，即使主题已被后续写入推进到更高版本，仍幂等返回首次保存的版本快照且不回滚当前正文。以同一 `operationId` 提交不同请求时返回 `TOPIC_INVALID` | src-tauri/src/topics/tests.rs::identity_only_move_and_retry_survive_restart_and_later_edits |
| S-03 | 约束 | `list_topics` 返回当前用户拥有或作为成员加入的未删除主题摘要，仓储在同一事务内按四级角色统一控制正文（含归档区）读写与操作重放。空用户、Agent 或无权限用户访问受限操作返回 `TOPIC_FORBIDDEN`，`read_topic` 要求 `Viewer`，`save_topic` 要求 `Editor` 并在重放历史 `operationId` 前先校验权限，`update_topic` 修改名称或图标要求 `Editor`、切换归档状态要求 `Owner`，`delete_topic` 要求 `Owner` | src-tauri/src/topics/tests.rs::archived_body_and_operation_replay_require_owner, src-tauri/src/topics/tests/authorization.rs::membership_applies_to_both_sections_and_revocation_blocks_replay |
| S-04 | 并发 | 两个并发写入方基于同一 `expectedRevision` 调用 `save_topic` 时，只有一方成功推进版本号，另一方返回 `TOPIC_CONFLICT`，落盘正文与胜出方一致。过期版本的 `update_topic` 与 `delete_topic` 同样返回 `TOPIC_CONFLICT` | src-tauri/src/topics/tests.rs::only_one_concurrent_writer_can_advance_a_revision, src-tauri/src/topics/tests.rs::identity_only_move_and_retry_survive_restart_and_later_edits, src-tauri/src/topics/tests.rs::retired_ids_can_be_undone_but_never_reassigned |
| S-05 | 约束 | 主题中移除的待办 ID 可在同一主题内经撤销重新写回，但 `topic_task_ids` 永久保留主题归属，禁止将已登记 ID 复用于其他主题（返回 `TOPIC_INVALID`）。`delete_topic` 执行软删除并清空标题、图标、正文、锚点及操作快照，删除后读取或重放返回 `TOPIC_NOT_FOUND`，禁止以同 ID 重建（返回 `TOPIC_EXISTS`），原待办 ID 仍不能分配给其他主题 | src-tauri/src/topics/tests.rs::retired_ids_can_be_undone_but_never_reassigned |
| S-06 | 异常 | 写事务中操作日志写入失败时返回 `TOPIC_STORAGE`，并原子回滚主题正文、版本号与待办 ID 归属登记，不留半写入状态。SQLite 锁忙映射为 `TOPIC_LOCKED` | src-tauri/src/topics/tests.rs::failed_log_write_rolls_back_document_and_identity |
| S-07 | 约束 | 锚点校验按 UTF-16 偏移（正确处理非 BMP 字符）、小写 RFC 4122 UUID v4 与 Markdown 列表层级验证每个待办，支持跨越普通列表项计算 `parentId`、有序列表与引用块懒续行，并排除无尾部空白的未完成标记、围栏代码、数学块、缩进代码和块级 HTML 中的伪任务。坐标、标记、顺序、重复 ID 或父级不匹配时返回 `TOPIC_INVALID` | src-tauri/src/topics/tests.rs::lezer_utf16_parent_through_plain_list_and_invalid_boundaries, src-tauri/src/topics/tests.rs::lezer_ordered_list_and_quote_keep_lazy_continuations, src-tauri/src/topics/tests.rs::incomplete_marker_fences_math_and_indented_code_are_not_tasks |
| S-08 | 边界 | `update_topic` 更新 `name`、`icon` 与 `archived` 并推进版本号。原生端 `UpdateTopic.icon` 与浏览器端 `BrowserTopicPort.update` 语义一致：JSON 省略 `icon` 时保留原有图标，传入 `null` 时清除图标，传入非空白字符串时更新图标，传入空白字符串时返回 `TOPIC_INVALID`。事务内先校验 `expectedRevision` 冲突并返回 `TOPIC_CONFLICT` 而不改动已存数据。六个直接 Tauri 命令固定以本机受信主体调用仓储 | src-tauri/src/topics/tests.rs::update_icon_distinguishes_omission_null_and_value |
| S-09 | 约束 | 成员角色变更、移除或重新邀请均推进该成员的授权代次 `grant_id`。读取主题返回当前授权代次，携带 `expectedGrantId` 的保存请求若授权代次已变则返回 `TOPIC_CONFLICT`，防止离线改动跨越降权再恢复窗口自动覆写远端正文 | src-tauri/src/topics/tests/authorization.rs::member_grant_fences_offline_writes_across_role_changes_and_reinvites |
| S-10 | 正常 | 统一具名 RPC 分派 `Rpc::parse`、`Rpc::execute` 与 `Rpc::embedded` 统一承接本机嵌入式与独立服务的主题、成员、Agent、协作、图片、评论与委托动作，仅以会话或本机受信主体解析身份而不接收自报身份；写事务内同时保护已接取受托待办组及其祖先位置并唤醒活动协作拉取 | src-tauri/src/topics/tests/collab.rs::embedded_poll_observes_direct_saves_anchor_swaps_and_restore_without_blocking_it, src-tauri/src/topics/tests/assignments.rs::latest_claim_locks_content_members_ancestors_and_moves_but_not_siblings |

## F-TOP-002 主题持久化端口与浏览器预览存储

前端通过异步契约 `TopicPort` 与工厂 `createTopicPort(native)` 统一访问本机与远端主题存储，并经 `SaveCoordinator` 协调自动保存、外部检查与冲突草稿。原生本机使用 `TauriTopicPort` 调用六个本机命令，远端服务经 `RemoteTopicPort` 绑定不可变连接快照调用具名 RPC，失败时绝不回退到浏览器存储。浏览器预览使用 `BrowserTopicPort` 在 IndexedDB 中分表保存 `summaries`、`bodies` 与固定大小 `operations` 凭证，不写入 `localStorage`。

创建提交：29a628b

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-TOP-001 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src/lib/topics/index.ts::createTopicPort |
| 主入口 | src/lib/topics/tauri.ts::TauriTopicPort |
| 主入口 | src/lib/topics/browser.ts::BrowserTopicPort |
| 主入口 | src/lib/collaboration/client.ts::RemoteTopicPort |
| 关键实现 | src/lib/topics/types.ts::TopicPort |
| 关键实现 | src/lib/topics/errors.ts::TopicError |
| 关键实现 | src/lib/topics/errors.ts::normalizeTopicError |
| 关键实现 | src/lib/topics/errors.ts::isTopicError |
| 关键实现 | src/lib/topics/errors.ts::topicErrorCode |
| 关键实现 | src/lib/session/save-coordinator.ts::SaveCoordinator |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | `createTopicPort(true)` 返回 `TauriTopicPort`，按命名参数调用 `list_topics`、`read_topic`、`create_topic`、`save_topic`、`update_topic` 和 `delete_topic`，支持只读锚点输入并在调用前克隆快照避免后续原地修改污染请求。`update` 在 `icon` 为 `null` 时发送 `null`，省略 `icon` 时不写入该键 | src/lib/topics/tauri.test.ts::TauriTopicPort > 按 kernel 约定命名参数调用全部 6 个原生命令并支持只读锚点 |
| S-02 | 异常 | 原生命令返回结构化错误时保留原始 `code` 并归一为 `TopicError`（兼容统一错误文案格式化），非结构化桥接异常归类为 `TOPIC_IO`。原生调用失败时绝不访问 IndexedDB 或 `localStorage` | src/lib/topics/tauri.test.ts::TauriTopicPort > 原样保留内核错误码并在原生失败时绝不回退到浏览器存储 |
| S-03 | 正常 | `createTopicPort(false)` 返回 `BrowserTopicPort`，关闭并重新打开 IndexedDB 后完整恢复主题摘要、正文与锚点。`list()` 仅开启 `summaries` 只读事务且不返回正文与锚点，整个端口不写入 `localStorage` | src/lib/topics/browser.test.ts::BrowserTopicPort > 重开后完整恢复主题\，列表仅读取 summaries 且不写入 localStorage |
| S-04 | 并发 | `BrowserTopicPort` 在单个 IndexedDB 事务内原子校验版本并写入。过期 `expectedRevision` 的保存、更新与删除均返回 `TOPIC_CONFLICT`，同版本并发 `save` 仅一方成功，另一方返回 `TOPIC_CONFLICT` 且最终正文与胜出方一致 | src/lib/topics/browser.test.ts::BrowserTopicPort > 版本冲突拒绝覆盖且并发保存保持原子性 |
| S-05 | 正常 | 浏览器端重复 `create` 同主题 ID 返回 `TOPIC_EXISTS`。同一 `operationId` 的重复或并发 `save` 幂等返回首次结果且不回滚后续更高版本，在开启 IndexedDB 事务前计算请求载荷 SHA-256 摘要，并在 `operations` 表中仅存固定大小操作凭证（不含完整正文与锚点），复用同 `operationId` 提交不同正文、锚点或预期版本时返回 `TOPIC_INVALID` | src/lib/topics/browser.test.ts::BrowserTopicPort > 重复 save 幂等返回且不覆盖新版本\，非法复用 operationId 或重复 create 报错, src/lib/topics/browser.test.ts::BrowserTopicPort > 操作日志仅存固定大小凭证且跨改名与高频保存仍保持幂等重建, src/lib/topics/browser.test.ts::BrowserTopicPort > 在开启 IndexedDB 事务前完成异步摘要计算 |
| S-06 | 正常 | 正文完全不变但任务锚点身份顺序发生交换时，`BrowserTopicPort.save` 递增版本号并持久化新顺序，重启后读取保留新身份顺序，以同 `operationId` 重放旧顺序返回 `TOPIC_INVALID` | src/lib/topics/browser.test.ts::BrowserTopicPort > 同文换位使版本号递增并持久化新的任务身份顺序 |
| S-07 | 正常 | `BrowserTopicPort.update` 在省略 `icon` 时保留既有图标，传入 `null` 时清除图标，传入空白字符串时返回 `TOPIC_INVALID`。`remove` 校验版本后在同一事务内物理删除该主题的 `summaries`、`bodies` 与对应 `operations` 记录，不维护跨主题待办 ID 归属表 | src/lib/topics/browser.test.ts::BrowserTopicPort > 支持元数据更新、删除清理操作日志与边界输入校验 |
| S-08 | 约束 | `BrowserTopicPort` 接受含非 BMP 字符、普通列表桥接、引用块、有序列表、公式、围栏代码与归档分区的真实 Lezer 锚点夹具，拒绝非法 UUID、空白标题、越界坐标、非 `[ ]`、`[x]` 或 `[X]` 复选标记、UTF-16 代理对中间截断、无序或重复锚点及错误父子包含关系，统一返回 `TOPIC_INVALID` | src/lib/topics/browser.test.ts::BrowserTopicPort > 支持元数据更新、删除清理操作日志与边界输入校验, src/lib/topics/browser.test.ts::BrowserTopicPort > 接受全部 9 组真实 Lezer 夹具并拒绝非法标记、代理对截断与错误父子包含 |
| S-09 | 异常 | 浏览器端同步写入异常、异步请求失败、摘要计算失败、事务开启失败与建库失败均归一为 `TOPIC_IO` 并保留原始 `cause`，事务中止后原子回滚版本号、正文与操作日志 | src/lib/topics/browser.test.ts::BrowserTopicPort > 写入、事务开启、建库与摘要失败均归一为 TOPIC_IO 且保持回滚原子性 |
| S-10 | 正常 | `RemoteTopicPort` 固定原始不可变连接并执行六个同形主题动作（保留锚点、幂等标识、授权代次与显式清空图标）。`SaveCoordinator` 协调空白草稿首次输入建档、合并连续输入、元数据修改与跨窗口改名保留本地编辑、并发冲突保留双方内容与身份及失败重试幂等 | src/lib/collaboration/client.test.ts::协作服务 IPC > 主题端口固定原始连接\，六个动作保留锚点、幂等标识和显式清空图标, src/lib/session/save-coordinator.test.ts::主题持久化与待办锚点保存协调（真实 IndexedDB） > 空白草稿未输入不建档\，首个输入立即建档并合并建档期间的新输入, src/lib/session/save-coordinator.test.ts::主题持久化与待办锚点保存协调（真实 IndexedDB） > 仅修改元数据（改名/改图标）推进 revision 而不与未保存或并发编辑冲突、不丢失正文, src/lib/session/save-coordinator.test.ts::主题持久化与待办锚点保存协调（真实 IndexedDB） > 其他窗口仅改名时\，聚焦检查和保存重试都保留本地编辑与对方名称, src/lib/session/save-coordinator.test.ts::主题持久化与待办锚点保存协调（真实 IndexedDB） > 真实并发冲突保留双方内容与待办身份\，并支持选用外部版本或保留本地版本, src/lib/session/save-coordinator.test.ts::主题持久化与待办锚点保存协调（真实 IndexedDB） > 保存失败重试复用同一 operationId 实现幂等\，恢复草稿检测覆盖仅锚点差异 |

## F-TOP-003 本机主题备份与事务恢复

应用启动时通过 `topics::backup::open` 创建绑定应用数据目录与共享文件锁的 `LocalStore`，通过桌面与 Android 共用的三个 Tauri 命令 `list_topic_backups`、`create_topic_backup` 和 `restore_topic_backup` 管理本机主题备份。备份从 SQLite WAL 一致视图提取属于当前本机所有者的业务表（含主题、待办归属、评论、委托与图片上传记录）、受本机主题有效引用的 `topics/.assets` 图片与白名单设置，校验完整性后按内容摘要发布到 `topics/backups/`。恢复校验受控备份标识、文件摘要、表结构与外键约束，自动保留恢复前手动安全快照，保留现行成员共享权限、其他所有者主题与跨主题待办归属，并将恢复前活跃委托转为 `force_ended`，在独占写锁下阻止旧保存请求跨越恢复事务。后台按 UTC 自然日触发自动备份并只轮换最近七份自动备份。原生前端在设置中提供数据备份入口与恢复二次确认，通过串行写入屏障等待画布、会话与配置落盘，并在恢复成功后永久阻断旧会话回写直至页面重载。

创建提交：4dee708

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-TOP-001, F-CAN-002 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src-tauri/src/topics/commands.rs::list_topic_backups |
| 主入口 | src-tauri/src/topics/commands.rs::create_topic_backup |
| 主入口 | src-tauri/src/topics/commands.rs::restore_topic_backup |
| 主入口 | src/lib/topics/TopicBackups.svelte::<module> |
| 关键实现 | src-tauri/src/lib.rs::run |
| 关键实现 | src-tauri/src/topics/backup.rs::open |
| 关键实现 | src-tauri/src/topics/backup.rs::LocalStore |
| 关键实现 | src-tauri/src/topics/backup.rs::LocalStore.mutate |
| 关键实现 | src-tauri/src/topics/backup.rs::LocalStore.schedule |
| 关键实现 | src-tauri/src/topics/backup.rs::LocalStore.automatic |
| 关键实现 | src-tauri/src/topics/backup.rs::LocalStore.manual |
| 关键实现 | src-tauri/src/topics/backup.rs::LocalStore.list |
| 关键实现 | src-tauri/src/topics/backup.rs::LocalStore.restore |
| 关键实现 | src-tauri/src/topics/backup/settings.rs::project |
| 关键实现 | src-tauri/src/topics/backup/settings.rs::merge |
| 关键实现 | src-tauri/src/canvas_assets.rs::is_link |
| 关键实现 | src/lib/topics/backups.ts::TauriTopicBackupPort |
| 关键实现 | src/lib/topics/backups.ts::createTopicBackupController |
| 关键实现 | src/lib/topics/backups.ts::TopicBackupFlushError |
| 关键实现 | src/lib/topics/backups.ts::formatBackupTime |
| 关键实现 | src/lib/SettingsPanel.svelte::<module> |
| 关键实现 | src/lib/SystemSettings.svelte::<module> |
| 关键实现 | src/App.svelte::<module> |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 活跃库存在 WAL 读取事务和未检查点修改时，手动备份从一致视图复制本机业务表（必含 `topics`、`topic_task_ids` 与 `topic_operations`，并包含主库已存在的本机扩展业务表）、本机主题有权读取的 `topics/.assets` 受管图片与白名单设置到临时库，通过完整性、元数据与锚点校验并刷盘后，以 `m-<时间戳>-<摘要>.sqlite3` 无覆盖发布。备份排除认证、会话、同步、项目文件关联 `projects`、账号、未知偏好字段及含路径特征的字符串。恢复后业务表、受管图片与白名单设置回到快照状态，保留当前库中的非白名单表以及 `config.json` 中的非白名单字段，并在恢复前自动创建一份手动安全快照，可通过恢复该安全快照撤销本次恢复 | src-tauri/src/topics/backup/tests.rs::wal_snapshot_preserves_local_data_and_safety_copy_without_credentials |
| S-02 | 异常 | 恢复前验证受控备份标识格式、普通文件属性与 SHA-256 摘要，拒绝路径遍历、损坏或被篡改的备份并返回 `TOPIC_INVALID`，活跃库数据保持不变。恢复事务中数据库写入失败返回 `TOPIC_STORAGE`，活跃库完整回滚且恢复前生成的安全快照仍保留 | src-tauri/src/topics/backup/tests.rs::invalid_id_corruption_and_failed_transaction_keep_live_data |
| S-03 | 并发 | 恢复以只读不可变模式挂载快照并关闭 `trusted_schema`，在 `IMMEDIATE` 事务内核对表集合与列清单，表结构不兼容时返回 `TOPIC_INVALID` 且不改写活跃库。恢复持有独占写锁与共享文件锁期间，到达的主题写入请求经 `LocalStore.mutate` 立即返回 `TOPIC_LOCKED`，禁止排队到恢复完成后覆盖已回退的版本 | src-tauri/src/topics/backup/tests.rs::changed_columns_and_in_flight_restore_cannot_overwrite_newer_edits |
| S-04 | 正常 | 自动备份以 `a-<时间戳>-<摘要>.sqlite3` 发布，按 UTC 自然日去重，同一天内重复触发不生成新副本。新自动备份创建成功后才删除更早的自动备份，仅保留最近七份自动备份且永不删除手动备份。若受管附件损坏导致自动备份失败，中止发布且不轮换现有备份 | src-tauri/src/topics/backup/tests.rs::rotation_only_expires_automatic_snapshots_after_success |
| S-05 | 约束 | 后台自动备份由非空 `list_topics` 或主题写命令成功后通过 `LocalStore.schedule` 异步触发，并以原子时间戳去重并发调度。成功时下次检查推迟到次日 UTC 零点，失败时输出 stderr 日志并退避一小时，不阻塞前台读写。备份与恢复仅面向本机应用数据目录，三个备份命令不承载多人权限校验或远端授权，也不覆盖外部 Markdown 文件目录的 `.assets` 附件。`topics`、`topics/backups`、`topics/.assets`、`config.json` 或备份文件为符号链接或非法类型时拒绝执行。恢复图片校验大小上限与内容摘要后经 `canvas_assets::put` 写回 `topics/.assets` 且不删除目录中额外图片，写入 `config.json` 后若事务提交失败则恢复原 `config.json` 状态 | - |
| S-06 | 正常 | 前端 `TauriTopicBackupPort` 按约定调用 `list_topic_backups`、`create_topic_backup` 与 `restore_topic_backup`，透传并归一内核结构化错误码，非结构化异常归类为 `TOPIC_IO`，失败时绝不回退到浏览器存储。快照时间按本地时间输出无斜杠无中点的定宽格式并对非法时间戳返回空串 | src/lib/topics/backups.test.ts::TauriTopicBackupPort > 按现有 Rust 命令名与参数调用列表、手动备份与恢复, src/lib/topics/backups.test.ts::TauriTopicBackupPort > 保留内核错误码并在失败时不回退到浏览器存储, src/lib/topics/backups.test.ts::formatBackupTime > 按本地时间输出无斜杠无中点的定宽格式并容错非法时间戳 |
| S-07 | 并发 | `createTopicBackupController` 执行串行写入屏障，备份或恢复前按序锁定界面并依次等待画布、全部编辑会话与配置保存完成后再调用原生命令，拒绝并发备份或恢复请求（返回 `TOPIC_LOCKED`）。画布、会话或配置任一阶段保存失败时抛出 `TopicBackupFlushError`、中止原生调用、解除锁定并允许重试 | src/lib/topics/backups.test.ts::createTopicBackupController > 创建备份按序锁定并等待画布、会话与配置保存完成后再调用原生命令, src/lib/topics/backups.test.ts::createTopicBackupController > 画布、会话或配置任一保存失败时中止操作、解除锁定并允许重试, src/lib/topics/backups.test.ts::createTopicBackupController > 拒绝并发备份或恢复请求 |
| S-08 | 正常 | `SettingsPanel` 仅在原生环境（含桌面端与 Android 非桌面端）在“系统”中显示带图标的数据备份入口，浏览器预览不显示该区块。进入二级页后拉取并按时间倒序展示快照时间、自动或手动类型及大小，点击立即备份将新快照置顶，无额外成功提示，且随界面语言切换即时更新中英文文案 | src/lib/topics/TopicBackups.spec.ts::SettingsPanel 数据备份入口与交互 > 浏览器预览不显示数据备份入口, src/lib/topics/TopicBackups.spec.ts::SettingsPanel 数据备份入口与交互 > 原生环境（含 Android 非桌面）展开后展示快照时间、类型、大小并支持英文切换 |
| S-09 | 异常 | 点击恢复某条快照时在对应快照下方展示二次确认并告知会先自动保留当前副本，默认聚焦取消按钮，点击取消、按 `Escape` 或点击确认框外部只取消本次确认，保留外层设置弹窗，不触发写入或恢复。恢复失败时通过底部通知说明原因、保留确认态且不冻结重载，允许直接重试。恢复成功后永久阻断旧会话的配置与正文回写（含 `beforeunload` 与迟到定时器）及后续列表读取（返回 `TOPIC_LOCKED`），随后冻结会话并重载应用 | src/lib/topics/backups.test.ts::createTopicBackupController > 恢复失败时保留状态不冻结不重载\，重试成功后永久阻断回写, src/lib/topics/TopicBackups.spec.ts::SettingsPanel 数据备份入口与交互 > 恢复前二次确认告知先保留当前副本\，取消与 Escape 均不动数据, src/lib/topics/TopicBackups.spec.ts::SettingsPanel 数据备份入口与交互 > 恢复失败保留状态可重试\，恢复成功后阻止 beforeunload 与迟到配置回写, src/lib/session/app-integration.test.ts::原生设置取消恢复不触发写入\，备份等待正文与配置保存并阻断退出回写 |
| S-10 | 约束 | 本机备份限定于当前本机所有者（`local`）的主题范围，恢复时不改写其他所有者的主题并保留现行有效成员共享角色，同时拒绝恢复前的过期写入；恢复旧快照时不释放 `topic_task_ids` 中已登记的待办归属，避免历史待办 ID 被其他主题复用 | src-tauri/src/topics/tests/authorization.rs::local_restore_keeps_current_roles_and_other_owners_and_rejects_stale_writes, src-tauri/src/topics/backup/tests.rs::restoring_an_older_snapshot_does_not_release_task_ids_to_other_topics |
| S-11 | 约束 | 本机备份仅打包当前本机主题同时满足真实上传记录（`topic_asset_uploads`）与当前已保存正文有效画布引用的图片，隔离其他所有者或未上传的目录文件；恢复时按快照重建各本机主题的图片上传归属，不借共享目录向未授权主题授予图片访问权 | src-tauri/src/topics/tests/assets.rs::local_backup_requires_upload_and_reference_and_restores_each_topic_grant, src-tauri/src/topics/tests/assets.rs::restarting_does_not_grant_directory_images_without_an_actual_upload |
| S-12 | 约束 | 本机备份覆盖本机主题的委托记录与评论；恢复快照时自动将快照内尚处活跃状态的委托转为 `force_ended` 并保留历史与评论，不回放通知队列，且迟到的执行请求无法跨越备份恢复修改主题 | src-tauri/src/topics/tests/assignments.rs::late_actions_cannot_cross_stop_reassignment_or_backup_restore |

## F-TOP-004 旧版批量导入与主题主动迁移

支持将旧版项目 Markdown 文件与原灵感簿批量导入为普通主题，以及由用户主动选择目标服务将主题复制到另一服务；全过程只读来源、保留原件不回写，为目标主题重建全新待办 UUID 与父子关系，并先按目标主题上传校验画布图片再发布正文。

创建提交：8a58d49

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-TOP-002, F-CAN-002, F-CAN-003 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src/App.svelte::runBatchImport |
| 主入口 | src/App.svelte::migrateTopic |
| 关键实现 | src/App.svelte::probeMissingLegacySources |
| 关键实现 | src/lib/contracts.ts::FilePort.isMissing |
| 关键实现 | src/lib/session/topic-transfer.ts::collectLegacySources |
| 关键实现 | src/lib/session/topic-transfer.ts::importMarkdownTopic |
| 关键实现 | src/lib/session/topic-transfer.ts::importZipTopic |
| 关键实现 | src/lib/session/topic-transfer.ts::migrateCanvasAssets |
| 关键实现 | src/lib/session/migrate-topic.ts::migrateTopicCopy |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 升级首次打开保留旧版配置与用户偏好，旧版项目 Markdown 文件与原灵感簿均复制为普通主题并托管画布附件，来源文件只读不回写 | src/lib/session/app-integration.test.ts::首开直写、空白丢弃、置顶、元数据并发与旧版批量迁入 > 升级首次打开保留旧版配置与用户主题偏好\，支持新旧来源批量导入并托管画布附件且不改写原文件, src/lib/session/topic-transfer.test.ts::旧文件含画布迁入、ZIP 往返与聚合勾选（真实 IndexedDB） > 旧 Markdown 迁入只读不写原文件\，安全转移画布附件到共享 topics/.assets 并完整 ZIP 往返 |
| S-02 | 正常 | 连接远端服务时不自动上传本机主题；用户主动选择目标服务并确认迁移后才创建副本，跨服务迁移先向目标主题分块上传并读回校验画布图片再发布正文，上传失败保留原件不写入半成品正文 | src/lib/session/app-integration.test.ts::主界面多服务接线 > 主动选择迁移目标后才复制正文并分配新任务身份\，保留本机原件, src/lib/session/topic-transfer.test.ts::旧文件含画布迁入、ZIP 往返与聚合勾选（真实 IndexedDB） > 跨服务迁移先上传图片再发布正文\，按目标主题读回校验\，上传失败保留原件, src/lib/collaboration/panels.spec.ts::服务与连接 > 扫码和粘贴并列连接\，切换与断开不上传主题\，注销只撤销所选会话 |
| S-03 | 约束 | 重复复制、回迁或导入同名内容时均为目标主题重建全新待办 UUID 并保留原有父子层级与归档结构，同时按各自空白目标主题单独上传登记图片，禁止跨主题借用原待办身份或共享目录图片 | src/lib/session/topic-transfer.test.ts::旧文件含画布迁入、ZIP 往返与聚合勾选（真实 IndexedDB） > 重复复制与回迁均重建待办身份\，保留父子层级、归档和原件, src/lib/session/topic-transfer.test.ts::旧文件含画布迁入、ZIP 往返与聚合勾选（真实 IndexedDB） > 原生旧文件和 ZIP 必须向各自空白目标上传\，裸正文不能借共享目录获取图片 |
| S-04 | 边界 | 导入弹窗仅列出未导入的旧版来源，全选仅作用于这些来源，列表为空时隐藏整个旧版来源区。可逐项删除旧版项目或灵感来源，立即更新选择和提示，保留原文件及已导入主题，重启后不再列出已删除来源。启动读配置后异步检查未导入旧版来源，完成前不闪现横幅且不阻塞启动。仅确认不存在的来源从横幅与默认勾选排除，仍保留手动选择，其他错误不视为缺失。有效项目（含归档）与灵感仍提示，缺失不持久化，文件恢复后重启重提示。 | src/lib/session/app-integration.test.ts::首开直写、空白丢弃、置顶、元数据并发与旧版批量迁入 > 删除旧版项目和灵感来源后保留原文件并同步选择与启动提示, src/lib/session/app-integration.test.ts::首开直写、空白丢弃、置顶、元数据并发与旧版批量迁入 > 旧版横幅和默认勾选跳过缺失文件\，恢复后重新提示, src/lib/files/tauri.test.ts::检查旧版路径时仅将原生文件不存在错误视为缺失 |
