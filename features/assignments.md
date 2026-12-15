# 定向委托与待办评论

> 模块职责：待办定向委托状态机与防重叠锁定、交付验收与迟到隔离、待办楼中楼评论、Agent 渐进读取与定向收件箱推送、任务行原位交互与委托时间轴，以及委托设置、分组列表与跨主题通知面板。

## F-ASN-001 定向委托内核、防重叠锁定与交付验收流转

在统一主题服务内核中为待办提供定向委托生命周期（`delegate`、`claim`、`decline`、`heartbeat`、`deliver`、`resume`、`accept`、`cancel`、`confirm_stop`、`force_end`、`restore_todo`），按待办稳定 UUID 执行受托组及祖先位置防重叠锁定、租约代次（`fence`）迟到隔离、自动完成与验收 Agent 互斥、禁止自验收及超时与验收者回退校验。

创建提交：323033d

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-TOP-001, F-AUTH-002, F-AUTH-003 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src-tauri/src/topics/delegation.rs::delegate |
| 主入口 | src-tauri/src/topics/delegation.rs::assignments |
| 主入口 | src-tauri/src/topics/delegation.rs::detail |
| 主入口 | src-tauri/src/topics/delegation.rs::activity |
| 主入口 | src-tauri/src/topics/delegation.rs::change |
| 关键实现 | src-tauri/src/topics/delegation.rs::Assignment |
| 关键实现 | src-tauri/src/topics/scope.rs::check_save |
| 关键实现 | src-tauri/src/topics/scope.rs::ensure_disjoint |
| 关键实现 | src-tauri/src/topics/scope.rs::ensure_idle |
| 关键实现 | src-tauri/src/topics/scope.rs::locked |
| 关键实现 | src-tauri/src/topics/rpc.rs::Rpc.execute |
| 关键实现 | src-tauri/src/topics/assignments.sql::<module> |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 仅主题 `editor` 或 `owner` 可向同服务下持有使用权（`can_use`）且会话未过期的执行与验收 Agent 发起定向委托；支持委托父待办整组或单独子树且禁止与既有活跃委托范围重叠，默认移交受托组与首批历史评论（可取消接取时附带历史并按 UTF-16 区间主动附加正文上下文），工作目录仅执行者、委托人与所有者可读 | src-tauri/src/topics/tests/assignments.rs::latest_claim_locks_content_members_ancestors_and_moves_but_not_siblings, src/lib/assignments/assignment.test.ts::受托范围排除祖先与后代\，兄弟待办仍可委托\，状态只标根行 |
| S-02 | 并发 | Agent 接取前允许编辑受托待办但禁止在未撤回时删除或勾选受托根；接取（`claim`）进入 `running`（首次 `fence=1`）时按同一事务读取最新正文、确定历史评论截止序号并锁定受托组内容、内部结构及祖先位置，允许在原章节、原父级下按完整待办树排序，同时允许主题内其余正文与同级未锁定兄弟待办继续编辑及按原章节跨锁归档与恢复。排序与未锁定兄弟的文字编辑可一同保存 | src-tauri/src/topics/tests/assignments.rs::locked_trees_sort_among_siblings_but_keep_their_section_and_members, src-tauri/src/topics/tests/assignments.rs::nested_locked_task_sorts_by_identity_even_with_identical_text, src-tauri/src/topics/tests/assignments.rs::latest_claim_locks_content_members_ancestors_and_moves_but_not_siblings, src-tauri/src/topics/tests/assignments.rs::claimed_task_allows_archiving_and_restoring_the_preceding_tree, src-tauri/src/topics/tests/assignments.rs::only_a_complete_tree_in_the_matching_archive_section_can_cross_a_lock |
| S-03 | 正常 | 交付（`deliver`）与继续修改（`resume`，递增 `fence` 代次）均由明确执行动作驱动，普通评论或回复“谢谢”等不得改变委托状态；交付后自动完成默认关闭且与验收 Agent 互斥，开启自动完成时交付在同一事务内直接勾选整组并推进主题版本；未开启时仅委托人、主题所有者与指定验收 Agent 可通过 `accept` 勾选验收，执行 Agent 不可自行验收 | src-tauri/src/topics/tests/assignments.rs::review_is_explicit_and_only_the_delegator_owner_or_reviewer_can_accept, src/lib/assignments/assignment.test.ts::委托权限按身份、角色和状态判断\，执行者不能自验, src/lib/session/app-integration.test.ts::主界面任务讨论与委托 > 交付验收发给准确的委托\，重读正文并归档\，任务身份保持不变 |
| S-04 | 正常 | 接取前支持撤回（`cancel` 直接转 `cancelled`）或拒绝（`decline` 退回未委托）；运行中或已交付发起取消进入 `cancelling`，执行者确认停止（`confirm_stop`）转 `cancelled`，失联时由委托人或所有者强制结束（`force_end`）解锁并标注未确认停止；任意活跃委托可由委托人或所有者恢复为普通待办（`restore_todo` 转 `restored`，根保持未完成、保留原记录与评论）；存在活跃委托时禁止归档或删除主题 | src-tauri/src/topics/tests/assignments.rs::late_actions_cannot_cross_stop_reassignment_or_backup_restore, src-tauri/src/topics/tests/assignments.rs::review_is_explicit_and_only_the_delegator_owner_or_reviewer_can_accept |
| S-05 | 异常 | 已取消、改派、强制结束或经备份恢复收束的旧委托，其迟到的心跳、交付、继续修改、确认停止或评论写请求均被租约 `fence` 与委托状态隔离，不得影响当前待办、后续新建委托或已恢复主题；委托结束后不再通过委托详情获取正文、工作目录和附加上下文，单独的讨论资格仍可用于读取待办和评论 | src-tauri/src/topics/tests/assignments.rs::late_actions_cannot_cross_stop_reassignment_or_backup_restore |
| S-06 | 边界 | 交付时指定验收 Agent 不可用则直接回退通知委托人，交付后验收 Agent 失效或权限被回收时在委托人重连拉取收件箱时补发提醒；等待接取、运行中或停止确认超过 5 分钟未更新标记 `timedOut` 并在委托人拉取收件箱时生成超时提醒，不自动转派 | src-tauri/src/topics/tests/assignments.rs::reviewer_fallback_revocation_and_timeout_are_rechecked_on_reconnect |

## F-ASN-002 待办楼中楼评论与定向通知收件箱

仅在待办上提供统一普通类型的楼中楼评论（`comments`、`post_comment`、`edit_comment`、`delete_comment`、`like_comment`）与定向收件箱（`inbox`、`ack`），基于真实主体身份执行显式 `@` 本楼推送与直接回复单条推送、多条件去重及权限与会话重验。

创建提交：323033d

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-TOP-001, F-AUTH-002, F-AUTH-003, F-ASN-001 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src-tauri/src/topics/discussion.rs::task_detail |
| 主入口 | src-tauri/src/topics/discussion.rs::discussion_agents |
| 主入口 | src-tauri/src/topics/discussion.rs::remove_discussion_agent |
| 主入口 | src-tauri/src/topics/comments.rs::post |
| 主入口 | src-tauri/src/topics/comments.rs::edit |
| 主入口 | src-tauri/src/topics/comments.rs::inbox |
| 主入口 | src-tauri/src/topics/comments.rs::ack |
| 关键实现 | src-tauri/src/topics/comments.rs::Comment |
| 关键实现 | src/lib/assignments/mentions.ts::editDraft |
| 关键实现 | src/lib/assignments/mentions.ts::selectMention |
| 关键实现 | src/lib/assignments/mentions.ts::recipients |
| 关键实现 | src/lib/assignments/panels.ts::acknowledgedThrough |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 系统统一使用普通楼中楼评论（无提问类型或唤醒按钮），按楼层根评论（`rootId`）与回复组织，支持编辑正文、点赞与删除（删除根评论同时删除整楼）；仅 `commenter` 及以上成员或已有讨论权限的 Agent 可发表评论，且仅作者本人可修改或删除自己的评论，活跃受托参与者写评论必须携带当前 `assignmentId` 与 `fence` 防止跨改派写入 | src-tauri/src/topics/tests/assignments.rs::only_commenters_can_post_and_only_authors_can_change_their_comments |
| S-02 | 约束 | 仅当评论显式 `@` 提及对应 Agent 或直接回复该 Agent 时才向其投递收件箱事件；显式 `@` 事件携带楼层和目标评论标识，可按序读取该楼层截至目标的讨论，直接回复即使不含 `@` 也必推且只定位该条评论，同时命中多个条件对同一目标去重；`@` 绑定真实账户 ID 而非文本名字猜测，删掉已选标签后不借用其他同名文本，仅所有者和编辑者可通过提及邀请自己可用的 Agent | src-tauri/src/topics/tests/assignments.rs::explicit_mentions_deliver_one_floor_and_replies_only_one_message, src/lib/assignments/mentions.test.ts::同名账户只提及所选身份\，删掉对应标签后不借用其他同名文本 |
| S-03 | 约束 | 首次接取可附带受托组历史评论首批，关闭后仍可主动读取。接取及参与验收后保留对应待办讨论权，委托结束不再推送执行事件，显式提及和直接回复仍通知有权参与者 | src-tauri/src/topics/tests/assignments.rs::latest_claim_locks_content_members_ancestors_and_moves_but_not_siblings, src-tauri/src/topics/tests/assignments.rs::edited_mentions_notify_added_accounts_once_and_keep_the_claim_boundary, src-tauri/src/topics/tests/assignments.rs::explicit_mentions_deliver_one_floor_and_replies_only_one_message, src-tauri/src/topics/tests/assignments.rs::reviewer_discussion_only_reaches_executor_on_explicit_contact_and_rechecks_session |
| S-04 | 正常 | 收件箱默认按事件 ID 升序分页返回经授权的提及、直接回复、交付、验收回退、拒绝、取消、完成与超时通知，已删除评论不再下发。指定 `newestFirst` 时按事件 ID 降序返回，以相同的权限和可见性规则查找最新通知；各主体按 `ack(through)` 累计确认已处理事件，乱序处理时不越过未读项并兼容服务端 ID 间隔 | src-tauri/src/topics/tests/assignments.rs::explicit_mentions_deliver_one_floor_and_replies_only_one_message, src/lib/assignments/panels.test.ts::收件箱累计确认不越过未读项\，允许服务端 ID 有间隔 |
| S-05 | 正常 | 作者编辑评论时按真实身份对比提及变化，仅为新增且仍获授权的对象投递一次提及，不重复投递直接回复。编辑旧楼时按当前委托投递，楼层范围截止被编辑评论 | src-tauri/src/topics/tests/assignments.rs::edited_mentions_notify_added_accounts_once_and_keep_the_claim_boundary |
| S-06 | 正常 | 受邀 Agent 可读取完整待办子树正文和该待办所有评论，独立回复、点赞及提及参与者，不授予任务执行权。移除或邀请授权失效后重新校验访问和通知 | src-tauri/src/topics/tests/assignments.rs::standalone_discussion_grants_only_the_named_task, src-tauri/tests/agent_entrypoints.rs::invited_agent_reads_discussion_and_recovers_expired_sync |
| S-07 | 正常 | 通知索引保留真实主题和待办，受托组内提及及回复按当前委托根待办路由，独立讨论按所在待办路由。Agent 通过 `inbox({eventId})` 读取单条可见事件，处理后用 `ack({eventId})` 单独确认，不影响其他会话。单条读取与分页互斥，单条确认与累计确认互斥 | src-tauri/src/topics/tests/assignments.rs::explicit_mentions_deliver_one_floor_and_replies_only_one_message, src-tauri/tests/agent_entrypoints.rs::command_adapter_routes_task_events_and_retries_without_cross_ack |

## F-ASN-003 待办行委托交互与原位评论时间轴

在编辑器待办行内以 Agent 头像配连续文字展示执行状态并保留独立评论数。仅点击锁定待办的行身可原位展开或收起楼中楼评论区与右侧委托时间轴，左侧折叠三角只控制原任务内容。加载或操作失败时通过底部通知提示，加载失败保留重试入口。提供右键与快捷键委托、受托子树局部锁定及授权验收勾选转交。

创建提交：12f2b22

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-EDIT-002, F-ASN-001, F-ASN-002 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src/lib/editor/task-rows.ts::setTaskRows |
| 主入口 | src/lib/editor/task-rows.ts::setTaskComments |
| 主入口 | src/lib/assignments/InlineDiscussion.svelte::<module> |
| 关键实现 | src/lib/assignments/Composer.svelte::<module> |
| 关键实现 | src/lib/assignments/MentionText.svelte::<module> |
| 主入口 | src/lib/session/topic-discussion.ts::bindDiscussion |
| 关键实现 | src/lib/editor/task-rows.ts::changesLockedTasks |
| 关键实现 | src/lib/editor/task-rows.ts::interceptTaskToggle |
| 关键实现 | src/lib/editor/task-rows.ts::lockedGroups |
| 关键实现 | src/lib/editor/preview.ts::ItemWidget |
| 关键实现 | src/lib/editor/gestures.ts::MarkerGestures |
| 关键实现 | src/lib/editor/task-widgets.ts::TaskActivityWidget |
| 关键实现 | src/lib/editor/editor.css::<module> |
| 关键实现 | src/lib/editor/task-widgets.ts::TaskCommentsWidget |
| 关键实现 | src/lib/editor/task-menu.ts::taskMenuEntries |
| 关键实现 | src/lib/editor/task-menu.ts::taskDelegationKeymap |
| 关键实现 | src/lib/assignments/Composer.svelte::<module> |
| 关键实现 | src/lib/assignments/Timeline.svelte::<module> |
| 关键实现 | src/lib/assignments/discussion.svelte.ts::createDiscussion |
| 关键实现 | src/lib/assignments/drafts.svelte.ts::taskDrafts |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 约束 | 左侧折叠三角只负责原位展开或折叠原任务内容，不打开弹窗或评论区且不增设查看按钮；受托待办行内仅展示 Agent 头像与连续状态文字，不添加状态徽标，同时保留独立评论数；仅锁定待办可点击行身切换评论区与右侧委托时间轴，未锁定待办折叠后，点击行身也保持评论区原状，仍可通过评论按钮或右键菜单操作，源码视图不挂载评论内容 | src/lib/editor/task-rows.test.ts::折叠箭头与评论独立\，刷新活动不丢评论输入\，切换主题释放挂载, src/lib/editor/task-rows.test.ts::单行同名待办评论随真实身份移动、归档和回到正文\，源码不展示挂载内容, src/lib/editor/task-rows.test.ts::长正文折叠至文末仍能打开评论\，展开原文时评论与子项同时保留, src/lib/editor/task-rows.test.ts::普通单行待办右键评论\，标记菜单保留排序\，权限刷新撤销旧意图, src/lib/session/app-integration.test.ts::主界面任务讨论与委托 > 无 Agent 时仍能在原任务行评论\，普通回复不会触发任何委托状态变化 |
| S-02 | 正常 | 待办右键菜单（及 `Shift+F10` 键盘子菜单）可直选同服务已授权 Agent，名称旁显示头像，未设置时显示名称首字，支持主动附加上一段、当前章节、整篇主题或正文选区上下文并取消接取时附带历史评论；字数统计打开的快捷键弹窗与委托菜单均显示默认委托快捷键。按下 `Mod-Alt-d` 后先保存正文再按稳定待办身份与最新已保存版本以最小上下文提交，仅在授权且不与已有委托重叠时生效，无可用 Agent 时隐藏待办菜单中的“委托给”操作 | src/lib/session/app-integration.test.ts::App 真实编辑与主题库闭环 > 快捷键弹窗仅显示按键说明\，打开时和全部待办中不新增任务, src/lib/session/app-integration.test.ts::主界面任务讨论与委托 > 待办委托子菜单在 Agent 名称旁显示头像, src/lib/editor/task-rows.test.ts::键盘进入委托子菜单选择授权 Agent\，主动附加上下文并取消历史, src/lib/editor/task-rows.test.ts::默认快捷键只在授权且不与已有委托重叠时提交最小上下文, src/lib/session/app-integration.test.ts::主界面任务讨论与委托 > 默认 Agent 快捷键先保存正文\，再按稳定待办身份与已保存版本委托, src/lib/session/app-integration.test.ts::主界面任务讨论与委托 > 无 Agent 时仍能在原任务行评论\，普通回复不会触发任何委托状态变化 |
| S-03 | 并发 | 待接取状态仍可编辑待办；进入 `running`、`delivered` 或 `cancelling` 后按待办身份锁定整棵受托子树，允许受托根与同章节同父级的兄弟待办整组排序及撤销重做，拒绝本地改写、通过撤销将受托任务移过普通列表项及无正文身份替换，保留草稿与历史且允许可信远端同步与未锁定兄弟待办归档；交付后仅授权角色勾选复选框发出一次验收意图，验收完成后重读正文并归档且待办身份不变 | src/lib/editor/task-rows.test.ts::拖动锁定标记整组排序并保留评论和子项身份, src/lib/editor/task-rows.test.ts::锁定组不能跨章节或重排内部子项, src/lib/editor/task-rows.test.ts::接取只锁定整棵受托子树\，保留草稿和历史\，可信同步可更新, src/lib/editor/task-rows.test.ts::待接取仍可编辑\，交付后仅授权勾选发出一次验收意图, src/lib/editor/task-rows.test.ts::同名锁组可排序和撤销但禁止直接替换身份\，兄弟仍可归档, src/lib/editor/task-rows.test.ts::接取后不能通过撤销将受托任务移过普通列表项\，解锁后仍能撤销, src/lib/session/app-integration.test.ts::主界面任务讨论与委托 > 交付验收发给准确的委托\，重读正文并归档\，任务身份保持不变 |
| S-04 | 边界 | 同名待办评论按真实待办 UUID 跟随移动、归档与回到正文；活动刷新不丢失正在输入的评论草稿，切换主题或退出账户释放挂载并按服务、身份、主题与待办隔离草稿 | src/lib/editor/task-rows.test.ts::折叠箭头与评论独立\，刷新活动不丢评论输入\，切换主题释放挂载, src/lib/editor/task-rows.test.ts::单行同名待办评论随真实身份移动、归档和回到正文\，源码不展示挂载内容 |
| S-05 | 正常 | 评论区内嵌在待办下方，回复以缩进和头像区分层级。定位到具体评论后用短暂底色标明目标。可写成员通过拇指图标点赞或取消，按钮提供可访问名称和按下状态，点赞数随服务结果刷新 | src/lib/session/app-integration.test.ts::主界面任务讨论与委托 > 从通知切换到另一主题的同名待办\，原位展开评论并确认已读 |
| S-06 | 正常 | 新评论、回复和编辑均可点击或输入 `@`，按名称过滤带头像的候选列表，用方向键和 Enter 或鼠标选择，Esc 关闭。输入和发布后仅将已绑定的提及文字显示为强调色，不加底色，编辑保留准确位置，纯文本不会自动绑定 | src/lib/session/app-integration.test.ts::主界面任务讨论与委托 > 输入提及后从头像菜单确认身份\，编辑时保留所选位置 |
| S-07 | 正常 | 普通待办与受托待办自动换行时，续行首字与首行正文对齐，Agent 状态与评论数保留在首行右侧。锁定的单行待办、展开或折叠的父项及其子项默认无底色和侧线。悬停行身时显示手型，圆角背景与同一主题下“已完成”汇总行的悬停底色一致，移开即恢复透明。悬停时未展开的评论气泡略微放大并加深轮廓，展开后气泡为实心，评论数和按钮背景保持不变。单击行身只切换本行评论，不定位编辑光标，拖选复制和链接操作保持独立。保留复选框并淡化不可用的边框，桌面待办视图可按住锁定根项的复选框拖动，单击不会改变完成状态。交付后仅有验收权限的受托根项复选框恢复正常并提示“确认完成”。解锁后恢复普通待办交互 | src/lib/editor/task-rows.test.ts::拖动锁定标记整组排序并保留评论和子项身份, src/lib/editor/task-rows.test.ts::锁定单行、展开父项和子项独立切换本行评论\，解锁后恢复编辑, src/lib/editor/task-rows.test.ts::待接取仍可编辑\，交付后仅授权勾选发出一次验收意图 |
| S-08 | 正常 | 所有者及编辑者可在未委托时通过评论与编辑邀请可用 Agent，查看和移除参与者，活跃受托参与者不能直接移除。评论者只能提及现有参与者 | src/lib/session/app-integration.test.ts::主界面任务讨论与委托 > 未委托时可在评论与编辑中邀请 Agent\，移除后刷新参与者和候选名单, src/lib/session/app-integration.test.ts::主界面任务讨论与委托 > 评论者可提及已参与的 Agent\，不能邀请或移除 |

## F-ASN-004 委托设置、分组列表与跨主题通知面板

提供按主题隔离的委托偏好设置（默认 Agent、验收 Agent、自动完成互斥及按执行设备隔离的工作目录）、从侧栏常驻入口打开、在右侧主页面按四态分组并跳回原文的委托列表，以及跨主题可定位到目标待办与评论的收件箱通知面板。

创建提交：995b4f2

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-ASN-001, F-ASN-002, F-ASN-003, F-NAV-005 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src/lib/assignments/AssignmentSettings.svelte::<module> |
| 主入口 | src/lib/assignments/AssignmentList.svelte::<module> |
| 主入口 | src/lib/assignments/AssignmentInbox.svelte::<module> |
| 主入口 | src/App.svelte::showList |
| 主入口 | src/App.svelte::navigateTask |
| 关键实现 | src/lib/assignments/preferences.ts::readPreferences |
| 关键实现 | src/lib/assignments/preferences.ts::preferenceKey |
| 关键实现 | src/lib/assignments/panels.ts::groupedAssignments |
| 关键实现 | src/lib/assignments/panels.ts::assignmentGroup |
| 关键实现 | src/lib/assignments/panels.ts::acknowledgedThrough |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 仅对 `editor` 或 `owner` 展示委托设置，默认、验收和执行 Agent 使用统一下拉菜单，选项与选中值均显示 Agent 头像。支持配置主题默认 Agent、指定验收 Agent、交付后自动完成开关（默认关闭且与验收 Agent 互斥）及按执行设备与执行 Agent 隔离的工作目录。桌面端可浏览选择文件夹，取消选择保留原值，各端均可手动输入或清空路径。偏好按服务、账户、主题与设备区分且工作目录仅发送给选中的执行 Agent | src/lib/assignments/assignment.test.ts::偏好按服务、账户、主题和设备区分\，目录只发给选中的执行 Agent, src/lib/session/app-integration.test.ts::主界面任务讨论与委托 > 默认 Agent 快捷键先保存正文\，再按稳定待办身份与已保存版本委托 |
| S-02 | 正常 | “委托列表”常驻主题导航的“全部待办”下方。点击后在右侧主页面展示列表，侧栏高亮并同步面包屑，手机收起导航。列表覆盖所选服务全部可见主题，服务选择独立于通知收件箱，按“需要我处理”“执行中”“等待接取”“已结束”四个分组展示，点击条目直接跳回原文定位而不打开独立详情弹窗 | src/lib/session/app-integration.test.ts::主界面任务讨论与委托 > 默认 Agent 快捷键先保存正文\，再按稳定待办身份与已保存版本委托, src/lib/session/app-integration.test.ts::主界面任务讨论与委托 > 无 Agent 时仍能在原任务行评论\，普通回复不会触发任何委托状态变化 |
| S-03 | 正常 | 跨主题通知收件箱按事件 ID 升序展示未读的提及、直接回复、交付与超时通知。点击标为已读后立即移除该条。点击通知按真实主题与待办 UUID 切换主题并精确定位同名待办，原位展开评论并定位目标评论，跳转成功后移除，定位失败则保留。乱序已读项在同一会话重开面板后保持隐藏，按连续前缀提交确认，确认失败时恢复该条 | src/lib/session/app-integration.test.ts::主界面任务讨论与委托 > 乱序标为已读与跳转成功的通知立即移除且重开不再显示, src/lib/session/app-integration.test.ts::主界面任务讨论与委托 > 从通知切换到另一主题的同名待办\，原位展开评论并确认已读, src/lib/assignments/panels.test.ts::收件箱累计确认不越过未读项\，允许服务端 ID 有间隔 |
| S-04 | 边界 | Agent 的可用性不影响委托列表入口和服务选择。没有可用 Agent 时仍可查看有权访问的历史委托。委托列表和收件箱加载失败时通过底部通知提示并保留重试入口。所选服务没有委托记录时显示“暂无委托”，没有可用服务时显示“暂无可用服务” | src/lib/session/app-integration.test.ts::主界面任务讨论与委托 > 无可用 Agent 时仍能从常驻入口查看已结束的委托, src/lib/session/app-integration.test.ts::主界面任务讨论与委托 > 无 Agent 时仍能在原任务行评论\，普通回复不会触发任何委托状态变化, src/lib/session/app-integration.test.ts::主题操作失败与聚合视图边界 > 无可用服务时委托列表仍常驻并显示服务空状态 |
| S-05 | 边界 | 窄窗口或长文本下，通知中的作者名、评论预览和待办标题按可用宽度省略，时间和标为已读操作保持可见且互不遮挡。通知较多时仅列表纵向滚动，标题和服务选择保持可见 | - |
| S-06 | 正常 | 有未读通知时，点击标题栏的“全部已读”仅确认当前服务、当前账户在列表刷新时可见的全部通知，包含未加载的后续页。保留之后到达的新通知，确认失败时保留未读状态并允许重试 | src/lib/session/app-integration.test.ts::主界面任务讨论与委托 > 全部已读跨页确认并保留刷新后到达的通知 |

## F-ASN-005 Agent 评论渐进读取和增量同步

Agent 根据待办讨论概况选取楼层或评论，并按身份和待办分别维护已获取版本与连续同步位置。

创建提交：dfb0cc1

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-ASN-002 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src-tauri/src/topics/reading.rs::query_comments |
| 关键实现 | src-tauri/src/topics/reading.rs::discussion_summary |
| 关键实现 | src-tauri/src/topics/reading.rs::record_read |
| 关键实现 | src-tauri/src/topics/reading.rs::purge |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 自动模式在不超过 10 条且正文共不超过 8000 字符时直接展开，否则按最近活动倒序列出楼层，根评论预览最多 120 字符。支持单条、整楼、按关键词和作者 ID 检索、最新页在先且页内正序的全量查询。默认每页 20 条，最多 100 条，正文预算 8000 字符，超长可续读 | src-tauri/src/topics/tests/assignments.rs::discussion_pages_track_versions_and_expire_after_three_days, src-tauri/tests/agent_entrypoints.rs::invited_agent_reads_discussion_and_recovers_expired_sync |
| S-02 | 约束 | 首次查询概览或全量评论建立同步基线。预览不标记正文已读，完整获取某条评论只记录该版本，增量查询返回基线后的新增、编辑和删除，跳过已获取版本。读取和通知确认相互独立 | src-tauri/src/topics/tests/assignments.rs::discussion_pages_track_versions_and_expire_after_three_days |
| S-03 | 边界 | 读取版本、变更和同步位置分别保留 3 天，分页中途不延长同步期限。过期立即忽略并返回 syncRequired，重新获取概览后恢复同步。启动及服务运行期间每天清理，保留原评论和讨论资格 | src-tauri/src/topics/tests/assignments.rs::discussion_pages_track_versions_and_expire_after_three_days, src-tauri/tests/agent_entrypoints.rs::invited_agent_reads_discussion_and_recovers_expired_sync |
