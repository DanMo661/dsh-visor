/**
 * `POST /update-meta` (CONTRACT.md section 9.1): rewrite only the header block of a saved
 * workflow. The new header is rendered from the request's `meta` with the rules of `save`; the
 * text after the closing star-slash is the script and is copied byte for byte.
 *
 * Fidelity to what the request did not mention:
 * - a top-level key the parser does not know (`version: 3`) is written back as it was;
 * - an omitted `args` keeps the file's own `args` block, unknown fields included;
 * - the marker the file carries (`zcode-workflow`) is kept;
 * - a file with CRLF line breaks gets a CRLF header.
 *
 * Validation happens before anything is written, so a bad request never touches the file; the
 * rendered file is parsed once before the write and once after it, and a file that does not read
 * back is restored to its previous content.
 */
import { ARG_FIELDS, ARG_TYPES, HEADER_MARKERS, MAX_HEADER_CHARS, MAX_LINE_CHARS, TOP_KEYS, HeaderError, fitDefault, isValidArgName, locateHeader, parseHeader, renderHeader, yamlString } from './header.js'
import { DwfError } from './errors.js'

const TOP_LINE = /^([A-Za-z_][\w-]*)\s*:/

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Whether a string or JSON-serialized value contains the closing star-slash, which no block comment can escape. */
const hasBlockEnd = (value) => {
  if (typeof value === 'string') return value.includes('*/')
  if (value === undefined || value === null || typeof value === 'number' || typeof value === 'boolean') return false
  try {
    const serialized = JSON.stringify(value)
    return typeof serialized === 'string' && serialized.includes('*/')
  } catch {
    return false
  }
}

/** The characters a `description: ` line leaves for the value under the parser's line limit. */
export const DESCRIPTION_ROOM = MAX_LINE_CHARS - 'description: '.length

/**
 * A value is stored on one `prefix + value` line and the parser refuses lines over MAX_LINE_CHARS,
 * so the rendered line is what is measured (quoting included). Nothing to check for a non-string.
 */
export function requireLineFits(prefix, value, field, t) {
  if (typeof value !== 'string') return
  const max = MAX_LINE_CHARS - prefix.length
  if (yamlString(value.trim()).length > max) {
    throw new DwfError('bad_request', field === 'description' ? t('err.metaTooLong', { max }) : t('err.metaLineTooLong', { field, max }))
  }
}

/**
 * Check the `args` table of the request and bring it to the shape `renderHeader` takes.
 * A default that does not fit its type is dropped with a warning, exactly as the parser does;
 * unknown fields of an argument are dropped with one warning each.
 */
export function normalizeArgs(args, t) {
  if (!isObject(args)) throw new DwfError('bad_request', t('err.metaArgsObject'))
  const warnings = []
  const result = {}
  for (const [name, spec] of Object.entries(args)) {
    if (!isValidArgName(name)) throw new DwfError('bad_request', t('header.argName', { name }))
    if (!isObject(spec)) throw new DwfError('bad_request', t('err.metaArgObject', { name }))
    const type = spec.type === undefined ? 'string' : spec.type
    if (!ARG_TYPES.includes(type)) throw new DwfError('bad_request', t('header.badType', { name, value: String(spec.type) }))
    if (spec.required !== undefined && typeof spec.required !== 'boolean') {
      throw new DwfError('bad_request', t('header.badRequired', { name, value: String(spec.required) }))
    }
    if (spec.description !== undefined && typeof spec.description !== 'string') {
      throw new DwfError('bad_request', t('err.metaArgDescription', { name }))
    }
    if (hasBlockEnd(spec.description) || hasBlockEnd(spec.default)) {
      throw new DwfError('bad_request', t('err.metaBlockEnd', { field: `args.${name}.${hasBlockEnd(spec.default) ? 'default' : 'description'}` }))
    }
    requireLineFits('    description: ', spec.description, `args.${name}.description`, t)
    const next = { type, required: spec.required === true }
    if (spec.default !== undefined) {
      // Only plain JSON data can be written: a function or a cyclic object has no header representation.
      let plain
      try { plain = JSON.parse(JSON.stringify(spec.default)) } catch { plain = undefined }
      const fitted = plain === undefined ? undefined : fitDefault(type, plain)
      if (fitted === undefined) warnings.push(t('args.badDefault', { type, name }))
      else next.default = fitted
    }
    if (typeof spec.description === 'string' && spec.description !== '') next.description = spec.description
    for (const field of Object.keys(spec)) {
      if (!ARG_FIELDS.includes(field)) warnings.push(t('header.unknownField', { name, field }))
    }
    result[name] = next
  }
  return { args: result, warnings }
}

/**
 * The lines of the original header after the marker line, grouped by top-level key:
 * `[{ key, lines }]`. A group runs from its top-level key line to the line before the next one,
 * so nested lines and comments that follow a key stay with it.
 */
function headerGroups(script, location) {
  const groups = []
  const lines = script.slice(location.openLineRemainder, location.close).split(/\r?\n/).slice(1)
  // The block ends with the line break before the closing star-slash: that empty last line is not content.
  while (lines.length > 0 && lines.at(-1).trim() === '') lines.pop()
  for (const line of lines) {
    const match = TOP_LINE.exec(line)
    if (match !== null) groups.push({ key: match[1], lines: [line] })
    else if (groups.length > 0) groups.at(-1).lines.push(line)
  }
  return groups
}

/** Render the new header: the request's values, then the keys it did not mention, then a kept `args` block. */
export function renderUpdatedHeader(script, location, { header, keepArgs }) {
  const groups = headerGroups(script, location)
  const marker = HEADER_MARKERS.find((candidate) => script.startsWith(candidate, location.markerAt))
  // The line breaks of the file's own header decide the ones of the new header.
  const eol = script.slice(0, location.close).includes('\r\n') ? '\r\n' : '\n'
  const rendered = renderHeader({ ...header, args: keepArgs ? {} : header.args, ...(marker === undefined ? {} : { marker }) }).split('\n')
  const kept = groups.filter((group) => !TOP_KEYS.includes(group.key) || (keepArgs && group.key === 'args'))
  const lines = [...rendered.slice(0, -1), ...kept.flatMap((group) => group.lines.map((line) => line.replace(/\r$/, '')))]
  // Comments that trailed the original header after the last key stay at the end, where they were.
  return `${lines.join(eol)}${eol}*/`
}

/**
 * Rewrite the header of one saved workflow.
 * @param {object} deps - `{ store, cwd, name, scope?, meta, t }`
 * @returns {{ ok: true, path: string, scope: string, warnings: string[] }}
 * @throws {DwfError} `bad_request`, `not_found`, `invalid_workflow`, `internal`
 */
export function updateMeta({ store, cwd, name, scope, meta, t }) {
  if (!isObject(meta)) throw new DwfError('bad_request', t('err.metaRequired'))
  if (typeof meta.description !== 'string' || meta.description.trim() === '') throw new DwfError('bad_request', t('err.metaDescription'))
  // The parser refuses a line over MAX_LINE_CHARS, so the `description: ` line is what is measured.
  requireLineFits('description: ', meta.description, 'description', t)
  for (const key of Object.keys(meta)) {
    if (!TOP_KEYS.includes(key)) throw new DwfError('bad_request', t('err.metaUnknownKey', { key }))
  }
  // `whenToUse: null` clears the value, like "".
  if (meta.whenToUse !== undefined && meta.whenToUse !== null && typeof meta.whenToUse !== 'string') {
    throw new DwfError('bad_request', t('err.metaWhenToUseString'))
  }
  requireLineFits('whenToUse: ', meta.whenToUse, 'whenToUse', t)
  for (const [field, value] of [['description', meta.description], ['whenToUse', meta.whenToUse]]) {
    if (hasBlockEnd(value)) throw new DwfError('bad_request', t('err.metaBlockEnd', { field }))
  }
  // An omitted `args` keeps the arguments the file declares; `{}` removes them all.
  const workflow = store.get(cwd, name, scope)
  if (!workflow.valid) throw new DwfError('invalid_workflow', t('err.invalidHeader', { name, error: workflow.error ?? '' }))
  const keepArgs = meta.args === undefined
  const { args, warnings: argWarnings } = keepArgs ? { args: workflow.args, warnings: [] } : normalizeArgs(meta.args, t)
  const header = {
    description: meta.description.trim(),
    ...(typeof meta.whenToUse === 'string' && meta.whenToUse.trim() !== '' ? { whenToUse: meta.whenToUse.trim() } : {}),
    args,
  }

  // Only the block comment is replaced: whatever precedes it and whatever follows the closing
  // star-slash is kept as it is, down to the last byte (no trailing-newline normalising here).
  const location = locateHeader(workflow.script)
  if (location === undefined || location.close < 0) throw new DwfError('invalid_workflow', t('err.invalidHeader', { name, error: t('header.notWorkflow') }))
  // What the request did not mention and that is written back as it was: unknown top-level keys
  // (always), and with an omitted `args` the whole block, unknown fields included.
  const groups = headerGroups(workflow.script, location)
  const keptWarnings = [
    ...groups.filter((group) => !TOP_KEYS.includes(group.key)).map((group) => t('header.unknownKey', { key: group.key })),
    ...(keepArgs ? workflow.warnings : []),
  ]
  let block
  try {
    block = renderUpdatedHeader(workflow.script, location, { header, keepArgs })
  } catch (error) {
    if (error instanceof HeaderError) throw new DwfError('bad_request', t(error.code, error.params))
    throw error
  }
  // The parser caps the block comment; a header past the cap could never be read back.
  if (block.length > MAX_HEADER_CHARS) throw new DwfError('bad_request', t('err.metaTooLarge'))
  const source = `${workflow.script.slice(0, location.start)}${block}${workflow.script.slice(location.close + 2)}`
  const check = parseHeader(source, t)
  // A limit the checks above missed still is the request's fault, never a 500.
  if (!check.ok && /too long|too large|太长/i.test(check.error)) throw new DwfError('bad_request', check.error)
  if (!check.ok) throw new DwfError('internal', t('err.metaBroken', { error: check.error }))

  const info = store.save(cwd, name, source, workflow.scope)
  if (info.valid) {
    // Warnings of the request (a dropped default, a dropped unknown field) are not in the file any
    // more, so they are merged in. The warnings the file already had are left out: they concern
    // what was kept on purpose and say nothing new.
    const isNoise = (message) => keepArgs ? workflow.warnings.includes(message) : keptWarnings.includes(message)
    return { ok: true, path: info.path, scope: workflow.scope, warnings: [...new Set([...argWarnings, ...info.warnings.filter((message) => !isNoise(message))])] }
  }
  // The file on disk does not read back: put the previous content back before saying so.
  const restored = store.save(cwd, name, workflow.script, workflow.scope)
  throw new DwfError('internal', t('err.metaBroken', { error: `${info.error ?? ''}${restored.valid ? '' : ` (${t('err.metaRestoreFailed', { path: restored.path })})`}` }))
}
