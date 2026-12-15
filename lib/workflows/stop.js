/**
 * `POST /stop` (CONTRACT.md section 9.1, amended by lead): stop a running workflow run as well as it can be stopped.
 *
 * Two levels, the second only when the first is not available or fails:
 * 1. `jobs.kill(jobId, sessionId, reason)` — DSH's own cancellation of the background job, when
 *    the record carries a `jobId` and the `jobs` service is present. The engine settles the run
 *    as cancelled and `workflow/end` arrives as for any other end.
 * 2. Every subagent of the run whose timeline node is still `running` is interrupted through
 *    `remote.subagents`: `interruptByUser(childId)`, else `interruptByParent(childId, sessionId, 'continuable')`,
 *    each tried once.
 *
 * Cordis 4.2 ReflectService safety:
 * - Every `.subagents` dereference on `remote` is wrapped in `try/catch` so an undeclared
 *   nested service proxy never throws an unhandled HTTP 500.
 * - Accepts an optional `subagentsRef` (`{ current }`) populated by `ctx.inject(['remote', 'remote.subagents'], ...)`.
 * - Checks `typeof subagents?.interruptByParent === 'function'` safely inside `try/catch` when absent.
 */
import { MAX_RUNS } from './runs.js'
import { DwfError, describeError, safeGet } from './errors.js'

export const STOP_REASON = 'Stopped by the user from the workflow card'
/** How long `jobs.kill` may take before it counts as failed and the subagents are interrupted instead. */
export const KILL_TIMEOUT_MS = 5_000
export const KILL_TIMEOUT_MESSAGE = 'cancelling the background job timed out'

/** Safely resolve the subagents face from `subagentsRef`, `ctx.get('remote')?.subagents`, or `ctx.get('remote.subagents')`. */
export function resolveSubagents(ctx, subagentsRef) {
  try {
    if (subagentsRef?.current && typeof subagentsRef.current === 'object') return subagentsRef.current
  } catch { /* proxy safety */ }
  try {
    const remote = ctx?.get?.('remote')
    const subagents = remote?.subagents
    if (subagents && typeof subagents === 'object') return subagents
  } catch { /* ReflectService throws when remote.subagents is not injected */ }
  try {
    const direct = ctx?.get?.('remote.subagents')
    if (direct && typeof direct === 'object' && (typeof direct.interruptByUser === 'function' || typeof direct.interruptByParent === 'function')) {
      return direct
    }
  } catch { /* ReflectService safety */ }
  return undefined
}

/** `jobs.kill` with an upper bound: a registry that never settles is a failed kill, not a hung request. */
async function killWithTimeout(jobs, record, timeoutMs) {
  let timer
  // The timer keeps the process up on purpose: an unref'd one would never fire on an idle host
  // and the race would hang. It is always cleared below, so it never holds the process back.
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs) })
  try {
    return await Promise.race([jobs.kill(record.jobId, record.sessionId, STOP_REASON), timeout])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The record of a run: by its engine `runId` first, then by the record's own `id`.
 * @returns the record when it is running, `{ ended: record }` when it exists but has ended, else `undefined`.
 */
export function findRecord(runs, runId) {
  const key = String(runId)
  const records = runs.list({ limit: MAX_RUNS })
  const record = records.find((item) => item.runId !== undefined && String(item.runId) === key) ?? records.find((item) => item.id === key)
  if (record === undefined) return undefined
  return record.status === 'running' ? record : { ended: record }
}

/** Child session ids of every node still `running` in the timeline, deduplicated, in order. */
export function runningChildIds(timeline) {
  const ids = []
  const nodes = [...(timeline?.agents ?? []), ...(timeline?.phases ?? []).flatMap((phase) => phase.agents ?? [])]
  for (const node of nodes) {
    if (node.status !== 'running' || node.childId === undefined || node.childId === '') continue
    if (!ids.includes(node.childId)) ids.push(node.childId)
  }
  return ids
}

/** Interrupt one child session through the subagent service; each way is tried at most once. */
export async function interruptChild(subagents, childId, sessionId) {
  let userError
  let hasUser = false
  try { hasUser = typeof subagents?.interruptByUser === 'function' } catch (error) { userError = error }
  if (hasUser) {
    try {
      return { childId, via: 'user', receipt: await subagents.interruptByUser(childId) }
    } catch (error) {
      userError = error
    }
  } else if (userError === undefined) {
    userError = new TypeError('subagents.interruptByUser is not a function')
  }

  let parentError
  let hasParent = false
  try { hasParent = typeof subagents?.interruptByParent === 'function' } catch (error) { parentError = error }
  if (hasParent) {
    try {
      return { childId, via: 'parent', receipt: await subagents.interruptByParent(childId, sessionId, 'continuable') }
    } catch (error) {
      parentError = error
    }
  } else if (parentError === undefined) {
    parentError = new TypeError('subagents.interruptByParent is not a function')
  }
  return { childId, failed: { childId, reason: `${describeError(userError)}; ${describeError(parentError)}` } }
}

/**
 * Stop one run.
 * @param {object} deps - `{ ctx, subagentsRef?, runs, timeline, runId, t, killTimeoutMs? }`
 * @returns {Promise<{ ok: true, runId: string, mode: 'job' | 'agents', interrupted: string[], failed: { childId: string, reason: string }[], note?: string, kill?: string }>}
 * @throws {DwfError} `not_found`, `not_running`, `unavailable`
 */
export async function stopRun({ ctx, subagentsRef, runs, timeline, runId, t, killTimeoutMs = KILL_TIMEOUT_MS }) {
  const found = findRecord(runs, runId)
  if (found === undefined) throw new DwfError('not_found', t('err.stopNotFound', { runId: String(runId) }))
  if ('ended' in found) throw new DwfError('not_running', t('err.notRunning', { name: found.ended.name }))
  const record = found
  const engineId = record.runId ?? String(runId)

  // Level 1: the official job cancellation.
  const jobs = safeGet(ctx, 'jobs')
  let jobError
  let canKill = false
  try { canKill = typeof record.jobId === 'string' && record.jobId !== '' && typeof jobs?.kill === 'function' } catch { canKill = false }
  if (canKill) {
    try {
      // Awaited: a registry that rejects asynchronously must be caught here, not leaked as a Promise.
      const outcome = await killWithTimeout(jobs, record, killTimeoutMs)
      if (outcome?.timedOut === true) jobError = t('stop.killTimedOut')
      else return { ok: true, runId: engineId, mode: 'job', kill: 'requested', interrupted: [], failed: [] }
    } catch (error) {
      jobError = describeError(error)
    }
  }

  // Level 2: interrupt the subagents that are still in flight.
  const subagents = resolveSubagents(ctx, subagentsRef)
  const hasSubagents = subagents !== undefined && subagents !== null && typeof subagents === 'object'
  const live = hasSubagents ? (timeline?.get(engineId) ?? timeline?.read?.(engineId)) : undefined
  // A kill that failed is the last thing that went wrong, so it is what the user hears about.
  if (!hasSubagents || live === undefined) {
    if (jobError !== undefined) throw new DwfError('unavailable', t('err.stopKillFailed', { message: jobError }))
    if (!hasSubagents) throw new DwfError('unavailable', t('err.stopUnavailable'))
    throw new DwfError('not_found', t('err.timelineMissing'))
  }
  const base = { ok: true, runId: engineId, mode: 'agents', ...(jobError === undefined ? {} : { note: t('stop.jobKillFailed', { message: jobError }) }) }
  const childIds = runningChildIds(live)
  if (childIds.length === 0) return { ...base, interrupted: [], failed: [], note: t('stop.nothing') }
  const interrupted = []
  const failed = []
  for (const childId of childIds) {
    const outcome = await interruptChild(subagents, childId, record.sessionId)
    if (outcome.failed) failed.push(outcome.failed)
    else interrupted.push(childId)
  }
  return { ...base, interrupted, failed }
}
