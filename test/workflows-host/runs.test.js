import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CORRUPT_SUFFIX, RunStore, applyEnd, clip, isProcessAlive, markInterrupted, selectRuns, statusOfStop } from '../../lib/workflows/runs.js'

const ME = process.pid

const record = (overrides = {}) => ({
  id: 'run_1', runId: 'r1', jobId: 'w1', name: 'demo', scope: 'project', args: { a: 1 }, owner: { pid: ME },
  sessionId: 'session-1', cwd: 'C:\\p', startedAt: '2026-12-01T00:00:00.000Z', status: 'running', ...overrides,
})

/** A temp directory holding `dsh-workflows/runs.json`; removed when the test ends. */
function dirFor(t, name = 'dwf-runs-') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), name))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  return path.join(tmp, 'dsh-workflows')
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))

test('runs: stop reasons map onto statuses', () => {
  assert.equal(statusOfStop('completed'), 'completed')
  assert.equal(statusOfStop('cancelled'), 'cancelled')
  assert.equal(statusOfStop('error'), 'failed')
  assert.equal(statusOfStop('something-else'), 'failed')
  assert.equal(statusOfStop(undefined), 'failed')
})

test('runs: summaries are clipped to 2000 characters', () => {
  assert.equal(clip(undefined), undefined)
  assert.equal(clip(null), undefined)
  assert.equal(clip({ a: 1 }), '{"a":1}')
  assert.equal(clip('x'.repeat(2000)).length, 2000)
  const long = clip('x'.repeat(2500))
  assert.equal(long.length, 2001)
  assert.equal(long.endsWith('…'), true)
})

test('runs: a process can be probed for life', () => {
  assert.equal(isProcessAlive(ME), true)
  assert.equal(isProcessAlive(undefined), false)
  assert.equal(isProcessAlive(0), false)
  assert.equal(isProcessAlive(-1), false)
  assert.equal(isProcessAlive('1234'), false)
  assert.equal(isProcessAlive(2147483646), false)
})

test('runs: a reload only fails the runs whose owner is gone', () => {
  const dead = [record(), record({ id: 'run_2', runId: 'r2', owner: { pid: ME + 1 } }), record({ id: 'run_3', owner: undefined })]
  const fixed = markInterrupted(dead, 'The run was interrupted', { pid: ME, isAlive: (pid) => pid === ME + 1, now: () => '2026-12-01T01:00:00.000Z' })
  assert.equal(fixed[0], dead[0])
  assert.equal(fixed[1], dead[1])
  assert.equal(fixed[2].status, 'failed')
  assert.equal(fixed[2].summary, 'The run was interrupted')
  assert.equal(fixed[2].endedAt, '2026-12-01T01:00:00.000Z')
  assert.equal(fixed[2].runId, 'r1')

  const gone = markInterrupted(dead, 'interrupted', { pid: ME, isAlive: () => false })
  assert.deepEqual(gone.map((item) => item.status), ['running', 'failed', 'failed'])
  assert.ok(gone.slice(1).every((item) => item.endedAt !== undefined && item.summary === 'interrupted'))
  const elsewhere = markInterrupted(dead, 'interrupted', { pid: ME + 5, isAlive: () => false })
  assert.deepEqual(elsewhere.map((item) => item.status), ['failed', 'failed', 'failed'])

  assert.equal(markInterrupted([record()], 'x')[0].status, 'running')
  assert.equal(markInterrupted([record({ owner: { pid: 2147483646 } })], 'x')[0].status, 'failed')

  const settled = [record({ status: 'completed', endedAt: 'x' }), record({ status: 'failed' })]
  assert.equal(markInterrupted(settled, 'x'), settled)
  assert.deepEqual(markInterrupted('garbage'), [])
  assert.deepEqual(markInterrupted([null, record()], 'x')[0], null)
})

test('runs: a settlement updates the matching running record only', () => {
  const records = [record(), record({ id: 'run_2', runId: 'r2' }), record({ id: 'run_3', runId: 'r1', status: 'completed' }), record({ id: 'run_4', runId: 'r4' })]
  const patch = { status: 'failed', endedAt: 'now', summary: 'boom' }
  const next = applyEnd(records, 'r1', patch)
  assert.deepEqual(next[0], { ...records[0], ...patch })
  assert.deepEqual(next.slice(1), records.slice(1))
  assert.equal(applyEnd(records, 'nope', patch), records)
  assert.equal(applyEnd(records, undefined, patch), records)
})

test('runs: listing is newest first, filtered by name, limited', () => {
  const records = [
    record({ id: 'a', name: 'one', startedAt: '2026-12-01T00:00:02Z' }),
    record({ id: 'b', name: 'two', startedAt: '2026-12-01T00:00:03Z' }),
    record({ id: 'c', name: 'one', startedAt: '2026-12-01T00:00:01Z' }),
  ]
  assert.deepEqual(selectRuns(records).map((item) => item.id), ['b', 'a', 'c'])
  assert.deepEqual(selectRuns(records, { name: 'one' }).map((item) => item.id), ['a', 'c'])
  assert.deepEqual(selectRuns(records, { limit: 2 }).map((item) => item.id), ['b', 'a'])
  assert.equal(selectRuns(new Array(300).fill(0).map((_, i) => record({ id: i })), { limit: 500 }).length, 200)
  assert.equal(selectRuns(new Array(60).fill(0).map((_, i) => record({ id: i }))).length, 50)
})

test('runs: the store keeps at most 200 records, stamps its owner, writes atomically and reloads', async (t) => {
  const dir = dirFor(t)
  const warnings = []
  const store = new RunStore({ dir, interruptedSummary: 'interrupted', warn: (message) => warnings.push(message), retryDelays: [1, 1, 1] })
  assert.deepEqual(store.load(), [])
  for (let i = 0; i < 205; i += 1) {
    store.start({ ...record({ id: `run_${i}`, runId: `r${i}`, owner: undefined, startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() }) })
  }
  assert.equal(store.records.length, 200)
  assert.deepEqual(store.records[0].owner, { pid: ME })
  assert.equal(store.end('r4', { status: 'completed', endedAt: 'never' }), false)
  assert.equal(store.end('r10', { status: 'completed', endedAt: 'e' }), true)
  assert.equal(store.end('gone', { status: 'completed' }), false)
  assert.equal(store.records.find((item) => item.id === 'run_10').status, 'completed')
  assert.equal(await store.flush(), true)
  assert.deepEqual(fs.readdirSync(dir), ['runs.json'])
  const onDisk = readJson(path.join(dir, 'runs.json'))
  assert.equal(onDisk.length, 200)
  assert.equal(onDisk[0].id, 'run_204')
  assert.equal(onDisk.at(-1).id, 'run_5')
  assert.equal(onDisk.find((item) => item.id === 'run_0'), undefined)
  assert.ok(onDisk.every((item) => item.owner.pid === ME))
  assert.deepEqual(store.list({ limit: 1 }), [onDisk[0]])
  assert.deepEqual(warnings, [])

  const reloaded = new RunStore({ dir, interruptedSummary: 'interrupted', retryDelays: [1, 1, 1] })
  const loaded = reloaded.load()
  assert.equal(loaded.length, 200)
  assert.equal(loaded.filter((item) => item.status === 'running').length, 199)
  assert.equal(reloaded.end('r11', { status: 'completed', endedAt: 'later' }), true)
  await reloaded.flush()
  const other = new RunStore({ dir, pid: ME + 1, interruptedSummary: 'interrupted', isAlive: () => false, retryDelays: [1, 1, 1] })
  const failed = other.load()
  assert.equal(failed.filter((item) => item.status === 'failed' && item.summary === 'interrupted').length, 198)
  assert.equal(failed.filter((item) => item.status === 'completed').length, 2)
  assert.ok(failed.every((item) => item.status !== 'running'))
  await other.flush()
  const after = readJson(path.join(dir, 'runs.json'))
  assert.equal(after.filter((item) => item.status === 'failed').length, 198)
  assert.equal(new RunStore({ dir, interruptedSummary: 'interrupted', retryDelays: [1] }).load().length, 200)
})

test('runs: a write that fails is retried and the last settlement is not lost', async (t) => {
  const dir = dirFor(t)
  const warnings = []
  const real = fs.promises
  let failures = 2
  const io = { ...real, rename: async (...args) => { if (failures > 0) { failures -= 1; throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }) } return real.rename(...args) } }
  const store = new RunStore({ dir, warn: (message) => warnings.push(message), io, retryDelays: [60_000, 60_000, 60_000] })
  t.after(() => store.close())
  store.load()
  store.start(record({ id: 'run_a', runId: 'ra' }))
  await store.queue
  assert.equal(store.dirty, true)
  assert.notEqual(store.timer, undefined)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /EPERM/)
  assert.equal(fs.existsSync(path.join(dir, 'runs.json')), false)
  assert.equal(await store.flush(), true)
  assert.equal(store.dirty, false)
  assert.equal(failures, 0)
  assert.equal(readJson(path.join(dir, 'runs.json'))[0].id, 'run_a')
  assert.equal(warnings.length, 1)
  assert.deepEqual(fs.readdirSync(dir), ['runs.json'])
  store.end('ra', { status: 'completed', endedAt: 'x' })
  assert.equal(await store.flush(), true)
  assert.equal(readJson(path.join(dir, 'runs.json'))[0].status, 'completed')
})

test('runs: a retry timer lands a pending write by itself', async (t) => {
  const dir = dirFor(t)
  const real = fs.promises
  let failures = 1
  const io = { ...real, rename: async (...args) => { if (failures > 0) { failures -= 1; throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }) } return real.rename(...args) } }
  const store = new RunStore({ dir, io, retryDelays: [5, 5, 5] })
  t.after(() => store.close())
  store.start(record({ id: 'run_b' }))
  await store.queue
  assert.equal(store.dirty, true)
  for (let i = 0; i < 50 && store.dirty; i += 1) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(store.dirty, false)
  assert.equal(readJson(path.join(dir, 'runs.json'))[0].id, 'run_b')
})

test('runs: while the disk stays unavailable the store stays dirty and flush reports it', async (t) => {
  const dir = dirFor(t)
  const warnings = []
  const real = fs.promises
  const io = { ...real, rename: async () => { throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' }) } }
  const store = new RunStore({ dir, warn: (message) => warnings.push(message), io, retryDelays: [60_000, 60_000, 60_000] })
  t.after(() => store.close())
  store.load()
  store.start(record({ id: 'run_a' }))
  assert.equal(await store.flush(), false)
  assert.equal(store.dirty, true)
  assert.equal(warnings.length, 1)
  assert.equal(fs.existsSync(path.join(dir, 'runs.json')), false)
  io.rename = real.rename
  assert.equal(await store.flush(), true)
  assert.equal(readJson(path.join(dir, 'runs.json'))[0].id, 'run_a')
  assert.deepEqual(fs.readdirSync(dir), ['runs.json'])
})

test('runs: an unreadable file is kept as runs.json.corrupt and the store starts empty', async (t) => {
  const dir = dirFor(t)
  const warnings = []
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'runs.json'), '{not json')
  const store = new RunStore({ dir, warn: (message) => warnings.push(message), retryDelays: [1] })
  assert.deepEqual(store.load(), [])
  assert.equal(fs.readFileSync(path.join(dir, 'runs.json.corrupt'), 'utf8'), '{not json')
  assert.equal(fs.existsSync(path.join(dir, 'runs.json')), false)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /could not be read .*kept as runs\.json\.corrupt/)
  store.start(record({ id: 'run_fresh' }))
  assert.equal(await store.flush(), true)
  assert.equal(readJson(path.join(dir, 'runs.json'))[0].id, 'run_fresh')
  fs.writeFileSync(path.join(dir, 'runs.json'), '{"not":"an array"}')
  assert.deepEqual(new RunStore({ dir, warn: (message) => warnings.push(message), retryDelays: [1] }).load(), [])
  assert.equal(fs.readFileSync(path.join(dir, 'runs.json.corrupt'), 'utf8'), '{"not":"an array"}')
  assert.deepEqual(new RunStore({ dir: dirFor(t, 'dwf-runs-'), warn: (message) => warnings.push(message), retryDelays: [1] }).load(), [])
  assert.equal(warnings.length, 2)
  const blocked = path.join(dirFor(t, 'dwf-runs-'), 'blocked')
  fs.mkdirSync(path.dirname(blocked), { recursive: true })
  fs.writeFileSync(blocked, 'x')
  const failing = new RunStore({ dir: blocked, warn: (message) => warnings.push(message), retryDelays: [60_000, 60_000, 60_000] })
  t.after(() => failing.close())
  failing.start(record())
  assert.equal(await failing.flush(), false)
  assert.match(warnings.at(-1), /runs\.json could not be written/)
  assert.equal(CORRUPT_SUFFIX, '.corrupt')
})
