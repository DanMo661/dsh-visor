#!/usr/bin/env node
'use strict';
// DSH Visor v1.0 宣传视频生成器（1080×1920 9:16 竖屏，30fps，28.0s，H.264 + AAC 立体声原声轨）。
//
//   node promo/video/make.cjs              生成完整 MP4（自动调用 audio.py 合成配乐 + FFmpeg 封装）
//   node promo/video/make.cjs --keyframes  只输出 8 张各分镜关键帧 PNG 到 scratch/，便于先逐幕视觉质检
//   node promo/video/make.cjs --out <file> 指定 MP4 输出路径

const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { open } = require('../../test/cdp.cjs');

const ROOT = path.resolve(__dirname, '..', '..');
const ASSETS = path.join(ROOT, 'assets');
const W = 1080;
const H = 1920;
const FPS = 30;
const DURATION = 28.0;
const TOTAL_FRAMES = Math.round(FPS * DURATION); // 840 frames
const FONT = '"Microsoft YaHei UI","Microsoft YaHei","PingFang SC","Noto Sans SC",sans-serif';
const MONO = '"Cascadia Code","JetBrains Mono","Consolas",monospace';

function findFfmpeg() {
  if (process.env.FFMPEG_BIN && fs.existsSync(process.env.FFMPEG_BIN)) return process.env.FFMPEG_BIN;
  const pyCandidates = ['D:\\Python\\python.exe', 'python', 'python3'];
  for (const py of pyCandidates) {
    try {
      const out = execFileSync(py, ['-c', 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (out && fs.existsSync(out)) return out;
    } catch { /* next */ }
  }
  return 'ffmpeg';
}

function findPython() {
  if (fs.existsSync('D:\\Python\\python.exe')) return 'D:\\Python\\python.exe';
  return 'python';
}

function dataUri(absPath, mime) {
  return `data:${mime};base64,${fs.readFileSync(absPath).toString('base64')}`;
}

function loadAssets() {
  const names = [
    'hero-dark.png',
    'tps-hud-aurora.png',
    'tps-hud-compact.png',
    'workflow-card-dark.png',
    'workflow-hub-dark.png',
    'workflow-drawer-light.png',
    'model-picker-light.png',
    'model-picker-dark.png',
    'quota-ring-dark.png',
    'permission-modes-light.png',
    'capsule-live.png',
    'tool-cards.png',
  ];
  const map = { icon: dataUri(path.join(ROOT, 'icon.svg'), 'image/svg+xml') };
  for (const n of names) {
    map[n] = dataUri(path.join(ASSETS, n), 'image/png');
  }
  return map;
}

function buildHtml(A) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;padding:0;width:${W}px;height:${H}px;overflow:hidden;background:#060914;color:#f8fafc;
  font-family:${FONT};-webkit-font-smoothing:antialiased}
#stage{position:relative;width:${W}px;height:${H}px;overflow:hidden;background:linear-gradient(165deg,#050814 0%,#0b1227 50%,#0e1129 100%)}

/* ---- 连续暗夜极光宇宙背景 ---- */
.bg-grid{position:absolute;inset:-60px;background-image:radial-gradient(rgba(148,163,184,.14) 1.5px,transparent 1.5px);background-size:32px 32px;will-change:transform}
.orb{position:absolute;border-radius:50%;filter:blur(2px);will-change:transform,opacity}
#orb1{width:920px;height:920px;top:-260px;right:-240px;background:radial-gradient(circle,rgba(34,211,238,.34) 0%,rgba(59,130,246,.22) 40%,transparent 70%)}
#orb2{width:920px;height:920px;bottom:-220px;left:-260px;background:radial-gradient(circle,rgba(168,85,247,.34) 0%,rgba(217,70,239,.14) 42%,transparent 70%)}
#orb3{width:840px;height:640px;top:620px;left:120px;background:radial-gradient(circle,rgba(77,107,254,.26) 0%,rgba(16,185,129,.10) 45%,transparent 72%)}

/* 顶部章节进度条 */
#progress{position:absolute;top:54px;left:56px;right:56px;height:6px;display:flex;gap:10px;z-index:40}
.seg{flex:1;height:100%;border-radius:999px;background:rgba(148,163,184,.22);overflow:hidden}
.seg-fill{height:100%;width:0%;border-radius:999px;background:linear-gradient(90deg,#22d3ee,#60a5fa,#a855f7)}

/* 通用分镜容器（留出安全边距：顶 104、底 130、左右 56） */
.scene{position:absolute;inset:0;padding:106px 56px 128px;display:flex;flex-direction:column;opacity:0;pointer-events:none;will-change:opacity,transform}

/* 通用页眉 */
.s-head{display:flex;flex-direction:column;gap:16px}
.s-chip{align-self:flex-start;display:inline-flex;align-items:center;gap:14px;padding:10px 26px 10px 12px;border-radius:999px;
  background:rgba(15,23,42,.74);border:1.5px solid rgba(148,163,184,.28);box-shadow:0 10px 28px rgba(0,0,0,.32);
  font-size:30px;line-height:1.3;font-weight:700;color:#e2e8f0}
.s-num{display:inline-flex;align-items:center;justify-content:center;padding:4px 16px;border-radius:999px;
  background:linear-gradient(135deg,#06b6d4,#4d6bfe,#9333ea);color:#fff;font-size:25px;font-weight:800;letter-spacing:.03em}
.s-h2{margin:0;font-size:74px;line-height:1.22;font-weight:800;letter-spacing:-.02em;color:#fff}
.aurora-txt{background:linear-gradient(90deg,#38bdf8 0%,#60a5fa 25%,#a78bfa 50%,#f472b6 75%,#38bdf8 100%);
  background-size:200% 100%;-webkit-background-clip:text;background-clip:text;color:transparent}
.s-sub{margin:0;font-size:33px;line-height:1.4;color:#94a3b8;font-weight:500}

/* 通用玻璃卡片画框 */
.g-card{position:relative;border-radius:34px;padding:16px;background:linear-gradient(150deg,rgba(30,41,59,.78),rgba(15,23,42,.92));
  border:1.5px solid rgba(148,163,184,.28);box-shadow:0 24px 64px rgba(0,0,0,.42),inset 0 1px 0 rgba(255,255,255,.14);overflow:hidden}
.g-card--cyan{border-color:rgba(56,189,248,.48);box-shadow:0 24px 64px rgba(6,182,212,.20),inset 0 1px 0 rgba(255,255,255,.18)}
.g-card--violet{border-color:rgba(168,85,247,.50);box-shadow:0 24px 64px rgba(139,92,246,.22),inset 0 1px 0 rgba(255,255,255,.18)}
.g-card--emerald{border-color:rgba(52,211,153,.46);box-shadow:0 24px 64px rgba(16,185,129,.18),inset 0 1px 0 rgba(255,255,255,.16)}
.g-view{width:100%;height:100%;border-radius:22px;overflow:hidden;display:flex;align-items:center;justify-content:center;position:relative}
.g-view img{display:block;width:100%;height:100%;object-fit:contain;transform-origin:50% 50%}
.g-cap{display:flex;align-items:center;justify-content:space-between;padding:0 10px 10px;font-size:25px;font-weight:700;color:#e2e8f0}
.g-cap small{font-size:22px;font-weight:600;color:#94a3b8}
.dot{width:11px;height:11px;border-radius:50%;display:inline-block;margin-right:10px;vertical-align:middle}
.dot-cyan{background:#22d3ee;box-shadow:0 0 10px #22d3ee}
.dot-violet{background:#c084fc;box-shadow:0 0 10px #c084fc}
.dot-emerald{background:#34d399;box-shadow:0 0 10px #34d399}
.dot-amber{background:#fbbf24;box-shadow:0 0 10px #fbbf24}

/* 顶部反光扫光条 */
.scan-beam{position:absolute;top:0;bottom:0;width:180px;background:linear-gradient(90deg,transparent,rgba(56,189,248,.16),rgba(192,132,252,.22),transparent);
  transform:skewX(-16deg);pointer-events:none}

/* ================= SCENE 1: HOOK & REVEAL ================= */
#s1{justify-content:center;align-items:center;text-align:center;gap:0}
.s1-logo-wrap{position:relative;width:168px;height:168px;display:flex;align-items:center;justify-content:center}
.s1-ring{position:absolute;inset:-24px;border-radius:54px;border:2.5px solid rgba(56,189,248,.55);box-shadow:0 0 40px rgba(77,107,254,.45)}
.s1-logo{width:154px;height:154px;display:block;filter:drop-shadow(0 18px 40px rgba(77,107,254,.55))}
.s1-badge{margin-top:34px;display:inline-flex;align-items:center;gap:12px;padding:12px 28px;border-radius:999px;
  background:rgba(15,23,42,.76);border:1.5px solid rgba(125,211,252,.35);font-size:30px;font-weight:700;color:#e0f2fe}
.s1-title{margin:30px 0 0;font-size:108px;line-height:1.18;font-weight:800;letter-spacing:-.02em}
.s1-sub{margin:18px 0 0;font-size:36px;line-height:1.4;color:#cbd5e1;font-weight:500}
.s1-hero{margin-top:46px;width:968px;height:490px;perspective:1200px}
.s1-hero-inner{width:100%;height:100%;display:flex;flex-direction:column}
.s1-pills{margin-top:38px;display:flex;gap:14px;justify-content:center;flex-wrap:wrap}
.s1-pills span{padding:12px 24px;border-radius:999px;background:rgba(30,41,59,.76);border:1px solid rgba(148,163,184,.28);font-size:28px;font-weight:600;color:#e2e8f0}

/* ================= SCENE 2: AURORA TPS LIVE ================= */
.tps-live-box{margin-top:28px;padding:28px 30px;border-radius:34px;background:rgba(15,23,42,.86);
  border:1.5px solid rgba(148,163,184,.30);box-shadow:0 24px 60px rgba(0,0,0,.40);
  display:flex;flex-direction:column;align-items:center;gap:22px;position:relative;overflow:hidden}
.tps-live-top{display:flex;align-items:center;justify-content:center;gap:20px;position:relative}
#tps-pill{position:relative;display:inline-flex;align-items:baseline;gap:12px;padding:18px 42px;border-radius:999px;
  font-weight:800;color:#fff;border:2px solid rgba(255,255,255,.45);transition:none;z-index:2}
#tps-num{font-size:84px;line-height:1;font-variant-numeric:tabular-nums;letter-spacing:-.03em}
#tps-unit{font-size:34px;font-weight:700;opacity:.92}
#tps-halo{position:absolute;inset:-14px;border-radius:999px;border:3px solid #38bdf8;opacity:0;pointer-events:none}
.tps-sparks{position:absolute;inset:-24px;pointer-events:none;z-index:3}
.spark{position:absolute;width:10px;height:10px;border-radius:50%;background:#fff;box-shadow:0 0 14px #38bdf8,0 0 24px #c084fc}
.tps-tier-row{display:flex;gap:14px;align-items:center;flex-wrap:wrap;justify-content:center}
.tps-mini{padding:10px 22px;border-radius:999px;font-size:26px;font-weight:700;display:inline-flex;align-items:center;gap:8px}
.tps-mini-cost{background:rgba(245,158,11,.16);border:1px solid rgba(251,191,36,.42);color:#fde68a}
.tps-mini-cache{background:rgba(16,185,129,.16);border:1px solid rgba(52,211,153,.42);color:#a7f3d0}
.tps-mini-ctx{background:rgba(239,68,68,.18);border:1px solid rgba(248,113,113,.48);color:#fecaca}
.tps-shots{margin-top:26px;flex:1;display:flex;flex-direction:column;gap:22px;min-height:0}
.tps-shots .g-card{flex:1;min-height:0;display:flex;flex-direction:column}

/* ================= SCENE 3: WORKFLOWS ================= */
.wf-stage{margin-top:26px;flex:1;position:relative;min-height:0}
.wf-sub{position:absolute;inset:0;display:flex;flex-direction:column;gap:22px}
.wf-rail-widget{padding:24px 28px;border-radius:30px;background:rgba(15,23,42,.86);border:1.5px solid rgba(168,85,247,.38);
  display:flex;flex-direction:column;gap:16px}
.wf-rail-nodes{display:flex;align-items:center;justify-content:space-between;position:relative;padding:6px 4px}
.wf-track-bg{position:absolute;left:70px;right:70px;top:30px;height:5px;border-radius:99px;background:rgba(148,163,184,.25)}
.wf-track-lit{position:absolute;left:70px;top:30px;height:5px;border-radius:99px;background:linear-gradient(90deg,#22d3ee,#60a5fa,#a855f7,#34d399);box-shadow:0 0 16px rgba(96,165,250,.7)}
.wf-node{position:relative;z-index:2;display:flex;flex-direction:column;align-items:center;gap:10px;width:190px}
.wf-dot{width:46px;height:46px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:24px;font-weight:800;
  background:#1e293b;border:2.5px solid rgba(148,163,184,.4);color:#94a3b8}
.wf-dot.on{background:linear-gradient(135deg,#22d3ee,#6366f1);border-color:#e0f2fe;color:#fff;box-shadow:0 0 22px rgba(56,189,248,.65)}
.wf-dot.done{background:linear-gradient(135deg,#10b981,#22c55e);border-color:#d1fae5;color:#fff;box-shadow:0 0 20px rgba(16,185,129,.55)}
.wf-node-lbl{font-size:25px;font-weight:700;color:#e2e8f0;white-space:nowrap}
.wf-chips{display:flex;gap:12px;justify-content:center}
.wf-chips span{padding:10px 22px;border-radius:999px;background:rgba(139,92,246,.16);border:1px solid rgba(192,132,252,.38);font-size:25px;font-weight:700;color:#e9d5ff}

/* ================= SCENE 4: MODEL PICKER & SLIDER ================= */
.slider-widget{margin-top:26px;padding:26px 32px;border-radius:30px;background:rgba(15,23,42,.86);border:1.5px solid rgba(56,189,248,.38);
  display:flex;flex-direction:column;gap:18px}
.slider-head{display:flex;justify-content:space-between;align-items:center;font-size:29px;font-weight:700;color:#e2e8f0}
#slider-level{padding:6px 20px;border-radius:999px;background:linear-gradient(135deg,#06b6d4,#10b981);color:#fff;font-size:27px;font-weight:800}
.slider-track{position:relative;height:34px;border-radius:999px;background:rgba(51,65,85,.72);overflow:hidden}
#slider-fill{position:absolute;left:0;top:0;bottom:0;border-radius:999px;background:linear-gradient(90deg,#3b82f6 0%,#06b6d4 52%,#10b981 100%);
  box-shadow:0 0 24px rgba(16,185,129,.55)}
#slider-thumb{position:absolute;top:-5px;width:44px;height:44px;border-radius:50%;background:#fff;box-shadow:0 4px 18px rgba(0,0,0,.45);border:3px solid #e0f2fe}
.slider-track-wrap{position:relative}
.bubble{position:absolute;border-radius:50%;background:rgba(255,255,255,.65);pointer-events:none}

/* ================= SCENE 5: QUOTA & PERMISSION ================= */
.s5-grid{margin-top:24px;flex:1;display:flex;flex-direction:column;gap:22px;min-height:0}
.quota-live-bar{padding:20px 28px;border-radius:28px;background:rgba(15,23,42,.86);border:1.5px solid rgba(56,189,248,.36);
  display:flex;align-items:center;justify-content:space-between;gap:24px}
.quota-ring-wrap{display:flex;align-items:center;gap:22px}
.quota-meta{display:flex;flex-direction:column;gap:6px}
.quota-meta b{font-size:32px;color:#fff}
.quota-meta span{font-size:25px;color:#94a3b8}
.quota-stats{display:flex;gap:16px}
.q-stat{padding:12px 22px;border-radius:20px;background:rgba(30,41,59,.85);border:1px solid rgba(148,163,184,.24);text-align:center}
.q-stat b{display:block;font-size:32px;color:#38bdf8}
.q-stat span{font-size:22px;color:#cbd5e1}
.perm-pills{display:flex;gap:14px;justify-content:space-between}
.p-chip{flex:1;text-align:center;padding:14px 10px;border-radius:20px;font-size:25px;font-weight:800;white-space:nowrap}
.p-orange{background:rgba(249,115,22,.18);border:1.5px solid rgba(251,146,60,.55);color:#fdba74}
.p-blue{background:rgba(59,130,246,.18);border:1.5px solid rgba(96,165,250,.55);color:#93c5fd}
.p-green{background:rgba(16,185,129,.18);border:1.5px solid rgba(52,211,153,.55);color:#6ee7b7}
.p-purple{background:rgba(168,85,247,.18);border:1.5px solid rgba(192,132,252,.55);color:#d8b4fe}

/* ================= SCENE 6: CAPSULES & AGENTS ================= */
.s6-stack{margin-top:26px;flex:1;display:flex;flex-direction:column;gap:24px;min-height:0}
.s6-stack .g-card{flex:1;min-height:0;display:flex;flex-direction:column}

/* ================= SCENE 7: FINALE CTA ================= */
#s7{justify-content:center;align-items:center;text-align:center}
.s7-logo-wrap{position:relative;width:196px;height:196px;display:flex;align-items:center;justify-content:center}
.s7-aura{position:absolute;inset:-34px;border-radius:64px;background:radial-gradient(circle,rgba(56,189,248,.42),rgba(168,85,247,.32),transparent 72%)}
.s7-logo{width:176px;height:176px;display:block;position:relative;z-index:2;filter:drop-shadow(0 20px 44px rgba(77,107,254,.55))}
.s7-title{margin:34px 0 0;font-size:94px;line-height:1.15;font-weight:800;letter-spacing:-.02em}
.s7-sub{margin:16px 0 0;font-size:36px;color:#cbd5e1;font-weight:500}
.s7-grid{margin-top:42px;display:grid;grid-template-columns:repeat(3,1fr);gap:16px;width:920px}
.s7-pill{padding:18px 16px;border-radius:24px;background:rgba(30,41,59,.78);border:1.5px solid rgba(148,163,184,.26);
  font-size:29px;font-weight:700;color:#f1f5f9}
.s7-term{margin-top:44px;width:968px;padding:24px 30px;border-radius:26px;background:rgba(9,13,26,.94);
  border:1.5px solid rgba(56,189,248,.48);box-shadow:0 24px 60px rgba(6,182,212,.22);text-align:left}
.s7-term-dots{display:flex;gap:10px;margin-bottom:16px}
.s7-term-dots i{width:14px;height:14px;border-radius:50%;display:block}
.s7-cmd{font-family:${MONO};font-size:22px;line-height:1.45;color:#7dd3fc;white-space:nowrap;min-height:36px}
.s7-cmd .prompt{color:#34d399;margin-right:10px;font-weight:700}
.s7-cursor{display:inline-block;width:12px;height:24px;background:#38bdf8;vertical-align:-4px;margin-left:4px}
.s7-cta{margin-top:44px;display:inline-flex;align-items:center;gap:14px;padding:22px 48px;border-radius:999px;
  background:linear-gradient(100deg,#06b6d4 0%,#4d6bfe 50%,#9333ea 100%);
  box-shadow:0 18px 46px rgba(77,107,254,.48);font-size:34px;font-weight:800;color:#fff}
.s7-foot{margin-top:24px;font-size:27px;color:#94a3b8;font-weight:600}
</style>
</head>
<body>
<div id="stage">
  <div class="bg-grid" id="bg-grid"></div>
  <div class="orb" id="orb1"></div>
  <div class="orb" id="orb2"></div>
  <div class="orb" id="orb3"></div>

  <div id="progress">
    <div class="seg"><div class="seg-fill" id="pf0"></div></div>
    <div class="seg"><div class="seg-fill" id="pf1"></div></div>
    <div class="seg"><div class="seg-fill" id="pf2"></div></div>
    <div class="seg"><div class="seg-fill" id="pf3"></div></div>
    <div class="seg"><div class="seg-fill" id="pf4"></div></div>
    <div class="seg"><div class="seg-fill" id="pf5"></div></div>
    <div class="seg"><div class="seg-fill" id="pf6"></div></div>
  </div>

  <!-- SCENE 1: 0.0 - 3.5s -->
  <section class="scene" id="s1">
    <div class="s1-logo-wrap" id="s1-logo-wrap">
      <div class="s1-ring" id="s1-ring"></div>
      <img class="s1-logo" src="${A.icon}" alt="DSH Visor">
    </div>
    <div class="s1-badge" id="s1-badge"><span class="dot dot-emerald"></span>DSH Visor v1.0 · MIT 开源插件</div>
    <h1 class="s1-title" id="s1-title">爆改 DSH！<br><span class="aurora-txt" id="s1-aurora">工作流 + 极光仪表</span></h1>
    <p class="s1-sub" id="s1-sub">一个开源包全搞定 · 装完重启即生效</p>
    <div class="s1-hero" id="s1-hero">
      <div class="s1-hero-inner g-card g-card--cyan" id="s1-hero-card">
        <div class="g-cap"><span><i class="dot dot-cyan"></i>输入区全景 · 暗夜实拍</span><small>DeepSeek Harness</small></div>
        <div class="g-view" style="background:#14161a">
          <img src="${A['hero-dark.png']}" style="transform:scale(1.32)" alt="hero">
          <div class="scan-beam" id="s1-beam"></div>
        </div>
      </div>
    </div>
    <div class="s1-pills" id="s1-pills">
      <span>⚡ 极光 TPS</span><span>🔀 ZCode 工作流</span><span>🎛️ 双栏模型</span><span>◔ GLM 双环</span>
    </div>
  </section>

  <!-- SCENE 2: 3.5 - 8.0s -->
  <section class="scene" id="s2">
    <div class="s-head" id="s2-head">
      <div class="s-chip"><span class="s-num">01</span><span>极光 TPS 状态条</span></div>
      <h2 class="s-h2">吐字超 300 tok/s，<br><span class="aurora-txt" id="s2-aurora">直接点亮流动极光</span></h2>
      <p class="s-sub">滚动速度 · 本轮花费 · 缓存命中 · 上下文红灯告警</p>
    </div>

    <div class="tps-live-box" id="s2-live">
      <div class="tps-live-top">
        <div id="tps-pill">
          <div id="tps-halo"></div>
          <span id="tps-num">62</span><span id="tps-unit">tok/s</span>
          <div class="tps-sparks" id="tps-sparks">
            <i class="spark" style="left:12%;top:8%"></i>
            <i class="spark" style="left:82%;top:10%"></i>
            <i class="spark" style="left:28%;bottom:4%"></i>
            <i class="spark" style="left:70%;bottom:6%"></i>
            <i class="spark" style="left:50%;top:-4%"></i>
          </div>
        </div>
      </div>
      <div class="tps-tier-row" id="s2-minis">
        <span class="tps-mini tps-mini-cost">¥ 本会话 ≈ ¥4.07</span>
        <span class="tps-mini tps-mini-cache">● 缓存命中 99.6%</span>
        <span class="tps-mini tps-mini-ctx">◐ 74% 红档提醒</span>
      </div>
    </div>

    <div class="tps-shots">
      <div class="g-card g-card--cyan" id="s2-c1">
        <div class="g-cap"><span><i class="dot dot-cyan"></i>浅色详细模式 · 334 tok/s 极光档</span><small>实时统计</small></div>
        <div class="g-view" style="background:#f7f8fa"><img id="s2-img1" src="${A['tps-hud-aurora.png']}" alt="aurora"></div>
      </div>
      <div class="g-card g-card--violet" id="s2-c2">
        <div class="g-cap"><span><i class="dot dot-violet"></i>深色简洁模式 · 74% 上下文红档脉冲</span><small>compact</small></div>
        <div class="g-view" style="background:#14161a"><img id="s2-img2" src="${A['tps-hud-compact.png']}" alt="compact"></div>
      </div>
    </div>
  </section>

  <!-- SCENE 3: 8.0 - 13.0s -->
  <section class="scene" id="s3">
    <div class="s-head" id="s3-head">
      <div class="s-chip"><span class="s-num">02</span><span>ZCode 风格工作流</span></div>
      <h2 class="s-h2">顺手的多智能体编排，<br><span class="aurora-txt" id="s3-aurora">一键保存带参复用</span></h2>
      <p class="s-sub" id="s3-sub">横向阶段轨 · 并行与回环连线 · 零消耗保存</p>
    </div>

    <div class="wf-stage">
      <!-- Sub A: Live stage rail + WorkflowRunCard -->
      <div class="wf-sub" id="s3-a">
        <div class="wf-rail-widget">
          <div class="wf-rail-nodes">
            <div class="wf-track-bg"></div>
            <div class="wf-track-lit" id="wf-lit" style="width:0%"></div>
            <div class="wf-node"><div class="wf-dot" id="wn0">1</div><span class="wf-node-lbl">静态门禁</span></div>
            <div class="wf-node"><div class="wf-dot" id="wn1">2</div><span class="wf-node-lbl">并发安全审查</span></div>
            <div class="wf-node"><div class="wf-dot" id="wn2">3</div><span class="wf-node-lbl">性能检查</span></div>
            <div class="wf-node"><div class="wf-dot" id="wn3">✓</div><span class="wf-node-lbl">一键保存</span></div>
          </div>
          <div class="wf-chips">
            <span>横向阶段轨</span><span>并行 / 回环 SVG 弧线</span><span>聚合子会话 Token</span>
          </div>
        </div>
        <div class="g-card g-card--violet" style="height:640px;flex:0 0 auto;display:flex;flex-direction:column" id="s3-card-wrap">
          <div class="g-cap"><span><i class="dot dot-violet"></i>对话内工作流运行卡 · release-audit</span><small>零消耗保存</small></div>
          <div class="g-view" style="background:#14161a">
            <img id="s3-card-img" src="${A['workflow-card-dark.png']}" alt="wf-card">
            <div class="scan-beam" id="s3-beam"></div>
          </div>
        </div>
        <div class="quota-live-bar" style="border-color:rgba(168,85,247,.38);padding:22px 30px">
          <div class="quota-meta"><b>跑顺手了直接存成工作流</b><span>支持 .dwf.js / .dwf.ts · 项目级 &amp; 全局级复用</span></div>
          <div class="q-stat" style="border-color:rgba(192,132,252,.4)"><b style="color:#c084fc">0 tok</b><span>保存消耗</span></div>
        </div>
      </div>

      <!-- Sub B: Hub + Right Timeline Drawer -->
      <div class="wf-sub" id="s3-b" style="opacity:0">
        <div class="g-card g-card--violet" style="flex:1;min-height:0;display:flex;flex-direction:column" id="s3-hub">
          <div class="g-cap"><span><i class="dot dot-violet"></i>已保存工作流中心 · 全局置顶 + 项目分组</span><small>/workflow</small></div>
          <div class="g-view" style="background:#14161a"><img id="s3-hub-img" src="${A['workflow-hub-dark.png']}" alt="wf-hub"></div>
        </div>
        <div class="g-card g-card--cyan" style="flex:1;min-height:0;display:flex;flex-direction:column" id="s3-drawer">
          <div class="g-cap"><span><i class="dot dot-cyan"></i>右侧时间线抽屉 · 实时日志与就地中止</span><small>胶囊直达</small></div>
          <div class="g-view" style="background:#f7f8fa"><img id="s3-drawer-img" src="${A['workflow-drawer-light.png']}" alt="wf-drawer"></div>
        </div>
      </div>
    </div>
  </section>

  <!-- SCENE 4: 13.0 - 16.8s -->
  <section class="scene" id="s4">
    <div class="s-head" id="s4-head">
      <div class="s-chip"><span class="s-num">03</span><span>双栏模型与思考滑杆</span></div>
      <h2 class="s-h2">切模型面板纹丝不动，<br><span class="aurora-txt" id="s4-aurora">拉满自带流动气泡</span></h2>
      <p class="s-sub">左挑服务商、右选模型，底栏直拖思考强度与团队开关</p>
    </div>

    <div class="slider-widget" id="s4-slider">
      <div class="slider-head">
        <span>推理 / 思考强度滑杆</span>
        <span id="slider-level">Medium</span>
      </div>
      <div class="slider-track-wrap">
        <div class="slider-track">
          <div id="slider-fill" style="width:45%"></div>
          <i class="bubble" id="b0" style="width:10px;height:10px;left:18%"></i>
          <i class="bubble" id="b1" style="width:8px;height:8px;left:36%"></i>
          <i class="bubble" id="b2" style="width:12px;height:12px;left:58%"></i>
          <i class="bubble" id="b3" style="width:9px;height:9px;left:76%"></i>
        </div>
        <div id="slider-thumb" style="left:calc(45% - 22px)"></div>
      </div>
    </div>

    <div class="tps-shots">
      <div class="g-card g-card--cyan" id="s4-c1">
        <div class="g-cap"><span><i class="dot dot-cyan"></i>浅色主题 · 双栏模型面板</span><small>GLM-5.4 Max</small></div>
        <div class="g-view" style="background:#f7f8fa"><img id="s4-img1" src="${A['model-picker-light.png']}" alt="mp-light"></div>
      </div>
      <div class="g-card g-card--emerald" id="s4-c2">
        <div class="g-cap"><span><i class="dot dot-emerald"></i>深色主题 · 自动跟随 DSH</span><small>不抖动</small></div>
        <div class="g-view" style="background:#14161a"><img id="s4-img2" src="${A['model-picker-dark.png']}" alt="mp-dark"></div>
      </div>
    </div>
  </section>

  <!-- SCENE 5: 16.8 - 20.4s -->
  <section class="scene" id="s5">
    <div class="s-head" id="s5-head">
      <div class="s-chip"><span class="s-num">04</span><span>GLM 额度双环 &amp; 四色权限</span></div>
      <h2 class="s-h2">余量与高权限，<br><span class="aurora-txt" id="s5-aurora">余光一眼就看清</span></h2>
      <p class="s-sub">5 小时 &amp; 每周同心双环自动亮起 · 四档权限按色警觉</p>
    </div>

    <div class="s5-grid">
      <div class="quota-live-bar" id="s5-qbar">
        <div class="quota-ring-wrap">
          <svg width="96" height="96" viewBox="0 0 96 96">
            <circle cx="48" cy="48" r="38" fill="none" stroke="rgba(148,163,184,.22)" stroke-width="9"/>
            <circle id="q-outer" cx="48" cy="48" r="38" fill="none" stroke="#38bdf8" stroke-width="9" stroke-linecap="round" stroke-dasharray="238.76" stroke-dashoffset="238.76" transform="rotate(-90 48 48)"/>
            <circle cx="48" cy="48" r="22" fill="none" stroke="rgba(251,191,36,.18)" stroke-width="8"/>
            <circle id="q-inner" cx="48" cy="48" r="22" fill="none" stroke="#fbbf24" stroke-width="8" stroke-linecap="round" stroke-dasharray="138.23" stroke-dashoffset="138.23" transform="rotate(-90 48 48)"/>
          </svg>
          <div class="quota-meta"><b>GLM Coding Plan</b><span>悬停看明细与重置倒计时</span></div>
        </div>
        <div class="quota-stats">
          <div class="q-stat"><b id="q-5h">0%</b><span>5 小时</span></div>
          <div class="q-stat"><b id="q-wk" style="color:#fbbf24">0%</b><span>每周</span></div>
        </div>
      </div>

      <div class="g-card g-card--cyan" style="flex:1.12;min-height:0;display:flex;flex-direction:column" id="s5-c1">
        <div class="g-cap"><span><i class="dot dot-cyan"></i>GLM 额度双环实拍</span><small>其他模型自动隐藏</small></div>
        <div class="g-view" style="background:#14161a"><img id="s5-img1" src="${A['quota-ring-dark.png']}" alt="quota"></div>
      </div>

      <div class="perm-pills" id="s5-perms">
        <span class="p-chip p-orange">完全权限</span>
        <span class="p-chip p-blue">工作区修改</span>
        <span class="p-chip p-green">仅可查看</span>
        <span class="p-chip p-purple">自动审查</span>
      </div>

      <div class="g-card g-card--violet" style="flex:0.95;min-height:0;display:flex;flex-direction:column" id="s5-c2">
        <div class="g-cap"><span><i class="dot dot-amber"></i>四档权限模式配色</span><small>高权限一眼察觉</small></div>
        <div class="g-view" style="background:#f7f8fa"><img id="s5-img2" src="${A['permission-modes-light.png']}" alt="perm"></div>
      </div>
    </div>
  </section>

  <!-- SCENE 6: 20.4 - 24.0s -->
  <section class="scene" id="s6">
    <div class="s-head" id="s6-head">
      <div class="s-chip"><span class="s-num">05</span><span>状态胶囊 &amp; 萌脸子智能体</span></div>
      <h2 class="s-h2">谁在跑、用啥模型，<br><span class="aurora-txt" id="s6-aurora">跑完汇总也不消失</span></h2>
      <p class="s-sub">每个子智能体专属颜色与小脸 · 点开随时停止或看会话</p>
    </div>

    <div class="s6-stack">
      <div class="g-card g-card--cyan" id="s6-c1">
        <div class="g-cap"><span><i class="dot dot-cyan"></i>实时状态胶囊 &amp; 活动名册</span><small>处理中 2/5 · 活跃中 2</small></div>
        <div class="g-view" style="background:#f7f8fa"><img id="s6-img1" src="${A['capsule-live.png']}" alt="capsule"></div>
      </div>
      <div class="g-card g-card--violet" id="s6-c2">
        <div class="g-cap"><span><i class="dot dot-violet"></i>对话内子智能体实时调用卡</span><small>运行中 / 已完成 / 异常</small></div>
        <div class="g-view" style="background:#f7f8fa"><img id="s6-img2" src="${A['tool-cards.png']}" alt="cards"></div>
      </div>
    </div>
  </section>

  <!-- SCENE 7: 24.0 - 28.0s -->
  <section class="scene" id="s7">
    <div class="s7-logo-wrap" id="s7-logo-wrap">
      <div class="s7-aura" id="s7-aura"></div>
      <img class="s7-logo" src="${A.icon}" alt="DSH Visor">
    </div>
    <h1 class="s7-title" id="s7-title">DSH <span class="aurora-txt" id="s7-aurora">Visor v1.0</span></h1>
    <p class="s7-sub" id="s7-sub">DeepSeek Harness 一体化仪表盘与工作流</p>

    <div class="s7-grid" id="s7-grid">
      <div class="s7-pill">⚡ 极光 TPS</div>
      <div class="s7-pill">🔀 ZCode 工作流</div>
      <div class="s7-pill">🎛️ 双栏模型</div>
      <div class="s7-pill">◔ GLM 双环</div>
      <div class="s7-pill">🤖 子智能体</div>
      <div class="s7-pill">🛡️ 四色权限</div>
    </div>

    <div class="s7-term" id="s7-term">
      <div class="s7-term-dots">
        <i style="background:#f87171"></i><i style="background:#fbbf24"></i><i style="background:#34d399"></i>
      </div>
      <div class="s7-cmd"><span class="prompt">$</span><span id="s7-typed"></span><span class="s7-cursor" id="s7-cursor"></span></div>
    </div>

    <div class="s7-cta" id="s7-cta">MIT 开源免费 · GitHub 点个 Star ⭐</div>
    <div class="s7-foot" id="s7-foot">github.com/DanMo661/dsh-visor · DSH 0.2.2 ~ 0.3.x</div>
  </section>
</div>

<script>
(() => {
  const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, p) => a + (b - a) * p;
  const inv = (t, a, b) => clamp((t - a) / (b - a));
  const easeOutExpo = (x) => (x >= 1 ? 1 : 1 - Math.pow(2, -10 * clamp(x)));
  const easeOutCubic = (x) => 1 - Math.pow(1 - clamp(x), 3);
  const easeOutBack = (x) => { const c = 1.45; const p = clamp(x) - 1; return 1 + (c + 1) * p * p * p + c * p * p; };
  const easeInOut = (x) => { const p = clamp(x); return p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2; };

  const SCENES = [
    { id: 's1', start: 0.0,  end: 3.5 },
    { id: 's2', start: 3.5,  end: 8.0 },
    { id: 's3', start: 8.0,  end: 13.0 },
    { id: 's4', start: 13.0, end: 16.8 },
    { id: 's5', start: 16.8, end: 20.4 },
    { id: 's6', start: 20.4, end: 24.0 },
    { id: 's7', start: 24.0, end: 28.0 },
  ];
  const CMD_STR = 'dsh plugin --profile desktop add github:DanMo661/dsh-visor';

  const $ = (id) => document.getElementById(id);

  function setFadeUp(el, p, dist = 42, scaleFrom = 0.96) {
    const e = easeOutCubic(p);
    el.style.opacity = e.toFixed(4);
    el.style.transform = 'translate3d(0,' + ((1 - e) * dist).toFixed(1) + 'px,0) scale(' + lerp(scaleFrom, 1, e).toFixed(4) + ')';
  }

  function sceneAlpha(t, s, e, isFirst, isLast) {
    const fadeIn = isFirst ? 0.25 : 0.34;
    const fadeOut = isLast ? 0.01 : 0.30;
    if (t < s - 0.05 || t > e + 0.05) return 0;
    const aIn = inv(t, s, s + fadeIn);
    const aOut = isLast ? 1 : 1 - inv(t, e - fadeOut, e);
    return clamp(Math.min(easeOutCubic(aIn), easeOutCubic(aOut)));
  }

  window.__render = function(t) {
    // 1. Ambient aurora & grid drift
    $('bg-grid').style.transform = 'translate3d(' + (Math.sin(t * 0.25) * 18).toFixed(1) + 'px,' + ((-t * 10) % 32).toFixed(1) + 'px,0)';
    $('orb1').style.transform = 'translate3d(' + (Math.sin(t * 0.42) * 75).toFixed(1) + 'px,' + (Math.cos(t * 0.31) * 60).toFixed(1) + 'px,0)';
    $('orb2').style.transform = 'translate3d(' + (Math.cos(t * 0.36) * 80).toFixed(1) + 'px,' + (Math.sin(t * 0.28) * 65).toFixed(1) + 'px,0)';
    $('orb3').style.transform = 'translate3d(' + (Math.sin(t * 0.24 + 1) * 60).toFixed(1) + 'px,' + (Math.cos(t * 0.38) * 55).toFixed(1) + 'px,0)';

    // Shimmering aurora gradient text offset
    const gradPos = ((t * 55) % 200).toFixed(1) + '% 50%';
    for (const id of ['s1-aurora', 's2-aurora', 's3-aurora', 's4-aurora', 's5-aurora', 's6-aurora', 's7-aurora']) {
      $(id).style.backgroundPosition = gradPos;
    }

    // Top progress segments
    SCENES.forEach((sc, idx) => {
      const p = clamp((t - sc.start) / (sc.end - sc.start));
      $('pf' + idx).style.width = (p * 100).toFixed(2) + '%';
      const el = $(sc.id);
      const a = sceneAlpha(t, sc.start, sc.end, idx === 0, idx === SCENES.length - 1);
      el.style.opacity = a.toFixed(4);
      el.style.display = a > 0.002 ? 'flex' : 'none';
    });

    // ---- SCENE 1 (0.0 - 3.5s) ----
    if (t <= 3.6) {
      const lp = easeOutBack(inv(t, 0.05, 0.72));
      $('s1-logo-wrap').style.opacity = clamp(inv(t, 0.02, 0.35)).toFixed(3);
      $('s1-logo-wrap').style.transform = 'scale(' + lerp(0.55, 1, lp).toFixed(4) + ')';
      const rp = inv(t, 0.12, 1.35);
      $('s1-ring').style.transform = 'scale(' + lerp(0.85, 1.55, easeOutCubic(rp)).toFixed(3) + ')';
      $('s1-ring').style.opacity = ((1 - rp) * 0.75).toFixed(3);

      setFadeUp($('s1-badge'), inv(t, 0.30, 0.85), 26, 0.94);
      setFadeUp($('s1-title'), inv(t, 0.45, 1.15), 42, 0.94);
      setFadeUp($('s1-sub'), inv(t, 0.75, 1.35), 28, 0.97);

      const hp = easeOutExpo(inv(t, 0.95, 1.95));
      $('s1-hero-card').style.opacity = clamp(inv(t, 0.95, 1.45)).toFixed(3);
      $('s1-hero-card').style.transform = 'translate3d(0,' + ((1 - hp) * 90).toFixed(1) + 'px,0) rotateX(' + ((1 - hp) * 14).toFixed(2) + 'deg) scale(' + lerp(0.92, 1.0 + inv(t, 1.8, 3.5) * 0.025, hp).toFixed(4) + ')';
      $('s1-beam').style.left = lerp(-240, 1120, easeInOut(inv(t, 1.55, 3.05))).toFixed(1) + 'px';

      setFadeUp($('s1-pills'), inv(t, 1.35, 2.05), 30, 0.95);
    }

    // ---- SCENE 2 (3.5 - 8.0s): Live TPS Counter -> Aurora ----
    if (t >= 3.4 && t <= 8.1) {
      const lt = t - 3.5;
      setFadeUp($('s2-head'), inv(lt, 0.0, 0.55), 34, 0.97);
      setFadeUp($('s2-live'), inv(lt, 0.15, 0.75), 36, 0.96);

      // Animated TPS value 62 -> 334 (crosses 300 right around t=5.40s / lt=1.90s!)
      const pCount = easeInOut(inv(lt, 0.30, 2.35));
      const tps = Math.round(lerp(62, 334, pCount));
      $('tps-num').textContent = String(tps);

      const pill = $('tps-pill');
      const halo = $('tps-halo');
      const sparks = $('tps-sparks');
      if (tps < 70) {
        pill.style.background = 'linear-gradient(135deg,#dc2626,#ef4444)';
        pill.style.boxShadow = '0 10px 30px rgba(239,68,68,.38)';
      } else if (tps < 120) {
        pill.style.background = 'linear-gradient(135deg,#d97706,#f59e0b)';
        pill.style.boxShadow = '0 10px 30px rgba(245,158,11,.38)';
      } else if (tps < 180) {
        pill.style.background = 'linear-gradient(135deg,#059669,#10b981)';
        pill.style.boxShadow = '0 10px 30px rgba(16,185,129,.40)';
      } else if (tps < 250) {
        pill.style.background = 'linear-gradient(135deg,#2563eb,#3b82f6)';
        pill.style.boxShadow = '0 10px 30px rgba(59,130,246,.44)';
      } else if (tps <= 300) {
        pill.style.background = 'linear-gradient(135deg,#7c3aed,#a855f7)';
        pill.style.boxShadow = '0 12px 34px rgba(168,85,247,.48)';
      } else {
        const shift = ((lt * 130) % 200).toFixed(1);
        pill.style.background = 'linear-gradient(100deg,#06b6d4 0%,#3b82f6 30%,#8b5cf6 62%,#ec4899 88%,#06b6d4 100%)';
        pill.style.backgroundSize = '220% 100%';
        pill.style.backgroundPosition = shift + '% 50%';
        pill.style.boxShadow = '0 0 46px rgba(56,189,248,.65),0 0 80px rgba(168,85,247,.48)';
      }
      const ultraP = inv(lt, 1.88, 2.75);
      if (tps > 300) {
        const pop = 1 + Math.sin(clamp(inv(lt, 1.88, 2.30)) * Math.PI) * 0.08;
        pill.style.transform = 'scale(' + pop.toFixed(4) + ')';
        halo.style.opacity = ((1 - ultraP) * 0.9).toFixed(3);
        halo.style.transform = 'scale(' + lerp(1.0, 1.38, easeOutCubic(ultraP)).toFixed(3) + ')';
        sparks.style.opacity = '1';
        [...sparks.children].forEach((sp, k) => {
          const ph = (lt * 4.2 + k * 1.3) % (Math.PI * 2);
          sp.style.opacity = (0.35 + 0.65 * Math.abs(Math.sin(ph))).toFixed(3);
          sp.style.transform = 'scale(' + (0.65 + 0.55 * Math.sin(ph)).toFixed(3) + ')';
        });
      } else {
        pill.style.transform = 'scale(1)';
        halo.style.opacity = '0';
        sparks.style.opacity = '0';
      }

      setFadeUp($('s2-minis'), inv(lt, 0.55, 1.15), 20, 0.96);
      setFadeUp($('s2-c1'), inv(lt, 0.45, 1.15), 48, 0.95);
      setFadeUp($('s2-c2'), inv(lt, 0.85, 1.55), 48, 0.95);
      $('s2-img1').style.transform = 'scale(' + lerp(1.30, 1.37, inv(lt, 0.4, 4.4)).toFixed(4) + ')';
      $('s2-img2').style.transform = 'scale(' + lerp(1.30, 1.37, inv(lt, 0.8, 4.4)).toFixed(4) + ')';
    }

    // ---- SCENE 3 (8.0 - 13.0s): Workflows (RunCard -> Hub + Drawer) ----
    if (t >= 7.9 && t <= 13.1) {
      const lt = t - 8.0;
      setFadeUp($('s3-head'), inv(lt, 0.0, 0.55), 34, 0.97);

      // Sub A visible 0..2.65s, crossfade to Sub B 2.45..5.0s
      const aOut = 1 - easeInOut(inv(lt, 2.35, 2.85));
      const bIn = easeInOut(inv(lt, 2.45, 3.00));
      $('s3-a').style.opacity = aOut.toFixed(4);
      $('s3-a').style.transform = 'translate3d(' + (-(1 - aOut) * 60).toFixed(1) + 'px,0,0)';
      $('s3-b').style.opacity = bIn.toFixed(4);
      $('s3-b').style.transform = 'translate3d(' + ((1 - bIn) * 60).toFixed(1) + 'px,0,0)';

      // Live stage rail progression on Sub A
      const railP = easeInOut(inv(lt, 0.25, 2.10));
      $('wf-lit').style.width = (railP * 76).toFixed(2) + '%';
      const thresholds = [0.05, 0.34, 0.64, 0.90];
      thresholds.forEach((th, idx) => {
        const dot = $('wn' + idx);
        dot.className = 'wf-dot' + (railP >= th + 0.18 || (idx === 3 && railP >= 0.92) ? ' done' : railP >= th ? ' on' : '');
      });
      $('s3-card-img').style.transform = 'scale(' + lerp(1.01, 1.05, inv(lt, 0.1, 2.5)).toFixed(4) + ')';
      $('s3-beam').style.left = lerp(-220, 1100, easeInOut(inv(lt, 0.45, 2.15))).toFixed(1) + 'px';

      // Sub B subtitle + subtle Ken Burns
      $('s3-sub').textContent = lt < 2.6 ? '横向阶段轨 · 并行与回环连线 · 零消耗保存' : '工作流中心全局置顶 · 胶囊直达右侧时间线抽屉';
      $('s3-hub-img').style.transform = 'scale(' + lerp(1.04, 1.10, inv(lt, 2.5, 4.9)).toFixed(4) + ')';
      $('s3-drawer-img').style.transform = 'scale(' + lerp(1.02, 1.08, inv(lt, 2.6, 4.9)).toFixed(4) + ')';
    }

    // ---- SCENE 4 (13.0 - 16.8s): Model Picker & Effort Slider ----
    if (t >= 12.9 && t <= 16.9) {
      const lt = t - 13.0;
      setFadeUp($('s4-head'), inv(lt, 0.0, 0.50), 34, 0.97);
      setFadeUp($('s4-slider'), inv(lt, 0.12, 0.65), 32, 0.96);

      const sp = easeInOut(inv(lt, 0.40, 2.15));
      const pct = lerp(24, 100, sp);
      $('slider-fill').style.width = pct.toFixed(2) + '%';
      $('slider-thumb').style.left = 'calc(' + pct.toFixed(2) + '% - ' + lerp(22, 40, sp).toFixed(1) + 'px)';
      const lbl = pct < 42 ? 'Low' : pct < 68 ? 'Medium' : pct < 92 ? 'High' : 'Max ✨';
      $('slider-level').textContent = lbl;

      // Floating animated bubbles inside slider track
      for (let i = 0; i < 4; i += 1) {
        const b = $('b' + i);
        const bp = ((lt * 1.4 + i * 0.27) % 1);
        b.style.bottom = (bp * 28).toFixed(1) + 'px';
        b.style.opacity = (pct > 60 ? Math.sin(bp * Math.PI) * 0.85 : 0).toFixed(3);
      }

      setFadeUp($('s4-c1'), inv(lt, 0.35, 1.00), 46, 0.95);
      setFadeUp($('s4-c2'), inv(lt, 0.65, 1.30), 46, 0.95);
      $('s4-img1').style.transform = 'scale(' + lerp(1.10, 1.17, inv(lt, 0.3, 3.7)).toFixed(4) + ')';
      $('s4-img2').style.transform = 'scale(' + lerp(1.10, 1.17, inv(lt, 0.6, 3.7)).toFixed(4) + ')';
    }

    // ---- SCENE 5 (16.8 - 20.4s): Quota Dual-Ring & Permissions ----
    if (t >= 16.7 && t <= 20.5) {
      const lt = t - 16.8;
      setFadeUp($('s5-head'), inv(lt, 0.0, 0.50), 34, 0.97);
      setFadeUp($('s5-qbar'), inv(lt, 0.12, 0.65), 30, 0.96);

      const qp = easeOutExpo(inv(lt, 0.30, 1.85));
      $('q-outer').setAttribute('stroke-dashoffset', (238.76 * (1 - 0.34 * qp)).toFixed(2));
      $('q-inner').setAttribute('stroke-dashoffset', (138.23 * (1 - 0.12 * qp)).toFixed(2));
      $('q-5h').textContent = Math.round(34 * qp) + '%';
      $('q-wk').textContent = Math.round(12 * qp) + '%';

      setFadeUp($('s5-c1'), inv(lt, 0.28, 0.90), 40, 0.96);
      $('s5-img1').style.transform = 'scale(' + lerp(1.02, 1.06, inv(lt, 0.3, 3.5)).toFixed(4) + ') translateY(1%)';

      const pChips = [...$('s5-perms').children];
      pChips.forEach((chip, idx) => {
        setFadeUp(chip, inv(lt, 0.65 + idx * 0.12, 1.15 + idx * 0.12), 20, 0.90);
      });
      setFadeUp($('s5-c2'), inv(lt, 0.78, 1.38), 40, 0.96);
      $('s5-img2').style.transform = 'scale(' + lerp(1.32, 1.40, inv(lt, 0.8, 3.5)).toFixed(4) + ')';
    }

    // ---- SCENE 6 (20.4 - 24.0s): Capsules & Cute Subagent Cards ----
    if (t >= 20.3 && t <= 24.1) {
      const lt = t - 20.4;
      setFadeUp($('s6-head'), inv(lt, 0.0, 0.50), 34, 0.97);
      setFadeUp($('s6-c1'), inv(lt, 0.22, 0.85), 48, 0.95);
      setFadeUp($('s6-c2'), inv(lt, 0.55, 1.20), 48, 0.95);
      $('s6-img1').style.transform = 'scale(' + lerp(1.14, 1.21, inv(lt, 0.2, 3.5)).toFixed(4) + ')';
      $('s6-img2').style.transform = 'scale(' + lerp(1.20, 1.28, inv(lt, 0.5, 3.5)).toFixed(4) + ')';
    }

    // ---- SCENE 7 (24.0 - 28.0s): Finale CTA ----
    if (t >= 23.9) {
      const lt = t - 24.0;
      const lp = easeOutBack(inv(lt, 0.05, 0.70));
      $('s7-logo-wrap').style.opacity = clamp(inv(lt, 0.02, 0.35)).toFixed(3);
      $('s7-logo-wrap').style.transform = 'scale(' + lerp(0.65, 1, lp).toFixed(4) + ') translate3d(0,' + (Math.sin(lt * 2.4) * 6).toFixed(1) + 'px,0)';
      $('s7-aura').style.transform = 'scale(' + (1 + Math.sin(lt * 2.8) * 0.08).toFixed(3) + ')';

      setFadeUp($('s7-title'), inv(lt, 0.25, 0.85), 34, 0.95);
      setFadeUp($('s7-sub'), inv(lt, 0.42, 0.98), 26, 0.96);

      const gridPills = [...$('s7-grid').children];
      gridPills.forEach((el, idx) => {
        setFadeUp(el, inv(lt, 0.55 + idx * 0.08, 1.05 + idx * 0.08), 24, 0.90);
      });

      setFadeUp($('s7-term'), inv(lt, 0.85, 1.40), 34, 0.96);
      const typedN = Math.round(CMD_STR.length * clamp(inv(lt, 1.10, 2.75)));
      $('s7-typed').textContent = CMD_STR.slice(0, typedN);
      $('s7-cursor').style.opacity = Math.floor(lt * 3.5) % 2 === 0 ? '1' : '0.15';

      setFadeUp($('s7-cta'), inv(lt, 1.30, 1.95), 30, 0.92);
      setFadeUp($('s7-foot'), inv(lt, 1.55, 2.15), 20, 0.97);
    }
  };
})();
</script>
</body>
</html>`;
}

async function main() {
  const args = process.argv.slice(2);
  const keyframesOnly = args.includes('--keyframes');
  const outIdx = args.indexOf('--out');
  const outFile = outIdx > -1 && args[outIdx + 1]
    ? path.resolve(args[outIdx + 1])
    : path.join(__dirname, 'DSH-Visor-v1.0-宣传视频.mp4');

  const assets = loadAssets();
  const html = buildHtml(assets);

  const page = await open('shots', { scale: 1 });
  try {
    await page.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
    await page.send('Page.navigate', { url: 'about:blank' });
    await page.evaluate(`(() => { document.open(); document.write(${JSON.stringify(html)}); document.close(); return true; })()`);
    await page.evaluate(`(async () => {
      await document.fonts.ready;
      await Promise.all([...document.querySelectorAll('img')].map((img) => img.decode().catch(() => null)));
      return true;
    })()`);

    if (keyframesOnly) {
      const kfDir = args.includes('--kf-dir')
        ? path.resolve(args[args.indexOf('--kf-dir') + 1])
        : path.join(__dirname, 'keyframes');
      fs.mkdirSync(kfDir, { recursive: true });
      const points = [
        ['kf-01-hook.png', 2.4],
        ['kf-02-aurora.png', 6.2],
        ['kf-03-wf-card.png', 9.9],
        ['kf-04-wf-hub.png', 12.1],
        ['kf-05-model.png', 15.6],
        ['kf-06-quota-perm.png', 19.2],
        ['kf-07-capsules.png', 22.8],
        ['kf-08-finale.png', 27.1],
      ];
      for (const [name, t] of points) {
        await page.evaluate(`window.__render(${t}); true`);
        const { data } = await page.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: W, height: H, scale: 1 } });
        const dest = path.join(kfDir, name);
        fs.writeFileSync(dest, Buffer.from(data, 'base64'));
        console.log(`keyframe ${name} @ t=${t}s`);
      }
      return;
    }

    // 1. Ensure fresh soundtrack.wav
    const wavPath = path.join(__dirname, 'soundtrack.wav');
    if (!fs.existsSync(wavPath)) {
      execFileSync(findPython(), [path.join(__dirname, 'audio.py'), wavPath], { stdio: 'inherit' });
    }

    // 2. Spawn FFmpeg piping MJPEG frames -> H.264 yuv420p + AAC 192k
    const ffmpeg = findFfmpeg();
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    const ff = spawn(ffmpeg, [
      '-y',
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      '-framerate', String(FPS),
      '-i', 'pipe:0',
      '-i', wavPath,
      '-c:v', 'libx264',
      '-preset', 'medium',
      '-crf', '17',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '192k',
      '-shortest',
      '-movflags', '+faststart',
      outFile,
    ], { stdio: ['pipe', 'ignore', 'pipe'] });

    let ffErr = '';
    ff.stderr.on('data', (chunk) => { ffErr += chunk.toString(); });
    const ffDone = new Promise((resolve, reject) => {
      ff.on('error', reject);
      ff.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}:\n${ffErr.slice(-800)}`))));
    });

    const tStart = Date.now();
    for (let f = 0; f < TOTAL_FRAMES; f += 1) {
      const t = f / FPS;
      await page.evaluate(`window.__render(${t.toFixed(4)}); true`);
      const { data } = await page.send('Page.captureScreenshot', {
        format: 'jpeg',
        quality: 95,
        clip: { x: 0, y: 0, width: W, height: H, scale: 1 },
      });
      const buf = Buffer.from(data, 'base64');
      if (!ff.stdin.write(buf)) {
        await new Promise((resolve) => ff.stdin.once('drain', resolve));
      }
      if ((f + 1) % 120 === 0 || f === TOTAL_FRAMES - 1) {
        const sec = ((Date.now() - tStart) / 1000).toFixed(1);
        console.log(`rendered ${f + 1}/${TOTAL_FRAMES} frames (${sec}s)`);
      }
    }
    ff.stdin.end();
    await ffDone;
    const sizeMB = (fs.statSync(outFile).size / (1024 * 1024)).toFixed(2);
    console.log(`\nDONE: ${outFile} (${sizeMB} MB, ${W}x${H} @ ${FPS}fps, ${DURATION}s)`);
  } finally {
    await page.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
