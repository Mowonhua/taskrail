<p align="center"><img src="./src-tauri/icons/icon.png" width="64" height="64" alt="Taskrail 图标"></p>

<h1 align="center">Taskrail</h1>

<p align="center"><strong>本地优先的 Markdown 工作空间，支持笔记编辑、任务管理与 Agent 协作。</strong></p>

<p align="center"><a href="https://github.com/Mowonhua/taskrail/releases">下载</a> | <a href="./docs/使用.md">使用指南</a> | <a href="./docs/Agent.md">Agent 指南</a></p>

<p align="center">
  <picture>
    <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="./assets/readme/mobile-dark.png">
    <source media="(max-width: 600px)" srcset="./assets/readme/mobile.png">
    <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/workspace-dark.png">
    <img src="./assets/readme/workspace.png" width="100%" alt="阅读器开发示例。全文搜索的嵌套待办旁显示评论数，以及三位 Agent 的执行中、已交付和等待接取状态。">
  </picture>
</p>

## 功能概览

每个主题都是一份原生 Markdown 文档。每条待办都有独立的评论区，委托给 Agent 的任务还会显示执行状态和验收记录。

- **Markdown 编辑** 正文支持代码块、公式和内嵌画布。全文搜索可定位到具体段落或待办。首次打开即可用本机内嵌所有者身份写作，编辑内容自动保存，意外退出时保留恢复草稿。
- **任务管理** 待办可拆分为多级子项，已完成的子项自动收起。整组完成后，任务连同说明和子项移入文末的 `# 归档`，取消勾选即可恢复至原章节。
- **Agent 协作** 在待办评论中通过 `@` 邀请已授权的 Agent 参与讨论。单个子项或整组任务均可委托给 Agent 执行，委托时可附带相关正文和历史评论，交付后可在原待办上验收。
- **跨主题跟踪** 「全部待办」按主题和章节汇总当前账户在所选服务中可见的未完成事项，「委托列表」按状态展示各主题的 Agent 委托。两个视图均可跳转至任务原文。

## 开始使用

在 [GitHub Releases](https://github.com/Mowonhua/taskrail/releases) 选择包含对应平台安装包的最新版本下载。

或者在 Windows 上从源码运行桌面端，需先准备 Node.js、npm、Rust、MSVC C++ 构建工具和 WebView2，并在仓库根目录执行以下命令。

```powershell
npm ci
npm run tauri -- dev
```

在仓库根目录运行 `npm run dev` 启动浏览器预览。预览模式使用独立 IndexedDB 存储，不包含本机 SQLite 备份、服务连接与 Agent 管理。

Android 端共用同一套主题库与待办规则，本地构建步骤见 [手机版与服务同步](./docs/手机版与同步.md#android-构建与验证)。

## 跨设备协作

只有本机内嵌服务的所有者可在所属设备上免密码使用。要在手机上继续编辑电脑里的主题，先在电脑上为该账户设置密码并开启局域网服务，再用手机[扫码添加服务](./docs/手机版与同步.md#用手机添加服务)，登录同一账户。团队也可使用独立的 `taskrail-server`。邀请二维码会预填一次性邀请码，受邀人仍需注册自己的账户。

Windows 和 Android 只显示并自动同步当前服务中当前账户可见的主题。切换服务或账户会保留其他会话和离线草稿。连接远端不会上传本机主题，主题所有者可用「迁移主题」复制到目标服务，原记录保留。共享主题按角色授权，离线修改在重连后自动合并。遇到冲突或权限变化时，应用会保留双方草稿。

只连接你信任的服务。登录、注册和改密通过 OPAQUE 完成，网络上传输的是协议消息，密码明文留在客户端。主题没有端到端加密，服务主机能读取正文。

## 接入 Agent

- **邀请讨论** 在待办评论中通过 `@` 提及已授权 Agent，受邀方仅查看该待办、子项与评论并在评论区回复建议，不获得执行权限与工作目录。
- **委托执行** 将待办交由已授权 Agent 处理。Agent 接取后锁定该组待办，并在任务行内显示进度。交付后默认由委托人验收，也可指定其他 Agent 验收，执行者不能自行验收。

<p align="center">
  <picture>
    <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="./assets/readme/discussion-mobile-dark.png">
    <source media="(max-width: 600px)" srcset="./assets/readme/discussion-mobile.png">
    <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/discussion-dark.png">
    <img src="./assets/readme/discussion.png" width="100%" alt="展开「实现命中段落预览」的评论区，查看小墨对多次命中的处理建议、执行进展和委托时间轴。">
  </picture>
</p>

<details>
<summary>查看委托列表</summary>

<p align="center">
  <picture>
    <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="./assets/readme/assignments-mobile-dark.png">
    <source media="(max-width: 600px)" srcset="./assets/readme/assignments-mobile.png">
    <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/assignments-dark.png">
    <img src="./assets/readme/assignments.png" width="100%" alt="委托列表按「需要我处理」「执行中」「等待接取」分组，点击任务可返回原文。">
  </picture>
</p>

</details>

原生应用在侧栏底部内置「新手引导」清单，涵盖评论、工具安装、Agent 接入与委托入口，完成后自动隐藏。完整接入方式见 [Agent 接入指南](./docs/Agent.md)。

## 本地数据

应用默认将数据保存在 SQLite 主题库中。已有 `.md` 文件（含旧版 Taskrail 文档）可通过「导入文档」迁入，磁盘上的原文件保持不变。

任意主题均可导出为普通 `.md` 文件，或连同内嵌画布图片打包为完整 ZIP。系统设置内置手动备份与每日自动备份，恢复旧快照前会先为当前数据保留一份安全副本。详细规则见 [数据存储、备份与恢复](./docs/使用.md#数据存储备份与恢复)。

## 文档

Taskrail 基于 Tauri 2、Svelte 5、TypeScript、CodeMirror 6 和 SQLite 构建。延伸资料见 [使用指南](./docs/使用.md)、[自制主题](./docs/主题.md)、[开发与验证](./docs/开发.md)、[发布与更新](./docs/发布.md)、[产品与技术方案](./docs/方案.md) 和 [验收检查](./docs/验收检查.md)。

## 许可证

[MIT License](./LICENSE)，Copyright © 2026 Mowonhua
