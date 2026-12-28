/**
 * dsh-visor —— 浏览器半边。
 *
 * 给 DeepSeek Harness 输入框附近补齐一套操作与状态抬头层：
 *
 *   [☑ 处理中 2/5]   [😀😀 ··· 活跃中 2]      ← 输入框上方状态胶囊
 *   [完全权限 ⌄]       [◔ 34%] [GLM-5.4 Max ⌄] ← 输入框底行权限配色 / 额度圆环 / 双栏模型面板
 *   [4 轮 326 步] [334 tok/s] [¥ ≈¥4.07] [126M tok] [缓存命中 99.6%] [68%] ← 输入框下方 TPS / 花费 / 缓存 / 上下文
 *
 * - 待办胶囊：标签（处理中 / 待处理 / 已完成）+ 完成数，点开是完整待办列表。
 * - 活动胶囊（三态，见 deriveActivity）：
 *     live    有子智能体 / 后台任务 / 工作流在跑：运行中的头像 + 活跃中 N，点开是运行名册；
 *     summary 活动全部停下：本轮已结束的明细 + 更早的成功数 → 已完成 N（失败优先，其次已停止）。
 *             跟待办胶囊一样常驻：下一条消息只把明细收进历史，刷新 / 切会话后照旧；
 *     none    没有任何活动：不画。
 *   总结全部从会话的持久数据推导（子智能体目录投影 + 回合时间线 + 任务名册），不靠页面内存。
 * - 对话流：以 priority −1 接管 `tool.call.toolview` 的 subagent / subagent_fork，
 *   在派发子代理的那一步渲染带实时头像与计时的卡片；并接管 `conversation.chat.node` 的 `turn-trigger`。
 * - 权限模式配色：在 `conversation.input.permission` 的同一选举格里包一层宿主自己的触发器，
 *   按当前权限档位着色（见 renderPermissionSeat）。
 * - 模型座位：接管 `conversation.input.model`，双栏模型面板 + 思考强度滑杆 + 团队协作开关（见 ModelSeat）。
 * - 额度圆环：模型触发器左侧，同心双环（外环 5 小时 / 内环每周）；悬停 / 聚焦 / 点击打开额度面板。
 *   只在当前模型走 GLM Coding Plan 路由时出现，其余 provider 零请求。
 * - 极光 TPS 状态条：以 priority −1 覆盖 `conversation.composer.dock` 的 `activity` / `usage` 两格，
 *   提供最近 20 次采样的滚动 TPS 色阶（>300 tok/s 极光 + 星屑 + 越线光环）、本会话估算花费、
 *   缓存命中色阶、轮次/步数与总 token 软胶囊，并给原生 ContextMeter 套上胶囊外壳与 50%/70% 告警色；
 *   实时响应 `ui-chat.performanceUsage` 的 compact / detailed 切换（compact 收起轮次/步数，保留总 token）。
 *
 * - 额度圆环的数据来自 Host 半边（index.js）注册的经鉴权路由 `GET /api/dsh-visor/quota`：API key 由
 *   Host 按引用名解析、只用于上游请求，不出 Host 进程；这条路由不在时退回同形的 `/api/glm-quota`。
 *   这是本插件唯一一条自有的 HTTP 路由。
 *
 * 其余数据全部来自现成的标准来源，不新增任何 RPC：
 * - `useProjection("todos")`                      待办列表（tool-todo 投影）
 * - `useProjection("sessionStats"|"tokenUsage"|"modelSelection"|"contextPressure")`  TPS / 缓存 / 花费 / 上下文
 * - `useSessions(s => s.projectionsBySession)`    各会话的 `subagentCatalog` 投影（持久、无上限）
 * - `useSessions(s => s.byId)`                    子会话摘要（标题、耗时、完成状态）
 * - `useSessionStatus()`                          各会话运行状态（头像的在跑 / 停下）
 * - `useProjection("permissions")`                当前权限模式
 * - `useConversation(s => s.views.get("chat"))`   对话节点里的 workflow-run / 工具调用记录与回合时间线
 * - `ctx.configForms`（可选）                      `ui-chat.performanceUsage`（compact / detailed）
 * - `ctx.jobs`（可选）                             后台任务名册
 * - `remote.agentTeams.setEnabled`（可选）         模型面板底部团队协作开关的写入
 *
 * 第三方许可与局部动效参考见 NOTICE.md。
 */
(function () {
  'use strict';

  const PLUGIN_ID = 'dsh-visor';
  const NS = 'dsh-visor';
  const SLOT = 'conversation.input.dock';
  /** 与 ui-conversation 内置 Todo dock 相同的 id：更低 priority 的同 id 条目会遮蔽它。 */
  const TODO_ID = 'todo';
  const TODO_PRIORITY = -1;
  /** 胶囊里最多堆叠几枚头像。 */
  const MAX_AVATARS = 3;
  /** 操作反馈（停止失败提示、两击确认窗口）保留的毫秒数；两击确认与 DSH 自带任务列表一致。 */
  const FEEDBACK_MS = 3000;
  /** 停止请求成功后，按钮最多保持「停止中」这么久。 */
  const STOP_WAIT_MS = 10000;
  /** 停止请求抛错后，隔这么久原样再调一次；第二次还抛才判失败。 */
  const STOP_RETRY_MS = 400;
  /** 错误边界捕获后，隔这么久自动重试真实 UI（每次崩溃后都重试，不设闩）。 */
  const RECOVERY_MS = 8000;
  const EMPTY = [];

  const DICTS = {
    zh: {
      'todo.running': '处理中',
      'todo.pending': '待处理',
      'todo.completed': '已完成',
      'todo.title': '待办事项',
      'todo.aria': '待办事项：{label} {counter}',
      'todo.empty': '暂无待办',
      'activity.running': '活跃中',
      'model.switched': '已从 {from} 切换至 {to}',
      'activity.completed': '已完成',
      'activity.stopped': '已停止',
      'activity.failed': '失败',
      'activity.title': '智能体活动',
      'activity.aria': '智能体活动：{label} {count}',
      'activity.ariaTotal': '智能体活动：{label} {count}，共 {total} 条',
      'activity.summaryTitle': '本轮活动总结',
      'fallback.label': '状态胶囊显示失败，正在自动重试',
      'agent.running': '运行中',
      'agent.done': '已完成',
      'agent.ended': '已结束',
      'agent.failed': '失败',
      'agent.idle': '空闲',
      'summary.counts': '本轮共用了：子智能体 {agents} · 后台任务 {jobs} · 工作流 {flows}',
      'summary.earlier': '更早完成：子智能体 {agents} · 工作流 {flows}',
      'tool.title': '子智能体',
      'tool.running': '运行中',
      'tool.started': '已启动',
      'agent.openFor': '打开子智能体会话：{name}',
      'agent.stop': '停止',
      'agent.stopFailed': '停止失败',
      'agent.stopFailedReason': '停止失败：{reason}',
      'agent.openFailed': '无法打开子会话',
      'mode.one-shot': '一次性',
      'mode.continuable': '可续接',
      'mode.external': '外部执行',
      'mode.unknown': '模式未知',
      'directory.subagent': '子智能体目录',
      'directory.workflow': '工作流目录',
      'directory.commands': '命令目录',
      'quota.title': 'GLM 额度',
      'quota.aria': 'GLM 额度：5 小时窗口已用 {pct}%',
      'quota.ariaBoth': 'GLM 额度：5 小时已用 {pct}%，每周已用 {week}%',
      'quota.ariaPlain': 'GLM 额度',
      'quota.updatedAt': '更新于 {time}',
      'quota.staleSince': '数据可能过期 · 缓存于 {time}',
      'quota.refresh': '刷新',
      'quota.window.fiveHour': '5 小时',
      'quota.window.weekly': '每周',
      'quota.window.tool': '工具（月）',
      'quota.resetsAt': '{time} 重置',
      'quota.openUsage': '打开官方用量页',
      'quota.failed': '额度查询失败：{message}',
      'directory.back': '返回',
      'directory.loading': '正在加载…',
      'directory.empty': '这里还没有子智能体',
      'directory.emptyCommands': '还没有运行过命令',
      'job.stop': '停止',
      'job.confirmStop': '确认停止',
      'job.stopFailed': '停止失败',
      'job.stopFailedReason': '停止失败：{reason}',
      'workflow.running': '运行中',
      'workflow.completed': '已完成',
      'workflow.cancelled': '已取消',
      'workflow.failed': '失败',
      'workflow.interrupted': '已中断',
      'workflow.members': '{settled}/{total} 个成员',
      'duration.hours': '小时',
      'duration.minutes': '分',
      'duration.seconds': '秒',
      'duration.join': '',
      'model.triggerEmpty': '请选择模型',
      'model.loading': '正在加载模型…',
      'model.aria': '选择模型，当前 {model}',
      'model.ariaEffort': '选择模型，当前 {model}，推理等级 {effort}',
      'model.effort': '推理等级',
      'model.providerDefault': 'Default',
      'model.listLoading': '正在刷新模型列表…',
      'model.retry': '重试',
      'model.empty': '暂无可用模型',
      'model.error': '模型操作失败：{message}',
      'model.sessionInUse': '当前会话已被占用，可能是其他正在运行的 DSH 导致的，请退出其他正在运行的 DSH 后重试。',
      'model.accountProvider': 'DeepSeek 账号',
      'model.count': '{count} 个模型',
      'model.providers': '模型服务',
      'model.models': '模型',
      'team.toggle': '启用智能体团队协作',
      'team.failed': '无法保存智能体团队协作设置，请重试',
      'trigger.request': '收到执行请求',
      'trigger.continue': '收到继续请求',
      'trigger.goal': '继续执行目标',
      'trigger.agent': '收到任务消息',
      'trigger.team': '收到团队消息',
      'trigger.subagent': '子任务状态更新',
      'trigger.subagent.completed': '子智能体已完成任务',
      'trigger.subagent.aborted': '子智能体任务已停止',
      'trigger.subagent.error': '子智能体任务失败',
      'trigger.subagent.maxTokens': '子智能体任务超出长度上限',
      'trigger.subagent.refusal': '子智能体拒绝了任务',
      'trigger.schedule': '定时任务触发',
      'trigger.job': '后台任务唤醒',
      'trigger.plugin': '插件唤醒',
      'trigger.github': 'GitHub 触发',
      'trigger.webhook': 'Webhook 触发',
      'tps.counts': '{turns} 轮 {steps} 步',
      'tps.counts.tooltip': '会话统计：{turns} 轮、{steps} 步。\n步数含完成、失败和取消的步骤。',
      'tps.tokens': '{value} tok',
      'tps.tokens.tooltip': '本会话 token 总量：{total}\n输入 {input} · 输出 {output} · 其中缓存命中 {cache}',
      'tps.cache.hit': '缓存命中 {percent}%',
      'tps.cache.tooltip': '缓存命中率：{percent}%\n缓存读取 token ÷ 计费输入 token。95% 及以上为绿色，85% 及以上为黄色，其余为红色。',
      'tps.speed.tooltip': '近期输出速度：{tps} tok/s（{tier}）\n最近 {samples} 次采样累计 {steps} 个已完成步骤：解码输出 token ÷ 解码用时；不含首 token 等待。\n全程平均：{average} tok/s',
      'tps.speed.tooltip.session': '全程平均输出速度：{tps} tok/s（{tier}）\n解码输出 token ÷ 解码用时；不含首 token 等待。',
      'tps.tier.red': '低速',
      'tps.tier.amber': '平稳',
      'tps.tier.green': '流畅',
      'tps.tier.blue': '飞快',
      'tps.tier.violet': '狂飙',
      'tps.tier.ultra': '极光',
      'tps.session.label': '本会话',
      'tps.session.cost': '≈ {amount}',
      'tps.session.unknown': '≈ —',
      'tps.session.nomodel': '未知模型',
      'tps.session.rate': '单价（元/百万 token）：未命中输入 {input} · 缓存命中 {hit} · 输出 {output}',
      'tps.session.tooltip': '本会话估算花费：{amount}\n模型：{model} · {period}\n{rate}\n实际以官方账单为准。',
      'tps.session.period.peak': '高峰时段价',
      'tps.session.period.offPeak': '空闲时段价',
      'tps.session.period.list': '按 $1≈¥7.2 折算价',
      'tps.session.norate.tooltip': '本会话估算花费：—\n模型：{model}\n暂无此模型价目，无法估算。',
      'tps.dialog.activityTitle': '会话统计',
      'tps.dialog.usageTitle': 'Token 用量',
      'tps.dialog.llmTime': '模型用时',
      'tps.dialog.toolTime': '工具调用用时',
      'tps.dialog.ttft': '首 token 平均（TTFT）',
      'tps.dialog.speed': '输出速度（TPS）',
      'tps.dialog.speedAvg': '全程平均 TPS',
      'tps.dialog.speedValue': '{tps} tok/s · {tier}',
      'tps.dialog.cost': '估算花费',
      'tps.dialog.model': '当前模型',
      'tps.dialog.turns': '对话轮次',
      'tps.dialog.steps': '执行步数',
      'tps.dialog.cacheHit': '缓存命中率',
      'tps.dialog.uncachedInput': '未缓存输入',
      'tps.dialog.cacheRead': '缓存读取',
      'tps.dialog.cacheWrite': '缓存写入',
      'tps.dialog.output': '输出 Token',
      'tps.dialog.reasoning': '其中推理',
      'tps.dialog.durationSec': '{seconds} 秒',
      'tps.dialog.durationMin': '{minutes} 分 {seconds} 秒',
      'tps.dialog.durationHour': '{hours} 小时 {minutes} 分',
      'tps.dialog.activityAria': '会话统计：{counts}，点击查看详情',
      'tps.dialog.usageAria': 'Token 用量：{total}，点击查看详情',
      'tps.dialog.rateNote': '{period} · 单价 ¥/M：入 {input} / 缓 {hit} / 出 {output}',
      'tps.dialog.rateNoteUsd': '{period} · 单价 $/M：入 {input} / 缓 {hit} / 出 {output}',
      'tps.dialog.noRateNote': '暂无该模型价目，花费暂无法估算',
      'tps.dialog.sparkTitle': '近期 TPS 趋势',
      'tps.dialog.sparkRange': '{min}–{max} tok/s',
      'tps.dialog.todayCost': '今日估算',
      'tps.dialog.weekCost': '近 7 日',
      'tps.dialog.settings': 'Visor 设置',
      'tps.anomaly.cacheDrop': '缓存命中率偏低（{percent}%）',
      'tps.anomaly.ttftSpike': '首字延迟飙高（{value}）',
      'tps.session.period.custom': '自定义单价',
      'agent.copyError': '复制报错',
      'agent.errorCopied': '已复制',
      'quota.eta.exhausted': '已触顶',
      'quota.eta.risk': '按当前速率约 {eta} 后触顶',
      'quota.eta.safe': '按当前速率可撑到重置',
      'settings.title': 'Visor 设置',
      'settings.close': '关闭设置',
      'settings.modules': '功能模块',
      'settings.mod.hud': '极光状态条',
      'settings.mod.modelPicker': '双栏模型面板',
      'settings.mod.quotaRing': 'GLM 额度双环',
      'settings.mod.capsules': '状态胶囊',
      'settings.mod.permissionTint': '权限模式着色',
      'settings.mod.workflows': '工作流中心',
      'settings.billing': '计价与显示',
      'settings.currency': '币种',
      'settings.usdCny': 'USD/CNY 汇率',
      'settings.customPrices': '自定义单价（每行 model=入,缓,出，元/M；末尾加 usd 为美元）',
      'settings.customPricesPh': 'my-model=2,0.2,8',
      'settings.thresholds': '阈值与动效',
      'settings.rollingWindow': '滚动采样数',
      'settings.tpsUltra': '极光阈值',
      'settings.ctxWarn': '上下文黄档 %',
      'settings.ctxDanger': '上下文红档 %',
      'settings.cacheGood': '缓存绿档 %',
      'settings.cacheWarn': '缓存黄档 %',
      'settings.reduceMotion': '关闭极光与粒子动效',
      'settings.reset': '恢复默认',
      'settings.done': '完成',
    },
    en: {
      'todo.running': 'In progress',
      'todo.pending': 'To do',
      'todo.completed': 'Done',
      'todo.title': 'Tasks',
      'todo.aria': 'Tasks: {label} {counter}',
      'todo.empty': 'No to-dos yet',
      'activity.running': 'Active',
      'model.switched': 'Switched from {from} to {to}',
      'activity.completed': 'Done',
      'activity.stopped': 'Stopped',
      'activity.failed': 'Failed',
      'activity.title': 'Agent activity',
      'activity.aria': 'Agent activity: {label} {count}',
      'activity.ariaTotal': 'Agent activity: {label} {count} of {total}',
      'activity.summaryTitle': 'Turn summary',
      'fallback.label': 'Status capsules failed to render; retrying automatically',
      'agent.running': 'Running',
      'agent.done': 'Completed',
      'agent.ended': 'Ended',
      'agent.failed': 'Failed',
      'agent.idle': 'Idle',
      'summary.counts': 'Used this turn: {agents} subagents · {jobs} background jobs · {flows} workflows',
      'summary.earlier': 'Completed earlier: {agents} subagents · {flows} workflows',
      'tool.title': 'Subagent',
      'tool.running': 'Running',
      'tool.started': 'Started',
      'agent.openFor': 'Open subagent session: {name}',
      'agent.stop': 'Stop',
      'agent.stopFailed': 'Stop failed',
      'agent.stopFailedReason': 'Stop failed: {reason}',
      'agent.openFailed': 'Could not open the subagent session',
      'mode.one-shot': 'one-shot',
      'mode.continuable': 'continuable',
      'mode.external': 'external',
      'mode.unknown': 'unknown mode',
      'directory.subagent': 'Subagent directory',
      'directory.workflow': 'Workflow directory',
      'directory.commands': 'Command directory',
      'quota.title': 'GLM quota',
      'quota.aria': 'GLM quota: {pct}% of the 5-hour window used',
      'quota.ariaBoth': 'GLM quota: {pct}% of the 5-hour window used, {week}% of the weekly window used',
      'quota.ariaPlain': 'GLM quota',
      'quota.updatedAt': 'Updated {time}',
      'quota.staleSince': 'May be out of date · cached {time}',
      'quota.refresh': 'Refresh',
      'quota.window.fiveHour': '5 hours',
      'quota.window.weekly': 'Weekly',
      'quota.window.tool': 'Tools (monthly)',
      'quota.resetsAt': 'Resets {time}',
      'quota.openUsage': 'Open the usage page',
      'quota.failed': 'Quota lookup failed: {message}',
      'directory.back': 'Back',
      'directory.loading': 'Loading…',
      'directory.empty': 'No subagents yet',
      'directory.emptyCommands': 'No commands yet',
      'job.stop': 'Stop',
      'job.confirmStop': 'Confirm stop',
      'job.stopFailed': 'Stop failed',
      'job.stopFailedReason': 'Stop failed: {reason}',
      'workflow.running': 'Running',
      'workflow.completed': 'Completed',
      'workflow.cancelled': 'Cancelled',
      'workflow.failed': 'Failed',
      'workflow.interrupted': 'Interrupted',
      'workflow.members': '{settled}/{total} members',
      'duration.hours': 'h',
      'duration.minutes': 'm',
      'duration.seconds': 's',
      'duration.join': ' ',
      'model.triggerEmpty': 'Select model',
      'model.loading': 'Loading models…',
      'model.aria': 'Select model, current {model}',
      'model.ariaEffort': 'Select model, current {model}, effort {effort}',
      'model.effort': 'Effort',
      'model.providerDefault': 'Default',
      'model.listLoading': 'Refreshing model list…',
      'model.retry': 'Retry',
      'model.empty': 'No models available.',
      'model.error': 'Model action failed: {message}',
      'model.sessionInUse': 'This session is already in use. Quit other running DSH instances and try again.',
      'model.accountProvider': 'DeepSeek Account',
      'model.count': '{count} models',
      'model.providers': 'Providers',
      'model.models': 'Models',
      'team.toggle': 'Enable agent team collaboration',
      'team.failed': 'Could not save the agent team setting. Try again.',
      'trigger.request': 'Received a run request',
      'trigger.continue': 'Received a continue request',
      'trigger.goal': 'Goal continuation',
      'trigger.agent': 'Received an agent message',
      'trigger.team': 'Received a team message',
      'trigger.subagent': 'Subtask status update',
      'trigger.subagent.completed': 'Subagent finished its task',
      'trigger.subagent.aborted': 'Subagent task was stopped',
      'trigger.subagent.error': 'Subagent task failed',
      'trigger.subagent.maxTokens': 'Subagent task ran out of tokens',
      'trigger.subagent.refusal': 'Subagent declined the task',
      'trigger.schedule': 'Scheduled task fired',
      'trigger.job': 'Background job woke the session',
      'trigger.plugin': 'Plugin woke the session',
      'trigger.github': 'GitHub trigger',
      'trigger.webhook': 'Webhook trigger',
      'tps.counts': '{turns} turns · {steps} steps',
      'tps.counts.tooltip': 'Session totals: {turns} turns · {steps} steps.\nSteps include completed, failed, and cancelled steps.',
      'tps.tokens': '{value} tok',
      'tps.tokens.tooltip': 'Session token total: {total}\nInput {input} · output {output} · cache hits {cache}',
      'tps.cache.hit': 'Cache hit {percent}%',
      'tps.cache.tooltip': 'Cache hit rate: {percent}%\nCache reads ÷ billed input tokens. Green at 95%+, yellow at 85%+, red below.',
      'tps.speed.tooltip': 'Recent output speed: {tps} tok/s ({tier})\nToken-weighted across {samples} recent samples covering {steps} completed steps: decode tokens ÷ decode time (excludes time to first token).\nWhole-session average: {average} tok/s',
      'tps.speed.tooltip.session': 'Whole-session average output speed: {tps} tok/s ({tier})\nDecode tokens ÷ decode time; excludes time to first token.',
      'tps.tier.red': 'slow',
      'tps.tier.amber': 'steady',
      'tps.tier.green': 'quick',
      'tps.tier.blue': 'fast',
      'tps.tier.violet': 'blazing',
      'tps.tier.ultra': 'aurora',
      'tps.session.label': 'session',
      'tps.session.cost': '≈ {amount}',
      'tps.session.unknown': '≈ —',
      'tps.session.nomodel': 'unknown model',
      'tps.session.rate': 'Price per million tokens: input {input} · cache {hit} · output {output}',
      'tps.session.tooltip': 'Estimated session cost: {amount}\nModel: {model} · {period}\n{rate}\nEstimate only; the official bill is authoritative.',
      'tps.session.period.peak': 'peak-hour price',
      'tps.session.period.offPeak': 'off-peak price',
      'tps.session.period.list': 'USD list price × ¥7.2 per $1',
      'tps.session.norate.tooltip': 'Estimated session cost: —\nModel: {model}\nNo price available for this model.',
      'tps.dialog.activityTitle': 'Session statistics',
      'tps.dialog.usageTitle': 'Token usage',
      'tps.dialog.llmTime': 'LLM time',
      'tps.dialog.toolTime': 'Tool time',
      'tps.dialog.ttft': 'Avg TTFT',
      'tps.dialog.speed': 'Output speed (TPS)',
      'tps.dialog.speedAvg': 'Session avg TPS',
      'tps.dialog.speedValue': '{tps} tok/s · {tier}',
      'tps.dialog.cost': 'Estimated cost',
      'tps.dialog.model': 'Model',
      'tps.dialog.turns': 'Turns',
      'tps.dialog.steps': 'Steps',
      'tps.dialog.cacheHit': 'Cache hit rate',
      'tps.dialog.uncachedInput': 'Uncached input',
      'tps.dialog.cacheRead': 'Cached input',
      'tps.dialog.cacheWrite': 'Cache write',
      'tps.dialog.output': 'Output tokens',
      'tps.dialog.reasoning': 'Reasoning',
      'tps.dialog.durationSec': '{seconds}s',
      'tps.dialog.durationMin': '{minutes}m {seconds}s',
      'tps.dialog.durationHour': '{hours}h {minutes}m',
      'tps.dialog.activityAria': 'Session statistics: {counts}. Click for details.',
      'tps.dialog.usageAria': 'Token usage: {total}. Click for details.',
      'tps.dialog.rateNote': '{period} · ¥/M: in {input} / hit {hit} / out {output}',
      'tps.dialog.rateNoteUsd': '{period} · $/M: in {input} / hit {hit} / out {output}',
      'tps.dialog.noRateNote': 'No pricing for this model; cost cannot be estimated',
      'tps.dialog.sparkTitle': 'Recent TPS trend',
      'tps.dialog.sparkRange': '{min}–{max} tok/s',
      'tps.dialog.todayCost': 'Today est.',
      'tps.dialog.weekCost': 'Last 7d',
      'tps.dialog.settings': 'Visor settings',
      'tps.anomaly.cacheDrop': 'Cache hit rate dropped ({percent}%)',
      'tps.anomaly.ttftSpike': 'TTFT spiked ({value})',
      'tps.session.period.custom': 'custom rate',
      'agent.copyError': 'Copy error',
      'agent.errorCopied': 'Copied',
      'quota.eta.exhausted': 'Exhausted',
      'quota.eta.risk': 'At current pace, hits 100% in ~{eta}',
      'quota.eta.safe': 'On track to last until reset',
      'settings.title': 'Visor settings',
      'settings.close': 'Close settings',
      'settings.modules': 'Modules',
      'settings.mod.hud': 'Aurora telemetry strip',
      'settings.mod.modelPicker': 'Two-pane model picker',
      'settings.mod.quotaRing': 'GLM quota rings',
      'settings.mod.capsules': 'Status capsules',
      'settings.mod.permissionTint': 'Permission mode tint',
      'settings.mod.workflows': 'Workflows hub',
      'settings.billing': 'Billing & display',
      'settings.currency': 'Currency',
      'settings.usdCny': 'USD/CNY rate',
      'settings.customPrices': 'Custom prices (model=in,hit,out per line, CNY/M; suffix usd for USD)',
      'settings.customPricesPh': 'my-model=2,0.2,8',
      'settings.thresholds': 'Thresholds & motion',
      'settings.rollingWindow': 'Rolling window',
      'settings.tpsUltra': 'Aurora TPS',
      'settings.ctxWarn': 'Context warn %',
      'settings.ctxDanger': 'Context danger %',
      'settings.cacheGood': 'Cache good %',
      'settings.cacheWarn': 'Cache warn %',
      'settings.reduceMotion': 'Disable aurora & particle animations',
      'settings.reset': 'Reset defaults',
      'settings.done': 'Done',
    },
  };

  const CSS = [
    // ---- 状态行：宽度与内置 Todo / Goal dock 对齐输入卡片 ----
    '.dsc-row{box-sizing:border-box;flex:none;position:relative;width:calc(100% - var(--dsh-composer-side-clearance,16px) - var(--dsh-composer-side-clearance,16px) - var(--dsh-composer-dock-inset,8px) - var(--dsh-composer-dock-inset,8px) - var(--dsh-composer-dock-inset,8px) - var(--dsh-composer-dock-inset,8px));max-width:calc(var(--dsh-composer-card-max-width,780px) - 4 * var(--dsh-composer-dock-inset,8px));margin:0 auto;padding:0 0 2px;display:flex;align-items:center;justify-content:center;gap:8px;font-size:13px;line-height:20px;container-type:inline-size}',
    '.dsc-row:empty{display:none}',
    '.dsc-capsule-wrap{display:inline-flex;min-width:0;max-width:100%}',
    // ---- 胶囊出场 / 退场（ZCode ConversationBottomDockTransition 原样移植）----
    // 从输入框下方 32px 弹上来（缩放 .96→1，260ms），退场沉回输入框之下（.97，180ms）；
    // 曲线 [0.23,1,0.32,1]，原点在底边。退场期间整块不可点（元素带 inert）。
    '.dsc-presence{transform-origin:bottom}',
    '.dsc-presence[data-phase=enter]{animation:dsc-dock-in 260ms cubic-bezier(.23,1,.32,1) both;will-change:transform,opacity}',
    '.dsc-presence[data-phase=exit]{animation:dsc-dock-out 180ms cubic-bezier(.23,1,.32,1) both;will-change:transform,opacity;pointer-events:none}',
    '@keyframes dsc-dock-in{from{opacity:0;transform:translate3d(0,32px,0) scale(.96)}to{opacity:1;transform:translate3d(0,0,0) scale(1)}}',
    '@keyframes dsc-dock-out{from{opacity:1;transform:translate3d(0,0,0) scale(1)}to{opacity:0;transform:translate3d(0,32px,0) scale(.97)}}',
    '@media (prefers-reduced-motion:reduce){.dsc-presence[data-phase=enter],.dsc-presence[data-phase=exit]{animation:none}}',
    // ---- 到场（ZCode .wf-arrive）：opacity 0 + 上移 4px 起步，200ms，曲线 (.22,.61,.36,1) ----
    '.dsc-arrive{animation:dsc-arrive 200ms cubic-bezier(.22,.61,.36,1)}',
    '@keyframes dsc-arrive{from{opacity:0;transform:translateY(4px)}}',
    '@media (prefers-reduced-motion:reduce){.dsc-arrive{animation:none}}',
    // ---- 胶囊 ----
    '.dsc-capsule{box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;height:32px;min-width:0;max-width:100%;padding:0 10px 0 8px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);box-shadow:var(--dsw-elevation-panel);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;white-space:nowrap;cursor:pointer;transition:background .12s ease,border-color .12s ease}',
    '@media(hover:hover){.dsc-capsule:hover{border-color:var(--dsw-alias-border-l3);--dsc-face-ring:var(--dsw-alias-interactive-bg-hover)}}',
    '.dsc-capsule[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover);--dsc-face-ring:var(--dsw-alias-interactive-bg-hover)}',
    '.dsc-capsule-icon{flex:none;display:inline-flex;align-items:center;justify-content:center;width:auto;min-width:16px;height:16px;color:var(--dsw-alias-label-secondary)}',
    '.dsc-capsule-icon svg,.dsc-glyph svg,.dsc-stop svg,.dsc-back svg{display:block}',
    '.dsc-capsule-label{min-width:0;overflow:hidden;text-overflow:ellipsis}',
    '.dsc-capsule-count{flex:none;font-size:12px;line-height:16px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary)}',
    '@container (max-width:420px){.dsc-capsule-label{display:none}}',
    // ---- 头像堆叠 ----
    // width:auto + justify-content:flex-start 是必须的：堆叠元素同时带着
    // .dsc-capsule-icon 的 width:16px/justify-content:center，会把 40~60px 的头像
    // 行居中溢出 16px 盒子，左半直接逃出胶囊左缘（头像堆到 2~3 枚时最明显——已踩坑）。
    // 头像最多 MAX_AVATARS 枚，超出部分不显示、也没有溢出指示器。
    '.dsc-stack{display:inline-flex;align-items:center;height:16px;width:auto;justify-content:flex-start}',
    '.dsc-stack-slot{position:relative;flex:none;width:12px;height:16px}',
    '.dsc-stack-slot:last-child{width:16px}',
    '.dsc-stack-slot>.dsc-face{position:absolute;left:0;top:0}',
    // ---- 瓦片脸动作（ZCode .wf-face 原样移植，只换前缀）----
    // 机身永远静止，动作只作用于眼睛：.dsc-face-eyes 负责左右巡视（360ms 过渡），
    // .dsc-face-lids 负责眨眼与换表情（纵向压扁），.dsc-face-closed 在闭眼那一瞬画横胶囊，
    // 避免圆角被压成细线。（ZCode 另有完成态的跳、失败态的浮 / 抖；DSH 没有对应的事实，未移植。）
    // 表情由 data-expression 决定：同一组里六套眼睛只显示匹配的那一套
    // （sad 给派发即失败的子智能体，对应 ZCode faceState: failed → sad）。
    '.dsc-face{--dsc-face-eye:rgba(255,255,255,.94);--dsc-face-ring:var(--dsw-specific-menu);--dsc-face-x:0px;--dsc-face-y:0px;display:block;flex:none;overflow:visible}',
    '.dsc-face-eyes{transform:translate(var(--dsc-face-x),var(--dsc-face-y));transition:transform 360ms ease-in-out}',
    '.dsc-face-lids{transform-box:fill-box;transform-origin:center}',
    '.dsc-face [data-eye-expression]{display:none}',
    '.dsc-face[data-expression=dots] [data-eye-expression=dots],.dsc-face[data-expression=pill] [data-eye-expression=pill],.dsc-face[data-expression=happy] [data-eye-expression=happy],.dsc-face[data-expression=focused] [data-eye-expression=focused],.dsc-face[data-expression=sad] [data-eye-expression=sad],.dsc-face[data-expression=confused] [data-eye-expression=confused]{display:inline}',
    '.dsc-face[data-motion=blink] .dsc-face-lids{animation:dsc-face-blink var(--dsc-face-blink-time,230ms) ease-in-out var(--dsc-face-blinks,2)}',
    '.dsc-face[data-motion=morph] .dsc-face-lids{animation:dsc-face-morph 180ms ease-in-out}',
    '.dsc-face-closed{opacity:0}',
    '.dsc-face[data-motion=blink] .dsc-face-closed{animation:dsc-face-closed-blink var(--dsc-face-blink-time,230ms) ease-in-out var(--dsc-face-blinks,2)}',
    '.dsc-face[data-motion=morph] .dsc-face-closed{animation:dsc-face-closed-morph 180ms ease-in-out}',
    '@keyframes dsc-face-blink{0%,70%,100%{transform:scaleY(1);opacity:1}35%{transform:scaleY(.333333);opacity:0}}',
    '@keyframes dsc-face-closed-blink{0%,70%,100%{opacity:0}35%{opacity:1}}',
    '@keyframes dsc-face-morph{0%,100%{transform:scaleY(1);opacity:1}40%,50%{transform:scaleY(.333333);opacity:0}}',
    '@keyframes dsc-face-closed-morph{0%,100%{opacity:0}40%,50%{opacity:1}}',
    '.dsc-face[data-motion=dots-wave] [data-eye-expression=dots] circle{animation:dsc-face-dot-float 500ms ease-in-out both}',
    '.dsc-face[data-motion=dots-wave] [data-eye-expression=dots] circle:nth-child(2){animation-delay:200ms}',
    '.dsc-face[data-motion=dots-wave] [data-eye-expression=dots] circle:nth-child(3){animation-delay:400ms}',
    '@keyframes dsc-face-dot-float{0%,100%{transform:translateY(0)}50%{transform:translateY(-1.5px)}}',
    // 等待中（还没跑过）的脸压暗一点，和正在跑的区分开。
    '.dsc-face[data-state=idle]{opacity:.82}',
    '@media (prefers-reduced-motion:reduce){.dsc-face [data-eye-expression=dots] circle,.dsc-face-body,.dsc-face-lids,.dsc-face-closed,.dsc-face-eyes{animation:none;transition:none}}',
    // ---- 浮层：portal 到 body，JS 实测定位（见 useAnchoredPosition），left / top / width 由它直接写进 style ----
    '.dsc-popover{z-index:1100;box-sizing:border-box;position:fixed;width:fit-content;min-width:min(280px,100vw - 24px);max-width:min(340px,100vw - 24px);max-height:min(60dvh,calc(100dvh - 128px));overflow:hidden auto;padding:6px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px;cursor:default;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2)}',
    // 面板打开时接手焦点（键盘可达），它自己不画焦点环——焦点环留给面板里的条目。
    '.dsc-popover:focus{outline:none}',
    '.dsc-head{display:flex;align-items:center;gap:6px;min-height:32px;padding:2px 4px 6px 2px;font-weight:500;color:var(--dsw-alias-label-primary)}',
    '.dsc-back,.dsc-quota-refresh{flex:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:999px;background:none;color:var(--dsw-alias-label-tertiary);cursor:pointer}',
    '@media(hover:hover){.dsc-back:hover,.dsc-quota-refresh:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}',
    '.dsc-quota-refresh[aria-disabled=true]{cursor:default}',
    // ---- 列表与行 ----
    '.dsc-list{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:1px}',
    // 目录视图的列表区限高到正好放下 7 行：行高 47px（标题 20 + 间距 1 + 副行 16 + 上下 padding 10）× 7 + 行间距 1px × 6 = 335px。
    // 超出在列表内滚动，标题行留在原位（否则整块浮层一起滚，标题会被滚走）。
    // 行必须 flex:none：列表是纵向 flex 容器，限高之后默认的 flex-shrink 会把每一行压扁去适应容器，而不是溢出滚动。
    '.dsc-scroll{max-height:335px;overflow:hidden auto;overscroll-behavior:contain}',
    '.dsc-scroll>*{flex:none}',
    '.dsc-item{box-sizing:border-box;display:flex;align-items:center;gap:8px;width:100%;min-width:0;min-height:32px;margin:0;padding:5px 8px;border:0;border-radius:var(--dsw-radius-md);background:none;color:inherit;font:inherit;text-align:left}',
    '.dsc-item--clickable{position:relative;cursor:pointer}',
    '@media(hover:hover){.dsc-item--clickable:hover{background:var(--dsw-alias-interactive-bg-hover);--dsc-face-ring:var(--dsw-alias-interactive-bg-hover)}}',
    // 整行透明的「打开」按钮垫在底层；正文不拦指针，chevron 与停止按钮浮在上面。
    '.dsc-item-hit{position:absolute;inset:0;z-index:0;margin:0;padding:0;border:0;border-radius:inherit;background:none;cursor:pointer}',
    '.dsc-item--clickable>.dsc-glyph,.dsc-item--clickable>.dsc-main,.dsc-item--clickable>.dsc-chevron-space{position:relative;z-index:1;pointer-events:none}',
    '.dsc-item--clickable>.dsc-chevron,.dsc-item--clickable>.dsc-stop{position:relative;z-index:2}',
    '.dsc-glyph{flex:none;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;color:var(--dsw-alias-label-tertiary)}',
    '.dsc-glyph--success{color:var(--dsw-alias-state-success-primary)}',
    '.dsc-glyph--strong{color:var(--dsw-alias-label-primary)}',
    '.dsc-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}',
    '.dsc-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary)}',
    // 标题行 = 名字 + 右侧的模型标签（子智能体在用的「模型名 · 档位」）：名字过长时省略，标签不被挤掉，行高不变。
    '.dsc-title-line{display:flex;align-items:center;gap:8px;min-width:0}',
    '.dsc-title-line>.dsc-title{flex:0 1 auto}',
    '.dsc-modeltag{flex:none;min-width:0;max-width:50%;margin-left:auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}',
    '.dsc-sub{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;line-height:16px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary)}',
    '.dsc-sub--error{color:var(--dsw-alias-state-error-primary)}',
    '.dsc-item[data-state=done]>.dsc-main .dsc-title{color:var(--dsw-alias-label-tertiary);text-decoration:line-through}',
    '.dsc-item[data-state=failed]>.dsc-main .dsc-title{color:var(--dsw-alias-state-error-primary)}',
    '.dsc-stop{flex:none;display:inline-flex;align-items:center;gap:4px;height:22px;margin-left:4px;padding:0 7px;border:0;border-radius:6px;background:none;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:16px;cursor:pointer}',
    '@media(hover:hover){.dsc-stop:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
    '.dsc-stop:disabled{opacity:.5;cursor:default}',
    '.dsc-stop[data-armed]{color:var(--dsw-alias-state-error-primary)}',
    '.dsc-chevron{flex:none;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;margin:0 0 0 -4px;padding:0;border:0;border-radius:6px;background:none;color:var(--dsw-alias-label-tertiary);cursor:pointer}',
    '@media(hover:hover){.dsc-chevron:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}',
    '.dsc-chevron svg{transition:transform .15s ease}',
    '.dsc-chevron[aria-expanded=true] svg{transform:rotate(90deg)}',
    '.dsc-chevron-space{flex:none;width:20px;height:20px}',
    '.dsc-trailing{flex:none;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;color:var(--dsw-alias-label-tertiary)}',
    '.dsc-count{flex:none;font-size:12px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary)}',
    '.dsc-sep{height:0;margin:5px 4px;border-top:0.5px solid var(--dsw-alias-border-l1)}',
    '.dsc-empty{padding:8px;font-size:12px;text-align:center;color:var(--dsw-alias-label-tertiary)}',
    // ---- 待办列表 ----
    '.dsc-todo-item{min-height:30px;padding:4px 8px}',
    '.dsc-todo-text{min-width:0;flex:1;overflow-wrap:anywhere;line-height:20px;color:var(--dsw-alias-label-primary)}',
    '.dsc-todo-item[data-status=pending] .dsc-todo-text{color:var(--dsw-alias-label-secondary)}',
    '.dsc-todo-item[data-status=completed] .dsc-todo-text{color:var(--dsw-alias-label-tertiary);text-decoration:line-through}',
    // ---- 工作流状态灯 ----
    '.dsc-lamp{flex:none;width:8px;height:8px;border-radius:999px;background:var(--dsw-alias-label-tertiary)}',
    '.dsc-lamp--ongoing{background:var(--dsw-alias-state-business-primary);animation:dsc-pulse 1.6s ease-in-out infinite}',
    '.dsc-lamp--done{background:var(--dsw-alias-state-success-primary)}',
    '.dsc-lamp--error{background:var(--dsw-alias-state-error-primary)}',
    '@keyframes dsc-pulse{0%,100%{opacity:1}50%{opacity:.45}}',
    '@media (prefers-reduced-motion:reduce){.dsc-lamp--ongoing{animation:none}}',
    // ---- 进行中的待办：旋转弧线 ----
    '.dsc-glyph--spin svg{color:var(--dsw-alias-label-primary)}',
    '.dsc-todo-spin{animation:dsc-rotate .9s linear infinite}',
    '.dsc-todo-spin path{transform-origin:8px 8px}',
    '@keyframes dsc-rotate{to{transform:rotate(360deg)}}',
    '@media (prefers-reduced-motion:reduce){.dsc-todo-spin{animation:none;opacity:.7}}',
    // ---- 浮层小结行（任务完成后各类用量）----
    '.dsc-summary{margin:0;padding:3px 8px 5px;font-size:12px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
    '.dsc-summary+.dsc-summary{padding-top:0}',
    // ---- 对话流中的子智能体工具卡 ----
    '.dsc-toolcard{box-sizing:border-box;min-width:0;overflow-wrap:anywhere}',
    '.dsc-toolcard-head{box-sizing:border-box;display:flex;align-items:center;gap:8px;width:100%;min-width:0;min-height:30px;margin:0;padding:4px 8px;border:0;border-radius:var(--dsw-radius-md);background:none;color:inherit;font:inherit;font-size:13px;line-height:20px;text-align:left;cursor:pointer}',
    '@media(hover:hover){.dsc-toolcard-head:hover{background:var(--dsw-alias-interactive-bg-hover);--dsc-face-ring:var(--dsw-alias-interactive-bg-hover)}}',
    '.dsc-toolcard-head:focus-visible{outline:1.5px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
    '.dsc-toolcard-head>.dsc-main{flex:1;min-width:0}',
    '.dsc-toolcard-state{flex:none;display:inline-flex;align-items:center;gap:4px;font-size:12px;line-height:16px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary)}',
    '.dsc-toolcard-state svg{display:block}',
    '.dsc-toolcard-chevron{flex:none;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;color:var(--dsw-alias-label-tertiary)}',
    '.dsc-toolcard-chevron svg{transition:transform .15s ease}',
    '.dsc-toolcard-head[aria-expanded=true] .dsc-toolcard-chevron svg{transform:rotate(90deg)}',
    '.dsc-toolcard-body{margin:2px 0 4px;padding:6px 8px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-interactive-bg-hover)}',
    '.dsc-toolcard-desc{margin:0 0 4px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
    '.dsc-toolcard-pre{margin:0;max-height:180px;overflow:auto;font-family:var(--dsw-font-family,ui-monospace,monospace);font-size:12px;line-height:18px;white-space:pre-wrap;word-break:break-word;color:var(--dsw-alias-label-secondary);--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2)}',
    // ---- 模型选择座位：ZCode 风格双栏（provider 列 + 模型列），底部堆叠推理等级与团队开关 ----
    // 结构教训：foot/teamrow 曾经是 .dsc-modelpop（flex 行）的直接子元素，被两列挤到
    // 零宽——滑杆「消失」就是这个原因。现在两列包进 -cols 行，底部区域纵向堆叠占满整行。
    // 模型菜单跟原生下拉保持同样的小体量：原生根菜单 240px、模型列表最宽 420px。
    // 两栏 + 滑杆 + 团队开关挤在 280px 内，双栏随剩余宽度收缩，长模型名省略而不是把面板撑开。
    '.dsc-popover--wide{box-sizing:border-box;width:min(280px,100vw - 24px);min-width:min(240px,100vw - 24px);max-width:min(280px,100vw - 24px);padding:4px}',
    '.dsc-modelpop{display:flex;flex-direction:column;gap:1px;box-sizing:border-box;padding:3px}',
    '.dsc-modelpop-cols{display:flex;gap:4px;align-items:stretch;min-height:0}',
    '.dsc-modelpop-side{flex:none;width:104px;max-height:min(280px,38dvh);overflow:hidden auto;display:flex;flex-direction:column;gap:1px}',
    // 模型列按最宽行收紧（width:max-content）；行自身放开 100% 宽，
    // 由列的 flex stretch 对齐——短名字后面不再拖一长段空白。
    '.dsc-modelpop-main{flex:1 1 0;width:auto;max-width:100%;min-width:0;max-height:min(280px,38dvh);overflow:hidden auto;display:flex;flex-direction:column;gap:1px}',
    '.dsc-modelpop-main .dsc-mrow{width:100%}',
    '.dsc-modelpop .dsc-mrow{min-height:26px;padding:2px 6px}',
    // 模型列收窄后放不下 badge：当前模型名优先完整显示，元数据仍在触发器 / title 里。
    '.dsc-modelpop-main .dsc-mrow-name .dsc-badge{display:none}',
    '.dsc-modelpop-main .dsc-mrow{gap:2px;padding:2px 4px}',
    '.dsc-modelpop-main .dsc-mrow-check{width:14px}',
    '.dsc-mrow{box-sizing:border-box;display:flex;align-items:center;gap:6px;width:100%;min-height:28px;margin:0;padding:3px 8px;border:0;border-radius:var(--dsw-radius-md);background:none;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;line-height:19px;text-align:left;cursor:pointer}',
    '@media(hover:hover){.dsc-mrow:hover:not([aria-disabled=true]){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
    '.dsc-mrow[aria-checked=true],.dsc-mrow[aria-selected=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
    // 提交期间行用 aria-disabled 而不是原生 disabled：不变灰（整列闪一下就是「震」的来源之一）、焦点不丢；
    // 防重复提交靠点击守卫，进行中的那一行用行内 spinner 作反馈（ZCode 同样只用 aria-disabled / inert）。
    '.dsc-mrow[aria-disabled=true]{cursor:default}',
    '.dsc-mrow-copy{flex:1;min-width:0;display:flex;align-items:center;gap:6px;overflow:hidden}',
    '.dsc-mrow-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.dsc-mrow-check{flex:none;display:inline-flex;width:16px;height:16px;align-items:center;justify-content:center;color:var(--dsw-alias-state-success-primary)}',
    '.dsc-mrow-check svg{width:14px;height:14px}',
    '.dsc-badge{flex:none;display:inline-flex;align-items:center;padding:0 6px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:400;line-height:18px}',
    '.dsc-badge[data-tone=success]{color:var(--dsw-alias-state-success-primary)}',
    '.dsc-badge[data-tone=info],.dsc-badge[data-tone=brand]{color:var(--dsw-alias-brand-primary)}',
    '.dsc-badge[data-tone=warning]{color:var(--dsw-alias-state-warn-primary)}',
    // 底部区：标题行（推理等级 | 当前值）+ 滑杆，整行占满（ZCode ComposerEffortHeading 布局）。
    '.dsc-modelpop-foot{flex:none;display:flex;flex-direction:column;gap:4px;margin-top:4px;padding:6px 4px 2px;border-top:0.5px solid var(--dsw-alias-border-l1)}',
    '.dsc-modelpop-efforthead{display:flex;align-items:center;gap:8px;min-width:0}',
    '.dsc-modelpop-footlabel{flex:none;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:16px}',
    '.dsc-modelpop-effortvalue{flex:none;margin-left:auto;max-width:60%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary);font-size:12px;line-height:16px;font-weight:500}',
    '.dsc-effort-pill{box-sizing:border-box;display:inline-flex;align-items:center;min-height:24px;padding:2px 12px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:999px;background:none;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;cursor:pointer}',
    '.dsc-effort-pill[aria-checked=true]{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-on-accent,#fff);font-weight:500}',
    '@media(hover:hover){.dsc-effort-pill:hover:not([aria-checked=true]):not([disabled]){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
    '.dsc-effort-pill[disabled]{opacity:.55;cursor:default}',
    '.dsc-modelpop-note{padding:6px 8px;color:var(--dsw-alias-label-tertiary);font-size:12px}',
    '.dsc-modelpop-error{flex:none;margin-top:4px;padding:5px 8px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:18px}',
    // 触发器里的档位名紧跟模型名，不占固定宽度（用户反馈：定宽槽在「GLM-5.4」和「Max」之间空出一大截）。
    // 代价是换档位时触发器宽度会变：宿主把它钉在发送按钮左边（贴右），宽度一变左沿就动。
    // 用一次 FLIP 过渡（见 ModelSeat）让宽度平滑变化，贴在左边的额度圆环跟着滑动而不是跳。
    '.dsc-modelseat-effort{flex:none;color:var(--dsw-alias-label-tertiary);font-size:12px;white-space:nowrap}',
    // 座位根节点是横排：[额度圆环] [触发器]（浮层 portal 到 body，不占位）。根节点可收缩，长模型名在触发器里省略。
    '.dsc-modelseat{display:flex;align-items:center;gap:2px;min-width:0;max-width:100%}',
    // 裸文本模型触发器：无边框无底色无图标，只有「模型名 档位 ⌄」，悬停微底色。
    // overflow:hidden：换档位的宽度过渡动画期间，内容不越出正在变宽的盒子。
    '.dsc-modeltrigger{box-sizing:border-box;display:flex;flex:0 1 auto;align-items:center;gap:6px;min-width:0;max-width:100%;min-height:28px;margin:0;padding:3px 8px;border:0;border-radius:var(--dsw-radius-md);background:none;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:19px;text-align:left;white-space:nowrap;overflow:hidden;cursor:pointer}',
    '.dsc-modeltrigger[disabled]{opacity:.55;cursor:default}',
    '@media(hover:hover){.dsc-modeltrigger:hover:not([disabled]){background:var(--dsw-alias-interactive-bg-hover)}}',
    '.dsc-modeltrigger:focus-visible{outline:1.5px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
    '.dsc-modeltrigger .dsc-mrow-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    // 触发器尾部的字形槽：定宽 16px，chevron ↔ 提交中的 spinner 互换不改变触发器宽度（不依赖宿主对 svg 的全局样式）。
    '.dsc-trigger-glyph{flex:none;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px}',
    // ---- GLM Coding Plan 额度圆环（模型触发器左侧）：固定的 ghost 按钮，盒子的宽高不随数字 / 状态变 ----
    // 环是同心的两环（viewBox 24，缩到 20px）：外环 5 小时、内环每周，线宽相同；弧都是圆头、从 12 点方向顺时针（rotate −90°），
    // 弧长 = 各自的已用比例。取色见下面 --dsc-quota-color 那一组规则（环和面板的进度条共用）：外环 <60 绿、60–85 黄、≥85 红，
    // 内环 <60 固定蓝、之后同样转黄 / 红。色彩阈值为本插件自定，取 DSH 的 state token。
    // 轨道是同色淡底；弧上加一道柔光、一段起笔渐隐的白、外缘一道细高光线（照 A2 方案）。
    // 数字槽是 inline-grid：占位文本「100%」与实际数字叠在同一格 → 槽宽恒等于最宽的「100%」。
    // 个位数 / 两位数 / 三位数 / 加载中（无数字）/ 出错（感叹号）之间，盒子宽度一个像素都不动。
    // 宿主 composer 底行是尺寸容器（InputBar.module.css 的 .row{container-type:inline-size}）：行宽 ≤ 420px 时只留环。
    '.dsc-quota{flex:none;display:inline-flex;align-items:center;gap:4px;height:28px;box-sizing:border-box;margin:0;padding:0 5px 0 4px;border:0;border-radius:var(--dsw-radius-md);background:none;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:16px;font-variant-numeric:tabular-nums;white-space:nowrap;cursor:pointer}',
    '@media(hover:hover){.dsc-quota:hover{background:var(--dsw-alias-interactive-bg-hover)}}',
    '.dsc-quota[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover)}',
    '.dsc-quota[data-tone=ok]{color:var(--dsw-alias-state-success-primary)}',
    '.dsc-quota[data-tone=warn]{color:var(--dsw-alias-state-warn-primary)}',
    '.dsc-quota[data-tone=error]{color:var(--dsw-alias-state-error-primary)}',
    '.dsc-quota-ring{display:block;flex:none;width:20px;height:20px}',
    // 取色只有这一组规则：--dsc-quota-color 是这个元素当前该用的颜色，环的 <g>（color）和面板的进度条（background）都从它取。
    // 常态是绿；每周（data-dsc-weekly：内环 + 面板「每周」那一行的进度条）常态是 DSH 的蓝；转黄 / 转红由 data-tone 覆盖。
    // 没有数据时元素上没有 data-tone，落到常态色——加载中 / 出错就是两环各自颜色的淡轨道。
    '.dsc-quota-ring-outer,.dsc-quota-fill{--dsc-quota-color:var(--dsw-alias-state-success-primary)}',
    '[data-dsc-weekly]{--dsc-quota-color:var(--dsw-alias-state-business-primary)}',
    '.dsc-quota-ring-outer[data-tone=warn],.dsc-quota-fill[data-tone=warn],[data-dsc-weekly][data-tone=warn]{--dsc-quota-color:var(--dsw-alias-state-warn-primary)}',
    '.dsc-quota-ring-outer[data-tone=error],.dsc-quota-fill[data-tone=error],[data-dsc-weekly][data-tone=error]{--dsc-quota-color:var(--dsw-alias-state-error-primary)}',
    '.dsc-quota-ring-outer,.dsc-quota-ring-inner{color:var(--dsc-quota-color)}',
    // 没有快照（首次加载 / 出错）时两环一起变暗；数字 / 感叹号不跟着暗。
    '.dsc-quota[data-dim=true] .dsc-quota-ring{opacity:.45}',
    '.dsc-quota-arc{fill:none;transition:stroke-dashoffset 300ms ease}',
    '.dsc-quota-track,.dsc-quota-glow,.dsc-quota-body{fill:none;stroke:currentColor}',
    // 质感里的两处「白」取 DSH 的 on-color token（明暗两套都是白）；宿主没有这个 token 时退到 #fff。
    '.dsc-quota-veil stop{stop-color:var(--dsw-alias-label-on-color,#fff)}',
    '.dsc-quota-shine{stroke:var(--dsw-alias-label-on-color,#fff)}',
    '.dsc-quota-num{display:inline-grid;justify-items:start;min-width:0;color:var(--dsw-alias-label-secondary)}',
    '.dsc-quota-num>span{grid-area:1/1}',
    '.dsc-quota-num-ghost{visibility:hidden}',
    // 数字平时中性色，到了黄 / 红档才跟着环变色。
    '.dsc-quota[data-tone=warn] .dsc-quota-num,.dsc-quota[data-tone=error] .dsc-quota-num{color:inherit}',
    '.dsc-quota[data-state=error] .dsc-quota-num{color:var(--dsw-alias-state-error-primary)}',
    '@container (max-width:420px){.dsc-quota-num{display:none}}',
    // ---- 额度面板：标题行（标题 · 套餐档位 · 刷新）/ 状态行 / 每个存在的窗口一行 / 底部「打开官方用量页」 ----
    '.dsc-quota-pop{box-sizing:border-box;display:flex;flex-direction:column;width:264px;padding:2px}',
    '.dsc-quota-head{display:flex;align-items:center;gap:6px;min-height:28px}',
    '.dsc-quota-head .dsc-title{flex:1;min-width:0}',
    '.dsc-quota-refresh[data-busy=true] svg{animation:dsc-rotate .9s linear infinite}',
    '.dsc-quota-status{font-size:12px;line-height:16px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary)}',
    '.dsc-quota-status[data-stale=true]{color:var(--dsw-alias-state-warn-primary)}',
    '.dsc-quota-error{font-size:12px;line-height:18px;overflow-wrap:anywhere;color:var(--dsw-alias-state-error-primary)}',
    '.dsc-quota-row{display:flex;flex-direction:column;gap:3px;margin-top:8px}',
    '.dsc-quota-rowhead{display:flex;align-items:baseline;gap:8px;min-width:0}',
    '.dsc-quota-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary)}',
    '.dsc-quota-value{flex:none;font-size:18px;line-height:22px;font-weight:500;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}',
    '.dsc-quota-value[data-tone=warn]{color:var(--dsw-alias-state-warn-primary)}',
    '.dsc-quota-value[data-tone=error]{color:var(--dsw-alias-state-error-primary)}',
    '.dsc-quota-bar{height:4px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover);overflow:hidden}',
    // 进度条的颜色取自 --dsc-quota-color：取色规则在上面那一组，和环共用（每周那一条低于 60% 是蓝）。
    '.dsc-quota-fill{height:100%;border-radius:inherit;background:var(--dsc-quota-color);transition:width 300ms ease}',
    '.dsc-quota-reset{font-size:12px;line-height:16px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary)}',
    '.dsc-quota-foot{margin-top:8px;padding-top:6px;border-top:0.5px solid var(--dsw-alias-border-l1)}',
    '.dsc-quota-link{box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;min-height:26px;margin:0;padding:3px 6px;border:0;border-radius:var(--dsw-radius-md);background:none;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:16px;text-align:left;text-decoration:none;white-space:nowrap;cursor:pointer}',
    '@media(hover:hover){.dsc-quota-link:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
    '.dsc-quota-link svg{flex:none;display:block}',
    '@media (prefers-reduced-motion:reduce){.dsc-quota-arc,.dsc-quota-fill{transition:none}.dsc-quota-refresh[data-busy=true] svg{animation:none}}',
    // ---- 切换模型 Toast（ZCode model-switch-toast：顶部居中，文案「已从 X 切换至 Y」）----
    '.dsc-switchtoast{position:fixed;top:14px;left:50%;translate:-50% 0;z-index:1400;box-sizing:border-box;max-width:min(90vw,560px);padding:8px 18px;border-radius:999px;background:var(--dsw-specific-menu,#1f2937);color:var(--dsw-alias-label-primary,#f3f4f6);font-size:13px;line-height:20px;box-shadow:0 6px 24px rgba(0,0,0,.25);border:0.5px solid var(--dsw-alias-border-l1,rgba(127,127,127,.3));animation:dsc-toast-in 220ms cubic-bezier(.4,0,.2,1)}',
    '@keyframes dsc-toast-in{from{opacity:0;margin-top:-10px}to{opacity:1;margin-top:0}}',
    '@media (prefers-reduced-motion:reduce){.dsc-switchtoast{animation:none}}',
    // ---- 切换模型 Toast（顶部居中）结束 ----
    '.dsc-mrow:focus-visible,.dsc-effort-pill:focus-visible{outline:1.5px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
    // ---- 回合触发标记：keyed 接管 turn-trigger，事件带发送者头像脸与身份 ----
    '.dsc-trigger{display:flex;align-items:flex-start;gap:6px;margin:2px 0;padding:1px 8px 1px 0}',
    '.dsc-trigger-face{flex:none;display:inline-flex;margin-top:2px}',
    '.dsc-trigger-head{flex:1;min-width:0;display:flex;align-items:center;gap:6px;min-height:24px;padding:2px 8px;border:0;border-radius:var(--dsw-radius-md);background:none;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;text-align:left;cursor:pointer}',
    '@media(hover:hover){.dsc-trigger-head:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
    '.dsc-trigger-head:focus-visible{outline:1.5px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
    '.dsc-trigger-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.dsc-trigger-sender{flex:none;color:var(--dsw-alias-label-tertiary);font-size:11px}',
    '.dsc-trigger-time{flex:none;margin-left:auto;color:var(--dsw-alias-label-tertiary);font-size:11px;font-variant-numeric:tabular-nums}',
    '.dsc-trigger-chevron{flex:none;display:inline-flex;color:var(--dsw-alias-label-tertiary)}',
    '.dsc-trigger-chevron svg{transition:transform .15s ease}',
    '.dsc-trigger-chevron[data-open] svg{transform:rotate(90deg)}',
    '.dsc-trigger-body{margin:0 0 2px 26px;padding:6px 8px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;white-space:pre-wrap;word-break:break-word;max-height:180px;overflow:auto;font-family:var(--dsw-font-family,inherit)}',
    // ---- 权限模式触发器配色（ZCode chat-input-toolbar/display.tsx）----
    // ZCode 规则：高权限档（full-access / yolo / bypassPermissions）的文字与图标**持续**保持
    // warning 色，hover 与展开都不回退；guarded 档用 icon-blue；其余档默认色。
    // 色值照抄 ZCode 主题 token（theme-zai-light / theme-zai-dark），DSH 深色靠 body[data-ds-dark-theme] 切换：
    //   danger-full-access 完全权限 → --color-warning（ZCode 原配）
    //   workspace-write    工作区内修改 → --color-icon-blue（对应 ZCode 的 guarded 档）
    //   read-only          仅可查看 → --color-success（ZCode 没有对应的彩色档，自定：最安全 = 绿）
    //   auto               自动审查 → --color-terminal-bright-magenta（ZCode 无此档，自定：实验性的 AI 审查 = 紫）
    // 宿主自定义的其他预设不着色（ZCode 对未知档同样回默认色）。
    // 用后代选择器而不是 `>`：宿主的 Menu 组件若在锚点外再包一层，着色照样命中；
    // 下拉菜单与风险确认框都 portal 到 body，不是后代，不会被带色。
    '.dsc-perm{display:contents}',
    '.dsc-perm[data-dsc-perm=full] button:not(:disabled){color:#e07b00}',
    '.dsc-perm[data-dsc-perm=write] button:not(:disabled){color:#0066dd}',
    '.dsc-perm[data-dsc-perm=read] button:not(:disabled){color:#1e8a3e}',
    '.dsc-perm[data-dsc-perm=auto] button:not(:disabled){color:#9e77ed}',
    'body[data-ds-dark-theme] .dsc-perm[data-dsc-perm=full] button:not(:disabled){color:#ff8a30}',
    'body[data-ds-dark-theme] .dsc-perm[data-dsc-perm=write] button:not(:disabled){color:#80beff}',
    'body[data-ds-dark-theme] .dsc-perm[data-dsc-perm=read] button:not(:disabled){color:#46bf72}',
    'body[data-ds-dark-theme] .dsc-perm[data-dsc-perm=auto] button:not(:disabled){color:#a888f2}',
    // ---- 思考强度滑杆（ZCode composer-thought-slider 移植，紧凑档）----
    // 几何：28px 容器内 14px 高轨道（top 7px）、白色 22px 滑块（top 3px）、
    // 填充宽 calc(11px + (100%-22px)*进度) 保证首尾档对齐档位圆点。
    '.dsc-slider{position:relative;height:28px;border-radius:999px}',
    '.dsc-slider[data-disabled=true]{opacity:.5}',
    '.dsc-slider[data-disabled=true] .dsc-slider-range{cursor:default}',
    '.dsc-slider-visual{position:absolute;inset:0;border-radius:inherit;pointer-events:none}',
    '.dsc-slider-track{position:absolute;left:0;right:0;top:7px;height:14px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18));box-shadow:inset 0 0 0 0.5px var(--dsw-alias-border-l1,rgba(127,127,127,.25));overflow:hidden}',
    '.dsc-slider-fill{position:absolute;left:0;top:0;bottom:0;border-radius:inherit;background:#22c55e;transition:width 120ms ease-out}',
    // GLM FlashX / Highspeed（ZCode data-highspeed）：填充条在所有档位都是 blue-500，不会在渐变退场后回到绿色。
    '.dsc-slider-fill[data-highspeed=true]{background:#3b82f6}',
    // 纯色→渐变不能直接插值：常驻渐变层只在最高档淡入（沿 oklch 较短色相路径经青色）。
    // 颜色照抄 ZCode：blue-500 → success（不用 DSH 主题变量——它的 brand 是深色，会发黑）。
    '.dsc-slider-fill::before{content:"";position:absolute;inset:0;border-radius:inherit;opacity:0;transition:opacity 200ms ease-out;background:linear-gradient(270deg in oklch shorter hue,#3b82f6 0%,#22c55e 100%)}',
    // 高速档专用：blue-500 → purple-500（oklab 直接插值，避免绿色起点发青）。起点同样是字面值 blue-500，
    // 不能用 --dsw-alias-brand-primary 代替：DSH 的 brand 是深色，渐变会发黑。
    '.dsc-slider-fill[data-highspeed=true]::before{background:linear-gradient(90deg in oklab,#3b82f6 0%,#a855f7 100%)}',
    '.dsc-slider-fill[data-max=true]::before{opacity:1}',
    // 最高档流光粒子：.dsc-slider-bubbles 位于 14px 高的轨道填充层内（y=0..14，中线 y=7），
    // 每条粒子容器高度为 0、top 为粒子视觉中心 y，内部 .dsc-slider-dot 用 translateY(-50%) 居中对齐，
    // 保证上下对称且不裁边；外层 mask 在左右两端做柔和淡入淡出，三层粒子（微尘 / 柔光点 / 流光尾迹）+ 扫光叠出纵深。
    '.dsc-slider-bubbles{position:absolute;inset:0;border-radius:inherit;overflow:hidden;pointer-events:none;-webkit-mask-image:linear-gradient(90deg,transparent 0%,#000 10%,#000 84%,transparent 100%);mask-image:linear-gradient(90deg,transparent 0%,#000 10%,#000 84%,transparent 100%)}',
    '.dsc-slider-bubbles::after{content:"";position:absolute;inset:0;background:linear-gradient(105deg,transparent 26%,rgba(255,255,255,.18) 48%,rgba(255,255,255,.28) 52%,transparent 74%);transform:translateX(110%);animation:dsc-slider-sheen 2.8s cubic-bezier(.4,0,.2,1) infinite}',
    '.dsc-slider-fill[data-highspeed=true] .dsc-slider-bubbles::after{animation-duration:1.45s;background:linear-gradient(105deg,transparent 22%,rgba(224,231,255,.22) 48%,rgba(255,255,255,.36) 52%,transparent 78%)}',
    '.dsc-slider-bubble{position:absolute;left:0;right:0;height:0;opacity:0;will-change:transform,opacity;animation:dsc-bubble-flow linear infinite}',
    '.dsc-slider-dot{position:absolute;left:0;top:0;display:block;border-radius:999px;transform:translateY(-50%);background:#fff}',
    '.dsc-slider-dot[data-kind=dust]{background:rgba(255,255,255,.88)}',
    '.dsc-slider-dot[data-kind=mote]{background:radial-gradient(circle,#fff 0%,rgba(255,255,255,.82) 56%,rgba(255,255,255,0) 100%);box-shadow:0 0 4px rgba(255,255,255,.62)}',
    '.dsc-slider-dot[data-kind=streak]{background:linear-gradient(90deg,rgba(255,255,255,.96) 0%,rgba(255,255,255,.5) 42%,rgba(255,255,255,0) 100%);box-shadow:-1px 0 4px rgba(255,255,255,.45)}',
    '.dsc-slider-fill[data-highspeed=true] .dsc-slider-dot[data-kind=streak]{background:linear-gradient(90deg,#fff 0%,rgba(224,231,255,.55) 46%,rgba(224,231,255,0) 100%);box-shadow:-1px 0 5px rgba(199,210,254,.65)}',
    '@keyframes dsc-bubble-flow{0%{transform:translate3d(104%,0,0);opacity:0}12%{opacity:var(--dsc-op,.55)}50%{transform:translate3d(48%,var(--dsc-sway,0px),0);opacity:var(--dsc-op,.55)}88%{opacity:var(--dsc-op,.55)}100%{transform:translate3d(-8%,0,0);opacity:0}}',
    '@keyframes dsc-slider-sheen{0%{transform:translateX(110%);opacity:0}25%,75%{opacity:1}100%{transform:translateX(-110%);opacity:0}}',
    '.dsc-slider-stops{position:absolute;left:11px;right:11px;top:0;bottom:0;display:flex;align-items:center;justify-content:space-between;pointer-events:none}',
    '.dsc-slider-stop{flex:none;width:3px;height:3px;border-radius:50%;background:var(--dsw-alias-label-tertiary,rgba(127,127,127,.7));transition:background 120ms ease-out,opacity 120ms ease-out}',
    '.dsc-slider-stop[data-filled=true]{background:#fff;opacity:.4}',
    '.dsc-slider-thumb{position:absolute;top:3px;width:22px;height:22px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.25);transition:left 120ms ease-out}',
    '.dsc-slider-range{position:absolute;inset:0;margin:0;width:100%;height:100%;appearance:none;-webkit-appearance:none;background:transparent;outline:none;cursor:pointer}',
    '.dsc-slider-range::-webkit-slider-runnable-track{height:28px;background:transparent}',
    '.dsc-slider-range::-webkit-slider-thumb{appearance:none;-webkit-appearance:none;width:22px;height:22px;margin-top:3px;border:0;border-radius:50%;background:transparent}',
    // 键盘焦点环：真正可聚焦的是里面的 range 输入（它自己 outline:none），环画在容器上。
    '.dsc-slider:has(.dsc-slider-range:focus-visible){outline:1.5px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
    '@media (prefers-reduced-motion:reduce){.dsc-slider-bubbles{display:none}.dsc-slider-fill,.dsc-slider-fill::before,.dsc-slider-thumb,.dsc-slider-stop{transition:none}}',
    '@media (prefers-reduced-motion:reduce){.dsc-capsule,.dsc-switch,.dsc-switch-knob,.dsc-chevron svg,.dsc-toolcard-chevron svg,.dsc-trigger-chevron svg,.dsc-tps-trigger,.dsc-tps-soft,.dsc-tps-chip,.dsc-tps-cost{transition:none}}',
    // ---- 团队协作开关行（面板底部，推理等级之下）----
    '.dsc-teamrow{flex:none;display:flex;align-items:center;gap:8px;min-width:0;margin-top:4px;padding:6px 4px 2px;border-top:0.5px solid var(--dsw-alias-border-l1)}',
    '.dsc-teamrow-label{flex:1;min-width:0;font-size:12px;color:var(--dsw-alias-label-secondary)}',
    '.dsc-switch{flex:none;position:relative;display:inline-flex;align-items:center;width:36px;height:20px;padding:0;border:0;border-radius:999px;background:var(--dsw-alias-border-l2,rgba(127,127,127,.35));cursor:pointer;transition:background .15s ease}',
    '.dsc-switch[aria-checked=true]{background:var(--dsw-alias-brand-primary)}',
    // 提交模型期间不再变灰（只有自身的切换在途时才减淡）；不可点用 aria-disabled 表达，焦点不丢。
    '.dsc-switch[aria-disabled=true]{cursor:default}',
    '.dsc-switch[data-pending=true]{opacity:.5}',
    '.dsc-switch-knob{position:absolute;left:2px;top:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.25);transition:transform .15s ease}',
    '.dsc-switch[aria-checked=true] .dsc-switch-knob{transform:translateX(16px)}',
    '.dsc-switch:focus-visible{outline:1.5px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
    // ---- 命令目录徽标（>_ 终端符）----
    '.dsc-cmd-glyph{flex:none;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border-radius:4px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);font:600 9px/16px ui-monospace,SFMono-Regular,Consolas,monospace;text-align:center}',
    // ---- 焦点 ----
    '.dsc-capsule:focus-visible,.dsc-item-hit:focus-visible,.dsc-item--clickable:focus-visible,.dsc-back:focus-visible,.dsc-stop:focus-visible,.dsc-chevron:focus-visible{outline:1.5px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
    '.dsc-quota:focus-visible,.dsc-quota-refresh:focus-visible,.dsc-quota-link:focus-visible{outline:1.5px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
    // ---- 输入框下方 TPS / 花费 / 缓存 / 上下文 HUD（conversation.composer.dock）----
    '.dsc-tps-root{--dsc-tps-red:#c92a3a;--dsc-tps-amber:#936000;--dsc-tps-green:#087f5b;--dsc-tps-blue:#1668dc;--dsc-tps-violet:#7a4bd6;--dsc-tps-gold:#8a5a00;display:inline-flex;align-items:center;gap:6px;min-width:0;color:var(--dsw-alias-label-tertiary,#8a8a8a);font-family:inherit;font-size:12px;line-height:20px;font-variant-numeric:tabular-nums;letter-spacing:0;white-space:nowrap;vertical-align:middle}',
    '.dsc-tps-root:empty{display:none}',
    'body[data-ds-dark-theme] .dsc-tps-root{--dsc-tps-red:#ff8b93;--dsc-tps-amber:#ffd166;--dsc-tps-green:#5ee6a8;--dsc-tps-blue:#80c0ff;--dsc-tps-violet:#c9a7ff;--dsc-tps-gold:#ffd58b}',
    '.dsc-tps-trigger{display:inline-flex;align-items:center;gap:6px;min-width:0;margin:-2px -3px;padding:2px 3px;border:0;border-radius:999px;background:none;color:inherit;font:inherit;line-height:inherit;letter-spacing:inherit;white-space:nowrap;cursor:pointer;transition:background-color 160ms ease,box-shadow 160ms ease}',
    '.dsc-tps-trigger:focus-visible{outline:1.5px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
    '.dsc-tps-icon{display:block;width:14px;height:14px;flex:none;opacity:.78}',
    '.dsc-tps-soft{display:inline-flex;align-items:center;gap:4px;box-sizing:border-box;height:20px;padding:0 8px 0 6px;border-radius:999px;background-color:color-mix(in srgb,var(--dsw-alias-label-primary,#111) 4%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-label-primary,#111) 10%,transparent);color:var(--dsw-alias-label-secondary,#555);font-weight:500;white-space:nowrap;transition:background-color 180ms ease,box-shadow 180ms ease,color 180ms ease}',
    '.dsc-tps-soft .dsc-tps-icon{width:13px;height:13px;opacity:.58}',
    '@media (hover:hover){.dsc-tps-trigger:hover{background-color:color-mix(in srgb,var(--dsw-alias-label-primary,#111) 5%,transparent)}.dsc-tps-trigger:hover .dsc-tps-soft{background-color:color-mix(in srgb,var(--dsw-alias-label-primary,#111) 8%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-label-primary,#111) 18%,transparent);color:var(--dsw-alias-label-primary,#111)}.dsc-tps-trigger:hover .dsc-tps-chip:not([data-tier="ultra"]){background-color:color-mix(in srgb,var(--dsc-tps-c) 15%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsc-tps-c) 34%,transparent)}.dsc-tps-trigger:hover .dsc-tps-speed[data-tier="ultra"]{box-shadow:0 0 0 1.5px rgba(165,180,252,.85),0 3px 12px -3px rgba(59,130,246,.78),inset 0 1px 0 rgba(255,255,255,.35)}.dsc-tps-trigger:hover .dsc-tps-cost{background-color:color-mix(in srgb,var(--dsc-tps-gold) 15%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsc-tps-gold) 32%,transparent)}}',
    '.dsc-tps-trigger[aria-expanded="true"]{background-color:color-mix(in srgb,var(--dsw-alias-label-primary,#111) 7%,transparent);box-shadow:inset 0 0 0 0.5px color-mix(in srgb,var(--dsw-alias-label-primary,#111) 14%,transparent)}',
    '.dsc-tps-trigger[aria-expanded="true"] .dsc-tps-soft{background-color:color-mix(in srgb,var(--dsw-alias-label-primary,#111) 10%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-label-primary,#111) 22%,transparent);color:var(--dsw-alias-label-primary,#111)}',
    '.dsc-tps-trigger[aria-expanded="true"] .dsc-tps-chip:not([data-tier="ultra"]){background-color:color-mix(in srgb,var(--dsc-tps-c) 18%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsc-tps-c) 38%,transparent)}',
    '.dsc-tps-trigger[aria-expanded="true"] .dsc-tps-speed[data-tier="ultra"]{box-shadow:0 0 0 2px rgba(165,180,252,.95),0 0 0 4px color-mix(in srgb,var(--dsw-alias-brand-primary,#3964fe) 28%,transparent),inset 0 1px 0 rgba(255,255,255,.35)}',
    '.dsc-tps-trigger[aria-expanded="true"] .dsc-tps-cost{background-color:color-mix(in srgb,var(--dsc-tps-gold) 18%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsc-tps-gold) 36%,transparent)}',
    // 原生 ContextMeter 与我们的条目在同一 dock 内相邻；只命中带双圆环的原生 ContextMeter 按钮，避免干扰其他 dialog 触发器。
    '[data-composer-dock] button[aria-haspopup="dialog"]:not(.dsc-tps-trigger):has(svg circle + circle){box-sizing:border-box;gap:5px;height:20px;padding:0 8px 0 6px;border:0;border-radius:999px;background-color:color-mix(in srgb,var(--dsc-tps-ctx,var(--dsw-alias-brand-primary,#3964fe)) 8%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsc-tps-ctx,var(--dsw-alias-brand-primary,#3964fe)) 24%,transparent);color:var(--dsc-tps-ctx,var(--dsw-alias-brand-primary,#3964fe));font-family:inherit;font-size:12px;font-weight:500;line-height:20px;transition:background-color 180ms ease,box-shadow 180ms ease,color 180ms ease}',
    '[data-composer-dock] button[aria-haspopup="dialog"]:not(.dsc-tps-trigger):has(svg circle + circle):hover{background-color:color-mix(in srgb,var(--dsc-tps-ctx,var(--dsw-alias-brand-primary,#3964fe)) 15%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsc-tps-ctx,var(--dsw-alias-brand-primary,#3964fe)) 32%,transparent);color:var(--dsc-tps-ctx,var(--dsw-alias-brand-primary,#3964fe))}',
    '[data-composer-dock] button[aria-haspopup="dialog"]:not(.dsc-tps-trigger):has(svg circle + circle)[aria-expanded="true"]{background-color:color-mix(in srgb,var(--dsc-tps-ctx,var(--dsw-alias-brand-primary,#3964fe)) 18%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsc-tps-ctx,var(--dsw-alias-brand-primary,#3964fe)) 36%,transparent);color:var(--dsc-tps-ctx,var(--dsw-alias-brand-primary,#3964fe))}',
    '[data-composer-dock] button[aria-haspopup="dialog"]:not(.dsc-tps-trigger):has(svg circle + circle) svg circle:first-of-type{stroke:color-mix(in srgb,var(--dsc-tps-ctx,var(--dsw-alias-brand-primary,#3964fe)) 22%,transparent)}',
    '[data-composer-dock] button[aria-haspopup="dialog"]:not(.dsc-tps-trigger):has(svg circle + circle) svg circle:last-of-type{stroke:var(--dsc-tps-ctx,var(--dsw-alias-brand-primary,#3964fe))}',
    '[data-composer-dock]:has([data-dsc-hud="activity"][data-context-tier="green"]) button[aria-haspopup="dialog"]:not(.dsc-tps-trigger):has(svg circle + circle){--dsc-tps-ctx:#087f5b}',
    '[data-composer-dock]:has([data-dsc-hud="activity"][data-context-tier="amber"]) button[aria-haspopup="dialog"]:not(.dsc-tps-trigger):has(svg circle + circle){--dsc-tps-ctx:#936000}',
    '[data-composer-dock]:has([data-dsc-hud="activity"][data-context-tier="red"]) button[aria-haspopup="dialog"]:not(.dsc-tps-trigger):has(svg circle + circle){--dsc-tps-ctx:#c92a3a;animation:dsc-tps-context-alert 2.6s ease-in-out infinite}',
    'body[data-ds-dark-theme] [data-composer-dock]:has([data-dsc-hud="activity"][data-context-tier="green"]) button[aria-haspopup="dialog"]:not(.dsc-tps-trigger):has(svg circle + circle){--dsc-tps-ctx:#5ee6a8}',
    'body[data-ds-dark-theme] [data-composer-dock]:has([data-dsc-hud="activity"][data-context-tier="amber"]) button[aria-haspopup="dialog"]:not(.dsc-tps-trigger):has(svg circle + circle){--dsc-tps-ctx:#ffd166}',
    'body[data-ds-dark-theme] [data-composer-dock]:has([data-dsc-hud="activity"][data-context-tier="red"]) button[aria-haspopup="dialog"]:not(.dsc-tps-trigger):has(svg circle + circle){--dsc-tps-ctx:#ff8b93}',
    '@keyframes dsc-tps-context-alert{0%,100%{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsc-tps-ctx) 28%,transparent)}50%{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsc-tps-ctx) 46%,transparent),0 0 0 3px color-mix(in srgb,var(--dsc-tps-ctx) 16%,transparent)}}',
    // ---- HUD 详情浮层（会话统计 / Token 用量）----
    '.dsc-tps-pop{--dsc-tps-red:#c92a3a;--dsc-tps-amber:#936000;--dsc-tps-green:#087f5b;--dsc-tps-blue:#1668dc;--dsc-tps-violet:#7a4bd6;--dsc-tps-gold:#8a5a00;box-sizing:border-box;display:flex;flex-direction:column;gap:6px;min-width:256px;padding:4px 6px 5px;font-variant-numeric:tabular-nums}',
    'body[data-ds-dark-theme] .dsc-tps-pop{--dsc-tps-red:#ff8b93;--dsc-tps-amber:#ffd166;--dsc-tps-green:#5ee6a8;--dsc-tps-blue:#80c0ff;--dsc-tps-violet:#c9a7ff;--dsc-tps-gold:#ffd58b}',
    '.dsc-tps-pop-head{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:22px}',
    '.dsc-tps-pop-title{display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary);white-space:nowrap}',
    '.dsc-tps-pop-val{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
    '.dsc-tps-pop-rule{height:0;border-top:0.5px solid var(--dsw-alias-border-l1)}',
    '.dsc-tps-dl{display:grid;grid-template-columns:auto minmax(0,1fr);align-items:baseline;gap:5px 14px;margin:0;font-size:12px;line-height:18px}',
    '.dsc-tps-dt{margin:0;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
    '.dsc-tps-dd{margin:0;min-width:0;text-align:right;color:var(--dsw-alias-label-primary);font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.dsc-tps-dd[data-tier]{color:var(--dsc-tps-c)}',
    '.dsc-tps-pop-note{margin:2px 0 0;padding-top:5px;border-top:0.5px solid var(--dsw-alias-border-l1);font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}',
    '.dsc-tps-chip{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;height:20px;padding:0 8px;border:0;border-radius:999px;background-color:color-mix(in srgb,var(--dsc-tps-c) 9%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsc-tps-c) 25%,transparent);color:var(--dsc-tps-c);font:inherit;line-height:20px;white-space:nowrap;transition:background-color 180ms ease,box-shadow 180ms ease,color 180ms ease}',
    '@media (hover:hover){.dsc-tps-chip:hover{background-color:color-mix(in srgb,var(--dsc-tps-c) 15%,transparent)}}',
    '.dsc-tps-speed{position:relative;gap:4px;padding:0 8px 0 7px;isolation:isolate}',
    '.dsc-tps-speed::before{content:"";width:5px;height:5px;flex:none;border-radius:50%;background:var(--dsc-tps-c);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsc-tps-c) 18%,transparent)}',
    '.dsc-tps-speed-num{font-size:12px;font-weight:650;letter-spacing:.01em}',
    '.dsc-tps-speed-unit{margin-left:-1px;font-size:10px;font-weight:600;letter-spacing:.03em;opacity:.76}',
    '.dsc-tps-cache{gap:4px;padding:0 8px 0 7px}',
    '.dsc-tps-cache::before{content:"";width:5px;height:5px;flex:none;border-radius:50%;background:var(--dsc-tps-c);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsc-tps-c) 18%,transparent)}',
    '.dsc-tps-cache-val{font-weight:650;letter-spacing:.01em}',
    '.dsc-tps-cost{display:inline-flex;align-items:center;gap:4px;box-sizing:border-box;height:20px;padding:0 8px 0 5px;border-radius:999px;background-color:color-mix(in srgb,var(--dsc-tps-gold) 8%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsc-tps-gold) 20%,transparent);color:var(--dsc-tps-gold);white-space:nowrap;transition:background-color 180ms ease,box-shadow 180ms ease}',
    '.dsc-tps-coin{display:inline-grid;place-items:center;width:14px;height:14px;flex:none;border-radius:50%;background:linear-gradient(145deg,#ffe8a3 0%,#efb33e 100%);box-shadow:inset 0 1px 0 rgba(255,255,255,.65),0 0 0 1px rgba(123,83,0,.2);color:#513500;font-family:ui-sans-serif,system-ui,sans-serif;font-size:10px;font-weight:800;line-height:1}',
    '.dsc-tps-cost-label{font-size:10.5px;font-weight:500;letter-spacing:.02em;opacity:.82}',
    '.dsc-tps-cost-val{font-size:12px;font-weight:650;letter-spacing:.01em}',
    '.dsc-tps-speed[data-tier="ultra"]{background-color:transparent;background-image:linear-gradient(105deg,#43238f 0%,#1e4ed8 26%,#0e7490 50%,#5b21b6 76%,#43238f 100%);background-size:200% 100%;color:#fff;box-shadow:0 0 0 1px rgba(165,180,252,.55),0 2px 10px -4px rgba(59,130,246,.65),inset 0 1px 0 rgba(255,255,255,.28);animation:dsc-tps-aurora 4.2s linear infinite}',
    '.dsc-tps-speed[data-tier="ultra"]::before{background:#ecfeff;box-shadow:0 0 0 2px rgba(236,254,255,.22),0 0 9px #67e8f9}',
    '.dsc-tps-speed[data-tier="ultra"] .dsc-tps-speed-unit{opacity:.9}',
    '.dsc-tps-spark{position:absolute;z-index:2;pointer-events:none;color:#0891b2;font-size:9px;line-height:1;text-shadow:0 0 6px rgba(8,145,178,.45);animation:dsc-tps-spark 1.8s ease-in-out infinite}',
    '.dsc-tps-spark-a{top:-6px;right:2px}',
    '.dsc-tps-spark-b{bottom:-6px;left:9px;color:#7c3aed;font-size:8px;text-shadow:0 0 6px rgba(124,58,237,.45);animation-delay:.55s}',
    '.dsc-tps-spark-c{top:1px;right:-6px;color:#d97706;font-size:7.5px;text-shadow:0 0 5px rgba(217,119,6,.45);animation-delay:1.05s}',
    'body[data-ds-dark-theme] .dsc-tps-spark{color:#a5f3fc;text-shadow:0 0 8px rgba(103,232,249,.95)}',
    'body[data-ds-dark-theme] .dsc-tps-spark-b{color:#e9d5ff;text-shadow:0 0 8px rgba(192,132,252,.85)}',
    'body[data-ds-dark-theme] .dsc-tps-spark-c{color:#fde68a;text-shadow:0 0 7px rgba(253,230,138,.85)}',
    '.dsc-tps-burst{position:absolute;inset:-3px;z-index:-1;border:1.5px solid rgba(147,197,253,.95);border-radius:999px;pointer-events:none;animation:dsc-tps-burst .9s ease-out both}',
    '@keyframes dsc-tps-aurora{from{background-position:0% 50%}to{background-position:200% 50%}}',
    '@keyframes dsc-tps-spark{0%,100%{opacity:0;transform:translateY(1px) scale(.55) rotate(0deg)}40%{opacity:1;transform:translateY(-1px) scale(1) rotate(15deg)}70%{opacity:.65;transform:translateY(0) scale(.82) rotate(30deg)}}',
    '@keyframes dsc-tps-burst{from{opacity:.85;transform:scale(.96)}to{opacity:0;transform:scale(1.25)}}',
    '@media (max-width:760px){.dsc-tps-cost-label,.dsc-tps-coin{display:none}.dsc-tps-cost{padding-left:8px}}',
    '@media (prefers-reduced-motion:reduce){.dsc-tps-speed[data-tier="ultra"]{animation:none;background-position:35% 50%}.dsc-tps-spark,.dsc-tps-burst{display:none}[data-composer-dock] button[aria-haspopup="dialog"]:not(.dsc-tps-trigger):has(svg circle + circle){transition:none}[data-composer-dock]:has([data-dsc-hud="activity"][data-context-tier="red"]) button[aria-haspopup="dialog"]:not(.dsc-tps-trigger):has(svg circle + circle){animation:none}}',
    'body[data-dsc-reduce-motion="true"] .dsc-tps-speed[data-tier="ultra"]{animation:none;background-position:35% 50%}',
    'body[data-dsc-reduce-motion="true"] .dsc-tps-spark,body[data-dsc-reduce-motion="true"] .dsc-tps-burst,body[data-dsc-reduce-motion="true"] .dsc-slider-bubbles{display:none}',
    'body[data-dsc-reduce-motion="true"] [data-composer-dock]:has([data-dsc-hud="activity"][data-context-tier="red"]) button[aria-haspopup="dialog"]:not(.dsc-tps-trigger):has(svg circle + circle){animation:none}',
    '.dsc-quota-eta{margin-top:2px;font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary)}',
    '.dsc-quota-eta[data-tone="warn"]{color:var(--dsw-alias-state-warn-primary)}',
    '.dsc-quota-eta[data-tone="error"]{color:var(--dsw-alias-state-error-primary)}',
    '.dsc-copyerr{flex:none;position:relative;z-index:2;height:22px;padding:0 7px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-state-error-primary);font:inherit;font-size:11px;line-height:20px;cursor:pointer;white-space:nowrap}',
    '.dsc-copyerr:hover{background:var(--dsw-alias-interactive-bg-hover)}',
    '.dsc-tps-gear{flex:none;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}',
    '.dsc-tps-gear:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
    '.dsc-tps-sparkbox{margin-top:2px;padding-top:6px;border-top:0.5px solid var(--dsw-alias-border-l1)}',
    '.dsc-tps-sparkhead{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px;font-size:11px;line-height:15px;color:var(--dsw-alias-label-secondary)}',
    '.dsc-tps-sparksvg{display:block;width:100%;height:30px;overflow:visible}',
    '.dsc-tps-sparkline{fill:none;stroke:var(--dsc-tps-c);stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}',
    '.dsc-tps-sparkarea{fill:color-mix(in srgb,var(--dsc-tps-c) 16%,transparent)}',
    '.dsc-tps-sparkdot{fill:var(--dsc-tps-c)}',
    '.dsc-tps-anomaly{display:flex;align-items:center;gap:6px;margin:2px 0 0;padding:4px 7px;border-radius:6px;background:color-mix(in srgb,var(--dsc-tps-amber) 12%,transparent);color:var(--dsc-tps-amber);font-size:11px;line-height:15px}',
    '.dsc-tps-anomaly-dot{display:inline-block;width:5px;height:5px;flex:none;border-radius:50%;background:var(--dsc-tps-amber)}',
    '.dsc-tps-totals{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:2px;padding-top:5px;border-top:0.5px solid var(--dsw-alias-border-l1);font-size:11px;line-height:15px;color:var(--dsw-alias-label-secondary)}',
    '.dsc-settings-backdrop{position:fixed;inset:0;z-index:1320;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(0,0,0,.38);backdrop-filter:blur(2px)}',
    '.dsc-settings-panel{box-sizing:border-box;width:min(440px,100%);max-height:min(82vh,640px);display:flex;flex-direction:column;border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg,14px);background:var(--dsw-specific-menu,var(--dsw-alias-bg-base));color:var(--dsw-alias-label-primary);box-shadow:0 18px 48px rgba(0,0,0,.28);overflow:hidden;font-family:var(--dsw-font-family,inherit);font-size:13px;line-height:1.45}',
    '.dsc-settings-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:12px 16px;border-bottom:0.5px solid var(--dsw-alias-border-l1);font-size:14px;font-weight:600}',
    '.dsc-settings-body{flex:1;min-height:0;overflow:auto;padding:12px 16px;display:flex;flex-direction:column;gap:14px}',
    '.dsc-settings-sec{display:flex;flex-direction:column;gap:8px}',
    '.dsc-settings-sec-title{margin:0;font-size:11px;font-weight:600;letter-spacing:.04em;color:var(--dsw-alias-label-tertiary);text-transform:uppercase}',
    '.dsc-settings-mods{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px 10px}',
    '.dsc-settings-mod{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;border:0.5px solid var(--dsw-alias-border-l1);border-radius:8px;font-size:12px;color:var(--dsw-alias-label-primary);cursor:pointer}',
    '.dsc-settings-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 10px}',
    '.dsc-settings-field{display:flex;flex-direction:column;gap:3px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}',
    '.dsc-settings-input,.dsc-settings-area{box-sizing:border-box;width:100%;padding:5px 8px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px}',
    '.dsc-settings-area{min-height:60px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;resize:vertical}',
    '.dsc-settings-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 16px;border-top:0.5px solid var(--dsw-alias-border-l1)}',
    '.dsc-settings-btn{height:28px;padding:0 12px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;font-weight:500;cursor:pointer}',
    '.dsc-settings-btn:hover{background:var(--dsw-alias-interactive-bg-hover)}',
    '.dsc-settings-btn--primary{border-color:transparent;background:var(--dsw-alias-brand-primary,#3964fe);color:#fff}',
    '.dsc-settings-btn--primary:hover{filter:brightness(1.06)}',
  ].join('');

  // === WORKFLOWS MODULE START ===
  const WF_PLUGIN_ID = 'dsh-visor-workflows';
  const WF_NS = 'dsh-visor-wf';
  const WF_STYLE_ID = 'dsh-visor-workflows';
  const WF_PANEL = 'workflows';
  const WF_API = '/api/dsh-workflows';
  const WF_POLL_MS = 5000;
  const WF_TIMELINE_POLL_MS = 2000;
  const WF_RUNS_LIMIT = 50;
  const WF_HUB_RUNS_LIMIT = 100;
  const WF_NOTICE_MS = 5000;
  const WF_JUMP_DELAY_MS = 250;
  const WF_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
  const WF_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

  const WF_DICTS = {
    en: {
      'panel': 'Workflows',
      'title': 'Workflows',
      'project.label': 'Project',
      'project.empty.title': 'No project yet',
      'project.empty.body': 'Add a workspace in the sidebar first. Workflows are saved per project; project-level workflows live in the project\u2019s .dsh/workflows folder.',
      'filter.label': 'Filter by scope',
      'filter.all': 'All',
      'filter.project': 'Project',
      'filter.global': 'Global',
      'search.label': 'Search workflows',
      'search.placeholder': 'Search workflows',
      'search.clear': 'Clear search',
      'list.label': 'Workflow list',
      'list.loading': 'Loading workflows\u2026',
      'list.error': 'Failed to load workflows',
      'list.empty.title': 'No workflows yet',
      'list.empty.chat': 'In a conversation, type /workflow followed by what you need. The Agent writes and test-runs the script, then saves it.',
      'list.empty.page': 'Or click New here and describe what you need; it starts in a new session for the project.',
      'list.empty.filter': 'No workflows in this scope yet.',
      'list.empty.search': 'No workflow name or description contains \u201c{query}\u201d.',
      'list.invalid': 'Invalid',
      'scope.project': 'Project',
      'scope.global': 'Global',
      'scope.project.hint': 'Project: available in this project only',
      'scope.global.hint': 'Global: available in every project',
      'scope.shadowed': 'Shadowed by the project workflow with the same name: commands use that one, while Run and Delete here act on this global copy only.',
      'hub.count': '{count} workflows',
      'hub.refresh': 'Refresh',
      'hub.import': 'Import',
      'hub.importSuccess': 'Imported workflow \u201c{name}\u201d',
      'hub.importHandoff': 'TypeScript workflow staged for conversion in a new chat',
      'hub.importError': 'Import failed: {message}',
      'hub.importOverwrite': '\u201c{name}\u201d already exists in this scope. Overwrite it?',
      'hub.importConfirm': 'Overwrite',
      'hub.globalSection': 'Global workflows',
      'hub.projectSection': 'Project workflows',
      'hub.currentBadge': 'Current',
      'hub.emptyGlobalCta': 'Create in chat',
      'hub.notRunYet': 'Not run yet',
      'hub.lastRun': '{status} \u00b7 {time}',
      'hub.moreArgs': '+{count}',
      'hub.actions': 'More actions',
      'hub.viewDetails': 'View details',
      'hub.promoteAi': 'Generalize to global with AI',
      'hub.moveToProject': 'Move to project\u2026',
      'hub.movePrompt': 'Move global workflow \u201c{name}\u201d into project \u201c{project}\u201d? The global copy will be removed.',
      'hub.moveConfirm': 'Move to project',
      'hub.movedDone': 'Moved \u201c{name}\u201d to project',
      'hub.export': 'Export .dwf.js',
      'hub.runIn': 'Run in',
      'hub.tab.definition': 'Definition',
      'hub.tab.history': 'History ({count})',
      'hub.provenance.hub': 'Hub',
      'hub.provenance.chat': 'Chat',
      'hub.provenance.rerun': 'Rerun',
      'hub.provenance.command': 'Command',
      'hub.invalidGroup': 'Needs attention',
      'hub.manage': 'Manage',
      'hub.drawer.title': 'Run timeline',
      'hub.drawer.close': 'Close timeline drawer',
      'hub.drawer.source': 'Source',
      'hub.stopRun': 'Stop',
      'detail.label': 'Workflow details',
      'detail.close': 'Close details',
      'detail.backToList': 'Workflows',
      'detail.loading': 'Loading workflow\u2026',
      'detail.error': 'Failed to load the workflow',
      'detail.invalid': 'The header of this file could not be parsed. Fix it before running.',
      'detail.description': 'Description',
      'detail.whenToUse': 'When to use',
      'detail.noDescription': '(no description)',
      'detail.args': 'Arguments',
      'detail.args.empty': 'No arguments. Just run it.',
      'detail.path': 'File',
      'detail.updated': 'Updated',
      'detail.script': 'Script',
      'detail.script.lines': '{count} lines',
      'detail.script.hint': 'Read-only. To change it, ask the Agent in a conversation to rewrite the file.',
      'detail.warnings': 'Header notes',
      'detail.copy': 'Copy',
      'detail.copied': 'Copied',
      'detail.copyFailed': 'Copy failed',
      'detail.copyPath': 'Copy path',
      'detail.pathCopied': 'Path copied',
      'detail.copyPathFailed': 'Could not copy the path',
      'args.name': 'Name',
      'args.type': 'Type',
      'args.required': 'Required',
      'args.default': 'Default',
      'args.description': 'Description',
      'args.required.yes': 'Yes',
      'args.required.no': 'No',
      'args.none': '\u2014',
      'actions.label': 'Actions',
      'action.run': 'Run',
      'action.rerun': 'Run again',
      'action.revise': 'Revise in chat',
      'action.editMeta': 'Edit',
      'action.saveMeta': 'Save metadata',
      'action.discard': 'Discard changes',
      'action.saveMeta.done': 'Metadata saved',
      'action.promote': 'Promote to global',
      'action.delete': 'Delete',
      'action.cancel': 'Cancel',
      'action.retry': 'Retry',
      'action.failed': 'The action failed',
      'action.promote.done': 'Copied to global: {path}',
      'action.promoteAi.done': 'Handed to Agent to generalize',
      'action.delete.done': 'Deleted {name}',
      'meta.saveFailed': 'Could not save the metadata',
      'meta.unsaved': 'The metadata has unsaved changes.',
      'meta.descriptionRequired': 'The description cannot be empty',
      'meta.argNameRequired': 'The argument needs a name',
      'meta.argNameInvalid': '\u201c{name}\u201d is not a valid argument name: letters, digits, _ and - only, starting with a letter or _',
      'meta.argNameDuplicate': 'The argument name \u201c{name}\u201d is used twice',
      'meta.default.number': 'The default of \u201c{name}\u201d must be a number',
      'meta.default.json': 'The default of \u201c{name}\u201d is not valid JSON',
      'meta.addRow': 'Add argument',
      'meta.removeRow': 'Remove argument {name}',
      'delete.title': 'Delete workflow \u201c{name}\u201d?',
      'delete.body': 'The file below will be deleted. Existing run records are kept. This cannot be undone.',
      'delete.global': 'This is the global copy; the project workflow with the same name stays untouched.',
      'delete.confirm': 'Delete',
      'run.title': 'Run \u201c{name}\u201d',
      'run.intro': 'Runs in a new session for the project. Progress and the result show up in that session.',
      'run.global': 'This runs the global copy; the project workflow with the same name is not used.',
      'run.submit': 'Run',
      'run.noArgs': 'This workflow takes no arguments. Just run it.',
      'run.required': '\u201c{name}\u201d is required',
      'run.number': '\u201c{name}\u201d must be a number',
      'run.json': '\u201c{name}\u201d is not valid JSON',
      'run.invalid': 'Fix the highlighted arguments first.',
      'run.error': 'Failed to start',
      'run.startedId': 'Started. Session: {id}',
      'run.handoff': 'The current mode needs approval, so the Agent runs it in that session',
      'create.new': 'New',
      'create.title': 'New workflow',
      'create.intro': 'Describe the workflow you want. The Agent writes and test-runs the script in a new session for the project, then saves it.',
      'create.label': 'What do you need?',
      'create.placeholder': 'e.g. review the current changes for a given focus and list the issues in a table',
      'create.submit': 'Start',
      'create.required': 'Describe the workflow first',
      'create.error': 'Could not start the new session',
      'revise.title': 'Revise workflow \u201c{name}\u201d',
      'revise.intro': 'A new Session for the project opens and the Agent rewrites the file below. Add what should change; the first sentence goes either way.',
      'revise.label': 'What should change?',
      'revise.optional': 'optional',
      'revise.placeholder': 'e.g. add an argument that decides whether tests are skipped',
      'revise.preview': 'Sent to the Agent',
      'runs.label': 'Run history',
      'runs.title': 'Run history',
      'runs.loading': 'Loading runs\u2026',
      'runs.error': 'Failed to load runs',
      'runs.empty': 'No runs yet.',
      'runs.time': 'Time',
      'runs.status': 'Status',
      'runs.args': 'Arguments',
      'runs.actions': 'Actions',
      'runs.session': 'Session',
      'runs.open': 'Open session',
      'runs.noArgs': 'no arguments',
      'runs.openFailed': 'Could not open the session: {message}',
      'runs.unavailable': 'Sessions cannot be opened from here; showing the session id',
      'runs.expand': 'Show more',
      'runs.collapse': 'Show less',
      'runs.openTimeline': 'Show the timeline of this run',
      'runs.rerunFor': 'Run again with the arguments of this run',
      'runs.reviseFor': 'Ask the Agent to revise the workflow',
      'status.running': 'Running',
      'status.completed': 'Completed',
      'status.failed': 'Failed',
      'status.cancelled': 'Stopped',
      'status.unknown': 'Unknown',
      'time.locale': 'en-US',
      'time.justNow': 'just now',
      'time.unknown': 'unknown time',
      'error.network': 'Cannot reach the service: {message}',
      'error.shape': 'The service returned data in an unexpected shape',
      'dialog.close': 'Close dialog',
      'notice.started': 'Started',
      'notice.createStarted': 'Handed to the Agent',
      'notice.dismiss': 'Dismiss',
      'save.btn': 'Save',
      'save.saved': 'Saved',
      'save.savedTitle': 'Open saved workflow in Hub',
      'save.title': 'Save workflow',
      'save.name': 'Name',
      'save.namePlaceholder': 'e.g. code-review',
      'save.scope': 'Scope',
      'save.scopeProject': 'Project',
      'save.scopeGlobal': 'Global',
      'save.description': 'Description',
      'save.descPlaceholder': 'Optional description',
      'save.direct': 'Direct save as-is',
      'save.refine': 'Refine & save in chat',
      'save.existsWarn': 'A workflow with this name already exists in this scope.',
      'save.forceOverwrite': 'Overwrite existing file',
      'save.hidesGlobal': 'Saving in Project scope will shadow the Global workflow of the same name.',
      'save.hiddenByProject': 'A Project workflow with this name already shadows Global.',
      'save.checking': 'Checking name\u2026',
      'save.invalidName': '1\u201364 chars: letters, digits, ., _, - (start with letter or digit)',
      'save.done': 'Saved workflow \u201c{name}\u201d',
      'save.refineDone': 'Sent refinement request to chat',
      'save.failed': 'Save failed: {message}',
      'save.refineBrief': 'Please inspect workflow run \u201c{name}\u201d (run {runId}), extract reusable parameters, and save it using /workflow save {target} {flag}.',
      'wf.tool.drafting': 'Drafting workflow',
      'wf.tool.workflow': 'Workflow',
      'wf.tool.phasesDetected': '{count} phases detected',
      'wf.tool.phaseCount': '{count} phases',
      'wf.tool.viewTimeline': 'View timeline',
      'wf.tool.showScript': 'Script',
      'wf.tool.hideScript': 'Hide script',
      'card.run.label': 'Workflow run {name}',
      'card.status.running': 'Running',
      'card.status.completed': 'Completed',
      'card.status.stopped': 'Stopped',
      'card.status.failed': 'Failed',
      'card.status.interrupted': 'Interrupted',
      'card.status.pending': 'Not started',
      'card.count.phases': '{count} phases',
      'card.count.phaseOne': '1 phase',
      'card.count.agents': '{count} subagents',
      'card.count.agentOne': '1 subagent',
      'card.count.working': '{count} subagents working',
      'card.count.workingOne': '1 subagent working',
      'card.expand': 'Expand the workflow run',
      'card.collapse': 'Collapse the workflow run',
      'card.track.label': 'Workflow phases: press the left and right arrow keys to scroll',
      'card.track.empty': 'No subagent has started yet.',
      'card.phase.unassigned': 'Unassigned',
      'card.phase.empty': 'Untitled phase',
      'card.phase.progress': '{settled}/{total}',
      'card.more.one': '1 more',
      'card.more.other': '{count} more',
      'card.more.failed': '{count} failed',
      'card.roll.failed': '{count} failed',
      'card.roll.running': '{count} running',
      'card.roll.cancelled': '{count} stopped',
      'card.roll.pending': '{count} waiting',
      'card.roll.completed': '{count} completed',
      'card.phase.rounds': '{count} rounds',
      'card.ledge.earlier': '{count} earlier phases',
      'card.ledge.later': '{count} later phases',
      'card.ledge.lamp': '{name} \u00b7 {status}',
      'card.scrollbar': 'Scroll the workflow phases',
      'card.stop.cancelled': 'stopped by you',
      'card.stop.user': 'stopped by you',
      'card.stop.model': 'by the agent',
      'card.stop.provider': 'model error',
      'card.stop.error': 'model error',
      'card.stop.interrupted': 'process exited',
      'card.stop.superseded': 'superseded',
      'card.script.label': 'Script',
      'card.script.log': 'Script log',
      'card.script.logEmpty': 'The script has not logged anything yet.',
      'card.script.noTimeline': 'This run has no timeline data.',
      'card.script.failed': 'The timeline could not be loaded: {message}',
      'card.script.source': 'Script source',
      'card.script.for': 'Saved workflow: {name}',
      'card.script.show': 'Show the script source',
      'card.script.hide': 'Hide the script source',
      'card.script.lines': '{count} lines',
      'card.script.sourceFailed': 'The script could not be loaded: {message}',
      'card.retry': 'Retry',
      'card.run.started': 'Started',
      'card.run.duration': 'Duration',
      'card.agent.unnamed': 'Unnamed subagent',
      'card.agent.detailFor': 'Details of {name}',
      'card.agent.phase': 'Phase',
      'card.agent.status': 'Status',
      'card.agent.started': 'Started',
      'card.agent.duration': 'Duration',
      'card.agent.result': 'Result',
      'card.agent.runningFor': 'Running for {duration}',
      'card.agent.open': 'Open session',
      'card.agent.session': 'Session {id}',
      'card.agent.openFailed': 'Could not open the session: {message}',
      'card.agent.stop': 'Stop',
      'card.agent.stopFor': 'Stop {name}',
      'card.agent.stopping': 'Stopping',
      'card.agent.stopFailed': 'Could not stop {name}: {message}',
      'card.agent.stopUnknown': 'the Harness did not accept the request',
      'card.close': 'Close',
      'card.run.stop': 'Stop',
      'card.run.stopping': 'Stopping\u2026',
      'card.run.stopFailed': 'Could not stop the run: {message}',
      'card.run.stopPartial': 'Some subagents could not be stopped.',
      'card.figure.agents': 'Subagents',
      'card.figure.phases': 'Phases',
      'card.figure.tokens': 'Tokens',
      'card.figure.timeline': 'Timeline',
      'card.rerun': 'Run again',
      'card.revise': 'Revise in chat',
      'card.rerun.started': 'Started',
      'card.revise.started': 'Handed to the Agent',
      'card.jump.unavailable': 'Started. Session: {id}',
      'card.jump.failed': 'Could not open the session: {message}',
      'timeline.label': 'Run timeline',
      'timeline.back': 'Back to workflow',
      'timeline.loading': 'Loading timeline\u2026',
      'timeline.error': 'Failed to load the timeline',
      'timeline.missing': 'This run has no timeline data',
      'timeline.missing.hint': 'No timeline was recorded for this run: the Agent started it on its own, the run record has been dropped (more than 200 runs ago), or it predates timelines being saved.',
      'timeline.started': 'Started',
      'timeline.runningFor': 'Running for {duration}',
      'timeline.duration.seconds': '{s}s',
      'timeline.duration.minutes': '{m}m {s}s',
      'timeline.duration.hours': '{h}h {m}m',
      'timeline.duration.days': '{d}d {h}h',
      'timeline.summary': '{phases} phases \u00b7 {agents} subagents',
      'timeline.waiting': 'Waiting for the first phase\u2026',
      'timeline.unphased': 'Outside any phase',
      'timeline.expand': 'Expand the {title} phase',
      'timeline.collapse': 'Fold the {title} phase',
      'timeline.openChild': 'Open the session of {label}',
      'timeline.noSession': 'This subagent left no session',
      'timeline.more': '{count} more',
      'timeline.more.open': '{count} more subagents \u00b7 list them here',
      'timeline.more.fold': '{count} more subagents \u00b7 fold',
      'timeline.roster.head': '{count} {status}',
      'timeline.rounds': 'visited {count} times',
      'timeline.stop.cancelled': 'stopped by you',
      'timeline.stop.error': 'model error',
      'timeline.stop.superseded': 'superseded',
      'timeline.log.title': 'Log',
      'timeline.log.empty': 'No log output yet',
      'timeline.log.showAll': 'Show all {count} lines',
      'timeline.log.showRecent': 'Show the last {count} lines',
      'sidebar.title': 'Automations & Workflows',
      'integrated.tabs.label': 'Page sections',
      'integrated.tab.workflows': 'Workflows',
      'filter.pinned': 'Pinned',
      'filter.invalid': 'Needs fix',
      'hub.pin': 'Pin workflow',
      'hub.unpin': 'Unpin workflow',
      'hub.templates': 'Templates',
      'hub.templates.title': 'Starter templates',
      'hub.templates.intro': 'Install a ready-to-run workflow locally at zero LLM cost. Edit or generalize anytime.',
      'hub.templates.use': 'Install',
      'hub.templates.installed': 'Installed template "{name}"',
      'hub.templates.emptyLabel': 'Or start from a built-in template',
      'hub.schedule': 'Schedule',
      'hub.schedule.copied': 'Copied "{cmd}" \u2014 paste into Automations to schedule',
      'hub.settings': 'Visor settings',
      'detail.script.edit': 'Edit',
      'detail.script.save': 'Save script',
      'detail.script.cancel': 'Cancel',
      'detail.script.saved': 'Script saved',
      'detail.script.dirty': 'Unsaved changes',
      'detail.script.saveFailed': 'Could not save script: {message}',
      'detail.script.editHint': 'Ctrl/Cmd+S to save. Header and JS syntax are validated before writing.',
      'card.figure.cost': 'Est. cost',
      'timeline.exportMd': 'Export MD',
      'timeline.exportJson': 'Export JSON',
      'timeline.exported': 'Exported {format} report',
      'runs.compare': 'Compare',
      'runs.compareClear': 'Clear',
      'runs.compareTitle': 'Run comparison',
      'runs.compareField': 'Field',
      'runs.compareDuration': 'Duration',
      'runs.compareSummary': 'Summary',
      'runs.compareNoDiff': 'Identical arguments',
      'runs.compareWithOk': 'Diff vs last OK',
    },
    zh: {
      'panel': '工作流',
      'title': '工作流',
      'project.label': '项目',
      'project.empty.title': '还没有项目',
      'project.empty.body': '先在侧栏添加一个工作区。工作流按项目保存，项目级的工作流放在项目的 .dsh/workflows 目录里。',
      'filter.label': '按范围筛选',
      'filter.all': '全部',
      'filter.project': '项目',
      'filter.global': '全局',
      'search.label': '搜索工作流',
      'search.placeholder': '搜索工作流',
      'search.clear': '清除搜索',
      'list.label': '工作流列表',
      'list.loading': '正在加载工作流…',
      'list.error': '工作流加载失败',
      'list.empty.title': '还没有工作流',
      'list.empty.chat': '在对话里输入 /workflow 加上你的需求，Agent 会写好脚本并试跑，跑通后保存。',
      'list.empty.page': '或者在这里点「新建」，写清楚需求，会在项目的新会话里开始。',
      'list.empty.filter': '这个范围下还没有工作流。',
      'list.empty.search': '没有名字或说明包含「{query}」的工作流。',
      'list.invalid': '解析失败',
      'scope.project': '项目',
      'scope.global': '全局',
      'scope.project.hint': '项目级：只在这个项目里可用',
      'scope.global.hint': '全局：在所有项目里可用',
      'scope.shadowed': '被项目里的同名工作流覆盖：命令会优先用项目那一份，这里的「运行」和「删除」只作用于全局的这一份。',
      'hub.count': '{count} 个工作流',
      'hub.refresh': '刷新',
      'hub.import': '导入',
      'hub.importSuccess': '已导入工作流「{name}」',
      'hub.importHandoff': 'TypeScript 工作流已暂存，将在新会话中完成转换',
      'hub.importError': '导入失败：{message}',
      'hub.importOverwrite': '当前范围下已存在「{name}」，是否覆盖？',
      'hub.importConfirm': '覆盖',
      'hub.globalSection': '全局工作流',
      'hub.projectSection': '项目工作流',
      'hub.currentBadge': '当前',
      'hub.emptyGlobalCta': '在对话中创建',
      'hub.notRunYet': '尚未运行',
      'hub.lastRun': '{status} · {time}',
      'hub.moreArgs': '+{count}',
      'hub.actions': '更多操作',
      'hub.viewDetails': '查看详情',
      'hub.promoteAi': '让 AI 泛化为全局',
      'hub.moveToProject': '移至项目…',
      'hub.movePrompt': '确定将全局工作流「{name}」移入项目「{project}」吗？全局副本将被移除。',
      'hub.moveConfirm': '移至项目',
      'hub.movedDone': '已将「{name}」移至项目',
      'hub.export': '导出 .dwf.js',
      'hub.runIn': '运行于项目',
      'hub.tab.definition': '定义',
      'hub.tab.history': '历史 ({count})',
      'hub.provenance.hub': '工作流中心',
      'hub.provenance.chat': '对话',
      'hub.provenance.rerun': '再次运行',
      'hub.provenance.command': '命令',
      'hub.invalidGroup': '解析异常',
      'hub.manage': '管理',
      'hub.drawer.title': '运行时间线',
      'hub.drawer.close': '关闭时间线抽屉',
      'hub.drawer.source': '来源',
      'hub.stopRun': '停止',
      'detail.label': '工作流详情',
      'detail.close': '关闭详情',
      'detail.backToList': '工作流',
      'detail.loading': '正在读取工作流…',
      'detail.error': '工作流详情加载失败',
      'detail.invalid': '这个文件的头部解析失败，修好之前不能运行。',
      'detail.description': '说明',
      'detail.whenToUse': '适用场景',
      'detail.noDescription': '（没有说明）',
      'detail.args': '参数',
      'detail.args.empty': '没有参数，直接运行即可。',
      'detail.path': '文件',
      'detail.updated': '更新时间',
      'detail.script': '脚本',
      'detail.script.lines': '{count} 行',
      'detail.script.hint': '只读。要修改，在对话里让 Agent 改写这个文件。',
      'detail.warnings': '文件头部的提醒',
      'detail.copy': '复制',
      'detail.copied': '已复制',
      'detail.copyFailed': '复制失败',
      'detail.copyPath': '复制路径',
      'detail.pathCopied': '已复制路径',
      'detail.copyPathFailed': '复制路径失败',
      'args.name': '名字',
      'args.type': '类型',
      'args.required': '必填',
      'args.default': '默认值',
      'args.description': '说明',
      'args.required.yes': '是',
      'args.required.no': '否',
      'args.none': '—',
      'actions.label': '操作',
      'action.run': '运行',
      'action.rerun': '再次运行',
      'action.revise': '在对话里修订',
      'action.editMeta': '编辑',
      'action.saveMeta': '保存元数据',
      'action.discard': '放弃更改',
      'action.saveMeta.done': '元数据已保存',
      'action.promote': '提升为全局',
      'action.delete': '删除',
      'action.cancel': '取消',
      'action.retry': '重试',
      'action.failed': '操作失败',
      'action.promote.done': '已复制到全局：{path}',
      'action.promoteAi.done': '已交给 Agent 泛化为全局工作流',
      'action.delete.done': '已删除 {name}',
      'meta.saveFailed': '保存元数据失败',
      'meta.unsaved': '元数据有尚未保存的更改。',
      'meta.descriptionRequired': '说明不能为空',
      'meta.argNameRequired': '参数需要一个名字',
      'meta.argNameInvalid': '「{name}」不是合法的参数名：只能用字母、数字、_ 和 -，并以字母或 _ 开头',
      'meta.argNameDuplicate': '参数名「{name}」重复了',
      'meta.default.number': '「{name}」的默认值必须是数字',
      'meta.default.json': '「{name}」的默认值不是合法的 JSON',
      'meta.addRow': '添加参数',
      'meta.removeRow': '删除参数 {name}',
      'delete.title': '删除工作流「{name}」？',
      'delete.body': '下面的文件会被删除，已有的运行记录会保留。这个操作不能撤销。',
      'delete.global': '这是全局的那一份；项目里的同名工作流不受影响。',
      'delete.confirm': '删除',
      'run.title': '运行「{name}」',
      'run.intro': '会在项目的新会话里运行，进度和结果都在那个会话里。',
      'run.global': '运行的是全局的那一份，项目里的同名工作流不会被用到。',
      'run.submit': '运行',
      'run.noArgs': '这个工作流没有参数，直接运行即可。',
      'run.required': '「{name}」是必填项',
      'run.number': '「{name}」必须是一个数字',
      'run.json': '「{name}」不是合法的 JSON',
      'run.invalid': '请先修正标红的参数。',
      'run.error': '启动失败',
      'run.startedId': '已启动，会话 ID：{id}',
      'run.handoff': '当前模式需要审批，已交给 Agent 在那个会话里运行',
      'create.new': '新建',
      'create.title': '新建工作流',
      'create.intro': '写下你要的工作流。Agent 会在项目的新会话里写好脚本并试跑，跑通后保存。',
      'create.label': '你想要什么工作流？',
      'create.placeholder': '例如：按给定的重点审查当前改动，把问题列成表',
      'create.submit': '开始',
      'create.required': '请先写下需求',
      'create.error': '没能启动新会话',
      'revise.title': '修订工作流「{name}」',
      'revise.intro': '会在项目的新会话里打开，由 Agent 改写下面的文件。补充想改什么；不填也可以，前半句会照发。',
      'revise.label': '要改什么？',
      'revise.optional': '可不填',
      'revise.placeholder': '例如：加一个参数决定是否跳过测试',
      'revise.preview': '发给 Agent 的内容',
      'runs.label': '运行历史',
      'runs.title': '运行历史',
      'runs.loading': '正在加载运行记录…',
      'runs.error': '运行记录加载失败',
      'runs.empty': '还没有运行记录。',
      'runs.time': '时间',
      'runs.status': '状态',
      'runs.args': '参数',
      'runs.actions': '操作',
      'runs.session': '会话',
      'runs.open': '打开会话',
      'runs.noArgs': '无参数',
      'runs.openFailed': '打不开会话：{message}',
      'runs.unavailable': '当前环境不能直接打开会话，先显示会话 ID',
      'runs.expand': '展开',
      'runs.collapse': '收起',
      'runs.openTimeline': '查看这次运行的时间线',
      'runs.rerunFor': '用这次运行的参数再次运行',
      'runs.reviseFor': '让 Agent 修订这个工作流',
      'status.running': '运行中',
      'status.completed': '已完成',
      'status.failed': '失败',
      'status.cancelled': '已停止',
      'status.unknown': '未知',
      'time.locale': 'zh-CN',
      'time.justNow': '刚刚',
      'time.unknown': '未知时间',
      'error.network': '连不上服务：{message}',
      'error.shape': '服务返回了无法识别的数据',
      'dialog.close': '关闭对话框',
      'notice.started': '已启动',
      'notice.createStarted': '已交给 Agent',
      'notice.dismiss': '关闭提示',
      'save.btn': '保存',
      'save.saved': '已保存',
      'save.savedTitle': '在工作流中心打开详情',
      'save.title': '保存为工作流',
      'save.name': '名称',
      'save.namePlaceholder': '例如 code-review',
      'save.scope': '范围',
      'save.scopeProject': '项目级',
      'save.scopeGlobal': '全局',
      'save.description': '说明',
      'save.descPlaceholder': '可选说明，用于工作流列表和命令提示',
      'save.direct': '直接保存（零消耗）',
      'save.refine': '让助手整理后保存',
      'save.existsWarn': '当前范围下已存在同名工作流。',
      'save.forceOverwrite': '覆盖已有文件',
      'save.hidesGlobal': '提示：保存为项目级会覆盖同名的全局工作流。',
      'save.hiddenByProject': '提示：项目级已有同名工作流，会遮蔽此全局副本。',
      'save.checking': '正在检查名称…',
      'save.invalidName': '1–64 个字符，仅限字母、数字、.、_、-，并以字母或数字开头',
      'save.done': '已保存工作流「{name}」',
      'save.refineDone': '已将整理保存请求发往对话',
      'save.failed': '保存失败：{message}',
      'save.refineBrief': '请分析刚才的工作流运行（「{name}」，run {runId}），提炼可复用参数并整理脚本，随后执行 /workflow save {target} {flag} 保存。',
      'wf.tool.drafting': '正在起草工作流',
      'wf.tool.workflow': '工作流',
      'wf.tool.phasesDetected': '已识别 {count} 个阶段',
      'wf.tool.phaseCount': '{count} 个阶段',
      'wf.tool.viewTimeline': '查看时间线',
      'wf.tool.showScript': '脚本',
      'wf.tool.hideScript': '收起脚本',
      'card.run.label': '工作流运行：{name}',
      'card.status.running': '运行中',
      'card.status.completed': '已完成',
      'card.status.stopped': '已停止',
      'card.status.failed': '失败',
      'card.status.interrupted': '已中断',
      'card.status.pending': '未开始',
      'card.count.phases': '{count} 个阶段',
      'card.count.phaseOne': '1 个阶段',
      'card.count.agents': '{count} 个子智能体',
      'card.count.agentOne': '1 个子智能体',
      'card.count.working': '{count} 个子智能体工作中',
      'card.count.workingOne': '1 个子智能体工作中',
      'card.expand': '展开工作流运行',
      'card.collapse': '收起工作流运行',
      'card.track.label': '工作流阶段：按左右方向键滚动',
      'card.track.empty': '还没有子智能体启动。',
      'card.phase.unassigned': '未分阶段',
      'card.phase.empty': '未命名阶段',
      'card.phase.progress': '{settled}/{total}',
      'card.more.one': '还有 1 个',
      'card.more.other': '还有 {count} 个',
      'card.more.failed': '{count} 个失败',
      'card.roll.failed': '{count} 个失败',
      'card.roll.running': '{count} 个运行中',
      'card.roll.cancelled': '{count} 个已停止',
      'card.roll.pending': '{count} 个待开始',
      'card.roll.completed': '{count} 个已完成',
      'card.phase.rounds': '{count} 轮',
      'card.ledge.earlier': '前面 {count} 个阶段',
      'card.ledge.later': '后面 {count} 个阶段',
      'card.ledge.lamp': '{name} · {status}',
      'card.scrollbar': '滚动工作流阶段',
      'card.stop.cancelled': '由你停止',
      'card.stop.user': '由你停止',
      'card.stop.model': '由代理',
      'card.stop.provider': '模型错误',
      'card.stop.error': '模型错误',
      'card.stop.interrupted': '进程退出',
      'card.stop.superseded': '已被替代',
      'card.script.label': '脚本',
      'card.script.log': '脚本日志',
      'card.script.logEmpty': '脚本还没有输出。',
      'card.script.noTimeline': '这次运行没有时间线数据。',
      'card.script.failed': '时间线加载失败：{message}',
      'card.script.source': '脚本原文',
      'card.script.for': '已保存的工作流：{name}',
      'card.script.show': '查看脚本原文',
      'card.script.hide': '收起脚本原文',
      'card.script.lines': '{count} 行',
      'card.script.sourceFailed': '脚本原文加载失败：{message}',
      'card.retry': '重试',
      'card.run.started': '开始时间',
      'card.run.duration': '耗时',
      'card.agent.unnamed': '未命名子智能体',
      'card.agent.detailFor': '{name} 的详情',
      'card.agent.phase': '所属阶段',
      'card.agent.status': '状态',
      'card.agent.started': '开始时间',
      'card.agent.duration': '耗时',
      'card.agent.result': '结果',
      'card.agent.runningFor': '已运行 {duration}',
      'card.agent.open': '打开会话',
      'card.agent.session': '会话 {id}',
      'card.agent.openFailed': '打不开会话：{message}',
      'card.agent.stop': '停止',
      'card.agent.stopFor': '停止 {name}',
      'card.agent.stopping': '停止中',
      'card.agent.stopFailed': '停止 {name} 失败：{message}',
      'card.agent.stopUnknown': 'DSH 没有接受这次请求',
      'card.close': '关闭',
      'card.run.stop': '停止',
      'card.run.stopping': '停止中…',
      'card.run.stopFailed': '停止失败：{message}',
      'card.run.stopPartial': '部分子智能体未能停止',
      'card.figure.agents': '子智能体',
      'card.figure.phases': '阶段',
      'card.figure.tokens': 'Tokens',
      'card.figure.timeline': '时间线',
      'card.rerun': '再次运行',
      'card.revise': '在对话里修订',
      'card.rerun.started': '已启动',
      'card.revise.started': '已交给 Agent',
      'card.jump.unavailable': '已启动，会话 ID：{id}',
      'card.jump.failed': '打不开会话：{message}',
      'timeline.label': '运行时间线',
      'timeline.back': '返回工作流详情',
      'timeline.loading': '正在加载时间线…',
      'timeline.error': '时间线加载失败',
      'timeline.missing': '这次运行没有时间线数据',
      'timeline.missing.hint': '这次运行没有留下时间线：它是 Agent 自己发起的、运行记录已被淘汰（超过 200 条）或早于时间线落盘的版本。',
      'timeline.started': '开始时间',
      'timeline.runningFor': '已运行 {duration}',
      'timeline.duration.seconds': '{s} 秒',
      'timeline.duration.minutes': '{m} 分 {s} 秒',
      'timeline.duration.hours': '{h} 小时 {m} 分',
      'timeline.duration.days': '{d} 天 {h} 小时',
      'timeline.summary': '{phases} 个阶段 · {agents} 个子智能体',
      'timeline.waiting': '等待第一个阶段…',
      'timeline.unphased': '未分阶段',
      'timeline.expand': '展开 {title} 的阶段',
      'timeline.collapse': '收起 {title} 的阶段',
      'timeline.openChild': '打开 {label} 的会话',
      'timeline.noSession': '这个子代理没有留下会话',
      'timeline.more': '还有 {count} 个',
      'timeline.more.open': '还有 {count} 个子智能体 · 在这里列出',
      'timeline.more.fold': '还有 {count} 个子智能体 · 收起',
      'timeline.roster.head': '{count} 个{status}',
      'timeline.rounds': '已到访 {count} 次',
      'timeline.stop.cancelled': '由你停止',
      'timeline.stop.error': '模型错误',
      'timeline.stop.superseded': '已被替代',
      'timeline.log.title': '日志',
      'timeline.log.empty': '暂无日志输出',
      'timeline.log.showAll': '显示全部 {count} 行',
      'timeline.log.showRecent': '只看最近 {count} 行',
      'sidebar.title': '自动化与工作流',
      'integrated.tabs.label': '页面分区',
      'integrated.tab.workflows': '工作流',
      'filter.pinned': '已置顶',
      'filter.invalid': '需修复',
      'hub.pin': '置顶工作流',
      'hub.unpin': '取消置顶',
      'hub.templates': '模板',
      'hub.templates.title': '开箱模板',
      'hub.templates.intro': '零消耗直接安装现成工作流到本地，随时可编辑或让助手调整。',
      'hub.templates.use': '安装',
      'hub.templates.installed': '已安装模板「{name}」',
      'hub.templates.emptyLabel': '也可以直接从内置模板开始',
      'hub.schedule': '定时运行',
      'hub.schedule.copied': '已复制「{cmd}」— 粘贴到自动化任务即可定时运行',
      'hub.settings': 'Visor 设置',
      'detail.script.edit': '编辑',
      'detail.script.save': '保存脚本',
      'detail.script.cancel': '取消',
      'detail.script.saved': '脚本已保存',
      'detail.script.dirty': '有未保存的修改',
      'detail.script.saveFailed': '保存脚本失败：{message}',
      'detail.script.editHint': '支持 Ctrl/Cmd+S 保存；写入前会校验头部与 JS 语法。',
      'card.figure.cost': '估算花费',
      'timeline.exportMd': '导出 MD',
      'timeline.exportJson': '导出 JSON',
      'timeline.exported': '已导出 {format} 报告',
      'runs.compare': '对比',
      'runs.compareClear': '清除',
      'runs.compareTitle': '运行记录对比',
      'runs.compareField': '项',
      'runs.compareDuration': '耗时',
      'runs.compareSummary': '摘要',
      'runs.compareNoDiff': '参数一致',
      'runs.compareWithOk': '对比上次成功',
    },
  };

  const WF_CSS = [
    '.dwf-page{position:relative;display:flex;width:100%;height:100%;min-width:0;min-height:0;overflow:hidden;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family);font-size:14px;line-height:1.6}',
    '.dwf-page :focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
    '.dwf-input:focus-visible,.dwf-searchInput:focus-visible,.dwf-projectSelect:focus-visible{outline:none}',
    '.dwf-listPane{display:flex;flex:1;flex-direction:column;min-width:0;min-height:0}',
    '.dwf-scroll{flex:1;min-height:0;overflow:auto;scrollbar-gutter:stable}',
    '.dwf-content{box-sizing:border-box;max-width:960px;margin:0 auto;padding:0 clamp(24px,4vw,48px) 48px}',
    '.dwf-heading{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:16px;margin-bottom:24px;padding-top:28px}',
    '[data-platform="darwin"] .dwf-heading{padding-top:calc(28px + var(--dsh-frame-top-clearance,0px))}',
    '.dwf-title{flex:0 1 auto;min-width:0;max-width:100%;margin:0;font-size:20px;line-height:28px;font-weight:500}',
    '.dwf-title:focus{outline:none}',
    '.dwf-headingActions{display:flex;flex:none;align-items:center;gap:12px;white-space:nowrap}',
    '.dwf-project{position:relative;display:inline-flex;align-items:center;max-width:260px;color:var(--dsw-alias-label-tertiary)}',
    '.dwf-projectIcon,.dwf-projectChevron{position:absolute;display:flex;pointer-events:none}',
    '.dwf-projectIcon{left:10px}',
    '.dwf-projectChevron{right:10px}',
    '.dwf-projectSelect{appearance:none;-webkit-appearance:none;width:100%;max-width:260px;height:32px;box-sizing:border-box;margin:0;padding:0 28px;border:.5px solid var(--dsw-alias-border-l3);border-radius:16px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;text-overflow:ellipsis;white-space:nowrap;cursor:pointer;transition:border-color .15s}',
    '@media (hover:hover){.dwf-projectSelect:hover{border-color:var(--dsw-alias-border-l2)}}',
    '.dwf-projectSelect:focus-visible{border-color:var(--dsw-alias-state-business-primary)}',
    '.dwf-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;box-sizing:border-box;height:32px;margin:0;padding:0 12px;border:0;border-radius:16px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;font-weight:500;white-space:nowrap;cursor:pointer;transition:background-color .16s ease,color .16s ease,border-color .16s ease,box-shadow .16s ease,transform .12s cubic-bezier(0.22,1,0.36,1)}',
    '.dwf-btn:active:not(:disabled){transform:scale(.97)}',
    '.dwf-btn--sm{height:28px;padding:0 11px;font-size:12px}',
    '.dwf-btn--primary{background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary));color:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-label-on-accent));box-shadow:0 1px 2px color-mix(in srgb,var(--dsw-alias-label-primary) 10%,transparent)}',
    '@media (hover:hover){.dwf-btn--primary:hover{background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-brand-primary));box-shadow:0 4px 12px -4px color-mix(in srgb,var(--dsw-alias-label-primary) 28%,transparent)}}',
    '.dwf-btn--outline{border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base)}',
    '@media (hover:hover){.dwf-btn--outline:hover{background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l1,var(--dsw-alias-border-l2))}}',
    '.dwf-btn--ghost{color:var(--dsw-alias-label-secondary)}',
    '@media (hover:hover){.dwf-btn--ghost:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
    '.dwf-btn--danger{color:var(--dsw-alias-state-error-primary);border:.5px solid var(--dsw-alias-state-error-primary)}',
    '@media (hover:hover){.dwf-btn--danger:hover{background:var(--dsw-alias-interactive-bg-hover-danger,var(--dsw-alias-interactive-bg-hover))}}',
    '.dwf-btn--dangerSolid{background:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-label-on-accent))}',
    '.dwf-btn--icon{width:28px;height:28px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary)}',
    '@media (hover:hover){.dwf-btn--icon:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
    '.dwf-btn:disabled{opacity:.5;cursor:default;pointer-events:none}',
    '.dwf-btn[aria-busy="true"]{opacity:.7;cursor:progress}',
    '.dwf-toolbar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 12px;margin-bottom:14px}',
    '.dwf-toolbarTools{display:flex;flex-wrap:wrap;align-items:center;gap:8px}',
    '.dwf-fileInput{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none}',
    '.dwf-filters{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px}',
    '.dwf-chip{display:inline-flex;flex:none;align-items:center;height:28px;margin:0;padding:0 11px;border:0;border-radius:14px;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:13px;line-height:20px;white-space:nowrap;cursor:pointer;transition:background-color .16s ease,color .16s ease,transform .12s cubic-bezier(0.22,1,0.36,1)}',
    '.dwf-chip:active{transform:scale(.97)}',
    '@media (hover:hover){.dwf-chip:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}',
    '.dwf-chip[aria-pressed="true"],.dwf-chip[aria-pressed="true"]:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);font-weight:500}',
    '.dwf-search{display:flex;align-items:center;gap:8px;box-sizing:border-box;height:36px;margin:0 0 20px;padding:0 6px 0 11px;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-tertiary);transition:border-color .16s ease,box-shadow .18s ease}',
    '@media (hover:hover){.dwf-search:hover{border-color:var(--dsw-alias-border-l2)}}',
    '.dwf-search:focus-within{border-color:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary) 13%,transparent)}',
    '.dwf-searchIcon{display:flex;flex:none}',
    '.dwf-searchInput{flex:1;min-width:0;height:100%;margin:0;padding:0;border:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:14px}',
    '.dwf-searchInput::placeholder{color:var(--dsw-alias-label-caption)}',
    '.dwf-searchClear{flex:none}',
    '.dwf-hub-groups{display:flex;flex-direction:column;gap:26px}',
    '.dwf-hub-group{display:flex;flex-direction:column;gap:12px}',
    '.dwf-hub-groupHead{display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;font-weight:500}',
    '.dwf-hub-groupCount{display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 6px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-tertiary);font-size:11px;font-variant-numeric:tabular-nums;font-weight:500}',
    '.dwf-hub-groupLine{flex:1;min-width:24px;height:1px;background:linear-gradient(to right,var(--dsw-alias-border-l1),transparent);opacity:.85}',
    '.dwf-hub-groupBadge{display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:999px;background:var(--dsw-alias-state-business-tertiary,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-state-business-primary);font-size:11px;font-weight:500}',
    '.dwf-hub-emptyGroup{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;padding:14px 16px;border:.5px dashed var(--dsw-alias-border-l3);border-radius:12px;background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-tertiary);font-size:13px}',
    '.dwf-hub-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:14px;margin:0;padding:0;list-style:none}',
    '@keyframes dwf-hub-in{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}',
    '@keyframes dwf-pop-in{from{opacity:0;transform:scale(.96) translateY(-4px)}to{opacity:1;transform:none}}',
    '@keyframes dwf-fade-in{from{opacity:0}to{opacity:1}}',
    '@keyframes dwf-dialog-in{from{opacity:0;transform:scale(.96) translateY(8px)}to{opacity:1;transform:none}}',
    '@keyframes dwf-detail-in{from{opacity:0;transform:translateX(12px)}to{opacity:1;transform:none}}',
    '@keyframes dwf-toast-in{from{opacity:0;transform:translate(-50%,10px)}to{opacity:1;transform:translate(-50%,0)}}',
    '.dwf-hub-card{position:relative;display:flex;flex-direction:column;gap:9px;box-sizing:border-box;height:100%;padding:15px 15px 12px;border:.5px solid var(--dsw-alias-border-l3);border-radius:12px;background:var(--dsw-alias-bg-layer-1);box-shadow:0 1px 2px color-mix(in srgb,var(--dsw-alias-label-primary) 4%,transparent);overflow:hidden;animation:dwf-hub-in 240ms cubic-bezier(0.22,1,0.36,1) both;animation-delay:calc(var(--dwf-i,0) * 30ms);transition:transform 200ms cubic-bezier(0.22,1,0.36,1),box-shadow 200ms cubic-bezier(0.22,1,0.36,1),border-color 180ms ease,background-color 180ms ease}',
    '.dwf-hub-card::before{content:"";position:absolute;top:0;left:0;right:0;height:2px;background:linear-gradient(90deg,transparent 0%,color-mix(in srgb,var(--dsw-alias-label-secondary) 48%,transparent) 50%,transparent 100%);opacity:0;pointer-events:none;transition:opacity 200ms ease}',
    '.dwf-hub-card--project::before{background:linear-gradient(90deg,transparent 0%,color-mix(in srgb,var(--dsw-alias-state-business-primary) 75%,transparent) 50%,transparent 100%)}',
    '.dwf-hub-card--invalid::before{background:linear-gradient(90deg,transparent 0%,color-mix(in srgb,var(--dsw-alias-state-error-primary) 80%,transparent) 50%,transparent 100%)}',
    '@media (hover:hover){.dwf-hub-card:hover{transform:translateY(-2px);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 30%,var(--dsw-alias-border-l2));box-shadow:0 10px 22px -12px color-mix(in srgb,var(--dsw-alias-label-primary) 18%,transparent),0 2px 6px -2px color-mix(in srgb,var(--dsw-alias-label-primary) 6%,transparent)}.dwf-hub-card:hover::before,.dwf-hub-card:focus-within::before{opacity:1}.dwf-hub-card:hover .dwf-hub-cardIcon{transform:scale(1.05)}.dwf-hub-card:hover .dwf-hub-cardArrow{opacity:.72;transform:translateX(0)}}',
    '.dwf-hub-card--invalid{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 65%,var(--dsw-alias-border-l2))}',
    '@media (hover:hover){.dwf-hub-card--invalid:hover{border-color:var(--dsw-alias-state-error-primary)}}',
    '.dwf-hub-cardHead{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}',
    '.dwf-hub-cardTitleBtn{display:flex;align-items:center;gap:9px;flex:1;min-width:0;padding:0;border:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:20px;font-weight:500;text-align:left;cursor:pointer;transition:color 160ms ease}',
    '@media (hover:hover){.dwf-hub-cardTitleBtn:hover{color:var(--dsw-alias-state-business-primary)}}',
    '.dwf-hub-cardIcon{display:inline-flex;flex:none;align-items:center;justify-content:center;width:28px;height:28px;border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 6%,transparent);color:var(--dsw-alias-label-primary);transition:transform 200ms cubic-bezier(0.22,1,0.36,1),background-color 180ms ease,color 180ms ease}',
    '.dwf-hub-cardIcon--project{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 11%,transparent);color:var(--dsw-alias-state-business-primary)}',
    '.dwf-hub-cardIcon--invalid{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 11%,transparent);color:var(--dsw-alias-state-error-primary)}',
    '.dwf-hub-cardName{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.dwf-hub-cardArrow{display:inline-flex;flex:none;align-items:center;color:var(--dsw-alias-label-tertiary);opacity:0;transform:translateX(-4px);transition:opacity 180ms ease,transform 200ms cubic-bezier(0.22,1,0.36,1)}',
    '.dwf-hub-cardTitleBtn:focus-visible .dwf-hub-cardArrow{opacity:.72;transform:translateX(0)}',
    '.dwf-hub-cardDesc{display:-webkit-box;margin:0;min-height:36px;overflow:hidden;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;-webkit-box-orient:vertical;-webkit-line-clamp:2;line-clamp:2}',
    '.dwf-hub-cardDesc--error{color:var(--dsw-alias-state-error-primary)}',
    '.dwf-hub-cardArgs{display:flex;flex-wrap:wrap;align-items:center;gap:5px;min-height:22px}',
    '.dwf-hub-argChip{display:inline-flex;align-items:center;max-width:120px;height:21px;padding:0 7px;border:.5px solid var(--dsw-alias-border-l1);border-radius:6px;background:var(--dsw-alias-markdown-inline-code,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-secondary);font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;transition:border-color 150ms ease}',
    '.dwf-hub-moreArgs{display:inline-flex;align-items:center;height:21px;padding:0 6px;border-radius:6px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 4%,transparent);color:var(--dsw-alias-label-tertiary);font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:11px;cursor:default}',
    '.dwf-hub-cardFoot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:auto;padding-top:9px;border-top:.5px solid var(--dsw-alias-border-l1)}',
    '.dwf-hub-cardActions{display:flex;align-items:center;gap:6px;flex:none}',
    '.dwf-hub-runBtn svg{transition:transform 180ms cubic-bezier(0.22,1,0.36,1)}',
    '@media (hover:hover){.dwf-hub-runBtn:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 9%,var(--dsw-alias-bg-base));border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 42%,var(--dsw-alias-border-l2));color:var(--dsw-alias-state-business-primary)}.dwf-hub-runBtn:hover:not(:disabled) svg{transform:translateX(1.5px)}}',
    '.dwf-lastRun{display:inline-flex;align-items:center;gap:6px;min-width:0;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.dwf-lastRun .dwf-dot{position:relative}',
    '.dwf-lastRun--completed{color:var(--dsw-alias-state-success-primary)}',
    '.dwf-lastRun--failed{color:var(--dsw-alias-state-error-primary)}',
    '.dwf-lastRun--running{color:var(--dsw-alias-state-warn-primary)}',
    '.dwf-lastRun--running .dwf-dot::after{content:"";position:absolute;inset:-3px;border-radius:50%;background:currentColor;opacity:.28;animation:dwf-rc-beat 1.6s ease-out infinite}',
    '.dwf-lastRun--cancelled{color:var(--dsw-alias-label-tertiary)}',
    '.dwf-menuWrap{position:relative;display:inline-flex;flex:none}',
    '.dwf-menuBtn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:.5px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font:inherit;cursor:pointer;transition:background-color .16s ease,color .16s ease,border-color .16s ease,transform .12s cubic-bezier(0.22,1,0.36,1)}',
    '.dwf-menuBtn:active{transform:scale(.94)}',
    '.dwf-menuBtn[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
    '@media (hover:hover){.dwf-menuBtn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
    '.dwf-menu{position:fixed;z-index:1250;min-width:196px;max-width:260px;padding:4px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-specific-menu,var(--dsw-alias-bg-layer-1));backdrop-filter:var(--dsw-menu-backdrop-filter,none);box-shadow:var(--dsw-elevation-prominent);display:flex;flex-direction:column;gap:2px;transform-origin:top right;animation:dwf-pop-in 150ms cubic-bezier(0.22,1,0.36,1) both}',
    '.dwf-menuItem{display:flex;align-items:center;gap:8px;width:100%;box-sizing:border-box;padding:6px 10px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px;text-align:left;cursor:pointer;transition:background-color .14s ease,color .14s ease}',
    '@media (hover:hover){.dwf-menuItem:hover{background:var(--dsw-alias-interactive-bg-hover)}}',
    '.dwf-menuItem--danger{color:var(--dsw-alias-state-error-primary)}',
    '.dwf-menuItem--danger:hover{background:var(--dsw-alias-interactive-bg-hover-danger,var(--dsw-alias-interactive-bg-hover))}',
    '.dwf-menuSep{height:1px;margin:2px 4px;background:var(--dsw-alias-border-l1)}',
    '.dwf-tag{display:inline-flex;flex:none;align-items:center;height:18px;padding:0 6px;border-radius:var(--dsw-radius-xs,var(--dsw-radius-sm));background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px;font-weight:500;white-space:nowrap}',
    '.dwf-tag--project{background:var(--dsw-alias-state-business-tertiary,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-state-business-primary)}',
    '.dwf-tag--invalid{background:var(--dsw-alias-interactive-bg-hover-danger,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-state-error-primary)}',
    '.dwf-provenance{display:inline-flex;align-items:center;height:18px;padding:0 6px;border:.5px solid var(--dsw-alias-border-l2);border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px;white-space:nowrap}',
    '.dwf-seg{display:inline-flex;align-items:center;gap:2px;padding:2px;border:.5px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-interactive-bg-hover))}',
    '.dwf-segBtn{display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 10px;border:0;border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap;transition:background-color .16s ease,color .16s ease,box-shadow .16s ease}',
    '.dwf-segBtn[aria-selected="true"],.dwf-segBtn[aria-pressed="true"]{background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-weight:500;box-shadow:var(--dsw-elevation-panel)}',
    '.dwf-state{display:flex;flex-direction:column;align-items:center;padding:48px 20px;text-align:center;color:var(--dsw-alias-label-tertiary);font-size:14px}',
    '.dwf-stateBody{display:flex;flex-direction:column;align-items:center;max-width:100%}',
    '.dwf-stateIcon{margin-bottom:12px;color:var(--dsw-alias-label-caption)}',
    '.dwf-stateTitle{margin:0 0 8px;color:var(--dsw-alias-label-tertiary);font-size:14px;line-height:1.6;font-weight:400}',
    '.dwf-stateBody p{max-width:44em;margin:0}',
    '.dwf-stateBody p+p{margin-top:4px}',
    '.dwf-stateDetail{color:var(--dsw-alias-label-secondary);white-space:pre-wrap;overflow-wrap:anywhere}',
    '.dwf-state .dwf-btn{margin-top:16px}',
    '.dwf-inlineState{display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:20px}',
    '.dwf-spinner{display:inline-block;flex:none;width:14px;height:14px;box-sizing:border-box;border:2px solid var(--dsw-alias-border-l3);border-top-color:currentColor;border-radius:50%;animation:dwf-spin .8s linear infinite}',
    '.dwf-state .dwf-spinner{width:20px;height:20px}',
    '@keyframes dwf-spin{to{transform:rotate(360deg)}}',
    '.dwf-errorBox{display:flex;flex-wrap:wrap;align-items:flex-start;gap:9px;margin:0 0 20px;padding:12px 14px;border-radius:10px;background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-secondary);font-size:12px;line-height:20px}',
    '.dwf-errorBox--compact{padding:8px 10px;margin-bottom:12px}',
    '.dwf-errorBoxIcon{display:flex;flex:none;color:var(--dsw-alias-state-error-primary)}',
    '.dwf-errorBoxBody{flex:1;min-width:0}',
    '.dwf-errorBox p{margin:0}',
    '.dwf-errorBoxTitle{color:var(--dsw-alias-label-primary);font-weight:500}',
    '.dwf-errorBoxText{white-space:pre-wrap;overflow-wrap:anywhere}',
    '.dwf-errorBoxCode{margin-left:6px;color:var(--dsw-alias-label-tertiary)}',
    '.dwf-errorBox .dwf-btn{margin-left:auto}',
    '.dwf-notice{display:flex;align-items:flex-start;gap:9px;margin:0 0 20px;padding:12px 14px;border-radius:10px;background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-secondary);font-size:12px;line-height:20px}',
    '.dwf-noticeIcon{display:flex;flex:none;color:var(--dsw-alias-label-tertiary)}',
    '.dwf-noticeBody{flex:1;min-width:0}',
    '.dwf-notice p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}',
    '.dwf-notice p+p{margin-top:2px}',
    '.dwf-noticeTitle{color:var(--dsw-alias-label-primary);font-weight:500}',
    '.dwf-detail{--dwf-gutter:24px;display:flex;flex:1 1 100%;flex-direction:column;min-width:0;min-height:0;background:var(--dsw-alias-bg-base);animation:dwf-detail-in 220ms cubic-bezier(0.22,1,0.36,1) both}',
    '.dwf-detail:focus{outline:none}',
    '.dwf-detailBar{display:flex;flex-shrink:0;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;min-height:48px;padding:6px var(--dwf-gutter);border-bottom:.5px solid var(--dsw-alias-border-l3)}',
    '.dwf-detailName{display:flex;flex:1;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}',
    '.dwf-detailName h2{min-width:0;margin:0;padding:2px 0;font-size:18px;line-height:26px;font-weight:500;overflow-wrap:anywhere}',
    '.dwf-breadcrumbBtn{display:inline-flex;align-items:center;gap:4px;padding:2px 6px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;cursor:pointer}',
    '@media (hover:hover){.dwf-breadcrumbBtn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
    '.dwf-breadcrumbSep{color:var(--dsw-alias-label-tertiary)}',
    '.dwf-detailActions{display:flex;flex:none;flex-wrap:wrap;align-items:center;gap:6px}',
    '.dwf-detailScroll{flex:1;min-height:0;overflow:auto;padding:20px var(--dwf-gutter) 28px;scrollbar-gutter:stable}',
    '.dwf-section{margin:0 0 20px}',
    '.dwf-section p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}',
    '.dwf-sectionTitle{display:flex;align-items:center;gap:8px;margin:0 0 8px;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px;font-weight:500}',
    '.dwf-sectionTitle--sub{margin-top:12px}',
    '.dwf-count{color:var(--dsw-alias-label-tertiary);font-weight:400}',
    '.dwf-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0 0 20px}',
    '.dwf-meta{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 16px;margin:0;font-size:13px;line-height:20px}',
    '.dwf-meta dt{color:var(--dsw-alias-label-tertiary)}',
    '.dwf-meta dd{min-width:0;margin:0;overflow-wrap:anywhere}',
    '.dwf-code{padding:0 4px;border-radius:var(--dsw-radius-xs,var(--dsw-radius-sm));background:var(--dsw-alias-markdown-inline-code,var(--dsw-alias-interactive-bg-hover));font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:12px}',
    '.dwf-tableWrap{overflow-x:auto}',
    '.dwf-table{width:100%;border-collapse:collapse;font-size:13px;line-height:20px}',
    '.dwf-table th{padding:6px 8px;border-bottom:.5px solid var(--dsw-alias-border-l3);color:var(--dsw-alias-label-tertiary);font-weight:500;text-align:left;white-space:nowrap}',
    '.dwf-table td{padding:6px 8px;border-bottom:.5px solid var(--dsw-alias-border-l1);vertical-align:top;overflow-wrap:anywhere}',
    '.dwf-table tr:last-child td{border-bottom:0}',
    '.dwf-table .dwf-code{padding:0;background:transparent}',
    '.dwf-optional{color:var(--dsw-alias-label-tertiary)}',
    '.dwf-script{margin:0;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-markdown-code-block,var(--dsw-alias-bg-layer-1));overflow:hidden}',
    '.dwf-scriptBar{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 6px 4px 12px;border-bottom:.5px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:20px}',
    '.dwf-script pre{max-height:360px;margin:0;padding:12px;overflow:auto;color:var(--dsw-alias-label-primary);font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:12px;line-height:20px;white-space:pre;tab-size:2}',
    '.dwf-scriptHint{margin:-12px 0 20px;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:20px}',
    '.dwf-status{display:inline-flex;align-items:center;gap:6px;font-weight:500;white-space:nowrap}',
    '.dwf-dot{flex:none;width:6px;height:6px;border-radius:50%;background:currentColor}',
    '.dwf-status--running{color:var(--dsw-alias-state-warn-primary)}',
    '.dwf-status--completed{color:var(--dsw-alias-state-success-primary)}',
    '.dwf-status--failed{color:var(--dsw-alias-state-error-primary)}',
    '.dwf-status--cancelled,.dwf-status--unknown{color:var(--dsw-alias-label-tertiary)}',
    '.dwf-status--running .dwf-dot{animation:dwf-pulse 1.2s ease-in-out infinite}',
    '@keyframes dwf-pulse{50%{opacity:.35}}',
    '.dwf-args{display:inline-block;max-width:260px;overflow:hidden;text-overflow:ellipsis;vertical-align:top;white-space:nowrap}',
    '.dwf-runTime{white-space:nowrap}',
    '.dwf-runRow{cursor:pointer}',
    '@media (hover:hover){.dwf-runRow:hover td{background:var(--dsw-alias-interactive-bg-hover)}}',
    '.dwf-runRow--open td,.dwf-runRow--open:hover td{background:var(--dsw-alias-interactive-bg-hover)}',
    '.dwf-runLink{display:block;margin:-6px -8px;padding:6px 8px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}',
    '.dwf-runRelative{margin-left:6px;color:var(--dsw-alias-label-tertiary)}',
    '.dwf-summary{margin-top:2px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:20px}',
    '.dwf-summary p{display:-webkit-box;margin:0;overflow:hidden;white-space:pre-wrap;overflow-wrap:anywhere;-webkit-box-orient:vertical;-webkit-line-clamp:2;line-clamp:2}',
    '.dwf-summary--open p{display:block;-webkit-line-clamp:none;line-clamp:none}',
    '.dwf-summaryToggle{margin:2px 0 0 -6px;padding:1px 6px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:20px;cursor:pointer}',
    '@media (hover:hover){.dwf-summaryToggle:hover{background:var(--dsw-alias-interactive-bg-hover)}}',
    '.dwf-overlay{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;box-sizing:border-box;padding:20px;background:var(--dsw-alias-bg-mask-1,var(--dsw-alias-border-l3));-webkit-app-region:no-drag;animation:dwf-fade-in 160ms ease-out both}',
    '.dwf-dialog{display:flex;flex-direction:column;width:min(520px,100%);max-height:calc(100vh - 40px);box-sizing:border-box;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family);font-size:14px;line-height:1.6;outline:none;animation:dwf-dialog-in 180ms cubic-bezier(0.22,1,0.36,1) both}',
    '.dwf-dialogHeader{display:flex;flex-shrink:0;align-items:flex-start;gap:12px;padding:20px 16px 0 24px}',
    '.dwf-dialogHeading{flex:1;min-width:0}',
    '.dwf-dialogTitle{margin:0;font-size:20px;line-height:28px;font-weight:500;overflow-wrap:anywhere}',
    '.dwf-dialogIntro{margin:4px 0 0;color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:20px}',
    '.dwf-dialogBody{flex:1;min-height:0;padding:16px 24px;overflow:auto}',
    '.dwf-dialogFooter{display:flex;flex-shrink:0;flex-wrap:wrap;justify-content:flex-end;gap:8px;padding:16px 24px 20px}',
    '.dwf-dialog .dwf-errorBox{margin:0 0 16px}',
    '.dwf-field{display:grid;gap:6px;margin:0 0 16px}',
    '.dwf-label{display:flex;align-items:baseline;gap:6px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px;font-weight:500}',
    '.dwf-labelType{color:var(--dsw-alias-label-tertiary);font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:12px;font-weight:400}',
    '.dwf-required{color:var(--dsw-alias-state-error-primary)}',
    '.dwf-input{box-sizing:border-box;width:100%;max-width:100%;margin:0;padding:5px 10px;border:.5px solid var(--dsw-alias-border-l3);border-radius:10px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:22px;transition:border-color .15s}',
    '@media (hover:hover){.dwf-input:hover{border-color:var(--dsw-alias-border-l2)}}',
    '.dwf-input:focus{border-color:var(--dsw-alias-state-business-primary);outline:none}',
    '.dwf-input::placeholder{color:var(--dsw-alias-label-caption)}',
    '.dwf-input[aria-invalid="true"]{border-color:var(--dsw-alias-state-error-primary)}',
    'textarea.dwf-input{display:block;min-height:112px;max-height:320px;line-height:24px;resize:vertical}',
    'select.dwf-input{cursor:pointer}',
    '.dwf-fieldError,.dwf-formAlert{margin:0;color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:20px}',
    '.dwf-formAlert{margin:0 0 12px}',
    '.dwf-hint{margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:20px}',
    '.dwf-deletePath{display:block;margin:0;padding:10px 12px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-markdown-code-block,var(--dsw-alias-bg-layer-1));font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:12px;line-height:20px;overflow-wrap:anywhere}',
    '.dwf-toast{position:fixed;left:50%;bottom:24px;z-index:1350;display:flex;align-items:center;gap:10px;box-sizing:border-box;max-width:calc(100% - 48px);padding:8px 8px 8px 14px;border-radius:16px;background:var(--dsw-alias-toast-bg,var(--dsw-alias-label-primary));color:var(--dsw-alias-toast-label,var(--dsw-alias-bg-base));font-size:13px;line-height:20px;box-shadow:var(--dsw-elevation-prominent);transform:translateX(-50%);animation:dwf-toast-in 200ms cubic-bezier(0.22,1,0.36,1) both}',
    '.dwf-toast--error{background:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-label-on-accent))}',
    '.dwf-toastText{min-width:0;white-space:pre-wrap;overflow-wrap:anywhere}',
    '.dwf-toast .dwf-btn--icon{color:inherit}',
    '.dwf-runActions{display:flex;flex-wrap:wrap;gap:2px}',
    '.dwf-scriptTools{display:flex;flex-shrink:0;align-items:center;gap:2px}',
    '.dwf-metaForm{margin:0 0 20px}',
    '.dwf-metaBar{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0 0 16px;padding:10px 12px;border-radius:10px;background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px}',
    '.dwf-metaBarText{flex:1;min-width:0}',
    '.dwf-metaForm .dwf-field{margin:0 0 12px}',
    '.dwf-metaForm .dwf-label{margin:0 0 6px}',
    '.dwf-argEdit td{padding:4px 4px}',
    '.dwf-argEdit .dwf-input{padding:3px 8px;border-radius:8px;line-height:20px;font-size:13px}',
    '.dwf-argEdit textarea.dwf-input{display:block;min-height:0;max-height:120px;width:140px;margin:0;padding:3px 8px;border-radius:8px;line-height:18px;resize:vertical}',
    '.dwf-argEdit .dwf-code{margin-top:4px}',
    '.dwf-briefPreview{display:block;margin:0 0 16px;padding:8px 10px;border-radius:var(--dsw-radius-xs,var(--dsw-radius-sm));background:var(--dsw-alias-markdown-code-block,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-secondary);font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:12px;line-height:18px;white-space:pre-wrap;overflow-wrap:anywhere}',
    '.dwf-input--code{min-height:84px;font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:13px;line-height:20px}',
    '.dwf-rc{position:relative;box-sizing:border-box;display:flex;flex-direction:column;gap:4px;max-width:100%;margin:6px 0;padding:6px 14px 8px;border:1px solid var(--dsw-alias-border-l3);border-radius:12px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family);font-size:13px;line-height:20px}',
    '.dwf-rc :focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
    '.dwf-rc-head{display:flex;align-items:center;gap:8px;min-width:0;margin:-2px -6px 0;padding:2px 6px;border-radius:var(--dsw-radius-sm);font-size:14px;cursor:pointer}',
    '@media (hover:hover){.dwf-rc-head:hover{background:var(--dsw-alias-interactive-bg-hover)}}',
    '.dwf-rc-status-icon{position:relative;flex:none;box-sizing:border-box;width:8px;height:8px;border:1.5px solid var(--dsw-alias-label-tertiary);border-radius:50%;background:transparent}',
    '.dwf-rc-status-icon::before,.dwf-rc-status-icon::after{content:"";position:absolute;inset:-3px;border-radius:50%;opacity:0;pointer-events:none}',
    '.dwf-rc[data-run-status=running] .dwf-rc-status-icon{border:0;background:var(--dsw-alias-state-warn-primary)}',
    '.dwf-rc[data-run-status=running] .dwf-rc-status-icon::before{background:var(--dsw-alias-state-warn-primary);opacity:.2}',
    '.dwf-rc[data-run-status=running] .dwf-rc-status-icon::after{background:var(--dsw-alias-state-warn-primary);opacity:.2;animation:dwf-rc-beat 1.6s ease-out infinite}',
    '.dwf-rc[data-run-status=completed] .dwf-rc-status-icon{border:0;background:var(--dsw-alias-state-success-primary)}',
    '.dwf-rc[data-run-status=failed] .dwf-rc-status-icon{border:0;background:var(--dsw-alias-state-error-primary)}',
    '.dwf-rc[data-run-status=failed] .dwf-rc-status-icon::before{background:var(--dsw-alias-state-error-primary);opacity:.3;inset:-2px}',
    '.dwf-rc[data-run-status=cancelled] .dwf-rc-status-icon,.dwf-rc[data-run-status=interrupted] .dwf-rc-status-icon,.dwf-rc[data-run-status=stopped] .dwf-rc-status-icon{border:1.5px solid var(--dsw-alias-label-secondary);background:transparent}',
    '.dwf-rc[data-run-status=cancelled] .dwf-rc-status-icon::before,.dwf-rc[data-run-status=interrupted] .dwf-rc-status-icon::before,.dwf-rc[data-run-status=stopped] .dwf-rc-status-icon::before{inset:auto;top:50%;left:50%;width:3px;height:3px;margin:-1.5px 0 0 -1.5px;border-radius:0.5px;background:var(--dsw-alias-label-secondary);opacity:1}',
    '.dwf-rc-status{flex:none;color:var(--dsw-alias-label-secondary);font-size:12px}',
    '.dwf-rc[data-run-status=running] .dwf-rc-status{color:var(--dsw-alias-state-warn-primary)}',
    '.dwf-rc[data-run-status=completed] .dwf-rc-status{color:var(--dsw-alias-state-success-primary)}',
    '.dwf-rc[data-run-status=failed] .dwf-rc-status{color:var(--dsw-alias-state-error-primary)}',
    '.dwf-rc[data-run-status=cancelled] .dwf-rc-status,.dwf-rc[data-run-status=interrupted] .dwf-rc-status,.dwf-rc[data-run-status=stopped] .dwf-rc-status{color:var(--dsw-alias-label-tertiary)}',
    '.dwf-rc-name{flex:1 1 auto;min-width:20px;overflow:hidden;font-weight:500;color:var(--dsw-alias-label-secondary);text-overflow:ellipsis;white-space:nowrap}',
    '.dwf-rc-counts{flex:none;margin-left:auto;padding-left:8px;color:var(--dsw-alias-label-tertiary);font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}',
    '.dwf-rc-script{display:inline-flex;flex:none;align-items:center;gap:4px;height:24px;margin:0;padding:0 8px 0 7px;border:.5px solid var(--dsw-alias-border-l3);border-radius:12px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;white-space:nowrap;cursor:pointer;transition:background-color .15s,color .15s,border-color .15s}',
    '@media (hover:hover){.dwf-rc-script:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
    '.dwf-rc-script[aria-pressed=true]{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}',
    '.dwf-rc-toggle{display:inline-flex;flex:none;align-items:center;justify-content:center;width:24px;height:24px;margin:0 -6px 0 0;padding:0;border:0;border-radius:var(--dsw-radius-xs,var(--dsw-radius-sm));background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;transition:background-color .15s,color .15s}',
    '@media (hover:hover){.dwf-rc-toggle:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
    '.dwf-rc-chevron{transition:transform .15s}',
    '.dwf-rc-toggle[aria-expanded=true] .dwf-rc-chevron{transform:rotate(180deg)}',
    '.dwf-rc-body{margin-top:0}',
    '.dwf-rc:not([data-open]) .dwf-rc-body{margin-top:0}',
    '.dwf-rc-frame{min-width:0;max-width:100%}',
    '.dwf-rc-scroll{position:relative;min-width:0;max-width:100%}',
    '.dwf-rc-track{position:relative;box-sizing:border-box;max-width:100%;overflow-x:auto;overflow-y:hidden;overscroll-behavior-x:contain;padding:0;scrollbar-width:none;mask-repeat:no-repeat;-webkit-mask-repeat:no-repeat}',
    '.dwf-rc-track::-webkit-scrollbar{display:none}',
    '.dwf-rc-track[data-fade~="left"]{-webkit-mask-image:linear-gradient(to right,transparent,currentColor 40px);mask-image:linear-gradient(to right,transparent,currentColor 40px)}',
    '.dwf-rc-track[data-fade~="right"]{-webkit-mask-image:linear-gradient(to right,currentColor calc(100% - 40px),transparent);mask-image:linear-gradient(to right,currentColor calc(100% - 40px),transparent)}',
    '.dwf-rc-track[data-fade~="left"][data-fade~="right"]{-webkit-mask-image:linear-gradient(to right,transparent,currentColor 40px,currentColor calc(100% - 40px),transparent);mask-image:linear-gradient(to right,transparent,currentColor 40px,currentColor calc(100% - 40px),transparent)}',
    '.dwf-rc-plot{position:relative;flex:none;transition:height 320ms cubic-bezier(0.22,0.61,0.36,1)}',
    '.dwf-rc-arcs{position:absolute;top:0;left:0;overflow:visible;pointer-events:none}',
    '.dwf-rc-arc{fill:none;stroke:var(--dsw-alias-label-primary);stroke-width:1;stroke-opacity:.3}',
    '.dwf-rc-arc[data-ink=strong]{stroke-opacity:.55}',
    '.dwf-rc-draw{stroke-dasharray:1;animation:dwf-rc-draw 420ms cubic-bezier(0.22,0.61,0.36,1) backwards}',
    '.dwf-rc-lit{fill:none;stroke:var(--dsw-alias-state-business-primary);stroke-width:1.5;stroke-opacity:.55;pointer-events:none}',
    '.dwf-rc-march{fill:none;stroke:var(--dsw-alias-state-warn-primary);stroke-width:1.5;stroke-dasharray:4 4;animation:dwf-rc-march .9s linear infinite;pointer-events:none}',
    '@keyframes dwf-rc-march{to{stroke-dashoffset:-8}}',
    '.dwf-rc-link{flex:1 1 auto;box-sizing:border-box;height:0;min-width:12px;margin:0 -6px 0 10px;border-top:1px solid var(--dsw-alias-label-primary);opacity:.3;pointer-events:none}',
    '.dwf-rc-link[data-deep]{opacity:.55}',
    '.dwf-rc-link[data-parallel]{border-top-style:dashed}',
    '.dwf-rc-link[data-lit]{opacity:0}',
    '.dwf-rc-stub{flex:none;box-sizing:border-box;height:0;width:40px;margin-left:10px;border-top:1px dashed var(--dsw-alias-label-primary);opacity:.3;pointer-events:none;-webkit-mask-image:linear-gradient(to right,currentColor,transparent);mask-image:linear-gradient(to right,currentColor,transparent)}',
    '.dwf-rc-col{position:absolute;box-sizing:border-box}',
    '.dwf-rc-node{display:flex;align-items:center;gap:8px;box-sizing:border-box;height:24px;width:100%;min-width:0}',
    '.dwf-rc-station{display:flex;flex:0 1 auto;align-items:center;gap:6px;min-width:0}',
    '.dwf-rc-lamp{position:relative;flex:none;box-sizing:border-box;width:10px;height:10px;margin:0 12px;border:1.5px solid var(--dsw-alias-label-tertiary);border-radius:50%;background:transparent}',
    '.dwf-rc-lamp::after{content:"";position:absolute;inset:-3px;border-radius:50%;opacity:0;pointer-events:none}',
    '.dwf-rc-lamp::before{content:"";position:absolute;inset:-3px;border-radius:50%;background:var(--dsw-alias-state-warn-primary);opacity:0;pointer-events:none}',
    '.dwf-rc-col[data-status=completed] .dwf-rc-lamp{border:0;background:var(--dsw-alias-state-success-primary)}',
    '.dwf-rc-col[data-status=running] .dwf-rc-lamp{border:0;background:var(--dsw-alias-state-warn-primary);animation:dwf-rc-lamp-beat 1.6s ease-out infinite}',
    '.dwf-rc-col[data-status=running] .dwf-rc-lamp::before{opacity:.2}',
    '.dwf-rc-col[data-status=running] .dwf-rc-lamp::after{background:var(--dsw-alias-state-warn-primary);opacity:.2;animation:dwf-rc-beat 1.6s ease-out infinite}',
    '.dwf-rc-col[data-status=failed] .dwf-rc-lamp{border:0;background:var(--dsw-alias-state-error-primary)}',
    '.dwf-rc-col[data-status=failed] .dwf-rc-lamp::after{background:var(--dsw-alias-state-error-primary);opacity:.3;inset:-2px}',
    '.dwf-rc-col[data-status=stopped] .dwf-rc-lamp,.dwf-rc-col[data-status=cancelled] .dwf-rc-lamp,.dwf-rc-col[data-status=interrupted] .dwf-rc-lamp{border:1.5px solid var(--dsw-alias-label-secondary);background:transparent}',
    '.dwf-rc-col[data-status=stopped] .dwf-rc-lamp::before,.dwf-rc-col[data-status=cancelled] .dwf-rc-lamp::before,.dwf-rc-col[data-status=interrupted] .dwf-rc-lamp::before{inset:auto;top:50%;left:50%;width:4px;height:4px;margin:-2px 0 0 -2px;border-radius:1px;background:var(--dsw-alias-label-secondary);opacity:1}',
    '.dwf-rc-phase-name{flex:0 1 auto;min-width:0;max-width:100%;overflow:hidden;font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary);text-overflow:ellipsis;white-space:nowrap}',
    '.dwf-rc-col[data-status=pending] .dwf-rc-phase-name,.dwf-rc-col[data-status=stopped] .dwf-rc-phase-name{color:var(--dsw-alias-label-secondary)}',
    '.dwf-rc-col[data-folded] .dwf-rc-node{opacity:0;visibility:hidden}',
    '.dwf-rc-phase-count,.dwf-rc-phase-rounds{display:inline-flex;flex:none;align-items:center;gap:2px;color:var(--dsw-alias-label-tertiary);font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:10px;line-height:14px;font-variant-numeric:tabular-nums;white-space:nowrap}',
    '.dwf-rc-stack{position:absolute;left:0;display:flex;flex-direction:column;align-items:flex-start;gap:6px;width:168px;min-width:0}',
    '.dwf-rc-chip-wrap{position:relative;display:inline-flex;align-items:center;box-sizing:border-box;max-width:100%;height:32px;border:.5px solid transparent;border-radius:16px;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-interactive-bg-hover));transition:background-color .16s cubic-bezier(0.22,0.61,0.36,1),transform .12s cubic-bezier(0.22,0.61,0.36,1)}',
    '.dwf-rc-chip-wrap:active,.dwf-rc-chip:active{transform:scale(.985)}',
    '@media (hover:hover){.dwf-rc-chip-wrap:hover{background:var(--dsw-alias-interactive-bg-hover)}}',
    '.dwf-rc-chip-wrap[data-selected]{border-color:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 1px var(--dsw-alias-state-business-primary)}',
    '.dwf-rc-chip{display:inline-flex;flex:0 1 auto;align-items:center;gap:8px;min-width:0;height:100%;margin:0;padding:0 32px 0 8px;border:0;border-radius:16px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px;text-align:left;cursor:pointer;transition:transform .12s cubic-bezier(0.22,0.61,0.36,1)}',
    '.dwf-rc-chip-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary)}',
    '.dwf-rc-chip-wrap[data-status=pending] .dwf-rc-chip-name,.dwf-rc-chip-wrap[data-status=cancelled] .dwf-rc-chip-name,.dwf-rc-chip-wrap[data-status=interrupted] .dwf-rc-chip-name,.dwf-rc-chip-wrap[data-status=stopped] .dwf-rc-chip-name{color:var(--dsw-alias-label-secondary)}',
    '.dwf-rc-tail{position:absolute;top:50%;right:10px;display:inline-flex;width:14px;height:14px;margin-top:-7px;pointer-events:none}',
    '.dwf-rc-chip-state,.dwf-rc-chip-go{position:absolute;inset:0;display:inline-flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-tertiary);transition:opacity .16s cubic-bezier(0.22,0.61,0.36,1),transform .16s cubic-bezier(0.22,0.61,0.36,1)}',
    '.dwf-rc-chip-wrap[data-status=running] .dwf-rc-chip-state{color:var(--dsw-alias-label-secondary)}',
    '.dwf-rc-chip-wrap[data-status=failed] .dwf-rc-chip-state{color:var(--dsw-alias-state-error-primary)}',
    '.dwf-rc-chip-wrap[data-status=cancelled] .dwf-rc-chip-state,.dwf-rc-chip-wrap[data-status=interrupted] .dwf-rc-chip-state,.dwf-rc-chip-wrap[data-status=stopped] .dwf-rc-chip-state{color:var(--dsw-alias-label-tertiary)}',
    '.dwf-rc-chip-go{opacity:0;transform:scale(.6)}',
    '.dwf-rc-chip:focus-visible .dwf-rc-chip-state{opacity:0;transform:scale(.6)}',
    '.dwf-rc-chip:focus-visible .dwf-rc-chip-go{opacity:1;transform:none}',
    '.dwf-rc-spin{transform-origin:center;animation:dwf-rc-spin .9s linear infinite}',
    '.dwf-rc-stop{position:absolute;top:50%;right:6px;display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;width:20px;height:20px;margin:-10px 0 0;padding:0;border:.5px solid var(--dsw-alias-border-l2);border-radius:50%;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);cursor:pointer;transition:background-color .15s,color .15s,border-color .15s}',
    '@media (hover:hover){.dwf-rc-stop:hover{background:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-label-on-color,var(--dsw-alias-label-on-accent))}}',
    '@media (hover:hover){.dwf-rc-stop{opacity:0;pointer-events:none}.dwf-rc-chip-wrap:hover .dwf-rc-stop,.dwf-rc-stop:focus-visible{opacity:1;pointer-events:auto}.dwf-rc-chip-wrap:hover .dwf-rc-chip-state{opacity:0;transform:scale(.6)}.dwf-rc-chip-wrap:hover .dwf-rc-chip-go{opacity:1;transform:none}.dwf-rc-chip-wrap[data-stoppable]:hover .dwf-rc-chip-go{opacity:0}}',
    '.dwf-rc-stop[aria-busy=true]{opacity:.5;cursor:progress}',
    '.dwf-rc-avatar{position:relative;display:inline-flex;flex:none;align-items:center;justify-content:center;gap:3px;box-sizing:border-box;width:16px;height:16px;border-radius:6px;background:var(--dsw-alias-state-idle-primary,var(--dsw-alias-label-tertiary));color:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-label-on-accent))}',
    '.dwf-rc-avatar[data-tone="0"]{background:var(--dsw-alias-state-business-primary)}',
    '.dwf-rc-avatar[data-tone="1"]{background:var(--dsw-alias-state-success-primary)}',
    '.dwf-rc-avatar[data-tone="2"]{background:var(--dsw-alias-state-warn-primary)}',
    '.dwf-rc-avatar[data-tone="3"]{background:var(--dsw-alias-state-done-primary,var(--dsw-alias-brand-primary))}',
    '.dwf-rc-avatar[data-tone="4"]{background:var(--dsw-alias-json-tree-property,var(--dsw-alias-state-business-primary))}',
    '.dwf-rc-avatar[data-tone="5"]{background:var(--dsw-alias-chart-messages,var(--dsw-alias-state-success-primary))}',
    '.dwf-rc-avatar[data-tone="6"]{background:var(--dsw-alias-state-success-secondary,var(--dsw-alias-state-success-primary))}',
    '.dwf-rc-avatar[data-tone="7"]{background:var(--dsw-alias-json-tree-keyword,var(--dsw-alias-brand-primary))}',
    '.dwf-rc-avatar[data-tone="8"]{background:var(--dsw-alias-state-warn-secondary,var(--dsw-alias-state-warn-primary))}',
    '.dwf-rc-avatar[data-tone="0"],.dwf-rc-avatar[data-tone="3"],.dwf-rc-avatar[data-tone="4"],.dwf-rc-avatar[data-tone="7"]{color:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-label-on-accent))}',
    '.dwf-rc-avatar[data-face=stopped]{opacity:.78}',
    '.dwf-rc-eye{position:relative;display:inline-block;flex:none;width:2.5px;height:3.5px;border-radius:1.25px;background:currentColor;transform-origin:center}',
    '.dwf-rc-avatar[data-face=running] .dwf-rc-eye{animation:dwf-rc-blink 2.4s ease-in-out infinite}',
    '.dwf-rc-avatar[data-face=failed] .dwf-rc-eye{background:transparent}',
    '.dwf-rc-eye::before,.dwf-rc-eye::after{content:"";position:absolute;top:1.1px;left:-1px;width:4.5px;height:1.25px;border-radius:1px;background:currentColor;opacity:0}',
    '.dwf-rc-avatar[data-face=failed] .dwf-rc-eye::before,.dwf-rc-avatar[data-face=failed] .dwf-rc-eye::after{opacity:1}',
    '.dwf-rc-avatar[data-face=failed] .dwf-rc-eye::before{transform:rotate(45deg)}',
    '.dwf-rc-avatar[data-face=failed] .dwf-rc-eye::after{transform:rotate(-45deg)}',
    '.dwf-rc-badge{position:absolute;left:-3px;bottom:-3px;display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;width:9px;height:9px;border-radius:50%;background:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-label-on-color,var(--dsw-alias-label-on-accent));box-shadow:0 0 0 1.5px var(--dsw-alias-bg-layer-1)}',
    '.dwf-rc-avatar--mini{width:16px;height:16px;border-radius:6px;gap:3px}',
    '.dwf-rc-avatar--mini .dwf-rc-eye{width:2px;height:3px}',
    '.dwf-rc-avatar--mini .dwf-rc-eye::before,.dwf-rc-avatar--mini .dwf-rc-eye::after{top:1px;left:-1px;width:4px;height:1px}',
    '.dwf-rc-avatar--mini .dwf-rc-badge{display:none}',
    '.dwf-rc-more{position:relative;display:inline-flex;align-items:center;gap:8px;box-sizing:border-box;max-width:100%;height:32px;margin:0;padding:0 10px 0 8px;border:0;border-radius:16px;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;white-space:nowrap;cursor:pointer;transition:background-color .16s cubic-bezier(0.22,0.61,0.36,1),transform .12s cubic-bezier(0.22,0.61,0.36,1)}',
    '@media (hover:hover){.dwf-rc-more:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
    '.dwf-rc-more:active{transform:scale(.985)}',
    '.dwf-rc-more-label{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary)}',
    '.dwf-rc-more-faces{display:inline-flex;flex:none;flex-direction:row-reverse;align-items:center}',
    '.dwf-rc-more-faces .dwf-rc-avatar{box-shadow:0 0 0 1.5px var(--dsw-alias-bg-layer-1);transition:margin-left .16s cubic-bezier(0.22,0.61,0.36,1)}',
    '.dwf-rc-more-faces .dwf-rc-avatar+.dwf-rc-avatar{margin-left:-5px}',
    '.dwf-rc-more:hover .dwf-rc-more-faces .dwf-rc-avatar+.dwf-rc-avatar,.dwf-rc-more:focus-visible .dwf-rc-more-faces .dwf-rc-avatar+.dwf-rc-avatar{margin-left:-2px}',
    '.dwf-rc-more-failed{display:inline-flex;flex:none;align-items:center;gap:3px;color:var(--dsw-alias-state-error-primary);font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:10px;font-weight:500;font-variant-numeric:tabular-nums}',
    '.dwf-rc-go-rest{opacity:1;transform:none}',
    '.dwf-rc-rollpanel{margin-top:8px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l3)}',
    '.dwf-rc-roll-title{margin:0 0 4px;color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:500}',
    '.dwf-rc-roll{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));column-gap:8px;row-gap:6px;box-sizing:border-box;width:100%;padding-top:2px}',
    '.dwf-rc-roll-head{grid-column:1/-1;display:flex;align-items:center;gap:5px;box-sizing:border-box;height:22px;margin-top:4px;padding-left:4px;font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:10px;line-height:1;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary)}',
    '.dwf-rc-roll-head:first-child{margin-top:0}',
    '.dwf-rc-roll-head::after{content:"";flex:1 1 auto;height:1px;margin-left:3px;background:var(--dsw-alias-border-l3)}',
    '.dwf-rc-roll-head[data-roll=failed]{color:var(--dsw-alias-state-error-primary)}',
    '.dwf-rc-roll-head[data-roll=running]{color:var(--dsw-alias-state-warn-primary)}',
    '.dwf-rc-roll-head[data-roll=completed]{color:var(--dsw-alias-state-success-primary)}',
    '.dwf-rc-roll-head[data-roll=cancelled]{color:var(--dsw-alias-label-secondary)}',
    '.dwf-rc-roll-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.dwf-rc-chip-wrap.dwf-rc-chip-row{height:24px;border-radius:12px}',
    '.dwf-rc-chip-row .dwf-rc-chip{padding:0 25px 0 4px;gap:6px;border-radius:12px;font-size:12px;line-height:18px}',
    '.dwf-rc-chip-row .dwf-rc-avatar{width:14px;height:14px;border-radius:5px}',
    '.dwf-rc-chip-row .dwf-rc-tail{right:5px}',
    '.dwf-rc-chip-row .dwf-rc-stop{display:none}',
    '.dwf-rc-ledge{position:absolute;z-index:2;display:flex;align-items:center;height:24px;background:var(--dsw-alias-bg-layer-1);pointer-events:auto}',
    '.dwf-rc-ledge::before{content:"";position:absolute;top:0;bottom:0;width:40px;pointer-events:none}',
    '.dwf-rc-ledge[data-side=left]{left:0;padding-left:8px}',
    '.dwf-rc-ledge[data-side=left]::before{right:100%;background:linear-gradient(to left,var(--dsw-alias-bg-layer-1),transparent)}',
    '.dwf-rc-ledge[data-side=right]{right:0;padding-right:8px}',
    '.dwf-rc-ledge[data-side=right]::before{left:-40px;background:linear-gradient(to right,transparent,var(--dsw-alias-bg-layer-1))}',
    '.dwf-rc-ledge-lamp{position:relative;display:inline-flex;flex:none;align-items:center;justify-content:center;width:10px;height:10px;margin:0;padding:0;border:0;border-radius:50%;background:transparent;cursor:pointer;transition:transform .16s cubic-bezier(0.22,0.61,0.36,1)}',
    '.dwf-rc-ledge-lamp:hover,.dwf-rc-ledge-lamp:focus-visible{transform:scale(1.25)}',
    '.dwf-rc-ledge-dot{position:relative;box-sizing:border-box;width:10px;height:10px;border:1.5px solid var(--dsw-alias-label-tertiary);border-radius:50%;background:transparent}',
    '.dwf-rc-ledge-dot[data-status=completed]{border:0;background:var(--dsw-alias-state-success-primary)}',
    '.dwf-rc-ledge-dot[data-status=running]{border:0;background:var(--dsw-alias-state-warn-primary)}',
    '.dwf-rc-ledge-dot[data-status=failed]{border:0;background:var(--dsw-alias-state-error-primary)}',
    '.dwf-rc-ledge-dot[data-status=stopped],.dwf-rc-ledge-dot[data-status=cancelled],.dwf-rc-ledge-dot[data-status=interrupted]{border-color:var(--dsw-alias-label-secondary);background:transparent}',
    '.dwf-rc-ledge-dot[data-status=stopped]::before,.dwf-rc-ledge-dot[data-status=cancelled]::before,.dwf-rc-ledge-dot[data-status=interrupted]::before{content:"";position:absolute;top:50%;left:50%;width:4px;height:4px;margin:-2px 0 0 -2px;border-radius:1px;background:var(--dsw-alias-label-secondary)}',
    '.dwf-rc-ledge-seg{flex:none;box-sizing:border-box;height:0;border-top:1px solid var(--dsw-alias-label-primary);opacity:.3}',
    '.dwf-rc-ledge-twin{position:relative;flex:none;box-sizing:border-box;height:0}',
    '.dwf-rc-ledge-line{position:absolute;left:0;right:0;height:0;border-top:1px solid var(--dsw-alias-label-primary);opacity:.3}',
    '.dwf-rc-ledge-line[data-line=top]{top:-1px}',
    '.dwf-rc-ledge-line[data-line=bottom]{top:1px}',
    '.dwf-rc-ledge-more{flex:none;width:26px;text-align:center;color:var(--dsw-alias-label-tertiary);font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:9px;font-variant-numeric:tabular-nums}',
    '.dwf-rc-sb{position:absolute;left:0;right:0;bottom:0;z-index:3;height:2px;border-radius:2px;background:var(--dsw-alias-border-l3);opacity:0;cursor:pointer;transition:opacity .16s cubic-bezier(0.22,0.61,0.36,1),height .12s cubic-bezier(0.22,0.61,0.36,1)}',
    '.dwf-rc:hover .dwf-rc-sb,.dwf-rc-sb[data-scrolling],.dwf-rc-sb[data-dragging]{opacity:1}',
    '.dwf-rc-sb:hover,.dwf-rc-sb[data-dragging]{height:4px}',
    '.dwf-rc-sb-thumb{position:absolute;top:0;bottom:0;border-radius:2px;background:var(--dsw-alias-label-tertiary)}',
    '.dwf-rc-swap{display:inline-block;animation:dwf-rc-swap 200ms cubic-bezier(0.22,0.61,0.36,1) backwards}',
    '.dwf-rc-reason{color:var(--dsw-alias-label-tertiary)}',
    '.dwf-rc-unfold{animation:dwf-rc-unfold 200ms cubic-bezier(0.22,0.61,0.36,1) backwards}',
    '.dwf-rc-arrive{animation:dwf-rc-arrive 200ms cubic-bezier(0.22,0.61,0.36,1) backwards}',
    '.dwf-rc-mark{transform-origin:center;animation:dwf-rc-mark 180ms cubic-bezier(0.22,0.61,0.36,1) backwards;transition:opacity .16s cubic-bezier(0.22,0.61,0.36,1),transform .16s cubic-bezier(0.22,0.61,0.36,1)}',
    '.dwf-rc-empty{margin:2px 0 0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}',
    '.dwf-rc-alert{display:flex;align-items:flex-start;gap:4px;margin:6px 0 0;padding:4px 6px 4px 8px;border-radius:var(--dsw-radius-xs,var(--dsw-radius-sm));background:var(--dsw-alias-interactive-bg-hover-danger,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:18px;overflow-wrap:anywhere}',
    '.dwf-rc-alert-text{flex:1;min-width:0}',
    '.dwf-rc-panel{margin-top:8px;padding:8px 10px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-interactive-bg-hover));font-size:12px;line-height:18px}',
    '.dwf-rc-panel-head{display:flex;align-items:center;gap:8px;min-width:0}',
    '.dwf-rc-panel-icon{display:inline-flex;flex:none;align-items:center;justify-content:center;color:var(--dsw-alias-label-tertiary)}',
    '.dwf-rc-panel-title{min-width:0;overflow:hidden;font-weight:500;color:var(--dsw-alias-label-primary);text-overflow:ellipsis;white-space:nowrap}',
    '.dwf-rc-panel-state{display:inline-flex;flex:none;align-items:center;gap:4px;color:var(--dsw-alias-label-secondary)}',
    '.dwf-rc-panel-close{display:inline-flex;flex:none;align-items:center;justify-content:center;width:22px;height:22px;margin:0 -4px 0 auto;padding:0;border:0;border-radius:var(--dsw-radius-xs,var(--dsw-radius-sm));background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}',
    '@media (hover:hover){.dwf-rc-panel-close:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
    '.dwf-rc-facts{display:grid;grid-template-columns:auto minmax(0,1fr);gap:2px 12px;margin:6px 0 0}',
    '.dwf-rc-facts dt{color:var(--dsw-alias-label-secondary)}',
    '.dwf-rc-facts dd{min-width:0;margin:0;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}',
    '.dwf-rc-actions{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:8px}',
    '.dwf-rc-note{margin:6px 0 0;color:var(--dsw-alias-label-tertiary)}',
    '.dwf-rc-error{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:6px 0 0;color:var(--dsw-alias-state-error-primary)}',
    '.dwf-rc-log{max-height:180px;margin:6px 0 0;padding:6px 8px;border-radius:var(--dsw-radius-xs,var(--dsw-radius-sm));background:var(--dsw-alias-markdown-code-block,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary);font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:12px;line-height:18px;list-style:none;overflow:auto}',
    '.dwf-rc-log-time{margin-right:8px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}',
    '.dwf-rc-source-head{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;margin-top:8px;color:var(--dsw-alias-label-secondary)}',
    '.dwf-rc-source{max-height:240px;margin:6px 0 0;padding:8px 10px;border-radius:var(--dsw-radius-xs,var(--dsw-radius-sm));background:var(--dsw-alias-markdown-code-block,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary);font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:12px;line-height:18px;white-space:pre;overflow:auto}',
    '.dwf-rc-runstop{display:inline-flex;flex:none;align-items:center;gap:4px;height:24px;margin:0;padding:0 8px 0 7px;border:.5px solid var(--dsw-alias-border-l2);border-radius:12px;background:transparent;color:var(--dsw-alias-state-error-primary);font:inherit;font-size:12px;line-height:18px;white-space:nowrap;cursor:pointer;transition:background-color .15s,color .15s,border-color .15s}',
    '@media (hover:hover){.dwf-rc-runstop:hover{background:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-label-on-color,var(--dsw-alias-label-on-accent))}}',
    '.dwf-rc-runstop[aria-busy=true]{opacity:.55;cursor:progress}',
    '.dwf-rc-figure{display:flex;flex-wrap:wrap;align-items:center;gap:8px 20px;margin-top:8px}',
    '.dwf-rc-fig{display:inline-flex;flex:none;flex-direction:column;min-width:0}',
    '.dwf-rc-fig-value{color:var(--dsw-alias-label-primary);font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:16px;line-height:20px;font-variant-numeric:tabular-nums}',
    '.dwf-rc-fig-label{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:14px}',
    '.dwf-rc-acts{display:flex;flex:none;flex-wrap:wrap;align-items:center;gap:6px;margin-left:auto}',
    '.dwf-rc-save-btn{border-color:var(--dsw-alias-border-l3)}',
    '.dwf-rc-saved-chip{background:var(--dsw-alias-state-business-tertiary,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-state-success-primary);border:.5px solid var(--dsw-alias-state-success-primary)}',
    '.dwf-rc-alert[data-tone=warn]{background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-state-warn-primary)}',
    '@keyframes dwf-rc-spin{to{transform:rotate(360deg)}}',
    '@keyframes dwf-rc-arrive{from{opacity:0;transform:translateY(4px)}}',
    '@keyframes dwf-rc-mark{from{opacity:0;transform:scale(.6)}}',
    '@keyframes dwf-rc-unfold{from{opacity:0;transform:translateY(-3px)}}',
    '@keyframes dwf-rc-swap{from{opacity:0;transform:translateY(3px)}}',
    '@keyframes dwf-rc-lamp-beat{0%,100%{transform:scale(1)}12%{transform:scale(1.12)}}',
    '@keyframes dwf-rc-beat{0%{opacity:.55;transform:scale(.4)}12%{opacity:.35;transform:scale(1)}40%,100%{opacity:0;transform:scale(2.6)}}',
    '@keyframes dwf-rc-draw{from{stroke-dashoffset:1}to{stroke-dashoffset:0}}',
    '@keyframes dwf-rc-blink{0%,92%,100%{transform:scaleY(1)}95%{transform:scaleY(.1)}}',
    '.dwf-savePop{position:fixed;z-index:1280;width:min(340px,calc(100vw - 24px));box-sizing:border-box;padding:14px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu,var(--dsw-alias-bg-layer-1));backdrop-filter:var(--dsw-menu-backdrop-filter,none);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family);font-size:13px;line-height:1.5;display:flex;flex-direction:column;gap:10px}',
    '.dwf-saveHead{display:flex;align-items:center;justify-content:space-between;gap:8px}',
    '.dwf-saveTitle{margin:0;font-size:14px;font-weight:500}',
    '.dwf-saveBody{display:flex;flex-direction:column;gap:10px}',
    '.dwf-saveBody .dwf-field{margin:0;gap:4px}',
    '.dwf-saveWarn{padding:6px 8px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-interactive-bg-hover-danger,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-state-warn-primary);font-size:12px}',
    '.dwf-saveNotice{padding:6px 8px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-secondary);font-size:12px}',
    '.dwf-saveCheck{display:flex;align-items:center;gap:6px;margin-top:4px;color:var(--dsw-alias-label-primary);font-size:12px;cursor:pointer}',
    '.dwf-saveFoot{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:6px;padding-top:4px}',
    '.dwf-drawer-backdrop{position:fixed;inset:0;z-index:1180;display:flex;justify-content:flex-end;background:var(--dsw-alias-bg-mask-1,var(--dsw-alias-border-l2))}',
    '.dwf-drawer-panel{display:flex;flex-direction:column;width:min(540px,100vw);height:100%;box-sizing:border-box;border-left:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-base);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family);outline:none;animation:dwf-drawer-in .18s cubic-bezier(0.22,0.61,0.36,1)}',
    '@keyframes dwf-drawer-in{from{transform:translateX(24px);opacity:0}}',
    '.dwf-drawer-provenance{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:10px 24px;border-bottom:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-interactive-bg-hover));font-size:12px;color:var(--dsw-alias-label-secondary)}',
    '.dwf-drawer-actions{display:flex;flex-wrap:wrap;align-items:center;gap:6px}',
    '.dwf-drawer-body{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden}',
    '.dwf-tv-card{box-sizing:border-box;display:flex;flex-direction:column;gap:8px;margin:4px 0;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:13px;line-height:18px}',
    '.dwf-tv-head{display:flex;align-items:center;gap:8px;min-width:0}',
    '.dwf-tv-lamp{flex:none;width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-state-warn-primary);animation:dwf-pulse 1.2s ease-in-out infinite}',
    '.dwf-tv-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}',
    '.dwf-tv-badge{flex:none;color:var(--dsw-alias-label-tertiary);font-size:11px;white-space:nowrap}',
    '.dwf-tv-desc{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px}',
    '.dwf-tv-phases{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px}',
    '.dwf-tv-phase{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-primary);font-size:12px}',
    '.dwf-tv-phaseDot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-warn-primary)}',
    '.dwf-tv-summary{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0;padding:6px 10px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);font-size:12px;color:var(--dsw-alias-label-secondary)}',
    '.dwf-tv-actions{display:inline-flex;flex:none;align-items:center;gap:4px;margin-left:auto}',
    '.dwf-tv-script{max-height:220px;margin:4px 0 0;padding:8px 10px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-markdown-code-block,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary);font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:11px;line-height:16px;white-space:pre-wrap;overflow:auto}',
    '.dwf-dir-manage{margin-left:auto;padding:2px 8px;border:.5px solid var(--dsw-alias-border-l2);border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;line-height:16px;cursor:pointer;white-space:nowrap}',
    '@media (hover:hover){.dwf-dir-manage:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
    '.dwf-timeline .dwf-detailName h2{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.dwf-timelineBack{flex:none;margin-left:-8px}',
    '.dwf-timelineTop{display:flex;flex:1;flex-direction:column;gap:2px;min-width:0;padding:6px 0}',
    '.dwf-timeline .dwf-detailBar .dwf-status--running{color:var(--dsw-alias-state-warn-primary)}',
    '.dwf-timelineReason{color:var(--dsw-alias-label-tertiary);font-weight:400}',
    '.dwf-timelineHead{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 10px;font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:10px;line-height:16px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}',
    '.dwf-timelineRunTime,.dwf-timelineRunCounts{white-space:nowrap}',
    '.dwf-timelineMeta{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 14px;margin:0 0 18px;font-size:12px;line-height:20px;color:var(--dsw-alias-label-tertiary)}',
    '.dwf-timelineMetaItem{display:inline-flex;align-items:baseline;gap:6px;min-width:0;max-width:100%}',
    '.dwf-timelineMetaKey{flex:none;color:var(--dsw-alias-label-tertiary)}',
    '.dwf-timelineMetaItem time{color:var(--dsw-alias-label-secondary)}',
    '.dwf-timelineMetaItem .dwf-code{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.dwf-timelineMuted{margin:0;color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:20px}',
    '.dwf-timelineSpine{margin:0;padding:0;list-style:none}',
    '.dwf-timelinePhase{position:relative;padding-left:26px}',
    '.dwf-timelinePhase::before{content:"";position:absolute;top:0;bottom:0;left:13px;width:1px;background:var(--dsw-alias-border-l3)}',
    '.dwf-timelinePhase:first-child::before{top:18px}',
    '.dwf-timelinePhase:last-child::before{bottom:calc(100% - 18px)}',
    '.dwf-timelinePhaseHead{position:relative;display:flex;align-items:center;gap:8px;width:100%;height:36px;box-sizing:border-box;margin:0;padding:0 4px 0 0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;transition:background-color 160ms}',
    '@media (hover:hover){.dwf-timelinePhaseHead:hover{background:var(--dsw-alias-interactive-bg-hover)}}',
    '.dwf-timelinePhaseHead:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}',
    '.dwf-timelineLamp{position:absolute;top:13px;left:-18px;width:10px;height:10px;box-sizing:border-box;border:0;border-radius:50%;background:transparent;transition:background-color 320ms cubic-bezier(.22,.61,.36,1),border-color 320ms cubic-bezier(.22,.61,.36,1),box-shadow 320ms cubic-bezier(.22,.61,.36,1)}',
    '.dwf-timelineLamp[data-status=pending],.dwf-timelineLamp[data-status=cancelled],.dwf-timelineLamp[data-status=unknown]{border:1.5px solid var(--dsw-alias-label-tertiary)}',
    '.dwf-timelineLamp[data-status=completed]{background:var(--dsw-alias-state-success-primary)}',
    '.dwf-timelineLamp[data-status=failed]{background:var(--dsw-alias-state-error-primary);box-shadow:0 0 0 2px var(--dsw-alias-state-error-secondary,var(--dsw-alias-interactive-bg-hover))}',
    '.dwf-timelineLamp[data-status=running]{background:var(--dsw-alias-state-warn-primary);box-shadow:0 0 0 3px var(--dsw-alias-state-warn-tertiary,var(--dsw-alias-interactive-bg-hover));animation:dwf-timeline-beat 1.6s cubic-bezier(.22,.61,.36,1) infinite}',
    '.dwf-timelinePhaseTitle{flex:1;min-width:0;overflow:hidden;font-size:13px;line-height:18px;font-weight:500;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary)}',
    '.dwf-timelinePhase[data-status=pending] .dwf-timelinePhaseTitle{color:var(--dsw-alias-label-secondary)}',
    '.dwf-timelineSr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}',
    '.dwf-timelineFacts{display:flex;flex:none;align-items:baseline;gap:6px;font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:10px;line-height:16px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary);white-space:nowrap}',
    '.dwf-timelinePhaseMeta{font-size:12px}',
    '.dwf-timelineTime{flex:none;font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:10px;line-height:16px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary);white-space:nowrap}',
    '.dwf-timelineChevron{display:grid;place-items:center;flex:none;width:12px;height:12px;color:var(--dsw-alias-label-tertiary);transform:rotate(-90deg);transition:transform 160ms cubic-bezier(.22,.61,.36,1)}',
    '.dwf-timelinePhaseHead[aria-expanded=true] .dwf-timelineChevron{transform:rotate(0deg)}',
    '.dwf-timelinePhaseBody{padding:0 0 10px;animation:dwf-timeline-unfold 200ms cubic-bezier(.22,.61,.36,1)}',
    '.dwf-timelineNodes{margin:0;padding:0;list-style:none}',
    '.dwf-timelineNode{margin:0 0 6px}',
    '.dwf-timelineNode:last-child{margin-bottom:0}',
    '.dwf-timelinePill{display:flex;align-items:center;gap:6px;width:100%;min-width:0;height:24px;box-sizing:border-box;padding:0 6px 0 4px;border:0;border-radius:999px;background:transparent;color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family);font-size:12px;line-height:18px;text-align:left}',
    '.dwf-timelinePill[data-open=true]{cursor:pointer;transition:background-color 120ms}',
    '@media (hover:hover){.dwf-timelinePill[data-open=true]:hover{background:var(--dsw-alias-interactive-bg-hover)}}',
    '.dwf-timelinePill:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}',
    '.dwf-timelinePill[data-status=pending] .dwf-timelineLabel,.dwf-timelinePill[data-status=cancelled] .dwf-timelineLabel,.dwf-timelinePill[data-status=unknown] .dwf-timelineLabel{color:var(--dsw-alias-label-secondary)}',
    '.dwf-timelineAvatar{display:grid;place-items:center;flex:none;width:14px;height:14px;overflow:hidden;border-radius:4px;background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-border-l1));color:var(--dsw-alias-label-secondary);font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:9px;line-height:1;text-transform:uppercase}',
    '.dwf-timelineLabel{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.dwf-timelinePill .dwf-timelineTime{margin-left:auto}',
    '.dwf-timelinePill .dwf-code{flex:none;max-width:40%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10px}',
    '.dwf-timelineTail{position:relative;display:grid;place-items:center;flex:none;width:14px;height:14px}',
    '.dwf-timelineTail>*{grid-area:1/1}',
    '.dwf-timelineMark{display:grid;place-items:center;width:14px;height:14px;color:var(--dsw-alias-label-secondary);transition:opacity 120ms,transform 120ms;animation:dwf-timeline-mark 180ms cubic-bezier(.22,.61,.36,1)}',
    '.dwf-timelineMark svg,.dwf-timelineMark .dwf-spinner{width:14px;height:14px}',
    '.dwf-timelinePill[data-status=failed] .dwf-timelineMark{color:var(--dsw-alias-state-error-primary)}',
    '.dwf-timelineGo{display:grid;place-items:center;width:14px;height:14px;color:var(--dsw-alias-label-tertiary);opacity:0;transform:scale(.6);transition:opacity 120ms,transform 120ms}',
    '.dwf-timelineGo svg{width:14px;height:14px}',
    '.dwf-timelinePill[data-open=true]:hover .dwf-timelineGo,.dwf-timelinePill[data-open=true]:focus-visible .dwf-timelineGo{opacity:1;transform:none}',
    '.dwf-timelinePill[data-open=true]:hover .dwf-timelineMark{opacity:0;transform:scale(.6)}',
    '.dwf-timelineResult{margin:2px 0 0 24px}',
    '.dwf-timelineResult .dwf-summary{margin:0}',
    '.dwf-timelineMore{display:flex;align-items:center;gap:6px;width:100%;height:24px;box-sizing:border-box;margin-top:6px;padding:0 6px 0 24px;border:0;border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font-family:var(--dsw-font-family);font-size:12px;line-height:18px;text-align:left;cursor:pointer;transition:background-color 120ms}',
    '.dwf-timelineMore[aria-expanded=true]{background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-interactive-bg-hover))}',
    '@media (hover:hover){.dwf-timelineMore:hover{background:var(--dsw-alias-interactive-bg-hover)}}',
    '.dwf-timelineMore:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}',
    '.dwf-timelineMoreCount{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.dwf-timelineMore .dwf-timelineGo{opacity:1;transform:none;transition:transform 160ms cubic-bezier(.22,.61,.36,1)}',
    '.dwf-timelineRoll{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);column-gap:8px;row-gap:2px;margin-top:6px}',
    '.dwf-timelineRollHead{grid-column:1/-1;display:flex;align-items:center;height:22px;padding-left:4px;font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:10px;line-height:16px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary)}',
    '.dwf-timeline .dwf-section{margin-top:14px}',
    '.dwf-timelineLogBar{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px}',
    '.dwf-timelineLogBar .dwf-sectionTitle{margin-bottom:0}',
    '.dwf-timelineLog{border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-markdown-code-block,var(--dsw-alias-bg-layer-1));overflow:hidden}',
    '.dwf-timelineLogLines{max-height:320px;overflow:auto}',
    '.dwf-timelineLogLine{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:12px;margin:0;padding:2px 12px;color:var(--dsw-alias-label-primary);font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:12px;line-height:20px}',
    '.dwf-timelineLogTime{color:var(--dsw-alias-label-tertiary)}',
    '.dwf-timelineLogMessage{min-width:0;white-space:pre-wrap;overflow-wrap:anywhere}',
    '.dwf-timelineArrive{animation:dwf-timeline-arrive 200ms cubic-bezier(.22,.61,.36,1)}',
    '@keyframes dwf-timeline-arrive{from{opacity:0;transform:translateY(4px)}}',
    '@keyframes dwf-timeline-mark{from{opacity:0;transform:scale(.6)}}',
    '@keyframes dwf-timeline-unfold{from{opacity:0;transform:translateY(-3px)}}',
    '@keyframes dwf-timeline-beat{0%,100%{box-shadow:0 0 0 3px var(--dsw-alias-state-warn-tertiary,var(--dsw-alias-interactive-bg-hover))}40%{box-shadow:0 0 0 8px transparent}}',
    '[data-dwf-sidebar-hide]{display:none!important}',
    '[data-dwf-sidebar-slot]{display:contents}',
    '.dwf-sidebar-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary);pointer-events:none;animation:dwf-sidebar-in 200ms ease-in-out}',
    '@keyframes dwf-sidebar-in{from{opacity:0}}',
    '.dwf-tabs{display:inline-flex;flex:none;align-items:center}',
    '.dwf-tab{margin:0;padding:0;border:0;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:20px;line-height:28px;font-weight:500;white-space:nowrap;cursor:pointer}',
    '.dwf-tab[aria-selected="true"]{color:var(--dsw-alias-label-primary);cursor:default}',
    '.dwf-integrated-slot{flex:1 1 auto;min-width:0;display:flex;align-items:center}',
    '.dwf-integrated-heading{display:flex;flex:1 1 auto;min-width:0;align-items:center;gap:16px;white-space:nowrap}',
    '.dwf-integrated-heading .dwf-headingActions{margin-left:auto}',
    '[data-dwf-tab="workflows"] h1[data-dwf-title]{color:var(--dsw-alias-label-tertiary);cursor:pointer}',
    '.dwf-body{color:var(--dsw-alias-label-primary);font-size:14px;line-height:1.6}',
    '[data-dwf-tab="workflows"] [data-dwf-official],[data-dwf-tab="workflows"] [data-dwf-official-actions]{display:none!important}',
    '[data-dwf-slot="detail"]{display:contents}',
    '@media (max-width:1100px){.dwf-detail{--dwf-gutter:20px}}',
    '@media (max-width:760px){.dwf-page{flex-direction:column;overflow:auto}.dwf-listPane{flex:none}.dwf-scroll{flex:none;overflow:visible}.dwf-detail{flex:none;border-left:0}.dwf-detailScroll{overflow:visible}[data-dwf-tab="workflows"][data-dwf-detail] [data-dwf-list-pane]{display:none}[data-dwf-slot="detail"]>.dwf-detail{flex-basis:100%;border-left:0}}',
    '.dwf-pinBtn{flex:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;transition:background-color .14s ease,color .14s ease}',
    '@media (hover:hover){.dwf-pinBtn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
    '.dwf-pinBtn[aria-pressed="true"]{color:var(--dsw-alias-state-warn-primary)}',
    '.dwf-tplStrip{margin-top:20px;padding:14px 16px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base))}',
    '.dwf-tplHead{margin:0 0 10px;font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary)}',
    '.dwf-tplGrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:10px}',
    '.dwf-tplCard{display:flex;flex-direction:column;gap:6px;padding:12px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base)}',
    '.dwf-tplName{font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary)}',
    '.dwf-tplDesc{margin:0;flex:1;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
    '.dwf-tplList{display:flex;flex-direction:column;gap:8px}',
    '.dwf-tplRow{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base))}',
    '.dwf-tplMeta{min-width:0;display:flex;flex-direction:column;gap:2px}',
    '.dwf-scriptEdit{display:flex;flex-direction:column;gap:8px;padding:10px}',
    '.dwf-scriptArea{box-sizing:border-box;width:100%;min-height:240px;max-height:520px;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:12px;line-height:20px;resize:vertical}',
    '.dwf-scriptArea:focus-visible{outline:none;border-color:var(--dsw-alias-state-business-primary)}',
    '.dwf-scriptFoot{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px}',
    '.dwf-scriptDirty{font-size:12px;color:var(--dsw-alias-state-warn-primary)}',
    '.dwf-scriptErr{padding:6px 10px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-interactive-bg-hover-danger,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-state-error-primary);font-size:12px}',
    '.dwf-cmp{margin-bottom:14px;padding:12px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base))}',
    '.dwf-cmpHead{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;font-size:13px;font-weight:500}',
    '.dwf-cmpTable{width:100%;border-collapse:collapse;font-size:12px;line-height:18px}',
    '.dwf-cmpTable th,.dwf-cmpTable td{padding:6px 8px;border-top:.5px solid var(--dsw-alias-border-l3);text-align:left;vertical-align:top}',
    '.dwf-cmpTable th{color:var(--dsw-alias-label-secondary);font-weight:500}',
    '.dwf-cmpDiff{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-state-warn-primary)}',
    '.dwf-cmpCell{word-break:break-word;font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:11px}',
    '.dwf-cmpCheck{margin-right:6px;accent-color:var(--dsw-alias-state-business-primary);cursor:pointer}',
    '.dwf-exportGroup{display:inline-flex;align-items:center;gap:4px}',
    '@media (prefers-reduced-motion:reduce){.dwf-spinner,.dwf-status--running .dwf-dot,.dwf-lastRun--running .dwf-dot::after,.dwf-hub-card,.dwf-menu,.dwf-detail,.dwf-overlay,.dwf-dialog,.dwf-toast,.dwf-rc-spin,.dwf-rc-eye,.dwf-rc-lamp,.dwf-rc-lamp::after,.dwf-rc-status-icon::after,.dwf-rc-draw,.dwf-rc-march,.dwf-rc-arrive,.dwf-rc-mark,.dwf-rc-unfold,.dwf-rc-swap,.dwf-rc-col[data-status=running] .dwf-rc-lamp,.dwf-rc-col[data-status=running] .dwf-rc-lamp::after,.dwf-rc[data-run-status=running] .dwf-rc-status-icon,.dwf-rc[data-run-status=running] .dwf-rc-status-icon::after,.dwf-timelineArrive,.dwf-timelineMark,.dwf-timelinePhaseBody,.dwf-timelineLamp[data-status=running],.dwf-sidebar-title,.dwf-tv-lamp,.dwf-drawer-panel{animation:none!important;transition:none!important}.dwf-projectSelect,.dwf-btn,.dwf-chip,.dwf-search,.dwf-hub-card::before,.dwf-hub-cardTitleBtn,.dwf-hub-cardIcon,.dwf-hub-cardArrow,.dwf-hub-argChip,.dwf-hub-runBtn svg,.dwf-menuBtn,.dwf-menuItem,.dwf-segBtn,.dwf-input,.dwf-pinBtn,.dwf-rc-script,.dwf-rc-toggle,.dwf-rc-chevron,.dwf-rc-plot,.dwf-rc-chip-wrap,.dwf-rc-chip,.dwf-rc-chip-state,.dwf-rc-chip-go,.dwf-rc-stop,.dwf-rc-more,.dwf-rc-more-faces .dwf-rc-avatar,.dwf-rc-ledge-lamp,.dwf-rc-sb,.dwf-rc-runstop,.dwf-timelinePhaseHead,.dwf-timelineLamp,.dwf-timelineChevron,.dwf-timelinePill[data-open=true],.dwf-timelineGo,.dwf-timelineMore,.dwf-timelineMore .dwf-timelineGo{transition:none!important}}',
  ].join('');

  // === WORKFLOWS PURE LOGIC & API ===
  const WF_EMPTY = [];
  const WF_CARD_EMPTY = {};
  const WF_CARD_ENDING = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'stopped']);
  const WF_CARD_FIGURE = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'stopped']);
  const WF_CARD_AGAIN = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'stopped']);
  const WF_CARD_TONES = 9;
  const WF_CARD_PINNED = 5;
  const WF_CARD_FOLD_FROM = 7;
  const WF_CARD_DECK = 3;
  const WF_CARD_STEP = 192;
  const WF_LEDGE_LAMP = 10;
  const WF_LEDGE_PITCH = 16;
  const WF_LEDGE_PAD = 8;
  const WF_LEDGE_FADE = 40;
  const WF_LEDGE_MAX = 3;
  const WF_LEDGE_MORE = 26;
  const WF_LEDGE_STUB_MIN = 6;
  const WF_THUMB_MIN = 24;
  const WF_CARD_SCROLL_HOLD_MS = 800;
  const WF_ROLL_STAGGER_MS = 8;
  const WF_ROLL_STAGGER_CAP = 400;
  const WF_CARD_JUMP_MS = 250;
  const WF_CARD_NOTICE_MS = 5000;
  const WF_CARD_DASH = '\u2014';

  const WF_STATION_WIDTH = 168;
  const WF_STATION_GAP = 24;
  const WF_STATION_PITCH = WF_STATION_WIDTH + WF_STATION_GAP;
  const WF_MARK_X = 17;
  const WF_RAIL_ROW = 24;
  const WF_ARC_LANE = 14;
  const WF_ARC_BASE = 26;
  const WF_ARC_SLOT = 10;
  const WF_PILL_H = 32;
  const WF_PILL_GAP = 6;
  const WF_PILL_STAGGER_MS = 30;
  const WF_HEAD_ROW = 24;
  const WF_PLATFORM_ROW = 24;
  const WF_TAIL_STUB = 40;

  const WF_TIMELINE_LOG_LINES = 50;
  const WF_TIMELINE_PINS = 5;
  const WF_TIMELINE_STAGGER_MS = 30;
  const WF_TIMELINE_ROLL_STAGGER_MS = 8;
  const WF_TIMELINE_UNKNOWN = '\u2014';

  const WF_STATUS_KEY = {
    running: 'status.running',
    completed: 'status.completed',
    failed: 'status.failed',
    cancelled: 'status.cancelled',
  };
  const WF_CARD_STATUS_KEY = {
    running: 'card.status.running',
    completed: 'card.status.completed',
    failed: 'card.status.failed',
    cancelled: 'card.status.stopped',
    interrupted: 'card.status.interrupted',
    pending: 'card.status.pending',
    stopped: 'card.status.stopped',
  };
  const WF_CARD_STOP_KEY = {
    cancelled: 'card.stop.cancelled',
    user: 'card.stop.user',
    model: 'card.stop.model',
    provider: 'card.stop.provider',
    error: 'card.stop.error',
    interrupted: 'card.stop.interrupted',
    superseded: 'card.stop.superseded',
  };
  const WF_DURATION_KEY = {
    seconds: 'timeline.duration.seconds',
    minutes: 'timeline.duration.minutes',
    hours: 'timeline.duration.hours',
    days: 'timeline.duration.days',
  };
  const WF_TIMELINE_STOP_KEY = {
    cancelled: 'timeline.stop.cancelled',
    error: 'timeline.stop.error',
    superseded: 'timeline.stop.superseded',
  };
  const WF_CARD_ROLL_ORDER = ['failed', 'running', 'cancelled', 'pending', 'completed'];
  const WF_CARD_ROLL_KEY = {
    failed: 'card.roll.failed',
    running: 'card.roll.running',
    cancelled: 'card.roll.cancelled',
    pending: 'card.roll.pending',
    completed: 'card.roll.completed',
  };
  const WF_TIMELINE_ROLL_ORDER = ['failed', 'running', 'cancelled', 'completed'];
  const WF_CARD_RANK = { running: 1, failed: 2 };
  const WF_CARD_ATTENTION = { failed: 0, running: 1, cancelled: 2, interrupted: 2, stopped: 2, pending: 3, completed: 4 };
  const WF_PROVENANCE_KEY = {
    hub: 'hub.provenance.hub',
    chat: 'hub.provenance.chat',
    rerun: 'hub.provenance.rerun',
    command: 'hub.provenance.command',
  };

  function wfCls(...parts) {
    return parts.filter(Boolean).join(' ');
  }

  function isValidWorkflowName(name) {
    return typeof name === 'string' && !name.endsWith('.') && WF_NAME_RE.test(name) && !WF_RESERVED_NAME_RE.test(name);
  }

  function sanitizeWorkflowSlug(raw) {
    let text = String(raw || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_.-]+/g, '-')
      .replace(/^[^a-z0-9]+/, '')
      .replace(/[-_.]+$/, '');
    if (text.length > 64) text = text.slice(0, 64).replace(/[-_.]+$/, '');
    if (!text || WF_RESERVED_NAME_RE.test(text) || !isValidWorkflowName(text)) return 'workflow';
    return text;
  }

  function decodePartialJsonString(raw) {
    if (typeof raw !== 'string') return '';
    let out = '';
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      if (ch !== '\\') {
        out += ch;
        continue;
      }
      if (i + 1 >= raw.length) break;
      const next = raw[i + 1];
      if (next === 'n') { out += '\n'; i += 1; }
      else if (next === 'r') { out += '\r'; i += 1; }
      else if (next === 't') { out += '\t'; i += 1; }
      else if (next === 'b') { out += '\b'; i += 1; }
      else if (next === 'f') { out += '\f'; i += 1; }
      else if (next === '"' || next === '\\' || next === '/') { out += next; i += 1; }
      else if (next === 'u') {
        const hex = raw.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 5;
        } else break;
      } else {
        out += next;
        i += 1;
      }
    }
    return out;
  }

  /** Scan partial/complete `workflow` tool-call JSON + script text for live DraftCard preview. */
  function scanWorkflowDraft(argsRaw, args) {
    const obj = args && typeof args === 'object' ? args : null;
    let parsed = null;
    if (!obj && typeof argsRaw === 'string' && argsRaw.trim()) {
      try {
        const maybe = JSON.parse(argsRaw);
        if (maybe && typeof maybe === 'object') parsed = maybe;
      } catch (error) {
        parsed = null;
      }
    }
    const source = obj || parsed;
    let name = '';
    let description = '';
    let script = '';
    if (source) {
      const meta = source.meta && typeof source.meta === 'object' ? source.meta : null;
      if (typeof (meta && meta.name) === 'string') name = meta.name.trim();
      else if (typeof source.name === 'string') name = source.name.trim();
      if (typeof (meta && meta.description) === 'string') description = meta.description.trim();
      else if (typeof source.description === 'string') description = source.description.trim();
      if (typeof source.script === 'string') script = source.script;
    }
    if (typeof argsRaw === 'string' && argsRaw) {
      if (!name) {
        const mName = argsRaw.match(/"name"\s*:\s*"((?:\\.|[^"\\])*)(?:"|$)/);
        if (mName) name = decodePartialJsonString(mName[1]).trim();
      }
      if (!description) {
        const mDesc = argsRaw.match(/"description"\s*:\s*"((?:\\.|[^"\\])*)(?:"|$)/);
        if (mDesc) description = decodePartialJsonString(mDesc[1]).trim();
      }
      if (!script) {
        const mScript = argsRaw.match(/"script"\s*:\s*"((?:\\.|[^"\\])*)(?:"|$)/);
        if (mScript) script = decodePartialJsonString(mScript[1]);
      }
    }
    const tokens = [];
    if (script) {
      const phaseRe = /\b(?:wf\.)?phase\s*\(\s*(?:(['"`])((?:\\.|(?!\1).)*)\1|\{[^}]*?\b(?:title|name)\s*:\s*(['"`])((?:\\.|(?!\3).)*)\3)/g;
      for (const m of script.matchAll(phaseRe)) {
        const label = (m[2] ?? m[4] ?? '').trim();
        if (label) tokens.push({ kind: 'phase', index: m.index || 0, label });
      }
      // Also detect a trailing unclosed phase('Title while streaming.
      const tailMatch = script.match(/\b(?:wf\.)?phase\s*\(\s*(['"`])([^'"`\r\n\\]{1,80})$/);
      if (tailMatch) {
        const startIdx = typeof tailMatch.index === 'number' ? tailMatch.index : script.length;
        if (!tokens.some((tok) => tok.kind === 'phase' && tok.index === startIdx)) {
          tokens.push({ kind: 'phase', index: startIdx, label: tailMatch[2].trim() });
        }
      }
      const agentRe = /\b(?:wf\.)?agent\s*\(\s*(?:(['"`])((?:\\.|(?!\1).)*)\1|\{[^}]*?\b(?:label|name|role)\s*:\s*(['"`])((?:\\.|(?!\3).)*)\3)/g;
      for (const m of script.matchAll(agentRe)) {
        const label = (m[2] ?? m[4] ?? '').trim();
        if (label) tokens.push({ kind: 'agent', index: m.index || 0, label });
      }
      tokens.sort((a, b) => a.index - b.index);
    }
    const phases = [];
    const agents = [];
    let currentPhase = null;
    for (const tok of tokens) {
      if (tok.kind === 'phase') {
        currentPhase = { title: tok.label, agents: [] };
        phases.push(currentPhase);
      } else {
        agents.push(tok.label);
        if (currentPhase) currentPhase.agents.push(tok.label);
      }
    }
    return { name, description, script, phases, agents };
  }

  function tokensFromUsageObj(usage) {
    if (!usage || typeof usage !== 'object') return null;
    if (Number.isFinite(usage.totalTokens) && usage.totalTokens >= 0) return usage.totalTokens;
    if (Number.isFinite(usage.spentTokens) && usage.spentTokens >= 0) return usage.spentTokens;
    if (Number.isFinite(usage.total) && usage.total >= 0) return usage.total;
    const fields = ['uncachedInputTokens', 'inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'];
    let hasAny = false;
    let sum = 0;
    for (const field of fields) {
      if (Number.isFinite(usage[field]) && usage[field] >= 0) {
        sum += usage[field];
        hasAny = true;
      }
    }
    return hasAny ? sum : null;
  }

  /** Sum tokens across deduplicated child session IDs from DSH `sessions` state, or null when unavailable. */
  function aggregateRunTokens(run, sessions) {
    if (!run || typeof run !== 'object') return null;
    const childIds = new Set();
    if (Array.isArray(run.phases)) {
      for (const phase of run.phases) {
        if (!phase || !Array.isArray(phase.members)) continue;
        for (const member of phase.members) {
          if (member && typeof member.childId === 'string' && member.childId) childIds.add(member.childId);
        }
      }
    }
    if (Array.isArray(run.agents)) {
      for (const agent of run.agents) {
        if (agent && typeof agent.childId === 'string' && agent.childId) childIds.add(agent.childId);
      }
    }
    let total = 0;
    let found = 0;
    if (sessions && typeof sessions === 'object' && childIds.size > 0) {
      const projections = sessions.projectionsBySession && typeof sessions.projectionsBySession === 'object' ? sessions.projectionsBySession : null;
      const byId = sessions.byId && typeof sessions.byId === 'object' ? sessions.byId : null;
      const byUsage = sessions.tokenUsageBySession && typeof sessions.tokenUsageBySession === 'object' ? sessions.tokenUsageBySession : null;
      for (const cid of childIds) {
        const usageObj = (projections && projections[cid] && projections[cid].values && projections[cid].values.tokenUsage)
          || (byId && byId[cid] && byId[cid].projectionValues && byId[cid].projectionValues.tokenUsage)
          || (byId && byId[cid] && byId[cid].usage)
          || (byUsage && byUsage[cid])
          || null;
        const count = tokensFromUsageObj(usageObj);
        if (count !== null) {
          total += count;
          found += 1;
        }
      }
    }
    if (found > 0) return total;
    const fallback = tokensFromUsageObj(run.usage);
    if (fallback !== null) return fallback;
    if (Number.isFinite(run.tokens) && run.tokens >= 0) return run.tokens;
    return null;
  }

  /** Estimate total run cost (CNY) by summing deduplicated child session usages via `estimateCostFn`. */
  function aggregateRunCost(run, sessions, estimateCostFn, fallbackModel) {
    if (!run || typeof run !== 'object' || typeof estimateCostFn !== 'function') return null;
    const childIds = new Set();
    if (Array.isArray(run.phases)) {
      for (const phase of run.phases) {
        if (!phase || !Array.isArray(phase.members)) continue;
        for (const member of phase.members) {
          if (member && typeof member.childId === 'string' && member.childId) childIds.add(member.childId);
        }
      }
    }
    if (Array.isArray(run.agents)) {
      for (const agent of run.agents) {
        if (agent && typeof agent.childId === 'string' && agent.childId) childIds.add(agent.childId);
      }
    }
    let total = 0;
    let found = 0;
    if (sessions && typeof sessions === 'object' && childIds.size > 0) {
      const projections = sessions.projectionsBySession && typeof sessions.projectionsBySession === 'object' ? sessions.projectionsBySession : null;
      const byId = sessions.byId && typeof sessions.byId === 'object' ? sessions.byId : null;
      const byUsage = sessions.tokenUsageBySession && typeof sessions.tokenUsageBySession === 'object' ? sessions.tokenUsageBySession : null;
      for (const cid of childIds) {
        const vals = (projections && projections[cid] && projections[cid].values)
          || (byId && byId[cid] && byId[cid].projectionValues)
          || null;
        const usageObj = (vals && vals.tokenUsage)
          || (byId && byId[cid] && byId[cid].usage)
          || (byUsage && byUsage[cid])
          || null;
        if (!usageObj) continue;
        const sel = vals && vals.modelSelection;
        const modelId = (sel && sel.lastUsed && sel.lastUsed.model) || (sel && sel.next && sel.next.model) || fallbackModel || null;
        const cost = estimateCostFn(usageObj, modelId);
        if (Number.isFinite(cost) && cost >= 0) {
          total += cost;
          found += 1;
        }
      }
    }
    if (found > 0) return total;
    if (run.usage && fallbackModel) {
      const c = estimateCostFn(run.usage, fallbackModel);
      if (Number.isFinite(c) && c >= 0) return c;
    }
    return null;
  }

  /** Compare two run records' args objects into compact `{ key, before, after, kind }` rows. */
  function diffRunArgs(leftArgs, rightArgs) {
    const a = leftArgs && typeof leftArgs === 'object' ? leftArgs : {};
    const b = rightArgs && typeof rightArgs === 'object' ? rightArgs : {};
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    const out = [];
    for (const key of keys) {
      const hasA = Object.prototype.hasOwnProperty.call(a, key);
      const hasB = Object.prototype.hasOwnProperty.call(b, key);
      const va = hasA ? JSON.stringify(a[key]) : undefined;
      const vb = hasB ? JSON.stringify(b[key]) : undefined;
      if (hasA && hasB && va === vb) continue;
      out.push({
        key,
        before: hasA ? va : '\u2014',
        after: hasB ? vb : '\u2014',
        kind: !hasA ? 'added' : !hasB ? 'removed' : 'changed',
      });
    }
    return out;
  }

  /** Render a workflow run + timeline snapshot as a clean shareable Markdown report. */
  function formatTimelineMarkdown(run, data) {
    const src = data || run || {};
    const name = (run && run.name) || (data && data.name) || 'workflow';
    const status = (data && data.status) || (run && run.status) || 'unknown';
    const lines = [
      '# Workflow Run: ' + name,
      '',
      '- **Status**: ' + status,
      ...((run && (run.runId || run.id)) ? ['- **Run ID**: `' + (run.runId || run.id) + '`'] : []),
      ...(src.startedAt ? ['- **Started**: ' + src.startedAt] : []),
      ...(src.endedAt ? ['- **Ended**: ' + src.endedAt] : []),
      ...(run && run.source ? ['- **Source**: ' + run.source] : []),
      ...(run && run.args && Object.keys(run.args).length > 0 ? ['- **Args**: `' + JSON.stringify(run.args) + '`'] : []),
    ];
    const phases = data && Array.isArray(data.phases) ? data.phases : [];
    const loose = data && Array.isArray(data.agents) ? data.agents : [];
    if (phases.length > 0 || loose.length > 0) {
      lines.push('', '## Phases');
      for (const phase of phases) {
        lines.push('', '### ' + (phase.title || 'Phase') + (phase.status ? ' (' + phase.status + ')' : ''));
        for (const agent of (Array.isArray(phase.agents) ? phase.agents : [])) {
          const note = agent.summary ? ' — ' + String(agent.summary).replace(/\s+/g, ' ').slice(0, 200) : '';
          lines.push('- **' + (agent.label || 'agent') + '** [' + (agent.status || 'unknown') + ']' + note);
        }
      }
      if (loose.length > 0) {
        lines.push('', '### Unphased');
        for (const agent of loose) {
          lines.push('- **' + (agent.label || 'agent') + '** [' + (agent.status || 'unknown') + ']');
        }
      }
    }
    const log = data && Array.isArray(data.log) ? data.log : [];
    if (log.length > 0) {
      lines.push('', '## Log', '```text');
      for (const entry of log) {
        lines.push(((entry && entry.t) ? entry.t + ' ' : '') + String(entry && entry.message !== undefined ? entry.message : ''));
      }
      lines.push('```');
    }
    return lines.join('\n') + '\n';
  }

  /** Trigger a client-side file download with zero backend calls. */
  function wfDownloadText(filename, content, mime) {
    if (typeof document === 'undefined' || typeof Blob !== 'function' || !URL || typeof URL.createObjectURL !== 'function') return false;
    try {
      const blob = new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return true;
    } catch (error) {
      return false;
    }
  }

  /** Built-in starter templates installed via existing POST /api/dsh-workflows/import-file (0 LLM tokens). */
  const WF_TEMPLATES = [
    {
      name: 'parallel-code-review',
      titleZh: '并行代码审查',
      titleEn: 'Parallel Code Review',
      descZh: '并发派发安全、性能与可维护性三个审查子智能体，最后汇总问题表。',
      descEn: 'Run security, performance, and maintainability reviewers in parallel, then summarize.',
      content: [
        '/* dsh-workflow',
        'description: Parallel code review across security, performance, and maintainability',
        'whenToUse: Before opening a PR or after a large refactor',
        'args:',
        '  target:',
        '    type: string',
        '    default: "."',
        '    description: Files or directory to review',
        '*/',
        'phase("Review")',
        'const reports = await parallel([',
        '  () => agent({ label: "security-reviewer", prompt: "Audit " + args.target + " for security issues, secrets, injection, and auth flaws. Return a concise markdown table." }),',
        '  () => agent({ label: "perf-reviewer", prompt: "Audit " + args.target + " for algorithmic bottlenecks, unnecessary I/O, and memory leaks. Return a concise markdown table." }),',
        '  () => agent({ label: "quality-reviewer", prompt: "Audit " + args.target + " for bugs, edge cases, dead code, and test gaps. Return a concise markdown table." }),',
        '])',
        'phase("Synthesize")',
        'return await agent({ label: "lead-reviewer", prompt: "Deduplicate and prioritize these review findings into P0/P1/P2:\\n\\n" + JSON.stringify(reports) })',
        '',
      ].join('\n'),
    },
    {
      name: 'bug-fix-verify',
      titleZh: 'Bug 定位修复与验证',
      titleEn: 'Bug Triage, Fix & Verify',
      descZh: '先定位根因，再最小改动修复，最后独立跑验证回归。',
      descEn: 'Diagnose root cause, apply a minimal fix, and verify independently.',
      content: [
        '/* dsh-workflow',
        'description: Diagnose a bug, apply a minimal fix, and verify with tests',
        'whenToUse: When reproducing and fixing an isolated bug safely',
        'args:',
        '  issue:',
        '    type: string',
        '    required: true',
        '    description: Bug description or failing test',
        '*/',
        'phase("Diagnose")',
        'const diagnosis = await agent({ label: "investigator", prompt: "Find the root cause of this bug without editing files yet: " + args.issue })',
        'phase("Fix")',
        'const fix = await agent({ label: "fixer", prompt: "Apply the smallest clean fix for this root cause and explain changed files:\\n\\n" + diagnosis })',
        'phase("Verify")',
        'return await agent({ label: "verifier", prompt: "Run relevant tests and review the diff for regressions:\\n\\n" + fix })',
        '',
      ].join('\n'),
    },
    {
      name: 'research-compare',
      titleZh: '多方案并行调研对比',
      titleEn: 'Multi-Option Research Compare',
      descZh: '并行调研多个候选方案或库，统一维度输出对比结论。',
      descEn: 'Research multiple approaches in parallel and synthesize a trade-off matrix.',
      content: [
        '/* dsh-workflow',
        'description: Compare approaches in parallel and produce a concise trade-off table',
        'whenToUse: When evaluating libraries, architectures, or design trade-offs',
        'args:',
        '  topic:',
        '    type: string',
        '    required: true',
        '    description: Decision or problem statement',
        '*/',
        'phase("Explore")',
        'const findings = await parallel([',
        '  () => agent({ label: "minimal-option", prompt: "Propose the simplest low-dependency approach for: " + args.topic }),',
        '  () => agent({ label: "robust-option", prompt: "Propose the most scalable/robust approach for: " + args.topic }),',
        '])',
        'phase("Compare")',
        'return await agent({ label: "synthesizer", prompt: "Build a side-by-side trade-off table and give a clear recommendation:\\n\\n" + JSON.stringify(findings) })',
        '',
      ].join('\n'),
    },
  ];

  function formatCompactTokens(count) {
    if (!Number.isFinite(count) || count < 0) return '';
    if (count >= 1e6) return (count / 1e6).toFixed(count >= 1e7 ? 1 : 2).replace(/\.0+$/, '') + 'M';
    if (count >= 1e4) return (count / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
    if (count >= 1e3) return (count / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(Math.round(count));
  }

  const cardText = (value) => (typeof value === 'string' ? value : '');

  function cardRunId(node) {
    if (!node || typeof node !== 'object') return '';
    if (typeof node.id === 'string' && node.id) return node.id;
    return typeof node.key === 'string' ? node.key : '';
  }

  // Bug 2 fix: cancelled / interrupted / stopped are neutral states, never `failed`.
  const cardIsFailed = (status) => status === 'failed';
  const cardIsCancelled = (status) => status === 'cancelled' || status === 'interrupted' || status === 'stopped';

  function timelineWidth(count, inset, tail) {
    const n = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
    if (!n) return 0;
    return (n - 1) * WF_STATION_PITCH + WF_STATION_WIDTH + (inset || 0) + (tail ? WF_TAIL_STUB : 0);
  }

  function stationX(index, inset) {
    return index * WF_STATION_PITCH + (inset || 0);
  }

  function lampX(index, inset) {
    return stationX(index, inset) + WF_MARK_X;
  }

  function arcLaneCount(arcs, air) {
    let top = -1;
    for (const arc of arcs || []) {
      if ((arc.air || 0) !== (air || 0)) continue;
      top = Math.max(top, arc.lane || 0);
    }
    return top + 1;
  }

  function timelineLayout(options) {
    const opts = options || WF_CARD_EMPTY;
    const stations = Array.isArray(opts.stations) ? opts.stations.length : Math.max(0, Math.floor(opts.stations || 0));
    const arcs = Array.isArray(opts.arcs) ? opts.arcs : [];
    const banded = Boolean(opts.banded);
    const tracks = banded ? Math.max(2, Math.floor(opts.tracks || 2)) : 1;
    let y = opts.fills ? WF_HEAD_ROW : 0;
    const rowY = [];
    const rowTop = [];
    for (let t = tracks - 1; t >= 0; t -= 1) {
      const lanes = arcLaneCount(arcs, t);
      const air = lanes === 0 ? (t === tracks - 1 ? 6 : 0) : 8 + WF_ARC_BASE - 12 + WF_ARC_LANE * (lanes - 1);
      y += air;
      rowTop[t] = y;
      rowY[t] = y + WF_RAIL_ROW / 2;
      y += WF_RAIL_ROW;
    }
    const capY = banded ? y + 12 : rowY[0];
    if (banded) y += WF_PLATFORM_ROW;
    return { stations, banded, tracks, rowY, rowTop, capY, pillsTop: y + 8 };
  }

  function timelineHeight(layout, tallest) {
    return (layout ? layout.pillsTop : 0) + Math.max(0, tallest || 0) + 8;
  }

  function ledgeWidth(count) {
    if (count <= 0) return 0;
    const lamps = Math.min(count, WF_LEDGE_MAX) * WF_LEDGE_PITCH - (WF_LEDGE_PITCH - WF_LEDGE_LAMP);
    return WF_LEDGE_PAD + lamps + (count > WF_LEDGE_MAX ? WF_LEDGE_MORE : 0) + WF_LEDGE_PAD;
  }

  function foldStations(count, scrollLeft, clientWidth, inset) {
    const empty = { left: [], right: [] };
    if (!count || clientWidth <= 0) return empty;
    const xs = Array.from({ length: count }, (_, index) => lampX(index, inset) - scrollLeft);
    let left = [];
    let right = [];
    for (let pass = 0; pass < 8; pass += 1) {
      const lw = left.length === 0 ? 0 : ledgeWidth(left.length) + WF_LEDGE_FADE;
      const rw = right.length === 0 ? 0 : ledgeWidth(right.length) + WF_LEDGE_FADE;
      const nextLeft = xs.flatMap((x, index) => (x < lw ? [index] : []));
      const nextRight = xs.flatMap((x, index) => (x > clientWidth - rw && !nextLeft.includes(index) ? [index] : []));
      if (nextLeft.length === left.length && nextRight.length === right.length) break;
      left = nextLeft;
      right = nextRight;
    }
    return left.length === 0 && right.length === 0 ? empty : { left, right };
  }

  function ledgeLamps(indexes, side) {
    const more = Math.max(0, indexes.length - WF_LEDGE_MAX);
    const shown = more === 0 ? [...indexes] : side === 'left' ? indexes.slice(more) : indexes.slice(0, WF_LEDGE_MAX);
    return { shown, more };
  }

  function ledgeStubWidth(fold, side, scrollLeft, clientWidth, inset) {
    const indexes = side === 'left' ? fold.left : fold.right;
    if (indexes.length === 0) return 0;
    const inner = ledgeWidth(indexes.length) - WF_LEDGE_PAD;
    let width;
    if (side === 'left') {
      const open = indexes[indexes.length - 1] + 1;
      width = lampX(open, inset) - scrollLeft - WF_LEDGE_STUB_MIN - inner;
    } else {
      const open = indexes[0] - 1;
      width = clientWidth - inner - (stationX(open, inset) + WF_STATION_WIDTH - scrollLeft);
    }
    return width < WF_LEDGE_STUB_MIN ? 0 : Math.round(width);
  }

  function scrollbarThumb(scrollLeft, clientWidth, scrollWidth) {
    if (clientWidth <= 0 || scrollWidth <= clientWidth) return undefined;
    const width = Math.max(WF_THUMB_MIN, (clientWidth * clientWidth) / scrollWidth);
    const range = scrollWidth - clientWidth;
    const left = ((clientWidth - width) * Math.min(Math.max(scrollLeft, 0), range)) / range;
    return { left: Math.round(left), width: Math.round(width) };
  }

  function stationCameraLeft(index, clientWidth, inset) {
    return Math.max(0, stationX(index, inset) - (clientWidth - WF_STATION_WIDTH) / 2);
  }

  function assignArcLanes(arcs) {
    const list = Array.isArray(arcs) ? arcs : [];
    const order = list
      .map((arc, index) => ({ arc, index, span: Math.abs((arc.to || 0) - (arc.from || 0)) }))
      .sort((left, right) => left.span - right.span || left.index - right.index);
    const lanes = new Array(list.length).fill(0);
    const placed = [];
    for (const item of order) {
      const from = item.arc.from || 0;
      const to = item.arc.to || 0;
      const lo = Math.min(from, to);
      const hi = Math.max(from, to);
      let lane = 0;
      while (placed.some((other) => other.lane === lane && !(hi < other.lo || lo > other.hi))) lane += 1;
      lanes[item.index] = lane;
      placed.push({ lane, lo, hi });
    }
    return list.map((arc, index) => ({ ...arc, lane: lanes[index] }));
  }

  function arcTerminalOffsets(arcs) {
    const list = Array.isArray(arcs) ? arcs : [];
    const result = list.map(() => ({ takeoff: 0, landing: 0 }));
    const stations = new Map();
    const push = (station, item) => {
      if (!stations.has(station)) stations.set(station, []);
      stations.get(station).push(item);
    };
    list.forEach((arc, index) => {
      push(arc.from, { index, kind: 'takeoff', lane: arc.lane || 0, far: arc.to });
      push(arc.to, { index, kind: 'landing', lane: arc.lane || 0, far: arc.from });
    });
    for (const [station, terminals] of stations) {
      const sides = [[], []];
      for (const item of terminals) sides[item.far < station ? 0 : 1].push(item);
      sides.forEach((group, side) => {
        group.sort((left, right) =>
          (side === 0 ? left.lane - right.lane : right.lane - left.lane)
          || left.index - right.index
          || (left.kind === right.kind ? 0 : left.kind === 'takeoff' ? -1 : 1));
        group.forEach((item, k) => {
          result[item.index][item.kind] = (k - (group.length - 1) / 2) * WF_ARC_SLOT;
        });
      });
    }
    return result;
  }

  function arcGeometry(arc, layout, inset, offsets) {
    const slot = offsets || { takeoff: 0, landing: 0 };
    const lane = arc.lane || 0;
    const air = arc.air || 0;
    const ly = layout.rowY[air] - WF_ARC_BASE - WF_ARC_LANE * lane;
    const xa = lampX(arc.from, inset) + (slot.takeoff || 0);
    const xb = lampX(arc.to, inset) + (slot.landing || 0);
    const sign = xb < xa ? -1 : 1;
    const ya = layout.rowY[arc.fromTrack || 0] - 7;
    const yb = layout.rowY[arc.toTrack || 0] - 9;
    return {
      d: 'M' + xa + ',' + ya + 'V' + (ly + 8) + 'Q' + xa + ',' + ly + ' ' + (xa + 8 * sign) + ',' + ly
        + 'H' + (xb - 8 * sign) + 'Q' + xb + ',' + ly + ' ' + xb + ',' + (ly + 8) + 'V' + yb,
      xa, xb, ya, yb, ly, sign,
    };
  }

  // Bug 3 fix: compute parallel branch arcs (`parallelWith`) & multi-phase re-entry jump arcs.
  function cardArcs(phases) {
    if (!Array.isArray(phases) || phases.length < 2) return [];
    const arcs = [];
    const seen = new Set();
    const addArc = (from, to, kind) => {
      if (from < 0 || to < 0 || from === to || from >= phases.length || to >= phases.length) return;
      const key = from + '->' + to + ':' + kind;
      if (seen.has(key)) return;
      seen.add(key);
      arcs.push({ from, to, kind, air: 0, fromTrack: 0, toTrack: 0 });
    };
    const parallelSetOf = (phase) => {
      const set = new Set();
      if (phase && phase.parallel && typeof phase.parallel[Symbol.iterator] === 'function' && typeof phase.parallel !== 'string') {
        for (const item of phase.parallel) if (item) set.add(String(item));
      }
      if (phase && Array.isArray(phase.parallelWith)) {
        for (const item of phase.parallelWith) if (typeof item === 'string' && item) set.add(item);
      }
      return set;
    };
    const parallels = phases.map(parallelSetOf);
    const isParallelPair = (aIdx, bIdx) => {
      const a = phases[aIdx];
      const b = phases[bIdx];
      const pa = parallels[aIdx];
      const pb = parallels[bIdx];
      if (!a || !b) return false;
      const matchA = (b.timelineKey && pa.has(b.timelineKey)) || (b.title !== null && b.title !== undefined && pa.has(String(b.title)));
      const matchB = (a.timelineKey && pb.has(a.timelineKey)) || (a.title !== null && a.title !== undefined && pb.has(String(a.title)));
      return Boolean(matchA || matchB);
    };
    // Connect each parallel band anchor (earliest phase in the parallel cluster) to later members.
    for (let j = 1; j < phases.length; j += 1) {
      let anchor = -1;
      for (let i = 0; i < j; i += 1) {
        if (isParallelPair(i, j)) {
          anchor = i;
          break;
        }
      }
      if (anchor >= 0) addArc(anchor, j, 'parallel');
    }
    // Re-entry arcs when a phase title repeats with at least one intermediate station.
    const lastByTitle = new Map();
    for (let j = 0; j < phases.length; j += 1) {
      const title = phases[j] && phases[j].title;
      if (typeof title === 'string' && title !== '') {
        if (lastByTitle.has(title)) {
          const prev = lastByTitle.get(title);
          if (j - prev > 1) addArc(prev, j, 'reentry');
        }
        lastByTitle.set(title, j);
      }
    }
    return arcs;
  }

  const cardStarted = (phase) => Boolean(phase) && phase.status !== 'pending';
  const cardArcInk = (from, to) => (cardStarted(from) && cardStarted(to) ? 'strong' : 'faint');

  function cardPhaseFold(members) {
    if (members.some((member) => member.status === 'failed')) return 'failed';
    if (members.some((member) => member.status === 'running')) return 'running';
    if (members.some((member) => cardIsCancelled(member.status))) return 'stopped';
    if (members.length) return 'completed';
    return '';
  }

  function cardPhaseStatus(members, run, isLast, closed, stage, entered, partnerOpen) {
    const fold = cardPhaseFold(members);
    const live = run.status === 'running' || run.status === 'pending';
    if (stage) {
      if (!fold) return live ? 'pending' : (run.status === 'completed' && entered ? 'completed' : 'pending');
      if (fold === 'completed' && live && partnerOpen) return 'running';
      return fold;
    }
    if (fold) return fold;
    if (run.status === 'running') return closed ? 'completed' : 'pending';
    if (run.status === 'completed' || !isLast) return 'completed';
    return run.status === 'failed' ? 'failed' : 'stopped';
  }

  // Bug 1 fix: bucket by `(title, titleOrdinal)` (`p:${title}#${ordinal}`) so re-entering the same title never collides.
  function cardPhases(nodePhases, timelinePhases, looseAgents, run) {
    const entries = new Map();
    const bucket = (title, ordinal) => {
      const ord = Number.isFinite(ordinal) && ordinal >= 1 ? Math.floor(ordinal) : 1;
      const id = title === null ? null : 'p:' + title + '#' + ord;
      let entry = entries.get(id);
      if (!entry) {
        entry = {
          key: title === null ? '\u0000' : id,
          title,
          titleOrdinal: title === null ? 1 : ord,
          startedAt: '',
          endedAt: '',
          members: new Map(),
          rounds: 0,
          timelineKey: '',
          parallel: new Set(),
        };
        entries.set(id, entry);
      }
      return entry;
    };
    const put = (entry, member) => {
      const prev = entry.members.get(member.seq);
      if (!prev) {
        entry.members.set(member.seq, { ...member });
        return;
      }
      const settled = prev.status !== 'running' && member.status === 'running';
      entry.members.set(member.seq, {
        ...prev,
        ...member,
        status: settled ? prev.status : member.status,
        label: member.label || prev.label,
        childId: member.childId || prev.childId,
      });
    };
    const fromTimeline = (agent) => ({
      seq: agent.seq,
      label: cardText(agent.label),
      childId: cardText(agent.childId),
      status: agent.status,
      startedAt: cardText(agent.startedAt),
      endedAt: cardText(agent.endedAt),
      detail: cardText(agent.detail),
      ...(agent.key ? { key: cardText(agent.key) } : {}),
      ...(Number.isFinite(agent.durationMs) ? { durationMs: agent.durationMs } : {}),
    });

    const timelineTitleSeen = new Map();
    for (const phase of Array.isArray(timelinePhases) ? timelinePhases : WF_EMPTY) {
      if (!phase || typeof phase !== 'object') continue;
      const title = cardText(phase.title);
      const seen = timelineTitleSeen.get(title) || 0;
      const ordinal = Number.isFinite(phase.titleOrdinal) && phase.titleOrdinal >= 1 ? Math.floor(phase.titleOrdinal) : seen + 1;
      timelineTitleSeen.set(title, Math.max(seen, ordinal));
      const entry = bucket(title, ordinal);
      entry.startedAt = entry.startedAt || cardText(phase.startedAt);
      entry.endedAt = entry.endedAt || cardText(phase.endedAt);
      if (!entry.timelineKey) entry.timelineKey = cardText(phase.key);
      if (Number.isFinite(phase.rounds)) entry.rounds = Math.max(entry.rounds, phase.rounds);
      if (Array.isArray(phase.parallelWith)) {
        for (const other of phase.parallelWith) {
          if (typeof other === 'string' && other) entry.parallel.add(other);
        }
      }
      if (Number.isFinite(phase.observed)) entry.observed = phase.observed;
      if (Number.isFinite(phase.settled)) entry.settled = phase.settled;
      for (const agent of Array.isArray(phase.agents) ? phase.agents : WF_EMPTY) put(entry, fromTimeline(agent));
    }

    if (Array.isArray(looseAgents) && looseAgents.length) {
      const loose = bucket(null, 1);
      for (const agent of looseAgents) put(loose, fromTimeline(agent));
    }

    const nodeTitleSeen = new Map();
    for (const phase of Array.isArray(nodePhases) ? nodePhases : WF_EMPTY) {
      if (!phase || typeof phase !== 'object') continue;
      const title = phase.phase === null || phase.phase === undefined ? null : String(phase.phase);
      let entry;
      if (title === null) {
        entry = bucket(null, 1);
      } else {
        const seen = nodeTitleSeen.get(title) || 0;
        const ordinal = Number.isFinite(phase.titleOrdinal) && phase.titleOrdinal >= 1 ? Math.floor(phase.titleOrdinal) : seen + 1;
        nodeTitleSeen.set(title, Math.max(seen, ordinal));
        entry = bucket(title, ordinal);
      }
      for (const member of Array.isArray(phase.members) ? phase.members : WF_EMPTY) {
        put(entry, { seq: member.seq, label: cardText(member.label), childId: cardText(member.childId), status: member.status });
      }
    }

    const kept = [...entries.values()].filter((entry) => entry.title !== null || entry.members.size > 0);
    const phases = kept.map((entry, index) => {
      const members = [...entry.members.values()].sort((left, right) => Number(left.seq) - Number(right.seq));
      const settled = Number.isFinite(entry.settled) ? entry.settled : members.filter((member) => member.status !== 'running').length;
      const observed = Number.isFinite(entry.observed) ? entry.observed : members.length;
      return {
        key: entry.key,
        title: entry.title,
        titleOrdinal: entry.titleOrdinal,
        timelineKey: entry.timelineKey,
        startedAt: entry.startedAt,
        endedAt: entry.endedAt,
        rounds: entry.rounds,
        parallel: entry.parallel,
        stage: entry.parallel.size > 0,
        members,
        total: observed,
        settled,
        fold: cardPhaseFold(members),
        status: '',
        index,
      };
    });

    const live = run.status === 'running' || run.status === 'pending';
    const open = phases.map((phase) => live && (phase.fold === '' || phase.fold === 'running'));
    for (const phase of phases) {
      const partnerOpen = phase.stage && phases.some((other, index) => index !== phase.index
        && open[index]
        && (phase.parallel.has(other.timelineKey) || (other.title !== null && phase.parallel.has(other.title))));
      phase.status = cardPhaseStatus(
        phase.members, run, phase.index === phases.length - 1, Boolean(phase.endedAt),
        phase.stage, Boolean(phase.startedAt) || phase.members.length > 0, partnerOpen,
      );
    }
    return phases;
  }

  function cardRun(data, live) {
    const has = Boolean(live) && typeof live === 'object';
    const nodeStatus = data && WF_CARD_STATUS_KEY[data.status] ? data.status : 'running';
    const status = has && WF_CARD_ENDING.has(live.status) ? live.status : nodeStatus;
    const run = {
      status,
      name: cardText(data && data.name) || (has ? cardText(live.name) : ''),
      description: cardText(data && data.description) || cardText(data && data.meta && data.meta.description) || (has ? cardText(live.description) : ''),
      startedAt: (has ? cardText(live.startedAt) : '') || cardText(data && data.startedAt),
      endedAt: (has ? cardText(live.endedAt) : '') || cardText(data && data.endedAt),
      stopReason: (has ? cardText(live.stopReason) : '') || cardText(data && data.stopReason),
      tailStub: has && live.tailStub ? live.tailStub : '',
      usage: (has && live.usage) || (data && data.usage) || null,
      log: has && Array.isArray(live.log) ? live.log.filter((line) => line && typeof line.message === 'string') : [],
    };
    run.phases = cardPhases(
      data && Array.isArray(data.phases) ? data.phases : [],
      has && Array.isArray(live.phases) ? live.phases : [],
      has && Array.isArray(live.agents) ? live.agents : [],
      run,
    );
    const tones = new Map();
    const running = new Set();
    let order = 0;
    for (const phase of run.phases) {
      for (const member of phase.members) {
        const key = cardMemberKey(member);
        const byLabel = member.childId && member.label ? 'l:' + member.label : '';
        if (!tones.has(key)) {
          if (byLabel && tones.has(byLabel)) tones.set(key, tones.get(byLabel));
          else {
            tones.set(key, order % WF_CARD_TONES);
            order += 1;
          }
        }
        if (byLabel && !tones.has(byLabel)) tones.set(byLabel, tones.get(key));
        if (member.status === 'running') running.add(key);
      }
    }
    run.tones = tones;
    run.agents = order;
    run.working = running.size;
    return run;
  }

  function cardMemberKey(member) {
    if (!member || typeof member !== 'object') return '';
    if (member.key) return 'k:' + member.key;
    if (member.childId) return 'c:' + member.childId;
    if (member.label) return 'l:' + member.label;
    return 's:' + String(member.seq);
  }

  function cardAvatar(run, member) {
    const tone = run && run.tones && typeof run.tones.get === 'function' ? run.tones.get(cardMemberKey(member)) : undefined;
    return Number.isInteger(tone) ? tone % WF_CARD_TONES : 0;
  }

  function cardDuration(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const pad = (value) => (value < 10 ? '0' : '') + value;
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    return hours ? hours + ':' + pad(minutes) + ':' + pad(total % 60) : minutes + ':' + pad(total % 60);
  }

  function cardSpan(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '';
    const total = Math.round(ms / 1000);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    if (hours) return hours + 'h ' + minutes + 'm';
    if (minutes) return minutes + 'm ' + seconds + 's';
    return seconds + 's';
  }

  function cardFigures(run, hasTimeline) {
    const start = Date.parse(run.startedAt || '');
    const end = Date.parse(run.endedAt || '');
    const duration = Number.isFinite(start) && Number.isFinite(end) ? cardSpan(end - start) : '';
    const known = Boolean(hasTimeline) || run.phases.length > 0;
    return {
      duration: duration || WF_CARD_DASH,
      agents: known ? String(run.agents) : WF_CARD_DASH,
      phases: known ? String(run.phases.length) : WF_CARD_DASH,
    };
  }

  function cardRecord(items, runId) {
    if (!runId || !Array.isArray(items)) return null;
    return items.find((item) => item && typeof item === 'object' && (String(item.runId) === runId || String(item.id) === runId)) || null;
  }

  function cardPinned(members) {
    return members
      .map((member, index) => ({
        member,
        index,
        rank: member.asking === true ? 0 : member.status in WF_CARD_RANK ? WF_CARD_RANK[member.status] : (cardIsCancelled(member.status) ? 3 : 4),
      }))
      .sort((left, right) => left.rank - right.rank || left.index - right.index)
      .slice(0, WF_CARD_PINNED)
      .map((item) => item.member);
  }

  function cardAttention(members) {
    return members
      .map((member, index) => ({ member, index, rank: member.status in WF_CARD_ATTENTION ? WF_CARD_ATTENTION[member.status] : 4 }))
      .sort((left, right) => left.rank - right.rank || left.index - right.index)
      .map((item) => item.member);
  }

  const cardRollBucket = (status) => (cardIsCancelled(status)
    ? 'cancelled' : status === 'completed' || status === 'done' ? 'completed' : status === 'running' || status === 'failed' ? status : 'pending');

  function cardRollGroups(members) {
    return WF_CARD_ROLL_ORDER
      .map((status) => ({ status, members: members.filter((member) => cardRollBucket(member.status) === status) }))
      .filter((group) => group.members.length > 0);
  }

  function cardMotion() {
    return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
  }

  function cardScrollBy(track, left) {
    if (!track) return;
    try {
      if (typeof track.scrollBy === 'function') track.scrollBy({ left, behavior: cardMotion() });
      else track.scrollLeft += left;
    } catch (error) { /* ignore */ }
  }

  function cardReveal(track, column) {
    const box = track.getBoundingClientRect();
    const rect = column.getBoundingClientRect();
    const left = rect.left - box.left + track.scrollLeft;
    const right = left + rect.width;
    const view = track.scrollLeft + track.clientWidth;
    if (left >= track.scrollLeft && right <= view) return;
    try {
      track.scrollTo({ left: Math.max(0, right > view ? right - track.clientWidth : left), behavior: cardMotion() });
    } catch (error) { /* ignore */ }
  }

  const WF_LOGIC = {
    scanWorkflowDraft,
    cardPhases,
    cardArcs,
    cardIsFailed,
    cardIsCancelled,
    aggregateRunTokens,
    aggregateRunCost,
    diffRunArgs,
    formatTimelineMarkdown,
    WF_TEMPLATES,
    timelineLayout,
    assignArcLanes,
    arcTerminalOffsets,
    arcGeometry,
    isValidWorkflowName,
    sanitizeWorkflowSlug,
    timelineWidth,
    stationX,
    lampX,
    foldStations,
    cardRun,
  };

  class WfApiError extends Error {
    constructor(message, code, status) {
      super(message);
      this.name = 'ApiError';
      this.code = code;
      this.status = status;
    }
  }

  async function wfCall(path, { query, body, signal } = {}) {
    let url = WF_API + '/' + path;
    if (query) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
      }
      const text = params.toString();
      if (text) url += '?' + text;
    }
    let response;
    try {
      response = await fetch(url, {
        method: body ? 'POST' : 'GET',
        headers: body
          ? { accept: 'application/json', 'content-type': 'application/json' }
          : { accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal,
        credentials: 'same-origin',
      });
    } catch (error) {
      if (error && error.name === 'AbortError') throw error;
      throw new WfApiError(error && error.message ? error.message : String(error), 'network');
    }
    const text = await response.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch (error) { data = null; }
    }
    if (!response.ok) {
      const err = data && typeof data === 'object' && data.error && typeof data.error === 'object' ? data.error : null;
      const message = err && typeof err.message === 'string' && err.message
        ? err.message
        : (response.statusText || 'HTTP ' + response.status);
      throw new WfApiError(message, err && typeof err.code === 'string' ? err.code : 'http_' + response.status, response.status);
    }
    return data;
  }

  function wfShape(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new WfApiError('', 'shape');
    return data;
  }

  const wfApi = {
    async list(cwd, signal) {
      const data = wfShape(await wfCall('list', { query: { cwd }, signal }));
      if (!Array.isArray(data.items)) throw new WfApiError('', 'shape');
      return data;
    },
    get: (cwd, name, scope, signal) => wfCall('get', { query: { cwd, name, scope }, signal }).then(wfShape),
    async runs(name, signal, limit) {
      const data = wfShape(await wfCall('runs', { query: { ...(name ? { name } : {}), limit: limit || WF_RUNS_LIMIT }, signal }));
      if (!Array.isArray(data.items)) throw new WfApiError('', 'shape');
      return data;
    },
    checkName: ({ name, scope, cwd }, signal) => wfCall('check-name', { query: { name, scope, cwd }, signal }).then(wfShape),
    run: (cwd, name, args, scope, opts) => wfCall('run', { body: { cwd, name, args, ...(scope ? { scope } : {}), ...(opts || {}) } }).then(wfShape),
    create: (cwd, brief) => wfCall('create', { body: { cwd, brief } }).then(wfShape),
    remove: (cwd, name, scope) => wfCall('delete', { body: { cwd, name, ...(scope ? { scope } : {}) } }).then(wfShape),
    promote: (cwd, name, mode, sessionId) => wfCall('promote', { body: { cwd, name, ...(mode ? { mode } : {}), ...(sessionId ? { sessionId } : {}) } }).then(wfShape),
    moveToProject: (cwd, name, force) => wfCall('move-to-project', { body: { cwd, name, ...(force ? { force: true } : {}) } }).then(wfShape),
    revise: ({ name, scope, cwd, sessionId, instructions }) => wfCall('revise', { body: { name, ...(scope ? { scope } : {}), ...(cwd ? { cwd } : {}), ...(sessionId ? { sessionId } : {}), ...(instructions ? { instructions } : {}) } }).then(wfShape),
    saveFromSession: (payload) => wfCall('save-from-session', { body: payload }).then(wfShape),
    importFile: (payload) => wfCall('import-file', { body: payload }).then(wfShape),
    updateMeta: (cwd, name, scope, meta) => wfCall('update-meta', { body: { cwd, name, ...(scope ? { scope } : {}), meta } }).then(wfShape),
    updateScript: (cwd, name, scope, content) => wfCall('update-script', { body: { cwd, name, ...(scope ? { scope } : {}), content } }).then(wfShape),
    stop: (runId) => wfCall('stop', { body: { runId } }).then(wfShape),
    timeline: (runId, signal) => wfCall('timeline', { query: { runId }, signal }).then(wfShape),
  };

  function wfErrorText(error, wt) {
    if (error instanceof WfApiError) {
      if (error.code === 'network') return wt('error.network', { message: error.message });
      if (error.code === 'shape') return wt('error.shape');
      return error.message;
    }
    return error && error.message ? error.message : String(error);
  }
  const wfErrorCode = (error) => (error instanceof WfApiError && error.code && error.code !== 'network' && error.code !== 'shape' ? error.code : '');
  const wfIsAbort = (error) => Boolean(error) && error.name === 'AbortError';

  function wfBasename(p) {
    const text = String(p || '').replace(/[\\/]+$/, '');
    return text.split(/[\\/]/).pop() || String(p || '');
  }

  function wfSameItem(left, right) {
    return Boolean(left && right) && left.name === right.name && (left.scope || 'global') === (right.scope || 'global');
  }

  function wfScopeOf(item) {
    return item && item.scope === 'project' ? 'project' : 'global';
  }

  function wfToProject(workspace) {
    if (typeof workspace === 'string') return { id: workspace, path: workspace, title: wfBasename(workspace) };
    const rootPath = String(workspace && (workspace.path || workspace.cwd || workspace.root || workspace.id || ''));
    return {
      id: String((workspace && workspace.id) || rootPath),
      path: rootPath,
      title: String((workspace && (workspace.title || workspace.name)) || wfBasename(rootPath)),
    };
  }

  function wfMainSessionId(sessionList) {
    if (!sessionList || typeof sessionList !== 'object') return null;
    if (typeof sessionList.activeId === 'string' && sessionList.activeId) return sessionList.activeId;
    if (typeof sessionList.currentId === 'string' && sessionList.currentId) return sessionList.currentId;
    if (Array.isArray(sessionList.items)) {
      const found = sessionList.items.find((s) => s && (s.active || s.selected) && s.id);
      if (found) return found.id;
    }
    return null;
  }

  function wfCompactJson(value) {
    if (!value || typeof value !== 'object') return '';
    const keys = Object.keys(value);
    if (keys.length === 0) return '';
    try { return JSON.stringify(value); } catch (error) { return ''; }
  }

  function wfArgsSummary(args) {
    if (!args || typeof args !== 'object') return '';
    const parts = [];
    for (const [key, value] of Object.entries(args)) {
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      parts.push(key + '=' + String(text).replace(/\s+/g, ' '));
    }
    return parts.join(' \u00b7 ');
  }

  function wfDurationText(ms, wt) {
    if (!Number.isFinite(ms)) return '';
    const seconds = Math.max(0, Math.floor(ms / 1000));
    if (seconds < 60) return wt(WF_DURATION_KEY.seconds, { s: seconds });
    if (seconds < 3600) return wt(WF_DURATION_KEY.minutes, { m: Math.floor(seconds / 60), s: seconds % 60 });
    if (seconds < 86400) return wt(WF_DURATION_KEY.hours, { h: Math.floor(seconds / 3600), m: Math.floor((seconds % 3600) / 60) });
    return wt(WF_DURATION_KEY.days, { d: Math.floor(seconds / 86400), h: Math.floor((seconds % 86400) / 3600) });
  }

  function wfSpanText(startedAt, endedAt, running, now, wt) {
    const start = Date.parse(startedAt);
    if (!Number.isFinite(start)) return '';
    if (endedAt) return wfDurationText(Date.parse(endedAt) - start, wt);
    if (!running) return '';
    const elapsed = wfDurationText(now - start, wt);
    return elapsed ? wt('timeline.runningFor', { duration: elapsed }) : '';
  }

  function wfDurationOf(record, running, now, wt) {
    if (record && Number.isFinite(record.durationMs)) return wfDurationText(record.durationMs, wt);
    const span = record ? wfSpanText(record.startedAt, record.endedAt, running, now, wt) : '';
    return span || WF_TIMELINE_UNKNOWN;
  }

  const wfStampFormatters = new Map();
  const wfRelativeFormatters = new Map();
  const wfClockFormatters = new Map();

  function wfStamp(iso, locale) {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return null;
    let formatter = wfStampFormatters.get(locale);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
      wfStampFormatters.set(locale, formatter);
    }
    return formatter.format(new Date(ms));
  }

  function wfRelative(iso, locale, wt, now) {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '';
    const minutes = Math.round((now - ms) / 60000);
    if (minutes === 0) return wt('time.justNow');
    const [unit, value] = Math.abs(minutes) < 60
      ? ['minute', minutes]
      : Math.abs(minutes) < 1440 ? ['hour', Math.round(minutes / 60)] : ['day', Math.round(minutes / 1440)];
    let formatter = wfRelativeFormatters.get(locale);
    if (!formatter) {
      formatter = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
      wfRelativeFormatters.set(locale, formatter);
    }
    return formatter.format(-value, unit);
  }

  function wfClockText(iso, locale) {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return typeof iso === 'string' ? iso : '';
    let formatter = wfClockFormatters.get(locale);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
      wfClockFormatters.set(locale, formatter);
    }
    return formatter.format(new Date(ms));
  }

  async function wfCopyText(text) {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(String(text));
        return true;
      }
    } catch (error) { /* fallback */ }
    try {
      const area = document.createElement('textarea');
      area.value = String(text);
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return Boolean(ok);
    } catch (error) {
      return false;
    }
  }

  function wfDownloadScript(name, scriptText) {
    if (typeof document === 'undefined' || !document.body || typeof Blob !== 'function' || typeof URL === 'undefined') return false;
    try {
      const blob = new Blob([String(scriptText || '')], { type: 'text/javascript;charset=utf-8' });
      const href = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = href;
      a.download = String(name || 'workflow') + '.dwf.js';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => { try { URL.revokeObjectURL(href); } catch (e) { /* ignore */ } }, 1000);
      return true;
    } catch (error) {
      return false;
    }
  }

  function mountWorkflows(ctx, bridge, React, ReactDOM) {
    const h = React.createElement;
    const { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback, useSyncExternalStore } = React;
    const useIsoLayoutEffect = useLayoutEffect || useEffect;

    ctx.effect(() => ctx.locale.register(WF_NS, WF_DICTS), WF_PLUGIN_ID + ': dictionaries');
    let boundWt = null;
    try {
      boundWt = ctx.locale && typeof ctx.locale.bind === 'function' ? ctx.locale.bind(WF_NS) : null;
    } catch (error) {
      boundWt = null;
    }
    const wt = (key, params) => {
      const lang = typeof bridge.currentLang === 'function' ? bridge.currentLang() : 'en';
      let text;
      try {
        text = typeof boundWt === 'function' ? boundWt(key, params) : undefined;
      } catch (error) {
        text = undefined;
      }
      if (typeof text !== 'string' || text === '' || text === key) {
        const dict = WF_DICTS[lang] || WF_DICTS.en;
        text = dict[key] ?? WF_DICTS.en[key] ?? WF_DICTS.zh[key] ?? key;
      }
      if (params && typeof text === 'string') {
        for (const name of Object.keys(params)) {
          const token = '{' + name + '}';
          if (text.indexOf(token) >= 0) text = text.split(token).join(String(params[name]));
        }
      }
      return text;
    };

    for (const stale of document.head.querySelectorAll('style[data-plugin="' + WF_STYLE_ID + '"]')) stale.remove();
    const wfStyle = document.createElement('style');
    wfStyle.textContent = WF_CSS;
    wfStyle.setAttribute('data-plugin', WF_STYLE_ID);
    document.head.appendChild(wfStyle);
    ctx.effect(() => () => wfStyle.remove(), WF_PLUGIN_ID + ': styles');

    const wfDelay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

    // Shared reactive stores for mounted run cards (Feature D collapse check), drawer, toast, and Hub navigation.
    const activeRunCards = new Map(); // runId/name -> count
    const cardPresenceListeners = new Set();
    const notifyCardPresence = () => { for (const fn of [...cardPresenceListeners]) { try { fn(); } catch (e) { /* ignore */ } } };
    const cardPresenceStore = {
      register(id, name) {
        const keys = [id ? 'id:' + id : '', name ? 'n:' + name : ''].filter(Boolean);
        for (const k of keys) activeRunCards.set(k, (activeRunCards.get(k) || 0) + 1);
        if (keys.length) notifyCardPresence();
        return () => {
          for (const k of keys) {
            const next = (activeRunCards.get(k) || 1) - 1;
            if (next <= 0) activeRunCards.delete(k);
            else activeRunCards.set(k, next);
          }
          if (keys.length) notifyCardPresence();
        };
      },
      has(id, name) {
        return Boolean((id && activeRunCards.has('id:' + id)) || (name && activeRunCards.has('n:' + name)));
      },
      subscribe(fn) { cardPresenceListeners.add(fn); return () => cardPresenceListeners.delete(fn); },
    };

    const drawerListeners = new Set();
    let drawerState = null; // null | { run, seq }
    const drawerStore = {
      getSnapshot: () => drawerState,
      subscribe(fn) { drawerListeners.add(fn); return () => drawerListeners.delete(fn); },
      open(run) {
        if (!run) return;
        drawerState = { run, seq: Date.now() + Math.random() };
        for (const fn of [...drawerListeners]) { try { fn(); } catch (e) { /* ignore */ } }
      },
      close() {
        if (!drawerState) return;
        drawerState = null;
        for (const fn of [...drawerListeners]) { try { fn(); } catch (e) { /* ignore */ } }
      },
    };

    const toastListeners = new Set();
    let globalToast = null;
    let globalToastTimer = null;
    const toastStore = {
      getSnapshot: () => globalToast,
      subscribe(fn) { toastListeners.add(fn); return () => toastListeners.delete(fn); },
      show(text, tone) {
        if (globalToastTimer) clearTimeout(globalToastTimer);
        globalToast = text ? { text: String(text), tone: tone || 'success', id: Date.now() + Math.random() } : null;
        for (const fn of [...toastListeners]) { try { fn(); } catch (e) { /* ignore */ } }
        if (globalToast && globalToast.tone !== 'error') {
          globalToastTimer = setTimeout(() => { toastStore.clear(); }, WF_NOTICE_MS);
        }
      },
      clear() {
        if (globalToastTimer) clearTimeout(globalToastTimer);
        globalToastTimer = null;
        if (!globalToast) return;
        globalToast = null;
        for (const fn of [...toastListeners]) { try { fn(); } catch (e) { /* ignore */ } }
      },
    };
    ctx.effect(() => () => { if (globalToastTimer) clearTimeout(globalToastTimer); }, WF_PLUGIN_ID + ': toast');

    const hubListeners = new Set();
    let hubNavState = { seq: 0, select: null };
    const hubNavStore = {
      getSnapshot: () => hubNavState,
      subscribe(fn) { hubListeners.add(fn); return () => hubListeners.delete(fn); },
      request(selectTarget) {
        hubNavState = { seq: hubNavState.seq + 1, select: selectTarget || null };
        for (const fn of [...hubListeners]) { try { fn(); } catch (e) { /* ignore */ } }
      },
    };

    // ---- Shared Hooks & SSE --------------------------------------------------------
    function useResource(load, { enabled = true, key = null } = {}) {
      const idle = () => ({ status: 'idle', data: undefined, error: undefined, key });
      const loading = () => ({ status: 'loading', data: undefined, error: undefined, key });
      const [state, setState] = useState(enabled ? loading : idle);
      const [attempt, setAttempt] = useState(0);
      const loadRef = useRef(load);
      loadRef.current = load;
      const generation = useRef(0);
      const keyRef = useRef(key);
      useEffect(() => {
        const id = ++generation.current;
        const changed = keyRef.current !== key;
        keyRef.current = key;
        if (!enabled) return undefined;
        const controller = new AbortController();
        let alive = true;
        setState((prev) => (changed || prev.data === undefined ? loading() : { status: 'refreshing', data: prev.data, error: undefined, key }));
        Promise.resolve()
          .then(() => loadRef.current(controller.signal))
          .then(
            (data) => { if (alive && id === generation.current) setState({ status: 'ready', data, error: undefined, key }); },
            (error) => {
              if (!alive || id !== generation.current || wfIsAbort(error)) return;
              setState((prev) => ({ status: 'error', data: prev.data, error, key }));
            },
          );
        return () => { alive = false; controller.abort(); };
      }, [enabled, key, attempt]);
      const retry = useCallback(() => setAttempt((value) => value + 1), []);
      const current = state.key === key ? state : (enabled ? loading() : idle());
      return useMemo(() => ({ ...current, retry }), [current, retry]);
    }

    function useInterval(ms, callback) {
      const callbackRef = useRef(callback);
      callbackRef.current = callback;
      useEffect(() => {
        if (ms == null) return undefined;
        const id = setInterval(() => callbackRef.current(), ms);
        return () => clearInterval(id);
      }, [ms]);
    }

    function useDocumentVisible() {
      const [visible, setVisible] = useState(() => typeof document === 'undefined' || document.visibilityState !== 'hidden');
      useEffect(() => {
        if (typeof document === 'undefined') return undefined;
        const onChange = () => setVisible(document.visibilityState !== 'hidden');
        document.addEventListener('visibilitychange', onChange);
        return () => document.removeEventListener('visibilitychange', onChange);
      }, []);
      return visible;
    }

    function useTick(ms) {
      const [now, setNow] = useState(() => Date.now());
      useInterval(ms, () => setNow(Date.now()));
      return now;
    }

    // EventSource SSE updates with automatic polling fallback.
    function useWorkflowEvents({ enabled, onRuns, onTimeline }) {
      const [sseOk, setSseOk] = useState(false);
      const runsRef = useRef(onRuns);
      const timelineRef = useRef(onTimeline);
      runsRef.current = onRuns;
      timelineRef.current = onTimeline;
      useEffect(() => {
        if (!enabled || typeof EventSource !== 'function') {
          setSseOk(false);
          return undefined;
        }
        let closed = false;
        let source = null;
        try {
          source = new EventSource(WF_API + '/events');
        } catch (error) {
          setSseOk(false);
          return undefined;
        }
        source.onopen = () => {
          if (!closed) setSseOk(true);
        };
        source.onerror = () => {
          if (!closed) setSseOk(false);
        };
        const handleMsg = (event) => {
          if (closed || !event || typeof event.data !== 'string') return;
          try {
            const payload = JSON.parse(event.data);
            if (!payload || typeof payload !== 'object') return;
            if (payload.type === 'runs' && typeof runsRef.current === 'function') runsRef.current(payload);
            else if (payload.type === 'timeline' && typeof timelineRef.current === 'function') timelineRef.current(payload);
          } catch (error) { /* ignore malformed frame */ }
        };
        source.onmessage = handleMsg;
        source.addEventListener('runs', handleMsg);
        source.addEventListener('timeline', handleMsg);
        return () => {
          closed = true;
          try { source.close(); } catch (error) { /* ignore */ }
        };
      }, [enabled]);
      return sseOk;
    }

    // ---- Glyphs & Small Primitives -------------------------------------------------
    function glyph(props, ...children) {
      return h('svg', {
        viewBox: '0 0 16 16', width: 16, height: 16, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, ...props,
      }, ...children);
    }

    const flowGlyph = (props) => glyph(props,
      h('rect', { key: 'a', x: 5, y: 1.75, width: 6, height: 3.5, rx: 1.25 }),
      h('rect', { key: 'b', x: 1, y: 10.75, width: 6, height: 3.5, rx: 1.25 }),
      h('rect', { key: 'c', x: 9, y: 10.75, width: 6, height: 3.5, rx: 1.25 }),
      h('path', { key: 'd', d: 'M8 5.25v1.25a1.5 1.5 0 0 1-1.5 1.5h-1A1.5 1.5 0 0 0 4 9.5v1.25' }),
      h('path', { key: 'e', d: 'M8 6.5a1.5 1.5 0 0 0 1.5 1.5h1A1.5 1.5 0 0 1 12 9.5v1.25' }));

    const Glyph = {
      plus: () => glyph({}, h('path', { d: 'M8 3v10M3 8h10' })),
      close: () => glyph({}, h('path', { d: 'M4 4l8 8M12 4l-8 8' })),
      chevron: () => glyph({ width: 12, height: 12 }, h('path', { d: 'M4 6l4 4 4-4' })),
      back: () => glyph({ width: 14, height: 14 }, h('path', { d: 'M9.5 3.5L5 8l4.5 4.5' })),
      folder: () => glyph({}, h('path', { d: 'M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.5 1.5h4.7A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z' })),
      search: () => glyph({}, h('circle', { cx: 7, cy: 7, r: 4.25 }), h('path', { d: 'M10.25 10.25L13.5 13.5' })),
      play: () => glyph({}, h('path', { d: 'M5.5 3.5v9l7-4.5z', fill: 'currentColor', stroke: 'none' })),
      copy: () => glyph({}, h('rect', { x: 5.5, y: 5.5, width: 8, height: 8, rx: 1.5 }), h('path', { d: 'M10.5 3.5v-1a1 1 0 0 0-1-1h-7a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h1' })),
      check: () => glyph({}, h('path', { d: 'M3.5 8.5l3 3 6-7' })),
      warn: (props) => glyph(props, h('path', { d: 'M8 2.5l6 10.5H2z' }), h('path', { d: 'M8 6.5v3' }), h('path', { d: 'M8 11.25h.01' })),
      open: () => glyph({}, h('path', { d: 'M6.5 3.5h-3v9h9v-3' }), h('path', { d: 'M9.5 2.5h4v4M13.5 2.5l-6 6' })),
      up: () => glyph({}, h('path', { d: 'M4.5 9.5L8 6l3.5 3.5' })),
      pencil: () => glyph({}, h('path', { d: 'M9.5 3.5l3 3M3 13l.75-3.25 7-7a1.06 1.06 0 0 1 1.5 0l1 1a1.06 1.06 0 0 1 0 1.5l-7 7z' })),
      refresh: () => glyph({ width: 14, height: 14 }, h('path', { d: 'M13 8a5 5 0 1 1-1.35-3.42' }), h('path', { d: 'M13 2.75v2.75h-2.75' })),
      upload: () => glyph({ width: 14, height: 14 }, h('path', { d: 'M8 10V3M5 5.5L8 2.5l3 3' }), h('path', { d: 'M3 10.5v2a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-2' })),
      download: () => glyph({ width: 14, height: 14 }, h('path', { d: 'M8 2.5v7M5 7l3 3 3-3' }), h('path', { d: 'M3 10.5v2a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-2' })),
      more: () => glyph({ width: 14, height: 14 }, h('circle', { cx: 3.5, cy: 8, r: 1, fill: 'currentColor', stroke: 'none' }), h('circle', { cx: 8, cy: 8, r: 1, fill: 'currentColor', stroke: 'none' }), h('circle', { cx: 12.5, cy: 8, r: 1, fill: 'currentColor', stroke: 'none' })),
      bookmark: () => glyph({ width: 12, height: 12 }, h('path', { d: 'M4 2.5h8a.5.5 0 0 1 .5.5v10.5L8 10.5 3.5 13.5V3a.5.5 0 0 1 .5-.5z' })),
      timeline: () => glyph({ width: 12, height: 12 }, h('circle', { cx: 4, cy: 4, r: 1.5 }), h('circle', { cx: 4, cy: 12, r: 1.5 }), h('path', { d: 'M4 5.5v5M7.5 4h5M7.5 8h4M7.5 12h5' })),
      star: (filled) => glyph({ width: 13, height: 13 }, h('path', { d: 'M8 2.2l1.8 3.6 4 .6-2.9 2.8.7 4-3.6-1.9-3.6 1.9.7-4-2.9-2.8 4-.6z', fill: filled ? 'currentColor' : 'none' })),
      clock: () => glyph({ width: 13, height: 13 }, h('circle', { cx: 8, cy: 8, r: 5.5 }), h('path', { d: 'M8 4.8V8l2.2 1.4' })),
      template: () => glyph({ width: 13, height: 13 }, h('rect', { x: 2.2, y: 2.5, width: 11.6, height: 11, rx: 1.8 }), h('path', { d: 'M2.2 6h11.6M6.5 6v7.5' })),
    };

    const WF_FALLBACK_SETTINGS = { modules: { workflows: true } };
    const WF_NO_PINS = { getSnapshot: () => WF_EMPTY, subscribe: () => () => {}, has: () => false, toggle() {} };
    const wfSettingsStore = bridge.visorSettingsStore || { getSnapshot: () => WF_FALLBACK_SETTINGS, subscribe: () => () => {} };
    const wfPins = bridge.wfPinsStore || WF_NO_PINS;

    const CARD_GLYPH = {
      chevron: (props) => glyph(props, h('path', { d: 'M4 6l4 4 4-4' })),
      check: (props) => glyph(props, h('path', { d: 'M3.5 8.5l3 3 6-7' })),
      cross: (props) => glyph(props, h('path', { d: 'M5 5l6 6M11 5l-6 6' })),
      stop: (props) => glyph(props, h('rect', { x: 4, y: 4, width: 8, height: 8, rx: 1.5, fill: 'currentColor', stroke: 'none' })),
      close: (props) => glyph(props, h('path', { d: 'M4 4l8 8M12 4l-8 8' })),
      open: (props) => glyph(props, h('path', { d: 'M6.5 3.5h-3v9h9v-3' }), h('path', { d: 'M9.5 2.5h4v4M13.5 2.5l-6 6' })),
      script: (props) => glyph(props, h('path', { d: 'M4.5 2.5h5.5l2.5 2.5v8a.5.5 0 0 1-.5.5h-7a.5.5 0 0 1-.5-.5v-10a.5.5 0 0 1 .5-.5z' }), h('path', { d: 'M6 8.5h4M6 10.5h4' })),
      go: (props) => glyph(props, h('path', { d: 'M5.5 10.5l5-5' }), h('path', { d: 'M6.5 5.5h4v4' })),
      play: (props) => glyph(props, h('path', { d: 'M5.5 3.5v9l7-4.5z', fill: 'currentColor', stroke: 'none' })),
      loader: (props) => glyph({ ...props, className: 'dwf-rc-spin' }, h('path', { d: 'M13.5 8a5.5 5.5 0 1 1-3.8-5.25' })),
      repeat: (props) => glyph(props, h('path', { d: 'M11 4.5H5.5a3 3 0 0 0 0 6H9' }), h('path', { d: 'M8.5 2.5l2 2-2 2M9.5 12.5l2-2-2-2' })),
      pencil: (props) => glyph(props, h('path', { d: 'M9.5 3.5l3 3M3 13l.75-3.25 7-7a1.06 1.06 0 0 1 1.5 0l1 1a1.06 1.06 0 0 1 0 1.5l-7 7z' })),
    };

    function Button({ variant = 'outline', size = 'md', busy, icon, className, children, disabled, ...rest }) {
      return h('button', {
        type: 'button',
        className: wfCls('dwf-btn', variant && 'dwf-btn--' + variant, size === 'sm' && 'dwf-btn--sm', size === 'icon' && 'dwf-btn--icon', className),
        'aria-busy': busy || undefined,
        disabled: busy || disabled,
        ...rest,
      }, busy ? h('span', { className: 'dwf-spinner', key: 'busy' }) : icon, children);
    }

    function Tag({ kind, label, title }) {
      return h('span', { className: wfCls('dwf-tag', kind && 'dwf-tag--' + kind), title }, label);
    }
    const SCOPE_KEY = {
      project: { label: 'scope.project', hint: 'scope.project.hint' },
      global: { label: 'scope.global', hint: 'scope.global.hint' },
    };
    const ScopeTag = ({ scope }) => Tag({ kind: scope, label: wt(SCOPE_KEY[scope].label), title: wt(SCOPE_KEY[scope].hint) });

    function ErrorBox({ title, error, onRetry, compact }) {
      const code = wfErrorCode(error);
      return h('div', { className: wfCls('dwf-errorBox', compact && 'dwf-errorBox--compact'), role: 'alert' },
        h('span', { className: 'dwf-errorBoxIcon' }, Glyph.warn({ width: compact ? 16 : 24, height: compact ? 16 : 24 })),
        h('div', { className: 'dwf-errorBoxBody' },
          h('p', { className: 'dwf-errorBoxTitle' }, title),
          h('p', { className: 'dwf-errorBoxText' }, wfErrorText(error, wt), code ? h('span', { className: 'dwf-errorBoxCode' }, code) : null)),
        onRetry ? h(Button, { variant: 'outline', size: 'sm', onClick: onRetry }, wt('action.retry')) : null);
    }

    function State({ icon, title, children, action, role = 'status' }) {
      return h('div', { className: 'dwf-state' },
        icon,
        h('div', { className: 'dwf-stateBody', role }, title ? h('h2', { className: 'dwf-stateTitle' }, title) : null, children),
        action);
    }
    const Loading = ({ label }) => State({ icon: h('span', { className: 'dwf-spinner', 'aria-hidden': true }), children: label ? h('p', null, label) : null });
    const Blank = ({ size }) => flowGlyph({ width: size, height: size, className: 'dwf-stateIcon' });
    function ErrorState({ title, error, onRetry }) {
      const code = wfErrorCode(error);
      return State({
        role: 'alert',
        icon: h('span', { className: 'dwf-stateIcon' }, Glyph.warn({ width: 24, height: 24 })),
        title,
        children: h('p', { className: 'dwf-stateDetail' }, wfErrorText(error, wt), code ? h('span', { className: 'dwf-errorBoxCode' }, code) : null),
        action: onRetry ? h(Button, { variant: 'outline', onClick: onRetry }, wt('action.retry')) : null,
      });
    }

    const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
    const wfFocusables = (root) => (root ? Array.from(root.querySelectorAll(FOCUSABLE)) : []);

    function computeAnchoredPos(anchorEl, boxW, boxH, alignRight) {
      if (!anchorEl || typeof anchorEl.getBoundingClientRect !== 'function' || typeof window === 'undefined') {
        return { top: 80, left: 80 };
      }
      const rect = anchorEl.getBoundingClientRect();
      const vw = window.innerWidth || 1024;
      const vh = window.innerHeight || 768;
      let left = alignRight ? rect.right - boxW : rect.left;
      left = Math.max(12, Math.min(left, vw - boxW - 12));
      let top = rect.bottom + 6;
      if (top + boxH > vh - 12 && rect.top - boxH - 6 >= 12) top = rect.top - boxH - 6;
      else top = Math.max(12, Math.min(top, vh - boxH - 12));
      return { top: Math.round(top), left: Math.round(left) };
    }

    function Dialog({ title, intro, onClose, busy, initialFocus, returnFocusTo, footer, children }) {
      const panelRef = useRef(null);
      const titleId = useMemo(() => 'dwf-dialog-title-' + Math.random().toString(36).slice(2), []);
      useEffect(() => {
        const previous = typeof document !== 'undefined' ? document.activeElement : null;
        const panel = panelRef.current;
        if (panel) {
          const target = (initialFocus && panel.querySelector(initialFocus)) || wfFocusables(panel)[0] || panel;
          if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
        }
        return () => {
          let trigger = null;
          try { trigger = returnFocusTo ? returnFocusTo() : null; } catch (error) { trigger = null; }
          const target = trigger && trigger.isConnected ? trigger : previous;
          if (target && target.isConnected && typeof target.focus === 'function') target.focus({ preventScroll: true });
        };
      }, []);
      const onKeyDown = (event) => {
        if (event.key === 'Escape') {
          if (busy) return;
          event.preventDefault();
          event.stopPropagation();
          onClose();
          return;
        }
        const panel = panelRef.current;
        if (event.key !== 'Tab' || !panel) return;
        const nodes = wfFocusables(panel);
        if (nodes.length === 0) {
          event.preventDefault();
          panel.focus();
          return;
        }
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        const active = document.activeElement;
        if (event.shiftKey && (active === first || active === panel)) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (active === last || active === panel)) {
          event.preventDefault();
          first.focus();
        }
      };
      if (typeof document === 'undefined' || !document.body) return null;
      return ReactDOM.createPortal(
        h('div', {
          className: 'dwf-overlay',
          'data-window-drag-exclude': '',
          onKeyDown,
          onMouseDown: (event) => { if (event.target === event.currentTarget && !busy) onClose(); },
        },
          h('div', { className: 'dwf-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId, ref: panelRef, tabIndex: -1 },
            h('div', { className: 'dwf-dialogHeader' },
              h('div', { className: 'dwf-dialogHeading' },
                h('h2', { id: titleId, className: 'dwf-dialogTitle' }, title),
                intro ? h('p', { className: 'dwf-dialogIntro' }, intro) : null),
              h('button', { type: 'button', className: 'dwf-btn dwf-btn--icon', 'aria-label': wt('dialog.close'), disabled: Boolean(busy), onClick: onClose }, Glyph.close())),
            h('div', { className: 'dwf-dialogBody' }, children),
            footer ? h('div', { className: 'dwf-dialogFooter' }, footer) : null)),
        document.body,
      );
    }

    // ---- Form Fields & Dialogs -----------------------------------------------------
    function initialValues(specs) {
      const values = {};
      for (const [name, spec] of Object.entries(specs)) {
        if (!spec || spec.default === undefined) values[name] = '';
        else if (spec.type === 'json') values[name] = JSON.stringify(spec.default);
        else values[name] = String(spec.default);
      }
      return values;
    }

    function buildArgs(specs, values) {
      const args = {};
      const errors = {};
      for (const [name, spec] of Object.entries(specs)) {
        const type = (spec && spec.type) || 'string';
        const text = String(values[name] ?? '').trim();
        if (text === '') {
          if (spec && spec.required) errors[name] = 'run.required';
          continue;
        }
        if (type === 'number') {
          const value = Number(text);
          if (!Number.isFinite(value)) errors[name] = 'run.number';
          else args[name] = value;
        } else if (type === 'boolean') {
          args[name] = text === 'true';
        } else if (type === 'json') {
          try { args[name] = JSON.parse(text); } catch (error) { errors[name] = 'run.json'; }
        } else {
          args[name] = text;
        }
      }
      return { args, errors };
    }

    function presetText(type, value) {
      if (value === undefined || value === null) return undefined;
      if (type === 'json') {
        try { return JSON.stringify(value); } catch (error) { return undefined; }
      }
      return typeof value === 'string' ? value : String(value);
    }

    function presetSpecs(specs, preset) {
      const extra = {};
      if (preset && typeof preset === 'object') {
        for (const name of Object.keys(preset)) {
          if (!Object.prototype.hasOwnProperty.call(specs, name)) extra[name] = { type: 'string', required: false };
        }
      }
      return { specs: { ...specs, ...extra }, extra: Object.keys(extra) };
    }

    function Field({ name, spec, value, error, onChange }) {
      const type = (spec && spec.type) || 'string';
      const required = Boolean(spec && spec.required);
      const id = 'dwf-arg-' + name;
      const errId = id + '-error';
      const common = {
        id,
        className: 'dwf-input',
        value,
        'data-arg': name,
        'aria-required': required ? 'true' : undefined,
        'aria-invalid': error ? 'true' : undefined,
        'aria-describedby': error ? errId : undefined,
      };
      let control;
      if (type === 'boolean') {
        control = h('select', { ...common, onChange: (event) => onChange(name, event.target.value) },
          h('option', { value: '' }, wt('args.none')),
          h('option', { value: 'true' }, 'true'),
          h('option', { value: 'false' }, 'false'));
      } else if (type === 'number') {
        control = h('input', { ...common, type: 'text', inputMode: 'decimal', onChange: (event) => onChange(name, event.target.value) });
      } else if (type === 'json') {
        control = h('textarea', { ...common, className: 'dwf-input dwf-input--code', spellCheck: false, onChange: (event) => onChange(name, event.target.value) });
      } else {
        control = h('input', { ...common, type: 'text', onChange: (event) => onChange(name, event.target.value) });
      }
      return h('div', { className: 'dwf-field' },
        h('label', { className: 'dwf-label', htmlFor: id },
          name,
          required ? h('span', { className: 'dwf-required', 'aria-hidden': true }, '*') : null,
          h('span', { className: 'dwf-labelType' }, type)),
        control,
        spec && spec.description ? h('p', { className: 'dwf-hint' }, spec.description) : null,
        error ? h('p', { className: 'dwf-fieldError', id: errId, role: 'alert' }, error) : null);
    }

    function RunDialog({ workflow, preset, projects, defaultCwd, onSubmit, onClose, returnFocusTo }) {
      const declared = workflow && workflow.args && typeof workflow.args === 'object' ? workflow.args : {};
      const { specs } = presetSpecs(declared, preset);
      const names = Object.keys(specs);
      const isGlobal = workflow && wfScopeOf(workflow) === 'global';
      const projectList = Array.isArray(projects) ? projects : WF_EMPTY;
      const [runCwd, setRunCwd] = useState(() => defaultCwd || (projectList[0] ? projectList[0].path : ''));
      const [values, setValues] = useState(() => {
        const next = initialValues(specs);
        for (const [name, spec] of Object.entries(specs)) {
          const text = presetText((spec && spec.type) || 'string', preset && typeof preset === 'object' ? preset[name] : undefined);
          if (text !== undefined) next[name] = text;
        }
        return next;
      });
      const [errors, setErrors] = useState({});
      const [submitting, setSubmitting] = useState(false);
      const [failure, setFailure] = useState(null);
      const alive = useRef(true);
      const formRef = useRef(null);
      useEffect(() => () => { alive.current = false; }, []);
      const change = (name, value) => {
        setValues((prev) => ({ ...prev, [name]: value }));
        setErrors((prev) => (prev[name] ? { ...prev, [name]: undefined } : prev));
      };
      const submit = async (event) => {
        event.preventDefault();
        if (submitting) return;
        const { args, errors: found } = buildArgs(specs, values);
        const firstBad = names.find((name) => found[name]);
        setErrors(found);
        if (firstBad) {
          const field = formRef.current && formRef.current.querySelector('[data-arg="' + firstBad + '"]');
          if (field) field.focus();
          return;
        }
        setSubmitting(true);
        setFailure(null);
        try {
          await onSubmit(args, runCwd || defaultCwd);
        } catch (error) {
          if (alive.current) setFailure(error);
        } finally {
          if (alive.current) setSubmitting(false);
        }
      };
      const shown = names.filter((name) => errors[name]);
      return h(Dialog, {
        title: wt('run.title', { name: workflow.name }),
        intro: workflow.shadowed ? wt('run.global') : wt('run.intro'),
        onClose,
        busy: submitting,
        initialFocus: isGlobal && projectList.length > 0 ? '#dwf-run-cwd' : '[data-arg]',
        returnFocusTo,
        footer: [
          h(Button, { key: 'cancel', disabled: submitting, onClick: onClose }, wt('action.cancel')),
          h(Button, { key: 'run', variant: 'primary', busy: submitting, type: 'submit', form: 'dwf-run-form' }, Glyph.play(), wt('run.submit')),
        ],
      },
        h('form', { id: 'dwf-run-form', ref: formRef, noValidate: true, onSubmit: submit },
          failure ? h(ErrorBox, { key: 'failure', title: wt('run.error'), error: failure, compact: true }) : null,
          isGlobal && projectList.length > 0
            ? h('div', { className: 'dwf-field', key: 'cwd-picker' },
              h('label', { className: 'dwf-label', htmlFor: 'dwf-run-cwd' }, wt('hub.runIn')),
              h('select', {
                id: 'dwf-run-cwd',
                className: 'dwf-input',
                value: runCwd,
                onChange: (event) => setRunCwd(event.target.value),
              }, projectList.map((entry) => h('option', { key: entry.id, value: entry.path }, entry.title || entry.path))))
            : null,
          shown.length ? h('p', { className: 'dwf-formAlert', role: 'alert' }, wt('run.invalid')) : null,
          names.length === 0 ? h('p', { className: 'dwf-hint' }, wt('run.noArgs')) : null,
          names.map((name) => h(Field, { key: name, name, spec: specs[name], value: values[name], error: errors[name] ? wt(errors[name], { name }) : undefined, onChange: change }))));
    }

    function CreateDialog({ onSubmit, onClose, returnFocusTo }) {
      const [brief, setBrief] = useState('');
      const [missing, setMissing] = useState(false);
      const [submitting, setSubmitting] = useState(false);
      const [failure, setFailure] = useState(null);
      const alive = useRef(true);
      useEffect(() => () => { alive.current = false; }, []);
      const submit = async (event) => {
        event.preventDefault();
        if (submitting) return;
        const text = brief.trim();
        if (text === '') { setMissing(true); return; }
        setSubmitting(true);
        setFailure(null);
        try {
          await onSubmit(text);
        } catch (error) {
          if (alive.current) setFailure(error);
        } finally {
          if (alive.current) setSubmitting(false);
        }
      };
      return h(Dialog, {
        title: wt('create.title'),
        intro: wt('create.intro'),
        onClose,
        busy: submitting,
        initialFocus: 'textarea',
        returnFocusTo,
        footer: [
          h(Button, { key: 'cancel', disabled: submitting, onClick: onClose }, wt('action.cancel')),
          h(Button, { key: 'start', variant: 'primary', busy: submitting, type: 'submit', form: 'dwf-create-form' }, Glyph.plus(), wt('create.submit')),
        ],
      },
        h('form', { id: 'dwf-create-form', noValidate: true, onSubmit: submit },
          failure ? h(ErrorBox, { key: 'failure', title: wt('create.error'), error: failure, compact: true }) : null,
          h('div', { className: 'dwf-field' },
            h('label', { className: 'dwf-label', htmlFor: 'dwf-create-brief' }, wt('create.label'), h('span', { className: 'dwf-required', 'aria-hidden': true }, '*')),
            h('textarea', {
              id: 'dwf-create-brief',
              className: 'dwf-input',
              value: brief,
              placeholder: wt('create.placeholder'),
              'aria-invalid': missing ? 'true' : undefined,
              'aria-describedby': missing ? 'dwf-create-error' : undefined,
              onChange: (event) => { setBrief(event.target.value); setMissing(false); },
            }),
            missing ? h('p', { className: 'dwf-fieldError', id: 'dwf-create-error', role: 'alert' }, wt('create.required')) : null)));
    }

    const REVISE_GLOBAL = '\u5b83\u662f\u5168\u5c40\u5de5\u4f5c\u6d41\uff0c\u4fdd\u5b58\u65f6\u4fdd\u6301 scope: "global"\u3002';
    function reviseBrief(workflow, supplement) {
      const head = '\u8bf7\u4fee\u8ba2\u5de5\u4f5c\u6d41\u300c' + workflow.name + '\u300d\uff08' + (workflow.path || '') + '\uff09';
      const extra = String(supplement || '').trim();
      let brief = extra ? head + '\uff1a' + extra : head;
      if (workflow.scope === 'global') brief += '\n' + REVISE_GLOBAL;
      return brief;
    }

    function ReviseDialog({ workflow, onSubmit, onClose, returnFocusTo }) {
      const [text, setText] = useState('');
      const [submitting, setSubmitting] = useState(false);
      const [failure, setFailure] = useState(null);
      const alive = useRef(true);
      useEffect(() => () => { alive.current = false; }, []);
      const submit = async (event) => {
        event.preventDefault();
        if (submitting) return;
        setSubmitting(true);
        setFailure(null);
        try {
          await onSubmit(text);
        } catch (error) {
          if (alive.current) setFailure(error);
        } finally {
          if (alive.current) setSubmitting(false);
        }
      };
      return h(Dialog, {
        title: wt('revise.title', { name: workflow.name }),
        intro: wt('revise.intro'),
        onClose,
        busy: submitting,
        initialFocus: 'textarea',
        returnFocusTo,
        footer: [
          h(Button, { key: 'cancel', disabled: submitting, onClick: onClose }, wt('action.cancel')),
          h(Button, { key: 'start', variant: 'primary', busy: submitting, type: 'submit', form: 'dwf-revise-form' }, Glyph.pencil(), wt('create.submit')),
        ],
      },
        h('form', { id: 'dwf-revise-form', noValidate: true, onSubmit: submit },
          failure ? h(ErrorBox, { key: 'failure', title: wt('create.error'), error: failure, compact: true }) : null,
          workflow.path ? h('code', { key: 'path', className: 'dwf-deletePath' }, workflow.path) : null,
          h('div', { className: 'dwf-field' },
            h('label', { className: 'dwf-label', htmlFor: 'dwf-revise-brief' }, wt('revise.label'), h('span', { className: 'dwf-optional' }, wt('revise.optional'))),
            h('textarea', {
              id: 'dwf-revise-brief',
              className: 'dwf-input',
              value: text,
              placeholder: wt('revise.placeholder'),
              onChange: (event) => setText(event.target.value),
            })),
          h('div', { className: 'dwf-field' },
            h('span', { className: 'dwf-label' }, wt('revise.preview')),
            h('code', { className: 'dwf-briefPreview' }, reviseBrief(workflow, text)))));
    }

    function DeleteDialog({ workflow, pending, error, onConfirm, onClose, returnFocusTo }) {
      return h(Dialog, {
        title: wt('delete.title', { name: workflow.name }),
        onClose,
        busy: pending,
        initialFocus: '[data-dwf-cancel]',
        returnFocusTo,
        footer: [
          h(Button, { key: 'cancel', disabled: pending, onClick: onClose, 'data-dwf-cancel': '' }, wt('action.cancel')),
          h(Button, { key: 'confirm', variant: 'dangerSolid', busy: pending, onClick: onConfirm }, wt('delete.confirm')),
        ],
      },
        error ? h(ErrorBox, { key: 'failure', title: wt('action.failed'), error, compact: true }) : null,
        h('p', { key: 'body', className: 'dwf-hint' }, wt('delete.body')),
        workflow.shadowed ? h('p', { key: 'global', className: 'dwf-hint' }, wt('delete.global')) : null,
        workflow.path ? h('code', { key: 'path', className: 'dwf-deletePath' }, workflow.path) : null);
    }

    function MoveToProjectDialog({ workflow, projectTitle, pending, error, onConfirm, onClose, returnFocusTo }) {
      return h(Dialog, {
        title: wt('hub.moveToProject'),
        onClose,
        busy: pending,
        initialFocus: '[data-dwf-cancel]',
        returnFocusTo,
        footer: [
          h(Button, { key: 'cancel', disabled: pending, onClick: onClose, 'data-dwf-cancel': '' }, wt('action.cancel')),
          h(Button, { key: 'confirm', variant: 'primary', busy: pending, onClick: onConfirm }, wt('hub.moveConfirm')),
        ],
      },
        error ? h(ErrorBox, { key: 'failure', title: wt('action.failed'), error, compact: true }) : null,
        h('p', { className: 'dwf-hint' }, wt('hub.movePrompt', { name: workflow.name, project: projectTitle || '' })));
    }

    function ImportOverwriteDialog({ name, pending, error, onConfirm, onClose, returnFocusTo }) {
      return h(Dialog, {
        title: wt('hub.import'),
        onClose,
        busy: pending,
        initialFocus: '[data-dwf-cancel]',
        returnFocusTo,
        footer: [
          h(Button, { key: 'cancel', disabled: pending, onClick: onClose, 'data-dwf-cancel': '' }, wt('action.cancel')),
          h(Button, { key: 'confirm', variant: 'primary', busy: pending, onClick: onConfirm }, wt('hub.importConfirm')),
        ],
      },
        error ? h(ErrorBox, { key: 'failure', title: wt('action.failed'), error, compact: true }) : null,
        h('p', { className: 'dwf-hint' }, wt('hub.importOverwrite', { name })));
    }

    // ---- Detail / MetaEditor / RunsSection -----------------------------------------
    function ScriptBlock({ script, path, onCopyPath, onSaveScript }) {
      const [copyState, setCopyState] = useState('idle');
      const [editing, setEditing] = useState(false);
      const [draft, setDraft] = useState('');
      const [saving, setSaving] = useState(false);
      const [saveErr, setSaveErr] = useState('');
      const alive = useRef(true);
      const timer = useRef(null);
      useEffect(() => () => { alive.current = false; if (timer.current) clearTimeout(timer.current); }, []);
      useEffect(() => { setEditing(false); setSaveErr(''); }, [path]);
      const sourceText = typeof script === 'string' ? script : '';
      const lines = sourceText ? sourceText.replace(/\n$/, '').split('\n').length : 0;
      const dirty = editing && draft !== sourceText;
      const copy = async () => {
        const ok = await wfCopyText(sourceText);
        if (!alive.current) return;
        setCopyState(ok ? 'done' : 'fail');
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => { if (alive.current) setCopyState('idle'); }, 2000);
      };
      const startEdit = () => {
        setDraft(sourceText);
        setSaveErr('');
        setEditing(true);
      };
      const submitEdit = async () => {
        if (!onSaveScript || saving) return;
        setSaving(true);
        setSaveErr('');
        try {
          await onSaveScript(draft);
          if (!alive.current) return;
          setEditing(false);
        } catch (error) {
          if (alive.current) setSaveErr(wt('detail.script.saveFailed', { message: wfErrorText(error, wt) }));
        } finally {
          if (alive.current) setSaving(false);
        }
      };
      const label = copyState === 'done' ? wt('detail.copied') : copyState === 'fail' ? wt('detail.copyFailed') : wt('detail.copy');
      return h('div', { className: 'dwf-script' },
        h('div', { className: 'dwf-scriptBar' },
          h('span', null, wt('detail.script'), lines ? ' \u00b7 ' + wt('detail.script.lines', { count: lines }) : ''),
          h('span', { className: 'dwf-scriptTools' },
            onSaveScript && !editing ? h(Button, { size: 'sm', variant: 'ghost', onClick: startEdit, icon: Glyph.pencil() }, wt('detail.script.edit')) : null,
            h(Button, { size: 'sm', variant: 'ghost', onClick: copy, 'aria-label': wt('detail.copy'), title: wt('detail.copy'), icon: copyState === 'done' ? Glyph.check() : Glyph.copy() }, label),
            onCopyPath && path ? h(Button, { size: 'sm', variant: 'ghost', onClick: onCopyPath, 'aria-label': wt('detail.copyPath'), title: path }, wt('detail.copyPath')) : null)),
        editing
          ? h('div', { className: 'dwf-scriptEdit' },
            saveErr ? h('div', { className: 'dwf-scriptErr', role: 'alert' }, saveErr) : null,
            h('textarea', {
              className: 'dwf-scriptArea',
              value: draft,
              spellCheck: false,
              'aria-label': wt('detail.script'),
              onChange: (event) => setDraft(event.target.value),
              onKeyDown: (event) => {
                if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                  event.preventDefault();
                  void submitEdit();
                }
              },
            }),
            h('div', { className: 'dwf-scriptFoot' },
              h('span', { className: dirty ? 'dwf-scriptDirty' : 'dwf-optional' }, dirty ? wt('detail.script.dirty') : wt('detail.script.editHint')),
              h('span', { className: 'dwf-scriptTools' },
                h(Button, { size: 'sm', variant: 'ghost', disabled: saving, onClick: () => { setEditing(false); setSaveErr(''); } }, wt('detail.script.cancel')),
                h(Button, { size: 'sm', variant: 'primary', busy: saving, disabled: !dirty, onClick: submitEdit }, wt('detail.script.save')))))
          : h('pre', { tabIndex: 0, 'aria-label': wt('detail.script') }, h('code', null, sourceText)));
    }

    function displayDefault(value) {
      if (value === null) return h('code', { className: 'dwf-code' }, 'null');
      if (typeof value === 'string') return h('code', { className: 'dwf-code' }, value);
      try { return h('code', { className: 'dwf-code' }, JSON.stringify(value)); } catch (e) { return String(value); }
    }

    function ArgsTable({ args }) {
      return h('table', { className: 'dwf-table' },
        h('thead', null, h('tr', null,
          h('th', { scope: 'col' }, wt('args.name')), h('th', { scope: 'col' }, wt('args.type')), h('th', { scope: 'col' }, wt('args.required')),
          h('th', { scope: 'col' }, wt('args.default')), h('th', { scope: 'col' }, wt('args.description')))),
        h('tbody', null, Object.keys(args).map((name) => {
          const spec = args[name] || {};
          return h('tr', { key: name },
            h('td', null, h('code', { className: 'dwf-code' }, name)),
            h('td', null, h('code', { className: 'dwf-code' }, spec.type || 'string')),
            h('td', null, spec.required ? wt('args.required.yes') : h('span', { className: 'dwf-optional' }, wt('args.required.no'))),
            h('td', null, spec.default === undefined ? h('span', { className: 'dwf-optional' }, wt('args.none')) : displayDefault(spec.default)),
            h('td', null, spec.description || h('span', { className: 'dwf-optional' }, wt('args.none'))));
        })));
    }

    const ARG_TYPES = ['string', 'number', 'boolean', 'json'];
    const RESERVED_ARG_NAMES = ['__proto__', 'prototype', 'constructor'];
    const validArgName = (name) => /^[A-Za-z_][A-Za-z0-9_-]*$/.test(name) && !RESERVED_ARG_NAMES.includes(name);

    function defaultText(type, value) {
      if (value === undefined) return '';
      if (value === null) return 'null';
      if (type === 'json') { try { return JSON.stringify(value); } catch (error) { return ''; } }
      return typeof value === 'string' ? value : String(value);
    }

    function draftFrom(item) {
      const args = item.args && typeof item.args === 'object' ? item.args : {};
      return {
        description: typeof item.description === 'string' ? item.description : '',
        whenToUse: typeof item.whenToUse === 'string' ? item.whenToUse : '',
        args: Object.keys(args).map((name, index) => {
          const spec = args[name] && typeof args[name] === 'object' ? args[name] : {};
          return {
            id: 'row-' + index,
            name,
            type: ARG_TYPES.includes(spec.type) ? spec.type : 'string',
            required: spec.required === true,
            default: defaultText(spec.type, spec.default),
            description: typeof spec.description === 'string' ? spec.description : '',
          };
        }),
      };
    }

    function draftFingerprint(draft) {
      return JSON.stringify([draft.description.trim(), draft.whenToUse.trim(), draft.args.map((row) => [row.name.trim(), row.type, row.required, row.default, row.description.trim()])]);
    }

    function buildMeta(draft) {
      const errors = {};
      const args = {};
      const description = draft.description.trim();
      if (description === '') errors.description = 'meta.descriptionRequired';
      const seen = new Set();
      for (const row of draft.args) {
        const name = row.name.trim();
        const text = row.default.trim();
        if (name === '') errors[row.id] = { name: 'meta.argNameRequired' };
        else if (!validArgName(name)) errors[row.id] = { name: 'meta.argNameInvalid' };
        else if (seen.has(name)) errors[row.id] = { name: 'meta.argNameDuplicate' };
        else {
          seen.add(name);
          const spec = { type: row.type, required: row.required };
          if (text !== '') {
            if (row.type === 'number') {
              const value = Number(text);
              if (!Number.isFinite(value)) errors[row.id] = { default: 'meta.default.number' };
              else spec.default = value;
            } else if (row.type === 'boolean') {
              spec.default = text === 'true';
            } else if (row.type === 'json') {
              try { spec.default = JSON.parse(text); } catch (error) { errors[row.id] = { default: 'meta.default.json' }; }
            } else {
              spec.default = text;
            }
          }
          if (row.description.trim() !== '') spec.description = row.description.trim();
          args[name] = spec;
        }
      }
      const meta = { description, ...(draft.whenToUse.trim() !== '' ? { whenToUse: draft.whenToUse.trim() } : {}), args };
      return { meta, errors };
    }

    function MetaArgRow({ row, index, error, onChange, onRemove, canRemove }) {
      const set = (field, value) => onChange(row.id, { ...row, [field]: value }, field);
      const common = (field) => ({
        className: 'dwf-input',
        value: row[field],
        'data-meta-field': field,
        'data-meta-row': String(index),
        'aria-label': wt('args.' + field) + ' ' + String(index + 1),
        'aria-invalid': error && error[field] ? 'true' : undefined,
        onChange: (event) => set(field, event.target.value),
      });
      let control;
      if (row.type === 'boolean') {
        control = h('select', common('default'), h('option', { value: '' }, '\u2014'), h('option', { value: 'true' }, 'true'), h('option', { value: 'false' }, 'false'));
      } else if (row.type === 'number') {
        control = h('input', { ...common('default'), type: 'text', inputMode: 'decimal' });
      } else if (row.type === 'json') {
        control = h('textarea', { ...common('default'), className: 'dwf-input dwf-input--code', rows: 2, spellCheck: false });
      } else {
        control = h('input', { ...common('default'), type: 'text' });
      }
      return h('tr', null,
        h('td', null,
          h('input', { ...common('name'), type: 'text', required: true, 'aria-required': 'true' }),
          error && error.name ? h('p', { className: 'dwf-fieldError', role: 'alert' }, wt(error.name, { name: row.name.trim() })) : null),
        h('td', null, h('select', common('type'), ARG_TYPES.map((type) => h('option', { key: type, value: type }, type)))),
        h('td', null, h('input', { type: 'checkbox', checked: row.required, 'data-meta-field': 'required', 'data-meta-row': String(index), 'aria-label': wt('args.required') + ' ' + String(index + 1), onChange: (event) => set('required', event.target.checked) })),
        h('td', null, control, error && error.default ? h('p', { className: 'dwf-fieldError', role: 'alert' }, wt(error.default, { name: row.name.trim() })) : null),
        h('td', null, h('input', { ...common('description'), type: 'text' })),
        h('td', null, canRemove ? h('button', { type: 'button', className: 'dwf-btn dwf-btn--icon', 'aria-label': wt('meta.removeRow', { name: row.name.trim() || String(index + 1) }), title: wt('meta.removeRow', { name: row.name.trim() || String(index + 1) }), onClick: () => onRemove(row.id) }, Glyph.close()) : null));
    }

    function MetaEditor({ item, busy, failure, onSubmit, onDiscard }) {
      const [draft, setDraft] = useState(() => draftFrom(item));
      const dirty = draftFingerprint(draft) !== draftFingerprint(draftFrom(item));
      const [errors, setErrors] = useState(null);
      const formRef = useRef(null);
      const clearError = (id, field) => setErrors((prev) => {
        if (!prev || !(id in prev)) return prev;
        const next = { ...prev };
        const entry = next[id];
        if (entry && typeof entry === 'object') {
          if (!entry[field]) return prev;
          const rest = { ...entry }; delete rest[field];
          if (Object.keys(rest).length === 0) delete next[id];
          else next[id] = rest;
        } else delete next[id];
        return next;
      });
      const patch = (key, value) => { if (key === 'description') clearError('description'); setDraft((prev) => ({ ...prev, [key]: value })); };
      const patchRow = (id, next, field) => { clearError(id, field); setDraft((prev) => ({ ...prev, args: prev.args.map((row) => (row.id === id ? next : row)) })); };
      const removeRow = (id) => setDraft((prev) => ({ ...prev, args: prev.args.filter((row) => row.id !== id) }));
      const addRow = () => setDraft((prev) => ({ ...prev, args: [...prev.args, { id: 'row-new-' + Date.now() + '-' + prev.args.length, name: '', type: 'string', required: false, default: '', description: '' }] }));
      const submit = async (event) => {
        event.preventDefault();
        if (busy) return;
        const { meta, errors: found } = buildMeta(draft);
        setErrors(found);
        if (Object.keys(found).length > 0) {
          const field = formRef.current && formRef.current.querySelector('[aria-invalid="true"]');
          if (field) field.focus();
          return;
        }
        await onSubmit(meta);
      };
      const rowError = (row) => (errors && errors[row.id]) || null;
      const onKeyDown = (event) => { if (event.key === 'Escape' && dirty) event.stopPropagation(); };
      return h('form', { id: 'dwf-meta-form', className: 'dwf-metaForm', ref: formRef, noValidate: true, onSubmit: submit, onKeyDown, 'aria-busy': busy || undefined },
        dirty ? h('div', { key: 'bar', className: 'dwf-metaBar', role: 'group', 'aria-label': wt('action.saveMeta') },
          h('span', { className: 'dwf-metaBarText', role: 'status' }, wt('meta.unsaved')),
          h(Button, { disabled: busy, onClick: onDiscard }, wt('action.discard')),
          h(Button, { variant: 'primary', busy, type: 'submit' }, wt('action.saveMeta'))) : null,
        failure ? h(ErrorBox, { key: 'failure', title: wt('meta.saveFailed'), error: failure, compact: true }) : null,
        h('div', { className: 'dwf-field' },
          h('label', { className: 'dwf-label', htmlFor: 'dwf-meta-description' }, wt('detail.description'), h('span', { className: 'dwf-required', 'aria-hidden': true }, '*')),
          h('textarea', { id: 'dwf-meta-description', className: 'dwf-input', value: draft.description, 'data-meta-field': 'description', required: true, 'aria-required': 'true', 'aria-invalid': errors && errors.description ? 'true' : undefined, 'aria-describedby': errors && errors.description ? 'dwf-meta-description-error' : undefined, onChange: (event) => patch('description', event.target.value) }),
          errors && errors.description ? h('p', { className: 'dwf-fieldError', id: 'dwf-meta-description-error', role: 'alert' }, wt(errors.description)) : null),
        h('div', { className: 'dwf-field' },
          h('label', { className: 'dwf-label', htmlFor: 'dwf-meta-when' }, wt('detail.whenToUse')),
          h('textarea', { id: 'dwf-meta-when', className: 'dwf-input', value: draft.whenToUse, 'data-meta-field': 'whenToUse', onChange: (event) => patch('whenToUse', event.target.value) })),
        h('div', { className: 'dwf-field' },
          h('span', { className: 'dwf-label' }, wt('detail.args')),
          draft.args.length === 0 ? h('p', { className: 'dwf-hint' }, wt('detail.args.empty')) : null,
          h('div', { className: 'dwf-tableWrap' }, h('table', { className: 'dwf-table dwf-argEdit' },
            h('thead', null, h('tr', null,
              h('th', { scope: 'col' }, wt('args.name')), h('th', { scope: 'col' }, wt('args.type')), h('th', { scope: 'col' }, wt('args.required')),
              h('th', { scope: 'col' }, wt('args.default')), h('th', { scope: 'col' }, wt('args.description')), h('th', { scope: 'col' }, h('span', { className: 'dwf-optional' }, wt('runs.actions'))))),
            h('tbody', null, draft.args.map((row, index) => h(MetaArgRow, { key: row.id, row, index, error: rowError(row), onChange: patchRow, onRemove: removeRow, canRemove: true }))))),
          h(Button, { size: 'sm', icon: Glyph.plus(), onClick: addRow }, wt('meta.addRow'))));
    }

    function StatusBadge({ status }) {
      const known = Boolean(WF_STATUS_KEY[status]);
      return h('span', { className: wfCls('dwf-status', 'dwf-status--' + (known ? status : 'unknown')) },
        h('span', { className: 'dwf-dot', 'aria-hidden': true }),
        wt(known ? WF_STATUS_KEY[status] : 'status.unknown'));
    }

    function ProvenanceBadge({ source }) {
      if (!source || !WF_PROVENANCE_KEY[source]) return null;
      return h('span', { className: 'dwf-provenance' }, wt(WF_PROVENANCE_KEY[source]));
    }

    function RunSummary({ text }) {
      const [open, setOpen] = useState(false);
      const long = text.length > 80 || text.includes('\n');
      return h('div', { className: wfCls('dwf-summary', open && 'dwf-summary--open') },
        h('p', null, text),
        long ? h('button', { type: 'button', className: 'dwf-summaryToggle', 'aria-expanded': open, onClick: () => setOpen((value) => !value) }, wt(open ? 'runs.collapse' : 'runs.expand')) : null);
    }

    function RunsSection({ locale, runs, canOpen, onOpen, onRerun, onRevise, now, onSelect, openId }) {
      const items = (runs.data && Array.isArray(runs.data.items)) ? runs.data.items : WF_EMPTY;
      const [compareIds, setCompareIds] = useState([]);
      const toggleCompare = (id) => {
        setCompareIds((prev) => {
          if (prev.includes(id)) return prev.filter((x) => x !== id);
          if (prev.length >= 2) return [prev[1], id];
          return [...prev, id];
        });
      };
      const lastOkRun = useMemo(() => items.find((r) => r && r.status === 'completed') || null, [items]);
      const cmpPair = compareIds.length === 2
        ? [items.find((r) => r.id === compareIds[0]), items.find((r) => r.id === compareIds[1])].filter(Boolean)
        : [];
      let compareBox = null;
      if (cmpPair.length === 2) {
        const [a, b] = cmpPair;
        const durOf = (r) => (r.startedAt && r.endedAt ? cardSpan(Date.parse(r.endedAt) - Date.parse(r.startedAt)) : '\u2014');
        const argDiffs = diffRunArgs(a.args, b.args);
        compareBox = h('div', { className: 'dwf-cmp', role: 'region', 'aria-label': wt('runs.compareTitle') },
          h('div', { className: 'dwf-cmpHead' },
            h('span', null, wt('runs.compareTitle')),
            h(Button, { size: 'sm', variant: 'ghost', onClick: () => setCompareIds([]) }, wt('runs.compareClear'))),
          h('table', { className: 'dwf-cmpTable' },
            h('thead', null, h('tr', null,
              h('th', null, wt('runs.compareField')),
              h('th', null, a.startedAt ? wfStamp(a.startedAt, locale) : a.id),
              h('th', null, b.startedAt ? wfStamp(b.startedAt, locale) : b.id))),
            h('tbody', null,
              h('tr', { className: a.status !== b.status ? 'dwf-cmpDiff' : undefined },
                h('td', null, wt('runs.status')),
                h('td', null, h(StatusBadge, { status: a.status })),
                h('td', null, h(StatusBadge, { status: b.status }))),
              h('tr', { className: durOf(a) !== durOf(b) ? 'dwf-cmpDiff' : undefined },
                h('td', null, wt('runs.compareDuration')),
                h('td', { className: 'dwf-cmpCell' }, durOf(a)),
                h('td', { className: 'dwf-cmpCell' }, durOf(b))),
              argDiffs.length === 0
                ? h('tr', null, h('td', null, wt('runs.args')), h('td', { colSpan: 2, className: 'dwf-optional' }, wt('runs.compareNoDiff')))
                : argDiffs.map((d) => h('tr', { key: d.key, className: 'dwf-cmpDiff' },
                  h('td', { className: 'dwf-cmpCell' }, d.key),
                  h('td', { className: 'dwf-cmpCell' }, d.before),
                  h('td', { className: 'dwf-cmpCell' }, d.after))),
              (a.summary || b.summary)
                ? h('tr', null,
                  h('td', null, wt('runs.compareSummary')),
                  h('td', { className: 'dwf-cmpCell' }, String(a.summary || '\u2014').slice(0, 120)),
                  h('td', { className: 'dwf-cmpCell' }, String(b.summary || '\u2014').slice(0, 120)))
                : null)));
      }
      let body;
      if (runs.status === 'loading' || runs.status === 'idle') {
        body = h('div', { className: 'dwf-inlineState', role: 'status' }, h('span', { className: 'dwf-spinner', 'aria-hidden': true }), wt('runs.loading'));
      } else if (runs.status === 'error' && !runs.data) {
        body = h(ErrorBox, { title: wt('runs.error'), error: runs.error, onRetry: runs.retry, compact: true });
      } else if (items.length === 0) {
        body = h('p', { className: 'dwf-optional' }, wt('runs.empty'));
      } else {
        body = h('div', { className: 'dwf-tableWrap' }, h('table', { className: 'dwf-table' },
          h('thead', null, h('tr', null,
            h('th', { scope: 'col' }, wt('runs.time')), h('th', { scope: 'col' }, wt('runs.status')), h('th', { scope: 'col' }, wt('runs.args')),
            h('th', { scope: 'col' }, wt('runs.actions')), h('th', { scope: 'col' }, wt('runs.session')))),
          h('tbody', null, items.map((run) => {
            const started = run.startedAt ? wfStamp(run.startedAt, locale) : null;
            const argsText = wfCompactJson(run.args) || wt('runs.noArgs');
            const open = Boolean(onSelect);
            const dur = run.startedAt && run.endedAt ? cardSpan(Date.parse(run.endedAt) - Date.parse(run.startedAt)) : '';
            const checked = compareIds.includes(run.id);
            const canDiffOk = lastOkRun && run.id !== lastOkRun.id && run.status === 'failed';
            return h('tr', {
              key: run.id,
              className: wfCls(open && 'dwf-runRow', open && openId === run.id && 'dwf-runRow--open'),
              onClick: open ? (event) => { if (!event.target.closest('button:not(.dwf-runLink),input')) onSelect(run, event.target.closest('.dwf-runLink') || event.currentTarget); } : undefined,
            },
              h('td', null,
                h('span', { style: { display: 'inline-flex', alignItems: 'center' } },
                  items.length >= 2 ? h('input', {
                    type: 'checkbox',
                    className: 'dwf-cmpCheck',
                    checked,
                    'aria-label': wt('runs.compare'),
                    onChange: () => toggleCompare(run.id),
                  }) : null,
                  open
                    ? h('button', { type: 'button', className: 'dwf-runLink', 'aria-label': wt('runs.openTimeline'), 'aria-pressed': openId === run.id },
                      h('time', { className: 'dwf-runTime', dateTime: run.startedAt || undefined }, started || wt('time.unknown')),
                      started ? h('span', { className: 'dwf-runRelative' }, wfRelative(run.startedAt, locale, wt, now)) : null)
                    : h('time', { className: 'dwf-runTime', dateTime: run.startedAt || undefined },
                      started || wt('time.unknown'),
                      started ? h('span', { className: 'dwf-runRelative' }, wfRelative(run.startedAt, locale, wt, now)) : null))),
              h('td', null,
                h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px' } },
                  h(StatusBadge, { status: run.status }),
                  h(ProvenanceBadge, { source: run.source }),
                  dur ? h('span', { className: 'dwf-optional' }, dur) : null)),
              h('td', null, h('code', { className: 'dwf-code dwf-args', title: argsText }, argsText), run.summary ? h(RunSummary, { text: String(run.summary) }) : null),
              h('td', null, h('span', { className: 'dwf-runActions' },
                h(Button, { size: 'sm', variant: 'ghost', icon: Glyph.play(), disabled: !onRerun, title: wt('runs.rerunFor'), onClick: (event) => onRerun(run, event.currentTarget) }, wt('action.rerun')),
                h(Button, { size: 'sm', variant: 'ghost', disabled: !onRevise, title: wt('runs.reviseFor'), onClick: (event) => onRevise(run, event.currentTarget) }, wt('action.revise')),
                canDiffOk ? h(Button, { size: 'sm', variant: 'ghost', onClick: () => setCompareIds([lastOkRun.id, run.id]) }, wt('runs.compareWithOk')) : null)),
              h('td', null, canOpen && run.sessionId
                ? h(Button, { size: 'sm', variant: 'ghost', icon: Glyph.open(), onClick: () => onOpen(run) }, wt('runs.open'))
                : h('code', { className: 'dwf-code', title: wt('runs.unavailable') }, run.sessionId || wt('args.none'))));
          }))));
      }
      return h('section', { className: 'dwf-section', 'aria-label': wt('runs.label'), 'aria-busy': runs.status === 'refreshing' || undefined },
        h('h3', { className: 'dwf-sectionTitle' }, wt('runs.title'), runs.data ? h('span', { className: 'dwf-count' }, String(items.length)) : null),
        runs.error && runs.data ? h(ErrorBox, { title: wt('runs.error'), error: runs.error, onRetry: runs.retry, compact: true }) : null,
        compareBox,
        body);
    }

    function DetailPane({
      locale, selected, detail, runs, canOpen, onOpenRun, onSelectRun, openRunId, onClose,
      onRun, onRerun, onRevise, onEdit, editing, metaBusy, metaFailure, metaWarnings, metaEpoch,
      onMetaSubmit, onMetaDiscard, onCopyPath, onExport, onSchedule, onSaveScript, onPromote, onPromoteAi, onMoveToProject, onDelete,
      promoteBusy, actionError, now, onKeyDown,
    }) {
      const panelRef = useRef(null);
      const [sectionTab, setSectionTab] = useState('definition'); // definition | history
      useEffect(() => {
        if (panelRef.current) panelRef.current.focus({ preventScroll: true });
      }, [selected.name, selected.scope]);
      const item = detail.data;
      const runItems = runs.data && Array.isArray(runs.data.items) ? runs.data.items : WF_EMPTY;
      let body;
      if (detail.status === 'loading' || !item) {
        body = detail.status === 'error'
          ? h(ErrorState, { title: wt('detail.error'), error: detail.error, onRetry: detail.retry })
          : h(Loading, { label: wt('detail.loading') });
      } else {
        const args = item.args && typeof item.args === 'object' ? item.args : {};
        const updated = item.updatedAt ? wfStamp(item.updatedAt, locale) : null;
        const runBlocked = !item.valid ? wt('detail.invalid') : undefined;
        body = [
          !item.valid ? h('div', { key: 'invalid', className: 'dwf-errorBox', role: 'alert' },
            h('span', { className: 'dwf-errorBoxIcon' }, Glyph.warn({ width: 16, height: 16 })),
            h('div', { className: 'dwf-errorBoxBody' },
              h('p', { className: 'dwf-errorBoxTitle' }, wt('detail.invalid')),
              item.error ? h('p', { className: 'dwf-errorBoxText' }, item.error) : null)) : null,
          item.shadowed ? h('div', { key: 'shadowed', className: 'dwf-notice', role: 'status' },
            h('span', { className: 'dwf-noticeIcon' }, Glyph.warn({ width: 16, height: 16 })),
            h('div', { className: 'dwf-noticeBody' }, h('p', null, wt('scope.shadowed')))) : null,
          h('div', { key: 'actions', className: 'dwf-actions', role: 'group', 'aria-label': wt('actions.label') },
            h(Button, { variant: 'primary', icon: Glyph.play(), disabled: !item.valid, title: runBlocked, onClick: onRun }, wt('action.run')),
            h(Button, { icon: Glyph.play(), disabled: !item.valid || editing, title: runBlocked, onClick: (event) => onRerun(null, event.currentTarget) }, wt('action.rerun')),
            h(Button, { icon: Glyph.pencil(), disabled: editing, onClick: onRevise }, wt('action.revise')),
            h(Button, { icon: Glyph.copy(), onClick: onCopyPath }, wt('detail.copyPath')),
            item.script ? h(Button, { icon: Glyph.download(), onClick: onExport }, wt('hub.export')) : null,
            item.valid ? h(Button, { icon: Glyph.clock(), onClick: onSchedule }, wt('hub.schedule')) : null,
            wfScopeOf(item) === 'project' ? h(Button, { busy: promoteBusy, icon: Glyph.up(), disabled: !item.valid, onClick: onPromote }, wt('action.promote')) : null,
            wfScopeOf(item) === 'project' ? h(Button, { busy: promoteBusy, disabled: !item.valid, onClick: onPromoteAi }, wt('hub.promoteAi')) : null,
            wfScopeOf(item) === 'global' ? h(Button, { disabled: !item.valid, onClick: onMoveToProject }, wt('hub.moveToProject')) : null,
            item.valid ? h(Button, { icon: Glyph.pencil(), disabled: !item.valid, 'aria-pressed': editing || undefined, onClick: onEdit }, wt('action.editMeta')) : null,
            h(Button, { variant: 'danger', onClick: onDelete }, wt('action.delete'))),
          actionError ? h(ErrorBox, { key: 'actionError', title: wt('action.failed'), error: actionError, onRetry: onPromote, compact: true }) : null,
          h('div', { key: 'switch', style: { marginBottom: '18px' } },
            h('div', { className: 'dwf-seg', role: 'tablist', 'aria-label': wt('detail.label') },
              h('button', { type: 'button', role: 'tab', className: 'dwf-segBtn', 'aria-selected': sectionTab === 'definition', onClick: () => setSectionTab('definition') }, wt('hub.tab.definition')),
              h('button', { type: 'button', role: 'tab', className: 'dwf-segBtn', 'aria-selected': sectionTab === 'history', onClick: () => setSectionTab('history') }, wt('hub.tab.history', { count: runItems.length })))),
          sectionTab === 'definition'
            ? h(React.Fragment, { key: 'def' },
              metaWarnings.length > 0 ? h('div', { key: 'saveWarnings', className: 'dwf-notice', role: 'status' },
                h('span', { className: 'dwf-noticeIcon' }, Glyph.warn({ width: 16, height: 16 })),
                h('div', { className: 'dwf-noticeBody' },
                  h('p', { className: 'dwf-noticeTitle' }, wt('detail.warnings')),
                  metaWarnings.map((warning, index) => h('p', { key: index }, warning)))) : null,
              editing && item.valid
                ? h(MetaEditor, { key: 'editor-' + metaEpoch, item, busy: metaBusy, failure: metaFailure, onSubmit: onMetaSubmit, onDiscard: onMetaDiscard })
                : h('div', { key: 'about', className: 'dwf-section' },
                  h('h3', { className: 'dwf-sectionTitle' }, wt('detail.description')),
                  h('p', null, item.description || wt('detail.noDescription')),
                  item.whenToUse ? h('h3', { className: 'dwf-sectionTitle dwf-sectionTitle--sub' }, wt('detail.whenToUse')) : null,
                  item.whenToUse ? h('p', null, item.whenToUse) : null),
              editing && item.valid ? null : h('div', { key: 'args', className: 'dwf-section' },
                h('h3', { className: 'dwf-sectionTitle' }, wt('detail.args')),
                Object.keys(args).length === 0 ? h('p', { className: 'dwf-optional' }, wt('detail.args.empty')) : h(ArgsTable, { args })),
              h('dl', { key: 'meta', className: 'dwf-meta dwf-section' },
                h('dt', null, wt('detail.path')), h('dd', null, h('code', { className: 'dwf-code' }, item.path || '')),
                h('dt', null, wt('detail.updated')), h('dd', null, updated ? h('time', { dateTime: item.updatedAt }, updated) : wt('time.unknown'))),
              Array.isArray(item.warnings) && item.warnings.length > 0 ? h('div', { key: 'warnings', className: 'dwf-notice', role: 'status' },
                h('span', { className: 'dwf-noticeIcon' }, Glyph.warn({ width: 16, height: 16 })),
                h('div', { className: 'dwf-noticeBody' },
                  h('p', { className: 'dwf-noticeTitle' }, wt('detail.warnings')),
                  item.warnings.map((warning, index) => h('p', { key: index }, warning)))) : null,
              h('div', { key: 'script', className: 'dwf-section' },
                h('h3', { className: 'dwf-sectionTitle' }, wt('detail.script')),
                h(ScriptBlock, { script: item.script, path: item.path, onCopyPath, onSaveScript: item.valid ? onSaveScript : null }),
                h('p', { className: 'dwf-scriptHint' }, wt('detail.script.hint'))))
            : h(RunsSection, { key: 'runs', locale, runs, canOpen, onOpen: onOpenRun, onRerun: editing ? null : onRerun, onRevise: editing ? null : onRevise, onSelect: onSelectRun, openId: openRunId, now }),
        ];
      }
      return h('aside', { className: 'dwf-detail', role: 'region', 'aria-label': wt('detail.label'), ref: panelRef, tabIndex: -1, onKeyDown },
        h('div', { className: 'dwf-detailBar' },
          h('div', { className: 'dwf-detailName' },
            h('button', { type: 'button', className: 'dwf-breadcrumbBtn', onClick: onClose }, Glyph.back(), wt('detail.backToList')),
            h('span', { className: 'dwf-breadcrumbSep', 'aria-hidden': true }, '/'),
            h('h2', null, item ? item.name : selected.name),
            item ? h(ScopeTag, { scope: wfScopeOf(item) }) : null,
            item && !item.valid ? Tag({ kind: 'invalid', label: wt('list.invalid') }) : null),
          h('div', { className: 'dwf-detailActions' },
            h('button', { type: 'button', className: 'dwf-btn dwf-btn--icon', 'aria-label': wt('detail.close'), title: wt('detail.close'), onClick: onClose }, Glyph.close()))),
        h('div', { className: 'dwf-detailScroll' }, body));
    }

    function openSessionTarget(target) {
      if (typeof bridge.openSession !== 'function') return { ok: false, reason: 'unavailable' };
      try {
        if (target && typeof target === 'object') {
          if (target.childSessionId) {
            return bridge.openSession({
              parentSessionId: target.parentSessionId || '',
              childSessionId: target.childSessionId,
              mode: target.mode || 'subagent',
            });
          }
          if (target.sessionId) return bridge.openSession(target.sessionId);
          return { ok: false, reason: 'unavailable' };
        }
        if (typeof target === 'string' && target) return bridge.openSession(target);
        return { ok: false, reason: 'unavailable' };
      } catch (error) {
        return { ok: false, error };
      }
    }

    const canOpenAnySession = () => typeof bridge.openSession === 'function' && (typeof bridge.canOpenSession !== 'function' || bridge.canOpenSession() !== false);

    // ---- RunTimeline & Slide-Over Drawer (Feature C + Bug 4 Fix) --------------------
    const timelineRecords = (value) => (Array.isArray(value) ? value.filter((entry) => entry && typeof entry === 'object') : WF_EMPTY);
    const tlOrderNumber = (value) => (value === undefined || value === null ? Infinity : Number(value));
    const tlBySeq = (left, right) => (tlOrderNumber(left.seq) - tlOrderNumber(right.seq)) || 0;
    const tlByStart = (left, right) => (tlOrderNumber(Date.parse(left.startedAt)) - tlOrderNumber(Date.parse(right.startedAt))) || 0;
    const tlPhaseStatus = (phase, runStatus) => (phase.endedAt ? 'completed' : WF_STATUS_KEY[runStatus] && runStatus !== 'running' ? runStatus : 'running');
    const tlAgentStatus = (node) => (WF_STATUS_KEY[node.status] ? node.status : 'unknown');

    function tlRosterOf(nodes) {
      const rank = (node) => (node.status === 'running' ? 0 : node.status === 'failed' ? 1 : 2);
      const ordered = nodes.slice().sort((left, right) => (rank(left) - rank(right)) || tlBySeq(left, right));
      return { pinned: ordered.slice(0, WF_TIMELINE_PINS), rest: ordered.slice(WF_TIMELINE_PINS) };
    }
    const tlNodeKey = (node, index) => String(node.key || ((node.seq === undefined ? '' : node.seq) + ':' + String(node.label ?? '') + ':' + index));

    function tlStopReasonText(reason) {
      if (typeof reason !== 'string' || reason === '' || reason === 'completed') return '';
      return WF_TIMELINE_STOP_KEY[reason] ? wt(WF_TIMELINE_STOP_KEY[reason]) : reason;
    }

    function refocusHistoryRow(startedAt) {
      if (!startedAt || typeof document === 'undefined') return;
      setTimeout(() => {
        const stamps = Array.from(document.querySelectorAll('.dwf-runRow time'));
        const stampNode = stamps.find((node) => node.dateTime === startedAt);
        const link = stampNode && stampNode.closest('.dwf-runLink');
        if (link) link.focus({ preventScroll: true });
      }, 0);
    }

    function TimelineMeta({ run, data, locale, canOpen, onOpenSession }) {
      const args = wfArgsSummary(run && run.args);
      const startedAt = (data || run || {}).startedAt;
      const started = startedAt ? wfStamp(startedAt, locale) : null;
      const sessionId = run && run.sessionId ? String(run.sessionId) : '';
      return h('div', { className: 'dwf-timelineMeta' },
        h('span', { className: 'dwf-timelineMetaItem' },
          h('span', { className: 'dwf-timelineMetaKey' }, wt('runs.args')),
          args ? h('code', { className: 'dwf-code', title: wfCompactJson(run && run.args) }, args) : wt('args.none')),
        h('span', { className: 'dwf-timelineMetaItem' },
          h('span', { className: 'dwf-timelineMetaKey' }, wt('timeline.started')),
          started ? h('time', { dateTime: startedAt }, started) : wt('time.unknown')),
        h('span', { className: 'dwf-timelineMetaItem' },
          h('span', { className: 'dwf-timelineMetaKey' }, wt('runs.session')),
          canOpen && sessionId
            ? h(Button, { size: 'sm', variant: 'ghost', icon: Glyph.open(), onClick: () => onOpenSession({ sessionId }) }, wt('runs.open'))
            : h('code', { className: 'dwf-code', title: canOpen ? undefined : wt('runs.unavailable') }, sessionId || wt('args.none'))));
    }

    function TimelineStatus({ status, stopReason }) {
      const known = Boolean(WF_STATUS_KEY[status]);
      const reason = tlStopReasonText(stopReason);
      return h('span', { className: wfCls('dwf-status', 'dwf-status--' + (known ? status : 'unknown')) },
        h('span', { className: 'dwf-dot', 'aria-hidden': true }),
        wt(known ? WF_STATUS_KEY[status] : 'status.unknown'),
        reason ? h('span', { className: 'dwf-timelineReason' }, ' \u00b7 ' + reason) : null);
    }

    // Bug 4 fix: clicking a subagent pill sends `{ parentSessionId, childSessionId, mode }` so DSH opens in sidebarRight.
    function TimelinePill({ node, index, now, parentSessionId, canOpen, onOpenSession, stagger }) {
      const status = tlAgentStatus(node);
      const label = String(node.label ?? '');
      const childId = typeof node.childId === 'string' ? node.childId : '';
      const linked = canOpen && childId !== '';
      const span = wfDurationOf(node, status === 'running', now, wt);
      const delay = typeof stagger === 'number' ? stagger : index * WF_TIMELINE_STAGGER_MS;
      const word = WF_STATUS_KEY[status] ? wt(WF_STATUS_KEY[status]) : wt('status.unknown');
      const mark = status === 'running' ? h('span', { className: 'dwf-spinner', 'aria-hidden': true })
        : status === 'completed' ? Glyph.check()
          : status === 'failed' ? Glyph.close() : null;
      const root = linked ? 'button' : 'span';
      const mode = typeof node.mode === 'string' && node.mode ? node.mode : 'subagent';
      const props = linked
        ? {
          type: 'button',
          title: childId,
          'aria-label': wt('timeline.openChild', { label }),
          onClick: () => onOpenSession({ parentSessionId: parentSessionId || '', childSessionId: childId, mode }),
        }
        : { title: childId ? wt('runs.unavailable') : wt('timeline.noSession') };
      return h(root, {
        className: wfCls('dwf-timelinePill', 'dwf-timelineArrive', linked && 'dwf-timelineLink'),
        'data-status': status,
        'data-open': linked ? 'true' : undefined,
        style: delay > 0 ? { animationDelay: delay + 'ms', animationFillMode: 'backwards' } : undefined,
        ...props,
      },
        h('span', { className: 'dwf-timelineAvatar', 'aria-hidden': true }, label.slice(0, 1) || '\u00b7'),
        h('span', { className: 'dwf-timelineLabel' }, label),
        childId !== '' && !linked ? h('code', { className: 'dwf-code' }, childId) : null,
        h('span', { className: 'dwf-timelineTime' }, span),
        h('span', { className: 'dwf-timelineTail' },
          mark ? h('span', { className: 'dwf-timelineMark', role: 'img', 'aria-label': word, title: word }, mark) : null,
          linked ? h('span', { className: 'dwf-timelineGo', 'aria-hidden': true }, Glyph.open()) : null));
    }

    function TimelineNode({ node, index, now, parentSessionId, canOpen, onOpenSession }) {
      return h('li', { className: 'dwf-timelineNode', 'data-status': tlAgentStatus(node) },
        h(TimelinePill, { node, index, now, parentSessionId, canOpen, onOpenSession }),
        node.detail ? h('div', { className: 'dwf-timelineResult' }, h(RunSummary, { text: String(node.detail) })) : null);
    }

    function TimelineMore({ count, open, onToggle }) {
      return h('button', {
        type: 'button',
        className: 'dwf-timelineMore',
        'aria-expanded': open,
        'aria-label': wt(open ? 'timeline.more.fold' : 'timeline.more.open', { count }),
        onClick: onToggle,
      },
        h('span', { className: 'dwf-timelineMoreCount' }, wt('timeline.more', { count })),
        h('span', { className: 'dwf-timelineGo', 'aria-hidden': true, style: open ? { transform: 'rotate(180deg)' } : undefined }, Glyph.chevron()));
    }

    function TimelineRoll({ nodes, now, parentSessionId, canOpen, onOpenSession }) {
      let index = 0;
      return h('div', { className: 'dwf-timelineRoll' },
        WF_TIMELINE_ROLL_ORDER.map((status) => {
          const group = nodes.filter((node) => tlAgentStatus(node) === status);
          if (group.length === 0) return null;
          return h(React.Fragment, { key: status },
            h('div', { className: 'dwf-timelineRollHead', role: 'heading', 'aria-level': 4 },
              wt('timeline.roster.head', { count: group.length, status: wt(WF_STATUS_KEY[status]) })),
            group.map((node) => h(TimelinePill, {
              key: tlNodeKey(node, index),
              node,
              index: 0,
              now,
              parentSessionId,
              canOpen,
              onOpenSession,
              stagger: Math.min(WF_TIMELINE_ROLL_STAGGER_MS * (index += 1), 400),
            })));
        }));
    }

    function TimelinePhase({ phase, status, now, parentSessionId, canOpen, onOpenSession, loose }) {
      const [open, setOpen] = useState(true);
      const [listed, setListed] = useState(false);
      const title = phase.title || phase.key || '';
      const nodes = timelineRecords(phase.agents).sort(tlBySeq);
      const roster = nodes.length > WF_TIMELINE_PINS + 1 ? tlRosterOf(nodes) : null;
      const span = phase.startedAt ? wfDurationOf(phase, status === 'running', now, wt) : '';
      const meta = Number.isFinite(phase.settled) && Number.isFinite(phase.observed) ? phase.settled + '/' + phase.observed : '';
      const rounds = Number.isFinite(phase.rounds) ? phase.rounds : 0;
      const word = WF_STATUS_KEY[status] ? wt(WF_STATUS_KEY[status]) : wt('status.unknown');
      return h('li', { className: 'dwf-timelinePhase', 'data-status': status || 'pending' },
        h('button', {
          type: 'button',
          className: 'dwf-timelinePhaseHead',
          'aria-expanded': open,
          'aria-label': wt(open ? 'timeline.collapse' : 'timeline.expand', { title }),
          onClick: () => setOpen((value) => !value),
        },
          h('span', { className: 'dwf-timelineLamp', 'data-status': status || 'pending', 'aria-hidden': true, title: word }),
          h('span', { className: 'dwf-timelinePhaseTitle' }, title),
          loose ? null : h('span', { className: 'dwf-timelineSr' }, word),
          rounds > 1 || meta ? h('span', { className: 'dwf-timelineFacts' },
            rounds > 1 ? h('span', { className: 'dwf-timelineRounds', title: wt('timeline.rounds', { count: rounds }) }, '\u27f3 ' + rounds) : null,
            rounds > 1 && meta ? h('span', { className: 'dwf-timelineDot', 'aria-hidden': true }, '\u00b7') : null,
            meta ? h('span', { className: 'dwf-timelinePhaseMeta' }, meta) : null) : null,
          span ? h('span', { className: 'dwf-timelineTime' }, span) : null,
          h('span', { className: 'dwf-timelineChevron', 'aria-hidden': true }, Glyph.chevron())),
        open ? h('div', { className: 'dwf-timelinePhaseBody' },
          nodes.length > 0 ? h('ol', { className: 'dwf-timelineNodes' },
            (roster ? roster.pinned : nodes).map((node, index) =>
              h(TimelineNode, { key: tlNodeKey(node, index), node, index, now, parentSessionId, canOpen, onOpenSession }))) : null,
          roster ? h(TimelineMore, { count: roster.rest.length, open: listed, onToggle: () => setListed((value) => !value) }) : null,
          roster && listed ? h(TimelineRoll, { nodes: roster.rest, now, parentSessionId, canOpen, onOpenSession }) : null) : null);
    }

    function TimelineLog({ log, locale }) {
      const [all, setAll] = useState(false);
      const lines = all ? log : log.slice(-WF_TIMELINE_LOG_LINES);
      const more = log.length > WF_TIMELINE_LOG_LINES;
      return h('section', { className: 'dwf-section', 'aria-label': wt('timeline.log.title') },
        h('div', { className: 'dwf-timelineLogBar' },
          h('h3', { className: 'dwf-sectionTitle' }, wt('timeline.log.title'), log.length > 0 ? h('span', { className: 'dwf-count' }, String(log.length)) : null),
          more ? h(Button, { size: 'sm', variant: 'ghost', 'aria-expanded': all, onClick: () => setAll((value) => !value) },
            all ? wt('timeline.log.showRecent', { count: WF_TIMELINE_LOG_LINES }) : wt('timeline.log.showAll', { count: log.length })) : null),
        log.length === 0
          ? h('p', { className: 'dwf-timelineMuted' }, wt('timeline.log.empty'))
          : h('div', { className: 'dwf-timelineLog' },
            h('div', { className: 'dwf-timelineLogLines' },
              lines.map((entry, index) => h('div', { key: index + ':' + entry.t, className: 'dwf-timelineLogLine' },
                h('time', { className: 'dwf-timelineLogTime', dateTime: entry.t || undefined }, wfClockText(entry.t, locale)),
                h('span', { className: 'dwf-timelineLogMessage' }, entry.message))))));
    }

    function RunTimeline({ locale, now, run, timeline, canOpen, onOpenSession, onClose, onKeyDown, backLabel, hideBack }) {
      const panelRef = useRef(null);
      useEffect(() => {
        if (panelRef.current && !hideBack) panelRef.current.focus({ preventScroll: true });
      }, [hideBack]);
      const data = timeline && timeline.data && typeof timeline.data === 'object' ? timeline.data : undefined;
      const status = timeline ? timeline.status : 'idle';
      const error = timeline ? timeline.error : undefined;
      const retry = timeline ? timeline.retry : undefined;
      const missing = !data && status === 'error' && Boolean(error) && (error.status === 404 || error.code === 'not_found');
      const name = (run && run.name) || (data && data.name) || '';
      const parentSessionId = (run && run.sessionId) || '';
      const phases = data ? timelineRecords(data.phases).sort(tlByStart) : WF_EMPTY;
      const loose = data ? timelineRecords(data.agents).sort(tlBySeq) : WF_EMPTY;
      const agentCount = loose.length + phases.reduce((count, phase) => count + timelineRecords(phase.agents).length, 0);
      const close = () => {
        const startedAt = run && run.startedAt;
        if (typeof onClose === 'function') onClose();
        refocusHistoryRow(startedAt);
      };
      const handleKeyDown = (event) => {
        if (event.key === 'Escape' && !event.defaultPrevented && typeof onClose === 'function') {
          event.preventDefault();
          event.stopPropagation();
          close();
          return;
        }
        if (onKeyDown) onKeyDown(event);
      };

      let body;
      if (!data) {
        body = status !== 'error'
          ? h(Loading, { label: wt('timeline.loading') })
          : missing
            ? State({ icon: h(Blank, { size: 32 }), title: wt('timeline.missing'), children: h('p', null, wt('timeline.missing.hint')) })
            : h(ErrorState, { title: wt('timeline.error'), error, onRetry: retry });
      } else {
        const log = timelineRecords(data.log).map((entry) => ({
          t: typeof entry.t === 'string' ? entry.t : '',
          message: entry.message === undefined || entry.message === null ? '' : String(entry.message),
        }));
        const step = { now, parentSessionId, canOpen, onOpenSession };
        const waiting = data.status === 'running' && phases.length === 0 && loose.length === 0;
        body = [
          error ? h(ErrorBox, { key: 'refreshError', title: wt('timeline.error'), error, onRetry: retry, compact: true }) : null,
          h('div', { key: 'phases' },
            waiting ? h('p', { className: 'dwf-timelineMuted' }, wt('timeline.waiting')) : null,
            h('ol', { className: 'dwf-timelineSpine' },
              phases.map((phase, index) => h(TimelinePhase, {
                key: index + ':' + (phase.key || ''),
                phase,
                status: tlPhaseStatus(phase, data.status),
                ...step,
              })),
              loose.length > 0 ? h(TimelinePhase, {
                key: 'loose',
                phase: { title: wt('timeline.unphased'), agents: loose },
                status: undefined,
                loose: true,
                ...step,
              }) : null)),
          h(TimelineLog, { key: 'log', log, locale }),
        ];
      }
      const source = data || run;
      const runHead = source ? h('div', { className: 'dwf-timelineHead' },
        h('span', { className: 'dwf-timelineRunTime' }, wfDurationOf(source, source.status === 'running', now, wt)),
        data ? h('span', { className: 'dwf-timelineRunCounts' }, wt('timeline.summary', { phases: phases.length, agents: agentCount })) : null) : null;
      return h('aside', {
        className: 'dwf-detail dwf-timeline',
        role: 'region',
        'aria-label': wt('timeline.label'),
        ref: panelRef,
        tabIndex: -1,
        'aria-busy': status === 'refreshing' || undefined,
        onKeyDown: handleKeyDown,
      },
        h('div', { className: 'dwf-detailBar' },
          !hideBack ? h(Button, { variant: 'ghost', size: 'sm', className: 'dwf-timelineBack', icon: Glyph.back(), onClick: close }, backLabel || wt('timeline.back')) : null,
          h('div', { className: 'dwf-timelineTop' },
            h('div', { className: 'dwf-detailName' },
              h('h2', { title: name }, name),
              data ? h(TimelineStatus, { status: data.status, stopReason: data.stopReason }) : null),
            runHead)),
        h('div', { className: 'dwf-detailScroll' },
          run || data ? h(TimelineMeta, { key: 'meta', run, data, locale, canOpen, onOpenSession }) : null,
          body));
    }

    // ---- Feature A: 1-Click Post-Run Save Popover & Controls ----------------------
    function WorkflowSavePopover({ anchorEl, sessionId, runId, initialName, initialDesc, cwd, script, onClose, onSaved }) {
      const popRef = useRef(null);
      const [name, setName] = useState(() => sanitizeWorkflowSlug(initialName || 'workflow'));
      const [scope, setScope] = useState('project');
      const [description, setDescription] = useState(() => String(initialDesc || '').trim());
      const [force, setForce] = useState(false);
      const [checkState, setCheckState] = useState({ status: 'idle', result: null });
      const [submitting, setSubmitting] = useState(''); // '' | 'direct' | 'refine'
      const [failure, setFailure] = useState('');
      const [pos, setPos] = useState(() => computeAnchoredPos(anchorEl, 340, 320, true));
      const alive = useRef(true);
      useEffect(() => () => { alive.current = false; }, []);

      useEffect(() => {
        const reposition = () => setPos(computeAnchoredPos(anchorEl, 340, 320, true));
        reposition();
        if (typeof window !== 'undefined') window.addEventListener('resize', reposition);
        return () => { if (typeof window !== 'undefined') window.removeEventListener('resize', reposition); };
      }, [anchorEl]);

      useEffect(() => {
        if (typeof document === 'undefined') return undefined;
        const onKey = (event) => {
          if (event.key === 'Escape' && !submitting) {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        };
        const onDown = (event) => {
          if (submitting) return;
          if (popRef.current && popRef.current.contains(event.target)) return;
          if (anchorEl && anchorEl.contains && anchorEl.contains(event.target)) return;
          onClose();
        };
        document.addEventListener('keydown', onKey, true);
        document.addEventListener('pointerdown', onDown, true);
        return () => {
          document.removeEventListener('keydown', onKey, true);
          document.removeEventListener('pointerdown', onDown, true);
        };
      }, [anchorEl, onClose, submitting]);

      const trimmedName = name.trim();
      const clientValid = isValidWorkflowName(trimmedName);

      // Debounced (200ms) /check-name query
      useEffect(() => {
        if (!clientValid || (scope === 'project' && !cwd)) {
          setCheckState({ status: 'idle', result: null });
          return undefined;
        }
        let cancelled = false;
        const controller = new AbortController();
        setCheckState((prev) => ({ ...prev, status: 'checking' }));
        const timer = setTimeout(async () => {
          try {
            const res = await wfApi.checkName({ name: trimmedName, scope, cwd: cwd || undefined }, controller.signal);
            if (!cancelled && alive.current) setCheckState({ status: 'ready', result: res });
          } catch (error) {
            if (!cancelled && !wfIsAbort(error) && alive.current) setCheckState({ status: 'error', result: null });
          }
        }, 200);
        return () => {
          cancelled = true;
          clearTimeout(timer);
          controller.abort();
        };
      }, [trimmedName, scope, cwd, clientValid]);

      const checkRes = checkState.result;
      const exists = Boolean(checkRes && checkRes.exists);
      const shadowing = checkRes && checkRes.shadowing ? checkRes.shadowing : null;
      const serverInvalid = Boolean(checkRes && checkRes.valid === false);
      const canDirect = clientValid && !serverInvalid && (!exists || force) && !submitting && (scope === 'global' || Boolean(cwd));

      const handleDirectSave = async () => {
        if (!canDirect) return;
        setSubmitting('direct');
        setFailure('');
        try {
          const payload = {
            name: trimmedName,
            scope,
            ...(cwd ? { cwd } : {}),
            ...(sessionId ? { sessionId } : {}),
            ...(runId ? { runId } : {}),
            ...(description.trim() ? { description: description.trim() } : {}),
            ...(force ? { force: true } : {}),
            ...(typeof script === 'string' && script.trim() ? { script } : {}),
          };
          const res = await wfApi.saveFromSession(payload);
          if (!alive.current) return;
          toastStore.show(wt('save.done', { name: trimmedName }), 'success');
          if (typeof onSaved === 'function') onSaved(res.workflow || { name: trimmedName, scope });
          onClose();
        } catch (error) {
          if (alive.current) setFailure(wfErrorText(error, wt));
        } finally {
          if (alive.current) setSubmitting('');
        }
      };

      const handleRefineSave = async () => {
        if (!clientValid || submitting || !cwd) return;
        setSubmitting('refine');
        setFailure('');
        try {
          const flag = scope === 'global' ? '--global' : '--project';
          const brief = wt('save.refineBrief', {
            name: initialName || trimmedName,
            runId: runId || sessionId || '',
            target: trimmedName,
            flag,
          });
          const res = await wfApi.create(cwd, brief);
          if (!alive.current) return;
          toastStore.show(wt('save.refineDone'), 'success');
          onClose();
          if (res && res.sessionId) openSessionTarget({ sessionId: res.sessionId });
        } catch (error) {
          if (alive.current) setFailure(wfErrorText(error, wt));
        } finally {
          if (alive.current) setSubmitting('');
        }
      };

      if (typeof document === 'undefined' || !document.body) return null;
      return ReactDOM.createPortal(
        h('div', {
          ref: popRef,
          className: 'dwf-savePop',
          role: 'dialog',
          'aria-label': wt('save.title'),
          'data-window-drag-exclude': '',
          style: { top: pos.top + 'px', left: pos.left + 'px' },
        },
          h('div', { className: 'dwf-saveHead' },
            h('h3', { className: 'dwf-saveTitle' }, wt('save.title')),
            h('button', { type: 'button', className: 'dwf-btn dwf-btn--icon', 'aria-label': wt('dialog.close'), disabled: Boolean(submitting), onClick: onClose }, Glyph.close())),
          h('div', { className: 'dwf-saveBody' },
            h('div', { className: 'dwf-field' },
              h('label', { className: 'dwf-label', htmlFor: 'dwf-save-name' }, wt('save.name')),
              h('input', {
                id: 'dwf-save-name',
                type: 'text',
                className: 'dwf-input',
                value: name,
                placeholder: wt('save.namePlaceholder'),
                'aria-invalid': (!clientValid && trimmedName) || serverInvalid ? 'true' : undefined,
                onChange: (event) => { setName(event.target.value); setForce(false); setFailure(''); },
              }),
              !clientValid && trimmedName ? h('p', { className: 'dwf-fieldError', role: 'alert' }, wt('save.invalidName')) : null,
              serverInvalid && checkRes.reason ? h('p', { className: 'dwf-fieldError', role: 'alert' }, checkRes.reason) : null),
            h('div', { className: 'dwf-field' },
              h('span', { className: 'dwf-label' }, wt('save.scope')),
              h('div', { className: 'dwf-seg', role: 'group', 'aria-label': wt('save.scope') },
                h('button', { type: 'button', className: 'dwf-segBtn', 'aria-pressed': scope === 'project', onClick: () => { setScope('project'); setForce(false); } }, wt('save.scopeProject')),
                h('button', { type: 'button', className: 'dwf-segBtn', 'aria-pressed': scope === 'global', onClick: () => { setScope('global'); setForce(false); } }, wt('save.scopeGlobal')))),
            checkState.status === 'checking' ? h('p', { className: 'dwf-hint' }, wt('save.checking')) : null,
            exists ? h('div', { className: 'dwf-saveWarn', role: 'status' },
              h('div', null, wt('save.existsWarn')),
              h('label', { className: 'dwf-saveCheck' },
                h('input', { type: 'checkbox', checked: force, onChange: (event) => setForce(event.target.checked) }),
                wt('save.forceOverwrite'))) : null,
            shadowing === 'hides_global' ? h('p', { className: 'dwf-saveNotice', role: 'status' }, wt('save.hidesGlobal')) : null,
            shadowing === 'hidden_by_project' ? h('p', { className: 'dwf-saveNotice', role: 'status' }, wt('save.hiddenByProject')) : null,
            h('div', { className: 'dwf-field' },
              h('label', { className: 'dwf-label', htmlFor: 'dwf-save-desc' }, wt('save.description')),
              h('input', {
                id: 'dwf-save-desc',
                type: 'text',
                className: 'dwf-input',
                value: description,
                placeholder: wt('save.descPlaceholder'),
                onChange: (event) => setDescription(event.target.value),
              })),
            failure ? h('p', { className: 'dwf-fieldError', role: 'alert' }, wt('save.failed', { message: failure })) : null),
          h('div', { className: 'dwf-saveFoot' },
            cwd ? h(Button, { size: 'sm', variant: 'ghost', busy: submitting === 'refine', disabled: !clientValid || Boolean(submitting), onClick: handleRefineSave }, wt('save.refine')) : null,
            h(Button, { size: 'sm', variant: 'primary', busy: submitting === 'direct', disabled: !canDirect, onClick: handleDirectSave }, wt('save.direct')))),
        document.body,
      );
    }

    function WorkflowRunSaveControls({ runId, sessionId, name, description, cwd, script, linkedSaved, onJumpHub }) {
      const [popOpen, setPopOpen] = useState(false);
      const [savedRecord, setSavedRecord] = useState(null);
      const anchorRef = useRef(null);
      const activeSaved = savedRecord || linkedSaved;
      if (activeSaved && activeSaved.name) {
        return h('button', {
          type: 'button',
          className: 'dwf-btn dwf-btn--sm dwf-rc-saved-chip',
          title: wt('save.savedTitle'),
          onClick: () => {
            if (typeof onJumpHub === 'function') onJumpHub({ name: activeSaved.name, scope: wfScopeOf(activeSaved) });
          },
        }, Glyph.check(), wt('save.saved'));
      }
      return h(React.Fragment, null,
        h('button', {
          ref: anchorRef,
          type: 'button',
          className: 'dwf-btn dwf-btn--sm dwf-btn--outline dwf-rc-save-btn',
          'aria-expanded': popOpen,
          onClick: () => setPopOpen((prev) => !prev),
        }, Glyph.bookmark(), wt('save.btn')),
        popOpen ? h(WorkflowSavePopover, {
          anchorEl: anchorRef.current,
          sessionId,
          runId,
          initialName: name,
          initialDesc: description,
          cwd,
          script,
          onClose: () => setPopOpen(false),
          onSaved: (wf) => setSavedRecord(wf),
        }) : null);
    }

    // ---- RunTimelineDrawer (Feature C) ---------------------------------------------
    function RunTimelineDrawer({ run, onClose }) {
      const visible = useDocumentVisible();
      const [now, setNow] = useState(() => Date.now());
      const [dialog, setDialog] = useState(null); // null | 'run'
      const [stopping, setStopping] = useState(false);
      const [actionNote, setActionNote] = useState('');
      const panelRef = useRef(null);
      const runId = (run && (run.runId || run.id || run.key)) ? String(run.runId || run.id || run.key) : '';
      const name = (run && run.name) || '';
      const sessionId = (run && run.sessionId) || '';
      const cwd = (run && run.cwd) || '';

      const timeline = useResource((signal) => wfApi.timeline(runId, signal), { enabled: Boolean(runId), key: runId });
      const runsRes = useResource((signal) => wfApi.runs(name, signal), { enabled: Boolean(name), key: 'drawer-runs:' + name });
      const record = useMemo(() => {
        if (!runsRes.data || !Array.isArray(runsRes.data.items)) return null;
        return cardRecord(runsRes.data.items, runId) || null;
      }, [runsRes.data, runId]);
      const source = useResource((signal) => wfApi.get(cwd, name, record && record.workflowScope ? record.workflowScope : undefined, signal), {
        enabled: Boolean(cwd && name),
        key: cwd && name ? 'drawer-src:' + cwd + '\n' + name : null,
      });

      const liveData = timeline.data && typeof timeline.data === 'object' ? timeline.data : null;
      const status = (liveData && liveData.status) || (record && record.status) || (run && run.status) || 'running';
      const isRunning = status === 'running';
      const provenance = (record && record.source) || (run && run.source) || '';
      const savedWf = source.status === 'ready' && source.data && source.data.name ? source.data : null;
      const mergedRun = useMemo(() => ({
        ...(run || {}),
        ...(record || {}),
        id: runId || (run && run.id) || '',
        runId: (record && record.runId) || runId,
        name: name || (liveData && liveData.name) || '',
        sessionId: (record && record.sessionId) || sessionId,
        cwd: (record && record.cwd) || cwd,
        status,
      }), [run, record, runId, name, liveData, sessionId, cwd, status]);

      useInterval(isRunning ? 1000 : null, () => setNow(Date.now()));
      const sseActive = useWorkflowEvents({
        enabled: true,
        onTimeline: (ev) => {
          if (!ev.runId || String(ev.runId) === runId || String(ev.runId) === mergedRun.runId) timeline.retry();
        },
        onRuns: () => { if (name) runsRes.retry(); },
      });
      useInterval(!sseActive && isRunning && visible ? WF_TIMELINE_POLL_MS : null, timeline.retry);

      useEffect(() => {
        if (panelRef.current) panelRef.current.focus({ preventScroll: true });
      }, [runId]);

      useEffect(() => {
        if (typeof document === 'undefined') return undefined;
        const onKey = (event) => {
          if (event.key === 'Escape' && !dialog) {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        };
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
      }, [onClose, dialog]);

      const handleStop = async () => {
        if (!runId || stopping) return;
        setStopping(true);
        setActionNote('');
        try {
          await wfApi.stop(runId);
          timeline.retry();
          if (name) runsRes.retry();
        } catch (error) {
          setActionNote(wfErrorText(error, wt));
        } finally {
          setStopping(false);
        }
      };

      const locale = wt('time.locale');
      const canOpen = canOpenAnySession();

      if (typeof document === 'undefined' || !document.body) return null;
      return ReactDOM.createPortal(
        h('div', {
          className: 'dwf-drawer-backdrop',
          'data-window-drag-exclude': '',
          onMouseDown: (event) => { if (event.target === event.currentTarget) onClose(); },
        },
          h('div', {
            ref: panelRef,
            className: 'dwf-drawer-panel',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': wt('hub.drawer.title'),
            tabIndex: -1,
          },
            h('div', { className: 'dwf-drawer-provenance' },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 } },
                provenance ? h('span', null, wt('hub.drawer.source') + ':') : null,
                h(ProvenanceBadge, { source: provenance }),
                record && record.workflowScope ? h(ScopeTag, { scope: wfScopeOf({ scope: record.workflowScope }) }) : null),
              h('div', { className: 'dwf-drawer-actions' },
                isRunning && runId ? h(Button, { size: 'sm', variant: 'danger', busy: stopping, onClick: handleStop }, CARD_GLYPH.stop({ width: 10, height: 10 }), wt('hub.stopRun')) : null,
                liveData ? h('span', { className: 'dwf-exportGroup' },
                  h(Button, {
                    size: 'sm',
                    variant: 'ghost',
                    icon: Glyph.download(),
                    onClick: () => {
                      const md = formatTimelineMarkdown(mergedRun, liveData);
                      wfDownloadText((mergedRun.name || 'workflow') + '-' + (runId || 'run') + '.md', md, 'text/markdown;charset=utf-8');
                      toastStore.show(wt('timeline.exported', { format: 'MD' }), 'success');
                    },
                  }, wt('timeline.exportMd')),
                  h(Button, {
                    size: 'sm',
                    variant: 'ghost',
                    onClick: () => {
                      wfDownloadText((mergedRun.name || 'workflow') + '-' + (runId || 'run') + '.json', JSON.stringify({ run: mergedRun, timeline: liveData }, null, 2), 'application/json;charset=utf-8');
                      toastStore.show(wt('timeline.exported', { format: 'JSON' }), 'success');
                    },
                  }, wt('timeline.exportJson'))) : null,
                !isRunning && savedWf ? h(Button, { size: 'sm', icon: Glyph.play(), onClick: () => setDialog('run') }, wt('card.rerun')) : null,
                !isRunning ? h(WorkflowRunSaveControls, {
                  runId,
                  sessionId: mergedRun.sessionId,
                  name: mergedRun.name,
                  description: (run && run.description) || (savedWf && savedWf.description) || '',
                  cwd: mergedRun.cwd,
                  script: run && run.script,
                  linkedSaved: savedWf,
                  onJumpHub: (target) => { onClose(); if (typeof bridge.openWorkflowsHub === 'function') bridge.openWorkflowsHub(target); },
                }) : null,
                h('button', { type: 'button', className: 'dwf-btn dwf-btn--icon', 'aria-label': wt('hub.drawer.close'), title: wt('hub.drawer.close'), onClick: onClose }, Glyph.close()))),
            actionNote ? h('div', { className: 'dwf-notice', style: { margin: '10px 24px 0' }, role: 'alert' }, actionNote) : null,
            h('div', { className: 'dwf-drawer-body' },
              h(RunTimeline, {
                locale,
                now,
                run: mergedRun,
                timeline,
                canOpen,
                onOpenSession: openSessionTarget,
                hideBack: true,
              })),
            dialog === 'run' && savedWf ? h(RunDialog, {
              workflow: savedWf,
              preset: record && record.args ? record.args : null,
              projects: WF_EMPTY,
              defaultCwd: mergedRun.cwd,
              onClose: () => setDialog(null),
              onSubmit: async (args, targetCwd) => {
                const res = await wfApi.run(targetCwd || mergedRun.cwd, savedWf.name, args, savedWf.shadowed ? 'global' : undefined, { source: 'rerun', rerun: true });
                setDialog(null);
                onClose();
                toastStore.show(wt(res && res.handoff ? 'card.revise.started' : 'card.rerun.started'), 'success');
                if (res && res.sessionId) openSessionTarget({ sessionId: res.sessionId });
              },
            }) : null)),
        document.body,
      );
    }

    // ---- WorkflowRunCard (Bugs 1-3 + Features A-B) --------------------------------
    const cardPhaseLabel = (phase) => (phase.title === null ? wt('card.phase.unassigned') : phase.title === '' ? wt('card.phase.empty') : phase.title);
    const cardStatusLabel = (status) => wt(WF_CARD_STATUS_KEY[status] || 'card.status.running');
    const cardStopReason = (reason) => {
      if (typeof reason !== 'string' || reason === '' || reason === 'completed') return '';
      return WF_CARD_STOP_KEY[reason] ? wt(WF_CARD_STOP_KEY[reason]) : reason;
    };
    const cardProjections = (sessions) => (sessions && typeof sessions.projectionsBySession === 'object' && sessions.projectionsBySession !== null ? sessions.projectionsBySession : WF_CARD_EMPTY);
    const cardSessionCwd = (sessions, sessionId) => (sessions && sessions.byId && sessions.byId[sessionId] ? cardText(sessions.byId[sessionId].cwd) : '');

    function cardCounts(run) {
      const phases = run.phases.length === 1 ? wt('card.count.phaseOne') : wt('card.count.phases', { count: run.phases.length });
      const working = run.working > 0;
      const count = working ? run.working : run.agents;
      const agents = working
        ? (count === 1 ? wt('card.count.workingOne') : wt('card.count.working', { count }))
        : (count === 1 ? wt('card.count.agentOne') : wt('card.count.agents', { count }));
      return phases + ' \u00b7 ' + agents;
    }

    function cardStateIcon(status, size) {
      const px = Number.isFinite(size) ? size : 14;
      const props = { width: px, height: px };
      if (status === 'completed') return CARD_GLYPH.check(props);
      if (status === 'failed') return CARD_GLYPH.cross(props);
      if (cardIsCancelled(status)) return CARD_GLYPH.stop(props);
      if (status === 'running') return CARD_GLYPH.loader(props);
      return null;
    }

    // Bug 2 fix: cancelled / interrupted / stopped get neutral stop icon, never error cross.
    function cardTailMark(status) {
      if (status === 'running') return CARD_GLYPH.loader({ width: 14, height: 14 });
      if (cardIsFailed(status)) return CARD_GLYPH.cross({ width: 14, height: 14, strokeWidth: 1.8 });
      if (cardIsCancelled(status)) return CARD_GLYPH.stop({ width: 10, height: 10 });
      return null;
    }

    function CardAvatar({ member, run, mini }) {
      const face = cardIsFailed(member.status) ? 'failed' : cardIsCancelled(member.status) ? 'stopped' : member.status;
      return h('span', {
        className: mini ? 'dwf-rc-avatar dwf-rc-avatar--mini' : 'dwf-rc-avatar',
        'data-tone': cardAvatar(run, member),
        'data-face': face,
        'aria-hidden': true,
      },
        h('span', { className: 'dwf-rc-eye' }),
        h('span', { className: 'dwf-rc-eye' }),
        member.status === 'completed' ? h('span', { className: 'dwf-rc-badge' }, CARD_GLYPH.check({ width: 7, height: 7, strokeWidth: 2.5 })) : null);
    }

    function cardFacts(pairs) {
      const rows = [];
      for (const [label, value] of pairs) {
        if (!value) continue;
        rows.push(h('dt', { key: 'l' + rows.length }, label), h('dd', { key: 'v' + rows.length }, value));
      }
      return rows.length ? h('dl', { className: 'dwf-rc-facts' }, rows) : null;
    }

    function AgentChip({ member, run, selected, stopping, canStop, onPick, onStop, compact, delay }) {
      const name = member.label || wt('card.agent.unnamed');
      const state = cardStatusLabel(member.status);
      const stoppable = Boolean(canStop && member.status === 'running' && member.childId);
      return h('span', {
        className: 'dwf-rc-chip-wrap dwf-rc-arrive' + (compact ? ' dwf-rc-chip-row' : ''),
        'data-status': member.status,
        'data-selected': selected ? '' : undefined,
        'data-stoppable': stoppable ? '' : undefined,
        style: delay === undefined ? undefined : { animationDelay: delay + 'ms' },
      },
      h('button', { type: 'button', className: 'dwf-rc-chip', 'aria-pressed': selected, title: name + ' \u00b7 ' + state, onClick: onPick },
        h(CardAvatar, { member, run, mini: compact }),
        h('span', { className: 'dwf-rc-chip-name' }, name),
        h('span', { className: 'dwf-rc-tail' },
          h('span', { key: member.status, className: 'dwf-rc-chip-state dwf-rc-mark' }, cardTailMark(member.status)),
          h('span', { className: 'dwf-rc-chip-go' }, CARD_GLYPH.go({ width: 14, height: 14 })))),
      stoppable
        ? h('button', {
          type: 'button', className: 'dwf-rc-stop', 'aria-busy': stopping, disabled: stopping,
          'aria-label': wt('card.agent.stopFor', { name }), title: wt('card.agent.stop'), onClick: onStop,
        }, CARD_GLYPH.stop({ width: 10, height: 10 }))
        : null);
    }

    function MoreRow({ members, run, onUnfold, delay }) {
      const count = members.length;
      const faces = cardAttention(members).slice(0, WF_CARD_DECK).reverse();
      const failed = members.filter((member) => cardIsFailed(member.status)).length;
      const label = wt(count === 1 ? 'card.more.one' : 'card.more.other', { count });
      return h('button', {
        type: 'button', className: 'dwf-rc-more dwf-rc-arrive', onClick: onUnfold, title: label, 'aria-label': label,
        'data-more-count': count,
        style: delay === undefined ? undefined : { animationDelay: delay + 'ms' },
      },
      h('span', { className: 'dwf-rc-more-faces' }, faces.map((member) => h(CardAvatar, { key: member.seq, member, run, mini: true }))),
      h('span', { className: 'dwf-rc-more-label' }, label),
      failed > 0
        ? h('span', { className: 'dwf-rc-more-failed', title: wt('card.more.failed', { count: failed }) }, CARD_GLYPH.cross({ width: 10, height: 10, strokeWidth: 1.8 }), String(failed))
        : null,
      h('span', { className: 'dwf-rc-tail' },
        h('span', { className: 'dwf-rc-chip-go dwf-rc-go-rest' }, CARD_GLYPH.go({ width: 14, height: 14 }))));
    }

    function PhaseRoll({ members, run, stopping, canStop, onPick, onStop }) {
      const groups = cardRollGroups(members);
      let ordinal = 0;
      return h('div', { className: 'dwf-rc-roll dwf-rc-unfold' },
        groups.flatMap((group) => [
          h('div', { key: 'head-' + group.status, className: 'dwf-rc-roll-head', 'data-roll': group.status, role: 'heading', 'aria-level': 4 },
            cardStateIcon(group.status === 'completed' ? 'completed' : group.status === 'running' ? 'running' : group.status === 'failed' ? 'failed' : 'stopped', 10),
            h('span', { className: 'dwf-rc-roll-label' }, wt(WF_CARD_ROLL_KEY[group.status], { count: group.members.length }))),
          ...group.members.map((member) => h(AgentChip, {
            key: member.seq, member, run, compact: true,
            delay: Math.min(WF_ROLL_STAGGER_MS * ordinal++, WF_ROLL_STAGGER_CAP),
            selected: false, stopping: stopping.has(member.seq), canStop,
            onPick: () => onPick(member), onStop: () => onStop(member),
          })),
        ]));
    }

    function CardLedge({ indexes, phases, side, stubWidth, top, onGo }) {
      if (!indexes.length) return null;
      const { shown, more } = ledgeLamps(indexes, side);
      const stub = stubWidth > 0 ? h('span', { className: 'dwf-rc-ledge-seg', 'aria-hidden': true, style: { width: stubWidth } }) : null;
      const count = more > 0 ? h('span', { className: 'dwf-rc-ledge-more', 'aria-hidden': true }, '+' + more) : null;
      const lamps = shown.map((index, k) => {
        const phase = phases[index];
        const before = k > 0 ? phases[shown[k - 1]] : null;
        const twin = Boolean(before && phase.stage && before.stage
          && (phase.parallel.has(before.timelineKey) || before.parallel.has(phase.timelineKey)));
        const label = wt('card.ledge.lamp', { name: cardPhaseLabel(phase), status: cardStatusLabel(phase.status) });
        return h(React.Fragment, { key: index },
          k === 0 ? null : twin
            ? h('span', { className: 'dwf-rc-ledge-twin', 'aria-hidden': true, style: { width: WF_LEDGE_PITCH - WF_LEDGE_LAMP } },
              h('span', { className: 'dwf-rc-ledge-line', 'data-line': 'top' }),
              h('span', { className: 'dwf-rc-ledge-line', 'data-line': 'bottom' }))
            : h('span', { className: 'dwf-rc-ledge-seg', 'aria-hidden': true, style: { width: WF_LEDGE_PITCH - WF_LEDGE_LAMP } }),
          h('button', {
            type: 'button', className: 'dwf-rc-ledge-lamp', 'data-station-index': index,
            'aria-label': label, title: label, onClick: () => onGo(index),
          }, h('span', { className: 'dwf-rc-ledge-dot', 'data-status': phase.status, 'aria-hidden': true })));
      });
      return h('div', {
        className: 'dwf-rc-ledge', 'data-side': side, role: 'group', style: { top },
        'aria-label': wt(side === 'left' ? 'card.ledge.earlier' : 'card.ledge.later', { count: indexes.length }),
      },
      side === 'left' ? count : stub, lamps, side === 'left' ? stub : count);
    }

    function PhaseTrack({ run, open, panel, stopping, canStop, unfolded, onUnfold, onPick, onStop, trackRef, fade, onScroll, onKeyDown }) {
      const phases = run.phases;
      const inset = 0;
      const arcs = assignArcLanes(cardArcs(phases));
      const layout = timelineLayout({ stations: phases, arcs });
      const slots = arcTerminalOffsets(arcs);
      const width = timelineWidth(phases.length, inset, Boolean(run.tailStub));
      const crowdedAt = phases.map((phase) => open && phase.members.length >= WF_CARD_FOLD_FROM);
      let tallest = 0;
      if (open) {
        phases.forEach((phase, index) => {
          if (crowdedAt[index] && unfolded.has(phase.key)) return;
          const count = crowdedAt[index] ? Math.min(WF_CARD_PINNED, phase.members.length) + 1 : phase.members.length;
          if (count) tallest = Math.max(tallest, count * WF_PILL_H + (count - 1) * WF_PILL_GAP);
        });
      }
      const height = open ? timelineHeight(layout, tallest) : layout.pillsTop + 8;
      const markerId = React.useId().replace(/[^a-zA-Z0-9_-]/g, '');
      const rowTop = layout.rowTop[0];

      const [view, setView] = useState({ left: 0, client: 0, span: 0 });
      const [dragging, setDragging] = useState(false);
      const [scrolling, setScrolling] = useState(false);
      const hold = useRef(null);
      const linkRefs = useRef([]);
      const [linkSpans, setLinkSpans] = useState([]);
      const measureLinks = useCallback(() => {
        const next = [];
        for (let i = 0; i < phases.length - 1; i += 1) {
          const el = linkRefs.current[i];
          if (el && el.offsetWidth > 0) next[i] = { left: el.offsetLeft, width: el.offsetWidth };
        }
        setLinkSpans((prev) => {
          if (prev.length === next.length && next.every((v, idx) => {
            const p = prev[idx];
            return Boolean(p) === Boolean(v) && (!v || (p.left === v.left && p.width === v.width));
          })) return prev;
          return next;
        });
      }, [phases.length]);
      const measure = useCallback(() => {
        const track = trackRef.current;
        if (!track) return;
        const next = { left: track.scrollLeft || 0, client: track.clientWidth || 0, span: track.scrollWidth || 0 };
        setView((prev) => (prev.left === next.left && prev.client === next.client && prev.span === next.span ? prev : next));
        measureLinks();
      }, [trackRef, measureLinks]);
      useEffect(() => {
        measure();
        const track = trackRef.current;
        if (!track || typeof ResizeObserver !== 'function') return undefined;
        const observer = new ResizeObserver(measure);
        observer.observe(track);
        return () => observer.disconnect();
      }, [measure]);
      useIsoLayoutEffect(() => { measure(); }, [measure, phases, open]);
      useEffect(() => () => { if (hold.current) clearTimeout(hold.current); }, []);
      const handleScroll = (event) => {
        if (typeof onScroll === 'function') onScroll(event);
        measure();
        setScrolling(true);
        if (hold.current) clearTimeout(hold.current);
        hold.current = setTimeout(() => setScrolling(false), WF_CARD_SCROLL_HOLD_MS);
      };

      const overflow = view.client > 0 && view.span > view.client + 1;
      const fold = foldStations(phases.length, view.left, view.client, inset);
      const foldedIndexes = new Set([...fold.left, ...fold.right]);
      const thumb = scrollbarThumb(view.left, view.client, view.span);
      const goTo = (index) => {
        const track = trackRef.current;
        if (!track) return;
        const left = stationCameraLeft(index, view.client, inset);
        try { track.scrollTo({ left, behavior: cardMotion() }); } catch (error) { track.scrollLeft = left; }
      };

      const drag = useRef(null);
      const onThumbDown = (event) => {
        event.stopPropagation();
        event.preventDefault();
        if (!overflow) return;
        drag.current = { id: event.pointerId, x: event.clientX, left: view.left };
        setDragging(true);
        try { event.currentTarget.setPointerCapture(event.pointerId); } catch (error) { /* ignore */ }
      };
      const onThumbMove = (event) => {
        const state = drag.current;
        const track = trackRef.current;
        if (!state || !track || state.id !== event.pointerId) return;
        track.scrollLeft = state.left + (event.clientX - state.x) * (view.span / Math.max(1, view.client));
        measure();
      };
      const onThumbUp = (event) => {
        if (!drag.current || drag.current.id !== event.pointerId) return;
        drag.current = null;
        setDragging(false);
        try { event.currentTarget.releasePointerCapture(event.pointerId); } catch (error) { /* ignore */ }
      };
      const onTrackDown = (event) => {
        event.stopPropagation();
        const track = trackRef.current;
        if (!thumb || !track) return;
        const rect = event.currentTarget.getBoundingClientRect();
        const direction = event.clientX - rect.left < thumb.left ? -1 : 1;
        cardScrollBy(track, direction * view.client);
        measure();
      };
      const stopClick = (event) => { event.stopPropagation(); };

      let pillOrdinal = 0;
      const stagger = () => {
        const d = WF_PILL_STAGGER_MS * pillOrdinal;
        pillOrdinal += 1;
        return d;
      };

      const columns = phases.map((phase, index) => {
        const members = phase.members;
        const crowded = crowdedAt[index];
        const rolled = crowded && unfolded.has(phase.key);
        const shown = crowded && !rolled ? cardPinned(members) : members;
        const label = cardPhaseLabel(phase);
        const last = index === phases.length - 1;
        const nextPhase = !last ? phases[index + 1] : null;
        const parallelAdj = Boolean(nextPhase && phase.stage && nextPhase.stage
          && (phase.parallel.has(nextPhase.timelineKey) || nextPhase.parallel.has(phase.timelineKey)));
        return h('div', {
          key: phase.key, className: 'dwf-rc-col', 'data-status': phase.status, 'data-folded': foldedIndexes.has(index) ? '' : undefined,
          style: { left: stationX(index, inset), top: rowTop, width: last ? WF_STATION_WIDTH : WF_STATION_PITCH },
        },
        h('div', { className: 'dwf-rc-node', title: label },
          h('span', { className: 'dwf-rc-lamp', 'aria-hidden': true }),
          h('span', { className: 'dwf-rc-station' },
            h('span', { className: 'dwf-rc-phase-name' }, label),
            phase.total ? h('span', { className: 'dwf-rc-phase-count' }, wt('card.phase.progress', { settled: phase.settled, total: phase.total })) : null,
            phase.rounds > 1
              ? h('span', { className: 'dwf-rc-phase-rounds', title: wt('card.phase.rounds', { count: phase.rounds }) },
                CARD_GLYPH.repeat({ width: 10, height: 10 }), String(phase.rounds))
              : null),
          !last
            ? h('span', {
              key: 'rail',
              ref: (el) => { linkRefs.current[index] = el; },
              className: 'dwf-rc-link',
              'aria-hidden': true,
              'data-deep': cardStarted(phase) && cardStarted(nextPhase) ? '' : undefined,
              'data-parallel': parallelAdj ? '' : undefined,
              'data-lit': cardStarted(phase) && cardStarted(nextPhase) && linkSpans[index] ? '' : undefined,
            })
            : run.tailStub ? h('span', { key: 'stub', className: 'dwf-rc-stub', 'aria-hidden': true }) : null),
        open && !rolled
          ? h('div', { className: 'dwf-rc-stack', style: { top: layout.pillsTop - rowTop } },
            shown.map((member) => h(AgentChip, {
              key: member.seq, member, run, delay: stagger(),
              selected: panel === member.seq, stopping: stopping.has(member.seq), canStop,
              onPick: () => onPick(member), onStop: () => onStop(member),
            })),
            crowded ? h(MoreRow, {
              key: 'more', run, delay: stagger(), onUnfold: () => onUnfold(phase.key),
              members: members.filter((member) => !shown.includes(member)),
            }) : null)
          : null);
      });

      // Bug 3 fix: SVG rail lit segments + animated march overlay + parallel/reentry arcs.
      const railY = layout.rowY[0];
      const railSegments = [];
      for (let i = 0; i < phases.length - 1; i += 1) {
        const cur = phases[i];
        const nxt = phases[i + 1];
        if (!cardStarted(cur)) continue;
        const span = linkSpans[i];
        const parallelAdj = Boolean(nxt && cur.stage && nxt.stage
          && (cur.parallel.has(nxt.timelineKey) || nxt.parallel.has(cur.timelineKey)));
        const x1 = span ? stationX(i, inset) + span.left : lampX(i, inset) + 7;
        const x2 = span ? Math.min(x1 + span.width, lampX(i + 1, inset) - 7) : lampX(i + 1, inset) - 7;
        if (x2 <= x1) continue;
        if (cardStarted(nxt)) {
          railSegments.push(h('line', {
            key: 'lit-' + i, className: 'dwf-rc-lit',
            x1, y1: railY, x2, y2: railY,
            ...(parallelAdj ? { strokeDasharray: '4 3' } : {}),
          }));
        }
        if (run.status === 'running' && (cur.status === 'running' || nxt.status === 'running')) {
          railSegments.push(h('line', { key: 'march-' + i, className: 'dwf-rc-march', x1, y1: railY, x2, y2: railY }));
        }
      }

      const arcsSvg = h('svg', {
        className: 'dwf-rc-arcs', width, height, viewBox: '0 0 ' + width + ' ' + height,
        'aria-hidden': true, focusable: 'false',
      },
      h('defs', null,
        h('marker', { id: markerId + '-faint', viewBox: '0 0 8 8', refX: 7, refY: 4, markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse' },
          h('path', { d: 'M0 0L8 4L0 8Z', fill: 'var(--dsw-alias-label-primary)', fillOpacity: 0.3 })),
        h('marker', { id: markerId + '-strong', viewBox: '0 0 8 8', refX: 7, refY: 4, markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse' },
          h('path', { d: 'M0 0L8 4L0 8Z', fill: 'var(--dsw-alias-label-primary)', fillOpacity: 0.55 }))),
      railSegments,
      arcs.map((arc, index) => {
        const ink = cardArcInk(phases[arc.from], phases[arc.to]);
        const d = arcGeometry(arc, layout, inset, slots[index]).d;
        const arcRunning = run.status === 'running' && (phases[arc.from]?.status === 'running' || phases[arc.to]?.status === 'running');
        return h(React.Fragment, { key: 'arc' + index },
          h('path', {
            className: 'dwf-rc-arc dwf-rc-draw', 'data-ink': ink,
            d, pathLength: 1, markerEnd: 'url(#' + markerId + '-' + ink + ')',
          }),
          arcRunning ? h('path', { className: 'dwf-rc-march', d }) : null);
      }));

      const rolls = open ? phases.filter((phase, index) => crowdedAt[index] && unfolded.has(phase.key)) : [];

      return h('div', { className: 'dwf-rc-frame' },
        h('div', { className: 'dwf-rc-scroll' },
          h('div', {
            className: 'dwf-rc-track', role: 'group', 'aria-label': wt('card.track.label'), tabIndex: 0,
            ref: trackRef, 'data-fade': fade || undefined, onScroll: handleScroll, onKeyDown,
          }, h('div', { className: 'dwf-rc-plot', style: { width, height } }, arcsSvg, columns)),
          h(CardLedge, { indexes: fold.left, phases, side: 'left', top: rowTop, onGo: goTo, stubWidth: ledgeStubWidth(fold, 'left', view.left, view.client, inset) }),
          h(CardLedge, { indexes: fold.right, phases, side: 'right', top: rowTop, onGo: goTo, stubWidth: ledgeStubWidth(fold, 'right', view.left, view.client, inset) }),
          thumb ? h('div', {
            className: 'dwf-rc-sb', role: 'scrollbar', 'aria-orientation': 'horizontal', 'aria-label': wt('card.scrollbar'),
            'aria-valuemin': 0, 'aria-valuemax': 100,
            'aria-valuenow': Math.round((100 * Math.min(view.left, view.span - view.client)) / Math.max(1, view.span - view.client)),
            'data-scrolling': scrolling ? '' : undefined, 'data-dragging': dragging ? '' : undefined,
            onClick: stopClick, onPointerDown: onTrackDown,
          }, h('span', {
            className: 'dwf-rc-sb-thumb', style: { left: thumb.left, width: thumb.width },
            onPointerDown: onThumbDown, onPointerMove: onThumbMove, onPointerUp: onThumbUp,
          })) : null),
        rolls.length ? h('div', { className: 'dwf-rc-rollpanel' }, rolls.map((phase) => h('div', { key: phase.key },
          h('div', { className: 'dwf-rc-roll-title' }, cardPhaseLabel(phase)),
          h(PhaseRoll, { members: phase.members, run, stopping, canStop, onPick, onStop })))) : null);
    }

    function AgentPanel({ member, run, phase, now, lang, canOpen, canStop, stopping, openError, onOpen, onStop, onClose }) {
      const name = member.label || wt('card.agent.unnamed');
      const start = Date.parse(member.startedAt || '');
      const end = Date.parse(member.endedAt || '');
      const measured = member.status === 'running'
        ? (Number.isFinite(start) ? now - start : NaN)
        : Number.isFinite(member.durationMs)
          ? member.durationMs
          : (Number.isFinite(start) ? (Number.isFinite(end) ? end : now) - start : NaN);
      const duration = Number.isFinite(measured) ? cardDuration(measured) : '';
      return h('div', { className: 'dwf-rc-panel', role: 'region', 'aria-label': wt('card.agent.detailFor', { name }) },
        h('div', { className: 'dwf-rc-panel-head' },
          h(CardAvatar, { member, run }),
          h('span', { className: 'dwf-rc-panel-title' }, name),
          h('span', { className: 'dwf-rc-panel-state' }, cardStateIcon(member.status), cardStatusLabel(member.status)),
          h('button', { type: 'button', className: 'dwf-rc-panel-close', 'aria-label': wt('card.close'), onClick: onClose }, CARD_GLYPH.close({ width: 12, height: 12 }))),
        cardFacts([
          [wt('card.agent.phase'), phase ? cardPhaseLabel(phase) : wt('card.phase.unassigned')],
          [wt('card.agent.status'), cardStatusLabel(member.status)],
          [wt('card.agent.started'), Number.isFinite(start) ? wfStamp(member.startedAt, lang) : ''],
          [wt('card.agent.duration'), duration && member.status === 'running' ? wt('card.agent.runningFor', { duration }) : duration],
          [wt('card.agent.result'), member.detail || ''],
        ]),
        member.childId || (canStop && member.status === 'running') || openError
          ? h('div', { className: 'dwf-rc-actions' },
            member.childId && canOpen
              ? h('button', { type: 'button', className: 'dwf-btn dwf-btn--sm dwf-btn--outline', onClick: onOpen }, CARD_GLYPH.open({ width: 12, height: 12 }), wt('card.agent.open'))
              : null,
            member.childId && !canOpen ? h('span', { className: 'dwf-rc-note' }, wt('card.agent.session', { id: member.childId })) : null,
            canStop && member.status === 'running' && member.childId
              ? h('button', {
                type: 'button', className: 'dwf-btn dwf-btn--sm dwf-btn--outline', 'aria-busy': stopping, disabled: stopping, onClick: onStop,
              }, CARD_GLYPH.stop({ width: 12, height: 12 }), stopping ? wt('card.agent.stopping') : wt('card.agent.stop'))
              : null,
            openError ? h('span', { className: 'dwf-rc-alert', role: 'alert' }, openError) : null)
          : null);
    }

    function ScriptPanel({ run, timeline, source, now, getLang, onClose }) {
      const name = run.name;
      const [showSource, setShowSource] = useState(false);
      const lang = getLang();
      const missing = timeline.status === 'error' && !timeline.data;
      const notFound = missing && timeline.error && timeline.error.code === 'not_found';
      const script = source.status === 'ready' && source.data && typeof source.data.script === 'string' ? source.data.script : '';
      const start = Date.parse(run.startedAt || '');
      const end = Date.parse(run.endedAt || '');
      return h('div', { className: 'dwf-rc-panel', role: 'region', 'aria-label': wt('card.script.log') },
        h('div', { className: 'dwf-rc-panel-head' },
          h('span', { className: 'dwf-rc-panel-icon' }, CARD_GLYPH.script({})),
          h('span', { className: 'dwf-rc-panel-title' }, wt('card.script.log')),
          h('button', { type: 'button', className: 'dwf-rc-panel-close', 'aria-label': wt('card.close'), onClick: onClose }, CARD_GLYPH.close({ width: 12, height: 12 }))),
        cardFacts([
          [wt('card.run.started'), Number.isFinite(start) ? wfStamp(run.startedAt, lang) : ''],
          [wt('card.run.duration'), Number.isFinite(start)
            ? (run.status === 'running' ? wt('card.agent.runningFor', { duration: cardDuration(now - start) }) : cardDuration((Number.isFinite(end) ? end : now) - start))
            : ''],
        ]),
        missing && !notFound
          ? h('p', { className: 'dwf-rc-error', role: 'alert' },
            wt('card.script.failed', { message: wfErrorText(timeline.error, wt) }),
            h('button', { type: 'button', className: 'dwf-btn dwf-btn--sm dwf-btn--ghost', onClick: timeline.retry }, wt('card.retry')))
          : null,
        notFound ? h('p', { className: 'dwf-rc-note' }, wt('card.script.noTimeline')) : null,
        !missing && !run.log.length
          ? h('p', { className: 'dwf-rc-note' }, timeline.status === 'loading' ? h('span', { className: 'dwf-spinner', 'aria-hidden': true }) : wt('card.script.logEmpty'))
          : null,
        run.log.length
          ? h('ol', { className: 'dwf-rc-log' }, run.log.map((line, index) => h('li', { key: index }, h('span', { className: 'dwf-rc-log-time' }, wfClockText(line.t, lang)), line.message)))
          : null,
        script
          ? h(React.Fragment, { key: 'source' },
            h('div', { className: 'dwf-rc-source-head' },
              h('span', { className: 'dwf-rc-panel-title' }, wt('card.script.for', { name })),
              h('span', null, wt('card.script.lines', { count: script.split('\n').length })),
              h('button', { type: 'button', className: 'dwf-btn dwf-btn--sm dwf-btn--ghost', 'aria-expanded': showSource, onClick: () => setShowSource((value) => !value) }, showSource ? wt('card.script.hide') : wt('card.script.show'))),
            showSource ? h('pre', { className: 'dwf-rc-source', 'aria-label': wt('card.script.source') }, script) : null)
          : null,
        source.status === 'error' && !(source.error && source.error.code === 'not_found')
          ? h('p', { className: 'dwf-rc-error', role: 'alert' },
            wt('card.script.sourceFailed', { message: wfErrorText(source.error, wt) }),
            h('button', { type: 'button', className: 'dwf-btn dwf-btn--sm dwf-btn--ghost', onClick: source.retry }, wt('card.retry')))
          : null);
    }

    function RunCardBody(props) {
      const { node, sessionId, memory, stopState, stopSubagent, openSession, getLang } = props;
      const data = node.data;
      const runId = cardRunId(node);
      const useSessions = typeof props.useSessions === 'function' ? props.useSessions : null;
      const sessionsSnap = useSessions ? useSessions((s) => s) : null;
      const projections = sessionsSnap ? cardProjections(sessionsSnap) : WF_CARD_EMPTY;
      const sessionCwd = sessionsSnap ? cardSessionCwd(sessionsSnap, sessionId) : '';
      const canStop = stopState ? Boolean(useSyncExternalStore(stopState.subscribe, stopState.getSnapshot)) : false;

      const timeline = useResource((signal) => wfApi.timeline(runId, signal), { enabled: Boolean(runId), key: runId });
      const live = timeline.data && typeof timeline.data === 'object' ? timeline.data : null;
      const run = useMemo(() => cardRun(data, live), [data, live]);
      const running = run.status === 'running';
      const visible = useDocumentVisible();
      const now = useTick(running ? 1000 : null);
      const lang = typeof getLang === 'function' ? getLang() : 'en';
      const bodyId = React.useId();

      // Register presence so WorkflowToolView collapses immediately once this card mounts.
      useEffect(() => cardPresenceStore.register(runId, run.name), [runId, run.name]);

      const notFound = timeline.status === 'error' && Boolean(timeline.error) && timeline.error.code === 'not_found';
      const missing = useRef(false);
      if (notFound) missing.current = true;
      else if (timeline.status === 'ready') missing.current = false;
      const retry = timeline.retry;
      const statusSeen = useRef(run.status);
      useEffect(() => {
        if (statusSeen.current === run.status) return;
        statusSeen.current = run.status;
        retry();
      }, [run.status, retry]);
      const sseActive = useWorkflowEvents({
        enabled: running && !missing.current,
        onTimeline: (ev) => {
          if (!ev.runId || String(ev.runId) === runId) retry();
        },
      });
      useInterval(!sseActive && running && visible && !missing.current ? WF_TIMELINE_POLL_MS : null, retry);

      const memoryKey = String(sessionId || '') + '\n' + runId;
      const [openState, setOpenState] = useState(() => memory.get(memoryKey) || { open: running, chosen: false });
      const toggleOpen = useCallback(() => {
        setOpenState((prev) => {
          const next = { open: !prev.open, chosen: true };
          memory.set(memoryKey, next);
          return next;
        });
      }, [memoryKey]);
      const [panel, setPanel] = useState(null);
      const pick = useCallback((value) => setPanel((prev) => (prev === value ? null : value)), []);

      const alive = useRef(true);
      useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
      const [stopping, setStopping] = useState(() => new Set());
      const [stopErrors, setStopErrors] = useState(() => new Map());
      const [openError, setOpenError] = useState('');
      const members = useMemo(() => run.phases.flatMap((phase) => phase.members), [run.phases]);
      useEffect(() => {
        const liveSeqs = new Set(members.filter((member) => member.status === 'running').map((member) => member.seq));
        setStopping((prev) => ([...prev].every((seq) => liveSeqs.has(seq)) ? prev : new Set([...prev].filter((seq) => liveSeqs.has(seq)))));
        setStopErrors((prev) => ([...prev.keys()].every((seq) => liveSeqs.has(seq)) ? prev : new Map([...prev].filter(([seq]) => liveSeqs.has(seq)))));
      }, [members]);
      const stop = useCallback(async (member) => {
        const seq = member.seq;
        setStopping((prev) => new Set(prev).add(seq));
        const attempt = async () => {
          try { return await stopSubagent(sessionId, member.childId); } catch (error) { return { ok: false, message: error && error.message ? error.message : '' }; }
        };
        let result = await attempt();
        if (!result || result.ok !== true) result = await attempt();
        if (!alive.current) return;
        setStopping((prev) => { const next = new Set(prev); next.delete(seq); return next; });
        if (!result || result.ok !== true) setStopErrors((prev) => new Map(prev).set(seq, (result && result.message) || wt('card.agent.stopUnknown')));
      }, [stopSubagent, sessionId]);
      const openChild = useCallback((member) => {
        if (typeof openSession !== 'function') return;
        const identity = projections[member.childId] && projections[member.childId].values && projections[member.childId].values.subagent;
        let result;
        try {
          result = openSession({ parentSessionId: sessionId, childSessionId: member.childId, mode: identity && typeof identity.mode === 'string' ? identity.mode : 'unknown' });
        } catch (error) { result = { ok: false, error }; }
        setOpenError(result && result.ok ? '' : wt('card.agent.openFailed', { message: result && result.error && result.error.message ? result.error.message : wt('card.agent.stopUnknown') }));
      }, [openSession, projections, sessionId]);
      const dismissStopError = useCallback((seq) => setStopErrors((prev) => {
        if (!prev.has(seq)) return prev;
        const next = new Map(prev); next.delete(seq); return next;
      }), []);
      const closePanel = useCallback(() => { setPanel(null); setOpenError(''); }, []);
      const canOpen = typeof openSession === 'function' && (typeof props.canOpenSession !== 'function' || props.canOpenSession() !== false);

      const cwd = props.cwd || sessionCwd;
      const settled = WF_CARD_FIGURE.has(run.status);
      const again = WF_CARD_AGAIN.has(run.status);
      const canLoad = Boolean(cwd && run.name);
      const needsSource = settled || panel === 'script';
      const source = useResource((signal) => wfApi.get(cwd, run.name, undefined, signal), { enabled: canLoad && needsSource, key: canLoad ? cwd + '\n' + run.name : null });
      const records = useResource((signal) => wfApi.runs(run.name, signal), { enabled: canLoad && again, key: canLoad ? 'runs\n' + run.name : null });
      const record = useMemo(() => {
        if (!again || records.status !== 'ready' || !records.data) return null;
        return cardRecord(records.data.items, runId);
      }, [again, records.status, records.data, runId]);
      const saved = source.status === 'ready' && source.data && typeof source.data === 'object' && cardText(source.data.name) ? source.data : null;
      const canAgain = Boolean(again && record && saved);

      const [dialog, setDialog] = useState(null);
      const [dialogTrigger, setDialogTrigger] = useState(null);
      const [runNote, setRunNote] = useState(null);
      const [runStopping, setRunStopping] = useState(false);
      const stopAsked = useRef(false);
      useEffect(() => {
        if (!runNote || runNote.tone === 'error') return undefined;
        const timer = setTimeout(() => setRunNote(null), WF_CARD_NOTICE_MS);
        return () => clearTimeout(timer);
      }, [runNote]);
      const noteStatus = useRef(run.status);
      useEffect(() => {
        if (noteStatus.current === run.status) return;
        noteStatus.current = run.status;
        setRunNote(null);
      }, [run.status]);
      const runStoppable = running && !missing.current;
      const stopRun = useCallback(async () => {
        setRunStopping(true);
        let result = null;
        let failure = null;
        try { result = await wfApi.stop(runId); } catch (error) { failure = error; }
        if (!alive.current) return;
        setRunStopping(false);
        if (failure || !result || result.ok !== true) {
          setRunNote({ tone: 'error', text: wt('card.run.stopFailed', { message: failure ? wfErrorText(failure, wt) : wt('card.agent.stopUnknown') }) });
          return;
        }
        stopAsked.current = true;
        const note = cardText(result.note).trim();
        if (Array.isArray(result.failed) && result.failed.length) setRunNote({ tone: 'warn', text: wt('card.run.stopPartial') });
        else if (note) setRunNote({ tone: 'ok', text: note });
        retry();
      }, [runId, retry]);

      const jumpTo = async (targetSessionId, text) => {
        setDialog(null);
        setDialogTrigger(null);
        setRunNote({ tone: 'ok', text });
        if (typeof targetSessionId !== 'string' || targetSessionId === '') return;
        await wfDelay(WF_CARD_JUMP_MS);
        if (!alive.current) return;
        const opened = openSessionTarget(targetSessionId);
        if (opened && opened.ok) return;
        const message = opened && opened.error && opened.error.message ? opened.error.message : targetSessionId;
        const unavailable = Boolean(opened) && opened.reason === 'unavailable';
        setRunNote({ tone: 'error', text: wt(unavailable ? 'card.jump.unavailable' : 'card.jump.failed', unavailable ? { id: targetSessionId } : { message }) });
      };
      const handleRerunSubmit = async (args, targetCwd) => {
        const result = await wfApi.run(targetCwd || cardText(record.cwd) || cwd, saved.name, args, saved.shadowed ? 'global' : undefined, { source: 'rerun', rerun: true });
        if (!alive.current) return;
        await jumpTo(result ? result.sessionId : undefined, wt(result && result.handoff ? 'card.revise.started' : 'card.rerun.started'));
      };
      const handleReviseSubmit = async (text) => {
        const result = await wfApi.revise({ name: saved.name, scope: wfScopeOf(saved), cwd: cwd || cardText(record && record.cwd), instructions: text });
        if (!alive.current) return;
        await jumpTo(result ? result.sessionId : undefined, wt('card.revise.started'));
      };
      const openDialog = (kind, trigger) => { setDialogTrigger(trigger); setDialog(kind); };
      const closeDialog = useCallback(() => { setDialog(null); setDialogTrigger(null); }, []);
      const returnFocusTo = useCallback(() => dialogTrigger, [dialogTrigger]);

      const all = members;
      const selected = typeof panel === 'number' ? all.find((member) => member.seq === panel) || null : null;
      const selectedPhase = selected ? run.phases.find((phase) => phase.members.some((member) => member.seq === selected.seq)) || null : null;
      const nameOf = (seq) => {
        const member = all.find((item) => item.seq === seq);
        return (member && member.label) || wt('card.agent.unnamed');
      };
      const open = Boolean(openState.open);
      const figure = useMemo(() => cardFigures(run, Boolean(live)), [run, live]);
      const aggregatedTokens = useMemo(() => (settled ? aggregateRunTokens(run, sessionsSnap) : null), [settled, run, sessionsSnap]);
      const tokenFigure = aggregatedTokens !== null ? formatCompactTokens(aggregatedTokens) : '';
      const aggregatedCost = useMemo(() => {
        if (!settled || typeof bridge.estimateCost !== 'function') return null;
        const parentSel = sessionsSnap && sessionsSnap.projectionsBySession && sessionsSnap.projectionsBySession[sessionId] && sessionsSnap.projectionsBySession[sessionId].values && sessionsSnap.projectionsBySession[sessionId].values.modelSelection;
        const fallbackModel = (parentSel && parentSel.lastUsed && parentSel.lastUsed.model) || (parentSel && parentSel.next && parentSel.next.model) || null;
        return aggregateRunCost(run, sessionsSnap, bridge.estimateCost, fallbackModel);
      }, [settled, run, sessionsSnap, sessionId]);
      const costFigure = aggregatedCost !== null && aggregatedCost > 0 && typeof bridge.formatMoney === 'function' ? '\u2248 ' + bridge.formatMoney(aggregatedCost) : '';

      const [unfolded, setUnfolded] = useState(() => new Set());
      const onUnfold = useCallback((key) => setUnfolded((prev) => { const next = new Set(prev); next.add(key); return next; }), []);
      const trackRef = useRef(null);
      const [fade, setFade] = useState('');
      const readFade = useCallback(() => {
        const track = trackRef.current;
        if (!track) return;
        const left = track.scrollLeft > 1;
        const right = track.scrollLeft + track.clientWidth < track.scrollWidth - 1;
        const next = left && right ? 'left right' : left ? 'left' : right ? 'right' : '';
        setFade((prev) => (prev === next ? prev : next));
      }, []);
      const runningAt = run.phases.findIndex((phase) => phase.status === 'running');
      const hasTrack = run.phases.length > 0;
      useEffect(() => {
        const track = trackRef.current;
        if (!track || typeof ResizeObserver !== 'function') return undefined;
        readFade();
        const observer = new ResizeObserver(readFade);
        observer.observe(track);
        return () => observer.disconnect();
      }, [readFade, hasTrack]);
      useEffect(readFade, [readFade, run.phases, open]);
      useEffect(() => {
        const track = trackRef.current;
        const column = track ? track.querySelectorAll('.dwf-rc-col')[runningAt] : null;
        if (track && column) cardReveal(track, column);
      }, [runningAt]);
      const onTrackKey = (event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        cardScrollBy(trackRef.current, event.key === 'ArrowLeft' ? -WF_CARD_STEP : WF_CARD_STEP);
      };
      const onKeyDown = (event) => {
        if (event.key !== 'Escape' || panel === null) return;
        setPanel(null);
        event.preventDefault();
      };
      const pressedAt = useRef(null);
      const onHeadClick = (event) => {
        const down = pressedAt.current;
        pressedAt.current = null;
        if (event.target.closest('button')) return;
        if (down && Math.abs(event.clientX - down[0]) + Math.abs(event.clientY - down[1]) > 6) return;
        toggleOpen();
      };

      const metricItems = [
        ['card.run.duration', figure.duration],
        ...(tokenFigure ? [['card.figure.tokens', tokenFigure]] : []),
        ...(costFigure ? [['card.figure.cost', costFigure]] : []),
        ['card.figure.agents', figure.agents],
        ['card.figure.phases', figure.phases],
      ];

      return h('section', { className: 'dwf-rc', 'data-run-status': run.status, 'data-open': open ? '' : undefined, 'data-dwf-run': runId || undefined, 'aria-label': wt('card.run.label', { name: run.name }), onKeyDown },
        h('div', { className: 'dwf-rc-head', onClick: onHeadClick, onPointerDown: (event) => { pressedAt.current = [event.clientX, event.clientY]; } },
          h('span', { className: 'dwf-rc-status-icon', 'aria-hidden': true }),
          h('span', { className: 'dwf-rc-status' },
            h('span', { key: cardStatusLabel(run.status), className: 'dwf-rc-swap' }, cardStatusLabel(run.status)),
            cardStopReason(run.stopReason) ? h('span', { className: 'dwf-rc-reason' }, ' \u00b7 ' + cardStopReason(run.stopReason)) : null),
          h('span', { className: 'dwf-rc-name', title: run.name }, run.name),
          h('span', { className: 'dwf-rc-counts' }, cardCounts(run)),
          runStoppable && !stopAsked.current
            ? h('button', {
              type: 'button', className: 'dwf-rc-runstop', 'aria-busy': runStopping, disabled: runStopping,
              onClick: stopRun,
            }, CARD_GLYPH.stop({ width: 10, height: 10 }), runStopping ? wt('card.run.stopping') : wt('card.run.stop'))
            : null,
          h('button', { type: 'button', className: 'dwf-rc-script', 'aria-pressed': panel === 'script', onClick: () => pick('script') },
            CARD_GLYPH.script({ width: 12, height: 12 }), wt('card.script.label')),
          h('button', {
            type: 'button', className: 'dwf-rc-toggle', 'aria-expanded': open, 'aria-controls': bodyId,
            'aria-label': open ? wt('card.collapse') : wt('card.expand'), onClick: toggleOpen,
          }, CARD_GLYPH.chevron({ className: 'dwf-rc-chevron' }))),
        settled
          ? h('div', { className: 'dwf-rc-figure' },
            metricItems.map(([key, val]) => h('span', { key, className: 'dwf-rc-fig' },
              h('span', { className: 'dwf-rc-fig-value' }, val),
              h('span', { className: 'dwf-rc-fig-label' }, wt(key)))),
            h('span', { className: 'dwf-rc-acts' },
              runId ? h('button', {
                type: 'button', className: 'dwf-btn dwf-btn--sm dwf-btn--ghost',
                onClick: () => drawerStore.open({ ...run, id: runId, runId, sessionId, cwd }),
              }, Glyph.timeline(), wt('card.figure.timeline')) : null,
              canAgain ? h('button', { type: 'button', className: 'dwf-btn dwf-btn--sm dwf-btn--outline', onClick: (event) => openDialog('run', event.currentTarget) }, CARD_GLYPH.play({ width: 12, height: 12 }), wt('card.rerun')) : null,
              canAgain ? h('button', { type: 'button', className: 'dwf-btn dwf-btn--sm dwf-btn--outline', onClick: (event) => openDialog('revise', event.currentTarget) }, CARD_GLYPH.pencil({ width: 12, height: 12 }), wt('card.revise')) : null,
              h(WorkflowRunSaveControls, {
                runId,
                sessionId,
                name: run.name,
                description: run.description || (saved && saved.description) || '',
                cwd,
                script: data && data.script,
                linkedSaved: saved,
                onJumpHub: (target) => { if (typeof bridge.openWorkflowsHub === 'function') bridge.openWorkflowsHub(target); },
              })))
          : null,
        runNote
          ? (runNote.tone === 'ok'
            ? h('p', { key: 'note', className: 'dwf-rc-note', role: 'status' }, runNote.text)
            : h('p', { key: 'note', className: 'dwf-rc-alert', role: runNote.tone === 'error' ? 'alert' : 'status', 'data-tone': runNote.tone === 'warn' ? 'warn' : undefined },
              h('span', { className: 'dwf-rc-alert-text' }, runNote.text),
              h('button', { type: 'button', className: 'dwf-rc-panel-close', 'aria-label': wt('card.close'), onClick: () => setRunNote(null) }, CARD_GLYPH.close({ width: 12, height: 12 }))))
          : null,
        h('div', { className: 'dwf-rc-body' + (open ? ' dwf-rc-unfold' : ''), id: bodyId },
          run.phases.length
            ? h(PhaseTrack, {
              run, open, panel, stopping, canStop, unfolded, onUnfold,
              trackRef, fade, onScroll: readFade, onKeyDown: onTrackKey, onPick: (member) => pick(member.seq), onStop: stop,
            })
            : h('p', { className: 'dwf-rc-empty' }, wt('card.track.empty')),
          [...stopErrors].map(([seq, message]) => h('p', { key: seq, className: 'dwf-rc-alert', role: 'alert' },
            h('span', { className: 'dwf-rc-alert-text' }, wt('card.agent.stopFailed', { name: nameOf(seq), message })),
            h('button', { type: 'button', className: 'dwf-rc-panel-close', 'aria-label': wt('card.close'), onClick: () => dismissStopError(seq) }, CARD_GLYPH.close({ width: 12, height: 12 })))),
          panel === 'script' ? h(ScriptPanel, { run, timeline, source, now, getLang, onClose: closePanel }) : null,
          selected ? h(AgentPanel, {
            key: selected.seq, member: selected, run, phase: selectedPhase, now, lang,
            canOpen, canStop, stopping: stopping.has(selected.seq), openError,
            onOpen: () => openChild(selected), onStop: () => stop(selected), onClose: closePanel,
          }) : null),
        dialog === 'run' && canAgain
          ? h(RunDialog, { workflow: saved, preset: record.args && typeof record.args === 'object' ? record.args : null, projects: WF_EMPTY, defaultCwd: cwd, onSubmit: handleRerunSubmit, onClose: closeDialog, returnFocusTo })
          : null,
        dialog === 'revise' && canAgain
          ? h(ReviseDialog, { workflow: saved, onSubmit: handleReviseSubmit, onClose: closeDialog, returnFocusTo })
          : null);
    }

    function WorkflowRunCard(props) {
      const node = props.node;
      const data = node && typeof node === 'object' && node.data && typeof node.data === 'object' ? node.data : null;
      if (!data) return null;
      return h(RunCardBody, { ...props, key: cardRunId(node) || node.key || 'run' });
    }

    class RunCardBoundary extends React.Component {
      constructor(props) { super(props); this.state = { failed: false }; }
      static getDerivedStateFromError() { return { failed: true }; }
      componentDidCatch(error) { if (typeof this.props.abdicate === 'function') this.props.abdicate(error); }
      render() { return this.state.failed ? null : this.props.children; }
    }

    // ---- Feature D: tool.call.toolview for `key: 'workflow'` ----------------------
    function extractBlockDraftInput(block) {
      if (!block || typeof block !== 'object') return { argsRaw: '', args: null };
      if (block.args && typeof block.args.text === 'function') {
        let name = '';
        let description = '';
        let script = '';
        try { name = (block.args.text('meta.name') ?? block.args.text('name') ?? '').trim(); } catch (e) { name = ''; }
        try { description = (block.args.text('meta.description') ?? block.args.text('description') ?? '').trim(); } catch (e) { description = ''; }
        try { script = block.args.text('script') ?? ''; } catch (e) { script = ''; }
        if (name || description || script) {
          return { argsRaw: '', args: { meta: { name, description }, script } };
        }
      }
      const raw = typeof block.argsRaw === 'string' ? block.argsRaw
        : (typeof block.arguments === 'string' ? block.arguments : '');
      const parsed = block.args && typeof block.args === 'object' && typeof block.args.text !== 'function'
        ? block.args
        : (block.input && typeof block.input === 'object' ? block.input : null);
      return { argsRaw: raw, args: parsed };
    }

    function WorkflowToolView({ block, phase, sessionId }) {
      const [showScript, setShowScript] = useState(false);
      const present = useSyncExternalStore(
        cardPresenceStore.subscribe,
        () => {
          const runId = block && block.meta && block.meta.runId ? String(block.meta.runId) : '';
          const { argsRaw, args } = extractBlockDraftInput(block);
          const draft = scanWorkflowDraft(argsRaw, args);
          return cardPresenceStore.has(runId, draft.name);
        },
      );
      const { argsRaw, args } = extractBlockDraftInput(block);
      const draft = useMemo(() => scanWorkflowDraft(argsRaw, args), [argsRaw, args]);
      const runId = block && block.meta && block.meta.runId ? String(block.meta.runId) : '';
      const displayName = draft.name || wt('wf.tool.workflow');
      const settled = phase === 'result' || Boolean(present);

      if (settled) {
        return h('div', { className: 'dwf-tv-summary' },
          flowGlyph({ width: 14, height: 14 }),
          h('span', { className: 'dwf-tv-title' }, wt('wf.tool.workflow') + ' \u00b7 ' + displayName),
          draft.phases.length > 0 ? h('span', { className: 'dwf-tv-badge' }, wt('wf.tool.phaseCount', { count: draft.phases.length })) : null,
          h('span', { className: 'dwf-tv-actions' },
            runId ? h(Button, {
              size: 'sm',
              variant: 'ghost',
              onClick: () => drawerStore.open({ id: runId, runId, name: displayName, sessionId, status: phase === 'result' ? 'completed' : 'running', script: draft.script }),
            }, wt('wf.tool.viewTimeline')) : null,
            draft.script ? h(Button, {
              size: 'sm',
              variant: 'ghost',
              'aria-expanded': showScript,
              onClick: () => setShowScript((v) => !v),
            }, wt(showScript ? 'wf.tool.hideScript' : 'wf.tool.showScript')) : null),
          showScript && draft.script ? h('pre', { className: 'dwf-tv-script', style: { flexBasis: '100%' } }, draft.script) : null);
      }

      return h('div', { className: 'dwf-tv-card' },
        h('div', { className: 'dwf-tv-head' },
          h('span', { className: 'dwf-tv-lamp', 'aria-hidden': true }),
          h('span', { className: 'dwf-tv-title' }, wt('wf.tool.drafting') + ' \u00b7 ' + displayName),
          draft.phases.length > 0 ? h('span', { className: 'dwf-tv-badge' }, wt('wf.tool.phasesDetected', { count: draft.phases.length })) : null,
          draft.script ? h(Button, {
            size: 'sm',
            variant: 'ghost',
            'aria-expanded': showScript,
            onClick: () => setShowScript((v) => !v),
          }, wt(showScript ? 'wf.tool.hideScript' : 'wf.tool.showScript')) : null),
        draft.description ? h('p', { className: 'dwf-tv-desc' }, draft.description) : null,
        draft.phases.length > 0 ? h('div', { className: 'dwf-tv-phases' },
          draft.phases.map((p, idx) => h('span', { key: idx + ':' + p.title, className: 'dwf-tv-phase' },
            h('span', { className: 'dwf-tv-phaseDot', 'aria-hidden': true }),
            p.title,
            p.agents.length > 0 ? h('span', { className: 'dwf-optional' }, '(' + p.agents.length + ')') : null))) : null,
        showScript && draft.script ? h('pre', { className: 'dwf-tv-script' }, draft.script) : null);
    }

    // ---- Hub Controller & ZCode Grouped Card UI (Feature E) ------------------------
    const WF_FILTERS = [['all', 'filter.all'], ['project', 'filter.project'], ['global', 'filter.global'], ['pinned', 'filter.pinned'], ['invalid', 'filter.invalid']];

    function matchLatestRun(runsList, item) {
      if (!Array.isArray(runsList) || !item) return null;
      const scope = wfScopeOf(item);
      for (const r of runsList) {
        if (!r || r.name !== item.name) continue;
        if (r.workflowScope) {
          if (r.workflowScope === scope) return r;
        } else if (!item.shadowed) {
          return r;
        }
      }
      return null;
    }

    function LastRunBadge({ run, locale, now }) {
      if (!run) return h('span', { className: 'dwf-lastRun' }, wt('hub.notRunYet'));
      const status = WF_STATUS_KEY[run.status] ? run.status : 'unknown';
      const rel = run.startedAt ? wfRelative(run.startedAt, locale, wt, now) : wt('time.unknown');
      return h('span', { className: wfCls('dwf-lastRun', 'dwf-lastRun--' + status) },
        h('span', { className: 'dwf-dot', 'aria-hidden': true }),
        wt('hub.lastRun', { status: wt(WF_STATUS_KEY[status] || 'status.unknown'), time: rel }));
    }

    function CardMenu({ item, onViewDetails, onRevise, onCopyPath, onPromote, onPromoteAi, onMoveToProject, onExport, onSchedule, onDelete }) {
      const [open, setOpen] = useState(false);
      const [pos, setPos] = useState({ top: 0, left: 0 });
      const btnRef = useRef(null);
      const menuRef = useRef(null);
      const scope = wfScopeOf(item);

      useEffect(() => {
        if (!open) return undefined;
        setPos(computeAnchoredPos(btnRef.current, 210, 260, true));
        const onKey = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
            if (btnRef.current) btnRef.current.focus();
          }
        };
        const onDown = (event) => {
          if (menuRef.current && menuRef.current.contains(event.target)) return;
          if (btnRef.current && btnRef.current.contains(event.target)) return;
          setOpen(false);
        };
        document.addEventListener('keydown', onKey, true);
        document.addEventListener('pointerdown', onDown, true);
        return () => {
          document.removeEventListener('keydown', onKey, true);
          document.removeEventListener('pointerdown', onDown, true);
        };
      }, [open]);

      const runAndClose = (fn, arg) => {
        setOpen(false);
        if (typeof fn === 'function') fn(arg);
      };

      return h('div', { className: 'dwf-menuWrap' },
        h('button', {
          ref: btnRef,
          type: 'button',
          className: 'dwf-menuBtn',
          'aria-haspopup': 'menu',
          'aria-expanded': open,
          'aria-label': wt('hub.actions'),
          title: wt('hub.actions'),
          onClick: (event) => { event.stopPropagation(); setOpen((v) => !v); },
        }, Glyph.more()),
        open && typeof document !== 'undefined' && document.body
          ? ReactDOM.createPortal(
            h('div', {
              ref: menuRef,
              className: 'dwf-menu',
              role: 'menu',
              'data-window-drag-exclude': '',
              style: { top: pos.top + 'px', left: pos.left + 'px' },
            },
              h('button', { type: 'button', role: 'menuitem', className: 'dwf-menuItem', onClick: () => runAndClose(onViewDetails, btnRef.current) }, Glyph.open(), wt('hub.viewDetails')),
              h('button', { type: 'button', role: 'menuitem', className: 'dwf-menuItem', onClick: () => runAndClose(onRevise, btnRef.current) }, Glyph.pencil(), wt('action.revise')),
              h('button', { type: 'button', role: 'menuitem', className: 'dwf-menuItem', onClick: () => runAndClose(onCopyPath) }, Glyph.copy(), wt('detail.copyPath')),
              h('button', { type: 'button', role: 'menuitem', className: 'dwf-menuItem', onClick: () => runAndClose(onExport) }, Glyph.download(), wt('hub.export')),
              item.valid !== false && onSchedule ? h('button', { type: 'button', role: 'menuitem', className: 'dwf-menuItem', onClick: () => runAndClose(onSchedule) }, Glyph.clock(), wt('hub.schedule')) : null,
              h('div', { className: 'dwf-menuSep', role: 'separator' }),
              scope === 'project'
                ? h(React.Fragment, null,
                  item.valid !== false ? h('button', { type: 'button', role: 'menuitem', className: 'dwf-menuItem', onClick: () => runAndClose(onPromote) }, Glyph.up(), wt('action.promote')) : null,
                  item.valid !== false ? h('button', { type: 'button', role: 'menuitem', className: 'dwf-menuItem', onClick: () => runAndClose(onPromoteAi) }, Glyph.up(), wt('hub.promoteAi')) : null)
                : (item.valid !== false ? h('button', { type: 'button', role: 'menuitem', className: 'dwf-menuItem', onClick: () => runAndClose(onMoveToProject, btnRef.current) }, Glyph.folder(), wt('hub.moveToProject')) : null),
              h('button', { type: 'button', role: 'menuitem', className: 'dwf-menuItem dwf-menuItem--danger', onClick: () => runAndClose(onDelete, btnRef.current) }, Glyph.close(), wt('action.delete'))),
            document.body,
          )
          : null);
    }

    function useWorkflowsController(props, { active = true, live = true } = {}) {
      const useMaybe = (hook, selector) => (typeof hook === 'function' ? hook(selector) : undefined);
      const workspaces = useMaybe(props.useWorkspaces, (snapshot) => (snapshot && Array.isArray(snapshot.items) ? snapshot.items : WF_EMPTY)) || WF_EMPTY;
      const sessionList = useMaybe(props.useSessions, (snapshot) => snapshot);
      const locale = wt('time.locale');

      const [pickedPath, setPickedPath] = useState(null);
      const [filter, setFilter] = useState('all');
      const [query, setQuery] = useState('');
      const [selected, setSelected] = useState(null);
      const [runView, setRunView] = useState(null);
      const [dialog, setDialog] = useState(null); // { type, workflow?, preset?, trigger?, error?, importFile? }
      const [notice, setNotice] = useState(null);
      const [promoteBusy, setPromoteBusy] = useState(false);
      const [deleteBusy, setDeleteBusy] = useState(false);
      const [moveBusy, setMoveBusy] = useState(false);
      const [importBusy, setImportBusy] = useState(false);
      const [actionError, setActionError] = useState(null);
      const [metaEditing, setMetaEditing] = useState(false);
      const [metaBusy, setMetaBusy] = useState(false);
      const [metaFailure, setMetaFailure] = useState(null);
      const [metaWarnings, setMetaWarnings] = useState(WF_EMPTY);
      const [metaEpoch, setMetaEpoch] = useState(0);
      const rowRef = useRef(null);
      const headingRef = useRef(null);
      const fileInputRef = useRef(null);
      const mounted = useRef(true);
      useEffect(() => () => { mounted.current = false; }, []);

      const currentSessionId = useMemo(() => wfMainSessionId(sessionList), [sessionList]);
      const projects = useMemo(() => workspaces.map(wfToProject), [workspaces]);
      const currentProject = useMemo(() => {
        const owner = workspaces.find((ws) => currentSessionId && Array.isArray(ws.sessionIds) && ws.sessionIds.includes(currentSessionId));
        return owner ? wfToProject(owner) : null;
      }, [workspaces, currentSessionId]);
      const project = projects.find((entry) => entry.path === pickedPath) || currentProject || projects[0] || null;
      const cwd = project ? project.path : null;

      const list = useResource((signal) => wfApi.list(cwd, signal), { enabled: active && cwd !== null, key: cwd });
      const allRuns = useResource((signal) => wfApi.runs('', signal, WF_HUB_RUNS_LIMIT), { enabled: live, key: live ? 'hub-runs' : null });
      const detail = useResource(
        (signal) => wfApi.get(cwd, selected.name, selected.scope, signal),
        { enabled: live && cwd !== null && selected !== null, key: selected ? cwd + '\n' + selected.scope + '/' + selected.name : null },
      );
      const runs = useResource(
        (signal) => wfApi.runs(selected.name, signal),
        { enabled: live && selected !== null, key: selected ? selected.name : null },
      );
      const runRecord = runView === null || !runs.data || !Array.isArray(runs.data.items)
        ? undefined
        : runs.data.items.find((run) => run && run.id === runView);
      const engineRunId = runRecord && runRecord.runId ? runRecord.runId : runView;
      const timeline = useResource((signal) => wfApi.timeline(engineRunId, signal), { enabled: live && runView !== null, key: runView });
      const visible = useDocumentVisible();
      const now = useTick(30000);

      const items = list.data && Array.isArray(list.data.items) ? list.data.items : WF_EMPTY;
      const allRunItems = allRuns.data && Array.isArray(allRuns.data.items) ? allRuns.data.items : WF_EMPTY;
      const pinList = useSyncExternalStore(wfPins.subscribe, wfPins.getSnapshot);
      const pinKeyOf = useCallback((item) => wfScopeOf(item) + ':' + item.name, []);
      const isPinned = useCallback((item) => pinList.includes(pinKeyOf(item)), [pinList, pinKeyOf]);
      const togglePin = useCallback((item) => wfPins.toggle(pinKeyOf(item)), [pinKeyOf]);
      const rows = useMemo(() => {
        const needle = query.trim().toLowerCase();
        const filtered = items.filter((item) => {
          const scope = wfScopeOf(item);
          const matchFilter = filter === 'all'
            || (filter === 'pinned' ? pinList.includes(scope + ':' + item.name)
              : filter === 'invalid' ? item.valid === false
                : scope === filter);
          return matchFilter && (needle === ''
            || String(item.name || '').toLowerCase().includes(needle)
            || String(item.description || '').toLowerCase().includes(needle)
            || String(item.whenToUse || '').toLowerCase().includes(needle));
        });
        return filtered.slice().sort((a, b) => {
          const pa = pinList.includes(wfScopeOf(a) + ':' + a.name) ? 0 : 1;
          const pb = pinList.includes(wfScopeOf(b) + ':' + b.name) ? 0 : 1;
          return pa - pb;
        });
      }, [items, filter, query, pinList]);

      useEffect(() => {
        if (selected && list.status === 'ready' && !items.some((item) => wfSameItem(item, selected))) setSelected(null);
      }, [items, list.status, selected]);

      const runsHasLive = Boolean(runs.data) && runs.data.items.some((r) => r && r.status === 'running');
      const allRunsHasLive = allRunItems.some((r) => r && r.status === 'running');
      const timelineRunning = live && runView !== null && Boolean(timeline.data) && timeline.data.status === 'running';

      const sseActive = useWorkflowEvents({
        enabled: live || active,
        onRuns: () => {
          if (live) allRuns.retry();
          if (live && selected) runs.retry();
        },
        onTimeline: (ev) => {
          if (live && runView !== null && (!ev.runId || String(ev.runId) === String(engineRunId))) timeline.retry();
        },
      });
      useInterval(!sseActive && live && (runsHasLive || allRunsHasLive) && visible ? WF_POLL_MS : null, () => {
        allRuns.retry();
        if (selected) runs.retry();
      });
      useInterval(!sseActive && timelineRunning && visible ? WF_TIMELINE_POLL_MS : null, timeline.retry);
      useEffect(() => {
        if (visible && live && (runsHasLive || allRunsHasLive)) {
          allRuns.retry();
          if (selected) runs.retry();
        }
      }, [visible]); // eslint-disable-line react-hooks/exhaustive-deps

      const notify = useCallback((tone, text) => setNotice({ tone, text, id: Date.now() + Math.random() }), []);
      useEffect(() => {
        if (!notice || notice.tone !== 'success') return undefined;
        const id = setTimeout(() => setNotice(null), WF_NOTICE_MS);
        return () => clearTimeout(id);
      }, [notice]);

      const select = useCallback((item, trigger) => {
        rowRef.current = trigger || null;
        setActionError(null);
        setRunView(null);
        setMetaEditing(false);
        setMetaFailure(null);
        setMetaWarnings(WF_EMPTY);
        setSelected({ name: item.name, scope: wfScopeOf(item) });
      }, []);

      const runRowRef = useRef(null);
      const openRun = (run, trigger) => { runRowRef.current = trigger || null; setRunView(run.id); };
      const closeRun = () => {
        setRunView(null);
        const row = runRowRef.current;
        runRowRef.current = null;
        if (row && row.isConnected) row.focus();
      };
      const closeDetail = () => {
        const row = rowRef.current;
        setSelected(null);
        setRunView(null);
        setActionError(null);
        setMetaEditing(false);
        setMetaFailure(null);
        setMetaWarnings(WF_EMPTY);
        rowRef.current = null;
        runRowRef.current = null;
        if (row && row.isConnected) row.focus();
        else if (headingRef.current) headingRef.current.focus();
      };
      const onPageKeyDown = (event) => {
        if (event.key !== 'Escape' || event.defaultPrevented || dialog || !selected) return;
        event.preventDefault();
        event.stopPropagation();
        if (metaEditing) { setMetaEditing(false); setMetaFailure(null); setMetaWarnings(WF_EMPTY); return; }
        if (runView !== null) closeRun();
        else closeDetail();
      };

      const jumpTo = async (sessionId) => {
        if (typeof sessionId !== 'string' || sessionId === '') throw new WfApiError('', 'shape');
        await wfDelay(WF_JUMP_DELAY_MS);
        if (!mounted.current) return;
        const opened = openSessionTarget({ sessionId });
        if (opened && opened.ok) return;
        const message = opened && opened.error && opened.error.message ? opened.error.message : sessionId;
        const unavailable = Boolean(opened) && opened.reason === 'unavailable';
        setNotice({ tone: 'error', id: Date.now() + Math.random(), text: wt(unavailable ? 'run.startedId' : 'runs.openFailed', unavailable ? { id: sessionId } : { message }) });
      };

      const startWorkflowRun = async (workflow, args, chosenCwd, extraOpts) => {
        const targetCwd = chosenCwd || cwd;
        const result = await wfApi.run(targetCwd, workflow.name, args, workflow.shadowed ? 'global' : (wfScopeOf(workflow) === 'global' ? 'global' : undefined), extraOpts || { source: 'hub' });
        if (!mounted.current) return;
        setDialog(null);
        notify('success', wt(result && result.handoff ? 'run.handoff' : 'notice.started'));
        allRuns.retry();
        if (selected) runs.retry();
        await jumpTo(result ? result.sessionId : undefined);
      };

      const triggerRunForItem = async (item, trigger) => {
        if (!item || item.valid === false || !cwd) return;
        const argNames = item.args && typeof item.args === 'object' ? Object.keys(item.args) : WF_EMPTY;
        if (wfScopeOf(item) === 'project' && argNames.length === 0) {
          try {
            await startWorkflowRun(item, {}, cwd, { source: 'hub' });
          } catch (error) {
            if (mounted.current) notify('error', wfErrorText(error, wt));
          }
          return;
        }
        setDialog({ type: 'run', workflow: item, trigger: trigger || null });
      };

      const handleRunSubmit = async (args, chosenCwd) => {
        const wf = (dialog && dialog.workflow) || selectedItem || selected;
        if (!wf) return;
        await startWorkflowRun(wf, args, chosenCwd, { source: dialog && dialog.preset ? 'rerun' : 'hub', ...(dialog && dialog.preset ? { rerun: true } : {}) });
      };

      const handleCreateSubmit = async (brief) => {
        const result = await wfApi.create(cwd, brief);
        if (!mounted.current) return;
        setDialog(null);
        notify('success', wt('notice.createStarted'));
        await jumpTo(result ? result.sessionId : undefined);
      };

      const rerun = (run, trigger) => {
        const wf = selectedItem || selected;
        setDialog({ type: 'run', workflow: wf, preset: run && run.args && typeof run.args === 'object' ? run.args : null, trigger: trigger || null });
      };
      const rerunLatest = (trigger) => {
        const latest = runs.data && Array.isArray(runs.data.items) ? runs.data.items[0] : null;
        rerun(latest || {}, trigger);
      };
      const revise = (itemOrTrigger, maybeTrigger) => {
        const wf = itemOrTrigger && itemOrTrigger.name ? itemOrTrigger : (selectedItem || selected);
        const trigger = itemOrTrigger && itemOrTrigger.name ? maybeTrigger : itemOrTrigger;
        setDialog({ type: 'revise', workflow: wf, trigger: trigger || null });
      };
      const handleReviseSubmit = async (text) => {
        const workflow = (dialog && dialog.workflow) || selectedItem || selected;
        const result = await wfApi.revise({ name: workflow.name, scope: wfScopeOf(workflow), cwd, instructions: text });
        if (!mounted.current) return;
        setDialog(null);
        notify('success', wt('notice.createStarted'));
        await jumpTo(result ? result.sessionId : undefined);
      };

      const toggleMetaEdit = () => { if (!metaBusy) { setMetaEditing((v) => !v); setMetaFailure(null); } };
      const discardMeta = () => { if (!metaBusy) { setMetaFailure(null); setMetaWarnings(WF_EMPTY); setMetaEpoch((v) => v + 1); } };
      const handleMetaSubmit = async (meta) => {
        if (metaBusy) return;
        setMetaBusy(true);
        setMetaFailure(null);
        let result = null;
        try {
          result = await wfApi.updateMeta(cwd, selected.name, selected.scope, meta);
        } catch (error) {
          if (mounted.current) setMetaFailure(error);
          return;
        } finally {
          if (mounted.current) setMetaBusy(false);
        }
        if (!mounted.current) return;
        setMetaEditing(false);
        setMetaWarnings(result && Array.isArray(result.warnings) ? result.warnings.filter((text) => typeof text === 'string' && text) : WF_EMPTY);
        notify('success', wt('action.saveMeta.done'));
        detail.retry();
        list.retry();
      };

      const copyPath = async (item) => {
        const target = item && item.path ? item : selectedItem;
        const path = target ? target.path : '';
        const ok = path ? await wfCopyText(path) : false;
        if (!mounted.current) return;
        notify(ok ? 'success' : 'error', wt(ok ? 'detail.pathCopied' : 'detail.copyPathFailed'));
      };

      const exportWorkflow = async (item) => {
        const target = item && item.name ? item : selectedItem;
        if (!target || !cwd) return;
        try {
          const data = typeof target.script === 'string' && target.script
            ? target
            : await wfApi.get(cwd, target.name, wfScopeOf(target));
          if (!mounted.current) return;
          wfDownloadScript(target.name, data.script || '');
        } catch (error) {
          if (mounted.current) notify('error', wfErrorText(error, wt));
        }
      };

      const handleDelete = async () => {
        const target = (dialog && dialog.workflow) || selectedItem || selected;
        if (deleteBusy || !target) return;
        setDeleteBusy(true);
        try {
          await wfApi.remove(cwd, target.name, target.shadowed || wfScopeOf(target) === 'global' ? 'global' : undefined);
        } catch (error) {
          if (mounted.current) setDialog((prev) => ({ ...prev, type: 'delete', error }));
          return;
        } finally {
          if (mounted.current) setDeleteBusy(false);
        }
        if (!mounted.current) return;
        setDialog(null);
        if (selected && wfSameItem(selected, target)) {
          setSelected(null);
          rowRef.current = null;
        }
        list.retry();
        notify('success', wt('action.delete.done', { name: target.name }));
        if (headingRef.current) headingRef.current.focus();
      };

      const handlePromote = async (item, mode) => {
        const target = item && item.name ? item : (selectedItem || selected);
        if (promoteBusy || !target) return;
        setPromoteBusy(true);
        setActionError(null);
        try {
          const result = await wfApi.promote(cwd, target.name, mode || 'copy');
          if (!mounted.current) return;
          if (mode === 'ai' && result && result.sessionId) {
            notify('success', wt('action.promoteAi.done'));
            await jumpTo(result.sessionId);
          } else {
            notify('success', wt('action.promote.done', { path: result && result.path ? result.path : '' }));
            list.retry();
          }
        } catch (error) {
          if (mounted.current) {
            if (selected) setActionError(error);
            else notify('error', wfErrorText(error, wt));
          }
        } finally {
          if (mounted.current) setPromoteBusy(false);
        }
      };

      const handleMoveToProject = async () => {
        const target = (dialog && dialog.workflow) || selectedItem || selected;
        if (moveBusy || !target || !cwd) return;
        setMoveBusy(true);
        try {
          const res = await wfApi.moveToProject(cwd, target.name);
          if (!mounted.current) return;
          setDialog(null);
          const nextWf = res && res.workflow ? res.workflow : { name: target.name, scope: 'project' };
          if (selected && wfSameItem(selected, target)) setSelected({ name: nextWf.name, scope: 'project' });
          list.retry();
          notify('success', wt('hub.movedDone', { name: target.name }));
        } catch (error) {
          if (mounted.current) setDialog((prev) => ({ ...prev, type: 'move', error }));
        } finally {
          if (mounted.current) setMoveBusy(false);
        }
      };

      const runImportPayload = async (payload) => {
        setImportBusy(true);
        try {
          const res = await wfApi.importFile(payload);
          if (!mounted.current) return;
          setDialog(null);
          if (res.mode === 'handoff' && res.sessionId) {
            notify('success', wt('hub.importHandoff'));
            await jumpTo(res.sessionId);
          } else {
            const wf = res.workflow || { name: payload.name || payload.filename, scope: payload.scope || 'project' };
            list.retry();
            notify('success', wt('hub.importSuccess', { name: wf.name }));
            if (wf && wf.name) setSelected({ name: wf.name, scope: wfScopeOf(wf) });
          }
        } catch (error) {
          if (!mounted.current) return;
          if (error instanceof WfApiError && error.code === 'exists' && !payload.force) {
            setDialog({ type: 'importOverwrite', name: payload.name || payload.filename || 'workflow', payload });
          } else {
            notify('error', wt('hub.importError', { message: wfErrorText(error, wt) }));
          }
        } finally {
          if (mounted.current) setImportBusy(false);
        }
      };

      const onImportFileChange = async (event) => {
        const input = event.target;
        const file = input && input.files && input.files[0];
        if (input) input.value = '';
        if (!file || !cwd) return;
        try {
          const content = await file.text();
          if (!mounted.current) return;
          const targetScope = filter === 'global' ? 'global' : 'project';
          await runImportPayload({ filename: file.name, content, scope: targetScope, cwd });
        } catch (error) {
          if (mounted.current) notify('error', wt('hub.importError', { message: wfErrorText(error, wt) }));
        }
      };

      const handleOpenRun = (run) => {
        const opened = openSessionTarget(run);
        if (opened && opened.ok) return;
        const message = opened && opened.error && opened.error.message ? opened.error.message : (run.childSessionId || run.sessionId || '');
        const unavailable = Boolean(opened) && opened.reason === 'unavailable';
        notify('error', wt(unavailable ? 'run.startedId' : 'runs.openFailed', unavailable ? { id: message } : { message }));
      };

      const refreshAll = () => {
        list.retry();
        allRuns.retry();
        if (selected) {
          detail.retry();
          runs.retry();
        }
      };

      const scheduleWorkflow = async (item) => {
        if (!item) return;
        const cmd = '/workflow ' + item.name;
        await wfCopyText(cmd);
        notify('success', wt('hub.schedule.copied', { cmd }));
      };

      const installTemplate = async (tpl) => {
        if (!tpl || !cwd) return;
        const targetScope = filter === 'global' ? 'global' : 'project';
        await runImportPayload({ filename: tpl.name + '.dwf.js', name: tpl.name, content: tpl.content, scope: targetScope, cwd });
        if (mounted.current) notify('success', wt('hub.templates.installed', { name: tpl.name }));
      };

      const handleSaveScript = async (content) => {
        if (!selected || !cwd) return;
        await wfApi.updateScript(cwd, selected.name, selected.scope, content);
        if (!mounted.current) return;
        notify('success', wt('detail.script.saved'));
        detail.retry();
        list.retry();
      };

      const newWorkflow = (event) => setDialog({ type: 'create', trigger: event ? event.currentTarget : null });
      const selectedItem = selected && detail.data ? detail.data : null;

      return {
        locale, now, project, projects, cwd, headingRef, fileInputRef,
        filter, setFilter, query, setQuery, selected, runView, dialog, setDialog, notice, setNotice, pickProject: setPickedPath,
        promoteBusy, deleteBusy, moveBusy, importBusy, actionError, list, allRuns, allRunItems, detail, runs, timeline, runRecord, rows, items,
        select, openRun, closeRun, closeDetail, onPageKeyDown, newWorkflow, refreshAll, onImportFileChange, runImportPayload,
        triggerRunForItem, handleRunSubmit, handleCreateSubmit, handleDelete, handlePromote, handleMoveToProject, handleOpenRun,
        metaEditing, metaBusy, metaFailure, metaWarnings, metaEpoch, toggleMetaEdit, discardMeta, handleMetaSubmit, copyPath, exportWorkflow,
        isPinned, togglePin, scheduleWorkflow, installTemplate, handleSaveScript,
        rerun, rerunLatest, revise, handleReviseSubmit,
        canOpen: canOpenAnySession(), selectedItem,
      };
    }

    function ProjectPicker({ c }) {
      const { projects, project } = c;
      if (projects.length === 0 || !project) return null;
      return h('span', { className: 'dwf-project' },
        h('span', { className: 'dwf-projectIcon' }, Glyph.folder()),
        h('select', {
          className: 'dwf-projectSelect', 'aria-label': wt('project.label'), title: wt('project.label'),
          value: project.path, onChange: (event) => c.pickProject(event.target.value),
        }, projects.map((entry) => h('option', { key: entry.id, value: entry.path }, entry.title || entry.path))),
        h('span', { className: 'dwf-projectChevron' }, Glyph.chevron()));
    }

    function HeaderActions({ c, label }) {
      return h('div', { className: 'dwf-headingActions' },
        h(ProjectPicker, { c }),
        h(Button, { variant: 'primary', icon: Glyph.plus(), disabled: c.cwd === null, onClick: c.newWorkflow }, wt(label)));
    }

    function ToolbarRow({ c }) {
      const refreshing = c.list.status === 'refreshing' || c.allRuns.status === 'refreshing';
      return h('div', { className: 'dwf-toolbar' },
        h('div', { className: 'dwf-filters', role: 'group', 'aria-label': wt('filter.label') },
          WF_FILTERS.map(([value, key]) => h('button', {
            key: value,
            type: 'button',
            className: 'dwf-chip',
            'aria-pressed': c.filter === value,
            onClick: () => c.setFilter(value),
          }, wt(key)))),
        h('div', { className: 'dwf-toolbarTools' },
          h('span', { className: 'dwf-count' }, wt('hub.count', { count: c.rows.length })),
          h(Button, { size: 'sm', variant: 'ghost', icon: Glyph.refresh(), busy: refreshing, onClick: c.refreshAll }, wt('hub.refresh')),
          h(Button, {
            size: 'sm',
            variant: 'ghost',
            icon: Glyph.template(),
            disabled: c.cwd === null,
            onClick: (event) => c.setDialog({ type: 'templates', trigger: event.currentTarget }),
          }, wt('hub.templates')),
          typeof bridge.openVisorSettings === 'function' ? h(Button, {
            size: 'icon',
            variant: 'ghost',
            'aria-label': wt('hub.settings'),
            title: wt('hub.settings'),
            onClick: () => bridge.openVisorSettings(),
          }, typeof bridge.settingsIcon === 'function' ? bridge.settingsIcon() : Glyph.more()) : null,
          h(Button, {
            size: 'sm',
            variant: 'outline',
            icon: Glyph.upload(),
            busy: c.importBusy,
            disabled: c.cwd === null,
            onClick: () => { if (c.fileInputRef.current) c.fileInputRef.current.click(); },
          }, wt('hub.import')),
          h('input', {
            ref: c.fileInputRef,
            type: 'file',
            accept: '.dwf.js,.dwf.ts,.js,.ts',
            className: 'dwf-fileInput',
            tabIndex: -1,
            onChange: c.onImportFileChange,
          })));
    }

    function SearchRow({ c }) {
      return h('div', { className: 'dwf-search' },
        h('span', { className: 'dwf-searchIcon', 'aria-hidden': true }, Glyph.search()),
        h('input', {
          className: 'dwf-searchInput',
          type: 'search',
          'aria-label': wt('search.label'),
          placeholder: wt('search.placeholder'),
          value: c.query,
          onChange: (event) => c.setQuery(event.target.value),
        }),
        c.query ? h(Button, { size: 'icon', variant: 'ghost', className: 'dwf-searchClear', 'aria-label': wt('search.clear'), onClick: () => c.setQuery('') }, Glyph.close()) : null);
    }

    function WorkflowCard({ item, c, index = 0 }) {
      const invalid = item.valid === false;
      const scope = wfScopeOf(item);
      const argNames = item.args && typeof item.args === 'object' ? Object.keys(item.args) : WF_EMPTY;
      const shownArgs = argNames.slice(0, 3);
      const hiddenArgs = argNames.slice(3);
      const extraArgs = hiddenArgs.length;
      const summary = invalid ? (item.error || '') : (item.description || wt('detail.noDescription'));
      const latestRun = matchLatestRun(c.allRunItems, item);
      const staggerIndex = Math.min(index, 8);
      return h('li', null,
        h('article', {
          className: wfCls('dwf-hub-card', scope === 'project' && 'dwf-hub-card--project', invalid && 'dwf-hub-card--invalid'),
          style: { '--dwf-i': staggerIndex },
        },
          h('div', { className: 'dwf-hub-cardHead' },
            h('button', {
              type: 'button',
              className: 'dwf-hub-cardTitleBtn',
              onClick: (event) => c.select(item, event.currentTarget),
            },
              h('span', {
                className: wfCls('dwf-hub-cardIcon', !invalid && scope === 'project' && 'dwf-hub-cardIcon--project', invalid && 'dwf-hub-cardIcon--invalid'),
                'aria-hidden': true,
              }, flowGlyph({ width: 15, height: 15 })),
              h('span', { className: 'dwf-hub-cardName', title: item.name }, item.name),
              h('span', { className: 'dwf-hub-cardArrow', 'aria-hidden': true }, Glyph.open({ width: 12, height: 12 }))),
            h(ScopeTag, { scope }),
            h('button', {
              type: 'button',
              className: 'dwf-pinBtn',
              'aria-pressed': c.isPinned(item),
              'aria-label': wt(c.isPinned(item) ? 'hub.unpin' : 'hub.pin'),
              title: wt(c.isPinned(item) ? 'hub.unpin' : 'hub.pin'),
              onClick: (event) => { event.stopPropagation(); c.togglePin(item); },
            }, Glyph.star(c.isPinned(item))),
            invalid ? Tag({ kind: 'invalid', label: wt('list.invalid') }) : null),
          h('p', { className: wfCls('dwf-hub-cardDesc', invalid && 'dwf-hub-cardDesc--error'), title: summary }, summary),
          argNames.length > 0
            ? h('div', { className: 'dwf-hub-cardArgs' },
              shownArgs.map((arg) => h('span', { key: arg, className: 'dwf-hub-argChip', title: arg }, arg)),
              extraArgs > 0 ? h('span', { className: 'dwf-hub-moreArgs', title: hiddenArgs.join(', ') }, wt('hub.moreArgs', { count: extraArgs })) : null)
            : null,
          h('div', { className: 'dwf-hub-cardFoot' },
            h(LastRunBadge, { run: latestRun, locale: c.locale, now: c.now }),
            h('div', { className: 'dwf-hub-cardActions' },
              h(Button, {
                size: 'sm',
                variant: 'outline',
                className: 'dwf-hub-runBtn',
                icon: Glyph.play(),
                disabled: invalid || c.cwd === null,
                onClick: (event) => c.triggerRunForItem(item, event.currentTarget),
              }, wt('action.run')),
              h(CardMenu, {
                item,
                onViewDetails: (trigger) => c.select(item, trigger),
                onRevise: (trigger) => c.revise(item, trigger),
                onCopyPath: () => c.copyPath(item),
                onPromote: () => c.handlePromote(item, 'copy'),
                onPromoteAi: () => c.handlePromote(item, 'ai'),
                onMoveToProject: (trigger) => c.setDialog({ type: 'move', workflow: item, trigger }),
                onExport: () => c.exportWorkflow(item),
                onSchedule: () => c.scheduleWorkflow(item),
                onDelete: (trigger) => c.setDialog({ type: 'delete', workflow: item, trigger }),
              })))));
    }

    function GroupedWorkflowCards({ c }) {
      if (c.cwd === null || !c.list.data || c.items.length === 0) return null;

      const validRows = c.rows.filter((item) => item.valid !== false);
      const invalidRows = c.rows.filter((item) => item.valid === false);
      const globalRows = validRows.filter((item) => wfScopeOf(item) === 'global');
      const projectRows = validRows.filter((item) => wfScopeOf(item) === 'project');
      const showGlobal = (c.filter === 'all' || c.filter === 'global') && (globalRows.length > 0 || !c.query.trim());
      const showProject = (c.filter === 'all' || c.filter === 'project') && projectRows.length > 0;

      if (!showGlobal && !showProject && invalidRows.length === 0) return null;

      return h('div', { className: 'dwf-hub-groups', role: 'region', 'aria-label': wt('list.label') },
        showGlobal ? h('section', { key: 'global', className: 'dwf-hub-group' },
          h('div', { className: 'dwf-hub-groupHead' },
            h('span', null, wt('hub.globalSection')),
            h('span', { className: 'dwf-hub-groupCount' }, String(globalRows.length)),
            h('span', { className: 'dwf-hub-groupLine', 'aria-hidden': true })),
          globalRows.length > 0
            ? h('ul', { className: 'dwf-hub-grid' }, globalRows.map((item, idx) => h(WorkflowCard, { key: 'g/' + item.name, item, c, index: idx })))
            : h('div', { className: 'dwf-hub-emptyGroup' },
              h('span', null, wt('list.empty.filter')),
              h(Button, { size: 'sm', variant: 'outline', icon: Glyph.plus(), onClick: c.newWorkflow }, wt('hub.emptyGlobalCta')))) : null,
        showProject ? h('section', { key: 'project', className: 'dwf-hub-group' },
          h('div', { className: 'dwf-hub-groupHead' },
            h('span', null, wt('hub.projectSection')),
            h('span', { className: 'dwf-hub-groupBadge' }, wt('hub.currentBadge')),
            c.project && c.project.title ? h('span', { className: 'dwf-count' }, c.project.title) : null,
            h('span', { className: 'dwf-hub-groupCount' }, String(projectRows.length)),
            h('span', { className: 'dwf-hub-groupLine', 'aria-hidden': true })),
          h('ul', { className: 'dwf-hub-grid' }, projectRows.map((item, idx) => h(WorkflowCard, { key: 'p/' + item.name, item, c, index: idx })))) : null,
        invalidRows.length > 0 ? h('section', { key: 'invalid', className: 'dwf-hub-group' },
          h('div', { className: 'dwf-hub-groupHead' },
            h('span', null, wt('hub.invalidGroup')),
            h('span', { className: 'dwf-hub-groupCount' }, String(invalidRows.length)),
            h('span', { className: 'dwf-hub-groupLine', 'aria-hidden': true })),
          h('ul', { className: 'dwf-hub-grid' }, invalidRows.map((item, idx) => h(WorkflowCard, { key: 'inv/' + wfScopeOf(item) + '/' + item.name, item, c, index: idx })))) : null);
    }

    function ListStates({ c }) {
      const { list, rows, items, cwd, query } = c;
      if (cwd === null && c.projects.length === 0) {
        return State({ icon: h(Blank, { size: 32 }), title: wt('project.empty.title'), children: h('p', null, wt('project.empty.body')) });
      }
      if (cwd !== null && list.status === 'loading') return Loading({ label: wt('list.loading') });
      if (cwd !== null && list.status === 'error' && !list.data) return h(ErrorState, { title: wt('list.error'), error: list.error, onRetry: list.retry });
      if (rows.length > 0 || list.status === 'error') return null;
      const empty = items.length === 0;
      const searched = query.trim();
      if (!empty && c.filter !== 'project' && !searched) return null; // empty global group CTA renders in GroupedWorkflowCards
      return h('div', null,
        State({
          icon: h(Blank, { size: 32 }),
          title: wt('list.empty.title'),
          children: empty ? [h('p', { key: 'chat' }, wt('list.empty.chat')), h('p', { key: 'page' }, wt('list.empty.page'))]
            : h('p', null, wt(searched ? 'list.empty.search' : 'list.empty.filter', searched ? { query: searched } : undefined)),
          action: empty ? h(Button, { variant: 'outline', icon: Glyph.plus(), onClick: c.newWorkflow }, wt('create.new')) : null,
        }),
        empty && cwd !== null ? h('section', { className: 'dwf-tplStrip', 'aria-label': wt('hub.templates.title') },
          h('p', { className: 'dwf-tplHead' }, wt('hub.templates.emptyLabel')),
          h('div', { className: 'dwf-tplGrid' }, WF_TEMPLATES.map((tpl) => {
            const isZh = String(c.locale || '').toLowerCase().startsWith('zh');
            return h('div', { key: tpl.name, className: 'dwf-tplCard' },
              h('span', { className: 'dwf-tplName' }, isZh ? tpl.titleZh : tpl.titleEn),
              h('p', { className: 'dwf-tplDesc' }, isZh ? tpl.descZh : tpl.descEn),
              h(Button, { size: 'sm', variant: 'outline', busy: c.importBusy, onClick: () => c.installTemplate(tpl) }, wt('hub.templates.use')));
          }))) : null);
    }

    function WorkflowsBody({ c }) {
      return [
        h(ToolbarRow, { key: 'toolbar', c }),
        h(SearchRow, { key: 'search', c }),
        c.list.status === 'error' && c.list.data ? h(ErrorBox, { key: 'refreshError', title: wt('list.error'), error: c.list.error, onRetry: c.list.retry, compact: true }) : null,
        h(GroupedWorkflowCards, { key: 'groups', c }),
        h(ListStates, { key: 'states', c }),
      ];
    }

    function DetailPaneFor({ c }) {
      const key = c.cwd + '\n' + c.selected.scope + '/' + c.selected.name;
      return h(DetailPane, {
        key,
        locale: c.locale, selected: c.selected, detail: c.detail, runs: c.runs, canOpen: c.canOpen, now: c.now,
        onOpenRun: c.handleOpenRun, onSelectRun: c.openRun, openRunId: c.runView, onClose: c.closeDetail, onKeyDown: c.onPageKeyDown,
        onRun: (event) => c.setDialog({ type: 'run', workflow: c.selectedItem, trigger: event.currentTarget }),
        onRerun: (run, trigger) => (run ? c.rerun(run, trigger) : c.rerunLatest(trigger)),
        onRevise: (trigger) => c.revise(c.selectedItem, trigger),
        onEdit: c.toggleMetaEdit, editing: c.metaEditing, metaBusy: c.metaBusy, metaFailure: c.metaFailure, metaWarnings: c.metaWarnings, metaEpoch: c.metaEpoch,
        onMetaSubmit: c.handleMetaSubmit, onMetaDiscard: c.discardMeta,
        onCopyPath: () => c.copyPath(c.selectedItem),
        onExport: () => c.exportWorkflow(c.selectedItem),
        onSchedule: () => c.scheduleWorkflow(c.selectedItem),
        onSaveScript: (content) => c.handleSaveScript(content),
        onPromote: () => c.handlePromote(c.selectedItem, 'copy'),
        onPromoteAi: () => c.handlePromote(c.selectedItem, 'ai'),
        onMoveToProject: (event) => c.setDialog({ type: 'move', workflow: c.selectedItem, trigger: event.currentTarget }),
        promoteBusy: c.promoteBusy, actionError: c.actionError,
        onDelete: (event) => c.setDialog({ type: 'delete', workflow: c.selectedItem, trigger: event.currentTarget }),
      });
    }

    function DetailFor({ c }) {
      if (!c.selected) return null;
      if (c.runView === null) return h(DetailPaneFor, { c });
      return h(RunTimeline, {
        key: 'run:' + c.runView,
        locale: c.locale, now: c.now, run: c.runRecord, timeline: c.timeline, canOpen: c.canOpen,
        onOpenSession: c.handleOpenRun, onClose: c.closeRun, onKeyDown: c.onPageKeyDown,
      });
    }

    function Dialogs({ c }) {
      const { dialog } = c;
      if (!dialog) return null;
      const returnFocusTo = () => dialog && dialog.trigger;
      if (dialog.type === 'run' && dialog.workflow) {
        return h(RunDialog, {
          workflow: dialog.workflow,
          preset: dialog.preset,
          projects: c.projects,
          defaultCwd: c.cwd,
          onSubmit: c.handleRunSubmit,
          onClose: () => c.setDialog(null),
          returnFocusTo,
        });
      }
      if (dialog.type === 'create') {
        return h(CreateDialog, { onSubmit: c.handleCreateSubmit, onClose: () => c.setDialog(null), returnFocusTo });
      }
      if (dialog.type === 'revise' && dialog.workflow) {
        return h(ReviseDialog, { workflow: dialog.workflow, onSubmit: c.handleReviseSubmit, onClose: () => c.setDialog(null), returnFocusTo });
      }
      if (dialog.type === 'delete' && dialog.workflow) {
        return h(DeleteDialog, { workflow: dialog.workflow, pending: c.deleteBusy, error: dialog.error || null, onConfirm: c.handleDelete, onClose: () => { if (!c.deleteBusy) c.setDialog(null); }, returnFocusTo });
      }
      if (dialog.type === 'move' && dialog.workflow) {
        return h(MoveToProjectDialog, { workflow: dialog.workflow, projectTitle: c.project ? c.project.title : c.cwd, pending: c.moveBusy, error: dialog.error || null, onConfirm: c.handleMoveToProject, onClose: () => { if (!c.moveBusy) c.setDialog(null); }, returnFocusTo });
      }
      if (dialog.type === 'importOverwrite' && dialog.payload) {
        return h(ImportOverwriteDialog, {
          name: dialog.name,
          pending: c.importBusy,
          error: null,
          onConfirm: () => c.runImportPayload({ ...dialog.payload, force: true }),
          onClose: () => { if (!c.importBusy) c.setDialog(null); },
          returnFocusTo,
        });
      }
      if (dialog.type === 'templates') {
        const isZh = String(c.locale || '').toLowerCase().startsWith('zh');
        return h(Dialog, {
          title: wt('hub.templates.title'),
          intro: wt('hub.templates.intro'),
          onClose: () => c.setDialog(null),
          returnFocusTo,
          footer: h(Button, { onClick: () => c.setDialog(null) }, wt('card.close')),
        }, h('div', { className: 'dwf-tplList' }, WF_TEMPLATES.map((tpl) => h('div', { key: tpl.name, className: 'dwf-tplRow' },
          h('div', { className: 'dwf-tplMeta' },
            h('span', { className: 'dwf-tplName' }, isZh ? tpl.titleZh : tpl.titleEn),
            h('span', { className: 'dwf-tplDesc' }, isZh ? tpl.descZh : tpl.descEn)),
          h(Button, { size: 'sm', variant: 'primary', busy: c.importBusy, onClick: () => c.installTemplate(tpl) }, wt('hub.templates.use'))))));
      }
      return null;
    }

    function Toast({ notice, onDismiss }) {
      if (!notice || typeof document === 'undefined' || !document.body) return null;
      return ReactDOM.createPortal(
        h('div', { key: notice.id, className: wfCls('dwf-toast', notice.tone === 'error' && 'dwf-toast--error'), role: notice.tone === 'error' ? 'alert' : 'status', 'data-window-drag-exclude': '' },
          h('span', { className: 'dwf-toastText' }, notice.text),
          notice.tone === 'error' ? h('button', { type: 'button', className: 'dwf-btn dwf-btn--icon', 'aria-label': wt('notice.dismiss'), onClick: onDismiss }, Glyph.close()) : null),
        document.body,
      );
    }

    function WorkflowsPage(props) {
      const c = useWorkflowsController(props, { active: true, live: true });
      const hubNav = useSyncExternalStore(hubNavStore.subscribe, hubNavStore.getSnapshot);
      const handledSeq = useRef(0);
      useEffect(() => {
        if (hubNav.seq > handledSeq.current) {
          handledSeq.current = hubNav.seq;
          c.refreshAll();
          if (hubNav.select && hubNav.select.name) c.select(hubNav.select);
        }
      }, [hubNav]); // eslint-disable-line react-hooks/exhaustive-deps

      return h('section', { className: 'dwf-page', 'aria-label': wt('title'), onKeyDown: c.onPageKeyDown },
        c.selected
          ? h(DetailFor, { c })
          : h('div', { className: 'dwf-listPane' },
            h('div', { className: 'dwf-scroll' },
              h('div', { className: 'dwf-content' },
                h('div', { className: 'dwf-heading' },
                  h('h1', { className: 'dwf-title', ref: c.headingRef, tabIndex: -1 }, wt('title')),
                  h(HeaderActions, { c, label: 'create.new' })),
                h(WorkflowsBody, { c })))),
        h(Dialogs, { c }),
        h(Toast, { notice: c.notice, onDismiss: () => c.setNotice(null) }));
    }

    // ---- SchedulesIntegrator & SidebarLabel ---------------------------------------
    const SCHEDULES_PANEL = 'schedules';
    const SCHEDULES_PAGE = 'section[data-testid="task-manager-page"]';
    const GRACE_MS = 2000;
    const sameSlots = (left, right) => Boolean(left && right)
      && left.slots.heading === right.slots.heading && left.slots.body === right.slots.body && left.slots.detail === right.slots.detail;

    function createIntegration() {
      const touched = new Map();
      const slots = { heading: null, body: null, detail: null };
      const handlers = { activateTitle: null, titleToTab: null };
      let boundTitle = null;
      const remember = (node, name) => {
        if (!touched.has(node)) touched.set(node, new Set());
        touched.get(node).add(name);
      };
      const setAttribute = (node, name, value) => { node.setAttribute(name, value); remember(node, name); };
      const toggleAttribute = (node, name, on) => {
        if (on) setAttribute(node, name, '');
        else if (node.hasAttribute(name)) node.removeAttribute(name);
      };
      const mark = (node, name) => { if (node && !node.hasAttribute(name)) setAttribute(node, name, ''); };
      const ensureSlot = (kind, tag, parent, before) => {
        let node = parent.querySelector(':scope > [data-dwf-slot="' + kind + '"]');
        if (!node) {
          node = document.createElement(tag);
          node.setAttribute('data-dwf-slot', kind);
          parent.insertBefore(node, before || null);
        }
        slots[kind] = node;
        return node;
      };
      const onTitleClick = (event) => { if (handlers.activateTitle) handlers.activateTitle(event); };
      const onTitleKeyDown = (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          if (handlers.activateTitle) handlers.activateTitle(event);
        } else if (event.key === 'ArrowRight') {
          event.preventDefault();
          if (handlers.titleToTab) handlers.titleToTab(event);
        }
      };
      const unbindTitle = () => {
        if (!boundTitle) return;
        boundTitle.removeEventListener('click', onTitleClick);
        boundTitle.removeEventListener('keydown', onTitleKeyDown);
        boundTitle = null;
      };
      const bindTitle = (heading) => {
        if (boundTitle === heading) return;
        unbindTitle();
        boundTitle = heading;
        heading.addEventListener('click', onTitleClick);
        heading.addEventListener('keydown', onTitleKeyDown);
      };

      function applyIntegration({ tab, detailOpen, activateTitle, titleToTab }) {
        if (typeof document === 'undefined') return null;
        const section = document.querySelector(SCHEDULES_PAGE);
        if (!section) return null;
        const heading = section.querySelector('h1');
        const row = heading ? heading.parentElement : null;
        const content = row ? row.parentElement : null;
        const listPane = section.firstElementChild;
        if (!heading || !row || !content || !listPane || !listPane.contains(heading)) return null;
        const last = row.lastElementChild;
        const actionsEl = last && last !== heading && !last.hasAttribute('data-dwf-slot') ? last : null;
        handlers.activateTitle = activateTitle || null;
        handlers.titleToTab = titleToTab || null;
        setAttribute(section, 'data-dwf-integrated', '');
        setAttribute(section, 'data-dwf-tab', tab);
        toggleAttribute(section, 'data-dwf-detail', Boolean(detailOpen));
        mark(heading, 'data-dwf-title');
        bindTitle(heading);
        const headingSlot = ensureSlot('heading', 'span', row, actionsEl);
        headingSlot.className = 'dwf-integrated-slot';
        ensureSlot('body', 'div', content, null);
        ensureSlot('detail', 'div', section, null);
        for (const node of Array.from(content.children)) {
          if (node !== row && !node.hasAttribute('data-dwf-slot')) mark(node, 'data-dwf-official');
        }
        mark(actionsEl, 'data-dwf-official-actions');
        mark(listPane, 'data-dwf-list-pane');
        for (const node of Array.from(section.children)) {
          if (node !== listPane && node.tagName === 'ASIDE') mark(node, 'data-dwf-official');
        }
        return { section, heading, row, content, listPane, actions: actionsEl, slots: { ...slots } };
      }

      function disposeIntegration() {
        unbindTitle();
        handlers.activateTitle = null;
        handlers.titleToTab = null;
        for (const node of Object.values(slots)) {
          if (node && node.parentNode) node.parentNode.removeChild(node);
        }
        for (const [node, names] of touched) {
          for (const name of names) node.removeAttribute(name);
        }
        touched.clear();
        for (const kind of Object.keys(slots)) slots[kind] = null;
      }

      return { apply: applyIntegration, dispose: disposeIntegration };
    }

    function WorkflowsTab({ active, onSelect, onLeave, tabRef }) {
      return h('div', { className: 'dwf-tabs', role: 'tablist', 'aria-label': wt('integrated.tabs.label') },
        h('button', {
          ref: tabRef,
          type: 'button',
          className: 'dwf-tab',
          role: 'tab',
          id: 'dwf-tab-workflows',
          'aria-selected': active,
          'aria-controls': active ? 'dwf-integrated-body' : undefined,
          tabIndex: 0,
          onClick: onSelect,
          onKeyDown: (event) => {
            if (event.key !== 'ArrowLeft') return;
            event.preventDefault();
            onLeave(event);
          },
        }, wt('integrated.tab.workflows')));
    }

    function SchedulesIntegrator(props) {
      const wfSettings = useSyncExternalStore(wfSettingsStore.subscribe, wfSettingsStore.getSnapshot);
      const wfEnabled = wfSettings.modules.workflows !== false;
      const useMaybe = (hook, selector) => (typeof hook === 'function' ? hook(selector) : undefined);
      const activePanel = useMaybe(props.usePanelInfo, (info) => (info ? info.activePanelId : null));
      const active = wfEnabled && activePanel === SCHEDULES_PANEL;
      const [tab, setTab] = useState('automations');
      const [anchors, setAnchors] = useState(null);
      const modeRef = useRef('idle');
      const integration = useRef(null);
      const tabRef = useRef(null);
      if (!integration.current) integration.current = createIntegration();
      const live = active && tab === 'workflows';
      const c = useWorkflowsController(props, { active, live });
      const detailOpen = live && c.selected !== null;

      const drawer = useSyncExternalStore(drawerStore.subscribe, drawerStore.getSnapshot);
      const toast = useSyncExternalStore(toastStore.subscribe, toastStore.getSnapshot);
      const hubNav = useSyncExternalStore(hubNavStore.subscribe, hubNavStore.getSnapshot);
      const handledSeq = useRef(0);

      useEffect(() => {
        if (hubNav.seq > handledSeq.current) {
          handledSeq.current = hubNav.seq;
          setTab('workflows');
          c.refreshAll();
          if (hubNav.select && hubNav.select.name) c.select(hubNav.select);
        }
      }, [hubNav]); // eslint-disable-line react-hooks/exhaustive-deps

      const enter = useCallback((next, reason) => {
        if (modeRef.current === next) return;
        modeRef.current = next;
        if (typeof props.onModeChange === 'function') props.onModeChange(next, reason || '');
      }, [props.onModeChange]);

      const activateTitle = useCallback(() => setTab('automations'), []);
      const titleToTab = useCallback(() => {
        setTab('workflows');
        const focus = () => { if (tabRef.current) tabRef.current.focus(); };
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focus);
        else setTimeout(focus, 0);
      }, []);
      const leaveToTitle = () => {
        setTab('automations');
        const title = anchors && anchors.heading;
        if (title && typeof title.focus === 'function') title.focus({ preventScroll: true });
      };
      const latest = useRef({});
      latest.current = { tab, detailOpen, activateTitle, titleToTab };

      useEffect(() => {
        if (!active) {
          c.setDialog(null);
          integration.current.dispose();
          setAnchors(null);
          setTab('automations');
          enter('idle');
          return undefined;
        }
        let waited = 0;
        let timer = null;
        let observer = null;
        const observed = typeof WeakSet === 'function' ? new WeakSet() : null;
        let stopped = false;
        const schedulePoll = () => {
          if (stopped || timer) return;
          const poll = () => {
            timer = null;
            if (stopped) return;
            if (attempt()) return;
            if (waited >= GRACE_MS) enter('standalone', 'tasks page header not found');
            const interval = modeRef.current === 'standalone' ? 1000 : 100;
            timer = setTimeout(poll, interval);
            waited += interval;
          };
          timer = setTimeout(poll, 100);
          waited += 100;
        };
        const attempt = () => {
          const found = integration.current.apply(latest.current);
          if (!found) return false;
          setAnchors((prev) => (sameSlots(prev, found) ? prev : found));
          if (typeof MutationObserver === 'function') {
            if (!observer) observer = new MutationObserver(() => { if (!stopped && !attempt()) schedulePoll(); });
            for (const node of [found.section.parentNode, found.section, found.row, found.content]) {
              if (node && (!observed || !observed.has(node))) {
                observer.observe(node, { childList: true });
                if (observed) observed.add(node);
              }
            }
          }
          enter('integrated');
          return true;
        };
        if (!attempt()) {
          enter('searching');
          schedulePoll();
        }
        return () => {
          stopped = true;
          if (timer) clearTimeout(timer);
          if (observer) observer.disconnect();
          integration.current.dispose();
          enter('idle');
        };
      }, [active, enter]); // eslint-disable-line react-hooks/exhaustive-deps

      useEffect(() => {
        if (!anchors || !active) return;
        const found = integration.current.apply({ tab, detailOpen, activateTitle, titleToTab });
        if (found) setAnchors((prev) => (sameSlots(prev, found) ? prev : found));
      }, [anchors, active, tab, detailOpen, activateTitle, titleToTab]);

      const globalOverlay = [
        drawer ? h(RunTimelineDrawer, { key: 'drawer-' + drawer.seq, run: drawer.run, onClose: () => drawerStore.close() }) : null,
        toast ? h(Toast, { key: 'global-toast', notice: toast, onDismiss: () => toastStore.clear() }) : null,
      ];

      if (!anchors) return h(React.Fragment, null, ...globalOverlay);
      const slots = anchors.slots;
      const children = [
        ...globalOverlay,
        ReactDOM.createPortal(
          h('div', { className: 'dwf-integrated-heading' },
            h(WorkflowsTab, { active: live, onSelect: () => setTab('workflows'), onLeave: leaveToTitle, tabRef }),
            live ? h(HeaderActions, { c, label: 'create.title' }) : null),
          slots.heading),
      ];
      if (live) {
        if (!detailOpen) {
          children.push(ReactDOM.createPortal(
            h('div', { className: 'dwf-body', id: 'dwf-integrated-body', role: 'tabpanel', 'aria-labelledby': 'dwf-tab-workflows', onKeyDown: c.onPageKeyDown },
              h(WorkflowsBody, { c })),
            slots.body));
        }
        if (c.selected) children.push(ReactDOM.createPortal(h(DetailFor, { c }), slots.detail));
        children.push(h(Dialogs, { c }));
        if (c.notice) children.push(h(Toast, { key: 'hub-toast', notice: c.notice, onDismiss: () => c.setNotice(null) }));
      }
      return h(React.Fragment, null, ...children);
    }

    const SIDEBAR_TITLES = ['\u81ea\u52a8\u5316\u4efb\u52a1', 'Automation tasks'];
    const SIDEBAR_HIDE = 'data-dwf-sidebar-hide';
    const SIDEBAR_SLOT = 'data-dwf-sidebar-slot';
    const SIDEBAR_POLL_MS = 1000;

    function scheduleTitles(resolveTitle) {
      let official = null;
      if (typeof resolveTitle === 'function') {
        try { official = resolveTitle(); } catch (error) { official = null; }
      }
      return new Set([official, ...SIDEBAR_TITLES].filter((title) => typeof title === 'string' && title !== ''));
    }

    function createSidebarIntegration(notify) {
      let found = null;
      let row = null;
      let watched = null;
      let queued = false;
      let disposed = false;
      const schedule = () => {
        if (queued || disposed) return;
        queued = true;
        Promise.resolve().then(() => { queued = false; if (!disposed) notify(); });
      };
      const observer = typeof MutationObserver === 'function' ? new MutationObserver(schedule) : null;

      function release() {
        if (!row) return;
        const { button, title, slot, had, value, mine } = row;
        row = null;
        if (slot && slot.parentNode) slot.parentNode.removeChild(slot);
        if (title && title.hasAttribute(SIDEBAR_HIDE)) title.removeAttribute(SIDEBAR_HIDE);
        if (button.getAttribute('aria-label') === mine) {
          if (had) button.setAttribute('aria-label', value);
          else button.removeAttribute('aria-label');
        }
      }

      const parts = (button) => {
        const children = Array.from(button.children);
        const glyphIdx = children.findIndex((child) => child.tagName === 'SPAN' && child.querySelector('svg'));
        if (glyphIdx === -1) return null;
        const title = children.slice(glyphIdx + 1).find((child) => child.tagName === 'SPAN' && !child.hasAttribute(SIDEBAR_SLOT)) || null;
        return { title };
      };

      function locate(titles) {
        if (row && row.button.isConnected) {
          const nav = row.button.closest('nav');
          if (nav) return { button: row.button, nav, ...parts(row.button) };
        }
        if (typeof document === 'undefined') return null;
        for (const button of Array.from(document.querySelectorAll('button[aria-label]'))) {
          if (!titles.has(button.getAttribute('aria-label'))) continue;
          const nav = button.closest('nav');
          const shape = parts(button);
          if (nav && shape) return { button, nav, ...shape };
        }
        return null;
      }

      function watch(nav) {
        if (!observer || watched === nav) return;
        observer.disconnect();
        watched = nav;
        observer.observe(nav, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-label'] });
      }

      function placeSlot(button, title) {
        let node = Array.from(button.children).find((child) => child.hasAttribute(SIDEBAR_SLOT));
        if (!node) {
          node = document.createElement('span');
          node.setAttribute(SIDEBAR_SLOT, '');
        }
        if (node !== title.nextElementSibling) button.insertBefore(node, title.nextSibling);
        return node;
      }

      function applySidebar({ label, titles }) {
        if (disposed) return { mode: 'idle' };
        const located = locate(titles);
        if (!located) {
          release();
          found = null;
          return { mode: 'missing', reason: 'no panel row titled ' + Array.from(titles).join(' / ') };
        }
        const { button, nav, title } = located;
        found = located;
        watch(nav);
        if (!title) { release(); return { mode: 'narrow' }; }
        if (!row || row.button !== button) {
          release();
          const value = button.getAttribute('aria-label');
          row = { button, title: null, slot: null, had: value !== null, value, mine: null };
        } else if (titles.has(button.getAttribute('aria-label'))) {
          row.value = button.getAttribute('aria-label');
        }
        if (row.title && row.title !== title && row.title.hasAttribute(SIDEBAR_HIDE)) row.title.removeAttribute(SIDEBAR_HIDE);
        row.title = title;
        if (button.getAttribute('aria-label') !== label) button.setAttribute('aria-label', label);
        row.mine = label;
        if (!title.hasAttribute(SIDEBAR_HIDE)) title.setAttribute(SIDEBAR_HIDE, '');
        row.slot = placeSlot(button, title);
        return { mode: 'integrated', slot: row.slot };
      }

      function tick() {
        if (found && found.button.isConnected) return;
        schedule();
      }

      function disposeSidebar() {
        disposed = true;
        if (observer) observer.disconnect();
        watched = null;
        release();
        found = null;
      }

      return { apply: applySidebar, tick, release, dispose: disposeSidebar };
    }

    const NO_MODE = { getSnapshot: () => 'idle', subscribe: () => () => {} };
    function SidebarLabel(props) {
      const wfSettings = useSyncExternalStore(wfSettingsStore.subscribe, wfSettingsStore.getSnapshot);
      const wfEnabled = wfSettings.modules.workflows !== false;
      const label = wt('sidebar.title');
      const [slot, setSlot] = useState(null);
      const integration = useRef(null);
      const reported = useRef('');
      const modeSource = props.integratorMode || NO_MODE;
      const standalone = !wfEnabled || useSyncExternalStore(modeSource.subscribe, modeSource.getSnapshot) === 'standalone';
      const latest = useRef({});
      latest.current = {
        label,
        standalone,
        titles: scheduleTitles(props.officialTitle),
        report: typeof props.reportSidebar === 'function' ? props.reportSidebar : null,
      };
      const sync = useCallback(() => {
        if (!integration.current) return;
        const current = latest.current;
        if (current.standalone) {
          integration.current.release();
          setSlot(null);
          const state = 'released';
          if (!current.report || reported.current === state) return;
          reported.current = state;
          current.report('released', 'the Tasks page is in the fallback mode');
          return;
        }
        const outcome = integration.current.apply(current);
        const node = outcome.slot || null;
        setSlot((prev) => (prev === node ? prev : node));
        const state = outcome.mode + ' ' + (outcome.reason || '');
        if (!current.report || reported.current === state) return;
        reported.current = state;
        current.report(outcome.mode, outcome.reason);
      }, []);

      useEffect(() => {
        integration.current = createSidebarIntegration(sync);
        const timer = setInterval(integration.current.tick, SIDEBAR_POLL_MS);
        sync();
        return () => {
          clearInterval(timer);
          integration.current.dispose();
          integration.current = null;
          reported.current = '';
          if (latest.current.report) latest.current.report('idle', '');
        };
      }, [sync]);
      useEffect(() => { if (integration.current) sync(); }, [label, standalone, sync]);

      if (!slot) return null;
      return ReactDOM.createPortal(h('span', { className: 'dwf-sidebar-title' }, label), slot);
    }

    function PanelIcon({ size = 16 }) {
      return flowGlyph({ width: size, height: size });
    }

    // ---- Slot Wiring & Diagnostics (Cordis 4.2 Safe) -------------------------------
    function installRunCard() {
      const services = { subagents: undefined };
      const listeners = new Set();
      const canInterrupt = () => {
        const subagents = services.subagents;
        return Boolean(subagents && (typeof subagents.interruptByUser === 'function' || typeof subagents.interruptByParent === 'function'));
      };
      const stopState = {
        getSnapshot: () => {
          try { return canInterrupt(); } catch (error) { return null; }
        },
        subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
      };
      const subagentsOf = (scope) => {
        try {
          return scope['remote.subagents'] || (scope.remote ? scope.remote.subagents : undefined);
        } catch (error) {
          return undefined;
        }
      };
      let remoteFiber = null;
      if (typeof ctx.inject === 'function') {
        remoteFiber = ctx.inject(['remote', 'remote.subagents'], (scope) => {
          services.subagents = subagentsOf(scope);
          for (const listener of [...listeners]) listener();
          return () => {
            services.subagents = undefined;
            for (const listener of [...listeners]) listener();
          };
        });
      }
      const releaseRemote = () => {
        const handle = remoteFiber;
        remoteFiber = null;
        if (!handle) return;
        try {
          const settled = typeof handle.dispose === 'function' ? handle.dispose() : (typeof handle === 'function' ? handle() : undefined);
          if (settled && typeof settled.catch === 'function') settled.catch(() => {});
        } catch (error) { /* ignore */ }
      };
      const stopSubagent = async (sessionId, childId) => {
        if (typeof bridge.stopSubagent === 'function') {
          try {
            const res = await bridge.stopSubagent(sessionId, childId);
            if (res && res.ok !== false && res.accepted !== false) return { ok: true };
            return { ok: false, message: (res && res.message) || '' };
          } catch (error) {
            return { ok: false, message: error && error.message ? error.message : '' };
          }
        }
        const subagents = services.subagents || null;
        try {
          let result = null;
          if (subagents && typeof subagents.interruptByUser === 'function') result = await subagents.interruptByUser(childId);
          else if (subagents && typeof subagents.interruptByParent === 'function') result = await subagents.interruptByParent(childId, sessionId, 'continuable');
          else return { ok: false, message: '' };
          if (result && result.ok !== false && result.accepted !== false) return { ok: true };
          return { ok: false, message: result && result.message ? String(result.message) : (result && result.error && result.error.message) || '' };
        } catch (error) {
          return { ok: false, message: error && error.message ? error.message : '' };
        }
      };

      const memory = new Map();
      const inject = () => ({
        memory,
        stopState,
        stopSubagent,
        openSession: openSessionTarget,
        canOpenSession: canOpenAnySession,
        getLang: () => (typeof bridge.currentLang === 'function' ? bridge.currentLang() : 'en'),
      });

      const CARD_SLOT = 'conversation.chat.node';
      const CARD_KEY = 'workflow-run';
      let dispose = null;
      let abdicated = false;
      const abdicate = (error) => {
        if (abdicated) return;
        abdicated = true;
        console.warn('[' + WF_PLUGIN_ID + '] workflow run card failed; the official node takes over', error);
        if (dispose) dispose();
        dispose = null;
      };
      const component = (props) => h(RunCardBoundary, { abdicate }, h(WorkflowRunCard, props));
      const seatHolder = () => {
        try {
          if (!ctx.slots || typeof ctx.slots.entriesOfSlot !== 'function') return undefined;
          const winners = ctx.slots.entriesOfSlot(CARD_SLOT) || [];
          return winners.find((entry) => entry && entry.options && entry.options.key === CARD_KEY) || null;
        } catch (error) {
          return undefined;
        }
      };
      try {
        dispose = ctx.slots.inject(CARD_SLOT, () => {
          const before = seatHolder();
          const unregister = ctx.slots.register(
            { name: CARD_SLOT, key: CARD_KEY, priority: -2, locale: WF_NS, inject },
            component,
          );
          const after = seatHolder();
          if (after && after === before && after.component !== component && after.inject !== inject) {
            unregister();
            return () => {};
          }
          return unregister;
        });
      } catch (error) {
        releaseRemote();
        return undefined;
      }
      return () => {
        if (typeof dispose === 'function') dispose();
        dispose = null;
        releaseRemote();
      };
    }

    ctx.effect(() => installRunCard() || (() => {}), WF_PLUGIN_ID + ': run card');

    // Feature D: register `tool.call.toolview` for `key: 'workflow'`.
    ctx.slots.inject('tool.call.toolview', () => {
      let disposeTool = null;
      const abdicate = (error) => {
        console.warn('[' + WF_PLUGIN_ID + '] workflow toolview failed; default tool row takes over', error);
        if (typeof disposeTool === 'function') disposeTool();
        disposeTool = null;
      };
      disposeTool = ctx.slots.register(
        { name: 'tool.call.toolview', key: 'workflow', priority: -2, locale: WF_NS },
        (props) => h(RunCardBoundary, { abdicate }, h(WorkflowToolView, props)),
      );
      return () => { if (typeof disposeTool === 'function') disposeTool(); };
    });

    const diagnostics = { mode: 'idle', reason: '', sidebar: { mode: 'idle', reason: '' } };
    const SIDEBAR_GRACE_MS = 5000;
    const modeListeners = new Set();
    const integratorMode = {
      getSnapshot: () => diagnostics.mode,
      subscribe(listener) { modeListeners.add(listener); return () => { modeListeners.delete(listener); }; },
    };
    let sidebarEntry = null;
    let entryWhy = '';
    let sidebarMissing = false;
    let missingTimer = null;
    const clearMissingTimer = () => { if (missingTimer) clearTimeout(missingTimer); missingTimer = null; };
    ctx.effect(() => () => clearMissingTimer(), WF_PLUGIN_ID + ': sidebar timer');

    const addSidebarEntry = (why) => {
      entryWhy = why;
      if (sidebarEntry) return;
      sidebarEntry = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
        { name: 'sidebar.panellist', id: WF_PANEL, order: 11, priority: -2, locale: WF_NS, label: () => wt('panel') },
        PanelIcon,
      ));
    };
    const removeSidebarEntry = () => {
      const dispose = sidebarEntry;
      sidebarEntry = null;
      entryWhy = '';
      if (typeof dispose === 'function') dispose();
    };
    const onModeChange = (mode, reason) => {
      diagnostics.mode = mode;
      diagnostics.reason = reason || '';
      for (const listener of [...modeListeners]) listener();
      if (mode === 'standalone') addSidebarEntry('standalone');
      else if (mode === 'integrated') removeSidebarEntry();
      else if (entryWhy === 'missing' && !sidebarMissing) removeSidebarEntry();
    };
    const reportSidebar = (mode, reason) => {
      diagnostics.sidebar = { mode, reason: reason || '' };
      if (mode !== 'idle') sidebarMissing = mode === 'missing';
      if (!sidebarMissing) {
        clearMissingTimer();
        if (entryWhy === 'missing' && mode !== 'idle' && diagnostics.mode !== 'standalone') removeSidebarEntry();
        return;
      }
      if (!missingTimer) {
        missingTimer = setTimeout(() => {
          missingTimer = null;
          addSidebarEntry('missing');
        }, SIDEBAR_GRACE_MS);
      }
    };

    const openWorkflowsHub = (focusTarget) => {
      hubNavStore.request(focusTarget);
      const panelId = diagnostics.mode === 'standalone' ? WF_PANEL : SCHEDULES_PANEL;
      const ws = bridge.uiWorkspace;
      try {
        if (ws && typeof ws.openPanel === 'function') { ws.openPanel(panelId); return; }
        if (ws && typeof ws.selectPanel === 'function') { ws.selectPanel(panelId); return; }
        if (ws && typeof ws.setActivePanel === 'function') { ws.setActivePanel(panelId); return; }
        if (ws && typeof ws.activatePanel === 'function') { ws.activatePanel(panelId); return; }
      } catch (error) { /* fallback to DOM */ }
      if (typeof document !== 'undefined') {
        const btn = document.querySelector('[data-panel-id="' + panelId + '"], [data-panel="' + panelId + '"]')
          || Array.from(document.querySelectorAll('nav button[aria-label]')).find((el) => {
            const lbl = el.getAttribute('aria-label') || '';
            return SIDEBAR_TITLES.includes(lbl) || lbl === wt('sidebar.title') || lbl === wt('panel');
          });
        if (btn && typeof btn.click === 'function') btn.click();
      }
    };

    const stopWorkflow = async (runId) => {
      if (!runId) return { ok: false };
      return wfApi.stop(runId);
    };

    if (typeof window !== 'undefined') {
      const ownGetter = () => Object.freeze({ ...diagnostics });
      for (const prop of ['__dshWorkflows', '__dshVisorWorkflows']) {
        Object.defineProperty(window, prop, { configurable: true, enumerable: false, get: ownGetter });
      }
      ctx.effect(() => () => {
        for (const prop of ['__dshWorkflows', '__dshVisorWorkflows']) {
          const current = Object.getOwnPropertyDescriptor(window, prop);
          if (current && current.get === ownGetter) delete window[prop];
        }
      }, WF_PLUGIN_ID + ': diagnostics');
    }

    const officialTitle = () => {
      try {
        const resolved = ctx.locale.bind('schedule.manager')('panel');
        return typeof resolved === 'string' && resolved && resolved !== 'panel' ? resolved : null;
      } catch (error) {
        return null;
      }
    };
    const inject = () => ({ onModeChange, reportSidebar, officialTitle, integratorMode });
    ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: WF_PANEL, priority: -2, locale: WF_NS, inject }, WorkflowsPage));
    ctx.slots.inject('shell.overlay', () => ctx.slots.register(
      { name: 'shell.overlay', id: WF_PLUGIN_ID + '-integrator', order: 100, locale: WF_NS, inject },
      SchedulesIntegrator,
    ));
    ctx.slots.inject('shell.overlay', () => ctx.slots.register(
      { name: 'shell.overlay', id: WF_PLUGIN_ID + '-sidebar', order: 101, locale: WF_NS, inject },
      SidebarLabel,
    ));

    return {
      wt,
      openWorkflowDrawer: (run) => drawerStore.open(run),
      closeWorkflowDrawer: () => drawerStore.close(),
      openWorkflowsHub,
      stopWorkflow,
      showToast: (text, tone) => toastStore.show(text, tone),
    };
  }
  // === WORKFLOWS MODULE END ===

  window.__ModuleLoader__.load({
    id: PLUGIN_ID,
    factory(require) {
      const React = require('react');
      const h = React.createElement;
      const ReactDOM = require('react-dom');
      const { useState, useRef, useEffect, useLayoutEffect, useMemo, useCallback, useSyncExternalStore } = React;

      // 按官方插件规范不引入 Harness Client 包：外点关闭、Escape、浮层定位与焦点管理都在本插件内实现。

      // ------------------------------------------------------------------
      // 纯函数：文案、时长、数据归类
      // ------------------------------------------------------------------

      function cls() {
        let out = '';
        for (let index = 0; index < arguments.length; index += 1) {
          const part = arguments[index];
          if (part) out = out ? out + ' ' + part : part;
        }
        return out;
      }

      /** 优先用 DSH locale 绑定的 `t`，缺失时回退到内置词典；两种来源都补一次 `{name}` 插值。 */
      /** DSH 语言 → BCP 47 标签：日期时间格式化跟着界面语言走，而不是浏览器 locale。 */
      function localeOf(lang) {
        return lang === 'zh' ? 'zh-CN' : 'en-US';
      }

      function makeT(t, lang) {
        const dict = DICTS[lang] || DICTS.zh;
        return function tt(key, params) {
          let text;
          try {
            text = typeof t === 'function' ? t(key, params) : undefined;
          } catch (error) {
            text = undefined;
          }
          if (typeof text !== 'string' || text === '' || text === key) text = dict[key] ?? DICTS.zh[key] ?? key;
          if (params) {
            for (const name of Object.keys(params)) {
              const token = '{' + name + '}';
              if (text.indexOf(token) >= 0) text = text.split(token).join(String(params[name]));
            }
          }
          return text;
        };
      }

      /** 至多两个相邻单位的时长：「1小时 03分」「2分 05秒」「42秒」；单位之间用 `duration.join` 连接。 */
      function formatDuration(ms, t) {
        if (!Number.isFinite(ms) || ms < 0) return '';
        const total = Math.max(0, Math.floor(ms / 1000));
        const hours = Math.floor(total / 3600);
        const minutes = Math.floor((total % 3600) / 60);
        const seconds = total % 60;
        const pad = (value) => String(value).padStart(2, '0');
        const join = t('duration.join');
        if (hours > 0) return hours + t('duration.hours') + join + pad(minutes) + t('duration.minutes');
        if (minutes > 0) return minutes + t('duration.minutes') + join + pad(seconds) + t('duration.seconds');
        return seconds + t('duration.seconds');
      }

      function todoSummary(todos) {
        let completed = 0;
        let active = 0;
        for (const item of todos) {
          if (item?.status === 'completed') completed += 1;
          else if (item?.status === 'in_progress') active += 1;
        }
        const total = todos.length;
        const status = active > 0 ? 'running' : completed === total ? 'completed' : 'pending';
        return { total, completed, active, status };
      }

      /**
       * 把一条目录条目归类成头像状态。
       * - running：正在跑（眨眼）
       * - done：上一轮正常结束（绿色对勾徽标）
       * - ended：跑过但没正常结束（灰色方块徽标）
       * - idle：还没跑过或状态未知（三点）
       */
      function classifyChild(entry, summaries, statuses) {
        const id = entry.id;
        const summary = summaries ? summaries[id] : undefined;
        let statusRunning;
        try {
          statusRunning = statuses && typeof statuses.get === 'function' ? statuses.get(id)?.running : undefined;
        } catch (error) {
          statusRunning = undefined;
        }
        const running = (statusRunning ?? summary?.running) === true;
        const timing = summary?.projectionValues?.subagentTiming;
        const lastTurnCompleted = timing?.lastTurnCompleted;
        const state = running ? 'running' : lastTurnCompleted === true ? 'done' : lastTurnCompleted === false ? 'ended' : 'idle';
        return {
          id,
          label: entry.label || id,
          mode: entry.mode,
          external: entry.mode === 'external',
          createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : 0,
          title: typeof summary?.title === 'string' ? summary.title : undefined,
          timing,
          state,
          running,
        };
      }

      function buildChildren(snapshot, summaries, statuses) {
        const entries = snapshot?.values?.subagentCatalog;
        if (!Array.isArray(entries)) return EMPTY;
        const out = [];
        for (const entry of entries) {
          if (entry && typeof entry.id === 'string') out.push(classifyChild(entry, summaries, statuses));
        }
        return out;
      }

      /** 与 ui-subagent 同一口径的耗时：已结算轮次 + 当前轮次。 */
      function elapsedOf(timing, running, now) {
        if (!timing || typeof timing.settledMs !== 'number') return undefined;
        if (!timing.active || typeof timing.active.since !== 'number') return timing.settledMs;
        const end = running ? now : timing.active.through;
        return timing.settledMs + Math.max(0, end - timing.active.since);
      }

      const isLiveJob = (job) => Boolean(job) && (job.status === 'running' || job.status === 'stopping');

      function normalizeText(value) {
        return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
      }

      /** 极简的可订阅计数器：值一变，用 useSyncExternalStore 订阅它的组件就重渲染。 */
      function createRevisionSource() {
        const listeners = new Set();
        let revision = 0;
        return {
          getSnapshot: () => revision,
          subscribe(listener) {
            listeners.add(listener);
            return () => {
              listeners.delete(listener);
            };
          },
          bump() {
            revision += 1;
            listeners.forEach((listener) => listener());
          },
        };
      }

      /** 工具调用结算后，它的任务行再过多久还没结，就不算那次调用的了（见 jobOrigin）。 */
      const FOREGROUND_GRACE_MS = 5000;

      /** 容忍任务登记时刻与工具调用事件时刻之间的毫秒级偏差。 */
      const CALL_SKEW_MS = 1000;

      /** run_in_background 调用返回任务 id 之前，任务最多先跑这么久。 */
      const BACKGROUND_ACK_MS = 10000;

      /**
       * 一条任务出自哪次工具调用。宿主没有暴露任务与调用的 id 关联，只能按命令全文对账：
       * `calls`：前台调用，命令 → `{ open, time }`（开着的 `time` 是起跑时刻，已结算的是结算时刻）；
       * `backgroundCalls`：后台调用，命令 → 结算时刻数组。
       * - background：对得上一条 run_in_background 调用（它的结算时刻落在任务开始后的返回窗口内）。
       *   同一命令先后各跑一次时前台调用可能「认领」错任务，所以后台调用优先；
       * - foreground：对得上还开着的前台调用，且任务不早于它起跑——同一命令更早另起的后台任务不是它留下的；
       * - settled-call：对得上已结算的前台调用（是不是它的任务要看宽限期，见 isForegroundJob）；
       * - none：对不上任何调用。
       * 调用缺起跑 / 结算时刻时（宿主保证有，仅防御）一律按「对得上」处理。
       */
      function jobOrigin(job, calls, backgroundCalls) {
        const key = normalizeText(job.label);
        const acks = backgroundCalls.get(key);
        if (acks !== undefined && typeof job.startedAt === 'number') {
          for (const time of acks) {
            if (time >= job.startedAt - CALL_SKEW_MS && time - job.startedAt <= BACKGROUND_ACK_MS) return 'background';
          }
        }
        const call = calls.get(key);
        if (call === undefined) return 'none';
        if (call.open) {
          return typeof call.time !== 'number' || typeof job.startedAt !== 'number' || job.startedAt >= call.time - CALL_SKEW_MS ? 'foreground' : 'none';
        }
        return 'settled-call';
      }

      /**
       * 这条在跑的任务是不是某次前台 shell 调用留下的（不算活动）。宿主把前台调用也登记成任务
       * （label = 命令），工具调用结算后任务行还要再过一小会儿才结——所以已结算的调用只在结算后的
       * 宽限期内认领；结算超过宽限期还在跑的，是超时后被提升为后台的同一个任务，或之后另起的
       * 同命令后台任务，照常算活动。
       */
      function isForegroundJob(job, calls, backgroundCalls, now) {
        const origin = jobOrigin(job, calls, backgroundCalls);
        if (origin === 'foreground') return true;
        if (origin !== 'settled-call') return false;
        const settled = calls.get(normalizeText(job.label)).time;
        if (typeof settled !== 'number') return true;
        return now - settled < FOREGROUND_GRACE_MS;
      }

      /**
       * 已结算的任务是不是随某次前台调用一起收尾的（不进总结）。和 isForegroundJob 的区别：
       * 没有「结算不久」这一条——历史前台调用的任务早就不跑了，照样算前台；但调用结算之后还继续跑了
       * 超过宽限期的，是超时被提升为后台的同一个任务，算活动。
       */
      function isSettledForegroundJob(job, calls, backgroundCalls) {
        if (jobOrigin(job, calls, backgroundCalls) !== 'settled-call') return false;
        const settled = calls.get(normalizeText(job.label)).time;
        if (typeof settled !== 'number') return true;
        return !(typeof job.finishedAt === 'number' && job.finishedAt - settled >= FOREGROUND_GRACE_MS);
      }

      /** 胶囊里的头像名额：先给运行中，其次已完成，再按创建时间新→旧；展示时已完成的在左。 */
      function pickAvatars(children) {
        const rank = (agent) => (agent.running ? 0 : agent.state === 'done' ? 1 : 2);
        return children
          .map((agent, index) => ({ agent, index }))
          .sort((left, right) => rank(left.agent) - rank(right.agent) || right.agent.createdAt - left.agent.createdAt || left.index - right.index)
          .slice(0, MAX_AVATARS)
          .map((item) => item.agent)
          .sort((left, right) => Number(left.running) - Number(right.running));
      }

      // ------------------------------------------------------------------
      // 本轮明细 / 历史，与活动胶囊的三态
      // ------------------------------------------------------------------

      /** ZCode ConversationBottomDockTransition 的退场时长：旧胶囊退完，新胶囊才进场。 */
      const DOCK_EXIT_MS = 180;

      /** 派发子智能体的工具（对话里的 tool-call 节点）。 */
      const isAgentTool = (name) => name === 'subagent' || name === 'subagent_fork';

      // 活动归「本轮」还是「历史」（ZCode ConversationStatusPanel 的 endedActivities / activitySummaryDismissed 模型）：
      // - 真实输入边界 = 最近一条真实用户消息所在的回合（系统续跑、子智能体唤醒开的回合不推进它）；
      // - 边界之后的回合里派发 / 创建 / 起跑的活动是「本轮」：已结束的进明细，成功 / 失败 / 停止都计数；
      // - 边界之前的已经收进历史：只有成功的子智能体与工作流继续计数（按身份算一次），
      //   后台任务的成功只属于本轮，下一条消息后清零。
      // 全部从会话的持久数据推导（子智能体目录投影 + 对话快照的回合时间线 + 任务名册），不靠页面内存：
      // 刷新、切会话、插件热重载之后总结都还在。

      /** turnAt 的哨兵：早于已加载的最早一个回合——已经滚出对话窗口的历史，算历史。 */
      const BEFORE_HISTORY = 'before';

      /**
       * 某一时刻落在哪个回合里（毫秒时间戳 → 回合号），按对话快照的回合时间线（宿主 ChatSnapshot.timeline）：
       * - 早于已加载的最早一个回合的开始：已经滚出对话窗口的历史 → BEFORE_HISTORY；
       * - 窗口从回合中间开始（最早一个回合没有 turn/start）：更早的分不清 → undefined；
       * - 落在最后一个回合结束之后一拍（任务比回合收尾晚登记）：归最后一个回合。
       * 没有时间线（旧宿主 / 兜底数据）时恒为 undefined。
       */
      function turnAt(turns, time) {
        if (typeof time !== 'number' || !turns.turns) return undefined;
        let last;
        for (const turn of turns.turnOrder) {
          const location = turns.turns.get(turn);
          const start = location?.start?.time;
          if (typeof start !== 'number') return last;
          if (time < start - CALL_SKEW_MS) return last ?? BEFORE_HISTORY;
          last = turn;
          const end = location?.end?.time;
          if (typeof end !== 'number' || time <= end + BACKGROUND_ACK_MS) return turn;
        }
        return last;
      }

      /** 回合是否已经结束：后面已经有了更晚的回合，或者它自己的 turn/end 已到。没有回合信息按「没结束」算。 */
      function turnClosed(turns, turn) {
        if (typeof turn !== 'number' || turns.latest === undefined) return false;
        if (turn < turns.latest) return true;
        return turns.turns?.get(turn)?.status === 'closed';
      }

      /**
       * 把活动分到本轮与历史两侧：
       * - agents / runs / jobs：本轮已结束的子智能体 / 工作流运行 / 后台任务（明细与计数都用）；
       * - archiveAgents / archiveRuns：更早成功的子智能体与工作流（只计数、不列明细）；
       * - archived：历史里有已结束的子智能体 / 工作流（不论成败）——它们还有目录可看；
       * - runningRuns：还在跑的工作流运行（点亮 live）。
       * 子智能体的回合：有派发调用的按最近一次派发算（同名续接复用同一个子会话，重新执行要回到本轮明细，
       * ZCode「同一 child 重新执行且 endedAt > dismissed.at」），否则按目录里的创建时间落进哪个回合。
       * 没进目录的派发（派发即失败：回执 isError、没有子会话）单独记一条，失败 / 被中断分别算失败 / 停止。
       */
      function scopeActivity({ turns, toolRuns, workflowRuns, children, settledJobs, sessionId, projections }) {
        const boundary = turns.boundary;
        const inBatch = (turn) => (turn === undefined || boundary === undefined ? true : turn === BEFORE_HISTORY ? false : turn >= boundary);
        const agents = [];
        const runs = [];
        const jobs = [];
        const archiveAgents = [];
        const archiveRuns = [];
        let archived = false;
        let runningRuns = 0;
        const dispatchTurn = new Map();
        // 没进目录的派发（派发即失败）也占一个名额，总数里要算上。
        let anonymous = 0;
        for (const run of toolRuns) {
          if (!run.agent) continue;
          const childId = resolveChildId({ meta: run.meta }, run.argName || run.receiptName, sessionId, projections);
          if (childId) {
            if (typeof run.turn === 'number') dispatchTurn.set(childId, Math.max(dispatchTurn.get(childId) ?? run.turn, run.turn));
            continue;
          }
          if (run.running || !inBatch(run.turn)) continue;
          const state = run.failed ? (run.interrupted ? 'ended' : 'failed') : turnClosed(turns, run.turn) ? 'done' : 'idle';
          if (state === 'idle') continue;
          anonymous += 1;
          agents.push({
            id: 'call:' + run.id,
            label: run.argName || run.receiptName || run.name,
            mode: undefined,
            external: false,
            createdAt: run.callTime || 0,
            timing: undefined,
            state,
            running: false,
            anonymous: true,
          });
        }
        for (const child of children) {
          const turn = dispatchTurn.get(child.id) ?? turnAt(turns, child.createdAt);
          if (inBatch(turn)) {
            if (child.running) continue;
            // 结局未知（子会话摘要还没到）且回合没结束：多半是刚派发还没起跑，不算已结束。
            if (child.state === 'idle' && !turnClosed(turns, turn)) continue;
            // 回合都结束了还不知道结局：按成功算（不因为摘要没到就少数一个）。
            agents.push(child.state === 'idle' ? { ...child, state: 'done' } : child);
          } else if (child.state === 'done') archiveAgents.push(child);
          else if (child.state !== 'idle') archived = true;
        }
        for (const run of workflowRuns) {
          if (inBatch(run.turn)) {
            if (run.status === 'running') runningRuns += 1;
            else runs.push(run);
          } else if (run.status === 'completed') archiveRuns.push(run);
          else if (run.status !== 'running') archived = true;
        }
        for (const job of settledJobs) if (inBatch(turnAt(turns, job.startedAt))) jobs.push(job);
        if (archiveAgents.length > 0 || archiveRuns.length > 0) archived = true;
        // 一共发生过多少条活动（成败都算，含还在跑的子智能体、工作流运行、后台任务），给「已完成 N / T」当分母。
        const total = children.length + workflowRuns.length + settledJobs.length + anonymous;
        return { agents, runs, jobs, archiveAgents, archiveRuns, archived, runningRuns, total };
      }

      // 结束态 → ZCode 的 ActivityResult；未知状态按「已停止」计，不默认当成功。
      const JOB_RESULT = { completed: 'completed', killed: 'stopped', failed: 'failed' };
      const WORKFLOW_RESULT = { completed: 'completed', cancelled: 'stopped', failed: 'failed', interrupted: 'stopped' };

      /** 子智能体的结局 → ZCode ActivityResult：正常收尾 completed、没正常收尾 stopped、派发失败 failed。 */
      const agentResult = (agent) => (agent.state === 'done' ? 'completed' : agent.state === 'failed' ? 'failed' : 'stopped');

      /**
       * 活动胶囊该画哪一态（ZCode ConversationStatusPanel 的文案优先级：活跃中 > 失败 > 已完成）：
       * - live    有在跑的子智能体 / 后台任务 / 工作流 →「活跃中 N」，N = 在跑的条数；
       * - summary 全部停下（活动一停总结就出现，不等回合收尾）：
       *             本轮有失败 →「失败 N」；
       *             否则成功数（本轮成功的 + 更早成功的子智能体与工作流）> 0 →「已完成 N」；
       *               其中有没成功的（失败、被停、还在跑）→「已完成 N / T」，T 是活动总数，和会话头的子智能体数对得上；
       *             本轮只有被停掉的 →「已停止 N」；
       *             只剩历史目录（更早跑过的子智能体 / 工作流）→「已完成 0」，不回退成「活跃」；
       * - none    什么都没有：不画。
       * 运行中的命令（根工具调用）既不点亮胶囊也不进总结：胶囊会出会退，每跑一条命令就
       * 弹上来再沉下去，整个回合都在闪；命令留在命令目录里，胶囊在时从浮层进。
       * 计数沿用 ZCode 的 activityCount：失败数优先、否则成功数；只有被停掉的项时数停止项。
       */
      function deriveActivity({ agents, liveJobs, scope, canNavigate }) {
        const running = agents.filter((agent) => agent.running);
        const liveCount = running.length + liveJobs.length + scope.runningRuns;
        const results = [
          ...scope.agents.map(agentResult),
          ...scope.jobs.map((job) => JOB_RESULT[job.status] ?? 'stopped'),
          ...scope.runs.map((run) => WORKFLOW_RESULT[run.status] ?? 'stopped'),
        ];
        const failedCount = results.filter((result) => result === 'failed').length;
        const stoppedCount = results.filter((result) => result === 'stopped').length;
        // 成功数 = 本轮成功的 + 更早成功的子智能体与工作流（后台任务的成功只属于本轮）。
        const completedCount = results.length - failedCount - stoppedCount + scope.archiveAgents.length + scope.archiveRuns.length;
        const turn = {
          endedAgents: scope.agents,
          endedJobs: scope.jobs,
          endedRuns: scope.runs,
          archiveAgents: scope.archiveAgents,
          archiveRuns: scope.archiveRuns,
          failedCount,
          completedCount,
        };
        if (liveCount > 0) return { mode: 'live', label: 'activity.running', count: liveCount, avatars: running, ...turn };
        const avatars = pickAvatars(scope.agents.concat(scope.archiveAgents));
        if (failedCount > 0) return { mode: 'summary', label: 'activity.failed', count: failedCount, avatars, ...turn };
        // 有没成功的（失败、被停、还在跑）时带上总数：胶囊显示「已完成 N / T」，和会话头的「T 个子智能体」对得上；全都成功就不带，保持干净。
        const total = scope.total > completedCount ? scope.total : undefined;
        if (completedCount > 0) return { mode: 'summary', label: 'activity.completed', count: completedCount, total, avatars, ...turn };
        if (stoppedCount > 0) return { mode: 'summary', label: 'activity.stopped', count: stoppedCount, avatars, ...turn };
        // 只剩历史目录（ZCode hasHistoryEntry）：已完成 0。没有可打开的目录（仅终端历史）就不画。
        if (scope.archived && canNavigate) return { mode: 'summary', label: 'activity.completed', count: 0, avatars, ...turn };
        return { mode: 'none', label: null, count: 0, avatars: EMPTY, ...turn };
      }

      function reducedMotion() {
        return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      }

      /**
       * 出场 / 退场编排（ZCode AnimatePresence mode="sync" 的最小等价）：
       * `target` 是此刻该显示的 key（null = 什么都不显示）。key 变化时旧内容先播退场，
       * 退场结束新内容再播入场——两者不同帧出现，行高不跳；从空到有直接进场。
       * `build(key)` 给出该 key 的属性；退场期间沿用最后一帧好内容的属性（只把 `open` 关掉，
       * 浮层没有锚点可依），且整块 inert（不可点、读屏忽略）。
       */
      function Presence({ target, exitMs, component, build }) {
        // 初次挂载不播入场（ZCode AnimatePresence initial={false}）：页面加载 / 切会话时已经有的总结
        // 直接就位；只有之后的状态切换（live → summary、none → live …）才走出入场动画。
        const [view, setView] = useState(() => ({ key: target, phase: 'idle' }));
        const latest = useRef(target);
        latest.current = target;
        const frozen = useRef(null);
        // 只在「它还是当前目标、且不在退场」时刷新内容：目标已经变走的那一帧不能再用新数据
        // 画旧胶囊（否则会先闪一帧「活跃中 0」再沉下去），退场放的永远是最后一帧好内容。
        if (target === view.key && view.phase !== 'exit') frozen.current = build(view.key);
        useEffect(() => {
          if (target === view.key) {
            // 退场途中目标又变回来：撤销退场。
            if (view.phase === 'exit') setView({ key: view.key, phase: 'idle' });
            return undefined;
          }
          if (view.key === null) {
            setView({ key: target, phase: target === null ? 'idle' : 'enter' });
            return undefined;
          }
          if (view.phase !== 'exit') {
            setView({ key: view.key, phase: 'exit' });
            return undefined;
          }
          const wait = reducedMotion() ? 0 : exitMs;
          const timer = setTimeout(() => {
            setView({ key: latest.current, phase: latest.current === null ? 'idle' : 'enter' });
          }, wait);
          return () => clearTimeout(timer);
        }, [target, view.key, view.phase, exitMs]);
        if (view.key === null) return null;
        const phase = view.phase;
        const exiting = phase === 'exit' || target !== view.key;
        return h(
          'div',
          {
            className: cls('dsc-capsule-wrap dsc-presence'),
            'data-phase': phase,
            'data-presence': view.key,
            inert: phase === 'exit' ? '' : undefined,
            'aria-hidden': phase === 'exit' ? 'true' : undefined,
          },
          h(component, { key: view.key, ...frozen.current, open: exiting ? false : frozen.current?.open }),
        );
      }

      // ------------------------------------------------------------------
      // 选择器（保持引用稳定，避免对话流式更新时无谓重渲染）
      // ------------------------------------------------------------------

      const selectProjections = (state) => state?.projectionsBySession;
      const selectById = (state) => state?.byId;
      const selectSelf = (value) => value;
      const runCache = typeof WeakMap === 'function' ? new WeakMap() : null;

      /** 对话快照里的 workflow-run 节点（ui-workflow-run 折叠出的运行记录）。按快照身份缓存。 */
      function selectWorkflowRuns(value) {
        let chat;
        try {
          chat = value?.views?.get?.('chat');
        } catch (error) {
          chat = undefined;
        }
        if (!chat || typeof chat !== 'object') return EMPTY;
        const cached = runCache?.get(chat);
        if (cached) return cached;
        const order = Array.isArray(chat.order) ? chat.order : EMPTY;
        const nodes = chat.nodes;
        let runs = EMPTY;
        if (nodes && typeof nodes.get === 'function') {
          for (const key of order) {
            const node = nodes.get(key);
            if (node?.kind === 'workflow-run' && node.data) {
              if (runs === EMPTY) runs = [];
              // 带上节点 key 与所属回合：回合决定它归本轮明细还是历史（见 scopeActivity）。
              runs.push({ ...node.data, ...(node.id !== undefined ? { id: node.id } : {}), key, turn: turnOf(node) });
            }
          }
        }
        runCache?.set(chat, runs);
        return runs;
      }

      const toolCache = typeof WeakMap === 'function' ? new WeakMap() : null;

      /**
       * 根工具调用的展示行：{ id, name, running, detail, … }。容错读取，形状不稳就降级为空。
       * 另带回合归属与派发回执（turn / agent / argName / receiptName / meta / failed / interrupted），
       * 给 scopeActivity 把 subagent / subagent_fork 的调用归进本轮明细。
       */
      function toolRowOf(key, node, root) {
        if (!root || typeof root !== 'object') return null;
        const running = root.kind !== 'tool-result';
        const call = root.call && typeof root.call === 'object' ? root.call : root;
        const name = typeof call.name === 'string' && call.name !== '' ? call.name : 'tool';
        let raw = typeof call.argsRaw === 'string' ? call.argsRaw : (typeof call.arguments === 'string' ? call.arguments : '');
        let detail = '';
        let background = false;
        let argName = '';
        if (raw !== '') {
          try {
            const parsed = JSON.parse(raw);
            if (typeof parsed === 'string') detail = parsed;
            else if (parsed && typeof parsed === 'object') {
              // run_in_background: true 的调用立刻返回任务 id，任务此后在后台跑（宿主同款判定 isBackgroundShellCall）。
              background = parsed.run_in_background === true;
              if (typeof parsed.name === 'string') argName = parsed.name.trim();
              const hit = parsed.command ?? parsed.cmd ?? parsed.prompt ?? parsed.description ?? parsed.path ?? parsed.file_path ?? parsed.pattern ?? parsed.query;
              if (typeof hit === 'string') detail = hit;
              else if (parsed.arguments && typeof parsed.arguments === 'object') {
                const inner = parsed.arguments.command ?? parsed.arguments.prompt;
                if (typeof inner === 'string') detail = inner;
              }
            }
          } catch (error) {
            detail = raw;
          }
        }
        const command = detail.replace(/\s+/g, ' ').trim();
        // command 保留全文：任务名册里前台 shell 调用的任务 label 就是这条命令，用来把它从活动里剔除。
        // time：这一阶段的起始时刻——开着的调用是它的起跑时刻，已结算是结果的落地时刻
        // （见 isForegroundJob / isSettledForegroundJob）。
        const time = typeof root.time === 'number' ? root.time : (typeof root.callTime === 'number' ? root.callTime : undefined);
        const failed = root.kind === 'tool-result' && root.isError === true;
        return {
          id: String(key),
          name,
          running,
          detail: command.slice(0, 90),
          command,
          time,
          background,
          turn: turnOf(node, root),
          agent: isAgentTool(name),
          argName,
          receiptName: root.meta && typeof root.meta === 'object' && typeof root.meta.name === 'string' ? root.meta.name : '',
          meta: root.meta,
          failed,
          interrupted: failed && Boolean(root.error) && root.error.code === 'interrupted',
          callTime: typeof root.callTime === 'number' ? root.callTime : time,
        };
      }

      /** 对话快照里的根工具调用（运行命令）：运行中 + 已完成的按时间顺序。按快照身份缓存。 */
      function selectToolRuns(value) {
        let chat;
        try {
          chat = value?.views?.get?.('chat');
        } catch (error) {
          chat = undefined;
        }
        if (!chat || typeof chat !== 'object') return EMPTY;
        const cached = toolCache?.get(chat);
        if (cached) return cached;
        const order = Array.isArray(chat.order) ? chat.order : EMPTY;
        const nodes = chat.nodes;
        let runs = EMPTY;
        if (nodes && typeof nodes.get === 'function') {
          for (const key of order) {
            const node = nodes.get(key);
            if (node?.kind !== 'tool-call' || !node.data?.root) continue;
            const row = toolRowOf(key, node, node.data.root);
            if (row !== null) {
              if (runs === EMPTY) runs = [];
              runs.push(row);
            }
          }
        }
        toolCache?.set(chat, runs);
        return runs;
      }

      /** 节点所属的回合：优先节点自带的 Location（宿主 chatNode），其次运行中工具块自带的 turn。都没有 → undefined。 */
      function turnOf(node, root) {
        const location = node?.location;
        if (location && (location.kind === 'step' || location.kind === 'turn') && typeof location.turn?.turn === 'number') return location.turn.turn;
        return typeof root?.turn === 'number' ? root.turn : undefined;
      }

      const turnsCache = typeof WeakMap === 'function' ? new WeakMap() : null;
      const EMPTY_TURNS = { turnOrder: EMPTY, turns: null, latest: undefined, boundary: undefined };

      /**
       * 对话快照的回合信息（宿主 ChatSnapshot.timeline + 最近一条真实用户消息所在的回合），按快照身份缓存：
       * - turnOrder / turns：已加载的回合（升序）与各自的位置（turn/start、turn/end 事件与 status）；
       * - latest：最后一个回合；
       * - boundary：最近一条真实用户消息（节点 kind === 'user'）所属的回合——ZCode 的「真实输入被接纳」
       *   边界，见 scopeActivity。对话窗口从回合中间开始、找不到用户消息时为 undefined（一切都算本轮）。
       * 旧宿主 / 兜底数据没有这些字段时为空。
       */
      function selectTurns(value) {
        let chat;
        try {
          chat = value?.views?.get?.('chat');
        } catch (error) {
          chat = undefined;
        }
        if (!chat || typeof chat !== 'object') return EMPTY_TURNS;
        const cached = turnsCache?.get(chat);
        if (cached) return cached;
        const raw = chat.timeline;
        const turnOrder = raw && Array.isArray(raw.turnOrder) ? raw.turnOrder : EMPTY;
        const turns = raw && raw.turns && typeof raw.turns.get === 'function' ? raw.turns : null;
        let boundary;
        const order = Array.isArray(chat.order) ? chat.order : EMPTY;
        const nodes = chat.nodes;
        if (nodes && typeof nodes.get === 'function') {
          for (let index = order.length - 1; index >= 0; index--) {
            const node = nodes.get(order[index]);
            if (node?.kind === 'user') {
              boundary = turnOf(node);
              break;
            }
          }
        }
        const out = { turnOrder, turns, latest: turnOrder.length > 0 ? turnOrder[turnOrder.length - 1] : undefined, boundary };
        turnsCache?.set(chat, out);
        return out;
      }

      const NOOP_SUBSCRIBE = () => () => {};

      /** 当前会话的后台任务行；jobs 服务缺席时恒为空数组（hook 调用顺序保持不变）。 */
      function useJobRows(service, sessionId) {
        const source = service?.state && typeof service.state.getSnapshot === 'function' ? service.state : null;
        // subscribe / getSnapshot 是依赖 `this` 的方法，必须包成闭包再交给 useSyncExternalStore；
        // 直接传方法引用会在调用时丢失 `this`（"Cannot read properties of undefined"）。
        const subscribe = useCallback((listener) => source.subscribe(listener), [source]);
        const getRows = useCallback(() => source.getSnapshot().rows[sessionId], [source, sessionId]);
        const rows = React.useSyncExternalStore(
          source ? subscribe : NOOP_SUBSCRIBE,
          source
            ? () => {
                try {
                  const list = getRows();
                  return Array.isArray(list) ? list : EMPTY;
                } catch (error) {
                  return EMPTY;
                }
              }
            : () => EMPTY,
        );
        useEffect(() => {
          if (service && typeof service.watchRows === 'function') return service.watchRows(sessionId);
          return undefined;
        }, [service, sessionId]);
        return rows;
      }

      /** 每秒走表，仅在 `active` 时运行。 */
      function useTicker(active) {
        const [now, setNow] = useState(() => Date.now());
        useEffect(() => {
          if (!active) return undefined;
          setNow(Date.now());
          const timer = setInterval(() => setNow(Date.now()), 1000);
          return () => clearInterval(timer);
        }, [active]);
        return now;
      }

      /** 置位后 `timeout` 毫秒自动复位的标记。 */
      function useTransientFlag(timeout) {
        const [on, setOn] = useState(false);
        useEffect(() => {
          if (!on) return undefined;
          const timer = setTimeout(() => setOn(false), timeout);
          return () => clearTimeout(timer);
        }, [on, timeout]);
        return [on, setOn];
      }

      // ------------------------------------------------------------------
      // 定位兜底：浏览器不支持 CSS 锚点定位时的最小 JS 实现
      // （测量锚点与面板矩形，跟随滚动 / 缩放，约束在视口内）。
      // ------------------------------------------------------------------

      /**
       * 浮层定位：面板水平居中在触发器上方，底边离触发器 8px，约束在视口内。
       * 位置直接写进面板的 style，不经 React 状态——内容变高、触发器移动的那一帧就位。经状态再渲染会
       * 晚一帧：那一帧先按旧 top 画出新高度，底边脱开触发器再跳回（逐帧采样能采到，用户看到的就是「震一下」）。
       * 水平方向（`freeze`，面板打开期间恒为 true）钉住不动，只有锚点真正平移才跟着走。
       *   锚点自己变宽变窄不算平移：取 `align` 指定的那条稳定参考边的位移——
       *   'center' 居中的胶囊（文字变长时两边对称外扩，中点不动）；
       *   'right'  贴右的模型触发器（宿主把它钉在发送按钮左边，文字变长只向左长，右沿不动）。
       *   于是换模型、提交 busy 都不会让已打开的面板左右挪动，窗口缩放把 composer 挪走时它又跟得上。
       *   窗口变窄时仍夹回视口内。垂直方向始终跟随：内容变高（切到目录视图、展开分支）时底边仍贴着触发器，
       *   不会往下盖住胶囊和输入框。面板宽度在首次落位时钉住，内容增删不再改变盒子宽度。
       */
      function useAnchoredPosition({ open, anchorRef, panelRef, enabled, freeze, align }) {
        // 首次落位完成前面板是 visibility:hidden（位置未知时不能画，聚焦也无效）。
        const [placed, setPlaced] = useState(false);
        useLayoutEffect(() => {
          if (!open || !enabled) {
            setPlaced(false);
            return undefined;
          }
          let frozenLeft = null;
          let previous = null;
          let pinnedWidth = null;
          let lastLeft = null;
          let lastTop = null;
          let lastMaxHeight = null;
          let styledPanel = null;
          let settled = false;
          let frame = 0;
          let idleFrames = 0;
          let lastMetrics = null;
          const place = () => {
            const anchorEl = anchorRef.current;
            const panel = panelRef.current;
            if (!anchorEl || !panel) return false;
            styledPanel = panel;
            const anchor = anchorEl.getBoundingClientRect();
            const dockEl = typeof anchorEl.closest === 'function' ? anchorEl.closest('[data-composer-dock]') : null;
            const dockRect = dockEl ? dockEl.getBoundingClientRect() : null;
            // 位于折行 composer dock（如 480px 窄屏双行 HUD）内时，取 dock 顶边与锚点顶边较小值，
            // 确保第二行触发器的弹层完整落在整块 dock 上方、不腰斩第一行胶囊。
            const baseTop = dockRect && dockRect.height > 0 ? Math.min(anchor.top, dockRect.top) : anchor.top;
            const margin = 12;
            const topMargin = 8;
            // 按上方可用空间动态收紧 maxHeight，防止矮视口下弹层滑下遮盖触发器。
            const availableHeight = Math.max(48, Math.floor(baseTop - topMargin - 8));
            const nextMaxHeight = 'min(60dvh, calc(100dvh - 128px), ' + availableHeight + 'px)';
            if (nextMaxHeight !== lastMaxHeight) {
              panel.style.maxHeight = nextMaxHeight;
              lastMaxHeight = nextMaxHeight;
            }
            const box = panel.getBoundingClientRect();
            // 首次落位钉住 fit-content 的自然宽度；仅在 box.width > 0 时锁定，防止 0px 锁死。
            if (pinnedWidth === null && box.width > 0) {
              pinnedWidth = box.width;
              panel.style.width = pinnedWidth + 'px';
            }
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const limit = vw - margin - box.width;
            if (!freeze || frozenLeft === null) {
              frozenLeft = anchor.left + anchor.width / 2 - box.width / 2;
            } else if (previous) {
              // 只跟平移：参考边在相邻两帧之间的位移。
              if (align === 'right') frozenLeft += anchor.right - previous.right;
              else if (align === 'left') frozenLeft += anchor.left - previous.left;
              else frozenLeft += (anchor.left - previous.left + anchor.right - previous.right) / 2;
            }
            previous = anchor;
            // 冻结的是「当时算好的位置」；窗口变窄时仍要夹回视口内，不能停在视口外面。
            const left = Math.max(margin, Math.min(frozenLeft, limit));
            const top = Math.max(topMargin, baseTop - 8 - box.height);
            if (left !== lastLeft) {
              panel.style.left = left + 'px';
              lastLeft = left;
            }
            if (top !== lastTop) {
              panel.style.top = top + 'px';
              lastTop = top;
            }
            if (!settled) {
              settled = true;
              setPlaced(true);
            }
            const changed = !lastMetrics
              || lastMetrics[0] !== anchor.left
              || lastMetrics[1] !== anchor.top
              || lastMetrics[2] !== anchor.right
              || lastMetrics[3] !== anchor.bottom
              || lastMetrics[4] !== baseTop
              || lastMetrics[5] !== box.width
              || lastMetrics[6] !== box.height
              || lastMetrics[7] !== vw
              || lastMetrics[8] !== vh;
            lastMetrics = [anchor.left, anchor.top, anchor.right, anchor.bottom, baseTop, box.width, box.height, vw, vh];
            return changed;
          };
          const track = () => {
            frame = 0;
            const moved = place();
            idleFrames = moved ? 0 : idleFrames + 1;
            // 连续 20 帧位置与尺寸零变化后休眠 rAF，避免空闲帧持续同步布局；
            // 任何 DOM/尺寸/滚动/缩放/动画变化立刻重新落位并唤醒追踪。
            if (idleFrames < 20) frame = requestAnimationFrame(track);
          };
          const ensureLoop = () => {
            idleFrames = 0;
            if (!frame) frame = requestAnimationFrame(track);
          };
          const wake = () => {
            place();
            ensureLoop();
          };
          place();
          ensureLoop();
          // 内容增删改面板高度或锚点/dock 缩放：ResizeObserver 在绘制前就重新落位，不闪。
          const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(wake) : null;
          if (resizeObserver) {
            if (panelRef.current) resizeObserver.observe(panelRef.current);
            if (anchorRef.current) resizeObserver.observe(anchorRef.current);
            const dockEl = anchorRef.current && typeof anchorRef.current.closest === 'function'
              ? anchorRef.current.closest('[data-composer-dock]')
              : null;
            if (dockEl) resizeObserver.observe(dockEl);
          }
          // 触发器平移（输入区上方插行、body padding 或容器样式改变）不改变触发器尺寸：
          // MutationObserver 在微任务里先于下一帧 rAF 落位并唤醒追踪，忽略面板自身 style 写回。
          const mutationObserver = typeof MutationObserver === 'function' && document.body
            ? new MutationObserver((mutations) => {
                const panel = panelRef.current;
                const relevant = mutations.some((m) => {
                  if (m.type === 'attributes') {
                    if (m.target === panel && m.attributeName === 'style') return false;
                    if (m.target && m.target.classList && m.target.classList.contains('dsc-face')) return false;
                  }
                  return true;
                });
                if (relevant) wake();
              })
            : null;
          if (mutationObserver && document.body) {
            mutationObserver.observe(document.body, { childList: true, subtree: true, attributes: true });
          }
          window.addEventListener('resize', wake, { passive: true });
          window.addEventListener('scroll', wake, { capture: true, passive: true });
          document.addEventListener('animationstart', ensureLoop, true);
          document.addEventListener('transitionstart', ensureLoop, true);
          return () => {
            if (frame) cancelAnimationFrame(frame);
            if (resizeObserver) resizeObserver.disconnect();
            if (mutationObserver) mutationObserver.disconnect();
            window.removeEventListener('resize', wake);
            window.removeEventListener('scroll', wake, true);
            document.removeEventListener('animationstart', ensureLoop, true);
            document.removeEventListener('transitionstart', ensureLoop, true);
            const target = panelRef.current || styledPanel;
            if (target) {
              target.style.width = '';
              target.style.maxHeight = '';
            }
          };
        }, [open, enabled, anchorRef, panelRef, freeze, align]);
        return placed;
      }

      // ------------------------------------------------------------------
      // 图标与头像
      // ------------------------------------------------------------------

      function svg(props, children) {
        return h('svg', { viewBox: '0 0 16 16', width: 16, height: 16, 'aria-hidden': true, focusable: false, ...props }, children);
      }

      const STROKE = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' };

      const ICON = {
        /** 设置齿轮（Visor 设置弹窗入口）。 */
        settings() {
          return svg({ ...STROKE }, [
            h('circle', { key: 'c', cx: 8, cy: 8, r: 2.3 }),
            h('path', { key: 'p', d: 'M8 2.2v1.3M8 12.5v1.3M2.2 8h1.3M12.5 8h1.3M3.9 3.9l.9.9M11.2 11.2l.9.9M12.1 3.9l-.9.9M4.8 11.2l-.9.9' }),
          ]);
        },
        /** 清单（待办胶囊图标）。 */
        checks() {
          return svg({ ...STROKE }, [
            h('path', { key: 'a', d: 'M2.5 4.2l1.2 1.2 2.3-2.4' }),
            h('path', { key: 'b', d: 'M2.5 11.2l1.2 1.2 2.3-2.4' }),
            h('path', { key: 'c', d: 'M8.6 4.6h4.9' }),
            h('path', { key: 'd', d: 'M8.6 11.6h4.9' }),
          ]);
        },
        /** 圆圈对勾（待办全部完成）。 */
        done(props) {
          return svg({ ...STROKE, ...props }, [
            h('circle', { key: 'c', cx: 8, cy: 8, r: 6.1 }),
            h('path', { key: 'p', d: 'M5.2 8.1l1.9 1.9 3.7-3.9' }),
          ]);
        },
        /** 活动波形（只有后台任务、没有子智能体时的图标）。 */
        pulse() {
          return svg({ ...STROKE }, [h('path', { key: 'p', d: 'M1.8 8.4h2.9l1.7-4.4 2.6 8 1.9-4.2 1 1.2h2.3' })]);
        },
        /** 芯片（模型选择座位）。 */
        /** 循环箭头（刷新页面）。 */
        terminal() {
          return svg({ ...STROKE }, [
            h('rect', { key: 'r', x: 2, y: 3, width: 12, height: 10, rx: 2 }),
            h('path', { key: 'a', d: 'M4.8 6.4l2.1 1.7-2.1 1.7' }),
            h('path', { key: 'b', d: 'M8.6 10.2h2.7' }),
          ]);
        },
        workflow() {
          return svg({ ...STROKE }, [
            h('circle', { key: 'a', cx: 4, cy: 4, r: 2.1 }),
            h('circle', { key: 'b', cx: 4, cy: 12, r: 2.1 }),
            h('circle', { key: 'c', cx: 12, cy: 8, r: 2.1 }),
            h('path', { key: 'd', d: 'M5.8 5l4.4 2.2M5.8 11l4.4-2.2' }),
          ]);
        },
        chevronRight() {
          return svg({ ...STROKE }, [h('path', { key: 'p', d: 'M6 3.8L10.2 8 6 12.2' })]);
        },
        chevronLeft() {
          return svg({ ...STROKE }, [h('path', { key: 'p', d: 'M10 3.8L5.8 8 10 12.2' })]);
        },
        chevronDown() {
          return svg({ ...STROKE }, [h('path', { key: 'p', d: 'M3.8 6L8 10.2 12.2 6' })]);
        },
        stop() {
          return svg({ width: 12, height: 12 }, [h('rect', { key: 'r', x: 3, y: 3, width: 10, height: 10, rx: 2.5, fill: 'currentColor' })]);
        },
        /** 刷新（额度面板）：缺口在右上，箭头指向缺口。 */
        refresh() {
          return svg({ ...STROKE }, [
            h('path', { key: 'a', d: 'M14 8a6 6 0 1 1-6-6c1.68 0 3.29.67 4.49 1.83L14 5.33' }),
            h('path', { key: 'b', d: 'M14 2v3.33h-3.33' }),
          ]);
        },
      };

      /** 外链角标（额度面板的「打开官方用量页」）。 */
      const EXTLINK_ICON = h('svg', { viewBox: '0 0 16 16', width: 12, height: 12, 'aria-hidden': true, focusable: false, ...STROKE }, [
        h('path', { key: 'a', d: 'M6.8 3.5H4.4a1.9 1.9 0 0 0-1.9 1.9v6.2a1.9 1.9 0 0 0 1.9 1.9h6.2a1.9 1.9 0 0 0 1.9-1.9V9.2' }),
        h('path', { key: 'b', d: 'M9.4 2.5h4.1v4.1M13.2 2.8 7.6 8.4' }),
      ]);

      function todoGlyph(status) {
        if (status === 'completed') {
          return svg({}, [
            h('circle', { key: 'c', cx: 8, cy: 8, r: 6.6, fill: 'currentColor' }),
            h('path', {
              key: 'p',
              d: 'M4.9 8.2l2 2 3.2-3.4',
              fill: 'none',
              stroke: 'var(--dsw-alias-label-on-accent,#fff)',
              strokeWidth: 1.5,
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
            }),
          ]);
        }
        // 进行中：宿主同款的旋转弧线（业务蓝），比原来的实心三角柔和；
        // prefers-reduced-motion 下退化为静态圆弧（见 .dsc-todo-spin 规则）。
        if (status === 'in_progress') {
          return svg({ className: 'dsc-todo-spin' }, [
            h('circle', { key: 'track', cx: 8, cy: 8, r: 5.4, fill: 'none', stroke: 'currentColor', strokeOpacity: 0.25, strokeWidth: 2 }),
            h('path', {
              key: 'arc',
              d: 'M8 2.6a5.4 5.4 0 0 1 5.4 5.4',
              fill: 'none',
              stroke: 'var(--dsw-alias-state-business-primary)',
              strokeWidth: 2,
              strokeLinecap: 'round',
            }),
          ]);
        }
        return svg({}, [h('circle', { key: 'c', cx: 8, cy: 8, r: 4.4, fill: 'none', stroke: 'currentColor', strokeWidth: 1.4 })]);
      }

      function statusGlyph(status) {
        const className = status === 'completed' ? 'dsc-glyph dsc-glyph--success' : status === 'in_progress' ? 'dsc-glyph dsc-glyph--strong dsc-glyph--spin' : 'dsc-glyph';
        return h('span', { className }, todoGlyph(status));
      }

      // 九色板沿用 ZCode 的子智能体头像配色；按名字散列取色，同名恒同色。
      const FACE_COLORS = ['#54B9A6', '#F19D38', '#6464EF', '#885CF5', '#3C82F6', '#ED712E', '#EB4699', '#5BC67A', '#EA4045'];

      function nameHash(name) {
        let hash = 0;
        for (const char of String(name ?? '')) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
        return hash;
      }

      /**
       * 头像取色键：必须用每个子智能体**独有**的键（子会话 id），不能用目录里的通用
       * label——DSH 给每个子代理的 label 都是同一个通用名，用它散列会让所有头像挤进
       * 同一种颜色。缺失 id 时退回标题，再退回显示名。
       */
      function agentColorKey(agent) {
        return (agent && (agent.id || agent.title || agent.label)) || '';
      }

      // ------------------------------------------------------------------
      // 瓦片脸（ZCode WorkflowAgentFace + workflow-face-motion 移植）
      // 状态定义基础表情；随机动作只改 SVG 的 data 属性与 CSS 变量，不走 React 重渲染。
      //   scanning 运行中：眨眼 → 左右巡视 → 偶尔换表情（focused / confused，至少隔两轮基础动作）
      //   waiting  等待中：三点波浪
      // 完成 / 结束 / 派发失败态带徽标，原版里 motionPaused 静止，这里同样只保留基础表情。
      // ------------------------------------------------------------------

      const FACE_BASE = { waiting: 'dots', scanning: 'pill' };
      const FACE_SPECIAL = { waiting: [], scanning: ['focused', 'confused'] };

      /** 一张脸同一时刻只有一个待执行计时器（原版注释：DOM 动作不触发整个工作流的 React 重渲染）。 */
      function startFaceMotion(face, state) {
        const media = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : undefined;
        let timer;
        let visible = true;
        let rounds = 0;
        let lookingLeft = false;
        let previous;
        const random = (min, max) => min + Math.random() * (max - min);
        const later = (delay, action) => {
          timer = setTimeout(action, delay);
        };
        const motion = (value) => {
          face.dataset.motion = value;
        };
        const base = () => {
          face.dataset.expression = FACE_BASE[state];
          motion('idle');
          face.style.setProperty('--dsc-face-x', '0px');
          face.style.setProperty('--dsc-face-y', '0px');
        };
        const pause = () => {
          motion('idle');
          later(state === 'waiting' ? random(1500, 3000) : random(1000, 2000), cycle);
        };
        // 闭眼时换轮廓，避免从圆眼直接跳到斜切眼；返回基础表情也使用同样的过渡。
        const morph = (expression, next) => {
          motion('morph');
          later(80, () => {
            face.dataset.expression = expression;
            later(100, () => {
              motion('idle');
              next();
            });
          });
        };
        const maybeExpression = () => {
          rounds += 1;
          if (rounds < 2 || Math.random() >= 0.45) {
            pause();
            return;
          }
          const choices = FACE_SPECIAL[state].filter((item) => item !== previous);
          // 只有一种偶发表情的结果态也要经过两轮基础动作，不能连续换脸。
          const pool = choices.length ? choices : FACE_SPECIAL[state];
          const expression = pool[Math.floor(Math.random() * pool.length)];
          previous = expression;
          rounds = 0;
          const hold = expression === 'confused' ? random(2200, 3800) : random(800, 1800);
          morph(expression, () => later(hold, () => morph(FACE_BASE[state], pause)));
        };
        const glance = () => {
          motion('glance');
          // 平移要换到脸的另一侧；旧的 ±0.65 微移只像眼睛抖动，看不出左右驻留。
          lookingLeft = !lookingLeft;
          face.style.setProperty('--dsc-face-x', lookingLeft ? '-4px' : '0px');
          later(360, maybeExpression);
        };
        function cycle() {
          if (state === 'waiting') {
            motion('dots-wave');
            later(900, pause);
            return;
          }
          const blinks = Math.random() < 0.5 ? 2 : 3;
          const duration = random(200, 260);
          face.style.setProperty('--dsc-face-blinks', String(blinks));
          face.style.setProperty('--dsc-face-blink-time', duration + 'ms');
          motion('blink');
          later(duration * blinks, glance);
        }
        const restart = () => {
          clearTimeout(timer);
          timer = undefined;
          rounds = 0;
          lookingLeft = false;
          base();
          if (!document.hidden && !media?.matches && visible) later(random(1200, 2800), cycle);
        };
        const observer = typeof IntersectionObserver === 'undefined'
          ? undefined
          : new IntersectionObserver((entries) => {
              const next = entries[0]?.isIntersecting ?? true;
              if (next !== visible) {
                visible = next;
                restart();
              }
            });
        observer?.observe(face);
        document.addEventListener('visibilitychange', restart);
        media?.addEventListener?.('change', restart);
        restart();
        return () => {
          clearTimeout(timer);
          observer?.disconnect();
          document.removeEventListener('visibilitychange', restart);
          media?.removeEventListener?.('change', restart);
          base();
        };
      }

      /** 六套眼睛里当前表情那一套由 CSS 显示（.dsc-face [data-eye-expression]{display:none}）。 */
      const FACE_EYES = {
        dots: [5, 10, 15].map((cx) => h('circle', { key: cx, cx, cy: 10, r: 1.5 })),
        pill: [7, 13].map((x) => h('rect', { key: x, x, y: 6, width: 4, height: 6, rx: 2 })),
        happy: [7, 13].map((x) => h('path', { key: x, transform: `translate(${x} 0)`, d: 'M0 11 V8 A2 2 0 0 1 4 8 V11 Z' })),
        focused: [7, 13].map((x, index) => h('path', {
          key: x,
          transform: `translate(${x} 0)`,
          d: index === 0 ? 'M0 6 L4 8 V10 A2 2 0 0 1 0 10 Z' : 'M0 8 L4 6 V10 A2 2 0 0 1 0 10 Z',
        })),
        // sad：派发即失败的脸（ZCode faceState: failed → sad）。
        sad: [7, 13].map((x, index) => h('path', {
          key: x,
          transform: `translate(${x} 0)`,
          d: index === 0 ? 'M0 8 L4 6 V10 A2 2 0 0 1 0 10 Z' : 'M0 6 L4 8 V10 A2 2 0 0 1 0 10 Z',
        })),
        confused: [7, 13].map((x, index) => {
          const short = index === 1;
          return h('rect', { key: x, x, y: short ? 8 : 6, width: 4, height: short ? 4 : 6, rx: 2 });
        }),
      };

      /**
       * 子智能体头像：圆角方块加两只眼，状态决定表情与徽标。
       * `state`: running（竖长眼，scanning 动作）| done（happy 眼 + 对勾徽标）| ended（方块徽标）| idle（三点，等待波浪）。
       * `mono` 画中性灰的「集合」图标（静止）。
       */
      function Face({ name, state = 'idle', size = 16, mono }) {
        const ref = useRef(null);
        const hash = nameHash(name);
        const body = mono ? 'var(--dsw-alias-label-tertiary)' : FACE_COLORS[hash % FACE_COLORS.length];
        const ink = mono ? 'var(--dsw-specific-menu)' : 'var(--dsc-face-eye)';
        const waiting = mono || state === 'idle';
        const expression = waiting ? 'dots' : state === 'done' ? 'happy' : state === 'failed' ? 'sad' : 'pill';
        const motionState = !mono && state === 'running' ? 'scanning' : !mono && state === 'idle' ? 'waiting' : null;
        useEffect(() => {
          const face = ref.current;
          if (!face) return undefined;
          if (!motionState) {
            // 旧动画的 cleanup 会写回旧表情（它在 React 提交之后才跑）：静止态必须在
            // 清理之后恢复当前结果，否则跑完的脸会带着运行中的 pill 眼配一个对勾。
            face.dataset.expression = expression;
            face.dataset.motion = 'idle';
            face.style.removeProperty('--dsc-face-x');
            face.style.removeProperty('--dsc-face-y');
            return undefined;
          }
          return startFaceMotion(face, motionState);
        }, [motionState, expression]);
        return svg(
          {
            ref,
            viewBox: '0 0 20 20',
            className: 'dsc-face',
            'data-state': waiting ? 'idle' : state,
            'data-expression': expression,
            'data-motion': 'idle',
            width: size,
            height: size,
            style: { color: body },
          },
          [
            // 描边复用本体路径：先画线再填充，保留 1px 外沿（堆叠时头像之间不糊在一起）。
            h('rect', {
              key: 'body',
              className: 'dsc-face-body',
              fill: body,
              x: 0,
              y: 0,
              width: 20,
              height: 20,
              rx: 7,
              stroke: 'var(--dsc-face-ring)',
              strokeWidth: 2,
              paintOrder: 'stroke fill',
            }),
            h('g', { key: 'eyes', className: 'dsc-face-eyes', fill: ink }, [
              h('g', { key: 'lids', className: 'dsc-face-lids' }, Object.keys(FACE_EYES).map((item) => h('g', { key: item, 'data-eye-expression': item }, FACE_EYES[item]))),
              // 闭眼单独画横胶囊，避免纵向缩放把端部圆角压成细线。
              h('g', { key: 'closed', className: 'dsc-face-closed' }, [7, 13].map((x) => h('rect', { key: x, x, y: 8, width: 4, height: 2, rx: 1 }))),
            ]),
            state === 'done' || state === 'ended' || state === 'failed'
              ? h('g', { key: 'badge', fill: 'none' }, [
                  // 徽标整体画在 viewBox 之内（圆心 5,15 半径 5）——overflow:visible 的脸
                  // 曾经把徽标圆戳出方形 2.5 单位，在胶囊头像堆里压到左缘圆角上（穿模）。
                  h('circle', { key: 'halo', cx: 5, cy: 15, r: 5, fill: 'var(--dsc-face-ring)' }),
                  h('circle', {
                    key: 'disc',
                    cx: 5,
                    cy: 15,
                    r: 5,
                    fill: state === 'done'
                      ? 'var(--dsw-alias-state-success-primary)'
                      : state === 'failed'
                        ? 'var(--dsw-alias-state-error-primary)'
                        : 'var(--dsw-alias-label-tertiary)',
                    stroke: 'var(--dsc-face-ring)',
                    strokeWidth: 1.5,
                  }),
                  state === 'done'
                    ? h('path', {
                        key: 'check',
                        d: 'M2.6 15.2l1.5 1.5 3-3.1',
                        stroke: 'var(--dsw-alias-label-on-accent,#fff)',
                        strokeWidth: 1.5,
                        strokeLinecap: 'round',
                        strokeLinejoin: 'round',
                      })
                    : state === 'failed'
                      // 失败徽标：感叹号（ZCode AgentResultBadge 的 failed），按本头像的徽标圆心 5,15 / 半径 5 换算。
                      ? h('g', { key: 'bang', fill: 'var(--dsw-alias-label-on-accent,#fff)' }, [
                          h('rect', { key: 'bar', x: 4.3, y: 12, width: 1.4, height: 3.6, rx: 0.7 }),
                          h('circle', { key: 'dot', cx: 5, cy: 17.2, r: 0.75 }),
                        ])
                      : h('rect', { key: 'square', x: 3.2, y: 13.2, width: 3.6, height: 3.6, rx: 0.6, fill: 'var(--dsw-specific-menu)' }),
                ])
              : null,
          ],
        );
      }

      function AvatarStack({ agents }) {
        return h(
          'span',
          { className: 'dsc-capsule-icon dsc-stack', 'aria-hidden': true },
          agents.map((agent, index) =>
            h('span', { key: agent.id, className: 'dsc-stack-slot', style: { zIndex: index + 1 } }, h(Face, { name: agentColorKey(agent), state: agent.state, size: 16 })),
          ),
        );
      }

      // ------------------------------------------------------------------
      // 浮层与胶囊
      // ------------------------------------------------------------------

      /**
       * 浮层：portal 到 body，JS 实测定位（见 useAnchoredPosition）。打开期间面板钉住宽度与水平位置，
       * 换模型、提交 busy 都不会让已打开的面板挪动；内容变高时底边仍贴着触发器。
       * `align` 是触发器在布局里不动的参考边（居中的胶囊省略 = 'center'；贴右的模型触发器传 'right'）。
       * 用户外点或 Escape 关闭。Escape 在这里被吃掉，不会成为「Esc Esc 停止」序列的第一击。
       * `focusPanel` 传 false 时完全不碰焦点（打开不移进去、关闭也不还给触发器）：给悬停 / 聚焦打开的
       * 面板用（额度圆环），那种打开方式不该抢走用户当前的焦点。
       */
      function Popover({ open, anchorRef, onClose, label, wide, align, focusPanel, children }) {
        const panelRef = useRef(null);
        const placed = useAnchoredPosition({ open, anchorRef, panelRef, enabled: open, freeze: true, align });
        useEffect(() => {
          if (!open) return undefined;
          const onKey = (event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            onClose();
          };
          const onPointer = (event) => {
            if (event.target instanceof Node && !anchorRef.current?.contains(event.target) && !panelRef.current?.contains(event.target)) onClose();
          };
          document.addEventListener('keydown', onKey);
          document.addEventListener('pointerdown', onPointer, true);
          return () => {
            document.removeEventListener('keydown', onKey);
            document.removeEventListener('pointerdown', onPointer, true);
          };
        }, [open, onClose, anchorRef]);
        // 焦点管理，拆成两段：
        // ① 打开且面板可见后（首帧位置未定、是 visibility:hidden，聚焦无效），若焦点在触发器上就移进面板；
        const focusMoved = useRef(false);
        useEffect(() => {
          if (!open) {
            focusMoved.current = false;
            return undefined;
          }
          if (focusPanel === false) return undefined;
          const opener = anchorRef.current;
          const panel = panelRef.current;
          if (placed && !focusMoved.current && panel && opener && opener.contains(document.activeElement)) {
            focusMoved.current = true;
            panel.focus();
          }
          return undefined;
        }, [open, placed, anchorRef, focusPanel]);
        // ② 关闭时只要焦点还在面板里（或落回 body），还给触发器。只跟随 open，不跟随 placed——
        //    否则落位状态一变就会把焦点从面板里的条目上抢走。
        useEffect(() => {
          if (!open || focusPanel === false) return undefined;
          const opener = anchorRef.current;
          return () => {
            const active = document.activeElement;
            if (opener && typeof opener.focus === 'function' && (!active || active === document.body || panelRef.current?.contains(active))) opener.focus();
          };
        }, [open, anchorRef, focusPanel]);
        if (!open) return null;
        // left / top / width 只由 useAnchoredPosition 写（不经 React），React 这边只管首次落位前的隐藏。
        return ReactDOM.createPortal(
          h('div', { ref: panelRef, className: cls('dsc-popover', wide && 'dsc-popover--wide'), role: 'dialog', 'aria-label': label, tabIndex: -1, 'data-window-drag-exclude': '', style: { visibility: placed ? 'visible' : 'hidden' } }, children),
          document.body,
        );
      }

      function Capsule({ anchorRef, open, onToggle, label, title, icon, text, count, total, ...rest }) {
        const countText = count === undefined || count === null ? null : total === undefined || total === null ? count : count + ' / ' + total;
        return h(
          'button',
          {
            ...rest,
            ref: anchorRef,
            type: 'button',
            className: 'dsc-capsule',
            'aria-expanded': open,
            'aria-haspopup': 'dialog',
            'aria-label': label,
            title,
            onClick: onToggle,
          },
          h('span', { key: 'icon', className: 'dsc-capsule-icon' }, icon),
          h('span', { key: 'label', className: 'dsc-capsule-label' }, text),
          countText === null ? null : h('span', { key: 'count', className: 'dsc-capsule-count' }, countText),
        );
      }

      // ------------------------------------------------------------------
      // 待办胶囊
      // ------------------------------------------------------------------

      function TodoList({ todos, t }) {
        const listRef = useRef(null);
        // 打开时把「进行中」那一项滚到浮层中部。
        useLayoutEffect(() => {
          const list = listRef.current;
          const panel = list?.closest('.dsc-popover');
          const current = list?.querySelector('[data-status="in_progress"]');
          if (!panel || !current) return;
          const offset = current.getBoundingClientRect().top - panel.getBoundingClientRect().top + panel.scrollTop;
          panel.scrollTop = Math.max(0, offset - panel.clientHeight / 2 + current.clientHeight / 2);
        }, []);
        return h(
          'ul',
          { ref: listRef, className: 'dsc-list', role: 'list' },
          todos.length === 0
            ? h('li', { key: 'empty', className: 'dsc-empty' }, t('todo.empty'))
            : todos.map((item, index) =>
            h(
              'li',
              { key: index + ':' + item.content, className: 'dsc-item dsc-todo-item', 'data-status': item.status },
              statusGlyph(item.status),
              h('span', { className: 'dsc-todo-text', title: item.content }, item.content),
            ),
          ),
        );
      }

      function TodoCapsule({ todos, open, onToggle, onClose, t }) {
        const anchorRef = useRef(null);
        const summary = useMemo(() => todoSummary(todos), [todos]);
        const label = t('todo.' + summary.status);
        const counter = summary.completed + '/' + summary.total;
        return h(
          'div',
          { className: 'dsc-capsule-wrap' },
          h(Capsule, {
            anchorRef,
            open,
            onToggle,
            label: t('todo.aria', { label, counter }),
            title: t('todo.title'),
            icon: summary.status === 'completed' ? ICON.done({ style: { color: 'var(--dsw-alias-state-success-primary)' } }) : ICON.checks(),
            text: label,
            count: counter,
          }),
          h(Popover, { open, anchorRef, onClose, label: t('todo.title') }, h(TodoList, { todos, t })),
        );
      }

      // ------------------------------------------------------------------
      // 智能体胶囊：行、目录、工作流
      // ------------------------------------------------------------------

      function modeLabel(agent, t) {
        // 没进目录的派发（anonymous）没有模式可言。
        if (agent.anonymous) return '';
        if (agent.external) return t('mode.external');
        if (agent.mode === 'one-shot') return t('mode.one-shot');
        if (agent.mode === 'continuable') return t('mode.continuable');
        return t('mode.unknown');
      }

      function stateLabel(agent, t) {
        if (agent.running) return t('agent.running');
        if (agent.state === 'done') return t('agent.done');
        if (agent.state === 'ended') return t('agent.ended');
        if (agent.state === 'failed') return t('agent.failed');
        return t('agent.idle');
      }

      /**
       * 停止按钮。子智能体一击即停（与 ZCode 一致）；后台任务两击确认
       * （误停会丢掉整段输出，与 DSH 自带任务列表的保护一致）。
       */
      function StopButton({ armed, busy, label, confirmLabel, onStop }) {
        return h(
          'button',
          { type: 'button', className: 'dsc-stop', 'data-armed': armed ? '' : undefined, disabled: busy, 'aria-busy': busy, 'aria-label': armed ? confirmLabel : label, title: armed ? confirmLabel : label, onClick: onStop },
          h('span', null, ICON.stop()),
          busy ? '…' : armed ? confirmLabel : label,
        );
      }

      /** 停止失败的原因（给用户看的一行）：优先 `error.code`，其次 `error.message`，都没有记 unknown；只留第一行、最多 60 个字符。 */
      function stopFailureReason(error) {
        const raw = typeof error === 'object' && error !== null ? error.code ?? error.message : error;
        const line = String(raw ?? '')
          .split('\n', 1)[0]
          .trim()
          .slice(0, 60);
        return line || 'unknown';
      }

      /**
       * 调用一次停止并汇报结果；失败时短暂提示。
       * 请求成功后按钮保持「停止中」：目标确实停下（`settled`）时复位，最多等 `STOP_WAIT_MS`。
       * 请求抛错不急着判失败：隔 `STOP_RETRY_MS` 原样再调一次，第二次还失败才算失败，并打一条 warn。
       * 返回 `[busy, failed, reason, run]`：`reason` 是最终失败的原因；没失败、或对方只是回了个否而没抛错时为空串。
       */
      function useStopAction(stop, failedFlag, settled) {
        const [busy, setBusy] = useState(false);
        const [failed, setFailed] = failedFlag;
        const [reason, setReason] = useState('');
        const inFlight = useRef(false);
        const timer = useRef(undefined);
        useEffect(() => {
          if (settled) setBusy(false);
          return undefined;
        }, [settled]);
        useEffect(
          () => () => {
            clearTimeout(timer.current);
          },
          [],
        );
        const run = async (...args) => {
          if (inFlight.current) return;
          inFlight.current = true;
          setBusy(true);
          setFailed(false);
          setReason('');
          let ok = false;
          let failure = null;
          try {
            ok = Boolean(await stop(...args));
          } catch (error) {
            failure = error;
            // 重试的等待也挂在 timer 上：行卸载时一并清掉，等待中的 run 就此停住，不会在卸载后补发请求。
            await new Promise((resolve) => {
              timer.current = setTimeout(resolve, STOP_RETRY_MS);
            });
            try {
              ok = Boolean(await stop(...args));
            } catch (again) {
              failure = again;
            }
          }
          inFlight.current = false;
          if (ok) {
            clearTimeout(timer.current);
            timer.current = setTimeout(() => setBusy(false), STOP_WAIT_MS);
            return;
          }
          setBusy(false);
          setFailed(true);
          setReason(failure === null ? '' : stopFailureReason(failure));
          if (failure !== null) console.warn('[' + PLUGIN_ID + '] stop failed', failure);
        };
        return [busy, failed, reason, run];
      }

      /** 造一个「当前会话的模型目录」hook（与 composer 的模型选择器共用同一份快照），用来把子智能体投影里的原始 id 翻成显示名。
       *  getService 在每次取目录时现调：modelDirectories 是可选服务，可能晚到；拿不到服务或 directoryFor 抛（会话解析不到目录）都给空目录，标签退回原始 id。 */
      function makeModelCatalogHook(getService) {
        return function useModelCatalog(sessionId) {
          // 服务按身份进依赖：可选服务晚到 / 撤离后的下一次渲染就会跟上。
          let service;
          try {
            service = getService();
          } catch (error) {
            service = undefined;
          }
          const directory = useMemo(() => {
            try {
              return service && typeof service.directoryFor === 'function' ? service.directoryFor(sessionId) : undefined;
            } catch (error) {
              return undefined;
            }
          }, [service, sessionId]);
          const store = directory && directory.store;
          const state = useSyncExternalStore(
            store ? (listener) => store.subscribe(listener) : () => () => {},
            () => (store ? store.getSnapshot() : null),
          );
          return state && Array.isArray(state.groups) ? state.groups : EMPTY;
        };
      }

      /** 子智能体的模型标签：投影 values.modelSelection 的 next（没有则 lastUsed）→「模型名 · 档位名」。
       *  两个都为空（子智能体还没发出第一次请求）就不显示；目录里找不到型号时用原始 id。title 给完整的路由。 */
      function modelTag(selection, groups) {
        const route = selection && typeof selection === 'object' ? (selection.next ?? selection.lastUsed) : null;
        if (!route || typeof route.model !== 'string') return null;
        let name = route.model;
        let effort = typeof route.reasoningEffort === 'string' ? route.reasoningEffort : '';
        for (const group of groups) {
          if (group.id !== route.provider) continue;
          const model = (group.models || []).find((item) => item.id === route.model);
          if (!model) break;
          name = model.name || model.id;
          if (effort && model.reasoning && Array.isArray(model.reasoning.efforts)) effort = (model.reasoning.efforts.find((level) => level.id === effort) || {}).name || effort;
          break;
        }
        return { text: effort ? name + ' · ' + effort : name, title: String(route.provider) + '/' + route.model + (effort ? ' · ' + effort : '') };
      }

      /** 标题行：名字 + 右侧的模型标签。 */
      function TitleLine({ label, model }) {
        return h(
          'span',
          { className: 'dsc-title-line' },
          h('span', { className: 'dsc-title', title: label }, label),
          model ? h('span', { key: 'model', className: 'dsc-modeltag', title: model.title }, model.text) : null,
        );
      }

      /** 请求一次某会话的投影；动作缺席或被拒绝都静默。 */
      function refreshQuietly(actions, id) {
        if (!actions || typeof actions.refreshProjections !== 'function') return;
        try {
          const result = actions.refreshProjections(id);
          if (result && typeof result.catch === 'function') result.catch(() => {});
        } catch (error) {
          /* 目标不可用时静默 */
        }
      }

      // ------------------------------------------------------------------
      // Visor 轻量设置、置顶记忆与跨标签页同步
      // ------------------------------------------------------------------
      const VISOR_SETTINGS_KEY = PLUGIN_ID + ':settings:v1';
      const WF_PINS_KEY = PLUGIN_ID + ':wf-pins:v1';
      const VISOR_MOD_KEYS = ['hud', 'modelPicker', 'quotaRing', 'capsules', 'permissionTint', 'workflows'];
      const DEFAULT_VISOR_SETTINGS = Object.freeze({
        modules: Object.freeze({
          hud: true,
          modelPicker: true,
          quotaRing: true,
          capsules: true,
          permissionTint: true,
          workflows: true,
        }),
        currency: 'CNY',
        usdCny: 7.2,
        customPrices: '',
        rollingWindow: 20,
        tpsUltra: 300,
        ctxWarn: 50,
        ctxDanger: 70,
        cacheGood: 95,
        cacheWarn: 85,
        reduceMotion: false,
      });

      function clampNum(value, min, max, fallback) {
        const n = Number(value);
        if (!Number.isFinite(n)) return fallback;
        return Math.min(max, Math.max(min, n));
      }

      function normalizeVisorSettings(raw) {
        const src = raw && typeof raw === 'object' ? raw : {};
        const rawMods = src.modules && typeof src.modules === 'object' ? src.modules : {};
        const modules = {};
        for (const key of VISOR_MOD_KEYS) {
          modules[key] = rawMods[key] !== false;
        }
        const ctxWarn = Math.round(clampNum(src.ctxWarn, 10, 95, DEFAULT_VISOR_SETTINGS.ctxWarn));
        const ctxDanger = Math.max(ctxWarn + 1, Math.round(clampNum(src.ctxDanger, 15, 100, DEFAULT_VISOR_SETTINGS.ctxDanger)));
        const cacheWarn = Math.round(clampNum(src.cacheWarn, 10, 99, DEFAULT_VISOR_SETTINGS.cacheWarn));
        const cacheGood = Math.max(cacheWarn + 1, Math.round(clampNum(src.cacheGood, 50, 100, DEFAULT_VISOR_SETTINGS.cacheGood)));
        return {
          modules,
          currency: src.currency === 'USD' ? 'USD' : 'CNY',
          usdCny: Number(clampNum(src.usdCny, 0.1, 100, DEFAULT_VISOR_SETTINGS.usdCny).toFixed(4)),
          customPrices: typeof src.customPrices === 'string' ? src.customPrices : '',
          rollingWindow: Math.round(clampNum(src.rollingWindow, 5, 100, DEFAULT_VISOR_SETTINGS.rollingWindow)),
          tpsUltra: Math.round(clampNum(src.tpsUltra, 100, 2000, DEFAULT_VISOR_SETTINGS.tpsUltra)),
          ctxWarn,
          ctxDanger: Math.min(100, ctxDanger),
          cacheGood: Math.min(100, cacheGood),
          cacheWarn,
          reduceMotion: src.reduceMotion === true,
        };
      }

      function applyReduceMotionAttr(on) {
        try {
          if (typeof document !== 'undefined' && document.body) {
            if (on) document.body.setAttribute('data-dsc-reduce-motion', 'true');
            else document.body.removeAttribute('data-dsc-reduce-motion');
          }
        } catch (error) { /* ignore */ }
      }

      function readStoredSettings() {
        try {
          const raw = window.localStorage.getItem(VISOR_SETTINGS_KEY);
          if (!raw) return normalizeVisorSettings(DEFAULT_VISOR_SETTINGS);
          return normalizeVisorSettings(JSON.parse(raw));
        } catch (error) {
          return normalizeVisorSettings(DEFAULT_VISOR_SETTINGS);
        }
      }

      const visorSettingsStore = (() => {
        let current = readStoredSettings();
        const listeners = new Set();
        const emit = () => {
          applyReduceMotionAttr(current.reduceMotion);
          listeners.forEach((fn) => { try { fn(); } catch (error) { /* ignore */ } });
        };
        return {
          getSnapshot: () => current,
          subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          update(patch) {
            const next = normalizeVisorSettings(typeof patch === 'function' ? patch(current) : { ...current, ...(patch || {}) });
            current = next;
            try { window.localStorage.setItem(VISOR_SETTINGS_KEY, JSON.stringify(next)); } catch (error) { /* ignore */ }
            emit();
            return next;
          },
          reset() {
            return this.update(DEFAULT_VISOR_SETTINGS);
          },
          reloadFromStorage() {
            current = readStoredSettings();
            emit();
          },
        };
      })();

      function useVisorSettings() {
        return useSyncExternalStore(visorSettingsStore.subscribe, visorSettingsStore.getSnapshot);
      }

      function readStoredPins() {
        try {
          const raw = window.localStorage.getItem(WF_PINS_KEY);
          const list = raw ? JSON.parse(raw) : [];
          return Array.isArray(list) ? list.filter((x) => typeof x === 'string' && x) : [];
        } catch (error) {
          return [];
        }
      }

      const wfPinsStore = (() => {
        let list = readStoredPins();
        const listeners = new Set();
        const emit = () => listeners.forEach((fn) => { try { fn(); } catch (error) { /* ignore */ } });
        return {
          getSnapshot: () => list,
          subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          has(key) {
            return list.includes(key);
          },
          toggle(key) {
            if (!key) return;
            const latest = readStoredPins();
            const set = new Set(latest);
            if (set.has(key)) set.delete(key);
            else set.add(key);
            list = Array.from(set);
            try { window.localStorage.setItem(WF_PINS_KEY, JSON.stringify(list)); } catch (error) { /* ignore */ }
            emit();
          },
          reloadFromStorage() {
            list = readStoredPins();
            emit();
          },
        };
      })();

      const visorSettingsModalStore = (() => {
        let open = false;
        let lang = 'zh';
        let tFn = null;
        const listeners = new Set();
        const emit = () => listeners.forEach((fn) => { try { fn(); } catch (error) { /* ignore */ } });
        return {
          getSnapshot: () => open,
          meta: () => ({ lang, tFn }),
          subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          open(opts) {
            if (opts && opts.lang) lang = opts.lang;
            if (opts && opts.t) tFn = opts.t;
            open = true;
            emit();
          },
          close() {
            if (!open) return;
            open = false;
            emit();
          },
        };
      })();

      function VisorSettingsModal({ open, onClose, t }) {
        const settings = useVisorSettings();
        useEffect(() => {
          if (!open || typeof document === 'undefined') return undefined;
          const onKey = (event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              onClose();
            }
          };
          document.addEventListener('keydown', onKey, true);
          return () => document.removeEventListener('keydown', onKey, true);
        }, [open, onClose]);
        if (!open || typeof document === 'undefined' || !document.body) return null;
        const setField = (key, value) => visorSettingsStore.update((prev) => ({ ...prev, [key]: value }));
        const toggleMod = (key) => visorSettingsStore.update((prev) => ({
          ...prev,
          modules: { ...prev.modules, [key]: !prev.modules[key] },
        }));
        const numInput = (key, value, min, max, step) => h('input', {
          type: 'number',
          className: 'dsc-settings-input',
          value: String(value),
          min,
          max,
          step: step || 1,
          onChange: (event) => setField(key, event.target.value),
        });
        return ReactDOM.createPortal(
          h(
            'div',
            {
              className: 'dsc-settings-backdrop',
              'data-window-drag-exclude': '',
              onMouseDown: (event) => { if (event.target === event.currentTarget) onClose(); },
            },
            h(
              'div',
              { className: 'dsc-settings-panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('settings.title'), 'data-dsc-settings': 'true' },
              h(
                'div',
                { className: 'dsc-settings-head' },
                h('span', null, t('settings.title')),
                h('button', { type: 'button', className: 'dsc-tps-gear', 'aria-label': t('settings.close'), onClick: onClose }, '×'),
              ),
              h(
                'div',
                { className: 'dsc-settings-body' },
                h(
                  'section',
                  { className: 'dsc-settings-sec' },
                  h('h3', { className: 'dsc-settings-sec-title' }, t('settings.modules')),
                  h(
                    'div',
                    { className: 'dsc-settings-mods' },
                    VISOR_MOD_KEYS.map((key) => {
                      const on = settings.modules[key] !== false;
                      return h(
                        'label',
                        { key, className: 'dsc-settings-mod' },
                        h('span', null, t('settings.mod.' + key)),
                        h(
                          'button',
                          {
                            type: 'button',
                            role: 'switch',
                            className: 'dsc-switch',
                            'aria-checked': on,
                            onClick: () => toggleMod(key),
                          },
                          h('span', { className: 'dsc-switch-knob', 'aria-hidden': true }),
                        ),
                      );
                    }),
                  ),
                ),
                h(
                  'section',
                  { className: 'dsc-settings-sec' },
                  h('h3', { className: 'dsc-settings-sec-title' }, t('settings.billing')),
                  h(
                    'div',
                    { className: 'dsc-settings-grid' },
                    h(
                      'label',
                      { className: 'dsc-settings-field' },
                      h('span', null, t('settings.currency')),
                      h(
                        'select',
                        {
                          className: 'dsc-settings-input',
                          value: settings.currency,
                          onChange: (event) => setField('currency', event.target.value),
                        },
                        h('option', { value: 'CNY' }, 'CNY (¥)'),
                        h('option', { value: 'USD' }, 'USD ($)'),
                      ),
                    ),
                    h('label', { className: 'dsc-settings-field' }, h('span', null, t('settings.usdCny')), numInput('usdCny', settings.usdCny, 0.1, 100, 0.1)),
                  ),
                  h(
                    'label',
                    { className: 'dsc-settings-field' },
                    h('span', null, t('settings.customPrices')),
                    h('textarea', {
                      className: 'dsc-settings-area',
                      value: settings.customPrices,
                      placeholder: t('settings.customPricesPh'),
                      onChange: (event) => setField('customPrices', event.target.value),
                    }),
                  ),
                ),
                h(
                  'section',
                  { className: 'dsc-settings-sec' },
                  h('h3', { className: 'dsc-settings-sec-title' }, t('settings.thresholds')),
                  h(
                    'div',
                    { className: 'dsc-settings-grid' },
                    h('label', { className: 'dsc-settings-field' }, h('span', null, t('settings.rollingWindow')), numInput('rollingWindow', settings.rollingWindow, 5, 100, 1)),
                    h('label', { className: 'dsc-settings-field' }, h('span', null, t('settings.tpsUltra')), numInput('tpsUltra', settings.tpsUltra, 100, 2000, 10)),
                    h('label', { className: 'dsc-settings-field' }, h('span', null, t('settings.ctxWarn')), numInput('ctxWarn', settings.ctxWarn, 10, 95, 1)),
                    h('label', { className: 'dsc-settings-field' }, h('span', null, t('settings.ctxDanger')), numInput('ctxDanger', settings.ctxDanger, 15, 100, 1)),
                    h('label', { className: 'dsc-settings-field' }, h('span', null, t('settings.cacheGood')), numInput('cacheGood', settings.cacheGood, 50, 100, 1)),
                    h('label', { className: 'dsc-settings-field' }, h('span', null, t('settings.cacheWarn')), numInput('cacheWarn', settings.cacheWarn, 10, 99, 1)),
                  ),
                  h(
                    'label',
                    { className: 'dsc-settings-mod' },
                    h('span', null, t('settings.reduceMotion')),
                    h(
                      'button',
                      {
                        type: 'button',
                        role: 'switch',
                        className: 'dsc-switch',
                        'aria-checked': settings.reduceMotion,
                        onClick: () => setField('reduceMotion', !settings.reduceMotion),
                      },
                      h('span', { className: 'dsc-switch-knob', 'aria-hidden': true }),
                    ),
                  ),
                ),
              ),
              h(
                'div',
                { className: 'dsc-settings-foot' },
                h('button', { type: 'button', className: 'dsc-settings-btn', onClick: () => visorSettingsStore.reset() }, t('settings.reset')),
                h('button', { type: 'button', className: 'dsc-settings-btn dsc-settings-btn--primary', onClick: onClose }, t('settings.done')),
              ),
            ),
          ),
          document.body,
        );
      }

      async function copyTextQuiet(text) {
        const value = String(text ?? '');
        if (!value) return false;
        try {
          if (navigator && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(value);
            return true;
          }
        } catch (error) { /* fallback */ }
        try {
          const area = document.createElement('textarea');
          area.value = value;
          area.style.position = 'fixed';
          area.style.opacity = '0';
          document.body.appendChild(area);
          area.select();
          const ok = document.execCommand('copy');
          area.remove();
          return ok;
        } catch (error) {
          return false;
        }
      }

      function AgentRow({ agent, now, onOpen, onStop, model, usageText, costText, errorSummary, t }) {
        const failedFlag = useTransientFlag(FEEDBACK_MS);
        const copiedFlag = useTransientFlag(FEEDBACK_MS);
        const [copied, setCopied] = copiedFlag;
        const [stopping, failed, reason, runStop] = useStopAction(
          async (id) => {
            const result = await onStop(id);
            return Boolean(result && result.ok !== false);
          },
          failedFlag,
          !agent.running,
        );
        const canStop = agent.running && !agent.external && typeof onStop === 'function';
        const canOpen = !agent.external && !agent.anonymous && typeof onOpen === 'function';
        const canCopyError = !canStop && agent.state === 'failed' && Boolean(errorSummary);
        const elapsed = elapsedOf(agent.timing, agent.running, now);
        const detail = agent.title && agent.title !== agent.label ? agent.title : undefined;
        const sub = [detail, modeLabel(agent, t), stateLabel(agent, t), elapsed === undefined ? null : formatDuration(elapsed, t), usageText, costText].filter(Boolean).join(' · ');
        // 停止失败：副标题换成带原因的一行（原因取不到时退回不带原因的说法），title 放完整原因。
        const note = failed ? (reason ? t('agent.stopFailedReason', { reason }) : t('agent.stopFailed')) : sub;
        return h(
          'li',
          { className: cls('dsc-item', canOpen && 'dsc-item--clickable'), 'data-state': agent.state },
          canOpen ? h('button', { key: 'hit', type: 'button', className: 'dsc-item-hit', 'aria-label': t('agent.openFor', { name: agent.label }), onClick: () => onOpen(agent) }) : null,
          h('span', { key: 'face', className: 'dsc-glyph' }, h(Face, { name: agentColorKey(agent), state: agent.state, size: 16 })),
          h(
            'span',
            { key: 'main', className: 'dsc-main' },
            h(TitleLine, { key: 'title', label: agent.label, model }),
            h('span', { className: cls('dsc-sub', failed && 'dsc-sub--error'), title: failed && reason ? reason : sub }, note),
          ),
          canStop ? h(StopButton, { key: 'stop', armed: false, busy: stopping, label: t('agent.stop'), confirmLabel: t('agent.stop'), onStop: () => runStop(agent.id) }) : null,
          canCopyError
            ? h(
                'button',
                {
                  key: 'copyerr',
                  type: 'button',
                  className: 'dsc-copyerr',
                  title: errorSummary,
                  onClick: (event) => {
                    event.stopPropagation();
                    void copyTextQuiet(errorSummary).then((ok) => { if (ok) setCopied(true); });
                  },
                },
                t(copied ? 'agent.errorCopied' : 'agent.copyError'),
              )
            : null,
        );
      }

      function JobRow({ job, sessionId, service, now, t }) {
        const armedFlag = useTransientFlag(FEEDBACK_MS);
        const failedFlag = useTransientFlag(FEEDBACK_MS);
        const [armed, setArmed] = armedFlag;
        const live = isLiveJob(job);
        const [stopping, failed, reason, runStop] = useStopAction(
          async () => {
            const result = await service.kill(sessionId, String(job.id));
            return typeof result === 'object' && result !== null ? result.ok !== false : Boolean(result);
          },
          failedFlag,
          !live,
        );
        const elapsed = live ? now - job.startedAt : (job.finishedAt ?? job.startedAt) - job.startedAt;
        const sub = [job.kind, job.progress ?? job.detail, formatDuration(elapsed, t)].filter(Boolean).join(' · ');
        const canKill = job.status === 'running' && typeof service.kill === 'function';
        const handleStop = () => {
          if (stopping) return;
          if (!armed) {
            setArmed(true);
            return;
          }
          setArmed(false);
          runStop();
        };
        // 停止失败：副标题换成带原因的一行（原因取不到时退回不带原因的说法），title 放完整原因。
        const note = failed ? (reason ? t('job.stopFailedReason', { reason }) : t('job.stopFailed')) : sub;
        return h(
          'li',
          { className: 'dsc-item', 'data-state': job.status },
          h('span', { key: 'icon', className: 'dsc-glyph' }, ICON.terminal()),
          h(
            'span',
            { key: 'main', className: 'dsc-main' },
            h('span', { className: 'dsc-title', title: job.label }, job.label),
            h('span', { className: cls('dsc-sub', failed && 'dsc-sub--error'), title: failed && reason ? reason : sub }, note),
          ),
          canKill ? h(StopButton, { key: 'stop', armed, busy: stopping, label: t('job.stop'), confirmLabel: t('job.confirmStop'), onStop: handleStop }) : null,
        );
      }

      // ------------------------------------------------------------------
      // GLM Coding Plan 额度：数据层（useQuota）+ 模型触发器左侧的圆环（QuotaRing）+ 悬浮面板（QuotaPanel）
      // ------------------------------------------------------------------

      /**
       * 两条路由的 payload 同形（Host 半边见 index.js）：先打 `/api/dsh-visor/quota`，
       * 404 / 非 JSON / 未配置时退到第三方插件 dsh-glm-quota-dock 的 `/api/glm-quota`；两条都不在才算没有可用路由。
       */
      const QUOTA_ROUTES = ['/api/dsh-visor/quota', '/api/glm-quota'];
      /** 官方用量页：与 dsh-glm-quota-dock 的入口同一地址、同一打开方式（新标签页 + noopener）。 */
      const QUOTA_USAGE_URL = 'https://bigmodel.cn/coding-plan/personal/usage';
      /** 刷新节奏：页面可见且活跃时 60 秒一轮；5 分钟没有操作算闲置，降到 5 分钟一轮；页面隐藏即停。 */
      const QUOTA_ACTIVE_MS = 60_000;
      const QUOTA_IDLE_MS = 5 * 60_000;
      const QUOTA_IDLE_POLL_MS = 5 * 60_000;
      /** 连续失败后的退避：30s → 60s → 120s → 300s（之后维持 300s），成功即清零。 */
      const QUOTA_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000];
      const QUOTA_INITIAL = { snap: null, error: null, absent: null, loading: false };
      /**
       * 额度双环的几何（viewBox 24，圆心 12,12）：外环 = 5 小时，内环 = 每周，两环线宽相同。
       * 盒子 20px（缩放 5/6）→ 线宽 2.5px，两环之间留 0.8（≈ 0.67px；再窄在 1 倍屏上就黏成一条），外环外沿离盒子边 0.6。
       */
      const QUOTA_RING = { size: 20, center: 12, stroke: 3, outer: 9.9, inner: 6.1 };
      /**
       * 水润质感的参数（照 A2 方案）。两环共用这一份，只留色相不同（绿 / 蓝）——两环各调各的，质感会对不上。
       * 轨道 = 同色淡底；柔光 = 加宽 QUOTA_RING_GLOW_WIDTH 的同色弧；
       * lead = 起笔的高光——弧最前面的 span%（周长占比；弧不足这么长就盖整段弧）叠一层由白渐隐到 0 的渐变，再往后是实色。
       */
      const QUOTA_RING_GLOW_WIDTH = 1.5;
      const QUOTA_RING_FINISH = { track: 0.24, glow: 0.2, lead: { span: 40 / 3.6, opacity: 0.18 } };
      /** 外缘高光线：0.3 倍线宽，贴着弧的外沿，@ .28。 */
      const QUOTA_RING_SHINE = { offset: 0.24, width: 0.3, opacity: 0.28 };
      /** 悬停手感（用户定的）：一放上去就开；移开 100ms 内收，不管在面板里点没点过。 */
      const QUOTA_HOVER_CLOSE_MS = 100;

      /** 已用比例的档位（本插件自定，不是 ZCode 的）：<60 ok、60–85 warn、≥85 error。 */
      function quotaTone(used) {
        return used >= 85 ? 'error' : used >= 60 ? 'warn' : 'ok';
      }

      /**
       * 取色只写成元素属性，颜色由 CSS 里 --dsc-quota-color 那一组规则给（环的 <g> 和面板的进度条共用同一组规则）。
       * quotaToneProps：常态绿，转黄 / 转红时带 data-tone。
       * quotaWeekProps：每周的取色——常态不是绿而是 DSH 的蓝（data-dsc-weekly），转黄 / 转红照旧。
       * 内环和面板里「每周」那一行的进度条都调它，每周的取色只有这一份。
       */
      const quotaToneProps = (used) => ({ 'data-tone': used === null ? undefined : quotaTone(used) });
      const quotaWeekProps = (used) => ({ 'data-dsc-weekly': true, ...quotaToneProps(used) });

      const quotaLimitType = (limit) => (limit && typeof limit === 'object' ? String(limit.type || '').toUpperCase() : '');
      const isQuotaTokenWindow = (type) => type === 'TOKENS_LIMIT' || type === 'CREDIT_LIMIT';
      /** 5 小时窗口：(TOKENS_LIMIT | CREDIT_LIMIT) + unit 3（小时）+ number 5。 */
      function isFiveHourLimit(limit) {
        return isQuotaTokenWindow(quotaLimitType(limit)) && Number(limit.unit) === 3 && Number(limit.number) === 5;
      }
      /** 每周：同类型 + unit 6。 */
      function isWeeklyLimit(limit) {
        return isQuotaTokenWindow(quotaLimitType(limit)) && Number(limit.unit) === 6;
      }
      /** 工具（月）：TIME_LIMIT + unit 5（月）+ number 1。 */
      function isToolLimit(limit) {
        return quotaLimitType(limit) === 'TIME_LIMIT' && Number(limit.unit) === 5 && Number(limit.number) === 1;
      }

      /** percentage → 0–100 的整数（已用）；不是有限数字就是 null（面板显示 --）。 */
      function toPercent(value) {
        const number = Number(value);
        if (!Number.isFinite(number)) return null;
        return Math.max(0, Math.min(100, Math.round(number)));
      }

      /** nextResetTime → 毫秒 epoch；缺失 / 非法就是 null（不显示重置时间）。 */
      function toEpoch(value) {
        const number = Number(value);
        return Number.isFinite(number) && number > 0 ? number : null;
      }

      /**
       * 路由 payload → 归一化结构：
       *   { kind: 'ok', fiveHour, weekly, tool, level, fetchedAt, stale, cached, lastError, resets }
       * 每个窗口存在才非 null：{ usedPct, resetAt }。匹配规则照官方 quota/limit 响应（见上面三个 is*Limit）。
       * 先判 stale 再判 cached：stale 一定来自缓存，但它的意思是「上游已经失败，这是旧数据」。
       *
       * resets 恒为 null、不渲染——给日后的「重置卡」留位。ZCode 的重置卡（ContextTrigger 的 loading
       * 「正在重置」那一套）走的是 ZCode 自己的账号接口：要 ZCode 登录 JWT + 业务 JWT 两个凭据，
       * 仅凭 Coding Plan 的 API key 调不了，所以这里不做。日后拿到了同等凭据，在这里填上每个窗口的
       * 重置状态，QuotaPanel 里标了「重置卡放这里」的位置照「有才画」补上即可。
       */
      function parseQuota(payload) {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { kind: 'noroute' };
        if (payload.ok !== true) {
          if (payload.configured === false) return { kind: 'unconfigured' };
          return { kind: 'failed', error: typeof payload.error === 'string' && payload.error !== '' ? payload.error : 'unknown error' };
        }
        const quota = payload.quota && typeof payload.quota === 'object' ? payload.quota : {};
        const limits = Array.isArray(quota.limits) ? quota.limits : EMPTY;
        const find = (predicate) => limits.find((limit) => predicate(limit));
        const windowOf = (limit) => (limit ? { usedPct: toPercent(limit.percentage), resetAt: toEpoch(limit.nextResetTime) } : null);
        return {
          kind: 'ok',
          fiveHour: windowOf(find(isFiveHourLimit)),
          weekly: windowOf(find(isWeeklyLimit)),
          tool: windowOf(find(isToolLimit)),
          level: typeof quota.level === 'string' && quota.level !== '' ? quota.level : null,
          fetchedAt: Number.isFinite(payload.fetchedAt) ? payload.fetchedAt : Date.now(),
          stale: payload.stale === true,
          cached: payload.cached === true,
          lastError: typeof payload.lastError === 'string' ? payload.lastError : null,
          resets: null,
        };
      }

      /**
       * 打一条路由。404 / 2xx 非 JSON / 未配置 → { miss }，由 fetchQuota 换下一条；
       * 网络错误 / 其它 HTTP 状态 / 上游失败 → { kind: 'failed' }，不再试第二条（同一条上游，再打一遍只是加压）。
       */
      async function fetchQuotaRoute(route, force) {
        let response;
        try {
          response = await fetch(route + (force ? '?force=1' : ''), { headers: { accept: 'application/json' } });
        } catch (error) {
          return { kind: 'failed', error: String((error && error.message) || error) };
        }
        if (response.status === 404) return { miss: 'noroute' };
        let payload;
        let json = true;
        try {
          payload = await response.json();
        } catch (error) {
          json = false;
        }
        if (!json || !response.ok) {
          return response.ok ? { miss: 'noroute' } : { kind: 'failed', error: 'HTTP ' + response.status };
        }
        const parsed = parseQuota(payload);
        return parsed.kind === 'ok' || parsed.kind === 'failed' ? parsed : { miss: parsed.kind };
      }

      async function fetchQuota(force) {
        let miss = 'noroute';
        for (const route of QUOTA_ROUTES) {
          const result = await fetchQuotaRoute(route, force);
          if (result.miss === undefined) return result;
          miss = result.miss;
        }
        return { kind: miss };
      }

      /**
       * 额度数据。enabled 为 false 时既不请求也不更新（非 Coding Plan 的 provider 零请求）。
       * 返回 { enabled, snap, error, absent, loading, refresh }：
       *   snap    最近一次成功 payload 的归一化结构（stale 的也算，stale 标记在里面）
       *   error   没有快照时的错误文本；有快照时失败只体现在 snap.stale / lastError（Host 回的是旧数据）
       *   absent  'noroute'（两条路由都不在）/ 'unconfigured'（凭据未配置）/ null —— 这两种不画圆环
       *   loading 有请求在途
       *   refresh (force) → 立即请求；force 带 ?force=1 绕过 Host 缓存。在途时并入同一个请求。
       */
      function useQuota(enabled) {
        const [view, setView] = useState(QUOTA_INITIAL);
        const inflight = useRef(null);
        const runRef = useRef(null);
        useEffect(() => {
          if (!enabled) {
            // 切到别的 provider：停下、清在途标记，已有快照留着（切回来时先显示旧值再刷新）。
            setView((current) => (current.loading ? { ...current, loading: false } : current));
            return undefined;
          }
          let alive = true;
          let timer = null;
          let lastActivity = Date.now();
          let failures = 0;
          const visible = () => document.visibilityState === 'visible';
          const clear = () => {
            if (timer !== null) {
              clearTimeout(timer);
              timer = null;
            }
          };
          const run = (force) => {
            if (inflight.current !== null) return inflight.current;
            setView((current) => ({ ...current, loading: true }));
            const task = fetchQuota(force)
              .then((result) => {
                if (!alive) return;
                if (result.kind === 'ok') {
                  failures = 0;
                  setView({ snap: result, error: null, absent: null, loading: false });
                } else if (result.kind === 'failed') {
                  failures += 1;
                  setView((current) => ({ snap: current.snap, error: result.error, absent: null, loading: false }));
                } else {
                  failures = 0;
                  setView({ snap: null, error: null, absent: result.kind, loading: false });
                }
              })
              .catch((error) => {
                if (!alive) return;
                failures += 1;
                setView((current) => ({ snap: current.snap, error: String((error && error.message) || error), absent: null, loading: false }));
              })
              .finally(() => {
                inflight.current = null;
              });
            inflight.current = task;
            return task;
          };
          const schedule = (delay) => {
            clear();
            timer = setTimeout(() => {
              void tick();
            }, delay);
          };
          // 一轮：可见才打；打完按「失败退避 > 活跃 60s > 闲置 5 分钟」排下一轮。
          // 进来先 clear：从活动 / 可见事件进来时可能还挂着上一轮的定时器，不清掉就会多出一条并行的轮询链。
          const tick = async () => {
            clear();
            if (!visible()) return;
            await run(false);
            if (!alive) return;
            const idle = Date.now() - lastActivity >= QUOTA_IDLE_MS;
            schedule(failures > 0 ? QUOTA_BACKOFF_MS[Math.min(failures, QUOTA_BACKOFF_MS.length) - 1] : idle ? QUOTA_IDLE_POLL_MS : QUOTA_ACTIVE_MS);
          };
          runRef.current = run;
          // 闲置后第一次敲键盘 / 点鼠标 / 滚轮：立刻补一轮；页面重新可见也立刻补一轮，隐藏即停。
          const markActivity = () => {
            const wasIdle = Date.now() - lastActivity >= QUOTA_IDLE_MS;
            lastActivity = Date.now();
            if (wasIdle && visible()) void tick();
          };
          const onVisibility = () => {
            if (visible()) void tick();
            else clear();
          };
          document.addEventListener('keydown', markActivity, { passive: true });
          document.addEventListener('pointerdown', markActivity, { passive: true });
          document.addEventListener('wheel', markActivity, { passive: true });
          document.addEventListener('visibilitychange', onVisibility);
          if (visible()) void tick();
          return () => {
            alive = false;
            clear();
            runRef.current = null;
            document.removeEventListener('keydown', markActivity);
            document.removeEventListener('pointerdown', markActivity);
            document.removeEventListener('wheel', markActivity);
            document.removeEventListener('visibilitychange', onVisibility);
          };
        }, [enabled]);
        const refresh = useCallback((force) => (runRef.current ? runRef.current(force === true) : Promise.resolve()), []);
        return useMemo(() => ({ ...view, enabled, refresh }), [view, enabled, refresh]);
      }

      /** 渐变 id 的流水号：每份双环挂上时取一个（见 QuotaRing），页面上多份双环的 <linearGradient> 不重名。 */
      let quotaGradientSeq = 0;

      /**
       * 双环的一环：轨道（同色淡底）+ 弧。弧 = 圆头、dashoffset = 周长 × 未用比例、从 12 点钟顺时针；已用为 0 时整段弧不画
       * （圆头会留一个点）。弧上三层质感照 A2：底下一道加宽的柔光（同色、半透明），上面一段起笔渐隐的白，外缘一道细高光线。
       * 这一组 <g> 的 color 就是这一环的颜色（描边全用 currentColor），两环只差色相，质感是同一份参数。
       * color：这一环的取色函数，返回的属性写在 <g> 上。
       * gradient：这一环那份 <linearGradient> 的 id（页面上每份双环各用各的，不重名）。
       */
      function quotaRingBand({ key, name, radius, used, gradient, color }) {
        const { center, stroke } = QUOTA_RING;
        const length = 2 * Math.PI * radius;
        const lead = Math.min(used, QUOTA_RING_FINISH.lead.span);
        // 由系数 / 三角函数算出来的数取到千分位：写进属性里是 10.62 / 0.9，而不是 6.319999999999999 这样的浮点尾巴。
        const neat = (value) => Math.round(value * 1000) / 1000;
        // 渐变的两端取在弧自己的坐标系里（弧带着 rotate(-90)）：路径从 (center + radius, center) 起顺时针，落在画面上正好是 12 点钟。
        const at = (percent) => {
          const angle = (percent * 3.6 * Math.PI) / 180;
          return [neat(center + radius * Math.cos(angle)), neat(center - radius * Math.sin(angle))];
        };
        const [x1, y1] = at(0);
        const [x2, y2] = at(lead);
        const arc = {
          cx: center,
          cy: center,
          r: radius,
          strokeLinecap: 'round',
          strokeDasharray: length + ' ' + length,
          transform: 'rotate(-90 ' + center + ' ' + center + ')',
        };
        return h(
          'g',
          { key, className: 'dsc-quota-ring-' + name, ...color(used) },
          h('circle', { key: 'track', className: 'dsc-quota-track', cx: center, cy: center, r: radius, strokeWidth: stroke, opacity: QUOTA_RING_FINISH.track }),
          used > 0
            ? [
                h(
                  'linearGradient',
                  { key: 'gradient', className: 'dsc-quota-veil', id: gradient, gradientUnits: 'userSpaceOnUse', x1, y1, x2, y2 },
                  h('stop', { key: 'from', offset: 0, stopOpacity: QUOTA_RING_FINISH.lead.opacity }),
                  h('stop', { key: 'to', offset: 1, stopOpacity: 0 }),
                ),
                h('circle', { key: 'glow', className: 'dsc-quota-arc dsc-quota-glow', ...arc, strokeWidth: neat(stroke + QUOTA_RING_GLOW_WIDTH), strokeDashoffset: length * (1 - used / 100), opacity: QUOTA_RING_FINISH.glow }),
                h('circle', { key: 'arc', className: 'dsc-quota-arc dsc-quota-body', ...arc, strokeWidth: stroke, strokeDashoffset: length * (1 - used / 100) }),
                h('circle', { key: 'veil', className: 'dsc-quota-arc', ...arc, strokeWidth: stroke, strokeDashoffset: length * (1 - lead / 100), stroke: 'url(#' + gradient + ')' }),
                h('circle', { key: 'shine', className: 'dsc-quota-arc dsc-quota-shine', ...arc, r: neat(radius + stroke * QUOTA_RING_SHINE.offset), strokeWidth: neat(stroke * QUOTA_RING_SHINE.width), strokeDashoffset: length * (1 - used / 100), opacity: QUOTA_RING_SHINE.opacity }),
              ]
            : null,
        );
      }

      /**
       * 双环本体（模型触发器左侧）：外环 5 小时、内环每周，线宽相同；数字仍是 5 小时的已用百分比。
       * svg 对辅助技术隐藏（两个额度写进按钮的 aria-label）；data-used / data-week 是两个窗口的已用百分比，缺数据时不写。
       */
      function quotaRingSvg({ five, week, gradient }) {
        return h(
          'svg',
          { className: 'dsc-quota-ring', viewBox: '0 0 24 24', width: QUOTA_RING.size, height: QUOTA_RING.size, 'aria-hidden': true, focusable: false, 'data-used': five === null ? undefined : five, 'data-week': week === null ? undefined : week },
          quotaRingBand({ key: 'five', name: 'outer', radius: QUOTA_RING.outer, used: five, gradient: gradient + '-five', color: quotaToneProps }),
          quotaRingBand({ key: 'week', name: 'inner', radius: QUOTA_RING.inner, used: week, gradient: gradient + '-week', color: quotaWeekProps }),
        );
      }

      /** 根据已用百分比与重置时间推算当前消耗速率是否能撑到重置（零额外请求）。 */
      const QUOTA_WINDOW_MS = { fiveHour: 5 * 3600_000, weekly: 7 * 86400_000 };

      function quotaBurnForecast(usage, windowMs, now = Date.now()) {
        if (!usage || !windowMs || usage.usedPct === null || usage.resetAt === null) return null;
        if (usage.usedPct >= 100) return { kind: 'exhausted' };
        const remainingMs = usage.resetAt - now;
        if (!(remainingMs > 0 && remainingMs < windowMs)) return null;
        const elapsedMs = windowMs - remainingMs;
        // 刚重置不久或用量太低时波动大，不做噪声预测。
        if (elapsedMs < windowMs * 0.04 || usage.usedPct < 5) return null;
        const ratePerMs = usage.usedPct / elapsedMs;
        const etaMs = (100 - usage.usedPct) / ratePerMs;
        if (etaMs < remainingMs) return { kind: 'risk', etaMs };
        return { kind: 'safe' };
      }

      /** 面板里的一行：标签 | 大号已用百分比，细进度条，重置时间（5 小时给 HH:mm，周 / 工具给「M月D日」）及速率预测。 */
      function quotaRow({ id, label, usage, when, t }) {
        const tone = usage.usedPct === null ? undefined : quotaTone(usage.usedPct);
        const forecast = quotaBurnForecast(usage, QUOTA_WINDOW_MS[id]);
        const etaText = !forecast
          ? null
          : forecast.kind === 'exhausted'
            ? t('quota.eta.exhausted')
            : forecast.kind === 'risk'
              ? t('quota.eta.risk', { eta: formatDuration(forecast.etaMs, t) })
              : t('quota.eta.safe');
        const etaTone = forecast && forecast.kind === 'exhausted' ? 'error' : forecast && forecast.kind === 'risk' ? 'warn' : undefined;
        return h(
          'div',
          { key: id, className: 'dsc-quota-row', 'data-window': id },
          h(
            'div',
            { className: 'dsc-quota-rowhead' },
            h('span', { className: 'dsc-quota-label' }, label),
            h('span', { className: 'dsc-quota-value', 'data-tone': tone }, usage.usedPct === null ? '--' : usage.usedPct + '%'),
          ),
          // 进度条的取色：「每周」那一行和内环同一套（低于 60% 是蓝），另外两行照档位走。大号数字不变，照档位变色。
          h('div', { className: 'dsc-quota-bar' }, h('div', { className: 'dsc-quota-fill', ...(id === 'weekly' ? quotaWeekProps(usage.usedPct) : quotaToneProps(usage.usedPct)), style: { width: (usage.usedPct ?? 0) + '%' } })),
          usage.resetAt === null ? null : h('div', { className: 'dsc-quota-reset' }, t('quota.resetsAt', { time: when(usage.resetAt) })),
          etaText ? h('div', { className: 'dsc-quota-eta', 'data-tone': etaTone }, etaText) : null,
        );
      }

      /** 额度面板：标题行（标题 · 套餐档位 · 刷新）/ 状态行 / 每个存在的窗口一行 / 底部「打开官方用量页」。 */
      function QuotaPanel({ quota, t, lang, onRefresh, onClose, onEnter, onLeave }) {
        const locale = localeOf(lang);
        // hourCycle h23：中午 12 点是 12:00 而不是 00:00，也不带 AM/PM。
        const clock = (ms) => new Date(ms).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
        // 周期类窗口只给日期：中文「12月6日」，英文用短月份「Dec 6」（面板窄，不放全称）。
        const day = (ms) => new Date(ms).toLocaleDateString(locale, { month: 'short', day: 'numeric' });
        const snap = quota.snap;
        const busy = quota.loading;
        const level = snap && typeof snap.level === 'string' ? snap.level : null;
        const rows = snap
          ? [
              { id: 'fiveHour', label: t('quota.window.fiveHour'), usage: snap.fiveHour, when: clock },
              { id: 'weekly', label: t('quota.window.weekly'), usage: snap.weekly, when: day },
              { id: 'tool', label: t('quota.window.tool'), usage: snap.tool, when: day },
            ]
          : EMPTY;
        let status = null;
        if (snap) {
          status = h(
            'div',
            { key: 'status', className: 'dsc-quota-status', 'data-stale': snap.stale ? 'true' : undefined, title: snap.stale && snap.lastError ? snap.lastError : undefined },
            t(snap.stale ? 'quota.staleSince' : 'quota.updatedAt', { time: clock(snap.fetchedAt) }),
          );
        } else if (busy) {
          status = h('div', { key: 'status', className: 'dsc-quota-status' }, t('directory.loading'));
        } else if (quota.error) {
          status = h('div', { key: 'status', className: 'dsc-quota-error', role: 'alert' }, t('quota.failed', { message: quota.error }));
        }
        return h(
          'div',
          { className: 'dsc-quota-pop', onMouseEnter: onEnter, onMouseLeave: onLeave },
          h(
            'div',
            { className: 'dsc-quota-head' },
            h('span', { className: 'dsc-title' }, t('quota.title')),
            // 套餐档位原样，只是首字母大写（pro → Pro）。
            level ? h('span', { key: 'level', className: 'dsc-badge' }, level.charAt(0).toUpperCase() + level.slice(1)) : null,
            h(
              'button',
              {
                type: 'button',
                className: 'dsc-quota-refresh',
                title: t('quota.refresh'),
                'aria-label': t('quota.refresh'),
                'aria-disabled': busy ? 'true' : undefined,
                'data-busy': busy ? 'true' : undefined,
                onClick: onRefresh,
              },
              ICON.refresh(),
            ),
          ),
          status,
          // （重置卡放这里：snap.resets 有值时再画。它现在恒为 null，见 parseQuota。）
          rows.filter((row) => row.usage).map((row) => quotaRow({ ...row, t })),
          h(
            'div',
            { className: 'dsc-quota-foot' },
            h('a', { className: 'dsc-quota-link', href: QUOTA_USAGE_URL, target: '_blank', rel: 'noopener', onClick: onClose }, t('quota.openUsage'), EXTLINK_ICON),
          ),
        );
      }

      /**
       * 额度圆环（模型触发器左侧）：固定的 ghost 按钮，盒子的宽高不随数字 / 状态变（见 CSS 的 .dsc-quota）。
       * 鼠标一放上去面板就出来；从圆环或面板移开 100ms 后收起，点没点过面板里的内容都一样（用户定的手感）。
       * 点圆环只切换开 / 关（给触屏用）；键盘 Tab 聚焦打开、切走关闭；点击打开的把焦点移进面板，悬停 / 聚焦打开的不动焦点。
       * 双环：外环是 5 小时窗口的已用百分比，内环是每周的；数字与按钮的档位仍只跟 5 小时。
       * aria-label 把两个额度都念出来；每周缺数据时内环只剩淡轨道，aria-label 也只念 5 小时。
       * 状态：加载中（两环变暗、无数字）、stale（照常显示，面板里标过期）、
       * 没有快照的错误（两环变暗 + 感叹号，title 是错误信息）、两条路由都不在 / 未配置 / 没有任何窗口（不渲染）。
       */
      function QuotaRing({ quota, t, lang }) {
        const anchorRef = useRef(null);
        // 这一份双环的渐变 id 前缀：挂上时取一个，之后重渲染不变；页面上有多份也不重名。
        const [gradient] = useState(() => 'visor-quota-g' + ++quotaGradientSeq);
        const [reason, setReason] = useState(null);
        const reasonRef = useRef(null);
        const hoverTimer = useRef(null);
        const tabbing = useRef(false);
        const open = reason !== null;
        const set = useCallback((next) => {
          reasonRef.current = next;
          setReason(next);
        }, []);
        const close = useCallback(() => {
          clearTimeout(hoverTimer.current);
          set(null);
        }, [set]);
        // 只认「Tab 键挪过来的焦点」：面板关闭时 Popover 会把焦点还给圆环（Escape、点外面之后），那一次聚焦不能再打开。
        useEffect(() => {
          const onKey = (event) => {
            if (event.key === 'Tab') tabbing.current = true;
          };
          const onPointer = () => {
            tabbing.current = false;
          };
          document.addEventListener('keydown', onKey);
          document.addEventListener('pointerdown', onPointer, true);
          return () => {
            document.removeEventListener('keydown', onKey);
            document.removeEventListener('pointerdown', onPointer, true);
          };
        }, []);

        const snap = quota.snap;
        const used = snap && snap.fiveHour ? snap.fiveHour.usedPct : null;
        const week = snap && snap.weekly ? snap.weekly.usedPct : null;
        const tone = used === null ? null : quotaTone(used);
        const nothingToShow = snap !== null && !snap.fiveHour && !snap.weekly && !snap.tool;
        const hidden = !quota.enabled || quota.absent !== null || nothingToShow || (!snap && !quota.error && !quota.loading);
        useEffect(() => {
          if (hidden && reasonRef.current !== null) close();
        }, [hidden, close]);
        // 打开面板立即请求一次（不带 force：Host 那边新鲜就直接回缓存）。
        useEffect(() => {
          if (open) void quota.refresh(false);
        }, [open, quota.refresh]);
        // 下面的 return 之前的 hook 顺序固定；隐藏时不画（也没有请求在跑）。
        if (hidden) return null;

        const state = !snap ? (quota.error ? 'error' : 'loading') : 'ok';
        const shown = !snap ? (quota.error ? '!' : '') : used === null ? '' : used + '%';
        const aria = used === null ? t('quota.ariaPlain') : week === null ? t('quota.aria', { pct: used }) : t('quota.ariaBoth', { pct: used, week });
        const setIfOpen = (next) => {
          clearTimeout(hoverTimer.current);
          if (reasonRef.current === null) set(next);
        };
        // 悬停打开的：圆环和面板任一处移开 100ms 后收（进面板就取消）；在面板里点过也照收——用户明确
        // 要的是「移出去 0.1s 就消失，不论点不点击里面的内容」。点圆环本身不再钉住，只切换开 / 关。
        const armClose = () => {
          if (reasonRef.current !== 'hover') return;
          clearTimeout(hoverTimer.current);
          hoverTimer.current = setTimeout(close, QUOTA_HOVER_CLOSE_MS);
        };
        const cancelClose = () => clearTimeout(hoverTimer.current);
        return h(
          React.Fragment,
          null,
          h(
            'button',
            {
              key: 'ring',
              ref: anchorRef,
              type: 'button',
              className: 'dsc-quota',
              'aria-haspopup': 'dialog',
              'aria-expanded': open,
              'aria-label': aria,
              title: !snap && quota.error ? t('quota.failed', { message: quota.error }) : undefined,
              'data-tone': tone === null ? undefined : tone,
              'data-state': state,
              'data-dim': snap ? undefined : 'true',
              onMouseEnter: () => {
                cancelClose();
                // 鼠标回到圆环上：点开的那种也回到悬停态，移开照样 0.1s 收。
                if (reasonRef.current === null) set('hover');
                else if (reasonRef.current === 'click') set('hover');
              },
              onMouseLeave: armClose,
              onFocus: () => {
                const viaTab = tabbing.current;
                tabbing.current = false;
                if (viaTab) setIfOpen('focus');
              },
              onBlur: () => {
                if (reasonRef.current === 'focus') close();
              },
              onClick: () => {
                // 点圆环只切换：悬停态下点一下收起；已收起（比如移开后 100ms 内又点回来）再打开并钉住，
                // 这样键盘和触屏用户仍然有稳定的打开方式。指针一旦回到圆环或面板上，就恢复成悬停态。
                if (reasonRef.current !== null) close();
                else {
                  cancelClose();
                  set('click');
                }
              },
            },
            quotaRingSvg({ five: used, week, gradient }),
            h(
              'span',
              { key: 'num', className: 'dsc-quota-num', 'aria-hidden': true },
              h('span', { key: 'ghost', className: 'dsc-quota-num-ghost' }, '100%'),
              shown === '' ? null : h('span', { key: 'now' }, shown),
            ),
          ),
          h(
            Popover,
            // 圆环在贴右布局里跟着触发器走：只跟右沿的平移，数字位数变化不带着面板走。
            { key: 'pop', open, anchorRef, onClose: close, label: t('quota.title'), align: 'right', focusPanel: reason === 'click' },
            h(QuotaPanel, {
              quota,
              t,
              lang,
              onRefresh: () => {
                void quota.refresh(true);
              },
              onClose: close,
              onEnter: () => {
                cancelClose();
                // 指针从圆环挪进面板（中间隔着 8px）：按悬停态继续，移开照收。
                if (reasonRef.current === null || reasonRef.current === 'click') set('hover');
              },
              onLeave: armClose,
            }),
          ),
        );
      }

      // ------------------------------------------------------------------
      // 模型选择座位：替换 composer 自带的「选择模型」条目。
      // 数据与动作复用宿主 modelDirectories 服务（与 /model 弹窗共享同一份
      // 会话目录状态），UI 按 ZCode 双栏风格：左 provider 列、右模型列
      // （视觉徽标），底部推理等级分档。选中即调 directory.select。
      // ------------------------------------------------------------------

      const EMPTY_DIRECTORY = { current: null, groups: [], failures: [], status: 'idle', pending: null, error: null };

      /** 目录的 provider 排序：账号最前、官方次之，其余保持目录顺序（与宿主一致）。 */
      function orderProviders(groups) {
        const rank = (id) => (id === 'deepseek-account' ? 0 : id === 'deepseek-official' ? 1 : 2);
        return groups.slice().sort((left, right) => rank(left.id) - rank(right.id));
      }

      /** 徽标文案：宿主 resolveText 优先，退回原文 / zh / en。 */
      function badgeText(resolveText, text) {
        if (typeof resolveText === 'function') {
          try {
            const out = resolveText(text);
            if (typeof out === 'string' && out !== '') return out;
          } catch (error) {
            /* fall through */
          }
        }
        if (typeof text === 'string') return text;
        if (text && typeof text === 'object') return text.zh ?? text.en ?? Object.values(text)[0] ?? '';
        return '';
      }

      /**
       * 模型切换 Toast（ZCode model-switch-toast 规格：顶部居中，3s 自动消失）。
       * 回调放进 ref：调用处每次渲染都传新的内联箭头，写进依赖的话流式期间每次重渲染
       * 都会重置 3 秒计时，Toast 可能一直挂着不消失。
       */
      function SwitchToast({ text, onDone }) {
        const done = useRef(onDone);
        done.current = onDone;
        useEffect(() => {
          const timer = setTimeout(() => done.current(), 3000);
          return () => clearTimeout(timer);
        }, []);
        return ReactDOM.createPortal(
          h('div', { className: 'dsc-switchtoast', role: 'status' }, text),
          document.body,
        );
      }

      /**
       * 团队协作开关的提交（契约同官方 dsh-client-ui-agent-team 的 selectTeamMode）：
       * 成功返回 null，否则返回给用户看的失败文字。宿主的 setEnabled 失败时返回 { ok:false, error }、不 reject；
       * 失败返回、reject、同步抛错三条路在这里就统一收成文字——调用方拿到的 Promise 永远兑现。
       * 'failed' = 失败了但宿主没给原因，由 ModelSeat 换成词典里的兜底文案（team.failed）。
       */
      function agentTeamToggle(teams, sessionId, enabled) {
        return Promise.resolve()
          // 先排进微任务再调：teams.setEnabled 同步抛错也变成 rejection。
          .then(() => teams.setEnabled(sessionId, enabled))
          .then((response) => {
            if (!response || response.ok !== false) return null;
            const message = response.error ? response.error.message : undefined;
            return typeof message === 'string' && message !== '' ? message : 'failed';
          })
          .catch((error) => {
            const message = error ? error.message : undefined;
            if (typeof message === 'string' && message !== '') return message;
            return error === undefined || error === null ? 'failed' : String(error);
          });
      }

      function ModelSeat({ locked, available, seatFailed, directory, load, select, resolveText, t, lang, renderSlot, useProjection, onTeamToggle }) {
        // 目录解析失败时显式抛错 → 条目弃用 → 内置选择器接管（渲染 null 会把座位顶没）。
        if (seatFailed) throw new Error('model directory unavailable - yielding seat to the built-in picker');
        const state = useSyncExternalStore(
          directory ? (listener) => directory.subscribe(listener) : () => () => {},
          directory ? () => directory.getSnapshot() : () => EMPTY_DIRECTORY,
        );
        const teamMode = typeof useProjection === 'function' ? useProjection('agentTeam') : undefined;
        const teamEnabled = teamMode && typeof teamMode === 'object' ? teamMode.enabled === true : undefined;
        const [teamPending, setTeamPending] = useState(false);
        // 在途闩：点击守卫不能只靠重渲染后的闭包——React 的提交排在微任务里，同一个任务里连点两下时闭包还没换。
        const teamLock = useRef(false);
        const [open, setOpen] = useState(false);
        const [providerId, setProviderId] = useState(null);
        const [errorText, setErrorText] = useState(null);
        // 拖动滑杆时的乐观档位：onChange 只改本地视觉（滑块跟手），
        // pointerup/keyup 提交；1.5s 未被快照确认自动回弹，关面板复位。
        const [pendingEffort, setPendingEffort] = useState(null);
        const pendingTimer = useRef(null);
        // 模型切换 Toast（ZCode model-switch-toast）：会话完成模型切换后顶部居中提示。
        const [switchToast, setSwitchToast] = useState(null);
        const lastModelLabel = useRef(null);
        const anchorRef = useRef(null);
        // 面板内的错误常驻：出现后稳定占位（高度不再跳动），直到下一次成功提交或关面板才消失。
        const showError = (text) => {
          setErrorText(text);
        };
        const close = () => {
          setOpen(false);
        };

        const visorSettings = useVisorSettings();
        const current = state.current;
        // 额度圆环：只在当前模型走 GLM Coding Plan 路由（provider id 含 coding，如 zai-coding-cn）时请求数据，
        // 其余 provider 零请求、不渲染。hook 必须排在下面「座位不可用就返回 null」之前。
        const codingPlan = current !== null && typeof current.provider === 'string' && current.provider.toLowerCase().includes('coding');
        const quota = useQuota(codingPlan && visorSettings.modules.quotaRing !== false);
        let currentModel;
        for (const group of state.groups) {
          const hit = current !== null ? group.models.find((model) => group.id === current.provider && model.id === current.model) : undefined;
          if (hit !== undefined) {
            currentModel = hit;
            break;
          }
        }
        const reasoning = currentModel ? currentModel.reasoning : undefined;
        const effectiveEffort = (current && current.reasoningEffort) || reasoning?.defaultEffort;
        const effortName = reasoning === undefined
          ? state.retainedEffort
          : effectiveEffort === undefined
            ? t('model.providerDefault')
            : reasoning.efforts.find((level) => level.id === effectiveEffort)?.name ?? effectiveEffort;
        const ordered = orderProviders(state.groups);
        const activeId = providerId ?? (current ? current.provider : null) ?? (ordered[0] ? ordered[0].id : null);
        const activeGroup = ordered.find((group) => group.id === activeId) ?? ordered[0] ?? null;
        const busy = state.pending !== null;
        const waiting = current === null && state.status === 'loading';
        const modelLabel = waiting ? t('model.loading') : currentModel ? currentModel.name : t('model.triggerEmpty');
        const triggerLabel = effortName ? modelLabel + ' · ' + effortName : modelLabel;
        const aria = effortName ? t('model.ariaEffort', { model: modelLabel, effort: effortName }) : t('model.aria', { model: modelLabel });
        const effortPills = reasoning === undefined ? [] : [
          ...(reasoning.defaultEffort === undefined ? [{ key: 'provider-default', effort: undefined, label: t('model.providerDefault') }] : []),
          ...reasoning.efforts.map((level) => ({ key: level.id, effort: level.id, label: level.name })),
        ];
        const totalModels = state.groups.reduce((sum, group) => sum + group.models.length, 0);
        const baseEffortIndex = Math.max(0, effortPills.findIndex((pill) => pill.effort === effectiveEffort));
        const effIndex = pendingEffort ?? baseEffortIndex;
        const effNameShown = effortPills[effIndex] ? effortPills[effIndex].label : effortName;
        // 快照追平拖动档位 → 立即清 pending；1.5s 兜底回弹防卡死；关面板复位。
        useEffect(() => {
          if (pendingEffort !== null && pendingEffort === baseEffortIndex) {
            clearTimeout(pendingTimer.current);
            setPendingEffort(null);
          }
        }, [pendingEffort, baseEffortIndex]);
        useEffect(() => {
          if (!open) {
            clearTimeout(pendingTimer.current);
            setPendingEffort(null);
            setErrorText(null);
          }
        }, [open]);
        // 会话完成模型切换 → 顶部居中 Toast「已从 X 切换至 Y」（首帧/空值不提示）。
        const currentModelLabel = currentModel ? String(currentModel.name) : null;
        useEffect(() => {
          const previous = lastModelLabel.current;
          lastModelLabel.current = currentModelLabel;
          if (previous !== null && currentModelLabel !== null && previous !== currentModelLabel) {
            setSwitchToast({ key: Date.now(), text: t('model.switched', { from: previous, to: currentModelLabel }) });
          }
        }, [currentModelLabel, t]);
        // 档位名紧跟模型名 → 换档位时触发器宽度会变，贴在左边的额度圆环会横跳。这里做一次 FLIP：
        // 每次提交后记下触发器的宽度；档位名变了，就从上一帧的宽度平滑过渡到当前宽度。
        // 模型名变化不在此列（那本来就是另一次切换）；系统「减少动效」时直接落位。
        const trigWidth = useRef(null);
        const prevEffortName = useRef(effortName);
        useLayoutEffect(() => {
          const el = anchorRef.current;
          if (!el) return;
          const to = el.getBoundingClientRect().width;
          const from = trigWidth.current;
          trigWidth.current = to;
          const changed = prevEffortName.current !== effortName;
          prevEffortName.current = effortName;
          if (!changed || from === null || Math.abs(from - to) < 1) return;
          if (typeof el.animate !== 'function' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
          el.animate([{ width: from + 'px' }, { width: to + 'px' }], { duration: 180, easing: 'cubic-bezier(.22,.61,.36,1)' });
        });
        const dragTo = (index) => {
          clearTimeout(pendingTimer.current);
          setPendingEffort(index);
        };
        const commitEffort = (index) => {
          const pill = effortPills[index];
          if (!pill || !current) {
            setPendingEffort(null);
            return;
          }
          clearTimeout(pendingTimer.current);
          pendingTimer.current = setTimeout(() => setPendingEffort(null), 1500);
          chooseEffort(pill.effort);
        };

        if (!available || !directory) return null;

        const providerName = (group) => (group.id === 'deepseek-account' ? t('model.accountProvider') : group.name);
        const renderName = (group, model, placement, selected) => {
          const badge = model.badge ? h('span', { className: 'dsc-badge', 'data-tone': model.badge.tone }, badgeText(resolveText, model.badge.text)) : null;
          const fallback = h(
            'span',
            { className: 'dsc-mrow-name', title: model.name },
            placement === 'trigger' ? badge : null,
            h('span', null, model.name),
            placement === 'trigger' ? null : badge,
          );
          // 座位运行时只在条目声明了 children 时才提供 renderSlot；未声明时直接用兜底。
          if (typeof renderSlot !== 'function') return fallback;
          return renderSlot(
            'conversation.input.model.label',
            { provider: { id: group.id, name: providerName(group) }, model, placement, selected },
            { fallback },
          );
        };

        const submit = (selection, options) => {
          void Promise.resolve(select(selection)).then((result) => {
            if (result && result.ok === false) {
              const code = result.error ? result.error.code : '';
              const message = result.error ? code + ': ' + result.error.message : 'unknown';
              showError(code === 'session/writer-held' ? t('model.sessionInUse') : t('model.error', { message }));
              if (options && typeof options.onFail === 'function') options.onFail();
            } else if (result && result.ok) {
              // 提交成功只清错误、更新面板内容；面板永远不自动关（用户自己点别处关）。
              setErrorText(null);
            }
          });
        };
        const chooseModel = (group, model) => {
          // 上一次提交还没回来：行是 aria-disabled（不变灰、不丢焦点），防重复提交靠这里的守卫。
          if (busy) return;
          // 点已选中的模型不再关面板（用户自己点别处关）。
          if (current && current.provider === group.id && current.model === model.id) return;
          // 换模型时保留当前思考强度：不带 reasoningEffort 会被重置成新模型的默认档；
          // 只在新模型支持同一档位 id 时才带上，避免未知档位导致提交失败。
          const target = group.models.find((m) => m.id === model.id);
          const supports = Boolean(target && target.reasoning && target.reasoning.efforts.some((l) => l.id === effectiveEffort));
          const keepEffort = effectiveEffort === undefined || !supports ? {} : { reasoningEffort: effectiveEffort };
          submit({ provider: group.id, model: model.id, ...keepEffort });
        };
        const chooseEffort = (effort) => {
          if (!current) return;
          // 同值防抖：拖动时 onChange/pointerup 会对同一档重复触发，不重复提交。
          if (effectiveEffort === effort) return;
          submit({ provider: current.provider, model: current.model, ...(effort === undefined ? {} : { reasoningEffort: effort }) });
        };
        const retry = () => {
          if (load) load();
        };

        return h(
          'div',
          { className: 'dsc-modelseat' },
          // 横排顺序：[额度圆环] [触发器]（两个浮层都 portal 到 body，不占位）。
          h(QuotaRing, { key: 'quota', quota, t, lang }),
          switchToast ? h(SwitchToast, { key: switchToast.key, text: switchToast.text, onDone: () => setSwitchToast(null) }) : null,
          h(
            'button',
            {
              ref: anchorRef,
              type: 'button',
              className: 'dsc-modeltrigger',
              'aria-haspopup': 'dialog',
              'aria-expanded': open,
              'aria-label': aria,
              'aria-busy': busy,
              title: triggerLabel,
              disabled: locked,
              onClick: () => {
                if (open) close();
                else {
                  setOpen(true);
                  retry();
                }
              },
            },
            h('span', { key: 'label', className: 'dsc-mrow-name' },
              currentModel && current ? renderName(activeGroup && activeGroup.id === current.provider ? activeGroup : { id: current.provider, name: current.provider, models: [] }, currentModel, 'trigger', true) : modelLabel),
            // 档位名紧跟模型名；换档位时的宽度过渡见上方的 FLIP。
            effortName ? h('span', { key: 'effort', className: 'dsc-modelseat-effort' }, effortName) : null,
            // 字形槽定宽：提交期间的 spinner 与 chevron 互换不改变触发器宽度。
            h('span', { key: 'glyph', className: 'dsc-trigger-glyph' }, busy ? todoGlyph('in_progress') : ICON.chevronDown()),
          ),
          h(
            Popover,
            // 触发器贴右（宿主把它钉在发送按钮左边）：浮层只跟它右沿的平移，文字变长只向左长、不带着浮层走。
            { open, anchorRef, onClose: close, label: aria, wide: true, align: 'right' },
            h(
              'div',
              { className: 'dsc-modelpop' },
              // 双列区：provider 列 + 模型列（必须包在 -cols 行里，底部区才能纵向堆叠占满）
              h(
                'div',
                { className: 'dsc-modelpop-cols' },
                h(
                  'div',
                  { className: 'dsc-modelpop-side', role: 'listbox', 'aria-label': t('model.providers') },
                  ordered.map((group) =>
                    h(
                      'button',
                      {
                        key: group.id,
                        type: 'button',
                        className: 'dsc-mrow',
                        role: 'option',
                        'aria-selected': activeGroup ? group.id === activeGroup.id : false,
                        'aria-disabled': busy ? 'true' : undefined,
                        onClick: () => {
                          if (busy) return;
                          setProviderId(group.id);
                        },
                        title: providerName(group) + ' · ' + t('model.count', { count: group.models.length }),
                      },
                      h('span', { className: 'dsc-mrow-copy' },
                        h('span', { className: 'dsc-mrow-name' }, providerName(group))),
                    ),
                  ),
                ),
                h(
                  'div',
                  { className: 'dsc-modelpop-main', role: 'radiogroup', 'aria-label': t('model.models') },
                  // 「正在刷新模型列表…」只在还没有任何模型可列时出现。切换模型 / 档位后宿主会后台重拉列表，
                  // 已有列表时这一行会把内容顶下去再弹回来（用户反馈的「震一下」就是这个）。
                  state.status === 'loading' && totalModels === 0 ? h('div', { className: 'dsc-modelpop-note' }, t('model.listLoading')) : null,
                  state.error !== null
                    ? h('div', { className: 'dsc-modelpop-error' },
                        h('span', null, t('model.error', { message: state.error })),
                        h('button', { type: 'button', className: 'dsc-effort-pill', onClick: retry }, t('model.retry')))
                    : null,
                  state.failures.map((failure) =>
                    h('div', { className: 'dsc-modelpop-note', key: failure.id },
                      (failure.id === 'deepseek-account' ? t('model.accountProvider') : failure.name) + ' · ' + failure.message),
                  ),
                  activeGroup === null || (state.status === 'ready' && totalModels === 0)
                    ? h('div', { className: 'dsc-modelpop-note' }, t('model.empty'))
                    : activeGroup.models.map((model) => {
                          const selected = current !== null && activeGroup.id === current.provider && model.id === current.model;
                          const pendingRow = state.pending !== null && state.pending.provider === activeGroup.id && state.pending.model === model.id;
                          return h(
                            'button',
                            {
                              key: model.id,
                              type: 'button',
                              className: 'dsc-mrow',
                              role: 'radio',
                              'aria-checked': selected,
                              'aria-disabled': busy ? 'true' : undefined,
                              title: model.name,
                              onClick: () => chooseModel(activeGroup, model),
                            },
                            h('span', { className: 'dsc-mrow-copy' }, renderName(activeGroup, model, 'option', selected)),
                            h('span', { className: 'dsc-mrow-check' },
                              pendingRow
                                ? h('span', { className: 'dsc-glyph dsc-glyph--spin' }, todoGlyph('in_progress'))
                                : selected
                                  ? ICON.done()
                                  : null),
                          );
                        }),
                ),
              ),
              // 宿主扩展选项（有的话）：紧跟双列区。
              typeof renderSlot === 'function'
                ? renderSlot('conversation.input.model.options', {
                    locked: locked || busy,
                    dismiss: close,
                    reportFailure: showError,
                  })
                : null,
              // 推理等级：标题行（左标签 | 右当前值）+ ZCode 滑杆；仅一档时只显示标题。
              reasoning === undefined && currentModel ? null : effortPills.length > 0
                ? h(
                    'div',
                    { className: 'dsc-modelpop-foot' },
                    h('div', { className: 'dsc-modelpop-efforthead' },
                      h('span', { className: 'dsc-modelpop-footlabel' }, t('model.effort')),
                      h('span', { className: 'dsc-modelpop-effortvalue' }, effNameShown ?? '')),
                    effortPills.length > 1
                      ? h(EffortSlider, {
                          levels: effortPills,
                          valueIndex: effIndex,
                          onPreview: dragTo,
                          onCommit: commitEffort,
                          disabled: !current,
                          ariaLabel: t('model.effort'),
                          valueName: effNameShown,
                          highspeed: isHighspeedModel(currentModel),
                        })
                      : null,
                  )
                : null,
              // 团队协作开关：投影（agentTeam）和接线（onTeamToggle）都在才画。只看投影就画曾经是个真机 bug：
              // 那时 onTeamToggle 根本没人传，点击处理直接调 undefined，同步抛错发生在 .finally 之前，
              // teamPending 永远停在 true——开关从此点不动（「不管开还是关，一点就卡死」）。
              // 点击直接切换（ZCode 的做法），不弹确认框。
              teamEnabled !== undefined && typeof onTeamToggle === 'function'
                ? h(
                    'div',
                    { className: 'dsc-teamrow' },
                    h('span', { className: 'dsc-teamrow-label' }, t('team.toggle')),
                    h('button', {
                      type: 'button',
                      className: 'dsc-switch',
                      role: 'switch',
                      'aria-checked': teamEnabled === true,
                      'aria-label': t('team.toggle'),
                      'aria-disabled': busy || teamPending ? 'true' : undefined,
                      'data-pending': teamPending ? 'true' : undefined,
                      onClick: () => {
                        if (busy || teamLock.current) return;
                        teamLock.current = true;
                        setTeamPending(true);
                        Promise.resolve()
                          // 先排进微任务再调：onTeamToggle 同步抛错也变成 rejection，.finally 才轮得到。
                          .then(() => onTeamToggle(!(teamEnabled === true)))
                          .then((failure) => {
                            // 失败返回 → 原因常驻面板（'failed' = 宿主没给原因，走词典兜底）；成功只清错误。
                            if (failure) showError(failure === 'failed' ? t('team.failed') : String(failure));
                            else setErrorText(null);
                          })
                          .catch((error) => showError(error && error.message ? String(error.message) : t('team.failed')))
                          // 同步抛错 / reject / 失败返回，三条路都必经这里：pending 一定复位，开关不会再卡死。
                          .finally(() => {
                            teamLock.current = false;
                            setTeamPending(false);
                          });
                      },
                    }, h('span', { className: 'dsc-switch-knob' })),
                  )
                : null,
              errorText ? h('div', { className: 'dsc-modelpop-error', role: 'alert' }, errorText) : null,
            ),
          ),
        );
      }

      // ------------------------------------------------------------------
      // 思考强度滑杆与气泡（ZCode composer-thought-slider 移植）
      // ------------------------------------------------------------------

      /** GLM FlashX / Highspeed 走蓝→紫滑杆变体（按显示名判定，ZCode isGlmHighspeedModel）。 */
      function isHighspeedModel(model) {
        const name = model ? String(model.name || '') : '';
        return /glm/i.test(name) && /highspeed|flashx/i.test(name);
      }

      // 最高档流光粒子：轨道高 14px（y=0..14，中线 y=7），按视觉中心 y 上下对称分层，
      // 避开贴边与裁切（y ∈ [3.0, 11.0]，均值严格等于 7.0）。
      // 三层纵深：dust（远景微尘，慢） / mote（中景柔光点） / streak（近景流光尾迹，快）。
      const EFFORT_BUBBLES = [
        // 远景微尘（6 粒，3 对上下对称）
        { y: 3.4, w: 1.6, h: 1.6, kind: 'dust', opacity: 0.36, sway: 0.4, duration: 3.7, delay: -0.35 },
        { y: 10.6, w: 1.6, h: 1.6, kind: 'dust', opacity: 0.36, sway: -0.4, duration: 3.5, delay: -2.15 },
        { y: 4.6, w: 1.8, h: 1.8, kind: 'dust', opacity: 0.42, sway: -0.5, duration: 3.3, delay: -1.15 },
        { y: 9.4, w: 1.8, h: 1.8, kind: 'dust', opacity: 0.42, sway: 0.5, duration: 3.6, delay: -2.85 },
        { y: 6.0, w: 1.6, h: 1.6, kind: 'dust', opacity: 0.34, sway: 0.3, duration: 3.9, delay: -1.65 },
        { y: 8.0, w: 1.6, h: 1.6, kind: 'dust', opacity: 0.34, sway: -0.3, duration: 3.2, delay: -0.75 },
        // 中景柔光点（6 粒，3 对上下对称）
        { y: 3.8, w: 2.4, h: 2.4, kind: 'mote', opacity: 0.62, sway: 0.5, duration: 2.7, delay: -0.95 },
        { y: 10.2, w: 2.4, h: 2.4, kind: 'mote', opacity: 0.62, sway: -0.5, duration: 2.8, delay: -2.25 },
        { y: 5.4, w: 2.6, h: 2.6, kind: 'mote', opacity: 0.68, sway: -0.4, duration: 2.4, delay: -0.2 },
        { y: 8.6, w: 2.6, h: 2.6, kind: 'mote', opacity: 0.68, sway: 0.4, duration: 2.5, delay: -1.55 },
        { y: 6.4, w: 2.2, h: 2.2, kind: 'mote', opacity: 0.56, sway: 0.3, duration: 2.9, delay: -2.6 },
        { y: 7.6, w: 2.2, h: 2.2, kind: 'mote', opacity: 0.56, sway: -0.3, duration: 2.6, delay: -1.25 },
        // 近景流光尾迹（4 粒，2 对上下对称）
        { y: 4.2, w: 9.5, h: 1.8, kind: 'streak', opacity: 0.78, sway: 0.25, duration: 1.95, delay: -0.45 },
        { y: 9.8, w: 9.5, h: 1.8, kind: 'streak', opacity: 0.78, sway: -0.25, duration: 2.05, delay: -1.45 },
        { y: 5.8, w: 11.5, h: 2.0, kind: 'streak', opacity: 0.84, sway: -0.2, duration: 1.75, delay: -0.95 },
        { y: 8.2, w: 11.5, h: 2.0, kind: 'streak', opacity: 0.84, sway: 0.2, duration: 1.85, delay: -0.1 },
      ];
      // 高速档（GLM FlashX / Highspeed）：32 粒对称分层，更多细长平直流光（sway=0），0.72~1.35s 疾速掠过，利落不糊。
      // 相位按黄金分割散开，避免同一时刻在某一小段扎堆。
      const HIGHSPEED_LANES = [3.1, 10.9, 4.0, 10.0, 4.9, 9.1, 5.8, 8.2, 6.5, 7.5, 3.5, 10.5, 4.5, 9.5, 5.4, 8.6];
      const HIGHSPEED_BUBBLES = Array.from({ length: 32 }, (_, index) => {
        const y = HIGHSPEED_LANES[index % HIGHSPEED_LANES.length];
        const phase = (index * 0.61803398875) % 1;
        const tier = index % 3;
        if (tier === 0) {
          // 疾速流光尾迹（11 粒）
          const w = 9 + (index % 4) * 1.8;
          const duration = Number((0.72 + (index % 5) * 0.06).toFixed(2));
          return { y, w, h: 1.7, kind: 'streak', opacity: 0.78, sway: 0, duration, delay: Number((-phase * duration).toFixed(3)) };
        }
        if (tier === 1) {
          // 中景电光点（11 粒）
          const size = index % 2 === 0 ? 2.1 : 1.8;
          const duration = Number((0.92 + (index % 4) * 0.07).toFixed(2));
          return { y, w: size, h: size, kind: 'mote', opacity: 0.56, sway: 0, duration, delay: Number((-phase * duration).toFixed(3)) };
        }
        // 远景细微尘（10 粒）
        const duration = Number((1.12 + (index % 4) * 0.08).toFixed(2));
        return { y, w: 1.5, h: 1.5, kind: 'dust', opacity: 0.34, sway: 0, duration, delay: Number((-phase * duration).toFixed(3)) };
      });

      /**
       * 思考强度滑杆（紧凑档：28px 交互区、14px 轨道、22px 滑块）。
       * 交互协议（乐观 UI + 回滚）：
       *   onChange → onPreview（本地 pending 档位，滑块立即跟手）；
       *   pointerup/keyup → onCommit（提交 RPC，面板保持打开）。
       * pending 必须存在：value 绑定的是快照已提交档位，流式期间任何无关 re-render
       * 都会把受控 input 打回旧值——没有 pending，滑块就会在手底下往回弹。
       * 提交后 1.5s 未被快照确认则自动回弹（失败/超时都不卡死）；快照追平立即归位。
       */
      function EffortSlider({ levels, valueIndex, onPreview, onCommit, disabled, ariaLabel, valueName, highspeed }) {
        const frac = levels.length > 1 ? valueIndex / (levels.length - 1) : 0;
        const atMax = valueIndex === levels.length - 1;
        const off = disabled ?? false;
        const filled = !off;
        const commit = (event) => {
          if (off) return;
          if (typeof onCommit === 'function') onCommit(Number(event.target.value));
        };
        const bubbles = highspeed ? HIGHSPEED_BUBBLES : EFFORT_BUBBLES;
        return h('div', { className: 'dsc-slider', 'data-disabled': off ? 'true' : undefined },
          h('div', { key: 'visual', className: 'dsc-slider-visual', 'aria-hidden': true },
            h('div', { className: 'dsc-slider-track' },
              h('div', {
                className: 'dsc-slider-fill',
                'data-max': filled && atMax ? 'true' : undefined,
                // 高速档模型在所有档位都是蓝底（data-highspeed），最高档再叠蓝→紫渐变层（data-max）。
                'data-highspeed': filled && highspeed ? 'true' : undefined,
                style: { width: 'calc(11px + (100% - 22px) * ' + frac + ')' },
              },
                filled && atMax
                  ? h('div', { className: 'dsc-slider-bubbles' },
                      bubbles.map((bubble, index) =>
                        h('span', {
                          key: index,
                          className: 'dsc-slider-bubble',
                          style: {
                            top: bubble.y + 'px',
                            '--dsc-op': String(bubble.opacity),
                            '--dsc-sway': bubble.sway + 'px',
                            animationDuration: bubble.duration + 's',
                            animationDelay: bubble.delay + 's',
                          },
                        }, h('span', {
                          className: 'dsc-slider-dot',
                          'data-kind': bubble.kind,
                          style: { width: bubble.w + 'px', height: bubble.h + 'px' },
                        }))),
                    )
                  : null,
              ),
            ),
            h('div', { className: 'dsc-slider-stops' },
              levels.map((level, index) =>
                h('span', {
                  key: level.key,
                  className: 'dsc-slider-stop',
                  'data-filled': filled && index <= valueIndex ? 'true' : undefined,
                })),
            ),
            h('div', { className: 'dsc-slider-thumb', style: { left: 'calc((100% - 22px) * ' + frac + ')' } }),
          ),
          h('input', {
            className: 'dsc-slider-range',
            type: 'range',
            min: 0,
            max: Math.max(0, levels.length - 1),
            step: 1,
            value: valueIndex,
            'aria-label': ariaLabel,
            'aria-valuetext': valueName,
            disabled: off,
            onChange: (event) => {
              if (typeof onPreview === 'function') onPreview(Number(event.target.value));
            },
            onPointerUp: commit,
            onKeyUp: commit,
          }),
        );
      }


      // ------------------------------------------------------------------
      // 回合触发标记：keyed 接管 conversation.chat.node 的 turn-trigger。
      // 团队/子代理事件（收到任务消息、子智能体已完成/停止…）原本只有一枚
      // 通用图标；这里按 senderSessionId 画上发送者的头像脸（九色板取色，
      // 结算事件按 stopReason 定脸），名字取会话标题，可展开看原始消息。
      // ------------------------------------------------------------------

      /** 触发消息的呈现规则：事件种类 → 文案键 + 头像状态 + 发送者会话 id。 */
      function triggerDetails(node) {
        const source = node && typeof node.source === 'object' && node.source !== null ? node.source : {};
        const kind = typeof source.kind === 'string' ? source.kind : '';
        switch (kind) {
          case 'agent-message':
            return { key: 'trigger.agent', face: 'running', senderId: source.senderSessionId };
          case 'team-message':
            return { key: 'trigger.team', face: 'running', senderId: source.senderId };
          case 'subagent-settled': {
            const reason = typeof source.stopReason === 'string' ? source.stopReason : '';
            const map = {
              completed: 'trigger.subagent.completed',
              aborted: 'trigger.subagent.aborted',
              error: 'trigger.subagent.error',
              'max-tokens': 'trigger.subagent.maxTokens',
              refusal: 'trigger.subagent.refusal',
            };
            return {
              key: map[reason] ?? 'trigger.subagent',
              face: reason === 'completed' ? 'done' : 'ended',
              senderId: source.senderSessionId,
            };
          }
          case 'retry':
            return { key: 'trigger.continue' };
          case 'goal':
            return { key: 'trigger.goal' };
          case 'schedule':
            return { key: 'trigger.schedule' };
          case 'tool-jobs':
            return { key: 'trigger.job' };
          case 'cordis-host-runner':
            return { key: 'trigger.plugin' };
          case 'webhook':
            return { key: source.provider === 'github' ? 'trigger.github' : 'trigger.webhook' };
          default:
            return { key: 'trigger.request' };
        }
      }

      function TriggerNode({ node, t, useSessions, lang }) {
        const [open, setOpen] = useState(false);
        const details = triggerDetails(node);
        const showFace = details.senderId !== undefined && details.senderId !== null;
        let senderName = null;
        if (showFace && typeof useSessions === 'function') {
          const sender = useSessions((state) => (state.byId ? state.byId[details.senderId] : undefined));
          senderName = sender && typeof sender.title === 'string' && sender.title !== '' ? sender.title : String(details.senderId);
        }
        let timeText = '';
        try {
          const date = new Date(node.time);
          if (!Number.isNaN(date.getTime())) timeText = date.toLocaleTimeString(localeOf(lang), { hour: '2-digit', minute: '2-digit' });
        } catch (error) {
          timeText = '';
        }
        const body = Array.isArray(node?.content)
          ? node.content.map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : null)).filter(Boolean).join('\n')
          : '';
        return h(
          'div',
          { className: 'dsc-trigger' },
          showFace ? h('span', { className: 'dsc-trigger-face' }, h(Face, { name: senderName ?? details.senderId, state: details.face ?? 'idle', size: 14 })) : null,
          h(
            'button',
            { type: 'button', className: 'dsc-trigger-head', 'aria-expanded': open, onClick: () => setOpen((current) => !current) },
            h('span', { className: 'dsc-trigger-title' }, t(details.key)),
            senderName !== null ? h('span', { className: 'dsc-trigger-sender' }, senderName) : null,
            timeText !== '' ? h('time', { className: 'dsc-trigger-time' }, timeText) : null,
            h('span', { className: 'dsc-trigger-chevron', 'data-open': open ? '' : undefined }, ICON.chevronDown()),
          ),
          open && body !== '' ? h('pre', { className: 'dsc-trigger-body' }, body) : null,
        );
      }

      /** 「某目录 · N ›」入口行。 */
      function DirectoryRow({ icon, label, count, onOpen, kind }) {
        return h(
          'button',
          { type: 'button', className: 'dsc-item dsc-item--clickable', 'data-dsc-directory': kind, onClick: onOpen },
          h('span', { className: 'dsc-glyph' }, icon),
          h('span', { className: 'dsc-main' }, h('span', { className: 'dsc-title' }, label)),
          h('span', { className: 'dsc-count' }, count),
          h('span', { className: 'dsc-trailing' }, ICON.chevronRight()),
        );
      }

      /** 目录树的一行：可展开的子目录带 chevron；点击正文用「直接父会话 + 子会话」地址打开它。 */
      function TreeRow({ row, onBranch, onOpen, model, t }) {
        const { agent, parentId, level, expandable, open, loading } = row;
        const canOpen = !agent.external && typeof onOpen === 'function';
        const sub = [modeLabel(agent, t), agent.external ? null : stateLabel(agent, t), loading ? t('directory.loading') : null].filter(Boolean).join(' · ');
        return h(
          'li',
          { className: cls('dsc-item', canOpen && 'dsc-item--clickable'), 'data-state': agent.state, style: { paddingLeft: 8 + level * 14 } },
          canOpen ? h('button', { key: 'hit', type: 'button', className: 'dsc-item-hit', 'aria-label': t('agent.openFor', { name: agent.label }), onClick: () => onOpen(agent, parentId) }) : null,
          expandable
            ? h('button', { key: 'chevron', type: 'button', className: 'dsc-chevron', 'aria-expanded': open, 'aria-label': agent.label + ' · ' + t('directory.subagent'), onClick: () => onBranch(agent.id) }, ICON.chevronRight())
            : h('span', { key: 'space', className: 'dsc-chevron-space' }),
          h('span', { key: 'face', className: 'dsc-glyph' }, h(Face, { name: agentColorKey(agent), state: agent.state, size: 16 })),
          h(
            'span',
            { key: 'main', className: 'dsc-main' },
            h(TitleLine, { key: 'title', label: agent.label, model }),
            sub ? h('span', { className: 'dsc-sub', title: sub }, sub) : null,
          ),
        );
      }

      function SubagentDirectory({ sessionId, projections, summaries, statuses, expanded, onBranch, onOpen, onRefresh, catalog, t }) {
        const direct = projections?.[sessionId]?.values?.subagentCatalog;
        const loaded = Array.isArray(direct);
        useEffect(() => {
          if (!loaded && typeof onRefresh === 'function') onRefresh(sessionId);
        }, [loaded, sessionId, onRefresh]);
        const rows = useMemo(() => {
          const out = [];
          const seen = new Set([sessionId]);
          const walk = (parentId, level) => {
            const catalog = projections?.[parentId]?.values?.subagentCatalog;
            if (!Array.isArray(catalog)) return;
            for (const entry of catalog) {
              if (!entry || typeof entry.id !== 'string' || seen.has(entry.id)) continue;
              seen.add(entry.id);
              const agent = classifyChild(entry, summaries, statuses);
              const nested = projections?.[agent.id]?.values?.subagentCatalog;
              const knownLeaf = agent.external || (Array.isArray(nested) && nested.length === 0);
              const isOpen = !knownLeaf && expanded.has(agent.id);
              out.push({ agent, parentId, level, expandable: !knownLeaf, open: isOpen, loading: isOpen && !Array.isArray(nested) });
              if (isOpen) walk(agent.id, level + 1);
            }
          };
          walk(sessionId, 0);
          return out;
        }, [projections, summaries, statuses, sessionId, expanded]);
        // 行上的模型标签来自各子会话的 modelSelection 投影，只有挂载或刷新之后才有：目录里每个非外部的子智能体
        // 各补一次投影（每次打开最多 20 个），之后挂上的会话由控制流推送更新。
        const refreshed = useRef(new Set());
        const rowIds = rows.map((row) => row.agent.id).join(',');
        useEffect(() => {
          let budget = 20 - refreshed.current.size;
          for (const row of rows) {
            if (budget <= 0) return;
            if (row.agent.external || refreshed.current.has(row.agent.id)) continue;
            refreshed.current.add(row.agent.id);
            refreshQuietly({ refreshProjections: onRefresh }, row.agent.id);
            budget -= 1;
          }
          // eslint-disable-next-line react-hooks/exhaustive-deps
        }, [rowIds]);
        const tagOf = (agent) => modelTag(projections?.[agent.id]?.values?.modelSelection, catalog);
        return h(
          'div',
          { key: 'subagents' },
          h(
            'div',
            { className: 'dsc-head' },
            h('button', { type: 'button', className: 'dsc-back', 'aria-label': t('directory.back'), onClick: () => onBranch(null) }, ICON.chevronLeft()),
            h('span', { className: 'dsc-title' }, t('directory.subagent')),
            loaded ? h('span', { key: 'count', className: 'dsc-count', style: { marginLeft: 'auto' } }, direct.length) : null,
          ),
          !loaded
            ? h('div', { className: 'dsc-empty' }, t('directory.loading'))
            : rows.length === 0
              ? h('div', { className: 'dsc-empty', style: { paddingLeft: 32, textAlign: 'left' } }, t('directory.empty'))
              : h('ul', { className: 'dsc-list dsc-scroll' }, rows.map((row) => h(TreeRow, { key: row.agent.id, row, onBranch, onOpen, model: tagOf(row.agent), t }))),
        );
      }

      const WORKFLOW_DOT = { running: 'ongoing', completed: 'done', cancelled: 'idle', failed: 'error', interrupted: 'idle' };

      function WorkflowRow({ run, sessionId, sessionCwd, onClose, actions, t }) {
        const runId = run && (run.runId || run.id || run.key) ? String(run.runId || run.id || run.key) : '';
        const status = WORKFLOW_DOT[run.status] ? run.status : 'running';
        const members = Array.isArray(run.phases) ? run.phases.flatMap((phase) => (Array.isArray(phase?.members) ? phase.members : EMPTY)) : EMPTY;
        const settled = members.filter((member) => member?.status !== 'running').length;
        const failedFlag = useTransientFlag(FEEDBACK_MS);
        const [stopping, failed, reason, runStop] = useStopAction(
          async () => {
            if (typeof actions?.stopWorkflow !== 'function' || !runId) return false;
            const result = await actions.stopWorkflow(runId);
            return Boolean(result && result.ok !== false);
          },
          failedFlag,
          status !== 'running',
        );
        const canDrawer = typeof actions?.openWorkflowDrawer === 'function';
        const canStop = status === 'running' && runId !== '' && typeof actions?.stopWorkflow === 'function';
        const wtFn = typeof actions?.wt === 'function' ? actions.wt : null;
        const stopLabel = wtFn ? wtFn('card.run.stop') : 'Stop';
        const sub = [t('workflow.' + status), members.length ? t('workflow.members', { settled, total: members.length }) : null].filter(Boolean).join(' · ');
        const note = failed ? (wtFn ? wtFn('card.run.stopFailed', { message: reason || '' }) : reason || sub) : sub;
        return h(
          'li',
          { className: cls('dsc-item', canDrawer && 'dsc-item--clickable'), 'data-state': status },
          canDrawer
            ? h('button', {
              key: 'hit',
              type: 'button',
              className: 'dsc-item-hit',
              'aria-label': run.name || t('directory.workflow'),
              onClick: () => {
                if (typeof onClose === 'function') onClose();
                actions.openWorkflowDrawer({ ...run, id: runId || run.id, runId: run.runId || runId, sessionId, cwd: run.cwd || sessionCwd });
              },
            })
            : null,
          h('span', { className: 'dsc-glyph' }, h('span', { className: 'dsc-lamp dsc-lamp--' + WORKFLOW_DOT[status], 'aria-hidden': true })),
          h(
            'span',
            { className: 'dsc-main' },
            h('span', { className: 'dsc-title', title: run.name }, run.name || t('directory.workflow')),
            h('span', { className: cls('dsc-sub', failed && 'dsc-sub--error'), title: failed && reason ? reason : sub }, note),
          ),
          canStop
            ? h(StopButton, {
              key: 'stop',
              armed: false,
              busy: stopping,
              label: stopLabel,
              confirmLabel: stopLabel,
              onStop: (event) => {
                event.stopPropagation();
                runStop();
              },
            })
            : null,
        );
      }

      function WorkflowDirectory({ runs, sessionId, sessionCwd, onBack, onClose, actions, t }) {
        const wtFn = typeof actions?.wt === 'function' ? actions.wt : null;
        const canManage = typeof actions?.openWorkflowsHub === 'function';
        return h(
          'div',
          { key: 'workflows' },
          h(
            'div',
            { className: 'dsc-head' },
            h('button', { type: 'button', className: 'dsc-back', 'aria-label': t('directory.back'), onClick: onBack }, ICON.chevronLeft()),
            h('span', { className: 'dsc-title' }, t('directory.workflow')),
            canManage
              ? h('button', {
                key: 'manage',
                type: 'button',
                className: 'dwf-dir-manage',
                onClick: () => {
                  if (typeof onClose === 'function') onClose();
                  actions.openWorkflowsHub();
                },
              }, wtFn ? wtFn('hub.manage') : 'Manage')
              : null,
            h('span', { className: 'dsc-count', style: canManage ? undefined : { marginLeft: 'auto' } }, runs.length),
          ),
          h(
            'ul',
            { className: 'dsc-list dsc-scroll' },
            runs.map((run, index) => h(WorkflowRow, { key: (run.id || run.key || index) + ':' + (run.name ?? ''), run, sessionId, sessionCwd, onClose, actions, t })),
          ),
        );
      }

      /** 命令行（命令目录与活动名册共用）：状态灯 + 名称 + 参数摘要。 */
      function CommandRow({ run, t }) {
        return h(
          'li',
          { className: 'dsc-item', 'data-state': run.running ? 'running' : 'done' },
          h('span', { className: 'dsc-glyph' }, h('span', { className: 'dsc-lamp dsc-lamp--' + (run.running ? 'ongoing' : 'done'), 'aria-hidden': true })),
          h(
            'span',
            { className: 'dsc-main' },
            h('span', { className: 'dsc-title', title: run.name }, run.name),
            run.detail !== '' ? h('span', { className: 'dsc-sub', title: run.detail }, run.detail) : null,
          ),
        );
      }

      /**
       * 命令目录：对话窗口里的全部根工具调用（运行命令），新的在前；列表区限高 7 行（.dsc-scroll），超出在列表内滚动。
       * 对话快照是分页窗口：滚出窗口的更早命令，要先把对话往上翻加载出来才会出现——这本身不多发请求。
       */
      function CommandDirectory({ runs, onBack, t }) {
        const shown = runs.slice().reverse();
        return h(
          'div',
          { key: 'commands' },
          h(
            'div',
            { className: 'dsc-head' },
            h('button', { type: 'button', className: 'dsc-back', 'aria-label': t('directory.back'), onClick: onBack }, ICON.chevronLeft()),
            h('span', { className: 'dsc-title' }, t('directory.commands')),
            h('span', { className: 'dsc-count', style: { marginLeft: 'auto' } }, runs.length),
          ),
          shown.length === 0
            ? h('div', { className: 'dsc-empty' }, t('directory.emptyCommands'))
            : h('ul', { className: 'dsc-list dsc-scroll' }, shown.map((run) => h(CommandRow, { key: run.id, run, t }))),
        );
      }

      /**
       * 智能体活动胶囊。`activity` 是 deriveActivity 的结果：
       * live = 运行中的名册（可停止）+ 本轮已结束的 + 运行中的命令；
       * summary = 本轮明细（用量小结 + 已结束的子智能体 / 后台任务 / 工作流）+ 更早的成功数；
       *            只剩历史目录时浮层里只有目录（ZCode「仅目录，无顶部空白分割线」）。
       * 两者共用同一套下钻目录（子智能体 / 工作流 / 命令）。
       */
      function ActivityCapsule({ sessionId, activity, children, liveJobs, commands, workflowRuns, toolRuns, projections, summaries, statuses, jobs, open, onToggle, onClose, actions, t }) {
        const anchorRef = useRef(null);
        const [view, setView] = useState('root');
        const [expanded, setExpanded] = useState(() => new Set());
        const { mode, endedAgents, endedJobs, endedRuns, archiveAgents, archiveRuns } = activity;
        const live = mode === 'live';
        const now = useTicker(open && live);
        useEffect(() => {
          if (!open) {
            setView('root');
            setExpanded(new Set());
          }
        }, [open]);

        // 本轮已结束的：最近结束的排前面（按创建时间新→旧）。
        const ended = endedAgents.slice().sort((left, right) => right.createdAt - left.createdAt);
        // 头像条：live 给在跑的子智能体（活跃几个亮几个），summary 给本轮跑完的。
        const running = live ? activity.avatars : EMPTY;
        const title = mode === 'summary' ? t('activity.summaryTitle') : t('activity.title');
        const canNavigate = typeof actions.openSession === 'function';
        // 打不开时的可见反馈（侧栏与回退两路都失败）：顶部一条 toast；key 每次换新，连点也重新计时。
        const [openToast, setOpenToast] = useState(null);
        // 行上的模型标签：当前会话的模型目录翻名 + 各子会话的 modelSelection 投影（只有挂载或刷新之后才有）。
        const catalog = typeof actions.useModelCatalog === 'function' ? actions.useModelCatalog(sessionId) : EMPTY;
        const tagOf = (agent) => modelTag(projections?.[agent.id]?.values?.modelSelection, catalog);
        const agentMetaOf = (agent) => {
          const vals = projections?.[agent.id]?.values || summaries?.[agent.id]?.projectionValues || {};
          const usage = vals.tokenUsage || summaries?.[agent.id]?.usage || null;
          const total = usage ? (usage.uncachedInputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) + (usage.outputTokens ?? 0) : 0;
          const usageText = total > 0 ? t('tps.tokens', { value: formatCompact(total) }) : null;
          const sel = vals.modelSelection;
          const modelId = sel?.lastUsed?.model ?? sel?.next?.model ?? null;
          const cost = usage && modelId && typeof actions.estimateCost === 'function' ? actions.estimateCost(usage, modelId) : null;
          const costText = cost !== null && typeof actions.formatMoney === 'function' ? t('tps.session.cost', { amount: actions.formatMoney(cost) }) : null;
          const summary = summaries?.[agent.id];
          const errRaw = agent.error || summary?.error?.message || summary?.lastError || (typeof summary?.error === 'string' ? summary.error : '') || (agent.state === 'failed' ? (summary?.summary || agent.title || '') : '');
          const errorSummary = errRaw ? String(errRaw).trim().slice(0, 400) : '';
          return { usageText, costText, errorSummary };
        };
        // 打开浮层时给名册里的子智能体各补一次投影（每次打开最多 20 个）；关上后清零，下次打开再补。
        const refreshed = useRef(new Set());
        const rosterIds = [...running, ...ended].map((agent) => agent.id).join(',');
        useEffect(() => {
          if (!open) {
            refreshed.current = new Set();
            return;
          }
          let budget = 20 - refreshed.current.size;
          for (const id of rosterIds ? rosterIds.split(',') : []) {
            if (budget <= 0) return;
            if (refreshed.current.has(id)) continue;
            refreshed.current.add(id);
            refreshQuietly(actions, id);
            budget -= 1;
          }
        }, [open, rosterIds]);
        // 点行打开子会话后顺手关掉浮层：宿主复用同一 composer 实例切会话时，
        // 浮层若留着会瞬间变成新会话的名册，视觉上闪变一次。
        // 打开失败（{ ok:false }）时反过来：浮层留着让用户能重试，只给一条可见提示，不再只写控制台。
        const openChild = (agent, parentId) => {
          const result = actions.openSession({ parentSessionId: parentId ?? sessionId, childSessionId: agent.id, mode: agent.mode });
          if (result && result.ok === false) {
            setOpenToast({ key: Date.now(), text: t('agent.openFailed') });
            return;
          }
          onClose();
        };
        const stopChild = (childId) => actions.stopSubagent(sessionId, childId);
        const switchView = (next) => {
          setView(next);
          setExpanded(new Set());
        };
        const toggleBranch = (childId) => {
          if (childId === null) {
            switchView('root');
            return;
          }
          setExpanded((current) => {
            const next = new Set(current);
            if (next.has(childId)) next.delete(childId);
            else next.add(childId);
            return next;
          });
          actions.refreshProjections(childId);
        };

        let body = null;
        let directories = null;
        if (view === 'subagents') {
          body = h(SubagentDirectory, {
            sessionId,
            projections,
            summaries,
            statuses,
            expanded,
            onBranch: toggleBranch,
            onOpen: canNavigate ? openChild : undefined,
            onRefresh: actions.refreshProjections,
            catalog,
            t,
          });
        } else if (view === 'workflows') {
          body = h(WorkflowDirectory, { runs: workflowRuns, sessionId, sessionCwd: summaries?.[sessionId]?.cwd, onBack: () => switchView('root'), onClose, actions, t });
        } else if (view === 'commands') {
          body = h(CommandDirectory, { runs: toolRuns, onBack: () => switchView('root'), t });
        } else {
          const sections = [];
          const liveJobsView = liveJobs.length > 0 && jobs
            ? h('ul', { key: 'jobs', className: 'dsc-list' }, liveJobs.map((job) => h(JobRow, { key: String(job.id), job, sessionId, service: jobs, now, t })))
            : null;
          const commandsView = live && commands.length > 0
            ? h('ul', { key: 'commands', className: 'dsc-list' }, commands.map((run) => h(CommandRow, { key: run.id, run, t })))
            : null;
          // 总结态顶部的用量小结（「各自用了多少个」）：本轮明细一行；更早的成功另起一行
          // （计入胶囊数字、不列明细）。本轮没有任何已结束的明细时两行都不画，浮层里只有目录。
          if (!live && (endedAgents.length > 0 || endedJobs.length > 0 || endedRuns.length > 0)) {
            sections.push(h('div', { key: 'summary', className: 'dsc-summary' }, t('summary.counts', { agents: endedAgents.length, jobs: endedJobs.length, flows: endedRuns.length })));
            if (archiveAgents.length > 0 || archiveRuns.length > 0) {
              sections.push(h('div', { key: 'earlier', className: 'dsc-summary' }, t('summary.earlier', { agents: archiveAgents.length, flows: archiveRuns.length })));
            }
          }
          if (running.length > 0) {
            sections.push(h('ul', { key: 'running', className: 'dsc-list' }, running.map((agent) => h(AgentRow, { key: agent.id, agent, now, onStop: stopChild, onOpen: canNavigate ? openChild : undefined, model: tagOf(agent), ...agentMetaOf(agent), t }))));
          }
          if (liveJobsView) sections.push(liveJobsView);
          if (commandsView) sections.push(commandsView);
          // 已结束：最新的在前；后台任务顺排展示。
          // 名额封顶 7 行：活着的全展示，剩下的名额给本轮已结束的，超出部分不渲染也不滚动。
          let budget = Math.max(0, 7 - running.length - liveJobs.length - commands.length);
          const endedShown = ended.slice(0, budget);
          budget -= endedShown.length;
          if (endedShown.length > 0) {
            sections.push(h('ul', { key: 'ended', className: 'dsc-list' }, endedShown.map((agent) => h(AgentRow, { key: agent.id, agent, now, onOpen: canNavigate ? openChild : undefined, model: tagOf(agent), ...agentMetaOf(agent), t }))));
          }
          const settledJobsView = endedJobs.length > 0 && jobs && budget > 0
            ? h('ul', { key: 'settled', className: 'dsc-list' }, endedJobs.slice().reverse().slice(0, budget).map((job) => h(JobRow, { key: String(job.id), job, sessionId, service: jobs, now, t })))
            : null;
          if (settledJobsView) sections.push(settledJobsView);
          if (sections.length > 0) body = h('div', { key: 'root' }, sections);
          if ((children.length > 0 && canNavigate) || workflowRuns.length > 0 || toolRuns.length > 0) {
            directories = h(
              'div',
              { key: 'directories' },
              body ? h('div', { className: 'dsc-sep' }) : null,
              children.length > 0 && canNavigate
                ? h(DirectoryRow, { icon: h(Face, { mono: true, size: 16 }), label: t('directory.subagent'), count: children.length, onOpen: () => switchView('subagents'), kind: 'subagents' })
                : null,
              workflowRuns.length > 0
                ? h(DirectoryRow, { icon: ICON.workflow(), label: t('directory.workflow'), count: workflowRuns.length, onOpen: () => switchView('workflows'), kind: 'workflows' })
                : null,
              toolRuns.length > 0
                ? h(DirectoryRow, { icon: h('span', { className: 'dsc-cmd-glyph' }, '>_'), label: t('directory.commands'), count: toolRuns.length, onOpen: () => switchView('commands'), kind: 'commands' })
                : null,
            );
          }
        }

        const label = t(activity.label);
        const total = activity.total;
        const capsuleLabel = t(total === undefined ? 'activity.aria' : 'activity.ariaTotal', { label, count: activity.count, total });
        // 外层不包盒子：出场 / 退场的动画盒由 Presence 提供（见 StatusRow）。
        return h(
          React.Fragment,
          null,
          h(Capsule, {
            key: 'capsule',
            anchorRef,
            open,
            onToggle,
            label: capsuleLabel,
            title,
            icon: activity.avatars.length > 0 ? h(AvatarStack, { agents: activity.avatars }) : ICON.pulse(),
            text: label,
            count: activity.count,
            total,
            'data-mode': mode,
          }),
          h(Popover, { key: 'popover', open, anchorRef, onClose, label: title }, body, directories),
          openToast ? h(SwitchToast, { key: openToast.key, text: openToast.text, onDone: () => setOpenToast(null) }) : null,
        );
      }

      // ------------------------------------------------------------------
      // 对话流中的子智能体工具卡：以 priority −1 注册 tool.call.toolview 的
      // subagent / subagent_fork key（keyed 命中替换内置 DetailsRow 行）。
      // 头像 + 实时状态 + 计时，让「哪一步派了子代理」在时间线上一眼可见；
      // 本卡出错被弃用时，同 key 的内置 DetailsRow（priority 0）自动接管。
      // ------------------------------------------------------------------

      /**
       * 这张卡对应的子会话 id。现行 `subagent` 工具的回执 meta 是 { kind: 'activation', name }
       * ——没有会话 id（meta.subagentId 只在更早的回执格式里有），所以按名字到本会话的
       * 子智能体目录里找：名字在同一个父会话的子智能体里唯一，同名（续接复用）取最新创建的。
       */
      function resolveChildId(block, name, sessionId, projections) {
        const meta = block?.meta;
        if (meta && typeof meta === 'object') {
          if (typeof meta.subagentId === 'string') return meta.subagentId;
          if (typeof meta.childId === 'string') return meta.childId;
        }
        if (!name) return undefined;
        const entries = projections?.[sessionId]?.values?.subagentCatalog;
        if (!Array.isArray(entries)) return undefined;
        let hit;
        for (const entry of entries) {
          if (entry && entry.name === name && (!hit || entry.createdAt > hit.createdAt)) hit = entry;
        }
        return hit?.id;
      }

      function SubagentToolRow(props) {
        const { toolName, block, phase, sessionId, useSessions, useSessionStatus, t: tProp, lang } = props;
        const t = useMemo(() => makeT(tProp, lang), [tProp, lang]);
        // args 是流式视图（preparing 阶段可能不全），全部容错读取。
        let name = '';
        let description = '';
        let prompt = '';
        if (block && typeof block.args?.text === 'function') {
          try { name = (block.args.text('name') ?? '').trim(); } catch (error) { name = ''; }
          try { description = (block.args.text('description') ?? '').trim(); } catch (error) { description = ''; }
          try { prompt = (block.args.text('prompt') ?? '').trim(); } catch (error) { prompt = ''; }
        }
        const display = name || description.split(/\r?\n/, 1)[0] || (toolName === 'subagent_fork' ? 'fork' : 'subagent');
        // preparing / start：工具调用还没返回。`subagent` 工具是派发后立刻返回的非阻塞调用，
        // 回执到了不等于子智能体干完了——这张卡之后跟着子会话的真实运行状态走。
        const pending = phase !== 'result';
        const projections = typeof useSessions === 'function' ? useSessions(selectProjections) : undefined;
        const meta = block?.meta;
        const receiptName = meta && typeof meta === 'object' && typeof meta.name === 'string' ? meta.name : '';
        const childId = resolveChildId(block, name || receiptName, sessionId, projections);
        const childSummary = typeof useSessions === 'function'
          ? useSessions((state) => (childId ? state?.byId?.[childId] : undefined))
          : undefined;
        const childStatusRunning = typeof useSessionStatus === 'function'
          ? useSessionStatus((statuses) => (childId && statuses && typeof statuses.get === 'function' ? statuses.get(childId)?.running : undefined))
          : undefined;
        // 与宿主 ui-subagent 同一口径：状态存储优先，其次会话摘要。
        const childRunning = (childStatusRunning ?? childSummary?.running) === true;
        const running = pending || childRunning;
        // 秒表：挂载时刻本地记录，子智能体停下的那一帧冻结为最后读数。
        const [startedAt] = useState(() => Date.now());
        // 挂载时调用还没返回 = 这是刚派发的那张卡：播到场动画、跑本地秒表。
        // 刷新页面加载出来的历史卡是完成态，不该整屏齐动，也没有本地起跑点。
        const [live] = useState(() => pending);
        const [now, setNow] = useState(() => Date.now());
        useEffect(() => {
          if (!running) return undefined;
          const timer = setInterval(() => setNow(Date.now()), 1000);
          return () => clearInterval(timer);
        }, [running]);
        // 子会话投影的权威耗时优先，没有投影时才用本地秒表。
        const timing = childSummary?.projectionValues?.subagentTiming;
        const childElapsed = timing
          ? timing.settledMs + (timing.active ? Math.max(0, (running ? now : timing.active.through) - timing.active.since) : 0)
          : undefined;
        const faceState = running
          ? 'running'
          : childId
            ? (timing?.lastTurnCompleted === false ? 'ended' : childSummary ? 'done' : 'idle')
            : 'idle';
        const [open, setOpen] = useState(false);
        const stateText = running
          ? t('tool.running')
          : faceState === 'ended'
            ? t('agent.ended')
            : faceState === 'done'
              ? t('agent.done')
              : t('tool.started');
        const localElapsed = live || childRunning ? now - startedAt : null;
        const dur = childElapsed !== undefined && childElapsed > 0
          ? formatDuration(childElapsed, t)
          : localElapsed !== null && localElapsed > 0
            ? formatDuration(localElapsed, t)
            : null;
        return h(
          'div',
          { className: cls('dsc-toolcard', live && 'dsc-arrive'), 'data-state': faceState },
          h(
            'button',
            { type: 'button', className: 'dsc-toolcard-head', 'aria-expanded': open, onClick: () => setOpen((current) => !current) },
            h('span', { className: 'dsc-glyph' }, h(Face, { name: childId || display, state: faceState, size: 16 })),
            h(
              'span',
              { className: 'dsc-main' },
              h('span', { className: 'dsc-title' }, t('tool.title') + ' · ' + display),
              h('span', { className: 'dsc-sub' }, [childSummary?.title !== display ? childSummary?.title : null, stateText, dur].filter(Boolean).join(' · ')),
            ),
            running ? h('span', { className: 'dsc-toolcard-state dsc-glyph dsc-glyph--spin' }, todoGlyph('in_progress')) : null,
            h('span', { className: 'dsc-toolcard-chevron' }, ICON.chevronRight()),
          ),
          open
            ? h(
                'div',
                { className: 'dsc-toolcard-body' },
                description ? h('p', { className: 'dsc-toolcard-desc' }, description) : null,
                prompt ? h('pre', { className: 'dsc-toolcard-pre' }, prompt) : null,
              )
            : null,
        );
      }

      // ------------------------------------------------------------------
      // 状态行（slot 条目组件）
      // ------------------------------------------------------------------

      function StatusRow(props) {
        const { sessionId, useProjection, useSessions, useSessionStatus, useConversation, t: tProp, actions, lang } = props;
        // jobs 是个 holder（见 apply）：服务到位 / 撤离时只换里面的值并通知重渲染，dock 不重挂。
        const jobsWatch = props.jobsWatch;
        const jobsRevision = typeof jobsWatch === 'object' && jobsWatch ? useSyncExternalStore(jobsWatch.subscribe, jobsWatch.getSnapshot) : 0;
        const holder = props.jobs;
        const jobs = holder && typeof holder === 'object' && Object.prototype.hasOwnProperty.call(holder, 'current') ? holder.current : holder;
        void jobsRevision;
        const t = useMemo(() => makeT(tProp, lang), [tProp, lang]);
        const todoValue = useProjection('todos');
        const projections = useSessions(selectProjections);
        const summaries = useSessions(selectById);
        const statuses = useSessionStatus(selectSelf);
        const workflowRuns = useConversation(selectWorkflowRuns);
        const toolRuns = useConversation(selectToolRuns);
        const turns = useConversation(selectTurns);
        const jobRows = useJobRows(jobs, sessionId);
        // 名册里的空行（宿主不会给，仅防御）：不滤掉的话下面取字段会抛，整条 dock 退到兜底。
        const safeRows = useMemo(() => (Array.isArray(jobRows) ? jobRows.filter(Boolean) : EMPTY), [jobRows]);
        const children = useMemo(() => buildChildren(projections?.[sessionId], summaries, statuses), [projections, summaries, statuses, sessionId]);
        // 任务名册里混着三类不算「活动」的行：
        // ① 前台 shell 调用——宿主把每条命令都登记成一条「工具自己等着它跑完」的任务（label 就是命令），
        //    跑完即结。对话里对应的根工具调用就是它的出处（见 jobOrigin）。
        //    不剔除的话每跑一条命令胶囊就弹上来又沉下去（ZCode 只有后台 bash 才算活动）；
        // ② 工作流运行自己登记的 workflow 任务——已由 workflow-run 节点表示，再算一次就重复。
        // 在跑的和已结算的都剔：已结算的前台任务若留下，离开期间只跑过命令的回合会在切回时冒出一个总结。
        const { calls: jobCalls, backgroundCalls } = useMemo(() => {
          const calls = new Map();
          const backgroundCalls = new Map();
          for (const run of toolRuns) {
            if (!run.command) continue;
            if (run.background) {
              // run_in_background 调用立刻返回任务 id：结算时刻就是它「认领」任务的凭据。
              if (run.running || typeof run.time !== 'number') continue;
              const acks = backgroundCalls.get(run.command);
              if (acks) acks.push(run.time);
              else backgroundCalls.set(run.command, [run.time]);
            } else {
              // 前台调用：命令 → { open：还开着（time 为起跑时刻）/ 已结算（time 为结算时刻） }；同一命令取最近一次。
              calls.set(run.command, { open: run.running, time: run.time });
            }
          }
          return { calls, backgroundCalls };
        }, [toolRuns]);
        // 宽限到期要重新判定：被暂时忽略的任务到点后自己变成活动，不用等名册或对话快照更新。
        const [graceTick, setGraceTick] = useState(0);
        const live = useMemo(() => {
          const now = Date.now();
          const kept = [];
          let expiry = Infinity;
          for (const job of safeRows) {
            if (!isLiveJob(job) || job.kind === 'workflow') continue;
            if (isForegroundJob(job, jobCalls, backgroundCalls, now)) {
              if (jobOrigin(job, jobCalls, backgroundCalls) === 'settled-call') {
                expiry = Math.min(expiry, jobCalls.get(normalizeText(job.label)).time + FOREGROUND_GRACE_MS);
              }
              continue;
            }
            kept.push(job);
          }
          return { jobs: kept, expiry };
        }, [safeRows, jobCalls, backgroundCalls, graceTick]);
        const liveJobs = live.jobs;
        useEffect(() => {
          if (!Number.isFinite(live.expiry)) return undefined;
          const timer = setTimeout(() => setGraceTick((tick) => tick + 1), Math.max(0, live.expiry - Date.now()) + 50);
          return () => clearTimeout(timer);
        }, [live.expiry]);
        const settledJobs = useMemo(
          () => safeRows.filter((job) => !isLiveJob(job) && job.kind !== 'workflow' && !isSettledForegroundJob(job, jobCalls, backgroundCalls)),
          [safeRows, jobCalls, backgroundCalls],
        );
        const todos = Array.isArray(todoValue) ? todoValue : EMPTY;
        const [openId, setOpenId] = useState(null);
        const toggle = useCallback((id) => setOpenId((current) => (current === id ? null : id)), []);
        const close = useCallback(() => setOpenId(null), []);
        const showTodo = todos.length > 0 || openId === 'todo';
        // 运行中的命令不点亮胶囊（见 deriveActivity），胶囊在时只在 live 浮层里列出。
        const runningCommands = useMemo(() => toolRuns.filter((run) => run.running), [toolRuns]);
        // 三态见 deriveActivity：有活在跑 → live；全部停下 → summary（本轮明细 + 更早的成功数，常驻）；
        // 什么都没有 → 不画。全部从持久数据推导（目录投影 + 回合时间线 + 任务名册），不靠页面内存。
        const scope = useMemo(
          () => scopeActivity({ turns, toolRuns, workflowRuns, children, settledJobs, sessionId, projections }),
          [turns, toolRuns, workflowRuns, children, settledJobs, sessionId, projections],
        );
        const activity = deriveActivity({ agents: children, liveJobs, scope, canNavigate: typeof actions.openSession === 'function' });
        const target = activity.mode === 'none' ? null : activity.mode;
        // 胶囊退场就没有锚点了：浮层随之收起（待办浮层不受影响，仍由用户自行收起）。
        useEffect(() => {
          if (openId === 'activity' && target === null) setOpenId(null);
        }, [openId, target]);
        // 行本身常驻（哪怕此刻是空的）：活动胶囊的退场动画要在这几帧里画完才卸载，
        // 提前 return null 会把动画连根拔掉。空行由 CSS（.dsc-row:empty）收成零高度。
        return h(
          'div',
          { className: 'dsc-row', 'data-dsc-row': '' },
          showTodo ? h(TodoCapsule, { key: 'todo', todos, open: openId === 'todo', onToggle: () => toggle('todo'), onClose: close, t }) : null,
          // 出场从输入框下方弹上来，退场沉回输入框之下；live ↔ summary 切换时旧胶囊退完新胶囊才进场。
          h(Presence, {
            key: 'activity',
            target,
            exitMs: DOCK_EXIT_MS,
            component: ActivityCapsule,
            build: () => ({
              sessionId,
              activity,
              children,
              liveJobs,
              commands: runningCommands,
              workflowRuns,
              toolRuns,
              projections,
              summaries,
              statuses,
              jobs,
              open: openId === 'activity',
              onToggle: () => toggle('activity'),
              onClose: close,
              actions,
              t,
            }),
          }),
        );
      }

      /** slot 条目：标准 props 不齐（极旧的 DSH）时退回最简待办胶囊。 */
      function StatusDock(props) {
        const visorSettings = useVisorSettings();
        if (visorSettings.modules.capsules === false) return h('div', { className: 'dsc-row', 'data-dsc-disabled': 'capsules' });
        const { useProjection, useSessions, useSessionStatus, useConversation } = props;
        if (
          typeof useProjection !== 'function' ||
          typeof useSessions !== 'function' ||
          typeof useSessionStatus !== 'function' ||
          typeof useConversation !== 'function'
        ) {
          return h(FallbackDock, { ...props, reason: 'missing standard props: ' + missingHooks(props).join(',') });
        }
        return h(StatusRow, props);
      }

      function missingHooks(props) {
        return ['useProjection', 'useSessions', 'useSessionStatus', 'useConversation'].filter((name) => typeof props[name] !== 'function');
      }

      function errorText(error) {
        const text = error && error.stack ? String(error.stack) : String(error);
        return text.split('\n').slice(0, 6).join(' | ').slice(0, 480);
      }

      /**
       * 兜底：完整状态行出错时只依赖 `todos` 投影的最简待办胶囊。
       * 遮蔽发生在注册层，所以这个条目不能什么都不画——否则用户会连待办都看不到。
       * 出错原因写进 aria-label，便于从无障碍树/读屏里直接读到。
       */
      function FallbackDock(props) {
        const t = makeT(props.t, props.lang);
        const todos = (typeof props.useProjection === 'function' ? props.useProjection('todos') : null) ?? EMPTY;
        const summary = todoSummary(Array.isArray(todos) ? todos : EMPTY);
        const message = props.error ? errorText(props.error) : String(props.reason ?? 'fallback');
        return h(
          'div',
          { className: 'dsc-row', 'data-dsc-fallback': '' },
          h(
            'button',
            { type: 'button', className: 'dsc-capsule', 'aria-label': t('fallback.label'), title: 'dsc-status: ' + message },
            h('span', { className: 'dsc-capsule-icon' }, ICON.checks()),
            h('span', { className: 'dsc-capsule-label' }, t('todo.' + summary.status)),
            h('span', { className: 'dsc-capsule-count' }, summary.completed + '/' + summary.total),
          ),
        );
      }

      /** 条目级错误边界：渲染错误不弃用条目，改画兜底胶囊；8 秒后自动重试真实 UI，
       * 再崩再试、不设闩——瞬时性的数据抖动（如流式期间的短暂畸形投影）能自愈。 */
      class StatusBoundary extends React.Component {
        constructor(props) {
          super(props);
          this.state = { error: null };
          this.resetTimer = undefined;
        }
        static getDerivedStateFromError(error) {
          return { error };
        }
        componentDidCatch(error) {
          console.error('[' + PLUGIN_ID + '] status row crashed, retrying in ' + RECOVERY_MS + 'ms', error);
          clearTimeout(this.resetTimer);
          this.resetTimer = setTimeout(() => this.setState({ error: null }), RECOVERY_MS);
        }
        componentWillUnmount() {
          clearTimeout(this.resetTimer);
        }
        render() {
          if (!this.state.error) return this.props.children;
          return h(FallbackDock, { ...this.props.fallbackProps, error: this.state.error });
        }
      }

      // ------------------------------------------------------------------
      // 权限模式触发器配色（ZCode chat-input-toolbar/display.tsx）
      // 与模型座位同一机制：在 conversation.input.permission 的同一选举格里以更优优先级
      // 胜出，里面原样渲染被遮蔽的宿主条目，只是外面套一层 data-dsc-perm 供 CSS 上色。
      // 任何一步出错都直接抛出——槽错误边界会让本条目弃用，宿主条目原样复位，控件不会丢。
      // ------------------------------------------------------------------

      const PERMISSION_SLOT = 'conversation.input.permission';
      /** 宿主权限条目的 locale 命名空间：透传给宿主组件的 `t` 必须绑它，所以本条目也声明它。 */
      const PERMISSION_LOCALE = 'permission.access';
      /** DSH 预设值 → 色调档（色值与取色依据见 CSS 的 .dsc-perm 规则）。 */
      const PERMISSION_TONE = { 'danger-full-access': 'full', 'workspace-write': 'write', 'read-only': 'read', 'auto': 'auto' };

      /**
       * 同一槽里被本条目遮蔽的宿主条目：除自己之外优先级最高者。
       * 查不到就是真的没有（权限预设插件缺席）→ 返回 null，与宿主一致什么都不画；
       * 查询本身出错则直接抛出——本条目此刻赢着选举，吞掉异常会让宿主触发器凭空消失，
       * 抛出去才能让槽错误边界弃用本条目、宿主条目复位。
       */
      function shadowedPermissionEntry(ctx, self) {
        const entries = ctx.slots.entries(PERMISSION_SLOT);
        if (!Array.isArray(entries)) throw new Error('slots.entries returned a non-array for ' + PERMISSION_SLOT);
        let best = null;
        for (const entry of entries) {
          if (!entry || entry.component === self || typeof entry.component !== 'function') continue;
          if (!best || (entry.options?.priority ?? 0) < (best.options?.priority ?? 0)) best = entry;
        }
        return best;
      }

      /** 宿主条目 inject 结果按条目缓存：里面的 `select` 闭包不该每次渲染都换新。 */
      const permissionFaceCache = { entry: null, sessionId: null, rest: null, catalog: undefined };
      const permissionHookCache = typeof WeakMap === 'function' ? new WeakMap() : null;

      function permissionFace(entry, sessionId) {
        if (permissionFaceCache.entry !== entry || permissionFaceCache.sessionId !== sessionId) {
          // 与槽运行时同一调用约定：inject(sessionId) → { hooks, ...其余 }。
          // StoredEntry 的 inject 在顶层；极旧宿主只在 options 里带，两种形状都认。
          const inject = typeof entry.inject === 'function' ? entry.inject : entry.options?.inject;
          const face = typeof inject === 'function' ? inject(sessionId) ?? {} : {};
          const { hooks, ...rest } = face;
          permissionFaceCache.entry = entry;
          permissionFaceCache.sessionId = sessionId;
          permissionFaceCache.rest = rest;
          permissionFaceCache.catalog = hooks?.permissionCatalog;
        }
        return permissionFaceCache;
      }

      /**
       * 槽运行时会把 inject 结果里的 `hooks.xxx` 绑成 `useXxx` 可观察 hook；包一层时
       * 运行时只认本条目的 inject，宿主的 hook 得在这里自己绑（同一语义的 useSyncExternalStore）。
       */
      function observableHookOf(store) {
        let hook = permissionHookCache?.get(store);
        if (!hook) {
          const subscribe = (listener) => store.subscribe(listener);
          hook = (selector) =>
            React.useSyncExternalStore(subscribe, () => (typeof selector === 'function' ? selector(store.getSnapshot()) : store.getSnapshot()));
          permissionHookCache?.set(store, hook);
        }
        return hook;
      }

      function renderPermissionSeat(props, ctx, self) {
        const visorSettings = useVisorSettings();
        // 查找会抛（见 shadowedPermissionEntry）：只有「宿主确实没有权限条目」才返回 null。
        const entry = shadowedPermissionEntry(ctx, self);
        if (!entry) return null;
        const selection = typeof props.useProjection === 'function' ? props.useProjection('permissions') : undefined;
        const mode = selection?.currentValue;
        const face = permissionFace(entry, props.sessionId);
        const extra = face.catalog ? { usePermissionCatalog: observableHookOf(face.catalog) } : {};
        return h(
          'div',
          { className: 'dsc-perm', 'data-dsc-perm': visorSettings.modules.permissionTint === false ? 'off' : (PERMISSION_TONE[mode] ?? 'default') },
          h(entry.component, { ...props, ...face.rest, ...extra }),
        );
      }

      // ------------------------------------------------------------------
      // 输入框下方 TPS / 花费 / 缓存 / 上下文 HUD（conversation.composer.dock）
      // ------------------------------------------------------------------

      const RECENT_TPS_STEPS = 20;
      const CONTEXT_WARN_PERCENT = 50;
      const CONTEXT_DANGER_PERCENT = 70;
      const USD_CNY = 7.2;
      const usdPrice = (input, hit, output) => ({
        input: Number((input * USD_CNY).toFixed(4)),
        hit: Number((hit * USD_CNY).toFixed(4)),
        output: Number((output * USD_CNY).toFixed(4)),
        usd: { input, hit, output },
      });
      // DeepSeek 官方人民币价目（元/百万 token，空闲价；高峰翻倍），其余内置模型按公开美元挂牌价 × usdCny 折算（默认 7.2，可在 Visor 设置调整/覆盖）。
      const TPS_PRICES = {
        'deepseek-flash': { input: 1, hit: 0.02, output: 4, deepseek: true },
        'deepseek-v4-pro': { input: 4.5, hit: 0.15, output: 13.5, deepseek: true },
        'glm-5.3': usdPrice(1.4, 0.26, 4.4),
        'glm-5.3-flash': usdPrice(0.15, 0.03, 0.5),
        'glm-5.3-flashx': usdPrice(0.37, 0.075, 1.25),
        'glm-5.4': usdPrice(1.4, 0.26, 4.4),
        'glm-5.2': usdPrice(1.4, 0.26, 4.4),
        'glm-5.1': usdPrice(1.4, 0.26, 4.4),
        'glm-5': usdPrice(1, 0.2, 3.2),
        'glm-5-turbo': usdPrice(1.2, 0.24, 4),
        'glm-4.7': usdPrice(0.6, 0.11, 2.2),
        'glm-4.7-flashx': usdPrice(0.07, 0.01, 0.4),
        'mimo-v2.6-pro': usdPrice(0.435, 0.0036, 0.87),
        'mimo-v2.6-pro-ultraspeed': usdPrice(4.35, 0.036, 8.7),
        'mimo-v2.6-flash': usdPrice(0.14, 0.0028, 0.28),
        'gpt-5': usdPrice(1.25, 0.125, 10),
        'gpt-4.1': usdPrice(2, 0.5, 8),
        'o3': usdPrice(2, 0.5, 8),
        'claude-sonnet-4': usdPrice(3, 0.3, 15),
        'claude-opus-4': usdPrice(15, 1.5, 75),
        'gemini-2.5-pro': usdPrice(1.25, 0.3125, 10),
        'gemini-2.5-flash': usdPrice(0.3, 0.075, 2.5),
        'qwen3.8-max': usdPrice(1.5, 0.15, 4.5),
        'qwen3.8-flash': usdPrice(0.15, 0.016, 0.47),
        'kimi-k3': usdPrice(2, 0.2, 10),
        'kimi-k2.6': usdPrice(0.95, 0.16, 4),
        'minimax-m3': usdPrice(0.3, 0.03, 1.2),
        'minimax-m2.7': usdPrice(0.3, 0.03, 1.2),
      };
      const TPS_MODEL_ALIASES = {
        'deepseek-v4-flash': 'deepseek-flash',
        'deepseek-v4-flash-vision-exp': 'deepseek-flash',
        'deepseek-v4.1-flash': 'deepseek-flash',
        'deepseek-v4.1-flash-1017': 'deepseek-flash',
        'deepseek-v4.1-flash-1214': 'deepseek-flash',
        'deepseek-v4-pro-0813': 'deepseek-v4-pro',
        'claude-sonnet-4-0': 'claude-sonnet-4',
        'claude-opus-4-0': 'claude-opus-4',
      };

      function normalizeModel(model) {
        return String(model).trim().toLowerCase().replace(/^.*\//, '');
      }

      function canonicalModel(model) {
        const key = normalizeModel(model);
        return TPS_MODEL_ALIASES[key] ?? key;
      }

      function parseCustomPrices(text) {
        const map = {};
        if (typeof text !== 'string' || !text.trim()) return map;
        for (const rawLine of text.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line || line.startsWith('#')) continue;
          const eq = line.indexOf('=');
          if (eq <= 0) continue;
          const key = normalizeModel(line.slice(0, eq));
          if (!key) continue;
          const rhs = line.slice(eq + 1).trim();
          const isUsd = /\busd$/i.test(rhs);
          const nums = rhs.replace(/\s*(?:usd|cny)$/i, '').split(',').map((s) => Number(s.trim()));
          if (nums.length !== 3 || nums.some((n) => !Number.isFinite(n) || n < 0)) continue;
          map[key] = isUsd
            ? { input: nums[0], hit: nums[1], output: nums[2], isUsd: true, custom: true }
            : { input: nums[0], hit: nums[1], output: nums[2], isUsd: false, custom: true };
        }
        return map;
      }

      /** DeepSeek 官方高峰时段（UTC 周一至周五 01–04、06–10）。 */
      function isDeepSeekPeak(date = new Date()) {
        const day = date.getUTCDay();
        if (day === 0 || day === 6) return false;
        const hour = date.getUTCHours();
        return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
      }

      function priceFor(model, peak = false, options) {
        if (!model) return null;
        const fx = options && Number.isFinite(options.usdCny) && options.usdCny > 0 ? options.usdCny : USD_CNY;
        const rawKey = normalizeModel(model);
        const canonKey = TPS_MODEL_ALIASES[rawKey] ?? rawKey;
        const customMap = options && options.customPrices
          ? (typeof options.customPrices === 'string' ? parseCustomPrices(options.customPrices) : options.customPrices)
          : null;
        const custom = customMap ? (customMap[rawKey] ?? customMap[canonKey]) : null;
        if (custom) {
          const mult = custom.isUsd ? fx : 1;
          return {
            input: Number((custom.input * mult).toFixed(4)),
            hit: Number((custom.hit * mult).toFixed(4)),
            output: Number((custom.output * mult).toFixed(4)),
            deepseek: false,
            peakApplied: false,
            custom: true,
          };
        }
        const base = TPS_PRICES[canonKey];
        if (!base) return null;
        if (base.usd) {
          return {
            input: Number((base.usd.input * fx).toFixed(4)),
            hit: Number((base.usd.hit * fx).toFixed(4)),
            output: Number((base.usd.output * fx).toFixed(4)),
            deepseek: false,
            peakApplied: false,
          };
        }
        const factor = base.deepseek && peak ? 2 : 1;
        return {
          input: base.input * factor,
          hit: base.hit * factor,
          output: base.output * factor,
          deepseek: Boolean(base.deepseek),
          peakApplied: factor === 2,
        };
      }

      function computeCost(usage, rate) {
        if (!usage || !rate) return null;
        const inputTokens = (usage.uncachedInputTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
        return (
          inputTokens * rate.input
          + (usage.cacheReadTokens ?? 0) * rate.hit
          + (usage.outputTokens ?? 0) * rate.output
        ) / 1_000_000;
      }

      function cacheHitPercent(usage) {
        if (!usage) return null;
        const billed = (usage.uncachedInputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
        if (!(billed > 0)) return null;
        const percent = Math.min(100, Math.max(0, (usage.cacheReadTokens ?? 0) / billed * 100));
        return Math.round(percent * 10) / 10;
      }

      function cacheTier(percent, settings) {
        const good = settings && Number.isFinite(settings.cacheGood) ? settings.cacheGood : 95;
        const warn = settings && Number.isFinite(settings.cacheWarn) ? settings.cacheWarn : 85;
        if (percent >= good) return 'green';
        if (percent >= warn) return 'amber';
        return 'red';
      }

      /** 与原生 ContextMeter 同口径（优先 projectedTokens，其次 pressureTokens，四舍五入百分比）。 */
      function contextUsagePercent(pressure) {
        if (!pressure) return null;
        const used = pressure.projectedTokens ?? pressure.pressureTokens;
        const capacity = pressure.contextWindow;
        if (typeof used !== 'number' || typeof capacity !== 'number' || !(capacity > 0)) return null;
        return Math.min(100, Math.round(used / capacity * 100));
      }

      function contextTier(percent, settings) {
        if (percent === null || percent === undefined) return null;
        const warn = settings && Number.isFinite(settings.ctxWarn) ? settings.ctxWarn : CONTEXT_WARN_PERCENT;
        const danger = settings && Number.isFinite(settings.ctxDanger) ? settings.ctxDanger : CONTEXT_DANGER_PERCENT;
        if (percent >= danger) return 'red';
        if (percent > warn) return 'amber';
        return 'green';
      }

      function tpsTier(value, settings) {
        const ultraThreshold = settings && Number.isFinite(settings.tpsUltra) ? settings.tpsUltra : 300;
        if (value > ultraThreshold) return 'ultra';
        if (value >= 250) return 'violet';
        if (value >= 180) return 'blue';
        if (value >= 120) return 'green';
        if (value >= 70) return 'amber';
        return 'red';
      }

      function formatTpsNumber(value) {
        const clamped = Math.max(0, value);
        return clamped >= 10 ? Math.round(clamped) : Math.round(clamped * 10) / 10;
      }

      const emptyRolling = () => ({ lastTokens: null, lastMs: null, lastSteps: null, records: [] });
      const rollingCache = new Map();

      function advanceRollingState(state, stats, maxSamples = RECENT_TPS_STEPS) {
        const base = state ?? emptyRolling();
        if (!stats) return base;
        const cap = Number.isFinite(maxSamples) && maxSamples >= 1 ? Math.round(maxSamples) : RECENT_TPS_STEPS;
        const tokens = stats.decodeTokens ?? 0;
        const ms = stats.decodeMs ?? 0;
        const steps = stats.steps ?? 0;
        if (base.lastTokens === null || base.lastMs === null || base.lastSteps === null) {
          return { ...base, lastTokens: tokens, lastMs: ms, lastSteps: steps };
        }
        const same = tokens === base.lastTokens && ms === base.lastMs && steps === base.lastSteps;
        if (same) return base;
        if (tokens > base.lastTokens && ms > base.lastMs) {
          const record = {
            tokens: tokens - base.lastTokens,
            ms: ms - base.lastMs,
            steps: Math.max(1, steps - base.lastSteps),
          };
          return {
            lastTokens: tokens,
            lastMs: ms,
            lastSteps: steps,
            records: [...base.records, record].slice(-cap),
          };
        }
        if (tokens < base.lastTokens || ms < base.lastMs) {
          return { lastTokens: tokens, lastMs: ms, lastSteps: steps, records: [] };
        }
        return { ...base, lastTokens: tokens, lastMs: ms, lastSteps: steps };
      }

      function rollingFromState(state) {
        const records = state?.records ?? [];
        if (records.length === 0) return null;
        let tokens = 0;
        let ms = 0;
        let steps = 0;
        for (const record of records) {
          tokens += record.tokens;
          ms += record.ms;
          steps += record.steps;
        }
        if (!(ms > 0)) return null;
        return { tps: tokens / (ms / 1000), steps, samples: records.length, tokens, ms };
      }

      const ROLLING_KEY_PREFIX = PLUGIN_ID + ':rolling:v1:';
      const LEDGER_KEY_PREFIX = PLUGIN_ID + ':ledger:v1:';
      const DAILY_KEY = PLUGIN_ID + ':daily:v1';
      const MAX_ROLLING_SESSIONS = 60;
      const MAX_DAILY_DAYS = 31;
      const MAX_SPARK_POINTS = 20;
      let lastRollingTs = 0;

      const storageSyncSource = createRevisionSource();

      function rollingKey(sessionId) {
        return ROLLING_KEY_PREFIX + sessionId;
      }

      function parseRollingRaw(raw) {
        if (!raw) return null;
        try {
          const saved = JSON.parse(raw);
          if (
            saved && Array.isArray(saved.records)
            && saved.records.every((record) =>
              record && Number.isFinite(record.tokens) && record.tokens >= 0
              && Number.isFinite(record.ms) && record.ms >= 0
              && Number.isFinite(record.steps) && record.steps >= 0)
          ) {
            return { ...emptyRolling(), ...saved };
          }
        } catch (error) { /* ignore malformed rolling entry */ }
        return null;
      }

      function peekRolling(sessionId) {
        if (!sessionId) return emptyRolling();
        const cached = rollingCache.get(sessionId);
        if (cached) return cached;
        try {
          const raw = window.localStorage.getItem(rollingKey(sessionId))
            ?? window.localStorage.getItem('dsh-tps-aurora:rolling:v1:' + sessionId);
          const parsed = parseRollingRaw(raw);
          if (parsed) return parsed;
        } catch (error) { /* localStorage 不可用时退回空态 */ }
        return emptyRolling();
      }

      function touchRollingCache(sessionId, state) {
        if (rollingCache.has(sessionId)) rollingCache.delete(sessionId);
        rollingCache.set(sessionId, state);
        while (rollingCache.size > MAX_ROLLING_SESSIONS) {
          const oldest = rollingCache.keys().next().value;
          if (oldest === undefined) break;
          rollingCache.delete(oldest);
        }
      }

      function prunePrefixedStorage(prefix, keepKey, cacheMap) {
        try {
          const storage = window.localStorage;
          if (!storage || typeof storage.length !== 'number') return;
          const entries = [];
          for (let i = 0; i < storage.length; i += 1) {
            const k = storage.key(i);
            if (typeof k === 'string' && k.startsWith(prefix)) {
              let ts = 0;
              try {
                const parsed = JSON.parse(storage.getItem(k) || '');
                if (parsed && Number.isFinite(parsed.updatedAt)) ts = parsed.updatedAt;
              } catch (error) { /* treat corrupt entry as oldest */ }
              entries.push({ key: k, ts });
            }
          }
          if (entries.length <= MAX_ROLLING_SESSIONS) return;
          entries.sort((a, b) => a.ts - b.ts);
          let excess = entries.length - MAX_ROLLING_SESSIONS;
          for (const entry of entries) {
            if (excess <= 0) break;
            if (entry.key === keepKey) continue;
            storage.removeItem(entry.key);
            if (cacheMap) cacheMap.delete(entry.key.slice(prefix.length));
            excess -= 1;
          }
        } catch (error) { /* 存储不可用时静默 */ }
      }

      function loadRolling(sessionId) {
        const cached = rollingCache.get(sessionId);
        if (cached) return cached;
        const state = peekRolling(sessionId);
        touchRollingCache(sessionId, state);
        return state;
      }

      function observeRolling(sessionId, stats, maxSamples) {
        if (!sessionId) return emptyRolling();
        const previous = loadRolling(sessionId);
        const next = advanceRollingState(previous, stats, maxSamples);
        if (next !== previous) {
          lastRollingTs = Math.max(Date.now(), lastRollingTs + 1);
          const stamped = { ...next, updatedAt: lastRollingTs };
          touchRollingCache(sessionId, stamped);
          const key = rollingKey(sessionId);
          try {
            window.localStorage.setItem(key, JSON.stringify(stamped));
            prunePrefixedStorage(ROLLING_KEY_PREFIX, key, rollingCache);
          } catch (error) { /* 存储配额满时静默 */ }
          return stamped;
        }
        return next;
      }

      // ---- Segmented session cost ledger + daily totals + sparkline ----
      const ledgerCache = new Map();
      const emptyLedger = () => ({ last: null, costCny: 0, hasPriced: false, unpricedTokens: 0, lastTtftMs: null, lastTtftSteps: null, spark: [] });
      const dateKeyOf = (date = new Date()) => {
        const y = date.getFullYear();
        const m = String(date.getMonth() + 1).padStart(2, '0');
        const d = String(date.getDate()).padStart(2, '0');
        return y + '-' + m + '-' + d;
      };

      function peekLedger(sessionId) {
        if (!sessionId) return emptyLedger();
        const cached = ledgerCache.get(sessionId);
        if (cached) return cached;
        try {
          const raw = window.localStorage.getItem(LEDGER_KEY_PREFIX + sessionId);
          if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object') return { ...emptyLedger(), ...parsed, spark: Array.isArray(parsed.spark) ? parsed.spark : [] };
          }
        } catch (error) { /* ignore */ }
        return emptyLedger();
      }

      function advanceLedgerState(state, usage, stats, modelName, peak, options) {
        const base = state ?? emptyLedger();
        if (!usage) return base;
        const u = {
          uncached: Math.max(0, usage.uncachedInputTokens ?? 0),
          read: Math.max(0, usage.cacheReadTokens ?? 0),
          write: Math.max(0, usage.cacheWriteTokens ?? 0),
          output: Math.max(0, usage.outputTokens ?? 0),
        };
        const total = u.uncached + u.read + u.write + u.output;
        if (total === 0) return base;
        const prev = base.last;
        const reset = prev && (u.uncached < prev.uncached || u.read < prev.read || u.write < prev.write || u.output < prev.output);
        const delta = (!prev || reset)
          ? u
          : {
              uncached: u.uncached - prev.uncached,
              read: u.read - prev.read,
              write: u.write - prev.write,
              output: u.output - prev.output,
            };
        const deltaTotal = delta.uncached + delta.read + delta.write + delta.output;
        const ttftSteps = stats && typeof stats.ttftSteps === 'number' ? stats.ttftSteps : null;
        const ttftMs = stats && typeof stats.ttftMs === 'number' ? stats.ttftMs : null;
        const ttftChanged = ttftSteps !== null && ttftSteps !== base.lastTtftSteps;
        if (prev && !reset && deltaTotal === 0 && !ttftChanged) return base;

        const rate = modelName ? priceFor(modelName, peak, options) : null;
        const deltaCost = rate ? computeCost({
          uncachedInputTokens: delta.uncached,
          cacheReadTokens: delta.read,
          cacheWriteTokens: delta.write,
          outputTokens: delta.output,
        }, rate) : null;

        let spark = base.spark;
        if (stats && ttftChanged && ttftSteps > (base.lastTtftSteps ?? 0) && ttftMs !== null && ttftMs >= (base.lastTtftMs ?? 0)) {
          const dSteps = ttftSteps - (base.lastTtftSteps ?? 0);
          const dTtft = (ttftMs - (base.lastTtftMs ?? 0)) / Math.max(1, dSteps);
          const cachePct = cacheHitPercent({ uncachedInputTokens: delta.uncached, cacheReadTokens: delta.read, cacheWriteTokens: delta.write });
          const nextPt = { ttftMs: Math.round(dTtft), cachePct, ts: Date.now() };
          spark = [...spark, nextPt].slice(-MAX_SPARK_POINTS);
        }

        const startCost = reset ? 0 : base.costCny;
        const startHasPriced = reset ? false : base.hasPriced;
        const startUnpriced = reset ? 0 : base.unpricedTokens;
        return {
          last: u,
          costCny: startCost + (deltaCost ?? 0),
          hasPriced: startHasPriced || deltaCost !== null,
          unpricedTokens: startUnpriced + (deltaCost === null ? deltaTotal : 0),
          lastTtftMs: ttftMs,
          lastTtftSteps: ttftSteps,
          spark,
          deltaCost: deltaCost ?? 0,
          deltaTokens: reset ? 0 : deltaTotal,
          updatedAt: Date.now(),
        };
      }

      function addDailyDelta(costCny, tokens) {
        if (!(tokens > 0) && !(costCny > 0)) return;
        try {
          const raw = window.localStorage.getItem(DAILY_KEY);
          const map = raw ? JSON.parse(raw) : {};
          const clean = map && typeof map === 'object' && !Array.isArray(map) ? map : {};
          const today = dateKeyOf();
          const cur = clean[today] && typeof clean[today] === 'object' ? clean[today] : { costCny: 0, tokens: 0 };
          clean[today] = {
            costCny: (Number(cur.costCny) || 0) + (Number.isFinite(costCny) ? costCny : 0),
            tokens: (Number(cur.tokens) || 0) + (Number.isFinite(tokens) ? tokens : 0),
            updatedAt: Date.now(),
          };
          const keys = Object.keys(clean).sort();
          while (keys.length > MAX_DAILY_DAYS) delete clean[keys.shift()];
          window.localStorage.setItem(DAILY_KEY, JSON.stringify(clean));
        } catch (error) { /* ignore */ }
      }

      function readDailyTotals() {
        try {
          const raw = window.localStorage.getItem(DAILY_KEY);
          const map = raw ? JSON.parse(raw) : {};
          if (!map || typeof map !== 'object') return { todayCost: 0, weekCost: 0, todayTokens: 0, weekTokens: 0 };
          const now = new Date();
          const todayKey = dateKeyOf(now);
          const todayEntry = map[todayKey] || {};
          let weekCost = 0;
          let weekTokens = 0;
          for (let i = 0; i < 7; i += 1) {
            const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
            const e = map[dateKeyOf(d)];
            if (e && typeof e === 'object') {
              weekCost += Number(e.costCny) || 0;
              weekTokens += Number(e.tokens) || 0;
            }
          }
          return {
            todayCost: Number(todayEntry.costCny) || 0,
            todayTokens: Number(todayEntry.tokens) || 0,
            weekCost,
            weekTokens,
          };
        } catch (error) {
          return { todayCost: 0, weekCost: 0, todayTokens: 0, weekTokens: 0 };
        }
      }

      function observeLedger(sessionId, usage, stats, modelName, peak, options) {
        if (!sessionId || !usage) return emptyLedger();
        const prev = peekLedger(sessionId);
        const isSeed = prev.last === null;
        const next = advanceLedgerState(prev, usage, stats, modelName, peak, options);
        if (next !== prev) {
          const { deltaCost, deltaTokens, ...persisted } = next;
          if (ledgerCache.has(sessionId)) ledgerCache.delete(sessionId);
          ledgerCache.set(sessionId, persisted);
          while (ledgerCache.size > MAX_ROLLING_SESSIONS) {
            const oldest = ledgerCache.keys().next().value;
            if (oldest === undefined) break;
            ledgerCache.delete(oldest);
          }
          const key = LEDGER_KEY_PREFIX + sessionId;
          try {
            window.localStorage.setItem(key, JSON.stringify(persisted));
            prunePrefixedStorage(LEDGER_KEY_PREFIX, key, ledgerCache);
          } catch (error) { /* ignore */ }
          // Skip adding historical session totals on initial seed so opening an old chat does not spike "today".
          if (!isSeed && (deltaCost > 0 || deltaTokens > 0)) addDailyDelta(deltaCost, deltaTokens);
          return persisted;
        }
        return prev;
      }

      function detectAnomalies({ stats, usage, ledger, t }) {
        const out = [];
        if (usage && stats && stats.steps >= 3) {
          const billed = (usage.uncachedInputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
          const pct = cacheHitPercent(usage);
          if (billed >= 50_000 && pct !== null && pct < 50) {
            out.push({ kind: 'cache-drop', text: t('tps.anomaly.cacheDrop', { percent: formatPercent(pct) }) });
          }
        }
        if (stats && stats.ttftSteps >= 3 && stats.ttftMs > 0 && ledger && Array.isArray(ledger.spark) && ledger.spark.length > 0) {
          const avgTtft = stats.ttftMs / stats.ttftSteps;
          const latestTtft = ledger.spark[ledger.spark.length - 1]?.ttftMs ?? 0;
          if (latestTtft > 3000 && latestTtft > avgTtft * 2.5) {
            out.push({ kind: 'ttft-spike', text: t('tps.anomaly.ttftSpike', { value: formatStatDuration(latestTtft, t) }) });
          }
        }
        return out;
      }

      function installStorageSync() {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {};
        const onStorage = (event) => {
          const key = event && event.key;
          if (!key) return;
          if (key === VISOR_SETTINGS_KEY) {
            visorSettingsStore.reloadFromStorage();
          } else if (key === WF_PINS_KEY) {
            wfPinsStore.reloadFromStorage();
          } else if (key.startsWith(ROLLING_KEY_PREFIX)) {
            rollingCache.delete(key.slice(ROLLING_KEY_PREFIX.length));
            storageSyncSource.bump();
          } else if (key.startsWith(LEDGER_KEY_PREFIX)) {
            ledgerCache.delete(key.slice(LEDGER_KEY_PREFIX.length));
            storageSyncSource.bump();
          } else if (key === DAILY_KEY) {
            storageSyncSource.bump();
          }
        };
        window.addEventListener('storage', onStorage);
        return () => window.removeEventListener('storage', onStorage);
      }

      function formatPercent(value) {
        const rounded = Math.round(value * 10) / 10;
        return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
      }

      function formatCompact(value) {
        const scaled = (candidate) => (candidate >= 100 ? String(Math.round(candidate)) : String(Math.round(candidate * 10) / 10));
        if (value < 1_000) return String(value);
        if (value < 1_000_000) return scaled(value / 1_000) + 'K';
        return scaled(value / 1_000_000) + 'M';
      }

      function formatCny(value) {
        if (!Number.isFinite(value) || value <= 0) return '¥0.00';
        if (value >= 1) return '¥' + value.toFixed(2);
        if (value >= 0.01) return '¥' + value.toFixed(3);
        return '¥' + value.toFixed(4);
      }

      function formatMoney(cnyValue, settings) {
        if (settings && settings.currency === 'USD') {
          const fx = Number.isFinite(settings.usdCny) && settings.usdCny > 0 ? settings.usdCny : USD_CNY;
          const usd = cnyValue / fx;
          if (!Number.isFinite(usd) || usd <= 0) return '$0.00';
          if (usd >= 1) return '$' + usd.toFixed(2);
          if (usd >= 0.01) return '$' + usd.toFixed(3);
          return '$' + usd.toFixed(4);
        }
        return formatCny(cnyValue);
      }

      function formatRate(value) {
        return String(Number(value.toFixed(2)));
      }

      function formatExact(value) {
        const num = Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
        return num.toLocaleString('en-US');
      }

      function formatStatDuration(ms, t) {
        if (!Number.isFinite(ms) || ms < 0) return '—';
        const sec = ms / 1000;
        const tenths = Math.round(sec * 10);
        if (tenths < 600) {
          const rounded = sec > 0 && tenths === 0 ? '<0.1' : String(tenths / 10);
          return t('tps.dialog.durationSec', { seconds: rounded });
        }
        const whole = Math.round(sec);
        if (whole < 3600) {
          return t('tps.dialog.durationMin', { minutes: Math.floor(whole / 60), seconds: whole % 60 });
        }
        return t('tps.dialog.durationHour', { hours: Math.floor(whole / 3600), minutes: Math.floor((whole % 3600) / 60) });
      }

      function tierStyle(tier) {
        return { '--dsc-tps-c': 'var(--dsc-tps-' + (tier === 'ultra' ? 'violet' : tier) + ')' };
      }

      function Sparkline({ records, tier, t }) {
        const points = useMemo(() => {
          if (!Array.isArray(records)) return [];
          return records
            .filter((r) => r && r.ms > 0 && r.tokens > 0)
            .map((r) => formatTpsNumber(r.tokens / (r.ms / 1000)));
        }, [records]);
        if (points.length < 2) return null;
        const w = 180;
        const ht = 28;
        const min = Math.min(...points);
        const max = Math.max(...points);
        const span = Math.max(1, max - min);
        const coords = points.map((v, i) => [
          Number(((i / (points.length - 1)) * w).toFixed(1)),
          Number((ht - 3 - ((v - min) / span) * (ht - 6)).toFixed(1)),
        ]);
        const linePath = coords.map((p, i) => (i === 0 ? 'M' : 'L') + p[0] + ',' + p[1]).join(' ');
        const areaPath = linePath + ' L' + w + ',' + ht + ' L0,' + ht + ' Z';
        const last = coords[coords.length - 1];
        return h(
          'div',
          { className: 'dsc-tps-sparkbox', style: tierStyle(tier || 'green') },
          h(
            'div',
            { className: 'dsc-tps-sparkhead' },
            h('span', null, t('tps.dialog.sparkTitle')),
            h('span', null, t('tps.dialog.sparkRange', { min, max })),
          ),
          h(
            'svg',
            { className: 'dsc-tps-sparksvg', viewBox: '0 0 ' + w + ' ' + ht, preserveAspectRatio: 'none', 'aria-hidden': 'true' },
            h('path', { className: 'dsc-tps-sparkarea', d: areaPath }),
            h('path', { className: 'dsc-tps-sparkline', d: linePath }),
            h('circle', { className: 'dsc-tps-sparkdot', cx: last[0], cy: last[1], r: 2.3 }),
          ),
        );
      }

      function GaugeIcon() {
        return h(
          'svg',
          { className: 'dsc-tps-icon', viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', 'aria-hidden': 'true' },
          h('path', { d: 'M2.5 10.6a5.7 5.7 0 1 1 11 0', stroke: 'currentColor', strokeWidth: 1.35, strokeLinecap: 'round' }),
          h('path', { d: 'M8 9.3 10.9 5.5', stroke: 'currentColor', strokeWidth: 1.45, strokeLinecap: 'round' }),
          h('circle', { cx: 8, cy: 9.3, r: 1.15, fill: 'currentColor' }),
        );
      }

      function DatabaseIcon() {
        return h(
          'svg',
          { className: 'dsc-tps-icon', viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', 'aria-hidden': 'true' },
          h('ellipse', { cx: 8, cy: 3.8, rx: 4.5, ry: 1.9, stroke: 'currentColor', strokeWidth: 1.25 }),
          h('path', { d: 'M3.5 3.8v4.1c0 1.1 2 1.9 4.5 1.9s4.5-.8 4.5-1.9V3.8', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round' }),
          h('path', { d: 'M3.5 7.9v4.1c0 1.1 2 1.9 4.5 1.9s4.5-.8 4.5-1.9V7.9', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round' }),
        );
      }

      function ActivityHud(props) {
        const visorSettings = useVisorSettings();
        const storageRev = useSyncExternalStore(storageSyncSource.subscribe, storageSyncSource.getSnapshot);
        void storageRev;
        const useProjection = props.useProjection;
        const t = useMemo(() => makeT(props.t, props.lang), [props.t, props.lang]);
        const perfStore = props.performanceUsage;
        const performanceMode = useSyncExternalStore(perfStore.subscribe, perfStore.getSnapshot);
        const stats = useProjection('sessionStats');
        const usage = useProjection('tokenUsage');
        const selection = useProjection('modelSelection');
        const pressure = useProjection('contextPressure');
        const compact = performanceMode === 'compact';
        const hudEnabled = visorSettings.modules.hud !== false;

        const [open, setOpen] = useState(false);
        const openRef = useRef(false);
        openRef.current = open;
        const anchorRef = useRef(null);
        const rootRef = useRef(null);
        const close = useCallback(() => setOpen(false), []);
        useEffect(() => (props.popoverCoord ? props.popoverCoord.register(close) : undefined), [props.popoverCoord, close]);
        const toggle = useCallback(() => {
          if (openRef.current) {
            setOpen(false);
          } else {
            if (props.popoverCoord) props.popoverCoord.opened(close);
            setOpen(true);
          }
        }, [props.popoverCoord, close]);

        const model = selection?.lastUsed ?? selection?.next ?? null;
        const modelName = model?.model ?? t('tps.session.nomodel');
        const peak = isDeepSeekPeak();
        const priceOpts = useMemo(() => ({ usdCny: visorSettings.usdCny, customPrices: visorSettings.customPrices }), [visorSettings.usdCny, visorSettings.customPrices]);

        const hasStats = hudEnabled && Boolean(stats && stats.steps > 0);
        const [, setRollingTick] = useState(0);
        const rollingBase = props.sessionId ? peekRolling(props.sessionId) : emptyRolling();
        const rollingNext = hasStats ? advanceRollingState(rollingBase, stats, visorSettings.rollingWindow) : rollingBase;
        const recent = rollingFromState(rollingNext);
        const ledgerSnap = props.sessionId ? peekLedger(props.sessionId) : emptyLedger();
        useEffect(() => {
          if (!hasStats || !props.sessionId) return;
          const prev = rollingCache.get(props.sessionId);
          const saved = observeRolling(props.sessionId, stats, visorSettings.rollingWindow);
          const prevL = ledgerCache.get(props.sessionId);
          const savedL = usage ? observeLedger(props.sessionId, usage, stats, model?.model ?? null, peak, priceOpts) : prevL;
          if (saved !== prev || savedL !== prevL) setRollingTick((n) => n + 1);
        }, [hasStats, props.sessionId, stats?.decodeTokens, stats?.decodeMs, stats?.steps, stats?.ttftMs, stats?.ttftSteps, usage?.uncachedInputTokens, usage?.cacheReadTokens, usage?.cacheWriteTokens, usage?.outputTokens, model?.model, visorSettings.rollingWindow, priceOpts]);

        // Diagnostic attribute so regressions in host ContextMeter DOM (CSS :has() match) are detectable.
        useEffect(() => {
          const el = rootRef.current;
          if (!el || !hasStats || typeof document === 'undefined') return;
          try {
            const matched = Boolean(document.querySelector('[data-composer-dock] button[aria-haspopup="dialog"]:not(.dsc-tps-trigger):has(svg circle + circle)'));
            el.setAttribute('data-dsc-ctx-matched', matched ? 'true' : 'false');
          } catch (error) { /* ignore unsupported :has */ }
        }, [hasStats, pressure?.projectedTokens, pressure?.pressureTokens]);

        const sessionTps = stats && stats.decodeMs > 0 ? stats.decodeTokens / (stats.decodeMs / 1000) : null;
        const tps = recent ? recent.tps : sessionTps;
        const tpsNumber = tps === null ? null : formatTpsNumber(tps);
        const tier = tpsNumber === null ? null : tpsTier(tpsNumber, visorSettings);
        const ultra = tier === 'ultra';
        const hasVisible = hasStats && (!compact || tpsNumber !== null || Boolean(usage));

        const wasUltra = useRef(false);
        const [burstKey, setBurstKey] = useState(0);
        useEffect(() => {
          if (ultra && !wasUltra.current) setBurstKey((key) => key + 1);
          wasUltra.current = ultra;
        }, [ultra]);
        useEffect(() => {
          setOpen(false);
        }, [props.sessionId]);
        useEffect(() => {
          if (!hasVisible) setOpen(false);
        }, [hasVisible]);

        if (!hasStats) return null;

        const contextPercent = contextUsagePercent(pressure);
        const contextLevel = contextTier(contextPercent, visorSettings);
        const countsText = t('tps.counts', { turns: stats.turns, steps: stats.steps });
        const countsTitle = t('tps.counts.tooltip', { turns: stats.turns, steps: stats.steps });
        const speedTitle = tpsNumber === null ? undefined : recent
          ? t('tps.speed.tooltip', {
              tps: tpsNumber,
              tier: t('tps.tier.' + tier),
              steps: recent.steps,
              samples: recent.samples,
              average: sessionTps === null ? '—' : formatTpsNumber(sessionTps),
            })
          : t('tps.speed.tooltip.session', { tps: tpsNumber, tier: t('tps.tier.' + tier) });

        const rate = model ? priceFor(model.model, peak, priceOpts) : null;
        const fallbackCost = usage && rate ? computeCost(usage, rate) : null;
        const cost = ledgerSnap.hasPriced ? ledgerSnap.costCny : fallbackCost;
        const period = rate
          ? t(rate.custom ? 'tps.session.period.custom' : rate.peakApplied ? 'tps.session.period.peak' : rate.deepseek ? 'tps.session.period.offPeak' : 'tps.session.period.list')
          : '';
        const isUsd = visorSettings.currency === 'USD';
        const rateText = rate
          ? t('tps.session.rate', {
              input: formatRate(isUsd ? rate.input / visorSettings.usdCny : rate.input),
              hit: formatRate(isUsd ? rate.hit / visorSettings.usdCny : rate.hit),
              output: formatRate(isUsd ? rate.output / visorSettings.usdCny : rate.output),
            })
          : '';
        const costText = cost === null ? t('tps.session.unknown') : t('tps.session.cost', { amount: formatMoney(cost, visorSettings) });
        const anomalies = detectAnomalies({ stats, usage, ledger: ledgerSnap, t });
        const daily = open ? readDailyTotals() : null;

        let costChip = null;
        if (usage) {
          const title = rate
            ? t('tps.session.tooltip', {
                amount: costText,
                model: modelName,
                period,
                rate: rateText,
              })
            : t('tps.session.norate.tooltip', { model: modelName });
          costChip = h(
            'span',
            { className: 'dsc-tps-cost', title: open ? undefined : title, 'data-cost-known': cost !== null ? 'true' : 'false' },
            h('span', { className: 'dsc-tps-coin', 'aria-hidden': 'true' }, isUsd ? '$' : '¥'),
            h('span', { className: 'dsc-tps-cost-label' }, t('tps.session.label')),
            h('span', { className: 'dsc-tps-cost-val' }, costText),
          );
        }

        const detailRows = [];
        if (typeof stats.llmMs === 'number' && stats.llmMs > 0) {
          detailRows.push({ key: 'llm', label: t('tps.dialog.llmTime'), value: formatStatDuration(stats.llmMs, t) });
        }
        if (typeof stats.toolMs === 'number' && stats.toolMs > 0) {
          detailRows.push({ key: 'tool', label: t('tps.dialog.toolTime'), value: formatStatDuration(stats.toolMs, t) });
        }
        if (typeof stats.ttftSteps === 'number' && stats.ttftSteps > 0 && typeof stats.ttftMs === 'number' && stats.ttftMs >= 0) {
          detailRows.push({ key: 'ttft', label: t('tps.dialog.ttft'), value: formatStatDuration(stats.ttftMs / stats.ttftSteps, t) });
        }
        if (tpsNumber !== null) {
          detailRows.push({
            key: 'speed',
            label: t('tps.dialog.speed'),
            value: t('tps.dialog.speedValue', { tps: tpsNumber, tier: t('tps.tier.' + tier) }),
            tier,
          });
          if (recent && sessionTps !== null) {
            detailRows.push({ key: 'speedAvg', label: t('tps.dialog.speedAvg'), value: formatTpsNumber(sessionTps) + ' tok/s' });
          }
        }
        if (usage) {
          detailRows.push({ key: 'cost', label: t('tps.dialog.cost'), value: costText });
        }
        if (model?.model) {
          detailRows.push({ key: 'model', label: t('tps.dialog.model'), value: model.model, title: model.model });
        }
        if (detailRows.length === 0) {
          detailRows.push({ key: 'turns', label: t('tps.dialog.turns'), value: String(stats.turns) });
          detailRows.push({ key: 'steps', label: t('tps.dialog.steps'), value: String(stats.steps) });
        }

        const popTitle = t('tps.dialog.activityTitle');
        return h(
          'span',
          {
            ref: rootRef,
            className: 'dsc-tps-root',
            'data-dsc-hud': 'activity',
            'data-context-tier': contextLevel ?? undefined,
            'data-performance-usage': compact ? 'compact' : 'detailed',
          },
          hasVisible
            ? h(
                'button',
                {
                  ref: anchorRef,
                  type: 'button',
                  className: 'dsc-tps-trigger',
                  'aria-haspopup': 'dialog',
                  'aria-expanded': open,
                  'aria-label': t('tps.dialog.activityAria', { counts: countsText }),
                  onClick: toggle,
                },
                compact
                  ? null
                  : h(
                      'span',
                      { className: 'dsc-tps-soft', 'data-tps-part': 'counts', title: open ? undefined : countsTitle },
                      h(GaugeIcon),
                      h('span', null, countsText),
                    ),
                tpsNumber !== null
                  ? h(
                      'span',
                      {
                        className: 'dsc-tps-chip dsc-tps-speed',
                        'data-tier': tier,
                        style: tierStyle(tier),
                        title: open ? undefined : speedTitle,
                      },
                      ultra && burstKey > 0
                        ? h('span', { key: burstKey, className: 'dsc-tps-burst', 'aria-hidden': 'true' })
                        : null,
                      h('span', { className: 'dsc-tps-speed-num' }, tpsNumber),
                      h('span', { className: 'dsc-tps-speed-unit' }, 'tok/s'),
                      ultra
                        ? [
                            h('span', { key: 'a', className: 'dsc-tps-spark dsc-tps-spark-a', 'aria-hidden': 'true' }, '✦'),
                            h('span', { key: 'b', className: 'dsc-tps-spark dsc-tps-spark-b', 'aria-hidden': 'true' }, '✧'),
                            h('span', { key: 'c', className: 'dsc-tps-spark dsc-tps-spark-c', 'aria-hidden': 'true' }, '✦'),
                          ]
                        : null,
                    )
                  : null,
                costChip,
                anomalies.length > 0
                  ? h('span', { className: 'dsc-tps-anomaly-dot', title: anomalies.map((a) => a.text).join('\n'), 'aria-label': anomalies[0].text })
                  : null,
              )
            : null,
          hasVisible
            ? h(
                Popover,
                { open, anchorRef, onClose: close, label: popTitle },
                h(
                  'div',
                  { className: 'dsc-tps-pop', 'data-dsc-tps-popover': 'activity' },
                  h(
                    'div',
                    { className: 'dsc-tps-pop-head' },
                    h('span', { className: 'dsc-tps-pop-title' }, h(GaugeIcon), h('span', null, popTitle)),
                    h(
                      'span',
                      { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
                      h('span', { className: 'dsc-tps-pop-val' }, countsText),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dsc-tps-gear',
                          title: t('tps.dialog.settings'),
                          'aria-label': t('tps.dialog.settings'),
                          onClick: () => {
                            setOpen(false);
                            visorSettingsModalStore.open({ lang: props.lang, t });
                          },
                        },
                        ICON.settings(),
                      ),
                    ),
                  ),
                  h('div', { className: 'dsc-tps-pop-rule', 'aria-hidden': 'true' }),
                  h(
                    'dl',
                    { className: 'dsc-tps-dl', 'data-session-stats-details': 'true' },
                    detailRows.map((row) =>
                      h(
                        React.Fragment,
                        { key: row.key },
                        h('dt', { className: 'dsc-tps-dt' }, row.label),
                        h(
                          'dd',
                          {
                            className: 'dsc-tps-dd',
                            'data-tier': row.tier ?? undefined,
                            style: row.tier ? tierStyle(row.tier) : undefined,
                            title: row.title,
                          },
                          row.value,
                        ),
                      ),
                    ),
                  ),
                  anomalies.map((item) => h('div', { key: item.kind, className: 'dsc-tps-anomaly' }, h('span', { className: 'dsc-tps-anomaly-dot', 'aria-hidden': 'true' }), item.text)),
                  h(Sparkline, { records: rollingNext.records, tier, t }),
                  daily && (daily.todayTokens > 0 || daily.weekTokens > 0 || daily.todayCost > 0 || daily.weekCost > 0)
                    ? h(
                        'div',
                        { className: 'dsc-tps-totals' },
                        h('span', null, t('tps.dialog.todayCost') + ': ' + formatMoney(daily.todayCost, visorSettings)),
                        h('span', null, t('tps.dialog.weekCost') + ': ' + formatMoney(daily.weekCost, visorSettings)),
                      )
                    : null,
                  usage
                    ? h(
                        'p',
                        { className: 'dsc-tps-pop-note' },
                        rate
                          ? t(isUsd ? 'tps.dialog.rateNoteUsd' : 'tps.dialog.rateNote', {
                              period,
                              input: formatRate(isUsd ? rate.input / visorSettings.usdCny : rate.input),
                              hit: formatRate(isUsd ? rate.hit / visorSettings.usdCny : rate.hit),
                              output: formatRate(isUsd ? rate.output / visorSettings.usdCny : rate.output),
                            })
                          : t('tps.dialog.noRateNote'),
                      )
                    : null,
                ),
              )
            : null,
        );
      }

      function UsageHud(props) {
        const visorSettings = useVisorSettings();
        const useProjection = props.useProjection;
        const t = useMemo(() => makeT(props.t, props.lang), [props.t, props.lang]);
        const usage = useProjection('tokenUsage');
        const [open, setOpen] = useState(false);
        const openRef = useRef(false);
        openRef.current = open;
        const anchorRef = useRef(null);
        const close = useCallback(() => setOpen(false), []);
        useEffect(() => (props.popoverCoord ? props.popoverCoord.register(close) : undefined), [props.popoverCoord, close]);
        const toggle = useCallback(() => {
          if (openRef.current) {
            setOpen(false);
          } else {
            if (props.popoverCoord) props.popoverCoord.opened(close);
            setOpen(true);
          }
        }, [props.popoverCoord, close]);

        const billed = usage ? (usage.uncachedInputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) : 0;
        const total = usage ? billed + (usage.outputTokens ?? 0) : 0;
        const hasUsage = visorSettings.modules.hud !== false && Boolean(usage && total > 0);

        useEffect(() => {
          setOpen(false);
        }, [props.sessionId]);
        useEffect(() => {
          if (!hasUsage) setOpen(false);
        }, [hasUsage]);

        if (!hasUsage) return null;

        const percent = cacheHitPercent(usage);
        const percentText = percent === null ? null : formatPercent(percent);
        const tier = percent === null ? null : cacheTier(percent, visorSettings);
        const cacheTitle = percent === null ? undefined : t('tps.cache.tooltip', { percent: percentText });
        const tokenText = t('tps.tokens', { value: formatCompact(total) });
        const exactTotal = t('tps.tokens', { value: formatExact(total) });
        const tokensTitle = t('tps.tokens.tooltip', {
          total: tokenText,
          input: formatCompact(billed),
          output: formatCompact(usage.outputTokens ?? 0),
          cache: formatCompact(usage.cacheReadTokens ?? 0),
        });
        const popTitle = t('tps.dialog.usageTitle');

        const usageRows = [];
        if (percent !== null) {
          usageRows.push({ key: 'cacheHit', label: t('tps.dialog.cacheHit'), value: percentText + '%', tier });
        }
        usageRows.push(
          { key: 'uncachedInput', label: t('tps.dialog.uncachedInput'), value: formatExact(usage.uncachedInputTokens ?? 0) },
          { key: 'cacheRead', label: t('tps.dialog.cacheRead'), value: formatExact(usage.cacheReadTokens ?? 0) },
          { key: 'cacheWrite', label: t('tps.dialog.cacheWrite'), value: formatExact(usage.cacheWriteTokens ?? 0) },
          { key: 'output', label: t('tps.dialog.output'), value: formatExact(usage.outputTokens ?? 0) },
        );
        if (typeof usage.reasoningTokens === 'number' && usage.reasoningTokens > 0) {
          usageRows.push({ key: 'reasoning', label: t('tps.dialog.reasoning'), value: formatExact(usage.reasoningTokens) });
        }

        return h(
          'span',
          {
            className: 'dsc-tps-root',
            'data-dsc-hud': 'usage',
          },
          h(
            'button',
            {
              ref: anchorRef,
              type: 'button',
              className: 'dsc-tps-trigger',
              'aria-haspopup': 'dialog',
              'aria-expanded': open,
              'aria-label': t('tps.dialog.usageAria', { total: tokenText }),
              onClick: toggle,
            },
            h(
              'span',
              { className: 'dsc-tps-soft', 'data-tps-part': 'total', title: open ? undefined : tokensTitle },
              h(DatabaseIcon),
              h('span', null, tokenText),
            ),
            percent === null
              ? null
              : h(
                  'span',
                  {
                    className: 'dsc-tps-chip dsc-tps-cache',
                    'data-tier': tier,
                    style: tierStyle(tier),
                    title: open ? undefined : cacheTitle,
                  },
                  h('span', { className: 'dsc-tps-cache-val' }, t('tps.cache.hit', { percent: percentText })),
                ),
          ),
          h(
            Popover,
            { open, anchorRef, onClose: close, label: popTitle },
            h(
              'div',
              { className: 'dsc-tps-pop', 'data-dsc-tps-popover': 'usage' },
              h(
                'div',
                { className: 'dsc-tps-pop-head' },
                h('span', { className: 'dsc-tps-pop-title' }, h(DatabaseIcon), h('span', null, popTitle)),
                h('span', { className: 'dsc-tps-pop-val' }, exactTotal),
              ),
              h('div', { className: 'dsc-tps-pop-rule', 'aria-hidden': 'true' }),
              h(
                'dl',
                { className: 'dsc-tps-dl', 'data-session-stats-usage': 'true' },
                usageRows.map((row) =>
                  h(
                    React.Fragment,
                    { key: row.key },
                    h('dt', { className: 'dsc-tps-dt' }, row.label),
                    h(
                      'dd',
                      {
                        className: 'dsc-tps-dd',
                        'data-tier': row.tier ?? undefined,
                        style: row.tier ? tierStyle(row.tier) : undefined,
                      },
                      row.value,
                    ),
                  ),
                ),
              ),
            ),
          ),
        );
      }

      // ------------------------------------------------------------------
      // 插件装配
      // ------------------------------------------------------------------

      return {
        // 只把缺了就跑不起来的服务列为必需；remote / sidebarRight / modelDirectories / jobs / configForms 都是可选项，
        // 缺席的宿主上对应功能退回缺省或不出现，其余部分照常（见 apply 里的 ctx.inject）。
        inject: ['slots', 'sessions', 'uiWorkspace', 'locale'],
        apply(ctx) {
          // 可选服务的落点：到位 / 撤离时由 ctx.inject 更新，使用处一律判空。
          // Cordis 4.2 严格校验 inject 声明：任何未列入顶层 inject 的服务都不能直接读 `ctx.<name>`，
          // 必须只经对应 `ctx.inject([name], (scope) => ...)` 的 scope 接入。
          const services = { remote: undefined, sidebarRight: undefined, modelDirectories: undefined };
          ctx.inject(['remote'], (scope) => {
            services.remote = scope.remote;
            return () => {
              services.remote = undefined;
            };
          });
          ctx.inject(['sidebarRight'], (scope) => {
            services.sidebarRight = scope.sidebarRight;
            return () => {
              services.sidebarRight = undefined;
            };
          });
          // ui-chat.performanceUsage（compact / detailed）：订阅 configForms 的 ui-chat 表单，缺席时默认 detailed。
          const performanceUsageStore = (() => {
            let currentForm = null;
            let unsubForm = null;
            const listeners = new Set();
            const notify = () => {
              listeners.forEach((fn) => {
                try { fn(); } catch (error) { /* ignore */ }
              });
            };
            return {
              setForm(form) {
                if (currentForm === form) return;
                if (typeof unsubForm === 'function') {
                  try { unsubForm(); } catch (error) { /* ignore */ }
                  unsubForm = null;
                }
                currentForm = form ?? null;
                if (currentForm && typeof currentForm.subscribe === 'function') {
                  unsubForm = currentForm.subscribe(notify);
                }
                notify();
              },
              getSnapshot() {
                return currentForm?.getSnapshot?.()?.value?.performanceUsage ?? 'detailed';
              },
              subscribe(listener) {
                listeners.add(listener);
                return () => listeners.delete(listener);
              },
            };
          })();
          ctx.inject(['configForms'], (scope) => {
            const forms = scope.configForms;
            performanceUsageStore.setForm(typeof forms?.get === 'function' ? forms.get('ui-chat') ?? null : null);
            return () => performanceUsageStore.setForm(null);
          });
          let lang = 'zh';
          try {
            const active = ctx.locale?.getLocale?.()?.active;
            if (typeof active === 'string') lang = active.toLowerCase().startsWith('zh') ? 'zh' : 'en';
          } catch (error) {
            lang = 'zh';
          }
          // 界面语言可以在运行中切换：凡是要按语言格式化日期 / 时间的地方，渲染时现取一次，
          // 不要在加载时把语言钉死（额度面板的「12月6日 / Dec 6」就是这么来的）。
          const currentLang = () => {
            try {
              const active = ctx.locale?.getLocale?.()?.active;
              if (typeof active === 'string') return active.toLowerCase().startsWith('zh') ? 'zh' : 'en';
            } catch (error) {
              /* 取不到就沿用加载时的语言 */
            }
            return lang;
          };
          ctx.effect(() => ctx.locale.register(NS, DICTS), PLUGIN_ID + ': dictionaries');
          const t = ctx.locale.bind(NS);

          // 幂等注入：HMR 重建时若上一份样式的清理没跑到，旧标签会和新标签级联叠加，
          // 合并出错误的定位规则（历史 bug：面板被推离胶囊）。先扫掉再插入，保证唯一。
          for (const stale of document.head.querySelectorAll('style[data-plugin="' + PLUGIN_ID + '"]')) stale.remove();
          const style = document.createElement('style');
          style.textContent = CSS;
          style.setAttribute('data-plugin', PLUGIN_ID);
          document.head.appendChild(style);
          ctx.effect(() => () => style.remove(), PLUGIN_ID + ': styles');
          applyReduceMotionAttr(visorSettingsStore.getSnapshot().reduceMotion);
          ctx.effect(() => installStorageSync(), PLUGIN_ID + ': storage-sync');

          const estimateCost = (usage, modelId) => {
            if (!usage || !modelId) return null;
            const s = visorSettingsStore.getSnapshot();
            const rate = priceFor(modelId, isDeepSeekPeak(), { usdCny: s.usdCny, customPrices: s.customPrices });
            return rate ? computeCost(usage, rate) : null;
          };
          const formatMoneyCurrent = (cnyAmount) => formatMoney(cnyAmount, visorSettingsStore.getSnapshot());

          const actions = {
            estimateCost,
            formatMoney: formatMoneyCurrent,
            // 名册 / 目录行上的模型标签：父会话的模型目录（可选服务 modelDirectories，经 ctx.inject 写入 services）把型号 id 翻成显示名。
            // 做成身份稳定的 hook 经 actions 传进胶囊，绝不直接读未声明在顶层 inject 里的 ctx.modelDirectories。
            useModelCatalog: makeModelCatalogHook(() => services.modelDirectories),
            /**
             * 打开一个子智能体子会话：送进**右侧边栏**（官方 openChildAside 同款：sidebarRight.openResource +
             * subagentchat 资源）。地址与官方 subagentChatAddress 逐字一致——必须是带主机名的
             * `dsh-resource://subagentchat/session/…`：宿主的第一道检查就是 startsWith('dsh-resource://')，
             * 少一道斜杠会同步抛错（曾经因此「点了没反应」）。
             * 模式判定与官方对齐：除 external（不是合法地址，宿主只认 one-shot / continuable / unknown）外都送侧栏。
             * 侧栏与回退各自独立 try：侧栏抛错（地址被拒、当前没有挂载的会话面）时 warn 并退回
             * uiWorkspace.openSession（主区切换）；回退也失败才返回 { ok:false }，由调用处给用户可见反馈。
             */
            openSession(address) {
              const sidebar = services.sidebarRight;
              if (address && typeof address === 'object' && address.mode !== 'external'
                && sidebar && typeof sidebar.openResource === 'function') {
                try {
                  const sidebarMode = address.mode === 'one-shot' || address.mode === 'continuable' || address.mode === 'unknown' ? address.mode : 'unknown';
                  const query = new URLSearchParams({ parent: address.parentSessionId, mode: sidebarMode });
                  const resource = 'dsh-resource://subagentchat/session/' + encodeURIComponent(address.childSessionId) + '?' + query;
                  sidebar.openResource(resource, { kind: 'subagentchat', preferNewPane: true });
                  return { ok: true, aside: true };
                } catch (error) {
                  console.warn('[' + PLUGIN_ID + '] right-sidebar open failed, falling back to the main column', error);
                }
              }
              try {
                ctx.uiWorkspace.openSession(address);
                return { ok: true, aside: false };
              } catch (error) {
                console.error('[' + PLUGIN_ID + '] openSession failed', error);
                return { ok: false, error };
              }
            },
            /**
             * 请求中断一个正在运行的子会话。
             * DSH 0.2.2-rc.5 起端点为 `subagents.interruptByUser(childId)`，
             * 成功返回 `{ accepted: true }`；更早的 Host 退回
             * `interruptByParent(childId, parentId, 'continuable')`（RemoteResult 形状）。
             */
            async stopSubagent(parentSessionId, childId) {
              const subagents = services.remote?.subagents;
              if (!subagents) return { ok: false };
              if (typeof subagents.interruptByUser === 'function') return subagents.interruptByUser(childId);
              if (typeof subagents.interruptByParent === 'function') return subagents.interruptByParent(childId, parentSessionId, 'continuable');
              return { ok: false };
            },
            refreshProjections(targetSessionId) {
              try {
                ctx.sessions.refreshProjections(targetSessionId);
              } catch (error) {
                /* 目标不可用时静默：目录行保持可展开，再点一次即可 */
              }
            },
          };
          const wfMount = mountWorkflows(ctx, {
            openSession: actions.openSession,
            stopSubagent: actions.stopSubagent,
            getSubagentTokens: (targetId, sessionsSnap) => WF_LOGIC.aggregateRunTokens({ phases: [], agents: [{ childId: targetId }] }, sessionsSnap),
            estimateCost,
            formatMoney: formatMoneyCurrent,
            useVisorSettings,
            visorSettingsStore,
            wfPinsStore,
            openVisorSettings: () => visorSettingsModalStore.open({ lang: currentLang(), t: makeT(t, currentLang()) }),
            copyTextQuiet,
            settingsIcon: () => ICON.settings(),
            sessions: ctx.sessions,
            uiWorkspace: ctx.uiWorkspace,
            currentLang,
            showToast: (text, tone) => actions.showToast?.(text, tone),
          }, React, ReactDOM);
          actions.wt = wfMount.wt;
          actions.openWorkflowDrawer = wfMount.openWorkflowDrawer;
          actions.openWorkflowsHub = wfMount.openWorkflowsHub;
          actions.stopWorkflow = wfMount.stopWorkflow;
          actions.showToast = wfMount.showToast;

          // jobs 是可选服务。dock 只注册一次：服务到位 / 撤离时只换 holder 里的值并发一次修订通知，
          // 让条目自己重渲染——不重挂（重挂会重放入场动画；卸载期重挂还会把条目留在垂死的 fiber 上）。
          const jobsHolder = { current: undefined };
          const jobsWatch = createRevisionSource();
          const entryProps = (props) => ({ ...props, jobs: jobsHolder, jobsWatch, actions, lang, t });
          ctx.slots.inject(SLOT, () =>
            ctx.slots.register({ name: SLOT, id: TODO_ID, priority: TODO_PRIORITY, order: 0, locale: NS }, (props) => {
              const modalOpen = useSyncExternalStore(visorSettingsModalStore.subscribe, visorSettingsModalStore.getSnapshot);
              const meta = visorSettingsModalStore.meta();
              const modalT = meta.tFn || makeT(t, currentLang());
              return h(
                React.Fragment,
                null,
                h(StatusBoundary, { fallbackProps: entryProps(props) }, h(StatusDock, entryProps(props))),
                modalOpen ? h(VisorSettingsModal, { open: true, onClose: () => visorSettingsModalStore.close(), t: modalT }) : null,
              );
            }),
          );
          ctx.inject(['jobs'], (scope) => {
            jobsHolder.current = scope.jobs;
            jobsWatch.bump();
            return () => {
              jobsHolder.current = undefined;
              jobsWatch.bump();
            };
          });
          // 对话流中的子智能体工具卡（keyed 命中替换内置 DetailsRow；出错时它接管）。
          ctx.slots.inject('tool.call.toolview', () => {
            const d1 = ctx.slots.register({ name: 'tool.call.toolview', key: 'subagent', priority: -1, locale: NS }, (props) => h(SubagentToolRow, { ...props, lang }));
            const d2 = ctx.slots.register({ name: 'tool.call.toolview', key: 'subagent_fork', priority: -1, locale: NS }, (props) => h(SubagentToolRow, { ...props, lang }));
            return () => {
              if (typeof d1 === 'function') d1();
              if (typeof d2 === 'function') d2();
            };
          });
          // 会话时间线里的回合触发标记（团队消息、子智能体结算…）：keyed 接管，
          // 事件带上发送者的头像脸（九色板取色）与身份（senderSessionId ↔ 会话标题）。
          ctx.slots.inject('conversation.chat.node', () =>
            ctx.slots.register({ name: 'conversation.chat.node', key: 'turn-trigger', priority: -1, locale: NS }, (props) => h(TriggerNode, { ...props, lang })),
          );
          // 权限模式触发器配色：同格更优优先级胜出，原样渲染被遮蔽的宿主条目，外面套一层上色属性。
          ctx.slots.inject(PERMISSION_SLOT, () => {
            const PermissionSeat = (props) => renderPermissionSeat(props, ctx, PermissionSeat);
            try {
              // 不写 id：与宿主条目落进同一个选举格（同模型座位）。
              return ctx.slots.register({ name: PERMISSION_SLOT, priority: -2, order: 0, locale: PERMISSION_LOCALE }, PermissionSeat);
            } catch (error) {
              console.error('[' + PLUGIN_ID + '] permission seat registration failed', error);
              return undefined;
            }
          });
          // 团队协作开关专用的 remote.agentTeams：可选服务，单独 inject（官方 dsh-client-ui-agent-team 的 mount 同款：
          // ctx.inject(['remote', 'remote.agentTeams'], …)）。不并进上面的 ctx.inject(['remote'])——那一支还管着
          // 停止子会话，缺 remote.agentTeams 的宿主上不能跟着一起等；它不在时只是不画开关，模型座位其余照常。
          // 服务到位时回调（重）跑、撤离 / 卸载时先跑它返回的 disposer：holder 里只留「切这一个会话」的函数，
          // 再发一次修订通知让模型座位自己重渲染（开关随之出现 / 消失），不重挂座位。
          const agentTeam = { toggle: undefined };
          const agentTeamWatch = createRevisionSource();
          ctx.inject(['remote', 'remote.agentTeams'], (scope) => {
            const teams = scope.remote?.agentTeams;
            agentTeam.toggle = teams && typeof teams.setEnabled === 'function'
              ? (sessionId, enabled) => agentTeamToggle(teams, sessionId, enabled)
              : undefined;
            agentTeamWatch.bump();
            return () => {
              agentTeam.toggle = undefined;
              agentTeamWatch.bump();
            };
          });
          // 模型座位：modelDirectories 是可选服务。到位后同时更新 services.modelDirectories（供名册模型标签读取）
          // 并接管 composer 自带的模型选择器；缺席的宿主上只是没有这一项，插件其余部分照常。
          ctx.inject(['modelDirectories'], (scope) => {
            const models = scope.modelDirectories;
            services.modelDirectories = models;
            let disposeModelSeat;
            try {
              disposeModelSeat = ctx.slots.inject('conversation.input.model', () =>
                ctx.slots.register(
                  {
                    name: 'conversation.input.model',
                    // 不写 id：与宿主条目同样由系统生成 id → 落进同一个选举格，
                    // priority −2 压过宿主（若写不同 id，会各自成格、宿主先注册先赢）。
                    priority: -2,
                    order: 0,
                    locale: NS,
                    inject: (sessionId) => {
                      let directory;
                      let seatAvailable = false;
                      let seatFailed = false;
                      try {
                        directory = models.directoryFor(sessionId);
                        seatAvailable = ctx.sessions.subagentAddress(sessionId) === undefined;
                      } catch (injectError) {
                        directory = undefined;
                        seatAvailable = true;
                        seatFailed = true;
                      }
                      return {
                        available: seatAvailable,
                        seatFailed,
                        directory: seatAvailable && !seatFailed ? directory.store : undefined,
                        load: () => {
                          if (seatAvailable && directory) directory.load().catch(() => { /* 面板内呈现 */ });
                        },
                        resolveText: (text) => badgeText(ctx.locale && typeof ctx.locale.resolveText === 'function' ? ctx.locale.resolveText : undefined, text),
                        select: (selection) => (seatAvailable && directory ? directory.select(selection) : Promise.resolve(undefined)),
                      };
                    },
                  },
                  // 宿主的标准 props 里没有界面语言：按当前语言现取（语言可在运行中切换），
                  // 面板里的日期才会跟着界面语言走。
                  // 团队开关走的是真实接线：remote.agentTeams 到位 / 撤离时这一层跟着重渲染（见上面的 agentTeam）。
                  // 没拿到服务、或宿主没给 sessionId，就不传 onTeamToggle——ModelSeat 不画开关，
                  // 而不是画一个点一下就卡死的（这个开关自加进来就没接过线）。
                  (props) => {
                    useSyncExternalStore(agentTeamWatch.subscribe, agentTeamWatch.getSnapshot);
                    const s = useVisorSettings();
                    if (s.modules.modelPicker === false) {
                      try {
                        const entries = ctx.slots.entries('conversation.input.model');
                        const host = Array.isArray(entries) ? entries.find((e) => e && typeof e.component === 'function' && (e.options?.priority ?? 0) > -2) : null;
                        if (host) {
                          const injectFn = typeof host.inject === 'function' ? host.inject : host.options?.inject;
                          const face = typeof injectFn === 'function' ? injectFn(props.sessionId) ?? {} : {};
                          const { hooks: _h, ...rest } = face;
                          return h(host.component, { ...props, ...rest });
                        }
                      } catch (error) { /* fall back to ModelSeat */ }
                    }
                    const toggle = agentTeam.toggle;
                    const sessionId = props.sessionId;
                    return h(ModelSeat, {
                      ...props,
                      lang: currentLang(),
                      ...(toggle && sessionId !== undefined && sessionId !== null ? { onTeamToggle: (next) => toggle(sessionId, next) } : {}),
                    });
                  },
                ),
              );
            } catch (error) {
              console.error('[' + PLUGIN_ID + '] model seat registration failed', error);
            }
            return () => {
              services.modelDirectories = undefined;
              if (typeof disposeModelSeat === 'function') disposeModelSeat();
            };
          });
          // 输入框下方状态条：以 priority −1 覆盖 conversation.composer.dock 的 activity / usage 两格。
          // 轻量互斥协调器确保鼠标或键盘（Tab+Enter/Space）打开其一时立即关闭另一个。
          const hudPopoverCoord = (() => {
            const closers = new Set();
            return {
              register(fn) {
                closers.add(fn);
                return () => closers.delete(fn);
              },
              opened(except) {
                for (const fn of [...closers]) {
                  if (fn !== except) fn();
                }
              },
            };
          })();
          ctx.slots.inject('conversation.composer.dock', () => {
            const disposeActivity = ctx.slots.register(
              { name: 'conversation.composer.dock', id: 'activity', order: 0, priority: -1, locale: NS },
              (props) => h(ActivityHud, { ...props, lang: currentLang(), performanceUsage: performanceUsageStore, popoverCoord: hudPopoverCoord }),
            );
            const disposeUsage = ctx.slots.register(
              { name: 'conversation.composer.dock', id: 'usage', order: 1, priority: -1, locale: NS },
              (props) => h(UsageHud, { ...props, lang: currentLang(), popoverCoord: hudPopoverCoord }),
            );
            return () => {
              if (typeof disposeActivity === 'function') disposeActivity();
              if (typeof disposeUsage === 'function') disposeUsage();
            };
          });
        },
        __logic: {
          tpsTier,
          cacheTier,
          cacheHitPercent,
          contextUsagePercent,
          contextTier,
          formatTpsNumber,
          advanceRollingState,
          rollingFromState,
          observeRolling,
          MAX_ROLLING_SESSIONS,
          formatPercent,
          formatCompact,
          formatCny,
          formatRate,
          formatExact,
          formatStatDuration,
          priceFor,
          computeCost,
          parseCustomPrices,
          formatMoney,
          advanceLedgerState,
          detectAnomalies,
          quotaBurnForecast,
          normalizeVisorSettings,
          isDeepSeekPeak,
          canonicalModel,
          EFFORT_BUBBLES,
          HIGHSPEED_BUBBLES,
        },
        __workflowLogic: WF_LOGIC,
      };
    },
  });
})();
