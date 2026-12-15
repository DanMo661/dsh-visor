// 生成 README 配图（assets/*.png，两份 README 引用的 12 个文件名）。用法：node test/shots.cjs [名字过滤 …]
//
// 统一画布：宽高比 5:3、同一圆角与内边距、浅色 #f7f8fa / 深色 #14161a 的中性底（圆角外透明，README 的明暗主题下都不露白边）。
// 每张图都是插件本体在离线测试台里用示例数据渲染的：没有真实会话、没有 key、没有个人路径。
// 页面时钟钉在一个固定时刻，配上固定的额度重置时间——耗时、「更新于」、重置日期每次生成都一样，重新出图不产生无谓 diff。
//
// 插件市场的展示图也在这里出：node test/shots.cjs showcase → docs/preview.svg（英文）、docs/preview.zh.svg（中文）。
'use strict';
const fs = require('fs');
const path = require('path');
const { open, sleep } = require('./cdp.cjs');

const ASSETS = path.join(__dirname, '..', 'assets');
const SCALE = 2; // 位图倍率：CSS 像素坐标不变，位图翻倍。
const PAD = 40; // 画布内边距（CSS px，四边相同）。
const RADIUS = 24; // 画布圆角。
const RATIO = 5 / 3; // 画布宽高比。
const BG = { light: '#f7f8fa', dark: '#14161a' };
const THUMB = 'rgba(13,13,13,.18)'; // 示意的滚动条滑块。
const LIMIT = 150 * 1024; // 每张 PNG 的上限。
const FIXED = Date.parse('2026-11-29T14:32:00+08:00'); // 页面时钟钉在这里（时区见 withPage）。
const q = JSON.stringify;
// README.md / README.en.md 里引用的文件名（不带 .png），收尾时逐个核对。
const FILES = ['hero-light', 'hero-dark', 'model-picker-light', 'model-picker-dark', 'quota-ring-light', 'quota-ring-dark', 'capsule-live', 'capsule-summary', 'capsule-directory', 'tool-cards', 'permission-modes-light', 'permission-modes-dark', 'tps-hud-aurora', 'tps-hud-compact', 'workflow-hub-light', 'workflow-hub-dark', 'workflow-card-light', 'workflow-card-dark', 'workflow-drawer-light', 'workflow-drawer-dark', 'icon-256'];

// ---- 示例数据（全是编的）----
const LINES = ['帮我把 README 的配图重新出一遍，统一成 5:3 的卡片，浅色深色各一套。', '出完逐张检查留白和截断，再跑一遍测试。'];
const TODOS = [
  { content: '列出现有配图的问题', status: 'completed' },
  { content: '定统一画布的尺寸和配色', status: 'completed' },
  { content: '重写出图脚本', status: 'in_progress' },
  { content: '逐张检查明暗两套', status: 'pending' },
  { content: '跑全量测试', status: 'pending' },
];
// 子智能体的任务名要短：浮层最宽 340px，运行名册一行放不下就会被省略号截掉（「检查模型面板 · 可续接 · 运行中 · 1分12秒」刚好）。
const REVIEWER = { id: 'a1', label: 'reviewer', title: '检查模型面板' };
const TESTER = { id: 'a2', label: 'tester', title: '验证额度面板' };
const COMMAND = { name: 'pwsh', detail: 'pnpm run test' };
// 名册 / 目录行上的模型标签（示例）：reviewer 跑在 GLM-5.4 · Max，tester 跑在 GLM-5.3-FlashX（没记档位）；其余子智能体不显示。
const MODELS = { a1: { provider: 'zai-coding-cn', model: 'glm-4.6', reasoningEffort: 'max' }, a2: { provider: 'zai-coding-cn', model: 'glm-5.3-flashx' } };
const LEVELS = ['minimal', 'low', 'medium', 'high', 'max'].map((id, index) => ({ id, name: ['Minimal', 'Low', 'Medium', 'High', 'Max'][index] }));
const QUOTA = {
  ok: true,
  configured: true,
  quota: {
    limits: [
      { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 34, nextResetTime: Date.parse('2026-11-30T02:30:00+08:00') },
      { type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: 12, nextResetTime: Date.parse('2026-12-06T00:00:00+08:00') },
      { type: 'TIME_LIMIT', unit: 5, number: 1, percentage: 3, nextResetTime: Date.parse('2026-12-31T00:00:00+08:00') },
    ],
    level: 'pro',
  },
  fetchedAt: FIXED,
  cached: false,
};

// ---- 页面侧工具：钉时钟、铺画布、量主角、定格动画 ----
const STAGE = `(() => {
  const RealDate = Date;
  window.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [${FIXED}])); }
    static now() { return ${FIXED}; }
  };
  const style = document.createElement('style');
  style.id = '__shot-style';
  style.textContent = [
    'html,body{background:transparent!important}',
    'body{padding:0;margin:0}',
    '#root{width:auto}',
    // 出图时按「减少动效」模拟：脸不眨眼、入场不播、转圈不停转，帧帧一样。静止态要和动效里的常态一致：
    // 最高档的气泡照画（由 still() 定格），进行中的转圈不压暗。
    '@media (prefers-reduced-motion:reduce){.dsc-slider-bubbles,.dsc-tps-spark{display:block!important}.dsc-tps-speed[data-tier="ultra"]{animation:dsc-tps-aurora 4.2s linear infinite!important}.dsc-todo-spin{opacity:1!important}}',
    // 输入卡片离开测试台的白底之后要有一点浮起来的投影（测试台的卡片只有一圈内描边）。
    // 深色下不加投影：近黑的影子落在近黑的底上只剩几级色阶，会看成一圈一圈的灰带，靠描边区分就够了。
    '.composer-card{box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l2),0 1px 2px rgba(13,13,13,.04),0 12px 32px rgba(13,13,13,.08)}',
    'body[data-ds-dark-theme] .composer-card{box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l3)}',
    // 示意的滚动条是盖在列表右沿上的（真机的滚动条自己占位）：限高列表里的行多留一点右边距，行尾的模型标签不被它压住。
    '.dsc-scroll>.dsc-item{padding-right:18px}',
  ].join('');
  document.head.appendChild(style);
  window.__shot = {
    theme(name) { document.body.toggleAttribute('data-ds-dark-theme', name === 'dark'); },
    hide(selector, hidden) { document.querySelectorAll(selector).forEach((el) => { el.style.visibility = hidden ? 'hidden' : ''; }); },
    // 主角的包围盒：各选择器第一处的矩形并集（浮层 portal 到 body，所以要一起量）。
    box(selectors) {
      let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
      for (const selector of selectors) {
        const el = document.querySelector(selector);
        if (!el || !el.getClientRects().length || getComputedStyle(el).visibility === 'hidden') continue;
        const r = el.getBoundingClientRect();
        x0 = Math.min(x0, r.left); y0 = Math.min(y0, r.top); x1 = Math.max(x1, r.right); y1 = Math.max(y1, r.bottom);
      }
      return x0 === Infinity ? null : { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    },
    // 画布：一块圆角底色铺在主角下面（z-index:-1 = 普通流内容之下、透明页面底之上；浮层 z-index 更高，照旧盖在上面）。
    canvas(rect, background) {
      let el = document.getElementById('__shot-canvas');
      if (!el) { el = document.createElement('div'); el.id = '__shot-canvas'; document.body.insertBefore(el, document.body.firstChild); }
      el.style.cssText = 'position:fixed;z-index:-1;box-sizing:border-box;border-radius:${RADIUS}px;background:' + background + ';left:' + rect.x + 'px;top:' + rect.y + 'px;width:' + rect.width + 'px;height:' + rect.height + 'px';
    },
    // 把所有还在跑的 CSS 动画定格到指定毫秒（无限循环的滑杆气泡等）。
    still(ms = 0) { for (const animation of document.getAnimations()) { animation.pause(); animation.currentTime = ms; } },
    // 主角整体放大（主视觉用）：CSS zoom 等比放大，内部比例不变。
    zoom(factor) { document.getElementById('stage').style.zoom = factor; },
  };
})()`;

/** 画布 = 主角包围盒 + 四边 PAD，短的一边居中补白到 5:3；宽度取 5 的倍数，高度正好是宽度的 3/5。 */
function canvasOf(box, minWidth = 0, pad = PAD) {
  const needW = Math.max(box.width + pad * 2, minWidth);
  const needH = Math.max(box.height + pad * 2, (needW * 3) / 5);
  const width = Math.ceil((needH * RATIO) / 5) * 5;
  const height = (width * 3) / 5;
  return { x: Math.round(box.x + box.width / 2 - width / 2), y: Math.round(box.y + box.height / 2 - height / 2), width, height };
}

const report = [];
const only = process.argv.slice(2);
const wanted = (name) => only.length === 0 || only.some((part) => name.includes(part));

/** 截一张：before（出图前的最后一步）→ 定格 → 量主角 → 铺画布 → 只截画布那块（位图 SCALE 倍）→ 写进 assets/。
 *  pad：画布内边距（主角被 zoom 放大时按同一倍率放大，留白和文字的比例才与其他图一致）。 */
async function shoot(page, name, selectors, theme, { minWidth = 0, pad = PAD, still = 0, before } = {}) {
  if (before) await before(page);
  await page.evaluate(`window.__shot.still(${still})`);
  const box = await page.evaluate(`window.__shot.box(${q(selectors)})`);
  if (!box) throw new Error(name + ': subject not found (' + selectors.join(', ') + ')');
  // 示例文字被省略号截掉算出图事故（改短文案），不许带着半行字发出去。
  const clipped = await page.evaluate(`(() => {
    const out = [];
    for (const selector of ${q(selectors)}) {
      const root = document.querySelector(selector);
      if (!root) continue;
      for (const el of root.querySelectorAll('*')) {
        if (el.tagName === 'INPUT' && el.type === 'file') continue;
        if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).textOverflow === 'ellipsis') out.push(el.className + ': ' + el.textContent);
      }
    }
    return out;
  })()`);
  if (clipped.length) throw new Error(name + ': sample text clipped with an ellipsis: ' + clipped.join(' | '));
  const canvas = canvasOf(box, minWidth, pad);
  await page.evaluate(`window.__shot.canvas(${q(canvas)}, ${q(BG[theme])})`);
  const { data } = await page.send('Page.captureScreenshot', { format: 'png', clip: { ...canvas, scale: 1 } });
  // 示意的滚动条只属于刚截的那张，不能留到下一张里。
  await page.evaluate("(() => { const bar = document.getElementById('__h-scrollbar'); if (bar) bar.remove(); })()");
  // Chrome 自己的 PNG 编码器已经够紧（逐行选 filter 再压一遍只能再省几个百分点），直接落盘；超了 LIMIT 在结尾报出来。
  const png = Buffer.from(data, 'base64');
  fs.mkdirSync(ASSETS, { recursive: true });
  fs.writeFileSync(path.join(ASSETS, name + '.png'), png);
  const px = png.readUInt32BE(16) + '×' + png.readUInt32BE(20);
  report.push({ name, css: canvas.width + '×' + canvas.height, px, bytes: png.length });
  console.log('assets/' + name + '.png  ' + canvas.width + '×' + canvas.height + ' css → ' + px + ' px  ' + Math.round(png.length / 1024) + ' KB');
}

async function withPage(run) {
  const page = await open('shots', { scale: SCALE });
  try {
    // 视口放大到足够放下最大的画布和浮层；页面底色透明（圆角外才是透明的）；时区、语言、动效偏好都钉住，换机器出图也一样。
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1100, deviceScaleFactor: SCALE, mobile: false });
    await page.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
    await page.send('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Shanghai' });
    await page.send('Emulation.setLocaleOverride', { locale: 'zh-CN' });
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await page.evaluate(STAGE);
    await page.evaluate("window.__h.lang = 'zh'");
    // 共享 fixture（__fx.agents / __scenario），但不让它替我们挂场景。
    await page.evaluate(require('./fixtures.cjs').replace("window.__h.mount('dock');", ''));
    return await run(page);
  } finally {
    await page.close();
  }
}

// 示例模型目录照真机搭（用 UIA 读过真实面板）：provider 依次是 DeepSeek 账号 / DeepSeek / zai-coding-cn，
// 当前 provider 下列 GLM-5.3、GLM-5.3-Flash、GLM-5.3-FlashX、GLM-5.4，模型名后面没有徽标。
// GLM 型号只出现在 zai-coding-cn 下；DeepSeek 的两个 provider 下是 DeepSeek-V4-Pro / DeepSeek-V4.1-Flash（宿主内置目录里的两个官方型号）。
const DEEPSEEK_MODELS = ['DeepSeek-V4-Pro', 'DeepSeek-V4.1-Flash'].map((name, index) => ({ id: index === 0 ? 'deepseek-v4-pro' : 'deepseek-flash', name, reasoning: { efforts: LEVELS, defaultEffort: 'medium' } }));
const GLM_MODELS = [['glm-5.3', 'GLM-5.3'], ['glm-5.3-flash', 'GLM-5.3-Flash'], ['glm-5.3-flashx', 'GLM-5.3-FlashX'], ['glm-4.6', 'GLM-5.4']].map(([id, name]) => ({ id, name, reasoning: { efforts: LEVELS, defaultEffort: 'medium' } }));

/** 整份换成上面的示例目录。 */
async function directory(page) {
  await page.evaluate(`window.__h.setGroups(${q([
    { id: 'deepseek-account', name: 'deepseek-account', models: DEEPSEEK_MODELS },
    { id: 'deepseek-official', name: 'DeepSeek', models: DEEPSEEK_MODELS },
    { id: 'zai-coding-cn', name: 'zai-coding-cn', models: GLM_MODELS },
    { id: 'local-ollama', name: 'Ollama', models: [{ id: 'qwen3:8b', name: 'Qwen3 8B' }] },
  ])})`);
}

// ---- 插件市场展示图（docs/preview.svg、docs/preview.zh.svg）----
// 市场详情页只收一张自包含的 SVG（640×300），里面就一张 2 倍位图。拼三块，全是测试台里的真界面：
// 底部输入区全貌（上方状态胶囊 + 中间权限档位 / 额度双环 / 模型触发器 + 下方极光 TPS / 花费 / 缓存命中状态条），
// 右上双栏模型选择面板（右缘贴着模型触发器，带思考强度滑杆），
// 左上 ZCode 风格工作流运行卡（3 阶段横向轨道 + 并行弧线 + 子智能体状态脸 + 结算指标与一键保存）。
// 浅色主题、圆角外透明，明暗页面都能看。
const DOCS = path.join(__dirname, '..', 'docs');
const SHOWCASE = { width: 640, height: 300, top: 14, bottom: 14, gap: 10, stripZoom: 0.76, cardWidth: 590, cardGap: 18 };
const SHOWCASE_LINES_ZH = ['把发布前检查存成工作流，同时盯住实时 TPS、花费和子智能体进度。'];
const SHOWCASE_LINES_EN = ['Save the release checklist as a workflow and track live TPS, cost, and subagents.'];
// 保留常量供其他工具函数使用。
const CALL_TITLE_EN = 'Check the model panel';
const DIRECTORY = [
  { id: 'a1', label: 'reviewer', done: true, mode: 'one-shot' },
  { id: 'b1', label: 'implementer', done: true },
  { id: 'a2', label: 'tester', done: true },
  { id: 'a3', label: 'porter', done: false },
  { id: 'b2', label: 'scout', done: true },
  { id: 'b3', label: 'writer', done: true },
  { id: 'b4', label: 'auditor', done: true, mode: 'one-shot' },
  { id: 'b5', label: 'debugger', running: true },
  { id: 'b6', label: 'optimizer', done: true },
];

/** 只截主角、不铺画布：连 margin 以内的投影一起截（位图 SCALE 倍）。返回 data URL 和 CSS 像素的尺寸；
 *  snap 是主角左上角离整数像素的残差（截图按整数像素取，主角本身可以落在小数位置上），组版时用它把主角摆正。 */
async function grab(page, selectors, margin) {
  const box = await page.evaluate(`window.__shot.box(${q(selectors)})`);
  if (!box) throw new Error('showcase: subject not found (' + selectors.join(', ') + ')');
  const snap = { x: box.x - Math.round(box.x), y: box.y - Math.round(box.y) };
  const rect = { x: Math.round(box.x) - margin, y: Math.round(box.y) - margin, width: Math.round(box.width) + margin * 2, height: Math.round(box.height) + margin * 2 };
  const { data } = await page.send('Page.captureScreenshot', { format: 'png', clip: { ...rect, scale: 1 } });
  return { url: 'data:image/png;base64,' + data, width: rect.width, height: rect.height, margin, snap };
}

// 组版在页面里用 canvas 做：各块按 CSS 像素摆到 640×300 的画布上，位图 SCALE 倍。每块画到画布的 (x, y, width, height)，
// 截图的原始尺寸不必等于它（左列两块是缩小了画的）。
//   crop = { sx, sy, sw, sh }   只取截图里这块 CSS 像素矩形（位图乘倍率）；不给就是整张。
//   round = { x, y, width, height, radius }   有裁口的块（浮层只取了顶部）：块的本体是画布上的 (x, y, width, height)，
//                               底边两个角抹成 radius 的圆角；四周投影留的边照留，但在底部最后一段渐隐——
//                               浮层自己的投影在裁口以下还有，硬切会留一道边。
const COMPOSE = `(async (spec) => {
  const images = await Promise.all(spec.parts.map((part) => new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('showcase: a capture failed to decode'));
    img.src = part.url;
  })));
  const canvas = document.createElement('canvas');
  canvas.width = spec.width * spec.scale;
  canvas.height = spec.height * spec.scale;
  const context = canvas.getContext('2d');
  context.scale(spec.scale, spec.scale);
  // 上方两角直、底下两角抹圆的路径。
  const bottomRounded = (c, x, y, width, height, radius) => {
    c.beginPath();
    c.moveTo(x, y);
    c.lineTo(x + width, y);
    c.lineTo(x + width, y + height - radius);
    c.arcTo(x + width, y + height, x + width - radius, y + height, radius);
    c.lineTo(x + radius, y + height);
    c.arcTo(x, y + height, x, y + height - radius, radius);
    c.closePath();
  };
  spec.parts.forEach((part, index) => {
    const image = images[index];
    const source = part.crop ? [part.crop.sx * spec.scale, part.crop.sy * spec.scale, part.crop.sw * spec.scale, part.crop.sh * spec.scale] : [0, 0, image.width, image.height];
    // 缩小了画的块（目标宽 ≠ 截出来的宽）用高质量重采样；原尺寸的块保持缺省（双线性在硬边旁边不振铃）。
    context.imageSmoothingQuality = Math.abs(part.width * spec.scale - source[2]) > 0.5 ? 'high' : 'low';
    if (!part.round) { context.drawImage(image, ...source, part.x, part.y, part.width, part.height); return; }
    // 有裁口的块先在一张临时画布上裁好：整块铺一层「到底部渐隐」的蒙版（四边的投影跟着渐隐），
    // 本体的矩形从蒙版里清掉再填回不透明的圆角本体——抹掉的那两个角必须全透明，本体里的内容不受渐隐影响。
    const { x, y, width, height, radius } = part.round;
    const temp = document.createElement('canvas');
    temp.width = Math.round(part.width * spec.scale);
    temp.height = Math.round(part.height * spec.scale);
    const tc = temp.getContext('2d');
    tc.imageSmoothingQuality = 'high';
    tc.drawImage(image, ...source, 0, 0, temp.width, temp.height);
    const kx = temp.width / part.width; // 临时画布上每个画布像素对应的设备像素数（≈ 位图倍率）
    const ky = temp.height / part.height;
    // 本体在临时画布里的位置对齐到设备像素（左缘、裁口那条底边）：贴回画布后这两条边正好落在设备像素上，是干净的一列 / 一行。
    const bx = Math.round((x - part.x) * kx) / kx;
    const by = Math.round((y - part.y + height) * ky) / ky - height;
    const mask = document.createElement('canvas');
    mask.width = temp.width;
    mask.height = temp.height;
    const mc = mask.getContext('2d');
    mc.scale(kx, ky);
    const edge = mc.createLinearGradient(0, by + height - radius * 2, 0, by + height);
    edge.addColorStop(0, '#000');
    edge.addColorStop(1, 'rgba(0,0,0,0)');
    mc.fillStyle = edge;
    mc.fillRect(0, 0, part.width, by + height);
    mc.globalCompositeOperation = 'destination-out';
    mc.fillRect(bx, by, width, height);
    mc.globalCompositeOperation = 'source-over';
    mc.fillStyle = '#000';
    bottomRounded(mc, bx, by, width, height, radius);
    mc.fill();
    tc.globalCompositeOperation = 'destination-in';
    tc.drawImage(mask, 0, 0);
    // 再按设备像素 1:1 贴回画布，位置取整到设备像素、本体的左缘 / 底边对到画布上最近的设备像素：裁口是一条硬边，
    // 再采样一次会在旁边振铃（深色底上就是一道浅线），落在半个像素上则会带一条抗锯齿的灰边。
    context.save();
    context.imageSmoothingEnabled = false;
    context.drawImage(temp, (Math.round(x * spec.scale) - Math.round(bx * kx)) / spec.scale, (Math.round((y + height) * spec.scale) - Math.round((by + height) * ky)) / spec.scale, temp.width / spec.scale, temp.height / spec.scale);
    context.restore();
  });
  return canvas.toDataURL('image/png');
})`;

function writePreview(name, url) {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="300" viewBox="0 0 640 300"><image width="640" height="300" href="' + url + '"/></svg>\n';
  fs.mkdirSync(DOCS, { recursive: true });
  fs.writeFileSync(path.join(DOCS, name), svg);
  console.log('docs/' + name + '  ' + Math.round(svg.length / 1024) + ' KB');
}

async function showcase(page, lang) {
  await page.evaluate(`window.__h.lang = ${q(lang)}; window.__shot.theme('light')`);
  await directory(page);

  // 1) 输入区全貌：上方状态胶囊 + 中间权限/额度双环/模型触发器 + 下方极光 TPS / 花费 / 缓存 / 上下文状态条，水平居中摆在底边。
  await page.evaluate(`(() => {
    window.localStorage.clear();
    window.__h.setPerformanceUsage('detailed');
    const base = window.__fx.agents([Object.assign({}, ${q(REVIEWER)}, { running: true }), Object.assign({}, ${q(TESTER)}, { running: true })]);
    window.__h.reset({
      sessions: base.sessions,
      statuses: new Map([['s1', { running: true }]].concat(base.pairs)),
      todos: ${q(TODOS)},
      permissions: { currentValue: 'danger-full-access' },
      sessionStats: { turns: 4, steps: 326, decodeTokens: 33400, decodeMs: 100000 },
      tokenUsage: { uncachedInputTokens: 500_000, cacheReadTokens: 125_000_000, cacheWriteTokens: 0, outputTokens: 267_500 },
      modelSelection: { lastUsed: { provider: 'deepseek', model: 'DeepSeek-V4.1-Flash' }, next: null },
      contextPressure: { projectedTokens: 680, contextWindow: 1000 },
    });
    window.__h.fetch.set('/api/dsh-visor/quota', { json: ${q(QUOTA)} });
  })()`);
  await page.evaluate(`window.__h.lang = ${q(lang)}; window.__h.model({ provider: 'zai-coding-cn', model: 'glm-4.6', reasoningEffort: 'max' }); window.__h.composerSpec = { width: 780, hud: true, lines: ${q(lang === 'en' ? SHOWCASE_LINES_EN : SHOWCASE_LINES_ZH)} }; window.__h.mount('composer')`);
  await page.waitFor("Boolean(document.querySelector('.dsc-quota .dsc-quota-arc')) && Boolean(document.querySelector('.dsc-tps-speed[data-tier=\"ultra\"]'))");
  await page.evaluate(`window.__shot.zoom(${SHOWCASE.stripZoom})`);
  await sleep(250);
  await page.evaluate('window.__shot.still(1800)');
  const STRIP = 28;
  const strip = await grab(page, ['#composer'], STRIP);
  const stripW = strip.width - STRIP * 2;
  const stripH = strip.height - STRIP * 2;
  const side = Math.round((SHOWCASE.width - stripW) / 2);
  const stripTop = SHOWCASE.height - SHOWCASE.bottom - stripH;
  const parts = [{ ...strip, x: side - STRIP, y: stripTop - STRIP }];
  await page.evaluate('window.__shot.zoom(1)');

  // 2) 右上：双栏模型选择面板 + 思考强度滑杆（右缘与输入区右缘齐平，底边离输入区 gap）。
  await mountComposer(page, { width: 780, dock: false }, { permissions: { currentValue: 'workspace-write' } }, { provider: 'zai-coding-cn', model: 'glm-4.6', reasoningEffort: 'max' });
  await page.evaluate("(() => { const trigger = document.querySelector('#standard .dsc-modeltrigger'); trigger.focus(); trigger.click(); })()");
  await sleep(600);
  await page.evaluate("window.__shot.hide('#composer', true); document.querySelector('.dsc-teamrow').style.display = 'none'; window.__shot.still(1800)");
  const band = stripTop - SHOWCASE.gap - SHOWCASE.top;
  const natural = await page.evaluate("document.querySelector('.dsc-popover').getBoundingClientRect().height");
  await page.evaluate(`document.querySelector('.dsc-popover').style.zoom = ${Math.min(1, band / natural)}`);
  await sleep(150);
  const PANEL = 36;
  const picker = await grab(page, ['.dsc-popover'], PANEL);
  const pickerW = picker.width - PANEL * 2;
  const pickerH = picker.height - PANEL * 2;
  const pickerRight = side + stripW;
  const pickerLeft = pickerRight - pickerW;
  const pickerTop = stripTop - SHOWCASE.gap - pickerH;
  parts.push({ ...picker, x: pickerLeft - PANEL, y: pickerTop - PANEL });

  // 3) 左上：ZCode 风格工作流运行卡（横向 3 阶段 + 并行弧线 + 一键保存，填满左侧水平带、底边与模型面板齐平）。
  await mountShowcaseWorkflowCard(page, lang, SHOWCASE.cardWidth);
  await page.evaluate('window.__shot.still(1800)');
  const wfCard = await grab(page, ['#wf-card'], PANEL);
  await setWorkflowShotStyle(page, '');

  const wfW = wfCard.width - PANEL * 2;
  const wfH = wfCard.height - PANEL * 2;
  const maxWfW = pickerLeft - side - SHOWCASE.cardGap;
  const scale = Math.min(band / wfH, maxWfW / wfW);
  const margin = PANEL * scale;
  const wfScaledW = wfW * scale;
  const wfScaledH = wfH * scale;
  const wfTop = stripTop - SHOWCASE.gap - wfScaledH;
  parts.push({
    ...wfCard,
    margin,
    x: side - margin - wfCard.snap.x * scale,
    y: wfTop - (PANEL + wfCard.snap.y) * scale,
    width: wfCard.width * scale,
    height: wfCard.height * scale,
  });

  const [stripPart, pickerPart, wfPart] = parts;
  if (wfPart.x + wfPart.width - wfPart.margin > pickerPart.x + pickerPart.margin) throw new Error('showcase: the workflow card overlaps the model picker');
  if (parts.some((part) => part.x + part.margin < 0 || part.y + part.margin < 0 || part.x + part.width - part.margin > SHOWCASE.width || part.y + part.height - part.margin > SHOWCASE.height)) throw new Error('showcase: a part falls off the canvas: ' + JSON.stringify(parts.map(({ url, ...rest }) => rest)));
  const url = await page.evaluate(COMPOSE + '(' + q({ width: SHOWCASE.width, height: SHOWCASE.height, scale: SCALE, parts }) + ')');
  const r1 = (n) => Math.round(n * 10) / 10;
  const boxes = [
    ['strip', side, stripTop, stripW, stripH],
    ['picker', pickerLeft, pickerTop, pickerW, pickerH],
    ['wf card', side, wfTop, wfScaledW, wfScaledH],
  ];
  console.log('showcase ' + lang + '  wf scale ' + r1(scale * 1000) / 1000 + '  ' + boxes.map(([name, ...box]) => name + ' ' + box.map(r1).join('×')).join('  '));
  return writePreview(lang === 'en' ? 'preview.svg' : 'preview.zh.svg', url);
}

/** 清状态、切模型、挂 composer 场景（见 harness.js 的 Composer）。 */
async function mountComposer(page, spec, state, model) {
  await page.evaluate(`(() => { window.__h.reset(${q(state)}); window.__h.model(${q(model)}); window.__h.composerSpec = ${q(spec)}; window.__h.mount('composer'); })()`);
  await sleep(250);
}

/** 市场展示图用：把子智能体目录点开（与 directoryShot() 同一场景、同一份名册），浮层停在目录视图上。 */
async function openDirectory(page, lang) {
  await page.evaluate(`window.__h.lang = ${q(lang)}; window.__scenario(${q({ running: true, agents: DIRECTORY })})`);
  // 与 directoryShot() 一样把 debugger 的耗时改写成 96 秒：那一行最宽，浮层的宽度是它定的。
  await page.evaluate(`(() => {
    const sessions = window.__fx.agents(${q(DIRECTORY)}).sessions;
    const timing = sessions.byId.b5.projectionValues.subagentTiming;
    timing.active.since = Date.now() - 96000;
    timing.active.through = timing.active.since;
    window.__h.set({ sessions });
  })()`);
  await page.evaluate("window.__h.composerSpec = { dock: true, card: false }; window.__h.mount('composer')");
  await sleep(300);
  await page.evaluate("window.__h.click('#dock .dsc-capsule')");
  await sleep(350);
  // 与 directoryShot() 一样：只有 scout 底下还有一层（收着），其余标成叶子，行首不出展开箭头。
  await page.evaluate(`(() => {
    const direct = window.__fx.agents(${q(DIRECTORY)}).sessions;
    const projections = { s1: direct.projectionsBySession.s1 };
    for (const agent of ${q(DIRECTORY)}) projections[agent.id] = { values: { subagentCatalog: agent.id === 'b2' ? [{ id: 'n1', label: 'linker', mode: 'continuable' }, { id: 'n2', label: 'reader', mode: 'one-shot' }] : [] } };
    window.__h.set({ sessions: { projectionsBySession: projections, byId: direct.byId } });
  })()`);
  await sleep(200);
  await page.evaluate("document.querySelector('.dsc-popover [data-dsc-directory=subagents]').click()");
  await sleep(350);
}

/** 市场展示图用：tools 场景只挂一张运行中的调用卡（与 toolCards() 同一套数据），外面那块时间线面板底的宽度改成 width。 */
async function mountCallCard(page, lang, width) {
  const card = { id: REVIEWER.id, name: REVIEWER.label, title: lang === 'en' ? CALL_TITLE_EN : REVIEWER.title, state: 'running', seconds: 48 };
  await page.evaluate(`window.__h.lang = ${q(lang)}; (() => {
    const card = ${q(card)};
    const catalog = [{ id: card.id, label: card.name, mode: 'continuable', name: card.name, createdAt: ${FIXED} - 60000 }];
    const byId = { [card.id]: { running: true, title: card.title, projectionValues: { subagentTiming: { settledMs: 0, active: { since: ${FIXED} - card.seconds * 1000, through: ${FIXED} - card.seconds * 1000 }, lastTurnCompleted: undefined } } } };
    window.__h.reset({ sessions: { projectionsBySession: { s1: { values: { subagentCatalog: catalog } } }, byId }, statuses: new Map([['s1', { running: true }], [card.id, { running: true }]]) });
    window.__h.cards = [{ phase: 'result', block: { args: { text: (key) => ({ name: card.name, description: card.title, prompt: '按清单逐项过一遍，把问题列成表。' })[key] }, meta: { kind: 'activation', name: card.name } } }];
    // 面板底的宽度走样式表：mount 之后 React 要到下一拍才画出 #toolstack，同一步里改元素改不到。
    let style = document.getElementById('__shot-toolwidth');
    if (!style) { style = document.createElement('style'); style.id = '__shot-toolwidth'; document.head.appendChild(style); }
    style.textContent = '#toolstack{width:${width}px}';
    window.__h.mount('tools');
  })()`);
  await sleep(400);
}

/** 市场展示图用：挂一张精简 3 阶段（1 串行 + 2 并行）的 ZCode 风格工作流运行卡，带并行弧线、子智能体状态脸与一键保存按钮。 */
async function mountShowcaseWorkflowCard(page, lang, width) {
  const iso = (ms) => new Date(ms).toISOString();
  const isEn = lang === 'en';
  const tl = {
    runId: 'run-showcase-wf',
    name: 'release-audit',
    status: 'completed',
    startedAt: iso(FIXED - 78_000),
    endedAt: iso(FIXED),
    phases: [
      {
        key: 'phase-1',
        title: isEn ? 'Lint Gate' : '静态门禁',
        titleOrdinal: 1,
        startedAt: iso(FIXED - 78_000),
        endedAt: iso(FIXED - 52_000),
        agents: [
          { seq: 1, label: 'lint-gate', childId: 'sc-1', status: 'completed', startedAt: iso(FIXED - 76_000), endedAt: iso(FIXED - 54_000) },
        ],
      },
      {
        key: 'phase-2',
        title: isEn ? 'Security' : '安全审查',
        titleOrdinal: 1,
        parallelWith: ['phase-3'],
        startedAt: iso(FIXED - 52_000),
        endedAt: iso(FIXED - 6_000),
        agents: [
          { seq: 2, label: 'sec-audit', childId: 'sc-2', status: 'completed', startedAt: iso(FIXED - 50_000), endedAt: iso(FIXED - 10_000) },
        ],
      },
      {
        key: 'phase-3',
        title: isEn ? 'Perf Check' : '性能检查',
        titleOrdinal: 1,
        parallelWith: ['phase-2'],
        startedAt: iso(FIXED - 50_000),
        endedAt: iso(FIXED),
        agents: [
          { seq: 3, label: 'perf-bench', childId: 'sc-3', status: 'completed', startedAt: iso(FIXED - 48_000), endedAt: iso(FIXED - 2_000) },
        ],
      },
    ],
    agents: [],
    log: [{ t: iso(FIXED - 78_000), message: 'release-audit started' }],
  };
  await setWorkflowShotStyle(page, [
    '#workflows-stage{position:fixed;inset:0;display:flex;align-items:center;justify-content:center}',
    `#wf-card{width:${width}px}`,
    '#workflows-stage .dwf-rc{margin:0;box-shadow:0 1px 2px rgba(13,13,13,.04),0 10px 28px rgba(13,13,13,.08)}',
  ].join(''));
  await page.evaluate(`window.__h.lang = ${q(lang)}; (() => {
    window.__h.fetch.clear();
    window.__h.fetch.set('/api/dsh-workflows/timeline', { json: ${q(tl)} });
    window.__h.fetch.set('/api/dsh-workflows/get', { status: 404, json: { error: { code: 'not_found', message: 'not found' } } });
    window.__h.fetch.set('/api/dsh-workflows/runs', { json: { items: [] } });
    window.__h.reset({
      sessions: {
        projectionsBySession: {
          'sc-1': { values: { tokenUsage: { totalTokens: 2800 } } },
          'sc-2': { values: { tokenUsage: { totalTokens: 4200 } } },
          'sc-3': { values: { tokenUsage: { totalTokens: 3100 } } },
          'sc-4': { values: { tokenUsage: { totalTokens: 3900 } } },
        },
        byId: { s1: { cwd: '/workspace/aurora-app' } },
      },
    });
    window.__h.wfSpec = {
      cwd: '/workspace/aurora-app',
      runNode: {
        id: 'run-showcase-wf',
        key: 'run-showcase-wf',
        kind: 'workflow-run',
        data: {
          name: 'release-audit',
          status: 'completed',
          startedAt: ${q(iso(FIXED - 78_000))},
          endedAt: ${q(iso(FIXED))},
          phases: [],
          script: "phase('lint');\\nreturn { ok: true };",
        },
      },
    };
    window.__h.mount('workflows');
  })()`);
  await page.waitFor("document.querySelectorAll('#wf-card .dwf-rc-col').length === 3");
  await page.evaluate("if (!document.querySelector('#wf-card .dwf-rc[data-open]')) document.querySelector('#wf-card .dwf-rc-toggle').click()");
  await sleep(350);
}

// ---- 各张图 ----

/** 主视觉：完整的输入区——上方 [处理中 2/5][活跃中 2]，卡片里两行示例文字，底行左 [＋][完全权限]，右 [34%][GLM-5.4 Max ⌄][↑]，下方 Aurora TPS HUD。 */
async function hero(page, theme) {
  await page.evaluate(`window.__shot.theme(${q(theme)})`);
  await page.evaluate(`(() => {
    window.localStorage.clear();
    window.__h.setPerformanceUsage('detailed');
    const base = window.__fx.agents([Object.assign({}, ${q(REVIEWER)}, { running: true }), Object.assign({}, ${q(TESTER)}, { running: true })]);
    window.__h.reset({
      sessions: base.sessions,
      statuses: new Map([['s1', { running: true }]].concat(base.pairs)),
      todos: ${q(TODOS)},
      permissions: { currentValue: 'danger-full-access' },
      sessionStats: { turns: 4, steps: 326, decodeTokens: 33400, decodeMs: 100000 },
      tokenUsage: { uncachedInputTokens: 500_000, cacheReadTokens: 125_000_000, cacheWriteTokens: 0, outputTokens: 267_500 },
      modelSelection: { lastUsed: { provider: 'deepseek', model: 'DeepSeek-V4.1-Flash' }, next: null },
      contextPressure: { projectedTokens: 680, contextWindow: 1000 },
    });
    window.__h.fetch.set('/api/dsh-visor/quota', { json: ${q(QUOTA)} });
  })()`);
  await page.evaluate("window.__h.model({ provider: 'zai-coding-cn', model: 'glm-4.6', reasoningEffort: 'max' }); window.__h.composerSpec = { width: 780, hud: true, lines: " + q(LINES) + " }; window.__h.mount('composer')");
  await page.waitFor("Boolean(document.querySelector('.dsc-quota .dsc-quota-arc')) && Boolean(document.querySelector('.dsc-tps-speed[data-tier=\"ultra\"]'))");
  // 主角等比放大 1.15 倍：780 的卡片在 1080 宽的画布里占 83%，2x 位图约 2160px 宽且文件大小稳妥低于 150 KB。
  await page.evaluate('window.__shot.zoom(1.15)');
  await sleep(250);
  await shoot(page, 'hero-' + theme, ['#composer'], theme, { minWidth: 1080, pad: PAD * 1.15, still: 1800 });
  await page.evaluate('window.__shot.zoom(1)');
}

/** TPS HUD 实拍：完整输入卡片（不含上方胶囊）+ 下方 conversation.composer.dock 实时仪表条。 */
async function tpsHud(page, spec) {
  await page.evaluate(`window.__shot.theme(${q(spec.theme)})`);
  await page.evaluate(`(() => {
    window.localStorage.clear();
    window.__h.setPerformanceUsage(${q(spec.perfMode)});
    window.__h.reset({
      todos: [],
      permissions: { currentValue: ${q(spec.permission)} },
      sessionStats: ${q(spec.sessionStats)},
      tokenUsage: ${q(spec.tokenUsage)},
      modelSelection: { lastUsed: { provider: 'deepseek', model: 'DeepSeek-V4.1-Flash' }, next: null },
      contextPressure: ${q(spec.contextPressure)},
    });
    window.__h.fetch.set('/api/dsh-visor/quota', { json: ${q(QUOTA)} });
  })()`);
  await page.evaluate(`window.__h.model(${q(spec.model)}); window.__h.composerSpec = { width: 780, dock: false, hud: true, lines: ${q([spec.line])} }; window.__h.mount('composer')`);
  await page.waitFor("Boolean(document.querySelector('.dsc-quota .dsc-quota-arc')) && Boolean(document.querySelector('[data-dsc-hud=\"activity\"]'))");
  await page.evaluate('window.__shot.zoom(1.28)');
  await sleep(250);
  await shoot(page, spec.name, ['#composer'], spec.theme, { minWidth: 1120, pad: PAD * 1.28, still: spec.still || 0 });
  await page.evaluate('window.__shot.zoom(1)');
}

/** 将根目录 icon.svg 栅格化为 256×256 透明圆角底 PNG（assets/icon-256.png）。 */
async function iconShot() {
  const page = await open('shots', { scale: 2 });
  try {
    await page.send('Emulation.setDeviceMetricsOverride', { width: 128, height: 128, deviceScaleFactor: 2, mobile: false });
    await page.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
    const svg = fs.readFileSync(path.join(__dirname, '..', 'icon.svg'), 'utf8');
    await page.evaluate(`(() => {
      document.head.innerHTML = '';
      document.body.style.cssText = 'margin:0;padding:0;background:transparent;width:128px;height:128px;overflow:hidden';
      document.body.innerHTML = ${q(svg)};
      const el = document.body.querySelector('svg');
      if (el) el.style.display = 'block';
    })()`);
    await sleep(100);
    const { data } = await page.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 128, height: 128, scale: 1 } });
    const png = Buffer.from(data, 'base64');
    fs.mkdirSync(ASSETS, { recursive: true });
    fs.writeFileSync(path.join(ASSETS, 'icon-256.png'), png);
    const px = png.readUInt32BE(16) + '×' + png.readUInt32BE(20);
    report.push({ name: 'icon-256', css: '128×128', px, bytes: png.length });
    console.log('assets/icon-256.png  128×128 css → ' + px + ' px  ' + Math.round(png.length / 1024) + ' KB');
  } finally {
    await page.close();
  }
}

/** 模型选择面板：双栏 provider / 模型、思考强度滑杆在最高档（蓝→绿渐变 + 气泡）、团队协作开关。当前是 zai-coding-cn 下的 GLM-5.4。只截面板本身。 */
async function picker(page, theme) {
  await page.evaluate(`window.__shot.theme(${q(theme)})`);
  await mountComposer(page, { width: 780, dock: false }, { permissions: { currentValue: 'workspace-write' } }, { provider: 'zai-coding-cn', model: 'glm-4.6', reasoningEffort: 'max' });
  await page.evaluate("(() => { const trigger = document.querySelector('#standard .dsc-modeltrigger'); trigger.focus(); trigger.click(); })()");
  await sleep(600);
  await page.evaluate("window.__shot.hide('#composer', true)");
  await shoot(page, 'model-picker-' + theme, ['.dsc-popover'], theme, { still: 1800 });
}

/** 额度面板打开：5 小时 34% / 每周 12% / 工具 3%，下面是输入区底行，露出圆环和模型触发器。 */
async function quota(page, theme) {
  await page.evaluate(`window.__shot.theme(${q(theme)})`);
  await page.evaluate("window.__h.fetch.clear(); window.__h.fetch.set('/api/dsh-visor/quota', { json: " + q(QUOTA) + " })");
  await mountComposer(page, { width: 460, dock: false }, { permissions: { currentValue: 'read-only' } }, { provider: 'zai-coding-cn', model: 'glm-4.6', reasoningEffort: 'max' });
  await page.waitFor("Boolean(document.querySelector('.dsc-quota .dsc-quota-arc'))");
  await sleep(250);
  await page.evaluate("(() => { const ring = document.querySelector('#standard .dsc-quota'); ring.focus(); ring.click(); })()");
  await page.waitFor("document.querySelectorAll('.dsc-popover .dsc-quota-row').length === 3");
  await sleep(500);
  await shoot(page, 'quota-ring-' + theme, ['#composer', '.dsc-popover'], theme);
}

/** 胶囊 + 浮层：只留 dock 行，点开活动胶囊。timing：{ 子智能体 id: 秒 } 改写耗时（fixture 里运行中一律 5 秒、已完成一律 42 秒）。
 *  models：{ 子智能体 id: 路由 } 给子会话补 modelSelection 投影——名册 / 目录行上显示「模型名 · 档位」（见 MODELS）。 */
async function capsule(page, name, spec, options = {}) {
  await page.evaluate("window.__shot.theme('light')");
  await page.evaluate(`window.__scenario(${q(spec)})`);
  if (options.timing || options.models) {
    await page.evaluate(`(() => {
      const sessions = window.__fx.agents(${q(spec.agents)}).sessions;
      for (const [id, seconds] of Object.entries(${q(options.timing || {})})) {
        const timing = sessions.byId[id].projectionValues.subagentTiming;
        if (timing.active) { timing.active.since = Date.now() - seconds * 1000; timing.active.through = timing.active.since; } else timing.settledMs = seconds * 1000;
      }
      for (const [id, route] of Object.entries(${q(options.models || {})})) sessions.projectionsBySession[id] = { values: { modelSelection: { next: route, lastUsed: null } } };
      window.__h.set({ sessions });
    })()`);
  }
  await page.evaluate("window.__h.composerSpec = { dock: true, card: false }; window.__h.mount('composer')");
  await sleep(300);
  await page.evaluate("window.__h.click('#dock .dsc-capsule')");
  await sleep(350);
  if (options.after) await options.after(page);
  await shoot(page, name, ['#dock .dsc-capsule', '.dsc-popover'], 'light', options);
}

/** 子智能体目录：9 个示例智能体，列表限高 7 行、在列表内滚动（滑块是示意，见 harness.js 的 scrollbar）。
 *  reviewer / tester / porter 与其他图是同一批示例智能体（同 id → 同一种头像颜色）。 */
async function directoryShot(page) {
  const list = [
    { id: 'a1', label: 'reviewer', done: true, mode: 'one-shot' },
    { id: 'b1', label: 'implementer', done: true },
    { id: 'a2', label: 'tester', done: true },
    { id: 'a3', label: 'porter', done: false },
    { id: 'b2', label: 'scout', done: true },
    { id: 'b3', label: 'writer', done: true },
    { id: 'b4', label: 'auditor', done: true, mode: 'one-shot' },
    { id: 'b5', label: 'debugger', running: true },
    { id: 'b6', label: 'optimizer', done: true },
  ];
  await capsule(
    page,
    'capsule-directory',
    { running: true, agents: list },
    {
      timing: { b5: 96 },
      async after(page) {
        // 只有 scout 底下还有一层（收着）：其余标成叶子，行首不出展开箭头。
        await page.evaluate(`(() => {
          const direct = window.__fx.agents(${q(list)}).sessions;
          const projections = { s1: direct.projectionsBySession.s1 };
          const models = ${q(MODELS)};
          for (const agent of ${q(list)}) projections[agent.id] = { values: Object.assign({ subagentCatalog: agent.id === 'b2' ? [{ id: 'n1', label: 'linker', mode: 'continuable' }, { id: 'n2', label: 'reader', mode: 'one-shot' }] : [] }, models[agent.id] ? { modelSelection: { next: models[agent.id], lastUsed: null } } : {}) };
          window.__h.set({ sessions: { projectionsBySession: projections, byId: direct.byId } });
        })()`);
        await sleep(200);
        await page.evaluate("document.querySelector('.dsc-popover [data-dsc-directory=subagents]').click()");
        await sleep(350);
      },
      async before(page) {
        const thumb = await page.evaluate(`window.__h.scrollbar('.dsc-popover ul.dsc-scroll', ${q(THUMB)})`);
        if (!thumb) throw new Error('capsule-directory: the directory list does not overflow');
      },
    },
  );
}

/** 对话流里三张子智能体卡片竖排：运行中 / 已完成 / 异常结束。 */
async function toolCards(page) {
  const cards = [
    { id: REVIEWER.id, name: REVIEWER.label, title: REVIEWER.title, state: 'running', seconds: 48 },
    { id: TESTER.id, name: TESTER.label, title: TESTER.title, state: 'done', seconds: 63 },
    { id: 'a3', name: 'porter', title: '移植额度圆环', state: 'ended', seconds: 8 },
  ];
  await page.evaluate("window.__shot.theme('light')");
  await page.evaluate(`(() => {
    const cards = ${q(cards)};
    const catalog = cards.map((card, index) => ({ id: card.id, label: card.name, mode: 'continuable', name: card.name, createdAt: ${FIXED} - 60000 + index }));
    const byId = {};
    const statuses = [['s1', { running: true }]];
    cards.forEach((card) => {
      byId[card.id] = { running: card.state === 'running', title: card.title, projectionValues: { subagentTiming: card.state === 'running'
        ? { settledMs: 0, active: { since: ${FIXED} - card.seconds * 1000, through: ${FIXED} - card.seconds * 1000 }, lastTurnCompleted: undefined }
        : { settledMs: card.seconds * 1000, active: null, lastTurnCompleted: card.state === 'done' } } };
      if (card.state === 'running') statuses.push([card.id, { running: true }]);
    });
    window.__h.reset({ sessions: { projectionsBySession: { s1: { values: { subagentCatalog: catalog } } }, byId }, statuses: new Map(statuses) });
    window.__h.cards = cards.map((card) => ({ phase: 'result', block: { args: { text: (key) => ({ name: card.name, description: card.title, prompt: '按清单逐项过一遍，把问题列成表。' })[key] }, meta: { kind: 'activation', name: card.name } } }));
    window.__h.mount('tools');
  })()`);
  await sleep(400);
  await shoot(page, 'tool-cards', ['#toolstack'], 'light');
}

/** 四个档位的权限触发器排成两行两列：完全权限橙 / 工作区内修改蓝 / 仅可查看绿 / 自动审查紫。主角小，放大 1.5 倍出图。 */
async function permModes(page, theme) {
  await page.evaluate(`window.__shot.theme(${q(theme)})`);
  await page.evaluate("window.__h.reset(); window.__h.mount('permgrid')");
  await page.evaluate('window.__shot.zoom(1.5)');
  await sleep(300);
  await shoot(page, 'permission-modes-' + theme, ['#permgrid'], theme, { pad: PAD * 1.5 });
  await page.evaluate('window.__shot.zoom(1)');
}

async function setWorkflowShotStyle(page, css) {
  await page.evaluate(`(() => {
    let el = document.getElementById('__wf-shot-style');
    if (!el) { el = document.createElement('style'); el.id = '__wf-shot-style'; document.head.appendChild(el); }
    el.textContent = ${q(css)};
  })()`);
}

function workflowHubSample() {
  const iso = (ms) => new Date(ms).toISOString();
  return {
    listPayload: {
      projectRoot: '/workspace/aurora-app',
      globalRoot: '~/.dsh/workflows',
      items: [
        {
          name: 'release-check',
          scope: 'global',
          description: '发布前自动体检：校验版本号与全量测试，生成清单。',
          whenToUse: '准备发版或打 tag 前执行',
          args: { branch: { type: 'string', default: 'main' }, tag: { type: 'string' } },
          valid: true,
          updatedAt: iso(FIXED - 3600_000),
          path: '~/.dsh/workflows/release-check.dwf.js',
        },
        {
          name: 'deps-audit',
          scope: 'global',
          description: '依赖许可与安全审计：排查许可证与高危漏洞。',
          whenToUse: '新增或升级依赖后',
          args: {},
          valid: true,
          updatedAt: iso(FIXED - 86400_000),
          path: '~/.dsh/workflows/deps-audit.dwf.js',
        },
        {
          name: 'code-review-flow',
          scope: 'project',
          description: '多代理并发审查：检查安全边界、性能与测试覆盖。',
          whenToUse: '提交 PR 或合并主干前',
          args: { target: { type: 'string' }, focus: { type: 'string' }, strict: { type: 'boolean' }, base: { type: 'string' } },
          valid: true,
          updatedAt: iso(FIXED - 1800_000),
          path: '/workspace/aurora-app/.dsh/workflows/code-review-flow.dwf.js',
        },
        {
          name: 'doc-pipeline',
          scope: 'project',
          description: '文档成稿与校验：同步双语 README 并核对链接。',
          whenToUse: '版本功能定稿后更新文档',
          args: { locale: { type: 'string', default: 'zh-CN' }, checkLinks: { type: 'boolean', default: true } },
          valid: true,
          updatedAt: iso(FIXED - 7200_000),
          path: '/workspace/aurora-app/.dsh/workflows/doc-pipeline.dwf.js',
        },
      ],
    },
    runsPayload: {
      items: [
        {
          id: 'hub-run-1',
          runId: 'hub-run-1',
          name: 'release-check',
          status: 'completed',
          source: 'hub',
          workflowScope: 'global',
          sessionId: 's1',
          cwd: '/workspace/aurora-app',
          args: { branch: 'main' },
          startedAt: iso(FIXED - 13 * 60_000),
          endedAt: iso(FIXED - 12 * 60_000),
        },
        {
          id: 'hub-run-2',
          runId: 'hub-run-2',
          name: 'code-review-flow',
          status: 'running',
          source: 'chat',
          workflowScope: 'project',
          sessionId: 's1',
          cwd: '/workspace/aurora-app',
          args: { target: 'src/auth', focus: 'security' },
          startedAt: iso(FIXED - 18_000),
        },
        {
          id: 'hub-run-3',
          runId: 'hub-run-3',
          name: 'doc-pipeline',
          status: 'completed',
          source: 'command',
          workflowScope: 'project',
          sessionId: 's1',
          cwd: '/workspace/aurora-app',
          args: { locale: 'zh-CN' },
          startedAt: iso(FIXED - 2 * 3600_000 - 90_000),
          endedAt: iso(FIXED - 2 * 3600_000),
        },
      ],
    },
  };
}

/** 工作流中心：置顶「全局工作流」+「项目工作流（当前）」双栏卡片网格。 */
async function workflowHub(page, theme) {
  const { listPayload, runsPayload } = workflowHubSample();
  await page.evaluate(`window.__shot.theme(${q(theme)})`);
  await setWorkflowShotStyle(page, [
    '#workflows-stage{position:fixed;inset:0;display:flex;align-items:center;justify-content:center}',
    '#wf-hub{width:840px;height:auto!important;border-radius:16px;overflow:hidden;box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l2),0 1px 2px rgba(13,13,13,.04),0 10px 26px rgba(13,13,13,.07)}',
    'body[data-ds-dark-theme] #wf-hub{box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l3)}',
    '#wf-hub .dwf-page{height:auto}',
    '#wf-hub .dwf-scroll{overflow:visible}',
    '#wf-hub .dwf-content{max-width:none;padding:0 28px 20px}',
    '#wf-hub .dwf-heading{padding-top:16px;margin-bottom:12px}',
    '#wf-hub .dwf-toolbar{margin-bottom:10px}',
    '#wf-hub .dwf-search{margin-bottom:12px}',
    '#wf-hub .dwf-hub-groups{gap:14px}',
    '#wf-hub .dwf-hub-card{padding:12px 14px 10px;gap:6px}',
    '#wf-hub .dwf-hub-cardDesc{min-height:18px}',
  ].join(''));
  await page.evaluate(`(() => {
    window.__h.fetch.clear();
    window.__h.fetch.set('/api/dsh-workflows/list', { json: ${q(listPayload)} });
    window.__h.fetch.set('/api/dsh-workflows/runs', { json: ${q(runsPayload)} });
    window.__h.reset({
      workspaces: {
        items: [
          { id: 'ws1', path: '/workspace/aurora-app', title: 'aurora-app', sessionIds: ['s1'] },
          { id: 'ws2', path: '/workspace/visor-docs', title: 'visor-docs', sessionIds: [] },
        ],
      },
      sessions: {
        activeId: 's1',
        items: [{ id: 's1', active: true }],
        projectionsBySession: {},
        byId: { s1: { cwd: '/workspace/aurora-app' } },
      },
    });
    window.__h.wfSpec = { hub: true };
    window.__h.mount('workflows');
  })()`);
  await page.waitFor("document.querySelectorAll('#wf-hub .dwf-hub-card').length === 4");
  await page.evaluate("document.getElementById('wf-hub').style.zoom = '0.92'");
  await sleep(200);
  await shoot(page, 'workflow-hub-' + theme, ['#wf-hub'], theme, { pad: PAD * 0.92 });
  await page.evaluate("document.getElementById('wf-hub').style.zoom = ''");
}

/** 对话内工作流运行卡：顶部折叠的单行 WorkflowToolView 摘要 + 横向 4 阶段轨道、并行与回环弧线、子智能体状态脸、结算指标条与一键保存按钮。 */
async function workflowCard(page, theme) {
  const iso = (ms) => new Date(ms).toISOString();
  const tl = {
    runId: 'run-card-shot',
    name: 'release-audit',
    status: 'completed',
    startedAt: iso(FIXED - 138_000),
    endedAt: iso(FIXED),
    phases: [
      {
        key: 'phase-1',
        title: '静态门禁',
        titleOrdinal: 1,
        startedAt: iso(FIXED - 138_000),
        endedAt: iso(FIXED - 110_000),
        agents: [
          { seq: 1, label: 'lint-gate', childId: 'ch-1', status: 'completed', startedAt: iso(FIXED - 136_000), endedAt: iso(FIXED - 112_000) },
        ],
      },
      {
        key: 'phase-2',
        title: '安全审查',
        titleOrdinal: 1,
        parallelWith: ['phase-3'],
        startedAt: iso(FIXED - 110_000),
        endedAt: iso(FIXED - 46_000),
        agents: [
          { seq: 2, label: 'sec-audit', childId: 'ch-2', status: 'completed', startedAt: iso(FIXED - 108_000), endedAt: iso(FIXED - 58_000) },
          { seq: 3, label: 'dep-check', childId: 'ch-3', status: 'completed', startedAt: iso(FIXED - 106_000), endedAt: iso(FIXED - 52_000) },
          { seq: 4, label: 'auth-probe', childId: 'ch-6', status: 'completed', startedAt: iso(FIXED - 104_000), endedAt: iso(FIXED - 48_000) },
        ],
      },
      {
        key: 'phase-3',
        title: '性能检查',
        titleOrdinal: 1,
        parallelWith: ['phase-2'],
        startedAt: iso(FIXED - 108_000),
        endedAt: iso(FIXED - 42_000),
        agents: [
          { seq: 5, label: 'perf-bench', childId: 'ch-4', status: 'completed', startedAt: iso(FIXED - 105_000), endedAt: iso(FIXED - 44_000) },
          { seq: 6, label: 'trace-probe', childId: 'ch-5', status: 'cancelled', startedAt: iso(FIXED - 100_000), endedAt: iso(FIXED - 60_000) },
        ],
      },
      {
        key: 'phase-4',
        title: '静态门禁',
        titleOrdinal: 2,
        startedAt: iso(FIXED - 42_000),
        endedAt: iso(FIXED),
        agents: [
          { seq: 7, label: 'final-verify', childId: 'ch-7', status: 'completed', startedAt: iso(FIXED - 40_000), endedAt: iso(FIXED - 2_000) },
        ],
      },
    ],
    agents: [],
    log: [{ t: iso(FIXED - 138_000), message: 'release-audit started' }],
  };
  await page.evaluate(`window.__shot.theme(${q(theme)})`);
  await setWorkflowShotStyle(page, [
    '#workflows-stage{position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px}',
    '#wf-tool,#wf-card{width:780px}',
    '#workflows-stage .dwf-rc,#workflows-stage .dwf-tv-summary{margin:0;box-shadow:0 1px 2px rgba(13,13,13,.04),0 8px 24px rgba(13,13,13,.06)}',
    'body[data-ds-dark-theme] #workflows-stage .dwf-rc,body[data-ds-dark-theme] #workflows-stage .dwf-tv-summary{box-shadow:none}',
  ].join(''));
  await page.evaluate(`(() => {
    window.__h.fetch.clear();
    window.__h.fetch.set('/api/dsh-workflows/timeline', { json: ${q(tl)} });
    window.__h.fetch.set('/api/dsh-workflows/get', { status: 404, json: { error: { code: 'not_found', message: 'not found' } } });
    window.__h.fetch.set('/api/dsh-workflows/runs', { json: { items: [] } });
    window.__h.reset({
      sessions: {
        projectionsBySession: {
          'ch-1': { values: { tokenUsage: { totalTokens: 2800 } } },
          'ch-2': { values: { tokenUsage: { totalTokens: 4200 } } },
          'ch-3': { values: { tokenUsage: { totalTokens: 3100 } } },
          'ch-4': { values: { tokenUsage: { totalTokens: 3900 } } },
          'ch-5': { values: { tokenUsage: { totalTokens: 1400 } } },
          'ch-6': { values: { tokenUsage: { totalTokens: 1800 } } },
          'ch-7': { values: { tokenUsage: { totalTokens: 1200 } } },
        },
        byId: { s1: { cwd: '/workspace/aurora-app' } },
      },
    });
    window.__h.wfSpec = {
      cwd: '/workspace/aurora-app',
      toolPhase: 'result',
      toolBlock: {
        argsRaw: JSON.stringify({
          meta: { name: 'release-audit', description: '发布前静态门禁与并发审查' },
          script: "phase('静态门禁');\\nagent('lint-gate');\\nparallel([() => phase('安全审查'), () => phase('性能检查')]);\\nphase('静态门禁');",
        }),
        meta: { runId: 'run-card-shot' },
      },
      runNode: {
        id: 'run-card-shot',
        key: 'run-card-shot',
        kind: 'workflow-run',
        data: {
          name: 'release-audit',
          status: 'completed',
          startedAt: ${q(iso(FIXED - 138_000))},
          endedAt: ${q(iso(FIXED))},
          phases: [],
          script: "phase('静态门禁');\\nreturn { ok: true };",
        },
      },
    };
    window.__h.mount('workflows');
  })()`);
  await page.waitFor("document.querySelectorAll('#wf-card .dwf-rc-col').length === 4 && Boolean(document.querySelector('#wf-tool .dwf-tv-summary'))");
  // 默认已结算卡片收起轨道，点击展开按钮展示横向阶段轨道与弧线。
  await page.evaluate("if (!document.querySelector('#wf-card .dwf-rc[data-open]')) document.querySelector('#wf-card .dwf-rc-toggle').click()");
  await sleep(450);
  await shoot(page, 'workflow-card-' + theme, ['#wf-tool', '#wf-card'], theme, {
    still: 1800,
    async before(p) {
      const overflow = await p.evaluate("(() => { const t = document.querySelector('#wf-card .dwf-rc-track'); return t ? t.scrollWidth > t.clientWidth + 1 : false; })()");
      if (overflow) throw new Error('workflow-card-' + theme + ': phase track overflows horizontally');
    },
  });
}

/** 右侧 RunTimelineDrawer 抽屉：来源徽标、就地停止按钮、纵向阶段脊柱（发光运行灯）、可点击子智能体药丸、参数摘要与运行日志。 */
async function workflowDrawer(page, theme) {
  const { listPayload, runsPayload } = workflowHubSample();
  // 背景只放 1 个全局 + 1 个项目工作流（左列完整可见、不被抽屉腰斩）。
  const bgListPayload = {
    ...listPayload,
    items: [listPayload.items[0], listPayload.items[2]],
  };
  const iso = (ms) => new Date(ms).toISOString();
  const drawerRun = {
    id: 'run-drawer-shot',
    runId: 'run-drawer-shot',
    name: 'code-review-flow',
    status: 'running',
    source: 'hub',
    workflowScope: 'project',
    sessionId: 's1',
    cwd: '/workspace/aurora-app',
    args: { target: 'src/auth', focus: 'security' },
    startedAt: iso(FIXED - 46_000),
  };
  const tl = {
    runId: 'run-drawer-shot',
    name: 'code-review-flow',
    status: 'running',
    startedAt: iso(FIXED - 46_000),
    phases: [
      {
        key: 'phase-1',
        title: '改动侦察与依赖梳理',
        titleOrdinal: 1,
        startedAt: iso(FIXED - 45_000),
        endedAt: iso(FIXED - 32_000),
        agents: [
          { seq: 1, label: 'diff-scout', childId: 'ch-d1', status: 'completed', startedAt: iso(FIXED - 44_000), endedAt: iso(FIXED - 33_000) },
        ],
      },
      {
        key: 'phase-2',
        title: '并发安全审查',
        titleOrdinal: 1,
        startedAt: iso(FIXED - 32_000),
        agents: [
          { seq: 2, label: 'sec-audit', childId: 'ch-d2', status: 'completed', startedAt: iso(FIXED - 31_000), endedAt: iso(FIXED - 13_000) },
          { seq: 3, label: 'auth-probe', childId: 'ch-d3', status: 'running', startedAt: iso(FIXED - 29_000) },
        ],
      },
    ],
    agents: [],
    log: [
      { t: iso(FIXED - 45_000), message: '已启动 code-review-flow（target=src/auth）' },
      { t: iso(FIXED - 33_000), message: 'diff-scout 完成，命中 12 个鉴权变更文件' },
    ],
  };
  await page.evaluate(`window.__shot.theme(${q(theme)})`);
  await setWorkflowShotStyle(page, [
    '#workflows-stage{position:fixed;left:370px;top:308px;width:860px;height:484px;border-radius:16px;overflow:hidden}',
    '#wf-hub{width:100%;height:100%!important}',
    '#wf-hub .dwf-page{height:100%}',
    '#wf-hub .dwf-scroll{overflow:hidden}',
    '#wf-hub .dwf-content{max-width:none;padding:0 22px 16px}',
    '#wf-hub .dwf-heading{padding-top:14px;margin-bottom:10px}',
    '#wf-hub .dwf-toolbar{margin-bottom:8px}',
    '#wf-hub .dwf-search{margin-bottom:10px}',
    '#wf-hub .dwf-hub-groups{gap:10px}',
    '#wf-hub .dwf-hub-card{padding:10px 12px 8px;gap:5px}',
    '#wf-hub .dwf-hub-cardDesc{min-height:18px}',
    '.dwf-drawer-backdrop{left:370px;top:308px;right:auto;bottom:auto;width:860px;height:484px;border-radius:16px;overflow:hidden;box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l2),0 1px 2px rgba(13,13,13,.04),0 8px 20px rgba(13,13,13,.06)}',
    'body[data-ds-dark-theme] .dwf-drawer-backdrop{box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l3)}',
    '.dwf-drawer-panel{width:430px}',
    '.dwf-drawer-provenance{padding:10px 18px}',
    '.dwf-drawer-panel .dwf-detailBar{--dwf-gutter:18px}',
    '.dwf-drawer-panel .dwf-detailScroll{--dwf-gutter:18px;padding:14px 18px 18px}',
  ].join(''));
  await page.evaluate(`(() => {
    window.__h.fetch.clear();
    window.__h.fetch.set('/api/dsh-workflows/list', { json: ${q(bgListPayload)} });
    window.__h.fetch.set('/api/dsh-workflows/runs', { json: ${q({ items: [drawerRun, ...runsPayload.items.filter((r) => r.runId !== 'hub-run-2')] })} });
    window.__h.fetch.set('/api/dsh-workflows/timeline', { json: ${q(tl)} });
    window.__h.fetch.set('/api/dsh-workflows/get', { status: 404, json: { error: { code: 'not_found', message: 'not found' } } });
    const turns = new Map([[1, { turn: 1, start: { time: ${FIXED} - 60_000 }, status: 'open' }]]);
    const nodes = new Map([
      ['u1', { kind: 'user', data: { kind: 'user' }, location: { kind: 'turn', turn: turns.get(1) } }],
      ['wf1', { id: 'run-drawer-shot', kind: 'workflow-run', data: { runId: 'run-drawer-shot', name: 'code-review-flow', status: 'running', phases: [] }, location: { kind: 'turn', turn: turns.get(1) } }],
    ]);
    window.__h.reset({
      workspaces: {
        items: [
          { id: 'ws1', path: '/workspace/aurora-app', title: 'aurora-app', sessionIds: ['s1'] },
          { id: 'ws2', path: '/workspace/visor-docs', title: 'visor-docs', sessionIds: [] },
        ],
      },
      sessions: {
        activeId: 's1',
        items: [{ id: 's1', active: true }],
        projectionsBySession: { s1: { values: { subagentCatalog: [] } } },
        byId: { s1: { cwd: '/workspace/aurora-app' } },
      },
      statuses: new Map([['s1', { running: true }]]),
      conversation: { views: new Map([['chat', { order: ['u1', 'wf1'], nodes, timeline: { turnOrder: [1], turns } }]]) },
    });
    window.__h.wfSpec = { dock: true };
    window.__h.mount('workflows');
  })()`);
  await page.waitFor("Boolean(document.querySelector('#dock .dsc-capsule'))");
  await page.evaluate("document.querySelector('#dock .dsc-capsule').click()");
  await page.waitFor("Boolean(document.querySelector('.dsc-popover [data-dsc-directory=\"workflows\"]'))");
  await page.evaluate("document.querySelector('.dsc-popover [data-dsc-directory=\"workflows\"]').click()");
  await page.waitFor("Boolean(document.querySelector('.dsc-popover .dwf-dir-manage'))");
  await page.evaluate("(() => { const hit = Array.from(document.querySelectorAll('.dsc-popover .dsc-item-hit')).find((el) => (el.getAttribute('aria-label') || '').includes('code-review-flow')); if (hit) hit.click(); })()");
  await page.waitFor("Boolean(document.querySelector('.dwf-drawer-panel .dwf-timelineSpine'))");
  // 再把背后换成 WorkflowsPage（drawerStore 跨 mount 保持打开），使左侧呈现工作流中心半透底。
  await page.evaluate("window.__h.wfSpec = { hub: true }; window.__h.mount('workflows')");
  await page.waitFor("document.querySelectorAll('#wf-hub .dwf-hub-card').length === 2 && Boolean(document.querySelector('.dwf-drawer-panel .dwf-timelineSpine'))");
  await page.evaluate("['#workflows-stage', '.dwf-drawer-backdrop'].forEach((s) => { const el = document.querySelector(s); if (el) el.style.zoom = '0.85'; })");
  await sleep(250);
  await shoot(page, 'workflow-drawer-' + theme, ['.dwf-drawer-backdrop'], theme, { pad: PAD * 0.85, still: 1800 });
  await page.evaluate("['#workflows-stage', '.dwf-drawer-backdrop'].forEach((s) => { const el = document.querySelector(s); if (el) el.style.zoom = ''; })");
  await page.evaluate("(() => { const close = document.querySelector('.dwf-drawer-actions button[aria-label]'); if (close) close.click(); })()");
  await sleep(60);
}

(async () => {
  // 输入区一家的图共用一页（模型目录改过一次就都在）。
  if (['hero', 'model-picker', 'quota-ring', 'tps-hud-aurora', 'tps-hud-compact'].some(wanted)) {
    await withPage(async (page) => {
      await directory(page);
      for (const theme of ['light', 'dark']) {
        if (wanted('hero')) await hero(page, theme);
        if (wanted('model-picker')) await picker(page, theme);
        if (wanted('quota-ring')) await quota(page, theme);
      }
      if (wanted('tps-hud-aurora')) {
        await tpsHud(page, {
          name: 'tps-hud-aurora',
          theme: 'light',
          perfMode: 'detailed',
          permission: 'workspace-write',
          model: { provider: 'zai-coding-cn', model: 'glm-4.6', reasoningEffort: 'max' },
          line: '检查一下最近 20 步滚动 TPS 与缓存命中率，确认是否保持在极光档。',
          sessionStats: { turns: 4, steps: 326, decodeTokens: 33400, decodeMs: 100000 },
          tokenUsage: { uncachedInputTokens: 500_000, cacheReadTokens: 125_000_000, cacheWriteTokens: 0, outputTokens: 267_500 },
          contextPressure: { projectedTokens: 680, contextWindow: 1000 },
          still: 1800,
        });
      }
      if (wanted('tps-hud-compact')) {
        await tpsHud(page, {
          name: 'tps-hud-compact',
          theme: 'dark',
          perfMode: 'compact',
          permission: 'auto',
          model: { provider: 'zai-coding-cn', model: 'glm-4.6', reasoningEffort: 'high' },
          line: '简洁模式收起轮次与步数，保留总 token 与上下文红色告警提醒。',
          sessionStats: { turns: 3, steps: 214, decodeTokens: 26800, decodeMs: 100000 },
          tokenUsage: { uncachedInputTokens: 380_000, cacheReadTokens: 75_820_000, cacheWriteTokens: 0, outputTokens: 171_000 },
          contextPressure: { projectedTokens: 740, contextWindow: 1000 },
          still: 0,
        });
      }
    });
  }
  if (wanted('icon-256')) {
    await iconShot();
  }
  if (['capsule', 'tool-cards'].some(wanted)) {
    await withPage(async (page) => {
      await directory(page); // 模型目录：名册 / 目录行上的模型标签靠它把型号 id 翻成显示名
      if (wanted('capsule-live')) await capsule(page, 'capsule-live', { running: true, agents: [{ ...REVIEWER, running: true }, { ...TESTER, running: true }], commands: [{ ...COMMAND, running: true }] }, { timing: { a1: 72, a2: 48 }, models: MODELS });
      if (wanted('capsule-summary')) await capsule(page, 'capsule-summary', { running: false, agents: [{ ...REVIEWER, done: true }, { ...TESTER, done: true }], commands: [{ ...COMMAND, running: false }] }, { timing: { a1: 75, a2: 42 }, models: MODELS });
      if (wanted('capsule-directory')) await directoryShot(page);
      if (wanted('tool-cards')) await toolCards(page);
    });
  }
  if (wanted('permission-modes')) {
    await withPage(async (page) => {
      for (const theme of ['light', 'dark']) await permModes(page, theme);
    });
  }
  if (['workflow-hub', 'workflow-card', 'workflow-drawer'].some(wanted)) {
    await withPage(async (page) => {
      await page.evaluate('window.__h.mockSSE(true)');
      try {
        for (const theme of ['light', 'dark']) {
          if (wanted('workflow-hub')) await workflowHub(page, theme);
          if (wanted('workflow-card')) await workflowCard(page, theme);
          if (wanted('workflow-drawer')) await workflowDrawer(page, theme);
        }
      } finally {
        await page.evaluate('window.__h.mockSSE(false)').catch(() => {});
      }
    });
  }
  if (wanted('showcase')) {
    await withPage(async (page) => {
      for (const lang of ['en', 'zh']) await showcase(page, lang);
    });
    // 市场建议全部语言变体加起来不超过 1 MiB（单张的硬上限是 5 MiB）。
    const total = ['preview.svg', 'preview.zh.svg'].reduce((sum, name) => sum + fs.statSync(path.join(DOCS, name)).size, 0);
    console.log('showcase variants total ' + Math.round(total / 1024) + ' KB');
  }
  // 收尾核对：README 引用的每个文件都在、都在上限以内（带过滤参数跑时只核对这次出的）。
  const names = only.length ? report.map((item) => item.name) : FILES;
  const over = [];
  for (const name of names) {
    const file = path.join(ASSETS, name + '.png');
    if (!fs.existsSync(file)) {
      console.log('MISSING: assets/' + name + '.png');
      over.push(name);
      continue;
    }
    const bytes = fs.statSync(file).size;
    if (bytes > LIMIT) {
      console.log('OVER 150 KB: assets/' + name + '.png  ' + Math.round(bytes / 1024) + ' KB');
      over.push(name);
    }
  }
  console.log('\n' + names.length + ' image(s) expected in assets/, ' + (over.length ? over.length + ' missing or over 150 KB' : 'all present and within 150 KB'));
  if (over.length) process.exit(1);
})().catch((error) => {
  console.error(error);
  process.exit(2);
});
