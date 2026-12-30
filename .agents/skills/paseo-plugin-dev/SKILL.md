---
name: paseo-plugin-dev
description: 在 Paseo 插件仓库新增、修改、重构、同步上游或审查插件（尤其是客户端入口、移动端适配、事件订阅、历史回读与后台轮询/缓存逻辑）时使用，用于防止移动端重连与切换会话卡顿回归并保证桌面端零回归。
---

# Paseo 插件开发与移动端性能规范

本技能聚焦 Paseo 插件的生产级性能红线、跨端（Web / iOS / Android）门控设计与验收闭环；具体 SDK 注册 API 与版本要求以官方 `paseo-plugin` 技能及 Paseo 官方插件文档为准。

## 1. 客户端与移动端核心红线

修改现有插件、新增插件或合入上游更新时，逐项守住以下 5 条红线：

1. **严禁非 Web 端全量工作区/会话扇出（最高频回归源）**
   - 当 `Platform.OS !== "web"` 时，严禁在 `contribute(client)` 启动、重连或全局事件回调中通过 `paseo.workspaces.list()`、`paseo.agents.list()` 或工作区生命周期事件为全部工作区/会话逐一挂载 `addHeaderButton`、`addComposerPill`、布局订阅或逐项 RPC 探测。
   - 在数百工作区场景下，此类扇出会直接拖慢移动端重连与切换会话的消息加载。

2. **Web-only DOM 与宿主脚本钩子严格门控**
   - 所有依赖 `document`、`window`、`MutationObserver`、CSS 样式注入、Web 划词/悬浮栏或读取宿主 `<script>` bundle 的逻辑，必须严格包裹在 `if (Platform.OS === "web")` 分支内。
   - 多处需解析宿主 bundle 时必须共享单次请求缓存（含并发复用、单方 abort 隔离、失败可重试与空闲/卸载释放），不得在启动期重复 `fetch` 拆包。

3. **高频重注册节流、历史回读有界、内存与重扫受控**
   - 移动端对频繁触发的 `addTimelineTransformer` 重注册必须做尾沿节流（建议 `>= 150ms`），并在 `dispose()` 中清理全部 `setTimeout` / `setInterval`。
   - 客户端历史消息回读必须设置明确页数/条数上限；允许放行（fail-open）的逻辑在移动端收紧页数，需要覆盖长对话的逻辑须加可取消的页间让出（切会话/卸载立即中止）。
   - 图片、文本等客户端缓存容器必须设条目数与字节上限，并在 `dispose()` 清空；面板/灯箱均关闭时暂停后台重扫，打开时再按需刷新。

4. **服务端避免启动即刻重扫描与无缓存轮询**
   - 避免在 daemon 启动后立即执行无条件全盘扫描或同步远端拉取，优先采用空闲延迟扫描或按需触发。
   - 高频状态查询与探测 RPC 须加服务端缓存（TTL / 增量状态），首次打开面板优先返回已有缓存并后台增量刷新。

5. **React Native / Hermes 兼容与桌面端零回归**
   - 客户端打包产物不得残留不兼容目标运行时的语法；RN 端带 `numberOfLines` 的限行文本在非 Web 端关闭 `selectable` 并显式设置 `lineHeight`，避免文字裁切。
   - 所有移动端优化均不得破坏桌面端（`web`）既有功能、交互与呈现；无充分依据不将移动端降级扩散到 `web`。

## 2. 移动端安全入口与替代模式

当桌面端依赖逐工作区顶部按钮或 Web DOM 划词等能力时，按以下模式拆分：

- **统一门控**：在 `index.client.tsx` 顶部声明 `const isWeb = Platform.OS === "web";`，所有逐工作区 `addHeaderButton`、布局监听与 Web DOM 桥接均仅在 `isWeb` 下注册及响应增量事件（如 `workspace_created`）。
- **声明式/按需入口优先**：移动端优先使用零全量轮询的声明式注册：
  - `addComposerPillItem`（声明式输入框胶囊，替代逐会话 `addComposerPill`）
  - `addWorkspacePanel` / `addAgentPanel`（打开面板时懒加载数据）
  - `addSlashCommand` / `addCommandCenterItem`
  - `addTimelineRenderer` / `addSettingsScreen` / `addFilePanel`

## 3. 改动、上游同步与验收闭环

1. **上游更新专项排查（含无冲突改动）**：
   - 合并或同步第三方上游更新时，不仅要保留既有本地门控，还必须逐行检查上游**本次新增或修改**的 `index.client.*`、`client/`、单文件客户端入口及客户端依赖的 `shared/` 共享源码，确认未引入新的无门控 `addHeaderButton`、`workspaces.list()` 订阅、Web DOM 调用或无界回读。
2. **必须具备 Node 可执行的跨平台单测**：
   - 涉及客户端入口改动或新增客户端插件时，编写可在本地 Node 环境直接运行的单测（不依赖仅特定平台可用的运行时），同时验证：
     - `ios` 与 `android` 下：`workspaces.list` 调用次数为 `0`、`addHeaderButton` 挂载数为 `0`、Web DOM 钩子调用为 `0`，且移动端声明式入口正常注册；
     - `web` 下：原有挂载行为完整保留，调用 `dispose()` 后正确释放订阅、移除按钮并清理定时器。
3. **验证与公开仓检查**：
   - 改动后至少完成 `typecheck`、跨平台单测，并在同步到本机运行目录后验证插件加载无报错；
   - 提交公开仓前核对无本机绝对路径、主机名、账号/密钥、真实用户数据或个人笔记混入。

## 4. 按需参考

- 需要查看典型回归模式对照表、跨平台 `contribute` 轻量单测骨架或上游审阅检查清单时，读取 [mobile-performance-and-testing.md](references/mobile-performance-and-testing.md)。
