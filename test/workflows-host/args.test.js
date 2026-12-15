import { test } from 'node:test'
import assert from 'node:assert/strict'
import { coerceString, coerceValue, formatArgs, inferType, resolveArgObject, resolveArgTokens } from '../../lib/workflows/args.js'
import { bindT } from '../../lib/workflows/i18n.js'

const zh = bindT('zh')
const en = bindT('en')

const SPECS = {
  focus: { type: 'string', required: true },
  maxRounds: { type: 'number', required: false, default: 2 },
  strict: { type: 'boolean', required: false },
  payload: { type: 'json', required: false },
  tag: { type: 'string', required: false },
}

test('args: the four types from key=value strings', () => {
  const resolved = resolveArgTokens(SPECS, ['focus=a b', 'maxRounds=3.5', 'strict=true', 'payload={"a":[1,null]}', 'tag='], zh)
  assert.deepEqual(resolved, { ok: true, args: { maxRounds: 3.5, focus: 'a b', strict: true, payload: { a: [1, null] }, tag: '' } })
})

test('args: the four types from a JSON object (route)', () => {
  const resolved = resolveArgObject(SPECS, { focus: 'x', maxRounds: '4', strict: false, payload: { k: 'v' } }, en)
  assert.deepEqual(resolved, { ok: true, args: { maxRounds: 4, focus: 'x', strict: false, payload: { k: 'v' } } })
  // A JSON-typed value may also arrive as JSON text.
  assert.deepEqual(resolveArgObject(SPECS, { focus: 'x', payload: '[1,2]' }, en).args.payload, [1, 2])
})

test('args: required arguments must be given', () => {
  const resolved = resolveArgTokens(SPECS, ['maxRounds=1'], zh)
  assert.equal(resolved.ok, false)
  assert.deepEqual(resolved.errors, [zh('args.missing', { keys: 'focus' })])
  // Two required keys are reported together.
  const specs = { a: { type: 'string', required: true }, b: { type: 'number', required: true } }
  assert.deepEqual(resolveArgTokens(specs, [], en).errors, [en('args.missing', { keys: 'a, b' })])
  assert.deepEqual(resolveArgObject(specs, { a: 'x' }, en).errors, [en('args.missing', { keys: 'b' })])
})

test('args: defaults fill in what was not given, and only then', () => {
  assert.deepEqual(resolveArgTokens(SPECS, ['focus=x'], zh).args, { maxRounds: 2, focus: 'x' })
  assert.deepEqual(resolveArgTokens(SPECS, ['focus=x', 'maxRounds=7'], zh).args, { maxRounds: 7, focus: 'x' })
  // Optional without a default is omitted, not undefined.
  assert.deepEqual(Object.keys(resolveArgTokens(SPECS, ['focus=x'], zh).args).sort(), ['focus', 'maxRounds'])
})

test('args: undeclared keys are refused', () => {
  const resolved = resolveArgTokens(SPECS, ['focus=x', 'bogus=1', 'other=2'], en)
  assert.equal(resolved.ok, false)
  assert.deepEqual(resolved.errors, [en('args.unknown', { keys: 'bogus, other' })])
  assert.deepEqual(resolveArgObject(SPECS, { focus: 'x', bogus: 1 }, en).errors, [en('args.unknown', { keys: 'bogus' })])
})

test('args: invalid values are refused with the reason', () => {
  const cases = [
    ['maxRounds=abc', en('args.bad', { key: 'maxRounds', reason: en('args.number') })],
    ['maxRounds=', en('args.bad', { key: 'maxRounds', reason: en('args.number') })],
    ['maxRounds=Infinity', en('args.bad', { key: 'maxRounds', reason: en('args.number') })],
    ['strict=yes', en('args.bad', { key: 'strict', reason: en('args.boolean') })],
    ['strict=TRUE', en('args.bad', { key: 'strict', reason: en('args.boolean') })],
    ['payload={bad', en('args.bad', { key: 'payload', reason: en('args.json') })],
    ['payload=', en('args.bad', { key: 'payload', reason: en('args.json') })],
    ['novalue', en('args.notPair', { token: 'novalue' })],
    ['=v', en('args.notPair', { token: '=v' })],
  ]
  for (const [token, expected] of cases) {
    const resolved = resolveArgTokens(SPECS, ['focus=x', token], en)
    assert.equal(resolved.ok, false, token)
    assert.deepEqual(resolved.errors, [expected], token)
  }
  // Repeating a key is not a pair.
  assert.deepEqual(resolveArgTokens(SPECS, ['focus=x', 'focus=y'], en).errors, [en('args.notPair', { token: 'focus=y' })])
  // Several problems are listed together.
  const many = resolveArgTokens(SPECS, ['strict=maybe', 'bogus=1'], en)
  assert.equal(many.errors.length, 3)
})

test('args: route values of the wrong type are refused', () => {
  assert.deepEqual(resolveArgObject(SPECS, { focus: { nested: 1 } }, en).errors, [en('args.bad', { key: 'focus', reason: en('args.type', { type: 'string' }) })])
  assert.deepEqual(resolveArgObject(SPECS, { focus: 'x', maxRounds: {} }, en).errors, [en('args.bad', { key: 'maxRounds', reason: en('args.type', { type: 'number' }) })])
  assert.deepEqual(resolveArgObject(SPECS, { focus: 'x', strict: 1 }, en).errors, [en('args.bad', { key: 'strict', reason: en('args.type', { type: 'boolean' }) })])
  assert.deepEqual(resolveArgObject(SPECS, { focus: 'x', payload: '{bad' }, en).errors, [en('args.bad', { key: 'payload', reason: en('args.json') })])
  // Numbers and booleans are accepted for a string; null is not.
  assert.deepEqual(resolveArgObject(SPECS, { focus: 12, tag: false }, en).args, { maxRounds: 2, focus: '12', tag: 'false' })
  assert.equal(resolveArgObject(SPECS, { focus: null }, en).ok, false)
})

test('args: the args object must be an object', () => {
  for (const value of [[], 'x', 5, true]) {
    assert.deepEqual(resolveArgObject(SPECS, value, en), { ok: false, errors: [en('args.notObject')] })
  }
  // Missing args means "nothing given": defaults apply, required keys are still missed.
  assert.equal(resolveArgObject(SPECS, undefined, en).ok, false)
  assert.equal(resolveArgObject(SPECS, { maxRounds: 1 }, en).ok, false)
  const relaxed = { maxRounds: { type: 'number', required: false, default: 2 } }
  assert.deepEqual(resolveArgObject(relaxed, undefined, en), { ok: true, args: { maxRounds: 2 } })
})

test('args: coercion helpers and inference', () => {
  assert.deepEqual(coerceString('number', ' 1e3 ', en), { ok: true, value: 1000 })
  assert.deepEqual(coerceString('string', 'true', en), { ok: true, value: 'true' })
  assert.deepEqual(coerceValue('json', '"text"', en), { ok: true, value: 'text' })
  assert.deepEqual(coerceValue('json', null, en), { ok: true, value: null })
  assert.equal(inferType(1), 'number')
  assert.equal(inferType(true), 'boolean')
  assert.equal(inferType('s'), 'string')
  assert.equal(inferType(null), 'json')
  assert.equal(inferType([1]), 'json')
  assert.equal(formatArgs({ b: 2, a: 'x' }), '{"b":2,"a":"x"}')
  assert.equal(formatArgs({}), '{}')
})

test('args: a workflow without declared args accepts only an empty input', () => {
  assert.deepEqual(resolveArgTokens({}, [], zh), { ok: true, args: {} })
  assert.deepEqual(resolveArgTokens({}, ['a=1'], zh).errors, [zh('args.unknown', { keys: 'a' })])
  assert.deepEqual(resolveArgObject({}, {}, zh), { ok: true, args: {} })
})
