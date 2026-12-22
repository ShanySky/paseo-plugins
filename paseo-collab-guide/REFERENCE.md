# Paseo Collab Guide 参考细则

本文档为 `paseo-collab-guide` 插件常驻系统提示词的展开参考，供交互式 Paseo 会话按需查阅；常驻注入仅保留 3 条触发路由与硬边界。

## 1. 前置门禁与动态选人

- **前置门禁**：任何自主拉起或交接均须先满足当前有效用户/项目授权且无禁派限制；已有有效授权直接复用，不重复申请。
- **动态选人**：调用 `list_profiles` 语义选人，不硬绑定固定 Profile 名；查 `list_profiles` 除 `windows` 外一并看 `balances` 额度点数（如 `credits`），周配额不足但点数充裕时照常可用 Codex，不做过期或节省判断。
- **仅显式调用模式**：当 `allowAutoReadOnlyTriggers` 关闭时，关闭只读外脑自主触发，仅在用户显式要求使用 `paseo-committee`、`paseo-advisor` 或 `paseo-handoff` 时按需调用，其余门禁、防递归与收敛约束照常适用。

## 2. 三类跨模型协作触发与收敛细则

- **双模型会诊（`paseo-committee`，纯只读自主调用）**：
  - 触发场景：同一 Bug/排障连续 2 轮尝试仍未解决，或面临高分歧/不可逆架构与核心数据取舍时，按 `paseo-committee` 拉起双异构只读会诊。
  - 防递归标记：创建时显式带 `labels: { "paseo_collab_role": "committee" }`。
  - 收敛边界：同一未解问题不重复建多组会诊；互相质证最多 2 轮，或任一轮无新增代码/事实证据、或预算受限时立即停止质证，保留共识与核心分歧交回主会话/用户定夺。
- **异构第二意见（`paseo-advisor`，纯只读自主调用）**：
  - 触发场景：非项目正式门禁场景下，遇拿不准的边界问题或高风险改动前需外部挑刺时，按 `paseo-advisor` 拉起异构只读顾问。
  - 防递归标记：创建时显式带 `labels: { "paseo_collab_role": "advisor" }`。
- **上下文交接（`paseo-handoff`）**：
  - 触发场景：讨论/规划定稿且用户已明确同意实施、当前会话偏长或模型不适合重代码开发时，可按 `paseo-handoff` 交给合适实施 Profile；长会话上下文明显臃肿且即将切换阶段时，先向用户提议获点头再交接。

## 3. 底座策略顺接与物化要求

- **Profile 物化**：物化全局 Agent Profile 到 `create_agent` 时，除 `provider/model`、`modeId`、`thinkingOptionId` 外，若 Profile 包含 `systemPrompt`，须同步复制到 `settings.systemPrompt`。
- **工作区容器**：使用 `paseo-handoff` 时，工作区容器遵循底座策略使用 `isolation: "local"`（需分支隔离则在交接提示词中交代用终端 `git worktree add`）；跨工作区自动脱离为有条件行为，以实际状态为准，不要求人工手动 Detach。
- **交权铁律（普通与纳管通用）**：
  - `paseo-handoff` 只交接已获授权范围；
  - 旧会话交出后立即停止该范围的新增执行与写入；
  - 新会话核对准确交接范围后再开写；
  - 原生在途子代理/后台操作仍归原 controller 负责。
- **同工作区等待与标读**：
  - `paseo-committee` / `paseo-advisor` 同工作区等待阶段不催促、不无故打断；
  - 对方 `idle` 后需追问/质证时照常传 `activeTurnBehavior: "interrupt"`；
  - 收尾一律不自动归档，父会话须在实际核收可关闭且无未结关注（未核收、核收 `REVISE`、`error`、`permission` 均不标读）后再显式调用 `mark_agent_read`。
- **禁递归兜底**：承担只读分析、顾问或会诊职责的子代理禁止递归拉起新的 `advisor` / `committee` / `handoff`。

## 4. 优先级声明

若当前项目存在更具体的正式审核门禁、标题命名、角色轮转或交接规则，一律以项目规则为准。
