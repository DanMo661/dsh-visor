/**
 * Wave 1 integration & ZCode-fidelity unit tests (`dsh-visor` host merge):
 * - Combined quota + workflows lifecycle in `index.js` under strict Cordis 4.2 Proxy
 * - `stop.js` ReflectService safety & `subagentsRef` + absent `interruptByParent`
 * - Duplicate command/route registration conflict guard
 * - ZCode workflow naming (`My_Flow.v2`, `my-flow`, rejecting `..`, `con`, trailing `.`)
 * - `/workflow save <name> --global --force`
 * - `GET /api/dsh-workflows/check-name`
 * - `POST /api/dsh-workflows/save-from-session`
 * - `POST /api/dsh-workflows/move-to-project`
 * - `POST /api/dsh-workflows/revise`
 * - `POST /api/dsh-workflows/promote` (`mode: 'copy'` and `mode: 'ai'`)
 * - `POST /api/dsh-workflows/import-file` (`.dwf.js` direct & `.dwf.ts` AI handoff)
 * - `GET /api/dsh-workflows/events` SSE live push & abort/dispose cleanup
 * - Run provenance `source` & `workflowScope` persistence
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply as applyRoot, inject as rootInject } from '../../index.js'
import { bindT } from '../../lib/workflows/i18n.js'
import { isValidName } from '../../lib/workflows/names.js'
import { parseInput } from '../../lib/workflows/grammar.js'
import { createHandlers, wrapHandler } from '../../lib/workflows/routes.js'
import { stopRun } from '../../lib/workflows/stop.js'
import { createRunner } from '../../lib/workflows/runner.js'
import { RunStore } from '../../lib/workflows/runs.js'
import { createStore } from '../../lib/workflows/store.js'
import { createTimelineStore } from '../../lib/workflows/timeline.js'

const zh = bindT('zh')

const GOOD_DWF = `/* dsh-workflow
description: checks repo
whenToUse: before PR
args:
  target:
    type: string
    required: true
*/
phase('scan')
return { target: args.target }
`

const TS_DWF = `/* zcode-workflow
description: typescript workflow
args:
  focus:
    type: string
    required: true
*/
interface Report { ok: boolean }
const res = await ask<Report>('checker', { system: 'readonly' }, args.focus)
return res as const
`

function tmpSetup(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'visor-merge-'))
  const home = path.join(tmp, 'home')
  const project = path.join(tmp, 'proj')
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  fs.mkdirSync(home, { recursive: true })
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  return { tmp, home, project }
}

/**
 * Build a strict Cordis 4.2-style Proxy context that throws whenever ANY property
 * is accessed on `ctx` that is not in `declaredInject` (except standard context methods).
 */
function createStrictCordisEnv({ home, project, registerThrows = false, remoteProxyThrows = true } = {}) {
  const routes = new Map()
  const commands = new Map()
  const events = new Map()
  const followups = []
  const injectedMessages = []
  const executed = []
  const warnings = []
  const killedJobs = []
  const interruptedUsers = []

  const agent = {
    id: 'session-1',
    session: {
      header: { cwd: project },
      snapshotEvents: () => agent.events ?? [],
    },
    events: [],
    followup: (msg) => followups.push(msg),
    inject: (msg) => injectedMessages.push(msg),
  }

  // Strict remote proxy: reading `.subagents` throws unless accessed via injected `remote.subagents` scope.
  const subagentsFace = {
    interruptByUser: async (childId) => {
      interruptedUsers.push(childId)
      return { accepted: true }
    },
    // Intentionally omit `interruptByParent` to test graceful handling when absent.
  }
  const strictRemote = new Proxy({}, {
    get(_t, prop) {
      if (prop === 'subagents' && remoteProxyThrows) {
        throw new TypeError("Cordis 4.2 ReflectService: property 'subagents' on 'remote' is not declared in inject")
      }
      if (prop === 'subagents') return subagentsFace
      return undefined
    },
  })

  const services = {
    connection: {
      fetch: {
        register: (route) => {
          if (registerThrows && route.path.startsWith('/api/dsh-workflows')) {
            throw new Error(`route ${route.path} already registered`)
          }
          routes.set(route.path, route)
          return () => { routes.delete(route.path) }
        },
      },
    },
    credentials: {
      resolve: async () => ({ value: 'secret-key' }),
    },
    commands: {
      register: (def) => {
        if (registerThrows && def.name === 'workflow') {
          throw new Error('command workflow already registered')
        }
        commands.set(def.name, def)
        return () => { commands.delete(def.name) }
      },
    },
    tools: {
      executable: () => 'workflow',
      execute: async (input) => {
        executed.push(input)
        return { results: [{ callId: input.calls[0].id, result: { isError: false, value: { kind: 'background', jobId: 'job-99', runId: 'run-99' } } }] }
      },
    },
    profileContext: { home },
    logger: {
      info() {},
      warn: (msg) => warnings.push(msg),
    },
    sessionController: {
      create: async ({ cwd }) => ({ sessionId: `sess-for-${path.basename(cwd)}` }),
      resolveAgent: async (sessionId) => ({ agent: { ...agent, id: sessionId } }),
    },
    jobs: {
      kill: async (...args) => {
        killedJobs.push(args)
        return 'requested'
      },
    },
    remote: strictRemote,
  }

  function makeContext(allowedInject) {
    const scopeEffects = []
    const allowed = new Set(allowedInject)
    const base = {
      get(name) {
        if (name === 'remote.subagents') {
          if (!allowed.has('remote.subagents')) {
            throw new TypeError("Cordis 4.2 ReflectService: service 'remote.subagents' is not injected")
          }
          return subagentsFace
        }
        if (name === 'remote' && allowed.has('remote') && allowed.has('remote.subagents')) {
          return { subagents: subagentsFace }
        }
        return services[name]
      },
      on(ev, fn) {
        if (!events.has(ev)) events.set(ev, new Set())
        events.get(ev).add(fn)
        return () => events.get(ev)?.delete(fn)
      },
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') scopeEffects.push(dispose)
        return dispose
      },
      inject(deps, cb) {
        const childAllowed = new Set([...allowed, ...deps])
        const child = makeContext(childAllowed)
        cb(child)
        return {
          dispose: async () => {
            await child._dispose()
          },
        }
      },
      async _dispose() {
        for (const d of scopeEffects.splice(0)) {
          await d()
        }
      },
    }

    return new Proxy(base, {
      get(target, prop) {
        if (prop in target) return target[prop]
        if (typeof prop === 'string' && allowed.has(prop)) {
          return services[prop]
        }
        throw new TypeError(`Cordis 4.2 ReflectService: undeclared property '${String(prop)}' accessed on ctx`)
      },
    })
  }

  const rootCtx = makeContext(rootInject)
  const emitEvent = (ev, info, extra) => {
    for (const fn of events.get(ev) ?? []) fn(info, extra)
  }
  const requestRoute = async (method, urlPath, body) => {
    const pathname = new URL(urlPath, 'http://dsh.internal').pathname
    const route = routes.get(pathname)
    assert.ok(route, `route ${pathname} should be registered`)
    assert.ok(route.methods.includes(method), `route ${pathname} should accept ${method}`)
    const req = new Request(`http://dsh.internal${urlPath}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    })
    return route.fetch(req)
  }

  return {
    rootCtx,
    routes,
    commands,
    events,
    followups,
    injectedMessages,
    executed,
    warnings,
    killedJobs,
    interruptedUsers,
    agent,
    services,
    emitEvent,
    requestRoute,
  }
}

test('visor-merge: index.js combined quota + workflows lifecycle under strict Cordis 4.2 Proxy & composite dispose', async (t) => {
  const { home, project } = tmpSetup(t)
  const env = createStrictCordisEnv({ home, project })
  const dispose = applyRoot(env.rootCtx, {})

  // Both quota and all 17 workflow routes are registered, plus /workflow command.
  assert.equal(env.routes.has('/api/dsh-visor/quota'), true)
  assert.equal(env.routes.has('/api/dsh-workflows/health'), true)
  assert.equal(env.routes.has('/api/dsh-workflows/events'), true)
  assert.equal(env.commands.has('workflow'), true)

  const healthRes = await env.requestRoute('GET', '/api/dsh-workflows/health')
  assert.equal(healthRes.status, 200)
  const health = await healthRes.json()
  assert.equal(health.ok, true)
  assert.equal(health.plugin, 'dsh-visor')
  assert.equal(typeof health.version, 'string')

  // Quota route still functions with strict Proxy.
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => Response.json({ code: 200, success: true, data: { limits: [] } })
  try {
    const quotaRes = await env.requestRoute('GET', '/api/dsh-visor/quota')
    assert.equal(quotaRes.status, 200)
    const quotaBody = await quotaRes.json()
    assert.equal(quotaBody.ok, true)
  } finally {
    globalThis.fetch = realFetch
  }

  // Disposing root disposer cleans up BOTH quota route and workflow subsystem.
  await dispose()
  assert.equal(env.routes.size, 0)
  assert.equal(env.commands.size, 0)
})

test('visor-merge: duplicate /workflow command or route registration warns and never crashes', async (t) => {
  const { home, project } = tmpSetup(t)
  const env = createStrictCordisEnv({ home, project, registerThrows: true })
  const dispose = applyRoot(env.rootCtx, {})
  assert.equal(env.routes.has('/api/dsh-visor/quota'), true)
  assert.ok(env.warnings.some((w) => w.includes('/workflow command')))
  assert.ok(env.warnings.some((w) => w.includes('failed to register route')))
  await dispose()
})

test('visor-merge: stop.js handles strict Cordis 4.2 remote.subagents Proxy and absent interruptByParent without HTTP 500', async (t) => {
  const { home, project } = tmpSetup(t)
  // 1. Direct stopRun against a strict ctx without subagentsRef must NOT throw unhandled TypeError on remote.subagents!
  const store = createStore({ home, t: zh })
  const runs = new RunStore({ dir: store.dataDir, retryDelays: [60_000] })
  t.after(async () => { await runs.flush(); runs.close() })
  runs.records = [{ id: 'rec1', runId: 'run-strict', name: 'r', sessionId: 's1', status: 'running', owner: { pid: process.pid } }]
  const timeline = createTimelineStore()
  timeline.claim('run-strict', { name: 'r' })
  timeline.onEvent('workflow/agent-start', { id: 'run-strict' }, { seq: 1, label: 'a', childId: 'child-1' })

  const strictRemoteThrowingCtx = {
    get(name) {
      if (name === 'remote') {
        return new Proxy({}, {
          get() { throw new TypeError('Cordis 4.2 ReflectService: remote.subagents not injected') },
        })
      }
      return undefined
    },
  }
  await assert.rejects(
    stopRun({ ctx: strictRemoteThrowingCtx, runs, timeline, runId: 'run-strict', t: zh }),
    (err) => err.code === 'unavailable',
  )

  // 2. Through full plugin wiring with subagentsRef injected via ctx.inject(['remote', 'remote.subagents']),
  //    even when direct ctx.get('remote').subagents throws, POST /stop succeeds via subagentsRef,
  //    and when interruptByUser fails & interruptByParent is absent, it fails gracefully without crashing!
  const env = createStrictCordisEnv({ home, project, remoteProxyThrows: true })
  // Delete jobs so Level 2 (subagents) is exercised!
  delete env.services.jobs
  const dispose = applyRoot(env.rootCtx, {})
  t.after(() => dispose())

  const wfStore = createStore({ home, t: zh })
  wfStore.save(project, 'flow', GOOD_DWF)
  const runRes = await env.requestRoute('POST', '/api/dsh-workflows/run', { cwd: project, name: 'flow', args: { target: 'src' } })
  assert.equal(runRes.status, 200)
  env.emitEvent('workflow/start', { id: 'run-99', meta: { name: 'flow' } })
  env.emitEvent('workflow/agent-start', { id: 'run-99' }, { seq: 1, label: 'worker', childId: 'child-xyz' })

  const stopRes = await env.requestRoute('POST', '/api/dsh-workflows/stop', { runId: 'run-99' })
  assert.equal(stopRes.status, 200)
  const stopBody = await stopRes.json()
  assert.equal(stopBody.mode, 'agents')
  assert.deepEqual(stopBody.interrupted, ['child-xyz'])
  assert.deepEqual(env.interruptedUsers, ['child-xyz'])

  // If interruptByUser rejects and interruptByParent is absent, it returns 200 with failed[] rather than 500.
  const failingSubagentsRef = { current: { interruptByUser: async () => { throw new Error('busy') } } }
  const partialResult = await stopRun({ ctx: strictRemoteThrowingCtx, subagentsRef: failingSubagentsRef, runs, timeline, runId: 'run-strict', t: zh })
  assert.equal(partialResult.mode, 'agents')
  assert.deepEqual(partialResult.interrupted, [])
  assert.equal(partialResult.failed[0].childId, 'child-1')
  assert.match(partialResult.failed[0].reason, /busy.*interruptByParent is not a function/)
})

test('visor-merge: ZCode names, /workflow save --global --force, and GET /check-name', async (t) => {
  const { home, project } = tmpSetup(t)
  // Name rules
  assert.equal(isValidName('My_Flow.v2'), true)
  assert.equal(isValidName('my-flow'), true)
  assert.equal(isValidName('..'), false)
  assert.equal(isValidName('.'), false)
  assert.equal(isValidName('con'), false)
  assert.equal(isValidName('CON'), false)
  assert.equal(isValidName('trailing.'), false)

  // Grammar for --global --force
  assert.deepEqual(parseInput('save My_Flow.v2 --global --force'), { kind: 'save', name: 'My_Flow.v2', force: true, scope: 'global' })
  assert.deepEqual(parseInput('save --force --global My_Flow.v2'), { kind: 'save', name: 'My_Flow.v2', force: true, scope: 'global' })

  const env = createStrictCordisEnv({ home, project })
  const dispose = applyRoot(env.rootCtx, {})
  t.after(() => dispose())

  // Save to global via slash command
  env.agent.events = [
    { seq: 1, type: 'tool/call', data: { callId: 'c1', name: 'workflow', arguments: JSON.stringify({ script: 'return { ok: true }', meta: { name: 'My_Flow.v2', description: 'global zcode flow' }, args: { target: 'app' } }) } },
    { seq: 2, type: 'tool/result', data: { message: { toolCallId: 'c1', isError: false } } },
  ]
  const cmd = env.commands.get('workflow')
  const firstSave = await cmd.handler({ agent: env.agent, rawInput: 'save My_Flow.v2 --global', signal: new AbortController().signal })
  assert.equal(firstSave.kind, 'success')
  assert.equal(fs.existsSync(path.join(home, 'workflows', 'My_Flow.v2.dwf.js')), true)

  // Refused without --force, allowed with --global --force
  const dupSave = await cmd.handler({ agent: env.agent, rawInput: 'save My_Flow.v2 --global', signal: new AbortController().signal })
  assert.equal(dupSave.kind, 'error')
  assert.match(dupSave.text, /--global --force/)
  const forceSave = await cmd.handler({ agent: env.agent, rawInput: 'save My_Flow.v2 --global --force', signal: new AbortController().signal })
  assert.equal(forceSave.kind, 'success')
  assert.match(forceSave.text, /覆盖/)

  // GET /check-name: global exists -> valid:true, exists:true; project check -> hides_global!
  const checkGlobal = await (await env.requestRoute('GET', `/api/dsh-workflows/check-name?name=My_Flow.v2&scope=global&cwd=${encodeURIComponent(project)}`)).json()
  assert.deepEqual(checkGlobal, { ok: true, valid: true, exists: true, shadowing: null, scope: 'global' })

  const checkProj = await (await env.requestRoute('GET', `/api/dsh-workflows/check-name?name=My_Flow.v2&scope=project&cwd=${encodeURIComponent(project)}`)).json()
  assert.deepEqual(checkProj, { ok: true, valid: true, exists: false, shadowing: 'hides_global', scope: 'project' })

  // Save project copy too, then check global -> hidden_by_project
  await cmd.handler({ agent: env.agent, rawInput: 'save My_Flow.v2', signal: new AbortController().signal })
  const checkGlobalShadowed = await (await env.requestRoute('GET', `/api/dsh-workflows/check-name?name=My_Flow.v2&scope=global&cwd=${encodeURIComponent(project)}`)).json()
  assert.deepEqual(checkGlobalShadowed, { ok: true, valid: true, exists: true, shadowing: 'hidden_by_project', scope: 'global' })

  // Invalid name returns valid:false + reason
  const badCheck = await (await env.requestRoute('GET', `/api/dsh-workflows/check-name?name=con&scope=project&cwd=${encodeURIComponent(project)}`)).json()
  assert.equal(badCheck.ok, true)
  assert.equal(badCheck.valid, false)
  assert.equal(badCheck.exists, false)
  assert.equal(badCheck.shadowing, null)
  assert.equal(typeof badCheck.reason, 'string')
})

test('visor-merge: POST /save-from-session (explicit script + session events, 409 vs force, project & global)', async (t) => {
  const { home, project } = tmpSetup(t)
  const env = createStrictCordisEnv({ home, project })
  const dispose = applyRoot(env.rootCtx, {})
  t.after(() => dispose())

  // 1. Explicit script -> 0 LLM tokens, writes project scope
  const res1 = await env.requestRoute('POST', '/api/dsh-workflows/save-from-session', {
    cwd: project,
    name: 'Direct_Flow',
    description: 'direct saved',
    whenToUse: 'always',
    args: { count: { type: 'number', default: 3 } },
    script: 'return { count: args.count }',
  })
  assert.equal(res1.status, 200)
  const body1 = await res1.json()
  assert.equal(body1.ok, true)
  assert.equal(body1.workflow.name, 'Direct_Flow')
  assert.equal(body1.workflow.scope, 'project')
  assert.equal(body1.workflow.description, 'direct saved')
  assert.equal(env.followups.length, 0)

  // 2. Duplicate without force -> 409 exists; with force:true -> 200
  const conflict = await env.requestRoute('POST', '/api/dsh-workflows/save-from-session', {
    cwd: project,
    name: 'Direct_Flow',
    script: 'return 2',
  })
  assert.equal(conflict.status, 409)
  assert.equal((await conflict.json()).error.code, 'exists')

  const forced = await env.requestRoute('POST', '/api/dsh-workflows/save-from-session', {
    cwd: project,
    name: 'Direct_Flow',
    description: 'updated direct',
    script: 'return 2',
    force: true,
  })
  assert.equal(forced.status, 200)
  assert.equal((await forced.json()).workflow.description, 'updated direct')

  // 3. Session events extraction (global scope -> returns hidden_by_project shadowing if project copy exists!)
  env.agent.events = [
    { seq: 1, type: 'tool/call', data: { callId: 'c1', name: 'workflow', arguments: JSON.stringify({ script: 'return { ok: args.ok }', meta: { name: 'Direct_Flow', description: 'from session' }, args: { ok: true }, run_in_background: true }) } },
    { seq: 2, type: 'tool-workflow/run-start', data: { runId: 'r-sess' } },
    { seq: 3, type: 'tool/result', data: { message: { toolCallId: 'c1', isError: false } } },
    { seq: 4, type: 'tool-workflow/run-end', data: { runId: 'r-sess', stopReason: 'completed' } },
  ]
  const fromSess = await env.requestRoute('POST', '/api/dsh-workflows/save-from-session', {
    sessionId: 'session-1',
    cwd: project,
    name: 'Direct_Flow',
    scope: 'global',
  })
  assert.equal(fromSess.status, 200)
  const sessBody = await fromSess.json()
  assert.equal(sessBody.workflow.scope, 'global')
  assert.equal(sessBody.workflow.shadowing, 'hidden_by_project')
  assert.equal(fs.existsSync(path.join(home, 'workflows', 'Direct_Flow.dwf.js')), true)
})

test('visor-merge: POST /move-to-project moves global workflow atomically and handles 409/force', async (t) => {
  const { home, project } = tmpSetup(t)
  const env = createStrictCordisEnv({ home, project })
  const dispose = applyRoot(env.rootCtx, {})
  t.after(() => dispose())

  const store = createStore({ home, t: zh })
  store.save(project, 'Global_One', GOOD_DWF, 'global')
  const globalPath = path.join(home, 'workflows', 'Global_One.dwf.js')
  const projPath = path.join(project, '.dsh', 'workflows', 'Global_One.dwf.js')

  const moved = await env.requestRoute('POST', '/api/dsh-workflows/move-to-project', { name: 'Global_One', cwd: project })
  assert.equal(moved.status, 200)
  const movedBody = await moved.json()
  assert.equal(movedBody.ok, true)
  assert.equal(movedBody.workflow.scope, 'project')
  assert.equal(fs.existsSync(projPath), true)
  assert.equal(fs.existsSync(globalPath), false)

  // Save another global copy and verify 409 conflict vs force:true
  store.save(project, 'Global_One', GOOD_DWF.replace('checks repo', 'new global'), 'global')
  const conflict = await env.requestRoute('POST', '/api/dsh-workflows/move-to-project', { name: 'Global_One', cwd: project })
  assert.equal(conflict.status, 409)
  assert.equal((await conflict.json()).error.code, 'exists')
  assert.equal(fs.existsSync(globalPath), true)

  const forced = await env.requestRoute('POST', '/api/dsh-workflows/move-to-project', { name: 'Global_One', cwd: project, force: true })
  assert.equal(forced.status, 200)
  assert.equal((await forced.json()).workflow.description, 'new global')
  assert.equal(fs.existsSync(globalPath), false)
})

test('visor-merge: POST /revise and POST /promote (copy & ai modes)', async (t) => {
  const { home, project } = tmpSetup(t)
  const env = createStrictCordisEnv({ home, project })
  const dispose = applyRoot(env.rootCtx, {})
  t.after(() => dispose())

  const store = createStore({ home, t: zh })
  store.save(project, 'proj-flow', GOOD_DWF, 'project')
  store.save(project, 'glob-flow', GOOD_DWF, 'global')

  // 1. Revise project workflow -> uses REVISE prompt (NOT CREATE_ZH) with --force
  const revProj = await env.requestRoute('POST', '/api/dsh-workflows/revise', {
    name: 'proj-flow',
    scope: 'project',
    cwd: project,
    instructions: '增加 dryRun 参数',
  })
  assert.equal(revProj.status, 200)
  const projText = env.followups.at(-1).content[0].text
  assert.doesNotMatch(projText, /请帮我新建一个 DSH 工作流/)
  assert.match(projText, /修订已保存的 DSH 工作流「proj-flow」/)
  assert.ok(projText.includes(path.join(project, '.dsh', 'workflows', 'proj-flow.dwf.js')))
  assert.ok(projText.includes('/workflow save proj-flow --force'))
  assert.ok(projText.includes('增加 dryRun 参数'))

  // 2. Revise global workflow -> uses --global --force
  const revGlob = await env.requestRoute('POST', '/api/dsh-workflows/revise', {
    name: 'glob-flow',
    scope: 'global',
    cwd: project,
    instructions: 'add retry logic',
  })
  assert.equal(revGlob.status, 200)
  const globText = env.followups.at(-1).content[0].text
  assert.ok(globText.includes(path.join(home, 'workflows', 'glob-flow.dwf.js')))
  assert.ok(globText.includes('/workflow save glob-flow --global --force'))

  // 3. Promote mode: 'copy' (default) vs mode: 'ai'
  const copyRes = await env.requestRoute('POST', '/api/dsh-workflows/promote', { cwd: project, name: 'proj-flow' })
  assert.equal(copyRes.status, 200)
  assert.equal((await copyRes.json()).path, path.join(home, 'workflows', 'proj-flow.dwf.js'))

  const aiRes = await env.requestRoute('POST', '/api/dsh-workflows/promote', { cwd: project, name: 'proj-flow', mode: 'ai' })
  assert.equal(aiRes.status, 200)
  const aiBody = await aiRes.json()
  assert.equal(aiBody.ok, true)
  assert.equal(aiBody.mode, 'ai')
  const promoteText = env.followups.at(-1).content[0].text
  assert.match(promoteText, /提升为全局工作流/)
  assert.ok(promoteText.includes('/workflow save proj-flow --global --force'))
  assert.ok(promoteText.includes('不要改动原来的项目工作流文件'))
})

test('visor-merge: POST /import-file handles direct .dwf.js save (0 LLM) and .dwf.ts AI handoff', async (t) => {
  const { home, project } = tmpSetup(t)
  const env = createStrictCordisEnv({ home, project })
  const dispose = applyRoot(env.rootCtx, {})
  t.after(() => dispose())

  // 1. Direct .dwf.js import -> 0 LLM followups
  const jsRes = await env.requestRoute('POST', '/api/dsh-workflows/import-file', {
    filename: 'Imported_Flow.dwf.js',
    content: GOOD_DWF,
    cwd: project,
    scope: 'project',
  })
  assert.equal(jsRes.status, 200)
  const jsBody = await jsRes.json()
  assert.equal(jsBody.ok, true)
  assert.equal(jsBody.mode, 'direct')
  assert.equal(jsBody.workflow.name, 'Imported_Flow')
  assert.equal(env.followups.length, 0)
  assert.equal(fs.existsSync(path.join(project, '.dsh', 'workflows', 'Imported_Flow.dwf.js')), true)

  // Duplicate direct import -> 409 exists
  const dupRes = await env.requestRoute('POST', '/api/dsh-workflows/import-file', {
    filename: 'Imported_Flow.dwf.js',
    content: GOOD_DWF,
    cwd: project,
  })
  assert.equal(dupRes.status, 409)

  // Broken syntax .dwf.js -> 422 invalid_workflow
  const badJsRes = await env.requestRoute('POST', '/api/dsh-workflows/import-file', {
    filename: 'broken.dwf.js',
    content: '/* dsh-workflow\ndescription: bad\n*/\nreturn {\n',
    cwd: project,
  })
  assert.equal(badJsRes.status, 422)

  // 2. .dwf.ts import -> AI handoff with createImportMessage
  const tsRes = await env.requestRoute('POST', '/api/dsh-workflows/import-file', {
    filename: 'ts-review.dwf.ts',
    content: TS_DWF,
    cwd: project,
  })
  assert.equal(tsRes.status, 200)
  const tsBody = await tsRes.json()
  assert.equal(tsBody.ok, true)
  assert.equal(tsBody.mode, 'handoff')
  assert.equal(env.followups.length, 1)
  assert.match(env.followups[0].content[0].text, /interface.*as const/)
  assert.equal(fs.existsSync(tsBody.sourcePath), true)
})

test('visor-merge: GET /events SSE streams workflow/* and runs updates and cleans up on abort', async (t) => {
  const { home, project } = tmpSetup(t)
  const env = createStrictCordisEnv({ home, project })
  const dispose = applyRoot(env.rootCtx, {})
  t.after(() => dispose())

  const store = createStore({ home, t: zh })
  store.save(project, 'sse-flow', GOOD_DWF)

  const ac = new AbortController()
  const route = env.routes.get('/api/dsh-workflows/events')
  const sseRes = await route.fetch(new Request('http://dsh.internal/api/dsh-workflows/events', { signal: ac.signal }))
  assert.equal(sseRes.status, 200)
  assert.match(sseRes.headers.get('content-type'), /^text\/event-stream/)
  assert.match(sseRes.headers.get('cache-control'), /no-cache/)

  const reader = sseRes.body.getReader()
  const decoder = new TextDecoder()

  // Initial keepalive comment
  const first = await reader.read()
  assert.equal(decoder.decode(first.value), ': connected\n\n')

  // Trigger a run (records mutation + workflow/start + workflow/end)
  const runRes = await env.requestRoute('POST', '/api/dsh-workflows/run', {
    cwd: project,
    name: 'sse-flow',
    args: { target: 'app' },
    rerun: true,
  })
  assert.equal(runRes.status, 200)

  env.emitEvent('workflow/start', { id: 'run-99', meta: { name: 'sse-flow' } })
  env.emitEvent('workflow/end', { id: 'run-99' }, { stopReason: 'completed', agentsStarted: 0 })

  const chunks = []
  for (let i = 0; i < 4; i += 1) {
    const { value, done } = await reader.read()
    if (done) break
    chunks.push(decoder.decode(value))
  }
  const combined = chunks.join('')
  assert.match(combined, /"type":"runs"/)
  assert.match(combined, /"type":"timeline"/)
  assert.match(combined, /"runId":"run-99"/)

  // Verify run provenance persisted (`source: 'rerun'`, `workflowScope: 'project'`)
  const runsRes = await (await env.requestRoute('GET', '/api/dsh-workflows/runs')).json()
  assert.equal(runsRes.items[0].source, 'rerun')
  assert.equal(runsRes.items[0].workflowScope, 'project')
  assert.equal(runsRes.items[0].status, 'completed')

  // Abort request signal closes stream cleanly
  ac.abort()
  const afterAbort = await reader.read()
  assert.equal(afterAbort.done, true)
})
