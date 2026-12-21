/**
 * The `/workflow` command handler (CONTRACT.md section 3).
 *
 * The handler never waits for a run: `run` starts a background job and returns at once,
 * `create` queues a message for the Agent and returns at once. Everything is local and
 * synchronous except the `tools.execute` round trip, so the handler stays short.
 * Whatever is thrown inside ends as `{ kind: 'error' }`, never as a rejected handler.
 */
import fs from 'node:fs'
import path from 'node:path'
import { formatArgs, resolveArgTokens } from './args.js'
import { composeWorkflowFile, parseHeader, readWorkflowFile, stripOptionalHeader } from './header.js'
import { bindT } from './i18n.js'
import { createImportMessage, createWorkflowMessage } from './messages.js'
import { inferArgSpecs, lastSuccessfulWorkflowCall } from './savelog.js'
import { assertValidName } from './store.js'
import { parseInput } from './grammar.js'
import { DwfError, describeError, warn } from './errors.js'
import { sessionCwd } from './sessions.js'

const success = (text) => ({ kind: 'success', text })
const error = (text) => ({ kind: 'error', text })

/** Text of `/workflow list`: project first, then global, each with its one-line description, then the usage. */
export function renderList({ items }, t) {
  if (items.length === 0) return t('list.empty')
  const lines = [t('list.title')]
  for (const item of items) {
    const tag = item.shadowed ? t('list.shadowed') : t(item.scope === 'project' ? 'list.project' : 'list.global')
    const text = item.valid ? item.description : `${t('list.invalid')}：${item.error}`
    lines.push(`- ${item.name} — ${text}  [${tag}]`)
  }
  lines.push(t('list.usage'))
  return lines.join('\n')
}

/** Whether a workflow of that name is in the way in `scope`, with the message that says how to overwrite. */
function targetExists({ store, cwd, name, scope = 'project', force, t }) {
  const existing = store.list(cwd).items.find((item) => item.scope === scope && item.name === name)
  if (existing !== undefined && !force) {
    const key = scope === 'global' ? 'err.saveExistsGlobal' : 'err.saveExists'
    return { ok: false, code: 'exists', message: t(key, { name, path: existing.path }) }
  }
  return undefined
}

/**
 * Write the last successful workflow call to `<name>.dwf.js` in the target scope (`project` or `global`).
 * An existing workflow in that scope is refused unless `force`; the rendered file is parsed back
 * before it is written, so a file that would be broken is never saved.
 * @returns {{ ok: true, path: string, overwritten: boolean } | { ok: false, code: string, message: string }}
 */
export function saveWorkflowFile({ store, cwd, name, call, force = false, scope = 'project', t }) {
  assertValidName(name, t)
  const refused = targetExists({ store, cwd, name, scope, force, t })
  if (refused !== undefined) return refused
  const existing = store.list(cwd).items.find((item) => item.scope === scope && item.name === name)
  const stripped = stripOptionalHeader(call.script, t)
  if (!stripped.ok) return { ok: false, code: 'invalid_workflow', message: t('err.invalidHeader', { name, error: stripped.error }) }
  const callMeta = call.meta ?? {}
  const inferredArgs = inferArgSpecs(call.args)
  const header = {
    description: typeof callMeta.description === 'string' && callMeta.description.trim() !== ''
      ? callMeta.description
      : (stripped.meta.description || name),
    ...(typeof callMeta.whenToUse === 'string' && callMeta.whenToUse !== ''
      ? { whenToUse: callMeta.whenToUse }
      : (stripped.meta.whenToUse !== undefined ? { whenToUse: stripped.meta.whenToUse } : {})),
    args: Object.keys(inferredArgs).length > 0 ? inferredArgs : (stripped.meta.args ?? {}),
  }
  const source = composeWorkflowFile(header, stripped.body)
  const check = parseHeader(source, t)
  if (!check.ok) return { ok: false, code: 'invalid_workflow', message: t('err.saveBroken', { error: check.error }) }
  const info = store.save(cwd, name, source, scope)
  if (!info.valid) return { ok: false, code: 'invalid_workflow', message: t('err.saveBroken', { error: info.error ?? '' }) }
  return { ok: true, path: info.path, overwritten: existing !== undefined }
}

/**
 * Save a draft of that name from the drafts directory (3.3, the fallback when the conversation log
 * has no workflow call). Header and script are taken as written: no type is inferred. The draft
 * itself stays where it is.
 * @returns {{ ok: true, path: string, overwritten: boolean, draft: string } | { ok: false, code: string, message: string } | undefined}
 *   `undefined` when there is no such draft.
 */
export function saveDraftFile({ store, cwd, name, force = false, scope = 'project', t }) {
  assertValidName(name, t)
  const draft = path.join(store.draftsDirFor(cwd), `${name}.dwf.js`)
  let source
  try { source = fs.readFileSync(draft, 'utf8') } catch { return undefined }
  const refused = targetExists({ store, cwd, name, scope, force, t })
  if (refused !== undefined) return refused
  const existedBefore = store.list(cwd).items.some((item) => item.scope === scope && item.name === name)
  const check = parseHeader(source, t)
  if (!check.ok) return { ok: false, code: 'invalid_workflow', message: t('err.saveDraftBroken', { path: draft, error: check.error }) }
  const info = store.save(cwd, name, source, scope)
  if (!info.valid) return { ok: false, code: 'invalid_workflow', message: t('err.saveBroken', { error: info.error ?? '' }) }
  return { ok: true, path: info.path, overwritten: existedBefore, draft }
}

/**
 * Build the command handler.
 * @param {object} deps - `{ ctx, store, runner, lang }`
 */
export function createCommandHandler({ ctx, store, runner, lang }) {
  return async ({ agent, rawInput, signal }) => {
    const tr = bindT(lang.current)
    const cwd = sessionCwd(ctx, agent)
    const parsed = parseInput(rawInput)
    try {
      switch (parsed.kind) {
        case 'list':
          return success(renderList(store.list(cwd), tr))

        case 'run': {
          // Resolve and validate everything before touching the Agent.
          let workflow
          try {
            workflow = store.get(cwd, parsed.name)
          } catch (thrown) {
            if (thrown instanceof DwfError && thrown.code === 'not_found') {
              return error(`${thrown.message}${tr('err.notFoundHint')}`)
            }
            throw thrown
          }
          if (!workflow.valid) return error(tr('err.invalidHeader', { name: parsed.name, error: workflow.error ?? '' }))
          const resolved = resolveArgTokens(workflow.args, parsed.pairs, tr)
          if (!resolved.ok) return error(resolved.errors.join('\n'))
          const outcome = await runner.start({
            agent,
            signal,
            workflow,
            args: resolved.args,
            sessionId: agent.id,
            cwd,
            source: 'command',
            workflowScope: workflow.scope ?? null,
          })
          // Approval needed with no turn open: the Agent runs it instead; the card says so and that is a success.
          if (outcome.handedOff) return success(outcome.message)
          if (!outcome.ok) return error(outcome.message)
          // With background runs disabled the workflow already ran to the end: show its value.
          if (outcome.foreground) return success(tr('ok.finished', { name: parsed.name, result: formatArgs(outcome.result) }))
          return success(tr('ok.started', { name: parsed.name }))
        }

        case 'delete': {
          const { path: removedPath } = store.delete(cwd, parsed.name)
          return success(tr('ok.deleted', { path: removedPath }))
        }

        case 'save': {
          assertValidName(parsed.name, tr)
          const targetScope = parsed.scope ?? 'project'
          // The conversation log first; else a draft of that name; else nothing to save.
          const call = lastSuccessfulWorkflowCall(agent.session?.snapshotEvents?.() ?? [])
          let saved
          if (call !== undefined) saved = saveWorkflowFile({ store, cwd, name: parsed.name, call, force: parsed.force, scope: targetScope, t: tr })
          else {
            saved = saveDraftFile({ store, cwd, name: parsed.name, force: parsed.force, scope: targetScope, t: tr })
            if (saved === undefined) return error(tr('err.saveUnavailable', { name: parsed.name }))
          }
          if (!saved.ok) return error(saved.message)
          const overwritten = saved.draft !== undefined ? tr('ok.savedFromDraft') : (saved.overwritten ? tr('ok.overwritten') : '')
          return success(`${tr('ok.saved', { name: parsed.name, path: saved.path })}${overwritten}`)
        }

        case 'error':
          return error(tr(parsed.code, parsed.params))

        case 'create': {
          const draftsDir = store.draftsDirFor(cwd)
          try { store.ensureDraftsDir(cwd) } catch (thrown) { warn(ctx, `the drafts directory was not created: ${describeError(thrown)}`) }
          agent.followup(createWorkflowMessage(parsed.brief, draftsDir, store.projectDirFor(cwd)))
          return success(tr('ok.handedOff'))
        }

        case 'import': {
          if (!path.isAbsolute(parsed.path)) return error(tr('err.importPathAbsolute', { path: parsed.path }))
          const file = await readWorkflowFile(parsed.path, tr)
          if (!file.ok) return error(file.reason)
          const draftsDir = store.draftsDirFor(cwd)
          try { store.ensureDraftsDir(cwd) } catch (thrown) { warn(ctx, `the drafts directory was not created: ${describeError(thrown)}`) }
          agent.followup(createImportMessage(parsed.path, file.meta, { draftsDir, savedDir: store.projectDirFor(cwd) }, lang.current))
          return success(tr('ok.importHandedOff', { path: parsed.path }))
        }

        default:
          return error(tr('err.internal', { message: `unknown input kind ${String(parsed.kind)}` }))
      }
    } catch (thrown) {
      return error(thrown instanceof DwfError ? thrown.message : tr('err.internal', { message: describeError(thrown) }))
    }
  }
}
