# 项目导航

> 模块职责：项目列表的标识、切换、排序、全文搜索与全部待办聚合控制。

## F-NAV-001 项目图标

每个项目可保存 Unicode 表情、Lucide 线性图标或单个字符，在左侧项目列表区分项目。图标属于本机界面配置，不写入 Markdown；没有自定义图标时显示通用文档标识。选择器按“表情/图标”分页：表情提供完整 Unicode 分类和按界面语言搜索，图标提供精选 Lucide 分类并可检索完整集合的名称、别名和中文词；两组数据懒加载，支持网格方向键、自定义输入和恢复默认。

创建提交：afa4a29

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src/lib/ProjectIcon.svelte::<module> |
| 关键实现 | src/lib/ProjectIconPicker.svelte::<module> |
| 关键实现 | src/lib/project-icons.ts::parseProjectIcon |
| 关键实现 | src/lib/project-icons.ts::serializeProjectIcon |
| 关键实现 | src/lib/emoji-icons.ts::loadEmojiDataset |
| 关键实现 | src/lib/emoji-icons.ts::searchEmojis |
| 关键实现 | src/lib/lucide-icons.ts::loadLucideDataset |
| 关键实现 | src/lib/lucide-icons.ts::searchLucideIcons |
| 关键实现 | src/App.svelte::openIconPicker |
| 关键实现 | src/App.svelte::saveProjectIcon |
| 关键实现 | src/lib/config-validation.ts::validateAppConfig |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 项目表情图标以 `emoji:表情` 保存到本机配置并在重启后恢复；从项目菜单编辑其他项目不切换当前正文 | src/lib/session/app-integration.test.ts::项目图标 > 默认显示通用标识\，右键其他项目可选择图标且不切换当前项目 |
| S-02 | 正常 | 无自定义图标时显示通用文档标识；表情页签可搜索推荐之外的完整 Unicode 数据，中文名称和标签参与匹配；可输入单个自定义字符或恢复默认，多字素输入留在对话框并提示 | src/lib/session/app-integration.test.ts::项目图标 > 搜索可找到推荐之外的表情并写回配置, src/lib/session/app-integration.test.ts::项目图标 > 可从更多菜单自定义图标、拒绝多字素输入并恢复默认, src/lib/emoji-icons.test.ts::表情数据 > 中文名称和标签可搜索\，结果优先精确名称 |
| S-03 | 正常 | 图标页签提供精选 Lucide 分类，完整集合可按英文名称、别名和中文分类词检索；选中后保存 `lucide:名称`，侧栏渲染跟随主题的线性图标，重启后恢复 | src/lib/session/app-integration.test.ts::项目图标 > 可切换到 Lucide 图标、搜索并持久化\，重启后恢复同一图标, src/lib/lucide-icons.test.ts::Lucide 图标数据 > 英文名称、别名和中文分类词均可搜索, src/lib/lucide-icons.test.ts::Lucide 图标数据 > 精选分类和常用图标全部存在于本地数据 |
| S-04 | 约束 | 配置边界只接受 `emoji:表情` 或 `lucide:名称`，拒绝裸表情、空值、多字素、非法图标名和非字符串，使配置整体失效；当前数据包的全部图标名都满足该规则 | src/lib/config-validation.test.ts::配置边界 > 项目图标只接受 emoji 和 lucide 前缀\，拒绝裸表情、多字素与非法名称, src/lib/project-icons.test.ts::项目图标引用 > 拒绝裸表情、空值、多个字素、非法图标名和非字符串, src/lib/lucide-icons.test.ts::Lucide 图标数据 > 所有图标名都能写入项目配置 |

## F-NAV-002 项目阅读位置恢复

切换项目时保存各自的视图模式、光标、折叠与滚动位置，返回项目后恢复阅读位置。

创建提交：-

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src/App.svelte::openProject |
| 主入口 | src/App.svelte::openInspiration |
| 关键实现 | src/lib/editor/index.ts::EditorController.restoreState |
| 关键实现 | src/lib/editor/index.ts::EditorController.applyUIState |
| 关键实现 | src/lib/editor/index.ts::EditorController.restoreScrollTop |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 桌面与手机在待办、归档和源码视图切换项目后恢复原滚动位置，连续切换不累积下移；覆盖顶部、靠近顶部、中部与底部，原位置超出重建后的可滚动范围时停在底部 | tests/browser-project-scroll.ts::verify, scripts/test-project-scroll.mjs::<module> |
| S-02 | 并发 | 用户主动滚动或快速切换到另一个项目后，旧的延迟恢复失效，不覆盖用户或新项目的滚动位置 | tests/browser-project-scroll.ts::verifyCancellation, scripts/test-project-scroll.mjs::<module> |

## F-NAV-003 主题全文搜索

跨主题检索主题名、各级标题、普通段落、列表与待办正文，按原始正文分区与 UTF-16 坐标返回统一命中；支持只搜待办与包含归档（含已归档主题与归档内容）筛选，避免父子重复命中和内部标记，点击命中跳回原文并展开折叠内容。

创建提交：20b0272

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-EDIT-001 |
| 触发 | F-NAV-002 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src/App.svelte::updateIndex |
| 主入口 | src/App.svelte::locate |
| 关键实现 | src/lib/markdown/search.ts::searchDocument |
| 关键实现 | src/lib/markdown/projection.ts::searchTasks |
| 关键实现 | src/App.svelte::resolveLocationUI |
| 关键实现 | src/App.svelte::toSearchResult |
| 关键实现 | src/App.svelte::searchKindLabel |
| 关键实现 | src/App.svelte::openProject |
| 关键实现 | src/lib/editor/index.ts::EditorController.focusAt |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 全文搜索按文档顺序命中主题名、各级标题、普通段落、列表和待办首行/续行，返回精确 UTF-16 坐标；勾选只搜待办仅返回待办命中，点击折叠任务或其续行命中后定位原文并展开折叠内容 | src/lib/markdown/search.test.ts::全文检索 searchDocument > 按文档顺序检索主题名、各级标题、普通段落、列表与待办正文\，并返回精确 UTF-16 坐标, src/lib/session/app-integration.test.ts::主题全文搜索与聚合排除 > 全文搜索覆盖主题名、标题、段落、列表与待办续行\，支持只搜待办并展开折叠内容, src/lib/session/app-integration.test.ts::App 真实编辑与文件闭环 > 跨项目搜索定位可展开已持久化折叠\，搜索默认排除归档 |
| S-02 | 边界 | 列表与待办只检索自身内容、不与子列表或子待办重复命中；活跃区与主题名相同的一级标题不重复返回；HTML 注释、画布 JSON、系统归档头和块级语法标记不参与命中且不进入摘要 | src/lib/markdown/search.test.ts::全文检索 searchDocument > 避免父子重复命中\，且同名文档一级标题不与主题名重复返回, src/lib/markdown/search.test.ts::全文检索 searchDocument > 过滤注释、画布 JSON、系统归档头与块语法标记\，不泄露内部标记 |
| S-03 | 正常 | 默认排除归档分区、已归档任务与已归档主题；勾选包含归档后可检索并定位已归档主题、已归档任务与归档分区非任务备注（归档备注自动切到归档源码视图），临时打开已归档主题不改写默认活跃项目；原 `searchTasks` 签名与行为不变 | src/lib/markdown/search.test.ts::全文检索 searchDocument > 支持只搜待办与包含归档筛选\，并区分已归档主题内正文与归档分区, src/lib/session/app-integration.test.ts::主题全文搜索与聚合排除 > 包含归档可检索并定位已归档主题和归档分区非任务备注\，不改写默认活跃项目, src/lib/session/app-integration.test.ts::跨项目反馈和搜索范围 > 在全部待办中打开全局搜索时\，包含归档仍可检索已完成任务 |
| S-04 | 边界 | 超过一百条命中支持分批加载并定位末项，灵感簿正文与任务参与全文搜索并可跳回原文 | src/lib/session/app-integration.test.ts::完整搜索结果、失效路径和退出保存 > 超过一百条同类搜索结果可继续加载并定位到末项原文, src/lib/session/app-integration.test.ts::灵感簿 > 全局搜索包含灵感簿任务并定位回原文\，全部待办不聚合灵感簿 |

## F-NAV-004 按主题退出全部待办聚合

以本机个人偏好 `excludedProjectIds` 记录退出全部待办聚合的主题，在项目菜单与更多操作菜单中切换退出或重新加入，仅影响全部待办视图，不影响全文搜索、折叠、定位和共享主题元数据。

创建提交：20b0272

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src/App.svelte::toggleProjectAggregation |
| 关键实现 | src/App.svelte::updateIndex |
| 关键实现 | src/App.svelte::retireProject |
| 关键实现 | src/lib/config-validation.ts::validateAppConfig |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 在项目菜单选择退出全部待办后，该主题从全部待办聚合移除并持久化到 `excludedProjectIds`，重启后保持生效且可随时重新加入；退出聚合不写入项目元数据，也不影响全文搜索与点击定位 | src/lib/session/app-integration.test.ts::主题全文搜索与聚合排除 > 按主题退出全部待办持久化为个人偏好\，仅影响聚合不影响全文搜索与正常打开 |
| S-02 | 约束 | 配置边界兼容旧配置缺省 `excludedProjectIds`，接受非空字符串数组并拒绝非数组、空串或非字符串元素；移除项目关联时同步清理对应排除记录 | src/lib/config-validation.test.ts::配置边界 > 退出全部待办偏好兼容旧配置缺省\，拒绝非数组、空串和非字符串元素 |
