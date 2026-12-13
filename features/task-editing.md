# 任务编辑

> 模块职责：子任务完成、排序、显示、编辑器待办锚点身份维护与本机恢复草稿锚点保留。

## F-EDIT-001 子任务完成与排序

完成子任务并整理完成组，支持调整同级任务的顺序。

创建提交：-

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src/lib/editor/index.ts::EditorController.toggleTask |
| 主入口 | src/lib/editor/index.ts::EditorController.moveItem |
| 关键实现 | src/lib/markdown/archive.ts::sortCompletedChildren |
| 关键实现 | src/lib/markdown/transactions.ts::moveItemChanges |
| 关键实现 | src/lib/editor/preview.ts::buildPreview |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 完成非末尾子任务后整理并收起完成组，保留条目间及列表外的分隔，不在父任务下方增加空行；撤销恢复原文 | src/lib/editor/completed-groups.test.ts::完成首个子任务后不出现额外空行, src/lib/editor/completed-groups.test.ts::完成松散子任务不在归档前叠加空行 "\n", src/lib/editor/completed-groups.test.ts::完成松散子任务不在归档前叠加空行 "\n  ", src/lib/markdown/markdown.test.ts::structure edits > 松散子任务完成和移到末尾保留 CRLF 分隔与定位 |
| S-02 | 正常 | 将文末子任务上移或将其他子任务拖到末尾时，保留列表内外分隔及文末换行状态，光标跟随原条目；撤销恢复原顺序 | src/lib/editor/completed-groups.test.ts::末尾子任务上移后不留下空行, src/lib/editor/completed-groups.test.ts::子任务拖到末尾保留原有行分隔 "", src/lib/editor/completed-groups.test.ts::松散子任务拖到末尾保留列表外分隔 "\n", src/lib/markdown/markdown.test.ts::structure edits > 松散子任务完成和移到末尾保留 CRLF 分隔与定位, src/lib/markdown/markdown.test.ts::structure edits > handles moving EOF without newline and crossing headings between top-level lists |
| S-03 | 正常 | 完成子任务、展开完成组并取消完成后，将恢复项从末尾拖回上方，源文与可见行恢复原状，父任务下方不增加空行；光标、撤销和重做保持一致 | src/lib/editor/completed-groups.test.ts::完成恢复后拖回上方不新增空行：松散列表无尾换行, src/lib/editor/completed-groups.test.ts::完成恢复后拖回上方不新增空行：松散列表有尾换行, src/lib/editor/completed-groups.test.ts::完成恢复后拖回上方不新增空行：松散列表后接归档, src/lib/editor/completed-groups.test.ts::完成恢复后拖回上方不新增空行：松散列表空行含缩进, src/lib/markdown/markdown.test.ts::structural edge cases > 松散列表末项上移保留 CRLF 尾部分隔 "" |

## F-EDIT-002 待办锚点身份维护

在 CodeMirror 事务字段中为每个待办维护不写入 Markdown 源文的稳定 UUID v4 锚点（含 UTF-16 `from`、`marker`、`to` 范围及最近待办祖先 `parentId`），提供只读快照读取与带锚点重载入口，随常规编辑、同文移动、跨列表拖拽、归档整理、恢复与撤销重做同步更新，并在源文替换、复制粘贴与源码删粘时保守分配新身份。本机 Rust 恢复草稿结构 `RecoveryDraft` 支持可选保存锚点快照并兼容旧草稿文件。当前仅落地编辑器内核、Markdown 内核与 Rust 草稿契约，尚未接入前端恢复草稿写入、主编辑器界面、备份界面、协作、远端同步或委托流程。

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
| 关键实现 | src/lib/editor/index.ts::EditorController.moveTo |
| 关键实现 | src/lib/markdown/archive.ts::planArchiveLayout |
| 关键实现 | src/lib/markdown/transactions.ts::moveItemPosition |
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
