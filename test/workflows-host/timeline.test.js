import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CLAIM_GRACE_MS, MAX_LOG_LINES, MAX_TIMELINES, TIMELINE_EVENTS,
  agentStatusOf, applyTimelineEvent, clipDetail, createTimelineStore,
} from '../../lib/workflows/timeline.js'

const T0 = Date.UTC(2026, 11, 2, 0, 0, 0)
const at = (seconds) => new Date(T0 + seconds * 1000).toISOString()
const info = (id = 'run-1', name = 'review') => ({ id, meta: { name, description: 'd' } })
const emit = (timeline, name, extra, seconds = 0, runInfo = info()) => applyTimelineEvent(timeline, name, runInfo, extra, T0 + seconds * 1000)
const started = (seconds = 0) => emit(undefined, 'workflow/start', undefined, seconds)

function fakeTimers() {
  const timers = new Set()
  const delays = []
  return {
    delays,
    setTimer: (fn, delay) => { const timer = { fn, cancelled: false }; timers.add(timer); delays.push(delay); return timer },
    clearTimer: (timer) => { if (timer) { timer.cancelled = true; timers.delete(timer) } },
    fire: () => { for (const timer of [...timers]) { timers.delete(timer); timer.fn() } },
    pending: () => timers.size,
  }
}

test('timeline: a run goes through the six engine events and comes out as a timeline', () => {
  let tl = started(0)
  assert.deepEqual(tl, { runId: 'run-1', name: 'review', status: 'running', startedAt: at(0), phases: [], agents: [], log: [] })
  tl = emit(tl, 'workflow/phase', '审查', 1)
  tl = emit(tl, 'workflow/log', 'starting', 2)
  tl = emit(tl, 'workflow/agent-start', { seq: 1, label: 'reviewer', phase: '审查', childId: 'child-1' }, 3)
  tl = emit(tl, 'workflow/agent-end', { seq: 1, label: 'reviewer', phase: '审查', childId: 'child-1', outcome: 'completed' }, 4)
  tl = emit(tl, 'workflow/phase', '汇总', 5)
  tl = emit(tl, 'workflow/end', { stopReason: 'completed', agentsStarted: 1 }, 6)
  assert.deepEqual(tl, {
    runId: 'run-1',
    name: 'review',
    status: 'completed',
    stopReason: 'completed',
    startedAt: at(0),
    endedAt: at(6),
    phases: [
      {
        key: 'phase-1',
        index: 1,
        title: '审查',
        startedAt: at(1),
        endedAt: at(5),
        rounds: 1,
        titleOrdinal: 1,
        parallelWith: [],
        observed: 1,
        settled: 1,
        agents: [{ seq: 1, key: 'reviewer#1', label: 'reviewer', childId: 'child-1', phaseKey: 'phase-1', status: 'completed', startedAt: at(3), endedAt: at(4), durationMs: 1000 }],
      },
      {
        key: 'phase-2',
        index: 2,
        title: '汇总',
        startedAt: at(5),
        endedAt: at(6),
        rounds: 1,
        titleOrdinal: 1,
        parallelWith: [],
        observed: 0,
        settled: 0,
        agents: [],
      },
    ],
    agents: [],
    log: [{ t: at(2), message: 'starting' }],
  })
})

test('timeline: phases open in order and close when the next one starts or the run ends', () => {
  let tl = started()
  tl = emit(tl, 'workflow/phase', 'A', 1)
  assert.deepEqual(tl.phases, [{
    key: 'phase-1', index: 1, title: 'A', startedAt: at(1), rounds: 1, titleOrdinal: 1, parallelWith: [], observed: 0, settled: 0, agents: [],
  }])
  const again = emit(tl, 'workflow/phase', 'A', 2)
  assert.equal(again.phases.length, 1)
  assert.equal(again.phases[0].key, 'phase-1')
  assert.equal(again.phases[0].rounds, 2)
  tl = emit(again, 'workflow/phase', 'B', 3)
  assert.deepEqual(tl.phases.map((phase) => [phase.key, phase.title, phase.endedAt, phase.rounds]), [
    ['phase-1', 'A', at(3), 2], ['phase-2', 'B', undefined, 1],
  ])
  tl = emit(tl, 'workflow/phase', 'A', 4)
  assert.deepEqual(tl.phases.map((phase) => [phase.key, phase.title, phase.index, phase.rounds, phase.titleOrdinal]), [
    ['phase-1', 'A', 1, 2, 1], ['phase-2', 'B', 2, 1, 1], ['phase-3', 'A', 3, 3, 2],
  ])
  tl = emit(tl, 'workflow/end', { stopReason: 'error', error: 'boom', agentsStarted: 0 }, 9)
  assert.ok(tl.phases.every((phase) => phase.endedAt !== undefined))
  assert.equal(tl.phases[2].endedAt, at(9))
  assert.equal(tl.status, 'failed')
  assert.equal(tl.stopReason, 'error', 'the engine word is kept, the status is the four-value fold')
  assert.equal(tl.endedAt, at(9))
})

test('timeline: an agent joins the phase it names, or stands alone without one', () => {
  let tl = started()
  tl = emit(tl, 'workflow/agent-start', { seq: 1, label: 'free', childId: 'c1' }, 1)
  assert.deepEqual(tl.agents, [{ seq: 1, key: 'free#1', label: 'free', childId: 'c1', status: 'running', startedAt: at(1) }])
  tl = emit(tl, 'workflow/agent-start', { seq: 2, label: 'named', phase: 'later' }, 2)
  assert.deepEqual(tl.phases, [{
    key: 'phase-1',
    index: 1,
    title: 'later',
    startedAt: at(2),
    rounds: 1,
    titleOrdinal: 1,
    parallelWith: [],
    observed: 1,
    settled: 0,
    agents: [{ seq: 2, key: 'named#1', label: 'named', phaseKey: 'phase-1', status: 'running', startedAt: at(2) }],
  }])
  tl = emit(tl, 'workflow/agent-start', { seq: 3, label: 'named too', phase: 'later', childId: 'c3' }, 3)
  assert.deepEqual(tl.phases[0].agents.map((node) => node.seq), [2, 3])
  assert.deepEqual(tl.phases[0].agents.map((node) => node.phaseKey), ['phase-1', 'phase-1'])
  tl = emit(tl, 'workflow/agent-end', { seq: 1, label: 'free', childId: 'c1', outcome: 'failed' }, 4)
  tl = emit(tl, 'workflow/agent-end', { seq: 2, label: 'named', phase: 'later', outcome: 'cancelled' }, 5)
  assert.deepEqual(tl.agents, [{ seq: 1, key: 'free#1', label: 'free', childId: 'c1', status: 'failed', startedAt: at(1), endedAt: at(4), durationMs: 3000 }])
  assert.deepEqual(tl.phases[0].agents.map((node) => [node.seq, node.status, node.endedAt]), [[2, 'cancelled', at(5)], [3, 'running', undefined]])
  assert.equal(emit(tl, 'workflow/agent-end', { seq: 99, outcome: 'completed' }, 6), tl)
  tl = emit(tl, 'workflow/end', { stopReason: 'cancelled', agentsStarted: 3 }, 7)
  assert.deepEqual(tl.phases[0].agents[1], { seq: 3, key: 'named too#1', label: 'named too', childId: 'c3', phaseKey: 'phase-1', status: 'cancelled', startedAt: at(3), endedAt: at(7), durationMs: 4000 })
  assert.equal(tl.status, 'cancelled')
  assert.equal(tl.stopReason, 'cancelled')
})

test('timeline: end events carry no result text, so detail stays unset unless one shows up', () => {
  let tl = started()
  tl = emit(tl, 'workflow/agent-start', { seq: 1, label: 'a' }, 1)
  tl = emit(tl, 'workflow/agent-end', { seq: 1, label: 'a', outcome: 'completed' }, 2)
  assert.equal('detail' in tl.agents[0], false)
  tl = emit(tl, 'workflow/agent-start', { seq: 2, label: '' }, 3)
  tl = emit(tl, 'workflow/agent-end', { seq: 2, label: 'late label', outcome: 'failed', error: 'x'.repeat(600) }, 4)
  assert.equal(tl.agents[1].label, 'late label')
  assert.equal(tl.agents[1].detail.length, 501)
  assert.equal(tl.agents[1].detail.endsWith('…'), true)
  assert.equal(agentStatusOf('completed'), 'completed')
  assert.equal(agentStatusOf('cancelled'), 'cancelled')
  assert.equal(agentStatusOf('failed'), 'failed')
  assert.equal(agentStatusOf('something-else'), 'failed')
  assert.equal(clipDetail(undefined), undefined)
  assert.equal(clipDetail(''), undefined)
})

test('timeline: parallelWith pairs phases whose windows strictly overlap, in both directions', () => {
  let tl = started()
  tl = emit(tl, 'workflow/phase', 'A', 1)
  tl = emit(tl, 'workflow/agent-start', { seq: 1, label: 'x', phase: 'B' }, 2)
  assert.deepEqual(tl.phases.map((phase) => phase.parallelWith), [[], []], 'a phase that just opened has no width yet')
  tl = emit(tl, 'workflow/log', 'later', 4)
  assert.deepEqual(tl.phases.map((phase) => [phase.key, phase.parallelWith]), [['phase-1', ['phase-2']], ['phase-2', ['phase-1']]])
  tl = emit(tl, 'workflow/end', { stopReason: 'completed', agentsStarted: 1 }, 6)
  assert.deepEqual(tl.phases.map((phase) => phase.parallelWith), [['phase-2'], ['phase-1']])
  let next = started()
  next = emit(next, 'workflow/phase', 'P', 1)
  next = emit(next, 'workflow/phase', 'Q', 2)
  assert.deepEqual(next.phases.map((phase) => phase.parallelWith), [[], []])
})

test('timeline: observed and settled count the members of a phase', () => {
  let tl = started()
  tl = emit(tl, 'workflow/phase', 'S', 1)
  tl = emit(tl, 'workflow/agent-start', { seq: 1, label: 'a', phase: 'S' }, 2)
  tl = emit(tl, 'workflow/agent-start', { seq: 2, label: 'b', phase: 'S' }, 3)
  assert.deepEqual(tl.phases.map((phase) => [phase.observed, phase.settled]), [[2, 0]])
  tl = emit(tl, 'workflow/agent-end', { seq: 1, label: 'a', outcome: 'completed' }, 4)
  assert.deepEqual(tl.phases.map((phase) => [phase.observed, phase.settled]), [[2, 1]])
  tl = emit(tl, 'workflow/agent-start', { seq: 3, label: 'free' }, 5)
  tl = emit(tl, 'workflow/end', { stopReason: 'completed', agentsStarted: 2 }, 6)
  assert.deepEqual(tl.phases.map((phase) => [phase.observed, phase.settled]), [[2, 2]])
  assert.deepEqual(tl.agents.map((node) => [node.key, node.status, node.durationMs]), [['free#1', 'cancelled', 1000]])
})

test('timeline: agent keys are one per label occurrence and survive child ids and late labels', () => {
  let tl = started()
  tl = emit(tl, 'workflow/phase', 'P', 1)
  tl = emit(tl, 'workflow/agent-start', { seq: 1, label: 'worker' }, 2)
  tl = emit(tl, 'workflow/agent-start', { seq: 2, label: 'worker', phase: 'P', childId: 'c2' }, 3)
  tl = emit(tl, 'workflow/agent-start', { seq: 3, label: 'worker' }, 4)
  assert.deepEqual(tl.agents.map((node) => node.key), ['worker#1', 'worker#3'])
  assert.deepEqual(tl.phases[0].agents.map((node) => node.key), ['worker#2'])
  assert.equal(tl.phases[0].agents[0].phaseKey, 'phase-1', 'the phase an agent was born in is its phaseKey')
  tl = emit(tl, 'workflow/agent-end', { seq: 1, label: 'worker', childId: 'c1', outcome: 'completed' }, 5)
  assert.deepEqual([tl.agents[0].key, tl.agents[0].childId], ['worker#1', 'c1'])
  tl = emit(tl, 'workflow/agent-start', { seq: 4, label: '' }, 6)
  assert.equal(tl.agents[2].key, '#1')
  tl = emit(tl, 'workflow/agent-end', { seq: 4, label: 'late', outcome: 'completed' }, 7)
  assert.deepEqual([tl.agents[2].key, tl.agents[2].label], ['#1', 'late'])
})

test('timeline: durationMs appears only once a node is settled, and a real zero is kept', () => {
  let tl = started()
  tl = emit(tl, 'workflow/phase', 'P', 1)
  tl = emit(tl, 'workflow/agent-start', { seq: 1, label: 'd' }, 2)
  assert.equal('durationMs' in tl.agents[0], false, 'a running node carries no duration')
  tl = emit(tl, 'workflow/agent-end', { seq: 1, label: 'd', outcome: 'completed' }, 5)
  assert.equal(tl.agents[0].durationMs, 3000)
  tl = emit(tl, 'workflow/agent-start', { seq: 2, label: 'z' }, 8)
  tl = emit(tl, 'workflow/agent-end', { seq: 2, label: 'z', outcome: 'failed' }, 8)
  assert.equal('durationMs' in tl.agents[1], true)
  assert.equal(tl.agents[1].durationMs, 0)
})

test('timeline: events arriving after workflow/end never touch the settled snapshot', () => {
  let tl = started()
  tl = emit(tl, 'workflow/phase', 'P', 1)
  tl = emit(tl, 'workflow/agent-start', { seq: 1, label: 'a' }, 2)
  tl = emit(tl, 'workflow/end', { stopReason: 'completed', agentsStarted: 1 }, 3)
  assert.equal(emit(tl, 'workflow/log', 'late', 10), tl)
  assert.equal(emit(tl, 'workflow/phase', 'after', 10), tl)
  assert.equal(emit(tl, 'workflow/agent-start', { seq: 9, label: 'late' }, 10), tl)
  assert.equal(emit(tl, 'workflow/agent-end', { seq: 9, outcome: 'completed' }, 10), tl)
  assert.equal(emit(tl, 'workflow/end', { stopReason: 'error' }, 10), tl)
  assert.equal(tl.log.length, 0)
  assert.equal(tl.status, 'completed')
  assert.equal(tl.stopReason, 'completed')
})

test('timeline: the log keeps the newest lines only', () => {
  let tl = started()
  for (let i = 0; i < MAX_LOG_LINES + 20; i += 1) tl = emit(tl, 'workflow/log', `line ${i}`, i + 1)
  assert.equal(tl.log.length, MAX_LOG_LINES)
  assert.equal(tl.log[0].message, 'line 20')
  assert.equal(tl.log.at(-1).message, `line ${MAX_LOG_LINES + 19}`)
  assert.equal(tl.log.at(-1).t, at(MAX_LOG_LINES + 20))
})

test('timeline: events that arrive before workflow/start are buffered, and nothing is mutated', () => {
  const first = emit(undefined, 'workflow/log', 'early', 1)
  assert.equal(first.runId, 'run-1')
  assert.equal(first.name, '')
  const frozen = Object.freeze(started())
  const next = emit(frozen, 'workflow/phase', 'A', 1)
  assert.equal(frozen.phases.length, 0)
  assert.equal(next.phases.length, 1)
  assert.deepEqual(emit(frozen, 'something/else', 1, 1), frozen)
  const late = emit(first, 'workflow/start', undefined, 2)
  assert.equal(late.name, 'review')
  assert.equal(late.log.length, 1)
})

test('timeline: the store buffers every run, keeps claimed ones and forgets the rest', () => {
  const timers = fakeTimers()
  let clock = T0
  const store = createTimelineStore({ now: () => clock, setTimer: timers.setTimer, clearTimer: timers.clearTimer })
  store.onEvent('workflow/start', info('model-run', 'theirs'), undefined)
  store.onEvent('workflow/log', info('model-run', 'theirs'), 'not ours')
  assert.equal(store.buffered(), 1)
  assert.equal(store.get('model-run'), undefined)
  assert.deepEqual(timers.delays, [CLAIM_GRACE_MS])
  store.onEvent('workflow/start', info('ours', 'echo'), undefined)
  store.onEvent('workflow/log', info('ours', 'echo'), 'echo run')
  assert.equal(store.get('ours'), undefined)
  store.claim('ours', { name: 'echo' })
  assert.equal(store.size(), 1)
  assert.equal(store.buffered(), 1)
  const tl = store.get('ours')
  assert.equal(tl.name, 'echo')
  assert.deepEqual(tl.log, [{ t: at(0), message: 'echo run' }])
  clock = T0 + 1000
  store.onEvent('workflow/end', info('ours', 'echo'), { stopReason: 'completed', agentsStarted: 0 })
  assert.equal(store.get('ours').status, 'completed')
  assert.equal(store.get('ours').endedAt, at(1))
  tl.log.push('forged')
  assert.equal(store.get('ours').log.length, 1)
  timers.fire()
  assert.equal(store.buffered(), 0)
  assert.equal(store.size(), 1)
})

test('timeline: a run whose start was never seen still gets a timeline, and only the newest are kept', () => {
  const timers = fakeTimers()
  const store = createTimelineStore({ now: () => T0, max: 3, setTimer: timers.setTimer, clearTimer: timers.clearTimer })
  const claimed = store.claim('unseen', { name: 'quiet' })
  assert.deepEqual(claimed, { runId: 'unseen', name: 'quiet', status: 'running', startedAt: at(0), phases: [], agents: [], log: [] })
  store.onEvent('workflow/log', info('unseen', 'quiet'), 'late event')
  assert.equal(store.get('unseen').log.length, 1)
  for (const id of ['b', 'c', 'd']) store.claim(id)
  assert.equal(store.size(), 3)
  assert.equal(store.get('unseen'), undefined)
  assert.deepEqual(['b', 'c', 'd'].map((id) => store.get(id)?.runId), ['b', 'c', 'd'])
  store.onEvent('workflow/log', info('d', ''), 'one')
  store.claim('d')
  assert.equal(store.get('d').log.length, 1)
  for (let i = 0; i < 25; i += 1) store.onEvent('workflow/start', info(`m${i}`, ''), undefined)
  assert.equal(store.buffered(), 20)
  assert.equal(timers.delays.length, 25)
  store.dispose()
  assert.equal(store.buffered(), 0)
  assert.equal(store.size(), 0)
  assert.equal(timers.pending(), 0)
  assert.equal(MAX_TIMELINES, 50)
  assert.deepEqual(TIMELINE_EVENTS, ['workflow/start', 'workflow/phase', 'workflow/log', 'workflow/agent-start', 'workflow/agent-end', 'workflow/end'])
})
