import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_HEADER_CHARS, MAX_LINE_CHARS, composeWorkflowFile, locateHeader, metaOf, parseHeader, parseScalar, renderHeader, stripComment } from '../../lib/workflows/header.js'
import { bindT } from '../../lib/workflows/i18n.js'

const zh = bindT('zh')
const en = bindT('en')

const GOOD = `/* dsh-workflow
description: 一句话说明，必填
whenToUse: 什么时候用，可选
args:
  focus:
    type: string          # string | number | boolean | json，默认 string
    required: true        # 默认 false
    description: 这个参数是什么
  maxRounds:
    type: number
    default: 2
*/
// 头后面是纯 JS 脚本正文。
phase('审查')
return { summary: await agent(\`重点：\${args.focus}\`) }
`

test('header: parses the contract example', () => {
  const parsed = parseHeader(GOOD, zh)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.description, '一句话说明，必填')
  assert.equal(parsed.whenToUse, '什么时候用，可选')
  assert.deepEqual(parsed.args, {
    focus: { type: 'string', required: true, description: '这个参数是什么' },
    maxRounds: { type: 'number', required: false, default: 2 },
  })
  assert.deepEqual(parsed.warnings, [])
  assert.deepEqual(metaOf('review', parsed), { name: 'review', description: '一句话说明，必填', whenToUse: '什么时候用，可选' })
})

test('header: description alone is enough; whenToUse and args are optional', () => {
  const parsed = parseHeader('/* dsh-workflow\ndescription: only a description\n*/\nreturn 1\n', en)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.description, 'only a description')
  assert.equal(parsed.whenToUse, undefined)
  assert.deepEqual(parsed.args, {})
  assert.deepEqual(metaOf('x', parsed), { name: 'x', description: 'only a description' })
})

test('header: missing description fails', () => {
  const parsed = parseHeader('/* dsh-workflow\nwhenToUse: y\n*/\nreturn 1\n', zh)
  assert.equal(parsed.ok, false)
  assert.equal(parsed.error, zh('header.descriptionMissing'))
  assert.equal(parseHeader('/* dsh-workflow\n*/\n', en).error, en('header.descriptionMissing'))
  assert.equal(parseHeader('/* dsh-workflow\ndescription: ""\n*/\n', en).error, en('header.descriptionEmpty'))
  assert.equal(parseHeader('/* dsh-workflow\ndescription: null\n*/\n', en).error, en('header.descriptionMissing'))
})

test('header: the block comment must be the first thing in the file and carry the marker', () => {
  assert.equal(parseHeader('const a = 1\n', zh).error, zh('header.notWorkflow'))
  assert.equal(parseHeader('/* dsh-workflowx\ndescription: a\n*/\n', zh).error, zh('header.notWorkflow'))
  assert.equal(parseHeader('/* zcode-workflowx\ndescription: a\n*/\n', zh).error, zh('header.notWorkflow'))
  assert.equal(parseHeader('/* zcode-workflow\ndescription: a\n*/\n', zh).ok, true)
  assert.equal(parseHeader('// leading comment\n/* dsh-workflow\ndescription: a\n*/\n', zh).ok, false)
  assert.equal(parseHeader('/* dsh-workflow\ndescription: a\n', zh).error, zh('header.unterminated'))
  // Leading blank lines are fine; CRLF line endings are fine; the marker without a space is fine.
  assert.equal(parseHeader('\n\n  /*dsh-workflow\r\ndescription: a\r\n*/\r\n', zh).ok, true)
  assert.deepEqual(locateHeader('/* dsh-workflow\n*/'), { start: 0, markerAt: 3, openLineRemainder: 15, close: 16 })
})

test('header: quotes, escapes and trailing comments', () => {
  const parsed = parseHeader(`/* dsh-workflow
description: 'it''s #1'   # single quotes keep everything
whenToUse: "a \\"quoted\\" # not a comment"  # real comment
args:
  text:
    type: string
    description: "line\\nbreak"
  hash:
    description: a#b
*/
`, en)
  assert.equal(parsed.ok, true, parsed.error)
  assert.equal(parsed.description, "it's #1")
  assert.equal(parsed.whenToUse, 'a "quoted" # not a comment')
  assert.equal(parsed.args.text.description, 'line\nbreak')
  assert.equal(parsed.args.hash.description, 'a#b')
  assert.throws(() => parseScalar('"unterminated', 1, en), /header\.badLine/)
  assert.throws(() => parseScalar('"x" trailing', 1, en), /header\.badLine/)
  assert.equal(stripComment('a: b # c'), 'a: b')
  assert.equal(stripComment('a: "b # c"'), 'a: "b # c"')
  assert.equal(stripComment('# whole line'), '')
})

test('header: required and default are read literally', () => {
  const parsed = parseHeader(`/* dsh-workflow
description: d
args:
  a:
    required: true
    default: false
  b:
    type: number
    default: 2.5
  c:
    type: json
    default: {"a": [1, 2]}
  d:
    default: "2"
  e:
    type: boolean
    default: true
  f:
    type: number
    default: "3"
*/
`, en)
  assert.equal(parsed.ok, true, parsed.error)
  assert.deepEqual(parsed.args.a, { type: 'string', required: true, default: 'false' })
  assert.deepEqual(parsed.args.b, { type: 'number', required: false, default: 2.5 })
  assert.deepEqual(parsed.args.c, { type: 'json', required: false, default: { a: [1, 2] } })
  assert.deepEqual(parsed.args.d, { type: 'string', required: false, default: '2' })
  assert.deepEqual(parsed.args.e, { type: 'boolean', required: false, default: true })
  // A default that cannot be trusted for its type is dropped with a warning.
  assert.deepEqual(parsed.args.f, { type: 'number', required: false })
  assert.deepEqual(parsed.warnings, [en('args.badDefault', { type: 'number', name: 'f' })])
})

test('header: unknown keys are ignored but reported in warnings', () => {
  const parsed = parseHeader(`/* dsh-workflow
description: d
version: 3
model: deepseek
args:
  a:
    type: string
    label: unused
*/
`, en)
  assert.equal(parsed.ok, true, parsed.error)
  assert.deepEqual(parsed.args, { a: { type: 'string', required: false } })
  assert.deepEqual(parsed.warnings, [en('header.unknownKey', { key: 'version' }), en('header.unknownKey', { key: 'model' }), en('header.unknownField', { name: 'a', field: 'label' })])
  // Unknown keys with nested children are still ignored, as long as the structure parses.
  const nested = parseHeader('/* dsh-workflow\ndescription: d\nextra:\n  a: 1\n  b: 2\n*/\n', en)
  assert.equal(nested.ok, true, nested.error)
  assert.deepEqual(nested.warnings, [en('header.unknownKey', { key: 'extra' })])
})

test('header: export const meta in the script is a warning, not a failure', () => {
  const parsed = parseHeader('/* dsh-workflow\ndescription: d\n*/\nexport const meta = {}\nreturn 1\n', zh)
  assert.equal(parsed.ok, true)
  assert.deepEqual(parsed.warnings, [zh('header.exportMeta')])
})

test('header: broken indentation fails', () => {
  const cases = [
    ['/* dsh-workflow\n  description: d\n*/\n', en('header.badLine', { line: 2, text: 'description: d' })],
    ['/* dsh-workflow\ndescription: d\nargs:\n    a:\n      type: string\n  b:\n    type: string\n*/\n', en('header.inconsistentIndent', { line: 6 })],
    ['/* dsh-workflow\ndescription: d\nargs:\n  a:\n    type: string\n   b: 1\n*/\n', en('header.inconsistentIndent', { line: 6 })],
    ['/* dsh-workflow\ndescription: d\nargs:\n  a:\n      type: string\n  b:\n      type: number\n  c:\n    type: boolean\n*/\n', en('header.inconsistentIndent', { line: 9 })],
    ['/* dsh-workflow\ndescription: d\n\tdescription: e\n*/\n', en('header.tabIndent', { line: 3 })],
    ['/* dsh-workflow\ndescription: d\nargs:\n  a:\n    type:\n      nested: 1\n*/\n', en('header.tooDeep', { line: 6 })],
    ['/* dsh-workflow description: on the marker line\n*/\n', en('header.badLine', { line: 1, text: 'description: on the marker line' })],
  ]
  for (const [source, expected] of cases) {
    const parsed = parseHeader(source, en)
    assert.equal(parsed.ok, false, source)
    assert.equal(parsed.error, expected, source)
  }
})

test('header: args must be two levels of mappings', () => {
  assert.equal(parseHeader('/* dsh-workflow\ndescription: d\nargs: 5\n*/\n', zh).error, zh('header.argsNotMapping'))
  assert.equal(parseHeader('/* dsh-workflow\ndescription: d\nargs:\n  a: string\n*/\n', zh).error, zh('header.argNotMapping', { name: 'a' }))
  assert.equal(parseHeader('/* dsh-workflow\ndescription: d\nargs:\n  a:\n    type: 5\n    b: 1\n*/\n', zh).error, zh('header.badType', { name: 'a', value: '5' }))
  assert.equal(parseHeader('/* dsh-workflow\ndescription: d\n  a: b\n*/\n', zh).error, zh('header.notMapping', { line: 3, key: 'description' }))
  // `args:` with nothing below it, and `{}`, are empty mappings.
  assert.deepEqual(parseHeader('/* dsh-workflow\ndescription: d\nargs:\n*/\n', zh).args, {})
  assert.deepEqual(parseHeader('/* dsh-workflow\ndescription: d\nargs: {}\n*/\n', zh).args, {})
  // An argument with no fields is allowed and defaults to an optional string.
  assert.deepEqual(parseHeader('/* dsh-workflow\ndescription: d\nargs:\n  a: {}\n*/\n', zh).args, { a: { type: 'string', required: false } })
})

test('header: bad field values and names fail', () => {
  assert.equal(parseHeader('/* dsh-workflow\ndescription: d\nargs:\n  a:\n    type: integer\n*/\n', zh).error, zh('header.badType', { name: 'a', value: 'integer' }))
  assert.equal(parseHeader('/* dsh-workflow\ndescription: d\nargs:\n  a:\n    required: "true"\n*/\n', zh).error, zh('header.badRequired', { name: 'a', value: '"true"' }))
  assert.equal(parseHeader('/* dsh-workflow\ndescription: d\nargs:\n  a:\n    required: yes\n*/\n', en).error, en('header.badRequired', { name: 'a', value: 'yes' }))
  assert.equal(parseHeader('/* dsh-workflow\ndescription: d\nargs:\n  1abc:\n    type: string\n*/\n', en).error, en('header.badLine', { line: 4, text: '1abc:' }))
  assert.equal(parseHeader('/* dsh-workflow\ndescription: d\nargs:\n  __proto__:\n    type: string\n*/\n', zh).error, zh('header.argName', { name: '__proto__' }))
  assert.equal(parseHeader('/* dsh-workflow\ndescription: d\ndescription: e\n*/\n', en).error, en('header.duplicate', { line: 3, key: 'description' }))
  assert.equal(parseHeader('/* dsh-workflow\ndescription:\n  a: b\n*/\n', en).error, en('header.notScalar', { key: 'description' }))
  assert.equal(parseHeader('/* dsh-workflow\ndescription:\n*/\n', en).error, en('header.descriptionMissing'))
  assert.equal(parseHeader('/* dsh-workflow\ndescription: null\n*/\n', en).error, en('header.descriptionMissing'))
  assert.equal(parseHeader('/* dsh-workflow\ndescription: not a mapping\nwhenToUse: []\n*/\n', en).error, en('header.notScalar', { key: 'whenToUse' }))
})

test('header: rendering round-trips through the parser', () => {
  const header = {
    description: 'a: b #c',
    whenToUse: 'when "x"',
    args: {
      focus: { type: 'string', required: true, description: 'd #1' },
      n: { type: 'number', default: 2 },
      j: { type: 'json', default: { a: [1] } },
      e: { type: 'string', default: '' },
      literal: { type: 'string', default: 'true' },
    },
  }
  const file = composeWorkflowFile(header, "\n\nphase('x')\nreturn 1")
  assert.equal(file, `${renderHeader(header)}\nphase('x')\nreturn 1\n`)
  const parsed = parseHeader(file, en)
  assert.equal(parsed.ok, true, parsed.error)
  assert.equal(parsed.description, header.description)
  assert.equal(parsed.whenToUse, header.whenToUse)
  // The parser always spells out `required`; every other field survives the round trip.
  const expected = Object.fromEntries(Object.entries(header.args).map(([name, spec]) => [name, { type: spec.type, required: spec.required ?? false, ...spec }]))
  assert.deepEqual(parsed.args, expected)
})

test('header: line breaks and control characters in a rendered value are quoted', () => {
  const odd = 'two\nlines\r\nand a\ttab\u0001\u007fend'
  const file = composeWorkflowFile({ description: odd, whenToUse: 'w\nw', args: { a: { type: 'string', required: false, default: 'x\ny', description: 'd\nd' } } }, 'return 1')
  // A bare line break inside the comment would end the line and corrupt every following entry:
  // marker, description, whenToUse, args, name, default, description, closing, script, trailing newline.
  assert.equal(file.split('\n').length, 10)
  const parsed = parseHeader(file, en)
  assert.equal(parsed.ok, true, parsed.error)
  assert.equal(parsed.description, odd)
  assert.equal(parsed.whenToUse, 'w\nw')
  assert.equal(parsed.args.a.default, 'x\ny')
  assert.equal(parsed.args.a.description, 'd\nd')
})

test('header: huge or hostile input is refused quickly', () => {
  const started = Date.now()
  // A digit run that fails to parse must not take quadratic time: the line limit cuts it first.
  const digits = '9'.repeat(5000)
  const longLine = parseHeader(`/* dsh-workflow\ndescription: d\nargs:\n  a:\n    default: ${digits}x\n*/\n`, en)
  assert.equal(longLine.ok, false)
  assert.equal(longLine.error, en('header.lineTooLong', { line: 5 }))
  // A number within the line limit but beyond double range is kept as text, not parsed, and dropped as a default.
  const big = parseHeader(`/* dsh-workflow\ndescription: d\nargs:\n  a:\n    type: number\n    default: ${'9'.repeat(3000)}\n*/\n`, en)
  assert.equal(big.ok, true, big.error)
  assert.deepEqual(big.args.a, { type: 'number', required: false })
  assert.deepEqual(big.warnings, [en('args.badDefault', { type: 'number', name: 'a' })])
  // A comment block over 64 KiB is refused before any parsing.
  const padded = `/* dsh-workflow\ndescription: d\n${'# padding\n'.repeat(7000)}*/\nreturn 1\n`
  const tooLarge = parseHeader(padded, en)
  assert.equal(tooLarge.ok, false)
  assert.equal(tooLarge.error, en('header.tooLarge'))
  // ...including when a single line alone is over the limit.
  const oneHugeLine = parseHeader(`/* dsh-workflow\ndescription: d\n# ${'x'.repeat(100_000)}\n*/\n`, en)
  assert.equal(oneHugeLine.error, en('header.tooLarge'))
  assert.equal(MAX_HEADER_CHARS, 64 * 1024)
  assert.equal(MAX_LINE_CHARS, 4096)
  // An unterminated marker in a large file is still just "unterminated".
  assert.equal(parseHeader(`/* dsh-workflow\n${'x'.repeat(200_000)}`, en).error, en('header.unterminated'))
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`)
})
