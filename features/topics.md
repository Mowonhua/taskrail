# 主题持久化

> 模块职责：本机 SQLite 主题仓储、本机备份恢复与设置入口、九个 Tauri 命令、异步持久化端口与浏览器 IndexedDB 预览存储。

## F-TOP-001 本机主题数据库与 Tauri 命令

应用启动时通过 `topics::backup::open` 在应用数据目录打开由 `LocalStore` 包装的 `topics/local.sqlite3`（WAL 模式并开启外键约束），通过桌面与 Android 共用的六个 Tauri 命令 `list_topics`、`read_topic`、`create_topic`、`save_topic`、`update_topic` 和 `delete_topic` 读写主题摘要、正文与待办锚点。仓储经 `TopicAccess` 在同一数据库事务内按主题成员四级角色鉴权，并在单个 `IMMEDIATE` 事务内完成乐观版本并发控制、保存操作幂等重放、UTF-16 坐标与列表层级校验及跨主题待办身份归属登记。写命令经 `LocalStore.mutate` 串行避让进行中的恢复事务，非空列表读取与写命令成功后触发后台每日自动备份调度。当前版本尚未接入主编辑器界面、HTTP 协作服务、委托或旧局域网同步。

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
| 关键实现 | src-tauri/src/lib.rs::run |
| 关键实现 | src-tauri/src/topics/backup.rs::LocalStore.mutate |
| 关键实现 | src-tauri/src/topics/repository.rs::TopicRepository |
| 关键实现 | src-tauri/src/topics/repository.rs::authorize |
| 关键实现 | src-tauri/src/topics/accounts.rs::TopicAccess |
| 关键实现 | src-tauri/src/topics/anchors.rs::validate |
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
| S-08 | 边界 | `update_topic` 更新 `name`、`icon` 与 `archived` 并推进版本号。原生端 `UpdateTopic.icon` 与浏览器端 `BrowserTopicPort.update` 语义一致：JSON 省略 `icon` 时保留原有图标，传入 `null` 时清除图标，传入非空白字符串时更新图标，传入空白字符串时返回 `TOPIC_INVALID`。事务内先校验 `expectedRevision` 冲突并返回 `TOPIC_CONFLICT` 而不改动已存数据。六个 Tauri 命令固定以 `LOCAL_ACTOR` 调用仓储 | src-tauri/src/topics/tests.rs::update_icon_distinguishes_omission_null_and_value |

## F-TOP-002 主题持久化端口与浏览器预览存储

前端通过异步契约 `TopicPort` 与工厂 `createTopicPort(native)` 统一访问主题存储。原生环境使用 `TauriTopicPort` 调用六个本机命令，保留结构化错误码且失败时绝不回退到浏览器存储。浏览器预览环境使用 `BrowserTopicPort` 在 IndexedDB 中分表保存 `summaries`、`bodies` 与固定大小 `operations` 凭证，不写入 `localStorage`，提供同形读写、原子版本冲突校验、摘要幂等重放与锚点边界校验。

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
| 关键实现 | src/lib/topics/types.ts::TopicPort |
| 关键实现 | src/lib/topics/errors.ts::TopicError |
| 关键实现 | src/lib/topics/errors.ts::normalizeTopicError |
| 关键实现 | src/lib/topics/errors.ts::isTopicError |
| 关键实现 | src/lib/topics/errors.ts::topicErrorCode |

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

## F-TOP-003 本机主题备份与事务恢复

应用启动时通过 `topics::backup::open` 创建绑定应用数据目录与共享文件锁的 `LocalStore`，通过桌面与 Android 共用的三个 Tauri 命令 `list_topic_backups`、`create_topic_backup` 和 `restore_topic_backup` 管理本机主题备份。备份从 SQLite WAL 一致视图提取本机业务表、`topics/.assets` 受管图片与白名单设置，校验完整性后按内容摘要发布到 `topics/backups/`。恢复校验受控备份标识、文件摘要、表结构与外键约束，自动保留恢复前手动安全快照，并在独占写锁下阻止旧保存请求跨越恢复事务。后台按 UTC 自然日触发自动备份并只轮换最近七份自动备份。原生前端在次级设置中提供数据备份入口与恢复二次确认，通过串行写入屏障在备份或恢复前等待画布、会话与配置落盘，并在恢复成功后永久阻断旧会话回写直至页面重载。当前仅限原生环境可用且不回退到浏览器存储，尚未接入主编辑器主题读写（`TopicPort`）、协作或委托功能。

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
| 关键实现 | src/App.svelte::<module> |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 活跃库存在 WAL 读取事务和未检查点修改时，手动备份从一致视图复制本机业务表（必含 `topics`、`topic_task_ids` 与 `topic_operations`，并包含主库已存在的本机扩展业务表）、`topics/.assets` 受管图片与白名单设置到临时库，通过完整性、元数据与锚点校验并刷盘后，以 `m-<时间戳>-<摘要>.sqlite3` 无覆盖发布。备份排除认证、会话、同步、项目文件关联 `projects`、账号、未知偏好字段及含路径特征的字符串。恢复后业务表、受管图片与白名单设置回到快照状态，保留当前库中的非白名单表以及 `config.json` 中的非白名单字段，并在恢复前自动创建一份手动安全快照，可通过恢复该安全快照撤销本次恢复 | src-tauri/src/topics/backup/tests.rs::wal_snapshot_preserves_local_data_and_safety_copy_without_credentials |
| S-02 | 异常 | 恢复前验证受控备份标识格式、普通文件属性与 SHA-256 摘要，拒绝路径遍历、损坏或被篡改的备份并返回 `TOPIC_INVALID`，活跃库数据保持不变。恢复事务中数据库写入失败返回 `TOPIC_STORAGE`，活跃库完整回滚且恢复前生成的安全快照仍保留 | src-tauri/src/topics/backup/tests.rs::invalid_id_corruption_and_failed_transaction_keep_live_data |
| S-03 | 并发 | 恢复以只读不可变模式挂载快照并关闭 `trusted_schema`，在 `IMMEDIATE` 事务内核对表集合与列清单，表结构不兼容时返回 `TOPIC_INVALID` 且不改写活跃库。恢复持有独占写锁与共享文件锁期间，到达的主题写入请求经 `LocalStore.mutate` 立即返回 `TOPIC_LOCKED`，禁止排队到恢复完成后覆盖已回退的版本 | src-tauri/src/topics/backup/tests.rs::changed_columns_and_in_flight_restore_cannot_overwrite_newer_edits |
| S-04 | 正常 | 自动备份以 `a-<时间戳>-<摘要>.sqlite3` 发布，按 UTC 自然日去重，同一天内重复触发不生成新副本。新自动备份创建成功后才删除更早的自动备份，仅保留最近七份自动备份且永不删除手动备份。若受管附件损坏导致自动备份失败，中止发布且不轮换现有备份 | src-tauri/src/topics/backup/tests.rs::rotation_only_expires_automatic_snapshots_after_success |
| S-05 | 约束 | 后台自动备份由非空 `list_topics` 或主题写命令成功后通过 `LocalStore.schedule` 异步触发，并以原子时间戳去重并发调度。成功时下次检查推迟到次日 UTC 零点，失败时输出 stderr 日志并退避一小时，不阻塞前台读写。备份与恢复仅面向本机应用数据目录，三个备份命令不承载多人权限校验或远端授权，也不覆盖外部 Markdown 文件目录的 `.assets` 附件。`topics`、`topics/backups`、`topics/.assets`、`config.json` 或备份文件为符号链接或非法类型时拒绝执行。恢复图片校验大小上限与内容摘要后经 `canvas_assets::put` 写回 `topics/.assets` 且不删除目录中额外图片，写入 `config.json` 后若事务提交失败则恢复原 `config.json` 状态 | - |
| S-06 | 正常 | 前端 `TauriTopicBackupPort` 按约定调用 `list_topic_backups`、`create_topic_backup` 与 `restore_topic_backup`，透传并归一内核结构化错误码，非结构化异常归类为 `TOPIC_IO`，失败时绝不回退到浏览器存储。快照时间按本地时间输出无斜杠无中点的定宽格式并对非法时间戳返回空串 | src/lib/topics/backups.test.ts::TauriTopicBackupPort > 按现有 Rust 命令名与参数调用列表、手动备份与恢复, src/lib/topics/backups.test.ts::TauriTopicBackupPort > 保留内核错误码并在失败时不回退到浏览器存储, src/lib/topics/backups.test.ts::formatBackupTime > 按本地时间输出无斜杠无中点的定宽格式并容错非法时间戳 |
| S-07 | 并发 | `createTopicBackupController` 执行串行写入屏障，备份或恢复前按序锁定界面并依次等待画布、全部编辑会话与配置保存完成后再调用原生命令，拒绝并发备份或恢复请求（返回 `TOPIC_LOCKED`）。画布、会话或配置任一阶段保存失败时抛出 `TopicBackupFlushError`、中止原生调用、解除锁定并允许重试 | src/lib/topics/backups.test.ts::createTopicBackupController > 创建备份按序锁定并等待画布、会话与配置保存完成后再调用原生命令, src/lib/topics/backups.test.ts::createTopicBackupController > 画布、会话或配置任一保存失败时中止操作、解除锁定并允许重试, src/lib/topics/backups.test.ts::createTopicBackupController > 拒绝并发备份或恢复请求 |
| S-08 | 正常 | `SettingsPanel` 仅在原生环境（含桌面端与 Android 非桌面端）挂载折叠的数据备份入口，浏览器预览不显示该区块。展开后拉取并按时间倒序展示快照时间、自动或手动类型及大小，点击立即备份将新快照置顶并提示结果，且随界面语言切换即时更新中英文文案 | src/lib/topics/TopicBackups.spec.ts::SettingsPanel 数据备份入口与交互 > 浏览器预览不显示数据备份入口, src/lib/topics/TopicBackups.spec.ts::SettingsPanel 数据备份入口与交互 > 原生环境（含 Android 非桌面）展开后展示快照时间、类型、大小并支持英文切换 |
| S-09 | 异常 | 点击恢复某条快照时展示二次确认并告知会先自动保留当前副本，默认聚焦取消按钮，点击取消或按 `Escape`（不冒泡关闭外层设置弹窗）均不触发写入或恢复。恢复失败时展示错误、保留确认态且不冻结重载，允许直接重试。恢复成功后永久阻断旧会话的配置与正文回写（含 `beforeunload` 与迟到定时器）及后续列表读取（返回 `TOPIC_LOCKED`），随后冻结会话并重载应用 | src/lib/topics/backups.test.ts::createTopicBackupController > 恢复失败时保留状态不冻结不重载\，重试成功后永久阻断回写, src/lib/topics/TopicBackups.spec.ts::SettingsPanel 数据备份入口与交互 > 恢复前二次确认告知先保留当前副本\，取消与 Escape 均不动数据, src/lib/topics/TopicBackups.spec.ts::SettingsPanel 数据备份入口与交互 > 恢复失败保留状态可重试\，恢复成功后阻止 beforeunload 与迟到配置回写 |
