# 桌面应用更新

> 模块职责：桌面平台的版本检查、安装包续传下载、签名校验与系统安装交接。

## F-UPD-001 桌面应用更新

启动时按当前发布通道从固定 HTTPS 更新源检查较新版本，按偏好下载安装包，校验更新签名后保存文档并交给平台安装器。

创建提交：ae1a383

### 功能关系

| 类型 | 功能编号 |
|---|---|
| 触发 | F-AGT-006 |

### 实现

| 角色 | 代码符号 |
|---|---|
| 主入口 | src/lib/updater/tauri.ts::TauriUpdatePort |
| 主入口 | src/lib/SettingsPanel.svelte::<module> |
| 关键实现 | src/lib/SystemSettings.svelte::<module> |
| 关键实现 | src/lib/UpdatePanel.svelte::<module> |
| 关键实现 | src/lib/updater/update-coordinator.ts::UpdateCoordinator |
| 关键实现 | src/lib/errors.ts::errorMessage |
| 关键实现 | scripts/release-policy.mjs::releaseArtifacts |
| 关键实现 | scripts/release-policy.mjs::verifyReleaseFiles |
| 关键实现 | scripts/release.mjs::prepareRelease |
| 关键实现 | src-tauri/src/desktop_update.rs::desktop_update_check |
| 关键实现 | src-tauri/src/desktop_update.rs::desktop_update_download |
| 关键实现 | src-tauri/src/desktop_update.rs::download_once |
| 关键实现 | src-tauri/src/desktop_update.rs::desktop_update_install |
| 关键实现 | src-tauri/src/desktop_update.rs::desktop_update_close |
| 关键实现 | src-tauri/src/lib.rs::run |

### 行为场景

| 编号 | 类型 | 场景与预期 | 测试 |
|---|---|---|---|
| S-01 | 正常 | 按正式或预发布通道读取更新源，只有更高版本才产生候选；没有新版本时结束检查 | src/lib/updater/tauri.test.ts::Tauri 更新端口 > 原生没有新版本时返回 null |
| S-02 | 正常 | 默认自动下载但不自动安装，下载时在当前版本下方显示进度条、累计字节与实时速度，窄屏下下载数据可整体换行 | src/lib/updater/tauri.test.ts::Tauri 更新端口 > 转发原生累计进度并等待下载命令完成, src/lib/updater/update-coordinator.test.ts::更新检查与后台下载 > 默认自动下载并保留累计进度\，但从不自动安装 |
| S-03 | 异常 | 传输中断时自动重连并携带 Range 与 If-Range 从已写入字节续传；服务端忽略范围请求或资源变化时丢弃旧字节从头重写 | src-tauri/src/desktop_update.rs::tests::interrupted_download_resumes_from_written_bytes, src-tauri/src/desktop_update.rs::tests::server_ignoring_range_rewrites_from_zero |
| S-04 | 约束 | 安装包必须通过更新签名校验，签名中的版本须与候选版本一致；安装前再次校验缓存文件 | src-tauri/src/desktop_update.rs::tests::signed_version_must_match_announced_version |
| S-05 | 正常 | 安装前保存全部文档；Windows 安装器接管后退出，其他平台安装后重启；重启失败重试不重复消费安装包 | src/lib/updater/tauri.test.ts::Tauri 更新端口 > Windows 安装器负责退出和重启\，不再额外重启旧进程, src/lib/updater/tauri.test.ts::Tauri 更新端口 > 其他平台安装成功后重启\，重启失败重试不会重复消费安装包 |
| S-06 | 正常 | 关闭候选删除未交接的缓存；完整下载但未安装的文件在下次启动检查后可复用，无需重新下载 | - |
| S-07 | 约束 | 检查到新候选时清理其他版本的缓存；部分文件与 ETag 记录在重启后继续使用，续传记录中的地址、签名或 ETag 变化时丢弃旧字节，缺少 ETag 时从零开始 | - |
| S-08 | 正常 | 系统页的更新入口显示当前版本或可用更新状态。点击更新入口、更多菜单的“检查更新”或底栏更新提示进入同一更新二级页。当前版本居中显示，带图标的更新操作独立置于版本信息下方，标题行只提供返回与标题。检查确认无新版本或更新失败时通过底部通知提示，下方依次显示启动检查、自动下载开关和可折叠的更新说明。展开说明时操作按钮保持原位。两项偏好即时持久化；关闭启动检查后重启不请求更新 | src/lib/session/app-integration.test.ts::应用更新 > 更新偏好可以持久化\，关闭启动检查后重启不会请求更新 |
| S-09 | 正常 | Windows NSIS 更新同步安装当前构建的两个命令行工具，重复更新不重复登记用户 PATH | scripts/check-windows-cli.ps1::<module> |
