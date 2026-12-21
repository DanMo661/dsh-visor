// ZCode 工作流模块测试套件：
// 1) 纯 Node vm 单元测试（__workflowLogic：draft 扫描、titleOrdinal 分桶、cancelled 中性态、并行与回环弧线、子会话 token 聚合、命名校验）；
// 2) 无头 Chrome/Edge CDP 集成测试（WorkflowRunCard、一键 Save 气泡、WorkflowToolView 折叠、ActivityCapsule→WorkflowDirectory→RunTimelineDrawer、WorkflowsPage 中心）。
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { open, check, summary, sleep, finish } = require('./cdp.cjs');

const CLIENT_SOURCE = process.env.ZUI_CLIENT || path.join(__dirname, '..', 'client.js');

function runPureWorkflowLogicChecks() {
  const code = fs.readFileSync(CLIENT_SOURCE, 'utf8');
  let definition;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(value) {
          definition = value;
        },
      },
    },
  };
  vm.runInNewContext(code, sandbox, { filename: 'client.js' });

  const reactStub = {
    createElement() { return null; },
    Component: class {},
    useState() { return [null, () => {}]; },
    useRef() { return { current: null }; },
    useEffect() {},
    useLayoutEffect() {},
    useMemo(fn) { return fn(); },
    useCallback(fn) { return fn; },
    useSyncExternalStore() { return null; },
  };
  const plugin = definition.factory((name) => {
    if (name === 'react') return reactStub;
    if (name === 'react-dom') return { createPortal() { return null; } };
    throw new Error('unexpected require: ' + name);
  });
  const wf = plugin.__workflowLogic;
  check('plugin exports __workflowLogic for pure workflow unit verification', Boolean(wf));

  // 1. scanWorkflowDraft: streaming partial JSON + complete JSON + phase() + agent({ label })
  const partialJson = '{"meta":{"name":"stream-flow","description":"Scanning repo"},"script":"phase(\'Scan\');\\nagent({ label: \'reader\' });\\nphase(\'Verify';
  const partial = wf.scanWorkflowDraft(partialJson);
  check(
    'scanWorkflowDraft parses streaming partial JSON and trailing unclosed phase()',
    partial.name === 'stream-flow'
      && partial.description === 'Scanning repo'
      && partial.phases.length === 2
      && partial.phases[0].title === 'Scan'
      && partial.phases[0].agents.join() === 'reader'
      && partial.phases[1].title === 'Verify'
      && partial.agents.join() === 'reader',
    partial,
  );

  const completeJson = JSON.stringify({
    meta: { name: 'full-flow', description: 'Complete workflow' },
    script: 'phase(\'Collect\');\nagent("fetcher");\nphase("Analyze");\nagent({ label: "reviewer" });',
  });
  const complete = wf.scanWorkflowDraft(completeJson);
  check(
    'scanWorkflowDraft parses complete JSON with single/double-quoted phase() and agent({ label })',
    complete.name === 'full-flow'
      && complete.phases.length === 2
      && complete.phases[0].title === 'Collect'
      && complete.phases[0].agents.join() === 'fetcher'
      && complete.phases[1].title === 'Analyze'
      && complete.phases[1].agents.join() === 'reviewer'
      && complete.agents.join() === 'fetcher,reviewer',
    complete,
  );

  // 2. cardPhases: Bug 1 regression — re-entered phase with titleOrdinal 1 & 2 produces 2 distinct columns (never merged)
  const timelinePhases = [
    { key: 'phase-1', title: 'Review', titleOrdinal: 1, startedAt: '2026-12-15T01:00:00Z', endedAt: '2026-12-15T01:01:00Z', agents: [{ seq: 1, label: 'a1', childId: 'c1', status: 'completed' }] },
    { key: 'phase-2', title: 'Fix', titleOrdinal: 1, startedAt: '2026-12-15T01:01:00Z', endedAt: '2026-12-15T01:02:00Z', agents: [{ seq: 2, label: 'a2', childId: 'c2', status: 'completed' }] },
    { key: 'phase-3', title: 'Review', titleOrdinal: 2, startedAt: '2026-12-15T01:02:00Z', endedAt: '2026-12-15T01:03:00Z', agents: [{ seq: 3, label: 'a3', childId: 'c3', status: 'completed' }] },
  ];
  const nodePhases = [
    { phase: 'Review', titleOrdinal: 1, members: [{ seq: 1, label: 'a1', childId: 'c1', status: 'completed' }] },
    { phase: 'Fix', titleOrdinal: 1, members: [{ seq: 2, label: 'a2', childId: 'c2', status: 'completed' }] },
    { phase: 'Review', titleOrdinal: 2, members: [{ seq: 3, label: 'a3', childId: 'c3', status: 'completed' }] },
  ];
  const phases = wf.cardPhases(nodePhases, timelinePhases, [], { status: 'completed' });
  check(
    'cardPhases keeps re-entered phase titleOrdinal 1 and 2 as distinct columns (Bug 1 regression)',
    phases.length === 3
      && phases[0].key === 'p:Review#1' && phases[0].titleOrdinal === 1 && phases[0].members.length === 1
      && phases[1].key === 'p:Fix#1' && phases[1].titleOrdinal === 1
      && phases[2].key === 'p:Review#2' && phases[2].titleOrdinal === 2 && phases[2].members.length === 1,
    phases.map((p) => ({ key: p.key, title: p.title, ord: p.titleOrdinal, members: p.members.length })),
  );

  // Also without explicit titleOrdinal on nodePhases, repeated title increments seen ordinal cleanly
  const nodeOnlyPhases = wf.cardPhases(
    [
      { phase: 'Draft', members: [{ seq: 1, label: 'd1', status: 'completed' }] },
      { phase: 'Draft', members: [{ seq: 2, label: 'd2', status: 'completed' }] },
    ],
    [],
    [],
    { status: 'completed' },
  );
  check(
    'cardPhases separates repeated nodePhases with same title even when titleOrdinal is omitted',
    nodeOnlyPhases.length === 2 && nodeOnlyPhases[0].titleOrdinal === 1 && nodeOnlyPhases[1].titleOrdinal === 2,
    nodeOnlyPhases.map((p) => p.key),
  );

  // 3. cardIsFailed & cardIsCancelled: Bug 2 regression — neutral cancelled / interrupted / stopped vs failed
  check(
    'cardIsFailed & cardIsCancelled treat failed as error and cancelled/interrupted/stopped as neutral (Bug 2 regression)',
    wf.cardIsFailed('failed') === true
      && wf.cardIsFailed('cancelled') === false
      && wf.cardIsFailed('interrupted') === false
      && wf.cardIsFailed('stopped') === false
      && wf.cardIsFailed('completed') === false
      && wf.cardIsCancelled('cancelled') === true
      && wf.cardIsCancelled('interrupted') === true
      && wf.cardIsCancelled('stopped') === true
      && wf.cardIsCancelled('failed') === false
      && wf.cardIsCancelled('completed') === false
      && wf.cardIsCancelled('running') === false,
  );

  // 4. cardArcs, assignArcLanes, arcTerminalOffsets, arcGeometry: Bug 3 regression
  const arcInputPhases = [
    { title: 'Review', timelineKey: 'phase-1', parallel: new Set(['phase-2']), status: 'completed' },
    { title: 'Lint', timelineKey: 'phase-2', parallel: new Set(['phase-1']), status: 'completed' },
    { title: 'Review', timelineKey: 'phase-3', parallel: new Set(), status: 'completed' },
  ];
  const arcs = wf.cardArcs(arcInputPhases);
  const laned = wf.assignArcLanes(arcs);
  const offsets = wf.arcTerminalOffsets(laned);
  const layout = wf.timelineLayout({ stations: arcInputPhases, arcs: laned });
  const geoms = laned.map((arc, idx) => wf.arcGeometry(arc, layout, 0, offsets[idx]));
  const svgPathOk = (d) => typeof d === 'string' && /^M-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?V.*Q.*H.*Q.*V-?\d+(?:\.\d+)?$/.test(d) && !d.includes('NaN') && !d.includes('undefined');
  check(
    'cardArcs produces parallel and re-entry arcs with non-overlapping lanes and valid SVG paths (Bug 3 regression)',
    arcs.length === 2
      && arcs.some((a) => a.kind === 'parallel' && a.from === 0 && a.to === 1)
      && arcs.some((a) => a.kind === 'reentry' && a.from === 0 && a.to === 2)
      && laned[0].lane !== laned[1].lane
      && offsets.length === 2
      && geoms.every((g) => svgPathOk(g.d)),
    { arcs, laned, offsets, paths: geoms.map((g) => g.d) },
  );

  // 5. aggregateRunTokens: sums deduplicated child session tokenUsage and returns null when unavailable
  const runForTokens = {
    phases: [
      { members: [{ childId: 'c1' }, { childId: 'c2' }] },
      { members: [{ childId: 'c1' }] }, // duplicate childId must not double-count
    ],
    agents: [{ childId: 'c3' }, { childId: 'c2' }],
  };
  const sessionsMock = {
    projectionsBySession: {
      c1: { values: { tokenUsage: { uncachedInputTokens: 1000, cacheReadTokens: 2000, cacheWriteTokens: 500, outputTokens: 500 } } },
    },
    byId: {
      c2: { projectionValues: { tokenUsage: { totalTokens: 6000 } } },
      c3: { usage: { spentTokens: 2500 } },
    },
  };
  const summed = wf.aggregateRunTokens(runForTokens, sessionsMock);
  const unavailable = wf.aggregateRunTokens(runForTokens, {
    projectionsBySession: { c1: { values: { sessionStats: { turns: 1, steps: 2 } } } },
    byId: {},
  });
  check(
    'aggregateRunTokens sums deduplicated child session tokenUsage cleanly and returns null when unavailable',
    summed === 12500 && unavailable === null && wf.aggregateRunTokens(null, sessionsMock) === null,
    { summed, unavailable },
  );

  // 6. isValidWorkflowName & sanitizeWorkflowSlug
  check(
    'isValidWorkflowName accepts ZCode names and rejects traversal / trailing dots / Windows reserved names (including dotted)',
    wf.isValidWorkflowName('My_Flow.v2') === true
      && wf.isValidWorkflowName('code-review') === true
      && wf.isValidWorkflowName('..') === false
      && wf.isValidWorkflowName('.') === false
      && wf.isValidWorkflowName('bad.') === false
      && wf.isValidWorkflowName('.hidden') === false
      && wf.isValidWorkflowName('CON') === false
      && wf.isValidWorkflowName('con.foo') === false
      && wf.isValidWorkflowName('nul') === false
      && wf.isValidWorkflowName('nul.dwf') === false
      && wf.isValidWorkflowName('com1') === false
      && wf.isValidWorkflowName('COM1.v2') === false
      && wf.isValidWorkflowName('lpt9.test') === false,
  );
  check(
    'sanitizeWorkflowSlug normalizes unsafe names cleanly',
    wf.sanitizeWorkflowSlug('  My Flow.v2!! ') === 'my-flow.v2'
      && wf.sanitizeWorkflowSlug('CON') === 'workflow'
      && wf.sanitizeWorkflowSlug('con.foo') === 'workflow'
      && wf.sanitizeWorkflowSlug('..') === 'workflow'
      && wf.sanitizeWorkflowSlug('') === 'workflow',
  );
}

async function runWorkflowCardAndSaveTests(page) {
  const tl = {
    runId: 'run-card-1',
    name: 'Adhoc_Check',
    status: 'cancelled',
    stopReason: 'cancelled',
    startedAt: '2026-12-15T05:00:00.000Z',
    endedAt: '2026-12-15T05:02:05.000Z',
    phases: [
      {
        key: 'phase-1',
        title: 'Review',
        titleOrdinal: 1,
        startedAt: '2026-12-15T05:00:00.000Z',
        endedAt: '2026-12-15T05:00:30.000Z',
        parallelWith: ['phase-2'],
        agents: [{ seq: 1, label: 'scanner', childId: 'ch-1', status: 'completed', startedAt: '2026-12-15T05:00:01.000Z', endedAt: '2026-12-15T05:00:25.000Z' }],
      },
      {
        key: 'phase-2',
        title: 'ParallelCheck',
        titleOrdinal: 1,
        startedAt: '2026-12-15T05:00:10.000Z',
        endedAt: '2026-12-15T05:01:00.000Z',
        parallelWith: ['phase-1'],
        agents: [{ seq: 2, label: 'linter', childId: 'ch-2', status: 'completed', startedAt: '2026-12-15T05:00:12.000Z', endedAt: '2026-12-15T05:00:55.000Z' }],
      },
      {
        key: 'phase-3',
        title: 'Review',
        titleOrdinal: 2,
        startedAt: '2026-12-15T05:01:05.000Z',
        endedAt: '2026-12-15T05:02:05.000Z',
        agents: [{ seq: 3, label: 'verifier', childId: 'ch-3', status: 'cancelled', startedAt: '2026-12-15T05:01:10.000Z', endedAt: '2026-12-15T05:02:05.000Z' }],
      },
    ],
    agents: [],
    log: [{ t: '2026-12-15T05:00:00.000Z', message: 'started' }],
  };

  await page.evaluate(`(() => {
    window.__h.lang = 'zh';
    window.__h.mockSSE(true);
    window.__h.fetch.clear();
    window.__h.fetch.set('/api/dsh-workflows/timeline', { json: ${JSON.stringify(tl)} });
    window.__h.fetch.set('/api/dsh-workflows/get', { status: 404, json: { error: { code: 'not_found', message: 'not found' } } });
    window.__h.fetch.set('/api/dsh-workflows/runs', { json: { items: [] } });
    window.__h.fetch.set('/api/dsh-workflows/check-name', { json: { ok: true, valid: true, exists: true, shadowing: 'hides_global', scope: 'project' } });
    window.__h.fetch.set('/api/dsh-workflows/save-from-session', { json: { ok: true, workflow: { name: 'adhoc_check', scope: 'project', description: 'Adhoc check', shadowing: 'hides_global' } } });
    window.__h.reset({
      sessions: {
        projectionsBySession: {
          'ch-1': { values: { tokenUsage: { totalTokens: 6000 } } },
          'ch-2': { values: { tokenUsage: { uncachedInputTokens: 3000, cacheReadTokens: 1000, outputTokens: 500 } } },
        },
        byId: {
          s1: { cwd: '/repo/demo' },
          'ch-3': { projectionValues: { tokenUsage: { totalTokens: 1500 } } },
        },
      },
    });
    window.__h.wfSpec = {
      cwd: '/repo/demo',
      runNode: {
        id: 'run-card-1',
        key: 'run-card-1',
        kind: 'workflow-run',
        data: {
          name: 'Adhoc_Check',
          status: 'cancelled',
          stopReason: 'cancelled',
          startedAt: '2026-12-15T05:00:00.000Z',
          endedAt: '2026-12-15T05:02:05.000Z',
          phases: [],
          script: 'phase("Review");\\nreturn { ok: true };',
        },
      },
    };
    window.__h.mount('workflows');
  })()`);
  await page.waitFor("document.querySelectorAll('.dwf-rc-col').length === 3");
  await page.evaluate("document.querySelector('.dwf-rc-toggle').click()");
  await sleep(120);

  const card = await page.evaluate(`(() => {
    const rc = document.querySelector('.dwf-rc');
    const cols = Array.from(rc.querySelectorAll('.dwf-rc-col')).map((el) => {
      const lamp = el.querySelector('.dwf-rc-lamp');
      return {
        title: el.querySelector('.dwf-rc-phase-name')?.textContent,
        status: el.dataset.status,
        lampBg: getComputedStyle(lamp).backgroundColor,
        lampBeforeOpacity: getComputedStyle(lamp, '::before').opacity,
      };
    });
    const arcs = Array.from(rc.querySelectorAll('.dwf-rc-arcs .dwf-rc-arc')).map((el) => el.getAttribute('d'));
    const lits = rc.querySelectorAll('.dwf-rc-arcs .dwf-rc-lit').length;
    const avatars = Array.from(rc.querySelectorAll('.dwf-rc-avatar')).map((el) => el.dataset.face);
    const failedChips = rc.querySelectorAll('.dwf-rc-chip-wrap[data-status="failed"]').length;
    const figs = Array.from(rc.querySelectorAll('.dwf-rc-fig')).map((el) => ({
      label: el.querySelector('.dwf-rc-fig-label').textContent,
      value: el.querySelector('.dwf-rc-fig-value').textContent,
    }));
    const statusText = rc.querySelector('.dwf-rc-status')?.textContent;
    const statusBg = getComputedStyle(rc.querySelector('.dwf-rc-status-icon')).backgroundColor;
    return { runStatus: rc.dataset.runStatus, statusText, statusBg, cols, arcs, lits, avatars, failedChips, figs };
  })()`);

  check(
    'WorkflowRunCard renders 3 distinct phase columns for re-entered Review (titleOrdinal 1 & 2)',
    card.cols.length === 3 && card.cols[0].title === 'Review' && card.cols[1].title === 'ParallelCheck' && card.cols[2].title === 'Review',
    card.cols,
  );
  check(
    'WorkflowRunCard renders cancelled state neutrally (no failed X eyes, distinct stopped lamp mark, non-error status)',
    card.runStatus === 'cancelled'
      && card.statusText.includes('已停止')
      && card.statusBg === 'rgba(0, 0, 0, 0)'
      && card.cols[2].status === 'stopped'
      && card.cols[2].lampBg === 'rgba(0, 0, 0, 0)'
      && card.cols[2].lampBeforeOpacity === '1'
      && card.failedChips === 0
      && card.avatars.includes('stopped')
      && !card.avatars.includes('failed'),
    { status: card.runStatus, text: card.statusText, avatars: card.avatars, col2: card.cols[2] },
  );
  check(
    'WorkflowRunCard draws SVG parallel + re-entry arcs and lit rail segments',
    card.arcs.length === 2 && card.arcs.every((d) => d && d.startsWith('M') && !d.includes('NaN')) && card.lits >= 2,
    { arcs: card.arcs, lits: card.lits },
  );
  check(
    'WorkflowRunCard renders settled completion metrics (duration, aggregated child tokens, subagents, phases)',
    card.figs.some((f) => f.value === '2m 5s')
      && card.figs.some((f) => f.value === '12k')
      && card.figs.some((f) => f.value === '3' && f.label === '子智能体')
      && card.figs.some((f) => f.value === '3' && f.label === '阶段'),
    card.figs,
  );

  // 1-Click Post-Run Save Popover
  await page.evaluate("window.__h.calls.fetch.length = 0; document.querySelector('.dwf-rc-save-btn').click()");
  await page.waitFor("Boolean(document.querySelector('.dwf-savePop'))");
  await sleep(320); // Wait past 200ms debounced /check-name

  const popState = await page.evaluate(`(() => {
    const pop = document.querySelector('.dwf-savePop');
    const warn = pop.querySelector('.dwf-saveWarn');
    const notice = pop.querySelector('.dwf-saveNotice');
    const directBtn = pop.querySelector('.dwf-saveFoot .dwf-btn--primary');
    const checks = window.__h.calls.fetch.filter((c) => c.route === '/api/dsh-workflows/check-name');
    return {
      checks: checks.length,
      checkUrl: checks[0]?.url || '',
      hasWarn: Boolean(warn),
      warnText: warn ? warn.textContent : '',
      hasNotice: Boolean(notice),
      noticeText: notice ? notice.textContent : '',
      disabledBeforeForce: directBtn ? directBtn.disabled : null,
    };
  })()`);
  check(
    '1-click Save popover fires debounced /check-name, shows exists warning + shadowing notice, and gates direct save behind overwrite checkbox',
    popState.checks >= 1
      && popState.checkUrl.includes('name=adhoc_check')
      && popState.hasWarn
      && popState.hasNotice
      && popState.disabledBeforeForce === true,
    popState,
  );

  await page.evaluate(`(() => {
    const pop = document.querySelector('.dwf-savePop');
    pop.querySelector('.dwf-saveCheck input[type="checkbox"]').click();
  })()`);
  await sleep(40);
  await page.evaluate(`(() => {
    const pop = document.querySelector('.dwf-savePop');
    pop.querySelector('.dwf-saveFoot .dwf-btn--primary').click();
  })()`);
  await page.waitFor("Boolean(document.querySelector('.dwf-rc-saved-chip'))");

  const saved = await page.evaluate(`(() => {
    const saveCalls = window.__h.calls.fetch.filter((c) => c.route === '/api/dsh-workflows/save-from-session');
    const chip = document.querySelector('.dwf-rc-saved-chip');
    return {
      calls: saveCalls.length,
      method: saveCalls[0]?.method,
      body: saveCalls[0]?.body ? JSON.parse(saveCalls[0].body) : null,
      popOpen: Boolean(document.querySelector('.dwf-savePop')),
      chipText: chip ? chip.textContent : '',
    };
  })()`);
  check(
    'Direct save sends POST /api/dsh-workflows/save-from-session and flips Save button to Saved chip',
    saved.calls === 1
      && saved.method === 'POST'
      && saved.body?.name === 'adhoc_check'
      && saved.body?.force === true
      && saved.body?.runId === 'run-card-1'
      && saved.popOpen === false
      && saved.chipText.includes('已保存'),
    saved,
  );
}

async function runWorkflowToolViewTests(page) {
  await page.evaluate(`(() => {
    window.__h.lang = 'zh';
    window.__h.fetch.clear();
    window.__h.fetch.set('/api/dsh-workflows/timeline', { json: { runId: 'run-tv-1', name: 'deploy-check', status: 'running', phases: [], agents: [], log: [] } });
    window.__h.fetch.set('/api/dsh-workflows/runs', { json: { items: [] } });
    window.__h.fetch.set('/api/dsh-workflows/get', { status: 404, json: { error: { code: 'not_found', message: 'not found' } } });
    window.__h.reset({ sessions: { projectionsBySession: {}, byId: { s1: { cwd: '/repo/demo' } } } });
    window.__h.wfSpec = {
      cwd: '/repo/demo',
      toolPhase: 'preparing',
      toolBlock: {
        argsRaw: '{"meta":{"name":"deploy-check","description":"Check build"},"script":"phase(\\'Lint\\');\\\\nagent({ label: \\'lint-bot\\' });\\\\nphase(\\'Test',
        meta: { runId: 'run-tv-1' },
      },
    };
    window.__h.mount('workflows');
  })()`);
  await page.waitFor("Boolean(document.querySelector('#wf-tool .dwf-tv-card'))");

  const streaming = await page.evaluate(`(() => {
    const card = document.querySelector('#wf-tool .dwf-tv-card');
    const phases = Array.from(card.querySelectorAll('.dwf-tv-phase')).map((el) => el.textContent);
    return {
      title: card.querySelector('.dwf-tv-title')?.textContent,
      phases,
      hasSummary: Boolean(document.querySelector('#wf-tool .dwf-tv-summary')),
    };
  })()`);
  check(
    'WorkflowToolView renders streaming WorkflowDraftCard with detected phase pills',
    !streaming.hasSummary && streaming.title.includes('deploy-check') && streaming.phases.length === 2 && streaming.phases[0].includes('Lint') && streaming.phases[1].includes('Test'),
    streaming,
  );

  // When WorkflowRunCard spawns for the same run, WorkflowToolView collapses immediately to 1-line summary with [Script] toggle
  await page.evaluate(`(() => {
    window.__h.wfSpec = Object.assign({}, window.__h.wfSpec, {
      runNode: {
        id: 'run-tv-1',
        key: 'run-tv-1',
        kind: 'workflow-run',
        data: { name: 'deploy-check', status: 'running', phases: [] },
      },
    });
    window.__h.mount('workflows');
  })()`);
  await page.waitFor("Boolean(document.querySelector('#wf-tool .dwf-tv-summary'))");

  await page.evaluate(`(() => {
    const btns = Array.from(document.querySelectorAll('#wf-tool .dwf-tv-summary button'));
    const scriptBtn = btns.find((b) => b.textContent.includes('脚本'));
    if (scriptBtn) scriptBtn.click();
  })()`);
  await sleep(60);

  const collapsed = await page.evaluate(`(() => {
    const sum = document.querySelector('#wf-tool .dwf-tv-summary');
    const pre = sum ? sum.querySelector('.dwf-tv-script') : null;
    return {
      hasDraftCard: Boolean(document.querySelector('#wf-tool .dwf-tv-card')),
      hasSummary: Boolean(sum),
      title: sum?.querySelector('.dwf-tv-title')?.textContent,
      scriptShown: Boolean(pre),
      scriptText: pre ? pre.textContent : '',
    };
  })()`);
  check(
    'WorkflowToolView collapses to 1-line summary once WorkflowRunCard mounts and toggles Script preview',
    !collapsed.hasDraftCard && collapsed.hasSummary && collapsed.title.includes('deploy-check') && collapsed.scriptShown && collapsed.scriptText.includes('lint-bot'),
    collapsed,
  );
}

async function runDirectoryAndDrawerTests(page) {
  const now = Date.now();
  const tl = {
    runId: 'run-dir-1',
    name: 'Nightly_CI',
    status: 'running',
    startedAt: new Date(now - 10_000).toISOString(),
    phases: [
      {
        key: 'phase-1',
        title: 'Build',
        titleOrdinal: 1,
        startedAt: new Date(now - 9_000).toISOString(),
        agents: [{ seq: 1, label: 'builder', childId: 'child-dir-1', status: 'completed', startedAt: new Date(now - 8_000).toISOString(), endedAt: new Date(now - 2_000).toISOString() }],
      },
    ],
    agents: [],
    log: [{ t: new Date(now - 9_000).toISOString(), message: 'building' }],
  };

  await page.evaluate(`(() => {
    const now = ${now};
    window.__h.lang = 'zh';
    window.__h.fetch.clear();
    window.__h.fetch.set('/api/dsh-workflows/timeline', { json: ${JSON.stringify(tl)} });
    window.__h.fetch.set('/api/dsh-workflows/runs', { json: { items: [{ id: 'rec-1', runId: 'run-dir-1', name: 'Nightly_CI', status: 'running', source: 'hub', workflowScope: 'project', sessionId: 's1', cwd: '/repo/demo', startedAt: new Date(now - 10000).toISOString() }] } });
    window.__h.fetch.set('/api/dsh-workflows/get', { status: 404, json: { error: { code: 'not_found', message: 'not found' } } });
    window.__h.fetch.set('/api/dsh-workflows/stop', { json: { ok: true, runId: 'run-dir-1', mode: 'job', kill: 'requested', interrupted: [], failed: [] } });

    const turns = new Map([[1, { turn: 1, start: { time: now - 30000 }, status: 'open' }]]);
    const nodes = new Map([
      ['u1', { kind: 'user', data: { kind: 'user' }, location: { kind: 'turn', turn: turns.get(1) } }],
      ['wf1', { id: 'run-dir-1', kind: 'workflow-run', data: { runId: 'run-dir-1', name: 'Nightly_CI', status: 'running', phases: [{ phase: 'Build', members: [{ seq: 1, label: 'builder', childId: 'child-dir-1', status: 'completed' }] }] }, location: { kind: 'turn', turn: turns.get(1) } }],
    ]);
    window.__h.reset({
      sessions: { projectionsBySession: { s1: { values: { subagentCatalog: [] } } }, byId: { s1: { cwd: '/repo/demo' } } },
      statuses: new Map([['s1', { running: true }]]),
      conversation: { views: new Map([['chat', { order: ['u1', 'wf1'], nodes, timeline: { turnOrder: [1], turns } }]]) },
    });
    window.__h.wfSpec = { dock: true };
    window.__h.mount('workflows');
  })()`);
  await page.waitFor("Boolean(document.querySelector('#dock .dsc-capsule'))");

  // Open capsule -> WorkflowDirectory
  await page.evaluate("document.querySelector('#dock .dsc-capsule').click()");
  await page.waitFor("Boolean(document.querySelector('.dsc-popover [data-dsc-directory=\"workflows\"]'))");
  await page.evaluate("document.querySelector('.dsc-popover [data-dsc-directory=\"workflows\"]').click()");
  await page.waitFor("Boolean(document.querySelector('.dsc-popover .dwf-dir-manage'))");

  // Click Nightly_CI row to open RunTimelineDrawer
  await page.evaluate(`(() => {
    const hit = Array.from(document.querySelectorAll('.dsc-popover .dsc-item-hit')).find((el) => (el.getAttribute('aria-label') || '').includes('Nightly_CI'));
    if (hit) hit.click();
  })()`);
  await page.waitFor("Boolean(document.querySelector('.dwf-drawer-panel .dwf-timelineSpine'))");
  await sleep(80);

  const drawer = await page.evaluate(`(() => {
    const panel = document.querySelector('.dwf-drawer-panel');
    return {
      provenance: panel.querySelector('.dwf-provenance')?.textContent,
      scope: panel.querySelector('.dwf-tag')?.textContent,
      phases: Array.from(panel.querySelectorAll('.dwf-timelinePhaseTitle')).map((el) => el.textContent),
      pillOpen: panel.querySelector('.dwf-timelinePill')?.dataset.open,
      pillText: panel.querySelector('.dwf-timelineLabel')?.textContent,
    };
  })()`);
  check(
    'WorkflowDirectory row opens right-side RunTimelineDrawer with provenance badge and vertical spine',
    drawer.provenance === '工作流中心' && drawer.scope === '项目' && drawer.phases.join() === 'Build' && drawer.pillOpen === 'true' && drawer.pillText === 'builder',
    drawer,
  );

  // Click subagent pill inside RunTimelineDrawer -> Bug 4 regression: routed to sidebarRight, NOT plain string!
  await page.evaluate("window.__h.calls.session.length = 0; document.querySelector('.dwf-drawer-panel .dwf-timelinePill[data-open=\"true\"]').click()");
  await sleep(60);
  const subCalls = await page.evaluate('window.__h.calls.session');
  check(
    'clicking subagent pill inside RunTimelineDrawer routes to sidebarRight via address object (Bug 4 regression)',
    subCalls.length === 1
      && subCalls[0][0] === 'aside'
      && subCalls[0][1].startsWith('dsh-resource://subagentchat/session/child-dir-1?')
      && subCalls[0][1].includes('parent=s1')
      && subCalls[0][2]?.kind === 'subagentchat',
    subCalls,
  );

  // Inline Stop inside RunTimelineDrawer calls POST /api/dsh-workflows/stop
  await page.evaluate(`(() => {
    window.__h.calls.fetch.length = 0;
    const stopBtn = Array.from(document.querySelectorAll('.dwf-drawer-actions button')).find((b) => b.textContent.includes('停止'));
    if (stopBtn) stopBtn.click();
  })()`);
  await sleep(80);
  const stopCall = await page.evaluate("window.__h.calls.fetch.find((c) => c.route === '/api/dsh-workflows/stop')");
  check(
    'inline Stop button inside RunTimelineDrawer calls POST /api/dsh-workflows/stop',
    Boolean(stopCall) && stopCall.method === 'POST' && JSON.parse(stopCall.body).runId === 'run-dir-1',
    stopCall,
  );

  // Close drawer, reopen WorkflowDirectory, click Manage -> jumps to Workflows Hub
  await page.evaluate("document.querySelector('.dwf-drawer-actions button[aria-label]').click()");
  await sleep(60);
  await page.evaluate("document.querySelector('#dock .dsc-capsule').click()");
  await page.waitFor("Boolean(document.querySelector('.dsc-popover [data-dsc-directory=\"workflows\"]'))");
  await page.evaluate("document.querySelector('.dsc-popover [data-dsc-directory=\"workflows\"]').click()");
  await page.waitFor("Boolean(document.querySelector('.dsc-popover .dwf-dir-manage'))");
  await page.evaluate("window.__h.calls.panel.length = 0; document.querySelector('.dsc-popover .dwf-dir-manage').click()");
  await sleep(60);
  const panels = await page.evaluate('window.__h.calls.panel');
  check(
    'WorkflowDirectory "Manage" jumps to Workflows Hub panel',
    panels.length === 1 && panels[0] === 'schedules',
    panels,
  );
}

async function runWorkflowsHubTests(page) {
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 800, deviceScaleFactor: 1, mobile: false });
  const now = Date.now();
  const listPayload = {
    projectRoot: '/proj/alpha',
    globalRoot: '/home/u/.dsh/workflows',
    items: [
      {
        name: 'Global_Audit',
        scope: 'global',
        description: 'Audit security across project',
        whenToUse: 'Before release',
        args: { env: { type: 'string', default: 'prod' } },
        valid: true,
        updatedAt: new Date(now - 3600_000).toISOString(),
        path: '/home/u/.dsh/workflows/Global_Audit.dwf.js',
      },
      {
        name: 'Zero_Proj',
        scope: 'project',
        description: 'Zero-arg project quick check',
        args: {},
        valid: true,
        updatedAt: new Date(now - 1800_000).toISOString(),
        path: '/proj/alpha/.dsh/workflows/Zero_Proj.dwf.js',
      },
      {
        name: 'Arg_Proj',
        scope: 'project',
        description: 'Multi-arg project workflow',
        args: { a: { type: 'string' }, b: { type: 'string' }, c: { type: 'number' }, d: { type: 'boolean' }, e: { type: 'json' } },
        valid: true,
        updatedAt: new Date(now - 600_000).toISOString(),
        path: '/proj/alpha/.dsh/workflows/Arg_Proj.dwf.js',
      },
    ],
  };
  const runsPayload = {
    items: [
      {
        id: 'hub-run-1',
        runId: 'hub-run-1',
        name: 'Zero_Proj',
        status: 'completed',
        source: 'hub',
        workflowScope: 'project',
        sessionId: 's1',
        cwd: '/proj/alpha',
        args: {},
        startedAt: new Date(now - 120_000).toISOString(),
        endedAt: new Date(now - 105_000).toISOString(),
      },
      {
        id: 'hub-run-2',
        runId: 'hub-run-2',
        name: 'Arg_Proj',
        status: 'completed',
        source: 'rerun',
        workflowScope: 'project',
        sessionId: 's1',
        cwd: '/proj/alpha',
        args: { a: 'src' },
        startedAt: new Date(now - 300_000).toISOString(),
        endedAt: new Date(now - 260_000).toISOString(),
      },
    ],
  };
  const argDetailPayload = {
    ...listPayload.items[2],
    script: 'phase("Inspect");\nreturn { ok: true };',
    shadowed: false,
  };

  await page.evaluate(`(() => {
    window.__h.lang = 'zh';
    window.__h.fetch.clear();
    window.__h.fetch.set('/api/dsh-workflows/list', { json: ${JSON.stringify(listPayload)} });
    window.__h.fetch.set('/api/dsh-workflows/runs', (url) => {
      const u = new URL(url, 'http://dsh.internal');
      const n = u.searchParams.get('name');
      const all = ${JSON.stringify(runsPayload.items)};
      return { json: { items: n ? all.filter((r) => r.name === n) : all } };
    });
    window.__h.fetch.set('/api/dsh-workflows/get', { json: ${JSON.stringify(argDetailPayload)} });
    window.__h.fetch.set('/api/dsh-workflows/run', { json: { ok: true, runId: 'run-new-1', jobId: 'job-1', sessionId: 'sess-new' } });
    window.__h.fetch.set('/api/dsh-workflows/move-to-project', { json: { ok: true, workflow: { name: 'Global_Audit', scope: 'project', description: 'Audit security across project' } } });
    window.__h.fetch.set('/api/dsh-workflows/revise', { json: { ok: true, sessionId: 'sess-rev' } });
    window.__h.fetch.set('/api/dsh-workflows/promote', { json: { ok: true, mode: 'ai', sessionId: 'sess-ai' } });
    window.__h.fetch.set('/api/dsh-workflows/update-meta', { json: { ok: true, warnings: [] } });

    window.__h.reset({
      workspaces: {
        items: [
          { id: 'ws1', path: '/proj/alpha', title: 'alpha', sessionIds: ['s1'] },
          { id: 'ws2', path: '/proj/beta', title: 'beta', sessionIds: [] },
        ],
      },
      sessions: {
        activeId: 's1',
        items: [{ id: 's1', active: true }],
        projectionsBySession: {},
        byId: { s1: { cwd: '/proj/alpha' } },
      },
    });
    window.__h.wfSpec = { hub: true };
    window.__h.mount('workflows');
  })()`);
  await page.waitFor("document.querySelectorAll('.dwf-hub-card').length === 3");

  const hub = await page.evaluate(`(() => {
    const groups = Array.from(document.querySelectorAll('.dwf-hub-group')).map((g) => ({
      head: g.querySelector('.dwf-hub-groupHead').textContent,
      badge: g.querySelector('.dwf-hub-groupBadge')?.textContent || null,
      cols: getComputedStyle(g.querySelector('.dwf-hub-grid')).gridTemplateColumns.trim().split(/\\s+/).length,
      cards: Array.from(g.querySelectorAll('.dwf-hub-cardName')).map((c) => c.textContent),
    }));
    const cards = Array.from(document.querySelectorAll('.dwf-hub-card')).map((c) => ({
      name: c.querySelector('.dwf-hub-cardName').textContent,
      lastRun: c.querySelector('.dwf-lastRun')?.textContent,
      chips: Array.from(c.querySelectorAll('.dwf-hub-argChip')).map((x) => x.textContent),
      more: c.querySelector('.dwf-hub-moreArgs')?.textContent || null,
      moreTitle: c.querySelector('.dwf-hub-moreArgs')?.getAttribute('title') || null,
      hasIconTile: Boolean(c.querySelector('.dwf-hub-cardIcon')),
      projectIcon: Boolean(c.querySelector('.dwf-hub-cardIcon--project')),
      runBorder: parseFloat(getComputedStyle(c.querySelector('.dwf-hub-runBtn')).borderTopWidth) || 0,
      animName: getComputedStyle(c).animationName,
    }));
    return { groups, cards };
  })()`);

  check(
    'WorkflowsPage Hub renders 2-col grouped card grid with Global pinned on top and Project with Current badge below',
    hub.groups.length === 2
      && hub.groups[0].head.includes('全局工作流') && hub.groups[0].cols === 2 && hub.groups[0].cards.join() === 'Global_Audit'
      && hub.groups[1].head.includes('项目工作流') && hub.groups[1].badge === '当前' && hub.groups[1].cols === 2 && hub.groups[1].cards.join() === 'Zero_Proj,Arg_Proj',
    hub.groups,
  );
  const zeroCard = hub.cards.find((c) => c.name === 'Zero_Proj');
  const argCard = hub.cards.find((c) => c.name === 'Arg_Proj');
  check(
    'WorkflowsPage cards show LastRunBadge, icon tile, bordered Run button, entrance animation, and +N overflow tooltip',
    zeroCard.lastRun.includes('已完成') && zeroCard.lastRun.includes('前')
      && zeroCard.hasIconTile && zeroCard.projectIcon && zeroCard.runBorder > 0 && zeroCard.animName === 'dwf-hub-in'
      && argCard.chips.join() === 'a,b,c' && argCard.more === '+2' && argCard.moreTitle === 'd, e',
    { zeroCard, argCard },
  );

  // Reduced-motion media query disables Workflows Hub card entrance animations
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  const rmCardAnim = await page.evaluate("getComputedStyle(document.querySelector('.dwf-hub-card')).animationName");
  await page.send('Emulation.setEmulatedMedia', { features: [] });
  check('prefers-reduced-motion disables Workflows Hub card entrance animation', rmCardAnim === 'none', rmCardAnim);

  // 0-arg project workflow [Run] launches immediately without opening RunDialog
  await page.evaluate(`(() => {
    window.__h.calls.fetch.length = 0;
    const card = Array.from(document.querySelectorAll('.dwf-hub-card')).find((c) => c.querySelector('.dwf-hub-cardName').textContent === 'Zero_Proj');
    card.querySelector('.dwf-hub-cardActions .dwf-btn').click();
  })()`);
  await sleep(100);
  const zeroRun = await page.evaluate(`(() => ({
    dialog: Boolean(document.querySelector('.dwf-dialog')),
    calls: window.__h.calls.fetch.filter((c) => c.route === '/api/dsh-workflows/run').map((c) => JSON.parse(c.body)),
  }))()`);
  check(
    '0-arg project workflow [Run] calls POST /api/dsh-workflows/run immediately without opening RunDialog',
    zeroRun.dialog === false && zeroRun.calls.length === 1 && zeroRun.calls[0].name === 'Zero_Proj' && zeroRun.calls[0].cwd === '/proj/alpha',
    zeroRun,
  );

  // Global workflow [Run] opens RunDialog with "Run in" project selector
  await page.evaluate(`(() => {
    window.__h.calls.fetch.length = 0;
    const card = Array.from(document.querySelectorAll('.dwf-hub-card')).find((c) => c.querySelector('.dwf-hub-cardName').textContent === 'Global_Audit');
    card.querySelector('.dwf-hub-cardActions .dwf-btn').click();
  })()`);
  await page.waitFor("Boolean(document.querySelector('#dwf-run-cwd'))");
  const runDialog = await page.evaluate(`(() => ({
    label: document.querySelector('label[for="dwf-run-cwd"]')?.textContent,
    options: Array.from(document.querySelectorAll('#dwf-run-cwd option')).map((o) => o.value),
  }))()`);
  check(
    'Global workflow [Run] opens RunDialog with Run in project selector',
    runDialog.label === '运行于项目' && runDialog.options.join() === '/proj/alpha,/proj/beta',
    runDialog,
  );
  await page.evaluate(`(() => {
    const sel = document.getElementById('dwf-run-cwd');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, '/proj/beta');
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(40);
  await page.evaluate("document.querySelector('.dwf-dialogFooter .dwf-btn--primary').click()");
  await sleep(80);
  const globalRunCall = await page.evaluate("window.__h.calls.fetch.find((c) => c.route === '/api/dsh-workflows/run')");
  const globalRunBody = globalRunCall && globalRunCall.body ? JSON.parse(globalRunCall.body) : null;
  check(
    'Global workflow RunDialog submits selected Run in workspace and global scope',
    Boolean(globalRunBody) && globalRunBody.name === 'Global_Audit' && globalRunBody.cwd === '/proj/beta' && globalRunBody.scope === 'global' && globalRunBody.args?.env === 'prod',
    globalRunBody,
  );

  // Global card menu: Move to project…
  await page.evaluate(`(() => {
    const card = Array.from(document.querySelectorAll('.dwf-hub-card')).find((c) => c.querySelector('.dwf-hub-cardName').textContent === 'Global_Audit');
    card.querySelector('.dwf-menuBtn').click();
  })()`);
  await page.waitFor("Boolean(document.querySelector('.dwf-menu'))");
  await page.evaluate(`(() => {
    const item = Array.from(document.querySelectorAll('.dwf-menu .dwf-menuItem')).find((b) => b.textContent.includes('移至项目'));
    if (item) item.click();
  })()`);
  await page.waitFor("Boolean(document.querySelector('.dwf-dialog'))");
  await page.evaluate(`(() => {
    window.__h.calls.fetch.length = 0;
    document.querySelector('.dwf-dialogFooter .dwf-btn--primary').click();
  })()`);
  await sleep(80);
  const moveCall = await page.evaluate("window.__h.calls.fetch.find((c) => c.route === '/api/dsh-workflows/move-to-project')");
  check(
    'Global card menu Move to project calls POST /api/dsh-workflows/move-to-project',
    Boolean(moveCall) && moveCall.method === 'POST' && JSON.parse(moveCall.body).name === 'Global_Audit',
    moveCall,
  );

  // Project card menu: Revise in chat + Promote AI mode
  await page.evaluate(`(() => {
    const card = Array.from(document.querySelectorAll('.dwf-hub-card')).find((c) => c.querySelector('.dwf-hub-cardName').textContent === 'Zero_Proj');
    card.querySelector('.dwf-menuBtn').click();
  })()`);
  await page.waitFor("Boolean(document.querySelector('.dwf-menu'))");
  await page.evaluate(`(() => {
    const item = Array.from(document.querySelectorAll('.dwf-menu .dwf-menuItem')).find((b) => b.textContent.includes('在对话里修订'));
    if (item) item.click();
  })()`);
  await page.waitFor("Boolean(document.querySelector('#dwf-revise-form'))");
  await page.evaluate(`(() => {
    window.__h.calls.fetch.length = 0;
    document.querySelector('.dwf-dialogFooter .dwf-btn--primary').click();
  })()`);
  await sleep(80);
  const reviseCall = await page.evaluate("window.__h.calls.fetch.find((c) => c.route === '/api/dsh-workflows/revise')");
  check(
    'Card menu Revise in chat opens ReviseDialog and calls POST /api/dsh-workflows/revise',
    Boolean(reviseCall) && reviseCall.method === 'POST' && JSON.parse(reviseCall.body).name === 'Zero_Proj',
    reviseCall,
  );

  await page.evaluate(`(() => {
    window.__h.calls.fetch.length = 0;
    const card = Array.from(document.querySelectorAll('.dwf-hub-card')).find((c) => c.querySelector('.dwf-hub-cardName').textContent === 'Zero_Proj');
    card.querySelector('.dwf-menuBtn').click();
  })()`);
  await page.waitFor("Boolean(document.querySelector('.dwf-menu'))");
  await page.evaluate(`(() => {
    const item = Array.from(document.querySelectorAll('.dwf-menu .dwf-menuItem')).find((b) => b.textContent.includes('AI 泛化'));
    if (item) item.click();
  })()`);
  await sleep(80);
  const promoteCall = await page.evaluate("window.__h.calls.fetch.find((c) => c.route === '/api/dsh-workflows/promote')");
  check(
    'Card menu Promote AI calls POST /api/dsh-workflows/promote with mode: "ai"',
    Boolean(promoteCall) && promoteCall.method === 'POST' && JSON.parse(promoteCall.body).mode === 'ai',
    promoteCall,
  );

  // Detail view: Definition | History tabs + MetaEditor
  await page.evaluate(`(() => {
    const card = Array.from(document.querySelectorAll('.dwf-hub-card')).find((c) => c.querySelector('.dwf-hub-cardName').textContent === 'Arg_Proj');
    card.querySelector('.dwf-hub-cardTitleBtn').click();
  })()`);
  await page.waitFor("Boolean(document.querySelector('.dwf-detail .dwf-seg'))");
  const tabs = await page.evaluate("Array.from(document.querySelectorAll('.dwf-detail .dwf-seg [role=\"tab\"]')).map((b) => ({ text: b.textContent, sel: b.getAttribute('aria-selected') }))");
  check(
    'Detail view renders Definition | History segmented tabs',
    tabs.length === 2 && tabs[0].text === '定义' && tabs[0].sel === 'true' && tabs[1].text.startsWith('历史'),
    tabs,
  );

  await page.evaluate("document.querySelectorAll('.dwf-detail .dwf-seg [role=\"tab\"]')[1].click()");
  await page.waitFor("Boolean(document.querySelector('.dwf-detail .dwf-runRow'))");
  const hist = await page.evaluate("({ rows: document.querySelectorAll('.dwf-detail .dwf-runRow').length, prov: document.querySelector('.dwf-detail .dwf-provenance')?.textContent })");
  check(
    'History tab shows run rows with provenance badge',
    hist.rows >= 1 && hist.prov === '再次运行',
    hist,
  );

  await page.evaluate("document.querySelectorAll('.dwf-detail .dwf-seg [role=\"tab\"]')[0].click()");
  await page.waitFor("Boolean(document.querySelector('.dwf-detail .dwf-actions'))");
  await page.evaluate(`(() => {
    const editBtn = Array.from(document.querySelectorAll('.dwf-detail .dwf-actions button')).find((b) => b.textContent === '编辑');
    if (editBtn) editBtn.click();
  })()`);
  await page.waitFor("Boolean(document.querySelector('#dwf-meta-form'))");
  await page.evaluate(`(() => {
    const textarea = document.getElementById('dwf-meta-description');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(textarea, 'Updated description from QA');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    textarea.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(40);
  await page.evaluate(`(() => {
    window.__h.calls.fetch.length = 0;
    const saveMeta = Array.from(document.querySelectorAll('#dwf-meta-form .dwf-metaBar button')).find((b) => b.textContent.includes('保存元数据'));
    if (saveMeta) saveMeta.click();
  })()`);
  await sleep(80);
  const metaCall = await page.evaluate("window.__h.calls.fetch.find((c) => c.route === '/api/dsh-workflows/update-meta')");
  check(
    'MetaEditor saves updated metadata via POST /api/dsh-workflows/update-meta',
    Boolean(metaCall) && metaCall.method === 'POST' && JSON.parse(metaCall.body)?.meta?.description === 'Updated description from QA',
    metaCall,
  );
}

async function runSidebarClickThroughTests(page) {
  await page.evaluate(`(() => {
    window.__h.lang = 'zh';
    window.__h.calls.panel.length = 0;
    window.__h.wfSpec = { sidebar: true };
    window.__h.mount('workflows');
  })()`);
  await page.waitFor("Boolean(document.querySelector('#wf-sidebar-btn .dwf-sidebar-title'))");
  await sleep(60);

  const box = await page.evaluate(`(() => {
    const title = document.querySelector('#wf-sidebar-btn .dwf-sidebar-title');
    const rect = title.getBoundingClientRect();
    return {
      text: title.textContent,
      pointerEvents: getComputedStyle(title).pointerEvents,
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
      width: rect.width,
      height: rect.height,
    };
  })()`);

  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
  await sleep(80);

  const clicks = await page.evaluate('window.__h.calls.panel');
  check(
    'Sidebar portal title uses pointer-events:none so clicking the label hits the host sidebar button (Issue #3 regression)',
    box.text === '自动化与工作流'
      && box.pointerEvents === 'none'
      && box.width > 0
      && clicks.length === 1
      && clicks[0] === 'sidebar-click',
    { box, clicks },
  );
}

async function runSchedulesIntegratorRemountTests(page) {
  await page.evaluate(`(() => {
    window.__h.lang = 'zh';
    window.__h.fetch.clear();
    window.__h.fetch.set('/api/dsh-workflows/list', { json: { items: [], globalDir: '/home/.dsh/workflows', projectDir: null } });
    window.__h.fetch.set('/api/dsh-workflows/runs', { json: { items: [] } });
    const oldHost = document.getElementById('wf-sched-host');
    if (oldHost) oldHost.remove();
    const host = document.createElement('div');
    host.id = 'wf-sched-host';
    host.innerHTML = '<section data-testid="task-manager-page"><div class="pane"><div class="content"><div class="row"><h1>自动化任务</h1><div class="actions"></div></div><div class="list-v1"></div></div></div></section>';
    document.body.appendChild(host);
    window.__h.wfSpec = { activePanelId: 'schedules' };
    window.__h.mount('workflows');
  })()`);
  await page.waitFor("Boolean(document.querySelector('#wf-sched-host #dwf-tab-workflows'))");
  await sleep(60);

  // Remount task-manager-page with brand-new section/row/content DOM nodes, then mutate new content
  await page.evaluate(`(() => {
    const host = document.getElementById('wf-sched-host');
    host.innerHTML = '<section data-testid="task-manager-page"><div class="pane"><div class="content"><div class="row"><h1>自动化任务</h1><div class="actions"></div></div><div class="list-v2"></div></div></div></section>';
  })()`);
  await page.waitFor("Boolean(document.querySelector('#wf-sched-host .list-v2[data-dwf-official]'))");
  await page.evaluate(`(() => {
    const content = document.querySelector('#wf-sched-host .content');
    const added = document.createElement('div');
    added.className = 'list-v2-added';
    content.appendChild(added);
  })()`);
  await sleep(80);
  const remount = await page.evaluate(`(() => {
    const tab = document.querySelector('#wf-sched-host #dwf-tab-workflows');
    const added = document.querySelector('#wf-sched-host .list-v2-added');
    const sec = document.querySelector('#wf-sched-host section[data-testid="task-manager-page"]');
    const res = {
      hasTab: Boolean(tab),
      integrated: Boolean(sec && sec.hasAttribute('data-dwf-integrated')),
      addedMarked: Boolean(added && added.hasAttribute('data-dwf-official')),
    };
    const host = document.getElementById('wf-sched-host');
    if (host) host.remove();
    return res;
  })()`);
  check(
    'SchedulesIntegrator re-attaches MutationObserver after host remounts task-manager-page (V9 regression)',
    remount.hasTab && remount.integrated && remount.addedMarked,
    remount,
  );
}

async function runWorkflowListErrorStateTest(page) {
  await page.evaluate(`(() => {
    window.__h.lang = 'zh';
    window.__h.fetch.clear();
    window.__h.fetch.set('/api/dsh-workflows/list', { status: 404, text: 'Not Found' });
    window.__h.fetch.set('/api/dsh-workflows/runs', { status: 404, text: 'Not Found' });
    window.__h.reset({
      workspaces: { items: [{ id: 'ws1', path: '/proj/alpha', title: 'alpha', sessionIds: ['s1'] }] },
      sessions: { activeId: 's1', items: [{ id: 's1', active: true }], projectionsBySession: {}, byId: { s1: { cwd: '/proj/alpha' } } },
    });
    window.__h.wfSpec = { hub: true };
    window.__h.mount('workflows');
  })()`);
  await page.waitFor("Boolean(document.querySelector('.dwf-stateTitle'))");
  await sleep(50);
  const errUi = await page.evaluate(`(() => ({
    errorTitle: document.querySelector('.dwf-stateTitle')?.textContent || '',
    errorDetail: document.querySelector('.dwf-stateDetail')?.textContent || '',
    groupsCount: document.querySelectorAll('.dwf-hub-groups, .dwf-hub-group, .dwf-hub-emptyGroup').length,
  }))()`);
  check(
    'WorkflowsPage initial 404 error renders ErrorState without empty Global workflows card above it',
    errUi.errorTitle.includes('工作流加载失败') && errUi.errorDetail.includes('http_404') && errUi.groupsCount === 0,
    errUi,
  );
}

(async () => {
  runPureWorkflowLogicChecks();

  const page = await open('workflows');
  try {
    await runWorkflowCardAndSaveTests(page);
    await runWorkflowToolViewTests(page);
    await runDirectoryAndDrawerTests(page);
    await runWorkflowsHubTests(page);
    await runSidebarClickThroughTests(page);
    await runSchedulesIntegratorRemountTests(page);
    await runWorkflowListErrorStateTest(page);
  } finally {
    await page.evaluate('window.__h.mockSSE(false)').catch(() => {});
    await finish(page, 'workflows');
  }
  process.exit(summary());
})().catch((error) => {
  console.error(error);
  process.exit(2);
});
