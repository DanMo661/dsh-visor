#!/usr/bin/env node
'use strict';
// 小红书卡片生成器（DSH Visor v1.0）：把 assets/ 里的 5:3 截图排成 8 张 1080×1440（3:4）的 PNG。
//
//   node promo/xiaohongshu/make.cjs           全部重出到 promo/xiaohongshu/v1.0/
//   node promo/xiaohongshu/make.cjs --only 1  只重出 01（封面）
//   node promo/xiaohongshu/make.cjs --out <目录>  输出到指定目录
//
// 复用 test/cdp.cjs 的无头 Chrome（CDP）：每张卡在 1080×1440 页面里排好版，
// 通过全量几何自检（图片加载、零溢出、60px 边距盒内、无重叠、单张 < 2.5 MB）后才落盘。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { open } = require('../../test/cdp.cjs');

const ROOT = path.resolve(__dirname, '..', '..');
const ASSETS = path.join(ROOT, 'assets');
const DEFAULT_OUT = path.join(__dirname, 'v1.0');
const W = 1080;
const H = 1440;
const MARGIN = 56;
const STACK_GAP = 20;
const MAX_BYTES = 2_500_000;
const FONT = '"Microsoft YaHei UI","Microsoft YaHei","PingFang SC","Noto Sans SC",sans-serif';

const CARDS = [
  { file: '01-cover.png', kind: 'cover' },
  {
    file: '02-aurora-tps.png',
    num: '01',
    tag: '极光 TPS 状态条',
    page: '02 / 08',
    titleTop: '吐字超 300 tok/s，',
    titleHl: '直接点亮流动极光',
    caption: '实时速度 · 本轮花费 · 缓存命中 · 上下文告警，一眼全看清',
    images: [
      { file: 'tps-hud-aurora.png', bg: '#f7f8fa', scale: 1.36 },
      { file: 'tps-hud-compact.png', bg: '#14161a', scale: 1.36 },
    ],
  },
  {
    file: '03-workflow-hub.png',
    num: '02',
    tag: 'ZCode 风格工作流中心',
    page: '03 / 08',
    titleTop: '顺手的多智能体流程，',
    titleHl: '存成工作流一键复用',
    caption: '全局置顶 + 项目分组，无参直跑、跨项目运行、支持 .dwf.ts',
    images: [
      { file: 'workflow-hub-light.png', bg: '#f7f8fa', scale: 1.08 },
      { file: 'workflow-hub-dark.png', bg: '#14161a', scale: 1.08 },
    ],
  },
  {
    file: '04-workflow-live.png',
    num: '03',
    tag: '对话运行卡 & 时间线抽屉',
    page: '04 / 08',
    titleTop: '横向阶段轨道，',
    titleHl: '跑完零消耗一键保存',
    caption: '并行 / 回环连线 · 汇总子智能体 Token · 右侧抽屉随时中止',
    images: [
      { file: 'workflow-card-dark.png', bg: '#14161a', scale: 1.24 },
      { file: 'workflow-drawer-light.png', bg: '#f7f8fa', scale: 1.05 },
    ],
  },
  {
    file: '05-model-picker.png',
    num: '04',
    tag: '双栏模型面板 & 思考滑杆',
    page: '05 / 08',
    titleTop: '左挑服务商右选模型，',
    titleHl: '底栏直拖思考强度',
    caption: '最高档自带流动气泡特效，切模型窗口纹丝不动',
    images: [
      { file: 'model-picker-light.png', bg: '#f7f8fa', scale: 1.15 },
      { file: 'model-picker-dark.png', bg: '#14161a', scale: 1.15 },
    ],
  },
  {
    file: '06-quota-ring.png',
    num: '05',
    tag: 'GLM 额度双环',
    page: '06 / 08',
    titleTop: '5 小时与每周额度，',
    titleHl: '同心双环一眼掌握',
    caption: '切到 GLM Coding Plan 自动亮起，悬停看明细与重置倒计时',
    images: [
      { file: 'quota-ring-light.png', bg: '#f7f8fa', scale: 1.05, ty: '1%' },
      { file: 'quota-ring-dark.png', bg: '#14161a', scale: 1.05, ty: '1%' },
    ],
  },
  {
    file: '07-capsules-agents.png',
    num: '06',
    tag: '状态胶囊 & 子智能体卡片',
    page: '07 / 08',
    titleTop: '每个子智能体，',
    titleHl: '都有专属小脸和配色',
    caption: '谁在跑、用啥模型、跑了多久一目了然，结束汇总不消失',
    images: [
      { file: 'capsule-live.png', bg: '#f7f8fa', scale: 1.20 },
      { file: 'tool-cards.png', bg: '#f7f8fa', scale: 1.26 },
    ],
  },
  {
    file: '08-permission-install.png',
    num: '07',
    tag: '四色权限 & 一键安装',
    page: '08 / 08',
    titleTop: '四档权限按色区分，',
    titleHl: '一个开源包全部搞定',
    caption: '完全权限橙 · 工作区蓝 · 只读绿 · 自动审查紫，装完重启即用',
    images: [
      { file: 'permission-modes-light.png', bg: '#f7f8fa', scale: 1.38 },
      { file: 'permission-modes-dark.png', bg: '#14161a', scale: 1.38 },
    ],
    cta: true,
  },
];

const usedAssets = new Map();
function readTracked(absolute, kind) {
  const buf = fs.readFileSync(absolute);
  const stat = fs.statSync(absolute);
  const entry = usedAssets.get(absolute) || {
    size: kind === 'png' ? `${buf.readUInt32BE(16)}x${buf.readUInt32BE(20)}` : 'svg',
    mtime: stat.mtime.toTimeString().slice(0, 8),
    sha: crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12),
  };
  usedAssets.set(absolute, entry);
  return `data:image/${kind};base64,` + buf.toString('base64');
}
const png = (file, cls = '') => `<img${cls ? ` class="${cls}"` : ''} src="${readTracked(path.join(ASSETS, file), 'png')}" alt="${file}">`;

const CSS = `
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;padding:0;width:${W}px;height:${H}px;overflow:hidden;background:#f4f6fd}
body{font-family:${FONT};color:#0f172a;-webkit-font-smoothing:antialiased}
.card{position:relative;width:${W}px;height:${H}px;overflow:hidden}

/* ---- 通用内容卡背景（明亮清爽渐变 + 细腻点阵） ---- */
.card-light{background:linear-gradient(155deg,#f5f7ff 0%,#eef2ff 48%,#f6f3ff 100%)}
.card-light .bg-grid{position:absolute;inset:0;background-image:radial-gradient(rgba(79,70,229,.08) 1.5px,transparent 1.5px);background-size:28px 28px}
.card-light .blob1{position:absolute;top:-260px;right:-200px;width:780px;height:780px;border-radius:50%;
  background:radial-gradient(circle,rgba(56,189,248,.22) 0%,rgba(77,107,254,.14) 42%,rgba(77,107,254,0) 72%)}
.card-light .blob2{position:absolute;bottom:-220px;left:-180px;width:680px;height:680px;border-radius:50%;
  background:radial-gradient(circle,rgba(168,85,247,.16) 0%,rgba(139,92,246,.06) 45%,rgba(139,92,246,0) 72%)}

.content{position:absolute;inset:${MARGIN}px;display:flex;flex-direction:column}

/* ---- 内容卡顶栏 ---- */
.topbar{display:flex;align-items:center;justify-content:space-between}
.tag{display:inline-flex;align-items:center;gap:14px;padding:10px 26px 10px 12px;border-radius:999px;
  background:rgba(255,255,255,.94);border:1.5px solid rgba(226,232,240,.95);
  box-shadow:0 8px 24px rgba(30,41,59,.06);font-size:32px;line-height:1.35;font-weight:700;color:#1e293b;white-space:nowrap}
.tag-num{display:inline-flex;align-items:center;justify-content:center;padding:4px 16px;border-radius:999px;
  background:linear-gradient(135deg,#3b64ff 0%,#8b5cf6 100%);color:#fff;font-size:26px;font-weight:700;letter-spacing:.03em}
.page-badge{padding:10px 22px;border-radius:999px;background:rgba(255,255,255,.78);border:1px solid rgba(203,213,225,.85);
  font-size:26px;line-height:1.3;font-weight:700;color:#64748b;letter-spacing:.04em;white-space:nowrap}

/* ---- 内容卡标题与副标题 ---- */
.title{margin:20px 0 0;padding:8px 0;font-size:74px;line-height:1.28;font-weight:800;color:#0f172a;letter-spacing:-.02em}
.title .hl{display:inline-block;padding:2px 2px 4px;background:linear-gradient(100deg,#2563eb 0%,#5b5bf7 52%,#9333ea 100%);-webkit-background-clip:text;background-clip:text;color:transparent}
.caption{margin:6px 0 0;font-size:34px;line-height:1.4;color:#475569;font-weight:500;white-space:nowrap}

/* ---- 内容卡展示白板 ---- */
.panel{margin-top:24px;flex:1 1 0;min-height:0;display:flex;flex-direction:column;align-items:stretch;justify-content:center;
  gap:${STACK_GAP}px;padding:22px;background:rgba(255,255,255,.94);border:1.5px solid rgba(255,255,255,.98);
  border-radius:38px;box-shadow:0 24px 60px rgba(30,41,59,.09),0 2px 10px rgba(30,41,59,.04);overflow:hidden}
.shot-box{flex:1 1 0;min-height:0;border-radius:22px;overflow:hidden;display:flex;align-items:center;justify-content:center}
.shot-box img{display:block;width:100%;height:100%;object-fit:contain;transform-origin:50% 50%}

/* ---- 内容卡底栏 ---- */
.footer{margin-top:22px;display:flex;justify-content:space-between;align-items:center;
  font-size:25px;line-height:1.4;color:#64748b;font-weight:600;white-space:nowrap}
.footer-brand{display:inline-flex;align-items:center;gap:12px;color:#334155}
.footer-icon{width:34px;height:34px;display:block;border-radius:8px}

/* ---- 尾页深色高转化安装条 ---- */
.cta-bar{margin-top:24px;padding:20px 28px;border-radius:28px;
  background:linear-gradient(135deg,#0b1124 0%,#161f3d 55%,#1e1b4b 100%);
  border:1.5px solid rgba(125,211,252,.35);box-shadow:0 16px 40px rgba(15,23,42,.22);
  display:flex;align-items:center;justify-content:space-between;gap:20px}
.cta-left{display:flex;align-items:center;gap:18px;min-width:0}
.cta-icon{width:60px;height:60px;display:block;flex:0 0 auto;filter:drop-shadow(0 6px 14px rgba(77,107,254,.45))}
.cta-text{display:flex;flex-direction:column;gap:4px}
.cta-title{font-size:30px;line-height:1.3;font-weight:700;color:#fff;white-space:nowrap}
.cta-url{font-size:26px;line-height:1.3;font-weight:600;color:#7dd3fc;white-space:nowrap}
.cta-pill{padding:12px 24px;border-radius:999px;background:linear-gradient(100deg,#06b6d4 0%,#4d6bfe 55%,#9333ea 100%);
  color:#fff;font-size:26px;line-height:1.3;font-weight:700;white-space:nowrap;flex:0 0 auto}

/* ================================================================
   封面（01-cover.png）：暗夜极光高点击设计
   ================================================================ */
.card-cover{background:linear-gradient(160deg,#060914 0%,#0c1328 48%,#10122c 100%);color:#f8fafc}
.card-cover .bg-grid{position:absolute;inset:0;background-image:radial-gradient(rgba(148,163,184,.14) 1.5px,transparent 1.5px);background-size:30px 30px}
.card-cover .glow-tr{position:absolute;top:-220px;right:-160px;width:820px;height:820px;border-radius:50%;
  background:radial-gradient(circle,rgba(34,211,238,.32) 0%,rgba(59,130,246,.22) 38%,rgba(59,130,246,0) 70%)}
.card-cover .glow-bl{position:absolute;bottom:-220px;left:-180px;width:820px;height:820px;border-radius:50%;
  background:radial-gradient(circle,rgba(168,85,247,.32) 0%,rgba(217,70,239,.14) 40%,rgba(168,85,247,0) 70%)}
.card-cover .glow-mid{position:absolute;top:520px;left:120px;width:840px;height:480px;border-radius:50%;
  background:radial-gradient(circle,rgba(77,107,254,.24) 0%,rgba(6,182,212,.08) 45%,rgba(77,107,254,0) 72%)}

.cover-content{position:absolute;inset:${MARGIN}px;display:flex;flex-direction:column;align-items:center}
.cover-badge{display:inline-flex;align-items:center;gap:16px;padding:10px 28px 10px 12px;border-radius:999px;
  background:rgba(15,23,42,.72);border:1.5px solid rgba(148,163,184,.30);
  box-shadow:0 12px 32px rgba(0,0,0,.32)}
.cover-badge-icon{width:54px;height:54px;display:block;filter:drop-shadow(0 4px 12px rgba(77,107,254,.55))}
.cover-badge-dot{width:12px;height:12px;border-radius:50%;background:#34d399;box-shadow:0 0 12px #34d399}
.cover-badge-text{font-size:29px;line-height:1.35;font-weight:700;color:#e2e8f0;white-space:nowrap}

.cover-h1{margin:20px 0 0;padding:8px 0;text-align:center;font-size:104px;line-height:1.26;font-weight:800;letter-spacing:-.02em;color:#fff}
.cover-h1 .aurora{display:inline-block;padding:4px 6px 6px;background:linear-gradient(95deg,#38bdf8 0%,#60a5fa 32%,#a78bfa 68%,#f472b6 100%);
  -webkit-background-clip:text;background-clip:text;color:transparent}
.cover-sub{margin:12px 0 0;padding:4px 0;text-align:center;font-size:35px;line-height:1.4;font-weight:500;color:#cbd5e1;white-space:nowrap;align-self:stretch}

/* 封面双主视觉舞台：极光 TPS 完整输入区 + ZCode 横向工作流运行卡 */
.cover-stage{margin-top:26px;flex:1 1 0;min-height:0;align-self:stretch;display:flex;flex-direction:column;gap:20px}
.shot-frame{position:relative;flex:1 1 0;min-height:0;border-radius:32px;padding:14px;
  background:linear-gradient(145deg,rgba(30,41,59,.78) 0%,rgba(15,23,42,.92) 100%);
  display:flex;flex-direction:column;gap:10px;overflow:hidden}
.shot-frame--cyan{flex:0.93 1 0;border:1.5px solid rgba(56,189,248,.48);box-shadow:0 20px 54px rgba(6,182,212,.18),inset 0 1px 0 rgba(255,255,255,.16)}
.shot-frame--violet{flex:1.09 1 0;border:1.5px solid rgba(168,85,247,.50);box-shadow:0 20px 54px rgba(139,92,246,.20),inset 0 1px 0 rgba(255,255,255,.16)}
.shot-label{display:flex;align-items:center;justify-content:space-between;padding:2px 10px 0;flex:0 0 auto}
.shot-label-left{display:inline-flex;align-items:center;gap:10px;font-size:25px;line-height:1.3;font-weight:700;color:#f1f5f9;white-space:nowrap}
.shot-dot{width:11px;height:11px;border-radius:50%;display:inline-block}
.shot-dot--cyan{background:#22d3ee;box-shadow:0 0 10px #22d3ee}
.shot-dot--violet{background:#c084fc;box-shadow:0 0 10px #c084fc}
.shot-label-right{font-size:23px;line-height:1.3;font-weight:600;color:#94a3b8;white-space:nowrap}
.shot-viewport{flex:1 1 0;min-height:0;border-radius:22px;overflow:hidden;background:#14161a;display:flex;align-items:center;justify-content:center}
.shot-viewport img{display:block;width:100%;height:100%;object-fit:cover}
.shot-viewport--hero img{object-position:50% 49%}
.shot-viewport--wf img{object-fit:contain;transform:scale(1.26) translateY(-2.5%)}

/* 封面底部亮点标签 + 仓库地址 */
.cover-foot{margin-top:24px;align-self:stretch;display:flex;flex-direction:column;align-items:center;gap:16px}
.cover-pills{display:flex;justify-content:center;gap:14px;flex-wrap:nowrap}
.cover-pills span{display:inline-block;padding:11px 20px;border-radius:999px;
  background:rgba(30,41,59,.74);border:1px solid rgba(148,163,184,.28);
  font-size:27px;line-height:1.35;font-weight:600;color:#e2e8f0;white-space:nowrap}
.cover-url{margin:0;font-size:28px;line-height:1.35;font-weight:700;color:#7dd3fc;letter-spacing:.01em;white-space:nowrap}
`;

function coverCard() {
  const icon = readTracked(path.join(ROOT, 'icon.svg'), 'svg+xml');
  return `<section class="card card-cover">
  <div class="bg" data-deco>
    <div class="bg-grid"></div>
    <i class="glow-tr"></i>
    <i class="glow-bl"></i>
    <i class="glow-mid"></i>
  </div>
  <div class="cover-content">
    <div class="cover-badge">
      <img class="cover-badge-icon" src="${icon}" alt="icon.svg" width="54" height="54">
      <span class="cover-badge-dot" data-deco></span>
      <span class="cover-badge-text">DSH Visor v1.0 · MIT 开源插件</span>
    </div>
    <h1 class="cover-h1">爆改 DSH！<br><span class="aurora">工作流 + 极光仪表</span></h1>
    <p class="cover-sub">一个开源包全搞定 · ZCode 工作流 · 334 tok/s 极光 · 额度双环</p>
    <div class="cover-stage">
      <div class="shot-frame shot-frame--cyan">
        <div class="shot-label">
          <span class="shot-label-left"><i class="shot-dot shot-dot--cyan" data-deco></i>极光 TPS + 实时花费 + 状态胶囊</span>
          <span class="shot-label-right">&gt;300 tok/s 流动极光</span>
        </div>
        <div class="shot-viewport shot-viewport--hero">${png('hero-dark.png')}</div>
      </div>
      <div class="shot-frame shot-frame--violet">
        <div class="shot-label">
          <span class="shot-label-left"><i class="shot-dot shot-dot--violet" data-deco></i>ZCode 风格工作流运行卡</span>
          <span class="shot-label-right">横向轨道 · 一键保存复用</span>
        </div>
        <div class="shot-viewport shot-viewport--wf">${png('workflow-card-dark.png')}</div>
      </div>
    </div>
    <div class="cover-foot">
      <div class="cover-pills">
        <span>极光 TPS</span>
        <span>ZCode 工作流</span>
        <span>双栏模型</span>
        <span>GLM 双环</span>
        <span>子智能体</span>
      </div>
      <p class="cover-url">GitHub · github.com/DanMo661/dsh-visor</p>
    </div>
  </div>
</section>`;
}

function contentCard(card) {
  const icon = readTracked(path.join(ROOT, 'icon.svg'), 'svg+xml');
  const bottom = card.cta
    ? `<div class="cta-bar">
        <div class="cta-left">
          <img class="cta-icon" src="${icon}" alt="icon.svg" width="60" height="60">
          <div class="cta-text">
            <span class="cta-title">DSH Visor v1.0 · MIT 开源免费</span>
            <span class="cta-url">github.com/DanMo661/dsh-visor</span>
          </div>
        </div>
        <span class="cta-pill">装完重启即生效</span>
      </div>`
    : `<div class="footer">
        <span class="footer-brand"><img class="footer-icon" src="${icon}" alt="icon.svg" width="34" height="34">DSH Visor · MIT 开源插件</span>
        <span>github.com/DanMo661/dsh-visor</span>
      </div>`;

  return `<section class="card card-light">
  <div class="bg" data-deco>
    <div class="bg-grid"></div>
    <i class="blob1"></i>
    <i class="blob2"></i>
  </div>
  <div class="content">
    <div class="topbar">
      <div class="tag"><span class="tag-num">${card.num}</span><span>${card.tag}</span></div>
      <div class="page-badge">${card.page}</div>
    </div>
    <h1 class="title">${card.titleTop}<br><span class="hl">${card.titleHl}</span></h1>
    <p class="caption">${card.caption}</p>
    <div class="panel">${card.images.map((item) => {
      const transform = `scale(${item.scale || 1})${item.ty ? ` translateY(${item.ty})` : ''}`;
      return `<div class="shot-box" style="background:${item.bg}"><img src="${readTracked(path.join(ASSETS, item.file), 'png')}" alt="${item.file}" style="transform:${transform}"></div>`;
    }).join('')}</div>
    ${bottom}
  </div>
</section>`;
}

const pageHtml = (body) =>
  `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>${CSS}</style></head><body>${body}</body></html>`;

// ---- 页面内脚本 ----
async function pageSettle() {
  await document.fonts.ready;
  await Promise.all([...document.querySelectorAll('img')].map((img) => img.decode().catch(() => null)));
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return true;
}

function pageFitContent(gap) {
  const panel = document.querySelector('.panel');
  if (!panel) return null;
  const caption = document.querySelector('.caption');
  let captionSize = 34;
  for (; captionSize > 24; captionSize -= 1) {
    caption.style.fontSize = captionSize + 'px';
    if (caption.scrollWidth <= caption.clientWidth + 0.5) break;
  }
  if (captionSize < 34) caption.style.lineHeight = 34 * 1.4 + 'px';
  const boxes = [...panel.querySelectorAll('.shot-box')].map((el) => {
    const r = el.getBoundingClientRect();
    return `${Math.round(r.width)}x${Math.round(r.height)}`;
  });
  return { boxes, captionSize };
}

function pageFitCover() {
  const sub = document.querySelector('.cover-sub');
  if (!sub) return null;
  let size = 35;
  for (; size > 24; size -= 1) {
    sub.style.fontSize = size + 'px';
    if (sub.scrollWidth <= sub.clientWidth + 0.5) break;
  }
  return { subSize: size, subWidth: Math.round(sub.scrollWidth) };
}

function pageAudit(margin, stackGap) {
  const problems = [];
  const root = document.querySelector('.card');
  if (!root) return ['no .card'];
  const box = root.getBoundingClientRect();
  if (box.width !== root.offsetWidth || box.height !== root.offsetHeight) {
    problems.push(`card is scaled: ${box.width}x${box.height} vs ${root.offsetWidth}x${root.offsetHeight}`);
  }
  for (const img of root.querySelectorAll('img')) {
    if (!(img.complete && img.naturalWidth > 0)) problems.push(`img not loaded: ${img.alt || '?'}`);
  }
  for (const el of root.querySelectorAll('*')) {
    if (el.closest('[data-deco]') || el.tagName === 'IMG' || el.classList.contains('shot-viewport') || el.classList.contains('shot-box')) continue;
    const { clientWidth: cw, clientHeight: ch, scrollWidth: sw, scrollHeight: sh } = el;
    if (sw > cw + 1 || sh > ch + 1) {
      problems.push(`overflow <${el.tagName.toLowerCase()} class="${el.className}"> scroll ${sw}x${sh} > client ${cw}x${ch}`);
    }
  }
  const inside = (r, b, cs, slackY) => {
    const left = b.left + parseFloat(cs.borderLeftWidth);
    const right = b.right - parseFloat(cs.borderRightWidth);
    const top = b.top + parseFloat(cs.borderTopWidth);
    const bottom = b.bottom - parseFloat(cs.borderBottomWidth);
    return r.left >= left - 1 && r.right <= right + 1 && r.top >= top - slackY && r.bottom <= bottom + slackY;
  };
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const el = node.parentElement;
    if (!node.nodeValue.trim() || el.closest('[data-deco]')) continue;
    const slackY = parseFloat(getComputedStyle(el).fontSize) * 0.22;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const r of range.getClientRects()) {
      if (r.width === 0 || r.height === 0) continue;
      for (let anc = el; anc && anc !== root.parentElement; anc = anc.parentElement) {
        if (anc.hasAttribute('data-deco')) continue;
        if (!inside(r, anc.getBoundingClientRect(), getComputedStyle(anc), slackY)) {
          problems.push(`text "${node.nodeValue.trim().slice(0, 18)}" leaves <${anc.tagName.toLowerCase()} class="${anc.className}">`);
          break;
        }
      }
    }
  }
  const content = root.querySelector('.content, .cover-content');
  if (content) {
    const cb = content.getBoundingClientRect();
    const kids = [...content.children].map((el) => ({ el, r: el.getBoundingClientRect() }));
    for (const { el, r } of kids) {
      if (r.left < cb.left - 0.5 || r.right > cb.right + 0.5 || r.top < cb.top - 0.5 || r.bottom > cb.bottom + 0.5) {
        problems.push(`child <${el.tagName.toLowerCase()} class="${el.className}"> leaves the ${margin}px margin box`);
      }
    }
    for (let i = 1; i < kids.length; i += 1) {
      if (kids[i].r.top < kids[i - 1].r.bottom - 0.5) problems.push(`children ${kids[i - 1].el.className} and ${kids[i].el.className} overlap`);
    }
  }
  const panel = root.querySelector('.panel');
  if (panel) {
    const pb = panel.getBoundingClientRect();
    const cs = getComputedStyle(panel);
    const rects = [...panel.querySelectorAll('.shot-box')].map((el) => el.getBoundingClientRect());
    rects.forEach((r, i) => {
      if (!inside(r, pb, cs, 0)) problems.push(`shot-box ${i + 1} leaves the panel`);
      if (i && Math.abs(r.width - rects[0].width) > 0.5) problems.push(`shot-boxes differ in width: ${rects[0].width} vs ${r.width}`);
      if (i && Math.abs(r.top - rects[i - 1].bottom - stackGap) > 1) problems.push(`shot-box gap is ${r.top - rects[i - 1].bottom}, expected ${stackGap}`);
    });
  }
  return problems;
}

function pageMetrics() {
  const box = (el) => {
    const b = el.getBoundingClientRect();
    return [b.left, b.top, b.width, b.height].map(Math.round);
  };
  const r = (sel) => {
    const el = document.querySelector(sel);
    return el ? box(el) : null;
  };
  const title = document.querySelector('.title, .cover-h1');
  return {
    tag: r('.tag') || r('.cover-badge'),
    title: title ? box(title) : null,
    caption: r('.caption') || r('.cover-sub'),
    panel: r('.panel') || r('.cover-stage'),
    screenshots: [...document.querySelectorAll('.panel img, .shot-viewport img')].map(box),
    footer: r('.footer') || r('.cta-bar') || r('.cover-foot'),
  };
}

function pngInfo(file) {
  const buf = fs.readFileSync(file);
  if (buf.readUInt32BE(0) !== 0x89504e47 || buf.toString('ascii', 1, 4) !== 'PNG') throw new Error(`${file} is not a PNG`);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: buf.length };
}

async function main() {
  const arg = (name) => {
    const at = process.argv.indexOf(name);
    return at > -1 ? process.argv[at + 1] : undefined;
  };
  const onlyArg = arg('--only');
  const only = onlyArg === undefined ? null : String(Number(onlyArg)).padStart(2, '0');
  if (onlyArg !== undefined && !/^\d{2}$/.test(only)) throw new Error('--only expects a card number, e.g. --only 1');
  const outArg = arg('--out');
  if (outArg !== undefined && !outArg) throw new Error('--out expects a directory');
  const outDir = outArg === undefined ? DEFAULT_OUT : path.resolve(outArg);
  const cards = CARDS.filter((card) => !only || card.file.startsWith(only));
  if (!cards.length) throw new Error(`no card matches --only ${only}`);

  const page = await open('shots', { scale: 1 });
  const rows = [];
  try {
    await page.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
    await page.send('Page.navigate', { url: 'about:blank' });
    for (const card of cards) {
      const html = pageHtml(card.kind === 'cover' ? coverCard() : contentCard(card));
      await page.evaluate(`(() => { document.open(); document.write(${JSON.stringify(html)}); document.close(); return true; })()`);
      await page.evaluate(`(${pageSettle})()`);
      await page.evaluate(`(${pageSettle})()`);
      const fit = card.kind === 'cover' ? await page.evaluate(`(${pageFitCover})()`) : await page.evaluate(`(${pageFitContent})(${STACK_GAP})`);
      await page.evaluate(`(${pageSettle})()`);
      const problems = await page.evaluate(`(${pageAudit})(${MARGIN}, ${STACK_GAP})`);
      const metrics = await page.evaluate(`(${pageMetrics})()`);
      const out = path.join(outDir, card.file);
      if (problems.length) {
        throw new Error(`${card.file} layout problems:\n  - ${problems.join('\n  - ')}`);
      }
      const { data } = await page.send('Page.captureScreenshot', {
        format: 'png',
        clip: { x: 0, y: 0, width: W, height: H, scale: 1 },
      });
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(out, Buffer.from(data, 'base64'));
      const info = pngInfo(out);
      if (info.width !== W || info.height !== H) throw new Error(`${card.file} is ${info.width}x${info.height}, expected ${W}x${H}`);
      if (info.bytes >= MAX_BYTES) throw new Error(`${card.file} is ${(info.bytes / 1e6).toFixed(2)} MB, over the 2.5 MB limit`);
      rows.push({ file: card.file, ...info, fit, metrics });
    }
  } finally {
    await page.close();
  }

  for (const row of rows) {
    const m = row.metrics;
    console.log(`${row.file}  ${row.width}x${row.height}  ${(row.bytes / 1024).toFixed(0)} KB`);
    console.log(`  fit ${JSON.stringify(row.fit)}  panel ${JSON.stringify(m.panel)}`);
  }
  console.log(`\n${rows.length}/${CARDS.length} cards written to ${outDir}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
