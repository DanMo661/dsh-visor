/**
 * Workflow subsystem wiring for `dsh-visor` (`lib/workflows/plugin.js`).
 *
 * Activated inside `ctx.inject(['commands', 'tools'], (wfCtx) => applyWorkflows(wfCtx, ...))`
 * from the root `index.js`, so Cordis 4.2 ReflectService rules are strictly honored:
 * - Only `'commands'` and `'tools'` are assumed injected on `ctx`.
 * - Optional services (`profileContext`, `settings`, `sessionController`, `jobs`, `workspaceRegistry`,
 *   `sessionTitle`, `workingDirectory`, `logger`) are resolved via `safeGet` (`try/catch`).
 * - `remote.subagents` is wired via `ctx.inject(['remote', 'remote.subagents'], ...)` into `subagentsRef`
 *   AND safely guarded in `stop.js`.
 * - `connection` is wired via `ctx.inject(['connection'], ...)` with optional `connectionFallback`.
 */
import path from 'node:path'
import { createStore } from './store.js'
import { MAX_RUNS, RunStore } from './runs.js'
import { createRunner } from './runner.js'
import { createTimelineStore, TIMELINE_EVENTS } from './timeline.js'
import { createTimelinePersister, TIMELINES_DIR_NAME } from './timeline-store.js'
import { createCommandHandler } from './command.js'
import { createSseHub, registerRoutes } from './routes.js'
import { createLang } from './locale.js'
import { bindT } from './i18n.js'
import { describeError, safeGet, warn } from './errors.js'

/**
 * Create a unified context facade that reads `commands` / `tools` from `ctx` (`wfCtx`)
 * and optional services from `ctx.get(...)` falling back to `rootCtx?.get(...)`, all guarded
 * against Cordis 4.2 strict ReflectService proxy throws.
 */
function createHostContext(ctx, rootCtx) {
  return {
    get(name) {
      const fromChild = safeGet(ctx, name)
      if (fromChild !== undefined) return fromChild
      return rootCtx && rootCtx !== ctx ? safeGet(rootCtx, name) : undefined
    },
    get commands() {
      const direct = safeGet(ctx, 'commands')
      if (direct !== undefined) return direct
      try { if (ctx?.commands !== undefined) return ctx.commands } catch { /* strict proxy */ }
      return safeGet(rootCtx, 'commands')
    },
    get tools() {
      const direct = safeGet(ctx, 'tools')
      if (direct !== undefined) return direct
      try { if (ctx?.tools !== undefined) return ctx.tools } catch { /* strict proxy */ }
      return safeGet(rootCtx, 'tools')
    },
    get logger() {
      const direct = safeGet(ctx, 'logger')
      if (direct !== undefined) return direct
      try { if (ctx?.logger !== undefined) return ctx.logger } catch { /* strict proxy */ }
      const fromRoot = safeGet(rootCtx, 'logger')
      if (fromRoot !== undefined) return fromRoot
      try { return rootCtx?.logger } catch { return undefined }
    },
    on(event, listener) {
      return ctx.on(event, listener)
    },
    effect(fn, label) {
      return ctx.effect(fn, label)
    },
    inject(deps, cb) {
      return ctx.inject(deps, cb)
    },
  }
}

/**
 * Mount the full workflow subsystem onto `ctx` (injected with `commands` and `tools`).
 * @param {object} ctx - Cordis context from `inject(['commands', 'tools'], ...)`
 * @param {object} [options]
 * @param {string} [options.version] - plugin version reported by `/api/dsh-workflows/health`
 * @param {object} [options.connectionFallback] - optional `connection` resolved by root `index.js`
 * @param {object} [options.rootCtx] - optional root `ctx` from `index.js`
 */
export function applyWorkflows(ctx, { version, connectionFallback, rootCtx } = {}) {
  const hostCtx = createHostContext(ctx, rootCtx)
  const lang = createLang(hostCtx)
  const text = (key, params) => bindT(lang.current)(key, params)

  const home = safeGet(hostCtx, 'profileContext')?.home
  const store = createStore({ home, t: text })
  const persister = createTimelinePersister({
    dir: path.join(store.dataDir, TIMELINES_DIR_NAME),
    warn: (message) => warn(hostCtx, message),
  })
  const sse = createSseHub()
  const runs = new RunStore({
    dir: store.dataDir,
    interruptedSummary: text('runs.interrupted'),
    warn: (message) => warn(hostCtx, message),
    onEvict: (records) => {
      for (const record of records) {
        if (record.runId !== undefined) persister.remove(String(record.runId))
      }
    },
    onChange: (event) => {
      sse.broadcast({ type: 'runs', ...event })
    },
  })

  runs.load()
  const kept = runs.quarantined
    ? []
    : runs.list({ limit: MAX_RUNS }).map((record) => record.runId).filter((runId) => typeof runId === 'string' && runId !== '')
  const swept = persister.sweep(kept)
  if (swept > 0) {
    warn(hostCtx, `${swept} timeline file(s) removed as orphans${runs.quarantined ? ' after runs.json was quarantined' : ''}`)
  }

  const timeline = createTimelineStore({
    storage: persister,
    onChange: (runId, snapshot, { final }) => (final ? persister.writeNow(runId, snapshot) : persister.schedule(runId, snapshot)),
  })
  const runner = createRunner({ ctx: hostCtx, runs, t: text, timeline, lang })

  const eventDisposers = []
  for (const event of TIMELINE_EVENTS) {
    try {
      const disposeEvent = ctx.on?.(event, (info, extra) => {
        const runId = info?.id !== undefined && info?.id !== null ? String(info.id) : undefined
        let out
        if (event === 'workflow/end') {
          timeline.onEvent(event, info, extra)
          out = runner.onEnd(info, extra)
        } else {
          timeline.onEvent(event, info, extra)
        }
        sse.broadcast({ type: 'timeline', event, ...(runId !== undefined ? { runId } : {}) })
        return out
      })
      if (typeof disposeEvent === 'function') eventDisposers.push(disposeEvent)
    } catch (error) {
      warn(hostCtx, `failed to subscribe to ${event}: ${describeError(error)}`)
    }
  }

  // Safely observe `remote.subagents` via Cordis 4.2 dotted inject when available.
  const subagentsRef = { current: undefined }
  let subagentsHandle
  if (typeof ctx?.inject === 'function') {
    try {
      subagentsHandle = ctx.inject(['remote', 'remote.subagents'], (scope) => {
        let sub
        try { sub = scope?.get?.('remote.subagents') } catch { sub = undefined }
        if (!sub) { try { sub = scope?.get?.('remote')?.subagents } catch { sub = undefined } }
        if (!sub) { try { sub = scope?.remote?.subagents } catch { sub = undefined } }
        subagentsRef.current = sub
        if (typeof scope?.effect === 'function') {
          scope.effect(() => () => { subagentsRef.current = undefined }, 'dsh-visor: remote.subagents')
        }
      })
    } catch { /* optional remote.subagents */ }
  }

  let disposed = false
  let activeConnection
  let routesUsingFallback = false
  let routesDispose
  let mountGen = 0
  let pendingMount
  const unmountRoutes = async () => {
    mountGen += 1
    const inflight = pendingMount
    if (inflight) {
      try { await inflight } catch { /* ignore */ }
    }
    const prev = routesDispose
    routesDispose = undefined
    activeConnection = undefined
    routesUsingFallback = false
    if (typeof prev === 'function') {
      try { await prev() } catch { /* ignore */ }
    }
  }
  const mountRoutes = (routeCtx, { connectionFallback: connFallback, isFallback = false } = {}) => {
    if (disposed) return undefined
    const directConnection = isFallback ? undefined : safeGet(routeCtx, 'connection')
    const resolved = directConnection ?? connFallback
    if (resolved === undefined || typeof resolved.fetch?.register !== 'function') return undefined
    if (routesDispose !== undefined && activeConnection === resolved) {
      if (!isFallback) routesUsingFallback = false
      return routesDispose
    }
    if (isFallback && (routesDispose !== undefined || pendingMount !== undefined)) {
      return routesDispose
    }
    const gen = ++mountGen
    const priorTask = pendingMount
    const prev = routesDispose
    routesDispose = undefined
    activeConnection = undefined
    routesUsingFallback = false

    const attach = () => {
      if (disposed || gen !== mountGen) return undefined
      const disposer = registerRoutes(routeCtx, {
        ctx: hostCtx,
        store,
        runs,
        runner,
        timeline,
        lang,
        version,
        subagentsRef,
        sse,
        connection: resolved,
        connectionFallback: connFallback,
      })
      if (disposer !== undefined) {
        routesDispose = disposer
        activeConnection = resolved
        routesUsingFallback = isFallback
        if (!isFallback && typeof routeCtx?.effect === 'function') {
          try {
            routeCtx.effect(() => () => {
              if (routesDispose === disposer) {
                routesDispose = undefined
                activeConnection = undefined
                routesUsingFallback = false
                try {
                  return disposer()
                } catch { /* ignore */ }
              }
              return undefined
            }, 'dsh-visor: workflow routes lifecycle')
          } catch { /* optional effect hook */ }
        }
      }
      return disposer
    }

    let teardown
    if (typeof prev === 'function') {
      try {
        teardown = prev()
      } catch { teardown = undefined }
    }
    if (priorTask !== undefined || (teardown && typeof teardown.then === 'function')) {
      const task = Promise.allSettled([priorTask, teardown])
        .then(() => attach())
        .finally(() => {
          if (pendingMount === task) pendingMount = undefined
        })
      pendingMount = task
      return task
    }
    return attach()
  }

  let connectionHandle
  if (typeof ctx?.inject === 'function') {
    try {
      connectionHandle = ctx.inject(['connection'], (web) => {
        mountRoutes(web)
      })
    } catch (error) {
      warn(hostCtx, `failed to inject connection for workflow routes: ${describeError(error)}`)
    }
  }
  if (routesDispose === undefined && pendingMount === undefined && connectionFallback) {
    mountRoutes(hostCtx, { connectionFallback, isFallback: true })
  }

  let commandDispose
  const registerCommand = () => {
    try {
      const commands = hostCtx.commands
      if (typeof commands?.register !== 'function') {
        warn(hostCtx, 'commands service is unavailable; /workflow command was not registered')
        return () => {}
      }
      commandDispose = commands.register({
        name: 'workflow',
        description: text('cmd.description'),
        input: { hint: text('cmd.hint') },
        handler: createCommandHandler({ ctx: hostCtx, store, runner, lang }),
      })
      return typeof commandDispose === 'function' ? commandDispose : () => {}
    } catch (error) {
      warn(hostCtx, `failed to register /workflow command (may already be registered by another plugin): ${describeError(error)}`)
      return () => {}
    }
  }
  if (typeof ctx?.effect === 'function') {
    ctx.effect(registerCommand, 'dsh-visor: /workflow command')
  } else {
    registerCommand()
  }

  const flushAndClose = async () => {
    if (disposed) return
    disposed = true
    lang.dispose?.()
    sse.closeAll()
    subagentsRef.current = undefined
    for (const off of eventDisposers) {
      try { off() } catch { /* ignore */ }
    }
    await unmountRoutes()
    try {
      if (typeof connectionHandle === 'function') connectionHandle()
      else if (typeof connectionHandle?.dispose === 'function') connectionHandle.dispose()
    } catch { /* ignore */ }
    try {
      if (typeof subagentsHandle === 'function') subagentsHandle()
      else if (typeof subagentsHandle?.dispose === 'function') subagentsHandle.dispose()
    } catch { /* ignore */ }
    await runs.flush()
    runs.close()
    persister.flush()
    timeline.dispose()
  }

  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => flushAndClose, 'dsh-visor: flush run records and timelines')
  }

  return flushAndClose
}
