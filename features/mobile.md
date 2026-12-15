# 移动编辑

> 模块职责：Android 平台隔离、本机主题存储与文档导入导出、触屏交互和应用更新。

## F-MOB-001 Android 移动编辑

手机以 `app.taskrail.mobile` 作为应用标识，使用本机主题数据库并共用 Markdown 编辑规则与统一主题服务通道，支持导入外部文档（含无扩展名内容 URI）为本机主题副本且不回写来源，并允许导出到用户选择的位置。

创建提交：39021a9

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src/lib/files/android.ts::AndroidFilePort |
| 关键实现 | src/lib/platform.ts::platformCapabilities |
| 关键实现 | src/lib/editor/index.ts::EditorController.mobileCommand |
| 关键实现 | src/lib/session/topic-transfer.ts::readNativeImport |
| 关键实现 | src-tauri/src/lib.rs::delete_managed_document |
| 关键实现 | src/lib/editor/gestures.ts::MarkerGestures |
| 关键实现 | src/lib/editor/paired-symbols.ts::pairedSymbols |
| 关键实现 | src/lib/editor/paired-symbols.ts::singleSymbolPairs |
| 关键实现 | src/lib/editor/paired-symbols.ts::compositionBracketCompletion |
| 关键实现 | src/lib/editor/paired-symbols.ts::quoteDirection |
| 关键实现 | src/lib/editor/paired-symbols.ts::pairingCaret |
| 关键实现 | src/lib/editor/paired-symbols.ts::matchingBrackets |
| 关键实现 | src/lib/mobile-navigation.ts::registerDrawerGestures |
| 关键实现 | src/App.svelte::dismissPopovers |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 约束 | Android 应用标识为 `app.taskrail.mobile`，不调用桌面窗口控制、桌面更新插件和系统字体扫描 | src/lib/platform.test.ts::Android 原生环境不具备桌面窗口能力, scripts/test-mobile-native-fixes.mjs::<module> |
| S-02 | 正常 | 导入系统文档（含无扩展名内容 URI 的 ZIP 与 Markdown）复制到本机主题而不回写来源，导出写入用户选择的 URI 且取消时不写入 | src/lib/files/android.test.ts::导入系统文档只复制到私有目录\，不回写来源, src/lib/files/android.test.ts::导出使用用户选择的 URI\，取消时不写入, src/lib/session/app-integration.test.ts::首开直写、空白丢弃、置顶、元数据并发与旧版批量迁入 > Android 选择无扩展名的内容 URI 时识别 ZIP 并与 Markdown 批量导入 |
| S-03 | 正常 | 触屏可插入任务、缩进、排序及撤销，长按正文保留系统选字 | scripts/test-mobile-browser.mjs::<module> |
| S-04 | 异常 | 应用被终止后可恢复已持久化草稿 | - |
| S-05 | 正常 | 真机长按出现系统选字手柄和复制菜单，菜单显示由截图复核 | scripts/test-android-selection.mjs::<module> |
| S-06 | 约束 | 手机滚动条不占布局空间，全部主题及明暗模式保持相同布局 | scripts/test-sync-ui.mjs::<module> |
| S-07 | 正常 | 手机新建主题无弹窗直接进入空白编辑器，输入首个字符自动创建未命名主题 | scripts/test-mobile-browser.mjs::<module> |
| S-08 | 正常 | 点击正文底部留白后输入出现在可见段落，隐藏归档保持不变 | src/lib/editor/empty-task-click.test.ts::<module>, scripts/test-mobile-input.mjs::<module>, scripts/test-mobile-native-fixes.mjs::<module> |
| S-09 | 约束 | 删除手机主题从本机主题库移除并清理对应恢复草稿，删除失败保留主题与正文；私有文件删除命令拒绝目录外文件 | src-tauri/src/lib.rs::tests::managed_delete_removes_private_document_and_draft_but_rejects_external_files, src/lib/session/app-integration.test.ts::主题操作失败与聚合视图边界 > Android 原生端口删除主题\，失败时保留主题和正文\，成功时清理主题与恢复草稿（失败=false）, src/lib/session/app-integration.test.ts::主题操作失败与聚合视图边界 > Android 原生端口删除主题\，失败时保留主题和正文\，成功时清理主题与恢复草稿（失败=true）, scripts/test-mobile-native-fixes.mjs::<module> |
| S-10 | 正常 | 图标辅助栏保持可见，短通知在窄屏保持单行并留出操作空间 | scripts/test-mobile-browser.mjs::<module> |
| S-11 | 正常 | 菜单、搜索及主题下拉在外部按下时关闭，内部操作保留；手机端关闭浮层的那次按下同时取消默认的焦点转移，浮层关闭与输入法唤起不同时发生；触屏按下弹窗外部只关闭最上层，焦点不落回正文，同一次触摸不触发下层控件；手机不显示快捷键弹窗入口 | scripts/test-sync-ui.mjs::<module>, scripts/test-mobile-navigation.mjs::<module>, scripts/test-mobile-browser.mjs::<module>, src/lib/session/app-integration.test.ts::弹窗外部关闭 > 更多操作 在正文阻止冒泡时仍关闭\，内部按下保留, src/lib/session/app-integration.test.ts::弹窗外部关闭 > 搜索 在正文阻止冒泡时仍关闭\，内部按下保留, src/lib/session/app-integration.test.ts::弹窗外部关闭 > 切换主题 在正文阻止冒泡时仍关闭\，内部按下保留, src/lib/session/app-integration.test.ts::弹窗外部关闭 > 设置 内部按下保留\，遮罩上按下关闭 |
| S-12 | 正常 | 视口正中宽 50%、高 75% 的手势区内右滑展开导航，左滑收起；左侧边缘、左右两侧与顶部横滑不触发，纵向滚动也不触发 | scripts/test-mobile-navigation.mjs::<module> |
| S-13 | 正常 | 输入单个开符号（含全角与中文符号）补齐闭符号并把光标放在符号中心；桌面输入法在组合会话中提交单个符号或在补齐的闭符号前提交闭符号时同样补齐或跳过；组合期间不改写正文，输入法提交结束后才补齐，提交后的按键立即生效（不会停留在组合态）；输入法一次提交整对符号，包括组合会话中的提交，同样居中；输入法把编辑器写回的闭符号回发成新输入时保持居中，不把光标推到闭符号之后；英文单词内部的引号不补齐（避免影响撇号），汉字之后照常补齐；在一对符号内部再输入同一个开符号时补齐内层闭符号（`(` 得到 `(())`）；在补齐的闭符号前再输入闭符号会移过去而不是重复插入；输入法在新位置仍提交上一次补齐留下的闭引号时，按同一行未闭合的同类开引号的深度改写为一对开引号，同一行仍有未闭合的左引号时照常收尾，紧跟英文词字符的右单引号按撇号原样插入 | src/lib/editor/bracket-completion.test.ts::成对符号补全 > 桌面输入法在成对引号之后换到新行提交闭引号时重新开一对左引号, src/lib/editor/bracket-completion.test.ts::成对符号补全 > 桌面键盘直接输入闭引号时同样按行内引号深度重新开引号, src/lib/editor/bracket-completion.test.ts::成对符号补全 > 手机在别处输入闭引号时重新开一对左引号, src/lib/editor/bracket-completion.test.ts::成对符号补全 > 引号方向修正不影响英文撇号, src/lib/editor/bracket-completion.test.ts::成对符号补全 > 桌面输入法组合期间不补齐\，组合结束后才补出整对, src/lib/editor/bracket-completion.test.ts::成对符号补全 > 手机补齐后输入法把闭符号回发回来时保持居中\，不重复插入, src/lib/editor/paired-symbols.test.ts::输入法成对符号光标居中 > 输入法组合会话中提交成对符号后光标同样落在两符号之间, src/lib/editor/paired-symbols.test.ts::输入法成对符号光标居中 > 输入法回发把光标推到闭符号之后时移回两符号之间, src/lib/editor/inline-input.test.ts::行内格式边界输入 > bold 闭标记后输入括号时保留正文与输入节点\，提交后仍可编辑 |
| S-14 | 正常 | 切换主题后不主动聚焦正文；手指滑动正文不唤起光标，长按后的拖动保留系统选字，软键盘只在用户轻点正文后出现 | src/lib/editor/touch-focus.test.ts::<module>, scripts/test-mobile-browser.mjs::<module>, scripts/test-mobile-navigation.mjs::<module> |
| S-15 | 正常 | 更多菜单底边不超出窗口，条目超出剩余高度时只在菜单内部滚动，底部条目滚动后可见；菜单按编辑、主题管理、文档导入导出、应用操作分组，所有者的删除操作单独置底。主题导航可见时省略新建主题和设置，导航收起或显示大纲时保留两项。只读时隐藏编辑组；菜单不重复列表项的完成整组、折叠与同级排序操作，也不暴露旧版文件同步 | scripts/test-mobile-browser.mjs::<module>, src/lib/session/app-integration.test.ts::主题操作失败与聚合视图边界 > 更多菜单只提供文档与主题操作\，不重复列表项自身的折叠和排序入口\，也不暴露旧版文件同步 |

## F-MOB-002 Android 应用更新

启动时从 `Mowonhua/taskrail` 检查并按偏好下载较新的稳定版 APK，校验安装包身份，保存文档后交给 Android 系统确认安装。

创建提交：e6e2b91

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src/lib/updater/android.ts::AndroidUpdatePort |
| 关键实现 | src/lib/updater/update-coordinator.ts::UpdateCoordinator |
| 关键实现 | src-tauri/plugins/mobile/android/src/main/java/AndroidUpdater.kt::AndroidUpdater |
| 关键实现 | src-tauri/plugins/mobile/android/src/main/java/AndroidUpdater.kt::AndroidUpdateRules |
| 关键实现 | scripts/release.mjs::prepareRelease |
| 关键实现 | scripts/release-policy.mjs::verifyReleaseFiles |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 只选择当前版本之后带 arm64 APK 的最高稳定版，忽略草稿、预发布和其他仓库资产 | src-tauri/plugins/mobile/android/src/test/java/AndroidUpdateRulesTest.kt::AndroidUpdateRulesTest |
| S-02 | 正常 | 默认自动下载但不自动安装，下载成功和失败均释放监听 | src/lib/updater/android.test.ts::下载成功和失败都移除进度监听\，只有原生校验成功才完成下载, src/lib/updater/update-coordinator.test.ts::更新检查与后台下载 > 默认自动下载并保留累计进度\，但从不自动安装, src/lib/session/app-integration.test.ts::应用更新 > Android 启动检查并自动下载\，安装交接后恢复编辑且隐藏快捷键入口 |
| S-03 | 约束 | 下载包的大小、包名、发布版本、递增版本号和签名须全部校验通过 | - |
| S-04 | 正常 | 未授权安装时打开系统授权页，返回应用后可重试；系统安装器接管后解除编辑锁并保留候选 | src/lib/updater/android.test.ts::未知来源授权不足时保留候选允许重试\，系统安装器接管后应用继续运行, src/lib/updater/update-coordinator.test.ts::更新检查与后台下载 > 系统安装器接管后解除保存锁并保留安装包\，取消安装后可重新发起 |
| S-05 | 异常 | 文档或配置保存失败时不调用系统安装器 | src/lib/updater/update-coordinator.test.ts::安装前保存与失败恢复 > 保存未成功时保留安装包并禁止原生安装：refused |
| S-06 | 正常 | 没有可安装的新版本时结束检查且不创建候选 | src/lib/updater/android.test.ts::原生没有新版本时不创建下载会话 |
| S-07 | 约束 | v0.7.1 起标签发布必须包含同版本签名 arm64 APK，缺失或摘要不符时禁止公开版本；重跑不覆盖已公开资源 | scripts/release.test.mjs::<module>, scripts/release-policy.test.mjs::<module>, scripts/release-github.test.mjs::<module> |
| S-08 | 异常 | 传输连接中断时重新建立连接并从已写入字节续传；服务端忽略范围请求或资源变化时从头重写 | - |
| S-09 | 异常 | 重试耗尽后界面显示统一的网络中断提示，不暴露平台英文异常 | src/lib/updater/android.test.ts::传输中断的原始英文异常被替换为可重试的网络提示 |
