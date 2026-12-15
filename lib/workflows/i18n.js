/**
 * User-facing strings of the Host workflow subsystem, Chinese and English.
 *
 * Every text a user can see (command results, route error messages, session titles,
 * the message templates handed to the Agent) lives here. `t(lang, key, params)` is the
 * only way to render them; code identifiers and comments stay English.
 */

export const LANGS = ['zh', 'en']

/** Coerce a BCP 47-ish locale id (or undefined) to one of the supported languages. */
export function normalizeLang(locale) {
  if (typeof locale !== 'string') return undefined
  const base = locale.trim().toLowerCase().split(/[-_]/)[0]
  if (base === 'zh') return 'zh'
  // Every other concrete selection falls back to English; only "nothing at all" is unknown.
  return base === '' ? undefined : 'en'
}

const zh = {
  'cmd.description': '运行已保存的工作流，或用一句需求新建',
  'cmd.hint': '<名字|需求> [参数=值 …]',

  'list.title': '已保存的工作流：',
  'list.empty': '还没有工作流。用 /workflow <需求> 新建一个。',
  'list.project': '项目',
  'list.global': '全局',
  'list.shadowed': '全局，被项目级同名遮蔽',
  'list.invalid': '解析失败',
  'list.usage': '用法：/workflow <名字> [参数=值 …] 运行 · /workflow list 列表 · /workflow delete <名字> 删除 · /workflow save <名字> [--global] [--force] 保存最近一次成功的运行 · /workflow import <绝对路径> 从 ZCode 工作流移植 · /workflow <需求> 新建',

  'ok.started': '已启动工作流 {name}，进度看会话里的运行节点，跑完会在这里汇报。',
  'ok.finished': '工作流 {name} 已跑完（后台运行在设置里是关闭的，所以这次是同步执行的）。结果：\n{result}',
  'ok.deleted': '已删除 {path}',
  'ok.saved': '已把本会话最近一次成功的工作流保存为「{name}」：{path}',
  'ok.overwritten': '（覆盖了原来的同名文件）',
  'ok.handedOff': '已交给 Agent：它会先写成草稿并试跑，你确认后再用 /workflow save <名字> 存为正式工作流',
  'ok.importHandedOff': '已交给 Agent：它会把「{path}」移植成 DSH 工作流的草稿并试跑，你确认后再用 /workflow save <名字> 存为正式工作流',
  'ok.approvalHandoff': '当前模式需要审批，已交给 Agent 在本会话里运行工作流「{name}」：它会用 workflow 工具启动，审批弹出后请你确认，跑完会在这里汇报。',

  'err.notFound': '找不到工作流「{name}」。',
  'err.notFoundHint': '要新建的话，用一句话写出需求，例如 /workflow 帮我写一个审查改动的工作流。',
  'err.invalidHeader': '工作流「{name}」的文件头无法解析：{error}',
  'err.scriptSyntax': '工作流「{name}」的脚本编译不过：{message}',
  'err.nameInvalid': '名字「{name}」不合法：只能用字母、数字、下划线、点号和连字符，以字母或数字开头，不能以点号结尾，最长 64 个字符，且不能是 Windows 的保留设备名（con、nul、aux、com1 这类）。',
  'err.nameRequired': '缺少 name。',
  'err.nameMissing': '缺少名字。用法：/workflow {sub} <名字>',
  'err.usageDelete': '用法：/workflow delete <名字>',
  'err.usageSave': '用法：/workflow save <名字> [--global] [--force]',
  'err.usageImport': '用法：/workflow import <绝对路径>（路径带空格时用双引号括起来），例如 /workflow import "C:\\work\\review.dwf.ts"',
  'err.importPathAbsolute': 'import 的路径必须是绝对路径：{path}',
  'err.noTool': '当前会话的 Agent 模式没有 workflow 工具，请换到 standard 或 cordis 模式再运行。',
  'err.startFailed': '工作流启动失败：{message}',
  'err.exists': '全局已有同名工作流「{name}」。',
  'err.existsProject': '项目里已有同名工作流「{name}」。',
  'err.saveExists': '已经有一个叫「{name}」的工作流：{path}。要覆盖它，请用 /workflow save {name} --force。',
  'err.saveExistsGlobal': '全局已经有一个叫「{name}」的工作流：{path}。要覆盖它，请用 /workflow save {name} --global --force。',
  'err.saveBroken': '生成的文件校验不过，没有保存：{error}',
  'err.forbiddenPath': '路径不合法。',
  'err.escapesDir': '文件指向工作流目录之外（符号链接），不读取',
  'err.cwdAbsolute': 'cwd 必须是绝对路径。',
  'err.cwdMissing': 'cwd 必须是已经存在的目录：{cwd}',
  'err.sessionUnavailable': '当前环境不支持新建会话（没有 sessionController 服务）。',
  'err.sessionCreate': '新建会话失败：{message}',
  'err.sessionCreated': '（会话 {sessionId} 已经建好了）',
  'err.sessionNotFound': '找不到会话 {sessionId}。',
  'err.internal': '内部错误：{message}',
  'err.badRequest': '请求不合法：{message}',
  'err.writeFailed': '写入文件失败：{message}',
  'err.readFailed': '读取文件失败：{message}',
  'err.deleteFailed': '删除文件失败：{message}',
  'err.runIdRequired': '缺少 runId。',
  'err.timelineMissing': '这次运行没有时间线数据：它不是由本插件启动的，或者它的记录已经被清理。',
  'err.stopNotFound': '没有这次运行（{runId}）的运行记录。',
  'err.notRunning': '工作流「{name}」的这次运行已经结束，没有可停的东西。',
  'err.stopUnavailable': '当前环境不支持停止子智能体（没有 remote.subagents 服务）。',
  'stop.nothing': '没有在飞的子智能体可停',
  'stop.jobKillFailed': '取消后台任务失败（{message}），已改为逐个停止子智能体。',
  'stop.killTimedOut': '取消后台任务超时',
  'err.metaRequired': '缺少 meta，或者 meta 不是一个对象。',
  'err.metaDescription': 'meta.description 缺失或为空。',
  'err.metaUnknownKey': 'meta 里有不认识的键 {key}，只认 description、whenToUse、args。',
  'err.metaBroken': '改写后的文件校验不过，没有保存，文件保持原样：{error}',
  'err.metaRestoreFailed': '恢复原内容后文件仍然校验不过：{path}',
  'err.metaBlockEnd': '{field} 里不能出现 */（块注释无法转义）。',
  'err.metaTooLong': 'description 太长了：去掉首尾空白后，渲染成一行不能超过 {max} 个字符。',
  'err.metaLineTooLong': '{field} 太长了：渲染成一行不能超过 {max} 个字符。',
  'err.metaTooLarge': '改写后的文件头超过了 64 KiB 的上限。',
  'err.saveExistsCase': '目标目录里已有一个只有大小写不同的文件：{path}。请改用相同的大小写，或先把它改名或删除。',
  'err.saveUnavailable': '没能从会话记录里取到脚本，也没有叫「{name}」的草稿。请让 Agent 直接写文件，或在项目草稿目录放一个同名的 {name}.dwf.js。',
  'err.saveFromSessionMissing': '没能从会话记录或请求里取到可保存的工作流脚本。',
  'err.scriptRequired': '需要提供 script，或者提供能取到成功运行记录的 sessionId / runId。',
  'err.contentRequired': 'content 必须是非空字符串。',
  'err.contentTooLarge': '文件内容太大了，最多 4 MiB。',
  'err.promoteMode': 'mode 只能是 copy 或 ai。',
  'err.runSource': 'source 只能是 hub、chat、rerun 或 command。',
  'err.metaArgsObject': 'meta.args 必须是一个对象（参数名: 字段: 值）。',
  'err.metaArgObject': 'meta.args.{name} 必须是一个对象（字段: 值），不是单个值。',
  'err.metaArgDescription': 'meta.args.{name}.description 必须是字符串。',
  'err.metaWhenToUseString': 'meta.whenToUse 必须是字符串或 null。',
  'err.scopeValue': 'scope 只能是 project 或 global',
  'err.usageList': '用法：/workflow list',
  'err.importPathEmpty': 'import 的路径是空的：请写出文件的绝对路径。',
  'err.saveDraftBroken': '草稿 {path} 的文件头无法解析，没有保存：{error}',
  'err.stopKillFailed': '取消后台任务失败：{message}；也没有可用的子智能体服务或时间线，没能停止这次运行。',
  'import.notFile': '不是一个普通文件',
  'header.blockEnd': '值里出现了 */，会提前结束块注释',
  'ok.savedFromDraft': '（取自同名草稿）',

  'args.missing': '缺少必填参数：{keys}',
  'args.unknown': '未声明的参数：{keys}',
  'args.notObject': '参数必须是一个对象（key=value …）。',
  'args.bad': '参数「{key}」不合法：{reason}',
  'args.notPair': '「{token}」不是 key=value 形式',
  'args.number': '必须是有限数字',
  'args.boolean': '只认 true 或 false',
  'args.json': '不是合法的 JSON',
  'args.type': '需要 {type} 类型的值',
  'args.badDefault': '参数「{name}」的默认值和它声明的类型 {type} 不匹配，已忽略',

  'header.notWorkflow': '文件必须以块注释 /* dsh-workflow 或 /* zcode-workflow 开头',
  'header.unterminated': '块注释没有以 */ 结束',
  'header.tooLarge': '块注释头太长了（最多 64 KiB）',
  'header.lineTooLong': '第 {line} 行太长了（最多 4096 个字符）',
  'header.tabIndent': '第 {line} 行：缩进只能用空格，不能用制表符',
  'header.badLine': '第 {line} 行：无法解析「{text}」',
  'header.inconsistentIndent': '第 {line} 行：缩进和同级不一致',
  'header.tooDeep': '第 {line} 行：嵌套太深，最多三层（args 下只能是 参数名: 字段: 值）',
  'header.descriptionMissing': '缺少 description',
  'header.descriptionEmpty': 'description 不能为空',
  'header.notScalar': '{key} 必须是一个值，不能是列表',
  'header.notMapping': '第 {line} 行：「{key}」是一个值，下面不能再有子项',
  'header.duplicate': '第 {line} 行：键 {key} 重复',
  'header.argsNotMapping': 'args 必须是两层映射（参数名: 字段: 值）',
  'header.argNotMapping': 'args 下的参数「{name}」必须是映射（字段: 值），不是单个值',
  'header.badType': '参数「{name}」的 type 只能是 string、number、boolean、json，现在是「{value}」',
  'header.badRequired': '参数「{name}」的 required 只能是 true 或 false，现在是「{value}」',
  'header.argName': '参数名「{name}」不合法：只能用字母、数字、下划线和连字符，并以字母或下划线开头',
  'header.unknownKey': '忽略了不认识的键 {key}',
  'header.unknownField': '忽略了参数「{name}」里不认识的字段 {field}',
  'header.exportMeta': '脚本里有 export const meta，引擎会拒绝运行；meta 请写在头部的 description / whenToUse 里',

  'runs.interrupted': '运行已中断',

  'import.fileMissing': '找不到文件：{path}',
  'import.fileUnreadable': '读取文件失败：{path}（{message}）',
  'import.tooLarge': '文件太大了，最多 4 MiB：{path}',
  'import.badHeader': '这个文件的头部不是 ZCode 或 DSH 的工作流头，没有交给 Agent：{error}',

  'session.title': '工作流：{name}',
  'session.reviseTitle': '修订工作流：{name}',
  'session.promoteTitle': '提升工作流：{name}',
  'msg.runContext': '运行工作流 {name}，参数：{args}。这条消息是启动后台运行时自动放进来的上下文：运行结束后系统会通知你结果，请把结果汇报给用户。',
  'msg.approvalHandoff': '当前会话的权限模式要求对工作流运行进行审批，所以没法由命令直接启动。请你现在用 workflow 工具运行已保存的工作流「{name}」，照下面的参数原样调用，不要改写脚本：\n- script：用读取工具打开文件 {path}，把它的全部原文一字不改地作为 script 参数；\n- meta：{meta}\n- args：{args}\n- run_in_background: true\n这次调用会弹出审批，由用户决定是否放行。跑完后把结果汇报给用户。',
}

const en = {
  'cmd.description': 'Run a saved workflow, or create one from a request',
  'cmd.hint': '<name|request> [arg=value …]',

  'list.title': 'Saved workflows:',
  'list.empty': 'No workflows yet. Create one with /workflow <request>.',
  'list.project': 'project',
  'list.global': 'global',
  'list.shadowed': 'global, shadowed by the project workflow of the same name',
  'list.invalid': 'failed to parse',
  'list.usage': 'Usage: /workflow <name> [arg=value …] to run · /workflow list · /workflow delete <name> · /workflow save <name> [--global] [--force] saves the last successful run · /workflow import <absolute path> ports a ZCode workflow · /workflow <request> to create',

  'ok.started': 'Workflow {name} started. Follow the run node in this conversation; the result will be reported here when it finishes.',
  'ok.finished': 'Workflow {name} finished (background runs are disabled in the settings, so it ran synchronously). Result:\n{result}',
  'ok.deleted': 'Deleted {path}',
  'ok.saved': 'Saved the last successful workflow of this conversation as "{name}": {path}',
  'ok.overwritten': ' (the existing file of that name was overwritten)',
  'ok.handedOff': 'Handed off to the Agent: it writes a draft and test-runs it first; once you confirm, /workflow save <name> stores it as a workflow',
  'ok.importHandedOff': 'Handed off to the Agent: it ports "{path}" into a DSH workflow draft and test-runs it; once you confirm, /workflow save <name> stores it as a workflow',
  'ok.approvalHandoff': 'The current mode requires approval, so workflow "{name}" was handed to the Agent to run in this conversation: it will start it with the workflow tool, an approval prompt will appear, and the result will be reported here when it finishes.',

  'err.notFound': 'Workflow "{name}" was not found.',
  'err.notFoundHint': 'To create one, describe what you want in a sentence, e.g. /workflow write me a workflow that reviews changes.',
  'err.invalidHeader': 'The header of workflow "{name}" does not parse: {error}',
  'err.scriptSyntax': 'The script of workflow "{name}" does not compile: {message}',
  'err.nameInvalid': '"{name}" is not a valid name: letters, digits, underscores, dots and hyphens only, starting with a letter or digit, not ending with a dot, at most 64 characters, and never a Windows device name (con, nul, aux, com1, …).',
  'err.nameRequired': 'name is required.',
  'err.nameMissing': 'A name is required. Usage: /workflow {sub} <name>',
  'err.usageDelete': 'Usage: /workflow delete <name>',
  'err.usageSave': 'Usage: /workflow save <name> [--global] [--force]',
  'err.usageImport': 'Usage: /workflow import <absolute path> (double-quote it when it has spaces), e.g. /workflow import "C:\\work\\review.dwf.ts"',
  'err.importPathAbsolute': 'The path of import must be absolute: {path}',
  'err.noTool': 'The Agent mode of this conversation has no workflow tool; switch to the standard or cordis mode to run workflows.',
  'err.startFailed': 'The workflow could not start: {message}',
  'err.exists': 'A global workflow named "{name}" already exists.',
  'err.existsProject': 'A project workflow named "{name}" already exists.',
  'err.saveExists': 'A workflow named "{name}" already exists: {path}. Use /workflow save {name} --force to overwrite it.',
  'err.saveExistsGlobal': 'A global workflow named "{name}" already exists: {path}. Use /workflow save {name} --global --force to overwrite it.',
  'err.saveBroken': 'The generated file did not validate and was not saved: {error}',
  'err.forbiddenPath': 'The path is not allowed.',
  'err.escapesDir': 'the file points outside the workflow directory (a symlink) and is not read',
  'err.cwdAbsolute': 'cwd must be an absolute path.',
  'err.cwdMissing': 'cwd must be an existing directory: {cwd}',
  'err.sessionUnavailable': 'This deployment cannot create sessions (no sessionController service).',
  'err.sessionCreate': 'Could not create the session: {message}',
  'err.sessionCreated': ' (session {sessionId} was already created)',
  'err.sessionNotFound': 'Session {sessionId} was not found.',
  'err.internal': 'Internal error: {message}',
  'err.badRequest': 'Invalid request: {message}',
  'err.writeFailed': 'Could not write the file: {message}',
  'err.readFailed': 'Could not read the file: {message}',
  'err.deleteFailed': 'Could not delete the file: {message}',
  'err.runIdRequired': 'runId is required.',
  'err.timelineMissing': 'This run has no timeline data: the plugin did not start it, or its record was cleaned up.',
  'err.stopNotFound': 'There is no run record for run {runId}.',
  'err.notRunning': 'The run of workflow "{name}" has already ended; there is nothing to stop.',
  'err.stopUnavailable': 'This deployment cannot stop subagents (no remote.subagents service).',
  'stop.nothing': 'No subagent is in flight to stop',
  'stop.jobKillFailed': 'Cancelling the background job failed ({message}); the subagents are being stopped one by one instead.',
  'stop.killTimedOut': 'cancelling the background job timed out',
  'err.metaRequired': 'meta is missing or is not an object.',
  'err.metaDescription': 'meta.description is missing or empty.',
  'err.metaUnknownKey': 'meta has the unknown key {key}; only description, whenToUse and args are accepted.',
  'err.metaBroken': 'The rewritten file did not validate and was not saved; the file is unchanged: {error}',
  'err.metaRestoreFailed': 'after restoring the previous content the file still does not validate: {path}',
  'err.metaBlockEnd': '{field} must not contain */ (a block comment cannot escape it).',
  'err.metaTooLong': 'description is too long: once trimmed, it must fit one rendered line of {max} characters.',
  'err.metaLineTooLong': '{field} is too long: it must fit one rendered line of {max} characters.',
  'err.metaTooLarge': 'The rewritten header would exceed the 64 KiB limit.',
  'err.saveExistsCase': 'The target directory already holds a file that differs only in letter case: {path}. Use the exact same casing, or rename or delete it first.',
  'err.saveUnavailable': 'Could not read the script from the conversation log, and there is no draft named "{name}". Ask the Agent to write the file, or put a {name}.dwf.js of that name into the project drafts directory.',
  'err.saveFromSessionMissing': 'Could not obtain a completed workflow script from the session log or request.',
  'err.scriptRequired': 'script or a sessionId/runId with a completed workflow call is required.',
  'err.contentRequired': 'content must be a non-empty string.',
  'err.contentTooLarge': 'The file content is too large; 4 MiB at most.',
  'err.promoteMode': 'mode must be copy or ai.',
  'err.runSource': 'source must be hub, chat, rerun or command.',
  'err.metaArgsObject': 'meta.args must be an object (name: field: value).',
  'err.metaArgObject': 'meta.args.{name} must be an object (field: value), not a single value.',
  'err.metaArgDescription': 'meta.args.{name}.description must be a string.',
  'err.metaWhenToUseString': 'meta.whenToUse must be a string or null.',
  'err.scopeValue': 'scope must be project or global',
  'err.usageList': 'Usage: /workflow list',
  'err.importPathEmpty': 'The import path is empty: give the absolute path of the file.',
  'err.saveDraftBroken': 'The header of draft {path} does not parse and it was not saved: {error}',
  'err.stopKillFailed': 'Cancelling the background job failed: {message}; with no subagent service or timeline to fall back on, the run was not stopped.',
  'import.notFile': 'not a regular file',
  'header.blockEnd': 'a value contains */ and would end the block comment early',
  'ok.savedFromDraft': ' (taken from the draft of that name)',

  'args.missing': 'Missing required argument(s): {keys}',
  'args.unknown': 'Undeclared argument(s): {keys}',
  'args.notObject': 'Arguments must be an object (key=value …).',
  'args.bad': 'Argument "{key}" is invalid: {reason}',
  'args.notPair': '"{token}" is not of the form key=value',
  'args.number': 'must be a finite number',
  'args.boolean': 'only true or false are accepted',
  'args.json': 'not valid JSON',
  'args.type': 'a {type} value is required',
  'args.badDefault': 'the default of argument "{name}" does not match its declared type {type} and was ignored',

  'header.notWorkflow': 'the file must start with the block comment /* dsh-workflow or /* zcode-workflow',
  'header.unterminated': 'the block comment is never closed with */',
  'header.tooLarge': 'the header comment is too long (64 KiB at most)',
  'header.lineTooLong': 'line {line} is too long (4096 characters at most)',
  'header.tabIndent': 'line {line}: indent with spaces only, not tabs',
  'header.badLine': 'line {line}: cannot parse "{text}"',
  'header.inconsistentIndent': 'line {line}: indent differs from the sibling entries',
  'header.tooDeep': 'line {line}: nested too deeply; at most three levels (args may only hold name: field: value)',
  'header.descriptionMissing': 'description is missing',
  'header.descriptionEmpty': 'description must not be empty',
  'header.notScalar': '{key} must be a single value, not a list',
  'header.notMapping': 'line {line}: "{key}" is a single value and cannot have children',
  'header.duplicate': 'line {line}: key {key} is repeated',
  'header.argsNotMapping': 'args must be a two-level mapping (name: field: value)',
  'header.argNotMapping': 'argument "{name}" under args must be a mapping (field: value), not a single value',
  'header.badType': 'the type of argument "{name}" must be string, number, boolean or json, not "{value}"',
  'header.badRequired': 'the required of argument "{name}" must be true or false, not "{value}"',
  'header.argName': 'argument name "{name}" is invalid: letters, digits, underscores and hyphens, starting with a letter or underscore',
  'header.unknownKey': 'ignored the unknown key {key}',
  'header.unknownField': 'ignored the unknown field {field} of argument "{name}"',
  'header.exportMeta': 'the script contains export const meta, which the engine rejects; put meta into the header description / whenToUse',

  'runs.interrupted': 'The run was interrupted',

  'import.fileMissing': 'File not found: {path}',
  'import.fileUnreadable': 'Could not read the file: {path} ({message})',
  'import.tooLarge': 'The file is too large; 4 MiB at most: {path}',
  'import.badHeader': 'The file has no ZCode or DSH workflow header, so nothing was handed to the Agent: {error}',

  'session.title': 'Workflow: {name}',
  'session.reviseTitle': 'Revise: {name}',
  'session.promoteTitle': 'Promote: {name}',
  'msg.runContext': 'Running workflow {name} with arguments: {args}. This message is context inserted automatically when the background run started: the system will notify you of the result when it finishes; report it to the user.',
  'msg.approvalHandoff': 'The permission mode of this conversation requires approval for a workflow run, so it could not be started directly. Please run the saved workflow "{name}" now with the workflow tool, exactly as follows and without rewriting the script:\n- script: open the file {path} with your read tool and pass its complete text verbatim as the script argument;\n- meta: {meta}\n- args: {args}\n- run_in_background: true\nThe call will raise an approval prompt for the user to decide. When the run finishes, report its result to the user.',
}

const DICTS = { zh, en }

/**
 * Render one string.
 * @param {string} lang - `zh` or `en`; anything else falls back to English.
 * @param {string} key - dictionary key.
 * @param {Record<string, unknown>} [params] - replaced in `{name}` placeholders.
 */
export function t(lang, key, params = {}) {
  const dict = DICTS[lang] ?? en
  const text = dict[key] ?? en[key]
  if (text === undefined) return key
  return text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
}

/** Bind a language to a `t(key, params)` function. */
export function bindT(lang) {
  return (key, params) => t(lang, key, params)
}

/** Every key of the Chinese dictionary, for parity tests. */
export function keys() {
  return Object.keys(zh)
}

export const dictionaries = DICTS
