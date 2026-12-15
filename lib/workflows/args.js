/**
 * Argument conversion and validation (CONTRACT.md section 3.1).
 *
 * The command line hands `key=value` strings; the HTTP route hands a JSON object. Both end in
 * the same `args` object the script sees as its `args` global: declared keys only, required
 * keys present, defaults filled in, values converted per the declared `type`.
 */
import { ARG_TYPES } from './header.js'

const joinKeys = (keys) => keys.join(', ')

/** Infer an argument type from an example value (used by `save <name>`). */
export function inferType(value) {
  if (typeof value === 'number') return 'number'
  if (typeof value === 'boolean') return 'boolean'
  return value === null || typeof value === 'object' ? 'json' : 'string'
}

/** Convert one command-line string per the declared type. */
export function coerceString(type, raw, t) {
  switch (type) {
    case 'number': {
      if (raw.trim() === '') return { ok: false, reason: t('args.number') }
      const value = Number(raw)
      return Number.isFinite(value) ? { ok: true, value } : { ok: false, reason: t('args.number') }
    }
    case 'boolean':
      if (raw === 'true') return { ok: true, value: true }
      if (raw === 'false') return { ok: true, value: false }
      return { ok: false, reason: t('args.boolean') }
    case 'json': {
      if (raw.trim() === '') return { ok: false, reason: t('args.json') }
      try {
        return { ok: true, value: JSON.parse(raw) }
      } catch {
        return { ok: false, reason: t('args.json') }
      }
    }
    default:
      return { ok: true, value: raw }
  }
}

/** Convert one already-typed (JSON) value per the declared type. */
export function coerceValue(type, value, t) {
  switch (type) {
    case 'number': {
      if (typeof value === 'number') return Number.isFinite(value) ? { ok: true, value } : { ok: false, reason: t('args.number') }
      if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value)
        if (Number.isFinite(parsed)) return { ok: true, value: parsed }
      }
      return { ok: false, reason: t('args.type', { type }) }
    }
    case 'boolean': {
      if (typeof value === 'boolean') return { ok: true, value }
      if (value === 'true') return { ok: true, value: true }
      if (value === 'false') return { ok: true, value: false }
      return { ok: false, reason: t('args.type', { type }) }
    }
    case 'json': {
      // A string that carries JSON text (a textarea) is parsed; any other JSON value passes as is.
      if (typeof value === 'string') {
        try {
          return { ok: true, value: JSON.parse(value) }
        } catch {
          return { ok: false, reason: t('args.json') }
        }
      }
      return { ok: true, value }
    }
    default:
      if (typeof value === 'string') return { ok: true, value }
      if (typeof value === 'number' || typeof value === 'boolean') return { ok: true, value: String(value) }
      return { ok: false, reason: t('args.type', { type: 'string' }) }
  }
}

/**
 * Resolve declared specs against raw `key=value` tokens.
 * @param {Record<string, { type: string, required: boolean, default?: unknown }>} specs
 * @param {string[]} tokens
 * @param {(key: string, params?: object) => string} t
 * @returns {{ ok: true, args: Record<string, unknown> } | { ok: false, errors: string[] }}
 */
export function resolveArgTokens(specs, tokens, t) {
  const given = new Map()
  const errors = []
  for (const token of tokens) {
    const at = token.indexOf('=')
    const key = at > 0 ? token.slice(0, at) : ''
    if (key === '' || given.has(key)) {
      errors.push(t('args.notPair', { token }))
      continue
    }
    given.set(key, token.slice(at + 1))
  }
  return resolve(specs, given, (key, raw) => coerceString(specs[key].type, raw, t), t, errors)
}

/**
 * Resolve declared specs against a JSON object (the HTTP route).
 * @returns {{ ok: true, args: Record<string, unknown> } | { ok: false, errors: string[] }}
 */
export function resolveArgObject(specs, values, t) {
  if (values === undefined || values === null) values = {}
  if (typeof values !== 'object' || Array.isArray(values)) return { ok: false, errors: [t('args.notObject')] }
  const given = new Map()
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) given.set(key, value)
  }
  return resolve(specs, given, (key, value) => coerceValue(specs[key].type, value, t), t, [])
}

function resolve(specs, given, convert, t, errors) {
  const unknown = [...given.keys()].filter((key) => !Object.hasOwn(specs, key))
  if (unknown.length > 0) errors.push(t('args.unknown', { keys: joinKeys(unknown) }))
  const missing = []
  const args = {}
  for (const [key, spec] of Object.entries(specs)) {
    if (!given.has(key)) {
      if (Object.hasOwn(spec, 'default')) args[key] = spec.default
      else if (spec.required === true) missing.push(key)
      continue
    }
    const converted = convert(key, given.get(key))
    if (converted.ok) args[key] = converted.value
    else errors.push(t('args.bad', { key, reason: converted.reason }))
  }
  if (missing.length > 0) errors.push(t('args.missing', { keys: joinKeys(missing) }))
  return errors.length === 0 ? { ok: true, args } : { ok: false, errors }
}

/** Compact rendering of an args object for messages and run records. */
export function formatArgs(args) {
  if (args === undefined || args === null || Object.keys(args).length === 0) return '{}'
  return JSON.stringify(args)
}

export { ARG_TYPES }
