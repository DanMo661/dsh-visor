![DSH Visor overview: workflow run card, two-pane model picker with effort slider, status capsules, quota rings, and Aurora TPS dock](preview.svg)

**DSH Visor** is an all-in-one Aurora Cockpit HUD and ZCode-style workflow workbench for DeepSeek Harness—combining live decode speed, multi-provider session cost tracking, context alerts, subagent status capsules, GLM quota rings, and reusable multi-agent workflows in one zero-dependency, theme-native plugin with per-module toggles in **Visor Settings**.

### Live Composer HUD & Observability

- **Aurora Telemetry Dock & Sparkline**: live rolling decode speed (aurora ribbon above 300 tok/s), segmented session cost ledger across 10+ model providers (DeepSeek peak/off-peak + daily/7-day totals), total tokens, cache hit rate, and context pressure alerts. Click either pill group to inspect **Session statistics** (with TPS sparkline, anomaly hints, LLM/tool time, TTFT) or **Token usage** popovers, and customize currency, FX rate, custom prices, thresholds, or motion inside **Visor Settings**.
- **Two-Pane Model Picker & Effort Slider**: pick providers on the left and models on the right without layout jitter, with thought effort (symmetric max-tier flow particles) and team-mode controls in the footer.
- **GLM Quota Dual-Ring**: concentric 5-hour and weekly rings appear automatically on GLM Coding Plan with reset countdowns and burn-rate ETA forecasts on hover, staying silent on other providers.
- **Status Capsules & Colored Permissions**: live todo progress and active subagent pills sit above the composer (showing elapsed time, model tag, inline tokens/cost, one-click stop, one-click failed-error copy, and a persistent completion summary), while permission modes use distinct color accents.

### ZCode-Style Workflows

- **Saved Workflows Hub**: adds a **Workflows** tab next to Automations (with an automatic standalone sidebar fallback), featuring favorites/pins, filter chips, 3 zero-token starter templates, one-click launch, cross-workspace runs, inline script editing, side-by-side run diff, and `.dwf.js` / `.dwf.ts` import & export.
- **In-Chat Run Card & Timeline Drawer**: renders a horizontal phase track with parallel and re-entry arcs, settled duration / aggregated tokens / estimated cost, and zero-token one-click saving; click any workflow run in the activity capsule to open the live SSE timeline drawer with Markdown/JSON report export and in-place Stop.
- **Full `/workflow` Compatibility**: keeps `.dsh/workflows/` and `~/.dsh/workflows/` intact so existing saved workflows and history carry straight over.

### Upgrading

`dsh-visor` supersedes standalone `dsh-workflows`, `dsh-zui`, and `dsh-tps-aurora`. Disable or uninstall those older packages after enabling `dsh-visor`—your saved workflow files stay right where they are.
