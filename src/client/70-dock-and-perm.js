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
