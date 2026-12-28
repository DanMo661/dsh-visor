import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { applyWorkflows } from '../../lib/workflows/plugin.js'
import { createLang, readLocalePreference, systemLocale } from '../../lib/workflows/locale.js'
import { createSession, sessionCwd } from '../../lib/workflows/sessions.js'
import { createStore } from '../../lib/workflows/store.js'
import { RunStore } from '../../lib/workflows/runs.js'
import { bindT } from '../../lib/workflows/i18n.js'

const SESSION = { id: 'session-1', session: { header: { cwd: path.resolve('C:\\proj') } } }

test('services: a session is created through sessionController, joined to its workspace and titled', async () => {
  const calls = { created: [], resolved: [], attached: [], renamed: [] }
  const agent = { id: 'session-9', session: { id: 'session-9' } }
  const ctx = {
    get: (name) => ({
      sessionController: {
        create: async (request) => { calls.created.push(request); return { sessionId: 'session-9', agentPreset: 'standard' } },
        resolveAgent: async (id) => { calls.resolved.push(id); return { agent } },
      },
      workspaceRegistry: { resolveByPath: async (cwd) => ({ id: 'w', attachSession: async (id) => calls.attached.push([cwd, id]) }) },
      sessionTitle: { rename: (session, title) => { calls.renamed.push([session, title]); return { title } } },
    }[name]),
  }
  const result = await createSession(ctx, { cwd: 'C:\\proj', title: '工作流：demo', t: bindT('zh') })
  assert.deepEqual(result, { sessionId: 'session-9', agent })
  assert.deepEqual(calls.created, [{ cwd: 'C:\\proj' }])
  assert.deepEqual(calls.resolved, ['session-9'])
  assert.deepEqual(calls.attached, [['C:\\proj', 'session-9']])
  assert.deepEqual(calls.renamed, [[agent.session, '工作流：demo']])
  await createSession(ctx, { cwd: 'C:\\proj', t: bindT('zh') })
  assert.equal(calls.renamed.length, 1)
})

test('services: workspace and title failures are logged, not raised', async () => {
  const warnings = []
  const agent = { session: {} }
  const ctx = {
    logger: { warn: (message) => warnings.push(message) },
    get: (name) => ({
      sessionController: { create: async () => ({ sessionId: 's' }), resolveAgent: async () => ({ agent }) },
      workspaceRegistry: { resolveByPath: async () => { throw new Error('registry down') } },
      sessionTitle: { rename: () => { throw new Error('title too long') } },
    }[name]),
  }
  const result = await createSession(ctx, { cwd: 'C:\\proj', title: 'x', t: bindT('en') })
  assert.equal(result.sessionId, 's')
  assert.equal(warnings.length, 2)
  assert.match(warnings[0], /did not join the workspace .*registry down/)
  assert.match(warnings[1], /was not named: title too long/)
  const bare = { get: (name) => ({ sessionController: { create: async () => ({ sessionId: 's' }), resolveAgent: async () => ({ agent }) } }[name]) }
  assert.equal((await createSession(bare, { cwd: 'C:\\proj', title: 'x', t: bindT('en') })).agent, agent)
})

test('services: missing or failing session creation surfaces as typed errors', async () => {
  const en = bindT('en')
  const withController = (sessionController) => ({ get: (name) => (name === 'sessionController' ? sessionController : undefined) })
  await assert.rejects(createSession({ get: () => undefined }, { cwd: 'C:\\p', t: en }), (error) => error.code === 'unavailable' && error.message === en('err.sessionUnavailable'))
  await assert.rejects(createSession(withController({ create: async () => ({}) }), { cwd: 'C:\\p', t: en }), (error) => error.code === 'unavailable')
  const refusing = withController({ create: async () => { throw new Error('disk full') }, resolveAgent: async () => ({}) })
  await assert.rejects(createSession(refusing, { cwd: 'C:\\p', t: en }), (error) => error.code === 'internal' && error.message === en('err.sessionCreate', { message: 'disk full' }))
  const noId = withController({ create: async () => ({}), resolveAgent: async () => ({}) })
  await assert.rejects(createSession(noId, { cwd: 'C:\\p', t: en }), (error) => error.code === 'internal' && /no session id/.test(error.message))
  const noAgent = withController({ create: async () => ({ sessionId: 's' }), resolveAgent: async () => ({ error: { code: 'session/not-found', message: 'gone' } }) })
  await assert.rejects(createSession(noAgent, { cwd: 'C:\\p', t: en }), (error) => error.code === 'internal' && error.message === en('err.sessionCreate', { message: 'gone' }))
  const noMessage = withController({ create: async () => ({ sessionId: 's' }), resolveAgent: async () => ({}) })
  await assert.rejects(createSession(noMessage, { cwd: 'C:\\p', t: en }), (error) => error.code === 'internal' && error.message === en('err.sessionCreate', { message: 'the session has no live Agent' }))
})

test('services: the session cwd prefers the effective directory, then the header, then the process cwd', () => {
  const effective = { get: (name) => (name === 'workingDirectory' ? { get: () => path.resolve('C:\\elsewhere') } : undefined) }
  assert.equal(sessionCwd(effective, SESSION), path.resolve('C:\\elsewhere'))
  assert.equal(sessionCwd({ get: () => undefined }, SESSION), path.resolve('C:\\proj'))
  assert.equal(sessionCwd({ get: () => undefined }, { id: 'x' }), process.cwd())
  assert.equal(sessionCwd({ get: () => ({ get: () => 'relative' }) }, { id: 'x', session: { header: { cwd: 'also-relative' } } }), process.cwd())
  assert.equal(sessionCwd({ get: () => { throw new Error('no service') } }, SESSION), path.resolve('C:\\proj'))
})

test('services: the language follows the explicit UI preference, else the Host locale', () => {
  assert.equal(readLocalePreference({ get: () => undefined }), undefined)
  assert.equal(readLocalePreference({ get: () => ({}) }), undefined)
  const withLocale = (preference) => ({ get: (name) => (name === 'settings' ? { describe: () => [{ ns: 'ui-settings', value: {} }, { ns: 'locale', value: preference === undefined ? {} : { preference } }] } : undefined) })
  assert.equal(readLocalePreference(withLocale(undefined)), undefined)
  assert.equal(readLocalePreference(withLocale('zh-CN')), 'zh')
  assert.equal(readLocalePreference(withLocale('en-US')), 'en')
  assert.equal(readLocalePreference(withLocale('ja')), 'en')
  assert.equal(readLocalePreference({ get: () => ({ describe: () => { throw new Error('nope') } }) }), undefined)
  assert.match(String(systemLocale()), /^[a-z]{2,3}(-[A-Za-z0-9]+)*$/i)

  const listeners = {}
  let localeDisposed = 0
  const ctx = {
    on: (name, fn) => {
      listeners[name] = fn
      return () => { localeDisposed += 1; delete listeners[name] }
    },
    get: (name) => (name === 'settings' ? { describe: () => [{ ns: 'locale', value: { preference: 'en' } }] } : undefined),
  }
  const lang = createLang(ctx)
  assert.equal(lang.current, 'en')
  ctx.get = () => ({ describe: () => [{ ns: 'locale', value: { preference: 'zh' } }] })
  assert.equal(lang.current, 'en')
  listeners['settings/document-updated']('other')
  assert.equal(lang.current, 'en')
  listeners['settings/document-updated']('locale')
  assert.equal(lang.current, 'zh')
  lang.refresh()
  assert.equal(lang.current, 'zh')
  lang.dispose()
  lang.dispose()
  assert.equal(localeDisposed, 1)
  assert.equal(listeners['settings/document-updated'], undefined)
})

function fakeContext({ connection, home }) {
  const state = { commands: [], effects: [], events: {}, injections: [], routes: [], disposed: 0 }
  const ctx = {
    logger: { info() {}, warn() {} },
    commands: { register: (definition) => { state.commands.push(definition); return () => { state.commands.pop() } } },
    tools: { execute: async () => ({ results: [] }) },
    on: (name, fn) => { state.events[name] = fn; return () => {} },
    effect: (fn, label) => { const dispose = fn(); state.effects.push({ label, dispose }); return dispose },
    inject: (deps, fn) => { state.injections.push(deps); if (connection || deps.includes('remote')) fn(ctx) },
    get: (name) => ({ connection: connection ? { fetch: { register: (route) => { state.routes.push(route); return async () => {} } } } : undefined, 'profileContext': { home } }[name]),
  }
  return { ctx, state }
}

test('index: applyWorkflows wires the command, the end listener, the run records and the routes', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwf-apply-'))
  let settle = async () => {}
  t.after(async () => { await settle(); fs.rmSync(tmp, { recursive: true, force: true }) })
  const home = path.join(tmp, 'home')
  fs.mkdirSync(path.join(home, 'dsh-workflows'), { recursive: true })
  const base = { name: 'n', scope: 'project', args: {}, sessionId: 's', cwd: 'c', startedAt: '2026-12-01T00:00:00.000Z', status: 'running' }
  fs.writeFileSync(path.join(home, 'dsh-workflows', 'runs.json'), JSON.stringify([
    { ...base, id: 'run_x', runId: 'r-x' },
    { ...base, id: 'run_me', runId: 'r-me', owner: { pid: process.pid } },
    { ...base, id: 'run_gone', runId: 'r-gone', owner: { pid: 2147483646 } },
  ]))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { ctx, state } = fakeContext({ connection: true, home })
    applyWorkflows(ctx)
    const flush = state.effects.find((effect) => /flush run records/.test(effect.label))
    settle = () => flush.dispose()
    assert.equal(state.commands.length, 1)
    const [command] = state.commands
    assert.equal(command.name, 'workflow')
    assert.equal(typeof command.description, 'string')
    assert.equal(typeof command.input.hint, 'string')
    assert.equal(command.recordInput, undefined)
    assert.equal(typeof state.events['workflow/end'], 'function')
    assert.equal(state.routes.length, 18)
    assert.deepEqual(Object.keys(state.events).filter((name) => name.startsWith('workflow/')).sort(), ['workflow/agent-end', 'workflow/agent-start', 'workflow/end', 'workflow/log', 'workflow/phase', 'workflow/start'])
    state.events['workflow/phase']({ id: 'r-me', meta: { name: 'n' } }, 'reviewing')
    assert.deepEqual(state.injections, [['remote', 'remote.subagents'], ['connection']])
    assert.ok(state.effects.some((effect) => /flush run records/.test(effect.label)))
    assert.equal(state.events['workflow/end']({ id: 'r-me' }, { stopReason: 'completed', agentsStarted: 1 }), true)
    await state.effects.find((effect) => /flush run records/.test(effect.label)).dispose()
    const runs = JSON.parse(fs.readFileSync(path.join(home, 'dsh-workflows', 'runs.json'), 'utf8'))
    const byId = Object.fromEntries(runs.map((run) => [run.id, run]))
    assert.equal(byId.run_x.status, 'failed')
    assert.equal(byId.run_x.summary, bindT(command.description === bindT('zh')('cmd.description') ? 'zh' : 'en')('runs.interrupted'))
    assert.equal(byId.run_gone.status, 'failed')
    assert.equal(byId.run_me.status, 'completed')
    assert.equal(byId.run_me.summary, undefined)
    assert.deepEqual(byId.run_me.owner, { pid: process.pid })

    assert.equal(state.events['workflow/end']({ id: 'unknown' }, { stopReason: 'completed' }), false)
    const agent = { id: 'session-1', session: { header: { cwd: tmp } } }
    const result = await command.handler({ agent, rawInput: '', signal: new AbortController().signal, attachments: [] })
    assert.equal(result.kind, 'success')
    assert.equal(state.commands[0], command)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('index: without a connection service the routes are skipped and the command still works', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwf-apply-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const home = path.join(tmp, 'home')
  const { ctx, state } = fakeContext({ connection: false, home })
  applyWorkflows(ctx)
  assert.equal(state.routes.length, 0)
  assert.equal(state.commands.length, 1)
  assert.equal(fs.existsSync(path.join(home, 'dsh-workflows', 'runs.json')), false)
  const agent = { id: 'session-1', session: { header: { cwd: tmp } } }
  const result = await state.commands[0].handler({ agent, rawInput: 'list', signal: new AbortController().signal, attachments: [] })
  assert.equal(result.kind, 'success')
})

test('services: the store and the run records share the plugin data directory', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwf-dirs-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const store = createStore({ env: { DSH_HOME: tmp }, t: bindT('en') })
  assert.equal(store.dataDir, path.join(tmp, 'dsh-workflows'))
  assert.equal(store.globalDir, path.join(tmp, 'workflows'))
  assert.equal(new RunStore({ dir: store.dataDir }).file, path.join(tmp, 'dsh-workflows', 'runs.json'))
})

test('index: late-arriving real connection replaces connectionFallback routes and dispose cleans up locale listener', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwf-late-conn-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const home = path.join(tmp, 'home')
  const fallbackRoutes = new Set()
  const realRoutes = new Set()
  const fallbackConn = {
    fetch: {
      register: (route) => {
        fallbackRoutes.add(route.path)
        return () => { fallbackRoutes.delete(route.path) }
      },
    },
  }
  const realConn = {
    fetch: {
      register: (route) => {
        realRoutes.add(route.path)
        return () => { realRoutes.delete(route.path) }
      },
    },
  }
  let deliverConnection = null
  let localeOffCount = 0
  const ctx = {
    logger: { info() {}, warn() {} },
    commands: { register: () => () => {} },
    tools: { execute: async () => ({ results: [] }) },
    on: (name) => {
      if (name === 'settings/document-updated') return () => { localeOffCount += 1 }
      return () => {}
    },
    effect: (fn) => fn(),
    inject: (deps, fn) => {
      if (deps.includes('connection')) {
        deliverConnection = () => fn({ get: (name) => (name === 'connection' ? realConn : undefined) })
      }
      return () => {}
    },
    get: (name) => (name === 'profileContext' ? { home } : undefined),
  }
  const dispose = applyWorkflows(ctx, { version: '1.0.2', connectionFallback: fallbackConn })
  assert.equal(fallbackRoutes.size, 18)
  assert.equal(realRoutes.size, 0)
  // Real connection arrives later -> fallback routes are unmounted and replaced on real connection.
  deliverConnection()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(fallbackRoutes.size, 0)
  assert.equal(realRoutes.size, 18)
  await dispose()
  assert.equal(realRoutes.size, 0)
  assert.equal(localeOffCount, 1)
})

test('index: Cordis traceable connection proxy handoff keeps all 18 workflow routes registered with duplicate-rejecting fetch.register', async (t) => {
  const { apply: applyRoot } = await import('../../index.js')
  for (const asyncDispose of [false, true]) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `dwf-cordis-${asyncDispose ? 'async' : 'sync'}-`))
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
    const fetchRoutes = new Map()
    const warnings = []
    const makeConnectionProxy = (ownerTag) => ({
      __ownerTag: ownerTag,
      fetch: {
        register(route) {
          if (fetchRoutes.has(route.path)) {
            throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} is already registered`)
          }
          fetchRoutes.set(route.path, route)
          if (asyncDispose) {
            return async () => {
              await new Promise((resolve) => setImmediate(resolve))
              fetchRoutes.delete(route.path)
            }
          }
          return () => {
            fetchRoutes.delete(route.path)
          }
        },
      },
    })

    const rootCtx = {
      logger: { info() {}, warn: (msg) => warnings.push(msg) },
      get(name) {
        if (name === 'connection') return makeConnectionProxy('root')
        if (name === 'credentials') return { resolve: async () => undefined }
        if (name === 'profileContext') return { home: tmp }
        return undefined
      },
      inject(deps, cb) {
        if (deps.includes('commands')) {
          const wfEffects = []
          const wfCtx = {
            logger: rootCtx.logger,
            commands: { register: () => () => {} },
            tools: { execute: async () => ({ results: [] }) },
            on: () => () => {},
            effect: (fn) => {
              const d = fn()
              if (typeof d === 'function') wfEffects.push(d)
              return d
            },
            get(name) {
              if (name === 'commands') return wfCtx.commands
              if (name === 'tools') return wfCtx.tools
              if (name === 'profileContext') return { home: tmp }
              return undefined
            },
            inject(innerDeps, innerCb) {
              if (innerDeps.includes('connection')) {
                Promise.resolve().then(() => {
                  innerCb({
                    logger: rootCtx.logger,
                    get: (name) => (name === 'connection' ? makeConnectionProxy('web-child') : undefined),
                    effect: (fn) => {
                      const d = fn()
                      if (typeof d === 'function') wfEffects.push(d)
                      return d
                    },
                  })
                })
              }
              return () => {}
            },
          }
          Promise.resolve().then(() => cb(wfCtx))
          return async () => {
            for (const d of wfEffects.splice(0).reverse()) await d()
          }
        }
        return () => {}
      },
    }

    const dispose = applyRoot(rootCtx, {})
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(warnings.length, 0, `unexpected warnings (asyncDispose=${asyncDispose}): ${warnings.join('; ')}`)
    assert.equal(fetchRoutes.has('/api/dsh-visor/quota'), true)
    assert.equal(fetchRoutes.has('/api/dsh-workflows/list'), true)
    assert.equal(fetchRoutes.has('/api/dsh-workflows/health'), true)
    assert.equal(fetchRoutes.has('/api/dsh-workflows/update-script'), true)
    assert.equal(fetchRoutes.size, 19)

    const listRes = await fetchRoutes.get('/api/dsh-workflows/list').fetch(
      new Request(`http://dsh.internal/api/dsh-workflows/list?cwd=${encodeURIComponent(tmp)}`),
    )
    assert.equal(listRes.status, 200)
    const listBody = await listRes.json()
    assert.ok(Array.isArray(listBody.items))

    // Validate POST /api/dsh-workflows/update-script: 404 on missing, 422/400 on bad syntax, 200 on valid edit.
    const wfDir = path.join(tmp, '.dsh', 'workflows')
    fs.mkdirSync(wfDir, { recursive: true })
    const validScript = '/* dsh-workflow\ndescription: Demo\n*/\nphase("One")\nreturn "ok"\n'
    const missingRes = await fetchRoutes.get('/api/dsh-workflows/update-script').fetch(
      new Request('http://dsh.internal/api/dsh-workflows/update-script', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd: tmp, name: 'demo', scope: 'project', content: validScript }),
      }),
    )
    assert.equal(missingRes.status, 404)
    fs.writeFileSync(path.join(wfDir, 'demo.dwf.js'), validScript, 'utf8')
    const badRes = await fetchRoutes.get('/api/dsh-workflows/update-script').fetch(
      new Request('http://dsh.internal/api/dsh-workflows/update-script', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd: tmp, name: 'demo', scope: 'project', content: '/* dsh-workflow\ndescription: Demo\n*/\nfunction (broken {' }),
      }),
    )
    assert.ok(badRes.status >= 400 && badRes.status < 500)
    const updatedScript = '/* dsh-workflow\ndescription: Updated\n*/\nphase("Two")\nreturn "done"\n'
    const okRes = await fetchRoutes.get('/api/dsh-workflows/update-script').fetch(
      new Request('http://dsh.internal/api/dsh-workflows/update-script', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cwd: tmp, name: 'demo', scope: 'project', content: updatedScript }),
      }),
    )
    assert.equal(okRes.status, 200)
    assert.equal(fs.readFileSync(path.join(wfDir, 'demo.dwf.js'), 'utf8'), updatedScript)

    await dispose()
    assert.equal(fetchRoutes.size, 0)
  }
})
