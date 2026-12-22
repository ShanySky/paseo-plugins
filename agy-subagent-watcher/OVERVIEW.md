# AGY 子代理（agy-subagent-watcher）

只读追踪并展示 Antigravity（`better-paseo-antigravity` 与内置 `antigravity`）内部通过 `invoke_subagent` 启动的普通子代理运行状态与执行步骤。

## 工作原理

- 客户端仅根据会话 `provider` 粗筛是否订阅，并只向服务端发送 `agentId`。
- 服务端通过只读 `paseo.agents.ref(agentId).refresh()` 读取完整 `persistence` 快照，校验 provider 一致性后提取 AGY `conversationId`。
- 服务端仅按校验通过的 `conversationId` 在本地 `~/.gemini/antigravity-cli/brain/` 下执行 `realpath` 与 `fstat` 防越界校验，并以只读句柄增量解析 `transcript_full.jsonl`（回退 `transcript.jsonl`）。
- 订阅流推送三态（`running` / `done` / `error`）子代理树与步骤时间线至输入框状态胶囊、右侧 Explorer 面板和命令面板入口。

## 运行环境与要求

- 支持 Paseo `>=0.22.0`（桌面端、Web 与移动端通用 React Native 原语）。
- 需要与本地运行的 Antigravity CLI 日志目录（`~/.gemini/antigravity-cli/brain/`）处于同一 daemon 主机。

## 数据与权限边界

- 纯只读旁路：不修改、写入或删除 `~/.gemini/antigravity-cli/` 下任何文件，不启动任何 `agy` 子进程，不注册新 AI Provider。
- 仅将当前会话的子代理摘要与裁剪后的步骤文本（单步 `detail` 上限 8000 字符）经 Paseo 插件订阅通道发往已授权客户端。
- 不依赖外部网络或持久化数据库；子代理状态纯由日志尾行推断，面板展示最后日志时间。
