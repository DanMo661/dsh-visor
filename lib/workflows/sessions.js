/**
 * Session creation and resolution through the Web host's `sessionController`.
 *
 * Sessions made this way are owned by the Web host and already carry the Agent preset, so they
 * survive plugin unload and can run the `workflow` tool. `ctx.agents.create()` is never used.
 */
import path from 'node:path'
import { DwfError, describeError, safeGet, warn } from './errors.js'

/** Current working directory of a session: the effective one, else the header's, else the process's. */
export function sessionCwd(ctx, agent) {
  let cwd
  try { cwd = safeGet(ctx, 'workingDirectory')?.get?.(agent?.session) } catch { cwd = undefined }
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) cwd = agent?.session?.header?.cwd
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) cwd = process.cwd()
  return cwd
}

/**
 * Resolve an existing session's live Agent via `sessionController.resolveAgent`.
 * @returns {Promise<{ sessionId: string, agent: object }>}
 */
export async function resolveExistingSession(ctx, { sessionId, t }) {
  const controller = safeGet(ctx, 'sessionController')
  if (controller === undefined || typeof controller.resolveAgent !== 'function') {
    throw new DwfError('unavailable', t('err.sessionUnavailable'))
  }
  let found
  try {
    found = await controller.resolveAgent(sessionId)
  } catch (error) {
    throw new DwfError('internal', t('err.sessionCreate', { message: describeError(error) }))
  }
  if (found === undefined || typeof found !== 'object' || !('agent' in found) || found.agent === undefined) {
    throw new DwfError('not_found', t('err.sessionNotFound', { sessionId: String(sessionId) }))
  }
  return { sessionId: String(sessionId), agent: found.agent }
}

/**
 * Create a session for `cwd`, resolve its Agent, attach it to the workspace at `cwd` and title it.
 * Workspace and title steps are best effort: a failure is logged, not raised.
 * @returns {Promise<{ sessionId: string, agent: object }>}
 */
export async function createSession(ctx, { cwd, title, t }) {
  const controller = safeGet(ctx, 'sessionController')
  if (controller === undefined || typeof controller.create !== 'function' || typeof controller.resolveAgent !== 'function') {
    throw new DwfError('unavailable', t('err.sessionUnavailable'))
  }
  let created
  try {
    created = await controller.create({ cwd })
  } catch (error) {
    throw new DwfError('internal', t('err.sessionCreate', { message: describeError(error) }))
  }
  const sessionId = created?.sessionId
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new DwfError('internal', t('err.sessionCreate', { message: 'the controller returned no session id' }))
  }
  const found = await controller.resolveAgent(sessionId)
  if (found === undefined || typeof found !== 'object' || !('agent' in found) || found.agent === undefined) {
    const message = found?.error?.message ?? describeError(found?.error ?? 'the session has no live Agent')
    throw new DwfError('internal', t('err.sessionCreate', { message }))
  }
  const { agent } = found
  const registry = safeGet(ctx, 'workspaceRegistry')
  if (registry !== undefined && typeof registry.resolveByPath === 'function') {
    try {
      const workspace = await registry.resolveByPath(cwd)
      if (workspace !== undefined && workspace !== null) await workspace.attachSession(sessionId)
    } catch (error) {
      warn(ctx, `session ${sessionId} did not join the workspace at ${cwd}: ${describeError(error)}`)
    }
  }
  if (title) {
    const titles = safeGet(ctx, 'sessionTitle')
    if (titles !== undefined && typeof titles.rename === 'function' && agent.session) {
      try { titles.rename(agent.session, title) } catch (error) {
        warn(ctx, `session ${sessionId} was not named: ${describeError(error)}`)
      }
    }
  }
  return { sessionId, agent }
}
