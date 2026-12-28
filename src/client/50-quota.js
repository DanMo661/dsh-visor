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

