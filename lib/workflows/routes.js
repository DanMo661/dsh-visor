/**
 * HTTP routes under `/api/dsh-workflows` (CONTRACT.md section 4 + ZCode extensions).
 *
 * Registered through `ctx.connection.fetch.register` when the Web composition is present; the
 * carrier applies the Host/Origin fence and owner authentication before `fetch` runs. Request and
 * response bodies are JSON (except `GET /events`, which is an SSE `text/event-stream`);
 * failures are `{ error: { code, message } }` with a 4xx or 500 status.
 */
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { randomUUID } from 'node:crypto'
import { resolveArgObject } from './args.js'
import { MAX_IMPORT_BYTES, composeWorkflowFile, parseHeader, stripOptionalHeader as stripHeaderBlock } from './header.js'
import { bindT } from './i18n.js'
import { createPromoteMessage, createReviseMessage, createImportMessage, createWorkflowMessage, promoteSessionTitle, reviseSessionTitle, runContextMessage, sessionTitle } from './messages.js'
import { normalizeArgs, requireLineFits, updateMeta } from './metaeditor.js'
import { isValidName } from './names.js'
import { MAX_RUNS, RUN_SOURCES } from './runs.js'
import { inferArgSpecs, lastSuccessfulWorkflowCall } from './savelog.js'
import { createSession, resolveExistingSession, sessionCwd } from './sessions.js'
import { stopRun } from './stop.js'
import { assertValidName, writeAtomic } from './store.js'
import { DwfError, describeError, info, safeGet, statusOf, warn } from './errors.js'

export const API_BASE = '/api/dsh-workflows'
const VALID_SOURCES = new Set(RUN_SOURCES)
const TS_HINT_RE = /\b(?:interface|type)\s+[A-Z]|:\s*(?:string|number|boolean|unknown|any|void|Record<|Promise<)|\bas\s+const\b|<\s*[A-Z]\w*\s*>\s*\(/

/** `[method, path suffix, handler name]` for every route of the contract. */
export const ROUTES = [
  ['GET', '/health', 'health'],
  ['GET', '/list', 'list'],
  ['GET', '/get', 'get'],
  ['GET', '/runs', 'runs'],
  ['GET', '/timeline', 'timeline'],
  ['GET', '/check-name', 'checkName'],
  ['GET', '/events', 'events'],
  ['POST', '/run', 'run'],
  ['POST', '/create', 'create'],
  ['POST', '/delete', 'remove'],
  ['POST', '/promote', 'promote'],
  ['POST', '/move-to-project', 'moveToProject'],
  ['POST', '/revise', 'revise'],
  ['POST', '/save-from-session', 'saveFromSession'],
  ['POST', '/import-file', 'importFile'],
  ['POST', '/update-meta', 'updateMeta'],
  ['POST', '/update-script', 'updateScript'],
  ['POST', '/stop', 'stop'],
]

export const json = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
})

const infoNoConnection = (ctx) => {
  info(ctx, 'no connection service; the /api/dsh-workflows routes are not served')
}

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Create an SSE hub that manages connected `ReadableStream` clients, sends keepalive pings,
 * and broadcasts `{ type, ... }` JSON lines cleanly on timeline/run events.
 */
export function createSseHub({ keepaliveMs = 25_000 } = {}) {
  const clients = new Set()
  const encoder = new TextEncoder()

  const broadcast = (payload) => {
    if (clients.size === 0) return
    const chunk = encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)
    for (const client of [...clients]) client.send(chunk)
  }

  const subscribe = (signal) => {
    let closed = false
    let keepaliveTimer
    let abortHandler
    let ctrl

    const cleanup = () => {
      if (closed) return
      closed = true
      if (keepaliveTimer !== undefined) {
        clearInterval(keepaliveTimer)
        keepaliveTimer = undefined
      }
      if (signal && abortHandler) {
        try { signal.removeEventListener('abort', abortHandler) } catch { /* ignore */ }
      }
      clients.delete(client)
      try { ctrl?.close() } catch { /* stream may already be closed */ }
    }

    const client = {
      send(chunk) {
        if (closed) return
        try { ctrl?.enqueue(chunk) } catch { cleanup() }
      },
      close: cleanup,
    }

    const stream = new ReadableStream({
      start(controller) {
        ctrl = controller
        if (signal?.aborted) {
          cleanup()
          return
        }
        clients.add(client)
        try {
          ctrl.enqueue(encoder.encode(': connected\n\n'))
        } catch {
          cleanup()
          return
        }
        if (keepaliveMs > 0) {
          keepaliveTimer = setInterval(() => {
            if (closed) return
            try { ctrl.enqueue(encoder.encode(': keepalive\n\n')) } catch { cleanup() }
          }, keepaliveMs)
          keepaliveTimer.unref?.()
        }
        if (signal && typeof signal.addEventListener === 'function') {
          abortHandler = () => cleanup()
          signal.addEventListener('abort', abortHandler, { once: true })
        }
      },
      cancel() {
        cleanup()
      },
    })

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'connection': 'keep-alive',
      },
    })
  }

  const closeAll = () => {
    for (const client of [...clients]) client.close()
    clients.clear()
  }

  return {
    subscribe,
    broadcast,
    closeAll,
    size: () => clients.size,
  }
}

/**
 * An absolute path to an existing directory, or `bad_request`.
 * DSH creates a session's `cwd` with `mkdir -p`, so a path that does not exist must never get through.
 */
function requireCwd(cwd, t) {
  if (typeof cwd !== 'string' || cwd.trim() === '' || !path.isAbsolute(cwd)) throw new DwfError('bad_request', t('err.cwdAbsolute'))
  const resolved = path.resolve(cwd)
  let stat
  try { stat = fs.statSync(resolved) } catch { stat = undefined }
  if (stat === undefined || !stat.isDirectory()) throw new DwfError('bad_request', t('err.cwdMissing', { cwd: resolved }))
  return resolved
}

function optionalCwd(cwd, t) {
  if (cwd === undefined || cwd === null || cwd === '') return undefined
  return requireCwd(cwd, t)
}

function requireName(name, t) {
  if (name === undefined || name === null || name === '') throw new DwfError('bad_request', t('err.nameRequired'))
  assertValidName(name, t)
  return name
}

function normalizeScope(scope, t, defaultScope = 'project') {
  if (scope === undefined || scope === null || scope === '') return defaultScope
  if (scope === 'project' || scope === 'global') return scope
  throw new DwfError('bad_request', t('err.badRequest', { message: t('err.scopeValue') }))
}

function deriveStem(filename) {
  if (typeof filename !== 'string' || filename.trim() === '') return undefined
  return path.basename(filename.trim()).replace(/\.dwf\.(?:js|ts)$/i, '').replace(/\.(?:js|ts)$/i, '')
}

function stripOptionalHeader(source, tr, name) {
  const stripped = stripHeaderBlock(source, tr)
  if (!stripped.ok) throw new DwfError('invalid_workflow', tr('err.invalidHeader', { name, error: stripped.error }))
  return { body: stripped.body, meta: stripped.meta }
}

/**
 * Compile a workflow script the way the engine does, without running it.
 * @returns the thrown `SyntaxError`, or `null` when the script compiles.
 */
export function scriptSyntaxError(script) {
  try {
    new vm.Script(`(async () => {\n${script}\n})()`)
    return null
  } catch (error) {
    return error
  }
}

async function readJsonBody(request, t) {
  let body
  try { body = await request.json() } catch {
    throw new DwfError('bad_request', t('err.badRequest', { message: 'the body is not JSON' }))
  }
  if (!isObject(body)) throw new DwfError('bad_request', t('err.badRequest', { message: 'the body must be a JSON object' }))
  return body
}

function query(request) {
  return new URL(request.url).searchParams
}

/**
 * The route handlers, bound to the plugin's services.
 * @param {object} deps - `{ ctx, store, runs, runner, timeline, lang, version, subagentsRef?, sse? }`
 */
export function createHandlers({ ctx, store, runs, runner, timeline, lang, version, subagentsRef, sse }) {
  /** Load and validate `{ cwd, name, args, scope? }` for a run, before any session exists. */
  function prepareRun(body, tr) {
    const cwd = requireCwd(body.cwd, tr)
    const name = requireName(body.name, tr)
    // `scope` narrows the lookup to one directory, so a shadowed global workflow can be run on its own.
    const workflow = store.get(cwd, name, body.scope)
    if (!workflow.valid) throw new DwfError('invalid_workflow', tr('err.invalidHeader', { name, error: workflow.error ?? '' }))
    const syntax = scriptSyntaxError(workflow.script)
    if (syntax !== null) throw new DwfError('invalid_workflow', tr('err.scriptSyntax', { name, message: describeError(syntax) }))
    const resolved = resolveArgObject(workflow.args, body.args, tr)
    if (!resolved.ok) throw new DwfError('invalid_args', resolved.errors.join('\n'))
    let source = 'hub'
    if (body.rerun === true) source = 'rerun'
    else if (body.source !== undefined && body.source !== null && body.source !== '') {
      if (typeof body.source !== 'string' || !VALID_SOURCES.has(body.source)) {
        throw new DwfError('bad_request', tr('err.badRequest', { message: tr('err.runSource') }))
      }
      source = body.source
    }
    return { cwd, name, workflow, args: resolved.args, source }
  }

  return {
    async health() {
      return { ok: true, plugin: 'dsh-visor', version }
    },

    async list(request) {
      const cwd = requireCwd(query(request).get('cwd') ?? undefined, bindT(lang.current))
      const { projectRoot, globalDir, items } = store.list(cwd)
      return { projectRoot, globalRoot: globalDir, items }
    },

    async get(request) {
      const params = query(request)
      const tr = bindT(lang.current)
      const cwd = requireCwd(params.get('cwd') ?? undefined, tr)
      const name = requireName(params.get('name') ?? undefined, tr)
      // `scope` narrows the lookup to one directory; the store rejects any other value.
      const workflow = store.get(cwd, name, params.get('scope') ?? undefined)
      const shadowed = workflow.scope === 'global'
        && store.list(cwd).items.some((item) => item.name === name && item.scope === 'global' && item.shadowed === true)
      return { ...workflow, shadowed }
    },

    async runs(request) {
      const params = query(request)
      const tr = bindT(lang.current)
      const rawLimit = params.get('limit')
      let limit = 50
      if (rawLimit !== null && rawLimit !== '') {
        const parsed = Number(rawLimit)
        if (!Number.isInteger(parsed) || parsed < 1) throw new DwfError('bad_request', tr('err.badRequest', { message: 'limit must be a positive integer' }))
        limit = Math.min(parsed, 200)
      }
      const name = params.get('name')
      return { items: runs.list({ name: name === null || name === '' ? undefined : name, limit }) }
    },

    /** The timeline of one plugin-started run: memory first, then the file kept from before a restart (9.2). */
    async timeline(request) {
      const tr = bindT(lang.current)
      const runId = query(request).get('runId')
      if (runId === null || runId.trim() === '') throw new DwfError('bad_request', tr('err.runIdRequired'))
      const found = timeline?.get(runId.trim()) ?? timeline?.read?.(runId.trim())
      if (found === undefined) throw new DwfError('not_found', tr('err.timelineMissing'))
      return found
    },

    /** Debounced name availability and shadowing check for ZCode `WorkflowSavePopover`. */
    async checkName(request) {
      const params = query(request)
      const tr = bindT(lang.current)
      const scope = normalizeScope(params.get('scope'), tr, 'project')
      const rawCwd = params.get('cwd')
      const cwd = scope === 'project' ? requireCwd(rawCwd ?? undefined, tr) : optionalCwd(rawCwd, tr)
      const name = params.get('name') ?? ''
      return { ok: true, ...store.checkName(cwd, name, scope, tr) }
    },

    /** SSE live push stream for timeline and runs updates. */
    async events(request) {
      if (!sse) {
        return new Response(': sse unavailable\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform' },
        })
      }
      return sse.subscribe(request?.signal)
    },

    /** Run in a new session at `cwd` (ZCode's "run in a new project session"). */
    async run(request) {
      const tr = bindT(lang.current)
      const body = await readJsonBody(request, tr)
      // Everything that can be checked without an Agent is checked first, so a bad request leaves no empty session behind.
      const { cwd, name, workflow, args, source } = prepareRun(body, tr)
      const { sessionId, agent } = await createSession(ctx, { cwd, title: sessionTitle(lang.current, name), t: tr })
      const created = (code, message) => new DwfError(code, `${message}${tr('err.sessionCreated', { sessionId })}`)
      let outcome
      try {
        // The run belongs to the background job, not to this HTTP request: it outlives the response.
        outcome = await runner.start({
          agent,
          signal: new AbortController().signal,
          workflow,
          args,
          sessionId,
          cwd,
          source,
          workflowScope: workflow.scope ?? null,
        })
      } catch (error) {
        if (!(error instanceof DwfError)) throw error
        throw created(error.code, error.message)
      }
      // The mode needs an approval the route cannot raise: the new session's Agent was asked to run
      // the workflow itself, so the request succeeds and the page can jump to that session.
      if (outcome.handedOff) return { ok: true, handoff: true, sessionId }
      if (!outcome.ok) throw created(outcome.code ?? 'internal', outcome.message)
      // Context for the model when the job settlement wakes it; `inject` does not wake the Agent.
      // A run that already finished (background runs disabled) has no settlement coming, so nothing is injected.
      if (!outcome.foreground) agent.inject(runContextMessage(lang.current, name, args))
      return { ok: true, runId: outcome.runId, jobId: outcome.jobId, sessionId }
    },

    /** Hand the request to a new session's Agent, which writes and test-runs the workflow. */
    async create(request) {
      const tr = bindT(lang.current)
      const body = await readJsonBody(request, tr)
      const cwd = requireCwd(body.cwd, tr)
      const brief = typeof body.brief === 'string' ? body.brief.trim() : ''
      if (brief === '') throw new DwfError('bad_request', tr('err.badRequest', { message: 'brief must be a non-empty string' }))
      const { sessionId, agent } = await createSession(ctx, { cwd, t: tr })
      try { store.ensureDraftsDir(cwd) } catch (error) { warn(ctx, `the drafts directory was not created: ${describeError(error)}`) }
      agent.followup(createWorkflowMessage(brief, store.draftsDirFor(cwd), store.projectDirFor(cwd)))
      return { ok: true, sessionId }
    },

    /** Rewrite only the header block of a saved workflow (9.1); the script stays byte for byte. */
    async updateMeta(request) {
      const tr = bindT(lang.current)
      const body = await readJsonBody(request, tr)
      const cwd = requireCwd(body.cwd, tr)
      const name = requireName(body.name, tr)
      return updateMeta({ store, cwd, name, scope: body.scope, meta: body.meta, t: tr })
    },

    /** Light script editor save: validate header + JS syntax and overwrite an existing workflow file. */
    async updateScript(request) {
      const tr = bindT(lang.current)
      const body = await readJsonBody(request, tr)
      const scope = normalizeScope(body.scope, tr, 'project')
      const cwd = scope === 'project' ? requireCwd(body.cwd, tr) : optionalCwd(body.cwd, tr)
      const name = requireName(body.name, tr)
      if (typeof body.content !== 'string' || body.content.trim() === '') {
        throw new DwfError('bad_request', tr('err.contentRequired'))
      }
      if (Buffer.byteLength(body.content, 'utf8') > MAX_IMPORT_BYTES) {
        throw new DwfError('bad_request', tr('err.contentTooLarge'))
      }
      // Require the target workflow to exist before overwriting.
      store.get(cwd, name, scope)
      const header = parseHeader(body.content, tr)
      if (!header.ok) {
        throw new DwfError('invalid_workflow', tr('err.invalidHeader', { name, error: header.error }))
      }
      const syntax = scriptSyntaxError(body.content)
      if (syntax !== null) {
        throw new DwfError('invalid_workflow', tr('err.scriptSyntax', { name, message: describeError(syntax) }))
      }
      const infoRecord = store.save(cwd, name, body.content, scope)
      if (!infoRecord.valid) {
        throw new DwfError('invalid_workflow', tr('err.saveBroken', { error: infoRecord.error ?? '' }))
      }
      return { ok: true, workflow: infoRecord }
    },

    /** Best-effort stop of a running workflow: cancel its job, else interrupt its subagents (9.1). */
    async stop(request) {
      const tr = bindT(lang.current)
      const body = await readJsonBody(request, tr)
      const runId = typeof body.runId === 'string' ? body.runId.trim() : ''
      if (runId === '') throw new DwfError('bad_request', tr('err.runIdRequired'))
      return stopRun({ ctx, subagentsRef, runs, timeline, runId, t: tr })
    },

    async remove(request) {
      const tr = bindT(lang.current)
      const body = await readJsonBody(request, tr)
      const cwd = requireCwd(body.cwd, tr)
      const name = requireName(body.name, tr)
      // `scope` names the one directory to delete from; without it the project copy goes first.
      const { path: removedPath, scope } = store.delete(cwd, name, body.scope)
      return { ok: true, path: removedPath, scope }
    },

    /**
     * Promote a project workflow to global scope:
     * - `mode: 'copy'` (default): backward-compatible raw copy via `store.promote`.
     * - `mode: 'ai'`: open a session with a ZCode-faithful generalization prompt.
     */
    async promote(request) {
      const tr = bindT(lang.current)
      const body = await readJsonBody(request, tr)
      const cwd = requireCwd(body.cwd, tr)
      const name = requireName(body.name, tr)
      const mode = body.mode === undefined || body.mode === null || body.mode === '' ? 'copy' : body.mode
      if (mode === 'copy') {
        // Promoting always copies the project workflow; a `scope` in the body is ignored.
        return { ok: true, path: store.promote(cwd, name).path }
      }
      if (mode !== 'ai') {
        throw new DwfError('bad_request', tr('err.badRequest', { message: tr('err.promoteMode') }))
      }
      const workflow = store.get(cwd, name, 'project')
      const { sessionId, agent } = typeof body.sessionId === 'string' && body.sessionId.trim() !== ''
        ? await resolveExistingSession(ctx, { sessionId: body.sessionId.trim(), t: tr })
        : await createSession(ctx, { cwd, title: promoteSessionTitle(lang.current, name), t: tr })
      agent.followup(createPromoteMessage({ name: workflow.name, path: workflow.path, lang: lang.current }))
      return { ok: true, mode: 'ai', sessionId }
    },

    /** Move a global workflow to a project's `.dsh/workflows/` directory. */
    async moveToProject(request) {
      const tr = bindT(lang.current)
      const body = await readJsonBody(request, tr)
      const cwd = requireCwd(body.cwd, tr)
      const name = requireName(body.name, tr)
      const force = body.force === true
      const moved = store.moveToProject(cwd, name, { force })
      return { ok: true, workflow: moved.workflow }
    },

    /** Revise an existing saved workflow in a dedicated session with `REVISE_ZH` / `REVISE_EN`. */
    async revise(request) {
      const tr = bindT(lang.current)
      const body = await readJsonBody(request, tr)
      const name = requireName(body.name, tr)
      const rawScope = body.scope
      if (rawScope !== undefined && rawScope !== null && rawScope !== '' && rawScope !== 'project' && rawScope !== 'global') {
        throw new DwfError('bad_request', tr('err.badRequest', { message: tr('err.scopeValue') }))
      }
      const requestedScope = rawScope === 'project' || rawScope === 'global' ? rawScope : undefined
      let cwd = optionalCwd(body.cwd, tr)
      const requestedSessionId = typeof body.sessionId === 'string' && body.sessionId.trim() !== '' ? body.sessionId.trim() : undefined

      let existingSession
      if (requestedSessionId !== undefined) {
        existingSession = await resolveExistingSession(ctx, { sessionId: requestedSessionId, t: tr })
        if (cwd === undefined) cwd = sessionCwd(ctx, existingSession.agent)
      }
      if (cwd === undefined) {
        if (requestedScope === 'global') cwd = fs.existsSync(store.dshHome) ? store.dshHome : process.cwd()
        else cwd = requireCwd(undefined, tr)
      }

      const workflow = store.get(cwd, name, requestedScope)
      const instructions = typeof body.instructions === 'string' ? body.instructions : ''
      const { sessionId, agent } = existingSession
        ?? await createSession(ctx, { cwd, title: reviseSessionTitle(lang.current, name), t: tr })
      agent.followup(createReviseMessage({
        name: workflow.name,
        path: workflow.path,
        scope: workflow.scope,
        instructions,
        lang: lang.current,
      }))
      return { ok: true, sessionId, workflow: { name: workflow.name, scope: workflow.scope, path: workflow.path } }
    },

    /** 1-Click direct save from explicit script or session events (0 LLM tokens). */
    async saveFromSession(request) {
      const tr = bindT(lang.current)
      const body = await readJsonBody(request, tr)
      const name = requireName(body.name, tr)
      const scope = normalizeScope(body.scope, tr, 'project')
      let cwd = optionalCwd(body.cwd, tr)
      if (scope === 'project' && cwd === undefined && typeof body.sessionId !== 'string' && typeof body.runId !== 'string') {
        cwd = requireCwd(undefined, tr)
      }
      const force = body.force === true

      let scriptBody
      let fallbackMeta = {}
      const runId = typeof body.runId === 'string' && body.runId.trim() !== '' ? body.runId.trim() : undefined
      let sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() !== '' ? body.sessionId.trim() : undefined
      if (runId !== undefined && (sessionId === undefined || (scope === 'project' && cwd === undefined))) {
        const matched = runs.list({ limit: MAX_RUNS }).find((item) => (item.runId !== undefined && String(item.runId) === runId) || item.id === runId)
        if (matched) {
          if (sessionId === undefined) sessionId = matched.sessionId
          if (cwd === undefined && typeof matched.cwd === 'string' && path.isAbsolute(matched.cwd) && fs.existsSync(matched.cwd)) {
            cwd = matched.cwd
          }
        }
      }
      if (typeof body.script === 'string') {
        if (body.script.trim() === '') throw new DwfError('bad_request', tr('err.scriptRequired'))
        const stripped = stripOptionalHeader(body.script, tr, name)
        scriptBody = stripped.body
        fallbackMeta = stripped.meta
        if (scope === 'project' && cwd === undefined && sessionId !== undefined) {
          const { agent } = await resolveExistingSession(ctx, { sessionId, t: tr })
          cwd = requireCwd(sessionCwd(ctx, agent), tr)
        }
      } else {
        if (sessionId === undefined && runId === undefined) {
          throw new DwfError('bad_request', tr('err.scriptRequired'))
        }
        if (sessionId === undefined) throw new DwfError('not_found', tr('err.saveFromSessionMissing'))
        const { agent } = await resolveExistingSession(ctx, { sessionId, t: tr })
        if (scope === 'project' && cwd === undefined) {
          cwd = requireCwd(sessionCwd(ctx, agent), tr)
        }
        const events = agent?.session?.snapshotEvents?.() ?? []
        const call = lastSuccessfulWorkflowCall(events, { runId })
        if (call === undefined) throw new DwfError('not_found', tr('err.saveFromSessionMissing'))
        const stripped = stripOptionalHeader(call.script, tr, name)
        scriptBody = stripped.body
        fallbackMeta = {
          description: call.meta?.description ?? stripped.meta.description,
          whenToUse: call.meta?.whenToUse ?? stripped.meta.whenToUse,
          args: Object.keys(stripped.meta.args ?? {}).length > 0 ? stripped.meta.args : inferArgSpecs(call.args),
        }
      }

      if (scope === 'project') cwd = requireCwd(cwd, tr)
      const check = store.checkName(cwd, name, scope, tr)
      if (!check.valid) throw new DwfError(check.exists ? 'exists' : 'invalid_name', check.reason ?? tr('err.nameInvalid', { name }))
      if (check.exists && !force) {
        const existing = store.get(cwd, name, scope)
        throw new DwfError('exists', tr(scope === 'global' ? 'err.saveExistsGlobal' : 'err.saveExists', { name, path: existing.path }))
      }

      const syntax = scriptSyntaxError(scriptBody)
      if (syntax !== null) {
        throw new DwfError('invalid_workflow', tr('err.scriptSyntax', { name, message: describeError(syntax) }))
      }

      let description = fallbackMeta.description
      if (body.description !== undefined && body.description !== null) {
        if (typeof body.description !== 'string') throw new DwfError('bad_request', tr('err.metaDescription'))
        if (body.description.trim() !== '') description = body.description.trim()
      }
      if (typeof description !== 'string' || description.trim() === '') description = name
      description = description.trim()
      if (description.includes('*/')) throw new DwfError('bad_request', tr('err.metaBlockEnd', { field: 'description' }))
      requireLineFits('description: ', description, 'description', tr)

      let whenToUse = fallbackMeta.whenToUse
      if (body.whenToUse !== undefined) {
        if (body.whenToUse === null || body.whenToUse === '') whenToUse = undefined
        else if (typeof body.whenToUse === 'string') {
          const trimmed = body.whenToUse.trim()
          if (trimmed.includes('*/')) throw new DwfError('bad_request', tr('err.metaBlockEnd', { field: 'whenToUse' }))
          requireLineFits('whenToUse: ', trimmed, 'whenToUse', tr)
          whenToUse = trimmed === '' ? undefined : trimmed
        } else {
          throw new DwfError('bad_request', tr('err.metaWhenToUseString'))
        }
      }

      const args = body.args !== undefined ? normalizeArgs(body.args, tr).args : (fallbackMeta.args ?? {})
      let composed
      try {
        composed = composeWorkflowFile({ description, ...(whenToUse !== undefined ? { whenToUse } : {}), args }, scriptBody)
      } catch (error) {
        if (error?.name === 'HeaderError') throw new DwfError('bad_request', tr(error.code, error.params))
        throw error
      }
      const verified = parseHeader(composed, tr)
      if (!verified.ok) throw new DwfError('invalid_workflow', tr('err.saveBroken', { error: verified.error }))

      const infoRecord = store.save(cwd, name, composed, scope)
      if (!infoRecord.valid) throw new DwfError('invalid_workflow', tr('err.saveBroken', { error: infoRecord.error ?? '' }))
      const shadowing = store.findShadowing(cwd, name, scope)
      return { ok: true, workflow: { ...infoRecord, ...(shadowing ? { shadowing } : {}) } }
    },

    /**
     * Import a workflow file by content:
     * - `.dwf.js` (or valid JS with workflow header): validate syntax + header and save directly (0 LLM tokens).
     * - `.dwf.ts` / TypeScript: stage into drafts dir and hand off to a new session with `createImportMessage`.
     */
    async importFile(request) {
      const tr = bindT(lang.current)
      const body = await readJsonBody(request, tr)
      if (typeof body.content !== 'string' || body.content.trim() === '') {
        throw new DwfError('bad_request', tr('err.contentRequired'))
      }
      if (Buffer.byteLength(body.content, 'utf8') > MAX_IMPORT_BYTES) {
        throw new DwfError('bad_request', tr('err.contentTooLarge'))
      }
      const filename = typeof body.filename === 'string' && body.filename.trim() !== '' ? body.filename.trim() : undefined
      const scope = normalizeScope(body.scope, tr, 'project')
      const force = body.force === true

      const isExplicitTs = filename !== undefined && /\.(?:dwf\.)?ts$/i.test(filename)
      const isExplicitJs = filename !== undefined && /\.(?:dwf\.)?js$/i.test(filename)

      let mode
      if (isExplicitTs) mode = 'handoff'
      else if (isExplicitJs) mode = 'direct'
      else {
        const header = parseHeader(body.content, tr)
        if (!header.ok) {
          throw new DwfError('invalid_workflow', tr('import.badHeader', { path: filename ?? '<content>', error: header.error }))
        }
        const syntax = scriptSyntaxError(body.content)
        mode = syntax === null ? 'direct' : (TS_HINT_RE.test(body.content) ? 'handoff' : 'direct')
      }

      if (mode === 'direct') {
        const rawName = body.name ?? deriveStem(filename)
        const name = requireName(rawName, tr)
        const cwd = scope === 'project' ? requireCwd(body.cwd, tr) : optionalCwd(body.cwd, tr)
        const header = parseHeader(body.content, tr)
        if (!header.ok) {
          throw new DwfError('invalid_workflow', tr('err.invalidHeader', { name, error: header.error }))
        }
        const syntax = scriptSyntaxError(body.content)
        if (syntax !== null) {
          throw new DwfError('invalid_workflow', tr('err.scriptSyntax', { name, message: describeError(syntax) }))
        }
        const check = store.checkName(cwd, name, scope, tr)
        if (!check.valid) throw new DwfError(check.exists ? 'exists' : 'invalid_name', check.reason ?? tr('err.nameInvalid', { name }))
        if (check.exists && !force) {
          const existing = store.get(cwd, name, scope)
          throw new DwfError('exists', tr(scope === 'global' ? 'err.saveExistsGlobal' : 'err.saveExists', { name, path: existing.path }))
        }
        const infoRecord = store.save(cwd, name, body.content, scope)
        if (!infoRecord.valid) {
          throw new DwfError('invalid_workflow', tr('err.saveBroken', { error: infoRecord.error ?? '' }))
        }
        return { ok: true, mode: 'direct', workflow: infoRecord }
      }

      // TypeScript / `.dwf.ts` AI handoff.
      const cwd = requireCwd(body.cwd, tr)
      const header = parseHeader(body.content, tr)
      if (!header.ok) {
        throw new DwfError('invalid_workflow', tr('import.badHeader', { path: filename ?? '<content>', error: header.error }))
      }
      const candidate = typeof body.name === 'string' && body.name.trim() !== '' ? body.name.trim() : deriveStem(filename)
      const meta = {
        ...(isValidName(candidate) ? { name: candidate } : {}),
        description: header.description,
        ...(header.whenToUse === undefined ? {} : { whenToUse: header.whenToUse }),
        args: header.args,
      }
      const draftsDir = store.ensureDraftsDir(cwd)
      const safeStem = (candidate ?? 'imported').replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^\.+|\.+$/g, '') || 'imported'
      const stagedPath = path.join(draftsDir, `_import-${safeStem}-${randomUUID().slice(0, 8)}.dwf.ts`)
      try {
        writeAtomic(stagedPath, body.content)
      } catch (error) {
        throw new DwfError('internal', tr('err.writeFailed', { message: describeError(error) }))
      }
      const { sessionId, agent } = await createSession(ctx, { cwd, t: tr })
      agent.followup(createImportMessage(stagedPath, meta, { draftsDir, savedDir: store.projectDirFor(cwd) }, lang.current, { scope }))
      return { ok: true, mode: 'handoff', sessionId, sourcePath: stagedPath }
    },
  }
}

/** Wrap one handler: JSON out (or pass-through `Response` for SSE), `{ error }` for `DwfError` (4xx/500) and unexpected throws (500). */
export function wrapHandler(handler, lang) {
  return async (request) => {
    try {
      const result = await handler(request)
      if (result instanceof Response) return result
      return json(200, result)
    } catch (error) {
      if (error instanceof DwfError) return json(statusOf(error.code), { error: { code: error.code, message: error.message } })
      return json(500, { error: { code: 'internal', message: bindT(lang.current)('err.internal', { message: describeError(error) }) } })
    }
  }
}

/**
 * Register every route on the connection service.
 * Call it from a context that can see `connection` (for example inside `ctx.inject(['connection'], …)`).
 * Guards each route registration with try/catch in case another plugin (e.g. standalone `dsh-workflows`)
 * already registered the same path.
 * @returns {() => Promise<void> | undefined} disposer, or `undefined` when no connection service exists.
 */
export function registerRoutes(ctx, deps) {
  const connection = deps.connection ?? safeGet(ctx, 'connection') ?? deps.connectionFallback
  if (connection === undefined || typeof connection.fetch?.register !== 'function') {
    infoNoConnection(ctx)
    return undefined
  }
  const handlers = createHandlers(deps)
  const disposers = []
  for (const [method, suffix, name] of ROUTES) {
    const routePath = `${API_BASE}${suffix}`
    try {
      const disposer = connection.fetch.register({
        path: routePath,
        methods: [method],
        requestBody: 'buffered',
        fetch: wrapHandler(handlers[name], deps.lang),
      })
      if (typeof disposer === 'function') disposers.push(disposer)
      else if (typeof disposer?.dispose === 'function') disposers.push(() => disposer.dispose())
    } catch (error) {
      warn(ctx, `failed to register route ${method} ${routePath} (may already be registered by another plugin): ${describeError(error)}`)
    }
  }
  return () => {
    deps.sse?.closeAll?.()
    const pending = []
    for (const dispose of disposers.splice(0)) {
      try {
        const result = dispose()
        if (result && typeof result.then === 'function') pending.push(result)
      } catch { /* ignore */ }
    }
    return pending.length > 0 ? Promise.allSettled(pending).then(() => undefined) : undefined
  }
}
