import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findRecord, interruptChild, runningChildIds, stopRun } from '../../lib/workflows/stop.js'
import { createHandlers, wrapHandler } from '../../lib/workflows/routes.js'
import { RunStore } from '../../lib/workflows/runs.js'
import { createStore } from '../../lib/workflows/store.js'
import { createTimelineStore } from '../../lib/workflows/timeline.js'
import { bindT } from '../../lib/workflows/i18n.js'

const zh = bindT('zh')
const SESSION = 'session-1'

function setup(t, { records } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwf-stop-'))
  const store = createStore({ env: { DSH_HOME: path.join(tmp, 'home') }, t: zh })
  const runs = new RunStore({ dir: store.dataDir, interruptedSummary: 'x', retryDelays: [60_000] })
  runs.records = records
  const timeline = createTimelineStore()
  const services = {}
  const ctx = { get: (name) => services[name], logger: { warn() {} } }
  t.after(async () => { await runs.flush(); runs.close(); timeline.dispose(); fs.rmSync(tmp, { recursive: true, force: true }) })
  const lang = { current: 'zh' }
  const handlers = createHandlers({ ctx, store, runs, runner: {}, timeline, lang, version: 't' })
  const call = async (name, body) => {
    const response = await wrapHandler(handlers[name], lang)(new Request(`http://h/api/dsh-workflows/${name}`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }))
    return { status: response.status, body: await response.json() }
  }
  const deps = () => ({ ctx, runs, timeline, runId: 'run-1', t: zh })
  return { tmp, runs, timeline, services, ctx, call, deps }
}

const record = (overrides = {}) => ({
  id: 'run_rec', runId: 'run-1', jobId: 'job-1', name: 'review', scope: 'project', args: {}, sessionId: SESSION, cwd: 'c', startedAt: '2026-12-02T00:00:00.000Z', status: 'running', owner: { pid: process.pid }, ...overrides,
})

function liveTimeline(timeline, runId = 'run-1') {
  timeline.claim(runId, { name: 'review' })
  const info = { id: runId, meta: { name: 'review' } }
  timeline.onEvent('workflow/phase', info, '审查')
  timeline.onEvent('workflow/agent-start', info, { seq: 1, label: 'a', phase: '审查', childId: 'child-a' })
  timeline.onEvent('workflow/agent-start', info, { seq: 2, label: 'b', phase: '审查', childId: 'child-b' })
  timeline.onEvent('workflow/agent-start', info, { seq: 3, label: 'done', phase: '审查', childId: 'child-done' })
  timeline.onEvent('workflow/agent-end', info, { seq: 3, label: 'done', phase: '审查', childId: 'child-done', outcome: 'completed' })
  timeline.onEvent('workflow/agent-start', info, { seq: 4, label: 'no id' })
}

function subagents({ failingUser = [], failingParent = [], throwing = false } = {}) {
  const calls = []
  return {
    calls,
    remote: {
      subagents: {
        async interruptByUser(childId) { calls.push(['user', childId]); if (throwing || failingUser.includes(childId)) throw new Error(`user refused ${childId}`); return { accepted: true } },
        async interruptByParent(childId, sessionId, mode) { calls.push(['parent', childId, sessionId, mode]); if (throwing || failingParent.includes(childId)) throw new Error(`parent refused ${childId}`); return { accepted: true } },
      },
    },
  }
}

test('stop: the running record is found by runId, then by record id, and ended ones are told apart', (t) => {
  const h = setup(t)
  h.runs.records = [record({ id: 'a', runId: 'same', status: 'completed' }), record({ id: 'same', runId: 'engine-2' }), record({ id: 'c', runId: undefined })]
  assert.equal(findRecord(h.runs, 'same').ended.id, 'a')
  assert.equal('ended' in findRecord(h.runs, 'engine-2'), false)
  assert.equal(findRecord(h.runs, 'a').ended.id, 'a')
  assert.equal(findRecord(h.runs, 'c').id, 'c')
  assert.equal(findRecord(h.runs, 'nope'), undefined)
})

test('stop: running child ids are collected from phases and the top level, deduplicated', () => {
  assert.deepEqual(runningChildIds(undefined), [])
  assert.deepEqual(runningChildIds({ agents: [], phases: [] }), [])
  assert.deepEqual(runningChildIds({
    agents: [{ seq: 1, status: 'running' }, { seq: 2, status: 'running', childId: 'top' }],
    phases: [{ agents: [{ seq: 3, status: 'running', childId: 'p' }, { seq: 4, status: 'completed', childId: 'done' }, { seq: 5, status: 'running', childId: 'top' }, { seq: 6, status: 'running', childId: '' }] }],
  }), ['top', 'p'])
})

test('stop: interruptChild tries the user face, then the parent face, each once', async () => {
  const { remote } = subagents({ failingUser: ['x', 'y'], failingParent: ['y'] })
  const subagentsFace = remote.subagents
  assert.deepEqual(await interruptChild(subagentsFace, 'ok', SESSION), { childId: 'ok', via: 'user', receipt: { accepted: true } })
  const parent = await interruptChild(subagentsFace, 'x', SESSION)
  assert.equal(parent.via, 'parent')
  const both = await interruptChild(subagentsFace, 'y', SESSION)
  assert.equal(both.failed.reason, 'user refused y; parent refused y')
  const partial = { interruptByParent: async (childId, sessionId, mode) => ({ childId, sessionId, mode }) }
  assert.deepEqual(await interruptChild(partial, 'z', SESSION), { childId: 'z', via: 'parent', receipt: { childId: 'z', sessionId: SESSION, mode: 'continuable' } })
  assert.match((await interruptChild({}, 'z', SESSION)).failed.reason, /subagents\.interruptByUser is not a function.*subagents\.interruptByParent is not a function/)
})

test('stop: with a job id and the jobs service, the job is killed and nothing else is touched', async (t) => {
  const h = setup(t, { records: [record()] })
  liveTimeline(h.timeline)
  const killed = []
  h.services.jobs = { kill: (...args) => { killed.push(args); return 'requested' } }
  const result = await stopRun(h.deps())
  assert.deepEqual(result, { ok: true, runId: 'run-1', mode: 'job', kill: 'requested', interrupted: [], failed: [] })
  assert.deepEqual(killed, [['job-1', SESSION, 'Stopped by the user from the workflow card']])
  assert.equal(h.runs.list()[0].status, 'running')
  assert.deepEqual(h.services, { jobs: h.services.jobs })
})

test('stop: without a usable job, the subagents in flight are interrupted by user, else by parent', async (t) => {
  const h = setup(t, { records: [record()] })
  liveTimeline(h.timeline)
  const { remote, calls } = subagents({ failingUser: ['child-b'] })
  h.services.remote = remote
  const result = await stopRun(h.deps())
  assert.deepEqual(result, { ok: true, runId: 'run-1', mode: 'agents', interrupted: ['child-a', 'child-b'], failed: [] })
  assert.deepEqual(calls, [['user', 'child-a'], ['user', 'child-b'], ['parent', 'child-b', SESSION, 'continuable']])
  assert.equal(h.runs.list()[0].status, 'running')
  assert.equal(new Set(calls.map(([_, id]) => id)).size, 2)
  const f = setup(t, { records: [record()] })
  liveTimeline(f.timeline)
  const refusing = subagents({ failingUser: ['child-a', 'child-b'], failingParent: ['child-a'] })
  f.services.remote = refusing.remote
  const bothFail = await stopRun(f.deps())
  assert.deepEqual(bothFail.interrupted, ['child-b'])
  assert.deepEqual(bothFail.failed, [{ childId: 'child-a', reason: 'user refused child-a; parent refused child-a' }])
})

test('stop: a job kill that throws falls back to the subagents and says so', async (t) => {
  const h = setup(t, { records: [record()] })
  liveTimeline(h.timeline)
  const { remote } = subagents()
  h.services.remote = remote
  h.services.jobs = { kill: () => { throw new Error('job is foreign') } }
  const result = await stopRun(h.deps())
  assert.equal(result.mode, 'agents')
  assert.deepEqual(result.interrupted, ['child-a', 'child-b'])
  assert.equal(result.note, zh('stop.jobKillFailed', { message: 'job is foreign' }))
  const g = setup(t, { records: [record({ jobId: undefined })] })
  liveTimeline(g.timeline)
  let asked = 0
  g.services.jobs = { kill: () => { asked += 1; return 'requested' } }
  g.services.remote = subagents().remote
  assert.equal((await stopRun(g.deps())).mode, 'agents')
  assert.equal(asked, 0)
})

test('stop: nothing in flight is a success with a note', async (t) => {
  const h = setup(t, { records: [record()] })
  h.timeline.claim('run-1', { name: 'review' })
  h.services.remote = subagents().remote
  const result = await stopRun(h.deps())
  assert.equal(result.note, zh('stop.nothing'))
  assert.deepEqual(result.interrupted, [])
  assert.deepEqual(result.failed, [])
  h.services.jobs = { kill: () => { throw new Error('x') } }
  assert.equal((await stopRun(h.deps())).note, zh('stop.nothing'))
})

test('stop: unknown runs, ended runs and missing services are told apart', async (t) => {
  const h = setup(t, { records: [record(), record({ id: 'run_old', runId: 'run-old', status: 'completed', name: 'old' })] })
  await assert.rejects(stopRun({ ...h.deps(), runId: 'nope' }), (error) => error.code === 'not_found' && error.message === zh('err.stopNotFound', { runId: 'nope' }))
  for (const runId of ['run-old', 'run_old']) {
    await assert.rejects(stopRun({ ...h.deps(), runId }), (error) => error.code === 'not_running' && error.message === zh('err.notRunning', { name: 'old' }))
  }
  h.services.jobs = { kill: () => { throw new Error('no job') } }
  await assert.rejects(stopRun(h.deps()), (error) => error.code === 'unavailable' && error.message === zh('err.stopKillFailed', { message: 'no job' }))
  h.services.remote = {}
  await assert.rejects(stopRun(h.deps()), (error) => error.code === 'unavailable')
  h.services.remote = { subagents: {} }
  await assert.rejects(stopRun(h.deps()), (error) => error.code === 'unavailable' && error.message === zh('err.stopKillFailed', { message: 'no job' }))
  delete h.services.jobs
  await assert.rejects(stopRun(h.deps()), (error) => error.code === 'not_found' && error.message === zh('err.timelineMissing'))
  h.services.remote = {}
  await assert.rejects(stopRun(h.deps()), (error) => error.code === 'unavailable' && error.message === zh('err.stopUnavailable'))
  h.timeline.read = (runId) => (runId === 'run-1' ? { runId, agents: [{ seq: 1, label: 'a', childId: 'child-disk', status: 'running' }], phases: [], log: [] } : undefined)
  const face = subagents()
  h.services.remote = face.remote
  assert.deepEqual((await stopRun(h.deps())).interrupted, ['child-disk'])
})

test('stop: the route validates the body and maps the errors to statuses', async (t) => {
  const h = setup(t, { records: [record()] })
  liveTimeline(h.timeline)
  h.services.jobs = { kill: () => 'already-finished' }
  assert.deepEqual(await h.call('stop', { runId: 'run-1' }), { status: 200, body: { ok: true, runId: 'run-1', mode: 'job', kill: 'requested', interrupted: [], failed: [] } })
  assert.equal((await h.call('stop', { runId: 'run_rec' })).body.runId, 'run-1')
  for (const body of [{}, { runId: '' }, { runId: '   ' }, { runId: 5 }, { runId: null }]) {
    assert.deepEqual(await h.call('stop', body), { status: 400, body: { error: { code: 'bad_request', message: zh('err.runIdRequired') } } }, JSON.stringify(body))
  }
  assert.equal((await h.call('stop', { runId: 'nope' })).status, 404)
  h.runs.records = [record({ status: 'cancelled' })]
  const ended = await h.call('stop', { runId: 'run-1' })
  assert.deepEqual(ended, { status: 409, body: { error: { code: 'not_running', message: zh('err.notRunning', { name: 'review' }) } } })
  h.runs.records = [record()]
  delete h.services.jobs
  const unavailable = await h.call('stop', { runId: 'run-1' })
  assert.equal(unavailable.status, 503)
  assert.equal(unavailable.body.error.code, 'unavailable')
  const raw = await wrapHandler(createHandlers({ ctx: h.ctx, store: createStore({ env: { DSH_HOME: h.tmp } }), runs: h.runs, runner: {}, timeline: h.timeline, lang: { current: 'zh' } }).stop, { current: 'zh' })(new Request('http://h/x', { method: 'POST', body: 'x' }))
  assert.equal(raw.status, 400)
})
