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
    '.dsc-popover{z-index:1100;box-sizing:border-box;position:fixed;width:fit-content;min-width:min(280px,100vw - 24px);max-width:min(340px,100vw - 24px);max-height:min(60dvh,calc(100dvh - 128px));overflow:hidden auto;padding:6px;border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px;cursor:default;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2)}',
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
    '.dsc-modelpop-main .dsc-mrow{width:auto}',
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
    '.dsc-modelpop-foot{flex:none;display:flex;flex-direction:column;gap:2px;margin-top:2px;padding:5px 4px 0;border-top:0.5px solid var(--dsw-alias-border-l1)}',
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
    '@media (prefers-reduced-motion:reduce){.dsc-switch,.dsc-switch-knob,.dsc-chevron svg,.dsc-toolcard-chevron svg,.dsc-trigger-chevron svg{transition:none}}',
    // ---- 团队协作开关行（面板底部，推理等级之下）----
    '.dsc-teamrow{flex:none;display:flex;align-items:center;gap:8px;min-width:0;margin-top:2px;padding:5px 4px 0;border-top:0.5px solid var(--dsw-alias-border-l1)}',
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
    'body[data-ds-dark-theme] .dsc-tps-root{--dsc-tps-red:#ff8b93;--dsc-tps-amber:#ffd166;--dsc-tps-green:#5ee6a8;--dsc-tps-blue:#80c0ff;--dsc-tps-violet:#c9a7ff;--dsc-tps-gold:#ffd58b}',
    '.dsc-tps-icon{display:block;width:14px;height:14px;flex:none;opacity:.78}',
    '.dsc-tps-soft{display:inline-flex;align-items:center;gap:4px;box-sizing:border-box;height:20px;padding:0 8px 0 6px;border-radius:999px;background-color:color-mix(in srgb,var(--dsw-alias-label-primary,#111) 4%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-label-primary,#111) 10%,transparent);color:var(--dsw-alias-label-secondary,#555);font-weight:500;white-space:nowrap;transition:background-color 180ms ease,box-shadow 180ms ease,color 180ms ease}',
    '.dsc-tps-soft .dsc-tps-icon{width:13px;height:13px;opacity:.58}',
    // 原生 ContextMeter 与我们的条目在同一 dock 内相邻；套同款胶囊壳并按 data-context-tier 着色（>50% 黄，≥70% 红脉冲）。
    '[data-composer-dock] button[aria-haspopup="dialog"]{box-sizing:border-box;gap:5px;height:20px;padding:0 8px 0 6px;border:0;border-radius:999px;background-color:color-mix(in srgb,var(--dsc-tps-ctx,var(--dsw-alias-brand-primary,#3964fe)) 8%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsc-tps-ctx,var(--dsw-alias-brand-primary,#3964fe)) 24%,transparent);color:var(--dsc-tps-ctx,var(--dsw-alias-brand-primary,#3964fe));font-family:inherit;font-size:12px;font-weight:500;line-height:20px;transition:background-color 180ms ease,box-shadow 180ms ease,color 180ms ease}',
    '[data-composer-dock] button[aria-haspopup="dialog"]:hover{background-color:color-mix(in srgb,var(--dsc-tps-ctx,var(--dsw-alias-brand-primary,#3964fe)) 15%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsc-tps-ctx,var(--dsw-alias-brand-primary,#3964fe)) 32%,transparent);color:var(--dsc-tps-ctx,var(--dsw-alias-brand-primary,#3964fe))}',
    '[data-composer-dock] button[aria-haspopup="dialog"][aria-expanded="true"]{background-color:color-mix(in srgb,var(--dsc-tps-ctx,var(--dsw-alias-brand-primary,#3964fe)) 18%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsc-tps-ctx,var(--dsw-alias-brand-primary,#3964fe)) 36%,transparent);color:var(--dsc-tps-ctx,var(--dsw-alias-brand-primary,#3964fe))}',
    '[data-composer-dock] button[aria-haspopup="dialog"] svg circle:first-of-type{stroke:color-mix(in srgb,var(--dsc-tps-ctx,var(--dsw-alias-brand-primary,#3964fe)) 22%,transparent)}',
    '[data-composer-dock] button[aria-haspopup="dialog"] svg circle:last-of-type{stroke:var(--dsc-tps-ctx,var(--dsw-alias-brand-primary,#3964fe))}',
    '[data-composer-dock]:has([data-dsc-hud="activity"][data-context-tier="green"]) button[aria-haspopup="dialog"]{--dsc-tps-ctx:#087f5b}',
    '[data-composer-dock]:has([data-dsc-hud="activity"][data-context-tier="amber"]) button[aria-haspopup="dialog"]{--dsc-tps-ctx:#936000}',
    '[data-composer-dock]:has([data-dsc-hud="activity"][data-context-tier="red"]) button[aria-haspopup="dialog"]{--dsc-tps-ctx:#c92a3a;animation:dsc-tps-context-alert 2.6s ease-in-out infinite}',
    'body[data-ds-dark-theme] [data-composer-dock]:has([data-dsc-hud="activity"][data-context-tier="green"]) button[aria-haspopup="dialog"]{--dsc-tps-ctx:#5ee6a8}',
    'body[data-ds-dark-theme] [data-composer-dock]:has([data-dsc-hud="activity"][data-context-tier="amber"]) button[aria-haspopup="dialog"]{--dsc-tps-ctx:#ffd166}',
    'body[data-ds-dark-theme] [data-composer-dock]:has([data-dsc-hud="activity"][data-context-tier="red"]) button[aria-haspopup="dialog"]{--dsc-tps-ctx:#ff8b93}',
    '@keyframes dsc-tps-context-alert{0%,100%{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsc-tps-ctx) 28%,transparent)}50%{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsc-tps-ctx) 46%,transparent),0 0 0 3px color-mix(in srgb,var(--dsc-tps-ctx) 16%,transparent)}}',
    '.dsc-tps-chip{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;height:20px;padding:0 8px;border:0;border-radius:999px;background-color:color-mix(in srgb,var(--dsc-tps-c) 9%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsc-tps-c) 25%,transparent);color:var(--dsc-tps-c);font:inherit;line-height:20px;white-space:nowrap;transition:background-color 180ms ease,box-shadow 180ms ease,color 180ms ease}',
    '@media (hover:hover){.dsc-tps-chip:hover{background-color:color-mix(in srgb,var(--dsc-tps-c) 15%,transparent)}}',
    '.dsc-tps-speed{position:relative;gap:4px;padding:0 8px 0 7px;isolation:isolate}',
    '.dsc-tps-speed::before{content:"";width:5px;height:5px;flex:none;border-radius:50%;background:var(--dsc-tps-c);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsc-tps-c) 18%,transparent)}',
    '.dsc-tps-speed-num{font-size:12px;font-weight:650;letter-spacing:.01em}',
    '.dsc-tps-speed-unit{margin-left:-1px;font-size:10px;font-weight:600;letter-spacing:.03em;opacity:.76}',
    '.dsc-tps-cache{gap:4px;padding:0 8px 0 7px}',
    '.dsc-tps-cache::before{content:"";width:5px;height:5px;flex:none;border-radius:50%;background:var(--dsc-tps-c);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsc-tps-c) 18%,transparent)}',
    '.dsc-tps-cache-val{font-weight:650;letter-spacing:.01em}',
    '.dsc-tps-cost{display:inline-flex;align-items:center;gap:4px;box-sizing:border-box;height:20px;padding:0 8px 0 5px;border-radius:999px;background-color:color-mix(in srgb,var(--dsc-tps-gold) 8%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsc-tps-gold) 20%,transparent);color:var(--dsc-tps-gold);white-space:nowrap}',
    '.dsc-tps-coin{display:inline-grid;place-items:center;width:14px;height:14px;flex:none;border-radius:50%;background:linear-gradient(145deg,#ffe8a3 0%,#efb33e 100%);box-shadow:inset 0 1px 0 rgba(255,255,255,.65),0 0 0 1px rgba(123,83,0,.2);color:#513500;font-family:ui-sans-serif,system-ui,sans-serif;font-size:10px;font-weight:800;line-height:1}',
    '.dsc-tps-cost-label{font-size:10.5px;font-weight:500;letter-spacing:.02em;opacity:.82}',
    '.dsc-tps-cost-val{font-size:12px;font-weight:650;letter-spacing:.01em}',
    '.dsc-tps-speed[data-tier="ultra"]{background-color:transparent;background-image:linear-gradient(105deg,#43238f 0%,#1e4ed8 26%,#0e7490 50%,#5b21b6 76%,#43238f 100%);background-size:200% 100%;color:#fff;box-shadow:0 0 0 1px rgba(165,180,252,.55),0 5px 18px -6px rgba(59,130,246,.9),inset 0 1px 0 rgba(255,255,255,.28);animation:dsc-tps-aurora 4.2s linear infinite}',
    '.dsc-tps-speed[data-tier="ultra"]::before{background:#ecfeff;box-shadow:0 0 0 2px rgba(236,254,255,.22),0 0 9px #67e8f9}',
    '.dsc-tps-speed[data-tier="ultra"] .dsc-tps-speed-unit{opacity:.9}',
    '.dsc-tps-spark{position:absolute;z-index:2;pointer-events:none;color:#a5f3fc;font-size:9px;line-height:1;text-shadow:0 0 8px rgba(103,232,249,.95);animation:dsc-tps-spark 1.8s ease-in-out infinite}',
    '.dsc-tps-spark-a{top:-7px;right:2px}',
    '.dsc-tps-spark-b{bottom:-7px;left:9px;color:#e9d5ff;font-size:8px;animation-delay:.55s}',
    '.dsc-tps-spark-c{top:0;right:-10px;color:#fde68a;font-size:7px;animation-delay:1.05s}',
    '.dsc-tps-burst{position:absolute;inset:-3px;z-index:-1;border:1.5px solid rgba(147,197,253,.95);border-radius:999px;pointer-events:none;animation:dsc-tps-burst .9s ease-out both}',
    '@keyframes dsc-tps-aurora{from{background-position:0% 50%}to{background-position:200% 50%}}',
    '@keyframes dsc-tps-spark{0%,100%{opacity:0;transform:translateY(1px) scale(.55) rotate(0deg)}40%{opacity:1;transform:translateY(-1px) scale(1) rotate(15deg)}70%{opacity:.65;transform:translateY(0) scale(.82) rotate(30deg)}}',
    '@keyframes dsc-tps-burst{from{opacity:.85;transform:scale(.96)}to{opacity:0;transform:scale(1.25)}}',
    '@media (max-width:760px){.dsc-tps-cost-label{display:none}}',
    '@media (prefers-reduced-motion:reduce){.dsc-tps-speed[data-tier="ultra"]{animation:none;background-position:35% 50%}.dsc-tps-spark,.dsc-tps-burst{display:none}[data-composer-dock]:has([data-dsc-hud="activity"][data-context-tier="red"]) button[aria-haspopup="dialog"]{animation:none}}',
  ].join('');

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
              runs.push({ ...node.data, key, turn: turnOf(node) });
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
          let settled = false;
          const place = () => {
            const anchor = anchorRef.current?.getBoundingClientRect();
            const panel = panelRef.current;
            if (!anchor || !panel) return;
            const box = panel.getBoundingClientRect();
            // 首次落位钉住 fit-content 的自然宽度；窗口比面板窄时由 max-width 收窄，所以这里读实际宽度。
            if (pinnedWidth === null) {
              pinnedWidth = box.width;
              panel.style.width = pinnedWidth + 'px';
            }
            const margin = 12;
            const limit = window.innerWidth - margin - box.width;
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
            const top = Math.max(margin, anchor.top - 8 - box.height);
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
          };
          place();
          // 内容增删改面板高度：ResizeObserver 在绘制前就重新落位，不闪。
          const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : null;
          if (observer && panelRef.current) observer.observe(panelRef.current);
          // 触发器平移（胶囊的位移动画、输入区上方行数增减、窗口缩放）不改变它的尺寸，ResizeObserver
          // 不会响应对位变化——打开期间每帧对一次位；数值没变就不写 DOM。
          let frame = requestAnimationFrame(function track() {
            place();
            frame = requestAnimationFrame(track);
          });
          return () => {
            cancelAnimationFrame(frame);
            if (observer) observer.disconnect();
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

      function AgentRow({ agent, now, onOpen, onStop, model, t }) {
        const failedFlag = useTransientFlag(FEEDBACK_MS);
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
        const elapsed = elapsedOf(agent.timing, agent.running, now);
        const detail = agent.title && agent.title !== agent.label ? agent.title : undefined;
        const sub = [detail, modeLabel(agent, t), stateLabel(agent, t), elapsed === undefined ? null : formatDuration(elapsed, t)].filter(Boolean).join(' · ');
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

      /** 面板里的一行：标签 | 大号已用百分比，细进度条，重置时间（5 小时给 HH:mm，周 / 工具给「M月D日」）。 */
      function quotaRow({ id, label, usage, when, t }) {
        const tone = usage.usedPct === null ? undefined : quotaTone(usage.usedPct);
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

        const current = state.current;
        // 额度圆环：只在当前模型走 GLM Coding Plan 路由（provider id 含 coding，如 zai-coding-cn）时请求数据，
        // 其余 provider 零请求、不渲染。hook 必须排在下面「座位不可用就返回 null」之前。
        const codingPlan = current !== null && typeof current.provider === 'string' && current.provider.toLowerCase().includes('coding');
        const quota = useQuota(codingPlan);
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

      function WorkflowDirectory({ runs, onBack, t }) {
        return h(
          'div',
          { key: 'workflows' },
          h(
            'div',
            { className: 'dsc-head' },
            h('button', { type: 'button', className: 'dsc-back', 'aria-label': t('directory.back'), onClick: onBack }, ICON.chevronLeft()),
            h('span', { className: 'dsc-title' }, t('directory.workflow')),
            h('span', { className: 'dsc-count', style: { marginLeft: 'auto' } }, runs.length),
          ),
          h(
            'ul',
            { className: 'dsc-list' },
            runs.map((run, index) => {
              const members = Array.isArray(run.phases) ? run.phases.flatMap((phase) => (Array.isArray(phase?.members) ? phase.members : EMPTY)) : EMPTY;
              const settled = members.filter((member) => member?.status !== 'running').length;
              const status = WORKFLOW_DOT[run.status] ? run.status : 'running';
              return h(
                'li',
                { key: index + ':' + (run.name ?? ''), className: 'dsc-item', 'data-state': status },
                h('span', { className: 'dsc-glyph' }, h('span', { className: 'dsc-lamp dsc-lamp--' + WORKFLOW_DOT[status], 'aria-hidden': true })),
                h(
                  'span',
                  { className: 'dsc-main' },
                  h('span', { className: 'dsc-title', title: run.name }, run.name || t('directory.workflow')),
                  h('span', { className: 'dsc-sub' }, [t('workflow.' + status), members.length ? t('workflow.members', { settled, total: members.length }) : null].filter(Boolean).join(' · ')),
                ),
              );
            }),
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
          body = h(WorkflowDirectory, { runs: workflowRuns, onBack: () => switchView('root'), t });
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
            sections.push(h('ul', { key: 'running', className: 'dsc-list' }, running.map((agent) => h(AgentRow, { key: agent.id, agent, now, onStop: stopChild, onOpen: canNavigate ? openChild : undefined, model: tagOf(agent), t }))));
          }
          if (liveJobsView) sections.push(liveJobsView);
          if (commandsView) sections.push(commandsView);
          // 已结束：最新的在前；后台任务顺排展示。
          // 名额封顶 7 行：活着的全展示，剩下的名额给本轮已结束的，超出部分不渲染也不滚动。
          let budget = Math.max(0, 7 - running.length - liveJobs.length - commands.length);
          const endedShown = ended.slice(0, budget);
          budget -= endedShown.length;
          if (endedShown.length > 0) {
            sections.push(h('ul', { key: 'ended', className: 'dsc-list' }, endedShown.map((agent) => h(AgentRow, { key: agent.id, agent, now, onOpen: canNavigate ? openChild : undefined, model: tagOf(agent), t }))));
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
        // 查找会抛（见 shadowedPermissionEntry）：只有「宿主确实没有权限条目」才返回 null。
        const entry = shadowedPermissionEntry(ctx, self);
        if (!entry) return null;
        const selection = typeof props.useProjection === 'function' ? props.useProjection('permissions') : undefined;
        const mode = selection?.currentValue;
        const face = permissionFace(entry, props.sessionId);
        const extra = face.catalog ? { usePermissionCatalog: observableHookOf(face.catalog) } : {};
        return h(
          'div',
          { className: 'dsc-perm', 'data-dsc-perm': PERMISSION_TONE[mode] ?? 'default' },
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
      });
      // DeepSeek 官方人民币价目（元/百万 token，空闲价；高峰翻倍），其余内置模型按 models.dev 美元挂牌价 × 7.2 折算。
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
      };
      const TPS_MODEL_ALIASES = {
        'deepseek-v4-flash': 'deepseek-flash',
        'deepseek-v4-flash-vision-exp': 'deepseek-flash',
        'deepseek-v4.1-flash': 'deepseek-flash',
        'deepseek-v4.1-flash-1017': 'deepseek-flash',
        'deepseek-v4.1-flash-1214': 'deepseek-flash',
        'deepseek-v4-pro-0813': 'deepseek-v4-pro',
      };

      function normalizeModel(model) {
        return String(model).trim().toLowerCase().replace(/^.*\//, '');
      }

      function canonicalModel(model) {
        const key = normalizeModel(model);
        return TPS_MODEL_ALIASES[key] ?? key;
      }

      /** DeepSeek 官方高峰时段（UTC 周一至周五 01–04、06–10）。 */
      function isDeepSeekPeak(date = new Date()) {
        const day = date.getUTCDay();
        if (day === 0 || day === 6) return false;
        const hour = date.getUTCHours();
        return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
      }

      function priceFor(model, peak = false) {
        if (!model) return null;
        const base = TPS_PRICES[canonicalModel(model)];
        if (!base) return null;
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

      function cacheTier(percent) {
        if (percent >= 95) return 'green';
        if (percent >= 85) return 'amber';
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

      function contextTier(percent) {
        if (percent === null || percent === undefined) return null;
        if (percent >= CONTEXT_DANGER_PERCENT) return 'red';
        if (percent > CONTEXT_WARN_PERCENT) return 'amber';
        return 'green';
      }

      function tpsTier(value) {
        if (value > 300) return 'ultra';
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

      function advanceRollingState(state, stats) {
        const base = state ?? emptyRolling();
        if (!stats) return base;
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
            records: [...base.records, record].slice(-RECENT_TPS_STEPS),
          };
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

      function rollingKey(sessionId) {
        return PLUGIN_ID + ':rolling:v1:' + sessionId;
      }

      function loadRolling(sessionId) {
        const cached = rollingCache.get(sessionId);
        if (cached) return cached;
        let state = emptyRolling();
        try {
          const raw = window.localStorage.getItem(rollingKey(sessionId))
            ?? window.localStorage.getItem('dsh-tps-aurora:rolling:v1:' + sessionId);
          if (raw) {
            const saved = JSON.parse(raw);
            if (
              saved && Array.isArray(saved.records)
              && saved.records.every((record) =>
                record && Number.isFinite(record.tokens) && record.tokens >= 0
                && Number.isFinite(record.ms) && record.ms >= 0
                && Number.isFinite(record.steps) && record.steps >= 0)
            ) state = { ...emptyRolling(), ...saved };
          }
        } catch (error) { /* localStorage 不可用时退回内存 */ }
        rollingCache.set(sessionId, state);
        return state;
      }

      function observeRolling(sessionId, stats) {
        if (!sessionId) return emptyRolling();
        const previous = loadRolling(sessionId);
        const next = advanceRollingState(previous, stats);
        if (next !== previous) {
          rollingCache.set(sessionId, next);
          try {
            window.localStorage.setItem(rollingKey(sessionId), JSON.stringify(next));
          } catch (error) { /* 存储配额满时静默 */ }
        }
        return next;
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

      function formatRate(value) {
        return String(Number(value.toFixed(2)));
      }

      function tierStyle(tier) {
        return { '--dsc-tps-c': 'var(--dsc-tps-' + (tier === 'ultra' ? 'violet' : tier) + ')' };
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
        const useProjection = props.useProjection;
        const t = useMemo(() => makeT(props.t, props.lang), [props.t, props.lang]);
        const perfStore = props.performanceUsage;
        const performanceMode = useSyncExternalStore(perfStore.subscribe, perfStore.getSnapshot);
        const stats = useProjection('sessionStats');
        const usage = useProjection('tokenUsage');
        const selection = useProjection('modelSelection');
        const pressure = useProjection('contextPressure');
        const compact = performanceMode === 'compact';

        const recent = rollingFromState(observeRolling(props.sessionId, stats));
        const sessionTps = stats && stats.decodeMs > 0 ? stats.decodeTokens / (stats.decodeMs / 1000) : null;
        const tps = recent ? recent.tps : sessionTps;
        const tpsNumber = tps === null ? null : formatTpsNumber(tps);
        const tier = tpsNumber === null ? null : tpsTier(tpsNumber);
        const ultra = tier === 'ultra';

        const wasUltra = useRef(false);
        const [burstKey, setBurstKey] = useState(0);
        useEffect(() => {
          if (ultra && !wasUltra.current) setBurstKey((key) => key + 1);
          wasUltra.current = ultra;
        }, [ultra]);

        if (!stats || stats.steps === 0) return null;

        const contextPercent = contextUsagePercent(pressure);
        const contextLevel = contextTier(contextPercent);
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

        let costChip = null;
        if (usage) {
          const model = selection?.lastUsed ?? selection?.next ?? null;
          const peak = isDeepSeekPeak();
          const rate = model ? priceFor(model.model, peak) : null;
          const cost = rate ? computeCost(usage, rate) : null;
          const modelName = model?.model ?? t('tps.session.nomodel');
          const period = rate
            ? t(rate.peakApplied ? 'tps.session.period.peak' : rate.deepseek ? 'tps.session.period.offPeak' : 'tps.session.period.list')
            : '';
          const title = rate
            ? t('tps.session.tooltip', {
                amount: t('tps.session.cost', { amount: formatCny(cost) }),
                model: modelName,
                period,
                rate: t('tps.session.rate', {
                  input: formatRate(rate.input),
                  hit: formatRate(rate.hit),
                  output: formatRate(rate.output),
                }),
              })
            : t('tps.session.norate.tooltip', { model: modelName });
          costChip = h(
            'span',
            { className: 'dsc-tps-cost', title, 'data-cost-known': cost !== null ? 'true' : 'false' },
            h('span', { className: 'dsc-tps-coin', 'aria-hidden': 'true' }, '¥'),
            h('span', { className: 'dsc-tps-cost-label' }, t('tps.session.label')),
            h(
              'span',
              { className: 'dsc-tps-cost-val' },
              cost === null ? t('tps.session.unknown') : t('tps.session.cost', { amount: formatCny(cost) }),
            ),
          );
        }

        return h(
          'span',
          {
            className: 'dsc-tps-root',
            'data-dsc-hud': 'activity',
            'data-context-tier': contextLevel ?? undefined,
            'data-performance-usage': compact ? 'compact' : 'detailed',
          },
          compact
            ? null
            : h(
                'span',
                { className: 'dsc-tps-soft', 'data-tps-part': 'counts', title: countsTitle },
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
                  title: speedTitle,
                  'aria-label': speedTitle,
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
        );
      }

      function UsageHud(props) {
        const useProjection = props.useProjection;
        const t = useMemo(() => makeT(props.t, props.lang), [props.t, props.lang]);
        const usage = useProjection('tokenUsage');
        if (!usage) return null;

        const billed = (usage.uncachedInputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
        const total = billed + (usage.outputTokens ?? 0);
        if (total === 0) return null;

        const percent = cacheHitPercent(usage);
        const percentText = percent === null ? null : formatPercent(percent);
        const tier = percent === null ? null : cacheTier(percent);
        const cacheTitle = percent === null ? undefined : t('tps.cache.tooltip', { percent: percentText });
        const tokenText = t('tps.tokens', { value: formatCompact(total) });
        const tokensTitle = t('tps.tokens.tooltip', {
          total: tokenText,
          input: formatCompact(billed),
          output: formatCompact(usage.outputTokens ?? 0),
          cache: formatCompact(usage.cacheReadTokens ?? 0),
        });

        return h(
          'span',
          {
            className: 'dsc-tps-root',
            'data-dsc-hud': 'usage',
          },
          h(
            'span',
            { className: 'dsc-tps-soft', 'data-tps-part': 'total', title: tokensTitle },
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
                  title: cacheTitle,
                  'aria-label': cacheTitle,
                },
                h('span', { className: 'dsc-tps-cache-val' }, t('tps.cache.hit', { percent: percentText })),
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

          const actions = {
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
                  const query = new URLSearchParams({ parent: address.parentSessionId, mode: address.mode });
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

          // jobs 是可选服务。dock 只注册一次：服务到位 / 撤离时只换 holder 里的值并发一次修订通知，
          // 让条目自己重渲染——不重挂（重挂会重放入场动画；卸载期重挂还会把条目留在垂死的 fiber 上）。
          const jobsHolder = { current: undefined };
          const jobsWatch = createRevisionSource();
          const entryProps = (props) => ({ ...props, jobs: jobsHolder, jobsWatch, actions, lang, t });
          ctx.slots.inject(SLOT, () =>
            ctx.slots.register({ name: SLOT, id: TODO_ID, priority: TODO_PRIORITY, order: 0, locale: NS }, (props) =>
              h(StatusBoundary, { fallbackProps: entryProps(props) }, h(StatusDock, entryProps(props))),
            ),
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
          ctx.slots.inject('conversation.composer.dock', () => {
            const disposeActivity = ctx.slots.register(
              { name: 'conversation.composer.dock', id: 'activity', order: 0, priority: -1, locale: NS },
              (props) => h(ActivityHud, { ...props, lang: currentLang(), performanceUsage: performanceUsageStore }),
            );
            const disposeUsage = ctx.slots.register(
              { name: 'conversation.composer.dock', id: 'usage', order: 1, priority: -1, locale: NS },
              (props) => h(UsageHud, { ...props, lang: currentLang() }),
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
          formatPercent,
          formatCompact,
          formatCny,
          formatRate,
          priceFor,
          computeCost,
          isDeepSeekPeak,
          canonicalModel,
          EFFORT_BUBBLES,
          HIGHSPEED_BUBBLES,
        },
      };
    },
  });
})();
