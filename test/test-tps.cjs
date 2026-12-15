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
  check('rolling window retains newest 20 samples and computes weighted TPS',
    rolling.records.length === 20
    && recent && recent.steps === 20 && recent.samples === 20 && recent.tokens === 5000 && recent.ms === 20000 && recent.tps === 250
    && sameRef === rolling
    && afterUnused.records.length === 20 && afterUnused.lastSteps === 126
    && logic.rollingFromState(null) === null);

  // Max effort particle table symmetry around 14px track midline (y = 7)
  const checkSymmetric = (list, expectedCount) => {
    const meanY = list.reduce((s, b) => s + b.y, 0) / list.length;
    const minEdge = Math.min(...list.map((b) => b.y - b.h / 2 - Math.abs(b.sway)));
    const maxEdge = Math.max(...list.map((b) => b.y + b.h / 2 + Math.abs(b.sway)));
    return list.length === expectedCount && Math.abs(meanY - 7) < 0.01 && minEdge >= 1 && maxEdge <= 13;
  };
  check('EFFORT_BUBBLES & HIGHSPEED_BUBBLES are vertically symmetric around y=7 inside 14px track',
    checkSymmetric(logic.EFFORT_BUBBLES, 16) && checkSymmetric(logic.HIGHSPEED_BUBBLES, 32));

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
        sessionStats: { turns: 4, steps: 326, decodeTokens: 33400, decodeMs: 100000 },
        tokenUsage: { uncachedInputTokens: 278566, cacheReadTokens: 24727680, cacheWriteTokens: 0, outputTokens: 63310 },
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
    await page.evaluate("window.__h.lang = 'en'; window.__h.set({ sessionStats: { turns: 5, steps: 327, decodeTokens: 33600, decodeMs: 101000 } })");
    await sleep(80);
    const en = await readDock();
    check('English locale translates counts, cache hit, and session cost label',
      en.counts === '5 turns · 327 steps' && en.cacheText === 'Cache hit 98.9%' && en.costText.includes('session'),
      en);
  } finally {
    await finish(page, 'tps');
  }
  process.exit(summary());
})().catch((error) => {
  console.error(error);
  process.exit(2);
});
