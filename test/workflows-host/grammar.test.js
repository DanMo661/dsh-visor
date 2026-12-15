import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isValidName } from '../../lib/workflows/names.js'
import { parseInput, splitPair, tokenize } from '../../lib/workflows/grammar.js'

test('grammar: names follow the ZCode file name rule', () => {
  for (const name of ['a', '0', 'review', 'code-review', 'a1-b2', 'Upper', 'with_underscore', 'My_Flow.v2', 'x'.repeat(64)]) {
    assert.equal(isValidName(name), true, name)
  }
  for (const name of ['', '-lead', '_lead', '.hidden', '.', '..', 'flow.', 'has space', 'a/b', 'con', 'CON', 'x'.repeat(65), undefined, 5]) {
    assert.equal(isValidName(name), false, String(name))
  }
})

test('grammar: tokenizer splits on whitespace and keeps double-quoted strings whole', () => {
  assert.deepEqual(tokenize(''), { tokens: [], quoted: [] })
  assert.deepEqual(tokenize('  run   demo  '), { tokens: ['run', 'demo'], quoted: [false, false] })
  assert.deepEqual(tokenize('"review this" focus="a b"=1'), { tokens: ['review this', 'focus=a b=1'], quoted: [true, false] })
  // A quote opens a quoted token only at a token start; escapes inside it are resolved.
  assert.deepEqual(tokenize('say "hello \\"world\\"" next'), { tokens: ['say', 'hello "world"', 'next'], quoted: [false, true, false] })
  assert.deepEqual(tokenize('"say \\"hello\\""'), { tokens: ['say "hello"'], quoted: [true] })
  assert.deepEqual(tokenize('"unterminated'), { tokens: ['unterminated'], quoted: [true] })
  // A quote in the middle of a token groups the following text up to its closing quote.
  assert.deepEqual(tokenize('a"b c'), { tokens: ['ab c'], quoted: [false] })
})

test('grammar: splitPair', () => {
  assert.deepEqual(splitPair('k=v'), { key: 'k', value: 'v' })
  assert.deepEqual(splitPair('k='), { key: 'k', value: '' })
  assert.deepEqual(splitPair('k=a=b'), { key: 'k', value: 'a=b' })
  assert.equal(splitPair('kv'), undefined)
  assert.equal(splitPair('=v'), undefined)
})

test('grammar: every row of the contract table', () => {
  // empty -> list
  assert.deepEqual(parseInput(''), { kind: 'list' })
  assert.deepEqual(parseInput('   \n '), { kind: 'list' })
  // `list` -> list
  assert.deepEqual(parseInput(' list'), { kind: 'list' })
  // `run <name> [pairs]`
  assert.deepEqual(parseInput(' run demo'), { kind: 'run', name: 'demo', pairs: [] })
  assert.deepEqual(parseInput('run demo focus="a b" n=2'), { kind: 'run', name: 'demo', pairs: ['focus=a b', 'n=2'] })
  assert.deepEqual(parseInput('run'), { kind: 'error', code: 'err.nameMissing', params: { sub: 'run' } })
  // `<name> [pairs]` equals run when the first token is a valid name and the rest are pairs
  assert.deepEqual(parseInput('demo'), { kind: 'run', name: 'demo', pairs: [] })
  assert.deepEqual(parseInput('demo focus=1'), { kind: 'run', name: 'demo', pairs: ['focus=1'] })
  assert.deepEqual(parseInput('My_Flow.v2 focus=1'), { kind: 'run', name: 'My_Flow.v2', pairs: ['focus=1'] })
  // `delete <name>` / `save <name> [--global] [--force]`
  assert.deepEqual(parseInput('delete demo'), { kind: 'delete', name: 'demo' })
  assert.deepEqual(parseInput('save demo'), { kind: 'save', name: 'demo', force: false })
  assert.deepEqual(parseInput('save demo --force'), { kind: 'save', name: 'demo', force: true })
  assert.deepEqual(parseInput('save --force demo'), { kind: 'save', name: 'demo', force: true })
  assert.deepEqual(parseInput('save demo --global'), { kind: 'save', name: 'demo', force: false, scope: 'global' })
  assert.deepEqual(parseInput('save demo --global --force'), { kind: 'save', name: 'demo', force: true, scope: 'global' })
  assert.deepEqual(parseInput('save --force --global demo'), { kind: 'save', name: 'demo', force: true, scope: 'global' })
  assert.deepEqual(parseInput('delete'), { kind: 'error', code: 'err.nameMissing', params: { sub: 'delete' } })
  assert.deepEqual(parseInput('delete a b'), { kind: 'error', code: 'err.usageDelete', params: {} })
  assert.deepEqual(parseInput('save a b'), { kind: 'error', code: 'err.usageSave', params: {} })
  assert.deepEqual(parseInput('save --force'), { kind: 'error', code: 'err.nameMissing', params: { sub: 'save' } })
  assert.deepEqual(parseInput('save --global --force'), { kind: 'error', code: 'err.nameMissing', params: { sub: 'save' } })
  // `--force` only means something after `save`.
  assert.deepEqual(parseInput('delete demo --force'), { kind: 'error', code: 'err.usageDelete', params: {} })
  assert.deepEqual(parseInput('demo --force'), { kind: 'create', brief: 'demo --force' })
  // anything else -> create
  assert.deepEqual(parseInput('review the code'), { kind: 'create', brief: 'review the code' })
  assert.deepEqual(parseInput('Review the code'), { kind: 'create', brief: 'Review the code' })
  assert.deepEqual(parseInput('demo please fix things'), { kind: 'create', brief: 'demo please fix things' })
  assert.deepEqual(parseInput('demo x'), { kind: 'create', brief: 'demo x' })
  assert.deepEqual(parseInput('帮我写一个审查工作流'), { kind: 'create', brief: '帮我写一个审查工作流' })
})

test('grammar: a brief keeps line breaks, unless quoted strings were regrouped', () => {
  assert.equal(parseInput('  first line\n  second line  ').brief, 'first line\n  second line')
  assert.equal(parseInput('"a b" c').brief, 'a b c')
  assert.equal(parseInput('x = "quoted"').brief, 'x = quoted')
})

test('grammar: keywords win over names; a keyword-named workflow is reached through run', () => {
  assert.deepEqual(parseInput('list'), { kind: 'list' })
  assert.deepEqual(parseInput('run list'), { kind: 'run', name: 'list', pairs: [] })
  assert.deepEqual(parseInput('save save'), { kind: 'save', name: 'save', force: false })
})
