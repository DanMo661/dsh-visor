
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

