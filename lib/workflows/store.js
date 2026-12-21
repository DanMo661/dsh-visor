/**
 * Workflow storage: two directories, project first (CONTRACT.md section 2 and section 4).
 *
 *   project: <project root>/.dsh/workflows/<name>.dwf.js   (nearest ancestor holding `.git`, else the cwd)
 *   global:  <DSH_HOME>/workflows/<name>.dwf.js            ($DSH_HOME, else ~/.dsh)
 *
 * Every file path is built from a validated name, resolved, and checked to stay inside its
 * directory; a file whose real path leaves that directory (a symlink) is refused, and a name
 * whose on-disk spelling differs in case does not count as the same file. Deletion only ever
 * unlinks `<name>.dwf.js` directly inside one of the two directories.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { bindT } from './i18n.js'
import { DwfError, ERROR_STATUS } from './errors.js'
import { parseHeader } from './header.js'
import { FILE_SUFFIX, isValidName } from './names.js'

export { ERROR_STATUS }

/** Directory under DSH_HOME holding the plugin's own data (run records). */
export const DATA_DIR_NAME = 'dsh-workflows'
export const GLOBAL_DIR_NAME = 'workflows'
export const PROJECT_DIR_SEGMENTS = ['.dsh', 'workflows']
/** Drafts of workflows the Agent is still writing (CONTRACT.md section 9.3); never deleted by the plugin. */
export const DRAFTS_DIR_SEGMENTS = ['.dsh', 'workflow-drafts']
/** Drafts of a cwd outside every git project, under DSH_HOME. */
export const GLOBAL_DRAFTS_DIR_NAME = 'workflow-drafts'
export const DRAFTS_GITIGNORE = '*'

const messageOf = (error) => String(error?.message ?? error)
const ioError = (t, key, error) => new DwfError('internal', t(key, { message: messageOf(error) }))

function expandTilde(value) {
  if (value === '~') return os.homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(os.homedir(), value.slice(2))
  return value
}

/** Same precedence as `@deepseek-ai/dsh-home-paths`: explicit home, then `$DSH_HOME` (outer blanks ignored), then `~/.dsh`. */
export function resolveDshHome(env = process.env, configured = undefined) {
  const raw = env?.DSH_HOME
  const fromEnv = typeof raw === 'string' ? raw.trim() : ''
  const selected = configured ?? (typeof fromEnv === 'string' && fromEnv.trim().length > 0 ? fromEnv : path.join(os.homedir(), '.dsh'))
  return path.resolve(expandTilde(selected))
}

/**
 * Nearest ancestor (starting at `cwd`) that holds `.git`, or `undefined` when none does.
 * Callers that must not write into an arbitrary directory (the drafts) check the result;
 * the workflow directories fall back to the cwd itself.
 */
export function findGitRoot(cwd, { existsSync = fs.existsSync } = {}) {
  let dir = path.resolve(cwd)
  for (;;) {
    if (existsSync(path.join(dir, '.git'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/** Nearest ancestor (starting at `cwd`) that holds `.git`; the cwd itself when none does. */
export function findProjectRoot(cwd, { existsSync = fs.existsSync } = {}) {
  if (typeof cwd !== 'string' || cwd.trim() === '' || !path.isAbsolute(cwd)) {
    throw new DwfError('forbidden_path', bindT('en')('err.cwdAbsolute'))
  }
  return findGitRoot(cwd, { existsSync }) ?? path.resolve(cwd)
}

export function assertValidName(name, t) {
  if (!isValidName(name)) throw new DwfError('invalid_name', t('err.nameInvalid', { name: String(name) }))
}

/** `<dir>/<name>.dwf.js`, after the name rule and a resolution check that the path stays in `dir`. */
export function resolveInside(dir, name, t) {
  assertValidName(name, t)
  const file = path.resolve(dir, name + FILE_SUFFIX)
  const relative = path.relative(path.resolve(dir), file)
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new DwfError('forbidden_path', t('err.forbiddenPath'))
  }
  return file
}

/** Whether `child` lies inside `parent` once both are canonicalised (blocks symlink escape). */
export function isRealInside(parent, child, { realpath = realpathOrSelf } = {}) {
  const base = realpath(parent)
  const target = realpath(child)
  const relative = path.relative(base, target)
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}

function realpathOrSelf(target) {
  try { return fs.realpathSync.native(target) } catch { return path.resolve(target) }
}

/**
 * Write `data` to `file` through a temporary file in the same directory and a rename, so a
 * concurrent reader only ever sees the old or the new file. A failed write or rename removes the
 * temporary file before the error propagates.
 * @param {typeof fs} [io] - filesystem, replaceable in tests
 */
export function writeAtomic(file, data, io = fs) {
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  try {
    io.writeFileSync(tmp, data)
    io.renameSync(tmp, file)
  } catch (error) {
    try { io.unlinkSync(tmp) } catch { /* the temporary file may never have existed */ }
    throw error
  }
}

/** Every entry of the directory whose name ends like a workflow file, whatever its case. */
function listNamesLoose(dir) {
  try {
    return fs.readdirSync(dir).filter((entry) => entry.toLowerCase().endsWith(FILE_SUFFIX))
  } catch { return [] }
}

function listNames(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return [] }
  const names = []
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue
    if (!entry.name.endsWith(FILE_SUFFIX)) continue
    const stem = entry.name.slice(0, -FILE_SUFFIX.length)
    if (isValidName(stem)) names.push(stem)
  }
  return names.sort()
}

const iso = (stat) => (stat.mtime instanceof Date && !Number.isNaN(stat.mtime.getTime()) ? stat.mtime.toISOString() : new Date(0).toISOString())

/**
 * Build the store.
 * @param {object} [options]
 * @param {Record<string, string>} [options.env] - environment for `$DSH_HOME` (defaults to `process.env`)
 * @param {string} [options.home] - explicit DSH home (highest precedence)
 * @param {(key: string, params?: object) => string} [options.t] - translator for error text
 */
export function createStore({ env = process.env, home, t = bindT('en') } = {}) {
  const dshHome = resolveDshHome(env, home)
  const globalDir = path.join(dshHome, GLOBAL_DIR_NAME)

  const projectDirFor = (cwd) => path.join(findProjectRoot(cwd), ...PROJECT_DIR_SEGMENTS)

  /** Whether a path names an existing regular file (a symlink counts; its target is checked on read). */
  const fileExists = (file) => {
    try {
      const stat = fs.lstatSync(file)
      return stat.isFile() || stat.isSymbolicLink()
    } catch { return false }
  }

  /**
   * Whether the directory really holds an entry with exactly this name. On a case-insensitive
   * disk `Review.dwf.js` also answers to `review.dwf.js`; that must not count as the same file.
   * The listing is used rather than the real path, since a symlink's real path carries its target's name.
   */
  const hasExactName = (dir, file) => {
    try { return fs.readdirSync(dir).includes(path.basename(file)) } catch { return false }
  }

  /** Find an entry in `dir` whose filename differs only in letter case. */
  const findCaseClash = (dir, file) => {
    const base = path.basename(file)
    return listNamesLoose(dir).find((entry) => entry.toLowerCase() === base.toLowerCase() && entry !== base)
  }

  /** Refuse a file whose real path leaves the directory it is listed in. */
  const assertInside = (dir, file) => {
    if (!isRealInside(dir, file)) throw new DwfError('forbidden_path', t('err.forbiddenPath'))
  }

  const ensureDir = (dir) => {
    try {
      fs.mkdirSync(dir, { recursive: true })
      if (!fs.statSync(dir).isDirectory()) throw new Error('not a directory')
    } catch (error) {
      throw ioError(t, 'err.writeFailed', error)
    }
  }

  /** Read one file into a `WorkflowInfo` (plus `script` and `warnings`); read failures become `valid: false`. */
  const readInfo = (dir, name, scope) => {
    const file = path.join(dir, name + FILE_SUFFIX)
    const broken = (error) => ({
      info: { name, scope, path: file, description: '', args: {}, updatedAt: new Date(0).toISOString(), valid: false, error },
      script: '',
    })
    let source
    let stat
    try {
      // A symlinked file must still point inside the directory it is listed in.
      if (fs.existsSync(file) && !isRealInside(dir, file)) return broken(t('err.escapesDir'))
      source = fs.readFileSync(file, 'utf8')
      stat = fs.statSync(file)
    } catch (error) {
      return broken(messageOf(error))
    }
    const header = parseHeader(source, t)
    const info = {
      name,
      scope,
      path: file,
      description: header.ok ? header.description : '',
      ...(header.ok && header.whenToUse !== undefined ? { whenToUse: header.whenToUse } : {}),
      args: header.ok ? header.args : {},
      updatedAt: iso(stat),
      valid: header.ok,
      ...header.ok ? {} : { error: header.error },
      warnings: header.warnings,
    }
    return { info, script: source }
  }

  /** List workflows of both scopes, sorted by name, project before global; marks shadowed global ones. */
  const list = (cwd) => {
    const projectDir = projectDirFor(cwd)
    const items = []
    for (const [scope, dir] of [['project', projectDir], ['global', globalDir]]) {
      for (const name of listNames(dir)) items.push(readInfo(dir, name, scope).info)
    }
    const projectNames = new Set(items.filter((item) => item.scope === 'project').map((item) => item.name))
    for (const item of items) if (item.scope === 'global' && projectNames.has(item.name)) item.shadowed = true
    return {
      projectRoot: path.dirname(path.dirname(projectDir)),
      globalDir,
      items: items.sort((a, b) => (a.scope === b.scope ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : a.scope === 'project' ? -1 : 1)),
    }
  }

  /**
   * Which directories to look into, in order. No scope (or an empty one) means project first, then
   * global; a named scope means that directory only; anything else is a `bad_request`.
   */
  const scopeOrder = (scope) => {
    if (scope === undefined || scope === null || scope === '') return ['project', 'global']
    if (scope === 'project' || scope === 'global') return [scope]
    throw new DwfError('bad_request', t('err.badRequest', { message: t('err.scopeValue') }))
  }

  /** Normalise an optional scope for write/check operations (`'project'` by default). */
  const requireTargetScope = (scope) => {
    if (scope === undefined || scope === null || scope === '') return 'project'
    if (scope === 'project' || scope === 'global') return scope
    throw new DwfError('bad_request', t('err.badRequest', { message: t('err.scopeValue') }))
  }

  /** Compute ZCode-style shadowing indicator when saving/checking `name` in `scope`. */
  const findShadowing = (cwd, name, scope) => {
    if (!isValidName(name)) return null
    if (scope === 'project') {
      const globalFile = path.join(globalDir, name + FILE_SUFFIX)
      return hasExactName(globalDir, globalFile) ? 'hides_global' : null
    }
    if (scope === 'global' && typeof cwd === 'string' && cwd.trim() !== '' && path.isAbsolute(cwd)) {
      const projectDir = projectDirFor(cwd)
      const projectFile = path.join(projectDir, name + FILE_SUFFIX)
      return hasExactName(projectDir, projectFile) ? 'hidden_by_project' : null
    }
    return null
  }

  /**
   * Check name validity, target existence (including case-clash on disk), and cross-scope shadowing.
   * Mirrors ZCode's `WorkflowSavePopover` debounced name probe.
   */
  const checkName = (cwd, name, scope = 'project', tr = t) => {
    const targetScope = requireTargetScope(scope)
    if (targetScope === 'project') projectDirFor(cwd)
    else if (cwd !== undefined && cwd !== null && cwd !== '') projectDirFor(cwd)

    if (typeof name !== 'string' || name === '') {
      return { valid: false, exists: false, shadowing: null, scope: targetScope, reason: tr('err.nameRequired') }
    }
    if (!isValidName(name)) {
      return { valid: false, exists: false, shadowing: null, scope: targetScope, reason: tr('err.nameInvalid', { name }) }
    }

    const dir = targetScope === 'global' ? globalDir : projectDirFor(cwd)
    const file = resolveInside(dir, name, tr)
    const clash = findCaseClash(dir, file)
    const shadowing = findShadowing(cwd, name, targetScope)
    if (clash !== undefined) {
      return {
        valid: false,
        exists: true,
        shadowing,
        scope: targetScope,
        reason: tr('err.saveExistsCase', { name, path: path.join(dir, clash) }),
      }
    }
    const exists = hasExactName(dir, file)
    return { valid: true, exists, shadowing, scope: targetScope }
  }

  /** One workflow with its script; `scope` omitted resolves project first. */
  const get = (cwd, name, scope) => {
    assertValidName(name, t)
    for (const candidate of scopeOrder(scope)) {
      const dir = candidate === 'global' ? globalDir : projectDirFor(cwd)
      const file = resolveInside(dir, name, t)
      if (!hasExactName(dir, file)) continue
      assertInside(dir, file)
      const { info, script } = readInfo(dir, name, candidate)
      return { ...info, script }
    }
    throw new DwfError('not_found', t('err.notFound', { name }))
  }

  /** Write a workflow file atomically; `scope` defaults to the project directory. Returns the info. */
  const save = (cwd, name, source, scope = 'project') => {
    const targetScope = requireTargetScope(scope)
    const dir = targetScope === 'global' ? globalDir : projectDirFor(cwd)
    const file = resolveInside(dir, name, t)
    ensureDir(dir)
    const clash = findCaseClash(dir, file)
    if (clash !== undefined) throw new DwfError('exists', t('err.saveExistsCase', { name, path: path.join(dir, clash) }))
    try { writeAtomic(file, String(source)) } catch (error) {
      throw ioError(t, 'err.writeFailed', error)
    }
    return readInfo(dir, name, targetScope).info
  }

  /**
   * Delete `<name>.dwf.js`: project first, else global, or only the named `scope`.
   * Only a file directly inside one of the two directories is ever unlinked. Returns the path and the scope deleted.
   */
  const remove = (cwd, name, scope) => {
    assertValidName(name, t)
    for (const candidate of scopeOrder(scope)) {
      const dir = candidate === 'global' ? globalDir : projectDirFor(cwd)
      const file = resolveInside(dir, name, t)
      let stat
      try { stat = fs.lstatSync(file) } catch { continue }
      if (stat.isDirectory()) continue
      // Only an entry spelled exactly this way is removed (a symlink counts: unlinking removes the link).
      if (!hasExactName(dir, file)) continue
      try { fs.unlinkSync(file) } catch (error) {
        throw ioError(t, 'err.deleteFailed', error)
      }
      return { path: file, scope: candidate }
    }
    throw new DwfError('not_found', t('err.notFound', { name }))
  }

  /** Copy a project workflow into the global directory; an existing global one is refused. */
  const promote = (cwd, name) => {
    assertValidName(name, t)
    const projectDir = projectDirFor(cwd)
    const source = resolveInside(projectDir, name, t)
    if (!hasExactName(projectDir, source)) throw new DwfError('not_found', t('err.notFound', { name }))
    // Never copy what the listing refuses to read: a symlink out of the directory would leak its target.
    assertInside(projectDir, source)
    const target = resolveInside(globalDir, name, t)
    const clash = findCaseClash(globalDir, target)
    if (clash !== undefined) throw new DwfError('exists', t('err.saveExistsCase', { name, path: path.join(globalDir, clash) }))
    if (hasExactName(globalDir, target) || fileExists(target)) throw new DwfError('exists', t('err.exists', { name }))
    let data
    try { data = fs.readFileSync(source) } catch (error) {
      throw ioError(t, 'err.readFailed', error)
    }
    ensureDir(globalDir)
    try { writeAtomic(target, data) } catch (error) {
      throw ioError(t, 'err.writeFailed', error)
    }
    return { path: target }
  }

  /**
   * Move a global workflow `<DSH_HOME>/workflows/<name>.dwf.js` into `<project>/.dsh/workflows/<name>.dwf.js`.
   * Writes atomically to the project file first, then removes the global file.
   */
  const moveToProject = (cwd, name, { force = false } = {}) => {
    assertValidName(name, t)
    const source = resolveInside(globalDir, name, t)
    if (!hasExactName(globalDir, source)) throw new DwfError('not_found', t('err.notFound', { name }))
    assertInside(globalDir, source)
    const projectDir = projectDirFor(cwd)
    const target = resolveInside(projectDir, name, t)
    const clash = findCaseClash(projectDir, target)
    if (clash !== undefined) throw new DwfError('exists', t('err.saveExistsCase', { name, path: path.join(projectDir, clash) }))
    const targetExisted = hasExactName(projectDir, target) || fileExists(target)
    if (!force && targetExisted) {
      throw new DwfError('exists', t('err.existsProject', { name }))
    }
    let data
    try { data = fs.readFileSync(source) } catch (error) {
      throw ioError(t, 'err.readFailed', error)
    }
    let prevTargetData
    if (targetExisted) {
      try { prevTargetData = fs.readFileSync(target) } catch { prevTargetData = undefined }
    }
    ensureDir(projectDir)
    try { writeAtomic(target, data) } catch (error) {
      throw ioError(t, 'err.writeFailed', error)
    }
    try { fs.unlinkSync(source) } catch (error) {
      if (targetExisted && prevTargetData !== undefined) {
        try { writeAtomic(target, prevTargetData) } catch { /* best-effort restore */ }
      } else if (!targetExisted) {
        try { fs.unlinkSync(target) } catch { /* best-effort rollback */ }
      }
      throw ioError(t, 'err.deleteFailed', error)
    }
    return { workflow: readInfo(projectDir, name, 'project').info, from: source, path: target }
  }

  /**
   * Where a new workflow is drafted before the user confirms it (9.3): `<project root>/.dsh/workflow-drafts`
   * inside a git project. A cwd outside every git project would otherwise make the plugin write `.dsh`
   * into whatever directory DSH happens to run in, so those drafts go to `<DSH_HOME>/workflow-drafts`.
   */
  const draftsDirFor = (cwd) => {
    const root = findGitRoot(cwd)
    return root === undefined ? path.join(dshHome, GLOBAL_DRAFTS_DIR_NAME) : path.join(root, ...DRAFTS_DIR_SEGMENTS)
  }

  /**
   * Create the drafts directory on first use and give it a `.gitignore` of `*`, so drafts never
   * reach a commit. Returns the directory.
   */
  const ensureDraftsDir = (cwd) => {
    const dir = draftsDirFor(cwd)
    ensureDir(dir)
    const gitignore = path.join(dir, '.gitignore')
    let exists = false
    try { exists = fs.existsSync(gitignore) } catch { exists = false }
    if (!exists) {
      try { fs.writeFileSync(gitignore, DRAFTS_GITIGNORE + '\n') } catch (error) {
        throw ioError(t, 'err.writeFailed', error)
      }
    }
    return dir
  }

  return {
    dshHome,
    globalDir,
    dataDir: path.join(dshHome, DATA_DIR_NAME),
    projectRootFor: (cwd) => findProjectRoot(cwd),
    projectDirFor,
    draftsDirFor,
    ensureDraftsDir,
    findShadowing,
    checkName,
    list,
    get,
    save,
    delete: remove,
    promote,
    moveToProject,
  }
}
