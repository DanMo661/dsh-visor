/**
 * Command grammar of `/workflow` (CONTRACT.md section 3).
 *
 * `rawInput` is everything after the command name. Whitespace separates tokens and a
 * double-quoted string is one token. The grammar only decides the shape of the input;
 * whether a name exists and whether an argument is declared is checked later.
 */
import { isValidName } from './names.js'

const KEYWORDS = ['list', 'run', 'delete', 'save', 'import']

/**
 * Split raw input into tokens.
 * @returns {{ tokens: string[], quoted: boolean[] }} - `quoted[i]` tells that token i came from a quoted string.
 */
export function tokenize(raw) {
  const text = String(raw ?? '')
  const tokens = []
  const quoted = []
  let current = ''
  let inToken = false
  let inQuote = false
  let isQuoted = false
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]
    if (inQuote) {
      if (char === '\\' && (text[i + 1] === '"' || text[i + 1] === '\\')) {
        current += text[i + 1]
        i += 1
      } else if (char === '"') inQuote = false
      else current += char
      continue
    }
    if (char === '"') {
      inToken = true
      inQuote = true
      if (current === '') isQuoted = true
      continue
    }
    if (/\s/.test(char)) {
      if (inToken) {
        tokens.push(current)
        quoted.push(isQuoted)
      }
      current = ''
      inToken = false
      isQuoted = false
      continue
    }
    current += char
    inToken = true
  }
  if (inToken) {
    tokens.push(current)
    quoted.push(isQuoted)
  }
  return { tokens, quoted }
}

/** Split one `key=value` token; undefined when it is not of that form. */
export function splitPair(token) {
  const at = token.indexOf('=')
  if (at <= 0) return undefined
  return { key: token.slice(0, at), value: token.slice(at + 1) }
}

/**
 * Classify one input line.
 * @returns {object} one of
 *   `{ kind: 'list' }`,
 *   `{ kind: 'run', name, pairs }`,
 *   `{ kind: 'delete', name }`,
 *   `{ kind: 'save', name, force, scope? }`,
 *   `{ kind: 'import', path }` (CONTRACT 9.6; the path is one token, double-quoted when it has spaces),
 *   `{ kind: 'error', code, params }` for a keyword used without its name,
 *   `{ kind: 'create', brief }` for anything else.
 */
export function parseInput(raw) {
  const text = String(raw ?? '')
  const { tokens, quoted } = tokenize(text)
  const [first, ...rest] = tokens
  // Sub-commands are matched without case (`LIST`, `Save x`); workflow names preserve their exact spelling.
  const word = first === undefined ? undefined : first.toLowerCase()
  if (word === undefined) return { kind: 'list' }
  if (word === 'list') return rest.length === 0 ? { kind: 'list' } : { kind: 'error', code: 'err.usageList', params: {} }
  if (word === 'run') {
    const [name, ...pairs] = rest
    if (name === undefined) return { kind: 'error', code: 'err.nameMissing', params: { sub: 'run' } }
    return { kind: 'run', name, pairs }
  }
  if (word === 'delete') {
    const [name, ...extra] = rest
    if (name === undefined) return { kind: 'error', code: 'err.nameMissing', params: { sub: 'delete' } }
    if (extra.length > 0) return { kind: 'error', code: 'err.usageDelete', params: {} }
    return { kind: 'delete', name }
  }
  if (word === 'save') {
    // `save <name> [--global] [--force]`: flags may stand anywhere after the keyword.
    let force = false
    let global = false
    const positional = []
    for (const token of rest) {
      if (token === '--force') force = true
      else if (token === '--global') global = true
      else positional.push(token)
    }
    const [name, ...extra] = positional
    if (name === undefined) return { kind: 'error', code: 'err.nameMissing', params: { sub: 'save' } }
    if (extra.length > 0) return { kind: 'error', code: 'err.usageSave', params: {} }
    return global ? { kind: 'save', name, force, scope: 'global' } : { kind: 'save', name, force }
  }
  if (word === 'import') {
    // `import <path>`: exactly one token, which the tokenizer keeps whole when it is double-quoted.
    // An empty quoted path produces no token at all, so it is recognised from the raw text.
    const [target, ...extra] = rest
    if (/^\S+\s*"\s*"/.test(text)) return { kind: 'error', code: 'err.importPathEmpty', params: {} }
    if (target === undefined) return { kind: 'error', code: 'err.usageImport', params: {} }
    if (extra.length > 0) return { kind: 'error', code: 'err.usageImport', params: {} }
    return { kind: 'import', path: target }
  }
  if (isValidName(first) && rest.every((token) => splitPair(token) !== undefined)) {
    // The name keeps its spelling; the store decides whether that exact name exists.
    return { kind: 'run', name: first, pairs: rest }
  }
  // A brief keeps its original line breaks unless quoted strings were regrouped.
  const brief = quoted.some(Boolean) ? tokens.join(' ') : text.trim()
  return { kind: 'create', brief: brief.trim() === '' ? text.trim() : brief }
}

export { KEYWORDS }
