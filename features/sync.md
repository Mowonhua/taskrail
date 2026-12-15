# 同步与实时协作

> 模块职责：统一主题服务的离线合并与附件传输、局域网/远端配对与加密凭据持久化、服务共享与冲突处理界面，以及活动主题实时协作与选区光标。

## F-SYN-001 主题离线同步、三方合并与画布附件传输

通过统一主题服务交换主题正文、待办锚点与画布图片，在客户端基于本地缓存支持离线编辑，联网后按共同祖先三方合并不相交修改并保留冲突双方草稿与权限代次隔离。画布快照作为完整块参与冲突判断，画布图片按 256 KiB 分块上传并校验后才发布正文，远端正文到达时以不跳动阅读位置的分段流方式写入编辑器。

创建提交：39021a9

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-TOP-001, F-TOP-002, F-CAN-002, F-EDIT-002 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src/lib/live/offline.ts::OfflineTopicPort |
| 主入口 | src/lib/sync/merge.ts::mergeContent |
| 主入口 | src/lib/live/assets.ts::topicAssets |
| 关键实现 | src/lib/sync/merge.ts::diffHunks |
| 关键实现 | src/lib/sync/merge.ts::assembleMerge |
| 关键实现 | src/lib/sync/merge.ts::defaultChoices |
| 关键实现 | src/lib/live/merge.ts::mergeTopic |
| 关键实现 | src/lib/live/cache.ts::TopicCache |
| 关键实现 | src/lib/session/save-coordinator.ts::SaveCoordinator |
| 关键实现 | src/lib/editor/index.ts::EditorController.setSynchronizedText |
| 关键实现 | src/lib/editor/sync-stream.ts::SyncStream |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 单端修改、单端结构变化与不相交段落修改收敛到相同版本，相同修改保持幂等且合并结果对称 | src/lib/sync/merge.test.ts::同步三方合并 > 合并不相交段落及项目资料且结果对称, src/lib/sync/merge.test.ts::同步三方合并 > 单端结构变化直接接收且相同修改幂等 |
| S-02 | 并发 | 两端改动同一段内容，或删除与并行修改落在同一段时保留冲突且不插入冲突标记，等待用户审阅选择 | src/lib/sync/merge.test.ts::同步三方合并 > 重叠修改保留冲突且不插入冲突标记, src/lib/sync/merge.test.ts::同步三方合并 > 删除与并行修改落在同一段内容时保留冲突 |
| S-03 | 异常 | 离线连续编辑与重启后自动合并非重叠段落并按服务和账户隔离；服务端已提交但丢回执时复用同一请求不回滚后续版本；离线期间成员权限或授权代次变化、缺少授权代次或读写间权限变更均保留本地草稿并要求人工确认，不自动覆盖 | src/lib/live/offline.test.ts::远端主题缓存 > 离线连续输入和重启后自动合并异段\，服务及账户隔离, src/lib/live/offline.test.ts::远端主题缓存 > 服务端已提交但丢回执\，复用同一请求且不回滚后续版本, src/lib/live/offline.test.ts::远端主题缓存 > 离线期间恢复编辑权\，同版本也要确认本机草稿\，断网重开可见两份, src/lib/live/offline.test.ts::远端主题缓存 > 其他窗口刷新同版本授权\，旧窗口输入仍绑定原授权（随后读到新版本=false）, src/lib/live/offline.test.ts::远端主题缓存 > 其他窗口刷新同版本授权\，旧窗口输入仍绑定原授权（随后读到新版本=true）, src/lib/live/offline.test.ts::远端主题缓存 > 读不到授权代次时不报告保存成功\，也不丢掉本地草稿, src/lib/live/offline.test.ts::远端主题缓存 > 旧缓存的草稿缺少授权代次时保留双方\，手动选择后再保存, src/lib/live/offline.test.ts::远端主题缓存 > 读写间授权变化\，事务拒绝后重读并保留草稿\，不换用新授权重试, src/lib/session/app-integration.test.ts::主界面多服务接线 > 断网自动保存为待同步草稿\，上线重放并保留远端非重叠编辑, src/lib/session/app-integration.test.ts::主界面多服务接线 > 离线编辑期间权限恢复\，重开后显示两份异段修改\，确认保留当前编辑才提交 |
| S-04 | 约束 | 外部改动、受保护草稿、服务错误（`TOPIC_INVALID`、`TASK_LOCKED`、`TOPIC_IO`）与降权均阻止静默覆盖并保留本地草稿；服务忙保留原操作等待重试而不误判冲突，失去访问权或注销后清除界面展示且仅同账户可取回未提交草稿 | src/lib/session/save-coordinator.test.ts::单文档保存协调 > 同步通过保存协调器更新正文且拒绝陈旧基线, src/lib/session/save-coordinator.test.ts::单文档保存协调 > 受保护草稿阻止同步覆盖, src/lib/live/offline.test.ts::远端主题缓存 > 服务忙保留原操作\，允许重试而不要求处理冲突, src/lib/live/offline.test.ts::远端主题缓存 > TASK_LOCKED 不转为离线成功\，保留草稿且不自动写回, src/lib/live/offline.test.ts::远端主题缓存 > TOPIC_INVALID 不转为离线成功\，保留草稿且不自动写回, src/lib/live/offline.test.ts::远端主题缓存 > TOPIC_IO 不转为离线成功\，保留草稿且不自动写回, src/lib/live/offline.test.ts::远端主题缓存 > TOPIC_FORBIDDEN 清除展示\，只有同账户可取回未提交稿, src/lib/live/offline.test.ts::远端主题缓存 > 降为只读后即使再次授权仍需确认\，注销阻断旧实例, src/lib/live/offline.test.ts::远端主题缓存 > 退出账户时丢弃迟到读取\，缓存只保留原账户的草稿 |
| S-15 | 正常 | 手机与桌面接收远端版本按差异分段写入正文并标注到达行，整段节奏固定约 160 毫秒、不随显示器刷新率变化，替换过程与结果都保持视口顶部原文行与像素偏移；阅读位置及其上方的差异随首帧一次写入，下方的插入逐段出现（多行按行组、单行按字符块，行首与带换行的插入整段写入，字符块边界不切开代理对）；源码视图同样保持阅读位置，中间帧不丢失锚点行，位移不超过 1 像素 | scripts/test-sync-scroll.mjs::<module>, src/lib/editor/sync-stream.test.ts::同步分段写入 > 阅读位置下方的行内插入按字符块分批\，且每段落在同一插入点, src/lib/editor/sync-stream.test.ts::同步分段写入 > 阅读位置及上方的差异与首个批次一次写入, src/lib/editor/sync-stream.test.ts::同步分段写入 > 行首插入整段写入：逐字出现会让行首前缀先降级再恢复, src/lib/editor/sync-stream.test.ts::同步分段写入 > 字符块边界不切开代理对 |
| S-16 | 并发 | 两端各自新增内容与任务归档、排序等结构变化按并集合并，同文换位与段落改动合并后按 UTF-16 重建坐标并保留父子待办身份，双方改动都保留且结果与调用顺序无关 | src/lib/sync/merge.test.ts::同步三方合并 > 两端各自新增与任务归档移动都保留, src/lib/sync/merge.test.ts::同步三方合并 > 排序移动与并行说明修改合并\，搬运覆盖另一端改动时保留冲突, src/lib/sync/merge.test.ts::同步三方合并 > 同一位置的两端新增都保留且与调用顺序无关, src/lib/live/offline.test.ts::远端主题缓存 > 同文换位与段落改动合并\，坐标按 UTF16 重建且保留父子身份 |
| S-17 | 并发 | 冲突按差异块逐处给出本机、对端及可并存的两端内容，两端改动结果相同的差异块直接采纳，每处可选择来源并重建合并结果；离线同段冲突重开保留双方，选择本地时再次核对对端版本 | src/lib/sync/merge.test.ts::同步三方合并 > 差异块按类型给出默认选择并支持逐块改用另一端, src/lib/sync/merge.test.ts::同步三方合并 > 两端改动结果相同时差异块直接采纳, src/lib/sync/merge.test.ts::同步三方合并 > 两端改动同一段已有内容时差异块必须选择, src/lib/live/offline.test.ts::远端主题缓存 > 同段冲突重开保留双方\，选择本地时再次核对对端版本 |
| S-18 | 并发 | 同一画布的多行快照被两端修改时按整块选择，禁止把不同字段拼成新对象；不同画布与普通段落的独立修改仍能自动合并 | src/lib/sync/merge.test.ts::同步三方合并 > 同一画布不同字段并发修改仍按完整快照冲突\，不拼接 JSON, src/lib/sync/merge.test.ts::同步三方合并 > 不同画布和普通段落独立修改仍能自动合并 |
| S-19 | 正常 | 图片引用保留在正文中，原始字节按 256 KiB 分块顺序上传至目标主题并逐块确认偏移，单图不超过 20 MiB，完整校验落盘并取得回执后才发布含图片的正文 | src/lib/sync/canvas-sync.test.ts::画布图片分块中断不发布正文\，重新迁移从首块上传并在完整回执后发布, src/lib/live/live.test.ts::图片逐块确认偏移\，拒绝跨主题、未授权和损坏的字节, src/lib/session/topic-transfer.test.ts::旧文件含画布迁入、ZIP 往返与聚合勾选（真实 IndexedDB） > 跨服务迁移先上传图片再发布正文\，按目标主题读回校验\，上传失败保留原件 |
| S-20 | 异常 | 分块中断、偏移错位、字节篡改、跨主题或未授权图片上传均拒绝发布正文并从首块重试；下载严格按目标主题的上传记录、当前有效引用与字节摘要校验 | src/lib/sync/canvas-sync.test.ts::画布图片分块中断不发布正文\，重新迁移从首块上传并在完整回执后发布, src/lib/live/live.test.ts::图片逐块确认偏移\，拒绝跨主题、未授权和损坏的字节, src-tauri/src/topics/tests/assets.rs::chunk_order_digest_session_and_current_editor_role_are_checked_before_publication |
| S-21 | 正常 | 跨服务迁移、旧文件或 ZIP 导入含画布图片的新主题时，必须先向各自新建空白目标主题上传并校验图片再发布正文，上传失败保留原件且禁止借共享目录绕过上传 | src/lib/session/topic-transfer.test.ts::旧文件含画布迁入、ZIP 往返与聚合勾选（真实 IndexedDB） > 跨服务迁移先上传图片再发布正文\，按目标主题读回校验\，上传失败保留原件, src/lib/session/topic-transfer.test.ts::旧文件含画布迁入、ZIP 往返与聚合勾选（真实 IndexedDB） > 原生旧文件和 ZIP 必须向各自空白目标上传\，裸正文不能借共享目录获取图片 |
| S-23 | 并发 | 本机正在输入、组合输入或编辑画布时暂缓写入远端版本且不覆盖编辑器，同步写入期间的新输入保留为草稿，待交互结束后继续保存或检查外部更新 | src/lib/session/save-coordinator.test.ts::单文档保存协调 > 同步写入期间的新输入保留为草稿而不替换编辑器, src/lib/session/save-coordinator.test.ts::单文档保存协调 > 正在输入或编辑画布时暂缓同步\，不写入远端内容, src/lib/session/app-integration.test.ts::App 真实编辑与主题库闭环 > 组合输入或事务被拒时保留旧基线\，重试同文换位后撤销本人输入仍保留远端身份 |

## F-SYN-002 局域网与远端服务配对及加密连接持久化

桌面端可按需启停基于固定 TLS 证书的局域网内嵌主题服务（并与独立服务端共用 HTTP 入口），自有设备通过一次性配对二维码或手动粘贴配对信息在校验固定证书后兑换同一账户会话，并在 Windows（DPAPI）与 Android（Keystore AES-GCM）上独立加密持久化远端用户连接快照。

创建提交：39021a9

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-AUTH-001, F-TOP-001 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src-tauri/src/topics/server.rs::start_topic_service |
| 主入口 | src-tauri/src/topics/server.rs::stop_topic_service |
| 主入口 | src-tauri/src/topics/server.rs::topic_service_info |
| 主入口 | src-tauri/src/topics/client.rs::topic_rpc |
| 主入口 | src-tauri/src/topics/client/vault.rs::read_topic_connections |
| 主入口 | src-tauri/src/topics/client/vault.rs::write_topic_connections |
| 关键实现 | src-tauri/src/topics/server/desktop.rs::Listener |
| 关键实现 | src-tauri/src/topics/server/http.rs::serve |
| 关键实现 | src/lib/collaboration/connections.ts::encodePairingPayload |
| 关键实现 | src/lib/collaboration/connections.ts::decodePairingPayload |
| 关键实现 | src/lib/collaboration/connections.ts::serviceScopeKey |
| 关键实现 | src/lib/collaboration/client.ts::pairDevice |
| 关键实现 | src/lib/collaboration/vault.ts::ConnectionVault |
| 关键实现 | src/App.svelte::changeConnections |
| 关键实现 | src/lib/collaboration/ServicePanel.svelte::<module> |
| 关键实现 | src-tauri/plugins/mobile/android/src/main/java/MlKitScannerActivity.kt::MlKitScannerActivity |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 桌面手动开启局域网服务后按需绑定端口并签发一次性配对二维码（仅包含 HTTPS 地址、固定证书与一次性配对码），停止服务立即释放端口；配对码在兑换前后均可按同一凭证 ID 撤销 | src-tauri/src/topics/tests/authorization.rs::one_use_pairing_can_be_revoked_before_and_after_exchange, src-tauri/src/topics/server/tests.rs::loopback_service_requires_pairing_and_releases_the_port, src/lib/collaboration/panels.spec.ts::服务与连接 > 手动开启局域网后二维码只包含 HTTPS 地址、证书和一次性配对码, src/lib/collaboration/client.test.ts::协作服务 IPC > 查询与启停命令独立于主题 RPC |
| S-02 | 约束 | 客户端发往远端的配对或 RPC 请求先校验所选固定 TLS 证书再发送配对码，拒绝不安全目标地址且不跟随重定向；配对与登录仅向所选地址发送对应凭据 | src-tauri/src/topics/server/tests.rs::pinned_tls_checks_the_selected_certificate_before_sending_a_pair_code, src-tauri/src/topics/server/tests.rs::proxy_rejects_unsafe_targets_and_does_not_follow_redirects, src/lib/collaboration/client.test.ts::协作服务 IPC > 配对和登录只向所选地址发送对应凭据 |
| S-03 | 正常 | 扫码与粘贴配对信息完整保留证书全部字节，拒绝缺少地址或配对码的非法载荷；桌面端在居中弹窗中展示 320px 二维码、有效期和复制入口，点击可放大，按 `Escape` 或点击放大图返回弹窗，再按 `Escape` 或点击弹窗外部关闭弹窗。配对信息输入框占满二级页面的内容宽度。手机端在输入框上方的标签旁显示扫码入口，进入时优先聚焦扫码按钮，拒绝相机权限时显示可读提示 | src/lib/sync/pairing-code.test.ts::扫码和粘贴配对信息保留证书全部字节\，拒绝缺少地址或配对码的内容, src/lib/collaboration/panels.spec.ts::服务与连接 > 扫码和粘贴并列连接\，切换与断开不上传主题\，注销只撤销所选会话, scripts/test-sync-ui.mjs::<module> |
| S-04 | 正常 | 扫码界面竖屏全屏取景，取景框只作引导，整幅画面由 ML Kit 连续识别，命中二维码后返回原文，关闭或取消返回空 | - |
| S-05 | 正常 | 原生远端用户连接快照独立加密持久化（不写入应用配置、`localStorage` 或备份），重启后按顺序恢复并在断开或注销后显式清除；密文损坏时拒绝覆盖直至用户显式清空，且仅主窗口可保存经认证的远端用户会话（拒绝 Agent、本机连接、地址/证书错配或敏感字段） | src-tauri/src/topics/client/vault/tests.rs::encrypted_snapshot_survives_restart_removal_and_clear, src-tauri/src/topics/client/vault/tests.rs::corrupted_ciphertext_blocks_replacement_until_explicit_clear, src-tauri/src/topics/client/vault/tests.rs::only_main_can_store_authenticated_remote_user_sessions, src/lib/collaboration/client.test.ts::原生连接快照 > 读取失败禁止以空快照覆盖凭据\，成功后按调用顺序写回不可变快照, src/lib/collaboration/client.test.ts::协作服务 IPC > 服务、固定证书或账户变化隔离数据\，轮换会话保持同一作用域 |
| S-06 | 状态 | 桌面显式切换服务或完成登录、受邀注册、配对后保存当前使用的服务，Windows 重启后恢复。没有原生加密凭据库的 Unix 桌面仅在当前进程内保留远端会话和授权。新远端会话写入凭据库成功后才切换。当前远端断开、注销或会话失效后，凭据库成功移除该连接时清除其自动注册授权，回到本机并关闭本机授权。其他连接的授权按服务地址、固定证书和登录账户分别保存 | src/lib/session/app-integration.test.ts::主界面多服务接线 > 自动注册按当前服务持久化\，凭据落盘后切换\，断开后恢复本机关闭 |
| S-07 | 异常 | 启动无法读取桌面自动注册状态时禁用开关且不写入替代配置。连接或设置保存失败时保留已确认的配置，注销写入失败后重新连接前先清除旧授权。远端不可用时保留当前服务选择，已取消的连接请求不提交迟到的结果 | src/lib/session/app-integration.test.ts::主界面多服务接线 > 自动注册读取失败时不覆盖\，连接和开关保存失败时保留原先状态, src/lib/session/app-integration.test.ts::主界面多服务接线 > 取消配对忽略迟到响应\，注销保存失败后重连先清除旧授权, src/lib/session/app-integration.test.ts::主界面多服务接线 > 断网自动保存为待同步草稿\，上线重放并保留远端非重叠编辑 |

## F-SYN-003 服务连接、成员共享与离线冲突界面

原生应用在同一设置窗口中提供“外观”“编辑器”“账户”“服务”“Agent”“系统”六个分类，账户和服务共用当前选择，Agent 管理者可配置 STDIO 和 Streamable HTTP MCP，从主题菜单管理共享成员，并在主界面呈现离线待同步状态与双草稿冲突对比处理入口。

创建提交：895b687

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-SYN-001, F-SYN-002, F-AUTH-002, F-AUTH-003, F-AGT-002, F-AGT-003, F-AGT-004 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src/lib/collaboration/ServicePanel.svelte::<module> |
| 主入口 | src/lib/collaboration/SharePanel.svelte::<module> |
| 主入口 | src/lib/collaboration/AgentPanel.svelte::<module> |
| 关键实现 | src/lib/collaboration/AgentMcpPanel.svelte::<module> |
| 关键实现 | src-tauri/src/topics/client.rs::delete_and_cleanup |
| 关键实现 | src-tauri/src/agent_cli/binding.rs::cleanup_deleted |
| 关键实现 | src/lib/Toast.svelte::<module> |
| 关键实现 | src/lib/collaboration/SettingsFlow.svelte::<module> |
| 关键实现 | src/lib/collaboration/ActionDialog.svelte::<module> |
| 关键实现 | src/lib/dialog.ts::dismissOnOutsidePress |
| 关键实现 | src/lib/collaboration/AvatarEditor.svelte::<module> |
| 主入口 | src/App.svelte::resolveConflict |
| 关键实现 | src/lib/collaboration/AccountAvatar.svelte::<module> |
| 关键实现 | src/lib/collaboration/AvatarDialog.svelte::<module> |
| 关键实现 | src/lib/avatar-presets.ts::parseAvatarPreset |
| 关键实现 | src/lib/avatar-presets.ts::presetUrl |
| 关键实现 | src/lib/pixel-avatar.ts::pixelAvatarSvg |
| 关键实现 | src/lib/SettingsPanel.svelte::<module> |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 点击侧栏头像直达“账户”，显示当前账户和所属服务，可编辑资料、切换账户、退出登录、管理设备会话和邀请码。展开设备会话或邀请码时自动加载列表，签发邀请码或撤销凭证后自动更新，无需手动刷新。签发后弹窗显示一次性邀请码和有效期，点击外部、按 Esc 或系统返回键均不关闭弹窗。只有点击唯一按钮“复制并关闭”并复制成功后才关闭，复制失败时保留邀请码供重试。编辑资料时点击头像打开预设弹窗，按发型、眼睛、嘴巴、肤色和背景分类组合 24×24 像素的正面方脸头像。背景铺满圆形，人物头部、发型和配饰完整显示并与圆边留有间距。切换分类保留其他选择，重新打开可继续调整。输入表情或选择预设时实时预览，统一点击“使用头像”确认，也可清除头像。按 Esc 或点击弹窗外部只关闭头像选择，保留原头像和资料草稿。点击右下角相机直接选择图片，页面内不展开控件。添加账户、编辑资料和配对设备使用设置右侧二级页面，保留分类导航，点击返回或按 Esc 恢复上级列表位置和焦点。表单与页面内容区左右对齐。头像与姓名、登录或注册时的姓名与密码分别按可用宽度并排或分行显示。登录和受邀注册切换地址时清除旧密码、证书与邀请码。桌面端在“服务”中用分段控件切换本机服务模式，依次为“停用”“仅本机”“局域网”，选中项反映服务实际状态。仅在本机服务状态查询失败时显示“重试”，查询成功后恢复分段控件。“服务”支持查看地址与复制证书、刷新或断开远端连接、扫码和粘贴配对。两页切换保留所选账户，连接或保存成功后返回上级页面。保存资料和复制信息成功后不显示操作消息，输入无效或操作失败时在底部通知中提示，保留可修改的表单内容。断开不上传主题，退出登录和撤销凭证需在弹窗中确认。桌面与手机全主题明暗模式均不横向溢出，浏览器预览不伪造本机账户 | src/lib/session/app-integration.test.ts::弹窗外部关闭 > 头像选择只在外部按下时取消并保留资料草稿, scripts/test-sync-ui.mjs::<module>, src/lib/collaboration/panels.spec.ts::服务与连接 > 本机服务仅在状态查询失败时显示重试, src/lib/collaboration/panels.spec.ts::服务与连接 > 手动开启局域网后二维码只包含 HTTPS 地址、证书和一次性配对码, src/lib/session/app-integration.test.ts::主界面多服务接线 > 头像直达账户\，登录和配对分别在账户与服务页, src/lib/collaboration/panels.spec.ts::服务与连接 > 预览不伪造本机账户, src/lib/collaboration/panels.spec.ts::服务与连接 > 扫码和粘贴并列连接\，切换与断开不上传主题\，注销只撤销所选会话, src/lib/collaboration/panels.spec.ts::服务与连接 > 修改本机资料并签发独立邀请\，撤销后清除邀请码, src/lib/collaboration/panels.spec.ts::服务与连接 > 受邀注册清除上个地址的密码和邀请码\，撤销当前会话后回到本机 |
| S-02 | 正常 | 共享成员面板分栏显示共享主题和当前服务，按绑定服务与账户读取成员，非所有者隐藏授权操作；所有者通过统一下拉菜单按姓名搜索、选择同服务账户并设置权限，候选项与选中项均显示头像。所有者可添加成员、修改角色（失败还原并通过底部通知说明原因）及显式传 `null` 移除成员，切换主题忽略前一主题迟到的账户查询结果 | src/lib/collaboration/panels.spec.ts::共享成员 > 错误服务或账户不读取成员\，非所有者不显示授权操作, src/lib/collaboration/panels.spec.ts::共享成员 > 添加评论者\，修改失败时还原权限并保留错误\，移除显式发送 null, src/lib/collaboration/panels.spec.ts::共享成员 > 切换主题后不使用前一主题迟到的账户查询结果 |
| S-03 | 正常 | Agent 名录或成员授权列表加载失败时显示“重试”。Agent 管理面板按可用宽度排列头像和名称，最多显示两行，超出后独立滚动。选中头像以圆环高亮，头像和圆环在右下角为权限图案留出空隙。三角、齿轮、三角带齿轮分别表示仅使用、仅管理、两项权限兼有。悬停时仅在头像周围显示浅色光圈，名称与图案使用强调色，并提示完整名称和权限，点击切换管理对象。管理者可右键点击目标 Agent 或聚焦后按 Shift+F10 打开注销菜单。桌面端在注销成功后按绑定 ID 和 Agent ID 清理本机可访问的对应凭证与空闲锁文件，注销失败时保留凭证。确认注销当前个体后选中相邻个体，注销其他个体保留当前选择，列表为空时显示空状态。新建和编辑 Agent 使用与账户资料相同的二级页面布局，头像与名称按可用宽度并排或分行显示。点击头像可在弹窗中按形状、眼睛和颜色分类组合几何图形、白色双眼和主体色。背景铺满圆形，图形轮廓与圆边留有间距。切换分类时保留预览，也可输入表情、清除头像或通过相机按钮直接选择图片。保存资料后直接更新面板内容。新建仅创建档案并返回列表选中新 Agent，创建成功弹窗可选择复制接入指引或稍后接入。管理者可从独立的「接入 MCP」行打开二级页面。登录凭证和成员授权默认折叠。登录凭证以盾牌和文字显示状态，有效时可确认吊销，无有效凭证时可进入手动 HTTP 配置。窄屏下操作组可换行。吊销成功后立即更新状态并在底部通知。操作失败或输入无效时通过底部通知提示，面板和弹窗正文不显示操作反馈。展开成员授权后按列显示使用权与管理权，点击“添加成员”在弹窗中填写姓名和权限，提交成功后保持成员授权展开。已有成员逐项勾选即保存，取消最后一项或点击“移除”需在行内确认，唯一管理者的管理权与移除操作不可用；仅持使用权时隐藏管理操作，管理权被服务端收回或切换服务时立即清除凭证显示与迟到响应 | src/lib/collaboration/panels.spec.ts::Agent 管理 > 新建个体\，轮换并吊销凭证\，为用户单独授予管理权, src/lib/collaboration/panels.spec.ts::Agent 管理 > 取消最后一项权限先确认移除\，唯一管理者保留管理权, src/lib/collaboration/panels.spec.ts::Agent 管理 > 管理权被服务端收回时立即清除之前显示的凭证和授权操作, src/lib/collaboration/panels.spec.ts::Agent 管理 > 切换服务后丢弃迟到的凭证\，只有使用权时隐藏管理操作, src/lib/collaboration/panels.spec.ts::Agent 管理 > 仅在确认后注销所选 Agent 并切换到相邻个体, src-tauri/src/topics/client/vault/registration/tests.rs::local_registration_exchanges_a_private_ticket_over_the_user_pipe, src-tauri/src/topics/client/vault/registration/tests.rs::desktop_scope_is_persistent_and_never_falls_back_on_remote_failure |
| S-04 | 正常 | 断网编辑时界面提示等待同步，恢复联网自动合并异段修改；同处冲突或离线期间权限恢复时呈现比较并处理入口，对照展示双方正文并由用户明确选择保留当前编辑或选用最新版本 | src/lib/session/app-integration.test.ts::主界面多服务接线 > 断网自动保存为待同步草稿\，上线重放并保留远端非重叠编辑, src/lib/session/app-integration.test.ts::主界面多服务接线 > 断网期间同处改动保留双方\，经明确选择采用远端, src/lib/session/app-integration.test.ts::主界面多服务接线 > 离线编辑期间权限恢复\，重开后显示两份异段修改\，确认保留当前编辑才提交 |
| S-05 | 正常 | 账户和 Agent 的头像选择、配对二维码、退出登录、撤销凭证、添加成员、吊销登录凭证、注销 Agent 和 MCP 接入弹窗共用外部关闭行为。鼠标主键或触屏在弹窗外按下时只取消最上层，保留下层页面和其中的表单草稿。在弹窗内部按下或使用右键不触发外部关闭，提交期间禁止关闭 | src/lib/session/app-integration.test.ts::弹窗外部关闭 > 头像选择只在外部按下时取消并保留资料草稿, src/lib/collaboration/panels.spec.ts::服务与连接 > 扫码和粘贴并列连接\，切换与断开不上传主题\，注销只撤销所选会话, scripts/test-sync-ui.mjs::<module> |
| S-06 | 正常 | 管理者可在创建成功时直接复制或进入 STDIO 页后复制接入指引。预览不签发配对码并遮蔽配对码和证书；复制时才签发 10 分钟有效的一次性配对码。启动配置只传 `mcp --binding <UUID>`，复制的指引向当前 Bot 专属 MCP 提供 `taskrail_pair` 的服务根地址、配对码和 HTTPS 所用的 Base64 DER 证书，随后用 `taskrail_profile` 核对返回的 Agent ID。指引不含正式登录凭证；Windows 原生桌面能定位程序资源时仅在复制的指引中附上同机 Bot 可用的备用绝对路径。STDIO 与 HTTP 均直接展示可复制的配置示例，页面不显示凭证保存位置。“预览”作为次要按钮紧邻复制接入指引的主按钮 | src/lib/collaboration/panels.spec.ts::Agent 管理 > 新建后可直接复制一次性指引并附同机 Windows 备用路径, src/lib/collaboration/panels.spec.ts::Agent 管理 > 预览脱敏\，重复制沿用有效码\，确认后取消或撤销接入 |
| S-07 | 状态 | 打开接入页后轮询接入状态，以倒计时显示待配对期限。内存保留配对码时重复复制同一码且有效期不变；内存中无原码时明确提示重发会使旧指引失效，过期后复制会签发新码。待配对时可确认取消和立即作废旧指引；配对完成后更新凭证为有效，可经确认撤销接入 | src/lib/collaboration/panels.spec.ts::Agent 管理 > 预览脱敏\，重复制沿用有效码\，确认后取消或撤销接入, src/lib/collaboration/panels.spec.ts::Agent 管理 > 丢失配对码时明确重发\，过期后生成另一条指引 |
| S-08 | 约束 | 本机服务未开启时阻止签发并提示开启方式；HTTPS STDIO 配对缺服务证书时阻止签发。仅管理者可进入接入页和操作凭证，切换服务或失去管理权后清除当前配对信息和凭证展示，忽略前一作用域迟到的响应 | src/lib/collaboration/panels.spec.ts::Agent 管理 > 本机服务关闭或 HTTPS 缺证书时阻止签发配对码, src/lib/collaboration/panels.spec.ts::Agent 管理 > 切换服务后丢弃迟到的配对码, src/lib/collaboration/panels.spec.ts::Agent 管理 > 管理权被服务端收回时立即清除之前显示的凭证和授权操作, src/lib/collaboration/panels.spec.ts::Agent 管理 > 切换服务后丢弃迟到的凭证\，只有使用权时隐藏管理操作 |
| S-09 | 正常 | Streamable HTTP 页显示服务根地址下的 `/mcp`。HTTP 与 STDIO 互斥，STDIO 待配对或已接入时提示查看 STDIO，已有 HTTP 凭证时提示先吊销再用 STDIO。HTTP 生成及确认轮换复用会话轮换和一次性凭证弹窗，凭证只出现在弹窗内，复制成功后清除明文，复制失败时弹窗保留供重试。HTTP 指引与示例只包含 Bearer 占位符 | src/lib/collaboration/panels.spec.ts::Agent 管理 > 新建个体\，轮换并吊销凭证\，为用户单独授予管理权, src/lib/collaboration/panels.spec.ts::Agent 管理 > 预览脱敏\，重复制沿用有效码\，确认后取消或撤销接入 |
| S-10 | 正常 | 桌面在服务列表下方、本机服务模式上方提供「允许 Agent 自动注册」开关。开关只影响当前使用的服务与账户，初始关闭。收件箱、账户查看和 Agent 面板的服务选择各自用于浏览，不切换自动注册目标 | src/lib/session/app-integration.test.ts::主界面多服务接线 > 自动注册按当前服务持久化\，凭据落盘后切换\，断开后恢复本机关闭, src/lib/session/app-integration.test.ts::主界面多服务接线 > 头像直达账户\，登录和配对分别在账户与服务页, src/lib/session/app-integration.test.ts::主界面多服务接线 > 注册通知只刷新对应服务\，保留编辑并重读刚注册的凭证 |
| S-11 | 正常 | 自动注册成功后显示含 Agent 名称的轻量通知，打开的对应服务 Agent 名录在用户结束当前编辑后刷新，保留选中的 Agent。通知先于配对完成时短暂等待并再读取一次凭证状态 | src/lib/session/app-integration.test.ts::主界面多服务接线 > 注册通知只刷新对应服务\，保留编辑并重读刚注册的凭证 |

## F-SYN-004 活动主题实时协作与选区光标

为当前打开的已建档主题开启受权长轮询（`collab_pull`）与在线选区同步（`collab_presence`、`collab_leave`），展示其他在线成员的正向与反向选区光标，即时应用远端正文与待办锚点变更且撤销仅作用于本人输入，并在权限变更或撤权时立即中断订阅。

创建提交：ef1e762

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 依赖 | F-TOP-001, F-AUTH-002, F-EDIT-002 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src-tauri/src/topics/collab.rs::collab_pull |
| 主入口 | src-tauri/src/topics/collab.rs::collab_presence |
| 主入口 | src-tauri/src/topics/collab.rs::collab_leave |
| 主入口 | src/lib/live/subscription.ts::subscribeTopic |
| 关键实现 | src-tauri/src/topics/collab.rs::Collaboration |
| 关键实现 | src/lib/live/editor.ts::applyRemoteDocument |
| 关键实现 | src/lib/live/editor.ts::showPresence |
| 关键实现 | src/lib/live/editor.ts::presenceExtension |
| 关键实现 | src/lib/session/topic-permissions.ts::setTopicWritable |
| 关键实现 | src/lib/session/topic-permissions.ts::publishSelection |
| 关键实现 | src/App.svelte::watchTopic |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 在线选区按当前服务版本以 UTF-16 坐标发布并过滤本会话同设备光标，配对会话隔离相同 `deviceId` 并自动过期陈旧选区，切换主题或关闭前主动发送离开 | src-tauri/src/topics/tests/collab.rs::paired_sessions_isolate_identical_device_ids_and_expire_stale_selections, src/lib/live/live.test.ts::活动主题 > 按版本发布选区\，收到撤权停止订阅\，旧 pull 不触发回调 |
| S-02 | 并发 | 接收远端正文与待办锚点更新后，仅操作者本人的编辑进入撤销历史，撤销本人输入保留协作者修改、同文换位身份与反向选区；降为只读后禁止输入与重做 | src/lib/live/live.test.ts::活动主题 > 仅本人输入进入撤销\，保留同文换位的身份与反向选区, src/lib/live/live.test.ts::活动主题 > 撤销本人输入「本机」保留远端同文换位, src/lib/session/app-integration.test.ts::主界面多服务接线 > 活动主题接收远端事务后只撤销本人的历史\，降为只读后禁止重做 |
| S-03 | 正常 | 嵌入式长轮询感知直接保存、锚点换位与备份恢复且不阻塞恢复事务；独立服务重启后重同步在线选区与活动事件，断线退避并在重连后刷新活动，切换主题丢弃旧回执 | src-tauri/src/topics/tests/collab.rs::embedded_poll_observes_direct_saves_anchor_swaps_and_restore_without_blocking_it, src-tauri/src/topics/tests/collab.rs::standalone_restarts_resync_presence_and_activity_survives_without_revision_changes, src/lib/live/live.test.ts::活动主题 > 断线退避\，重连后刷新活动\，切换期间的旧回执无效 |
| S-04 | 约束 | 成员角色变化或移除成员立即中断活跃长轮询而无需正文版本号变更，收到撤权立即停止订阅并清除已展示数据；交付自动完成后仅可写成员持久化归档整理 | src-tauri/src/topics/tests/collab.rs::member_changes_and_revocation_interrupt_active_polls_without_document_updates, src/lib/live/live.test.ts::活动主题 > 按版本发布选区\，收到撤权停止订阅\，旧 pull 不触发回调, src/lib/session/app-integration.test.ts::主界面多服务接线 > 交付自动完成后仅可写成员持久化归档（editor）, src/lib/session/app-integration.test.ts::主界面多服务接线 > 交付自动完成后仅可写成员持久化归档（viewer） |
