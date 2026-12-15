/**
 * Reading the last successful `workflow` tool call out of a conversation log (`/workflow save`, CONTRACT 3.3).
 *
 * Only a model-driven call leaves a `tool/call` event: the executor omits root call/result events
 * when a plugin calls `tools.execute` without `log`. A call is successful when its `tool/result`
 * is not an error and, for a background run, when the matching `tool-workflow/run-end` says
 * `completed`.
 */
import { inferType } from './args.js'

const callIdOf = (event) => event?.data?.message?.toolCallId

/** Find the most recent successful `workflow` tool call (optionally matched to a specific `runId`); `undefined` when none matches. */
export function lastSuccessfulWorkflowCall(events, { runId } = {}) {
  if (!Array.isArray(events)) return undefined

  if (runId !== undefined && runId !== null && String(runId) !== '') {
    const targetRunId = String(runId)
    const runStartIndex = events.findIndex((event) => event?.type === 'tool-workflow/run-start' && String(event.data?.runId) === targetRunId)
    if (runStartIndex >= 0) {
      for (let index = runStartIndex - 1; index >= 0; index -= 1) {
        const call = events[index]
        if (call?.type !== 'tool/call' || call.data?.name !== 'workflow') continue
        const result = events.slice(index + 1).find((event) => event.type === 'tool/result' && callIdOf(event) === call.data.callId)
        if (result === undefined || result.data?.message?.isError === true) return undefined
        let parsed
        try { parsed = JSON.parse(call.data.arguments) } catch { return undefined }
        if (typeof parsed?.script !== 'string' || parsed.script === '') return undefined
        if (parsed.run_in_background === true && !backgroundRunCompleted(events, index)) return undefined
        return { script: parsed.script, meta: parsed.meta ?? {}, args: parsed.args ?? {}, callId: call.data.callId, seq: call.seq }
      }
      return undefined
    }
  }

  for (let index = events.length - 1; index >= 0; index -= 1) {
    const call = events[index]
    if (call?.type !== 'tool/call' || call.data?.name !== 'workflow') continue
    const result = events.slice(index + 1).find((event) => event.type === 'tool/result' && callIdOf(event) === call.data.callId)
    if (result === undefined || result.data?.message?.isError === true) continue
    let parsed
    try { parsed = JSON.parse(call.data.arguments) } catch { continue }
    if (typeof parsed?.script !== 'string' || parsed.script === '') continue
    if (parsed.run_in_background === true && !backgroundRunCompleted(events, index)) continue
    return { script: parsed.script, meta: parsed.meta ?? {}, args: parsed.args ?? {}, callId: call.data.callId, seq: call.seq }
  }
  return undefined
}

/** The background run started by the call at `index` ended with `completed`. */
function backgroundRunCompleted(events, index) {
  const callSeq = events[index].seq
  let runId
  for (let i = index + 1; i < events.length; i += 1) {
    const event = events[i]
    if (event.type === 'tool/call') return false
    if (event.type === 'tool-workflow/run-start' && event.seq > callSeq) { runId = event.data?.runId; break }
  }
  if (runId === undefined) return false
  const end = events.find((event) => event.type === 'tool-workflow/run-end' && event.data?.runId === runId)
  return end?.data?.stopReason === 'completed'
}

/** Declare arguments from the example values of a call: the type is inferred, every argument is required. */
export function inferArgSpecs(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return {}
  const specs = {}
  for (const [name, value] of Object.entries(args)) {
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name) || ['__proto__', 'constructor', 'prototype'].includes(name)) continue
    specs[name] = { type: inferType(value), required: true }
  }
  return specs
}
