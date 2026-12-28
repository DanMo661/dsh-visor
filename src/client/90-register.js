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
