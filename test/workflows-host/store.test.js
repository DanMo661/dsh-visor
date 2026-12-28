import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore, findProjectRoot, isRealInside, resolveDshHome, resolveInside, writeAtomic } from '../../lib/workflows/store.js'
import { bindT } from '../../lib/workflows/i18n.js'
import { isValidName } from '../../lib/workflows/names.js'

const en = bindT('en')
const FILE = (description = 'does the thing', extra = '') => `/* dsh-workflow\ndescription: ${description}\n${extra}*/\nreturn 1\n`

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwf-store-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const home = path.join(tmp, 'home')
  const project = path.join(tmp, 'proj')
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  fs.mkdirSync(path.join(tmp, 'plain', 'sub', 'subsub'), { recursive: true })
  const store = createStore({ env: { DSH_HOME: home }, t: en })
  return { tmp, home, project, store, env: { DSH_HOME: home } }
}

const code = (error) => (error && typeof error === 'object' && 'code' in error ? error.code : undefined)

function catchCode(fn) {
  try { fn() } catch (error) { return error }
  return undefined
}

function symlinkOrSkip(target, link, t) {
  try {
    fs.symlinkSync(target, link, 'file')
    return true
  } catch (error) {
    if (['EPERM', 'EACCES', 'UNKNOWN', 'ENOTSUP'].includes(error.code)) {
      t.skip(`file symlinks need a privilege this machine does not grant (${error.code})`)
      return false
    }
    throw error
  }
}

test('store: DSH_HOME precedence matches dsh-home-paths', () => {
  assert.equal(resolveDshHome({ DSH_HOME: 'C:\\h' }, path.resolve('C:\\explicit')), path.resolve('C:\\explicit'))
  assert.equal(resolveDshHome({ DSH_HOME: path.resolve('C:\\h') }), path.resolve('C:\\h'))
  assert.equal(resolveDshHome({ DSH_HOME: '   ' }), path.join(os.homedir(), '.dsh'))
  assert.equal(resolveDshHome({}), path.join(os.homedir(), '.dsh'))
  assert.equal(resolveDshHome({ DSH_HOME: path.resolve('relative') }), path.resolve('relative'))
})

test('store: the project root is the nearest ancestor holding .git, else the cwd', (t) => {
  const { project, tmp } = fixture(t)
  assert.equal(findProjectRoot(path.join(project, 'a', 'b')), project)
  assert.equal(findProjectRoot(project), project)
  assert.equal(findProjectRoot(path.join(tmp, 'plain', 'sub', 'subsub')), path.join(tmp, 'plain', 'sub', 'subsub'))
  assert.equal(code(catchCode(() => findProjectRoot('relative/path'))), 'forbidden_path')
  assert.equal(code(catchCode(() => findProjectRoot(''))), 'forbidden_path')
})

test('store: project workflows win over global ones of the same name', (t) => {
  const { store, project } = fixture(t)
  const deep = path.join(project, 'src', 'lib')
  store.save(deep, 'review', FILE('project review'))
  store.save(deep, 'review', FILE('global review'), 'global')
  store.save(deep, 'deploy', FILE('global only'), 'global')
  store.save(deep, 'audit', FILE('project only'))

  const picked = store.get(deep, 'review')
  assert.equal(picked.scope, 'project')
  assert.equal(picked.description, 'project review')
  assert.equal(store.get(deep, 'review', 'global').description, 'global review')
  assert.equal(store.get(deep, 'deploy').scope, 'global')

  const { projectRoot, globalDir, items } = store.list(deep)
  assert.equal(projectRoot, project)
  assert.equal(globalDir, path.join(store.dshHome, 'workflows'))
  assert.deepEqual(items.map((item) => `${item.scope}:${item.name}`), ['project:audit', 'project:review', 'global:deploy', 'global:review'])
  assert.deepEqual(items.map((item) => item.shadowed), [undefined, undefined, undefined, true])
  for (const item of items) {
    assert.ok(path.isAbsolute(item.path))
    assert.match(item.updatedAt, /^\d{4}-\d{2}-\d{2}T/)
    assert.equal(item.valid, true)
  }
  assert.equal(items[1].path, path.join(project, '.dsh', 'workflows', 'review.dwf.js'))
})

test('store: get returns the script, the header fields and shadowed state', (t) => {
  const { store, project } = fixture(t)
  store.save(project, 'review', `/* dsh-workflow\ndescription: d\nwhenToUse: w\nargs:\n  focus:\n    type: string\n    required: true\n*/\nreturn args\n`)
  store.save(project, 'review', FILE('g'), 'global')
  const workflow = store.get(project, 'review')
  assert.equal(workflow.script.startsWith('/* dsh-workflow\ndescription: d'), true)
  assert.equal(workflow.whenToUse, 'w')
  assert.deepEqual(workflow.args, { focus: { type: 'string', required: true } })
  assert.equal(workflow.shadowed, undefined)
  assert.equal(store.get(project, 'review', 'global').shadowed, undefined)
  assert.equal(catchCode(() => store.get(project, 'nope')).code, 'not_found')
  assert.equal(catchCode(() => store.get(project, 'review', 'elsewhere')).code, 'bad_request')
})

test('store: an unparsable file is listed as invalid with its reason and does not affect others', (t) => {
  const { store, project, home } = fixture(t)
  store.save(project, 'good', FILE())
  store.save(project, 'bad', '/* dsh-workflow\ndescription: d\nargs:\n  a: 1\n*/\nreturn 1\n')
  store.save(project, 'worse', 'return 1\n', 'global')
  const items = store.list(project).items
  assert.deepEqual(items.map((item) => `${item.name}:${item.valid}`), ['bad:false', 'good:true', 'worse:false'])
  assert.equal(items[0].description, '')
  assert.deepEqual(items[0].args, {})
  assert.equal(items[0].error, en('header.argNotMapping', { name: 'a' }))
  assert.equal(items[2].error, en('header.notWorkflow'))
  const bad = store.get(project, 'bad')
  assert.equal(bad.valid, false)
  assert.ok(bad.script.includes('return 1'))
  fs.mkdirSync(path.join(home, 'workflows', 'dir.dwf.js'), { recursive: true })
  fs.writeFileSync(path.join(home, 'workflows', 'notes.txt'), 'x')
  fs.writeFileSync(path.join(home, 'workflows', 'My_Flow.v2.dwf.js'), FILE('zcode name'))
  fs.writeFileSync(path.join(home, 'workflows', 'bad..dot..end..dwf.js'), FILE())
  fs.writeFileSync(path.join(home, 'workflows', 'nul.dwf.js.bak'), FILE())
  assert.deepEqual(store.list(project).items.filter((item) => item.scope === 'global').map((item) => item.name), ['My_Flow.v2', 'worse'])
})

test('store: the name rule gates every path, Windows device names included', (t) => {
  const { store, project } = fixture(t)
  const dir = path.join(project, '.dsh', 'workflows')
  for (const name of ['../escape', '.', '..', 'a/b', 'a\\b', 'flow.', '-lead', '_lead', 'x'.repeat(65), '', undefined, null, 5, '.hidden', 'con', 'CON', 'con.foo', 'nul', 'nul.dwf', 'aux', 'prn', 'com1', 'COM1.v2', 'com9', 'lpt1', 'lpt9', 'lpt9.test']) {
    for (const call of [() => store.get(project, name), () => store.save(project, name, FILE()), () => store.delete(project, name), () => store.promote(project, name), () => resolveInside(dir, name, en)]) {
      const error = catchCode(call)
      assert.equal(code(error), 'invalid_name', `${String(name)} via ${call}`)
      assert.equal(error.message, en('err.nameInvalid', { name: String(name) }))
    }
  }
  for (const name of ['com0', 'com10', 'console', 'auxiliary', 'nulx', 'My_Flow.v2', 'Upper']) assert.equal(isValidName(name), true, name)
  assert.equal(resolveInside(dir, 'ok-name', en), path.join(dir, 'ok-name.dwf.js'))
  assert.equal(fs.existsSync(path.join(project, 'escape.dwf.js')), false)
  assert.equal(fs.existsSync(path.join(project, '..', 'escape.dwf.js')), false)
})

test('store: a file whose name differs in case from the request is not found, read, deleted or promoted', (t) => {
  const { store, project, home } = fixture(t)
  const dir = path.join(project, '.dsh', 'workflows')
  fs.mkdirSync(dir, { recursive: true })
  const odd = path.join(dir, 'Review.dwf.js')
  fs.writeFileSync(odd, FILE('odd casing'))
  // ZCode allows mixed-case names so `Review` is listed with its exact on-disk casing.
  assert.deepEqual(store.list(project).items.map((i) => i.name), ['Review'])
  // On a case-insensitive disk the file answers to `review.dwf.js`; the store must not accept lowercase `review` for `Review.dwf.js`.
  if (fs.existsSync(path.join(dir, 'review.dwf.js'))) {
    assert.equal(catchCode(() => store.get(project, 'review')).code, 'not_found')
    assert.equal(catchCode(() => store.delete(project, 'review')).code, 'not_found')
    assert.equal(catchCode(() => store.promote(project, 'review')).code, 'not_found')
    assert.equal(store.get(project, 'Review').description, 'odd casing')
    assert.equal(fs.readFileSync(odd, 'utf8'), FILE('odd casing'))
    assert.equal(fs.existsSync(path.join(home, 'workflows', 'review.dwf.js')), false)
  } else {
    // Even on case-sensitive filesystems, findCaseClash prevents saving a case-colliding sibling name.
    assert.equal(catchCode(() => store.save(project, 'review', FILE('lower case'))).code, 'exists')
  }
})

test('store: a symlink pointing outside the directory is refused on read and on promote', (t) => {
  const { store, project, tmp, home } = fixture(t)
  const outside = path.join(tmp, 'secret.txt')
  fs.writeFileSync(outside, FILE('secret'))
  const dir = path.join(project, '.dsh', 'workflows')
  fs.mkdirSync(dir, { recursive: true })
  const link = path.join(dir, 'leak.dwf.js')
  if (!symlinkOrSkip(outside, link, t)) return
  assert.equal(isRealInside(dir, link), false)
  assert.equal(isRealInside(dir, outside), false)
  const item = store.list(project).items.find((entry) => entry.name === 'leak')
  assert.equal(item.valid, false)
  assert.equal(item.description, '')
  assert.equal(item.error, en('err.escapesDir'))
  const refused = catchCode(() => store.get(project, 'leak'))
  assert.equal(refused.code, 'forbidden_path')
  assert.equal(refused.message, en('err.forbiddenPath'))
  const notPromoted = catchCode(() => store.promote(project, 'leak'))
  assert.equal(notPromoted.code, 'forbidden_path')
  assert.equal(fs.existsSync(path.join(home, 'workflows', 'leak.dwf.js')), false)
  assert.deepEqual(fs.existsSync(path.join(home, 'workflows')) ? fs.readdirSync(path.join(home, 'workflows')) : [], [])
  store.delete(project, 'leak')
  assert.equal(fs.existsSync(link), false)
  assert.equal(fs.readFileSync(outside, 'utf8'), FILE('secret'))
})

test('store: files are written atomically inside the directory', (t) => {
  const { store, project } = fixture(t)
  const dir = path.join(project, '.dsh', 'workflows')
  const first = store.save(path.join(project, 'a'), 'review', FILE('one'))
  assert.equal(first.path, path.join(dir, 'review.dwf.js'))
  const second = store.save(project, 'review', FILE('two'))
  assert.equal(second.description, 'two')
  assert.equal(fs.readFileSync(first.path, 'utf8'), FILE('one').replace('one', 'two'))
  assert.deepEqual(fs.readdirSync(dir), ['review.dwf.js'])
  assert.equal(second.valid, true)
  assert.equal(code(catchCode(() => store.save('relative', 'x', FILE()))), 'forbidden_path')
})

test('store: a failed atomic write leaves no temporary file behind', (t) => {
  const { tmp } = fixture(t)
  const file = path.join(tmp, 'target.json')
  fs.writeFileSync(file, 'old')
  const names = () => fs.readdirSync(tmp).filter((name) => name.startsWith('target.json')).sort()
  const renameFailure = Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
  const failingRename = { ...fs, renameSync: () => { throw renameFailure } }
  assert.throws(() => writeAtomic(file, 'new', failingRename), (error) => error === renameFailure)
  assert.equal(fs.readFileSync(file, 'utf8'), 'old')
  assert.deepEqual(names(), ['target.json'])
  const writeFailure = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
  const failingWrite = { ...fs, writeFileSync: (name) => { fs.writeFileSync(name, 'partial'); throw writeFailure } }
  assert.throws(() => writeAtomic(file, 'new', failingWrite), (error) => error === writeFailure)
  assert.deepEqual(names(), ['target.json'])
  writeAtomic(file, 'new', fs)
  assert.equal(fs.readFileSync(file, 'utf8'), 'new')
  assert.deepEqual(names(), ['target.json'])
})

test('store: a directory that cannot be created, or a file that cannot be removed, surfaces as an internal error', async (t) => {
  const { store, project } = fixture(t)
  fs.writeFileSync(path.join(project, '.dsh'), 'not a directory')
  const saved = catchCode(() => store.save(project, 'review', FILE()))
  assert.equal(saved.code, 'internal')
  assert.equal(saved.message.startsWith(en('err.writeFailed', { message: '' })), true)
  assert.equal(fs.readFileSync(path.join(project, '.dsh'), 'utf8'), 'not a directory')
  const promoted = catchCode(() => store.promote(project, 'review'))
  assert.equal(promoted.code, 'not_found')
  fs.rmSync(path.join(project, '.dsh'))
  const file = store.save(project, 'review', FILE()).path
  const permission = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
  const removed = await withFailingUnlink(permission, () => catchCode(() => store.delete(project, 'review')))
  assert.equal(removed.code, 'internal')
  assert.equal(removed.message, en('err.deleteFailed', { message: 'EPERM: operation not permitted' }))
  assert.equal(fs.existsSync(file), true)
  assert.equal(store.delete(project, 'review').scope, 'project')
  assert.equal(fs.existsSync(file), false)
})

async function withFailingUnlink(error, fn) {
  const original = fs.unlinkSync
  fs.unlinkSync = () => { throw error }
  try {
    return await fn()
  } finally {
    fs.unlinkSync = original
  }
}

test('store: delete removes only <name>.dwf.js from the two directories, project first', (t) => {
  const { store, project, home } = fixture(t)
  const dir = path.join(project, '.dsh', 'workflows')
  store.save(project, 'review', FILE('project'))
  store.save(project, 'review', FILE('global'), 'global')
  store.save(project, 'deploy', FILE(), 'global')
  fs.writeFileSync(path.join(dir, 'review.dwf.js.bak'), FILE())
  fs.writeFileSync(path.join(dir, 'keep.txt'), 'keep')
  fs.writeFileSync(path.join(project, '.git', 'config'), '[core]')
  assert.equal(store.delete(project, 'review').path, path.join(dir, 'review.dwf.js'))
  assert.equal(fs.existsSync(path.join(dir, 'review.dwf.js')), false)
  assert.equal(store.get(project, 'review').scope, 'global')
  assert.equal(store.delete(project, 'review').scope, 'global')
  assert.equal(catchCode(() => store.delete(project, 'review')).code, 'not_found')
  assert.equal(catchCode(() => store.delete(project, 'keep')).code, 'not_found')
  assert.equal(catchCode(() => store.delete(project, 'bad!')).code, 'invalid_name')
  assert.equal(fs.readFileSync(path.join(dir, 'review.dwf.js.bak'), 'utf8'), FILE())
  assert.equal(fs.readFileSync(path.join(dir, 'keep.txt'), 'utf8'), 'keep')
  assert.equal(fs.readFileSync(path.join(project, '.git', 'config'), 'utf8'), '[core]')
  assert.equal(fs.existsSync(path.join(home, 'workflows', 'deploy.dwf.js')), true)
  assert.deepEqual(fs.readdirSync(dir), ['keep.txt', 'review.dwf.js.bak'])
  assert.deepEqual(fs.readdirSync(path.dirname(dir)), ['workflows'])
})

test('store: a named scope limits get and delete to that one directory', (t) => {
  const { store, project, home } = fixture(t)
  const projectFile = store.save(project, 'review', FILE('project')).path
  const globalFile = store.save(project, 'review', FILE('global'), 'global').path
  store.save(project, 'deploy', FILE('global only'), 'global')
  assert.equal(store.get(project, 'review', 'global').description, 'global')
  assert.equal(store.get(project, 'review', 'project').description, 'project')
  assert.equal(store.get(project, 'review', null).description, 'project')
  assert.equal(store.get(project, 'review', '').description, 'project')
  assert.equal(catchCode(() => store.get(project, 'deploy', 'project')).code, 'not_found')
  assert.equal(catchCode(() => store.get(project, 'review', 'elsewhere')).code, 'bad_request')
  assert.equal(catchCode(() => store.get(project, 'review', 'Global')).code, 'bad_request')
  assert.equal(catchCode(() => store.get(project, 'review', 5)).code, 'bad_request')
  assert.deepEqual(store.delete(project, 'review', 'global'), { path: globalFile, scope: 'global' })
  assert.equal(fs.existsSync(globalFile), false)
  assert.equal(fs.existsSync(projectFile), true)
  assert.equal(store.delete(project, 'review', 'project').scope, 'project')
  assert.equal(fs.existsSync(projectFile), false)
  assert.equal(catchCode(() => store.delete(project, 'deploy', 'project')).code, 'not_found')
  assert.equal(catchCode(() => store.delete(project, 'deploy', 'nope')).code, 'bad_request')
  assert.equal(fs.existsSync(path.join(home, 'workflows', 'deploy.dwf.js')), true)
  store.save(project, 'audit', FILE('p'))
  store.save(project, 'audit', FILE('g'), 'global')
  assert.equal(store.delete(project, 'audit').scope, 'project')
  assert.equal(store.delete(project, 'audit').scope, 'global')
  assert.equal(catchCode(() => store.delete(project, 'audit')).code, 'not_found')
})

test('store: promote copies a project workflow to the global directory', (t) => {
  const { store, project, home } = fixture(t)
  assert.equal(catchCode(() => store.promote(project, 'review')).code, 'not_found')
  const saved = store.save(project, 'review', FILE('mine'))
  const promoted = store.promote(project, 'review')
  assert.equal(promoted.path, path.join(home, 'workflows', 'review.dwf.js'))
  assert.equal(fs.readFileSync(promoted.path, 'utf8'), fs.readFileSync(saved.path, 'utf8'))
  assert.equal(store.get(project, 'review', 'global').description, 'mine')
  assert.equal(store.get(project, 'review').scope, 'project')
  assert.equal(catchCode(() => store.promote(project, 'review')).code, 'exists')
  assert.equal(catchCode(() => store.promote(project, 'review')).message, en('err.exists', { name: 'review' }))
  store.save(project, 'broken', 'nope')
  store.promote(project, 'broken')
  assert.equal(store.get(project, 'broken', 'global').valid, false)
})

test('store: an explicit home overrides $DSH_HOME and errors are rendered per language', (t) => {
  const { tmp, env } = fixture(t)
  const explicit = createStore({ env, home: path.join(tmp, 'explicit'), t: bindT('zh') })
  assert.equal(explicit.globalDir, path.join(tmp, 'explicit', 'workflows'))
  assert.equal(explicit.dataDir, path.join(tmp, 'explicit', 'dsh-workflows'))
  const error = catchCode(() => explicit.get(tmp, 'bad.'))
  assert.equal(error.message, bindT('zh')('err.nameInvalid', { name: 'bad.' }))
  const reserved = catchCode(() => explicit.get(tmp, 'con'))
  assert.equal(reserved.message, bindT('zh')('err.nameInvalid', { name: 'con' }))
})

test('store: moveToProject rolls back newly created target when removing the global source fails', (t) => {
  const { store, project, home } = fixture(t)
  store.save(project, 'mover', FILE('global flow'), 'global')
  const source = path.join(home, 'workflows', 'mover.dwf.js')
  const target = path.join(project, '.dsh', 'workflows', 'mover.dwf.js')
  const realUnlink = fs.unlinkSync
  fs.unlinkSync = (p) => {
    if (path.resolve(p) === path.resolve(source)) {
      const err = new Error('EACCES simulated')
      err.code = 'EACCES'
      throw err
    }
    return realUnlink(p)
  }
  try {
    const error = catchCode(() => store.moveToProject(project, 'mover'))
    assert.equal(code(error), 'internal')
    assert.equal(fs.existsSync(source), true)
    assert.equal(fs.existsSync(target), false)
  } finally {
    fs.unlinkSync = realUnlink
  }
})
