import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dictionaries, keys, normalizeLang, t } from '../../lib/workflows/i18n.js'
import { createWorkflowMessage, hasChinese, runContextMessage, sessionTitle, userMessage } from '../../lib/workflows/messages.js'

const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()

test('i18n: every key exists in both languages with the same placeholders', () => {
  const zhKeys = keys()
  assert.ok(zhKeys.length > 20)
  for (const key of zhKeys) {
    assert.equal(typeof dictionaries.en[key], 'string', `en missing ${key}`)
    assert.deepEqual(placeholders(dictionaries.en[key]), placeholders(dictionaries.zh[key]), key)
  }
  for (const key of Object.keys(dictionaries.en)) assert.equal(typeof dictionaries.zh[key], 'string', `zh missing ${key}`)
})

test('i18n: rendering, fallbacks and language normalisation', () => {
  assert.equal(t('zh', 'ok.started', { name: 'demo' }), '已启动工作流 demo，进度看会话里的运行节点，跑完会在这里汇报。')
  assert.equal(t('en', 'ok.started', { name: 'demo' }), 'Workflow demo started. Follow the run node in this conversation; the result will be reported here when it finishes.')
  assert.equal(t('fr', 'ok.handedOff'), dictionaries.en['ok.handedOff'])
  assert.equal(t('zh', 'missing.key'), 'missing.key')
  assert.equal(t('zh', 'ok.started'), '已启动工作流 {name}，进度看会话里的运行节点，跑完会在这里汇报。')
  assert.equal(normalizeLang('zh-CN'), 'zh')
  assert.equal(normalizeLang('zh_Hant'), 'zh')
  assert.equal(normalizeLang('en-US'), 'en')
  assert.equal(normalizeLang('ja'), 'en')
  assert.equal(normalizeLang(undefined), undefined)
  assert.equal(normalizeLang('  '), undefined)
})

test('messages: the user message has the createUserMessage shape and is frozen', () => {
  const message = userMessage('hello')
  assert.deepEqual(Object.keys(message).sort(), ['content', 'id', 'role', 'source'])
  assert.equal(message.role, 'user')
  assert.equal(typeof message.id, 'string')
  assert.match(message.id, /^[0-9a-f-]{36}$/)
  assert.deepEqual(message.content, [{ type: 'text', text: 'hello' }])
  assert.deepEqual(message.source, { kind: 'user' })
  assert.ok(Object.isFrozen(message) && Object.isFrozen(message.content) && Object.isFrozen(message.content[0]) && Object.isFrozen(message.source))
  assert.notEqual(userMessage('x').id, userMessage('x').id)
  // It survives the JSON boundary the session log imposes.
  assert.deepEqual(JSON.parse(JSON.stringify(message)), { id: message.id, role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
})

test('messages: run context and session title', () => {
  assert.equal(runContextMessage('zh', 'demo', { a: 1 }).content[0].text, t('zh', 'msg.runContext', { name: 'demo', args: '{"a":1}' }))
  assert.equal(sessionTitle('zh', 'demo'), '工作流：demo')
  assert.equal(sessionTitle('en', 'demo'), 'Workflow: demo')
})

test('messages: the create template follows the language of the request', () => {
  assert.equal(hasChinese('审查代码'), true)
  assert.equal(hasChinese('review code'), false)
  const dir = 'D:\\proj\\.dsh\\workflows'
  const drafts = 'D:\\proj\\.dsh\\workflow-drafts'
  const zh = createWorkflowMessage('帮我审查代码', drafts, dir).content[0].text
  const en = createWorkflowMessage('review the code', drafts, dir).content[0].text
  assert.equal(zh, `请帮我新建一个 DSH 工作流，需求如下：
帮我审查代码

做法：
1. 把工作流脚本写成草稿文件，放在 ${drafts}/<名字>.dwf.js。名字用 kebab-case 的英文；目录里已有同名草稿就在名字后面加 -2、-3。
   文件格式：第一段是块注释头，首行必须是 \`/* dsh-workflow\`，里面写 YAML：
   description（必填）、whenToUse（可选）、args（可选；每个参数写 type、required、default、description，
   type 只能是 string、number、boolean、json）。
   头后面是纯 JS 脚本正文，只能用全局的 agent、parallel、pipeline、phase、log、args；
   不要写 export const meta；结尾 return 一个可 JSON 化的结果。
   需求里会变的输入做成 args 参数，不要写死。
   草稿只是草稿：不要直接写进 ${dir}/，也不要自己把它复制过去。
2. 写完后，把整个文件内容原样作为 workflow 工具的 script 参数运行一次来验证，
   meta 用 { name: <文件名去掉 .dwf.js>, description: <头部的 description> }，args 用示例值。
   跑不通就改文件再跑，直到跑通。会起子智能体的工作流验证时用尽量小的样本。
3. 最后告诉我：工作流名字、每个参数的含义、草稿文件的路径，并说明：确认没问题后运行 /workflow save <名字> 存为正式工作流。`)
  assert.equal(en, `Please create a new DSH workflow for me. The request is:
review the code

How to do it:
1. Write the workflow script as a draft file at ${drafts}/<name>.dwf.js. Use a kebab-case English name; if a draft of that name already exists in the directory, add -2, -3 to the name.
   File format: the first part is a block-comment header whose first line must be \`/* dsh-workflow\`; inside it, write YAML:
   description (required), whenToUse (optional), args (optional; each argument declares type, required, default and description,
   and type may only be string, number, boolean or json).
   After the header comes the plain JavaScript body; it may only use the globals agent, parallel, pipeline, phase, log and args;
   do not write export const meta; end with \`return\` of a JSON-serializable result.
   Make every input of the request that varies an args argument instead of hard-coding it.
   A draft is only a draft: do not write into ${dir}/ directly and do not copy it there yourself.
2. Once the file is written, run it once to verify: pass the whole file content verbatim as the \`script\` argument of the workflow tool,
   with meta { name: <file name without .dwf.js>, description: <the header's description> } and example values as args.
   If it fails, fix the file and run it again until it passes. When the workflow starts subagents, verify with the smallest sample possible.
3. Finally tell me: the workflow name, what each argument means, the path of the draft file, and that I should run /workflow save <name> to store it as a saved workflow once I have checked it.`)
  assert.ok(createWorkflowMessage('a "quoted" request', drafts, dir).content[0].text.includes('\na "quoted" request\n'))
  for (const text of [zh, en]) {
    assert.equal(text.split(drafts).length, 2)
    assert.equal(text.split(dir).length, 2)
    assert.equal(text.includes('workflow save <'), true)
  }
})
