<p align="center">
  <img src="./src-tauri/icons/icon.png" width="64" height="64" alt="Taskrail 标志：字母 T 与双轨道">
</p>

<h1 align="center">Taskrail</h1>

<p align="center"><strong>用原生 Markdown 管理主题记录与待办</strong></p>

<p align="center">打开即写，整组归档，支持本机 SQLite 主题库、可选协作同步与原位 Agent 委托。</p>

<p align="center">
  <a href="https://github.com/Mowonhua/taskrail/releases">已发布版本</a> ·
  <a href="./docs/使用.md">使用指南</a> ·
  <a href="./docs/Agent.md">Agent 指南</a> ·
  <a href="./docs/主题.md">自制主题</a> ·
  <a href="https://github.com/Mowonhua/taskrail/issues">反馈问题</a>
</p>

<p align="center">Windows x64 · Android · 本机 SQLite · MIT</p>

<p align="center">
  <img src="./assets/readme/workspace.png" width="100%" alt="Taskrail 工作区界面：左侧展示主题列表，右侧编辑手记与嵌套待办。截图使用演示数据。">
</p>

## 介绍

一篇主题对应一份原生 Markdown 文档，保存在本机免登录 SQLite 主题库中。笔记、待办、代码、公式和内嵌画布保留在同一份原文里，随时可导出为普通 `.md` 文件或包含画布图片的完整 ZIP 包。

- **首次打开即写**：启动或新建主题直接进入编辑，输入首个字符自动建立未命名主题，未输入的空白主题切走后直接丢弃。重启后恢复上次停留的主题与阅读位置。
- **原生 Markdown 与整组归档**：保留就地预览、大纲目录、分区源码、内嵌画布与桌面端卡片模式。拖动列表标记可调整同级顺序，子待办完成后在父项下收起，整组完成后自动移入文末 `# 归档` 分区并可随时恢复。
- **全文搜索与全部待办**：全文搜索覆盖主题名、各级标题、段落、列表与待办正文，支持只搜待办与包含归档，点击命中定位原文并展开折叠区。“全部待办”按主题和二级至六级章节汇总未完成待办，支持直接勾选、跳回原文和按主题退出聚合。
- **可选服务连接与协作**：桌面端可按需开启局域网服务，也可连接独立服务 `taskrail-server`。连接远端不会自动上传本机主题，需要同步或共享时由所有者主动迁移。支持离线编辑、自动合并与冲突保留双草稿，多人协作同步选区光标且撤销仅影响本人修改。
- **原位定向 Agent 委托**：在待办右键直接委托给同服务下已授权的外部 Agent，支持附带上下文与历史评论。待办行内展示 Agent 头像、状态文字与独立评论数，原位展开楼中楼评论与委托时间轴，按明确动作完成交付与验收。外部宿主的 CLI、MCP 与 Skill 接入见 [Agent 接入指南](./docs/Agent.md)。

````markdown
# 产品改版

- [ ] 整理反馈

  保留用户原话，以及需要确认的问题。

  - [x] 收集访谈记录
  - [ ] 确认下一步

# 归档

- [x] 完成首轮访谈
````

输入后自动保存，异常退出或发生同步冲突时保留未保存草稿并提供比较与恢复入口。应用内置手动快照与每日自动备份，详见[数据存储、备份与恢复](./docs/使用.md#数据存储备份与恢复)。

## 开始使用

[GitHub Releases](https://github.com/Mowonhua/taskrail/releases) 提供既有已发布版本的 Windows x64 安装包与 Android APK。本页介绍的 SQLite 主题库、服务同步协作与原位 Agent 委托对应当前源码，尚未包含在既有已发布版本中。

使用当前源码启动桌面端（本地环境要求见下文[本地开发](#本地开发)）：

1. 运行 `npm ci` 后执行 `npm run tauri -- dev` 启动桌面应用（Android 本地构建见[手机版与服务同步](./docs/手机版与同步.md#android-构建与验证)）。
2. 打开应用直接输入内容即可创建第一篇主题。如需迁入旧版项目或灵感 `.md` 文件，点击顶栏导入提示或打开“更多操作 → 导入文档”批量导入，原文件保持不动。
3. 输入 `- [ ] ` 创建待办。按 `Enter` 创建下一项，在空待办上再按一次 `Enter` 退出列表。

Windows 版需要 WebView2。安装既有发布版且设备缺少 WebView2 时，安装程序会联网下载。

Android 版共用主题库、编辑和待办规则，通过服务连接与桌面端或独立服务同步，支持扫码配对与离线编辑。详见[手机版与服务同步](./docs/手机版与同步.md)。

<details>
<summary>编辑、阅读、备份与更新</summary>

- **原版底栏操作**：编辑器底栏左侧依次保留查看源码、大纲目录与卡片模式（桌面端），切换视图时保留光标与阅读位置。
- **扁平主题列表**：取消固定灵感入口，需要随手记录时直接新建主题。列表支持图标、置顶、拖拽排序、快速查找与主题归档。
- **导入导出与备份**：支持导入导出 Markdown 与含画布图片的完整主题 ZIP 包。设置中的“数据备份”提供手动快照与每日自动备份，恢复前自动留存安全副本。
- **安全凭据存储**：已登录的远端服务连接在 Windows 使用当前用户 DPAPI、在 Android 使用 Keystore AES-GCM 加密保存，与配置和备份分离。
- **外观主题**：内置纸面、纯粹双色、新拟物、液态玻璃、磨砂玻璃五套主题，均支持浅色、深色与跟随系统，并可导入自定义 JSON 主题。
- **应用更新**：默认启动检查并自动下载更新，点击安装前确保全部主题和配置已保存。

[使用指南](./docs/使用.md) · [Agent 接入指南](./docs/Agent.md) · [主题格式](./docs/主题.md) · [自动更新与发布流程](./docs/发布.md)

</details>

## 本地开发

Taskrail 使用 Tauri 2、Svelte 5、TypeScript、CodeMirror 6 与 SQLite。Windows 开发需要 Node.js、npm、Rust 和 MSVC C++ 构建工具。

```powershell
npm ci
npm run tauri -- dev
```

只预览前端可运行 `npm run dev`。浏览器预览使用 IndexedDB 独立存储，服务连接、本机 SQLite 备份与 Agent 管理需要原生应用。

<p>
  <a href="https://github.com/Mowonhua/taskrail/actions/workflows/ci.yml"><img src="https://github.com/Mowonhua/taskrail/actions/workflows/ci.yml/badge.svg?branch=main" alt="Windows CI 状态"></a>
</p>

[开发、构建与测试](./docs/开发.md) · [产品与技术方案](./docs/方案.md) · [验收检查](./docs/验收检查.md)

## 许可证

[MIT License](./LICENSE) · Copyright © 2026 Mowonhua
