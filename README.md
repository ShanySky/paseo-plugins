# Paseo Plugins

自用与分享的 Paseo 插件合集。所有插件均按独立目录存放，可按需单独安装。

## 通用插件（开箱即用）

| 插件目录 | 名称 | 简介 | 最低 Paseo 版本 |
| :--- | :--- | :--- | :--- |
| [`antigravity-light-theme`](./antigravity-light-theme) | Antigravity 浅色主题 | 参考 Antigravity 桌面端浅色界面的暖米白配色主题（主次字体色、侧边栏与陶土橙强调色） | `>=0.19.2` |
| [`chat-image-viewer`](./chat-image-viewer) | Chat Image Viewer | 对话图片灯箱与右侧分屏预览插件，支持快速缩放和浏览会话内图片 | `>=0.19.2` |
| [`user-markdown`](./user-markdown) | 用户消息 Markdown 美化 | 美化已发出的用户消息气泡并渲染 Markdown（保留引用/评论），并在输入框旁提供实时 Markdown 预览 | `>=0.19.2` |
| [`chat-timestamps`](./chat-timestamps) | 聊天消息时间常驻 | 在网页与桌面端常驻显示 AI 回复底栏与用户消息时间（与耗时并排展示），支持按自然日分级跨天格式、悬浮完整时间与跨午夜自动刷新 | `>=0.22.4` |
| [`mobile-file-drop`](./mobile-file-drop) | Mobile File Drop | 将电脑本地文件注册为临时下载链接，方便手机端通过局域网或 Tailscale 直接下载 | `>=0.19.3` |
| [`codex-usage`](./codex-usage) | Codex 额度监控 | 独立低频 Codex 额度监控插件：读取本机 `~/.codex/auth.json` 按需查询额度（内置 12 分钟缓存与异常降级） | `>=0.20.3` |
| [`agy-subagent-watcher`](./agy-subagent-watcher) | AGY 子代理 | 纯只读追踪并展示 Antigravity（AGY）内部 `invoke_subagent` 子代理的运行状态与执行步骤 | `>=0.22.0` |

## 工作流参考（个人定制，按需启用）

以下 2 个插件沉淀的是个人多代理编排与跨模型协作习惯，会向交互式会话注入规则提示词或改变默认会话行为。**建议先阅读各目录下的 `OVERVIEW.md` / `REFERENCE.md`，按自己习惯调整或在 Paseo 插件设置中按需开关后再使用**：

| 插件目录 | 名称 | 简介 | 最低 Paseo 版本 |
| :--- | :--- | :--- | :--- |
| [`paseo-session-policy`](./paseo-session-policy) | Paseo 会话策略 | 跨工作区子会话自动脱离父子绑定、拦截 Paseo 托管 worktree、注入子代理分流/心跳协作规则，并提供 `mark_agent_read` 工具 | `>=0.19.2` |
| [`paseo-collab-guide`](./paseo-collab-guide) | Paseo 协作引导 | 向交互式会话注入跨模型协作引导（`paseo-committee` / `paseo-advisor` / `paseo-handoff` 触发边界与防递归），支持开关切换 | `>=0.19.2` |

## 第三方插件定制镜像（`third-party/`）

以下 4 个插件基于社区开源插件跟踪上游更新，并包含面向移动端性能与交互体验的本地适配改造。各目录均保留原仓库 `LICENSE` / `NOTICE`，由本地同步脚本自动跟踪上游并镜像归档至此：

| 插件目录 | 上游仓库 | 简介 |
| :--- | :--- | :--- |
| [`third-party/beautiful-chat`](./third-party/beautiful-chat) | [`ABorakati/beautiful-chat`](https://github.com/ABorakati/beautiful-chat) | 聊天界面美化与排版增强（含 iOS/Android 移动端视觉与分级回填适配） |
| [`third-party/quote-notes`](./third-party/quote-notes) | [`xzthemeofsss/paseo-plugins`](https://github.com/xzthemeofsss/paseo-plugins) | 对话引用与批注笔记（含零轮询原生移动端 `/quote` 面板与入口适配） |
| [`third-party/paseo-doc-viewer`](./third-party/paseo-doc-viewer) | [`nkwib/paseo-doc-viewer`](https://github.com/nkwib/paseo-doc-viewer) | 工作区文档预览器（含移动端适配与服务端 `docs.any` 探测缓存） |
| [`third-party/agent-usage-plugin`](./third-party/agent-usage-plugin) | [`CasonMo/paseo-agent-usage`](https://github.com/CasonMo/paseo-agent-usage) | 多 Agent 用量统计与报表（含移动端适配与服务端缓存/扫描节流优化） |

---

## 安装方式

### 方式一：直接从 GitHub 安装单个插件（推荐）

使用 Paseo CLI 指定子目录安装你需要的插件（以 `chat-image-viewer` 为例）：

```bash
paseo plugin install https://github.com/ShanySky/paseo-plugins.git --path chat-image-viewer
```

安装其他插件只需将 `--path` 后的目录名替换为上表中的插件目录即可。

### 方式二：克隆到本地后按需安装

```bash
git clone https://github.com/ShanySky/paseo-plugins.git
cd paseo-plugins
paseo plugin install ./chat-image-viewer
```

若某个插件需要更新，拉取最新代码后执行：

```bash
paseo plugin reload <插件ID>
```

> 各插件的详细配置项、权限说明与注意事项请查看对应插件目录下的 `OVERVIEW.md`（工作流参考插件另附 `REFERENCE.md`）。
