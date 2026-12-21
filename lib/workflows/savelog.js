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
const runStartCallIdOf = (event) => {
  const id = event?.data?.callId ?? event?.data?.toolCallId
  return typeof id === 'string' && id !== '' ? id : undefined
}
const resultRunIdOf = (event) => {
  const id = event?.data?.value?.runId ?? event?.data?.runId
  return id !== undefined && id !== null && String(id) !== '' ? String(id) : undefined
}

/**
 * Pair every `tool-workflow/run-start` event 1-to-1 with its originating `workflow` `tool/call`.
 * Supports multiple parallel `workflow` calls in the same turn/step:
 * 1. Explicit `callId` / `toolCallId` on `run-start`, or `runId` on `tool/result`.
 * 2. Active in-flight workflow calls (`callIndex < runStartIndex` and not yet returned before `runStartIndex`),
 *    preferring matching `meta.name`, then calls whose `tool/result` settles before the next `run-start`, then FIFO order.
 * 3. Fallback to earlier unpaired non-error workflow calls when a `run-start` was logged after `tool/result`.
 */
function analyzeWorkflowCalls(events) {
  const calls = []
  const callsById = new Map()
  const runStarts = []
  const runEnds = new Map()

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    if (!event || typeof event !== 'object') continue
    if (event.type === 'tool/call' && event.data?.name === 'workflow') {
      let parsed = null
      try { parsed = JSON.parse(event.data.arguments) } catch { parsed = null }
      const entry = {
        index,
        event,
        callId: event.data.callId,
        seq: event.seq,
        parsed,
        metaName: typeof parsed?.meta?.name === 'string' && parsed.meta.name !== '' ? parsed.meta.name : undefined,
        resultIndex: -1,
        result: undefined,
        resultRunId: undefined,
      }
      calls.push(entry)
      if (entry.callId !== undefined && entry.callId !== null && entry.callId !== '') {
        callsById.set(entry.callId, entry)
      }
    } else if (event.type === 'tool/result') {
      const id = callIdOf(event)
      if (id !== undefined && callsById.has(id)) {
        const entry = callsById.get(id)
        if (entry.resultIndex < 0 && index > entry.index) {
          entry.resultIndex = index
          entry.result = event
          entry.resultRunId = resultRunIdOf(event)
        }
      }
    } else if (event.type === 'tool-workflow/run-start') {
      const rawRunId = event.data?.runId
      if (rawRunId !== undefined && rawRunId !== null && String(rawRunId) !== '') {
        runStarts.push({
          index,
          seq: event.seq,
          runId: String(rawRunId),
          callId: runStartCallIdOf(event),
          name: typeof event.data?.name === 'string' && event.data.name !== '' ? event.data.name : undefined,
        })
      }
    } else if (event.type === 'tool-workflow/run-end') {
      const rawRunId = event.data?.runId
      if (rawRunId !== undefined && rawRunId !== null && String(rawRunId) !== '') {
        runEnds.set(String(rawRunId), event.data?.stopReason)
      }
    }
  }

  const runIdToCall = new Map()
  const callIndexToRunId = new Map()
  const pairedRunStarts = new Set()

  const pair = (rs, call) => {
    pairedRunStarts.add(rs.index)
    runIdToCall.set(rs.runId, call)
    callIndexToRunId.set(call.index, rs.runId)
  }

  // Pass 1: explicit callId on run-start, or runId echoed in tool/result.
  for (const rs of runStarts) {
    if (rs.callId !== undefined) {
      const match = callsById.get(rs.callId)
      if (match && match.index < rs.index && !callIndexToRunId.has(match.index)) {
        pair(rs, match)
        continue
      }
    }
    const byResult = calls.find((call) => call.index < rs.index && call.resultRunId === rs.runId && !callIndexToRunId.has(call.index))
    if (byResult) pair(rs, byResult)
  }

  // Pass 2: positional / interval matching for remaining run-starts in chronological order.
  const unmatched = runStarts.filter((rs) => !pairedRunStarts.has(rs.index))
  for (let u = 0; u < unmatched.length; u += 1) {
    const rs = unmatched[u]
    const nextRsIndex = u + 1 < unmatched.length ? unmatched[u + 1].index : Infinity

    const eligible = (call) => call.index < rs.index
      && !callIndexToRunId.has(call.index)
      && (call.seq === undefined || rs.seq === undefined || rs.seq > call.seq)

    const inFlight = calls.filter((call) => eligible(call) && (call.resultIndex < 0 || rs.index < call.resultIndex))
    let pool = inFlight
    if (pool.length === 0) {
      pool = calls.filter((call) => eligible(call) && call.result?.data?.message?.isError !== true)
    }
    if (pool.length === 0) continue

    if (rs.name !== undefined) {
      const named = pool.filter((call) => call.metaName === rs.name)
      if (named.length > 0) pool = named
    }

    let chosen
    if (inFlight.length > 0) {
      const settlingBeforeNext = pool.filter((call) => call.resultIndex > rs.index && call.resultIndex < nextRsIndex)
      if (settlingBeforeNext.length > 0) {
        settlingBeforeNext.sort((a, b) => a.resultIndex - b.resultIndex || a.index - b.index)
        chosen = settlingBeforeNext[0]
      } else {
        chosen = pool[0]
      }
    } else {
      chosen = pool[pool.length - 1]
    }
    if (chosen) pair(rs, chosen)
  }

  // Also index any direct resultRunId without a run-start event.
  for (const call of calls) {
    if (call.resultRunId !== undefined && !runIdToCall.has(call.resultRunId)) {
      runIdToCall.set(call.resultRunId, call)
      if (!callIndexToRunId.has(call.index)) callIndexToRunId.set(call.index, call.resultRunId)
    }
  }

  return { calls, runStarts, runEnds, runIdToCall, callIndexToRunId }
}

function validateCall(call, runId, runEnds) {
  if (!call || call.result === undefined || call.result.data?.message?.isError === true) return undefined
  const parsed = call.parsed
  if (typeof parsed?.script !== 'string' || parsed.script === '') return undefined
  if (parsed.run_in_background === true) {
    if (runId === undefined) return undefined
    if (runEnds.get(runId) !== 'completed') return undefined
  }
  return { script: parsed.script, meta: parsed.meta ?? {}, args: parsed.args ?? {}, callId: call.callId, seq: call.seq }
}

/** Find the most recent successful `workflow` tool call (optionally matched to a specific `runId`); `undefined` when none matches. */
export function lastSuccessfulWorkflowCall(events, { runId } = {}) {
  if (!Array.isArray(events)) return undefined
  const { calls, runStarts, runEnds, runIdToCall, callIndexToRunId } = analyzeWorkflowCalls(events)

  if (runId !== undefined && runId !== null && String(runId) !== '') {
    const targetRunId = String(runId)
    const hasRunStart = runStarts.some((rs) => rs.runId === targetRunId)
    if (hasRunStart || runIdToCall.has(targetRunId)) {
      const matched = runIdToCall.get(targetRunId)
      return validateCall(matched, targetRunId, runEnds)
    }
  }

  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const call = calls[i]
    const resolved = validateCall(call, callIndexToRunId.get(call.index), runEnds)
    if (resolved !== undefined) return resolved
  }
  return undefined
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
