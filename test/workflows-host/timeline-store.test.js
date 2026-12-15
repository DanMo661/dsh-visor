import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEBOUNCE_MS, createTimelinePersister } from '../../lib/workflows/timeline-store.js'
import { createTimelineStore } from '../../lib/workflows/timeline.js'
import { RunStore } from '../../lib/workflows/runs.js'
import { createStore } from '../../lib/workflows/store.js'

const T0 = Date.UTC(2026, 11, 2, 0, 0, 0)
const tl = (runId) => ({ runId, name: 'review', status: 'running', startedAt: new Date(T0).toISOString(), phases: [], agents: [], log: [] })
const info = (id, name = 'review') => ({ id, meta: { name } })

function fakeTimers() {
  const timers = new Set()
  const delays = []
  return {
    delays,
    setTimer: (fn, delay) => { const timer = { fn, cancelled: false }; timers.add(timer); delays.push(delay); return timer },
    clearTimer: (timer) => { if (timer) { timer.cancelled = true; timers.delete(timer) } },
    fire: () => { for (const timer of [...timers]) { if (!timer.cancelled) { timers.delete(timer); timer.fn() } } },
    pending: () => timers.size,
  }
}

function setup(t, options = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwf-tstore-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const timers = fakeTimers()
  const warnings = []
  const persister = createTimelinePersister({ dir: path.join(tmp, 'home', 'dsh-workflows', 'timelines'), warn: (message) => warnings.push(message), setTimer: timers.setTimer, clearTimer: timers.clearTimer, ...options })
  return { tmp, timers, warnings, persister, file: (id) => path.join(tmp, 'home', 'dsh-workflows', 'timelines', `${id}.json`) }
}

function wired(persister, timers) {
  return createTimelineStore({
    now: () => T0, setTimer: timers.setTimer, clearTimer: timers.clearTimer, storage: persister,
    onChange: (runId, snapshot, { final }) => (final ? persister.writeNow(runId, snapshot) : persister.schedule(runId, snapshot)),
  })
}

test('timeline-store: writes are debounced to the latest snapshot and land within the bound', (t) => {
  const h = setup(t)
  assert.ok(DEBOUNCE_MS <= 500)
  const sample = { runId: 'run-1', name: 'review', status: 'running', startedAt: 'x', phases: [], agents: [], log: [] }
  h.persister.schedule('run-1', sample)
  h.persister.schedule('run-1', { ...sample, log: [{ t: 'x', message: 'one' }] })
  h.persister.schedule('run-1', { ...sample, log: [{ t: 'x', message: 'one' }, { t: 'x', message: 'two' }] })
  assert.deepEqual(h.persister.pending(), ['run-1'])
  assert.deepEqual(h.timers.delays, [DEBOUNCE_MS, DEBOUNCE_MS, DEBOUNCE_MS])
  assert.equal(fs.existsSync(h.file('run-1')), false, 'nothing written before the debounce')
  h.timers.fire()
  assert.deepEqual(h.persister.pending(), [])
  assert.deepEqual(h.persister.read('run-1').log.map((line) => line.message), ['one', 'two'])
  assert.deepEqual(JSON.parse(fs.readFileSync(h.file('run-1'), 'utf8')), h.persister.read('run-1'))
  h.persister.schedule('run-1', sample)
  assert.equal(h.persister.writeNow('run-1', { ...sample, status: 'completed' }), true)
  assert.deepEqual(h.persister.pending(), [])
  assert.equal(h.timers.pending(), 0)
  assert.equal(h.persister.read('run-1').status, 'completed')
  h.timers.fire()
  assert.equal(h.persister.read('run-1').status, 'completed', 'the stale debounced write did not overwrite the final one')
  h.persister.schedule('run-1', { ...sample, status: 'failed' })
  assert.equal(h.persister.flush(), 1)
  assert.equal(h.persister.read('run-1').status, 'failed')
  assert.equal(h.persister.flush(), 0)
})

test('timeline-store: read falls back to disk, remove deletes, unknown and unsafe ids have no file', (t) => {
  const h = setup(t)
  assert.equal(h.persister.read('nope'), undefined)
  fs.mkdirSync(path.dirname(h.file('x')), { recursive: true })
  fs.writeFileSync(h.file('broken'), '{ not json')
  fs.writeFileSync(h.file('array'), '[1]')
  fs.writeFileSync(h.file('noid'), '{"hello":1}')
  for (const id of ['broken', 'array', 'noid']) assert.equal(h.persister.read(id), undefined, id)
  for (const id of ['..', '../x', 'a/b', 'a\\b', 'x.json', 'a'.repeat(201), 'run id']) assert.equal(h.persister.fileFor(id), undefined, id)
  assert.equal(h.persister.fileFor('A_1-b2').endsWith('A_1-b2.json'), true)
  assert.equal(h.persister.read('../../runs'), undefined)
  assert.equal(h.persister.schedule('../x', {}), undefined)
  assert.equal(h.persister.writeNow('../x', {}), false)
  h.persister.writeNow('run-1', tl('run-1'))
  assert.equal(h.persister.remove('run-1'), true)
  assert.equal(fs.existsSync(h.file('run-1')), false)
  assert.equal(h.persister.remove('run-1'), false)
  h.persister.schedule('run-2', tl('run-2'))
  h.persister.remove('run-2')
  h.timers.fire()
  assert.equal(fs.existsSync(h.file('run-2')), false)
})

test('timeline-store: a write that fails is logged once per attempt and never throws', (t) => {
  const h = setup(t)
  const failing = { ...fs, renameSync: () => { throw new Error('EPERM: operation not permitted') } }
  const broken = createTimelinePersister({ dir: path.join(h.tmp, 'elsewhere'), warn: (message) => h.warnings.push(message), io: failing })
  assert.equal(broken.writeNow('run-1', { runId: 'run-1' }), false)
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /run-1 could not be written: EPERM/)
  assert.deepEqual(fs.readdirSync(path.join(h.tmp, 'elsewhere')), [])
  assert.equal(broken.flush(), 0)
})

test('timeline-store: the timeline store reports changes, final ones written at once, and reads disk when memory is empty', (t) => {
  const h = setup(t)
  const timeline = wired(h.persister, h.timers)
  timeline.onEvent('workflow/start', info('theirs'), undefined)
  timeline.onEvent('workflow/log', info('theirs'), 'not ours')
  h.timers.fire()
  assert.equal(fs.existsSync(h.file('theirs')), false)
  timeline.claim('run-1', { name: 'review' })
  timeline.onEvent('workflow/phase', info('run-1'), '审查')
  timeline.onEvent('workflow/log', info('run-1'), 'echo run')
  assert.deepEqual(h.persister.pending(), ['run-1'])
  assert.equal(fs.existsSync(h.file('run-1')), false)
  timeline.onEvent('workflow/end', info('run-1'), { stopReason: 'completed', agentsStarted: 0 })
  assert.deepEqual(h.persister.pending(), [], 'the end event wrote at once and dropped the pending write')
  const onDisk = h.persister.read('run-1')
  assert.equal(onDisk.status, 'completed')
  assert.equal(onDisk.endedAt, new Date(T0).toISOString())
  assert.deepEqual(onDisk.log, [{ t: new Date(T0).toISOString(), message: 'echo run' }])
  const restarted = wired(h.persister, h.timers)
  assert.equal(restarted.get('run-1'), undefined)
  assert.deepEqual(Object.keys(restarted.read('run-1')).sort(), ['agents', 'endedAt', 'log', 'name', 'phases', 'runId', 'startedAt', 'status', 'stopReason'])
  assert.equal(restarted.read('nope'), undefined)
  assert.equal(createTimelineStore().read('run-1'), undefined)
})

test('timeline-store: a run that ends while its write is pending gets its final snapshot, not the stale one', (t) => {
  const h = setup(t)
  const timeline = wired(h.persister, h.timers)
  timeline.claim('run-1', { name: 'review' })
  timeline.onEvent('workflow/agent-start', info('run-1'), { seq: 1, label: 'a', childId: 'child-a' })
  timeline.onEvent('workflow/end', info('run-1'), { stopReason: 'cancelled', agentsStarted: 1 })
  h.timers.fire()
  const onDisk = h.persister.read('run-1')
  assert.equal(onDisk.status, 'cancelled')
  assert.equal(onDisk.agents[0].status, 'cancelled')
  assert.equal(h.timers.pending(), 0)
})

test('timeline-store: a late event after the end does not dirty the final snapshot', (t) => {
  const h = setup(t)
  const timeline = wired(h.persister, h.timers)
  timeline.claim('run-1', { name: 'review' })
  timeline.onEvent('workflow/phase', info('run-1'), '审查')
  timeline.onEvent('workflow/end', info('run-1'), { stopReason: 'completed', agentsStarted: 0 })
  const final = h.persister.read('run-1')
  assert.equal(final.status, 'completed')
  timeline.onEvent('workflow/log', info('run-1'), 'late')
  timeline.onEvent('workflow/phase', info('run-1'), 'after')
  timeline.onEvent('workflow/agent-start', info('run-1'), { seq: 1, label: 'late' })
  assert.deepEqual(h.persister.pending(), [])
  h.timers.fire()
  const after = h.persister.read('run-1')
  assert.deepEqual(after.log, [])
  assert.equal(after.phases.length, 1)
  assert.deepEqual(after.agents, [])
})

test('timeline-store: evicting a run record removes its timeline file; other files stay', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwf-evict-'))
  const store = createStore({ env: { DSH_HOME: path.join(tmp, 'home') } })
  const timers = fakeTimers()
  const persister = createTimelinePersister({ dir: path.join(store.dataDir, 'timelines'), setTimer: timers.setTimer, clearTimer: timers.clearTimer })
  const evicted = []
  const runs = new RunStore({ dir: store.dataDir, max: 2, retryDelays: [60_000], onEvict: (records) => { evicted.push(records.map((record) => record.id)); for (const record of records) if (record.runId !== undefined) persister.remove(String(record.runId)) } })
  t.after(async () => { await runs.flush(); runs.close(); fs.rmSync(tmp, { recursive: true, force: true }) })
  const record = (n) => ({ id: `run_${n}`, runId: `engine-${n}`, name: 'n', scope: 'project', args: {}, sessionId: 's', cwd: 'c', startedAt: new Date(T0 + n * 1000).toISOString(), status: 'completed' })
  persister.writeNow('engine-0', tl('engine-0'))
  persister.writeNow('engine-1', tl('engine-1'))
  runs.start(record(0))
  assert.deepEqual(evicted, [])
  runs.start(record(1))
  runs.start(record(2))
  assert.deepEqual(evicted, [['run_0']])
  assert.equal(persister.read('engine-0'), undefined)
  assert.equal(persister.read('engine-1').runId, 'engine-1')
  assert.equal(runs.list().length, 2)
  runs.start({ ...record(3), runId: undefined })
  assert.deepEqual(evicted.at(-1), ['run_1'])
  assert.equal(persister.read('engine-1'), undefined, 'the second evicted record took its file too')
  const warnings = []
  const loud = new RunStore({ dir: path.join(tmp, 'other'), max: 1, retryDelays: [60_000], warn: (message) => warnings.push(message), onEvict: () => { throw new Error('listener broke') } })
  loud.start(record(0))
  loud.start(record(1))
  assert.equal(loud.list().length, 1)
  assert.match(warnings[0], /listener broke/)
  await loud.flush()
  loud.close()
})
