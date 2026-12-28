# Contributing to DSH Visor / 贡献指南

Thanks for helping improve **DSH Visor**!

## Repository Layout / 目录结构

- `index.js` — Host-side Cordis entry (GLM quota proxy & workflows routes registration).
- `lib/workflows/` — Host-side saved workflow storage, runner, parser, and SSE endpoints.
- `src/client/` — Modular browser client source files (10 numbered modules).
- `client.js` — Zero-dependency concatenated client bundle built from `src/client/`.
- `scripts/build-client.mjs` — Zero-dependency bundler (`npm run build:client`).
- `test/` — Static lint (`test/lint.cjs`), Host tests (`test/test-host.cjs`, `test/workflows-host/`), and headless Chrome CDP regression suites (`npm test`).

## Development Workflow / 开发流程

1. Edit source modules under `src/client/` (do not hand-edit `client.js` alone).
2. Rebuild the client bundle:
   ```bash
   npm run build:client
   ```
3. Run fast Node checks (static lint + host tests):
   ```bash
   node test/lint.cjs
   node test/test-host.cjs
   node --test test/workflows-host/*.test.js
   ```
4. Run the full suite (including headless Chrome/Edge CDP tests):
   ```bash
   npm test
   ```

## Guidelines / 提交约定

- **Zero third-party runtime dependencies**: keep `package.json` free of runtime `dependencies`.
- **Theme token discipline**: avoid hardcoded colors inside the workflows stylesheet (`WF_CSS`); follow DSH's `--dsw-alias-*` CSS custom properties (`test/lint.cjs` enforces this).
- **Bilingual parity**: keep `zh` and `en` dictionary keys aligned (`test/lint.cjs` checks key parity and unused keys).
- **Explicit commits**: keep pull requests focused and ensure `npm run build:client` and tests pass before opening a PR.
