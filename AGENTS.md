# AGENTS.md

本仓库用于维护与分享 Paseo 插件，顶层 `<plugin-name>/` 为自研插件，`third-party/<plugin-name>/` 为包含本地适配的第三方插件镜像（保留各上游 `LICENSE` / `NOTICE`）。

## 插件开发规范（强制前置）

凡在本仓库**新增插件**、**修改现有插件**、**同步第三方上游更新**或**审查插件改动**（尤其是涉及 `index.client.*`、`client/`、事件订阅、历史消息回读或后台轮询/扫描），动手前必须先读取并遵守本仓项目级技能：

- `.agents/skills/paseo-plugin-dev/SKILL.md`（核心红线、安全替代模式与验证闭环）
- 按需读取 `.agents/skills/paseo-plugin-dev/references/mobile-performance-and-testing.md`（典型回归对照与跨平台单测骨架）

涉及 Paseo SDK 注册 API 与版本契约时，结合官方 `paseo-plugin` 技能或 Paseo 插件文档核对。

## 核心底线速览

1. **禁止移动端全量扇出**：`Platform.OS !== "web"` 时，严禁在客户端启动/重连阶段枚举或订阅全量工作区/会话去逐一挂载 `addHeaderButton`、`addComposerPill` 或发逐工作区探测请求。
2. **严格门控 Web-only 逻辑**：所有 DOM、CSS 注入、划词、宿主 `<script>` 探测仅允许在 `Platform.OS === "web"` 执行，且 `dispose()` 必须彻底释放订阅、定时器与缓存。
3. **控制回读、重注册与后台扫描上界**：移动端高频重注册须节流，历史回读与内存缓存须有上界且可取消；面板关闭时暂停后台重扫，服务端避免启动即刻全盘扫描。
4. **桌面端零回归 + 平台单测**：改动客户端入口须保留桌面端原有功能与交互不变，并附带可在 Node 环境运行的跨平台（`web` / `ios` / `android`）门控单测。
5. **公开仓库卫生**：严禁提交本机个人绝对路径、主机名、账号/密钥、真实私密数据或个人工作笔记。
