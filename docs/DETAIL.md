![DSH Visor: the composer with status capsules, concentric quota rings, colored permission modes, and the two-pane model picker](preview.svg)

The composer dock underneath the input box is also replaced with a unified pill strip:

- **Rolling TPS**: token-weighted decode speed over the latest 20 completed samples (excluding TTFT), colour-coded across six tiers (<70 red, ≥70 amber, ≥120 green, ≥180 blue, ≥250 violet, >300 seamless aurora ribbon with sparks and a crossing halo). Samples persist per session in `localStorage`, with the whole-session average in the tooltip.
- **Estimated session cost**: computed from `tokenUsage` and the active model rate (official CNY peak/off-peak pricing for DeepSeek; USD list price × 7.2 for other built-in models; `≈ —` when unpriced).
- **Total tokens and cache hit**: total tokens stay visible in `compact` mode; cache hit colours green at ≥95%, amber at ≥85%, red below.
- **Context occupancy alerts**: keeps the native ContextMeter popover while styling the button as a matching pill (≤50% green, >50% amber, ≥70% red with a subtle pulse).
- **compact / detailed**: follows `ui-chat.performanceUsage` live—compact hides turns/steps while keeping TPS, cost, total tokens, cache hit, and context.

Starting in v1.0.0, DSH Visor also absorbs ZCode-style workflow management and orchestration (formerly `dsh-workflows`):

- **Saved Workflows Hub**: integrates a "Workflows" tab alongside Automations (with an automatic standalone sidebar fallback), showing a 2-column grouped card grid with Global pinned on top and Project below (`Current` badge), `LastRunBadge`, arg chips (`+N`), 0-arg one-click project launch, `Run in` workspace picker, `Definition | History` detail view with inline `MetaEditor`, `Move to project`, Copy / AI `Promote to global`, and `.dwf.js` / `.dwf.ts` import & export.
- **In-chat `WorkflowRunCard` & `WorkflowToolView`**: `WorkflowToolView` streams detected draft phases and collapses into a 1-line summary with a `[Script]` toggle once the run card spawns; `WorkflowRunCard` renders ZCode's horizontal phase track, parallel & re-entry SVG arcs, neutral cancelled state, settled completion metrics (duration, aggregated child tokens, subagents, phases), and a 1-click 0-token `Save` popover.
- **Activity Capsule → `RunTimeline` Drawer & `/workflow` Command**: clicking any run in `ActivityCapsule -> WorkflowDirectory` opens the right-side `RunTimeline` drawer (provenance badge, live SSE updates, subagent right-sidebar jump, inline Stop); full `/workflow` slash command and `.dsh/workflows` / `~/.dsh/workflows` compatibility. Disable or uninstall standalone `dsh-workflows` (alongside `dsh-zui` / `dsh-tps-aurora`) before enabling `dsh-visor` v1.0.0.
