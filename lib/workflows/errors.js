/**
 * The plugin's one error type: a machine-readable `code` plus user-facing text,
 * plus Cordis 4.2 ReflectService-safe context accessors.
 * Routes turn `DwfError` into `{ error: { code, message } }` with the matching HTTP status;
 * the command turns it into `{ kind: 'error', text }`.
 */

/** HTTP status for every error code the routes return. */
export const ERROR_STATUS = {
  invalid_name: 400,
  bad_request: 400,
  invalid_args: 400,
  forbidden_path: 403,
  not_found: 404,
  exists: 409,
  not_running: 409,
  invalid_workflow: 422,
  unavailable: 503,
  internal: 500,
}

export class DwfError extends Error {
  /**
   * @param {string} code - one of the keys of {@link ERROR_STATUS}
   * @param {string} message - user-facing text
   */
  constructor(code, message) {
    super(message)
    this.name = 'DwfError'
    this.code = code
  }
}

export const statusOf = (code) => ERROR_STATUS[code] ?? 500

/** One line of text for any thrown value (Errors with an empty message get their class name). */
export function describeError(error) {
  if (error === undefined || error === null) return 'unknown error'
  if (typeof error !== 'object') return String(error)
  const message = typeof error.message === 'string' ? error.message : ''
  if (message === '' && Array.isArray(error.errors) && error.errors.length > 0) return describeError(error.errors[0])
  const name = typeof error.name === 'string' && error.name !== 'Error' ? `${error.name}: ` : ''
  return name + (message || String(error))
}

/**
 * Safely retrieve an optional Cordis service without triggering uncaught ReflectService throws.
 * @param {object} ctx
 * @param {string} name
 */
export function safeGet(ctx, name) {
  try {
    return ctx?.get?.(name)
  } catch {
    return undefined
  }
}

/**
 * Best-effort warning logger safe under Cordis 4.2 strict ReflectService proxies.
 * Reads `ctx.get('logger')` first, then falls back to `ctx.logger` inside try/catch.
 */
export function warn(ctx, message) {
  const line = `dsh-visor: ${message}`
  const logger = safeGet(ctx, 'logger')
  try {
    if (typeof logger?.warn === 'function') {
      logger.warn(line)
      return
    }
  } catch { /* logging is best effort */ }
  try {
    if (typeof ctx?.logger?.warn === 'function') {
      ctx.logger.warn(line)
    }
  } catch { /* logging is best effort */ }
}

/**
 * Best-effort info logger safe under Cordis 4.2 strict ReflectService proxies.
 */
export function info(ctx, message) {
  const line = `dsh-visor: ${message}`
  const logger = safeGet(ctx, 'logger')
  try {
    if (typeof logger?.info === 'function') {
      logger.info(line)
      return
    }
  } catch { /* logging is best effort */ }
  try {
    if (typeof ctx?.logger?.info === 'function') {
      ctx.logger.info(line)
    }
  } catch { /* logging is best effort */ }
}
