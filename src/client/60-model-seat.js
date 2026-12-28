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

