# Changelog

## 1.1.0 (2026-12-26)

### Added
- **Lightweight Visor Settings modal** (accessible from the Session Statistics popover gear icon and the Workflows Hub toolbar): per-module toggles, CNY/USD currency switch, configurable `USD/CNY` FX rate, custom per-model price overrides (`model=in,hit,out`), rolling window & color-ladder thresholds, and an independent switch to disable aurora/spark/max-effort particle animations.
- **Expanded pricing & segmented cost ledger**: added published USD list prices for GPT-5 / GPT-4.1 / o3, Claude Sonnet 4 / Opus 4, Gemini 2.5 Pro / Flash, Qwen3.8 Max / Flash, Kimi K3 / K2.6, and MiniMax M3 / M2.7 alongside existing DeepSeek / GLM / MiMo rates; per-session delta ledger keeps accumulated cost accurate across model switches and peak/off-peak transitions, plus rolling daily and 7-day totals.
- **Observability enhancements**: inline SVG TPS sparkline inside Session Statistics, subtle anomaly hints for low cache hit rate or TTFT spikes, and burn-rate ETA forecast in the GLM Quota panel (zero extra upstream calls).
- **Dashboard & Workflows fusion**: estimated cost on settled workflow run cards, inline token/cost display on subagent roster rows, and one-click error-copy button on failed subagents.
- **Workflows Hub upgrades**: pin/favorite workflows (sorted to top), `Pinned` / `Needs fix` filter chips, 3 zero-token starter templates (`parallel-code-review`, `bug-fix-verify`, `research-compare`), side-by-side run comparison (with "Diff vs last OK" shortcut), client-side Markdown/JSON timeline report export, schedule command copy shortcut, and light inline script editing backed by `POST /api/dsh-workflows/update-script` (header + JS syntax validation).
- **Multi-window `localStorage` sync**: listens to `storage` events for settings, workflow pins, rolling TPS samples, session cost ledgers, and daily totals.

### Maintenance
- Split `client.js` cleanly into 10 modular files under `src/client/` with a zero-dependency concatenator (`scripts/build-client.mjs` / `npm run build:client`); `client.js` stays committed as a single zero-runtime-dependency bundle.
- Added `data-dsc-ctx-matched` diagnostic attribute for the host `ContextMeter` CSS `:has()` match.
- Synced version references across `README.md`, `README.en.md`, and `NOTICE.md`, and added build-sync & version consistency checks to `test/lint.cjs`.

## 1.0.4 (2026-12-22)
- Polished Workflows Hub cards with icon badges, borders, overflow tooltips, and micro-interaction animations.

## 1.0.3 (2026-12-22)
- Fixed 404 route race during Cordis proxy handoff and hid empty global group box on load error.

## 1.0.2 / 1.0.1 / 1.0.0
- Merged `dsh-workflows` with ZCode workflow parity, hardened HUD popovers, and fixed sidebar click-through.
