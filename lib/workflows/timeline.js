/**
 * In-memory run timelines (CONTRACT.md section 4, `GET /timeline`), shaped like ZCode's run panel:
 * phases in order, one node per subagent, the script's `log()` lines.
 *
 * The engine reports every workflow run in the process through six events:
 *   workflow/start (info), workflow/phase (info, title), workflow/log (info, message),
 *   workflow/agent-start (info, agent), workflow/agent-end (info, agent), workflow/end (info, result)
 * with `info = { id, meta }` (dsh-workflow/src/types.ts) and
 * `agent = { seq, label, childId, phase? }` plus `outcome` on the end
 * (dsh-workflow-ptc/src/host.ts, `agentInfo`). The events carry no timestamps, so receipt time is used,
 * and no per-agent result text, so `AgentNode.detail` stays unset.
 *
 * `workflow/start` fires synchronously inside `engine.start()`, before the caller learns the run id,
 * so events are buffered by run id and the timeline is kept only once the runner claims that id.
 * Timelines of runs the plugin did not start (the model's own) are dropped after a grace period.
 *
 * Persistence (section 9.2) is kept out of this module: `onChange` reports every change of a kept
 * timeline to whoever writes it to disk, and `storage.read` is asked when memory has nothing.
 */
import { statusOfStop } from './runs.js'

export const MAX_TIMELINES = 50
export const MAX_LOG_LINES = 200
export const DETAIL_MAX_CHARS = 500
/** An observed but unclaimed timeline (a run the plugin did not start) is dropped after this long. */
export const CLAIM_GRACE_MS = 60_000
const MAX_UNCLAIMED = 20

/** The engine events a timeline is built from. */
export const TIMELINE_EVENTS = ['workflow/start', 'workflow/phase', 'workflow/log', 'workflow/agent-start', 'workflow/agent-end', 'workflow/end']

const iso = (time) => new Date(time).toISOString()

/** `WorkflowAgentEndInfo.outcome` -> `AgentNode.status`; anything unknown counts as failed. */
export function agentStatusOf(outcome) {
  switch (outcome) {
    case 'completed': return 'completed'
    case 'cancelled': return 'cancelled'
    default: return 'failed'
  }
}

/** The first characters of a result or error text (`AgentNode.detail`). */
export function clipDetail(text) {
  if (typeof text !== 'string' || text === '') return undefined
  return text.length > DETAIL_MAX_CHARS ? `${text.slice(0, DETAIL_MAX_CHARS)}…` : text
}

/** Statuses that count as settled for `Phase.settled`: a cancelled member is settled, not failed. */
const SETTLED_STATUSES = new Set(['completed', 'failed', 'cancelled'])

const timeOf = (value) => Date.parse(value)

function emptyTimeline(runId, at, name = '') {
  return { runId, name, status: 'running', startedAt: at, phases: [], agents: [], log: [] }
}

/** Give every phase that is still open the same end time. */
function closePhases(phases, at) {
  return phases.map((phase) => (phase.endedAt === undefined ? { ...phase, endedAt: at } : phase))
}

/**
 * A new phase entry. `rounds` counts how many times this title has been entered by the end of this
 * entry: a title entered for the first time is round 1, a title entered again is one more than the
 * highest round any earlier entry of it reached. So re-entering the open phase (`phase('A')` twice
 * in a row) and opening a later station of the same title both continue the same count.
 * `titleOrdinal` is the station number of this title (1 for the first station, 2 for the next one),
 * which is what the client pairs with `title` to join a card column to a timeline phase; the key
 * itself keeps the `phase-N` format.
 */
function newPhase(phases, title, at) {
  const sameTitle = phases.filter((phase) => phase.title === title)
  return {
    key: `phase-${phases.length + 1}`,
    index: phases.length + 1,
    title,
    startedAt: at,
    rounds: sameTitle.reduce((max, phase) => Math.max(max, phase.rounds ?? 1), 0) + 1,
    titleOrdinal: sameTitle.length + 1,
    agents: [],
  }
}

/**
 * `<label>#<n>`, `n` being how many nodes with that very label the run already has (1-based).
 * The same label used twice is two different subagent instances, so both nodes are kept and get
 * distinct keys; a node keeps its key once made, even when the child id or a late label arrives.
 * An empty label gives `#1`, `#2`, … and the key still stays when the label is filled in later.
 */
function agentKey(timeline, label) {
  const nodes = [...timeline.phases.flatMap((phase) => phase.agents), ...timeline.agents]
  return `${label}#${nodes.filter((node) => node.label === label).length + 1}`
}

/**
 * The window a phase occupied: `[startedAt, endedAt]`, or `[startedAt, now]` while it is still
 * open (`now` = the receipt time of the event being folded). Approximate: the engine reports no
 * causality, so overlap of receipt times is the only notion of "ran at the same time" there is.
 */
function windowOf(phase, nowMs) {
  return [timeOf(phase.startedAt), phase.endedAt === undefined ? nowMs : timeOf(phase.endedAt)]
}

/** Intersection of two phase windows in milliseconds; 0 when they only touch or do not meet. */
function overlapMs(a, b, nowMs) {
  const [aStart, aEnd] = windowOf(a, nowMs)
  const [bStart, bEnd] = windowOf(b, nowMs)
  if ([aStart, aEnd, bStart, bEnd].some((value) => Number.isNaN(value))) return 0
  return Math.min(aEnd, bEnd) - Math.max(aStart, bStart)
}

/** `endedAt - startedAt` once a node is settled; absent (not 0) while it still runs. */
function durationOf(node) {
  if (node.endedAt === undefined || node.startedAt === undefined) return undefined
  const ms = timeOf(node.endedAt) - timeOf(node.startedAt)
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined
}

/** Add `durationMs` to a settled node; returns the same object when there is nothing to change. */
function refineNode(node) {
  const durationMs = durationOf(node)
  if (durationMs === undefined || durationMs === node.durationMs) return node
  return { ...node, durationMs }
}

function sameKeys(a, b) {
  if (a === undefined) return b.length === 0
  return a.length === b.length && a.every((key, index) => key === b[index])
}

/** Derive the per-phase fields; the same object comes back when every field already matches. */
function refinePhase(phase, position, phases, nowMs) {
  const index = position + 1
  const rounds = typeof phase.rounds === 'number' ? phase.rounds : 1
  const observed = phase.agents.length
  const settled = phase.agents.filter((node) => SETTLED_STATUSES.has(node.status)).length
  const parallelWith = phases
    .filter((other, otherPosition) => otherPosition !== position && overlapMs(phase, other, nowMs) > 0)
    .map((other) => other.key)
  const agents = phase.agents.map(refineNode)
  const unchanged = phase.index === index && phase.rounds === rounds && phase.observed === observed
    && phase.settled === settled && sameKeys(phase.parallelWith, parallelWith)
    && agents.every((node, i) => node === phase.agents[i])
  return unchanged ? phase : { ...phase, index, rounds, parallelWith, observed, settled, agents }
}

/**
 * Recompute every derived field in one pass. Pure and idempotent: for the same timeline and event
 * time it gives the same result, and it returns the very same object when nothing changed, so the
 * store can tell a real change from an event that changed nothing.
 */
function refine(timeline, nowMs) {
  const phases = timeline.phases.map((phase, position, all) => refinePhase(phase, position, all, nowMs))
  const agents = timeline.agents.map(refineNode)
  const unchanged = phases.every((phase, i) => phase === timeline.phases[i]) && agents.every((node, i) => node === timeline.agents[i])
  return unchanged ? timeline : { ...timeline, phases, agents }
}

/** Update the node with this `seq` wherever it lives (inside a phase or at the top level). */
function updateNode(timeline, seq, update) {
  for (let p = 0; p < timeline.phases.length; p += 1) {
    const phase = timeline.phases[p]
    const index = phase.agents.findIndex((node) => node.seq === seq)
    if (index < 0) continue
    return { ...timeline, phases: timeline.phases.map((item, i) => (i === p ? { ...item, agents: item.agents.map((node, j) => (j === index ? update(node) : node)) } : item)) }
  }
  if (!timeline.agents.some((node) => node.seq === seq)) return timeline
  return { ...timeline, agents: timeline.agents.map((node) => (node.seq === seq ? update(node) : node)) }
}

/**
 * Fold one engine event into a timeline. Pure: the timeline is never mutated.
 * @param {object|undefined} timeline - the timeline so far, or `undefined` before `workflow/start`.
 * @param {string} name - event name (`workflow/…`).
 * @param {{ id: string, meta?: object }} info - the run identity carried by every event.
 * @param {unknown} extra - the title, the log message, the agent info or the result, per event.
 * @param {number} time - receipt time in epoch milliseconds.
 * @returns the next timeline (the same object when the event changes nothing).
 */
export function applyTimelineEvent(timeline, name, info, extra, time) {
  const runId = String(info?.id)
  const at = iso(time)
  const current = timeline ?? emptyTimeline(runId, at)
  // A settled run is final: any event after `workflow/end` is late (the engine's driver is disposed
  // by then) and must not touch the snapshot, or the dirty snapshot is what the route and the stop
  // logic would read. A duplicate `workflow/end` is a no-op for the same reason.
  if (current.status !== 'running') return current
  const next = foldEvent(current, name, info, extra, at)
  return next === current ? current : refine(next, time)
}

/** The event-specific part of `applyTimelineEvent`; `at` is the receipt time as an ISO string. */
function foldEvent(current, name, info, extra, at) {
  switch (name) {
    case 'workflow/start':
      return { ...current, name: String(info?.meta?.name ?? ''), startedAt: at }

    case 'workflow/phase': {
      const title = String(extra ?? '')
      const last = current.phases.at(-1)
      // Same title as the phase still open: the script walked the same phase() marker again, so it
      // stays one station and only its round count moves (ZCode: same phase, rounds + 1).
      if (last !== undefined && last.endedAt === undefined && last.title === title) {
        return { ...current, phases: [...current.phases.slice(0, -1), { ...last, rounds: (last.rounds ?? 1) + 1 }] }
      }
      // Any other title opens a new station, closing whatever was still open. A title that had
      // already ended is a back edge: a new phase with its own key, same title, next ordinal.
      const phases = closePhases(current.phases, at)
      return { ...current, phases: [...phases, newPhase(phases, title, at)] }
    }

    case 'workflow/log': {
      const log = [...current.log, { t: at, message: String(extra ?? '') }]
      return { ...current, log: log.length > MAX_LOG_LINES ? log.slice(log.length - MAX_LOG_LINES) : log }
    }

    case 'workflow/agent-start': {
      const agent = extra ?? {}
      const label = String(agent.label ?? '')
      const node = (phaseKey) => ({
        seq: agent.seq,
        key: agentKey(current, label),
        label,
        ...(agent.childId === undefined || agent.childId === null ? {} : { childId: String(agent.childId) }),
        ...(phaseKey === undefined ? {} : { phaseKey }),
        status: 'running',
        startedAt: at,
      })
      // An agent belongs to the phase it names (its `phase` option, else the current phase() title);
      // a phase the script only named in an option gets an entry of its own. Without one it stands alone.
      if (typeof agent.phase !== 'string' || agent.phase === '') return { ...current, agents: [...current.agents, node(undefined)] }
      const phases = [...current.phases]
      let index = -1
      for (let i = phases.length - 1; i >= 0; i -= 1) {
        if (phases[i].title === agent.phase) { index = i; break }
      }
      if (index < 0) {
        phases.push(newPhase(phases, agent.phase, at))
        index = phases.length - 1
      }
      phases[index] = { ...phases[index], agents: [...phases[index].agents, node(phases[index].key)] }
      return { ...current, phases }
    }

    case 'workflow/agent-end': {
      const agent = extra ?? {}
      const detail = clipDetail(agent.error ?? agent.result ?? agent.detail)
      return updateNode(current, agent.seq, (node) => ({
        ...node,
        status: agentStatusOf(agent.outcome),
        endedAt: at,
        ...(node.childId === undefined && agent.childId ? { childId: String(agent.childId) } : {}),
        ...(node.label === '' && agent.label !== undefined ? { label: String(agent.label) } : {}),
        ...(detail === undefined ? {} : { detail }),
      }))
    }

    case 'workflow/end': {
      const status = statusOfStop(extra?.stopReason)
      const stopReason = typeof extra?.stopReason === 'string' && extra.stopReason !== '' ? extra.stopReason : undefined
      const settle = (node) => (node.status === 'running' ? { ...node, status: 'cancelled', endedAt: at } : node)
      return {
        ...current,
        status,
        // The engine's own words; `status` is the four-value fold, `stopReason` keeps the detail.
        ...(stopReason === undefined ? {} : { stopReason }),
        endedAt: at,
        phases: closePhases(current.phases, at).map((phase) => ({ ...phase, agents: phase.agents.map(settle) })),
        agents: current.agents.map(settle),
      }
    }

    default:
      return current
  }
}

/**
 * Timeline store: buffers engine events by run id, keeps the timelines of claimed (plugin-started)
 * runs, at most `max` of the most recent, and forgets unclaimed ones after `graceMs`.
 * @param {object} [options] - `{ now, max, graceMs, setTimer, clearTimer }`, replaceable in tests;
 *   `onChange(runId, timeline, { final })` is called after every change of a kept timeline
 *   (`final` on `workflow/end`); `storage.read(runId)` returns a timeline kept elsewhere, or `undefined`.
 */
export function createTimelineStore({
  now = Date.now, max = MAX_TIMELINES, graceMs = CLAIM_GRACE_MS, setTimer = setTimeout, clearTimer = clearTimeout,
  onChange = () => {}, storage,
} = {}) {
  /** Claimed timelines, in start order (the first key is the oldest). */
  const runs = new Map()
  /** Observed but unclaimed: run id -> `{ timeline, timer }`. */
  const unclaimed = new Map()

  const forgetLater = (key) => setTimer(() => { unclaimed.delete(key) }, graceMs)

  const onEvent = (name, info, extra) => {
    const id = info?.id
    if (id === undefined || id === null) return
    const key = String(id)
    const time = now()
    if (runs.has(key)) {
      const before = runs.get(key)
      const next = applyTimelineEvent(before, name, info, extra, time)
      // An event that changed nothing (a late one, an unknown seq) is not reported: a final
      // snapshot must not be rewritten by it.
      if (next === before) return
      runs.set(key, next)
      onChange(key, next, { final: name === 'workflow/end' })
      return
    }
    const buffered = unclaimed.get(key)
    if (buffered !== undefined) {
      buffered.timeline = applyTimelineEvent(buffered.timeline, name, info, extra, time)
      return
    }
    unclaimed.set(key, { timeline: applyTimelineEvent(undefined, name, info, extra, time), timer: forgetLater(key) })
    unclaimed.get(key).timer?.unref?.()
    while (unclaimed.size > MAX_UNCLAIMED) {
      const oldest = unclaimed.keys().next().value
      clearTimer(unclaimed.get(oldest).timer)
      unclaimed.delete(oldest)
    }
  }

  return {
    onEvent,

    /**
     * Keep the timeline of a run the plugin started. Events already buffered for it are kept;
     * a run whose `workflow/start` was never seen gets an empty timeline so the route can answer.
     */
    claim(runId, { name = '' } = {}) {
      const key = String(runId)
      if (runs.has(key)) return runs.get(key)
      const buffered = unclaimed.get(key)
      let timeline
      if (buffered !== undefined) {
        clearTimer(buffered.timer)
        unclaimed.delete(key)
        timeline = buffered.timeline
      } else {
        timeline = emptyTimeline(key, iso(now()), name)
      }
      runs.set(key, timeline)
      // The oldest timelines go; one still `running` would otherwise stay "running" on disk for
      // ever, so it is settled (cancelled) and written once more before it is forgotten.
      while (runs.size > max) {
        const [evictedId, evicted] = runs.entries().next().value
        runs.delete(evictedId)
        if (evicted.status === 'running') onChange(evictedId, applyTimelineEvent(evicted, 'workflow/end', { id: evictedId }, { stopReason: 'cancelled' }, now()), { final: true })
      }
      onChange(key, timeline, { final: timeline.status !== 'running' })
      return timeline
    },

    /** A copy of the timeline, or `undefined` when the run is unknown, evicted or from before a restart. */
    get(runId) {
      const timeline = runs.get(String(runId))
      return timeline === undefined ? undefined : structuredClone(timeline)
    },

    /** A kept timeline that is no longer in memory (from before a restart), or `undefined`. */
    read(runId) {
      if (typeof storage?.read !== 'function') return undefined
      return storage.read(String(runId))
    },

    size() { return runs.size },
    buffered() { return unclaimed.size },

    dispose() {
      for (const entry of unclaimed.values()) clearTimer(entry.timer)
      unclaimed.clear()
      runs.clear()
    },
  }
}
