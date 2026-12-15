import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inferArgSpecs, lastSuccessfulWorkflowCall } from '../../lib/workflows/savelog.js'

const call = (seq, callId, args, extra = {}) => ({ seq, type: 'tool/call', data: { turn: 1, step: 1, callId, name: 'workflow', arguments: JSON.stringify(args), ...extra } })
const result = (seq, callId, isError = false) => ({ seq, type: 'tool/result', data: { turn: 1, step: 1, message: { id: 'm', role: 'tool', toolCallId: callId, content: [{ type: 'text', text: 'ok' }], isError } } })
const runStart = (seq, runId) => ({ seq, type: 'tool-workflow/run-start', data: { runId, name: 'x' } })
const runEnd = (seq, runId, stopReason) => ({ seq, type: 'tool-workflow/run-end', data: { runId, stopReason } })
const other = (seq) => ({ seq, type: 'assistant/message', data: {} })

const SCRIPT = "phase('x')\nreturn { ok: true, args }"
const META = { name: 'demo', description: 'd', whenToUse: 'w' }
const ARGS = { focus: 'a', n: 2, flag: true, obj: { k: [1] }, nil: null }

test('savelog: a successful background call is found once its run ended completed', () => {
  const events = [other(0), call(1, 'c1', { script: SCRIPT, meta: META, args: ARGS, run_in_background: true }), runStart(2, 'run-1'), result(3, 'c1'), runEnd(4, 'run-1', 'completed'), other(5)]
  assert.deepEqual(lastSuccessfulWorkflowCall(events), { script: SCRIPT, meta: META, args: ARGS, callId: 'c1', seq: 1 })
  assert.equal(lastSuccessfulWorkflowCall(events.slice(0, 4)), undefined)
  assert.equal(lastSuccessfulWorkflowCall([...events.slice(0, 4), runEnd(4, 'run-1', 'error')]), undefined)
})

test('savelog: a successful foreground call needs only a non-error result', () => {
  const events = [call(1, 'c1', { script: SCRIPT, meta: META, args: ARGS }), result(2, 'c1')]
  assert.equal(lastSuccessfulWorkflowCall(events).callId, 'c1')
  assert.equal(lastSuccessfulWorkflowCall([call(1, 'c1', { script: SCRIPT, meta: META }), result(2, 'c1', true)]), undefined)
})

test('savelog: the most recent successful call wins; failed and malformed calls are skipped', () => {
  const first = [call(1, 'c1', { script: 'first', meta: { name: 'a', description: 'a' } }), result(2, 'c1')]
  const failed = [call(3, 'c2', { script: 'second', meta: { name: 'b', description: 'b' } }), result(4, 'c2', true)]
  const malformed = [{ seq: 5, type: 'tool/call', data: { callId: 'c3', name: 'workflow', arguments: '{not json' } }, result(6, 'c3')]
  const noScript = [call(7, 'c4', { meta: {} }), result(8, 'c4')]
  assert.equal(lastSuccessfulWorkflowCall([...first, ...failed, ...malformed, ...noScript]).script, 'first')
  assert.equal(lastSuccessfulWorkflowCall([...failed, ...malformed, ...noScript]), undefined)
  assert.equal(lastSuccessfulWorkflowCall([]), undefined)
  assert.equal(lastSuccessfulWorkflowCall(undefined), undefined)
})

test('savelog: calls of other tools and missing results are ignored', () => {
  const bash = { seq: 1, type: 'tool/call', data: { callId: 'b1', name: 'bash', arguments: JSON.stringify({ script: SCRIPT }) } }
  assert.equal(lastSuccessfulWorkflowCall([bash, result(2, 'b1')]), undefined)
  assert.equal(lastSuccessfulWorkflowCall([call(1, 'c1', { script: SCRIPT, meta: META })]), undefined)
  const events = [call(1, 'c1', { script: 'first', meta: META, run_in_background: true }), call(2, 'c2', { script: 'second', meta: META }), result(3, 'c2')]
  assert.equal(lastSuccessfulWorkflowCall(events).script, 'second')
})

test('savelog: argument specs are inferred from the example values', () => {
  assert.deepEqual(inferArgSpecs(ARGS), {
    focus: { type: 'string', required: true },
    n: { type: 'number', required: true },
    flag: { type: 'boolean', required: true },
    obj: { type: 'json', required: true },
    nil: { type: 'json', required: true },
  })
  assert.deepEqual(inferArgSpecs({}), {})
  assert.deepEqual(inferArgSpecs(undefined), {})
  assert.deepEqual(inferArgSpecs([1, 2]), {})
  assert.deepEqual(inferArgSpecs({ 'bad name!': 1, __proto__: 'x', ok_name: 'v' }), { ok_name: { type: 'string', required: true } })
})
