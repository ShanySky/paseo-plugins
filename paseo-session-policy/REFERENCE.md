# Paseo Session Policy 参考细则

本文档为 `paseo-session-policy` 插件常驻系统提示词的展开参考，供交互式 Paseo 会话按需查阅；常驻注入仅保留 5 条硬红线。

## 1. 禁止回退到非 Paseo 路径

- 严禁加载或调用 `conversations` 技能或本地 `ConversationService/CreateConversation`（在 Paseo 环境下缺少 `ANTIGRAVITY_CSRF_TOKEN` 且会返回 `404`）。
- 避免直接用 `paseo run --new-workspace local` 替代，除非随后补调 `mcp_paseo_update_workspace` 设置工作区标题，否则 Paseo 左侧边栏只会显示目录名。

## 2. 会话与子代理分层分流

- **独立新会话（跨工作区，默认用于左侧边栏新开独立入口或固定角色）**：
  1. 先调用 `mcp_paseo_create_workspace`，显式传入 `title`（必填，与会话主题一致）和 `isolation: "local"`（一律保持在项目根目录；**禁止将 Paseo 工作区容器绑定到 `worktree`**，插件默认会拒绝 `worktree` 类型的 Paseo 工作区与 worktree 创建）。
  2. 再用返回的 `workspaceId` 调用 `mcp_paseo_create_agent`，显式传入 `workspaceId`、`title`、`provider`（格式 `<provider>/<model>`）、`initialPrompt` 和 `settings`。
  3. 开启 `autoDetachSubagents` 时，跨工作区新建的非后台会话会自动 `detach` 脱离父子关系（避免父会话归档连带归档），须按第 4 节在提示词中写明派发者 `agentId` 并要求主动回报。
- **同工作区 Paseo 子代理（留在当前卡片内，复用当前 `workspaceId` 直接调用 `mcp_paseo_create_agent`，不新建工作区）**：
  - 承接**所有独立审核**、**所有长耗时深度调研与分析**，以及**有文件写入、独立命令执行（含构建/测试命令及短耗时独立命令）或需跨池/异构模型路由的子任务**，插件保留父子关系不脱离；
  - 项目存在本地角色定义文件（如 `.agents/agents/<角色>.md`）时，首步必须 `read_file` 复用对应角色文件；
  - 仍须按第 4 节告知派发者 `agentId` 并要求主动回报（同工作区主动回报会触发原生通知去重）；
  - **完结不自动归档**，由父会话核收完毕确认无需人工介入后，按第 5 节显式调用 `mark_agent_read` 标记已读。
- **执行器内部子代理（`invoke_subagent` / `spawn_agent`）**：
  - **仅限短平快、纯只读定位与检索**（如几十秒级的查文件、查符号、单点快查）；**AGY 与 Codex 统一口径**（不按执行器分叉）；**禁止用于长耗时深度调研与分析、独立审核、文件写入、独立命令执行（含构建/测试及短耗时独立命令）或需跨池/异构路由的任务**（常规中断强停仍保留第 4 节 `agy` `manage_subagents(Action="list")` + `send_message` 唤醒兜底）。
- **Git 原生工作树分支允许保留**：
  - 禁止的是将 Paseo 工作区容器绑定到 `worktree`，**不禁止**在终端按仓库规范使用 `git worktree add` 创建 Git 原生工作树分支进行并行开发或分支隔离。

## 3. 供应商、模型与权限默认策略

- **permission mode 默认值**：创建 Paseo 会话时，除非用户明确指定其他权限模式（如 `default`、`accept-edits`、`plan`、`auto`），`settings.modeId` 默认统一使用 `"full-access"`（若目标供应商不支持该模式，先通过 `mcp_paseo_list_providers` / `mcp_paseo_inspect_provider` 核实）。
- **Gemini 模型默认供应商**：当用户要求创建 Gemini 系列模型会话且未显式指定其他供应商时，默认统一选用 `Better Paseo Antigravity`（`better-paseo-antigravity`）供应商（不选用 `antigravity`），`settings.modeId` 默认传 `"full-access"`；例如 `hydrogen` 映射为 `"better-paseo-antigravity/gemini-4-hydrogen"`，其余 Gemini 模型的具体 ID 通过 `mcp_paseo_list_models` 核实后按 `better-paseo-antigravity/<model>` 传入；若用户指定了思考强度（如 `low` / `medium` / `high` / `xhigh`），同步写入 `settings.thinkingOptionId`。
- 其他未确定模型、模式或 Profile 时，先调用 `mcp_paseo_list_providers`、`mcp_paseo_list_models`、`mcp_paseo_inspect_provider` 或 `mcp_paseo_list_profiles` 核实后再创建。

## 4. `interrupt` 跨会话协作、主动回报与一次性回溯提醒

> 注：本节为过渡期最小兜底；纳入治理团队的项目以团队共同规则为唯一权威。

- **发送模式固定 `interrupt`**：主动调用 `mcp_paseo_send_agent_prompt` 时一律显式传入 `activeTurnBehavior: "interrupt"`（不用 `queue` 或 `steer`）；禁止发送“收到”等无意义废话回执；平级常规通知与主动回报均设 `notifyOnFinish: false`。
- **被 `interrupt` 中断或手动停止后先安全停靠再承接**：
  - `interrupt` 会直接中止运行中的旧回合（并非取消前先跑完当前步骤）。
  - 进入新回合后，第一件事先核查刚刚中断瞬间的上下文与磁盘现场完成“安全停靠”（确认无未闭合残留）；若当前是 `agy`（`better-paseo-antigravity`）会话，须顺带调用 `manage_subagents(Action="list")` 检查是否有被强停的内部子代理，仍需继续的直接 `send_message` revive，不再需要的明确停用或记录缺口。
  - 随后按新消息缓急分两类处理：
    1. **新消息不急**：记下新任务，先把刚中断的旧活收尾做完再开始新任务；
    2. **新消息优先**：先将旧任务当前进度、剩余事项与恢复入口落盘写入笔记/恢复点记录文件（不得仅查现场而不落盘就切换），再开始新任务。
- **派发必告 ID 与主动回报**：派发跨会话任务/审核时必须在提示词中写清派发者 `agentId`，要求接任务方完成或阻塞后**主动调用 `mcp_paseo_send_agent_prompt`（`activeTurnBehavior: "interrupt"`、`notifyOnFinish: false`）向派发者回报结果或阻塞定位**。
- **共用心跳有限次封顶回溯与主线纠偏**：
  - 同一派发会话同一时刻只共用 1 个 `mcp_paseo_create_heartbeat` 设定目标核查时刻（常规 `maxRuns: 1`，AGY Gemini 派发 Paseo 子会话预计 >4 分钟默认用 `maxRuns: 4`（含小上下文）做缓存保活与首查；严禁不设 `maxRuns` 的永久周期巡视，严禁用阻塞脚本 `sleep` 替代；若当前入口/模型无该工具则如实记录缺口）。
  - **默认间隔、缓存保活、阶梯退避与无进展封顶**：按派发者当前运行模型兼顾 Prompt Caching 保热与防空转——
    - `AGY / Gemini`：预计 ≤4 分钟的极短任务可按预估设 `maxRuns: 1` 到点核查；派发 Paseo 子会话且预计 >4 分钟时**默认**设一个 **`maxRuns: 4`** 共用心跳（含小上下文）。将 `cron` 设在创建后 **+4/+8/+12/+16 分钟**（如 14:55 创建，`59,3,7,11 * * * *` 依次于 14:59、15:03、15:07、15:11 触发）。整批提前核收完即删心跳。
      1. **前 3 次零工具纯缓存保活**（+4、+8、+12 分钟）。在 prompt 中明确每次仅极短确认（如“保活”）即结束回合，不调工具、不续挂。
      2. **第 4 次 +16m 首次实质核查**。按下方规则执行轻量只读核查；查完后仅当**全部剩余在途子会话均确认正常长耗时推进**时，下一轮起退回 **`maxRuns: 1`、间隔 15–20 分钟** 低频巡检（混有疑似停滞者不无条件退避）。
    - `Codex`：维持 `maxRuns: 1`，默认设 **15 分钟**（区间 15–20 分钟，预计 10 分钟内收口可按预估设短）。
    - `AGY Claude 3p`：仅预计 5–10 分钟收口时按需设 **4 分钟**（`maxRuns: 1`，最多保活 1–2 次），预计超 15 分钟直接按 `maxRuns: 1`、15 分钟巡检。
    - **无进展与超时封顶**：同一子会话**连续 3 次实质核查无新进展，或明显超出预估耗时**，满足任一条件即禁止继续盲目续挂，须先核查并纠偏（`interrupt` 问询/止损）或上报。
  - 到期前整批全部核收完毕且无剩余责任时，调用 `mcp_paseo_delete_heartbeat` 删掉该唯一心跳（失败则保留 ID 与核查责任）。
  - 实质核查到点唤醒后**优先只调 `mcp_paseo_get_agent_status`** 核对状态与最近活动时间，**仅当状态为 `idle`/`error`/`permission` 或 `running` 且疑似停滞/偏离时，才按需补调 `mcp_paseo_get_agent_activity`**，核查所有未收尾子会话：
    1. **主线推进中**：不打扰；
    2. **`idle` 未回报**：对照交付条件核实结果，仅确实达标或剩余责任已合法交出才收尾，部分完成/阻塞须保留责任续接；
    3. **偏离主线或钻牛角尖**：对照目标与已有尝试确认证据充足后，用 `activeTurnBehavior: "interrupt"` 点明偏移令其安全停靠回归主线；
    4. **卡死/严重出错**：立刻 `interrupt` 止损或接管上报。
  - 整批查完后只要仍有任一未核收/待续接责任，就替换续挂唯一共用心跳（`maxRuns: 1`：全员正常推进则退回 15–20 分钟巡检；混有异常或待复查项时仅按短间隔单次复查，不直接退避至 15–20 分钟）；全部收尾才停止续挂。

## 5. 核收后显式标记已读（`mark_agent_read`）

- **使用时机**：同工作区 Paseo 子代理完结后不自动归档；仅在父会话核收完毕其交付成果并确认无需人工介入后，显式调用 `mark_agent_read(agentId)`（AGY 中为 `mcp_paseo_mark_agent_read`）清除常规待看红点。
- **保护边界**：仅清除 `finished` 等常规已读红点；若目标会话处于 `error` 状态或存在 `permission` 待审批请求，工具将拒绝清除并返回明确原因，防止误消告警。
- **配置开关**：受宿主开关 `enableMarkAgentRead` 控制（默认开启，可在 Paseo「设置 → 插件 → Paseo 会话策略」关闭；关闭后调用将返回明确禁用提示且不清除红点）。
