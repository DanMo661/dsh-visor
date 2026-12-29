<div align="center">

<img src="icon.svg" width="84" height="84" alt="DSH Visor" />

# DSH Visor

**Aurora Cockpit HUD & ZCode-Style Workflow Workbench for DeepSeek Harness**

Everything you keep glancing at while coding in DeepSeek Harness—live decode speed, multi-provider session cost, context pressure, subagent roster, GLM quota, and reusable multi-agent workflows—packed into one zero-dependency, theme-native plugin.

[![CI](https://github.com/DanMo661/dsh-visor/actions/workflows/ci.yml/badge.svg)](https://github.com/DanMo661/dsh-visor/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-visor?style=flat-square&color=CB3837&logo=npm)](https://www.npmjs.com/package/dsh-visor)
[![npm downloads](https://img.shields.io/npm/dm/dsh-visor?style=flat-square&color=0EA5E9)](https://www.npmjs.com/package/dsh-visor)
[![Version](https://img.shields.io/badge/version-1.1.0-4D6BFE?style=flat-square)](CHANGELOG.md)
[![Stars](https://img.shields.io/github/stars/DanMo661/dsh-visor?style=flat-square&color=F59E0B)](https://github.com/DanMo661/dsh-visor/stargazers)
[![License](https://img.shields.io/badge/license-MIT-22C55E?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/DeepSeek%20Harness-0.2.2%20~%200.3.x-6366F1?style=flat-square)](#notes)

[简体中文](README.md) · **English** · [Live Showcase](https://danmo661.github.io/dsh-visor/) · [Changelog](CHANGELOG.md) · [Discussions](https://github.com/DanMo661/dsh-visor/discussions)

<br />

<img src="assets/hero-showcase.png" width="100%" alt="DSH Visor overview: Aurora Telemetry HUD and ZCode-style workflow run card" />

</div>

### 30-Second Install

- **CLI (npm)**: `dsh plugin --profile desktop add dsh-visor` (or `dsh-visor@1.1.0` within 24h of a new release)
- **Ask your DSH agent**: `Please install dsh-visor with plugin_manager install_bundle`
- **GUI / Marketplace**: Search `dsh-visor` in `dsh-market`, or paste `dsh-visor` / `https://github.com/DanMo661/dsh-visor` in Plugin manager (see [Install & Upgrade](#install--upgrade))

<details>
<summary>View standalone light &amp; dark composer screenshots</summary>
<br />
<div align="center">
  <img src="assets/hero-light.png" width="49%" alt="DSH Visor composer overview in light theme" />
  <img src="assets/hero-dark.png" width="49%" alt="DSH Visor composer overview in dark theme" />
</div>
</details>

---

When coding day-to-day in DeepSeek Harness, you end up checking the same handful of things over and over: decode speed, rough session cost, context headroom, which subagents are running, GLM quota remaining, and how to rerun a solid multi-agent workflow without re-prompting from scratch. **DSH Visor** packs all of it into one zero-dependency plugin with per-module toggles inside **Visor Settings**.

| Module | What it does |
| :--- | :--- |
| [**Aurora Telemetry Strip & Popovers**](#aurora-telemetry-strip) | Live rolling decode speed (>300 tok/s aurora effect), 10+ provider segmented cost ledger, TPS sparkline, cache hit, and context alerts |
| [**ZCode-Style Workflows**](#zcode-style-workflows) | Save orchestrations as files, rerun with args, pin favorites, start from 3 built-in templates, diff runs, export reports, and inspect runs in a slide-over drawer |
| [**Model Picker & Effort Slider**](#model-picker--effort-slider) | Two-pane provider/model menu with thought-effort slider and agent-team toggle—zero layout jump while switching |
| [**GLM Quota Rings**](#glm-quota-rings) | Concentric 5-hour and weekly rings appear automatically on GLM Coding Plan routes, with hover breakdown, reset timers, and burn-rate ETA |
| [**Status Capsules & Subagent Cards**](#status-capsules--subagent-cards) | Live active roster with inline tokens/cost, in-place stop, one-click failed-error copy, persistent done summary, and color-matched timeline cards |
| [**Colored Permissions & Visor Settings**](#colored-permission-modes) | Four distinct permission colors plus a built-in Settings modal for module toggles, currency/FX/price overrides, thresholds, and motion control |

---

## Aurora Telemetry Strip

Replaces the native footer stats with a unified pill strip and wraps the adjacent context meter in a matching rounded shell. Speed, cost, cache hit, and context occupancy stay legible in your peripheral vision.

<div align="center">
  <img src="assets/tps-hud-aurora.png" width="49%" alt="Light detailed mode: 334 tok/s aurora tier and live session stats" />
  <img src="assets/tps-hud-compact.png" width="49%" alt="Dark compact mode: 268 tok/s violet tier with red context alert" />
</div>

- **Rolling decode speed & sparkline**: token-weighted decode rate over the latest 20 completed turns (excluding TTFT), so long sessions stay responsive. Crossing `300 tok/s` triggers a flowing aurora ribbon with sparks, plus an inline SVG TPS sparkline inside Session Statistics; samples persist per session in `localStorage` (capped to the 60 most recent sessions).
- **Segmented cost ledger, cache & context**: built-in official DeepSeek peak/off-peak pricing plus published list rates for GLM, MiMo, GPT, Claude, Gemini, Qwen, Kimi, and MiniMax; tracks incremental deltas accurately across mid-session model switches with daily and 7-day totals, plus subtle anomaly hints for low cache hit rate or TTFT spikes.
- **Click-to-inspect detail popovers**: clicking either group opens an anchored detail popover—**Session statistics** (LLM/tool time, avg TTFT, TPS sparkline & session average, estimated cost, model, pricing note, and gear shortcut to **Visor Settings**) and **Token usage** (cache hit rate, uncached input, cache read/write, output, and reasoning breakdown)—with mouse & keyboard mutual exclusion plus `Esc`/outside-click dismiss.
- **Compact / detailed aware**: tracks native `ui-chat.performanceUsage` live—compact mode folds turns/steps while keeping speed, cost, total tokens, cache hit, context, and detail popovers available.

<details>
<summary>Thresholds, pricing &amp; Visor Settings</summary>

- **Speed tiers**: `< 70` red · `≥ 70` amber · `≥ 120` green · `≥ 180` blue · `≥ 250` violet · `> 300` seamless aurora gradient + sparks (with a crossing halo the first time you pass 300)
- **Cache hit**: `≥ 95%` green · `≥ 85%` amber · `< 85%` red
- **Context pressure**: `≤ 50%` green · `> 50%` amber · `≥ 70%` red with a subtle pulse
- **Cost & Settings**: open **Visor Settings** (gear icon in Session Statistics or Workflows Hub toolbar) to toggle individual modules, switch `¥ / $`, set `USD/CNY` FX rate, define custom per-model price overrides (`model=in,hit,out`), tune color-ladder thresholds, or independently disable particle animations. Settings and ledgers sync live across windows via `localStorage`. Unpriced models show `≈ —` (approximate only).

</details>

---

## ZCode-Style Workflows

Once you build a multi-agent workflow that works, you shouldn't have to rewrite the prompt every time. Starting in `v1.0.0`, standalone `dsh-workflows` is built straight into DSH Visor; `v1.1.0` adds favorites/pins, zero-token starter templates, run diffs, and timeline export.

### 1. Saved Workflows Hub

Adds a **Workflows** tab right beside Automations (falling back cleanly to a standalone sidebar entry if the host layout changes). Global workflows stay pinned on top, followed by project workflows in a 2-column card grid with favorite pins, `Pinned / Needs fix` filter chips, and **3 zero-token starter templates** (`parallel-code-review`, `bug-fix-verify`, `research-compare`).

<div align="center">
  <img src="assets/workflow-hub-light.png" width="49%" alt="Saved Workflows Hub in light theme" />
  <img src="assets/workflow-hub-dark.png" width="49%" alt="Saved Workflows Hub in dark theme" />
</div>

Zero-argument project workflows launch in a single click; global or parameterized workflows open a run dialog with a `Run in` project picker. The detail page toggles between Definition and History with inline metadata & script editing (with header + JS syntax checks), **side-by-side run comparison** (including "Diff vs last OK"), schedule command copy, project/global conversion (with AI generalization), and `.dwf.js` / ZCode `.dwf.ts` import and export.

### 2. Draft Preview & Horizontal Run Card

While the assistant drafts a workflow script, chat shows a live phase preview; once execution begins, the verbose tool JSON folds down into a single-line summary above a ZCode-style horizontal phase card—complete with parallel and re-entry SVG arcs, neutral cancelled states, and settled duration / token / estimated cost metrics.

<div align="center">
  <img src="assets/workflow-card-light.png" width="49%" alt="In-chat horizontal workflow run card in light theme" />
  <img src="assets/workflow-card-dark.png" width="49%" alt="In-chat horizontal workflow run card in dark theme" />
</div>

Liked how a run turned out? Click **Save** right on the card to write it locally at zero LLM token cost (with live name-conflict and shadowing checks), or ask the assistant to parameterize and save it for you.

### 3. Live Timeline Drawer

Open the Activity Capsule above the composer, switch to **Workflows**, and click any run to slide out the right-hand timeline drawer—backed by live SSE updates, provenance badges, live logs, one-click Markdown/JSON report export, in-place Stop, and one-click subagent jumps straight into the right sidebar.

<div align="center">
  <img src="assets/workflow-drawer-light.png" width="49%" alt="Right-side run timeline drawer in light theme" />
  <img src="assets/workflow-drawer-dark.png" width="49%" alt="Right-side run timeline drawer in dark theme" />
</div>

<details>
<summary><code>/workflow</code> commands &amp; on-disk layout</summary>

- `/workflow list` — list saved project and global workflows
- `/workflow <name> key=value` — run a workflow with arguments
- `/workflow save <name> [--global] [--force]` — save the latest run as a project or global workflow
- `/workflow import <path>` — import a ZCode `.dwf.ts` or local `.dwf.js`
- `/workflow delete <name>` — delete a saved workflow
- **Storage layout** (100% compatible with standalone `dsh-workflows`): project workflows live in `<project>/.dsh/workflows/*.dwf.js`, global workflows in `~/.dsh/workflows/*.dwf.js`, and run history / timeline snapshots in `~/.dsh/dsh-workflows/`.

</details>

---

## Model Picker & Effort Slider

Replaces the stock model menu with a compact two-pane picker: providers on the left, models on the right, and a thought-effort slider plus Agent Team toggle across the bottom. Switching models or dragging the slider never shifts the popover, and a subtle toast confirms the switch for 3 seconds.

<div align="center">
  <img src="assets/model-picker-light.png" width="49%" alt="Two-pane model picker in light theme" />
  <img src="assets/model-picker-dark.png" width="49%" alt="Two-pane model picker in dark theme" />
</div>

At the maximum effort tier, symmetric multi-layer flow particles illuminate the track (blue→green on standard models, blue→violet on GLM FlashX / Highspeed), automatically pausing when Reduced Motion or the Visor animation toggle is off.

---

## GLM Quota Rings

When routed to GLM Coding Plan, concentric dual rings appear next to the model trigger (zero network requests and zero layout footprint on other routes). The outer ring tracks the 5-hour window, the inner ring tracks weekly usage, and hovering opens the full breakdown with reset timers, burn-rate ETA forecast, and manual refresh.

<div align="center">
  <img src="assets/quota-ring-light.png" width="49%" alt="GLM quota rings and popover in light theme" />
  <img src="assets/quota-ring-dark.png" width="49%" alt="GLM quota rings and popover in dark theme" />
</div>

---

## Status Capsules & Subagent Cards

A compact capsule row sits above the composer: todos on the left, live agent activity on the right. Active subagents and background jobs roll up into a clickable roster with inline token/cost display, in-place Stop, and one-click error copy on failed rows; once settled, the capsule turns into a persistent completion summary that survives refreshes and tab switches.

<div align="center">
  <img src="assets/capsule-live.png" width="49%" alt="Live status capsule and active roster" />
  <img src="assets/capsule-summary.png" width="49%" alt="Persistent completion summary capsule" />
</div>

The popover footer houses Subagent, Workflow, and Command directories, while each subagent dispatch in the conversation renders as a timed face card—keeping one consistent color per subagent everywhere.

<div align="center">
  <img src="assets/capsule-directory.png" width="49%" alt="Subagent directory with model tags" />
  <img src="assets/tool-cards.png" width="49%" alt="In-chat subagent cards" />
</div>

---

## Colored Permission Modes

The bottom-left permission button tints to match the active policy: orange for full access, blue for workspace write, green for read-only, and purple for auto-review.

<div align="center">
  <img src="assets/permission-modes-light.png" width="49%" alt="Four permission modes in light theme" />
  <img src="assets/permission-modes-dark.png" width="49%" alt="Four permission modes in dark theme" />
</div>

---

## Install & Upgrade

**1. CLI (prebuilt on npm, recommended)**:

```bash
dsh plugin --profile desktop add dsh-visor
# or install directly from GitHub:
dsh plugin --profile desktop add github:DanMo661/dsh-visor
```

**2. Ask the agent inside a DSH chat**:

```text
Please install dsh-visor with plugin_manager install_bundle
```

**3. GUI / Marketplace**: search `dsh-visor` in `dsh-market`, or go to Plugin manager → Add plugin and enter `dsh-visor` (or `https://github.com/DanMo661/dsh-visor`).

Restart DSH and reload after installing. Disabling or uninstalling restores the stock UI cleanly.

> **Upgrading from earlier standalone plugins**: if you previously installed `dsh-zui`, `dsh-tps-aurora`, or standalone `dsh-workflows`, disable or uninstall them before enabling `dsh-visor v1.1.0` so they don't compete for slots or `/workflow`. Your saved workflows in `.dsh/workflows/` and `~/.dsh/workflows/` carry straight over.

---

## Notes

- Verified on DeepSeek Harness `0.2.2-rc.5 ~ 0.3.0-rc.2` (Windows Desktop) with zero third-party runtime dependencies and zero external telemetry.
- Your GLM quota API key is resolved on the Host side via DSH credential references and sent only to the official usage endpoint—never exposed to the browser or logs.
- Subagent model tags are display-only; actual model dispatch stays controlled by DSH's own settings.
- See [CHANGELOG.md](CHANGELOG.md), [CONTRIBUTING.md](CONTRIBUTING.md), or join [Discussions](https://github.com/DanMo661/dsh-visor/discussions) to share `.dwf.js` workflow templates.

## License & Credits

MIT License — see [LICENSE](LICENSE).

Selected animations, workflow UX patterns, and layout concepts drew reference from [ZCode](https://github.com/zai-org/ZCode) (Apache-2.0; max-effort particles rewritten here); the workflow subsystem was absorbed from standalone [DSH-Workflows](https://github.com/DanMo661/DSH-Workflows); and the Host-side GLM quota route adapted [Everglow28/dsh-glm-quota-dock](https://github.com/Everglow28/dsh-glm-quota-dock) (MIT). Full attribution is in [NOTICE.md](NOTICE.md).
