  // === WORKFLOWS PURE LOGIC & API ===
  const WF_EMPTY = [];
  const WF_CARD_EMPTY = {};
  const WF_CARD_ENDING = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'stopped']);
  const WF_CARD_FIGURE = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'stopped']);
  const WF_CARD_AGAIN = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'stopped']);
  const WF_CARD_TONES = 9;
  const WF_CARD_PINNED = 5;
  const WF_CARD_FOLD_FROM = 7;
  const WF_CARD_DECK = 3;
  const WF_CARD_STEP = 192;
  const WF_LEDGE_LAMP = 10;
  const WF_LEDGE_PITCH = 16;
  const WF_LEDGE_PAD = 8;
  const WF_LEDGE_FADE = 40;
  const WF_LEDGE_MAX = 3;
  const WF_LEDGE_MORE = 26;
  const WF_LEDGE_STUB_MIN = 6;
  const WF_THUMB_MIN = 24;
  const WF_CARD_SCROLL_HOLD_MS = 800;
  const WF_ROLL_STAGGER_MS = 8;
  const WF_ROLL_STAGGER_CAP = 400;
  const WF_CARD_JUMP_MS = 250;
  const WF_CARD_NOTICE_MS = 5000;
  const WF_CARD_DASH = '\u2014';

  const WF_STATION_WIDTH = 168;
  const WF_STATION_GAP = 24;
  const WF_STATION_PITCH = WF_STATION_WIDTH + WF_STATION_GAP;
  const WF_MARK_X = 17;
  const WF_RAIL_ROW = 24;
  const WF_ARC_LANE = 14;
  const WF_ARC_BASE = 26;
  const WF_ARC_SLOT = 10;
  const WF_PILL_H = 32;
  const WF_PILL_GAP = 6;
  const WF_PILL_STAGGER_MS = 30;
  const WF_HEAD_ROW = 24;
  const WF_PLATFORM_ROW = 24;
  const WF_TAIL_STUB = 40;

  const WF_TIMELINE_LOG_LINES = 50;
  const WF_TIMELINE_PINS = 5;
  const WF_TIMELINE_STAGGER_MS = 30;
  const WF_TIMELINE_ROLL_STAGGER_MS = 8;
  const WF_TIMELINE_UNKNOWN = '\u2014';

  const WF_STATUS_KEY = {
    running: 'status.running',
    completed: 'status.completed',
    failed: 'status.failed',
    cancelled: 'status.cancelled',
  };
  const WF_CARD_STATUS_KEY = {
    running: 'card.status.running',
    completed: 'card.status.completed',
    failed: 'card.status.failed',
    cancelled: 'card.status.stopped',
    interrupted: 'card.status.interrupted',
    pending: 'card.status.pending',
    stopped: 'card.status.stopped',
  };
  const WF_CARD_STOP_KEY = {
    cancelled: 'card.stop.cancelled',
    user: 'card.stop.user',
    model: 'card.stop.model',
    provider: 'card.stop.provider',
    error: 'card.stop.error',
    interrupted: 'card.stop.interrupted',
    superseded: 'card.stop.superseded',
  };
  const WF_DURATION_KEY = {
    seconds: 'timeline.duration.seconds',
    minutes: 'timeline.duration.minutes',
    hours: 'timeline.duration.hours',
    days: 'timeline.duration.days',
  };
  const WF_TIMELINE_STOP_KEY = {
    cancelled: 'timeline.stop.cancelled',
    error: 'timeline.stop.error',
    superseded: 'timeline.stop.superseded',
  };
  const WF_CARD_ROLL_ORDER = ['failed', 'running', 'cancelled', 'pending', 'completed'];
  const WF_CARD_ROLL_KEY = {
    failed: 'card.roll.failed',
    running: 'card.roll.running',
    cancelled: 'card.roll.cancelled',
    pending: 'card.roll.pending',
    completed: 'card.roll.completed',
  };
  const WF_TIMELINE_ROLL_ORDER = ['failed', 'running', 'cancelled', 'completed'];
  const WF_CARD_RANK = { running: 1, failed: 2 };
  const WF_CARD_ATTENTION = { failed: 0, running: 1, cancelled: 2, interrupted: 2, stopped: 2, pending: 3, completed: 4 };
  const WF_PROVENANCE_KEY = {
    hub: 'hub.provenance.hub',
    chat: 'hub.provenance.chat',
    rerun: 'hub.provenance.rerun',
    command: 'hub.provenance.command',
  };

  function wfCls(...parts) {
    return parts.filter(Boolean).join(' ');
  }

  function isValidWorkflowName(name) {
    return typeof name === 'string' && !name.endsWith('.') && WF_NAME_RE.test(name) && !WF_RESERVED_NAME_RE.test(name);
  }

  function sanitizeWorkflowSlug(raw) {
    let text = String(raw || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_.-]+/g, '-')
      .replace(/^[^a-z0-9]+/, '')
      .replace(/[-_.]+$/, '');
    if (text.length > 64) text = text.slice(0, 64).replace(/[-_.]+$/, '');
    if (!text || WF_RESERVED_NAME_RE.test(text) || !isValidWorkflowName(text)) return 'workflow';
    return text;
  }

  function decodePartialJsonString(raw) {
    if (typeof raw !== 'string') return '';
    let out = '';
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      if (ch !== '\\') {
        out += ch;
        continue;
      }
      if (i + 1 >= raw.length) break;
      const next = raw[i + 1];
      if (next === 'n') { out += '\n'; i += 1; }
      else if (next === 'r') { out += '\r'; i += 1; }
      else if (next === 't') { out += '\t'; i += 1; }
      else if (next === 'b') { out += '\b'; i += 1; }
      else if (next === 'f') { out += '\f'; i += 1; }
      else if (next === '"' || next === '\\' || next === '/') { out += next; i += 1; }
      else if (next === 'u') {
        const hex = raw.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 5;
        } else break;
      } else {
        out += next;
        i += 1;
      }
    }
    return out;
  }

  /** Scan partial/complete `workflow` tool-call JSON + script text for live DraftCard preview. */
  function scanWorkflowDraft(argsRaw, args) {
    const obj = args && typeof args === 'object' ? args : null;
    let parsed = null;
    if (!obj && typeof argsRaw === 'string' && argsRaw.trim()) {
      try {
        const maybe = JSON.parse(argsRaw);
        if (maybe && typeof maybe === 'object') parsed = maybe;
      } catch (error) {
        parsed = null;
      }
    }
    const source = obj || parsed;
    let name = '';
    let description = '';
    let script = '';
    if (source) {
      const meta = source.meta && typeof source.meta === 'object' ? source.meta : null;
      if (typeof (meta && meta.name) === 'string') name = meta.name.trim();
      else if (typeof source.name === 'string') name = source.name.trim();
      if (typeof (meta && meta.description) === 'string') description = meta.description.trim();
      else if (typeof source.description === 'string') description = source.description.trim();
      if (typeof source.script === 'string') script = source.script;
    }
    if (typeof argsRaw === 'string' && argsRaw) {
      if (!name) {
        const mName = argsRaw.match(/"name"\s*:\s*"((?:\\.|[^"\\])*)(?:"|$)/);
        if (mName) name = decodePartialJsonString(mName[1]).trim();
      }
      if (!description) {
        const mDesc = argsRaw.match(/"description"\s*:\s*"((?:\\.|[^"\\])*)(?:"|$)/);
        if (mDesc) description = decodePartialJsonString(mDesc[1]).trim();
      }
      if (!script) {
        const mScript = argsRaw.match(/"script"\s*:\s*"((?:\\.|[^"\\])*)(?:"|$)/);
        if (mScript) script = decodePartialJsonString(mScript[1]);
      }
    }
    const tokens = [];
    if (script) {
      const phaseRe = /\b(?:wf\.)?phase\s*\(\s*(?:(['"`])((?:\\.|(?!\1).)*)\1|\{[^}]*?\b(?:title|name)\s*:\s*(['"`])((?:\\.|(?!\3).)*)\3)/g;
      for (const m of script.matchAll(phaseRe)) {
        const label = (m[2] ?? m[4] ?? '').trim();
        if (label) tokens.push({ kind: 'phase', index: m.index || 0, label });
      }
      // Also detect a trailing unclosed phase('Title while streaming.
      const tailMatch = script.match(/\b(?:wf\.)?phase\s*\(\s*(['"`])([^'"`\r\n\\]{1,80})$/);
      if (tailMatch) {
        const startIdx = typeof tailMatch.index === 'number' ? tailMatch.index : script.length;
        if (!tokens.some((tok) => tok.kind === 'phase' && tok.index === startIdx)) {
          tokens.push({ kind: 'phase', index: startIdx, label: tailMatch[2].trim() });
        }
      }
      const agentRe = /\b(?:wf\.)?agent\s*\(\s*(?:(['"`])((?:\\.|(?!\1).)*)\1|\{[^}]*?\b(?:label|name|role)\s*:\s*(['"`])((?:\\.|(?!\3).)*)\3)/g;
      for (const m of script.matchAll(agentRe)) {
        const label = (m[2] ?? m[4] ?? '').trim();
        if (label) tokens.push({ kind: 'agent', index: m.index || 0, label });
      }
      tokens.sort((a, b) => a.index - b.index);
    }
    const phases = [];
    const agents = [];
    let currentPhase = null;
    for (const tok of tokens) {
      if (tok.kind === 'phase') {
        currentPhase = { title: tok.label, agents: [] };
        phases.push(currentPhase);
      } else {
        agents.push(tok.label);
        if (currentPhase) currentPhase.agents.push(tok.label);
      }
    }
    return { name, description, script, phases, agents };
  }

  function tokensFromUsageObj(usage) {
    if (!usage || typeof usage !== 'object') return null;
    if (Number.isFinite(usage.totalTokens) && usage.totalTokens >= 0) return usage.totalTokens;
    if (Number.isFinite(usage.spentTokens) && usage.spentTokens >= 0) return usage.spentTokens;
    if (Number.isFinite(usage.total) && usage.total >= 0) return usage.total;
    const fields = ['uncachedInputTokens', 'inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'];
    let hasAny = false;
    let sum = 0;
    for (const field of fields) {
      if (Number.isFinite(usage[field]) && usage[field] >= 0) {
        sum += usage[field];
        hasAny = true;
      }
    }
    return hasAny ? sum : null;
  }

  /** Sum tokens across deduplicated child session IDs from DSH `sessions` state, or null when unavailable. */
  function aggregateRunTokens(run, sessions) {
    if (!run || typeof run !== 'object') return null;
    const childIds = new Set();
    if (Array.isArray(run.phases)) {
      for (const phase of run.phases) {
        if (!phase || !Array.isArray(phase.members)) continue;
        for (const member of phase.members) {
          if (member && typeof member.childId === 'string' && member.childId) childIds.add(member.childId);
        }
      }
    }
    if (Array.isArray(run.agents)) {
      for (const agent of run.agents) {
        if (agent && typeof agent.childId === 'string' && agent.childId) childIds.add(agent.childId);
      }
    }
    let total = 0;
    let found = 0;
    if (sessions && typeof sessions === 'object' && childIds.size > 0) {
      const projections = sessions.projectionsBySession && typeof sessions.projectionsBySession === 'object' ? sessions.projectionsBySession : null;
      const byId = sessions.byId && typeof sessions.byId === 'object' ? sessions.byId : null;
      const byUsage = sessions.tokenUsageBySession && typeof sessions.tokenUsageBySession === 'object' ? sessions.tokenUsageBySession : null;
      for (const cid of childIds) {
        const usageObj = (projections && projections[cid] && projections[cid].values && projections[cid].values.tokenUsage)
          || (byId && byId[cid] && byId[cid].projectionValues && byId[cid].projectionValues.tokenUsage)
          || (byId && byId[cid] && byId[cid].usage)
          || (byUsage && byUsage[cid])
          || null;
        const count = tokensFromUsageObj(usageObj);
        if (count !== null) {
          total += count;
          found += 1;
        }
      }
    }
    if (found > 0) return total;
    const fallback = tokensFromUsageObj(run.usage);
    if (fallback !== null) return fallback;
    if (Number.isFinite(run.tokens) && run.tokens >= 0) return run.tokens;
    return null;
  }

  /** Estimate total run cost (CNY) by summing deduplicated child session usages via `estimateCostFn`. */
  function aggregateRunCost(run, sessions, estimateCostFn, fallbackModel) {
    if (!run || typeof run !== 'object' || typeof estimateCostFn !== 'function') return null;
    const childIds = new Set();
    if (Array.isArray(run.phases)) {
      for (const phase of run.phases) {
        if (!phase || !Array.isArray(phase.members)) continue;
        for (const member of phase.members) {
          if (member && typeof member.childId === 'string' && member.childId) childIds.add(member.childId);
        }
      }
    }
    if (Array.isArray(run.agents)) {
      for (const agent of run.agents) {
        if (agent && typeof agent.childId === 'string' && agent.childId) childIds.add(agent.childId);
      }
    }
    let total = 0;
    let found = 0;
    if (sessions && typeof sessions === 'object' && childIds.size > 0) {
      const projections = sessions.projectionsBySession && typeof sessions.projectionsBySession === 'object' ? sessions.projectionsBySession : null;
      const byId = sessions.byId && typeof sessions.byId === 'object' ? sessions.byId : null;
      const byUsage = sessions.tokenUsageBySession && typeof sessions.tokenUsageBySession === 'object' ? sessions.tokenUsageBySession : null;
      for (const cid of childIds) {
        const vals = (projections && projections[cid] && projections[cid].values)
          || (byId && byId[cid] && byId[cid].projectionValues)
          || null;
        const usageObj = (vals && vals.tokenUsage)
          || (byId && byId[cid] && byId[cid].usage)
          || (byUsage && byUsage[cid])
          || null;
        if (!usageObj) continue;
        const sel = vals && vals.modelSelection;
        const modelId = (sel && sel.lastUsed && sel.lastUsed.model) || (sel && sel.next && sel.next.model) || fallbackModel || null;
        const cost = estimateCostFn(usageObj, modelId);
        if (Number.isFinite(cost) && cost >= 0) {
          total += cost;
          found += 1;
        }
      }
    }
    if (found > 0) return total;
    if (run.usage && fallbackModel) {
      const c = estimateCostFn(run.usage, fallbackModel);
      if (Number.isFinite(c) && c >= 0) return c;
    }
    return null;
  }

  /** Compare two run records' args objects into compact `{ key, before, after, kind }` rows. */
  function diffRunArgs(leftArgs, rightArgs) {
    const a = leftArgs && typeof leftArgs === 'object' ? leftArgs : {};
    const b = rightArgs && typeof rightArgs === 'object' ? rightArgs : {};
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    const out = [];
    for (const key of keys) {
      const hasA = Object.prototype.hasOwnProperty.call(a, key);
      const hasB = Object.prototype.hasOwnProperty.call(b, key);
      const va = hasA ? JSON.stringify(a[key]) : undefined;
      const vb = hasB ? JSON.stringify(b[key]) : undefined;
      if (hasA && hasB && va === vb) continue;
      out.push({
        key,
        before: hasA ? va : '\u2014',
        after: hasB ? vb : '\u2014',
        kind: !hasA ? 'added' : !hasB ? 'removed' : 'changed',
      });
    }
    return out;
  }

  /** Render a workflow run + timeline snapshot as a clean shareable Markdown report. */
  function formatTimelineMarkdown(run, data) {
    const src = data || run || {};
    const name = (run && run.name) || (data && data.name) || 'workflow';
    const status = (data && data.status) || (run && run.status) || 'unknown';
    const lines = [
      '# Workflow Run: ' + name,
      '',
      '- **Status**: ' + status,
      ...((run && (run.runId || run.id)) ? ['- **Run ID**: `' + (run.runId || run.id) + '`'] : []),
      ...(src.startedAt ? ['- **Started**: ' + src.startedAt] : []),
      ...(src.endedAt ? ['- **Ended**: ' + src.endedAt] : []),
      ...(run && run.source ? ['- **Source**: ' + run.source] : []),
      ...(run && run.args && Object.keys(run.args).length > 0 ? ['- **Args**: `' + JSON.stringify(run.args) + '`'] : []),
    ];
    const phases = data && Array.isArray(data.phases) ? data.phases : [];
    const loose = data && Array.isArray(data.agents) ? data.agents : [];
    if (phases.length > 0 || loose.length > 0) {
      lines.push('', '## Phases');
      for (const phase of phases) {
        lines.push('', '### ' + (phase.title || 'Phase') + (phase.status ? ' (' + phase.status + ')' : ''));
        for (const agent of (Array.isArray(phase.agents) ? phase.agents : [])) {
          const note = agent.summary ? ' — ' + String(agent.summary).replace(/\s+/g, ' ').slice(0, 200) : '';
          lines.push('- **' + (agent.label || 'agent') + '** [' + (agent.status || 'unknown') + ']' + note);
        }
      }
      if (loose.length > 0) {
        lines.push('', '### Unphased');
        for (const agent of loose) {
          lines.push('- **' + (agent.label || 'agent') + '** [' + (agent.status || 'unknown') + ']');
        }
      }
    }
    const log = data && Array.isArray(data.log) ? data.log : [];
    if (log.length > 0) {
      lines.push('', '## Log', '```text');
      for (const entry of log) {
        lines.push(((entry && entry.t) ? entry.t + ' ' : '') + String(entry && entry.message !== undefined ? entry.message : ''));
      }
      lines.push('```');
    }
    return lines.join('\n') + '\n';
  }

  /** Trigger a client-side file download with zero backend calls. */
  function wfDownloadText(filename, content, mime) {
    if (typeof document === 'undefined' || typeof Blob !== 'function' || !URL || typeof URL.createObjectURL !== 'function') return false;
    try {
      const blob = new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return true;
    } catch (error) {
      return false;
    }
  }

  /** Built-in starter templates installed via existing POST /api/dsh-workflows/import-file (0 LLM tokens). */
  const WF_TEMPLATES = [
    {
      name: 'parallel-code-review',
      titleZh: '并行代码审查',
      titleEn: 'Parallel Code Review',
      descZh: '并发派发安全、性能与可维护性三个审查子智能体，最后汇总问题表。',
      descEn: 'Run security, performance, and maintainability reviewers in parallel, then summarize.',
      content: [
        '/* dsh-workflow',
        'description: Parallel code review across security, performance, and maintainability',
        'whenToUse: Before opening a PR or after a large refactor',
        'args:',
        '  target:',
        '    type: string',
        '    default: "."',
        '    description: Files or directory to review',
        '*/',
        'phase("Review")',
        'const reports = await parallel([',
        '  () => agent({ label: "security-reviewer", prompt: "Audit " + args.target + " for security issues, secrets, injection, and auth flaws. Return a concise markdown table." }),',
        '  () => agent({ label: "perf-reviewer", prompt: "Audit " + args.target + " for algorithmic bottlenecks, unnecessary I/O, and memory leaks. Return a concise markdown table." }),',
        '  () => agent({ label: "quality-reviewer", prompt: "Audit " + args.target + " for bugs, edge cases, dead code, and test gaps. Return a concise markdown table." }),',
        '])',
        'phase("Synthesize")',
        'return await agent({ label: "lead-reviewer", prompt: "Deduplicate and prioritize these review findings into P0/P1/P2:\\n\\n" + JSON.stringify(reports) })',
        '',
      ].join('\n'),
    },
    {
      name: 'bug-fix-verify',
      titleZh: 'Bug 定位修复与验证',
      titleEn: 'Bug Triage, Fix & Verify',
      descZh: '先定位根因，再最小改动修复，最后独立跑验证回归。',
      descEn: 'Diagnose root cause, apply a minimal fix, and verify independently.',
      content: [
        '/* dsh-workflow',
        'description: Diagnose a bug, apply a minimal fix, and verify with tests',
        'whenToUse: When reproducing and fixing an isolated bug safely',
        'args:',
        '  issue:',
        '    type: string',
        '    required: true',
        '    description: Bug description or failing test',
        '*/',
        'phase("Diagnose")',
        'const diagnosis = await agent({ label: "investigator", prompt: "Find the root cause of this bug without editing files yet: " + args.issue })',
        'phase("Fix")',
        'const fix = await agent({ label: "fixer", prompt: "Apply the smallest clean fix for this root cause and explain changed files:\\n\\n" + diagnosis })',
        'phase("Verify")',
        'return await agent({ label: "verifier", prompt: "Run relevant tests and review the diff for regressions:\\n\\n" + fix })',
        '',
      ].join('\n'),
    },
    {
      name: 'research-compare',
      titleZh: '多方案并行调研对比',
      titleEn: 'Multi-Option Research Compare',
      descZh: '并行调研多个候选方案或库，统一维度输出对比结论。',
      descEn: 'Research multiple approaches in parallel and synthesize a trade-off matrix.',
      content: [
        '/* dsh-workflow',
        'description: Compare approaches in parallel and produce a concise trade-off table',
        'whenToUse: When evaluating libraries, architectures, or design trade-offs',
        'args:',
        '  topic:',
        '    type: string',
        '    required: true',
        '    description: Decision or problem statement',
        '*/',
        'phase("Explore")',
        'const findings = await parallel([',
        '  () => agent({ label: "minimal-option", prompt: "Propose the simplest low-dependency approach for: " + args.topic }),',
        '  () => agent({ label: "robust-option", prompt: "Propose the most scalable/robust approach for: " + args.topic }),',
        '])',
        'phase("Compare")',
        'return await agent({ label: "synthesizer", prompt: "Build a side-by-side trade-off table and give a clear recommendation:\\n\\n" + JSON.stringify(findings) })',
        '',
      ].join('\n'),
    },
  ];

  function formatCompactTokens(count) {
    if (!Number.isFinite(count) || count < 0) return '';
    if (count >= 1e6) return (count / 1e6).toFixed(count >= 1e7 ? 1 : 2).replace(/\.0+$/, '') + 'M';
    if (count >= 1e4) return (count / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
    if (count >= 1e3) return (count / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(Math.round(count));
  }

  const cardText = (value) => (typeof value === 'string' ? value : '');

  function cardRunId(node) {
    if (!node || typeof node !== 'object') return '';
    if (typeof node.id === 'string' && node.id) return node.id;
    return typeof node.key === 'string' ? node.key : '';
  }

  // Bug 2 fix: cancelled / interrupted / stopped are neutral states, never `failed`.
  const cardIsFailed = (status) => status === 'failed';
  const cardIsCancelled = (status) => status === 'cancelled' || status === 'interrupted' || status === 'stopped';

  function timelineWidth(count, inset, tail) {
    const n = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
    if (!n) return 0;
    return (n - 1) * WF_STATION_PITCH + WF_STATION_WIDTH + (inset || 0) + (tail ? WF_TAIL_STUB : 0);
  }

  function stationX(index, inset) {
    return index * WF_STATION_PITCH + (inset || 0);
  }

  function lampX(index, inset) {
    return stationX(index, inset) + WF_MARK_X;
  }

  function arcLaneCount(arcs, air) {
    let top = -1;
    for (const arc of arcs || []) {
      if ((arc.air || 0) !== (air || 0)) continue;
      top = Math.max(top, arc.lane || 0);
    }
    return top + 1;
  }

  function timelineLayout(options) {
    const opts = options || WF_CARD_EMPTY;
    const stations = Array.isArray(opts.stations) ? opts.stations.length : Math.max(0, Math.floor(opts.stations || 0));
    const arcs = Array.isArray(opts.arcs) ? opts.arcs : [];
    const banded = Boolean(opts.banded);
    const tracks = banded ? Math.max(2, Math.floor(opts.tracks || 2)) : 1;
    let y = opts.fills ? WF_HEAD_ROW : 0;
    const rowY = [];
    const rowTop = [];
    for (let t = tracks - 1; t >= 0; t -= 1) {
      const lanes = arcLaneCount(arcs, t);
      const air = lanes === 0 ? (t === tracks - 1 ? 6 : 0) : 8 + WF_ARC_BASE - 12 + WF_ARC_LANE * (lanes - 1);
      y += air;
      rowTop[t] = y;
      rowY[t] = y + WF_RAIL_ROW / 2;
      y += WF_RAIL_ROW;
    }
    const capY = banded ? y + 12 : rowY[0];
    if (banded) y += WF_PLATFORM_ROW;
    return { stations, banded, tracks, rowY, rowTop, capY, pillsTop: y + 8 };
  }

  function timelineHeight(layout, tallest) {
    return (layout ? layout.pillsTop : 0) + Math.max(0, tallest || 0) + 8;
  }

  function ledgeWidth(count) {
    if (count <= 0) return 0;
    const lamps = Math.min(count, WF_LEDGE_MAX) * WF_LEDGE_PITCH - (WF_LEDGE_PITCH - WF_LEDGE_LAMP);
    return WF_LEDGE_PAD + lamps + (count > WF_LEDGE_MAX ? WF_LEDGE_MORE : 0) + WF_LEDGE_PAD;
  }

  function foldStations(count, scrollLeft, clientWidth, inset) {
    const empty = { left: [], right: [] };
    if (!count || clientWidth <= 0) return empty;
    const xs = Array.from({ length: count }, (_, index) => lampX(index, inset) - scrollLeft);
    let left = [];
    let right = [];
    for (let pass = 0; pass < 8; pass += 1) {
      const lw = left.length === 0 ? 0 : ledgeWidth(left.length) + WF_LEDGE_FADE;
      const rw = right.length === 0 ? 0 : ledgeWidth(right.length) + WF_LEDGE_FADE;
      const nextLeft = xs.flatMap((x, index) => (x < lw ? [index] : []));
      const nextRight = xs.flatMap((x, index) => (x > clientWidth - rw && !nextLeft.includes(index) ? [index] : []));
      if (nextLeft.length === left.length && nextRight.length === right.length) break;
      left = nextLeft;
      right = nextRight;
    }
    return left.length === 0 && right.length === 0 ? empty : { left, right };
  }

  function ledgeLamps(indexes, side) {
    const more = Math.max(0, indexes.length - WF_LEDGE_MAX);
    const shown = more === 0 ? [...indexes] : side === 'left' ? indexes.slice(more) : indexes.slice(0, WF_LEDGE_MAX);
    return { shown, more };
  }

  function ledgeStubWidth(fold, side, scrollLeft, clientWidth, inset) {
    const indexes = side === 'left' ? fold.left : fold.right;
    if (indexes.length === 0) return 0;
    const inner = ledgeWidth(indexes.length) - WF_LEDGE_PAD;
    let width;
    if (side === 'left') {
      const open = indexes[indexes.length - 1] + 1;
      width = lampX(open, inset) - scrollLeft - WF_LEDGE_STUB_MIN - inner;
    } else {
      const open = indexes[0] - 1;
      width = clientWidth - inner - (stationX(open, inset) + WF_STATION_WIDTH - scrollLeft);
    }
    return width < WF_LEDGE_STUB_MIN ? 0 : Math.round(width);
  }

  function scrollbarThumb(scrollLeft, clientWidth, scrollWidth) {
    if (clientWidth <= 0 || scrollWidth <= clientWidth) return undefined;
    const width = Math.max(WF_THUMB_MIN, (clientWidth * clientWidth) / scrollWidth);
    const range = scrollWidth - clientWidth;
    const left = ((clientWidth - width) * Math.min(Math.max(scrollLeft, 0), range)) / range;
    return { left: Math.round(left), width: Math.round(width) };
  }

  function stationCameraLeft(index, clientWidth, inset) {
    return Math.max(0, stationX(index, inset) - (clientWidth - WF_STATION_WIDTH) / 2);
  }

  function assignArcLanes(arcs) {
    const list = Array.isArray(arcs) ? arcs : [];
    const order = list
      .map((arc, index) => ({ arc, index, span: Math.abs((arc.to || 0) - (arc.from || 0)) }))
      .sort((left, right) => left.span - right.span || left.index - right.index);
    const lanes = new Array(list.length).fill(0);
    const placed = [];
    for (const item of order) {
      const from = item.arc.from || 0;
      const to = item.arc.to || 0;
      const lo = Math.min(from, to);
      const hi = Math.max(from, to);
      let lane = 0;
      while (placed.some((other) => other.lane === lane && !(hi < other.lo || lo > other.hi))) lane += 1;
      lanes[item.index] = lane;
      placed.push({ lane, lo, hi });
    }
    return list.map((arc, index) => ({ ...arc, lane: lanes[index] }));
  }

  function arcTerminalOffsets(arcs) {
    const list = Array.isArray(arcs) ? arcs : [];
    const result = list.map(() => ({ takeoff: 0, landing: 0 }));
    const stations = new Map();
    const push = (station, item) => {
      if (!stations.has(station)) stations.set(station, []);
      stations.get(station).push(item);
    };
    list.forEach((arc, index) => {
      push(arc.from, { index, kind: 'takeoff', lane: arc.lane || 0, far: arc.to });
      push(arc.to, { index, kind: 'landing', lane: arc.lane || 0, far: arc.from });
    });
    for (const [station, terminals] of stations) {
      const sides = [[], []];
      for (const item of terminals) sides[item.far < station ? 0 : 1].push(item);
      sides.forEach((group, side) => {
        group.sort((left, right) =>
          (side === 0 ? left.lane - right.lane : right.lane - left.lane)
          || left.index - right.index
          || (left.kind === right.kind ? 0 : left.kind === 'takeoff' ? -1 : 1));
        group.forEach((item, k) => {
          result[item.index][item.kind] = (k - (group.length - 1) / 2) * WF_ARC_SLOT;
        });
      });
    }
    return result;
  }

  function arcGeometry(arc, layout, inset, offsets) {
    const slot = offsets || { takeoff: 0, landing: 0 };
    const lane = arc.lane || 0;
    const air = arc.air || 0;
    const ly = layout.rowY[air] - WF_ARC_BASE - WF_ARC_LANE * lane;
    const xa = lampX(arc.from, inset) + (slot.takeoff || 0);
    const xb = lampX(arc.to, inset) + (slot.landing || 0);
    const sign = xb < xa ? -1 : 1;
    const ya = layout.rowY[arc.fromTrack || 0] - 7;
    const yb = layout.rowY[arc.toTrack || 0] - 9;
    return {
      d: 'M' + xa + ',' + ya + 'V' + (ly + 8) + 'Q' + xa + ',' + ly + ' ' + (xa + 8 * sign) + ',' + ly
        + 'H' + (xb - 8 * sign) + 'Q' + xb + ',' + ly + ' ' + xb + ',' + (ly + 8) + 'V' + yb,
      xa, xb, ya, yb, ly, sign,
    };
  }

  // Bug 3 fix: compute parallel branch arcs (`parallelWith`) & multi-phase re-entry jump arcs.
  function cardArcs(phases) {
    if (!Array.isArray(phases) || phases.length < 2) return [];
    const arcs = [];
    const seen = new Set();
    const addArc = (from, to, kind) => {
      if (from < 0 || to < 0 || from === to || from >= phases.length || to >= phases.length) return;
      const key = from + '->' + to + ':' + kind;
      if (seen.has(key)) return;
      seen.add(key);
      arcs.push({ from, to, kind, air: 0, fromTrack: 0, toTrack: 0 });
    };
    const parallelSetOf = (phase) => {
      const set = new Set();
      if (phase && phase.parallel && typeof phase.parallel[Symbol.iterator] === 'function' && typeof phase.parallel !== 'string') {
        for (const item of phase.parallel) if (item) set.add(String(item));
      }
      if (phase && Array.isArray(phase.parallelWith)) {
        for (const item of phase.parallelWith) if (typeof item === 'string' && item) set.add(item);
      }
      return set;
    };
    const parallels = phases.map(parallelSetOf);
    const isParallelPair = (aIdx, bIdx) => {
      const a = phases[aIdx];
      const b = phases[bIdx];
      const pa = parallels[aIdx];
      const pb = parallels[bIdx];
      if (!a || !b) return false;
      const matchA = (b.timelineKey && pa.has(b.timelineKey)) || (b.title !== null && b.title !== undefined && pa.has(String(b.title)));
      const matchB = (a.timelineKey && pb.has(a.timelineKey)) || (a.title !== null && a.title !== undefined && pb.has(String(a.title)));
      return Boolean(matchA || matchB);
    };
    // Connect each parallel band anchor (earliest phase in the parallel cluster) to later members.
    for (let j = 1; j < phases.length; j += 1) {
      let anchor = -1;
      for (let i = 0; i < j; i += 1) {
        if (isParallelPair(i, j)) {
          anchor = i;
          break;
        }
      }
      if (anchor >= 0) addArc(anchor, j, 'parallel');
    }
    // Re-entry arcs when a phase title repeats with at least one intermediate station.
    const lastByTitle = new Map();
    for (let j = 0; j < phases.length; j += 1) {
      const title = phases[j] && phases[j].title;
      if (typeof title === 'string' && title !== '') {
        if (lastByTitle.has(title)) {
          const prev = lastByTitle.get(title);
          if (j - prev > 1) addArc(prev, j, 'reentry');
        }
        lastByTitle.set(title, j);
      }
    }
    return arcs;
  }

  const cardStarted = (phase) => Boolean(phase) && phase.status !== 'pending';
  const cardArcInk = (from, to) => (cardStarted(from) && cardStarted(to) ? 'strong' : 'faint');

  function cardPhaseFold(members) {
    if (members.some((member) => member.status === 'failed')) return 'failed';
    if (members.some((member) => member.status === 'running')) return 'running';
    if (members.some((member) => cardIsCancelled(member.status))) return 'stopped';
    if (members.length) return 'completed';
    return '';
  }

  function cardPhaseStatus(members, run, isLast, closed, stage, entered, partnerOpen) {
    const fold = cardPhaseFold(members);
    const live = run.status === 'running' || run.status === 'pending';
    if (stage) {
      if (!fold) return live ? 'pending' : (run.status === 'completed' && entered ? 'completed' : 'pending');
      if (fold === 'completed' && live && partnerOpen) return 'running';
      return fold;
    }
    if (fold) return fold;
    if (run.status === 'running') return closed ? 'completed' : 'pending';
    if (run.status === 'completed' || !isLast) return 'completed';
    return run.status === 'failed' ? 'failed' : 'stopped';
  }

  // Bug 1 fix: bucket by `(title, titleOrdinal)` (`p:${title}#${ordinal}`) so re-entering the same title never collides.
  function cardPhases(nodePhases, timelinePhases, looseAgents, run) {
    const entries = new Map();
    const bucket = (title, ordinal) => {
      const ord = Number.isFinite(ordinal) && ordinal >= 1 ? Math.floor(ordinal) : 1;
      const id = title === null ? null : 'p:' + title + '#' + ord;
      let entry = entries.get(id);
      if (!entry) {
        entry = {
          key: title === null ? '\u0000' : id,
          title,
          titleOrdinal: title === null ? 1 : ord,
          startedAt: '',
          endedAt: '',
          members: new Map(),
          rounds: 0,
          timelineKey: '',
          parallel: new Set(),
        };
        entries.set(id, entry);
      }
      return entry;
    };
    const put = (entry, member) => {
      const prev = entry.members.get(member.seq);
      if (!prev) {
        entry.members.set(member.seq, { ...member });
        return;
      }
      const settled = prev.status !== 'running' && member.status === 'running';
      entry.members.set(member.seq, {
        ...prev,
        ...member,
        status: settled ? prev.status : member.status,
        label: member.label || prev.label,
        childId: member.childId || prev.childId,
      });
    };
    const fromTimeline = (agent) => ({
      seq: agent.seq,
      label: cardText(agent.label),
      childId: cardText(agent.childId),
      status: agent.status,
      startedAt: cardText(agent.startedAt),
      endedAt: cardText(agent.endedAt),
      detail: cardText(agent.detail),
      ...(agent.key ? { key: cardText(agent.key) } : {}),
      ...(Number.isFinite(agent.durationMs) ? { durationMs: agent.durationMs } : {}),
    });

    const timelineTitleSeen = new Map();
    for (const phase of Array.isArray(timelinePhases) ? timelinePhases : WF_EMPTY) {
      if (!phase || typeof phase !== 'object') continue;
      const title = cardText(phase.title);
      const seen = timelineTitleSeen.get(title) || 0;
      const ordinal = Number.isFinite(phase.titleOrdinal) && phase.titleOrdinal >= 1 ? Math.floor(phase.titleOrdinal) : seen + 1;
      timelineTitleSeen.set(title, Math.max(seen, ordinal));
      const entry = bucket(title, ordinal);
      entry.startedAt = entry.startedAt || cardText(phase.startedAt);
      entry.endedAt = entry.endedAt || cardText(phase.endedAt);
      if (!entry.timelineKey) entry.timelineKey = cardText(phase.key);
      if (Number.isFinite(phase.rounds)) entry.rounds = Math.max(entry.rounds, phase.rounds);
      if (Array.isArray(phase.parallelWith)) {
        for (const other of phase.parallelWith) {
          if (typeof other === 'string' && other) entry.parallel.add(other);
        }
      }
      if (Number.isFinite(phase.observed)) entry.observed = phase.observed;
      if (Number.isFinite(phase.settled)) entry.settled = phase.settled;
      for (const agent of Array.isArray(phase.agents) ? phase.agents : WF_EMPTY) put(entry, fromTimeline(agent));
    }

    if (Array.isArray(looseAgents) && looseAgents.length) {
      const loose = bucket(null, 1);
      for (const agent of looseAgents) put(loose, fromTimeline(agent));
    }

    const nodeTitleSeen = new Map();
    for (const phase of Array.isArray(nodePhases) ? nodePhases : WF_EMPTY) {
      if (!phase || typeof phase !== 'object') continue;
      const title = phase.phase === null || phase.phase === undefined ? null : String(phase.phase);
      let entry;
      if (title === null) {
        entry = bucket(null, 1);
      } else {
        const seen = nodeTitleSeen.get(title) || 0;
        const ordinal = Number.isFinite(phase.titleOrdinal) && phase.titleOrdinal >= 1 ? Math.floor(phase.titleOrdinal) : seen + 1;
        nodeTitleSeen.set(title, Math.max(seen, ordinal));
        entry = bucket(title, ordinal);
      }
      for (const member of Array.isArray(phase.members) ? phase.members : WF_EMPTY) {
        put(entry, { seq: member.seq, label: cardText(member.label), childId: cardText(member.childId), status: member.status });
      }
    }

    const kept = [...entries.values()].filter((entry) => entry.title !== null || entry.members.size > 0);
    const phases = kept.map((entry, index) => {
      const members = [...entry.members.values()].sort((left, right) => Number(left.seq) - Number(right.seq));
      const settled = Number.isFinite(entry.settled) ? entry.settled : members.filter((member) => member.status !== 'running').length;
      const observed = Number.isFinite(entry.observed) ? entry.observed : members.length;
      return {
        key: entry.key,
        title: entry.title,
        titleOrdinal: entry.titleOrdinal,
        timelineKey: entry.timelineKey,
        startedAt: entry.startedAt,
        endedAt: entry.endedAt,
        rounds: entry.rounds,
        parallel: entry.parallel,
        stage: entry.parallel.size > 0,
        members,
        total: observed,
        settled,
        fold: cardPhaseFold(members),
        status: '',
        index,
      };
    });

    const live = run.status === 'running' || run.status === 'pending';
    const open = phases.map((phase) => live && (phase.fold === '' || phase.fold === 'running'));
    for (const phase of phases) {
      const partnerOpen = phase.stage && phases.some((other, index) => index !== phase.index
        && open[index]
        && (phase.parallel.has(other.timelineKey) || (other.title !== null && phase.parallel.has(other.title))));
      phase.status = cardPhaseStatus(
        phase.members, run, phase.index === phases.length - 1, Boolean(phase.endedAt),
        phase.stage, Boolean(phase.startedAt) || phase.members.length > 0, partnerOpen,
      );
    }
    return phases;
  }

  function cardRun(data, live) {
    const has = Boolean(live) && typeof live === 'object';
    const nodeStatus = data && WF_CARD_STATUS_KEY[data.status] ? data.status : 'running';
    const status = has && WF_CARD_ENDING.has(live.status) ? live.status : nodeStatus;
    const run = {
      status,
      name: cardText(data && data.name) || (has ? cardText(live.name) : ''),
      description: cardText(data && data.description) || cardText(data && data.meta && data.meta.description) || (has ? cardText(live.description) : ''),
      startedAt: (has ? cardText(live.startedAt) : '') || cardText(data && data.startedAt),
      endedAt: (has ? cardText(live.endedAt) : '') || cardText(data && data.endedAt),
      stopReason: (has ? cardText(live.stopReason) : '') || cardText(data && data.stopReason),
      tailStub: has && live.tailStub ? live.tailStub : '',
      usage: (has && live.usage) || (data && data.usage) || null,
      log: has && Array.isArray(live.log) ? live.log.filter((line) => line && typeof line.message === 'string') : [],
    };
    run.phases = cardPhases(
      data && Array.isArray(data.phases) ? data.phases : [],
      has && Array.isArray(live.phases) ? live.phases : [],
      has && Array.isArray(live.agents) ? live.agents : [],
      run,
    );
    const tones = new Map();
    const running = new Set();
    let order = 0;
    for (const phase of run.phases) {
      for (const member of phase.members) {
        const key = cardMemberKey(member);
        const byLabel = member.childId && member.label ? 'l:' + member.label : '';
        if (!tones.has(key)) {
          if (byLabel && tones.has(byLabel)) tones.set(key, tones.get(byLabel));
          else {
            tones.set(key, order % WF_CARD_TONES);
            order += 1;
          }
        }
        if (byLabel && !tones.has(byLabel)) tones.set(byLabel, tones.get(key));
        if (member.status === 'running') running.add(key);
      }
    }
    run.tones = tones;
    run.agents = order;
    run.working = running.size;
    return run;
  }

  function cardMemberKey(member) {
    if (!member || typeof member !== 'object') return '';
    if (member.key) return 'k:' + member.key;
    if (member.childId) return 'c:' + member.childId;
    if (member.label) return 'l:' + member.label;
    return 's:' + String(member.seq);
  }

  function cardAvatar(run, member) {
    const tone = run && run.tones && typeof run.tones.get === 'function' ? run.tones.get(cardMemberKey(member)) : undefined;
    return Number.isInteger(tone) ? tone % WF_CARD_TONES : 0;
  }

  function cardDuration(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const pad = (value) => (value < 10 ? '0' : '') + value;
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    return hours ? hours + ':' + pad(minutes) + ':' + pad(total % 60) : minutes + ':' + pad(total % 60);
  }

  function cardSpan(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '';
    const total = Math.round(ms / 1000);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    if (hours) return hours + 'h ' + minutes + 'm';
    if (minutes) return minutes + 'm ' + seconds + 's';
    return seconds + 's';
  }

  function cardFigures(run, hasTimeline) {
    const start = Date.parse(run.startedAt || '');
    const end = Date.parse(run.endedAt || '');
    const duration = Number.isFinite(start) && Number.isFinite(end) ? cardSpan(end - start) : '';
    const known = Boolean(hasTimeline) || run.phases.length > 0;
    return {
      duration: duration || WF_CARD_DASH,
      agents: known ? String(run.agents) : WF_CARD_DASH,
      phases: known ? String(run.phases.length) : WF_CARD_DASH,
    };
  }

  function cardRecord(items, runId) {
    if (!runId || !Array.isArray(items)) return null;
    return items.find((item) => item && typeof item === 'object' && (String(item.runId) === runId || String(item.id) === runId)) || null;
  }

  function cardPinned(members) {
    return members
      .map((member, index) => ({
        member,
        index,
        rank: member.asking === true ? 0 : member.status in WF_CARD_RANK ? WF_CARD_RANK[member.status] : (cardIsCancelled(member.status) ? 3 : 4),
      }))
      .sort((left, right) => left.rank - right.rank || left.index - right.index)
      .slice(0, WF_CARD_PINNED)
      .map((item) => item.member);
  }

  function cardAttention(members) {
    return members
      .map((member, index) => ({ member, index, rank: member.status in WF_CARD_ATTENTION ? WF_CARD_ATTENTION[member.status] : 4 }))
      .sort((left, right) => left.rank - right.rank || left.index - right.index)
      .map((item) => item.member);
  }

  const cardRollBucket = (status) => (cardIsCancelled(status)
    ? 'cancelled' : status === 'completed' || status === 'done' ? 'completed' : status === 'running' || status === 'failed' ? status : 'pending');

  function cardRollGroups(members) {
    return WF_CARD_ROLL_ORDER
      .map((status) => ({ status, members: members.filter((member) => cardRollBucket(member.status) === status) }))
      .filter((group) => group.members.length > 0);
  }

  function cardMotion() {
    return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
  }

  function cardScrollBy(track, left) {
    if (!track) return;
    try {
      if (typeof track.scrollBy === 'function') track.scrollBy({ left, behavior: cardMotion() });
      else track.scrollLeft += left;
    } catch (error) { /* ignore */ }
  }

  function cardReveal(track, column) {
    const box = track.getBoundingClientRect();
    const rect = column.getBoundingClientRect();
    const left = rect.left - box.left + track.scrollLeft;
    const right = left + rect.width;
    const view = track.scrollLeft + track.clientWidth;
    if (left >= track.scrollLeft && right <= view) return;
    try {
      track.scrollTo({ left: Math.max(0, right > view ? right - track.clientWidth : left), behavior: cardMotion() });
    } catch (error) { /* ignore */ }
  }

  const WF_LOGIC = {
    scanWorkflowDraft,
    cardPhases,
    cardArcs,
    cardIsFailed,
    cardIsCancelled,
    aggregateRunTokens,
    aggregateRunCost,
    diffRunArgs,
    formatTimelineMarkdown,
    WF_TEMPLATES,
    timelineLayout,
    assignArcLanes,
    arcTerminalOffsets,
    arcGeometry,
    isValidWorkflowName,
    sanitizeWorkflowSlug,
    timelineWidth,
    stationX,
    lampX,
    foldStations,
    cardRun,
  };

  class WfApiError extends Error {
    constructor(message, code, status) {
      super(message);
      this.name = 'ApiError';
      this.code = code;
      this.status = status;
    }
  }

  async function wfCall(path, { query, body, signal } = {}) {
    let url = WF_API + '/' + path;
    if (query) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
      }
      const text = params.toString();
      if (text) url += '?' + text;
    }
    let response;
    try {
      response = await fetch(url, {
        method: body ? 'POST' : 'GET',
        headers: body
          ? { accept: 'application/json', 'content-type': 'application/json' }
          : { accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal,
        credentials: 'same-origin',
      });
    } catch (error) {
      if (error && error.name === 'AbortError') throw error;
      throw new WfApiError(error && error.message ? error.message : String(error), 'network');
    }
    const text = await response.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch (error) { data = null; }
    }
    if (!response.ok) {
      const err = data && typeof data === 'object' && data.error && typeof data.error === 'object' ? data.error : null;
      const message = err && typeof err.message === 'string' && err.message
        ? err.message
        : (response.statusText || 'HTTP ' + response.status);
      throw new WfApiError(message, err && typeof err.code === 'string' ? err.code : 'http_' + response.status, response.status);
    }
    return data;
  }

  function wfShape(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new WfApiError('', 'shape');
    return data;
  }

  const wfApi = {
    async list(cwd, signal) {
      const data = wfShape(await wfCall('list', { query: { cwd }, signal }));
      if (!Array.isArray(data.items)) throw new WfApiError('', 'shape');
      return data;
    },
    get: (cwd, name, scope, signal) => wfCall('get', { query: { cwd, name, scope }, signal }).then(wfShape),
    async runs(name, signal, limit) {
      const data = wfShape(await wfCall('runs', { query: { ...(name ? { name } : {}), limit: limit || WF_RUNS_LIMIT }, signal }));
      if (!Array.isArray(data.items)) throw new WfApiError('', 'shape');
      return data;
    },
    checkName: ({ name, scope, cwd }, signal) => wfCall('check-name', { query: { name, scope, cwd }, signal }).then(wfShape),
    run: (cwd, name, args, scope, opts) => wfCall('run', { body: { cwd, name, args, ...(scope ? { scope } : {}), ...(opts || {}) } }).then(wfShape),
    create: (cwd, brief) => wfCall('create', { body: { cwd, brief } }).then(wfShape),
    remove: (cwd, name, scope) => wfCall('delete', { body: { cwd, name, ...(scope ? { scope } : {}) } }).then(wfShape),
    promote: (cwd, name, mode, sessionId) => wfCall('promote', { body: { cwd, name, ...(mode ? { mode } : {}), ...(sessionId ? { sessionId } : {}) } }).then(wfShape),
    moveToProject: (cwd, name, force) => wfCall('move-to-project', { body: { cwd, name, ...(force ? { force: true } : {}) } }).then(wfShape),
    revise: ({ name, scope, cwd, sessionId, instructions }) => wfCall('revise', { body: { name, ...(scope ? { scope } : {}), ...(cwd ? { cwd } : {}), ...(sessionId ? { sessionId } : {}), ...(instructions ? { instructions } : {}) } }).then(wfShape),
    saveFromSession: (payload) => wfCall('save-from-session', { body: payload }).then(wfShape),
    importFile: (payload) => wfCall('import-file', { body: payload }).then(wfShape),
    updateMeta: (cwd, name, scope, meta) => wfCall('update-meta', { body: { cwd, name, ...(scope ? { scope } : {}), meta } }).then(wfShape),
    updateScript: (cwd, name, scope, content) => wfCall('update-script', { body: { cwd, name, ...(scope ? { scope } : {}), content } }).then(wfShape),
    stop: (runId) => wfCall('stop', { body: { runId } }).then(wfShape),
    timeline: (runId, signal) => wfCall('timeline', { query: { runId }, signal }).then(wfShape),
  };

  function wfErrorText(error, wt) {
    if (error instanceof WfApiError) {
      if (error.code === 'network') return wt('error.network', { message: error.message });
      if (error.code === 'shape') return wt('error.shape');
      return error.message;
    }
    return error && error.message ? error.message : String(error);
  }
  const wfErrorCode = (error) => (error instanceof WfApiError && error.code && error.code !== 'network' && error.code !== 'shape' ? error.code : '');
  const wfIsAbort = (error) => Boolean(error) && error.name === 'AbortError';

  function wfBasename(p) {
    const text = String(p || '').replace(/[\\/]+$/, '');
    return text.split(/[\\/]/).pop() || String(p || '');
  }

  function wfSameItem(left, right) {
    return Boolean(left && right) && left.name === right.name && (left.scope || 'global') === (right.scope || 'global');
  }

  function wfScopeOf(item) {
    return item && item.scope === 'project' ? 'project' : 'global';
  }

  function wfToProject(workspace) {
    if (typeof workspace === 'string') return { id: workspace, path: workspace, title: wfBasename(workspace) };
    const rootPath = String(workspace && (workspace.path || workspace.cwd || workspace.root || workspace.id || ''));
    return {
      id: String((workspace && workspace.id) || rootPath),
      path: rootPath,
      title: String((workspace && (workspace.title || workspace.name)) || wfBasename(rootPath)),
    };
  }

  function wfMainSessionId(sessionList) {
    if (!sessionList || typeof sessionList !== 'object') return null;
    if (typeof sessionList.activeId === 'string' && sessionList.activeId) return sessionList.activeId;
    if (typeof sessionList.currentId === 'string' && sessionList.currentId) return sessionList.currentId;
    if (Array.isArray(sessionList.items)) {
      const found = sessionList.items.find((s) => s && (s.active || s.selected) && s.id);
      if (found) return found.id;
    }
    return null;
  }

  function wfCompactJson(value) {
    if (!value || typeof value !== 'object') return '';
    const keys = Object.keys(value);
    if (keys.length === 0) return '';
    try { return JSON.stringify(value); } catch (error) { return ''; }
  }

  function wfArgsSummary(args) {
    if (!args || typeof args !== 'object') return '';
    const parts = [];
    for (const [key, value] of Object.entries(args)) {
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      parts.push(key + '=' + String(text).replace(/\s+/g, ' '));
    }
    return parts.join(' \u00b7 ');
  }

  function wfDurationText(ms, wt) {
    if (!Number.isFinite(ms)) return '';
    const seconds = Math.max(0, Math.floor(ms / 1000));
    if (seconds < 60) return wt(WF_DURATION_KEY.seconds, { s: seconds });
    if (seconds < 3600) return wt(WF_DURATION_KEY.minutes, { m: Math.floor(seconds / 60), s: seconds % 60 });
    if (seconds < 86400) return wt(WF_DURATION_KEY.hours, { h: Math.floor(seconds / 3600), m: Math.floor((seconds % 3600) / 60) });
    return wt(WF_DURATION_KEY.days, { d: Math.floor(seconds / 86400), h: Math.floor((seconds % 86400) / 3600) });
  }

  function wfSpanText(startedAt, endedAt, running, now, wt) {
    const start = Date.parse(startedAt);
    if (!Number.isFinite(start)) return '';
    if (endedAt) return wfDurationText(Date.parse(endedAt) - start, wt);
    if (!running) return '';
    const elapsed = wfDurationText(now - start, wt);
    return elapsed ? wt('timeline.runningFor', { duration: elapsed }) : '';
  }

  function wfDurationOf(record, running, now, wt) {
    if (record && Number.isFinite(record.durationMs)) return wfDurationText(record.durationMs, wt);
    const span = record ? wfSpanText(record.startedAt, record.endedAt, running, now, wt) : '';
    return span || WF_TIMELINE_UNKNOWN;
  }

  const wfStampFormatters = new Map();
  const wfRelativeFormatters = new Map();
  const wfClockFormatters = new Map();

  function wfStamp(iso, locale) {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return null;
    let formatter = wfStampFormatters.get(locale);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
      wfStampFormatters.set(locale, formatter);
    }
    return formatter.format(new Date(ms));
  }

  function wfRelative(iso, locale, wt, now) {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '';
    const minutes = Math.round((now - ms) / 60000);
    if (minutes === 0) return wt('time.justNow');
    const [unit, value] = Math.abs(minutes) < 60
      ? ['minute', minutes]
      : Math.abs(minutes) < 1440 ? ['hour', Math.round(minutes / 60)] : ['day', Math.round(minutes / 1440)];
    let formatter = wfRelativeFormatters.get(locale);
    if (!formatter) {
      formatter = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
      wfRelativeFormatters.set(locale, formatter);
    }
    return formatter.format(-value, unit);
  }

  function wfClockText(iso, locale) {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return typeof iso === 'string' ? iso : '';
    let formatter = wfClockFormatters.get(locale);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
      wfClockFormatters.set(locale, formatter);
    }
    return formatter.format(new Date(ms));
  }

  async function wfCopyText(text) {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(String(text));
        return true;
      }
    } catch (error) { /* fallback */ }
    try {
      const area = document.createElement('textarea');
      area.value = String(text);
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return Boolean(ok);
    } catch (error) {
      return false;
    }
  }

  function wfDownloadScript(name, scriptText) {
    if (typeof document === 'undefined' || !document.body || typeof Blob !== 'function' || typeof URL === 'undefined') return false;
    try {
      const blob = new Blob([String(scriptText || '')], { type: 'text/javascript;charset=utf-8' });
      const href = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = href;
      a.download = String(name || 'workflow') + '.dwf.js';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => { try { URL.revokeObjectURL(href); } catch (e) { /* ignore */ } }, 1000);
      return true;
    } catch (error) {
      return false;
    }
  }

