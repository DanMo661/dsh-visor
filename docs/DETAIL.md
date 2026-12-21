![DSH Visor overview: workflow run card, two-pane model picker with effort slider, status capsules, quota rings, and Aurora TPS dock](preview.svg)

Everything you keep glancing at while coding in DeepSeek Harness—output speed, estimated session cost, context pressure, running subagents, GLM quota, and reusable multi-agent workflows—bundled into one theme-aware plugin that works out of the box.

### Live Composer HUD & Controls

- **Aurora Telemetry Dock**: live rolling decode speed (triggering a seamless aurora ribbon above 300 tok/s), estimated session cost, total tokens, cache hit rate, and context occupancy alerts right beneath the input box—click either capsule group to inspect **Session statistics** (LLM/tool time, TTFT, TPS, pricing note) or **Token usage** breakdown popovers, respecting DSH's compact / detailed setting.
- **Two-Pane Model Picker & Effort Slider**: pick providers on the left and models on the right without layout jitter, with thought effort and team-mode controls tucked into the footer.
- **GLM Quota Dual-Ring**: concentric 5-hour and weekly rings appear automatically on GLM Coding Plan with reset countdowns on hover, and stay hidden on other providers.
- **Status Capsules & Colored Permissions**: live todo progress and active subagent pills sit cleanly above the composer (with elapsed time, active model, one-click stop, and a settled summary after completion), while permission modes use distinct color accents so elevated access stands out immediately.

### ZCode-Style Workflows

- **Saved Workflows Hub**: adds a **Workflows** tab next to Automations (with an automatic standalone sidebar fallback), pinning global workflows above project groups with one-click launch, cross-workspace runs, run history, and `.dwf.js` / `.dwf.ts` import & export.
- **In-Chat Run Card & Timeline Drawer**: renders a horizontal phase track with parallel and re-entry arcs, settled metrics (duration and aggregated child tokens), and zero-token one-click saving; click any workflow run in the activity capsule to inspect or stop it in the right-side timeline drawer.
- **Full `/workflow` Compatibility**: keeps `.dsh/workflows/` and `~/.dsh/workflows/` intact so existing saved workflows and history carry straight over.

### Upgrading

`dsh-visor` supersedes standalone `dsh-workflows`, `dsh-zui`, and `dsh-tps-aurora`. Disable or uninstall those older packages after enabling `dsh-visor`—your saved workflow files stay right where they are.
