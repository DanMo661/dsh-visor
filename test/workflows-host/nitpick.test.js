/**
 * Regression tests of the first nitpick round (CONTRACT 9.1 / 9.2 / 9.3 / 9.5 / 3.3, v0.4.1).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createCommandHandler } from '../../lib/workflows/command.js'
import { parseInput } from '../../lib/workflows/grammar.js'
import { renderHeader } from '../../lib/workflows/header.js'
import { bindT, dictionaries } from '../../lib/workflows/i18n.js'
import { updateMeta } from '../../lib/workflows/metaeditor.js'
import { createHandlers, wrapHandler } from '../../lib/workflows/routes.js'
import { RunStore, sanitizeRecords } from '../../lib/workflows/runs.js'
import { stopRun } from '../../lib/workflows/stop.js'
import { createStore } from '../../lib/workflows/store.js'
import { createTimelinePersister } from '../../lib/workflows/timeline-store.js'
import { createTimelineStore } from '../../lib/workflows/timeline.js'

const zh = bindT('zh')
const en = bindT('en')

function tmpDir(t, prefix) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  return tmp
}

function setup(t) {
  const tmp = tmpDir(t, 'dwf-nit-')
  const project = path.join(tmp, 'proj')
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  const store = createStore({ env: { DSH_HOME: path.join(tmp, 'home') }, t: zh })
  return { tmp, project, store }
}

const FILE = `/* dsh-workflow
description: reviews the code
whenToUse: before merging
version: 3
args:
  focus:
    type: string
    required: true
    hint: keep it short
  maxRounds:
    type: number
    default: 2
*/
return { focus: args.focus }
`
const bodyOf = (text) => text.slice(text.indexOf('*/') + 2)

test('1: update-meta refuses values that would end the block comment, a too long description, and accepts whenToUse null', (t) => {
  const { project, store } = setup(t)
  store.save(project, 'review', FILE)
  const file = store.get(project, 'review').path
  const before = fs.readFileSync(file, 'utf8')
  const refuse = (bad, message) => assert.throws(() => updateMeta({ store, cwd: project, name: 'review', meta: bad, t: zh }), (error) => error.code === 'bad_request' && error.message === message)
  refuse({ description: 'ends */ here' }, zh('err.metaBlockEnd', { field: 'description' }))
  refuse({ description: 'ok', whenToUse: 'a */ b' }, zh('err.metaBlockEnd', { field: 'whenToUse' }))
  refuse({ description: 'ok', args: { x: { type: 'string', default: 'a */ b' } } }, zh('err.metaBlockEnd', { field: 'args.x.default' }))
  refuse({ description: 'x'.repeat(4097) }, zh('err.metaTooLong', { max: 4083 }))
  refuse({ description: 'x'.repeat(4090) }, zh('err.metaTooLong', { max: 4083 }))
  assert.equal(fs.readFileSync(file, 'utf8'), before)
  assert.equal(updateMeta({ store, cwd: project, name: 'review', meta: { description: 'x'.repeat(4000) }, t: zh }).ok, true)
  assert.equal(store.get(project, 'review').whenToUse, undefined)
  assert.throws(() => renderHeader({ description: 'a */ b' }), (error) => error.code === 'header.blockEnd')
})

test('2: update-meta keeps what the request did not mention', (t) => {
  const { project, store } = setup(t)
  store.save(project, 'review', FILE)
  const result = updateMeta({ store, cwd: project, name: 'review', meta: { description: 'new text' }, t: zh })
  assert.deepEqual(result.warnings, [])
  const text = fs.readFileSync(result.path, 'utf8')
  assert.equal(text, `/* dsh-workflow
description: new text
version: 3
args:
  focus:
    type: string
    required: true
    hint: keep it short
  maxRounds:
    type: number
    default: 2
*/
return { focus: args.focus }
`)
  const explicit = updateMeta({ store, cwd: project, name: 'review', meta: { description: 'new text', whenToUse: 'again', args: { focus: { type: 'string', required: true, hint: 'x', extra: 1 } } }, t: zh })
  assert.deepEqual(explicit.warnings, [zh('header.unknownField', { name: 'focus', field: 'hint' }), zh('header.unknownField', { name: 'focus', field: 'extra' })])
  assert.equal(store.get(project, 'review').args.focus.hint, undefined)
  store.save(project, 'nested', `/* dsh-workflow\ndescription: d\nextra:\n  a: 1\n  b: two\nargs: {}\nother: 5\n*/\nreturn 1\n`)
  updateMeta({ store, cwd: project, name: 'nested', meta: { description: 'd2' }, t: zh })
  const nested = store.get(project, 'nested').script
  assert.ok(nested.includes('description: d2\nextra:\n  a: 1\n  b: two\nargs: {}\nother: 5\n*/'), nested)
  store.save(project, 'zc', FILE.replace('/* dsh-workflow', '/* zcode-workflow'))
  const zcode = updateMeta({ store, cwd: project, name: 'zc', meta: { description: 'port' }, t: zh })
  assert.equal(fs.readFileSync(zcode.path, 'utf8').startsWith('/* zcode-workflow\ndescription: port\n'), true)
  assert.equal(store.get(project, 'zc').valid, true)
  const crlf = FILE.replace(/\n/g, '\r\n')
  store.save(project, 'crlf', crlf)
  updateMeta({ store, cwd: project, name: 'crlf', meta: { description: 'lines' }, t: zh })
  const after = fs.readFileSync(store.get(project, 'crlf').path, 'utf8')
  assert.equal(bodyOf(after), bodyOf(crlf))
  assert.equal(after.startsWith('/* dsh-workflow\r\ndescription: lines\r\nversion: 3\r\nargs:\r\n'), true, JSON.stringify(after.slice(0, 80)))
  assert.equal(after.includes('\n/*'), false)
})

test('3: save falls back to the draft when the session log has no workflow call', async (t) => {
  const { project, store, tmp } = setup(t)
  const runs = new RunStore({ dir: store.dataDir, retryDelays: [60_000] })
  t.after(async () => { await runs.flush(); runs.close() })
  const ctx = { get: () => undefined, logger: { warn() {} } }
  const followups = []
  const agent = { id: 's', session: { header: { cwd: project }, snapshotEvents: () => [] }, followup: (m) => followups.push(m), inject() {} }
  const command = createCommandHandler({ ctx, store, runner: {}, lang: { current: 'zh' } })
  assert.equal((await command({ agent, rawInput: 'save demo', signal: new AbortController().signal })).text, zh('err.saveUnavailable', { name: 'demo' }))
  const drafts = store.ensureDraftsDir(project)
  const draft = `/* dsh-workflow\ndescription: from the draft\nwhenToUse: whenever\nargs:\n  focus:\n    type: string\n    default: x\n*/\nreturn { focus: args.focus }\n`
  fs.writeFileSync(path.join(drafts, 'demo.dwf.js'), draft)
  const result = await command({ agent, rawInput: 'save demo', signal: new AbortController().signal })
  assert.equal(result.kind, 'success')
  assert.equal(result.text, `${zh('ok.saved', { name: 'demo', path: path.join(project, '.dsh', 'workflows', 'demo.dwf.js') })}${zh('ok.savedFromDraft')}`)
  assert.equal(fs.readFileSync(path.join(project, '.dsh', 'workflows', 'demo.dwf.js'), 'utf8'), draft)
  assert.deepEqual(store.get(project, 'demo').args, { focus: { type: 'string', required: false, default: 'x' } })
  assert.equal(fs.existsSync(path.join(drafts, 'demo.dwf.js')), true, 'the draft itself is never removed')
  assert.equal((await command({ agent, rawInput: 'save demo', signal: new AbortController().signal })).text, zh('err.saveExists', { name: 'demo', path: path.join(project, '.dsh', 'workflows', 'demo.dwf.js') }))
  fs.writeFileSync(path.join(drafts, 'bad.dwf.js'), 'return 1\n')
  const broken = await command({ agent, rawInput: 'save bad', signal: new AbortController().signal })
  assert.equal(broken.kind, 'error')
  assert.equal(broken.text, zh('err.saveDraftBroken', { path: path.join(drafts, 'bad.dwf.js'), error: zh('header.notWorkflow') }))
  assert.equal(fs.existsSync(path.join(project, '.dsh', 'workflows', 'bad.dwf.js')), false)
  fs.writeFileSync(path.join(drafts, 'fromlog.dwf.js'), draft)
  agent.session.snapshotEvents = () => [
    { seq: 1, type: 'tool/call', data: { callId: 'c1', name: 'workflow', arguments: JSON.stringify({ script: 'return { ok: true, args }', meta: { name: 'fromlog', description: 'from the log' }, args: { focus: 'x', n: 3 } }) } },
    { seq: 2, type: 'tool/result', data: { message: { toolCallId: 'c1', isError: false } } },
  ]
  await command({ agent, rawInput: 'save fromlog', signal: new AbortController().signal })
  assert.equal(store.get(project, 'fromlog').description, 'from the log')
  assert.equal(tmp.length > 0, true)
})

test('4: a timeline file with the wrong shape is treated as absent', async (t) => {
  const tmp = tmpDir(t, 'dwf-nit-tl-')
  const dir = path.join(tmp, 'timelines')
  fs.mkdirSync(dir)
  const persister = createTimelinePersister({ dir })
  const good = { runId: 'run-1', name: 'r', status: 'running', startedAt: 'x', phases: [], agents: [], log: [] }
  assert.equal(persister.read('run-1'), undefined)
  fs.writeFileSync(path.join(dir, 'run-1.json'), JSON.stringify(good))
  assert.deepEqual(persister.read('run-1'), good)
  for (const bad of [{ ...good, phases: 'oops' }, { ...good, agents: null }, { ...good, phases: [{ agents: [] }] }, { ...good, runId: 'other' }, { ...good, name: 5 }, { ...good, log: 'x' }]) {
    fs.writeFileSync(path.join(dir, 'run-1.json'), JSON.stringify(bad))
    assert.equal(persister.read('run-1'), undefined, JSON.stringify(bad))
  }
  fs.writeFileSync(path.join(dir, 'run-1.json'), JSON.stringify(good))
  const store = createStore({ env: { DSH_HOME: tmp } })
  const runs = new RunStore({ dir: store.dataDir, retryDelays: [60_000] })
  const timeline = createTimelineStore({ storage: persister })
  const handlers = createHandlers({ ctx: { get: () => undefined }, store, runs, runner: {}, timeline, lang: { current: 'zh' } })
  const call = () => wrapHandler(handlers.timeline, { current: 'zh' })(new Request('http://h/api/dsh-workflows/timeline?runId=run-1'))
  assert.equal((await call()).status, 200)
  fs.writeFileSync(path.join(dir, 'run-1.json'), JSON.stringify({ ...good, phases: 'oops' }))
  const missing = await call()
  assert.equal(missing.status, 404)
  runs.records = [{ id: 'rec', runId: 'run-1', name: 'r', sessionId: 's', status: 'running' }]
  await assert.rejects(stopRun({ ctx: { get: () => ({ subagents: {} }) }, runs, timeline, runId: 'run-1', t: zh }), (error) => error.code === 'not_found')
})

test('5: a failed kill with no timeline to fall back on is unavailable, and says why the kill failed', async (t) => {
  const tmp = tmpDir(t, 'dwf-nit-stop-')
  const store = createStore({ env: { DSH_HOME: tmp } })
  const runs = new RunStore({ dir: store.dataDir, retryDelays: [60_000] })
  const timeline = createTimelineStore()
  runs.records = [{ id: 'rec', runId: 'run-1', jobId: 'job-1', name: 'r', sessionId: 's', status: 'running' }]
  const jobs = { kill: () => { throw new Error('job is foreign') } }
  await assert.rejects(stopRun({ ctx: { get: (name) => (name === 'jobs' ? jobs : undefined) }, runs, timeline, runId: 'run-1', t: zh }),
    (error) => error.code === 'unavailable' && error.message === zh('err.stopKillFailed', { message: 'job is foreign' }))
  await assert.rejects(stopRun({ ctx: { get: (name) => (name === 'jobs' ? jobs : { subagents: {} }) }, runs, timeline, runId: 'run-1', t: zh }),
    (error) => error.code === 'unavailable' && error.message === zh('err.stopKillFailed', { message: 'job is foreign' }))
  await assert.rejects(stopRun({ ctx: { get: () => undefined }, runs, timeline, runId: 'run-1', t: zh }), (error) => error.code === 'unavailable' && error.message === zh('err.stopUnavailable'))
  await assert.rejects(stopRun({ ctx: { get: () => ({ subagents: {} }) }, runs, timeline, runId: 'run-1', t: zh }), (error) => error.code === 'not_found')
})

test('6: runs.json entries are cleaned on load: nulls dropped, statuses normalised', async (t) => {
  assert.deepEqual(sanitizeRecords([null, 5, 'x', { id: 'a', status: 'RUNNING' }, { id: 'b', status: 'Completed' }, { id: 'c', status: 'weird' }, { id: 'd' }, { id: 'e', status: 'cancelled' }]), [
    { id: 'a', status: 'running' }, { id: 'b', status: 'completed' }, { id: 'c', status: 'failed' }, { id: 'd', status: 'failed' }, { id: 'e', status: 'cancelled' },
  ])
  assert.deepEqual(sanitizeRecords([]), [])
  const tmp = tmpDir(t, 'dwf-nit-runs-')
  const dir = path.join(tmp, 'dsh-workflows')
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, 'runs.json'), JSON.stringify([null, { id: 'a', runId: 'r', status: 'Running', owner: { pid: process.pid } }, { id: 'b', status: 'nope', owner: { pid: process.pid } }]))
  const runs = new RunStore({ dir, retryDelays: [60_000] })
  runs.load()
  assert.deepEqual(runs.list().map((record) => [record.id, record.status]), [['a', 'running'], ['b', 'failed']])
  await runs.flush()
  runs.close()
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'runs.json'), 'utf8')).map((record) => record.status), ['running', 'failed'])
})

test('7: drafts of a cwd outside any git project go under DSH_HOME, never into the cwd', (t) => {
  const tmp = tmpDir(t, 'dwf-nit-drafts-')
  const home = path.join(tmp, 'home')
  const loose = path.join(tmp, 'loose')
  fs.mkdirSync(loose)
  const store = createStore({ env: { DSH_HOME: home } })
  const project = path.join(tmp, 'proj')
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  assert.equal(store.draftsDirFor(project), path.join(project, '.dsh', 'workflow-drafts'))
  assert.equal(store.draftsDirFor(loose), path.join(home, 'workflow-drafts'))
  const dir = store.ensureDraftsDir(loose)
  assert.equal(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), '*\n')
  assert.equal(fs.existsSync(path.join(loose, '.dsh')), false)
  assert.equal(path.dirname(dir), home, 'the drafts directory sits under DSH_HOME')
})

test('8: `list` with extra tokens is a usage error; `import ""` names the empty path', () => {
  assert.deepEqual(parseInput('list'), { kind: 'list' })
  assert.deepEqual(parseInput('list extra'), { kind: 'error', code: 'err.usageList', params: {} })
  assert.deepEqual(parseInput('import "C:\\x y\\a.dwf.ts"'), { kind: 'import', path: 'C:\\x y\\a.dwf.ts' })
  assert.deepEqual(parseInput('import ""'), { kind: 'error', code: 'err.importPathEmpty', params: {} })
  assert.deepEqual(parseInput('import "" extra'), { kind: 'error', code: 'err.importPathEmpty', params: {} })
  assert.deepEqual(parseInput('import'), { kind: 'error', code: 'err.usageImport', params: {} })
  assert.equal(parseInput('review ""').kind, 'create')
})

test('9: no English sentence is assembled into a response by hand', (t) => {
  const { project, store } = setup(t)
  store.save(project, 'review', FILE)
  const cases = [
    () => updateMeta({ store, cwd: project, name: 'review', meta: { description: 'x', args: [] }, t: zh }),
    () => updateMeta({ store, cwd: project, name: 'review', meta: { description: 'x', args: { n: 'string' } }, t: zh }),
    () => updateMeta({ store, cwd: project, name: 'review', meta: { description: 'x', args: { n: { description: 3 } } }, t: zh }),
    () => updateMeta({ store, cwd: project, name: 'review', meta: { description: 'x', whenToUse: 5 }, t: zh }),
    () => updateMeta({ store, cwd: project, name: 'review', scope: 'both', meta: { description: 'x' }, t: zh }),
  ]
  for (const run of cases) {
    assert.throws(run, (error) => error.code === 'bad_request')
    assert.throws(run, (error) => !/\b(must be|scope must|regular file)\b/.test(error.message))
  }
  assert.throws(() => updateMeta({ store, cwd: project, name: 'review', meta: { description: 'x', whenToUse: 5 }, t: en }), (error) => error.message === en('err.metaWhenToUseString'))
  for (const key of ['err.metaArgsObject', 'err.metaArgObject', 'err.metaArgDescription', 'err.metaWhenToUseString', 'err.scopeValue', 'import.notFile']) {
    assert.equal(typeof dictionaries.zh[key], 'string', key)
    assert.equal(typeof dictionaries.en[key], 'string', key)
    assert.notEqual(dictionaries.zh[key], dictionaries.en[key], key)
  }
})
