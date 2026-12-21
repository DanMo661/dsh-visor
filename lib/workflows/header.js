/**
 * Parser for the `.dwf.js` file header (CONTRACT.md section 2).
 *
 * The file starts with a block comment whose first line is `/* dsh-workflow` (or `/* zcode-workflow`).
 * Inside is a small YAML subset: up to three nesting levels (key, argument name, field), consistent
 * indentation per level, scalars unquoted / single-quoted / double-quoted, `#` comments.
 * Everything after the comment is the script body; the whole file is the script.
 */
import fs from 'node:fs'
import path from 'node:path'
import { bindT } from './i18n.js'
import { isValidName } from './names.js'

export const HEADER_MARKER = 'dsh-workflow'
/** Markers a file may start with. `zcode-workflow` is the ZCode-native spelling (CONTRACT 9.6); parsed identically. */
export const HEADER_MARKERS = ['dsh-workflow', 'zcode-workflow']
export const ARG_TYPES = ['string', 'number', 'boolean', 'json']
export const TOP_KEYS = ['description', 'whenToUse', 'args']
export const ARG_FIELDS = ['type', 'required', 'default', 'description']

const ARG_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/
const RESERVED_NAMES = new Set(['__proto__', 'prototype', 'constructor'])
/** Whether a name may be used for an argument (the rule of `parseArg`, without throwing). */
export const isValidArgName = (name) => typeof name === 'string' && ARG_NAME_RE.test(name) && !RESERVED_NAMES.has(name)
const KEY_RE = /^[A-Za-z_][\w-]*$/
// Unambiguous on purpose: `\d+\.?\d*` backtracks quadratically on a long digit run that fails.
const NUMBER_RE = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/
/** The block comment may not exceed this many characters; a larger one is refused before parsing. */
export const MAX_HEADER_CHARS = 64 * 1024
/** One header line may not exceed this many characters. */
export const MAX_LINE_CHARS = 4096

export class HeaderError extends Error {
  /**
   * @param {string} code - dictionary key (`header.*`)
   * @param {Record<string, unknown>} [params]
   */
  constructor(code, params = {}) {
    super(code)
    this.name = 'HeaderError'
    this.code = code
    this.params = params
  }
}

/** Position of the header block comment: offsets of the marker line and of the closing star-slash. */
export function locateHeader(source) {
  const text = String(source)
  const start = text.search(/\S/)
  if (start < 0 || !text.startsWith('/*', start)) return undefined
  const afterOpen = start + 2
  const whitespace = /^[ \t]*/.exec(text.slice(afterOpen))[0].length
  const markerAt = afterOpen + whitespace
  const marker = HEADER_MARKERS.find((candidate) => text.startsWith(candidate, markerAt))
  // The character after the marker decides: `dsh-workflowx` is not a marker.
  if (marker === undefined || !/[\s*]|^$/.test(text.slice(markerAt + marker.length, markerAt + marker.length + 1))) return undefined
  const afterMarker = markerAt + marker.length
  const rest = text[afterMarker]
  if (rest !== undefined && !/[\s*]/.test(rest)) return undefined
  const close = text.indexOf('*/', afterMarker)
  if (close < 0) return { start, markerAt, openLineRemainder: afterMarker, close: -1 }
  return { start, markerAt, openLineRemainder: afterMarker, close }
}

/**
 * Parse one scalar (a `key: value` right-hand side).
 * @returns {{ raw: string, text: string, value: unknown, quoted: boolean } | undefined} - undefined for no value.
 * @throws {HeaderError} when quoting is broken or a quoted value has trailing text.
 */
export function parseScalar(raw, line, t) {
  if (raw === undefined || raw === '') return undefined
  const fail = () => { throw new HeaderError('header.badLine', { line, text: raw }) }
  const first = raw[0]
  if (first === "'" || first === '"') {
    const inner = unquote(raw, first)
    if (inner === undefined) fail()
    const value = first === "'" ? inner.replaceAll("''", "'") : unescapeDouble(inner)
    return { raw, text: value, value, quoted: true }
  }
  let value
  if (raw === 'true' || raw === 'True' || raw === 'TRUE') value = true
  else if (raw === 'false' || raw === 'False' || raw === 'FALSE') value = false
  else if (raw === 'null' || raw === 'Null' || raw === 'NULL' || raw === '~') value = null
  else if (NUMBER_RE.test(raw)) {
    value = Number(raw)
    if (!Number.isFinite(value)) return { raw, text: raw, value: raw, quoted: false }
  } else if (raw === '{}') value = {}
  else if (raw === '[]') value = []
  else if ((raw[0] === '{' || raw[0] === '[') && raw.endsWith(raw[0] === '{' ? '}' : ']')) {
    try { value = JSON.parse(raw) } catch { value = raw }
  } else value = raw
  return { raw, text: raw, value, quoted: false }
}

/** Remove the closing quote of a fully quoted scalar; undefined when the text does not end in the same quote. */
function unquote(raw, quote) {
  const last = raw.length - 1
  if (last === 0 || raw[last] !== quote) return undefined
  if (quote === "'") return raw.slice(1, last)
  // A closing quote that is itself escaped (\" at the end) does not close the scalar.
  let backslashes = 0
  for (let i = last - 1; i >= 0 && raw[i] === '\\'; i -= 1) backslashes += 1
  return backslashes % 2 === 1 ? undefined : raw.slice(1, last)
}

function unescapeDouble(text) {
  return text.replace(/\\(u[0-9a-fA-F]{4}|[\s\S])/g, (match, escape) => {
    switch (escape[0]) {
      case 'n': return '\n'
      case 'r': return '\r'
      case 't': return '\t'
      case 'b': return '\b'
      case 'f': return '\f'
      case 'v': return '\v'
      case '0': return '\0'
      case 'u': return String.fromCharCode(Number.parseInt(escape.slice(1), 16))
      case '\n': return ''
      default: return escape
    }
  })
}

/** Drop a trailing `# comment` that is outside quotes; whitespace before `#` is required. */
export function stripComment(content) {
  let quote
  for (let i = 0; i < content.length; i += 1) {
    const char = content[i]
    if (quote === undefined) {
      if (char === "'" || char === '"') quote = char
      else if (char === '#' && (i === 0 || /\s/.test(content[i - 1]))) return content.slice(0, i).trimEnd()
    } else if (char === '\\') i += 1
    else if (char === quote) quote = undefined
  }
  return content
}

/** Parse the header block into flat entries `{ indent, key, raw, line, depth }` plus a tree. */
function readEntries(block, firstLine, t) {
  const lines = block.split(/\r?\n/)
  const entries = []
  const levels = []
  for (let index = 0; index < lines.length; index += 1) {
    const whole = lines[index]
    const line = firstLine + index
    if (whole.length > MAX_LINE_CHARS) throw new HeaderError('header.lineTooLong', { line })
    const indentMatch = /^[ \t]*/.exec(whole)
    if (indentMatch[0].includes('\t')) throw new HeaderError('header.tabIndent', { line })
    const indent = indentMatch[0].length
    const content = stripComment(whole.trim())
    if (content === '') continue
    if (content.startsWith('#')) continue
    const colon = content.indexOf(':')
    if (colon <= 0) throw new HeaderError('header.badLine', { line, text: content })
    const key = content.slice(0, colon).trim()
    if (!KEY_RE.test(key)) throw new HeaderError('header.badLine', { line, text: content })
    const raw = content.slice(colon + 1).trim()
    let depth
    const previous = entries.at(-1)
    if (previous === undefined) {
      if (indent !== 0) throw new HeaderError('header.badLine', { line, text: content })
      depth = 0
    } else if (indent > previous.indent) {
      depth = previous.depth + 1
      // Same level, same indent: a deeper level may not re-use a different indent than before.
      if (levels[depth] !== undefined && levels[depth] !== indent) throw new HeaderError('header.inconsistentIndent', { line })
    } else {
      depth = -1
      for (let d = previous.depth; d >= 0; d -= 1) {
        if (levels[d] === indent) { depth = d; break }
      }
      if (depth < 0) throw new HeaderError('header.inconsistentIndent', { line })
    }
    if (depth >= 3) throw new HeaderError('header.tooDeep', { line })
    levels[depth] = indent
    entries.push({ indent, key, raw, line, depth })
  }
  return entries
}

/** Nest the flat entries into a tree of `{ key, line, raw, scalar?, children: Map }`. */
function buildTree(entries, t) {
  const root = { key: '', line: 0, raw: undefined, children: new Map() }
  const stack = [root]
  for (const entry of entries) {
    while (stack.length - 1 > entry.depth) stack.pop()
    const parent = stack[stack.length - 1]
    if (parent.scalar !== undefined && !isEmptyMapping(parent.scalar.value)) {
      throw new HeaderError('header.notMapping', { line: entry.line, key: parent.key })
    }
    if (parent.children.has(entry.key)) throw new HeaderError('header.duplicate', { line: entry.line, key: entry.key })
    const node = { key: entry.key, line: entry.line, raw: entry.raw, children: new Map() }
    if (entry.raw !== undefined && entry.raw !== '') node.scalar = parseScalar(entry.raw, entry.line, t)
    parent.children.set(entry.key, node)
    stack.push(node)
  }
  return root
}

const isEmptyMapping = (value) => (Array.isArray(value) && value.length === 0)
  || (value !== null && typeof value === 'object' && Array.isArray(value) === false && Object.keys(value).length === 0)

/** A node that must hold a single text value. */
function textOf(node, key, t) {
  const scalar = scalarOf(node, key, t)
  return scalar.text.trim()
}

/** The parsed scalar of a node that must hold one value (never a nested mapping or a list). */
function scalarOf(node, key, t, { allowJson = false } = {}) {
  const value = node.scalar?.value
  const isJson = value !== null && typeof value === 'object'
  if (node.scalar === undefined || node.children.size > 0 || (!allowJson && (isEmptyMapping(value) || isJson))) {
    throw new HeaderError('header.notScalar', { key })
  }
  return node.scalar
}

/** A node that must be a mapping (`key:` with children, or an empty `{}`) rather than a value. */
function requireMapping(node, code, params) {
  if (node.scalar !== undefined && !isEmptyMapping(node.scalar.value)) throw new HeaderError(code, params)
}

function parseArg(name, node, warnings, t) {
  if (!isValidArgName(name)) throw new HeaderError('header.argName', { name })
  requireMapping(node, 'header.argNotMapping', { name })
  const spec = { type: 'string', required: false }
  for (const [field, child] of node.children) {
    switch (field) {
      case 'type': {
        const value = textOf(child, 'type', t)
        if (!ARG_TYPES.includes(value)) throw new HeaderError('header.badType', { name, value })
        spec.type = value
        break
      }
      case 'required': {
        // Booleans are read literally: only the bare words count, a quoted "true" does not.
        const raw = child.raw ?? ''
        if (child.children.size > 0 || (raw !== 'true' && raw !== 'false')) {
          throw new HeaderError('header.badRequired', { name, value: raw })
        }
        spec.required = raw === 'true'
        break
      }
      case 'description': {
        const scalar = scalarOf(child, 'description', t)
        const text = scalar.text.trim()
        if (text !== '' && !(scalar.value === null && !scalar.quoted)) spec.description = text
        break
      }
      case 'default': {
        // `required` and `default` are read literally (booleans, numbers, null, inline JSON).
        const value = child.scalar === undefined ? null : scalarOf(child, 'default', t, { allowJson: true }).value
        const fitted = fitDefault(spec.type, value)
        if (fitted === undefined) warnings.push(t('args.badDefault', { type: spec.type, name }))
        else spec.default = fitted
        break
      }
      default:
        warnings.push(t('header.unknownField', { name, field }))
    }
  }
  return spec
}

/** Coerce a default to the declared type; undefined when it cannot be trusted. */
export function fitDefault(type, value) {
  switch (type) {
    case 'string':
      if (typeof value === 'string') return value
      return typeof value === 'number' || typeof value === 'boolean' ? String(value) : undefined
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined
    case 'boolean':
      return typeof value === 'boolean' ? value : undefined
    default:
      return value === undefined ? null : value
  }
}

/**
 * Parse a workflow file.
 * @param {string} source - the whole file text.
 * @param {(key: string, params?: Record<string, unknown>) => string} [t] - translator for error and warning text.
 * @returns {{ ok: true, description: string, whenToUse?: string, args: Record<string, object>, warnings: string[] }
 *   | { ok: false, error: string, warnings: string[] }}
 */
export function parseHeader(source, t = bindT('en')) {
  const warnings = []
  try {
    const location = locateHeader(source)
    if (location === undefined) throw new HeaderError('header.notWorkflow')
    if (location.close < 0) throw new HeaderError('header.unterminated')
    const remainder = stripComment(source.slice(location.openLineRemainder, location.close).split(/\r?\n/)[0].replace(/\s+$/, '')).trim()
    if (remainder !== '' && !remainder.startsWith('#')) throw new HeaderError('header.badLine', { line: 1, text: remainder })
    // Bound the work before parsing: a huge comment or a huge line would stall the Host thread.
    if (location.close - location.openLineRemainder > MAX_HEADER_CHARS) throw new HeaderError('header.tooLarge')
    const block = source.slice(location.openLineRemainder, location.close)
    // The marker line itself is line 1; its remainder was handled above, so entries start on line 2.
    const entries = readEntries(block.split(/\r?\n/).slice(1).join('\n'), 2, t)
    const root = buildTree(entries, t)
    for (const key of root.children.keys()) {
      if (!TOP_KEYS.includes(key)) warnings.push(t('header.unknownKey', { key }))
    }
    const descriptionNode = root.children.get('description')
    if (descriptionNode === undefined) throw new HeaderError('header.descriptionMissing')
    if (descriptionNode.scalar === undefined) {
      // `description:` with children is a mapping (not a value); with nothing it is an empty value.
      if (descriptionNode.children.size > 0) throw new HeaderError('header.notScalar', { key: 'description' })
      throw new HeaderError('header.descriptionMissing')
    }
    if (descriptionNode.scalar.value === null && !descriptionNode.scalar.quoted) throw new HeaderError('header.descriptionMissing')
    const description = textOf(descriptionNode, 'description', t)
    if (description === '') throw new HeaderError('header.descriptionEmpty')
    const result = { ok: true, description, args: {}, warnings }
    const whenNode = root.children.get('whenToUse')
    if (whenNode !== undefined) {
      const scalar = scalarOf(whenNode, 'whenToUse', t)
      const whenToUse = scalar.text.trim()
      if (whenToUse !== '' && !(scalar.value === null && !scalar.quoted)) result.whenToUse = whenToUse
    }
    const argsNode = root.children.get('args')
    if (argsNode !== undefined) {
      requireMapping(argsNode, 'header.argsNotMapping', {})
      for (const [name, node] of argsNode.children) result.args[name] = parseArg(name, node, warnings, t)
    }
    const script = source.slice(location.close + 2)
    if (/\bexport\s+const\s+meta\b/.test(script)) warnings.push(t('header.exportMeta'))
    return result
  } catch (error) {
    if (error instanceof HeaderError) return { ok: false, error: t(error.code, error.params), warnings }
    throw error
  }
}

/** A file handed to `/workflow import` may not exceed this size (the header alone is bounded by MAX_HEADER_CHARS). */
export const MAX_IMPORT_BYTES = 4 * 1024 * 1024

/**
 * Read a file for `/workflow import <path>` (CONTRACT 9.6) and parse its header.
 * The marker may be `dsh-workflow` or ZCode's `zcode-workflow`; the body is left to the Agent.
 * Nothing is checked about the path beyond it being a readable file: the user named it explicitly.
 * @param {string} filePath
 * @param {(key: string, params?: Record<string, unknown>) => string} t - translator for `reason`.
 * @returns {Promise<{ ok: true, meta: { name?: string, description: string, whenToUse?: string, args: Record<string, object> }, warnings: string[], bodyLineOffset: number, marker: string }
 *   | { ok: false, code: string, reason: string, params: Record<string, unknown> }>}
 */
export async function readWorkflowFile(filePath, t = bindT('en')) {
  const fail = (code, params = {}) => ({ ok: false, code, reason: t(code, params), params })
  let stat
  try {
    stat = await fs.promises.stat(filePath)
  } catch (thrown) {
    if (thrown?.code === 'ENOENT') return fail('import.fileMissing', { path: filePath })
    return fail('import.fileUnreadable', { path: filePath, message: thrown?.message ?? String(thrown) })
  }
  if (!stat.isFile()) return fail('import.fileUnreadable', { path: filePath, message: t('import.notFile') })
  if (stat.size > MAX_IMPORT_BYTES) return fail('import.tooLarge', { path: filePath })
  let source
  try {
    source = await fs.promises.readFile(filePath, 'utf8')
  } catch (thrown) {
    return fail('import.fileUnreadable', { path: filePath, message: thrown?.message ?? String(thrown) })
  }
  const header = parseHeader(source, t)
  if (!header.ok) return fail('import.badHeader', { path: filePath, error: header.error })
  const location = locateHeader(source)
  const marker = HEADER_MARKERS.find((candidate) => source.startsWith(candidate, location.markerAt))
  // The first body line: one per line break before the body, plus one (lines are 1-based).
  const bodyLineOffset = source.slice(0, location.close + 2).split('\n').length + 1
  const base = path.basename(filePath).replace(/\.dwf\.(?:js|ts)$/i, '')
  const meta = {
    ...(isValidName(base) ? { name: base } : {}),
    description: header.description,
    ...(header.whenToUse === undefined ? {} : { whenToUse: header.whenToUse }),
    args: header.args,
  }
  return { ok: true, meta, warnings: header.warnings, bodyLineOffset, marker }
}

/** The `meta` block the engine expects for one workflow file. */
export function metaOf(name, header) {
  return { name, description: header.description, ...(header.whenToUse === undefined ? {} : { whenToUse: header.whenToUse }) }
}

/**
 * Render a header block (the reverse of parsing) for `save <name>` and `update-meta`.
 * @param {{ description: string, whenToUse?: string, args?: Record<string, object>, marker?: string }} header
 *   `marker` keeps another accepted marker (ZCode's `zcode-workflow`) on a file that already carried it.
 * @throws {HeaderError} `header.blockEnd` when a string value contains the closing star-slash: a block
 *   comment cannot escape it, so the rendered file would be cut short.
 */
export function renderHeader({ description, whenToUse, args, marker = HEADER_MARKER }) {
  const line = (key, value) => {
    const rendered = `${key}: ${value}`
    if (rendered.includes('*/')) throw new HeaderError('header.blockEnd')
    return rendered
  }
  const lines = [`/* ${HEADER_MARKERS.includes(marker) ? marker : HEADER_MARKER}`, line('description', yamlString(description))]
  if (whenToUse !== undefined && whenToUse !== '') lines.push(line('whenToUse', yamlString(whenToUse)))
  const names = Object.keys(args ?? {})
  if (names.length > 0) {
    lines.push('args:')
    for (const name of names) {
      const spec = args[name]
      lines.push(`  ${name}:`)
      if (spec.type !== 'string') lines.push(`    type: ${spec.type}`)
      if (spec.required === true) lines.push('    required: true')
      if (spec.default !== undefined) lines.push(line('    default', yamlScalar(spec.default)))
      if (spec.description) lines.push(line('    description', yamlString(spec.description)))
    }
  }
  lines.push('*/')
  return lines.join('\n')
}

/** Quote a string for the YAML subset when it could be misread as a literal or contains special characters. */
export function yamlString(text) {
  const value = String(text)
  // Line breaks and control characters must be quoted: bare they would end the line or vanish.
  if (value === '' || /[\u0000-\u001f\u007f]/.test(value) || /[:#'"{}\[\]&*!|>%@`]/.test(value) || /^\s|\s$/.test(value)
    || /^\s*[-?]$/.test(value) || NUMBER_RE.test(value) || /^(true|false|null|~|True|False|Null|NULL)$/i.test(value)) {
    return JSON.stringify(value)
  }
  return value
}

export function yamlScalar(value) {
  if (typeof value === 'string') return yamlString(value)
  return JSON.stringify(value)
}

/**
 * Strip a leading workflow header block comment when present.
 * Returns `{ ok: true, body, meta }` or `{ ok: false, error }` when a header starts but fails to parse.
 */
export function stripOptionalHeader(source, t = bindT('en')) {
  const text = String(source ?? '')
  const location = locateHeader(text)
  if (location === undefined) return { ok: true, body: text, meta: {} }
  if (location.close < 0) return { ok: false, error: t('header.unterminated') }
  const parsed = parseHeader(text, t)
  if (!parsed.ok) return { ok: false, error: parsed.error }
  return {
    ok: true,
    body: text.slice(location.close + 2),
    meta: {
      description: parsed.description,
      ...(parsed.whenToUse !== undefined ? { whenToUse: parsed.whenToUse } : {}),
      args: parsed.args,
    },
  }
}

/** Assemble the file text of a saved workflow: header block, a newline, then the script body. */
export function composeWorkflowFile(header, script) {
  const body = String(script ?? '').replace(/^\s*\n/, '')
  return `${renderHeader(header)}\n${body}${body.endsWith('\n') ? '' : '\n'}`
}
