// 输入框下方 TPS / 缓存 / 本会话花费 / 上下文告警 HUD：
// 1) 纯 Node 逻辑门禁（移植自 dsh-tps-aurora/tests/logic.test.mjs 并补齐边界与粒子几何检查）；
// 2) 浏览器渲染与交互回归（conversation.composer.dock 槽注册、色阶与 >300 极光、compact/detailed 实时切换、
//    上下文 50%/70% 阈值着色与红档脉冲、localStorage 20 采样滚动窗口、英文字典切换）。
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { open, check, summary, sleep, finish } = require('./cdp.cjs');

const CLIENT_SOURCE = process.env.ZUI_CLIENT || path.join(__dirname, '..', 'client.js');

function runPureLogicChecks() {
  const code = fs.readFileSync(CLIENT_SOURCE, 'utf8');
  let definition;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(value) {
          definition = value;
        },
      },
    },
  };
  vm.runInNewContext(code, sandbox, { filename: 'client.js' });

  check('client plugin id is dsh-visor', definition && definition.id === 'dsh-visor', definition && definition.id);
  const reactStub = {
    createElement() { return null; },
    Component: class {},
    useState() { return [null, () => {}]; },
    useRef() { return { current: null }; },
    useEffect() {},
    useLayoutEffect() {},
    useMemo(fn) { return fn(); },
    useCallback(fn) { return fn; },
    useSyncExternalStore() { return null; },
  };
  const plugin = definition.factory((name) => {
    if (name === 'react') return reactStub;
    if (name === 'react-dom') return { createPortal() { return null; } };
    throw new Error('unexpected require: ' + name);
  });
  const logic = plugin.__logic;
  check('plugin exports __logic for pure unit verification', Boolean(logic));

  // TPS formatting & 6-tier colour ladder boundaries
  check('formatTpsNumber rounds >=10 to int and <10 to 1 decimal', logic.formatTpsNumber(298.4) === 298 && logic.formatTpsNumber(68.45) === 68 && logic.formatTpsNumber(9.86) === 9.9 && logic.formatTpsNumber(-5) === 0);
  const tpsCases = [
    [0, 'red'], [69, 'red'], [69.9, 'red'],
    [70, 'amber'], [119.9, 'amber'],
    [120, 'green'], [179.9, 'green'],
    [180, 'blue'], [249.9, 'blue'],
    [250, 'violet'], [300, 'violet'],
    [300.1, 'ultra'], [334, 'ultra'],
  ];
  check('tpsTier boundaries (69/70, 119/120, 179/180, 249/250, 300/>300)', tpsCases.every(([v, tier]) => logic.tpsTier(v) === tier), tpsCases.filter(([v, tier]) => logic.tpsTier(v) !== tier));

  // Cache hit thresholds
  const cacheCases = [[100, 'green'], [95, 'green'], [94.9, 'amber'], [85, 'amber'], [84.9, 'red'], [0, 'red']];
  check('cacheTier boundaries (95 green, 85 amber, <85 red)', cacheCases.every(([v, tier]) => logic.cacheTier(v) === tier));

  // Context occupancy & >50 amber / >=70 red boundaries
  check('contextUsagePercent prefers projectedTokens and guards missing/zero window',
    logic.contextUsagePercent(undefined) === null
    && logic.contextUsagePercent({ pressureTokens: 500, contextWindow: 0 }) === null
    && logic.contextUsagePercent({ pressureTokens: 500, contextWindow: 1000 }) === 50
    && logic.contextUsagePercent({ pressureTokens: 500, projectedTokens: 504, contextWindow: 1000 }) === 50
    && logic.contextUsagePercent({ pressureTokens: 500, projectedTokens: 505, contextWindow: 1000 }) === 51
    && logic.contextUsagePercent({ pressureTokens: 500, projectedTokens: 700, contextWindow: 1000 }) === 70
    && logic.contextUsagePercent({ pressureTokens: 1500, contextWindow: 1000 }) === 100);
  const ctxCases = [[0, 'green'], [50, 'green'], [51, 'amber'], [69, 'amber'], [70, 'red'], [100, 'red'], [null, null], [undefined, null]];
  check('contextTier boundaries (<=50 green, >50 amber, >=70 red)', ctxCases.every(([v, tier]) => logic.contextTier(v) === tier));

  // Usage, model aliases, pricing, cost, peak windows
  const usage = { uncachedInputTokens: 278566, cacheReadTokens: 24727680, cacheWriteTokens: 0, outputTokens: 63310 };
  check('cacheHitPercent calculates rounded 1-decimal percentage', logic.cacheHitPercent(usage) === 98.9 && logic.cacheHitPercent({ uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }) === null);
  check('canonicalModel normalizes provider prefixes and aliases', logic.canonicalModel('DeepSeek-V4.1-Flash') === 'deepseek-flash' && logic.canonicalModel('zai-coding-cn/GLM-5.3-FlashX') === 'glm-5.3-flashx');
  check('priceFor applies DeepSeek peak multiplier and returns null for unknown models',
    logic.priceFor('deepseek-flash', false).input === 1
    && logic.priceFor('deepseek-flash', true).output === 8
    && logic.priceFor('glm-5.4', true).peakApplied === false
    && logic.priceFor('a-model-with-no-price', false) === null);
  check('computeCost calculates CNY estimates accurately',
    logic.computeCost(usage, logic.priceFor('deepseek-flash', false)).toFixed(5) === '1.02636'
    && logic.computeCost(usage, logic.priceFor('deepseek-flash', true)).toFixed(5) === '2.05272');
  check('formatCny and formatCompact formatting',
    logic.formatCny(1.02636) === '¥1.03'
    && logic.formatCny(0.0521) === '¥0.052'
    && logic.formatCny(0.0042) === '¥0.0042'
    && logic.formatCny(0) === '¥0.00'
    && logic.formatCompact(15_400_000) === '15.4M'
    && logic.formatCompact(999) === '999');
  const stubT = (key, vars) => key + ':' + JSON.stringify(vars);
  check('formatExact and formatStatDuration formatting (including 59950ms -> 1m 0s rollover)',
    logic.formatExact(25069556) === '25,069,556'
    && logic.formatExact(0) === '0'
    && logic.formatExact(NaN) === '0'
    && logic.formatStatDuration(12450, stubT) === 'tps.dialog.durationSec:{"seconds":"12.5"}'
    && logic.formatStatDuration(20, stubT) === 'tps.dialog.durationSec:{"seconds":"<0.1"}'
    && logic.formatStatDuration(59949, stubT) === 'tps.dialog.durationSec:{"seconds":"59.9"}'
    && logic.formatStatDuration(59950, stubT) === 'tps.dialog.durationMin:{"minutes":1,"seconds":0}'
    && logic.formatStatDuration(125000, stubT) === 'tps.dialog.durationMin:{"minutes":2,"seconds":5}'
    && logic.formatStatDuration(3599500, stubT) === 'tps.dialog.durationHour:{"hours":1,"minutes":0}'
    && logic.formatStatDuration(3900000, stubT) === 'tps.dialog.durationHour:{"hours":1,"minutes":5}'
    && logic.formatStatDuration(-1, stubT) === '—');
  check('isDeepSeekPeak respects weekday UTC peak windows and weekends',
    logic.isDeepSeekPeak(new Date('2026-12-15T02:00:00Z')) === true
    && logic.isDeepSeekPeak(new Date('2026-12-15T04:00:00Z')) === false
    && logic.isDeepSeekPeak(new Date('2026-12-15T08:00:00Z')) === true
    && logic.isDeepSeekPeak(new Date('2026-12-19T02:00:00Z')) === false);

  // Rolling 20-sample TPS window
  let rolling = logic.advanceRollingState(undefined, { decodeTokens: 5000, decodeMs: 50000, steps: 100 });
  check('rolling baseline alone yields null until a delta arrives', logic.rollingFromState(rolling) === null);
  for (let index = 1; index <= 25; index += 1) {
    rolling = logic.advanceRollingState(rolling, {
      decodeTokens: 5000 + index * 250,
      decodeMs: 50000 + index * 1000,
      steps: 100 + index,
    });
  }
  const recent = logic.rollingFromState(rolling);
  const sameRef = logic.advanceRollingState(rolling, { decodeTokens: 11250, decodeMs: 75000, steps: 125 });
  const afterUnused = logic.advanceRollingState(rolling, { decodeTokens: 11250, decodeMs: 75000, steps: 126 });
  const afterReset = logic.advanceRollingState(rolling, { decodeTokens: 0, decodeMs: 0, steps: 1 });
  check('rolling window retains newest 20 samples, computes weighted TPS, and clears records on counter reset',
    rolling.records.length === 20
    && recent && recent.steps === 20 && recent.samples === 20 && recent.tokens === 5000 && recent.ms === 20000 && recent.tps === 250
    && sameRef === rolling
    && afterUnused.records.length === 20 && afterUnused.lastSteps === 126
    && afterReset.records.length === 0 && logic.rollingFromState(afterReset) === null
    && logic.rollingFromState(null) === null);

  // localStorage session rolling cache cap (evicts oldest beyond MAX_ROLLING_SESSIONS, keeps unrelated keys)
  const storeMap = new Map([['unrelated:key', 'keep']]);
  sandbox.window.localStorage = {
    get length() { return storeMap.size; },
    key(i) { return Array.from(storeMap.keys())[i] ?? null; },
    getItem(k) { return storeMap.has(k) ? storeMap.get(k) : null; },
    setItem(k, v) { storeMap.set(k, String(v)); },
    removeItem(k) { storeMap.delete(k); },
  };
  const cap = logic.MAX_ROLLING_SESSIONS;
  for (let i = 0; i < cap + 8; i += 1) {
    logic.observeRolling('sess-' + i, { decodeTokens: 1000, decodeMs: 5000, steps: 1 });
  }
  const rollingKeys = Array.from(storeMap.keys()).filter((k) => k.startsWith('dsh-visor:rolling:v1:'));
  check('observeRolling caps persisted localStorage sessions to MAX_ROLLING_SESSIONS and evicts oldest',
    cap === 60
    && rollingKeys.length === cap
    && !storeMap.has('dsh-visor:rolling:v1:sess-0')
    && !storeMap.has('dsh-visor:rolling:v1:sess-7')
    && storeMap.has('dsh-visor:rolling:v1:sess-8')
    && storeMap.has('dsh-visor:rolling:v1:sess-' + (cap + 7))
    && storeMap.get('unrelated:key') === 'keep',
    { cap, rollingCount: rollingKeys.length, has0: storeMap.has('dsh-visor:rolling:v1:sess-0'), hasLast: storeMap.has('dsh-visor:rolling:v1:sess-' + (cap + 7)) });

  // Max effort particle table symmetry around 14px track midline (y = 7)
  const checkSymmetric = (list, expectedCount) => {
    const meanY = list.reduce((s, b) => s + b.y, 0) / list.length;
    const minEdge = Math.min(...list.map((b) => b.y - b.h / 2 - Math.abs(b.sway)));
    const maxEdge = Math.max(...list.map((b) => b.y + b.h / 2 + Math.abs(b.sway)));
    return list.length === expectedCount && Math.abs(meanY - 7) < 0.01 && minEdge >= 1 && maxEdge <= 13;
  };
  check('EFFORT_BUBBLES & HIGHSPEED_BUBBLES are vertically symmetric around y=7 inside 14px track',
    checkSymmetric(logic.EFFORT_BUBBLES, 16) && checkSymmetric(logic.HIGHSPEED_BUBBLES, 32));

  // v1.1.0 pure logic checks: expanded pricing, custom overrides, currency, segmented ledger, anomalies, quota ETA, settings
  check('expanded pricing covers gpt-4.1, claude-sonnet-4, gemini-2.5-pro and supports custom CNY/USD overrides',
    logic.priceFor('gpt-4.1', false).input === 14.4
    && logic.priceFor('claude-sonnet-4', false, { usdCny: 7 }).input === 21
    && logic.priceFor('gemini-2.5-pro', false).output === 72
    && logic.priceFor('my-local-model', false, { customPrices: 'my-local-model=2,0.5,6' }).output === 6
    && logic.priceFor('my-usd-model', false, { usdCny: 7, customPrices: 'my-usd-model=1,0.1,4 usd' }).output === 28);
  check('formatMoney switches cleanly between CNY and USD',
    logic.formatMoney(7.2, { currency: 'CNY', usdCny: 7.2 }) === '¥7.20'
    && logic.formatMoney(7.2, { currency: 'USD', usdCny: 7.2 }) === '$1.00');
  let ledger = logic.advanceLedgerState(undefined, { uncachedInputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }, { ttftMs: 1000, ttftSteps: 1 }, 'deepseek-flash', false);
  ledger = logic.advanceLedgerState(ledger, { uncachedInputTokens: 2_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }, { ttftMs: 2000, ttftSteps: 2 }, 'deepseek-v4-pro', false);
  check('segmented ledger accumulates cost accurately across model switches and resets cleanly',
    Math.abs(ledger.costCny - 5.5) < 0.0001
    && ledger.hasPriced === true
    && logic.advanceLedgerState(ledger, { uncachedInputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }, { ttftMs: 100, ttftSteps: 1 }, 'deepseek-flash', false).costCny < 0.01);
  check('detectAnomalies flags low cache hit on large multi-step sessions',
    logic.detectAnomalies({ stats: { steps: 5 }, usage: { uncachedInputTokens: 60_000, cacheReadTokens: 10_000, cacheWriteTokens: 0, outputTokens: 500 }, ledger: { spark: [] }, t: (k, v) => k + ':' + JSON.stringify(v) }).some((a) => a.kind === 'cache-drop'));
  const nowMs = 1_000_000_000;
  check('quotaBurnForecast warns when pace exceeds window and stays quiet right after reset',
    logic.quotaBurnForecast({ usedPct: 60, resetAt: nowMs + 3 * 3600_000 }, 5 * 3600_000, nowMs).kind === 'risk'
    && logic.quotaBurnForecast({ usedPct: 20, resetAt: nowMs + 3 * 3600_000 }, 5 * 3600_000, nowMs).kind === 'safe'
    && logic.quotaBurnForecast({ usedPct: 80, resetAt: nowMs + 4.95 * 3600_000 }, 5 * 3600_000, nowMs) === null
    && logic.quotaBurnForecast({ usedPct: 100, resetAt: nowMs + 3600_000 }, 5 * 3600_000, nowMs).kind === 'exhausted');
  const norm = logic.normalizeVisorSettings({ ctxWarn: 80, ctxDanger: 50, rollingWindow: 999, currency: 'USD', modules: { quotaRing: false } });
  check('normalizeVisorSettings clamps bounds and preserves dependency ordering',
    norm.ctxWarn === 80 && norm.ctxDanger === 81 && norm.rollingWindow === 100 && norm.currency === 'USD' && norm.modules.quotaRing === false && norm.modules.hud === true);

  // Cordis 4.2 strict inject contract: accessing any service not in plugin.inject on ctx throws
  // `cannot get property "<name>" without inject` (the exact runtime bug that broke DSH 0.3.0-rc.2 mount).
  const registered = [];
  const declared = new Set(Array.isArray(plugin.inject) ? plugin.inject : []);
  const builtins = new Set(['effect', 'inject', 'on', 'once', 'emit']);
  const siblingServices = {
    slots: {
      inject(name, cb) { const d = cb(); return typeof d === 'function' ? d : () => {}; },
      register(opts) { registered.push(opts); return () => {}; },
      entries() { return []; },
    },
    sessions: { refreshProjections() {}, subagentAddress() { return undefined; } },
    uiWorkspace: { openSession() {} },
    locale: { getLocale() { return { active: 'zh-CN' }; }, register() { return () => {}; }, bind() { return (k) => k; }, resolveText(x) { return x; } },
    configForms: { get(n) { return n === 'ui-chat' ? { getSnapshot() { return { value: { performanceUsage: 'detailed' } }; }, subscribe() { return () => {}; } } : null; } },
    modelDirectories: { directoryFor() { return { store: { getSnapshot() { return {}; }, subscribe() { return () => {}; } }, load() { return Promise.resolve(); }, select() { return Promise.resolve(); } }; } },
    jobs: { state: { getSnapshot() { return { rows: {} }; }, subscribe() { return () => {}; } }, watchRows() { return () => {}; } },
    remote: { subagents: {}, agentTeams: { setEnabled() { return Promise.resolve({ ok: true }); } } },
    'remote.subagents': {},
    'remote.agentTeams': { setEnabled() { return Promise.resolve({ ok: true }); } },
    sidebarRight: { openResource() {} },
  };
  const strictProxy = (allowed) => new Proxy({}, {
    get(_, prop) {
      if (typeof prop === 'symbol') return undefined;
      if (prop === 'effect') return (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {}; };
      if (prop === 'inject') {
        return (deps, cb) => {
          const next = new Set(allowed);
          for (const dep of deps) {
            next.add(dep);
            if (dep.includes('.')) next.add(dep.split('.')[0]);
          }
          if (deps.every((dep) => siblingServices[dep] !== undefined)) {
            const d = cb(strictProxy(next));
            return typeof d === 'function' ? d : () => {};
          }
          return () => {};
        };
      }
      if (builtins.has(prop)) return () => {};
      if (allowed.has(prop)) return siblingServices[prop];
      throw new Error('cannot get property "' + String(prop) + '" without inject');
    },
  });
  sandbox.document = {
    head: { querySelectorAll() { return []; }, appendChild() {} },
    createElement() { return { setAttribute() {}, remove() {} }; },
  };
  let applyError = null;
  try {
    plugin.apply(strictProxy(declared));
  } catch (err) {
    applyError = err;
  }
  const slotNames = registered.map((r) => r.name + (r.id ? '#' + r.id : r.key ? ':' + r.key : ''));
  check('Cordis strict inject contract: apply() never reads uninjected ctx properties and registers all 13 slots',
    applyError === null
    && registered.length === 13
    && slotNames.includes('conversation.composer.dock#activity')
    && slotNames.includes('conversation.composer.dock#usage')
    && slotNames.includes('conversation.input.model')
    && slotNames.includes('conversation.input.dock#todo')
    && slotNames.includes('conversation.input.permission')
    && slotNames.includes('tool.call.toolview:subagent')
    && slotNames.includes('tool.call.toolview:subagent_fork')
    && slotNames.includes('conversation.chat.node:turn-trigger')
    && slotNames.includes('conversation.chat.node:workflow-run')
    && slotNames.includes('tool.call.toolview:workflow')
    && slotNames.includes('main:workflows')
    && slotNames.includes('shell.overlay#dsh-visor-workflows-integrator')
    && slotNames.includes('shell.overlay#dsh-visor-workflows-sidebar'),
    applyError ? applyError.message : slotNames);
}

(async () => {
  runPureLogicChecks();

  const page = await open('tps');
  try {
    const winners = await page.evaluate("window.__h.winners('conversation.composer.dock')");
    check('registers activity (order 0, priority -1) and usage (order 1, priority -1) on conversation.composer.dock',
      winners.length === 2 && winners.some((w) => w.id === 'activity' && w.priority === -1) && winners.some((w) => w.id === 'usage' && w.priority === -1),
      winners);

    // Mount with detailed mode, 334 tok/s ultra tier, 50% green context
    await page.evaluate(`(() => {
      window.localStorage.clear();
      window.__h.reset({
        sessionStats: { turns: 4, steps: 326, llmMs: 125000, toolMs: 18400, ttftMs: 4200, ttftSteps: 4, decodeTokens: 33400, decodeMs: 100000 },
        tokenUsage: { uncachedInputTokens: 278566, cacheReadTokens: 24727680, cacheWriteTokens: 1200, outputTokens: 63310, reasoningTokens: 8400 },
        modelSelection: { lastUsed: { provider: 'deepseek', model: 'DeepSeek-V4.1-Flash' }, next: null },
        contextPressure: { projectedTokens: 500, contextWindow: 1000 },
      });
      window.__h.mount('tps');
    })()`);
    await sleep(120);

    const readDock = () => page.evaluate(`(() => {
      const act = document.querySelector('[data-dsc-hud="activity"]');
      const usg = document.querySelector('[data-dsc-hud="usage"]');
      const speed = act ? act.querySelector('.dsc-tps-speed') : null;
      const cost = act ? act.querySelector('.dsc-tps-cost') : null;
      const counts = act ? act.querySelector('[data-tps-part="counts"]') : null;
      const total = usg ? usg.querySelector('[data-tps-part="total"]') : null;
      const cache = usg ? usg.querySelector('.dsc-tps-cache') : null;
      const meter = document.getElementById('ctx-meter');
      const meterStyle = meter ? getComputedStyle(meter) : null;
      const speedNum = speed ? speed.querySelector('.dsc-tps-speed-num') : null;
      return {
        perfMode: act ? act.dataset.performanceUsage : null,
        contextTier: act ? act.dataset.contextTier : null,
        counts: counts ? counts.textContent : null,
        speedNum: speedNum ? speedNum.textContent : null,
        speedTier: speed ? speed.dataset.tier : null,
        sparks: speed ? speed.querySelectorAll('.dsc-tps-spark').length : 0,
        burst: speed ? Boolean(speed.querySelector('.dsc-tps-burst')) : false,
        costText: cost ? cost.textContent : null,
        costKnown: cost ? cost.dataset.costKnown : null,
        totalText: total ? total.textContent : null,
        cacheText: cache ? cache.textContent : null,
        cacheTier: cache ? cache.dataset.tier : null,
        meterColor: meterStyle ? meterStyle.color : null,
        meterAnim: meterStyle ? meterStyle.animationName : null,
        storageKey: Boolean(window.localStorage.getItem('dsh-visor:rolling:v1:s1')),
      };
    })()`);

    const detailed = await readDock();
    check('detailed mode renders counts, >300 ultra aurora TPS with 3 sparks & burst, cost, total tokens, cache hit, and green 50% context',
      detailed.perfMode === 'detailed'
      && detailed.counts === '4 轮 326 步'
      && detailed.speedNum === '334'
      && detailed.speedTier === 'ultra'
      && detailed.sparks === 3
      && detailed.burst === true
      && detailed.costKnown === 'true'
      && detailed.totalText === '25.1M tok'
      && detailed.cacheText === '缓存命中 98.9%'
      && detailed.cacheTier === 'green'
      && detailed.contextTier === 'green'
      && detailed.meterColor === 'rgb(8, 127, 91)'
      && detailed.meterAnim === 'none'
      && detailed.storageKey === true,
      detailed);

    // Switch live to compact mode via configForms ui-chat: hides turns/steps, keeps total tokens!
    await page.evaluate("window.__h.setPerformanceUsage('compact')");
    await sleep(80);
    const compact = await readDock();
    check('compact mode hides turns/steps while keeping total tokens, TPS, cost, cache, and context',
      compact.perfMode === 'compact'
      && compact.counts === null
      && compact.totalText === '25.1M tok'
      && compact.speedNum === '334'
      && compact.cacheText === '缓存命中 98.9%',
      compact);

    // Context threshold: 51% -> amber, 70% -> red with pulsing alert animation
    await page.evaluate("window.__h.set({ contextPressure: { projectedTokens: 510, contextWindow: 1000 } })");
    await sleep(260);
    const amber = await readDock();
    check('context 51% switches ContextMeter to amber without pulse',
      amber.contextTier === 'amber' && amber.meterColor === 'rgb(147, 96, 0)' && amber.meterAnim === 'none',
      amber);

    await page.evaluate("window.__h.set({ contextPressure: { projectedTokens: 700, contextWindow: 1000 } })");
    await sleep(260);
    const red = await readDock();
    check('context 70% switches ContextMeter to red with dsc-tps-context-alert pulse',
      red.contextTier === 'red' && red.meterColor === 'rgb(201, 42, 58)' && red.meterAnim === 'dsc-tps-context-alert',
      red);

    // prefers-reduced-motion disables both context red pulse and ultra aurora animation
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await sleep(60);
    const reduced = await page.evaluate(`(() => {
      const meter = getComputedStyle(document.getElementById('ctx-meter')).animationName;
      const speed = getComputedStyle(document.querySelector('.dsc-tps-speed')).animationName;
      const spark = getComputedStyle(document.querySelector('.dsc-tps-spark')).display;
      return { meter, speed, spark };
    })()`);
    await page.send('Emulation.setEmulatedMedia', { features: [] });
    check('prefers-reduced-motion disables ultra aurora, sparks, and context alert pulse',
      reduced.meter === 'none' && reduced.speed === 'none' && reduced.spark === 'none',
      reduced);

    // Rolling delta updates TPS from recent samples (ignoring old session average)
    await page.evaluate("window.__h.setPerformanceUsage('detailed'); window.__h.set({ sessionStats: { turns: 5, steps: 327, decodeTokens: 33600, decodeMs: 101000 } })");
    await sleep(80);
    const rolled = await readDock();
    check('rolling TPS updates immediately to latest sample delta (200 tok/s -> blue tier)',
      rolled.speedNum === '200' && rolled.speedTier === 'blue' && rolled.sparks === 0,
      rolled);

    // English locale check
    await page.evaluate("window.__h.lang = 'en'; window.__h.set({ sessionStats: { turns: 5, steps: 327, llmMs: 125000, toolMs: 18400, ttftMs: 4200, ttftSteps: 4, decodeTokens: 33600, decodeMs: 101000 } })");
    await sleep(80);
    const en = await readDock();
    check('English locale translates counts, cache hit, and session cost label',
      en.counts === '5 turns · 327 steps' && en.cacheText === 'Cache hit 98.9%' && en.costText.includes('session'),
      en);

    // Popover interactions (Issue #2): Activity & Usage triggers, Escape / outside click / toggle,
    // compact mode popover, and tightened ContextMeter selector isolation.
    await page.evaluate("window.__h.lang = 'zh'; window.__h.set({ sessionStats: { turns: 5, steps: 327, llmMs: 125000, toolMs: 18400, ttftMs: 4200, ttftSteps: 4, decodeTokens: 33600, decodeMs: 101000 } })");
    await sleep(80);

    const readPopover = () => page.evaluate(`(() => {
      const pops = Array.from(document.querySelectorAll('.dsc-popover'));
      const pop = pops[0] || null;
      const actBtn = document.querySelector('[data-dsc-hud="activity"] .dsc-tps-trigger');
      const usgBtn = document.querySelector('[data-dsc-hud="usage"] .dsc-tps-trigger');
      const rows = pop ? Array.from(pop.querySelectorAll('.dsc-tps-dt')).map((dt, idx) => ({
        label: dt.textContent,
        value: pop.querySelectorAll('.dsc-tps-dd')[idx]?.textContent || '',
        tier: pop.querySelectorAll('.dsc-tps-dd')[idx]?.dataset.tier || null,
      })) : [];
      return {
        count: pops.length,
        kind: pop?.querySelector('[data-dsc-tps-popover]')?.dataset.dscTpsPopover || null,
        ariaLabel: pop?.getAttribute('aria-label') || null,
        headVal: pop?.querySelector('.dsc-tps-pop-val')?.textContent || null,
        note: pop?.querySelector('.dsc-tps-pop-note')?.textContent || null,
        rows,
        actExpanded: actBtn?.getAttribute('aria-expanded') || null,
        usgExpanded: usgBtn?.getAttribute('aria-expanded') || null,
        actAnim: actBtn ? getComputedStyle(actBtn).animationName : null,
        usgAnim: usgBtn ? getComputedStyle(usgBtn).animationName : null,
      };
    })()`);

    // 1) Click Activity capsule -> opens Session statistics popover with all metrics & rate note
    await page.evaluate("document.querySelector('[data-dsc-hud=\"activity\"] .dsc-tps-trigger').click()");
    await sleep(80);
    const actPop = await readPopover();
    check('Activity capsule opens Session statistics popover with LLM/tool time, TTFT, TPS, cost, and model',
      actPop.count === 1
      && actPop.kind === 'activity'
      && actPop.ariaLabel === '会话统计'
      && actPop.headVal === '5 轮 327 步'
      && actPop.actExpanded === 'true'
      && actPop.usgExpanded === 'false'
      && actPop.rows.some((r) => r.label === '模型用时' && r.value === '2 分 5 秒')
      && actPop.rows.some((r) => r.label === '工具调用用时' && r.value === '18.4 秒')
      && actPop.rows.some((r) => r.label === '首 token 平均（TTFT）' && r.value === '1.1 秒')
      && actPop.rows.some((r) => r.label === '输出速度（TPS）' && r.value.includes('200 tok/s') && r.tier === 'blue')
      && actPop.rows.some((r) => r.label === '全程平均 TPS' && r.value === '333 tok/s')
      && actPop.rows.some((r) => r.label === '估算花费' && r.value.includes('¥'))
      && actPop.rows.some((r) => r.label === '当前模型' && r.value === 'DeepSeek-V4.1-Flash')
      && Boolean(actPop.note && actPop.note.includes('单价')),
      actPop);

    // 2) Tightened ContextMeter selector never applies red context alert animation to Activity/Usage buttons
    check('ContextMeter CSS rules do not bleed onto Activity or Usage dialog trigger buttons',
      actPop.actAnim === 'none' && actPop.usgAnim === 'none',
      { actAnim: actPop.actAnim, usgAnim: actPop.usgAnim });

    // 3) Clicking Activity trigger again toggles it closed
    await page.evaluate("document.querySelector('[data-dsc-hud=\"activity\"] .dsc-tps-trigger').click()");
    await sleep(60);
    const afterToggle = await readPopover();
    check('clicking Activity trigger again closes the popover',
      afterToggle.count === 0 && afterToggle.actExpanded === 'false',
      afterToggle);

    // 4) Escape closes open Activity popover
    await page.evaluate("document.querySelector('[data-dsc-hud=\"activity\"] .dsc-tps-trigger').click()");
    await sleep(60);
    await page.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    await sleep(60);
    const afterEsc = await readPopover();
    check('Escape key closes open HUD popover',
      afterEsc.count === 0 && afterEsc.actExpanded === 'false',
      afterEsc);

    // 5) Clicking Usage trigger while Activity is open switches cleanly to Token usage popover
    await page.evaluate("document.querySelector('[data-dsc-hud=\"activity\"] .dsc-tps-trigger').click()");
    await sleep(60);
    await page.evaluate(`(() => {
      const btn = document.querySelector('[data-dsc-hud="usage"] .dsc-tps-trigger');
      btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      btn.click();
    })()`);
    await sleep(80);
    const usgPop = await readPopover();
    check('Usage capsule opens Token usage popover with cache hit, uncached input, cache read/write, output, and reasoning',
      usgPop.count === 1
      && usgPop.kind === 'usage'
      && usgPop.ariaLabel === 'Token 用量'
      && usgPop.headVal === '25,070,756 tok'
      && usgPop.actExpanded === 'false'
      && usgPop.usgExpanded === 'true'
      && usgPop.rows.some((r) => r.label === '缓存命中率' && r.value === '98.9%' && r.tier === 'green')
      && usgPop.rows.some((r) => r.label === '未缓存输入' && r.value === '278,566')
      && usgPop.rows.some((r) => r.label === '缓存读取' && r.value === '24,727,680')
      && usgPop.rows.some((r) => r.label === '缓存写入' && r.value === '1,200')
      && usgPop.rows.some((r) => r.label === '输出 Token' && r.value === '63,310')
      && usgPop.rows.some((r) => r.label === '其中推理' && r.value === '8,400'),
      usgPop);

    // 6) Outside pointerdown closes Usage popover
    await page.evaluate("document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))");
    await sleep(60);
    const afterOutside = await readPopover();
    check('clicking outside closes open Usage popover',
      afterOutside.count === 0 && afterOutside.usgExpanded === 'false',
      afterOutside);

    // 7) Compact mode still allows opening Activity popover (even when turns/steps pill is hidden)
    await page.evaluate("window.__h.setPerformanceUsage('compact')");
    await sleep(80);
    await page.evaluate("document.querySelector('[data-dsc-hud=\"activity\"] .dsc-tps-trigger').click()");
    await sleep(80);
    const compactPop = await readPopover();
    check('compact mode keeps Activity capsule clickable and shows full counts in popover',
      compactPop.count === 1 && compactPop.kind === 'activity' && compactPop.headVal === '5 轮 327 步',
      compactPop);

    // 8) English locale translates popover labels
    await page.evaluate("window.__h.lang = 'en'; window.__h.set({ sessionStats: { turns: 5, steps: 327, llmMs: 125000, toolMs: 18400, ttftMs: 4200, ttftSteps: 4, decodeTokens: 33600, decodeMs: 101000 } })");
    await sleep(80);
    const enPop = await readPopover();
    check('English locale translates Activity popover title and labels',
      enPop.ariaLabel === 'Session statistics'
      && enPop.rows.some((r) => r.label === 'LLM time' && r.value === '2m 5s')
      && enPop.rows.some((r) => r.label === 'Model' && r.value === 'DeepSeek-V4.1-Flash'),
      enPop);
    await page.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    await sleep(60);

    // 9) V2a: Keyboard mutual exclusion (Tab + Enter/Space without pointerdown closes previous HUD popover)
    await page.evaluate("window.__h.lang = 'zh'; window.__h.setPerformanceUsage('detailed'); window.__h.set({ sessionStats: { turns: 5, steps: 327, llmMs: 125000, toolMs: 18400, ttftMs: 4200, ttftSteps: 4, decodeTokens: 33600, decodeMs: 101000 } })");
    await sleep(80);
    await page.evaluate("document.querySelector('[data-dsc-hud=\"activity\"] .dsc-tps-trigger').focus()");
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await sleep(80);
    const kbOpen1 = await readPopover();
    await page.evaluate("document.querySelector('[data-dsc-hud=\"usage\"] .dsc-tps-trigger').focus()");
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await sleep(80);
    const kbSwitch = await readPopover();
    check('keyboard Enter on UsageHud closes open ActivityHud popover (no double-open)',
      kbOpen1.count === 1 && kbOpen1.kind === 'activity' && kbOpen1.actExpanded === 'true'
      && kbSwitch.count === 1 && kbSwitch.kind === 'usage' && kbSwitch.actExpanded === 'false' && kbSwitch.usgExpanded === 'true',
      { kbOpen1, kbSwitch });
    await page.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    await sleep(60);

    // 10) V4 + P1-12/13: Unknown long model name shows unpriced note, has no 190px dd cap, and popover has hairline border
    await page.evaluate(`window.__h.set({
      modelSelection: { lastUsed: { provider: 'custom', model: 'custom-provider/extremely-long-unpriced-model-name-2026-v4' }, next: null },
    })`);
    await sleep(80);
    await page.evaluate("document.querySelector('[data-dsc-hud=\"activity\"] .dsc-tps-trigger').click()");
    await sleep(80);
    const unpriced = await page.evaluate(`(() => {
      const pop = document.querySelector('.dsc-popover');
      const dd = pop?.querySelector('.dsc-tps-dd');
      const note = pop?.querySelector('.dsc-tps-pop-note');
      return {
        noteText: note ? note.textContent : null,
        ddMaxWidth: dd ? getComputedStyle(dd).maxWidth : null,
        borderTop: pop ? parseFloat(getComputedStyle(pop).borderTopWidth) : 0,
      };
    })()`);
    check('unknown model with usage shows unpriced note, dd removes 190px cap, and popover has visible border',
      unpriced.noteText === '暂无该模型价目，花费暂无法估算' && unpriced.ddMaxWidth === 'none' && unpriced.borderTop > 0,
      unpriced);
    await page.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    await sleep(60);

    // 11) V1 + P1-13: 480px wrapped 2-row dock + <=420px short viewport + <=760px hides coin (no double ¥)
    await page.send('Emulation.setDeviceMetricsOverride', { width: 480, height: 360, deviceScaleFactor: 1, mobile: false });
    await page.evaluate(`(() => {
      const dock = document.querySelector('[data-composer-dock]');
      dock.style.position = 'fixed';
      dock.style.left = '12px';
      dock.style.right = '12px';
      dock.style.bottom = '16px';
      dock.style.width = '340px';
      dock.style.display = 'flex';
      dock.style.flexWrap = 'wrap';
      dock.style.gap = '6px';
    })()`);
    await sleep(100);
    await page.evaluate("document.querySelector('[data-dsc-hud=\"usage\"] .dsc-tps-trigger').click()");
    await sleep(120);
    const wrapped = await page.evaluate(`(() => {
      const dock = document.querySelector('[data-composer-dock]').getBoundingClientRect();
      const act = document.querySelector('[data-dsc-hud="activity"] .dsc-tps-trigger').getBoundingClientRect();
      const usg = document.querySelector('[data-dsc-hud="usage"] .dsc-tps-trigger').getBoundingClientRect();
      const pop = document.querySelector('.dsc-popover').getBoundingClientRect();
      const coin = document.querySelector('.dsc-tps-coin');
      const label = document.querySelector('.dsc-tps-cost-label');
      return {
        wrappedToRow2: usg.top > act.top + 8,
        dockTop: dock.top,
        usgTop: usg.top,
        popTop: pop.top,
        popBottom: pop.bottom,
        coinDisplay: coin ? getComputedStyle(coin).display : null,
        labelDisplay: label ? getComputedStyle(label).display : null,
      };
    })()`);
    check('480x360 wrapped dock: row-2 popover clears entire dock without cutting row 1, fits short viewport, and hides duplicate coin icon',
      wrapped.wrappedToRow2
      && wrapped.popBottom <= wrapped.dockTop - 7
      && wrapped.popTop >= 7
      && wrapped.coinDisplay === 'none'
      && wrapped.labelDisplay === 'none',
      wrapped);
    await page.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    await page.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 700, deviceScaleFactor: 1, mobile: false });
    await sleep(80);

    // 12) V2b: compact empty .dsc-tps-root:empty collapses to display:none while still tinting ContextMeter via :has()
    await page.evaluate(`(() => {
      window.__h.setPerformanceUsage('compact');
      window.__h.set({
        sessionStats: { turns: 1, steps: 2, decodeTokens: 0, decodeMs: 0 },
        tokenUsage: null,
        contextPressure: { projectedTokens: 750, contextWindow: 1000 },
      });
    })()`);
    await sleep(220);
    const emptyCompact = await page.evaluate(`(() => {
      const act = document.querySelector('[data-dsc-hud="activity"]');
      const meter = document.getElementById('ctx-meter');
      return {
        exists: Boolean(act),
        children: act ? act.childNodes.length : -1,
        display: act ? getComputedStyle(act).display : null,
        tier: act ? act.dataset.contextTier : null,
        meterColor: meter ? getComputedStyle(meter).color : null,
      };
    })()`);
    check('compact empty ActivityHud collapses via :empty { display:none } while preserving red ContextMeter :has() tint',
      emptyCompact.exists
      && emptyCompact.children === 0
      && emptyCompact.display === 'none'
      && emptyCompact.tier === 'red'
      && emptyCompact.meterColor === 'rgb(201, 42, 58)',
      emptyCompact);
    const ctxMatched = await page.evaluate("document.querySelector('[data-dsc-hud=\"activity\"]')?.getAttribute('data-dsc-ctx-matched')");
    check('ActivityHud exposes data-dsc-ctx-matched="true" diagnostic for ContextMeter :has() selector', ctxMatched === 'true', ctxMatched);
  } finally {
    await finish(page, 'tps');
  }
  process.exit(summary());
})().catch((error) => {
  console.error(error);
  process.exit(2);
});
