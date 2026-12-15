/**
 * Messages handed to the Agent (CONTRACT.md sections 3.2, 4, 9.6 and ZCode revise/promote flows).
 *
 * `@deepseek-ai/dsh-llm` cannot be imported from a third-party bundle (ERR_MODULE_NOT_FOUND in
 * the isolated instance, see docs/HOST-NOTES.md), so `userMessage` builds the same frozen shape
 * `createUserMessage` produces: a `user` role message with a fresh id and one text block.
 */
import { randomUUID } from 'node:crypto'
import { formatArgs } from './args.js'
import { normalizeLang, t } from './i18n.js'

const CJK = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3000-\u303F\uFF00-\uFFEF]/

/** Whether the text contains Chinese characters (simplified or traditional, with CJK punctuation). */
export function hasChinese(text) {
  return CJK.test(String(text ?? ''))
}

/** Language of the "create a workflow" message: Chinese template when the request has Chinese, else English. */
export function briefLang(brief) {
  return hasChinese(brief) ? 'zh' : 'en'
}

/** A frozen user message, shape-identical to `createUserMessage({ content, source: { kind: 'user' } })`. */
export function userMessage(text) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: 'user' }),
  })
}

/** Context injected into a fresh session before a background run starts there. */
export function runContextMessage(lang, name, args) {
  return userMessage(t(lang, 'msg.runContext', { name, args: formatArgs(args) }))
}

/** Title of the session created for one run. */
export function sessionTitle(lang, name) {
  return t(lang, 'session.title', { name })
}

/** Title of the session created for revising a workflow. */
export function reviseSessionTitle(lang, name) {
  return t(lang, 'session.reviseTitle', { name })
}

/** Title of the session created for AI-promoting a workflow to global scope. */
export function promoteSessionTitle(lang, name) {
  return t(lang, 'session.promoteTitle', { name })
}

/**
 * The message that hands a saved workflow to the Agent when the direct start failed for approval:
 * the Agent calls the `workflow` tool inside a normal turn, so the approval prompt has somewhere to go.
 */
export function approvalHandoffMessage(lang, workflow, args) {
  const meta = { name: workflow.name, description: workflow.description, ...(workflow.whenToUse === undefined ? {} : { whenToUse: workflow.whenToUse }) }
  return userMessage(t(lang, 'msg.approvalHandoff', {
    name: workflow.name,
    path: workflow.path,
    meta: JSON.stringify(meta),
    args: formatArgs(args),
  }))
}

const CREATE_ZH = (brief, dir, savedDir) => `请帮我新建一个 DSH 工作流，需求如下：
${brief}

做法：
1. 把工作流脚本写成草稿文件，放在 ${dir}/<名字>.dwf.js。名字用 kebab-case 的英文；目录里已有同名草稿就在名字后面加 -2、-3。
   文件格式：第一段是块注释头，首行必须是 \`/* dsh-workflow\`，里面写 YAML：
   description（必填）、whenToUse（可选）、args（可选；每个参数写 type、required、default、description，
   type 只能是 string、number、boolean、json）。
   头后面是纯 JS 脚本正文，只能用全局的 agent、parallel、pipeline、phase、log、args；
   不要写 export const meta；结尾 return 一个可 JSON 化的结果。
   需求里会变的输入做成 args 参数，不要写死。
   草稿只是草稿：不要直接写进 ${savedDir}/，也不要自己把它复制过去。
2. 写完后，把整个文件内容原样作为 workflow 工具的 script 参数运行一次来验证，
   meta 用 { name: <文件名去掉 .dwf.js>, description: <头部的 description> }，args 用示例值。
   跑不通就改文件再跑，直到跑通。会起子智能体的工作流验证时用尽量小的样本。
3. 最后告诉我：工作流名字、每个参数的含义、草稿文件的路径，并说明：确认没问题后运行 /workflow save <名字> 存为正式工作流。`

const CREATE_EN = (brief, dir, savedDir) => `Please create a new DSH workflow for me. The request is:
${brief}

How to do it:
1. Write the workflow script as a draft file at ${dir}/<name>.dwf.js. Use a kebab-case English name; if a draft of that name already exists in the directory, add -2, -3 to the name.
   File format: the first part is a block-comment header whose first line must be \`/* dsh-workflow\`; inside it, write YAML:
   description (required), whenToUse (optional), args (optional; each argument declares type, required, default and description,
   and type may only be string, number, boolean or json).
   After the header comes the plain JavaScript body; it may only use the globals agent, parallel, pipeline, phase, log and args;
   do not write export const meta; end with \`return\` of a JSON-serializable result.
   Make every input of the request that varies an args argument instead of hard-coding it.
   A draft is only a draft: do not write into ${savedDir}/ directly and do not copy it there yourself.
2. Once the file is written, run it once to verify: pass the whole file content verbatim as the \`script\` argument of the workflow tool,
   with meta { name: <file name without .dwf.js>, description: <the header's description> } and example values as args.
   If it fails, fix the file and run it again until it passes. When the workflow starts subagents, verify with the smallest sample possible.
3. Finally tell me: the workflow name, what each argument means, the path of the draft file, and that I should run /workflow save <name> to store it as a saved workflow once I have checked it.`

/**
 * The "create a workflow" request handed to the Agent; the template language follows the request (3.2).
 * `draftsDir` is the project's `.dsh/workflow-drafts` (9.3): the file lands there, not among the
 * saved workflows in `savedDir`.
 */
export function createWorkflowMessage(brief, draftsDir, savedDir) {
  const lang = briefLang(brief)
  const text = (lang === 'zh' ? CREATE_ZH : CREATE_EN)(brief.trim(), draftsDir, savedDir)
  return userMessage(text)
}

const metaJson = (meta) => JSON.stringify(meta, null, 2)

/** The fallback list of CONTRACT 9.6, following MIGRATIONS.md 2.3: one line per ZCode-only feature. */
const IMPORT_ZH = (sourcePath, meta, draftsDir, savedDir, extraLine = '') => `请帮我把这个 ZCode 工作流移植成 DSH 工作流。源文件：${sourcePath}
它的头部我已经解析好了（JSON，description / whenToUse / args）：
${metaJson(meta)}

做法：
1. 先读源文件全文。目标写成草稿文件，放在 ${draftsDir}/<名字>.dwf.js。名字用 kebab-case 的英文，可以沿用原名；目录里已有同名草稿就在名字后面加 -2、-3。
   文件格式：第一段是块注释头，首行写 \`/* dsh-workflow\`，里面是 YAML：
   description（必填）、whenToUse（可选）、args（可选；每个参数写 type、required、default、description，
   type 只能是 string、number、boolean、json）。
   头后面是纯 JS 脚本正文，只能用全局的 agent、parallel、pipeline、phase、log、args；
   不要写 export const meta；结尾 return 一个可 JSON 化的结果。
   草稿只是草稿：不要直接写进 ${savedDir}/，也不要自己把它复制过去。
2. ZCode 特有的写法按下面的清单降级，源文件里用到哪条就处理哪条，没用到的不用管：
   - \`agent(名, { system })\`：DSH 的 agent() 没有 system 选项，传了会直接报错。把 system 提示词提成常量、原文不动，并到每次调用提示词的最前面。
   - \`ask<T>()\`：改成 \`agent(提示词, { schema })\`，用 schema 选项约束它交回的结构。
   - \`world.run(...)\`：DSH 的脚本不能跑命令。改派一个只读的核对子智能体，让它执行原来那条命令并交回结果，提示词里写明只查不改。
   - \`report({...})\`：DSH 没有阶段汇报。按顺序收进一个数组，放进结尾的返回值。
   - \`artifact.*\`：DSH 没有产物面板。把内容收进返回值，并在最后的汇报里说明。
   - \`hole\` / \`channel\` / \`future\`：DSH 没有对应物。向用户说明这一步无法对应，重新设计或者删掉。
   - TypeScript 语法（\`interface\`、\`as const\`、泛型、类型标注）：改写成纯 JS。
   - 清单之外、DSH 没有的 API 同样处理：能降级的降级，不能的说明并重新设计。
3. 改完后，把整个文件内容原样作为 workflow 工具的 script 参数，用小样本跑一遍来验证，
   meta 用 { name: <文件名去掉 .dwf.js>, description: <头部的 description> }，args 用示例值。
   跑不通就改文件再跑，直到跑通。会起子智能体的工作流验证时用尽量小的样本。
4. 最后告诉我：工作流名字、每个参数的含义、降级了哪些地方（逐条说明原来是什么、改成了什么）、草稿文件的路径，
   并说明：确认没问题后运行 /workflow save <名字> 存为正式工作流。${extraLine ? `\n${extraLine}` : ''}
注意：源文件若含个人信息，不要把原文贴进汇报。`

const IMPORT_EN = (sourcePath, meta, draftsDir, savedDir, extraLine = '') => `Please port this ZCode workflow into a DSH workflow for me. Source file: ${sourcePath}
I have already parsed its header (JSON: description / whenToUse / args):
${metaJson(meta)}

How to do it:
1. Read the whole source file first. Write the result as a draft file at ${draftsDir}/<name>.dwf.js. Use a kebab-case English name; you may keep the original one; if a draft of that name already exists in the directory, add -2, -3 to the name.
   File format: the first part is a block-comment header whose first line is \`/* dsh-workflow\`; inside it, write YAML:
   description (required), whenToUse (optional), args (optional; each argument declares type, required, default and description,
   and type may only be string, number, boolean or json).
   After the header comes the plain JavaScript body; it may only use the globals agent, parallel, pipeline, phase, log and args;
   do not write export const meta; end with \`return\` of a JSON-serializable result.
   A draft is only a draft: do not write into ${savedDir}/ directly and do not copy it there yourself.
2. Port the ZCode-only constructs with the list below: handle the ones the source actually uses and ignore the rest.
   - \`agent(name, { system })\`: agent() in DSH has no system option; passing it fails the run. Keep the system prompt verbatim in a constant and put it at the front of every prompt.
   - \`ask<T>()\`: turn it into \`agent(prompt, { schema })\` and constrain the returned structure with the schema option.
   - \`world.run(...)\`: a DSH script cannot run commands. Dispatch a read-only checker subagent instead; have it run the original command and report back, and say in its prompt that it must look but never change anything.
   - \`report({...})\`: DSH has no progress report. Collect the calls in order into an array and put it into the returned value.
   - \`artifact.*\`: DSH has no artifact panel. Put the content into the returned value and mention it in your final report.
   - \`hole\` / \`channel\` / \`future\`: DSH has no counterpart. Tell the user that this step cannot be mapped, then redesign it or drop it.
   - TypeScript syntax (\`interface\`, \`as const\`, generics, type annotations): rewrite it as plain JavaScript.
   - Any other API DSH does not have gets the same treatment: degrade it when you can, otherwise explain and redesign.
3. Once the file is written, run it once to verify: pass the whole file content verbatim as the \`script\` argument of the workflow tool, with a small sample,
   with meta { name: <file name without .dwf.js>, description: <the header's description> } and example values as args.
   If it fails, fix the file and run it again until it passes. When the workflow starts subagents, verify with the smallest sample possible.
4. Finally tell me: the workflow name, what each argument means, what you degraded (for each: what it was and what it became), the path of the draft file,
   and that I should run /workflow save <name> to store it as a saved workflow once I have checked it.${extraLine ? `\n${extraLine}` : ''}
Note: if the source file contains personal information, do not paste its original text into your report.`

/**
 * The "port this workflow" request handed to the Agent by `/workflow import <path>` (CONTRACT 9.6).
 */
export function createImportMessage(sourcePath, meta, dirs, lang, options) {
  const language = normalizeLang(lang) ?? briefLang(meta.description)
  const extraLine = options?.scope === 'global'
    ? (language === 'zh'
      ? '目标作用域为全局：如需直接保存为全局工作流，可用 /workflow save <名字> --global。'
      : 'Target scope is global: to store it globally, use /workflow save <name> --global.')
    : ''
  const text = (language === 'zh' ? IMPORT_ZH : IMPORT_EN)(sourcePath, meta, dirs.draftsDir, dirs.savedDir, extraLine)
  return userMessage(text)
}

/**
 * Dedicated prompt for revising an existing saved workflow (`POST /revise`), distinct from `CREATE_ZH`/`CREATE_EN`.
 */
export const REVISE_ZH = ({ name, path, scope, instructions }) => {
  const scopeLabel = scope === 'global' ? '全局（global）' : '项目（project）'
  const saveCmd = scope === 'global' ? `/workflow save ${name} --global --force` : `/workflow save ${name} --force`
  const requirement = instructions && instructions.trim() !== ''
    ? `修改要求：\n${instructions.trim()}`
    : '请先读取当前工作流并指出可改进之处，或等待我补充具体修改意见后按上述方式改写保存。'
  return `请修订已保存的 DSH 工作流「${name}」（作用域：${scopeLabel}，文件路径：${path}）。

${requirement}

做法：
1. 先读取 ${path} 的完整内容，保留原有头部规范（首行 \`/* dsh-workflow\` 的 YAML 块注释：description、whenToUse、args）和合法的纯 JS 正文（仅用 agent、parallel、pipeline、phase、log、args，不要写 export const meta，结尾 return 可 JSON 化结果）。
2. 按修改要求更新脚本，并用 workflow 工具带小样本试跑验证，确保跑通。
3. 验证通过后，直接写回 ${path}，或运行 \`${saveCmd}\` 覆盖保存到原作用域（${scope === 'global' ? '务必保持全局作用域 --global' : '保持在当前项目目录'}）。
4. 最后告诉我修改了哪些内容、参数是否有变化，以及验证结果。`
}

export const REVISE_EN = ({ name, path, scope, instructions }) => {
  const scopeLabel = scope === 'global' ? 'global' : 'project'
  const saveCmd = scope === 'global' ? `/workflow save ${name} --global --force` : `/workflow save ${name} --force`
  const requirement = instructions && instructions.trim() !== ''
    ? `Requested changes:\n${instructions.trim()}`
    : 'Read the current workflow first and propose improvements, or wait for further details before updating and saving it back.'
  return `Please revise the saved DSH workflow "${name}" (scope: ${scopeLabel}, file path: ${path}).

${requirement}

How to do it:
1. Read the full contents of ${path} first. Keep a valid \`/* dsh-workflow\` YAML header (description, whenToUse, args) and plain JS body (only use globals agent, parallel, pipeline, phase, log, args; do not write export const meta; end with a JSON-serializable return).
2. Apply the requested revisions and run it once with the workflow tool using a small sample to verify it passes.
3. Once verified, write the updated workflow back to ${path} or run \`${saveCmd}\` to overwrite it in the same scope (${scope === 'global' ? 'keep global scope with --global' : 'keep it in the project workflows directory'}).
4. Finally summarize what changed, any updated arguments, and the verification result.`
}

export function createReviseMessage({ name, path, scope = 'project', instructions = '', lang }) {
  const trimmed = typeof instructions === 'string' ? instructions.trim() : ''
  const language = trimmed !== '' && hasChinese(trimmed)
    ? 'zh'
    : (normalizeLang(lang) ?? (trimmed !== '' ? briefLang(trimmed) : 'en'))
  const text = (language === 'zh' ? REVISE_ZH : REVISE_EN)({ name, path, scope, instructions: trimmed })
  return userMessage(text)
}

/**
 * ZCode-faithful prompt for AI-assisted promotion from project scope to global scope (`POST /promote` with `mode: 'ai'`).
 */
export const PROMOTE_ZH = ({ name, path }) => [
  `请把已保存的项目工作流「${name}」（${path}）提升为全局工作流。全局工作流对所有项目可见、在任何项目里都能运行，所以它不能依赖本仓库的任何东西。请按下面的步骤做：`,
  '1. 读取这个文件，理解它的结构（有哪些阶段、子代理、执行顺序和交接关系）。',
  '2. 找出所有引用本仓库的地方：具体路径、命令、目录结构、命名约定、分支名等。',
  '3. 把它们抽成 `args` 声明（带说明与合理默认值），或改成不依赖项目的中性表述；保持原有流程结构不变。',
  `4. 用 workflow 工具以小样本试跑验证，确认跑通后使用 \`/workflow save ${name} --global --force\`（或保存到全局目录，保持 scope 为 global）。名字可以沿用，也可以取一个更贴切的名字。不要改动原来的项目工作流文件 ${path}。`,
  '5. 最后用几句话总结你概括了什么、哪些点被抽成了参数。',
  '如果这个工作流本质上就绑定在这个项目上、无法有意义地概括，请说明原因并停下，不要保存。',
].join('\n')

export const PROMOTE_EN = ({ name, path }) => [
  `Promote the saved project workflow "${name}" (${path}) to a global workflow. Global workflows are visible to every project and can run from any of them, so it must not depend on anything in this repository. Follow these steps:`,
  '1. Read the file and understand its structure (phases, subagents, ordering, and hand-offs).',
  '2. Find everything that refers to this repository: concrete paths, commands, directory layout, naming conventions, branch names, and so on.',
  '3. Lift those into `args` declarations (with descriptions and sensible defaults) or rewrite them in project-neutral terms, keeping the workflow structure intact.',
  `4. Verify with a small sample via the workflow tool, then save it globally using \`/workflow save ${name} --global --force\` (keep global scope). You may keep the name or pick a better one. Do not modify the original project workflow file ${path}.`,
  '5. Finish with a short summary of what you generalized and which points became arguments.',
  'If the workflow is inherently bound to this project and cannot be generalized meaningfully, say why and stop without saving.',
].join('\n')

export function createPromoteMessage({ name, path, lang }) {
  const language = normalizeLang(lang) ?? 'en'
  const text = (language === 'zh' ? PROMOTE_ZH : PROMOTE_EN)({ name, path })
  return userMessage(text)
}
