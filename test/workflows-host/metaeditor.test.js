import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DwfError, statusOf } from '../../lib/workflows/errors.js'
import { parseHeader } from '../../lib/workflows/header.js'
import { updateMeta } from '../../lib/workflows/metaeditor.js'
import { createStore } from '../../lib/workflows/store.js'
import { bindT } from '../../lib/workflows/i18n.js'

const zh = bindT('zh')

/** A file whose header has comments, odd indentation and CRLF-free body with a trailing-newline-less end. */
const SOURCE = `/* dsh-workflow
description: reviews the code   # trailing comment
whenToUse: before merging
args:
    focus:
        type: string
        required: true
    maxRounds:
        type: number
        default: 2
        description: how often
*/
// body line 1\r\nconst x = 1  /* a comment with stars */\nreturn { focus: args.focus }\n// last line without newline`
/** The part after the header block: must survive any rewrite byte for byte. */
const BODY = SOURCE.slice(SOURCE.indexOf('*/') + 2)

function setup(t, { source = SOURCE, scope = 'project' } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwf-meta-'))
  const project = path.join(tmp, 'proj')
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const store = createStore({ env: { DSH_HOME: path.join(tmp, 'home') }, t: zh })
  store.save(project, 'review', source, scope)
  return { project, store, file: store.get(project, 'review', scope).path }
}

const meta = (overrides = {}) => ({ description: 'looks closer', args: { focus: { type: 'string', required: true }, maxRounds: { type: 'number', default: 2, description: 'how often' } }, ...overrides })

test('metaeditor: the header is rewritten and the body stays byte for byte', (t) => {
  const { project, store, file } = setup(t)
  const result = updateMeta({ store, cwd: project, name: 'review', meta: meta({ whenToUse: 'before shipping', description: '  looks closer  ' }), t: zh })
  assert.deepEqual(result, { ok: true, path: file, scope: 'project', warnings: [] })
  const text = fs.readFileSync(file, 'utf8')
  assert.equal(text.slice(text.indexOf('*/') + 2), BODY)
  assert.equal(text.startsWith('/* dsh-workflow\ndescription: looks closer\nwhenToUse: before shipping\nargs:\n  focus:\n    required: true\n  maxRounds:\n    type: number\n    default: 2\n    description: how often\n*/'), true)
  const info = store.get(project, 'review')
  assert.equal(info.valid, true)
  assert.equal(info.description, 'looks closer')
  assert.equal(info.whenToUse, 'before shipping')
  assert.deepEqual(info.args.maxRounds, { type: 'number', required: false, default: 2, description: 'how often' })
  // Text that would break a line is quoted, as in save.
  updateMeta({ store, cwd: project, name: 'review', meta: { description: 'two\nlines', args: {} }, t: zh })
  assert.equal(store.get(project, 'review').description, 'two\nlines')
  assert.deepEqual(store.get(project, 'review').args, {})
  assert.equal(store.get(project, 'review').whenToUse, undefined)
})

test('metaeditor: an omitted args table keeps the declared arguments, scope picks the file, the global one included', (t) => {
  const { project, store } = setup(t)
  store.save(project, 'review', SOURCE.replace('reviews the code', 'the global one'), 'global')
  // Omitted `args`: the existing table is kept.
  const kept = updateMeta({ store, cwd: project, name: 'review', meta: { description: 'new text' }, t: zh })
  assert.equal(kept.scope, 'project')
  assert.deepEqual(Object.keys(store.get(project, 'review').args), ['focus', 'maxRounds'])
  // A named scope edits that file only.
  const global = updateMeta({ store, cwd: project, name: 'review', scope: 'global', meta: { description: 'global edit', args: { only: { type: 'boolean' } } }, t: zh })
  assert.equal(global.scope, 'global')
  assert.equal(global.path, path.join(store.globalDir, 'review.dwf.js'))
  assert.equal(store.get(project, 'review', 'global').description, 'global edit')
  assert.equal(store.get(project, 'review', 'project').description, 'new text')
  assert.equal(store.get(project, 'review', 'global').script.slice(store.get(project, 'review', 'global').script.indexOf('*/') + 2), BODY)
  assert.throws(() => updateMeta({ store, cwd: project, name: 'review', scope: 'nope', meta: meta(), t: zh }), (error) => error instanceof DwfError && error.code === 'bad_request')
})

test('metaeditor: a bad meta is refused before the file is read', (t) => {
  const { project, store, file } = setup(t)
  const before = fs.readFileSync(file, 'utf8')
  const refuse = (bad, message) => assert.throws(() => updateMeta({ store, cwd: project, name: 'review', meta: bad, t: zh }), (error) => error instanceof DwfError && error.code === 'bad_request' && error.message === message)
  refuse(undefined, zh('err.metaRequired'))
  refuse('text', zh('err.metaRequired'))
  refuse({}, zh('err.metaDescription'))
  refuse({ description: '   ' }, zh('err.metaDescription'))
  refuse({ description: 5 }, zh('err.metaDescription'))
  refuse({ description: 'x', bogus: 1 }, zh('err.metaUnknownKey', { key: 'bogus' }))
  refuse({ description: 'x', whenToUse: 5 }, zh('err.metaWhenToUseString'))
  refuse({ description: 'x', args: [] }, zh('err.metaArgsObject'))
  refuse({ description: 'x', args: { focus: 'string' } }, zh('err.metaArgObject', { name: 'focus' }))
  refuse({ description: 'x', args: { 'bad name!': {} } }, zh('header.argName', { name: 'bad name!' }))
  refuse({ description: 'x', args: { n: { type: 'list' } } }, zh('header.badType', { name: 'n', value: 'list' }))
  refuse({ description: 'x', args: { n: { required: 'yes' } } }, zh('header.badRequired', { name: 'n', value: 'yes' }))
  refuse({ description: 'x', args: { n: { description: 3 } } }, zh('err.metaArgDescription', { name: 'n' }))
  refuse({ description: 'x', args: { j: { type: 'json', default: { note: 'bad */ end' } } } }, zh('err.metaBlockEnd', { field: 'args.j.default' }))
  refuse({ description: 'x', args: { a: { type: 'json', default: ['ok', '*/'] } } }, zh('err.metaBlockEnd', { field: 'args.a.default' }))
  assert.equal(fs.readFileSync(file, 'utf8'), before)
  // A missing or unknown workflow is not_found; a name that breaks the rule is invalid_name.
  assert.throws(() => updateMeta({ store, cwd: project, name: 'nope', meta: meta(), t: zh }), (error) => error.code === 'not_found')
  assert.throws(() => updateMeta({ store, cwd: project, name: '../x', meta: meta(), t: zh }), (error) => error.code === 'invalid_name')
})

test('metaeditor: a default that does not fit its type is dropped with a warning, unknown argument fields warn', (t) => {
  const { project, store } = setup(t)
  const result = updateMeta({ store, cwd: project, name: 'review', meta: { description: 'd', args: { n: { type: 'number', default: 'two' }, s: { type: 'string', default: 3 }, j: { type: 'json', default: { a: 1 } }, extra: { type: 'string', bogus: 1 } } }, t: zh })
  assert.equal(result.ok, true)
  const args = store.get(project, 'review').args
  assert.equal('default' in args.n, false)
  assert.equal(args.s.default, '3')
  assert.deepEqual(args.j.default, { a: 1 })
  const warnings = result.warnings
  assert.equal(warnings.includes(zh('args.badDefault', { type: 'number', name: 'n' })), true)
  assert.equal(warnings.includes(zh('header.unknownField', { name: 'extra', field: 'bogus' })), true)
  // A default that cannot be serialised (a function from a stray caller) is dropped the same way.
  const odd = updateMeta({ store, cwd: project, name: 'review', meta: { description: 'd', args: { n: { type: 'json', default: () => {} } } }, t: zh })
  assert.equal(odd.warnings.includes(zh('args.badDefault', { type: 'json', name: 'n' })), true)
})

test('metaeditor: a file that does not parse is refused and left alone', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwf-meta-'))
  const project = path.join(tmp, 'proj')
  fs.mkdirSync(project, { recursive: true })
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const store = createStore({ env: { DSH_HOME: path.join(tmp, 'home') }, t: zh })
  store.save(project, 'broken', 'return 1\n')
  const file = store.get(project, 'broken').path
  assert.throws(() => updateMeta({ store, cwd: project, name: 'broken', meta: meta(), t: zh }), (error) => error instanceof DwfError && error.code === 'invalid_workflow' && error.message === zh('err.invalidHeader', { name: 'broken', error: zh('header.notWorkflow') }))
  assert.equal(fs.readFileSync(file, 'utf8'), 'return 1\n')
  assert.equal(statusOf('not_running'), 409)
})

test('metaeditor: a file that does not read back after the write is restored, and the caller hears internal', (t) => {
  const { project, store, file } = setup(t)
  const before = fs.readFileSync(file, 'utf8')
  let writes = 0
  const flaky = {
    ...store,
    save(cwd, name, source, scope) {
      writes += 1
      // The first write "lands" corrupted, as a torn write would.
      fs.writeFileSync(file, writes === 1 ? '/* dsh-workflow\ndes' : source)
      return parseHeader(fs.readFileSync(file, 'utf8'), zh).ok ? store.get(cwd, name, scope) : { valid: false, path: file, error: 'description is missing' }
    },
  }
  assert.throws(() => updateMeta({ store: flaky, cwd: project, name: 'review', meta: meta(), t: zh }), (error) => error instanceof DwfError && error.code === 'internal' && error.message === zh('err.metaBroken', { error: 'description is missing' }))
  assert.equal(writes, 2)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
  assert.equal(store.get(project, 'review').description, 'reviews the code')
  // When even the restore does not read back, the message says where the file is.
  const hopeless = { ...store, save: (cwd, name, source) => { fs.writeFileSync(file, source); return { valid: false, path: file, error: 'still broken' } } }
  assert.throws(() => updateMeta({ store: hopeless, cwd: project, name: 'review', meta: meta(), t: zh }), (error) => error.message === zh('err.metaBroken', { error: `still broken (${zh('err.metaRestoreFailed', { path: file })})` }))
})
