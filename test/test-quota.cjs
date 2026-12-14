// GLM Coding Plan 额度圆环与面板：只在 Coding Plan 路由下出现、两条路由的先后与回退、同心双环的数字与各自的弧长、
// 两环各自的档位颜色、面板的行与重置时间格式、stale / 错误 / 未配置各态、盒子恒定与面板不横移、用量页入口、
// 悬停 / 聚焦 / 点击三种打开方式、刷新节奏（活跃 / 闲置 / 隐藏 / 失败退避）。
// 路由由 harness 的 window.fetch 替身接管（__h.fetch.set），绝不落到真实网络。
'use strict';
const { open, check, summary, sleep, finish } = require('./cdp.cjs');
const { motion } = require('./motion.cjs');

const PRIMARY = '/api/dsh-visor/quota';
const FALLBACK = '/api/glm-quota';
const RING = '#model .dsc-quota';
const C = 2 * Math.PI * 9.9; // 外环（5 小时）的周长：viewBox 24 里 r 9.9
const CI = 2 * Math.PI * 6.1; // 内环（每周）的周长：r 6.1（外环 9.9，线宽都是 3 → 两环的缝 0.8）
const GREEN = 'rgb(34, 197, 94)';
const AMBER = 'rgb(245, 158, 11)';
const RED = 'rgb(239, 68, 68)';
const BLUE = 'rgb(65, 118, 230)'; // --dsw-alias-state-business-primary：内环 60% 之前的固定色
const WHITE = 'rgb(255, 255, 255)';
const SECONDARY = 'rgb(97, 102, 107)';
const NEUTRAL = 'rgb(15, 17, 21)';
const USAGE_URL = 'https://bigmodel.cn/coding-plan/personal/usage';

// ---- payload 构造（与 Host 半边下发的同形）----
const limit = (type, unit, number, percentage, nextResetTime) => ({ type, unit, number, percentage, ...(nextResetTime === undefined ? {} : { nextResetTime }) });
const five = (percentage, nextResetTime) => limit('TOKENS_LIMIT', 3, 5, percentage, nextResetTime);
const weekly = (percentage, nextResetTime) => limit('TOKENS_LIMIT', 6, 1, percentage, nextResetTime);
const tool = (percentage, nextResetTime) => limit('TIME_LIMIT', 5, 1, percentage, nextResetTime);
const ok = (limits, extra = {}) => ({
  ok: true,
  configured: true,
  quota: { limits, level: extra.level },
  fetchedAt: extra.fetchedAt === undefined ? Date.now() : extra.fetchedAt,
  cached: extra.cached !== false,
  ...(extra.stale ? { stale: true, lastError: extra.lastError } : {}),
});
const fail = (error) => ({ ok: false, configured: true, error, fetchedAt: Date.now() });
const unconfigured = () => ({ ok: false, configured: false, error: 'credential "ZAI_CODING_CN_API_KEY" is not configured', fetchedAt: Date.now() });
/** payload → 替身规格：裸 payload（带 ok 字段）自动包成 { json }；{ status } / { reject } / { hold, then } 原样。 */
const spec = (value) => (value && typeof value === 'object' && typeof value.ok === 'boolean' ? { json: value } : value);
const at = (year, month, day, hour, minute) => new Date(year, month - 1, day, hour, minute, 0).getTime();
const clockOf = (ms) => new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const same = (actual, expected) => JSON.stringify(actual) === JSON.stringify(expected);
const near = (a, b, tolerance = 0.01) => Math.abs(a - b) <= tolerance;

// ---- 页面内取证 ----
// 一环（.dsc-quota-ring-outer / -inner）的取证：组上的档位与颜色、弧本体（.dsc-quota-body）的长短与几何、轨道、弧上各层。
const READ_BAND = `
  const band = (name) => {
    const group = svg.querySelector('.dsc-quota-ring-' + name);
    const body = group.querySelector('.dsc-quota-body');
    const track = group.querySelector('.dsc-quota-track');
    const glow = group.querySelector('.dsc-quota-glow');
    const shine = group.querySelector('.dsc-quota-shine');
    const veil = group.querySelector('.dsc-quota-arc:not(.dsc-quota-glow):not(.dsc-quota-body):not(.dsc-quota-shine)');
    const gradient = group.querySelector('linearGradient.dsc-quota-veil');
    const bodyStyle = body ? getComputedStyle(body) : null;
    const trackStyle = getComputedStyle(track);
    return {
      tone: group.dataset.tone || null, color: getComputedStyle(group).color,
      // 每周的标记：内环和面板里「每周」那一行的进度条都带它，CSS 靠它走蓝。
      weekly: group.hasAttribute('data-dsc-weekly'),
      stroke: bodyStyle ? bodyStyle.stroke : null, width: bodyStyle ? bodyStyle.strokeWidth : null,
      dasharray: body ? body.getAttribute('stroke-dasharray') : null,
      dashoffset: body ? Number(body.getAttribute('stroke-dashoffset')) : null,
      cap: body ? body.getAttribute('stroke-linecap') : null, turn: body ? body.getAttribute('transform') : null,
      r: body ? Number(body.getAttribute('r')) : null, at: body ? body.getAttribute('cx') + ',' + body.getAttribute('cy') : null,
      track: { r: track.getAttribute('r'), stroke: trackStyle.stroke, width: trackStyle.strokeWidth, opacity: trackStyle.opacity },
      // 弧上的其余三层（没有弧就一个都没有）：柔光、起笔的白（描边是渐变）、外缘高光线。
      glow: glow ? { width: glow.getAttribute('stroke-width'), opacity: getComputedStyle(glow).opacity, stroke: getComputedStyle(glow).stroke, offset: Number(glow.getAttribute('stroke-dashoffset')) } : null,
      veil: veil && gradient ? { id: gradient.id, offset: Number(veil.getAttribute('stroke-dashoffset')), stroke: veil.getAttribute('stroke'), width: veil.getAttribute('stroke-width'), stops: Array.from(gradient.querySelectorAll('stop')).map((stop) => stop.getAttribute('stop-opacity')), color: getComputedStyle(gradient.querySelector('stop')).stopColor, x1: gradient.getAttribute('x1'), y1: gradient.getAttribute('y1'), units: gradient.getAttribute('gradientUnits') } : null,
      shine: shine ? { r: shine.getAttribute('r'), width: shine.getAttribute('stroke-width'), opacity: getComputedStyle(shine).opacity, stroke: getComputedStyle(shine).stroke, offset: Number(shine.getAttribute('stroke-dashoffset')) } : null,
    };
  };`;
const READ_RING = `(() => {
  const el = document.querySelector(${JSON.stringify(RING)});
  if (!el) return null;
  const svg = el.querySelector('.dsc-quota-ring');
  const num = el.querySelector('.dsc-quota-num');
  const live = num.querySelector('span:not(.dsc-quota-num-ghost)');
  const box = el.getBoundingClientRect();
  const trigger = document.querySelector('#model .dsc-modeltrigger').getBoundingClientRect();
  ${READ_BAND}
  const outer = band('outer');
  const inner = band('inner');
  return {
    shown: live ? live.textContent : '', aria: el.getAttribute('aria-label'), title: el.getAttribute('title'),
    tone: el.dataset.tone || null, state: el.dataset.state, dim: el.dataset.dim || null, expanded: el.getAttribute('aria-expanded'),
    width: box.width, height: box.height, left: box.left, right: box.right,
    beforeTrigger: box.right <= trigger.left + 0.01,
    used: svg.dataset.used === undefined ? null : Number(svg.dataset.used),
    week: svg.dataset.week === undefined ? null : Number(svg.dataset.week),
    // dasharray / dashoffset / stroke / track：外环（5 小时）的，旧断言都落在这一环上；内环见 inner。
    dasharray: outer.dasharray, dashoffset: outer.dashoffset, stroke: outer.stroke, track: outer.track,
    view: svg.getAttribute('viewBox'), size: svg.getBoundingClientRect().width, hidden: svg.getAttribute('aria-hidden'),
    color: getComputedStyle(el).color, numColor: getComputedStyle(num).color, numDisplay: getComputedStyle(num).display,
    ringOpacity: getComputedStyle(svg).opacity,
    outer, inner,
  };
})()`;
const READ_PANEL = `(() => {
  const p = document.querySelector('.dsc-popover');
  if (!p) return null;
  const status = p.querySelector('.dsc-quota-status, .dsc-quota-error');
  const badge = p.querySelector('.dsc-quota-head .dsc-badge');
  const link = p.querySelector('.dsc-quota-link');
  const refresh = p.querySelector('.dsc-quota-refresh');
  return {
    label: p.getAttribute('aria-label'),
    title: p.querySelector('.dsc-quota-head .dsc-title').textContent,
    badge: badge ? badge.textContent : null,
    status: status ? status.textContent : null,
    statusStale: status ? status.dataset.stale || null : null,
    statusTitle: status ? status.getAttribute('title') : null,
    statusColor: status ? getComputedStyle(status).color : null,
    errorRole: status ? status.getAttribute('role') : null,
    rows: Array.from(p.querySelectorAll('.dsc-quota-row')).map((row) => {
      const value = row.querySelector('.dsc-quota-value');
      const fill = row.querySelector('.dsc-quota-fill');
      const reset = row.querySelector('.dsc-quota-reset');
      return { id: row.dataset.window, label: row.querySelector('.dsc-quota-label').textContent, value: value.textContent, valueColor: getComputedStyle(value).color, fill: fill.style.width, fillColor: getComputedStyle(fill).backgroundColor, fillWeekly: fill.hasAttribute('data-dsc-weekly'), reset: reset ? reset.textContent : null };
    }),
    link: link ? { text: link.textContent, href: link.getAttribute('href'), target: link.getAttribute('target'), rel: link.getAttribute('rel') } : null,
    refresh: refresh ? { busy: refresh.dataset.busy || null, disabled: refresh.getAttribute('aria-disabled'), svg: Boolean(refresh.querySelector('svg')), label: refresh.getAttribute('aria-label') } : null,
    rect: p.getBoundingClientRect().toJSON(),
  };
})()`;

const ringOf = (page) => page.evaluate(READ_RING);
const panelOf = (page) => page.evaluate(READ_PANEL);
const fetches = async (page, from = 0) => (await page.evaluate('window.__h.calls.fetch')).slice(from);
const urls = (calls) => calls.map((call) => call.url);
/** 相邻两次请求的时间差（页面时钟，毫秒）。 */
const gaps = (calls) => calls.map((call, index) => (index === 0 ? null : call.at - calls[index - 1].at)).filter((gap) => gap !== null);
const isOpen = (page) => page.evaluate("Boolean(document.querySelector('.dsc-popover'))");
const focusedOn = (page, selector) => page.evaluate(`document.activeElement === document.querySelector(${JSON.stringify(selector)})`);

/** 设好两条路由、把当前会话切到 Coding Plan 的 provider、重新挂载模型座位。 */
async function boot(page, { primary, fallback, provider = 'zai-coding-cn', model = 'glm-4.6' } = {}) {
  // 先把模型座位卸掉再换 provider：否则旧树会带着新 provider 先渲染一次，多打一轮请求。
  await page.evaluate("window.__h.mount('blank')");
  await sleep(80);
  await page.evaluate(`(() => {
    window.__h.calls.fetch.length = 0;
    window.__h.fetch.clear();
    window.__h.fetch.set(${JSON.stringify(PRIMARY)}, ${JSON.stringify(spec(primary === undefined ? { status: 404 } : primary))});
    window.__h.fetch.set(${JSON.stringify(FALLBACK)}, ${JSON.stringify(spec(fallback === undefined ? { status: 404 } : fallback))});
    window.__h.codingProvider();
    window.__h.model({ provider: ${JSON.stringify(provider)}, model: ${JSON.stringify(model)} });
    window.__h.mount('model');
  })()`);
  await page.waitFor("Boolean(document.querySelector('#model .dsc-modelseat'))");
  await sleep(160);
}
const openPanel = async (page) => {
  await page.evaluate(`(() => { const ring = document.querySelector(${JSON.stringify(RING)}); ring.focus(); ring.click(); })()`);
  await sleep(300);
};
const closePanel = async (page) => {
  await page.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
  await sleep(120);
};
const boxOf = ({ width, height, left, right }) => ({ width, height, left, right });

(async () => {
  const page = await open('model');
  try {
    // ---- 出现条件与两条路由 ----
    await page.evaluate("window.__h.mount('model')");
    await sleep(400);
    check('non–Coding-Plan provider → no ring and zero requests', (await ringOf(page)) === null && (await fetches(page)).length === 0);

    await boot(page, { fallback: ok([five(34, at(2026, 12, 1, 14, 5))]) });
    let ring = await ringOf(page);
    check('primary 404 → falls back to /api/glm-quota (in that order) and shows the data', ring && ring.shown === '34%' && same(urls(await fetches(page)), [PRIMARY, FALLBACK]), { ring, calls: urls(await fetches(page)) });

    await boot(page, { primary: { status: 200, text: '<html>gateway</html>' }, fallback: ok([five(12)]) });
    ring = await ringOf(page);
    check('primary answering non-JSON (HTML 200) → also falls back', ring && ring.shown === '12%' && same(urls(await fetches(page)), [PRIMARY, FALLBACK]), urls(await fetches(page)));

    await boot(page, { primary: ok([five(34)]), fallback: ok([five(99)]) });
    let calls = await fetches(page);
    ring = await ringOf(page);
    check('primary available → the fallback route is never requested; asks for JSON', calls.length === 1 && calls[0].url === PRIMARY && calls[0].accept === 'application/json' && ring.shown === '34%', { calls, ring });

    await boot(page, {});
    await sleep(200);
    check('both routes 404 → no ring', (await ringOf(page)) === null && (await fetches(page)).length === 2);
    await boot(page, { primary: { status: 200, text: '<html>' }, fallback: { status: 200, text: '<html>' } });
    await sleep(200);
    check('both routes non-JSON → no ring', (await ringOf(page)) === null);

    await boot(page, { primary: unconfigured(), fallback: unconfigured() });
    await sleep(200);
    check('configured:false on both routes → no ring', (await ringOf(page)) === null && (await fetches(page)).length === 2);
    await boot(page, { primary: unconfigured(), fallback: ok([five(21)]) });
    ring = await ringOf(page);
    check('configured:false on the primary only → the fallback still serves the data', ring && ring.shown === '21%' && same(urls(await fetches(page)), [PRIMARY, FALLBACK]), ring);

    // ---- 同心双环：数字 = 5 小时已用；外环 5 小时、内环每周，弧长各按各的周长算 ----
    const fetchedAt = at(2026, 11, 29, 14, 32);
    await boot(page, { primary: ok([five(34, at(2026, 11, 29, 14, 5)), weekly(12), tool(3)], { fetchedAt }) });
    ring = await ringOf(page);
    check(
      'ring number = 5-hour used percent (not weekly / tool); outer arc = used share of the outer circumference; aria names both windows',
      ring && ring.shown === '34%' && ring.used === 34 && ring.week === 12 && ring.dasharray === C + ' ' + C && near(ring.dashoffset, C * (1 - 0.34)) && ring.aria === 'GLM 额度：5 小时已用 34%，每周已用 12%',
      ring && { shown: ring.shown, used: ring.used, week: ring.week, dasharray: ring.dasharray, dashoffset: ring.dashoffset, aria: ring.aria },
    );
    check(
      'concentric double ring in a 20px box (viewBox 24): outer r 9.9 / inner r 6.1 around one centre, the same 3-unit stroke on both arcs and both tracks, round caps from 12 o’clock; 28px capsule before the trigger',
      ring && ring.view === '0 0 24 24' && ring.size === 20 && ring.height === 28 && ring.width > 20 && ring.beforeTrigger
        && ring.outer.r === 9.9 && ring.inner.r === 6.1 && ring.outer.at === '12,12' && ring.inner.at === '12,12'
        && ring.outer.width === '3px' && ring.inner.width === '3px' && ring.outer.track.width === '3px' && ring.inner.track.width === '3px'
        && ring.outer.track.r === '9.9' && ring.inner.track.r === '6.1'
        && ring.outer.cap === 'round' && ring.inner.cap === 'round' && ring.outer.turn === 'rotate(-90 12 12)' && ring.inner.turn === 'rotate(-90 12 12)',
      ring && { view: ring.view, size: ring.size, height: ring.height, outer: { r: ring.outer.r, width: ring.outer.width, track: ring.outer.track }, inner: { r: ring.inner.r, width: ring.inner.width, track: ring.inner.track }, caps: [ring.outer.cap, ring.inner.cap], turns: [ring.outer.turn, ring.inner.turn] },
    );
    check(
      'the rings sit close but apart: 0.8 units (≈ 0.67px at 20px) of clear space between the two strokes, a 4.6-unit hole left in the middle',
      ring && near(ring.outer.r - 1.5 - (ring.inner.r + 1.5), 0.8, 1e-9) && near(ring.inner.r - 1.5, 4.6, 1e-9) && ring.inner.weekly === true && ring.outer.weekly === false,
      ring && { gap: ring.outer.r - 1.5 - (ring.inner.r + 1.5), hole: ring.inner.r - 1.5, weekly: [ring.outer.weekly, ring.inner.weekly] },
    );
    check(
      'both arcs are the same width (3 units = 2.5px at 20px), the inner one is not thinner',
      ring && ring.outer.width === ring.inner.width && ring.outer.track.width === ring.inner.track.width && ring.outer.width === '3px' && ring.outer.glow.width === ring.inner.glow.width && ring.outer.shine.width === ring.inner.shine.width,
      ring && { outer: ring.outer.width, inner: ring.inner.width },
    );
    check(
      'inner arc = weekly share of its own circumference (dashoffset = CI × (1 − 12 / 100))',
      ring && ring.inner.dasharray === CI + ' ' + CI && near(ring.inner.dashoffset, CI * (1 - 0.12)) && !near(ring.inner.dashoffset, ring.dashoffset, 1),
      ring && { dasharray: ring.inner.dasharray, dashoffset: ring.inner.dashoffset },
    );
    for (const [fivePct, weekPct] of [[7, 96], [100, 40], [59, 60], [85, 85], [0, 100]]) {
      await boot(page, { primary: ok([five(fivePct), weekly(weekPct)]) });
      ring = await ringOf(page);
      check(
        `at 5-hour ${fivePct}% / weekly ${weekPct}%: outer dashoffset ${fivePct === 0 ? 'none (no arc)' : '= C × ' + (100 - fivePct) + '%'}, inner dashoffset = CI × ${100 - weekPct}%`,
        ring && ring.used === fivePct && ring.week === weekPct && (fivePct === 0 ? ring.outer.dashoffset === null : near(ring.outer.dashoffset, C * (1 - fivePct / 100))) && near(ring.inner.dashoffset, CI * (1 - weekPct / 100)),
        ring && { outer: ring.outer.dashoffset, inner: ring.inner.dashoffset },
      );
    }
    await boot(page, { primary: ok([five(0)]) });
    ring = await ringOf(page);
    check('0% used → number 0%, no arc on the outer ring (a round cap would leave a dot)', ring && ring.shown === '0%' && ring.outer.dashoffset === null && ring.outer.dasharray === null && ring.outer.glow === null, ring);
    await boot(page, { primary: ok([five(150.4), weekly('240.9')]) });
    ring = await ringOf(page);
    check('over-100 / fractional percentages clamp to 0–100 integers on both rings (a full circle = dashoffset 0)', ring && ring.shown === '100%' && ring.dashoffset === 0 && ring.week === 100 && ring.inner.dashoffset === 0, ring);

    // ---- 每周缺数据：内环只剩染成蓝色的淡轨道 ----
    await boot(page, { primary: ok([five(34)]) });
    ring = await ringOf(page);
    check(
      'weekly missing → the inner ring is a bare tinted track in its own colour (no arc, no glow, no highlight), the outer ring is unaffected, aria names the 5-hour window only',
      ring && ring.week === null && ring.inner.dashoffset === null && ring.inner.glow === null && ring.inner.veil === null && ring.inner.shine === null && ring.inner.track.r === '6.1' && ring.inner.track.stroke === BLUE && near(ring.outer.dashoffset, C * 0.66) && ring.aria === 'GLM 额度：5 小时窗口已用 34%',
      ring && { week: ring.week, inner: ring.inner, aria: ring.aria },
    );
    await boot(page, { primary: ok([five(34), weekly(undefined)]) });
    ring = await ringOf(page);
    check('weekly window present but without a percentage → no inner arc either (data-week absent)', ring && ring.week === null && ring.inner.dashoffset === null && ring.shown === '34%' && ring.aria === 'GLM 额度：5 小时窗口已用 34%', ring && { week: ring.week, inner: ring.inner.dashoffset, aria: ring.aria });
    await boot(page, { primary: ok([five(34), weekly(0)]) });
    ring = await ringOf(page);
    check('weekly at 0% → no inner arc (a round cap would leave a dot); data-week 0', ring && ring.week === 0 && ring.inner.dashoffset === null && ring.inner.track.stroke === BLUE && ring.shown === '34%', ring && { week: ring.week, inner: ring.inner.dashoffset });

    // ---- 三档颜色：外环跟 5 小时（<60 绿、60–85 黄、≥85 红），数字照旧 ----
    const toneCases = [[34, 'ok', GREEN, SECONDARY], [59, 'ok', GREEN, SECONDARY], [60, 'warn', AMBER, AMBER], [84, 'warn', AMBER, AMBER], [85, 'error', RED, RED], [100, 'error', RED, RED]];
    for (const [pct, tone, stroke, number] of toneCases) {
      await boot(page, { primary: ok([five(pct), weekly(12)]) });
      ring = await ringOf(page);
      check(`tone at ${pct}% → ${tone}: outer ring stroke ${stroke} (arc and track), number ${number === stroke ? 'follows' : 'stays neutral'}, inner ring stays blue`, ring && ring.tone === tone && ring.outer.tone === tone && ring.stroke === stroke && ring.outer.track.stroke === stroke && ring.inner.stroke === BLUE && ring.numColor === number, ring && { tone: ring.tone, stroke: ring.stroke, inner: ring.inner.stroke, numColor: ring.numColor });
    }

    // ---- 两环颜色各自独立：内环每周 60% 之前固定蓝，60% 转黄、85% 转红；外环不跟着每周变 ----
    for (const [pct, tone, color] of [[40, 'ok', BLUE], [59, 'ok', BLUE], [60, 'warn', AMBER], [72, 'warn', AMBER], [84, 'warn', AMBER], [85, 'error', RED]]) {
      await boot(page, { primary: ok([five(34), weekly(pct)]) });
      ring = await ringOf(page);
      check(`weekly at ${pct}% → ${tone}: inner ring ${color} (arc and track) while the outer ring stays green and the number neutral`, ring && ring.inner.tone === tone && ring.inner.stroke === color && ring.inner.track.stroke === color && ring.outer.tone === 'ok' && ring.outer.stroke === GREEN && ring.outer.track.stroke === GREEN && ring.numColor === SECONDARY, ring && { inner: [ring.inner.tone, ring.inner.stroke], outer: ring.outer.stroke });
    }
    for (const [fivePct, weekPct, outer, inner] of [[91, 40, RED, BLUE], [72, 86, AMBER, RED], [34, 100, GREEN, RED], [100, 12, RED, BLUE]]) {
      await boot(page, { primary: ok([five(fivePct), weekly(weekPct)]) });
      ring = await ringOf(page);
      check(`5-hour ${fivePct}% / weekly ${weekPct}% → outer ${outer}, inner ${inner}: neither ring borrows the other’s colour, the number follows the 5-hour tone only`, ring && ring.outer.stroke === outer && ring.inner.stroke === inner && ring.numColor === (fivePct >= 60 ? outer : SECONDARY), ring && { outer: ring.outer.stroke, inner: ring.inner.stroke, numColor: ring.numColor });
    }

    // ---- 水润质感（照 A2）：弧底下加宽的柔光、起笔渐隐的白、外缘一道细高光线；轨道染同色淡底。两环同一份参数，只差色相 ----
    await boot(page, { primary: ok([five(34), weekly(12)]) });
    ring = await ringOf(page);
    const sameGlow = (side, color) => side.glow && near(Number(side.glow.width), 4.5) && side.glow.opacity === '0.2' && side.glow.stroke === color && near(side.glow.offset, side.dashoffset);
    const sameShine = (side, radius) => side.shine && near(Number(side.shine.r), radius, 1e-6) && near(Number(side.shine.width), 0.9, 1e-6) && side.shine.opacity === '0.28' && side.shine.stroke === WHITE && near(side.shine.offset, side.dashoffset);
    check(
      'both rings carry the same aqua finish, hue apart: track at .24, glow 1.5 wider at .2, a white highlight fading .18 → 0 over the first 40° only, a 0.3-stroke-wide shine at .28 hugging the outer edge — glow and shine exactly as long as the arc',
      ring && ring.outer.track.opacity === '0.24' && sameGlow(ring.outer, GREEN) && sameShine(ring.outer, 10.62)
        && ring.inner.track.opacity === '0.24' && sameGlow(ring.inner, BLUE) && sameShine(ring.inner, 6.82)
        && ring.outer.veil && ring.outer.veil.stroke === 'url(#' + ring.outer.veil.id + ')' && ring.outer.veil.units === 'userSpaceOnUse' && ring.outer.veil.width === '3' && same(ring.outer.veil.stops, ['0.18', '0']) && ring.outer.veil.color === WHITE
        && ring.outer.veil.x1 === '21.9' && ring.outer.veil.y1 === '12' && near(ring.outer.veil.offset, C * (1 - 40 / 360))
        && ring.inner.veil && ring.inner.veil.stroke === 'url(#' + ring.inner.veil.id + ')' && same(ring.inner.veil.stops, ['0.18', '0']) && ring.inner.veil.color === WHITE && near(ring.inner.veil.offset, CI * (1 - 40 / 360)) && ring.inner.veil.x1 === '18.1'
        && ring.outer.veil.id !== ring.inner.veil.id && ring.hidden === 'true',
      ring && { outer: { track: ring.outer.track.opacity, glow: ring.outer.glow, veil: ring.outer.veil, shine: ring.outer.shine }, inner: { track: ring.inner.track.opacity, glow: ring.inner.glow, veil: ring.inner.veil, shine: ring.inner.shine } },
    );
    await boot(page, { primary: ok([five(90), weekly(90)]) });
    ring = await ringOf(page);
    check('a long arc keeps the highlight to its first 40° (11.1% of the circumference) on both rings; the rest is solid', ring && near(ring.outer.veil.offset, C * (1 - 40 / 360)) && near(ring.outer.dashoffset, C * 0.1) && near(ring.inner.veil.offset, CI * (1 - 40 / 360)) && near(ring.inner.dashoffset, CI * 0.1), ring && { outer: [ring.outer.veil.offset, ring.outer.dashoffset], inner: [ring.inner.veil.offset, ring.inner.dashoffset] });
    await boot(page, { primary: ok([five(34), weekly(34)]) });
    ring = await ringOf(page);
    check('one finish for both rings: at the same usage the track, glow, highlight (as a share of each ring’s own circumference) and shine read the same on the outer and the inner ring', ring && ring.outer.track.opacity === ring.inner.track.opacity && ring.outer.track.opacity === '0.24' && ring.outer.glow.opacity === ring.inner.glow.opacity && ring.outer.glow.width === ring.inner.glow.width && same(ring.outer.veil.stops, ring.inner.veil.stops) && near(ring.outer.veil.offset / C, ring.inner.veil.offset / CI) && ring.outer.shine.opacity === ring.inner.shine.opacity && ring.outer.shine.width === ring.inner.shine.width, ring && { outer: [ring.outer.track.opacity, ring.outer.glow.opacity, ring.outer.veil.offset / C, ring.outer.veil.stops], inner: [ring.inner.track.opacity, ring.inner.glow.opacity, ring.inner.veil.offset / CI, ring.inner.veil.stops] });
    await boot(page, { primary: ok([five(7), weekly(7)]) });
    ring = await ringOf(page);
    check('a short arc (7%) gets the highlight over its whole length on both rings', ring && near(ring.outer.veil.offset, C * 0.93) && near(ring.inner.veil.offset, CI * 0.93), ring && { outer: ring.outer.veil.offset, inner: ring.inner.veil.offset });
    const ease = () => page.evaluate(`(() => { const style = getComputedStyle(document.querySelector(${JSON.stringify(RING + ' .dsc-quota-ring-outer .dsc-quota-body')})); return style.transitionProperty + ' ' + style.transitionDuration; })()`);
    const eased = await ease();
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    const reduced = await ringOf(page);
    const reducedEase = await ease();
    await page.send('Emulation.setEmulatedMedia', { features: [] });
    check('arcs ease stroke-dashoffset over 300ms; prefers-reduced-motion drops that transition only — the glow, highlight and shine stay', eased === 'stroke-dashoffset 0.3s' && reducedEase.endsWith(' 0s') && Boolean(reduced && reduced.inner.glow && reduced.inner.veil && reduced.inner.shine && reduced.outer.glow) && (await ease()) === eased, { eased, reducedEase });

    // ---- 过渡：数据一变，两环的弧长各走 300ms 的 stroke-dashoffset 过渡 ----
    await boot(page, { primary: ok([five(34), weekly(12)]) });
    await openPanel(page);
    await page.evaluate(`window.__h.fetch.set(${JSON.stringify(PRIMARY)}, ${JSON.stringify(spec(ok([five(90), weekly(70)])))})`);
    await page.evaluate("document.querySelector('.dsc-popover .dsc-quota-refresh').click()");
    await page.waitFor(`document.querySelector(${JSON.stringify(RING + ' .dsc-quota-ring')}).dataset.used === '90'`, 5000);
    await sleep(120);
    const offsets = () => page.evaluate(`(() => { const read = (name) => parseFloat(getComputedStyle(document.querySelector(${JSON.stringify(RING)} + ' .dsc-quota-ring-' + name + ' .dsc-quota-body')).strokeDashoffset); return { outer: read('outer'), inner: read('inner') }; })()`);
    const midway = await offsets();
    await sleep(600);
    const settled = await offsets();
    await closePanel(page);
    check(
      'both arcs animate: 120ms after the data changes each dashoffset is still between its old and new value, then lands on the new one (C × 10% / CI × 30%)',
      midway.outer < C * 0.66 - 0.5 && midway.outer > C * 0.1 + 0.5 && midway.inner < CI * 0.88 - 0.5 && midway.inner > CI * 0.3 + 0.5 && near(settled.outer, C * 0.1) && near(settled.inner, CI * 0.3),
      { midway, settled },
    );

    // ---- 面板：三行与重置时间格式 ----
    const now = new Date();
    const tomorrow = (hour, minute) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, hour, minute, 0).getTime();
    const crossDay = tomorrow(2, 30);
    await boot(page, {
      primary: ok(
        [tool(3, at(2027, 1, 1, 0, 0)), five(34, crossDay), { type: 'FOO_LIMIT', unit: 3, number: 5, percentage: 77 }, weekly(12, at(2026, 12, 1, 0, 0))],
        { level: 'pro', fetchedAt },
      ),
    });
    await openPanel(page);
    let panel = await panelOf(page);
    check(
      'panel lists 5 hours / weekly / tools in that order regardless of response order; unknown limit types are ignored',
      panel && same(panel.rows.map((row) => [row.id, row.label, row.value, row.fill]), [['fiveHour', '5 小时', '34%', '34%'], ['weekly', '每周', '12%', '12%'], ['tool', '工具（月）', '3%', '3%']]) && panel.label === 'GLM 额度' && panel.title === 'GLM 额度',
      panel,
    );
    check(
      'panel bars at 5-hour 34% / weekly 12% / tools 3%: 5-hour and tools green, weekly blue (the inner ring’s rule, via the same weekly marker); all three numbers neutral',
      panel && same(panel.rows.map((row) => [row.id, row.fillColor, row.valueColor]), [['fiveHour', GREEN, NEUTRAL], ['weekly', BLUE, NEUTRAL], ['tool', GREEN, NEUTRAL]]) && same(panel.rows.map((row) => row.fillWeekly), [false, true, false]),
      panel && panel.rows.map((row) => [row.id, row.fillColor, row.valueColor, row.fillWeekly]),
    );
    check('reset formats: 5-hour → HH:mm even when it lands after midnight; weekly / tools → M月D日 only', panel && same(panel.rows.map((row) => row.reset), ['02:30 重置', '12月1日 重置', '1月1日 重置']), panel && panel.rows.map((row) => row.reset));
    check('status line reads 更新于 HH:mm (h23); level badge capitalised', panel && panel.status === '更新于 ' + clockOf(fetchedAt) && panel.statusStale === null && panel.badge === 'Pro', panel && { status: panel.status, badge: panel.badge });
    await closePanel(page);
    for (const [hour, minute, text] of [[0, 15, '00:15'], [12, 0, '12:00'], [23, 59, '23:59']]) {
      await boot(page, { primary: ok([five(34, tomorrow(hour, minute))]) });
      await openPanel(page);
      panel = await panelOf(page);
      check(`5-hour reset at ${text} → ${text} (hourCycle h23: no 24:00, no AM/PM)`, panel && panel.rows[0].reset === text + ' 重置', panel && panel.rows[0]);
      await closePanel(page);
    }

    await page.evaluate("window.__h.lang = 'en'");
    await boot(page, { primary: ok([five(34, crossDay), weekly(12, at(2026, 12, 1, 0, 0))], { level: 'max', fetchedAt }) });
    await openPanel(page);
    panel = await panelOf(page);
    ring = await ringOf(page);
    check(
      'en: labels, reset phrases, status line, badge and aria all read English (both windows in the aria)',
      panel && panel.title === 'GLM quota' && same(panel.rows.map((row) => [row.label, row.reset]), [['5 hours', 'Resets 02:30'], ['Weekly', 'Resets Dec 1']]) && panel.status === 'Updated ' + new Date(fetchedAt).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) && panel.badge === 'Max' && ring.aria === 'GLM quota: 34% of the 5-hour window used, 12% of the weekly window used',
      { panel, aria: ring && ring.aria },
    );
    await closePanel(page);
    await boot(page, { primary: ok([five(61), weekly(88)]) });
    ring = await ringOf(page);
    check('en: the aria carries both percentages at their current values (61% / 88%)', ring && ring.aria === 'GLM quota: 61% of the 5-hour window used, 88% of the weekly window used' && ring.outer.tone === 'warn' && ring.inner.tone === 'error', ring && ring.aria);
    await boot(page, { primary: ok([five(34)]) });
    ring = await ringOf(page);
    check('en: weekly missing → the aria names the 5-hour window only', ring && ring.aria === 'GLM quota: 34% of the 5-hour window used', ring && ring.aria);
    await page.evaluate("window.__h.lang = 'zh'");

    // ---- 缺什么就不画什么 ----
    await boot(page, { primary: ok([five(34, crossDay)]) });
    await openPanel(page);
    panel = await panelOf(page);
    check('missing weekly / tool windows → those rows are not rendered (no empty cards)', panel && same(panel.rows.map((row) => row.id), ['fiveHour']), panel && panel.rows);
    await closePanel(page);
    await boot(page, { primary: ok([five(undefined, crossDay), weekly('12.4')]) });
    await openPanel(page);
    panel = await panelOf(page);
    check('missing percentage → -- with an empty bar (reset line kept); missing reset time → no reset line; fractional percent is rounded', panel && panel.rows.length === 2 && panel.rows[0].value === '--' && panel.rows[0].fill === '0%' && panel.rows[0].reset === '02:30 重置' && panel.rows[1].value === '12%' && panel.rows[1].reset === null, panel && panel.rows);
    await closePanel(page);
    await boot(page, { primary: ok([five(34), weekly(70), tool(90)], { level: '' }) });
    await openPanel(page);
    panel = await panelOf(page);
    check('panel bars and numbers follow the same thresholds (green / amber / red); empty level → no badge', panel && same(panel.rows.map((row) => [row.fillColor, row.valueColor]), [[GREEN, NEUTRAL], [AMBER, AMBER], [RED, RED]]) && panel.badge === null, panel && panel.rows.map((row) => [row.fillColor, row.valueColor]));
    await closePanel(page);
    // 每周那一行的进度条和内环同一套：低于 60% 蓝、60% 转黄、85% 转红；大号数字照旧（平时正文色，转黄 / 转红才跟着变）。
    for (const [pct, color, number] of [[59, BLUE, NEUTRAL], [60, AMBER, AMBER], [72, AMBER, AMBER], [86, RED, RED]]) {
      await boot(page, { primary: ok([five(34), weekly(pct), tool(3)]) });
      await openPanel(page);
      panel = await panelOf(page);
      check(`weekly at ${pct}% in the panel → bar ${color}, number ${number === color ? 'follows' : 'stays neutral'}; the 5-hour and tool rows are untouched`, panel && same(panel.rows.map((row) => [row.id, row.fillColor, row.valueColor, row.fillWeekly]), [['fiveHour', GREEN, NEUTRAL, false], ['weekly', color, number, true], ['tool', GREEN, NEUTRAL, false]]), panel && panel.rows.map((row) => [row.id, row.fillColor, row.valueColor]));
      await closePanel(page);
    }
    await boot(page, { primary: ok([{ type: 'FOO_LIMIT', unit: 9, number: 9, percentage: 50 }]) });
    await sleep(200);
    check('ok payload with no recognised window → nothing to show, no ring', (await ringOf(page)) === null);
    await boot(page, { primary: ok([weekly(12), tool(3)]) });
    ring = await ringOf(page);
    check('weekly / tool only → the outer ring is a bare green track, the inner ring carries the weekly arc (CI × 12%), no number and a plain aria (the 5-hour window is the ring’s subject)', ring && ring.shown === '' && ring.tone === null && ring.used === null && ring.outer.dashoffset === null && ring.outer.glow === null && ring.outer.track.stroke === GREEN && near(ring.inner.dashoffset, CI * 0.88) && ring.inner.stroke === BLUE && ring.week === 12 && ring.dim === null && ring.aria === 'GLM 额度', ring && { outer: ring.outer, inner: { dashoffset: ring.inner.dashoffset, stroke: ring.inner.stroke }, aria: ring.aria });

    // ---- stale / 错误 ----
    await boot(page, { primary: ok([five(34, crossDay), weekly(12)], { fetchedAt, cached: true, stale: true, lastError: 'upstream HTTP 500' }) });
    ring = await ringOf(page);
    await openPanel(page);
    panel = await panelOf(page);
    check('stale payload → ring shows as usual (not dimmed, number kept)', ring && ring.shown === '34%' && ring.dim === null && ring.state === 'ok' && ring.stroke === GREEN, ring);
    check('stale payload → panel swaps the status line for 数据可能过期 · 缓存于 HH:mm (warn colour) and carries lastError as its tooltip', panel && panel.status === '数据可能过期 · 缓存于 ' + clockOf(fetchedAt) && panel.statusStale === 'true' && panel.statusTitle === 'upstream HTTP 500' && panel.statusColor === AMBER, panel && { status: panel.status, title: panel.statusTitle });
    await closePanel(page);
    for (const [label, route, message] of [
      ['upstream failure', fail('upstream HTTP 503'), 'upstream HTTP 503'],
      ['HTTP 500', { status: 500, text: 'Internal Error' }, 'HTTP 500'],
      ['network error', { reject: 'Failed to fetch' }, 'Failed to fetch'],
    ]) {
      await boot(page, { primary: route });
      ring = await ringOf(page);
      check(`error with no snapshot (${label}) → both rings dimmed to bare tinted tracks, “!”, title = the error, no arc`, ring && ring.state === 'error' && ring.dim === 'true' && ring.ringOpacity === '0.45' && ring.shown === '!' && ring.title === '额度查询失败：' + message && ring.outer.dashoffset === null && ring.inner.dashoffset === null && ring.outer.track.stroke === GREEN && ring.inner.track.stroke === BLUE, ring && { state: ring.state, shown: ring.shown, title: ring.title });
      await openPanel(page);
      panel = await panelOf(page);
      check(`…its panel shows the ${label} as an alert, with refresh and the usage-page link`, panel && panel.errorRole === 'alert' && panel.status === '额度查询失败：' + message && panel.rows.length === 0 && panel.refresh.svg && panel.link.text === '打开官方用量页', panel);
      await closePanel(page);
      check(`a failed primary (${label}) does not fall back to the second route (same upstream)`, (await fetches(page)).every((call) => call.url === PRIMARY), urls(await fetches(page)));
    }

    // ---- 盒子恒定、面板不横移 ----
    await page.evaluate(`window.__h.fetch.clear(); window.__h.fetch.set(${JSON.stringify(PRIMARY)}, { hold: true, then: ${JSON.stringify(spec(ok([five(34, crossDay), weekly(12), tool(3)], { level: 'pro' })))} })`);
    await page.evaluate("window.__h.mount('model')");
    await page.waitFor(`Boolean(document.querySelector(${JSON.stringify(RING)}))`);
    const loading = await ringOf(page);
    const released = await page.evaluate(`window.__h.fetch.release(${JSON.stringify(PRIMARY)})`);
    await page.waitFor(`Boolean(document.querySelector(${JSON.stringify(RING + ' .dsc-quota-arc')}))`);
    const loaded = await ringOf(page);
    check('loading (first fetch in flight) → both rings dimmed to bare tinted tracks (green / blue), no number, in a box exactly as wide as with one', released === 1 && loading.state === 'loading' && loading.dim === 'true' && loading.shown === '' && loading.ringOpacity === '0.45' && loading.outer.dashoffset === null && loading.inner.dashoffset === null && loading.outer.track.stroke === GREEN && loading.inner.track.stroke === BLUE && loading.aria === 'GLM 额度' && loaded.shown === '34%' && same(boxOf(loading), boxOf(loaded)), { loading: boxOf(loading), loaded: boxOf(loaded) });
    // 挂起的规格用完即换回普通应答（否则打开面板的那次请求也会被挂住）。
    await page.evaluate(`window.__h.fetch.set(${JSON.stringify(PRIMARY)}, ${JSON.stringify(spec(ok([five(34, crossDay), weekly(12), tool(3)], { level: 'pro' })))})`);
    const before = await ringOf(page);
    const triggerBefore = await page.evaluate("window.__h.rect('#model .dsc-modeltrigger')");
    await openPanel(page);
    const opened = await ringOf(page);
    const geo = await page.evaluate(`(() => {
      const box = (selector) => { const r = document.querySelector(selector).getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height, right: r.right }; };
      return { vw: innerWidth, ring: box(${JSON.stringify(RING)}), pop: box('.dsc-popover'), trig: box('#model .dsc-modeltrigger'), send: box('#send') };
    })()`);
    check('ring box identical before / after opening; ring sits right before the trigger, trigger right before the send button', same(boxOf(before), boxOf(opened)) && opened.expanded === 'true' && same(triggerBefore, await page.evaluate("window.__h.rect('#model .dsc-modeltrigger')")) && near(geo.send.left - geo.trig.right, 12, 1) && near(geo.trig.left - geo.ring.right, 2, 1), { before: boxOf(before), opened: boxOf(opened), geo });
    check('panel floats 8px above the ring, centred on it, inside the viewport', near(geo.ring.top - (geo.pop.top + geo.pop.height), 8, 1) && near(geo.pop.left + geo.pop.width / 2, geo.ring.left + geo.ring.width / 2, 1) && geo.pop.left >= 12 && geo.pop.right <= geo.vw - 12, geo);
    // 数字 34% → 9%（少一位）→ 100%（三位）：刷新期间逐帧取证，面板左沿 / 宽度不许动，圆环盒子不许变。
    await page.evaluate(`(() => { let n = 0; window.__h.fetch.set(${JSON.stringify(PRIMARY)}, () => ${JSON.stringify([spec(ok([five(9, crossDay), weekly(12), tool(3)])), spec(ok([five(100, crossDay), weekly(12), tool(3)]))])}[n++ % 2]); })()`);
    const still = (m) => m.popLeft === 0 && m.popWidth === 0 && m.glyphWidth.min === m.glyphWidth.max && m.trigWidth.min === m.trigWidth.max && m.gapError === 0;
    const first = motion(await page.evaluate(`window.__h.frames(() => { document.querySelector('.dsc-popover .dsc-quota-refresh').click(); }, 900, ${JSON.stringify(RING)}, '.dsc-quota-row')`));
    const afterNine = await ringOf(page);
    const second = motion(await page.evaluate(`window.__h.frames(() => { document.querySelector('.dsc-popover .dsc-quota-refresh').click(); }, 900, ${JSON.stringify(RING)}, '.dsc-quota-row')`));
    const afterHundred = await ringOf(page);
    check('digit count changes (34% → 9% → 100%) while open: ring box unchanged, panel does not shift horizontally, bottom edge stays on the ring', afterNine.shown === '9%' && afterHundred.shown === '100%' && same(boxOf(before), boxOf(afterNine)) && same(boxOf(before), boxOf(afterHundred)) && still(first) && still(second), { shown: [afterNine.shown, afterHundred.shown], box: boxOf(before), nine: boxOf(afterNine), hundred: boxOf(afterHundred), first: { popLeft: first.popLeft, popWidth: first.popWidth, glyphWidth: first.glyphWidth, trigWidth: first.trigWidth, gapError: first.gapError }, second: { popLeft: second.popLeft, popWidth: second.popWidth, glyphWidth: second.glyphWidth, trigWidth: second.trigWidth, gapError: second.gapError } });
    // 窄 composer（行宽 ≤ 420px）：只留环不显示数字，盒子照旧恒定，面板仍在视口内。
    await page.send('Emulation.setDeviceMetricsOverride', { width: 430, height: 700, deviceScaleFactor: 1, mobile: false });
    await sleep(250);
    const narrow = await ringOf(page);
    const narrowPanel = await panelOf(page);
    await page.evaluate(`window.__h.fetch.set(${JSON.stringify(PRIMARY)}, ${JSON.stringify(spec(ok([five(7, crossDay), weekly(12), tool(3)])))})`);
    await page.evaluate("document.querySelector('.dsc-popover .dsc-quota-refresh').click()");
    await sleep(500);
    const narrowAfter = await ringOf(page);
    check('narrow composer (≤ 420px row): number hidden, a 29px ring-only box holding both rings, same box after the data changes; panel stays inside the viewport', narrow.numDisplay === 'none' && narrow.width < before.width && near(narrow.width, 29, 0.5) && narrow.size === 20 && narrow.outer.track.r === '9.9' && narrow.inner.track.r === '6.1' && narrow.outer.dashoffset !== null && narrow.inner.dashoffset !== null && same(boxOf(narrow), boxOf(narrowAfter)) && narrowPanel.rect.left >= 12 && narrowPanel.rect.right <= 430 - 12, { wide: boxOf(before), narrow: boxOf(narrow), narrowAfter: boxOf(narrowAfter), pop: narrowPanel.rect });
    // 很长的模型名 + 窄窗口：触发器照旧向左变宽（超长名字溢出卡片是既有行为，与改动前一致，这里不管）；
    // 圆环盒子不变、仍完整在触发器左侧。
    const LONG_NAME = 'GLM-4.6-Plus-Preview-Extra-Long-Model-Name';
    const ringBeforeName = await ringOf(page);
    await page.evaluate(`window.__h.renameModel('zai-coding-cn', 'glm-4.6', ${JSON.stringify(LONG_NAME)})`);
    await sleep(200);
    const longName = await page.evaluate("(() => { const trig = document.querySelector('#model .dsc-modeltrigger').getBoundingClientRect(); const ring = document.querySelector('" + RING + "').getBoundingClientRect(); return { trigWidth: trig.width, trigLeft: trig.left, ringLeft: ring.left, ringRight: ring.right, ringWidth: ring.width, vw: innerWidth }; })()");
    check('long model name in a narrow window → the trigger widens leftwards, the ring box is unchanged and stays right before it', longName.trigWidth > 140 && longName.ringRight <= longName.trigLeft + 0.01 && near(longName.ringWidth, ringBeforeName.width, 0.01) && longName.ringLeft >= 0 && longName.ringRight <= longName.vw, longName);
    await page.evaluate("window.__h.renameModel('zai-coding-cn', 'glm-4.6', 'GLM-4.6')");
    await page.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 700, deviceScaleFactor: 1, mobile: false });
    await sleep(250);

    // ---- 面板里的动作 ----
    await boot(page, { primary: ok([five(34, crossDay), weekly(12), tool(3)]) });
    const count0 = (await fetches(page)).length;
    await openPanel(page);
    const count1 = (await fetches(page)).length;
    await page.evaluate(`window.__h.fetch.set(${JSON.stringify(PRIMARY)}, { hold: true, then: ${JSON.stringify(spec(ok([five(35, crossDay), weekly(12), tool(3)])))} })`);
    await page.evaluate("document.querySelector('.dsc-popover .dsc-quota-refresh').click()");
    await sleep(200);
    const busyPanel = await panelOf(page);
    const busyRing = await ringOf(page);
    const held = await page.evaluate(`window.__h.fetch.release(${JSON.stringify(PRIMARY)})`);
    await sleep(300);
    const refreshCalls = await fetches(page, count1);
    const afterRelease = await panelOf(page);
    check('opening the panel requests once (no force); the refresh button requests with ?force=1 and spins while in flight', count1 - count0 === 1 && refreshCalls.length === 1 && refreshCalls[0].url === PRIMARY + '?force=1' && refreshCalls[0].force === true && held === 1 && busyPanel.refresh.busy === 'true' && busyPanel.refresh.disabled === 'true' && busyPanel.refresh.label === '刷新' && busyRing.shown === '34%' && busyRing.dim === null && afterRelease.refresh.busy === null && afterRelease.rows[0].value === '35%', { onOpen: count1 - count0, refresh: urls(refreshCalls), held, busy: busyPanel && busyPanel.refresh, busyRing: busyRing && { shown: busyRing.shown, dim: busyRing.dim }, after: afterRelease && { busy: afterRelease.refresh.busy, value: afterRelease.rows[0] && afterRelease.rows[0].value } });
    await page.shot('quota-panel');
    const linksBefore = await page.evaluate('window.__h.calls.links.length');
    await page.evaluate("document.querySelector('.dsc-popover .dsc-quota-link').click()");
    await sleep(150);
    const links = await page.evaluate('window.__h.calls.links');
    check('“打开官方用量页” is the same link as dsh-glm-quota-dock (new tab, noopener) and closes the panel', links.length === linksBefore + 1 && same(links[links.length - 1], { href: USAGE_URL, target: '_blank', rel: 'noopener' }) && !(await isOpen(page)), links.slice(linksBefore));

    // ---- 悬停 / 聚焦 / 点击（用户定的手感：一放就显，移开 0.1s 就收，点没点过面板内容都一样）----
    const hover = (type, target = RING) => page.evaluate(`(() => { document.querySelector(${JSON.stringify(target)}).dispatchEvent(new MouseEvent('${type}', { bubbles: true, relatedTarget: document.body })); })()`);
    await hover('mouseover');
    await sleep(30);
    check('hover opens the panel immediately (no delay), without moving focus', (await isOpen(page)) && !(await focusedOn(page, '.dsc-popover')));
    await hover('mouseout');
    await sleep(50);
    check('moving away: still open at 50ms (grace, so the pointer can cross the 8px gap)', await isOpen(page));
    await sleep(110);
    check('…closed within ~100ms of leaving', !(await isOpen(page)));
    // 在面板里点过也算悬停态：移开照样 0.1s 收。指针先进面板（取消圆环那侧的计时），再点面板里的刷新按钮。
    // 面板的鼠标事件绑在内容根节点 .dsc-quota-pop 上（不是 portal 的 .dsc-popover），事件要派发到它。
    await hover('mouseover');
    await sleep(40);
    await hover('mouseover', '.dsc-quota-pop');
    await page.evaluate("document.querySelector('.dsc-popover .dsc-quota-refresh').click()");
    await sleep(60);
    const afterClickInside = await isOpen(page);
    await hover('mouseout', '.dsc-quota-pop');
    await sleep(190);
    check('clicking inside the panel does not pin it: it stays open while hovered and closes ~100ms after the pointer leaves', afterClickInside && !(await isOpen(page)), { afterClickInside });
    // 指针不在圆环上时点一下：打开并把焦点移进面板（触屏 / 键盘的稳定入口）。
    await page.evaluate(`document.querySelector(${JSON.stringify(RING)}).click()`);
    await sleep(250);
    const clicked = { expanded: await page.evaluate(`document.querySelector(${JSON.stringify(RING)}).getAttribute('aria-expanded')`), focusInPanel: await page.evaluate('Boolean(document.activeElement && document.activeElement.closest(".dsc-popover"))') };
    check('clicking the ring (no pointer on it) opens it and moves focus in', clicked.expanded === 'true' && clicked.focusInPanel, clicked);
    await hover('mouseover');
    await sleep(40);
    await hover('mouseout');
    await sleep(190);
    check('pointer back on the ring returns it to hover behaviour → closes ~100ms after leaving again', !(await isOpen(page)));
    await page.evaluate(`document.querySelector(${JSON.stringify(RING)}).click()`);
    await sleep(40);
    await page.evaluate(`document.querySelector(${JSON.stringify(RING)}).click()`);
    await sleep(150);
    check('clicking the ring toggles: open, then closed', !(await isOpen(page)));

    // 焦点先落在别处，再按 Tab 挪到圆环上（圆环若已有焦点，再 focus 不会派发 focus 事件）。
    await page.evaluate("document.querySelector('#model .dsc-modeltrigger').focus()");
    await sleep(60);
    await page.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })); document.querySelector(${JSON.stringify(RING)}).focus()`);
    await sleep(300);
    check('keyboard (Tab) focus opens the panel and leaves focus on the ring', (await isOpen(page)) && (await focusedOn(page, RING)));
    await page.evaluate("document.querySelector('#model .dsc-modeltrigger').focus()");
    await sleep(150);
    check('tabbing off the ring closes the focus-opened panel', !(await isOpen(page)));
    await page.evaluate(`(() => { const ring = document.querySelector(${JSON.stringify(RING)}); ring.focus(); ring.click(); })()`);
    await sleep(300);
    await page.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    await sleep(250);
    check('Escape closes a click-opened panel, returns focus to the ring and does not reopen it', !(await isOpen(page)) && (await focusedOn(page, RING)));

    // ---- 切走 provider：圆环消失，请求停下 ----
    await boot(page, { primary: ok([five(34)]) });
    const beforeSwitch = (await fetches(page)).length;
    check('ring present under a Coding-Plan provider', Boolean(await ringOf(page)));
    await page.evaluate("window.__h.model({ provider: 'deepseek-official', model: 'glm-5.4' })");
    await sleep(150);
    const afterSwitch = (await ringOf(page)) === null;
    await sleep(600);
    check('switching to a non–Coding-Plan provider removes the ring and stops the requests', afterSwitch && (await fetches(page)).length === beforeSwitch, { beforeSwitch, after: (await fetches(page)).length });
    await page.evaluate("window.__h.model({ provider: 'zai-coding-cn', model: 'glm-4.6' })");
    await sleep(200);
    check('switching back → ring again with a fresh request', Boolean(await ringOf(page)) && (await fetches(page)).length === beforeSwitch + 1);

    // ---- 刷新节奏（快进定时器：60s→150ms，退避 30/60/120/300s→75/150/300/750ms，闲置 5min→750ms）----
    await page.evaluate('window.__h.fastTimers(400)');
    await boot(page, { primary: ok([five(34)]) });
    await sleep(1400);
    const active = gaps(await fetches(page));
    check('active + visible: polls on the 60s cadence (≈ every 150ms sped up)', active.length >= 5 && active.every((gap) => gap >= 110 && gap <= 260), active);
    await page.evaluate('window.__h.visibility("hidden")');
    const hiddenStart = (await fetches(page)).length;
    await sleep(700);
    const hiddenCount = (await fetches(page)).length;
    await page.evaluate('window.__h.visibility("visible")');
    await sleep(250);
    const shownCount = (await fetches(page)).length;
    check('hidden → polling stops; visible again → one immediate poll, then the cadence resumes', hiddenCount === hiddenStart && shownCount >= hiddenCount + 1, { hidden: hiddenCount - hiddenStart, afterVisible: shownCount - hiddenCount });
    await page.evaluate('window.__h.clockShift(6 * 60000)');
    const idleStart = (await fetches(page)).length;
    await sleep(2400);
    const idle = gaps(await fetches(page, idleStart));
    check('idle for 5+ minutes → slows to the 5-minute cadence (≈ every 750ms sped up)', idle.length >= 1 && idle.length <= 4 && idle.every((gap) => gap >= 600), idle);
    await page.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }))");
    await sleep(120);
    const woke = (await fetches(page)).length;
    await sleep(700);
    const awake = gaps(await fetches(page, woke - 1));
    check('activity after idle → an immediate poll and back to the active cadence', woke > idleStart + idle.length && awake.length >= 2 && awake.every((gap) => gap <= 260), { immediate: woke - (idleStart + idle.length), gaps: awake });
    await page.evaluate(`window.__h.fetch.set(${JSON.stringify(PRIMARY)}, { json: ${JSON.stringify(fail('upstream HTTP 503'))} })`);
    const failStart = (await fetches(page)).length;
    await sleep(3400);
    const failing = gaps(await fetches(page, failStart));
    // 连续失败的间隔依次落进 75 / 150 / 300 / 750ms 的区间（放宽调度抖动），之后维持 750ms。
    const bands = [[40, 140], [110, 220], [250, 380], [690, 860]];
    check('failures back off 30s → 60s → 120s → 300s (→ 75/150/300/750ms sped up) and stay at 300s', failing.length >= 5 && bands.every(([low, high], index) => failing[index] >= low && failing[index] <= high) && failing.slice(3).every((gap) => gap >= 690 && gap <= 860), failing);
    ring = await ringOf(page);
    check('…the ring keeps its last good data through the failures (no dim, no “!”)', ring && ring.shown === '34%' && ring.dim === null && ring.state === 'ok', ring);
    await page.evaluate(`window.__h.fetch.set(${JSON.stringify(PRIMARY)}, ${JSON.stringify(spec(ok([five(41)])))})`);
    await page.waitFor(`document.querySelector(${JSON.stringify(RING + ' .dsc-quota-ring')}).dataset.used === '41'`, 5000);
    const recoverStart = (await fetches(page)).length;
    await sleep(500);
    const recovered = gaps(await fetches(page, recoverStart));
    check('success clears the backoff → active cadence again', recovered.length >= 1 && recovered.every((gap) => gap <= 260), recovered);
    await page.evaluate('window.__h.clockShift(0)');
  } finally {
    await finish(page, 'quota');
  }
  process.exit(summary());
})().catch((error) => {
  console.error(error);
  process.exit(2);
});
