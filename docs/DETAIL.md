![DSH Visor: the composer with status capsules, concentric quota rings, colored permission modes, and the two-pane model picker](preview.svg)

The composer dock underneath the input box is also replaced with a unified pill strip:

- **Rolling TPS**: token-weighted decode speed over the latest 20 completed samples (excluding TTFT), colour-coded across six tiers (<70 red, ≥70 amber, ≥120 green, ≥180 blue, ≥250 violet, >300 seamless aurora ribbon with sparks and a crossing halo). Samples persist per session in `localStorage`, with the whole-session average in the tooltip.
- **Estimated session cost**: computed from `tokenUsage` and the active model rate (official CNY peak/off-peak pricing for DeepSeek; USD list price × 7.2 for other built-in models; `≈ —` when unpriced).
- **Total tokens and cache hit**: total tokens stay visible in `compact` mode; cache hit colours green at ≥95%, amber at ≥85%, red below.
- **Context occupancy alerts**: keeps the native ContextMeter popover while styling the button as a matching pill (≤50% green, >50% amber, ≥70% red with a subtle pulse).
- **compact / detailed**: follows `ui-chat.performanceUsage` live—compact hides turns/steps while keeping TPS, cost, total tokens, cache hit, and context.
