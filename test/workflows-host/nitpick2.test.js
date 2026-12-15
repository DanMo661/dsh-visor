/**
 * Regression tests of the second nitpick round (B-1 … B-10).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createCommandHandler } from '../../lib/workflows/command.js'
import { parseInput } from '../../lib/workflows/grammar.js'
import { bindT } from '../../lib/workflows/i18n.js'
import { MAX_LINE_CHARS } from '../../lib/workflows/header.js'
import { DESCRIPTION_ROOM, updateMeta } from '../../lib/workflows/metaeditor.js'
import { RunStore, CORRUPT_SUFFIX } from '../../lib/workflows/runs.js'
import { KILL_TIMEOUT_MS, stopRun } from '../../lib/workflows/stop.js'
import { createStore, resolveDshHome } from '../../lib/workflows/store.js'
import { createTimelinePersister } from '../../lib/workflows/timeline-store.js'
import { createTimelineStore } from '../../lib/workflows/timeline.js'
import { applyWorkflows } from '../../lib/workflows/plugin.js'

const zh = bindT('zh')

function tmpDir(t, prefix) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  return tmp
}

function setup(t) {
  const tmp = tmpDir(t, 'dwf-nit2-')
  const project = path.join(tmp, 'proj')
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  const store = createStore({ env: { DSH_HOME: path.join(tmp, 'home') }, t: zh })
  return { tmp, project, store }
}

const FILE = `/* dsh-workflow\ndescription: d\nargs:\n  focus:\n    type: string\n*/\nreturn 1\n`

test('B-1 / B-7: every oversized value is a 400, and the limit is the real one', (t) => {
  const { project, store } = setup(t)
  store.save(project, 'review', FILE)
  const file = store.get(project, 'review').path
  const edit = (meta) => updateMeta({ store, cwd: project, name: 'review', meta, t: zh })
  const refuse = (meta, message) => assert.throws(() => edit(meta), (error) => error.code === 'bad_request' && error.message === message)
  assert.equal(DESCRIPTION_ROOM, MAX_LINE_CHARS - 'description: '.length)
  assert.equal(DESCRIPTION_ROOM, 4083)
  assert.equal(edit({ description: `  ${'x'.repeat(4080)}  ` }).ok, true)
  assert.equal(edit({ description: 'x'.repeat(4083) }).ok, true)
  const settled = fs.readFileSync(file, 'utf8')
  refuse({ description: 'x'.repeat(4084) }, zh('err.metaTooLong', { max: 4083 }))
  refuse({ description: 'ok', whenToUse: 'y'.repeat(MAX_LINE_CHARS - 'whenToUse: '.length + 1) }, zh('err.metaLineTooLong', { field: 'whenToUse', max: MAX_LINE_CHARS - 'whenToUse: '.length }))
  refuse({ description: 'ok', args: { focus: { type: 'string', description: 'z'.repeat(MAX_LINE_CHARS - '    description: '.length + 1) } } }, zh('err.metaLineTooLong', { field: 'args.focus.description', max: MAX_LINE_CHARS - '    description: '.length }))
  const args = {}
  for (let i = 0; i < 400; i += 1) args[`arg${i}`] = { type: 'string', description: 'd'.repeat(200) }
  refuse({ description: 'ok', args }, zh('err.metaTooLarge'))
  assert.equal(fs.readFileSync(file, 'utf8'), settled)
})

test('B-2: jobs.kill is awaited; an async rejection falls through to the subagents', async (t) => {
  const tmp = tmpDir(t, 'dwf-nit2-stop-')
  const store = createStore({ env: { DSH_HOME: tmp } })
  const runs = new RunStore({ dir: store.dataDir, retryDelays: [60_000] })
  runs.records = [{ id: 'rec', runId: 'run-1', jobId: 'job-1', name: 'r', sessionId: 's', status: 'running' }]
  const jobs = { kill: async () => 'already-finished' }
  assert.deepEqual(await stopRun({ ctx: { get: () => jobs }, runs, timeline: createTimelineStore(), runId: 'run-1', t: zh }), { ok: true, runId: 'run-1', mode: 'job', kill: 'requested', interrupted: [], failed: [] })
  const timeline = createTimelineStore()
  timeline.claim('run-1', { name: 'r' })
  timeline.onEvent('workflow/agent-start', { id: 'run-1' }, { seq: 1, label: 'a', childId: 'child-a' })
  const calls = []
  const remote = { subagents: { interruptByUser: async (childId) => { calls.push(childId); return { accepted: true } } } }
  const result = await stopRun({ ctx: { get: (name) => (name === 'jobs' ? { kill: async () => { throw new Error('async foreign') } } : remote) }, runs, timeline, runId: 'run-1', t: zh })
  assert.equal(result.mode, 'agents')
  assert.deepEqual(result.interrupted, ['child-a'])
  assert.equal(result.note, zh('stop.jobKillFailed', { message: 'async foreign' }))
  await assert.rejects(stopRun({ ctx: { get: () => ({ kill: async () => { throw new Error('async foreign') } }) }, runs, timeline, runId: 'run-1', t: zh }), (error) => error.code === 'unavailable' && error.message === zh('err.stopKillFailed', { message: 'async foreign' }))
})

test('B-3: save never overwrites a file whose name differs only in case', async (t) => {
  const { project, store } = setup(t)
  const dir = path.join(project, '.dsh', 'workflows')
  fs.mkdirSync(dir, { recursive: true })
  const zeta = path.join(dir, 'Zeta.dwf.js')
  fs.writeFileSync(zeta, FILE.replace('description: d', 'description: the original'))
  const runs = new RunStore({ dir: store.dataDir, retryDelays: [60_000] })
  t.after(async () => { await runs.flush(); runs.close() })
  const agent = { id: 's', session: { header: { cwd: project }, snapshotEvents: () => [
    { seq: 1, type: 'tool/call', data: { callId: 'c1', name: 'workflow', arguments: JSON.stringify({ script: 'return 1', meta: { name: 'zeta', description: 'new' }, args: {} }) } },
    { seq: 2, type: 'tool/result', data: { message: { toolCallId: 'c1', isError: false } } },
  ] }, followup() {}, inject() {} }
  const command = createCommandHandler({ ctx: { get: () => undefined }, store, runner: {}, lang: { current: 'zh' } })
  for (const input of ['save zeta', 'save zeta --force']) {
    const result = await command({ agent, rawInput: input, signal: new AbortController().signal })
    assert.equal(result.kind, 'error', input)
    assert.equal(result.text, zh('err.saveExistsCase', { name: 'zeta', path: zeta }), input)
  }
  assert.equal(fs.readFileSync(zeta, 'utf8').includes('the original'), true)
  assert.deepEqual(fs.readdirSync(dir), ['Zeta.dwf.js'])
  assert.throws(() => store.save(project, 'zeta', FILE), (error) => error.code === 'exists')
  assert.equal(store.save(project, 'other', FILE.replace('description: d', 'description: exact')).description, 'exact')
  const drafts = store.ensureDraftsDir(project)
  fs.writeFileSync(path.join(drafts, 'zeta.dwf.js'), FILE)
  const fromDraft = await command({ agent: { ...agent, session: { header: { cwd: project }, snapshotEvents: () => [] } }, rawInput: 'save zeta', signal: new AbortController().signal })
  assert.equal(fromDraft.kind, 'error')
  assert.equal(fromDraft.text, zh('err.saveExistsCase', { name: 'zeta', path: zeta }))
})

function fakeTimers() {
  const timers = new Set()
  return {
    setTimer: (fn) => { const timer = { fn }; timers.add(timer); return timer },
    clearTimer: (timer) => { timers.delete(timer) },
    pending: () => timers.size,
  }
}

test('B-4a: a running timeline evicted from memory is written once more as ended', (t) => {
  const tmp = tmpDir(t, 'dwf-nit2-lru-')
  const persister = createTimelinePersister({ dir: path.join(tmp, 'timelines'), setTimer: fakeTimers().setTimer, clearTimer: () => {} })
  let clock = Date.UTC(2026, 11, 2)
  const timers = fakeTimers()
  const timeline = createTimelineStore({ now: () => clock, max: 2, setTimer: timers.setTimer, clearTimer: timers.clearTimer, storage: persister, onChange: (id, snapshot, { final }) => (final ? persister.writeNow(id, snapshot) : persister.schedule(id, snapshot)) })
  const info = { id: 'old', meta: { name: 'old' } }
  timeline.claim('old', { name: 'old' })
  timeline.onEvent('workflow/agent-start', info, { seq: 1, label: 'a', childId: 'child-a' })
  timeline.claim('b')
  assert.equal(persister.pending().includes('old'), true, 'still only a debounced write while it is in memory')
  clock += 5000
  timeline.claim('c') // evicts `old`
  assert.equal(timeline.get('old'), undefined)
  assert.equal(persister.pending().includes('old'), false)
  const onDisk = persister.read('old')
  assert.equal(onDisk.status, 'cancelled')
  assert.equal(onDisk.endedAt, new Date(clock).toISOString())
  assert.equal(onDisk.agents[0].status, 'cancelled')
  timeline.onEvent('workflow/end', { id: 'b', meta: {} }, { stopReason: 'completed', agentsStarted: 0 })
  const before = persister.read('b').status
  timeline.claim('d')
  assert.equal(persister.read('b').status, before)
})

test('B-4b: when runs.json is quarantined, timeline files without a record are swept at mount', async (t) => {
  const tmp = tmpDir(t, 'dwf-nit2-sweep-')
  const home = path.join(tmp, 'home')
  const data = path.join(home, 'dsh-workflows')
  const timelines = path.join(data, 'timelines')
  fs.mkdirSync(timelines, { recursive: true })
  fs.writeFileSync(path.join(data, 'runs.json'), '{ not json')
  const tl = (runId, status = 'completed') => JSON.stringify({ runId, name: 'n', status, startedAt: 'x', phases: [], agents: [], log: [] })
  fs.writeFileSync(path.join(timelines, 'orphan.json'), tl('orphan'))
  fs.writeFileSync(path.join(timelines, 'keep.json'), tl('keep'))
  fs.writeFileSync(path.join(timelines, 'junk.txt'), 'x')
  const effects = []
  const state = { commands: [], events: {}, routes: [] }
  const ctx = {
    logger: { info() {}, warn() {} },
    commands: { register: (definition) => { state.commands.push(definition); return () => {} } },
    tools: { execute: async () => ({ results: [] }) },
    on: (name, fn) => { state.events[name] = fn; return () => {} },
    effect: (fn) => { effects.push(fn()); return () => {} },
    inject: (deps, fn) => fn(ctx),
    get: (name) => ({ 'profileContext': { home }, connection: { fetch: { register: (route) => { state.routes.push(route); return async () => {} } } } }[name]),
  }
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    applyWorkflows(ctx)
    assert.equal(fs.existsSync(path.join(data, `runs.json${CORRUPT_SUFFIX}`)), true)
    assert.equal(fs.existsSync(path.join(timelines, 'orphan.json')), false)
    assert.equal(fs.existsSync(path.join(timelines, 'keep.json')), false, 'with the records gone every timeline is an orphan')
    assert.equal(fs.existsSync(path.join(timelines, 'junk.txt')), true, 'only timeline files are swept')
    fs.writeFileSync(path.join(timelines, 'later.json'), tl('later'))
    fs.writeFileSync(path.join(timelines, 'other.json'), tl('other'))
    fs.writeFileSync(path.join(data, 'runs.json'), JSON.stringify([{ id: 'run_other', runId: 'other', status: 'completed' }, { id: 'run_none', status: 'failed' }]))
    applyWorkflows(ctx)
    assert.equal(fs.existsSync(path.join(timelines, 'later.json')), false, 'no record names it')
    assert.equal(fs.existsSync(path.join(timelines, 'other.json')), true, 'a record names it, whatever its status')
  } finally {
    for (const dispose of effects) await dispose()
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('B-4b: the persister sweeps every timeline file that no record names', (t) => {
  const tmp = tmpDir(t, 'dwf-nit2-sweep2-')
  const dir = path.join(tmp, 'timelines')
  const persister = createTimelinePersister({ dir })
  const tl = (runId) => ({ runId, name: 'n', status: 'completed', startedAt: 'x', phases: [], agents: [], log: [] })
  for (const id of ['a', 'b', 'c']) persister.writeNow(id, tl(id))
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'x')
  assert.equal(persister.sweep(['b', 'a']), 1)
  assert.equal(persister.read('c'), undefined)
  assert.equal(persister.read('b').runId, 'b')
  assert.equal(fs.existsSync(path.join(dir, 'notes.txt')), true)
})

test('B-5: a failed write of runs.json leaves no temporary file behind', async (t) => {
  const tmp = tmpDir(t, 'dwf-nit2-runs-')
  const dir = path.join(tmp, 'dsh-workflows')
  const real = fs.promises
  const io = { ...real, writeFile: async () => { throw new Error('ENOSPC: disk full') } }
  const runs = new RunStore({ dir, retryDelays: [60_000], io })
  runs.start({ id: 'a', name: 'n', scope: 'project', args: {}, sessionId: 's', cwd: 'c', startedAt: 'x', status: 'running' })
  assert.equal(await runs.flush(), false)
  assert.equal(runs.dirty, true)
  runs.close()
  assert.deepEqual(fs.readdirSync(dir), [], 'no *.tmp left next to runs.json')
  runs.io = real
  assert.equal(await runs.flush(), true)
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'runs.json'), 'utf8')).length, 1)
})

test('B-7 / B-8: subcommands are case-insensitive; ZCode names keep exact casing', async (t) => {
  assert.deepEqual(parseInput('LIST'), { kind: 'list' })
  assert.deepEqual(parseInput('List extra'), { kind: 'error', code: 'err.usageList', params: {} })
  assert.deepEqual(parseInput('Save x --force'), { kind: 'save', name: 'x', force: true })
  assert.deepEqual(parseInput('DELETE x'), { kind: 'delete', name: 'x' })
  assert.deepEqual(parseInput('Run review k=v'), { kind: 'run', name: 'review', pairs: ['k=v'] })
  assert.deepEqual(parseInput('IMPORT "C:\\a b.ts"'), { kind: 'import', path: 'C:\\a b.ts' })
  assert.deepEqual(parseInput('Review k=v'), { kind: 'run', name: 'Review', pairs: ['k=v'] })
  assert.equal(parseInput('Review the code').kind, 'create', 'a capitalised bare sentence is still a request')
  assert.deepEqual(parseInput('Run review k=v'), { kind: 'run', name: 'review', pairs: ['k=v'] })
  const { project, store } = setup(t)
  const runs = new RunStore({ dir: store.dataDir, retryDelays: [60_000] })
  t.after(async () => { await runs.flush(); runs.close() })
  const followups = []
  const executed = []
  const execute = async (input) => { executed.push(input); return { results: [{ result: { isError: false, value: { kind: 'foreground', runId: 'r', result: 1 } } }] } }
  const ctx = { get: () => undefined, logger: {}, tools: { executable: () => 'workflow', execute } }
  const agent = { id: 's', session: { header: { cwd: project }, snapshotEvents: () => [] }, followup: (m) => followups.push(m), inject() {} }
  const command = createCommandHandler({ ctx, store, runner: (await import('../../lib/workflows/runner.js')).createRunner({ ctx, runs, t: zh, lang: { current: 'zh' } }), lang: { current: 'zh' } })
  store.save(project, 'review', FILE)
  assert.equal((await command({ agent, rawInput: 'LIST', signal: new AbortController().signal })).kind, 'success')
  assert.equal(followups.length, 0)
  // On disk we only saved lowercase `review`; `REVIEW` keeps exact spelling so it is not found.
  const capital = await command({ agent, rawInput: 'REVIEW k=v', signal: new AbortController().signal })
  assert.equal(capital.kind, 'error')
  assert.equal(capital.text, `${zh('err.notFound', { name: 'REVIEW' })}${zh('err.notFoundHint')}`)
  // Explicit invalid name via `run con` is refused by the name rule.
  const reserved = await command({ agent, rawInput: 'run con', signal: new AbortController().signal })
  assert.equal(reserved.kind, 'error')
  assert.equal(reserved.text, zh('err.nameInvalid', { name: 'con' }))
  assert.equal(followups.length, 0)
  assert.equal(executed.length, 0)
})

test('B-8 / B-9 / B-10: saveUnavailable names the draft; DSH_HOME is trimmed; drafts never land in the cwd', async (t) => {
  assert.match(zh('err.saveUnavailable', { name: 'demo' }), /demo\.dwf\.js/)
  const env = { DSH_HOME: `  ${path.join(os.tmpdir(), 'spaced-home')}  ` }
  assert.equal(resolveDshHome(env), path.resolve(path.join(os.tmpdir(), 'spaced-home')), 'outer blanks go')
  assert.equal(resolveDshHome({ DSH_HOME: '   ' }), path.resolve(path.join(os.homedir(), '.dsh')), 'a blank value counts as unset')
  const tmp = tmpDir(t, 'dwf-nit2-drafts-')
  const home = path.join(tmp, 'home')
  const loose = path.join(tmp, 'loose')
  fs.mkdirSync(loose)
  const store = createStore({ env: { DSH_HOME: home } })
  const cwdBefore = fs.existsSync(path.join(process.cwd(), '.dsh')) ? fs.readdirSync(path.join(process.cwd(), '.dsh')) : undefined
  const dir = store.ensureDraftsDir(loose)
  assert.equal(dir, path.join(home, 'workflow-drafts'))
  const cwdAfter = fs.existsSync(path.join(process.cwd(), '.dsh')) ? fs.readdirSync(path.join(process.cwd(), '.dsh')) : undefined
  assert.deepEqual(cwdAfter, cwdBefore)
  assert.equal(fs.existsSync(path.join(loose, '.dsh')), false)
  const runs = new RunStore({ dir: store.dataDir, retryDelays: [60_000] })
  t.after(async () => { await runs.flush(); runs.close() })
  const command = createCommandHandler({ ctx: { get: () => undefined, logger: {} }, store, runner: {}, lang: { current: 'zh' } })
  const result = await command({ agent: { id: 's', session: { header: { cwd: loose }, snapshotEvents: () => [] }, followup() {} }, rawInput: 'save demo', signal: new AbortController().signal })
  assert.equal(result.text, zh('err.saveUnavailable', { name: 'demo' }))
})

test('r3 B-1: a jobs.kill that never settles is a failed kill after the timeout, and the subagents are stopped', async (t) => {
  const tmp = tmpDir(t, 'dwf-nit2-timeout-')
  const store = createStore({ env: { DSH_HOME: tmp } })
  const runs = new RunStore({ dir: store.dataDir, retryDelays: [60_000] })
  runs.records = [{ id: 'rec', runId: 'run-1', jobId: 'job-1', name: 'r', sessionId: 's', status: 'running' }]
  const timeline = createTimelineStore()
  timeline.claim('run-1', { name: 'r' })
  timeline.onEvent('workflow/agent-start', { id: 'run-1' }, { seq: 1, label: 'a', childId: 'child-a' })
  const remote = { subagents: { interruptByUser: async () => ({ accepted: true }) } }
  const hanging = { kill: () => new Promise(() => {}) }
  assert.equal(KILL_TIMEOUT_MS, 5_000)
  const started = Date.now()
  const result = await stopRun({ ctx: { get: (name) => (name === 'jobs' ? hanging : remote) }, runs, timeline, runId: 'run-1', t: zh, killTimeoutMs: 20 })
  assert.ok(Date.now() - started < 2_000)
  assert.equal(result.mode, 'agents')
  assert.deepEqual(result.interrupted, ['child-a'])
  assert.equal(result.note, zh('stop.jobKillFailed', { message: zh('stop.killTimedOut') }))
  await assert.rejects(stopRun({ ctx: { get: () => hanging }, runs, timeline, runId: 'run-1', t: zh, killTimeoutMs: 20 }), (error) => error.code === 'unavailable' && error.message === zh('err.stopKillFailed', { message: zh('stop.killTimedOut') }))
  const slow = { kill: () => new Promise((resolve) => setTimeout(() => resolve('requested'), 5)) }
  assert.equal((await stopRun({ ctx: { get: () => slow }, runs, timeline, runId: 'run-1', t: zh, killTimeoutMs: 20 })).mode, 'job')
})
