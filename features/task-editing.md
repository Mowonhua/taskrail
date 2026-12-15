# 任务编辑

> 模块职责：子任务完成、排序、跨锁兄弟归档、源码分区保护、编辑器待办锚点身份维护与本机恢复草稿锚点保留。

## F-EDIT-001 子任务完成与排序

完成子任务并整理完成组，支持同级任务排序与锁定受托组整组移动，以及在存在受托锁定待办组时允许未锁定兄弟待办按原章节独立归档与恢复。

创建提交：-

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-ASN-001 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src/lib/editor/index.ts::EditorController.toggleTask |
| 主入口 | src/lib/editor/index.ts::EditorController.moveItem |
| 关键实现 | src/lib/markdown/archive.ts::sortCompletedChildren |
| 关键实现 | src/lib/markdown/transactions.ts::moveItemChanges |
| 关键实现 | src/lib/editor/preview.ts::buildPreview |
| 关键实现 | src/lib/editor/task-rows.ts::changesLockedTasks |
| 关键实现 | src/lib/editor/task-rows.ts::allowsTaskMove |
| 关键实现 | src-tauri/src/topics/scope.rs::check_save |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 完成非末尾子任务后整理并收起完成组，保留条目间及列表外的分隔，不在父任务下方增加空行；撤销恢复原文 | src/lib/editor/completed-groups.test.ts::完成首个子任务后不出现额外空行, src/lib/editor/completed-groups.test.ts::完成松散子任务不在归档前叠加空行 "\n", src/lib/editor/completed-groups.test.ts::完成松散子任务不在归档前叠加空行 "\n  ", src/lib/markdown/markdown.test.ts::structure edits > 松散子任务完成和移到末尾保留 CRLF 分隔与定位 |
| S-02 | 正常 | 将文末子任务上移或将其他子任务拖到末尾时，保留列表内外分隔及文末换行状态，光标跟随原条目；撤销恢复原顺序 | src/lib/editor/completed-groups.test.ts::末尾子任务上移后不留下空行, src/lib/editor/completed-groups.test.ts::子任务拖到末尾保留原有行分隔 "", src/lib/editor/completed-groups.test.ts::松散子任务拖到末尾保留列表外分隔 "\n", src/lib/markdown/markdown.test.ts::structure edits > 松散子任务完成和移到末尾保留 CRLF 分隔与定位, src/lib/markdown/markdown.test.ts::structure edits > handles moving EOF without newline and crossing headings between top-level lists |
| S-03 | 正常 | 完成子任务、展开完成组并取消完成后，将恢复项从末尾拖回上方，源文与可见行恢复原状，父任务下方不增加空行；光标、撤销和重做保持一致 | src/lib/editor/completed-groups.test.ts::完成恢复后拖回上方不新增空行：松散列表无尾换行, src/lib/editor/completed-groups.test.ts::完成恢复后拖回上方不新增空行：松散列表有尾换行, src/lib/editor/completed-groups.test.ts::完成恢复后拖回上方不新增空行：松散列表后接归档, src/lib/editor/completed-groups.test.ts::完成恢复后拖回上方不新增空行：松散列表空行含缩进, src/lib/markdown/markdown.test.ts::structural edge cases > 松散列表末项上移保留 CRLF 尾部分隔 "" |
| S-04 | 并发 | 存在已接取受托待办组时，同级未锁定兄弟待办及其后代仍可按原章节独立完成归档与恢复，不移动或改写受托组内容且撤销可完整恢复；服务端仅允许完整未锁定待办树按匹配章节跨锁归档与恢复 | src/lib/editor/task-rows.test.ts::同名锁组可排序和撤销但禁止直接替换身份\，兄弟仍可归档, src/lib/editor/task-rows.test.ts::受托组前的兄弟及后代一同归档时不影响锁定\，撤销仍可恢复, src-tauri/src/topics/tests/assignments.rs::claimed_task_allows_archiving_and_restoring_the_preceding_tree, src-tauri/src/topics/tests/assignments.rs::only_a_complete_tree_in_the_matching_archive_section_can_cross_a_lock |
| S-05 | 约束 | 在同章节、同父级的连续待办之间，可拖动锁定根及整棵子树，也可将兄弟待办移过锁定组。排序、撤销和重做保留 UUID、原文和组内顺序。禁止改变归属、单独移动组内子项或拖动包含锁定组的祖先 | src/lib/editor/task-rows.test.ts::拖动锁定标记整组排序并保留评论和子项身份, src/lib/editor/task-rows.test.ts::锁定组不能跨章节或重排内部子项, src/lib/editor/task-rows.test.ts::接取只锁定整棵受托子树\，保留草稿和历史\，可信同步可更新, src-tauri/src/topics/tests/assignments.rs::locked_trees_sort_among_siblings_but_keep_their_section_and_members, src-tauri/src/topics/tests/assignments.rs::nested_locked_task_sorts_by_identity_even_with_identical_text |

## F-EDIT-002 待办锚点身份维护

在 CodeMirror 事务字段中为每个待办维护不写入 Markdown 源文的稳定 UUID v4 锚点（含 UTF-16 `from`、`marker`、`to` 范围及最近待办祖先 `parentId`），提供只读快照读取与带锚点重载入口，随常规编辑、同文移动、跨列表拖拽、归档整理、恢复、源码分区同步与撤销重做同步更新，并在源文替换、复制粘贴与源码删粘时保守分配新身份。本机 Rust 恢复草稿结构 `RecoveryDraft` 可选保存锚点快照并兼容旧草稿文件，已接入保存协调器、主界面主题库、实时协作与定向委托流程。

创建提交：b0f1ded

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-EDIT-001 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src/lib/editor/task-anchors.ts::taskAnchorsExtension |
| 主入口 | src/lib/editor/task-anchors.ts::getTaskAnchors |
| 主入口 | src/lib/editor/task-anchors.ts::createTaskAnchors |
| 主入口 | src/lib/editor/index.ts::EditorController.taskAnchors |
| 主入口 | src/lib/editor/index.ts::EditorController.createState |
| 主入口 | src/lib/editor/index.ts::EditorController.setText |
| 关键实现 | src/lib/editor/task-anchors.ts::taskAnchorsField |
| 关键实现 | src/lib/editor/task-anchors.ts::setTaskAnchors |
| 关键实现 | src/lib/editor/task-anchors.ts::taskAnchorHistory |
| 关键实现 | src/lib/editor/task-anchors.ts::mapTaskMarker |
| 关键实现 | src/lib/editor/task-anchors.ts::mapTaskAnchors |
| 关键实现 | src/lib/editor/archive-layout.ts::archiveLayoutSpec |
| 关键实现 | src/lib/editor/source-scope.ts::refreshSourceScope |
| 关键实现 | src/lib/editor/index.ts::EditorController.moveTo |
| 关键实现 | src/lib/markdown/archive.ts::planArchiveLayout |
| 关键实现 | src/lib/markdown/transactions.ts::moveItemPosition |
| 关键实现 | src/lib/session/save-coordinator.ts::SaveCoordinator |
| 关键实现 | src/lib/live/editor.ts::applyRemoteDocument |
| 关键实现 | src-tauri/src/recovery.rs::RecoveryDraft |
| 关键实现 | src-tauri/src/recovery.rs::validate |
| 关键实现 | src-tauri/src/recovery.rs::save |
| 关键实现 | src-tauri/src/recovery.rs::load |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 初始化与 `createTaskAnchors` 按正文顺序为所有待办生成唯一 UUID v4，不修改 Markdown 原文，并跨越中间普通列表项计算 `parentId`。纯界面事务（选区、折叠、模式切换）保持原锚点对象引用不变 | src/lib/editor/task-anchors.test.ts::待办锚点契约与初始化 > createTaskAnchors 与编辑器初始化按正文顺序生成 UUID v4 并穿透普通列表计算 parentId, src/lib/editor/task-anchors.test.ts::待办锚点契约与初始化 > 纯界面事务（折叠、选区、模式切换）不重新分配锚点对象 |
| S-02 | 正常 | 通过 `EditorOptions.taskAnchors`、`createState` 与 `restoreState` 载入或切换已持久化状态时，按精确 `from` 与 `marker` 坐标恢复原 UUID，非法、错位或重复的种子项自动生成新 UUID。`setText` 在显式传入 `taskAnchors` 时同步应用传入身份，未传入时保守重建身份 | src/lib/editor/task-anchors.test.ts::待办锚点契约与初始化 > 通过 EditorOptions.taskAnchors 与 createState 恢复持久身份\，无效或重复项生成新 UUID |
| S-03 | 正常 | 同名待办同列表移动在源文文本完全不变时精确交换原 UUID，整棵子树同列表或跨不同列表标记相邻列表移动时保留全部父子 UUID 与 `parentId`，撤销与重做均按历史反演还原对应身份 | src/lib/editor/task-anchors.test.ts::同名移动与跨列表拖拽 > 同名待办上移保持原文一致但精确交换身份\，且支持撤销与重做（尾部 ""）, src/lib/editor/task-anchors.test.ts::同名移动与跨列表拖拽 > 同名待办上移保持原文一致但精确交换身份\，且支持撤销与重做（尾部 "\n"）, src/lib/editor/task-anchors.test.ts::同名移动与跨列表拖拽 > 整棵子树跨章节移动与同列表下移保持父子全部 UUID 与 parentId |
| S-04 | 正常 | 单个任务完成归档、跨章节同名已归档任务的归档与恢复、同父项下同名子任务完成组前插、整组归档与部分子项恢复，以及源码模式勾选后切回待办执行 `normalizeArchive` 时，均通过 `planArchiveLayout` 的来源坐标映射保留原 UUID 并同步更新 `parentId` 与折叠状态，单次撤销和重做可完整还原 | src/lib/editor/task-anchors.test.ts::归档整理、完成组重排与整组恢复 > 单个任务完成触发顺序事务归档并保留原 UUID\，单次撤销与重做还原身份, src/lib/editor/task-anchors.test.ts::归档整理、完成组重排与整组恢复 > 跨章节存在多个同名已归档任务时\，新归档与恢复不按正文猜测且绝不串号, src/lib/editor/task-anchors.test.ts::归档整理、完成组重排与整组恢复 > 同父项下同名子任务完成（无论中间有无未完成项）精确前插原身份并保留折叠, src/lib/editor/task-anchors.test.ts::归档整理、完成组重排与整组恢复 > 整组归档与部分子项恢复保留全部 UUID 并同步更新 parentId, src/lib/editor/task-anchors.test.ts::归档整理、完成组重排与整组恢复 > 源码模式勾选同名任务后切回待办执行 normalizeArchive 保持原身份且可撤销 |
| S-05 | 正常 | 普通正文输入、修改标题与缩进反缩进保持原 UUID 并同步 `parentId`，回车新建空任务获得新 UUID。含归档的长文档普通编辑走双指针快路径并复用编辑点之前的锚点对象引用 | src/lib/editor/task-anchors.test.ts::常规编辑、缩进、复制、删粘与整页替换边界 > 普通输入、修改标题、回车续项与缩进反缩进维护身份和 parentId, src/lib/editor/task-anchors.test.ts::常规编辑、缩进、复制、删粘与整页替换边界 > 长文档含归档时普通文字编辑复用前缀锚点对象并保持低耗时 |
| S-06 | 约束 | 复制任务粘贴、源码删粘、覆盖方括号 `[ ]` 的源码替换与不带锚点的整页替换均保守分配新 UUID，不按正文猜测复用旧身份，但撤销删除或整页替换仍恢复原身份。源码仅替换可见待办区时隐藏归档区中的待办保留原身份，穿插非历史事务后再撤销本地编辑仍保留双方身份 | src/lib/editor/task-anchors.test.ts::常规编辑、缩进、复制、删粘与整页替换边界 > 复制任务粘贴不得复用原身份, src/lib/editor/task-anchors.test.ts::常规编辑、缩进、复制、删粘与整页替换边界 > 源码删粘不得按正文猜测恢复旧身份\，但撤销删除可恢复原身份, src/lib/editor/task-anchors.test.ts::常规编辑、缩进、复制、删粘与整页替换边界 > 整行或覆盖方括号的替换及整页替换保守分配新身份\，撤销恢复原身份, src/lib/editor/task-anchors.test.ts::常规编辑、缩进、复制、删粘与整页替换边界 > 源码仅替换可见待办区时\，隐藏归档区中的待办仍保留原身份, src/lib/editor/task-anchors.test.ts::常规编辑、缩进、复制、删粘与整页替换边界 > 插入非历史事务后撤销本地编辑仍保留双方身份 |
| S-07 | 边界 | 本机恢复草稿 `RecoveryDraft` 可选携带 `anchors` 字段。未设置 `anchors` 时序列化省略该键并兼容不含该字段的旧草稿文件。携带非空锚点数组或空数组时，校验与读写完整往返保留快照，且不对未保存正文执行主题提交级锚点校验。`anchors` 字段结构非法时返回 `RECOVERY_INVALID`，并将损坏原字节隔离到唯一 `.corrupt-*` 备份文件 | src-tauri/src/recovery.rs::tests::recovery_preserves_editor_anchors_and_accepts_legacy_drafts, src-tauri/src/recovery.rs::tests::invalid_schema_and_wrong_file_identity_each_receive_unique_backup |
| S-08 | 正常 | 同文待办在编辑器内换位后，正文文本未变但锚点 UUID 顺序变化被保存协调器识别为未保存并落盘，恢复草稿也可承载仅锚点身份变更并在重启后完整还原 | src/lib/session/save-coordinator.test.ts::主题持久化与待办锚点保存协调（真实 IndexedDB） > 同文换位（正文完全一致但锚点顺序互换）被识别为未保存并持久化到新版本, src/lib/session/app-integration.test.ts::首开直写、空白丢弃、置顶、元数据并发与旧版批量迁入 > 同文待办在编辑器内换位后\，正文不变但锚点 UUID 顺序变更仍落盘并在重启后保持, src/lib/session/app-integration.test.ts::完整搜索结果、恢复草稿、冲突和退出保存 > 恢复草稿可承载仅待办身份变更并完整恢复原待办 UUID |
| S-09 | 并发 | 实时协作接收远端同文换位或正文更新后，撤销本人输入仅撤销本地修改并保留协作者调整的待办身份；组合输入或事务被拒时保留旧基线，待重试成功后再更新锚点并保留本人撤销历史 | src/lib/live/live.test.ts::活动主题 > 仅本人输入进入撤销\，保留同文换位的身份与反向选区, src/lib/live/live.test.ts::活动主题 > 撤销本人输入「本机」保留远端同文换位, src/lib/session/app-integration.test.ts::App 真实编辑与主题库闭环 > 组合输入或事务被拒时保留旧基线\，重试同文换位后撤销本人输入仍保留远端身份 |
| S-10 | 并发 | 正文源码与归档源码编辑期间，远端更新隐藏分区时通过 `refreshSourceScope` 重建分区边界并核对完整正文与待办身份后再推进保存基线，防止关闭保存覆盖协作者对隐藏分区的修改；外部重载被拒或选用外部版本期间继续输入时保留本地草稿 | src/lib/editor/source-scope.test.ts::来源视图源码范围 > 拒绝跨隐藏区间的替换和直接写入另一视图, src/lib/session/app-integration.test.ts::App 真实编辑与主题库闭环 > '正文'源码编辑后关闭保留协作者更新的隐藏分区, src/lib/session/app-integration.test.ts::App 真实编辑与主题库闭环 > '归档'源码编辑后关闭保留协作者更新的隐藏分区, src/lib/session/save-coordinator.test.ts::主题持久化与待办锚点保存协调（真实 IndexedDB） > 外部重载被拒时不确认摘要和基线\，后续输入保留为冲突草稿, src/lib/session/save-coordinator.test.ts::异步外部读取与保存基线 > 选用外部版本时恢复写入期间的新输入使替换失效 |
