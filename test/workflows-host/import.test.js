import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createCommandHandler } from '../../lib/workflows/command.js'
import { HEADER_MARKERS, MAX_IMPORT_BYTES, locateHeader, parseHeader, readWorkflowFile } from '../../lib/workflows/header.js'
import { dictionaries, keys, normalizeLang, t } from '../../lib/workflows/i18n.js'
import { createImportMessage } from '../../lib/workflows/messages.js'
import { parseInput } from '../../lib/workflows/grammar.js'
import { createStore } from '../../lib/workflows/store.js'

const zh = (key, params) => t('zh', key, params)
const en = (key, params) => t('en', key, params)

const ZCODE = `/* zcode-workflow
description: 检查交付物
whenToUse: 作业做完之后
args:
  focus:
    type: string
    required: true
    description: 看哪里
  maxRounds:
    type: number
    default: 2
*/
interface Report { ok: boolean }
const r = await ask<Report>('检查员', { system: '只读' }, '看 ' + args.focus)
report({ step: 'done' })
return r as const
`

test('import/header: zcode-workflow is a synonym of dsh-workflow and parses identically', () => {
  assert.deepEqual(HEADER_MARKERS, ['dsh-workflow', 'zcode-workflow'])
  const zcode = parseHeader(ZCODE, zh)
  const dsh = parseHeader(ZCODE.replace('zcode-workflow', 'dsh-workflow'), zh)
  assert.equal(zcode.ok, true)
  assert.deepEqual(zcode, dsh)
  assert.deepEqual(zcode.args, {
    focus: { type: 'string', required: true, description: '看哪里' },
    maxRounds: { type: 'number', required: false, default: 2 },
  })
  assert.equal(zcode.description, '检查交付物')
  assert.equal(zcode.whenToUse, '作业做完之后')
  const z = locateHeader(ZCODE)
  const d = locateHeader(ZCODE.replace('zcode-workflow', 'dsh-workflow'))
  assert.equal(z.markerAt, d.markerAt)
  assert.equal(z.close - z.openLineRemainder, d.close - d.openLineRemainder)
  assert.equal(ZCODE.indexOf('*/'), z.close)
  assert.equal(locateHeader('/* zcode-workflows\n*/'), undefined)
  assert.equal(locateHeader('/* dsh-workflowz'), undefined)
  assert.match(zh('header.notWorkflow'), /dsh-workflow.*zcode-workflow/)
  assert.match(en('header.notWorkflow'), /dsh-workflow.*zcode-workflow/)
})

test('import/header: readWorkflowFile reports why a file cannot be imported', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwf-import-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const source = path.join(tmp, 'homework.dwf.ts')
  fs.writeFileSync(source, ZCODE)

  const good = await readWorkflowFile(source, zh)
  assert.equal(good.ok, true)
  assert.equal(good.marker, 'zcode-workflow')
  assert.deepEqual(good.meta, {
    name: 'homework',
    description: '检查交付物',
    whenToUse: '作业做完之后',
    args: { focus: { type: 'string', required: true, description: '看哪里' }, maxRounds: { type: 'number', required: false, default: 2 } },
  })
  assert.equal(good.bodyLineOffset, ZCODE.split('\n').findIndex((line) => line === '*/') + 2)
  assert.deepEqual(good.warnings, [])

  const ours = path.join(tmp, 'Review Code.dwf.js')
  fs.writeFileSync(ours, ZCODE.replace('zcode-workflow', 'dsh-workflow'))
  const result = await readWorkflowFile(ours, en)
  assert.equal(result.marker, 'dsh-workflow')
  assert.equal(result.meta.name, undefined)

  const missing = await readWorkflowFile(path.join(tmp, 'nope.dwf.ts'), zh)
  assert.deepEqual(missing, { ok: false, code: 'import.fileMissing', reason: zh('import.fileMissing', { path: path.join(tmp, 'nope.dwf.ts') }), params: { path: path.join(tmp, 'nope.dwf.ts') } })
  const dir = await readWorkflowFile(tmp, zh)
  assert.equal(dir.ok, false)
  assert.equal(dir.code, 'import.fileUnreadable')

  const plain = path.join(tmp, 'plain.ts')
  fs.writeFileSync(plain, 'export const x = 1\n')
  const noHeader = await readWorkflowFile(plain, zh)
  assert.equal(noHeader.code, 'import.badHeader')
  assert.equal(noHeader.reason, zh('import.badHeader', { error: zh('header.notWorkflow') }))

  const broken = path.join(tmp, 'broken.dwf.ts')
  fs.writeFileSync(broken, '/* zcode-workflow\nwhenToUse: x\n*/\nreturn 1\n')
  const bad = await readWorkflowFile(broken, en)
  assert.equal(bad.code, 'import.badHeader')
  assert.equal(bad.reason, en('import.badHeader', { error: en('header.descriptionMissing') }))

  const big = path.join(tmp, 'big.dwf.ts')
  fs.writeFileSync(big, '/* zcode-workflow\ndescription: a\n*/\n' + 'x'.repeat(MAX_IMPORT_BYTES))
  const tooLarge = await readWorkflowFile(big, zh)
  assert.equal(tooLarge.code, 'import.tooLarge')
})

test('import/grammar: `import <path>` with a quoted path; a missing path is a usage error', () => {
  assert.deepEqual(parseInput('import C:\\work\\review.dwf.ts'), { kind: 'import', path: 'C:\\work\\review.dwf.ts' })
  assert.deepEqual(parseInput('import "C:\\my work\\review.dwf.ts"'), { kind: 'import', path: 'C:\\my work\\review.dwf.ts' })
  assert.deepEqual(parseInput('  import /home/me/a.dwf.ts  '), { kind: 'import', path: '/home/me/a.dwf.ts' })
  assert.deepEqual(parseInput('import'), { kind: 'error', code: 'err.usageImport', params: {} })
  assert.deepEqual(parseInput('import   '), { kind: 'error', code: 'err.usageImport', params: {} })
  assert.deepEqual(parseInput('import C:\\my work\\a.dwf.ts'), { kind: 'error', code: 'err.usageImport', params: {} })
  assert.deepEqual(parseInput(''), { kind: 'list' })
  assert.deepEqual(parseInput('importer review'), { kind: 'create', brief: 'importer review' })
  assert.deepEqual(parseInput('import something from zcode'), { kind: 'error', code: 'err.usageImport', params: {} })
  assert.deepEqual(parseInput('run import'), { kind: 'run', name: 'import', pairs: [] })
  assert.deepEqual(parseInput('review the code'), { kind: 'create', brief: 'review the code' })
})

const FALLBACK = ['system', 'schema', 'world.run', 'report(', 'artifact', 'hole', 'channel', 'future', 'interface', 'as const']

test('import/messages: the port template has the source path, the meta JSON, the fallback list and the privacy note', () => {
  const source = 'C:\\Users\\me\\工作\\homework-pipeline.dwf.ts'
  const meta = { name: 'homework-pipeline', description: '检查交付物', args: { focus: { type: 'string', required: true } } }
  const dirs = { draftsDir: 'D:\\proj\\.dsh\\workflow-drafts', savedDir: 'D:\\proj\\.dsh\\workflows' }
  const zhText = createImportMessage(source, meta, dirs, 'zh').content[0].text
  const enText = createImportMessage(source, meta, dirs, 'en').content[0].text
  assert.equal(createImportMessage(source, { ...meta, description: 'check deliverables' }, dirs).content[0].text,
    createImportMessage(source, { ...meta, description: 'check deliverables' }, dirs, 'en').content[0].text)
  assert.equal(createImportMessage(source, meta, dirs, 'fr').content[0].text, enText)
  assert.equal(createImportMessage(source, meta, dirs, normalizeLang(undefined)).content[0].text, zhText)

  for (const text of [zhText, enText]) {
    assert.ok(text.includes(source))
    assert.ok(text.includes(JSON.stringify(meta, null, 2)))
    for (const needle of FALLBACK) assert.ok(text.includes(needle), `${needle} missing`)
    assert.ok(text.includes(dirs.draftsDir))
    assert.ok(text.includes(dirs.savedDir))
    assert.ok(/\.dwf\.js/.test(text))
    assert.ok(/-2/.test(text))
    assert.ok(text.includes('workflow') && /script/.test(text))
    assert.ok(text.includes('/workflow save <'))
    const last = text.split('\n').at(-1)
    assert.match(last, /个人信息|personal information/)
    assert.match(last, /不要|do not/)
  }
  assert.match(zhText, /小样本/)
  assert.match(zhText, /降级了哪些地方/)
  assert.match(enText, /smallest sample/)
  assert.match(enText, /degraded/)
})

test('import/i18n: new keys exist in both languages with the same placeholders', () => {
  const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()
  for (const key of ['err.usageImport', 'err.importPathAbsolute', 'import.fileMissing', 'import.fileUnreadable', 'import.tooLarge', 'import.badHeader', 'ok.importHandedOff']) {
    assert.ok(keys().includes(key), key)
    assert.equal(typeof dictionaries.en[key], 'string')
    assert.deepEqual(placeholders(dictionaries.en[key]), placeholders(dictionaries.zh[key]), key)
  }
  assert.ok(dictionaries.zh['list.usage'].includes('/workflow import'))
  assert.ok(dictionaries.en['list.usage'].includes('/workflow import'))
})

const FILE = `/* dsh-workflow
description: reviews the code
args:
  focus:
    type: string
    required: true
*/
return { focus: args.focus }
`

function harness(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwf-import-cmd-'))
  const project = path.join(tmp, 'proj')
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  const store = createStore({ env: { DSH_HOME: path.join(tmp, 'home') }, t: zh })
  store.save(project, 'review', FILE)
  const followups = []
  const agent = { id: 'session-1', session: { header: { cwd: project }, snapshotEvents: () => [] }, followup: (message) => followups.push(message) }
  const lang = { current: 'zh' }
  const handler = createCommandHandler({ ctx: {}, store, runner: {}, lang })
  const command = (rawInput) => handler({ agent, rawInput, signal: new AbortController().signal })
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  return { tmp, project, store, followups, agent, lang, command }
}

test('import/command: a ZCode file is read, its header handed to the Agent, and the card says so', async (t) => {
  const h = harness(t)
  const source = path.join(h.tmp, 'homework-pipeline.dwf.ts')
  fs.writeFileSync(source, ZCODE)
  const result = await h.command(`import "${source}"`)
  assert.equal(result.kind, 'success')
  assert.equal(result.text, zh('ok.importHandedOff', { path: source }))
  assert.match(result.text, /^已交给 Agent/)
  assert.equal(h.followups.length, 1)
  const message = h.followups[0]
  assert.equal(message.role, 'user')
  const text = message.content[0].text
  assert.ok(text.includes(source))
  assert.ok(text.includes('"description": "检查交付物"'))
  assert.ok(text.includes(h.store.draftsDirFor(h.project)))
  assert.equal(fs.existsSync(path.join(h.project, '.dsh', 'workflow-drafts', '.gitignore')), true)
  for (const needle of ['system', 'world.run', 'artifact', 'hole', 'interface', '个人信息']) assert.ok(text.includes(needle), needle)
  assert.deepEqual(h.store.list(h.project).items.map((item) => item.name), ['review'])
})

test('import/command: our own marker and the English template', async (t) => {
  const h = harness(t)
  h.lang.current = 'en'
  const source = path.join(h.tmp, 'review.dwf.js')
  fs.writeFileSync(source, FILE)
  const result = await h.command(`import ${source}`)
  assert.equal(result.kind, 'success')
  assert.equal(result.text, en('ok.importHandedOff', { path: source }))
  assert.match(h.followups[0].content[0].text, /^Please port this ZCode workflow/)
})

test('import/command: every failure is an error with its own text and never reaches the Agent', async (t) => {
  const h = harness(t)
  const source = path.join(h.tmp, 'x.dwf.ts')

  assert.deepEqual(await h.command('import'), { kind: 'error', text: zh('err.usageImport') })
  assert.deepEqual(await h.command('import relative/a.dwf.ts'), { kind: 'error', text: zh('err.importPathAbsolute', { path: 'relative/a.dwf.ts' }) })
  assert.deepEqual(await h.command(`import "${source}"`), { kind: 'error', text: zh('import.fileMissing', { path: source }) })

  fs.writeFileSync(source, 'console.log(1)\n')
  const noHeader = await h.command(`import "${source}"`)
  assert.equal(noHeader.kind, 'error')
  assert.equal(noHeader.text, zh('import.badHeader', { error: zh('header.notWorkflow') }))

  fs.writeFileSync(source, '/* zcode-workflow\nfoo: 1\n')
  const broken = await h.command(`import "${source}"`)
  assert.equal(broken.kind, 'error')
  assert.equal(broken.text, zh('import.badHeader', { error: zh('header.unterminated') }))

  assert.equal(h.followups.length, 0)
})
