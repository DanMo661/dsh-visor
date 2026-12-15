<div align="center">

<img src="icon.svg" width="88" height="88" alt="DSH Visor" />

# DSH Visor

**All-in-one UI controls, ZCode-style workflows, and live telemetry for DeepSeek Harness**

Status capsules & subagent cards above · two-pane model picker, effort slider, GLM quota rings & permission colors inside · rolling aurora TPS, cache hit, session cost & context alerts underneath · ZCode-style saved workflows hub & horizontal run cards across chat and sidebar

[![License](https://img.shields.io/badge/license-MIT-2da442)](LICENSE)
[![Version](https://img.shields.io/badge/version-1.0.0-4D6BFE)](package.json)

[简体中文](README.md) · **English**

</div>

## What it does

It only touches the area right around the input box—the message timeline and the rest of DeepSeek Harness stay as they are. Everything I kept checking while coding in DSH (model and effort level, which subagents are still running, remaining GLM quota, live decode speed, rough session cost, context pressure) now lives in one bundle instead of separate plugins.

<div align="center">
  <img src="assets/hero-light.png" width="49%" alt="The input area in the light theme" />
  <img src="assets/hero-dark.png" width="49%" alt="The input area in the dark theme" />
</div>

| Spot | Feature | What you get |
| --- | --- | --- |
| Below composer | [Aurora TPS & session dock](#aurora-tps--session-dock) | Rolling TPS with 6 colour tiers (>300 aurora), estimated session cost, total tokens, cache hit rate, and coloured context alerts |
| Bottom right | [Model picker & effort slider](#model-picker--effort-slider) | Providers on the left, models on the right, steady popover when switching, plus the effort slider and agent-team switch |
| Next to model | [GLM quota rings](#glm-quota-rings) | Concentric rings for 5-hour and weekly usage; hover for full breakdown and reset times |
| Above composer | [Status capsules](#status-capsules) | Active / Done summary capsules with live roster, in-place stop, and directories |
| In timeline | [Subagent cards](#subagent-cards) | Compact live cards with status, elapsed time, and consistent color per subagent |
| Bottom left | [Permission mode colors](#permission-mode-colors) | Four distinct colors so full-access mode stands out immediately |
| Chat & sidebar | [ZCode-style workflows](#zcode-style-workflows) | Saved workflows hub, horizontal phase run cards, streaming draft toolview, capsule-linked timeline drawer & `/workflow` command |

## Aurora TPS & session dock

Replaces the built-in `activity` and `usage` entries on `conversation.composer.dock` and gives the adjacent native ContextMeter button a matching pill shell while keeping its click-to-breakdown popover.

<div align="center">
  <img src="assets/tps-hud-aurora.png" width="96%" alt="334 tok/s aurora tier capture in DSH" />
</div>

<div align="center">
  <img src="assets/tps-hud-compact.png" width="96%" alt="Compact mode capture: hides turns/steps while keeping total tokens and amber 51% context alert" />
</div>

- **Rolling TPS**: token-weighted decode speed (`decodeTokens ÷ decodeMs`, excluding time to first token) across the latest 20 completed samples, so long 100+ turn sessions stay responsive. The tooltip also shows the whole-session average, and samples persist per session in `localStorage`.
  - `< 70` red · `≥ 70` amber · `≥ 120` green · `≥ 180` blue · `≥ 250` violet · `> 300` seamless aurora ribbon with drifting sparks and an entry halo when crossing 300.
- **Estimated session cost**: multiplies `tokenUsage` by the active model's rate (marked with `≈`; check your official bill for exact figures). DeepSeek uses official CNY off-peak / weekday-peak rates (Chinese public holidays are not accounted for); other built-in models (GLM, MiMo) convert USD list prices at `$1 ≈ ¥7.2`; unlisted models show `≈ —`.
- **Cache hit & context occupancy**: cache hit colours green at `≥ 95%`, amber at `≥ 85%`, red below. Context occupancy follows the native ContextMeter reading: `≤ 50%` green, `> 50%` amber, `≥ 70%` red with a gentle outer pulse.
- **Compact / detailed mode**: tracks `ui-chat.performanceUsage` live. Compact mode hides turns/steps while keeping TPS, cost, total tokens, cache hit, and context visible.

## Model picker & effort slider

Replaces the native model selector with a two-pane popover (providers on the left, models on the right), an effort slider, and the agent-team toggle (shown whenever `remote.agentTeams` is available). Switching models or effort levels leaves the popover anchored in place and shows a brief "Switched from X to Y" toast at the top.

At the maximum effort level, regular models shift to a blue→green gradient while GLM FlashX / Highspeed models use a blue→purple high-speed variant. In 0.9.0, the max-level particle animation was rebuilt around the exact 14px track centerline with symmetric vertical lanes, three depth layers (fine dust, soft motes, and directional light streaks), and smooth edge masks—and it turns off cleanly under `prefers-reduced-motion`.

<div align="center">
  <img src="assets/model-picker-light.png" width="49%" alt="Model picker in light theme" />
  <img src="assets/model-picker-dark.png" width="49%" alt="Model picker in dark theme" />
</div>

## GLM quota rings

When a session uses a GLM Coding Plan route, a pair of concentric rings appears to the left of the model trigger (other providers show nothing and make zero requests):

- The outer ring and percentage read the **5-hour window** (green `< 60%`, amber `60–85%`, red `≥ 85%`).
- The inner ring tracks the **weekly window** (blue until `60%`, then amber, red at `≥ 85%`).
- Hover or click to inspect the 5-hour, weekly, and monthly tool windows with reset times, manual refresh, and a link to the official usage page.

<div align="center">
  <img src="assets/quota-ring-light.png" width="49%" alt="Quota rings and hover panel" />
  <img src="assets/quota-ring-dark.png" width="49%" alt="Quota panel in dark theme" />
</div>

## Status capsules

Sits right above the input box: to-dos on the left, agent activity on the right. While subagents or background jobs are running it reads "Active N" with a live roster and in-place stop buttons; once everything finishes it settles into a persistent "Done N" summary that survives reloads and session switches.

The popover also includes directories for subagents, workflows, and commands. Clicking any subagent row opens its session in the right sidebar, and each row shows the model and effort that subagent is using.

<div align="center">
  <img src="assets/capsule-live.png" width="49%" alt="Active capsule and live roster" />
  <img src="assets/capsule-summary.png" width="49%" alt="Done capsule and turn summary" />
</div>

<div align="center">
  <img src="assets/capsule-directory.png" width="62%" alt="Subagent directory" />
</div>

## Subagent cards

Each subagent dispatch in the timeline renders as a compact card with its task name, live status, timer, and animated face—and turn-trigger events carry the sender's face too. Every subagent keeps the same assigned color across capsules, rosters, and cards.

<div align="center">
  <img src="assets/tool-cards.png" width="49%" alt="Subagent cards in the conversation" />
</div>

## Permission mode colors

The permission trigger at the bottom left takes its color from the active mode: full access orange, workspace write blue, read only green, auto review purple.

<div align="center">
  <img src="assets/permission-modes-light.png" width="49%" alt="Four permission modes in light theme" />
  <img src="assets/permission-modes-dark.png" width="49%" alt="Four permission modes in dark theme" />
</div>

## ZCode-style workflows

Starting in v1.0.0, standalone `dsh-workflows` is absorbed into DSH Visor with full ZCode workflow UI/UX parity:

<div align="center">
  <img src="assets/workflow-hub-light.png" width="49%" alt="Saved Workflows Hub in light theme" />
  <img src="assets/workflow-hub-dark.png" width="49%" alt="Saved Workflows Hub in dark theme" />
</div>

<div align="center">
  <img src="assets/workflow-card-light.png" width="49%" alt="In-chat horizontal WorkflowRunCard in light theme" />
  <img src="assets/workflow-card-dark.png" width="49%" alt="In-chat horizontal WorkflowRunCard in dark theme" />
</div>

<div align="center">
  <img src="assets/workflow-drawer-light.png" width="49%" alt="RunTimeline side drawer in light theme" />
  <img src="assets/workflow-drawer-dark.png" width="49%" alt="RunTimeline side drawer in dark theme" />
</div>

- **Saved Workflows Hub**: integrates a "Workflows" tab next to Automations (automatically falling back to a standalone sidebar entry if the host layout changes). Renders a 2-column grouped card grid with Global workflows pinned on top and Project workflows below (`Current` badge), `LastRunBadge` status/relative time, and argument chips (up to 3 + `+N` overflow). 0-arg project workflows launch in one click without opening `RunDialog`; global or parameterized workflows open `RunDialog` with a `Run in` workspace picker. The `⋯` menu supports `Move to project…`, `Revise in chat`, Copy / AI `Generalize to global`, and `.dwf.js` export; the Detail view switches between `Definition | History` with an inline `MetaEditor`, and the toolbar supports importing `.dwf.js` (0-token direct save) and `.dwf.ts` (AI conversion handoff).
- **In-chat `WorkflowRunCard` & `WorkflowToolView`**: while a workflow call is streaming, `WorkflowToolView` displays a live `WorkflowDraftCard` with detected `phase()` pills, then collapses into a 1-line summary with a `[Script]` toggle as soon as the run card mounts or settles. `WorkflowRunCard` renders ZCode's horizontal phase track (keyed by `(title, titleOrdinal)` so re-entered phases stay distinct), parallel & re-entry SVG arcs, neutral `cancelled` / `interrupted` / `stopped` styling, settled completion metrics (duration, aggregated child session tokens, subagents, phases), and a 1-click 0-token `Save` popover (200ms debounced `/check-name` conflict/shadowing warnings → `Saved` chip).
- **Activity Capsule → `RunTimeline` Drawer**: clicking any run in `ActivityCapsule -> WorkflowDirectory` opens the right-side `RunTimeline` drawer (provenance badge, live SSE updates, vertical phase spine, subagent right-sidebar jumps, inline Stop), with a `Manage` shortcut straight to the Workflows Hub.
- **`/workflow` Slash Command & Data Compatibility**: supports `list`, `<name> key=value`, `save [--global] [--force]`, `delete`, and `import`, reading existing `<project>/.dsh/workflows/` and `~/.dsh/workflows/` (or `<DSH_HOME>/workflows/`) files and run records seamlessly.

## Install

**Ask the agent inside a DSH session**:

```
Please install https://github.com/DanMo661/dsh-visor with plugin_manager install_bundle
```

**GUI**: Plugin manager → Add plugin, paste `https://github.com/DanMo661/dsh-visor`.

**CLI**:

```bash
dsh plugin --profile desktop add github:DanMo661/dsh-visor
```

Restart DSH and reload the page after installing. Disabling or uninstalling restores the stock UI cleanly. If you previously installed `dsh-zui`, `dsh-tps-aurora`, or standalone `dsh-workflows`, disable or uninstall them before enabling `dsh-visor` v1.0.0 so they do not compete for the same slots, `/workflow` command, or `/api/dsh-workflows/*` routes.

## Compatibility & notes

- Developed and tested on DeepSeek Harness 0.2.2-rc.5 – 0.3.0-rc.2 (Desktop, Windows).
- The quota rings only activate on GLM Coding Plan routes. Your API key is read on the Host side via DSH's credential reference and sent only to the official usage endpoint—never exposed to the browser.
- Cost figures are static-table estimates calculated using the most recent model on the session; switching models mid-session or crossing peak/off-peak windows will make them approximate.
- Subagent model tags are read-only; model selection for subagents is controlled in DSH's own Subagents settings.

## License & credits

MIT License — see [LICENSE](LICENSE).

A few motion ideas, workflow UI/UX patterns, and local adapters drew partial reference from other open-source projects: the subagent face animations, dock enter/exit curve, the original max-effort slider particle idea, and the ZCode-style workflows hub, horizontal phase run card, and timeline drawer patterns referenced [ZCode](https://github.com/zai-org/ZCode) (Apache-2.0; the max-effort particle animation itself has been rewritten here); the workflow subsystem was absorbed from standalone [DSH-Workflows](https://github.com/DanMo661/DSH-Workflows); and the Host-side GLM quota route adapted the approach from [Everglow28/dsh-glm-quota-dock](https://github.com/Everglow28/dsh-glm-quota-dock) (MIT). Full attribution and adaptation details are in [NOTICE.md](NOTICE.md).
