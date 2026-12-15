/**
 * Starting a saved workflow (CONTRACT.md section 3.4) and settling its run record (section 5).
 *
 * A run always goes through `ctx.tools.execute` with the `workflow` tool in background mode and
 * never with `log`: that is the same path a model-driven call takes, so the conversation gets the
 * official run node and the background job, and the model is woken to report the result.
 *
 * One case cannot go through that path: a session whose permission mode asks for approval (the
 * "auto review" preset, `workspace-write` with `ask`). An approval request needs an open turn, and a
 * command handler or an HTTP route has none, so the tool call fails before the engine starts. Then
 * the run is handed to the session's Agent, which calls the `workflow` tool inside a normal turn and
 * gets the approval prompt.
 */
import { randomUUID } from 'node:crypto'
import { metaOf } from './header.js'
import { approvalHandoffMessage } from './messages.js'
import { RUN_SOURCES, clip, statusOfStop } from './runs.js'
import { describeError, safeGet } from './errors.js'

const TOOL_NAME = 'workflow'
/** Unmatched settlements kept for the (theoretical) record that is written after its run ended. */
const EARLY_MAX = 32
/** `dsh-user-approval` throws this when no turn is open (its `request()` refuses an idle ask). */
const OUTSIDE_TURN = /outside an open turn/i
const VALID_SOURCES = new Set(RUN_SOURCES)

const textOf = (result) => {
  if (typeof result?.error?.message === 'string') return result.error.message
  const block = Array.isArray(result?.content) ? result.content.find((item) => item?.type === 'text') : undefined
  return typeof block?.text === 'string' ? block.text : describeError(result?.error ?? 'unknown tool error')
}

const jsonCopy = (value) => JSON.parse(JSON.stringify(value ?? {}))

function getTools(ctx) {
  const viaGet = safeGet(ctx, 'tools')
  if (viaGet !== undefined) return viaGet
  try { return ctx?.tools } catch { return undefined }
}

/**
 * Whether a failed tool result is the approval failure that a handoff can solve: the approval
 * service was asked outside a turn. A user's rejection or a missing approval channel is not.
 * @returns the failure message, or `undefined`.
 */
export function approvalFailureOf(result) {
  if (result?.isError !== true) return undefined
  const message = typeof result.error?.message === 'string' ? result.error.message : textOf(result)
  return OUTSIDE_TURN.test(message) ? message : undefined
}

/**
 * @param {object} deps
 * @param {object} deps.ctx - plugin context (`tools` injected)
 * @param {import('./runs.js').RunStore} deps.runs
 * @param {(key: string, params?: object) => string} deps.t - translator
 * @param {{ claim(runId: string, options?: object): void }} [deps.timeline] - keeps the run's timeline
 * @param {{ current: string }} [deps.lang] - language of the approval handoff message
 * @param {() => string} [deps.now]
 */
export function createRunner({ ctx, runs, t, timeline, lang, now = () => new Date().toISOString() }) {
  /** Settlements that arrived before the record was written (keyed by run id). */
  const early = new Map()

  const base = (workflow, args, sessionId, cwd, { source, workflowScope } = {}) => ({
    id: `run_${randomUUID()}`,
    name: workflow.name,
    scope: workflow.scope,
    ...(VALID_SOURCES.has(source) ? { source } : {}),
    ...(workflowScope === 'project' || workflowScope === 'global' || workflowScope === null ? { workflowScope } : {}),
    args: jsonCopy(args),
    sessionId: String(sessionId),
    cwd,
    startedAt: now(),
  })

  const fail = (record, message) => {
    runs.start({ ...record, status: 'failed', endedAt: now(), summary: clip(message) })
    return { ok: false, code: 'invalid_workflow', message: t('err.startFailed', { message }) }
  }

  return {
    /** `workflow/end` listener: settle the record whose `runId` matches, or remember the settlement for later. */
    onEnd(info, result) {
      const runId = info?.id
      if (runId === undefined || runId === null) return false
      const key = String(runId)
      const error = typeof result?.error === 'string' ? result.error : undefined
      const patch = { status: statusOfStop(result?.stopReason), endedAt: now(), ...(error === undefined ? {} : { summary: clip(error) }) }
      if (runs.end(key, patch)) return true
      // Every workflow run in the process reports here, the model's own included; only keep a
      // handful of unmatched settlements so the map cannot grow without bound.
      early.set(key, patch)
      while (early.size > EARLY_MAX) early.delete(early.keys().next().value)
      return false
    },

    /** Number of settlements still waiting for a record (diagnostics only). */
    pendingCount() { return early.size },

    /**
     * Start one background run and write its record.
     * @returns {Promise<
     *   { ok: true, runId: string, jobId: string | undefined, foreground?: true, result?: unknown }
     *   | { ok: false, code: string, message: string, handedOff?: true }>}
     */
    async start({ agent, signal, workflow, args, sessionId, cwd, source, workflowScope }) {
      const record = base(workflow, args, sessionId, cwd, { source, workflowScope })
      const tools = getTools(ctx)
      // An Agent preset without the workflow tool (minimal) cannot run workflows: say so before calling.
      let executable = true
      try {
        if (typeof tools?.executable === 'function') executable = tools.executable(TOOL_NAME, agent) != null
      } catch { executable = true }
      if (!executable) {
        runs.start({ ...record, status: 'failed', endedAt: now(), summary: clip(t('err.noTool')) })
        return { ok: false, code: 'unavailable', message: t('err.noTool') }
      }
      if (typeof tools?.execute !== 'function') {
        return fail(record, 'tools service is unavailable')
      }
      let batch
      try {
        batch = await tools.execute({
          calls: [{
            type: 'tool-call',
            id: `call_${randomUUID().replace(/-/g, '')}`,
            name: TOOL_NAME,
            arguments: JSON.stringify({ script: workflow.script, meta: metaOf(workflow.name, workflow), args: jsonCopy(args), run_in_background: true }),
          }],
          signal,
          agent,
        })
      } catch (error) {
        return fail(record, describeError(error))
      }
      const result = batch?.results?.[0]?.result
      if (result === undefined) return fail(record, 'the workflow tool returned no result')

      // Approval needed, but no turn is open: the Agent can run it inside a turn, where the prompt works.
      const approval = approvalFailureOf(result)
      if (approval !== undefined && typeof agent?.followup === 'function') {
        try {
          agent.followup(approvalHandoffMessage(lang?.current ?? 'en', workflow, args))
          return { ok: false, code: 'approval', message: t('ok.approvalHandoff', { name: workflow.name }), handedOff: true }
        } catch (error) {
          return fail(record, `${approval} (${describeError(error)})`)
        }
      }

      // A synchronous engine rejection (bad meta, script does not parse) or a missing job registry lands here.
      if (result.isError === true) return fail(record, textOf(result))
      const value = result.value
      if (value?.kind === 'foreground') {
        // Background runs are disabled in this DSH (`enableRunInBackground: false`): the tool ran
        // the workflow to the end. Record it like any completed run and hand the value back.
        const runId = typeof value.runId === 'string' ? value.runId : undefined
        if (runId !== undefined) timeline?.claim?.(runId, { name: workflow.name })
        runs.start({ ...record, ...(runId === undefined ? {} : { runId }), status: 'completed', endedAt: now() })
        return { ok: true, runId, jobId: undefined, foreground: true, result: value.result }
      }
      if (value?.kind !== 'background' || typeof value.runId !== 'string') return fail(record, 'the workflow tool returned neither a background nor a foreground result')
      const runId = value.runId
      const jobId = typeof value.jobId === 'string' ? value.jobId : undefined
      timeline?.claim?.(runId, { name: workflow.name })
      runs.start({ ...record, runId, ...(jobId === undefined ? {} : { jobId }), status: 'running' })
      const settled = early.get(runId)
      if (settled !== undefined) {
        early.delete(runId)
        runs.end(runId, settled)
      }
      return { ok: true, runId, jobId }
    },
  }
}
