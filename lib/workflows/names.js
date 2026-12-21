/**
 * Workflow file name rule (ZCode `saved-workflow.ts` aligned): `<name>.dwf.js`,
 * letters, digits, underscores, dots and hyphens, starting with an alphanumeric character,
 * at most 64 characters, never ending with `.`, never `.` / `..`, and never a Windows reserved device name.
 */
export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/

/**
 * Windows device names: a file called `con.dwf.js` or `nul.dwf.js` cannot be written (or is a
 * device), whatever the extension or letter case, so such names are refused on every platform.
 */
export const RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

export function isReservedName(name) {
  return typeof name === 'string' && RESERVED_NAME_RE.test(name)
}

export function isValidName(name) {
  if (typeof name !== 'string') return false
  if (name === '.' || name === '..' || name.endsWith('.')) return false
  if (/\s/.test(name)) return false
  return NAME_RE.test(name) && !isReservedName(name)
}

export const FILE_SUFFIX = '.dwf.js'
