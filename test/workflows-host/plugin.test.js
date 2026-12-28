import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createCommandHandler, renderList, saveWorkflowFile } from '../../lib/workflows/command.js'
import { createHandlers, registerRoutes, wrapHandler } from '../../lib/workflows/routes.js'
import { createRunner } from '../../lib/workflows/runner.js'
import { RunStore } from '../../lib/workflows/runs.js'
import { createStore } from '../../lib/workflows/store.js'
import { createTimelineStore } from '../../lib/workflows/timeline.js'
import { bindT } from '../../lib/workflows/i18n.js'

const FILE = `/* dsh-workflow
description: reviews the code
whenToUse: before merging
args:
  focus:
    type: string
    required: true
  maxRounds:
    type: number
    default: 2
*/
return { focus: args.focus }
`
const zh = bindT('zh')

/** A plugin harness: real store and run records in a temp home, fake Agent, a scriptable tool executor. */
function harness(t, { toolResult } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwf-plugin-'))
  const project = path.join(tmp, 'proj')
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  fs.mkdirSync(path.join(tmp, 'missing'))
  fs.mkdirSync(path.join(tmp, 'plain'), { recursive: true })
  const env = { DSH_HOME: path.join(tmp, 'home') }
  const lang = { current: 'zh' }
  const store = createStore({ env, t: zh })
  const runs = new RunStore({ dir: store.dataDir, interruptedSummary: 'x', retryDelays: [60_000] })
  runs.load()
  t.after(async () => { await runs.flush(); runs.close(); fs.rmSync(tmp, { recursive: true, force: true }) })
  const executed = []
  const services = {}
  const ctx = {
    tools: {
      executable: () => 'workflow',
      async execute(input) {
        executed.push(input)
        return { results: [{ callId: input.calls[0].id, result: toolResult ? toolResult(input) : { isError: false, value: { kind: 'background', jobId: 'job-1', runId: 'run-1' } } }], additionalContexts: [], concluded: false }
      },
    },
    get: (name) => services[name],
    on() { return () => {} },
    effect() { return () => {} },
  }
  const timeline = createTimelineStore()
  const runner = createRunner({ ctx, runs, t: zh, timeline, lang, now: () => '2026-12-01T00:00:00.000Z' })
  t.after(() => timeline.dispose())
  const followups = []
  const injected = []
  const agent = {
    id: 'session-1',
    session: { header: { cwd: project }, snapshotEvents: () => agent.events ?? [] },
    followup: (message) => followups.push(message),
    inject: (message) => injected.push(message),
  }
  const handler = createCommandHandler({ ctx, store, runner, lang })
  const deps = { ctx, store, runs, runner, timeline, lang, version: '0.1.0-test' }
  const call = async (name, method, suffix, { query = '', body } = {}) => {
    const request = new Request(`http://h/api/dsh-workflows${suffix}${query}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) })
    const response = await wrapHandler(createHandlers(deps)[name], lang)(request)
    return { status: response.status, body: await response.json() }
  }
  const names = { health: 'health', list: 'list', get: 'get', runs: 'runs', timeline: 'timeline', 'check-name': 'checkName', run: 'run', create: 'create', delete: 'remove', promote: 'promote', 'move-to-project': 'moveToProject', revise: 'revise', 'save-from-session': 'saveFromSession', 'import-file': 'importFile', 'update-meta': 'updateMeta', stop: 'stop' }
  const route = (name, options) => call(names[name], ['health', 'list', 'get', 'runs', 'timeline', 'check-name'].includes(name) ? 'GET' : 'POST', '/' + name, options)
  const command = (rawInput, overrides = {}) => handler({ agent, rawInput, signal: new AbortController().signal, ...overrides })
  const provideSessions = () => {
    services.sessionController = { create: async (request) => { provideSessions.created.push(request); return { sessionId: 'session-new' } }, resolveAgent: async () => ({ agent }) }
    provideSessions.created = []
  }
  return { tmp, project, env, lang, store, runs, executed, ctx, services, runner, timeline, followups, injected, agent, handler, deps, route, command, provideSessions }
}

test('plugin: /workflow list renders project first with descriptions and usage', async (t) => {
  const h = harness(t)
  h.store.save(h.project, 'audit', FILE)
  h.store.save(h.project, 'audit', FILE.replace('reviews the code', 'global audit'), 'global')
  h.store.save(h.project, 'broken', 'nope')
  const result = await h.command('')
  assert.equal(result.kind, 'success')
  assert.equal(result.text, [
    '已保存的工作流：',
    '- audit — reviews the code  [项目]',
    '- broken — 解析失败：文件必须以块注释 /* dsh-workflow 或 /* zcode-workflow 开头  [项目]',
    '- audit — global audit  [全局，被项目级同名遮蔽]',
    zh('list.usage'),
  ].join('\n'))
  assert.equal(renderList({ items: [] }, bindT('en')), 'No workflows yet. Create one with /workflow <request>.')
})

test('plugin: /workflow run validates, then starts a background run through tools.execute and records it', async (t) => {
  const h = harness(t)
  h.store.save(h.project, 'review', FILE)
  const signal = new AbortController().signal
  const result = await h.command(' review focus="on errors"', { signal })
  assert.equal(result.kind, 'success')
  assert.equal(result.text, '已启动工作流 review，进度看会话里的运行节点，跑完会在这里汇报。')
  assert.equal(h.executed.length, 1)
  const input = h.executed[0]
  assert.equal(input.agent, h.agent)
  assert.equal(input.signal, signal)
  assert.equal(input.log, undefined)
  const args = JSON.parse(input.calls[0].arguments)
  assert.equal(args.run_in_background, true)
  assert.deepEqual(args.meta, { name: 'review', description: 'reviews the code', whenToUse: 'before merging' })
  assert.equal(args.script.startsWith('/* dsh-workflow'), true)
  assert.deepEqual(args.args, { maxRounds: 2, focus: 'on errors' })
  assert.equal(input.calls[0].name, 'workflow')
  assert.equal(input.calls[0].type, 'tool-call')
  const records = h.runs.list()
  assert.equal(records.length, 1)
  assert.equal(records[0].status, 'running')
  assert.equal(records[0].runId, 'run-1')
  assert.equal(records[0].jobId, 'job-1')
  assert.deepEqual(records[0].owner, { pid: process.pid })
  assert.equal(records[0].sessionId, 'session-1')
  assert.equal(records[0].cwd, h.project)
  assert.equal(records[0].name, 'review')
  assert.equal(records[0].scope, 'project')
  assert.equal(records[0].source, 'command')
  assert.equal(records[0].workflowScope, 'project')
  assert.match(records[0].id, /^run_/)
  h.runner.onEnd({ id: 'run-1' }, { stopReason: 'completed', agentsStarted: 0 })
  assert.equal(h.runs.list()[0].status, 'completed')
  assert.equal(h.runs.list()[0].summary, undefined)
  assert.equal(await h.runs.flush(), true)
})

test('plugin: with background runs disabled the workflow runs to the end and the card shows its value', async (t) => {
  const h = harness(t, { toolResult: () => ({ isError: false, value: { kind: 'foreground', runId: 'run-fg', agentsStarted: 0, result: { done: true, n: 3 } } }) })
  h.store.save(h.project, 'review', FILE)
  const result = await h.command('review focus=x')
  assert.deepEqual(result, { kind: 'success', text: zh('ok.finished', { name: 'review', result: '{"done":true,"n":3}' }) })
  const [record] = h.runs.list()
  assert.equal(record.status, 'completed')
  assert.equal(record.runId, 'run-fg')
  assert.equal(record.jobId, undefined)
  assert.equal(record.summary, undefined)
  assert.equal(await h.runs.flush(), true)
})

test('plugin: /workflow run reports every kind of problem without starting anything', async (t) => {
  const h = harness(t)
  h.store.save(h.project, 'review', FILE)
  h.store.save(h.project, 'broken', 'nope')
  assert.deepEqual(await h.command('run nope'), { kind: 'error', text: `${zh('err.notFound', { name: 'nope' })}${zh('err.notFoundHint')}` })
  assert.deepEqual(await h.command('nope'), { kind: 'error', text: `${zh('err.notFound', { name: 'nope' })}${zh('err.notFoundHint')}` })
  assert.deepEqual(await h.command('run con'), { kind: 'error', text: zh('err.nameInvalid', { name: 'con' }) })
  assert.deepEqual(await h.command('broken'), { kind: 'error', text: `${zh('err.invalidHeader', { name: 'broken', error: zh('header.notWorkflow') })}` })
  assert.deepEqual(await h.command('review'), { kind: 'error', text: '缺少必填参数：focus' })
  assert.deepEqual(await h.command('review focus=x bogus=1'), { kind: 'error', text: '未声明的参数：bogus' })
  assert.deepEqual(await h.command('review focus=x maxRounds=abc'), { kind: 'error', text: '参数「maxRounds」不合法：必须是有限数字' })
  assert.equal(h.executed.length, 0)
  assert.equal(h.runs.list().length, 0)
})

test('plugin: a run that fails to start becomes a failed record and an error result', async (t) => {
  const failing = harness(t, { toolResult: () => ({ isError: true, content: [{ type: 'text', text: 'workflow script does not parse: SyntaxError' }] }) })
  failing.store.save(failing.project, 'review', FILE)
  const result = await failing.command('review focus=x')
  assert.equal(result.kind, 'error')
  assert.equal(result.text, '工作流启动失败：workflow script does not parse: SyntaxError')
  const records = failing.runs.list()
  assert.equal(records[0].status, 'failed')
  assert.equal(records[0].summary, 'workflow script does not parse: SyntaxError')
  assert.equal(records[0].runId, undefined)

  const throwing = harness(t)
  throwing.ctx.tools.execute = async () => { throw new Error('boom') }
  throwing.store.save(throwing.project, 'review', FILE)
  assert.equal((await throwing.command('review focus=x')).text, '工作流启动失败：boom')
  assert.equal(throwing.runs.list()[0].status, 'failed')

  const noTool = harness(t)
  noTool.ctx.tools.executable = () => null
  noTool.store.save(noTool.project, 'review', FILE)
  const refused = await noTool.command('review focus=x')
  assert.equal(refused.text, zh('err.noTool'))
  assert.equal(noTool.executed.length, 0)
  assert.equal(noTool.runs.list()[0].status, 'failed')

  const garbage = harness(t, { toolResult: () => ({ isError: false, value: { kind: 'strange' } }) })
  garbage.store.save(garbage.project, 'review', FILE)
  const notBackground = await garbage.command('review focus=x')
  assert.equal(notBackground.kind, 'error')
  assert.equal(garbage.runs.list()[0].status, 'failed')
})

test('plugin: an end event that arrives before the record is applied once the record exists', async (t) => {
  const h = harness(t)
  h.runner.onEnd({ id: 'early' }, { stopReason: 'error', error: 'script blew up' })
  assert.equal(h.runs.list().length, 0)
  h.ctx.tools.execute = async () => ({ results: [{ result: { isError: false, value: { kind: 'background', jobId: 'j', runId: 'early' } } }] })
  h.store.save(h.project, 'review', FILE)
  await h.command('review focus=x')
  const [record] = h.runs.list()
  assert.equal(record.status, 'failed')
  assert.equal(record.summary, 'script blew up')
  assert.equal(record.jobId, 'j')
  assert.equal(h.runner.pendingCount(), 0)
})

test('plugin: settlements of runs the plugin did not start are bounded and never recorded', (t) => {
  const h = harness(t)
  for (let i = 0; i < 100; i += 1) assert.equal(h.runner.onEnd({ id: `model-run-${i}` }, { stopReason: 'completed', agentsStarted: 3 }), false)
  assert.equal(h.runs.list().length, 0)
  assert.ok(h.runner.pendingCount() <= 32)
  assert.equal(h.runner.onEnd(undefined, {}), false)
  assert.equal(h.runner.onEnd({ id: null }, {}), false)
})

const CALL_EVENTS = [
  { seq: 1, type: 'tool/call', data: { callId: 'c1', name: 'workflow', arguments: JSON.stringify({ script: 'return { ok: true, args }', meta: { name: 'demo', description: 'demo flow', whenToUse: 'whenever' }, args: { focus: 'x', n: 3 } }) } },
  { seq: 2, type: 'tool/result', data: { message: { toolCallId: 'c1', isError: false } } },
]

test('plugin: delete and save, including the overwrite guard', async (t) => {
  const h = harness(t)
  h.store.save(h.project, 'review', FILE)
  const deleted = await h.command('delete review')
  assert.equal(deleted.text, `已删除 ${path.join(h.project, '.dsh', 'workflows', 'review.dwf.js')}`)
  assert.deepEqual(await h.command('delete review'), { kind: 'error', text: '找不到工作流「review」。' })
  assert.deepEqual(await h.command('delete'), { kind: 'error', text: '缺少名字。用法：/workflow delete <名字>' })
  assert.deepEqual(await h.command('save'), { kind: 'error', text: '缺少名字。用法：/workflow save <名字>' })
  assert.deepEqual(await h.command('save Bad!Name'), { kind: 'error', text: zh('err.nameInvalid', { name: 'Bad!Name' }) })
  assert.deepEqual(await h.command('save demo extra'), { kind: 'error', text: zh('err.usageSave') })

  assert.deepEqual(await h.command('save demo'), { kind: 'error', text: zh('err.saveUnavailable', { name: 'demo' }) })
  h.agent.events = CALL_EVENTS
  const file = path.join(h.project, '.dsh', 'workflows', 'demo.dwf.js')
  const saved = await h.command('save demo')
  assert.equal(saved.text, `已把本会话最近一次成功的工作流保存为「demo」：${file}`)
  assert.equal(fs.readFileSync(file, 'utf8'), '/* dsh-workflow\ndescription: demo flow\nwhenToUse: whenever\nargs:\n  focus:\n    required: true\n  n:\n    type: number\n    required: true\n*/\nreturn { ok: true, args }\n')
  assert.equal(h.store.get(h.project, 'demo').valid, true)

  const refused = await h.command('save demo')
  assert.deepEqual(refused, { kind: 'error', text: zh('err.saveExists', { name: 'demo', path: file }) })
  assert.match(refused.text, /\/workflow save demo --force/)
  const before = fs.readFileSync(file, 'utf8')
  assert.deepEqual(await h.command('save demo --force'), { kind: 'success', text: `已把本会话最近一次成功的工作流保存为「demo」：${file}（覆盖了原来的同名文件）` })
  assert.equal(fs.readFileSync(file, 'utf8'), before)
  h.store.save(h.project, 'other', FILE, 'global')
  h.agent.events = CALL_EVENTS.map((event) => ({ ...event, data: { ...event.data, ...(event.data.arguments ? { arguments: event.data.arguments.replace('demo', 'other') } : {}), ...(event.data.message ? { message: { ...event.data.message, toolId: 'c1' } } : {}) } }))
  assert.equal((await h.command('save other')).kind, 'success')
  assert.equal(h.store.get(h.project, 'other').scope, 'project')
})

test('plugin: a value with line breaks in the saved header is quoted, and a broken file is never reported as saved', (t) => {
  const h = harness(t)
  const call = { script: 'return 1', meta: { name: 'x', description: 'two\nlines\tand a tab', whenToUse: 'a\u0001b' }, args: { focus: 'x' } }
  const saved = saveWorkflowFile({ store: h.store, cwd: h.project, name: 'quoted', call, t: zh })
  assert.equal(saved.ok, true)
  const parsed = h.store.get(h.project, 'quoted')
  assert.equal(parsed.valid, true, parsed.error)
  assert.equal(parsed.description, 'two\nlines\tand a tab')
  assert.equal(parsed.whenToUse, 'a\u0001b')
  assert.equal(fs.readFileSync(saved.path, 'utf8').includes('\nlines'), false)
  const brokenStore = { list: () => ({ items: [] }), save: () => ({ valid: false, error: 'header broken' }) }
  const failed = saveWorkflowFile({ store: brokenStore, cwd: h.project, name: 'quoted', call, t: zh })
  assert.deepEqual(failed, { ok: false, code: 'invalid_workflow', message: '生成的文件校验不过，没有保存：header broken' })
  assert.equal(saved.overwritten, false)
  // Saving a script that already carries a leading header strips the old header instead of producing double headers.
  const withHeader = { script: '/* dsh-workflow\ndescription: old header\n*/\nreturn 42\n', meta: { name: 'dedup', description: 'new header' }, args: {} }
  const deduped = saveWorkflowFile({ store: h.store, cwd: h.project, name: 'dedup', call: withHeader, t: zh })
  assert.equal(deduped.ok, true)
  const raw = fs.readFileSync(deduped.path, 'utf8')
  assert.equal((raw.match(/\/\*\s*dsh-workflow/g) || []).length, 1)
  assert.equal(raw.includes('old header'), false)
  assert.equal(raw.includes('return 42'), true)
})

test('plugin: anything else is a create request handed to the Agent', async (t) => {
  const h = harness(t)
  const result = await h.command('帮我审查 src 目录')
  assert.deepEqual(result, { kind: 'success', text: zh('ok.handedOff') })
  assert.equal(h.followups.length, 1)
  assert.equal(h.followups[0].role, 'user')
  const text = h.followups[0].content[0].text
  assert.ok(text.includes(path.join(h.project, '.dsh', 'workflow-drafts') + '/<名字>.dwf.js'))
  assert.equal(fs.readFileSync(path.join(h.project, '.dsh', 'workflow-drafts', '.gitignore'), 'utf8'), '*\n')
  assert.equal(fs.existsSync(path.join(h.project, '.dsh', 'workflows')), false)
  assert.equal(h.executed.length, 0)
})

test('plugin: whatever a handler step throws ends as an error result, never a rejected handler', async (t) => {
  const h = harness(t)
  fs.writeFileSync(path.join(h.project, '.dsh'), 'not a directory')
  h.agent.events = CALL_EVENTS
  const saved = await h.command('save demo')
  assert.equal(saved.kind, 'error')
  assert.match(saved.text, /^写入文件失败：/)
  const refused = await h.command('写一个工作流', { agent: { ...h.agent, followup: () => { throw new Error('agent disposed') } } })
  assert.deepEqual(refused, { kind: 'error', text: '内部错误：agent disposed' })
  const broken = harness(t)
  broken.store.list = () => { throw new Error('disk gone') }
  assert.deepEqual(await broken.command('list'), { kind: 'error', text: '内部错误：disk gone' })
  fs.rmSync(path.join(h.project, '.dsh'))
  h.store.save(h.project, 'review', FILE)
  const original = fs.unlinkSync
  fs.unlinkSync = () => { throw new Error('EPERM: operation not permitted') }
  try {
    const removed = await h.command('delete review')
    assert.deepEqual(removed, { kind: 'error', text: '删除文件失败：EPERM: operation not permitted' })
    assert.equal(h.store.get(h.project, 'review').valid, true)
  } finally {
    fs.unlinkSync = original
  }
  assert.equal((await h.command('delete review')).kind, 'success')
})

test('plugin: routes - health, list, get, runs', async (t) => {
  const h = harness(t)
  h.store.save(h.project, 'audit', FILE)
  h.store.save(h.project, 'audit', FILE, 'global')
  h.store.save(h.project, 'deploy', FILE, 'global')
  assert.deepEqual(await h.route('health'), { status: 200, body: { ok: true, plugin: 'dsh-visor', version: '0.1.0-test' } })
  const list = await h.route('list', { query: `?cwd=${encodeURIComponent(h.project)}` })
  assert.equal(list.status, 200)
  assert.deepEqual(Object.keys(list.body), ['projectRoot', 'globalRoot', 'items'])
  assert.equal(list.body.projectRoot, h.project)
  assert.equal(list.body.globalRoot, path.join(h.env.DSH_HOME, 'workflows'))
  assert.deepEqual(list.body.items.map((item) => `${item.scope}:${item.name}:${item.shadowed}`), ['project:audit:undefined', 'global:audit:true', 'global:deploy:undefined'])
  assert.equal(list.body.items[0].script, undefined)
  const get = await h.route('get', { query: `?cwd=${encodeURIComponent(h.project)}&name=audit` })
  assert.equal(get.body.scope, 'project')
  assert.ok(get.body.script.startsWith('/* dsh-workflow'))
  assert.equal(get.body.shadowed, false)
  const global = await h.route('get', { query: `?cwd=${encodeURIComponent(h.project)}&name=audit&scope=global` })
  assert.equal(global.body.scope, 'global')
  assert.equal(global.body.shadowed, true)
  assert.deepEqual(await h.route('get', { query: `?cwd=${encodeURIComponent(h.project)}&name=audit&scope=other` }), { status: 400, body: { error: { code: 'bad_request', message: zh('err.badRequest', { message: zh('err.scopeValue') }) } } })
  assert.deepEqual(await h.route('get', { query: `?cwd=${encodeURIComponent(h.project)}&name=Bad!` }), { status: 400, body: { error: { code: 'invalid_name', message: zh('err.nameInvalid', { name: 'Bad!' }) } } })
  const aFile = path.join(h.tmp, 'afile')
  fs.writeFileSync(aFile, 'x')
  for (const query of ['?cwd=relative&name=audit', '?name=audit', `?cwd=${encodeURIComponent(path.join(h.tmp, 'nope'))}&name=audit`, `?cwd=${encodeURIComponent(aFile)}&name=audit`]) {
    const bad = await h.route('get', { query })
    assert.equal(bad.status, 400, query)
    assert.equal(bad.body.error.code, 'bad_request', query)
  }
  assert.deepEqual(await h.route('get', { query: `?cwd=${encodeURIComponent(aFile)}&name=audit` }), { status: 400, body: { error: { code: 'bad_request', message: zh('err.cwdMissing', { cwd: aFile }) } } })
  const missingDir = await h.route('list', { query: `?cwd=${encodeURIComponent(path.join(h.tmp, 'missing'))}` })
  assert.equal(missingDir.status, 200)
  assert.equal(missingDir.body.projectRoot, path.join(h.tmp, 'missing'))
  assert.deepEqual(await h.route('get', { query: `?cwd=${encodeURIComponent(h.project)}` }), { status: 400, body: { error: { code: 'bad_request', message: '缺少 name。' } } })
  assert.deepEqual(await h.route('get', { query: `?cwd=${encodeURIComponent(h.project)}&name=` }), { status: 400, body: { error: { code: 'bad_request', message: '缺少 name。' } } })
  assert.deepEqual(await h.route('get', { query: `?cwd=${encodeURIComponent(h.project)}&name=nope` }), { status: 404, body: { error: { code: 'not_found', message: '找不到工作流「nope」。' } } })

  h.store.save(h.project, 'review', FILE)
  h.provideSessions()
  await h.route('run', { body: { cwd: h.project, name: 'review', args: { focus: 'x' } } })
  const runs = await h.route('runs', {})
  assert.equal(runs.status, 200)
  assert.equal(runs.body.items.length, 1)
  assert.equal(runs.body.items[0].name, 'review')
  assert.deepEqual((await h.route('runs', { query: '?name=nope' })).body.items, [])
  assert.equal((await h.route('runs', { query: '?limit=abc' })).status, 400)
  assert.equal((await h.route('runs', { query: '?limit=0' })).status, 400)
  assert.equal((await h.route('runs', { query: '?limit=500' })).status, 200)
})

test('plugin: routes - run creates a session, starts, then injects context, and returns ids', async (t) => {
  const h = harness(t)
  h.store.save(h.project, 'review', FILE)
  const attached = []
  const renamed = []
  h.provideSessions()
  h.services.workspaceRegistry = { resolveByPath: async (cwd) => ({ id: 'w', attachSession: async (id) => attached.push([cwd, id]) }) }
  h.services.sessionTitle = { rename: (session, title) => { renamed.push(title); return { title } } }
  const response = await h.route('run', { body: { cwd: h.project, name: 'review', args: { focus: 'on errors', maxRounds: 3 } } })
  assert.deepEqual(response, { status: 200, body: { ok: true, runId: 'run-1', jobId: 'job-1', sessionId: 'session-new' } })
  assert.deepEqual(h.provideSessions.created, [{ cwd: h.project }])
  assert.deepEqual(attached, [[h.project, 'session-new']])
  assert.deepEqual(renamed, ['工作流：review'])
  assert.equal(h.injected.length, 1)
  assert.equal(h.injected[0].content[0].text, '运行工作流 review，参数：{"focus":"on errors","maxRounds":3}。这条消息是启动后台运行时自动放进来的上下文：运行结束后系统会通知你结果，请把结果汇报给用户。')
  assert.equal(h.followups.length, 0)
  assert.deepEqual(JSON.parse(h.executed[0].calls[0].arguments).args, { focus: 'on errors', maxRounds: 3 })
  assert.equal(h.runs.list()[0].sessionId, 'session-new')

  assert.equal((await h.route('run', { body: { cwd: h.project, name: 'review', args: { bogus: 1 } } })).status, 400)
  assert.equal((await h.route('run', { body: { cwd: h.project, name: 'review', args: 'x' } })).body.error.code, 'invalid_args')
  assert.equal((await h.route('run', { body: { cwd: h.project, name: 'nope' } })).status, 404)
  h.store.save(h.project, 'broken', 'nope')
  assert.equal((await h.route('run', { body: { cwd: h.project, name: 'broken' } })).body.error.code, 'invalid_workflow')
  for (const body of ['nope', { cwd: h.project }, { name: 'review' }, { cwd: path.join(h.tmp, 'nope'), name: 'review' }, { cwd: 'relative', name: 'review' }]) {
    assert.equal((await h.route('run', { body })).status, 400, JSON.stringify(body))
  }
  assert.deepEqual(await h.route('run', { body: { cwd: h.project, args: {} } }), { status: 400, body: { error: { code: 'bad_request', message: '缺少 name。' } } })
  assert.equal((await h.route('run', { body: { cwd: h.project, name: 'review' } })).body.error.code, 'invalid_args')
  assert.equal(h.provideSessions.created.length, 1)

  delete h.services.sessionController
  const unavailable = await h.route('run', { body: { cwd: h.project, name: 'review', args: { focus: 'x' } } })
  assert.equal(unavailable.status, 503)
  assert.equal(unavailable.body.error.code, 'unavailable')

  h.services.sessionController = { create: async () => { throw new Error('disk full') }, resolveAgent: async () => ({}) }
  const refused = await h.route('run', { body: { cwd: h.project, name: 'review', args: { focus: 'x' } } })
  assert.equal(refused.status, 500)
  assert.equal(refused.body.error.message, '新建会话失败：disk full')
})

test('plugin: routes - a script that does not compile is refused before any session exists', async (t) => {
  const h = harness(t)
  const validHeaderBrokenBody = `/* dsh-workflow\ndescription: looks fine\n*/\nreturn { ok: true, \n`
  const saved = h.store.save(h.project, 'typo', validHeaderBrokenBody)
  assert.equal(saved.valid, true, 'the header itself parses')
  h.provideSessions()
  const response = await h.route('run', { body: { cwd: h.project, name: 'typo' } })
  assert.equal(response.status, 422)
  assert.equal(response.body.error.code, 'invalid_workflow')
  assert.match(response.body.error.message, /^工作流「typo」的脚本编译不过：/)
  assert.equal(h.provideSessions.created.length, 0)
  assert.equal(h.injected.length, 0)
  assert.equal(h.executed.length, 0)
  h.store.save(h.project, 'meta', '/* dsh-workflow\ndescription: d\n*/\nexport const meta = {}\nreturn 1\n')
  assert.equal((await h.route('run', { body: { cwd: h.project, name: 'meta' } })).status, 422)
  assert.equal(h.provideSessions.created.length, 0)
  h.store.save(h.project, 'awaiting', '/* dsh-workflow\ndescription: d\n*/\nconst x = await agent("hi")\nreturn x\n')
  assert.equal((await h.route('run', { body: { cwd: h.project, name: 'awaiting' } })).status, 200)
  assert.equal(h.provideSessions.created.length, 1)
})

test('plugin: routes - a run that fails after the session exists names the session and injects nothing', async (t) => {
  const h = harness(t, { toolResult: () => ({ isError: true, content: [{ type: 'text', text: 'workflow script does not parse: SyntaxError' }] }) })
  h.store.save(h.project, 'review', FILE)
  h.provideSessions()
  const response = await h.route('run', { body: { cwd: h.project, name: 'review', args: { focus: 'x' } } })
  assert.equal(response.status, 422)
  assert.equal(response.body.error.code, 'invalid_workflow')
  assert.equal(response.body.error.message, '工作流启动失败：workflow script does not parse: SyntaxError（会话 session-new 已经建好了）')
  assert.equal(h.provideSessions.created.length, 1)
  assert.equal(h.injected.length, 0)
  assert.equal(h.runs.list()[0].status, 'failed')

  const noTool = harness(t)
  noTool.ctx.tools.executable = () => null
  noTool.store.save(noTool.project, 'review', FILE)
  noTool.provideSessions()
  const refused = await noTool.route('run', { body: { cwd: noTool.project, name: 'review', args: { focus: 'x' } } })
  assert.equal(refused.status, 503)
  assert.equal(refused.body.error.message, `${zh('err.noTool')}（会话 session-new 已经建好了）`)
  assert.equal(noTool.injected.length, 0)

  const fg = harness(t, { toolResult: () => ({ isError: false, value: { kind: 'foreground', runId: 'run-fg', agentsStarted: 0, result: { done: true } } }) })
  fg.store.save(fg.project, 'review', FILE)
  fg.provideSessions()
  const finished = await fg.route('run', { body: { cwd: fg.project, name: 'review', args: { focus: 'x' } } })
  assert.deepEqual(finished, { status: 200, body: { ok: true, runId: 'run-fg', sessionId: 'session-new' } })
  assert.equal(fg.injected.length, 0)
  assert.equal(fg.runs.list()[0].status, 'completed')
})

test('plugin: routes - create hands the brief to a new session; delete and promote move files', async (t) => {
  const h = harness(t)
  h.provideSessions()
  const created = await h.route('create', { body: { cwd: h.project, brief: '  审查所有测试  ' } })
  assert.deepEqual(created, { status: 200, body: { ok: true, sessionId: 'session-new' } })
  assert.equal(h.followups.length, 1)
  assert.ok(h.followups[0].content[0].text.startsWith('请帮我新建一个 DSH 工作流，需求如下：\n审查所有测试\n'))
  assert.equal((await h.route('create', { body: { cwd: h.project, brief: '   ' } })).status, 400)
  assert.equal((await h.route('create', { body: { cwd: h.project } })).status, 400)
  assert.equal((await h.route('create', { body: { cwd: 'rel', brief: 'x' } })).status, 400)
  assert.equal((await h.route('create', { body: { cwd: path.join(h.tmp, 'nope'), brief: 'x' } })).status, 400)
  assert.equal(h.followups.length, 1)

  h.store.save(h.project, 'review', FILE)
  const promoted = await h.route('promote', { body: { cwd: h.project, name: 'review' } })
  assert.equal(promoted.status, 200)
  assert.equal(promoted.body.path, path.join(h.env.DSH_HOME, 'workflows', 'review.dwf.js'))
  assert.equal((await h.route('promote', { body: { cwd: h.project, name: 'review' } })).status, 409)
  assert.equal((await h.route('promote', { body: { cwd: h.project, name: 'review' } })).body.error.code, 'exists')
  assert.equal((await h.route('promote', { body: { cwd: h.project, name: 'nope' } })).status, 404)
  assert.equal((await h.route('promote', { body: { cwd: h.project, name: '../x' } })).body.error.code, 'invalid_name')
  assert.equal((await h.route('promote', { body: { cwd: h.project, name: 'con' } })).body.error.code, 'invalid_name')
  const deleted = await h.route('delete', { body: { cwd: h.project, name: 'review' } })
  assert.equal(deleted.body.path, path.join(h.project, '.dsh', 'workflows', 'review.dwf.js'))
  assert.equal((await h.route('delete', { body: { cwd: h.project, name: 'review' } })).body.path, path.join(h.env.DSH_HOME, 'workflows', 'review.dwf.js'))
  assert.equal((await h.route('delete', { body: { cwd: h.project, name: 'review' } })).status, 404)
  assert.equal((await h.route('delete', { body: { cwd: h.project } })).status, 400)
})

test('plugin: routes - an optional scope narrows run and delete, so a shadowed global workflow is reachable', async (t) => {
  const h = harness(t)
  h.provideSessions()
  const projectFile = h.store.save(h.project, 'audit', FILE.replace('reviews the code', 'project audit')).path
  const globalFile = h.store.save(h.project, 'audit', FILE.replace('reviews the code', 'global audit'), 'global').path
  h.store.save(h.project, 'deploy', FILE, 'global')
  assert.equal((await h.route('list', { query: `?cwd=${encodeURIComponent(h.project)}` })).body.items.find((item) => item.scope === 'global' && item.name === 'audit').shadowed, true)

  await h.route('run', { body: { cwd: h.project, name: 'audit', args: { focus: 'x' } } })
  await h.route('run', { body: { cwd: h.project, name: 'audit', args: { focus: 'x' }, scope: 'global' } })
  await h.route('run', { body: { cwd: h.project, name: 'audit', args: { focus: 'x' }, scope: 'project' } })
  await h.route('run', { body: { cwd: h.project, name: 'deploy', args: { focus: 'x' }, scope: null } })
  const descriptions = h.runs.list().map((record) => `${record.name}:${record.scope}`)
  assert.deepEqual(descriptions.sort(), ['audit:global', 'audit:project', 'audit:project', 'deploy:global'])
  assert.ok(h.executed.every((input) => input.calls.every((call) => call.name === 'workflow')))

  const miss = await h.route('run', { body: { cwd: h.project, name: 'deploy', args: { focus: 'x' }, scope: 'project' } })
  assert.equal(miss.status, 404)
  assert.equal(miss.body.error.code, 'not_found')
  for (const scope of ['nope', 'Global', 5, true, ['global']]) {
    const bad = await h.route('run', { body: { cwd: h.project, name: 'audit', args: { focus: 'x' }, scope } })
    assert.equal(bad.status, 400, String(scope))
    assert.deepEqual(bad.body, { error: { code: 'bad_request', message: zh('err.badRequest', { message: zh('err.scopeValue') }) } })
  }
  assert.equal(h.runs.list().length, 4)
  assert.equal((await h.route('get', { query: `?cwd=${encodeURIComponent(h.project)}&name=audit&scope=` })).body.scope, 'project')

  const deletedGlobal = await h.route('delete', { body: { cwd: h.project, name: 'audit', scope: 'global' } })
  assert.deepEqual(deletedGlobal, { status: 200, body: { ok: true, path: globalFile, scope: 'global' } })
  assert.equal(fs.existsSync(globalFile), false)
  assert.equal(fs.existsSync(projectFile), true)
  const missDelete = await h.route('delete', { body: { cwd: h.project, name: 'deploy', scope: 'project' } })
  assert.deepEqual(missDelete, { status: 404, body: { error: { code: 'not_found', message: '找不到工作流「deploy」。' } } })
  assert.equal(fs.existsSync(path.join(h.env.DSH_HOME, 'workflows', 'deploy.dwf.js')), true)
  const badDelete = await h.route('delete', { body: { cwd: h.project, name: 'audit', scope: 'both' } })
  assert.deepEqual(badDelete, { status: 400, body: { error: { code: 'bad_request', message: zh('err.badRequest', { message: zh('err.scopeValue') }) } } })
  assert.equal(fs.existsSync(projectFile), true)
  const deletedProject = await h.route('delete', { body: { cwd: h.project, name: 'audit' } })
  assert.equal(deletedProject.body.scope, 'project')
  assert.equal(deletedProject.body.path, projectFile)
  assert.equal((await h.route('delete', { body: { cwd: h.project, name: 'audit' } })).status, 404)

  h.store.save(h.project, 'audit', FILE)
  const promoted = await h.route('promote', { body: { cwd: h.project, name: 'audit', scope: 'global' } })
  assert.equal(promoted.status, 200)
  assert.equal(promoted.body.path, path.join(h.env.DSH_HOME, 'workflows', 'audit.dwf.js'))
})

test('plugin: routes - a project symlink out of the directory cannot be promoted through the route', async (t) => {
  const h = harness(t)
  const outside = path.join(h.tmp, 'secret.dwf.js')
  fs.writeFileSync(outside, FILE)
  const dir = path.join(h.project, '.dsh', 'workflows')
  fs.mkdirSync(dir, { recursive: true })
  try {
    fs.symlinkSync(outside, path.join(dir, 'leak.dwf.js'), 'file')
  } catch (error) {
    if (['EPERM', 'EACCES', 'UNKNOWN', 'ENOTSUP'].includes(error.code)) { t.skip(`file symlinks need a privilege this machine does not grant (${error.code})`); return }
    throw error
  }
  assert.equal((await h.route('get', { query: `?cwd=${encodeURIComponent(h.project)}&name=leak` })).body.error.code, 'forbidden_path')
  const promoted = await h.route('promote', { body: { cwd: h.project, name: 'leak' } })
  assert.equal(promoted.status, 403)
  assert.deepEqual(promoted.body, { error: { code: 'forbidden_path', message: '路径不合法。' } })
  assert.equal(fs.existsSync(path.join(h.env.DSH_HOME, 'workflows', 'leak.dwf.js')), false)
})

test('plugin: routes - malformed bodies and unexpected throws', async (t) => {
  const h = harness(t)
  assert.equal((await h.route('run', { body: [1] })).status, 400)
  assert.equal((await h.route('run', { body: 'x' })).status, 400)
  const raw = await wrapHandler(createHandlers(h.deps).run, h.lang)(new Request('http://h/api/dsh-workflows/run', { method: 'POST', body: 'not json' }))
  assert.equal(raw.status, 400)
  assert.equal((await raw.json()).error.code, 'bad_request')
  h.store.list = () => { throw new Error('unexpected') }
  const failed = await h.route('list', { query: `?cwd=${encodeURIComponent(h.project)}` })
  assert.equal(failed.status, 500)
  assert.equal(failed.body.error.code, 'internal')
  assert.equal(failed.body.error.message, '内部错误：unexpected')
})

const APPROVAL_OUTSIDE_TURN = 'approval.request() outside an open turn: the approval/asked + approval/decided audit pair must be turn-enclosed (a bare event between turns is crash-tail garbage on reload). Ask from inside the turn that needs the decision.'
const approvalFailure = (message = APPROVAL_OUTSIDE_TURN) => ({ isError: true, content: [{ type: 'text', text: `Error: ${message}` }], error: { message } })

test('plugin: when the direct start fails for approval, the command hands the run to the Agent', async (t) => {
  const h = harness(t, { toolResult: () => approvalFailure() })
  h.store.save(h.project, 'review', FILE)
  const result = await h.command('review focus="on errors"')
  assert.deepEqual(result, { kind: 'success', text: zh('ok.approvalHandoff', { name: 'review' }) })
  assert.equal(h.executed.length, 1)
  assert.equal(h.followups.length, 1)
  const message = h.followups[0]
  assert.equal(message.role, 'user')
  const text = message.content[0].text
  assert.ok(text.startsWith('当前会话的权限模式要求对工作流运行进行审批，所以没法由命令直接启动。请你现在用 workflow 工具运行已保存的工作流「review」'), text)
  assert.ok(text.includes(`- script：用读取工具打开文件 ${h.store.get(h.project, 'review').path}，把它的全部原文一字不改地作为 script 参数；`))
  assert.ok(text.includes(`- meta：${JSON.stringify({ name: 'review', description: 'reviews the code', whenToUse: 'before merging' })}`))
  assert.ok(text.includes('- args：{"focus":"on errors","maxRounds":2}'))
  assert.ok(text.includes('- run_in_background: true'))
  assert.equal(h.runs.list().length, 0)
  assert.equal(h.injected.length, 0)
})

test('plugin: other approval outcomes are a failed start, not a handoff', async (t) => {
  const rejected = { isError: true, content: [{ type: 'text', text: 'Error: the user rejected tool "workflow"' }], error: { message: 'the user rejected tool "workflow"', info: { name: 'ApprovalError', code: 'APPROVAL_REJECTED' } } }
  const h = harness(t, { toolResult: () => rejected })
  h.store.save(h.project, 'review', FILE)
  const result = await h.command('review focus=x')
  assert.equal(result.kind, 'error')
  assert.equal(result.text, '工作流启动失败：the user rejected tool "workflow"')
  assert.equal(h.followups.length, 0)
  assert.equal(h.runs.list()[0].status, 'failed')
  const unavailable = harness(t, { toolResult: () => approvalFailure('tool "workflow" requires approval, but no approval channel is available') })
  unavailable.store.save(unavailable.project, 'review', FILE)
  assert.equal((await unavailable.command('review focus=x')).kind, 'error')
  assert.equal(unavailable.followups.length, 0)
  const refusing = harness(t, { toolResult: () => approvalFailure() })
  refusing.store.save(refusing.project, 'review', FILE)
  const refused = await refusing.command('review focus=x', { agent: { ...refusing.agent, followup: () => { throw new Error('agent disposed') } } })
  assert.equal(refused.kind, 'error')
  assert.equal(refused.text, `工作流启动失败：${APPROVAL_OUTSIDE_TURN} (agent disposed)`)
  assert.equal(refusing.runs.list()[0].status, 'failed')
})

test('plugin: routes - a run that needs approval is handed to the new session\'s Agent', async (t) => {
  const h = harness(t, { toolResult: () => approvalFailure() })
  h.store.save(h.project, 'review', FILE)
  h.provideSessions()
  const response = await h.route('run', { body: { cwd: h.project, name: 'review', args: { focus: 'x' } } })
  assert.deepEqual(response, { status: 200, body: { ok: true, handoff: true, sessionId: 'session-new' } })
  assert.equal(h.followups.length, 1)
  assert.equal(h.injected.length, 0)
  assert.equal(h.runs.list().length, 0)
})

test('plugin: routes - the timeline of a plugin-started run', async (t) => {
  const h = harness(t)
  h.store.save(h.project, 'echo', FILE)
  h.timeline.onEvent('workflow/start', { id: 'theirs', meta: { name: 'theirs' } })
  assert.equal((await h.route('timeline', { query: '?runId=theirs' })).status, 404)
  assert.equal((await h.route('timeline', { query: '' })).status, 400)
  assert.equal((await h.route('timeline', { query: '?runId=%20' })).status, 400)
  assert.deepEqual((await h.route('timeline', { query: '?runId=nope' })), { status: 404, body: { error: { code: 'not_found', message: zh('err.timelineMissing') } } })
  h.ctx.tools.execute = async (input) => {
    h.timeline.onEvent('workflow/start', { id: 'run-1', meta: { name: 'echo' } })
    h.timeline.onEvent('workflow/phase', { id: 'run-1' }, '审查')
    h.timeline.onEvent('workflow/agent-start', { id: 'run-1' }, { seq: 1, label: 'reviewer', phase: '审查', childId: 'child-1' })
    h.timeline.onEvent('workflow/agent-end', { id: 'run-1' }, { seq: 1, label: 'reviewer', phase: '审查', outcome: 'completed' })
    h.timeline.onEvent('workflow/log', { id: 'run-1' }, 'echo run')
    return { results: [{ callId: input.calls[0].id, result: { isError: false, value: { kind: 'background', jobId: 'job-1', runId: 'run-1' } } }] }
  }
  await h.command('echo focus=x')
  const response = await h.route('timeline', { query: '?runId=run-1' })
  assert.equal(response.status, 200)
  assert.deepEqual(Object.keys(response.body).sort(), ['agents', 'log', 'name', 'phases', 'runId', 'startedAt', 'status'])
  assert.equal(response.body.runId, 'run-1')
  assert.equal(response.body.name, 'echo')
  assert.equal(response.body.status, 'running')
  assert.match(response.body.startedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(response.body.log.length, 1)
  assert.equal(response.body.log[0].message, 'echo run')
  assert.match(response.body.log[0].t, /^\d{4}-\d{2}-\d{2}T/)
  assert.deepEqual(response.body.phases.map((phase) => [phase.key, phase.title, phase.agents.length]), [['phase-1', '审查', 1]])
  assert.equal(response.body.phases[0].agents[0].childId, 'child-1')
  assert.equal(response.body.phases[0].agents[0].status, 'completed')
})

test('plugin: routes register on the connection service, or are skipped without one', (t) => {
  const registered = []
  const disposers = []
  const ctx = {
    get: (name) => (name === 'connection' ? { fetch: { register: (route) => { registered.push(route); const d = async () => {}; disposers.push(d); return d } } } : undefined),
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwf-r-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const dispose = registerRoutes(ctx, { ctx, store: createStore({ env: { DSH_HOME: tmp } }), runs: new RunStore({ dir: tmp, retryDelays: [60_000] }), runner: {}, lang: { current: 'en' }, version: 'v' })
  assert.deepEqual(registered.map((route) => `${route.methods.join(',')} ${route.path}`), [
    'GET /api/dsh-workflows/health', 'GET /api/dsh-workflows/list', 'GET /api/dsh-workflows/get', 'GET /api/dsh-workflows/runs',
    'GET /api/dsh-workflows/timeline', 'GET /api/dsh-workflows/check-name', 'GET /api/dsh-workflows/events',
    'POST /api/dsh-workflows/run', 'POST /api/dsh-workflows/create', 'POST /api/dsh-workflows/delete', 'POST /api/dsh-workflows/promote',
    'POST /api/dsh-workflows/move-to-project', 'POST /api/dsh-workflows/revise', 'POST /api/dsh-workflows/save-from-session', 'POST /api/dsh-workflows/import-file',
    'POST /api/dsh-workflows/update-meta', 'POST /api/dsh-workflows/update-script', 'POST /api/dsh-workflows/stop',
  ])
  assert.ok(registered.every((route) => route.requestBody === 'buffered' && typeof route.fetch === 'function'))
  assert.equal(registerRoutes({ get: () => undefined }, {}), undefined)
  return dispose()
})

test('plugin: registerRoutes disposer runs sync disposers synchronously, settles all on errors, and is idempotent', async (t) => {
  const called = []
  let idx = 0
  const ctx = {
    get: (name) => (name === 'connection'
      ? {
          fetch: {
            register: (route) => {
              const myIndex = idx++
              return () => {
                called.push(route.path)
                if (myIndex === 0) throw new Error('sync dispose boom')
                if (myIndex === 1) return Promise.reject(new Error('async dispose boom'))
                return undefined
              }
            },
          },
        }
      : undefined),
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwf-r-err-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const dispose = registerRoutes(ctx, { ctx, store: createStore({ env: { DSH_HOME: tmp } }), runs: new RunStore({ dir: tmp, retryDelays: [60_000] }), runner: {}, lang: { current: 'en' }, version: 'v' })
  const pending = dispose()
  // All 18 disposers must have been invoked synchronously before returning.
  assert.equal(called.length, 18)
  await pending
  // Idempotent second call must be a safe no-op.
  await dispose()
  assert.equal(called.length, 18)
})
