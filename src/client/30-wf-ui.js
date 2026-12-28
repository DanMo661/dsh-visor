  function mountWorkflows(ctx, bridge, React, ReactDOM) {
    const h = React.createElement;
    const { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback, useSyncExternalStore } = React;
    const useIsoLayoutEffect = useLayoutEffect || useEffect;

    ctx.effect(() => ctx.locale.register(WF_NS, WF_DICTS), WF_PLUGIN_ID + ': dictionaries');
    let boundWt = null;
    try {
      boundWt = ctx.locale && typeof ctx.locale.bind === 'function' ? ctx.locale.bind(WF_NS) : null;
    } catch (error) {
      boundWt = null;
    }
    const wt = (key, params) => {
      const lang = typeof bridge.currentLang === 'function' ? bridge.currentLang() : 'en';
      let text;
      try {
        text = typeof boundWt === 'function' ? boundWt(key, params) : undefined;
      } catch (error) {
        text = undefined;
      }
      if (typeof text !== 'string' || text === '' || text === key) {
        const dict = WF_DICTS[lang] || WF_DICTS.en;
        text = dict[key] ?? WF_DICTS.en[key] ?? WF_DICTS.zh[key] ?? key;
      }
      if (params && typeof text === 'string') {
        for (const name of Object.keys(params)) {
          const token = '{' + name + '}';
          if (text.indexOf(token) >= 0) text = text.split(token).join(String(params[name]));
        }
      }
      return text;
    };

    for (const stale of document.head.querySelectorAll('style[data-plugin="' + WF_STYLE_ID + '"]')) stale.remove();
    const wfStyle = document.createElement('style');
    wfStyle.textContent = WF_CSS;
    wfStyle.setAttribute('data-plugin', WF_STYLE_ID);
    document.head.appendChild(wfStyle);
    ctx.effect(() => () => wfStyle.remove(), WF_PLUGIN_ID + ': styles');

    const wfDelay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

    // Shared reactive stores for mounted run cards (Feature D collapse check), drawer, toast, and Hub navigation.
    const activeRunCards = new Map(); // runId/name -> count
    const cardPresenceListeners = new Set();
    const notifyCardPresence = () => { for (const fn of [...cardPresenceListeners]) { try { fn(); } catch (e) { /* ignore */ } } };
    const cardPresenceStore = {
      register(id, name) {
        const keys = [id ? 'id:' + id : '', name ? 'n:' + name : ''].filter(Boolean);
        for (const k of keys) activeRunCards.set(k, (activeRunCards.get(k) || 0) + 1);
        if (keys.length) notifyCardPresence();
        return () => {
          for (const k of keys) {
            const next = (activeRunCards.get(k) || 1) - 1;
            if (next <= 0) activeRunCards.delete(k);
            else activeRunCards.set(k, next);
          }
          if (keys.length) notifyCardPresence();
        };
      },
      has(id, name) {
        return Boolean((id && activeRunCards.has('id:' + id)) || (name && activeRunCards.has('n:' + name)));
      },
      subscribe(fn) { cardPresenceListeners.add(fn); return () => cardPresenceListeners.delete(fn); },
    };

    const drawerListeners = new Set();
    let drawerState = null; // null | { run, seq }
    const drawerStore = {
      getSnapshot: () => drawerState,
      subscribe(fn) { drawerListeners.add(fn); return () => drawerListeners.delete(fn); },
      open(run) {
        if (!run) return;
        drawerState = { run, seq: Date.now() + Math.random() };
        for (const fn of [...drawerListeners]) { try { fn(); } catch (e) { /* ignore */ } }
      },
      close() {
        if (!drawerState) return;
        drawerState = null;
        for (const fn of [...drawerListeners]) { try { fn(); } catch (e) { /* ignore */ } }
      },
    };

    const toastListeners = new Set();
    let globalToast = null;
    let globalToastTimer = null;
    const toastStore = {
      getSnapshot: () => globalToast,
      subscribe(fn) { toastListeners.add(fn); return () => toastListeners.delete(fn); },
      show(text, tone) {
        if (globalToastTimer) clearTimeout(globalToastTimer);
        globalToast = text ? { text: String(text), tone: tone || 'success', id: Date.now() + Math.random() } : null;
        for (const fn of [...toastListeners]) { try { fn(); } catch (e) { /* ignore */ } }
        if (globalToast && globalToast.tone !== 'error') {
          globalToastTimer = setTimeout(() => { toastStore.clear(); }, WF_NOTICE_MS);
        }
      },
      clear() {
        if (globalToastTimer) clearTimeout(globalToastTimer);
        globalToastTimer = null;
        if (!globalToast) return;
        globalToast = null;
        for (const fn of [...toastListeners]) { try { fn(); } catch (e) { /* ignore */ } }
      },
    };
    ctx.effect(() => () => { if (globalToastTimer) clearTimeout(globalToastTimer); }, WF_PLUGIN_ID + ': toast');

    const hubListeners = new Set();
    let hubNavState = { seq: 0, select: null };
    const hubNavStore = {
      getSnapshot: () => hubNavState,
      subscribe(fn) { hubListeners.add(fn); return () => hubListeners.delete(fn); },
      request(selectTarget) {
        hubNavState = { seq: hubNavState.seq + 1, select: selectTarget || null };
        for (const fn of [...hubListeners]) { try { fn(); } catch (e) { /* ignore */ } }
      },
    };

    // ---- Shared Hooks & SSE --------------------------------------------------------
    function useResource(load, { enabled = true, key = null } = {}) {
      const idle = () => ({ status: 'idle', data: undefined, error: undefined, key });
      const loading = () => ({ status: 'loading', data: undefined, error: undefined, key });
      const [state, setState] = useState(enabled ? loading : idle);
      const [attempt, setAttempt] = useState(0);
      const loadRef = useRef(load);
      loadRef.current = load;
      const generation = useRef(0);
      const keyRef = useRef(key);
      useEffect(() => {
        const id = ++generation.current;
        const changed = keyRef.current !== key;
        keyRef.current = key;
        if (!enabled) return undefined;
        const controller = new AbortController();
        let alive = true;
        setState((prev) => (changed || prev.data === undefined ? loading() : { status: 'refreshing', data: prev.data, error: undefined, key }));
        Promise.resolve()
          .then(() => loadRef.current(controller.signal))
          .then(
            (data) => { if (alive && id === generation.current) setState({ status: 'ready', data, error: undefined, key }); },
            (error) => {
              if (!alive || id !== generation.current || wfIsAbort(error)) return;
              setState((prev) => ({ status: 'error', data: prev.data, error, key }));
            },
          );
        return () => { alive = false; controller.abort(); };
      }, [enabled, key, attempt]);
      const retry = useCallback(() => setAttempt((value) => value + 1), []);
      const current = state.key === key ? state : (enabled ? loading() : idle());
      return useMemo(() => ({ ...current, retry }), [current, retry]);
    }

    function useInterval(ms, callback) {
      const callbackRef = useRef(callback);
      callbackRef.current = callback;
      useEffect(() => {
        if (ms == null) return undefined;
        const id = setInterval(() => callbackRef.current(), ms);
        return () => clearInterval(id);
      }, [ms]);
    }

    function useDocumentVisible() {
      const [visible, setVisible] = useState(() => typeof document === 'undefined' || document.visibilityState !== 'hidden');
      useEffect(() => {
        if (typeof document === 'undefined') return undefined;
        const onChange = () => setVisible(document.visibilityState !== 'hidden');
        document.addEventListener('visibilitychange', onChange);
        return () => document.removeEventListener('visibilitychange', onChange);
      }, []);
      return visible;
    }

    function useTick(ms) {
      const [now, setNow] = useState(() => Date.now());
      useInterval(ms, () => setNow(Date.now()));
      return now;
    }

    // EventSource SSE updates with automatic polling fallback.
    function useWorkflowEvents({ enabled, onRuns, onTimeline }) {
      const [sseOk, setSseOk] = useState(false);
      const runsRef = useRef(onRuns);
      const timelineRef = useRef(onTimeline);
      runsRef.current = onRuns;
      timelineRef.current = onTimeline;
      useEffect(() => {
        if (!enabled || typeof EventSource !== 'function') {
          setSseOk(false);
          return undefined;
        }
        let closed = false;
        let source = null;
        try {
          source = new EventSource(WF_API + '/events');
        } catch (error) {
          setSseOk(false);
          return undefined;
        }
        source.onopen = () => {
          if (!closed) setSseOk(true);
        };
        source.onerror = () => {
          if (!closed) setSseOk(false);
        };
        const handleMsg = (event) => {
          if (closed || !event || typeof event.data !== 'string') return;
          try {
            const payload = JSON.parse(event.data);
            if (!payload || typeof payload !== 'object') return;
            if (payload.type === 'runs' && typeof runsRef.current === 'function') runsRef.current(payload);
            else if (payload.type === 'timeline' && typeof timelineRef.current === 'function') timelineRef.current(payload);
          } catch (error) { /* ignore malformed frame */ }
        };
        source.onmessage = handleMsg;
        source.addEventListener('runs', handleMsg);
        source.addEventListener('timeline', handleMsg);
        return () => {
          closed = true;
          try { source.close(); } catch (error) { /* ignore */ }
        };
      }, [enabled]);
      return sseOk;
    }

    // ---- Glyphs & Small Primitives -------------------------------------------------
    function glyph(props, ...children) {
      return h('svg', {
        viewBox: '0 0 16 16', width: 16, height: 16, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, ...props,
      }, ...children);
    }

    const flowGlyph = (props) => glyph(props,
      h('rect', { key: 'a', x: 5, y: 1.75, width: 6, height: 3.5, rx: 1.25 }),
      h('rect', { key: 'b', x: 1, y: 10.75, width: 6, height: 3.5, rx: 1.25 }),
      h('rect', { key: 'c', x: 9, y: 10.75, width: 6, height: 3.5, rx: 1.25 }),
      h('path', { key: 'd', d: 'M8 5.25v1.25a1.5 1.5 0 0 1-1.5 1.5h-1A1.5 1.5 0 0 0 4 9.5v1.25' }),
      h('path', { key: 'e', d: 'M8 6.5a1.5 1.5 0 0 0 1.5 1.5h1A1.5 1.5 0 0 1 12 9.5v1.25' }));

    const Glyph = {
      plus: () => glyph({}, h('path', { d: 'M8 3v10M3 8h10' })),
      close: () => glyph({}, h('path', { d: 'M4 4l8 8M12 4l-8 8' })),
      chevron: () => glyph({ width: 12, height: 12 }, h('path', { d: 'M4 6l4 4 4-4' })),
      back: () => glyph({ width: 14, height: 14 }, h('path', { d: 'M9.5 3.5L5 8l4.5 4.5' })),
      folder: () => glyph({}, h('path', { d: 'M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.5 1.5h4.7A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z' })),
      search: () => glyph({}, h('circle', { cx: 7, cy: 7, r: 4.25 }), h('path', { d: 'M10.25 10.25L13.5 13.5' })),
      play: () => glyph({}, h('path', { d: 'M5.5 3.5v9l7-4.5z', fill: 'currentColor', stroke: 'none' })),
      copy: () => glyph({}, h('rect', { x: 5.5, y: 5.5, width: 8, height: 8, rx: 1.5 }), h('path', { d: 'M10.5 3.5v-1a1 1 0 0 0-1-1h-7a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h1' })),
      check: () => glyph({}, h('path', { d: 'M3.5 8.5l3 3 6-7' })),
      warn: (props) => glyph(props, h('path', { d: 'M8 2.5l6 10.5H2z' }), h('path', { d: 'M8 6.5v3' }), h('path', { d: 'M8 11.25h.01' })),
      open: () => glyph({}, h('path', { d: 'M6.5 3.5h-3v9h9v-3' }), h('path', { d: 'M9.5 2.5h4v4M13.5 2.5l-6 6' })),
      up: () => glyph({}, h('path', { d: 'M4.5 9.5L8 6l3.5 3.5' })),
      pencil: () => glyph({}, h('path', { d: 'M9.5 3.5l3 3M3 13l.75-3.25 7-7a1.06 1.06 0 0 1 1.5 0l1 1a1.06 1.06 0 0 1 0 1.5l-7 7z' })),
      refresh: () => glyph({ width: 14, height: 14 }, h('path', { d: 'M13 8a5 5 0 1 1-1.35-3.42' }), h('path', { d: 'M13 2.75v2.75h-2.75' })),
      upload: () => glyph({ width: 14, height: 14 }, h('path', { d: 'M8 10V3M5 5.5L8 2.5l3 3' }), h('path', { d: 'M3 10.5v2a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-2' })),
      download: () => glyph({ width: 14, height: 14 }, h('path', { d: 'M8 2.5v7M5 7l3 3 3-3' }), h('path', { d: 'M3 10.5v2a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-2' })),
      more: () => glyph({ width: 14, height: 14 }, h('circle', { cx: 3.5, cy: 8, r: 1, fill: 'currentColor', stroke: 'none' }), h('circle', { cx: 8, cy: 8, r: 1, fill: 'currentColor', stroke: 'none' }), h('circle', { cx: 12.5, cy: 8, r: 1, fill: 'currentColor', stroke: 'none' })),
      bookmark: () => glyph({ width: 12, height: 12 }, h('path', { d: 'M4 2.5h8a.5.5 0 0 1 .5.5v10.5L8 10.5 3.5 13.5V3a.5.5 0 0 1 .5-.5z' })),
      timeline: () => glyph({ width: 12, height: 12 }, h('circle', { cx: 4, cy: 4, r: 1.5 }), h('circle', { cx: 4, cy: 12, r: 1.5 }), h('path', { d: 'M4 5.5v5M7.5 4h5M7.5 8h4M7.5 12h5' })),
      star: (filled) => glyph({ width: 13, height: 13 }, h('path', { d: 'M8 2.2l1.8 3.6 4 .6-2.9 2.8.7 4-3.6-1.9-3.6 1.9.7-4-2.9-2.8 4-.6z', fill: filled ? 'currentColor' : 'none' })),
      clock: () => glyph({ width: 13, height: 13 }, h('circle', { cx: 8, cy: 8, r: 5.5 }), h('path', { d: 'M8 4.8V8l2.2 1.4' })),
      template: () => glyph({ width: 13, height: 13 }, h('rect', { x: 2.2, y: 2.5, width: 11.6, height: 11, rx: 1.8 }), h('path', { d: 'M2.2 6h11.6M6.5 6v7.5' })),
    };

    const WF_FALLBACK_SETTINGS = { modules: { workflows: true } };
    const WF_NO_PINS = { getSnapshot: () => WF_EMPTY, subscribe: () => () => {}, has: () => false, toggle() {} };
    const wfSettingsStore = bridge.visorSettingsStore || { getSnapshot: () => WF_FALLBACK_SETTINGS, subscribe: () => () => {} };
    const wfPins = bridge.wfPinsStore || WF_NO_PINS;

    const CARD_GLYPH = {
      chevron: (props) => glyph(props, h('path', { d: 'M4 6l4 4 4-4' })),
      check: (props) => glyph(props, h('path', { d: 'M3.5 8.5l3 3 6-7' })),
      cross: (props) => glyph(props, h('path', { d: 'M5 5l6 6M11 5l-6 6' })),
      stop: (props) => glyph(props, h('rect', { x: 4, y: 4, width: 8, height: 8, rx: 1.5, fill: 'currentColor', stroke: 'none' })),
      close: (props) => glyph(props, h('path', { d: 'M4 4l8 8M12 4l-8 8' })),
      open: (props) => glyph(props, h('path', { d: 'M6.5 3.5h-3v9h9v-3' }), h('path', { d: 'M9.5 2.5h4v4M13.5 2.5l-6 6' })),
      script: (props) => glyph(props, h('path', { d: 'M4.5 2.5h5.5l2.5 2.5v8a.5.5 0 0 1-.5.5h-7a.5.5 0 0 1-.5-.5v-10a.5.5 0 0 1 .5-.5z' }), h('path', { d: 'M6 8.5h4M6 10.5h4' })),
      go: (props) => glyph(props, h('path', { d: 'M5.5 10.5l5-5' }), h('path', { d: 'M6.5 5.5h4v4' })),
      play: (props) => glyph(props, h('path', { d: 'M5.5 3.5v9l7-4.5z', fill: 'currentColor', stroke: 'none' })),
      loader: (props) => glyph({ ...props, className: 'dwf-rc-spin' }, h('path', { d: 'M13.5 8a5.5 5.5 0 1 1-3.8-5.25' })),
      repeat: (props) => glyph(props, h('path', { d: 'M11 4.5H5.5a3 3 0 0 0 0 6H9' }), h('path', { d: 'M8.5 2.5l2 2-2 2M9.5 12.5l2-2-2-2' })),
      pencil: (props) => glyph(props, h('path', { d: 'M9.5 3.5l3 3M3 13l.75-3.25 7-7a1.06 1.06 0 0 1 1.5 0l1 1a1.06 1.06 0 0 1 0 1.5l-7 7z' })),
    };

    function Button({ variant = 'outline', size = 'md', busy, icon, className, children, disabled, ...rest }) {
      return h('button', {
        type: 'button',
        className: wfCls('dwf-btn', variant && 'dwf-btn--' + variant, size === 'sm' && 'dwf-btn--sm', size === 'icon' && 'dwf-btn--icon', className),
        'aria-busy': busy || undefined,
        disabled: busy || disabled,
        ...rest,
      }, busy ? h('span', { className: 'dwf-spinner', key: 'busy' }) : icon, children);
    }

    function Tag({ kind, label, title }) {
      return h('span', { className: wfCls('dwf-tag', kind && 'dwf-tag--' + kind), title }, label);
    }
    const SCOPE_KEY = {
      project: { label: 'scope.project', hint: 'scope.project.hint' },
      global: { label: 'scope.global', hint: 'scope.global.hint' },
    };
    const ScopeTag = ({ scope }) => Tag({ kind: scope, label: wt(SCOPE_KEY[scope].label), title: wt(SCOPE_KEY[scope].hint) });

    function ErrorBox({ title, error, onRetry, compact }) {
      const code = wfErrorCode(error);
      return h('div', { className: wfCls('dwf-errorBox', compact && 'dwf-errorBox--compact'), role: 'alert' },
        h('span', { className: 'dwf-errorBoxIcon' }, Glyph.warn({ width: compact ? 16 : 24, height: compact ? 16 : 24 })),
        h('div', { className: 'dwf-errorBoxBody' },
          h('p', { className: 'dwf-errorBoxTitle' }, title),
          h('p', { className: 'dwf-errorBoxText' }, wfErrorText(error, wt), code ? h('span', { className: 'dwf-errorBoxCode' }, code) : null)),
        onRetry ? h(Button, { variant: 'outline', size: 'sm', onClick: onRetry }, wt('action.retry')) : null);
    }

    function State({ icon, title, children, action, role = 'status' }) {
      return h('div', { className: 'dwf-state' },
        icon,
        h('div', { className: 'dwf-stateBody', role }, title ? h('h2', { className: 'dwf-stateTitle' }, title) : null, children),
        action);
    }
    const Loading = ({ label }) => State({ icon: h('span', { className: 'dwf-spinner', 'aria-hidden': true }), children: label ? h('p', null, label) : null });
    const Blank = ({ size }) => flowGlyph({ width: size, height: size, className: 'dwf-stateIcon' });
    function ErrorState({ title, error, onRetry }) {
      const code = wfErrorCode(error);
      return State({
        role: 'alert',
        icon: h('span', { className: 'dwf-stateIcon' }, Glyph.warn({ width: 24, height: 24 })),
        title,
        children: h('p', { className: 'dwf-stateDetail' }, wfErrorText(error, wt), code ? h('span', { className: 'dwf-errorBoxCode' }, code) : null),
        action: onRetry ? h(Button, { variant: 'outline', onClick: onRetry }, wt('action.retry')) : null,
      });
    }

    const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
    const wfFocusables = (root) => (root ? Array.from(root.querySelectorAll(FOCUSABLE)) : []);

    function computeAnchoredPos(anchorEl, boxW, boxH, alignRight) {
      if (!anchorEl || typeof anchorEl.getBoundingClientRect !== 'function' || typeof window === 'undefined') {
        return { top: 80, left: 80 };
      }
      const rect = anchorEl.getBoundingClientRect();
      const vw = window.innerWidth || 1024;
      const vh = window.innerHeight || 768;
      let left = alignRight ? rect.right - boxW : rect.left;
      left = Math.max(12, Math.min(left, vw - boxW - 12));
      let top = rect.bottom + 6;
      if (top + boxH > vh - 12 && rect.top - boxH - 6 >= 12) top = rect.top - boxH - 6;
      else top = Math.max(12, Math.min(top, vh - boxH - 12));
      return { top: Math.round(top), left: Math.round(left) };
    }

    function Dialog({ title, intro, onClose, busy, initialFocus, returnFocusTo, footer, children }) {
      const panelRef = useRef(null);
      const titleId = useMemo(() => 'dwf-dialog-title-' + Math.random().toString(36).slice(2), []);
      useEffect(() => {
        const previous = typeof document !== 'undefined' ? document.activeElement : null;
        const panel = panelRef.current;
        if (panel) {
          const target = (initialFocus && panel.querySelector(initialFocus)) || wfFocusables(panel)[0] || panel;
          if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
        }
        return () => {
          let trigger = null;
          try { trigger = returnFocusTo ? returnFocusTo() : null; } catch (error) { trigger = null; }
          const target = trigger && trigger.isConnected ? trigger : previous;
          if (target && target.isConnected && typeof target.focus === 'function') target.focus({ preventScroll: true });
        };
      }, []);
      const onKeyDown = (event) => {
        if (event.key === 'Escape') {
          if (busy) return;
          event.preventDefault();
          event.stopPropagation();
          onClose();
          return;
        }
        const panel = panelRef.current;
        if (event.key !== 'Tab' || !panel) return;
        const nodes = wfFocusables(panel);
        if (nodes.length === 0) {
          event.preventDefault();
          panel.focus();
          return;
        }
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        const active = document.activeElement;
        if (event.shiftKey && (active === first || active === panel)) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (active === last || active === panel)) {
          event.preventDefault();
          first.focus();
        }
      };
      if (typeof document === 'undefined' || !document.body) return null;
      return ReactDOM.createPortal(
        h('div', {
          className: 'dwf-overlay',
          'data-window-drag-exclude': '',
          onKeyDown,
          onMouseDown: (event) => { if (event.target === event.currentTarget && !busy) onClose(); },
        },
          h('div', { className: 'dwf-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId, ref: panelRef, tabIndex: -1 },
            h('div', { className: 'dwf-dialogHeader' },
              h('div', { className: 'dwf-dialogHeading' },
                h('h2', { id: titleId, className: 'dwf-dialogTitle' }, title),
                intro ? h('p', { className: 'dwf-dialogIntro' }, intro) : null),
              h('button', { type: 'button', className: 'dwf-btn dwf-btn--icon', 'aria-label': wt('dialog.close'), disabled: Boolean(busy), onClick: onClose }, Glyph.close())),
            h('div', { className: 'dwf-dialogBody' }, children),
            footer ? h('div', { className: 'dwf-dialogFooter' }, footer) : null)),
        document.body,
      );
    }

    // ---- Form Fields & Dialogs -----------------------------------------------------
    function initialValues(specs) {
      const values = {};
      for (const [name, spec] of Object.entries(specs)) {
        if (!spec || spec.default === undefined) values[name] = '';
        else if (spec.type === 'json') values[name] = JSON.stringify(spec.default);
        else values[name] = String(spec.default);
      }
      return values;
    }

    function buildArgs(specs, values) {
      const args = {};
      const errors = {};
      for (const [name, spec] of Object.entries(specs)) {
        const type = (spec && spec.type) || 'string';
        const text = String(values[name] ?? '').trim();
        if (text === '') {
          if (spec && spec.required) errors[name] = 'run.required';
          continue;
        }
        if (type === 'number') {
          const value = Number(text);
          if (!Number.isFinite(value)) errors[name] = 'run.number';
          else args[name] = value;
        } else if (type === 'boolean') {
          args[name] = text === 'true';
        } else if (type === 'json') {
          try { args[name] = JSON.parse(text); } catch (error) { errors[name] = 'run.json'; }
        } else {
          args[name] = text;
        }
      }
      return { args, errors };
    }

    function presetText(type, value) {
      if (value === undefined || value === null) return undefined;
      if (type === 'json') {
        try { return JSON.stringify(value); } catch (error) { return undefined; }
      }
      return typeof value === 'string' ? value : String(value);
    }

    function presetSpecs(specs, preset) {
      const extra = {};
      if (preset && typeof preset === 'object') {
        for (const name of Object.keys(preset)) {
          if (!Object.prototype.hasOwnProperty.call(specs, name)) extra[name] = { type: 'string', required: false };
        }
      }
      return { specs: { ...specs, ...extra }, extra: Object.keys(extra) };
    }

    function Field({ name, spec, value, error, onChange }) {
      const type = (spec && spec.type) || 'string';
      const required = Boolean(spec && spec.required);
      const id = 'dwf-arg-' + name;
      const errId = id + '-error';
      const common = {
        id,
        className: 'dwf-input',
        value,
        'data-arg': name,
        'aria-required': required ? 'true' : undefined,
        'aria-invalid': error ? 'true' : undefined,
        'aria-describedby': error ? errId : undefined,
      };
      let control;
      if (type === 'boolean') {
        control = h('select', { ...common, onChange: (event) => onChange(name, event.target.value) },
          h('option', { value: '' }, wt('args.none')),
          h('option', { value: 'true' }, 'true'),
          h('option', { value: 'false' }, 'false'));
      } else if (type === 'number') {
        control = h('input', { ...common, type: 'text', inputMode: 'decimal', onChange: (event) => onChange(name, event.target.value) });
      } else if (type === 'json') {
        control = h('textarea', { ...common, className: 'dwf-input dwf-input--code', spellCheck: false, onChange: (event) => onChange(name, event.target.value) });
      } else {
        control = h('input', { ...common, type: 'text', onChange: (event) => onChange(name, event.target.value) });
      }
      return h('div', { className: 'dwf-field' },
        h('label', { className: 'dwf-label', htmlFor: id },
          name,
          required ? h('span', { className: 'dwf-required', 'aria-hidden': true }, '*') : null,
          h('span', { className: 'dwf-labelType' }, type)),
        control,
        spec && spec.description ? h('p', { className: 'dwf-hint' }, spec.description) : null,
        error ? h('p', { className: 'dwf-fieldError', id: errId, role: 'alert' }, error) : null);
    }

    function RunDialog({ workflow, preset, projects, defaultCwd, onSubmit, onClose, returnFocusTo }) {
      const declared = workflow && workflow.args && typeof workflow.args === 'object' ? workflow.args : {};
      const { specs } = presetSpecs(declared, preset);
      const names = Object.keys(specs);
      const isGlobal = workflow && wfScopeOf(workflow) === 'global';
      const projectList = Array.isArray(projects) ? projects : WF_EMPTY;
      const [runCwd, setRunCwd] = useState(() => defaultCwd || (projectList[0] ? projectList[0].path : ''));
      const [values, setValues] = useState(() => {
        const next = initialValues(specs);
        for (const [name, spec] of Object.entries(specs)) {
          const text = presetText((spec && spec.type) || 'string', preset && typeof preset === 'object' ? preset[name] : undefined);
          if (text !== undefined) next[name] = text;
        }
        return next;
      });
      const [errors, setErrors] = useState({});
      const [submitting, setSubmitting] = useState(false);
      const [failure, setFailure] = useState(null);
      const alive = useRef(true);
      const formRef = useRef(null);
      useEffect(() => () => { alive.current = false; }, []);
      const change = (name, value) => {
        setValues((prev) => ({ ...prev, [name]: value }));
        setErrors((prev) => (prev[name] ? { ...prev, [name]: undefined } : prev));
      };
      const submit = async (event) => {
        event.preventDefault();
        if (submitting) return;
        const { args, errors: found } = buildArgs(specs, values);
        const firstBad = names.find((name) => found[name]);
        setErrors(found);
        if (firstBad) {
          const field = formRef.current && formRef.current.querySelector('[data-arg="' + firstBad + '"]');
          if (field) field.focus();
          return;
        }
        setSubmitting(true);
        setFailure(null);
        try {
          await onSubmit(args, runCwd || defaultCwd);
        } catch (error) {
          if (alive.current) setFailure(error);
        } finally {
          if (alive.current) setSubmitting(false);
        }
      };
      const shown = names.filter((name) => errors[name]);
      return h(Dialog, {
        title: wt('run.title', { name: workflow.name }),
        intro: workflow.shadowed ? wt('run.global') : wt('run.intro'),
        onClose,
        busy: submitting,
        initialFocus: isGlobal && projectList.length > 0 ? '#dwf-run-cwd' : '[data-arg]',
        returnFocusTo,
        footer: [
          h(Button, { key: 'cancel', disabled: submitting, onClick: onClose }, wt('action.cancel')),
          h(Button, { key: 'run', variant: 'primary', busy: submitting, type: 'submit', form: 'dwf-run-form' }, Glyph.play(), wt('run.submit')),
        ],
      },
        h('form', { id: 'dwf-run-form', ref: formRef, noValidate: true, onSubmit: submit },
          failure ? h(ErrorBox, { key: 'failure', title: wt('run.error'), error: failure, compact: true }) : null,
          isGlobal && projectList.length > 0
            ? h('div', { className: 'dwf-field', key: 'cwd-picker' },
              h('label', { className: 'dwf-label', htmlFor: 'dwf-run-cwd' }, wt('hub.runIn')),
              h('select', {
                id: 'dwf-run-cwd',
                className: 'dwf-input',
                value: runCwd,
                onChange: (event) => setRunCwd(event.target.value),
              }, projectList.map((entry) => h('option', { key: entry.id, value: entry.path }, entry.title || entry.path))))
            : null,
          shown.length ? h('p', { className: 'dwf-formAlert', role: 'alert' }, wt('run.invalid')) : null,
          names.length === 0 ? h('p', { className: 'dwf-hint' }, wt('run.noArgs')) : null,
          names.map((name) => h(Field, { key: name, name, spec: specs[name], value: values[name], error: errors[name] ? wt(errors[name], { name }) : undefined, onChange: change }))));
    }

    function CreateDialog({ onSubmit, onClose, returnFocusTo }) {
      const [brief, setBrief] = useState('');
      const [missing, setMissing] = useState(false);
      const [submitting, setSubmitting] = useState(false);
      const [failure, setFailure] = useState(null);
      const alive = useRef(true);
      useEffect(() => () => { alive.current = false; }, []);
      const submit = async (event) => {
        event.preventDefault();
        if (submitting) return;
        const text = brief.trim();
        if (text === '') { setMissing(true); return; }
        setSubmitting(true);
        setFailure(null);
        try {
          await onSubmit(text);
        } catch (error) {
          if (alive.current) setFailure(error);
        } finally {
          if (alive.current) setSubmitting(false);
        }
      };
      return h(Dialog, {
        title: wt('create.title'),
        intro: wt('create.intro'),
        onClose,
        busy: submitting,
        initialFocus: 'textarea',
        returnFocusTo,
        footer: [
          h(Button, { key: 'cancel', disabled: submitting, onClick: onClose }, wt('action.cancel')),
          h(Button, { key: 'start', variant: 'primary', busy: submitting, type: 'submit', form: 'dwf-create-form' }, Glyph.plus(), wt('create.submit')),
        ],
      },
        h('form', { id: 'dwf-create-form', noValidate: true, onSubmit: submit },
          failure ? h(ErrorBox, { key: 'failure', title: wt('create.error'), error: failure, compact: true }) : null,
          h('div', { className: 'dwf-field' },
            h('label', { className: 'dwf-label', htmlFor: 'dwf-create-brief' }, wt('create.label'), h('span', { className: 'dwf-required', 'aria-hidden': true }, '*')),
            h('textarea', {
              id: 'dwf-create-brief',
              className: 'dwf-input',
              value: brief,
              placeholder: wt('create.placeholder'),
              'aria-invalid': missing ? 'true' : undefined,
              'aria-describedby': missing ? 'dwf-create-error' : undefined,
              onChange: (event) => { setBrief(event.target.value); setMissing(false); },
            }),
            missing ? h('p', { className: 'dwf-fieldError', id: 'dwf-create-error', role: 'alert' }, wt('create.required')) : null)));
    }

    const REVISE_GLOBAL = '\u5b83\u662f\u5168\u5c40\u5de5\u4f5c\u6d41\uff0c\u4fdd\u5b58\u65f6\u4fdd\u6301 scope: "global"\u3002';
    function reviseBrief(workflow, supplement) {
      const head = '\u8bf7\u4fee\u8ba2\u5de5\u4f5c\u6d41\u300c' + workflow.name + '\u300d\uff08' + (workflow.path || '') + '\uff09';
      const extra = String(supplement || '').trim();
      let brief = extra ? head + '\uff1a' + extra : head;
      if (workflow.scope === 'global') brief += '\n' + REVISE_GLOBAL;
      return brief;
    }

    function ReviseDialog({ workflow, onSubmit, onClose, returnFocusTo }) {
      const [text, setText] = useState('');
      const [submitting, setSubmitting] = useState(false);
      const [failure, setFailure] = useState(null);
      const alive = useRef(true);
      useEffect(() => () => { alive.current = false; }, []);
      const submit = async (event) => {
        event.preventDefault();
        if (submitting) return;
        setSubmitting(true);
        setFailure(null);
        try {
          await onSubmit(text);
        } catch (error) {
          if (alive.current) setFailure(error);
        } finally {
          if (alive.current) setSubmitting(false);
        }
      };
      return h(Dialog, {
        title: wt('revise.title', { name: workflow.name }),
        intro: wt('revise.intro'),
        onClose,
        busy: submitting,
        initialFocus: 'textarea',
        returnFocusTo,
        footer: [
          h(Button, { key: 'cancel', disabled: submitting, onClick: onClose }, wt('action.cancel')),
          h(Button, { key: 'start', variant: 'primary', busy: submitting, type: 'submit', form: 'dwf-revise-form' }, Glyph.pencil(), wt('create.submit')),
        ],
      },
        h('form', { id: 'dwf-revise-form', noValidate: true, onSubmit: submit },
          failure ? h(ErrorBox, { key: 'failure', title: wt('create.error'), error: failure, compact: true }) : null,
          workflow.path ? h('code', { key: 'path', className: 'dwf-deletePath' }, workflow.path) : null,
          h('div', { className: 'dwf-field' },
            h('label', { className: 'dwf-label', htmlFor: 'dwf-revise-brief' }, wt('revise.label'), h('span', { className: 'dwf-optional' }, wt('revise.optional'))),
            h('textarea', {
              id: 'dwf-revise-brief',
              className: 'dwf-input',
              value: text,
              placeholder: wt('revise.placeholder'),
              onChange: (event) => setText(event.target.value),
            })),
          h('div', { className: 'dwf-field' },
            h('span', { className: 'dwf-label' }, wt('revise.preview')),
            h('code', { className: 'dwf-briefPreview' }, reviseBrief(workflow, text)))));
    }

    function DeleteDialog({ workflow, pending, error, onConfirm, onClose, returnFocusTo }) {
      return h(Dialog, {
        title: wt('delete.title', { name: workflow.name }),
        onClose,
        busy: pending,
        initialFocus: '[data-dwf-cancel]',
        returnFocusTo,
        footer: [
          h(Button, { key: 'cancel', disabled: pending, onClick: onClose, 'data-dwf-cancel': '' }, wt('action.cancel')),
          h(Button, { key: 'confirm', variant: 'dangerSolid', busy: pending, onClick: onConfirm }, wt('delete.confirm')),
        ],
      },
        error ? h(ErrorBox, { key: 'failure', title: wt('action.failed'), error, compact: true }) : null,
        h('p', { key: 'body', className: 'dwf-hint' }, wt('delete.body')),
        workflow.shadowed ? h('p', { key: 'global', className: 'dwf-hint' }, wt('delete.global')) : null,
        workflow.path ? h('code', { key: 'path', className: 'dwf-deletePath' }, workflow.path) : null);
    }

    function MoveToProjectDialog({ workflow, projectTitle, pending, error, onConfirm, onClose, returnFocusTo }) {
      return h(Dialog, {
        title: wt('hub.moveToProject'),
        onClose,
        busy: pending,
        initialFocus: '[data-dwf-cancel]',
        returnFocusTo,
        footer: [
          h(Button, { key: 'cancel', disabled: pending, onClick: onClose, 'data-dwf-cancel': '' }, wt('action.cancel')),
          h(Button, { key: 'confirm', variant: 'primary', busy: pending, onClick: onConfirm }, wt('hub.moveConfirm')),
        ],
      },
        error ? h(ErrorBox, { key: 'failure', title: wt('action.failed'), error, compact: true }) : null,
        h('p', { className: 'dwf-hint' }, wt('hub.movePrompt', { name: workflow.name, project: projectTitle || '' })));
    }

    function ImportOverwriteDialog({ name, pending, error, onConfirm, onClose, returnFocusTo }) {
      return h(Dialog, {
        title: wt('hub.import'),
        onClose,
        busy: pending,
        initialFocus: '[data-dwf-cancel]',
        returnFocusTo,
        footer: [
          h(Button, { key: 'cancel', disabled: pending, onClick: onClose, 'data-dwf-cancel': '' }, wt('action.cancel')),
          h(Button, { key: 'confirm', variant: 'primary', busy: pending, onClick: onConfirm }, wt('hub.importConfirm')),
        ],
      },
        error ? h(ErrorBox, { key: 'failure', title: wt('action.failed'), error, compact: true }) : null,
        h('p', { className: 'dwf-hint' }, wt('hub.importOverwrite', { name })));
    }

    // ---- Detail / MetaEditor / RunsSection -----------------------------------------
    function ScriptBlock({ script, path, onCopyPath, onSaveScript }) {
      const [copyState, setCopyState] = useState('idle');
      const [editing, setEditing] = useState(false);
      const [draft, setDraft] = useState('');
      const [saving, setSaving] = useState(false);
      const [saveErr, setSaveErr] = useState('');
      const alive = useRef(true);
      const timer = useRef(null);
      useEffect(() => () => { alive.current = false; if (timer.current) clearTimeout(timer.current); }, []);
      useEffect(() => { setEditing(false); setSaveErr(''); }, [path]);
      const sourceText = typeof script === 'string' ? script : '';
      const lines = sourceText ? sourceText.replace(/\n$/, '').split('\n').length : 0;
      const dirty = editing && draft !== sourceText;
      const copy = async () => {
        const ok = await wfCopyText(sourceText);
        if (!alive.current) return;
        setCopyState(ok ? 'done' : 'fail');
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => { if (alive.current) setCopyState('idle'); }, 2000);
      };
      const startEdit = () => {
        setDraft(sourceText);
        setSaveErr('');
        setEditing(true);
      };
      const submitEdit = async () => {
        if (!onSaveScript || saving) return;
        setSaving(true);
        setSaveErr('');
        try {
          await onSaveScript(draft);
          if (!alive.current) return;
          setEditing(false);
        } catch (error) {
          if (alive.current) setSaveErr(wt('detail.script.saveFailed', { message: wfErrorText(error, wt) }));
        } finally {
          if (alive.current) setSaving(false);
        }
      };
      const label = copyState === 'done' ? wt('detail.copied') : copyState === 'fail' ? wt('detail.copyFailed') : wt('detail.copy');
      return h('div', { className: 'dwf-script' },
        h('div', { className: 'dwf-scriptBar' },
          h('span', null, wt('detail.script'), lines ? ' \u00b7 ' + wt('detail.script.lines', { count: lines }) : ''),
          h('span', { className: 'dwf-scriptTools' },
            onSaveScript && !editing ? h(Button, { size: 'sm', variant: 'ghost', onClick: startEdit, icon: Glyph.pencil() }, wt('detail.script.edit')) : null,
            h(Button, { size: 'sm', variant: 'ghost', onClick: copy, 'aria-label': wt('detail.copy'), title: wt('detail.copy'), icon: copyState === 'done' ? Glyph.check() : Glyph.copy() }, label),
            onCopyPath && path ? h(Button, { size: 'sm', variant: 'ghost', onClick: onCopyPath, 'aria-label': wt('detail.copyPath'), title: path }, wt('detail.copyPath')) : null)),
        editing
          ? h('div', { className: 'dwf-scriptEdit' },
            saveErr ? h('div', { className: 'dwf-scriptErr', role: 'alert' }, saveErr) : null,
            h('textarea', {
              className: 'dwf-scriptArea',
              value: draft,
              spellCheck: false,
              'aria-label': wt('detail.script'),
              onChange: (event) => setDraft(event.target.value),
              onKeyDown: (event) => {
                if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                  event.preventDefault();
                  void submitEdit();
                }
              },
            }),
            h('div', { className: 'dwf-scriptFoot' },
              h('span', { className: dirty ? 'dwf-scriptDirty' : 'dwf-optional' }, dirty ? wt('detail.script.dirty') : wt('detail.script.editHint')),
              h('span', { className: 'dwf-scriptTools' },
                h(Button, { size: 'sm', variant: 'ghost', disabled: saving, onClick: () => { setEditing(false); setSaveErr(''); } }, wt('detail.script.cancel')),
                h(Button, { size: 'sm', variant: 'primary', busy: saving, disabled: !dirty, onClick: submitEdit }, wt('detail.script.save')))))
          : h('pre', { tabIndex: 0, 'aria-label': wt('detail.script') }, h('code', null, sourceText)));
    }

    function displayDefault(value) {
      if (value === null) return h('code', { className: 'dwf-code' }, 'null');
      if (typeof value === 'string') return h('code', { className: 'dwf-code' }, value);
      try { return h('code', { className: 'dwf-code' }, JSON.stringify(value)); } catch (e) { return String(value); }
    }

    function ArgsTable({ args }) {
      return h('table', { className: 'dwf-table' },
        h('thead', null, h('tr', null,
          h('th', { scope: 'col' }, wt('args.name')), h('th', { scope: 'col' }, wt('args.type')), h('th', { scope: 'col' }, wt('args.required')),
          h('th', { scope: 'col' }, wt('args.default')), h('th', { scope: 'col' }, wt('args.description')))),
        h('tbody', null, Object.keys(args).map((name) => {
          const spec = args[name] || {};
          return h('tr', { key: name },
            h('td', null, h('code', { className: 'dwf-code' }, name)),
            h('td', null, h('code', { className: 'dwf-code' }, spec.type || 'string')),
            h('td', null, spec.required ? wt('args.required.yes') : h('span', { className: 'dwf-optional' }, wt('args.required.no'))),
            h('td', null, spec.default === undefined ? h('span', { className: 'dwf-optional' }, wt('args.none')) : displayDefault(spec.default)),
            h('td', null, spec.description || h('span', { className: 'dwf-optional' }, wt('args.none'))));
        })));
    }

    const ARG_TYPES = ['string', 'number', 'boolean', 'json'];
    const RESERVED_ARG_NAMES = ['__proto__', 'prototype', 'constructor'];
    const validArgName = (name) => /^[A-Za-z_][A-Za-z0-9_-]*$/.test(name) && !RESERVED_ARG_NAMES.includes(name);

    function defaultText(type, value) {
      if (value === undefined) return '';
      if (value === null) return 'null';
      if (type === 'json') { try { return JSON.stringify(value); } catch (error) { return ''; } }
      return typeof value === 'string' ? value : String(value);
    }

    function draftFrom(item) {
      const args = item.args && typeof item.args === 'object' ? item.args : {};
      return {
        description: typeof item.description === 'string' ? item.description : '',
        whenToUse: typeof item.whenToUse === 'string' ? item.whenToUse : '',
        args: Object.keys(args).map((name, index) => {
          const spec = args[name] && typeof args[name] === 'object' ? args[name] : {};
          return {
            id: 'row-' + index,
            name,
            type: ARG_TYPES.includes(spec.type) ? spec.type : 'string',
            required: spec.required === true,
            default: defaultText(spec.type, spec.default),
            description: typeof spec.description === 'string' ? spec.description : '',
          };
        }),
      };
    }

    function draftFingerprint(draft) {
      return JSON.stringify([draft.description.trim(), draft.whenToUse.trim(), draft.args.map((row) => [row.name.trim(), row.type, row.required, row.default, row.description.trim()])]);
    }

    function buildMeta(draft) {
      const errors = {};
      const args = {};
      const description = draft.description.trim();
      if (description === '') errors.description = 'meta.descriptionRequired';
      const seen = new Set();
      for (const row of draft.args) {
        const name = row.name.trim();
        const text = row.default.trim();
        if (name === '') errors[row.id] = { name: 'meta.argNameRequired' };
        else if (!validArgName(name)) errors[row.id] = { name: 'meta.argNameInvalid' };
        else if (seen.has(name)) errors[row.id] = { name: 'meta.argNameDuplicate' };
        else {
          seen.add(name);
          const spec = { type: row.type, required: row.required };
          if (text !== '') {
            if (row.type === 'number') {
              const value = Number(text);
              if (!Number.isFinite(value)) errors[row.id] = { default: 'meta.default.number' };
              else spec.default = value;
            } else if (row.type === 'boolean') {
              spec.default = text === 'true';
            } else if (row.type === 'json') {
              try { spec.default = JSON.parse(text); } catch (error) { errors[row.id] = { default: 'meta.default.json' }; }
            } else {
              spec.default = text;
            }
          }
          if (row.description.trim() !== '') spec.description = row.description.trim();
          args[name] = spec;
        }
      }
      const meta = { description, ...(draft.whenToUse.trim() !== '' ? { whenToUse: draft.whenToUse.trim() } : {}), args };
      return { meta, errors };
    }

    function MetaArgRow({ row, index, error, onChange, onRemove, canRemove }) {
      const set = (field, value) => onChange(row.id, { ...row, [field]: value }, field);
      const common = (field) => ({
        className: 'dwf-input',
        value: row[field],
        'data-meta-field': field,
        'data-meta-row': String(index),
        'aria-label': wt('args.' + field) + ' ' + String(index + 1),
        'aria-invalid': error && error[field] ? 'true' : undefined,
        onChange: (event) => set(field, event.target.value),
      });
      let control;
      if (row.type === 'boolean') {
        control = h('select', common('default'), h('option', { value: '' }, '\u2014'), h('option', { value: 'true' }, 'true'), h('option', { value: 'false' }, 'false'));
      } else if (row.type === 'number') {
        control = h('input', { ...common('default'), type: 'text', inputMode: 'decimal' });
      } else if (row.type === 'json') {
        control = h('textarea', { ...common('default'), className: 'dwf-input dwf-input--code', rows: 2, spellCheck: false });
      } else {
        control = h('input', { ...common('default'), type: 'text' });
      }
      return h('tr', null,
        h('td', null,
          h('input', { ...common('name'), type: 'text', required: true, 'aria-required': 'true' }),
          error && error.name ? h('p', { className: 'dwf-fieldError', role: 'alert' }, wt(error.name, { name: row.name.trim() })) : null),
        h('td', null, h('select', common('type'), ARG_TYPES.map((type) => h('option', { key: type, value: type }, type)))),
        h('td', null, h('input', { type: 'checkbox', checked: row.required, 'data-meta-field': 'required', 'data-meta-row': String(index), 'aria-label': wt('args.required') + ' ' + String(index + 1), onChange: (event) => set('required', event.target.checked) })),
        h('td', null, control, error && error.default ? h('p', { className: 'dwf-fieldError', role: 'alert' }, wt(error.default, { name: row.name.trim() })) : null),
        h('td', null, h('input', { ...common('description'), type: 'text' })),
        h('td', null, canRemove ? h('button', { type: 'button', className: 'dwf-btn dwf-btn--icon', 'aria-label': wt('meta.removeRow', { name: row.name.trim() || String(index + 1) }), title: wt('meta.removeRow', { name: row.name.trim() || String(index + 1) }), onClick: () => onRemove(row.id) }, Glyph.close()) : null));
    }

    function MetaEditor({ item, busy, failure, onSubmit, onDiscard }) {
      const [draft, setDraft] = useState(() => draftFrom(item));
      const dirty = draftFingerprint(draft) !== draftFingerprint(draftFrom(item));
      const [errors, setErrors] = useState(null);
      const formRef = useRef(null);
      const clearError = (id, field) => setErrors((prev) => {
        if (!prev || !(id in prev)) return prev;
        const next = { ...prev };
        const entry = next[id];
        if (entry && typeof entry === 'object') {
          if (!entry[field]) return prev;
          const rest = { ...entry }; delete rest[field];
          if (Object.keys(rest).length === 0) delete next[id];
          else next[id] = rest;
        } else delete next[id];
        return next;
      });
      const patch = (key, value) => { if (key === 'description') clearError('description'); setDraft((prev) => ({ ...prev, [key]: value })); };
      const patchRow = (id, next, field) => { clearError(id, field); setDraft((prev) => ({ ...prev, args: prev.args.map((row) => (row.id === id ? next : row)) })); };
      const removeRow = (id) => setDraft((prev) => ({ ...prev, args: prev.args.filter((row) => row.id !== id) }));
      const addRow = () => setDraft((prev) => ({ ...prev, args: [...prev.args, { id: 'row-new-' + Date.now() + '-' + prev.args.length, name: '', type: 'string', required: false, default: '', description: '' }] }));
      const submit = async (event) => {
        event.preventDefault();
        if (busy) return;
        const { meta, errors: found } = buildMeta(draft);
        setErrors(found);
        if (Object.keys(found).length > 0) {
          const field = formRef.current && formRef.current.querySelector('[aria-invalid="true"]');
          if (field) field.focus();
          return;
        }
        await onSubmit(meta);
      };
      const rowError = (row) => (errors && errors[row.id]) || null;
      const onKeyDown = (event) => { if (event.key === 'Escape' && dirty) event.stopPropagation(); };
      return h('form', { id: 'dwf-meta-form', className: 'dwf-metaForm', ref: formRef, noValidate: true, onSubmit: submit, onKeyDown, 'aria-busy': busy || undefined },
        dirty ? h('div', { key: 'bar', className: 'dwf-metaBar', role: 'group', 'aria-label': wt('action.saveMeta') },
          h('span', { className: 'dwf-metaBarText', role: 'status' }, wt('meta.unsaved')),
          h(Button, { disabled: busy, onClick: onDiscard }, wt('action.discard')),
          h(Button, { variant: 'primary', busy, type: 'submit' }, wt('action.saveMeta'))) : null,
        failure ? h(ErrorBox, { key: 'failure', title: wt('meta.saveFailed'), error: failure, compact: true }) : null,
        h('div', { className: 'dwf-field' },
          h('label', { className: 'dwf-label', htmlFor: 'dwf-meta-description' }, wt('detail.description'), h('span', { className: 'dwf-required', 'aria-hidden': true }, '*')),
          h('textarea', { id: 'dwf-meta-description', className: 'dwf-input', value: draft.description, 'data-meta-field': 'description', required: true, 'aria-required': 'true', 'aria-invalid': errors && errors.description ? 'true' : undefined, 'aria-describedby': errors && errors.description ? 'dwf-meta-description-error' : undefined, onChange: (event) => patch('description', event.target.value) }),
          errors && errors.description ? h('p', { className: 'dwf-fieldError', id: 'dwf-meta-description-error', role: 'alert' }, wt(errors.description)) : null),
        h('div', { className: 'dwf-field' },
          h('label', { className: 'dwf-label', htmlFor: 'dwf-meta-when' }, wt('detail.whenToUse')),
          h('textarea', { id: 'dwf-meta-when', className: 'dwf-input', value: draft.whenToUse, 'data-meta-field': 'whenToUse', onChange: (event) => patch('whenToUse', event.target.value) })),
        h('div', { className: 'dwf-field' },
          h('span', { className: 'dwf-label' }, wt('detail.args')),
          draft.args.length === 0 ? h('p', { className: 'dwf-hint' }, wt('detail.args.empty')) : null,
          h('div', { className: 'dwf-tableWrap' }, h('table', { className: 'dwf-table dwf-argEdit' },
            h('thead', null, h('tr', null,
              h('th', { scope: 'col' }, wt('args.name')), h('th', { scope: 'col' }, wt('args.type')), h('th', { scope: 'col' }, wt('args.required')),
              h('th', { scope: 'col' }, wt('args.default')), h('th', { scope: 'col' }, wt('args.description')), h('th', { scope: 'col' }, h('span', { className: 'dwf-optional' }, wt('runs.actions'))))),
            h('tbody', null, draft.args.map((row, index) => h(MetaArgRow, { key: row.id, row, index, error: rowError(row), onChange: patchRow, onRemove: removeRow, canRemove: true }))))),
          h(Button, { size: 'sm', icon: Glyph.plus(), onClick: addRow }, wt('meta.addRow'))));
    }

    function StatusBadge({ status }) {
      const known = Boolean(WF_STATUS_KEY[status]);
      return h('span', { className: wfCls('dwf-status', 'dwf-status--' + (known ? status : 'unknown')) },
        h('span', { className: 'dwf-dot', 'aria-hidden': true }),
        wt(known ? WF_STATUS_KEY[status] : 'status.unknown'));
    }

    function ProvenanceBadge({ source }) {
      if (!source || !WF_PROVENANCE_KEY[source]) return null;
      return h('span', { className: 'dwf-provenance' }, wt(WF_PROVENANCE_KEY[source]));
    }

    function RunSummary({ text }) {
      const [open, setOpen] = useState(false);
      const long = text.length > 80 || text.includes('\n');
      return h('div', { className: wfCls('dwf-summary', open && 'dwf-summary--open') },
        h('p', null, text),
        long ? h('button', { type: 'button', className: 'dwf-summaryToggle', 'aria-expanded': open, onClick: () => setOpen((value) => !value) }, wt(open ? 'runs.collapse' : 'runs.expand')) : null);
    }

    function RunsSection({ locale, runs, canOpen, onOpen, onRerun, onRevise, now, onSelect, openId }) {
      const items = (runs.data && Array.isArray(runs.data.items)) ? runs.data.items : WF_EMPTY;
      const [compareIds, setCompareIds] = useState([]);
      const toggleCompare = (id) => {
        setCompareIds((prev) => {
          if (prev.includes(id)) return prev.filter((x) => x !== id);
          if (prev.length >= 2) return [prev[1], id];
          return [...prev, id];
        });
      };
      const lastOkRun = useMemo(() => items.find((r) => r && r.status === 'completed') || null, [items]);
      const cmpPair = compareIds.length === 2
        ? [items.find((r) => r.id === compareIds[0]), items.find((r) => r.id === compareIds[1])].filter(Boolean)
        : [];
      let compareBox = null;
      if (cmpPair.length === 2) {
        const [a, b] = cmpPair;
        const durOf = (r) => (r.startedAt && r.endedAt ? cardSpan(Date.parse(r.endedAt) - Date.parse(r.startedAt)) : '\u2014');
        const argDiffs = diffRunArgs(a.args, b.args);
        compareBox = h('div', { className: 'dwf-cmp', role: 'region', 'aria-label': wt('runs.compareTitle') },
          h('div', { className: 'dwf-cmpHead' },
            h('span', null, wt('runs.compareTitle')),
            h(Button, { size: 'sm', variant: 'ghost', onClick: () => setCompareIds([]) }, wt('runs.compareClear'))),
          h('table', { className: 'dwf-cmpTable' },
            h('thead', null, h('tr', null,
              h('th', null, wt('runs.compareField')),
              h('th', null, a.startedAt ? wfStamp(a.startedAt, locale) : a.id),
              h('th', null, b.startedAt ? wfStamp(b.startedAt, locale) : b.id))),
            h('tbody', null,
              h('tr', { className: a.status !== b.status ? 'dwf-cmpDiff' : undefined },
                h('td', null, wt('runs.status')),
                h('td', null, h(StatusBadge, { status: a.status })),
                h('td', null, h(StatusBadge, { status: b.status }))),
              h('tr', { className: durOf(a) !== durOf(b) ? 'dwf-cmpDiff' : undefined },
                h('td', null, wt('runs.compareDuration')),
                h('td', { className: 'dwf-cmpCell' }, durOf(a)),
                h('td', { className: 'dwf-cmpCell' }, durOf(b))),
              argDiffs.length === 0
                ? h('tr', null, h('td', null, wt('runs.args')), h('td', { colSpan: 2, className: 'dwf-optional' }, wt('runs.compareNoDiff')))
                : argDiffs.map((d) => h('tr', { key: d.key, className: 'dwf-cmpDiff' },
                  h('td', { className: 'dwf-cmpCell' }, d.key),
                  h('td', { className: 'dwf-cmpCell' }, d.before),
                  h('td', { className: 'dwf-cmpCell' }, d.after))),
              (a.summary || b.summary)
                ? h('tr', null,
                  h('td', null, wt('runs.compareSummary')),
                  h('td', { className: 'dwf-cmpCell' }, String(a.summary || '\u2014').slice(0, 120)),
                  h('td', { className: 'dwf-cmpCell' }, String(b.summary || '\u2014').slice(0, 120)))
                : null)));
      }
      let body;
      if (runs.status === 'loading' || runs.status === 'idle') {
        body = h('div', { className: 'dwf-inlineState', role: 'status' }, h('span', { className: 'dwf-spinner', 'aria-hidden': true }), wt('runs.loading'));
      } else if (runs.status === 'error' && !runs.data) {
        body = h(ErrorBox, { title: wt('runs.error'), error: runs.error, onRetry: runs.retry, compact: true });
      } else if (items.length === 0) {
        body = h('p', { className: 'dwf-optional' }, wt('runs.empty'));
      } else {
        body = h('div', { className: 'dwf-tableWrap' }, h('table', { className: 'dwf-table' },
          h('thead', null, h('tr', null,
            h('th', { scope: 'col' }, wt('runs.time')), h('th', { scope: 'col' }, wt('runs.status')), h('th', { scope: 'col' }, wt('runs.args')),
            h('th', { scope: 'col' }, wt('runs.actions')), h('th', { scope: 'col' }, wt('runs.session')))),
          h('tbody', null, items.map((run) => {
            const started = run.startedAt ? wfStamp(run.startedAt, locale) : null;
            const argsText = wfCompactJson(run.args) || wt('runs.noArgs');
            const open = Boolean(onSelect);
            const dur = run.startedAt && run.endedAt ? cardSpan(Date.parse(run.endedAt) - Date.parse(run.startedAt)) : '';
            const checked = compareIds.includes(run.id);
            const canDiffOk = lastOkRun && run.id !== lastOkRun.id && run.status === 'failed';
            return h('tr', {
              key: run.id,
              className: wfCls(open && 'dwf-runRow', open && openId === run.id && 'dwf-runRow--open'),
              onClick: open ? (event) => { if (!event.target.closest('button:not(.dwf-runLink),input')) onSelect(run, event.target.closest('.dwf-runLink') || event.currentTarget); } : undefined,
            },
              h('td', null,
                h('span', { style: { display: 'inline-flex', alignItems: 'center' } },
                  items.length >= 2 ? h('input', {
                    type: 'checkbox',
                    className: 'dwf-cmpCheck',
                    checked,
                    'aria-label': wt('runs.compare'),
                    onChange: () => toggleCompare(run.id),
                  }) : null,
                  open
                    ? h('button', { type: 'button', className: 'dwf-runLink', 'aria-label': wt('runs.openTimeline'), 'aria-pressed': openId === run.id },
                      h('time', { className: 'dwf-runTime', dateTime: run.startedAt || undefined }, started || wt('time.unknown')),
                      started ? h('span', { className: 'dwf-runRelative' }, wfRelative(run.startedAt, locale, wt, now)) : null)
                    : h('time', { className: 'dwf-runTime', dateTime: run.startedAt || undefined },
                      started || wt('time.unknown'),
                      started ? h('span', { className: 'dwf-runRelative' }, wfRelative(run.startedAt, locale, wt, now)) : null))),
              h('td', null,
                h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px' } },
                  h(StatusBadge, { status: run.status }),
                  h(ProvenanceBadge, { source: run.source }),
                  dur ? h('span', { className: 'dwf-optional' }, dur) : null)),
              h('td', null, h('code', { className: 'dwf-code dwf-args', title: argsText }, argsText), run.summary ? h(RunSummary, { text: String(run.summary) }) : null),
              h('td', null, h('span', { className: 'dwf-runActions' },
                h(Button, { size: 'sm', variant: 'ghost', icon: Glyph.play(), disabled: !onRerun, title: wt('runs.rerunFor'), onClick: (event) => onRerun(run, event.currentTarget) }, wt('action.rerun')),
                h(Button, { size: 'sm', variant: 'ghost', disabled: !onRevise, title: wt('runs.reviseFor'), onClick: (event) => onRevise(run, event.currentTarget) }, wt('action.revise')),
                canDiffOk ? h(Button, { size: 'sm', variant: 'ghost', onClick: () => setCompareIds([lastOkRun.id, run.id]) }, wt('runs.compareWithOk')) : null)),
              h('td', null, canOpen && run.sessionId
                ? h(Button, { size: 'sm', variant: 'ghost', icon: Glyph.open(), onClick: () => onOpen(run) }, wt('runs.open'))
                : h('code', { className: 'dwf-code', title: wt('runs.unavailable') }, run.sessionId || wt('args.none'))));
          }))));
      }
      return h('section', { className: 'dwf-section', 'aria-label': wt('runs.label'), 'aria-busy': runs.status === 'refreshing' || undefined },
        h('h3', { className: 'dwf-sectionTitle' }, wt('runs.title'), runs.data ? h('span', { className: 'dwf-count' }, String(items.length)) : null),
        runs.error && runs.data ? h(ErrorBox, { title: wt('runs.error'), error: runs.error, onRetry: runs.retry, compact: true }) : null,
        compareBox,
        body);
    }

    function DetailPane({
      locale, selected, detail, runs, canOpen, onOpenRun, onSelectRun, openRunId, onClose,
      onRun, onRerun, onRevise, onEdit, editing, metaBusy, metaFailure, metaWarnings, metaEpoch,
      onMetaSubmit, onMetaDiscard, onCopyPath, onExport, onSchedule, onSaveScript, onPromote, onPromoteAi, onMoveToProject, onDelete,
      promoteBusy, actionError, now, onKeyDown,
    }) {
      const panelRef = useRef(null);
      const [sectionTab, setSectionTab] = useState('definition'); // definition | history
      useEffect(() => {
        if (panelRef.current) panelRef.current.focus({ preventScroll: true });
      }, [selected.name, selected.scope]);
      const item = detail.data;
      const runItems = runs.data && Array.isArray(runs.data.items) ? runs.data.items : WF_EMPTY;
      let body;
      if (detail.status === 'loading' || !item) {
        body = detail.status === 'error'
          ? h(ErrorState, { title: wt('detail.error'), error: detail.error, onRetry: detail.retry })
          : h(Loading, { label: wt('detail.loading') });
      } else {
        const args = item.args && typeof item.args === 'object' ? item.args : {};
        const updated = item.updatedAt ? wfStamp(item.updatedAt, locale) : null;
        const runBlocked = !item.valid ? wt('detail.invalid') : undefined;
        body = [
          !item.valid ? h('div', { key: 'invalid', className: 'dwf-errorBox', role: 'alert' },
            h('span', { className: 'dwf-errorBoxIcon' }, Glyph.warn({ width: 16, height: 16 })),
            h('div', { className: 'dwf-errorBoxBody' },
              h('p', { className: 'dwf-errorBoxTitle' }, wt('detail.invalid')),
              item.error ? h('p', { className: 'dwf-errorBoxText' }, item.error) : null)) : null,
          item.shadowed ? h('div', { key: 'shadowed', className: 'dwf-notice', role: 'status' },
            h('span', { className: 'dwf-noticeIcon' }, Glyph.warn({ width: 16, height: 16 })),
            h('div', { className: 'dwf-noticeBody' }, h('p', null, wt('scope.shadowed')))) : null,
          h('div', { key: 'actions', className: 'dwf-actions', role: 'group', 'aria-label': wt('actions.label') },
            h(Button, { variant: 'primary', icon: Glyph.play(), disabled: !item.valid, title: runBlocked, onClick: onRun }, wt('action.run')),
            h(Button, { icon: Glyph.play(), disabled: !item.valid || editing, title: runBlocked, onClick: (event) => onRerun(null, event.currentTarget) }, wt('action.rerun')),
            h(Button, { icon: Glyph.pencil(), disabled: editing, onClick: onRevise }, wt('action.revise')),
            h(Button, { icon: Glyph.copy(), onClick: onCopyPath }, wt('detail.copyPath')),
            item.script ? h(Button, { icon: Glyph.download(), onClick: onExport }, wt('hub.export')) : null,
            item.valid ? h(Button, { icon: Glyph.clock(), onClick: onSchedule }, wt('hub.schedule')) : null,
            wfScopeOf(item) === 'project' ? h(Button, { busy: promoteBusy, icon: Glyph.up(), disabled: !item.valid, onClick: onPromote }, wt('action.promote')) : null,
            wfScopeOf(item) === 'project' ? h(Button, { busy: promoteBusy, disabled: !item.valid, onClick: onPromoteAi }, wt('hub.promoteAi')) : null,
            wfScopeOf(item) === 'global' ? h(Button, { disabled: !item.valid, onClick: onMoveToProject }, wt('hub.moveToProject')) : null,
            item.valid ? h(Button, { icon: Glyph.pencil(), disabled: !item.valid, 'aria-pressed': editing || undefined, onClick: onEdit }, wt('action.editMeta')) : null,
            h(Button, { variant: 'danger', onClick: onDelete }, wt('action.delete'))),
          actionError ? h(ErrorBox, { key: 'actionError', title: wt('action.failed'), error: actionError, onRetry: onPromote, compact: true }) : null,
          h('div', { key: 'switch', style: { marginBottom: '18px' } },
            h('div', { className: 'dwf-seg', role: 'tablist', 'aria-label': wt('detail.label') },
              h('button', { type: 'button', role: 'tab', className: 'dwf-segBtn', 'aria-selected': sectionTab === 'definition', onClick: () => setSectionTab('definition') }, wt('hub.tab.definition')),
              h('button', { type: 'button', role: 'tab', className: 'dwf-segBtn', 'aria-selected': sectionTab === 'history', onClick: () => setSectionTab('history') }, wt('hub.tab.history', { count: runItems.length })))),
          sectionTab === 'definition'
            ? h(React.Fragment, { key: 'def' },
              metaWarnings.length > 0 ? h('div', { key: 'saveWarnings', className: 'dwf-notice', role: 'status' },
                h('span', { className: 'dwf-noticeIcon' }, Glyph.warn({ width: 16, height: 16 })),
                h('div', { className: 'dwf-noticeBody' },
                  h('p', { className: 'dwf-noticeTitle' }, wt('detail.warnings')),
                  metaWarnings.map((warning, index) => h('p', { key: index }, warning)))) : null,
              editing && item.valid
                ? h(MetaEditor, { key: 'editor-' + metaEpoch, item, busy: metaBusy, failure: metaFailure, onSubmit: onMetaSubmit, onDiscard: onMetaDiscard })
                : h('div', { key: 'about', className: 'dwf-section' },
                  h('h3', { className: 'dwf-sectionTitle' }, wt('detail.description')),
                  h('p', null, item.description || wt('detail.noDescription')),
                  item.whenToUse ? h('h3', { className: 'dwf-sectionTitle dwf-sectionTitle--sub' }, wt('detail.whenToUse')) : null,
                  item.whenToUse ? h('p', null, item.whenToUse) : null),
              editing && item.valid ? null : h('div', { key: 'args', className: 'dwf-section' },
                h('h3', { className: 'dwf-sectionTitle' }, wt('detail.args')),
                Object.keys(args).length === 0 ? h('p', { className: 'dwf-optional' }, wt('detail.args.empty')) : h(ArgsTable, { args })),
              h('dl', { key: 'meta', className: 'dwf-meta dwf-section' },
                h('dt', null, wt('detail.path')), h('dd', null, h('code', { className: 'dwf-code' }, item.path || '')),
                h('dt', null, wt('detail.updated')), h('dd', null, updated ? h('time', { dateTime: item.updatedAt }, updated) : wt('time.unknown'))),
              Array.isArray(item.warnings) && item.warnings.length > 0 ? h('div', { key: 'warnings', className: 'dwf-notice', role: 'status' },
                h('span', { className: 'dwf-noticeIcon' }, Glyph.warn({ width: 16, height: 16 })),
                h('div', { className: 'dwf-noticeBody' },
                  h('p', { className: 'dwf-noticeTitle' }, wt('detail.warnings')),
                  item.warnings.map((warning, index) => h('p', { key: index }, warning)))) : null,
              h('div', { key: 'script', className: 'dwf-section' },
                h('h3', { className: 'dwf-sectionTitle' }, wt('detail.script')),
                h(ScriptBlock, { script: item.script, path: item.path, onCopyPath, onSaveScript: item.valid ? onSaveScript : null }),
                h('p', { className: 'dwf-scriptHint' }, wt('detail.script.hint'))))
            : h(RunsSection, { key: 'runs', locale, runs, canOpen, onOpen: onOpenRun, onRerun: editing ? null : onRerun, onRevise: editing ? null : onRevise, onSelect: onSelectRun, openId: openRunId, now }),
        ];
      }
      return h('aside', { className: 'dwf-detail', role: 'region', 'aria-label': wt('detail.label'), ref: panelRef, tabIndex: -1, onKeyDown },
        h('div', { className: 'dwf-detailBar' },
          h('div', { className: 'dwf-detailName' },
            h('button', { type: 'button', className: 'dwf-breadcrumbBtn', onClick: onClose }, Glyph.back(), wt('detail.backToList')),
            h('span', { className: 'dwf-breadcrumbSep', 'aria-hidden': true }, '/'),
            h('h2', null, item ? item.name : selected.name),
            item ? h(ScopeTag, { scope: wfScopeOf(item) }) : null,
            item && !item.valid ? Tag({ kind: 'invalid', label: wt('list.invalid') }) : null),
          h('div', { className: 'dwf-detailActions' },
            h('button', { type: 'button', className: 'dwf-btn dwf-btn--icon', 'aria-label': wt('detail.close'), title: wt('detail.close'), onClick: onClose }, Glyph.close()))),
        h('div', { className: 'dwf-detailScroll' }, body));
    }

    function openSessionTarget(target) {
      if (typeof bridge.openSession !== 'function') return { ok: false, reason: 'unavailable' };
      try {
        if (target && typeof target === 'object') {
          if (target.childSessionId) {
            return bridge.openSession({
              parentSessionId: target.parentSessionId || '',
              childSessionId: target.childSessionId,
              mode: target.mode || 'subagent',
            });
          }
          if (target.sessionId) return bridge.openSession(target.sessionId);
          return { ok: false, reason: 'unavailable' };
        }
        if (typeof target === 'string' && target) return bridge.openSession(target);
        return { ok: false, reason: 'unavailable' };
      } catch (error) {
        return { ok: false, error };
      }
    }

    const canOpenAnySession = () => typeof bridge.openSession === 'function' && (typeof bridge.canOpenSession !== 'function' || bridge.canOpenSession() !== false);

    // ---- RunTimeline & Slide-Over Drawer (Feature C + Bug 4 Fix) --------------------
    const timelineRecords = (value) => (Array.isArray(value) ? value.filter((entry) => entry && typeof entry === 'object') : WF_EMPTY);
    const tlOrderNumber = (value) => (value === undefined || value === null ? Infinity : Number(value));
    const tlBySeq = (left, right) => (tlOrderNumber(left.seq) - tlOrderNumber(right.seq)) || 0;
    const tlByStart = (left, right) => (tlOrderNumber(Date.parse(left.startedAt)) - tlOrderNumber(Date.parse(right.startedAt))) || 0;
    const tlPhaseStatus = (phase, runStatus) => (phase.endedAt ? 'completed' : WF_STATUS_KEY[runStatus] && runStatus !== 'running' ? runStatus : 'running');
    const tlAgentStatus = (node) => (WF_STATUS_KEY[node.status] ? node.status : 'unknown');

    function tlRosterOf(nodes) {
      const rank = (node) => (node.status === 'running' ? 0 : node.status === 'failed' ? 1 : 2);
      const ordered = nodes.slice().sort((left, right) => (rank(left) - rank(right)) || tlBySeq(left, right));
      return { pinned: ordered.slice(0, WF_TIMELINE_PINS), rest: ordered.slice(WF_TIMELINE_PINS) };
    }
    const tlNodeKey = (node, index) => String(node.key || ((node.seq === undefined ? '' : node.seq) + ':' + String(node.label ?? '') + ':' + index));

    function tlStopReasonText(reason) {
      if (typeof reason !== 'string' || reason === '' || reason === 'completed') return '';
      return WF_TIMELINE_STOP_KEY[reason] ? wt(WF_TIMELINE_STOP_KEY[reason]) : reason;
    }

    function refocusHistoryRow(startedAt) {
      if (!startedAt || typeof document === 'undefined') return;
      setTimeout(() => {
        const stamps = Array.from(document.querySelectorAll('.dwf-runRow time'));
        const stampNode = stamps.find((node) => node.dateTime === startedAt);
        const link = stampNode && stampNode.closest('.dwf-runLink');
        if (link) link.focus({ preventScroll: true });
      }, 0);
    }

    function TimelineMeta({ run, data, locale, canOpen, onOpenSession }) {
      const args = wfArgsSummary(run && run.args);
      const startedAt = (data || run || {}).startedAt;
      const started = startedAt ? wfStamp(startedAt, locale) : null;
      const sessionId = run && run.sessionId ? String(run.sessionId) : '';
      return h('div', { className: 'dwf-timelineMeta' },
        h('span', { className: 'dwf-timelineMetaItem' },
          h('span', { className: 'dwf-timelineMetaKey' }, wt('runs.args')),
          args ? h('code', { className: 'dwf-code', title: wfCompactJson(run && run.args) }, args) : wt('args.none')),
        h('span', { className: 'dwf-timelineMetaItem' },
          h('span', { className: 'dwf-timelineMetaKey' }, wt('timeline.started')),
          started ? h('time', { dateTime: startedAt }, started) : wt('time.unknown')),
        h('span', { className: 'dwf-timelineMetaItem' },
          h('span', { className: 'dwf-timelineMetaKey' }, wt('runs.session')),
          canOpen && sessionId
            ? h(Button, { size: 'sm', variant: 'ghost', icon: Glyph.open(), onClick: () => onOpenSession({ sessionId }) }, wt('runs.open'))
            : h('code', { className: 'dwf-code', title: canOpen ? undefined : wt('runs.unavailable') }, sessionId || wt('args.none'))));
    }

    function TimelineStatus({ status, stopReason }) {
      const known = Boolean(WF_STATUS_KEY[status]);
      const reason = tlStopReasonText(stopReason);
      return h('span', { className: wfCls('dwf-status', 'dwf-status--' + (known ? status : 'unknown')) },
        h('span', { className: 'dwf-dot', 'aria-hidden': true }),
        wt(known ? WF_STATUS_KEY[status] : 'status.unknown'),
        reason ? h('span', { className: 'dwf-timelineReason' }, ' \u00b7 ' + reason) : null);
    }

    // Bug 4 fix: clicking a subagent pill sends `{ parentSessionId, childSessionId, mode }` so DSH opens in sidebarRight.
    function TimelinePill({ node, index, now, parentSessionId, canOpen, onOpenSession, stagger }) {
      const status = tlAgentStatus(node);
      const label = String(node.label ?? '');
      const childId = typeof node.childId === 'string' ? node.childId : '';
      const linked = canOpen && childId !== '';
      const span = wfDurationOf(node, status === 'running', now, wt);
      const delay = typeof stagger === 'number' ? stagger : index * WF_TIMELINE_STAGGER_MS;
      const word = WF_STATUS_KEY[status] ? wt(WF_STATUS_KEY[status]) : wt('status.unknown');
      const mark = status === 'running' ? h('span', { className: 'dwf-spinner', 'aria-hidden': true })
        : status === 'completed' ? Glyph.check()
          : status === 'failed' ? Glyph.close() : null;
      const root = linked ? 'button' : 'span';
      const mode = typeof node.mode === 'string' && node.mode ? node.mode : 'subagent';
      const props = linked
        ? {
          type: 'button',
          title: childId,
          'aria-label': wt('timeline.openChild', { label }),
          onClick: () => onOpenSession({ parentSessionId: parentSessionId || '', childSessionId: childId, mode }),
        }
        : { title: childId ? wt('runs.unavailable') : wt('timeline.noSession') };
      return h(root, {
        className: wfCls('dwf-timelinePill', 'dwf-timelineArrive', linked && 'dwf-timelineLink'),
        'data-status': status,
        'data-open': linked ? 'true' : undefined,
        style: delay > 0 ? { animationDelay: delay + 'ms', animationFillMode: 'backwards' } : undefined,
        ...props,
      },
        h('span', { className: 'dwf-timelineAvatar', 'aria-hidden': true }, label.slice(0, 1) || '\u00b7'),
        h('span', { className: 'dwf-timelineLabel' }, label),
        childId !== '' && !linked ? h('code', { className: 'dwf-code' }, childId) : null,
        h('span', { className: 'dwf-timelineTime' }, span),
        h('span', { className: 'dwf-timelineTail' },
          mark ? h('span', { className: 'dwf-timelineMark', role: 'img', 'aria-label': word, title: word }, mark) : null,
          linked ? h('span', { className: 'dwf-timelineGo', 'aria-hidden': true }, Glyph.open()) : null));
    }

    function TimelineNode({ node, index, now, parentSessionId, canOpen, onOpenSession }) {
      return h('li', { className: 'dwf-timelineNode', 'data-status': tlAgentStatus(node) },
        h(TimelinePill, { node, index, now, parentSessionId, canOpen, onOpenSession }),
        node.detail ? h('div', { className: 'dwf-timelineResult' }, h(RunSummary, { text: String(node.detail) })) : null);
    }

    function TimelineMore({ count, open, onToggle }) {
      return h('button', {
        type: 'button',
        className: 'dwf-timelineMore',
        'aria-expanded': open,
        'aria-label': wt(open ? 'timeline.more.fold' : 'timeline.more.open', { count }),
        onClick: onToggle,
      },
        h('span', { className: 'dwf-timelineMoreCount' }, wt('timeline.more', { count })),
        h('span', { className: 'dwf-timelineGo', 'aria-hidden': true, style: open ? { transform: 'rotate(180deg)' } : undefined }, Glyph.chevron()));
    }

    function TimelineRoll({ nodes, now, parentSessionId, canOpen, onOpenSession }) {
      let index = 0;
      return h('div', { className: 'dwf-timelineRoll' },
        WF_TIMELINE_ROLL_ORDER.map((status) => {
          const group = nodes.filter((node) => tlAgentStatus(node) === status);
          if (group.length === 0) return null;
          return h(React.Fragment, { key: status },
            h('div', { className: 'dwf-timelineRollHead', role: 'heading', 'aria-level': 4 },
              wt('timeline.roster.head', { count: group.length, status: wt(WF_STATUS_KEY[status]) })),
            group.map((node) => h(TimelinePill, {
              key: tlNodeKey(node, index),
              node,
              index: 0,
              now,
              parentSessionId,
              canOpen,
              onOpenSession,
              stagger: Math.min(WF_TIMELINE_ROLL_STAGGER_MS * (index += 1), 400),
            })));
        }));
    }

    function TimelinePhase({ phase, status, now, parentSessionId, canOpen, onOpenSession, loose }) {
      const [open, setOpen] = useState(true);
      const [listed, setListed] = useState(false);
      const title = phase.title || phase.key || '';
      const nodes = timelineRecords(phase.agents).sort(tlBySeq);
      const roster = nodes.length > WF_TIMELINE_PINS + 1 ? tlRosterOf(nodes) : null;
      const span = phase.startedAt ? wfDurationOf(phase, status === 'running', now, wt) : '';
      const meta = Number.isFinite(phase.settled) && Number.isFinite(phase.observed) ? phase.settled + '/' + phase.observed : '';
      const rounds = Number.isFinite(phase.rounds) ? phase.rounds : 0;
      const word = WF_STATUS_KEY[status] ? wt(WF_STATUS_KEY[status]) : wt('status.unknown');
      return h('li', { className: 'dwf-timelinePhase', 'data-status': status || 'pending' },
        h('button', {
          type: 'button',
          className: 'dwf-timelinePhaseHead',
          'aria-expanded': open,
          'aria-label': wt(open ? 'timeline.collapse' : 'timeline.expand', { title }),
          onClick: () => setOpen((value) => !value),
        },
          h('span', { className: 'dwf-timelineLamp', 'data-status': status || 'pending', 'aria-hidden': true, title: word }),
          h('span', { className: 'dwf-timelinePhaseTitle' }, title),
          loose ? null : h('span', { className: 'dwf-timelineSr' }, word),
          rounds > 1 || meta ? h('span', { className: 'dwf-timelineFacts' },
            rounds > 1 ? h('span', { className: 'dwf-timelineRounds', title: wt('timeline.rounds', { count: rounds }) }, '\u27f3 ' + rounds) : null,
            rounds > 1 && meta ? h('span', { className: 'dwf-timelineDot', 'aria-hidden': true }, '\u00b7') : null,
            meta ? h('span', { className: 'dwf-timelinePhaseMeta' }, meta) : null) : null,
          span ? h('span', { className: 'dwf-timelineTime' }, span) : null,
          h('span', { className: 'dwf-timelineChevron', 'aria-hidden': true }, Glyph.chevron())),
        open ? h('div', { className: 'dwf-timelinePhaseBody' },
          nodes.length > 0 ? h('ol', { className: 'dwf-timelineNodes' },
            (roster ? roster.pinned : nodes).map((node, index) =>
              h(TimelineNode, { key: tlNodeKey(node, index), node, index, now, parentSessionId, canOpen, onOpenSession }))) : null,
          roster ? h(TimelineMore, { count: roster.rest.length, open: listed, onToggle: () => setListed((value) => !value) }) : null,
          roster && listed ? h(TimelineRoll, { nodes: roster.rest, now, parentSessionId, canOpen, onOpenSession }) : null) : null);
    }

    function TimelineLog({ log, locale }) {
      const [all, setAll] = useState(false);
      const lines = all ? log : log.slice(-WF_TIMELINE_LOG_LINES);
      const more = log.length > WF_TIMELINE_LOG_LINES;
      return h('section', { className: 'dwf-section', 'aria-label': wt('timeline.log.title') },
        h('div', { className: 'dwf-timelineLogBar' },
          h('h3', { className: 'dwf-sectionTitle' }, wt('timeline.log.title'), log.length > 0 ? h('span', { className: 'dwf-count' }, String(log.length)) : null),
          more ? h(Button, { size: 'sm', variant: 'ghost', 'aria-expanded': all, onClick: () => setAll((value) => !value) },
            all ? wt('timeline.log.showRecent', { count: WF_TIMELINE_LOG_LINES }) : wt('timeline.log.showAll', { count: log.length })) : null),
        log.length === 0
          ? h('p', { className: 'dwf-timelineMuted' }, wt('timeline.log.empty'))
          : h('div', { className: 'dwf-timelineLog' },
            h('div', { className: 'dwf-timelineLogLines' },
              lines.map((entry, index) => h('div', { key: index + ':' + entry.t, className: 'dwf-timelineLogLine' },
                h('time', { className: 'dwf-timelineLogTime', dateTime: entry.t || undefined }, wfClockText(entry.t, locale)),
                h('span', { className: 'dwf-timelineLogMessage' }, entry.message))))));
    }

    function RunTimeline({ locale, now, run, timeline, canOpen, onOpenSession, onClose, onKeyDown, backLabel, hideBack }) {
      const panelRef = useRef(null);
      useEffect(() => {
        if (panelRef.current && !hideBack) panelRef.current.focus({ preventScroll: true });
      }, [hideBack]);
      const data = timeline && timeline.data && typeof timeline.data === 'object' ? timeline.data : undefined;
      const status = timeline ? timeline.status : 'idle';
      const error = timeline ? timeline.error : undefined;
      const retry = timeline ? timeline.retry : undefined;
      const missing = !data && status === 'error' && Boolean(error) && (error.status === 404 || error.code === 'not_found');
      const name = (run && run.name) || (data && data.name) || '';
      const parentSessionId = (run && run.sessionId) || '';
      const phases = data ? timelineRecords(data.phases).sort(tlByStart) : WF_EMPTY;
      const loose = data ? timelineRecords(data.agents).sort(tlBySeq) : WF_EMPTY;
      const agentCount = loose.length + phases.reduce((count, phase) => count + timelineRecords(phase.agents).length, 0);
      const close = () => {
        const startedAt = run && run.startedAt;
        if (typeof onClose === 'function') onClose();
        refocusHistoryRow(startedAt);
      };
      const handleKeyDown = (event) => {
        if (event.key === 'Escape' && !event.defaultPrevented && typeof onClose === 'function') {
          event.preventDefault();
          event.stopPropagation();
          close();
          return;
        }
        if (onKeyDown) onKeyDown(event);
      };

      let body;
      if (!data) {
        body = status !== 'error'
          ? h(Loading, { label: wt('timeline.loading') })
          : missing
            ? State({ icon: h(Blank, { size: 32 }), title: wt('timeline.missing'), children: h('p', null, wt('timeline.missing.hint')) })
            : h(ErrorState, { title: wt('timeline.error'), error, onRetry: retry });
      } else {
        const log = timelineRecords(data.log).map((entry) => ({
          t: typeof entry.t === 'string' ? entry.t : '',
          message: entry.message === undefined || entry.message === null ? '' : String(entry.message),
        }));
        const step = { now, parentSessionId, canOpen, onOpenSession };
        const waiting = data.status === 'running' && phases.length === 0 && loose.length === 0;
        body = [
          error ? h(ErrorBox, { key: 'refreshError', title: wt('timeline.error'), error, onRetry: retry, compact: true }) : null,
          h('div', { key: 'phases' },
            waiting ? h('p', { className: 'dwf-timelineMuted' }, wt('timeline.waiting')) : null,
            h('ol', { className: 'dwf-timelineSpine' },
              phases.map((phase, index) => h(TimelinePhase, {
                key: index + ':' + (phase.key || ''),
                phase,
                status: tlPhaseStatus(phase, data.status),
                ...step,
              })),
              loose.length > 0 ? h(TimelinePhase, {
                key: 'loose',
                phase: { title: wt('timeline.unphased'), agents: loose },
                status: undefined,
                loose: true,
                ...step,
              }) : null)),
          h(TimelineLog, { key: 'log', log, locale }),
        ];
      }
      const source = data || run;
      const runHead = source ? h('div', { className: 'dwf-timelineHead' },
        h('span', { className: 'dwf-timelineRunTime' }, wfDurationOf(source, source.status === 'running', now, wt)),
        data ? h('span', { className: 'dwf-timelineRunCounts' }, wt('timeline.summary', { phases: phases.length, agents: agentCount })) : null) : null;
      return h('aside', {
        className: 'dwf-detail dwf-timeline',
        role: 'region',
        'aria-label': wt('timeline.label'),
        ref: panelRef,
        tabIndex: -1,
        'aria-busy': status === 'refreshing' || undefined,
        onKeyDown: handleKeyDown,
      },
        h('div', { className: 'dwf-detailBar' },
          !hideBack ? h(Button, { variant: 'ghost', size: 'sm', className: 'dwf-timelineBack', icon: Glyph.back(), onClick: close }, backLabel || wt('timeline.back')) : null,
          h('div', { className: 'dwf-timelineTop' },
            h('div', { className: 'dwf-detailName' },
              h('h2', { title: name }, name),
              data ? h(TimelineStatus, { status: data.status, stopReason: data.stopReason }) : null),
            runHead)),
        h('div', { className: 'dwf-detailScroll' },
          run || data ? h(TimelineMeta, { key: 'meta', run, data, locale, canOpen, onOpenSession }) : null,
          body));
    }

    // ---- Feature A: 1-Click Post-Run Save Popover & Controls ----------------------
    function WorkflowSavePopover({ anchorEl, sessionId, runId, initialName, initialDesc, cwd, script, onClose, onSaved }) {
      const popRef = useRef(null);
      const [name, setName] = useState(() => sanitizeWorkflowSlug(initialName || 'workflow'));
      const [scope, setScope] = useState('project');
      const [description, setDescription] = useState(() => String(initialDesc || '').trim());
      const [force, setForce] = useState(false);
      const [checkState, setCheckState] = useState({ status: 'idle', result: null });
      const [submitting, setSubmitting] = useState(''); // '' | 'direct' | 'refine'
      const [failure, setFailure] = useState('');
      const [pos, setPos] = useState(() => computeAnchoredPos(anchorEl, 340, 320, true));
      const alive = useRef(true);
      useEffect(() => () => { alive.current = false; }, []);

      useEffect(() => {
        const reposition = () => setPos(computeAnchoredPos(anchorEl, 340, 320, true));
        reposition();
        if (typeof window !== 'undefined') window.addEventListener('resize', reposition);
        return () => { if (typeof window !== 'undefined') window.removeEventListener('resize', reposition); };
      }, [anchorEl]);

      useEffect(() => {
        if (typeof document === 'undefined') return undefined;
        const onKey = (event) => {
          if (event.key === 'Escape' && !submitting) {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        };
        const onDown = (event) => {
          if (submitting) return;
          if (popRef.current && popRef.current.contains(event.target)) return;
          if (anchorEl && anchorEl.contains && anchorEl.contains(event.target)) return;
          onClose();
        };
        document.addEventListener('keydown', onKey, true);
        document.addEventListener('pointerdown', onDown, true);
        return () => {
          document.removeEventListener('keydown', onKey, true);
          document.removeEventListener('pointerdown', onDown, true);
        };
      }, [anchorEl, onClose, submitting]);

      const trimmedName = name.trim();
      const clientValid = isValidWorkflowName(trimmedName);

      // Debounced (200ms) /check-name query
      useEffect(() => {
        if (!clientValid || (scope === 'project' && !cwd)) {
          setCheckState({ status: 'idle', result: null });
          return undefined;
        }
        let cancelled = false;
        const controller = new AbortController();
        setCheckState((prev) => ({ ...prev, status: 'checking' }));
        const timer = setTimeout(async () => {
          try {
            const res = await wfApi.checkName({ name: trimmedName, scope, cwd: cwd || undefined }, controller.signal);
            if (!cancelled && alive.current) setCheckState({ status: 'ready', result: res });
          } catch (error) {
            if (!cancelled && !wfIsAbort(error) && alive.current) setCheckState({ status: 'error', result: null });
          }
        }, 200);
        return () => {
          cancelled = true;
          clearTimeout(timer);
          controller.abort();
        };
      }, [trimmedName, scope, cwd, clientValid]);

      const checkRes = checkState.result;
      const exists = Boolean(checkRes && checkRes.exists);
      const shadowing = checkRes && checkRes.shadowing ? checkRes.shadowing : null;
      const serverInvalid = Boolean(checkRes && checkRes.valid === false);
      const canDirect = clientValid && !serverInvalid && (!exists || force) && !submitting && (scope === 'global' || Boolean(cwd));

      const handleDirectSave = async () => {
        if (!canDirect) return;
        setSubmitting('direct');
        setFailure('');
        try {
          const payload = {
            name: trimmedName,
            scope,
            ...(cwd ? { cwd } : {}),
            ...(sessionId ? { sessionId } : {}),
            ...(runId ? { runId } : {}),
            ...(description.trim() ? { description: description.trim() } : {}),
            ...(force ? { force: true } : {}),
            ...(typeof script === 'string' && script.trim() ? { script } : {}),
          };
          const res = await wfApi.saveFromSession(payload);
          if (!alive.current) return;
          toastStore.show(wt('save.done', { name: trimmedName }), 'success');
          if (typeof onSaved === 'function') onSaved(res.workflow || { name: trimmedName, scope });
          onClose();
        } catch (error) {
          if (alive.current) setFailure(wfErrorText(error, wt));
        } finally {
          if (alive.current) setSubmitting('');
        }
      };

      const handleRefineSave = async () => {
        if (!clientValid || submitting || !cwd) return;
        setSubmitting('refine');
        setFailure('');
        try {
          const flag = scope === 'global' ? '--global' : '--project';
          const brief = wt('save.refineBrief', {
            name: initialName || trimmedName,
            runId: runId || sessionId || '',
            target: trimmedName,
            flag,
          });
          const res = await wfApi.create(cwd, brief);
          if (!alive.current) return;
          toastStore.show(wt('save.refineDone'), 'success');
          onClose();
          if (res && res.sessionId) openSessionTarget({ sessionId: res.sessionId });
        } catch (error) {
          if (alive.current) setFailure(wfErrorText(error, wt));
        } finally {
          if (alive.current) setSubmitting('');
        }
      };

      if (typeof document === 'undefined' || !document.body) return null;
      return ReactDOM.createPortal(
        h('div', {
          ref: popRef,
          className: 'dwf-savePop',
          role: 'dialog',
          'aria-label': wt('save.title'),
          'data-window-drag-exclude': '',
          style: { top: pos.top + 'px', left: pos.left + 'px' },
        },
          h('div', { className: 'dwf-saveHead' },
            h('h3', { className: 'dwf-saveTitle' }, wt('save.title')),
            h('button', { type: 'button', className: 'dwf-btn dwf-btn--icon', 'aria-label': wt('dialog.close'), disabled: Boolean(submitting), onClick: onClose }, Glyph.close())),
          h('div', { className: 'dwf-saveBody' },
            h('div', { className: 'dwf-field' },
              h('label', { className: 'dwf-label', htmlFor: 'dwf-save-name' }, wt('save.name')),
              h('input', {
                id: 'dwf-save-name',
                type: 'text',
                className: 'dwf-input',
                value: name,
                placeholder: wt('save.namePlaceholder'),
                'aria-invalid': (!clientValid && trimmedName) || serverInvalid ? 'true' : undefined,
                onChange: (event) => { setName(event.target.value); setForce(false); setFailure(''); },
              }),
              !clientValid && trimmedName ? h('p', { className: 'dwf-fieldError', role: 'alert' }, wt('save.invalidName')) : null,
              serverInvalid && checkRes.reason ? h('p', { className: 'dwf-fieldError', role: 'alert' }, checkRes.reason) : null),
            h('div', { className: 'dwf-field' },
              h('span', { className: 'dwf-label' }, wt('save.scope')),
              h('div', { className: 'dwf-seg', role: 'group', 'aria-label': wt('save.scope') },
                h('button', { type: 'button', className: 'dwf-segBtn', 'aria-pressed': scope === 'project', onClick: () => { setScope('project'); setForce(false); } }, wt('save.scopeProject')),
                h('button', { type: 'button', className: 'dwf-segBtn', 'aria-pressed': scope === 'global', onClick: () => { setScope('global'); setForce(false); } }, wt('save.scopeGlobal')))),
            checkState.status === 'checking' ? h('p', { className: 'dwf-hint' }, wt('save.checking')) : null,
            exists ? h('div', { className: 'dwf-saveWarn', role: 'status' },
              h('div', null, wt('save.existsWarn')),
              h('label', { className: 'dwf-saveCheck' },
                h('input', { type: 'checkbox', checked: force, onChange: (event) => setForce(event.target.checked) }),
                wt('save.forceOverwrite'))) : null,
            shadowing === 'hides_global' ? h('p', { className: 'dwf-saveNotice', role: 'status' }, wt('save.hidesGlobal')) : null,
            shadowing === 'hidden_by_project' ? h('p', { className: 'dwf-saveNotice', role: 'status' }, wt('save.hiddenByProject')) : null,
            h('div', { className: 'dwf-field' },
              h('label', { className: 'dwf-label', htmlFor: 'dwf-save-desc' }, wt('save.description')),
              h('input', {
                id: 'dwf-save-desc',
                type: 'text',
                className: 'dwf-input',
                value: description,
                placeholder: wt('save.descPlaceholder'),
                onChange: (event) => setDescription(event.target.value),
              })),
            failure ? h('p', { className: 'dwf-fieldError', role: 'alert' }, wt('save.failed', { message: failure })) : null),
          h('div', { className: 'dwf-saveFoot' },
            cwd ? h(Button, { size: 'sm', variant: 'ghost', busy: submitting === 'refine', disabled: !clientValid || Boolean(submitting), onClick: handleRefineSave }, wt('save.refine')) : null,
            h(Button, { size: 'sm', variant: 'primary', busy: submitting === 'direct', disabled: !canDirect, onClick: handleDirectSave }, wt('save.direct')))),
        document.body,
      );
    }

    function WorkflowRunSaveControls({ runId, sessionId, name, description, cwd, script, linkedSaved, onJumpHub }) {
      const [popOpen, setPopOpen] = useState(false);
      const [savedRecord, setSavedRecord] = useState(null);
      const anchorRef = useRef(null);
      const activeSaved = savedRecord || linkedSaved;
      if (activeSaved && activeSaved.name) {
        return h('button', {
          type: 'button',
          className: 'dwf-btn dwf-btn--sm dwf-rc-saved-chip',
          title: wt('save.savedTitle'),
          onClick: () => {
            if (typeof onJumpHub === 'function') onJumpHub({ name: activeSaved.name, scope: wfScopeOf(activeSaved) });
          },
        }, Glyph.check(), wt('save.saved'));
      }
      return h(React.Fragment, null,
        h('button', {
          ref: anchorRef,
          type: 'button',
          className: 'dwf-btn dwf-btn--sm dwf-btn--outline dwf-rc-save-btn',
          'aria-expanded': popOpen,
          onClick: () => setPopOpen((prev) => !prev),
        }, Glyph.bookmark(), wt('save.btn')),
        popOpen ? h(WorkflowSavePopover, {
          anchorEl: anchorRef.current,
          sessionId,
          runId,
          initialName: name,
          initialDesc: description,
          cwd,
          script,
          onClose: () => setPopOpen(false),
          onSaved: (wf) => setSavedRecord(wf),
        }) : null);
    }

    // ---- RunTimelineDrawer (Feature C) ---------------------------------------------
    function RunTimelineDrawer({ run, onClose }) {
      const visible = useDocumentVisible();
      const [now, setNow] = useState(() => Date.now());
      const [dialog, setDialog] = useState(null); // null | 'run'
      const [stopping, setStopping] = useState(false);
      const [actionNote, setActionNote] = useState('');
      const panelRef = useRef(null);
      const runId = (run && (run.runId || run.id || run.key)) ? String(run.runId || run.id || run.key) : '';
      const name = (run && run.name) || '';
      const sessionId = (run && run.sessionId) || '';
      const cwd = (run && run.cwd) || '';

      const timeline = useResource((signal) => wfApi.timeline(runId, signal), { enabled: Boolean(runId), key: runId });
      const runsRes = useResource((signal) => wfApi.runs(name, signal), { enabled: Boolean(name), key: 'drawer-runs:' + name });
      const record = useMemo(() => {
        if (!runsRes.data || !Array.isArray(runsRes.data.items)) return null;
        return cardRecord(runsRes.data.items, runId) || null;
      }, [runsRes.data, runId]);
      const source = useResource((signal) => wfApi.get(cwd, name, record && record.workflowScope ? record.workflowScope : undefined, signal), {
        enabled: Boolean(cwd && name),
        key: cwd && name ? 'drawer-src:' + cwd + '\n' + name : null,
      });

      const liveData = timeline.data && typeof timeline.data === 'object' ? timeline.data : null;
      const status = (liveData && liveData.status) || (record && record.status) || (run && run.status) || 'running';
      const isRunning = status === 'running';
      const provenance = (record && record.source) || (run && run.source) || '';
      const savedWf = source.status === 'ready' && source.data && source.data.name ? source.data : null;
      const mergedRun = useMemo(() => ({
        ...(run || {}),
        ...(record || {}),
        id: runId || (run && run.id) || '',
        runId: (record && record.runId) || runId,
        name: name || (liveData && liveData.name) || '',
        sessionId: (record && record.sessionId) || sessionId,
        cwd: (record && record.cwd) || cwd,
        status,
      }), [run, record, runId, name, liveData, sessionId, cwd, status]);

      useInterval(isRunning ? 1000 : null, () => setNow(Date.now()));
      const sseActive = useWorkflowEvents({
        enabled: true,
        onTimeline: (ev) => {
          if (!ev.runId || String(ev.runId) === runId || String(ev.runId) === mergedRun.runId) timeline.retry();
        },
        onRuns: () => { if (name) runsRes.retry(); },
      });
      useInterval(!sseActive && isRunning && visible ? WF_TIMELINE_POLL_MS : null, timeline.retry);

      useEffect(() => {
        if (panelRef.current) panelRef.current.focus({ preventScroll: true });
      }, [runId]);

      useEffect(() => {
        if (typeof document === 'undefined') return undefined;
        const onKey = (event) => {
          if (event.key === 'Escape' && !dialog) {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        };
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
      }, [onClose, dialog]);

      const handleStop = async () => {
        if (!runId || stopping) return;
        setStopping(true);
        setActionNote('');
        try {
          await wfApi.stop(runId);
          timeline.retry();
          if (name) runsRes.retry();
        } catch (error) {
          setActionNote(wfErrorText(error, wt));
        } finally {
          setStopping(false);
        }
      };

      const locale = wt('time.locale');
      const canOpen = canOpenAnySession();

      if (typeof document === 'undefined' || !document.body) return null;
      return ReactDOM.createPortal(
        h('div', {
          className: 'dwf-drawer-backdrop',
          'data-window-drag-exclude': '',
          onMouseDown: (event) => { if (event.target === event.currentTarget) onClose(); },
        },
          h('div', {
            ref: panelRef,
            className: 'dwf-drawer-panel',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': wt('hub.drawer.title'),
            tabIndex: -1,
          },
            h('div', { className: 'dwf-drawer-provenance' },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 } },
                provenance ? h('span', null, wt('hub.drawer.source') + ':') : null,
                h(ProvenanceBadge, { source: provenance }),
                record && record.workflowScope ? h(ScopeTag, { scope: wfScopeOf({ scope: record.workflowScope }) }) : null),
              h('div', { className: 'dwf-drawer-actions' },
                isRunning && runId ? h(Button, { size: 'sm', variant: 'danger', busy: stopping, onClick: handleStop }, CARD_GLYPH.stop({ width: 10, height: 10 }), wt('hub.stopRun')) : null,
                liveData ? h('span', { className: 'dwf-exportGroup' },
                  h(Button, {
                    size: 'sm',
                    variant: 'ghost',
                    icon: Glyph.download(),
                    onClick: () => {
                      const md = formatTimelineMarkdown(mergedRun, liveData);
                      wfDownloadText((mergedRun.name || 'workflow') + '-' + (runId || 'run') + '.md', md, 'text/markdown;charset=utf-8');
                      toastStore.show(wt('timeline.exported', { format: 'MD' }), 'success');
                    },
                  }, wt('timeline.exportMd')),
                  h(Button, {
                    size: 'sm',
                    variant: 'ghost',
                    onClick: () => {
                      wfDownloadText((mergedRun.name || 'workflow') + '-' + (runId || 'run') + '.json', JSON.stringify({ run: mergedRun, timeline: liveData }, null, 2), 'application/json;charset=utf-8');
                      toastStore.show(wt('timeline.exported', { format: 'JSON' }), 'success');
                    },
                  }, wt('timeline.exportJson'))) : null,
                !isRunning && savedWf ? h(Button, { size: 'sm', icon: Glyph.play(), onClick: () => setDialog('run') }, wt('card.rerun')) : null,
                !isRunning ? h(WorkflowRunSaveControls, {
                  runId,
                  sessionId: mergedRun.sessionId,
                  name: mergedRun.name,
                  description: (run && run.description) || (savedWf && savedWf.description) || '',
                  cwd: mergedRun.cwd,
                  script: run && run.script,
                  linkedSaved: savedWf,
                  onJumpHub: (target) => { onClose(); if (typeof bridge.openWorkflowsHub === 'function') bridge.openWorkflowsHub(target); },
                }) : null,
                h('button', { type: 'button', className: 'dwf-btn dwf-btn--icon', 'aria-label': wt('hub.drawer.close'), title: wt('hub.drawer.close'), onClick: onClose }, Glyph.close()))),
            actionNote ? h('div', { className: 'dwf-notice', style: { margin: '10px 24px 0' }, role: 'alert' }, actionNote) : null,
            h('div', { className: 'dwf-drawer-body' },
              h(RunTimeline, {
                locale,
                now,
                run: mergedRun,
                timeline,
                canOpen,
                onOpenSession: openSessionTarget,
                hideBack: true,
              })),
            dialog === 'run' && savedWf ? h(RunDialog, {
              workflow: savedWf,
              preset: record && record.args ? record.args : null,
              projects: WF_EMPTY,
              defaultCwd: mergedRun.cwd,
              onClose: () => setDialog(null),
              onSubmit: async (args, targetCwd) => {
                const res = await wfApi.run(targetCwd || mergedRun.cwd, savedWf.name, args, savedWf.shadowed ? 'global' : undefined, { source: 'rerun', rerun: true });
                setDialog(null);
                onClose();
                toastStore.show(wt(res && res.handoff ? 'card.revise.started' : 'card.rerun.started'), 'success');
                if (res && res.sessionId) openSessionTarget({ sessionId: res.sessionId });
              },
            }) : null)),
        document.body,
      );
    }

    // ---- WorkflowRunCard (Bugs 1-3 + Features A-B) --------------------------------
    const cardPhaseLabel = (phase) => (phase.title === null ? wt('card.phase.unassigned') : phase.title === '' ? wt('card.phase.empty') : phase.title);
    const cardStatusLabel = (status) => wt(WF_CARD_STATUS_KEY[status] || 'card.status.running');
    const cardStopReason = (reason) => {
      if (typeof reason !== 'string' || reason === '' || reason === 'completed') return '';
      return WF_CARD_STOP_KEY[reason] ? wt(WF_CARD_STOP_KEY[reason]) : reason;
    };
    const cardProjections = (sessions) => (sessions && typeof sessions.projectionsBySession === 'object' && sessions.projectionsBySession !== null ? sessions.projectionsBySession : WF_CARD_EMPTY);
    const cardSessionCwd = (sessions, sessionId) => (sessions && sessions.byId && sessions.byId[sessionId] ? cardText(sessions.byId[sessionId].cwd) : '');

    function cardCounts(run) {
      const phases = run.phases.length === 1 ? wt('card.count.phaseOne') : wt('card.count.phases', { count: run.phases.length });
      const working = run.working > 0;
      const count = working ? run.working : run.agents;
      const agents = working
        ? (count === 1 ? wt('card.count.workingOne') : wt('card.count.working', { count }))
        : (count === 1 ? wt('card.count.agentOne') : wt('card.count.agents', { count }));
      return phases + ' \u00b7 ' + agents;
    }

    function cardStateIcon(status, size) {
      const px = Number.isFinite(size) ? size : 14;
      const props = { width: px, height: px };
      if (status === 'completed') return CARD_GLYPH.check(props);
      if (status === 'failed') return CARD_GLYPH.cross(props);
      if (cardIsCancelled(status)) return CARD_GLYPH.stop(props);
      if (status === 'running') return CARD_GLYPH.loader(props);
      return null;
    }

    // Bug 2 fix: cancelled / interrupted / stopped get neutral stop icon, never error cross.
    function cardTailMark(status) {
      if (status === 'running') return CARD_GLYPH.loader({ width: 14, height: 14 });
      if (cardIsFailed(status)) return CARD_GLYPH.cross({ width: 14, height: 14, strokeWidth: 1.8 });
      if (cardIsCancelled(status)) return CARD_GLYPH.stop({ width: 10, height: 10 });
      return null;
    }

    function CardAvatar({ member, run, mini }) {
      const face = cardIsFailed(member.status) ? 'failed' : cardIsCancelled(member.status) ? 'stopped' : member.status;
      return h('span', {
        className: mini ? 'dwf-rc-avatar dwf-rc-avatar--mini' : 'dwf-rc-avatar',
        'data-tone': cardAvatar(run, member),
        'data-face': face,
        'aria-hidden': true,
      },
        h('span', { className: 'dwf-rc-eye' }),
        h('span', { className: 'dwf-rc-eye' }),
        member.status === 'completed' ? h('span', { className: 'dwf-rc-badge' }, CARD_GLYPH.check({ width: 7, height: 7, strokeWidth: 2.5 })) : null);
    }

    function cardFacts(pairs) {
      const rows = [];
      for (const [label, value] of pairs) {
        if (!value) continue;
        rows.push(h('dt', { key: 'l' + rows.length }, label), h('dd', { key: 'v' + rows.length }, value));
      }
      return rows.length ? h('dl', { className: 'dwf-rc-facts' }, rows) : null;
    }

    function AgentChip({ member, run, selected, stopping, canStop, onPick, onStop, compact, delay }) {
      const name = member.label || wt('card.agent.unnamed');
      const state = cardStatusLabel(member.status);
      const stoppable = Boolean(canStop && member.status === 'running' && member.childId);
      return h('span', {
        className: 'dwf-rc-chip-wrap dwf-rc-arrive' + (compact ? ' dwf-rc-chip-row' : ''),
        'data-status': member.status,
        'data-selected': selected ? '' : undefined,
        'data-stoppable': stoppable ? '' : undefined,
        style: delay === undefined ? undefined : { animationDelay: delay + 'ms' },
      },
      h('button', { type: 'button', className: 'dwf-rc-chip', 'aria-pressed': selected, title: name + ' \u00b7 ' + state, onClick: onPick },
        h(CardAvatar, { member, run, mini: compact }),
        h('span', { className: 'dwf-rc-chip-name' }, name),
        h('span', { className: 'dwf-rc-tail' },
          h('span', { key: member.status, className: 'dwf-rc-chip-state dwf-rc-mark' }, cardTailMark(member.status)),
          h('span', { className: 'dwf-rc-chip-go' }, CARD_GLYPH.go({ width: 14, height: 14 })))),
      stoppable
        ? h('button', {
          type: 'button', className: 'dwf-rc-stop', 'aria-busy': stopping, disabled: stopping,
          'aria-label': wt('card.agent.stopFor', { name }), title: wt('card.agent.stop'), onClick: onStop,
        }, CARD_GLYPH.stop({ width: 10, height: 10 }))
        : null);
    }

    function MoreRow({ members, run, onUnfold, delay }) {
      const count = members.length;
      const faces = cardAttention(members).slice(0, WF_CARD_DECK).reverse();
      const failed = members.filter((member) => cardIsFailed(member.status)).length;
      const label = wt(count === 1 ? 'card.more.one' : 'card.more.other', { count });
      return h('button', {
        type: 'button', className: 'dwf-rc-more dwf-rc-arrive', onClick: onUnfold, title: label, 'aria-label': label,
        'data-more-count': count,
        style: delay === undefined ? undefined : { animationDelay: delay + 'ms' },
      },
      h('span', { className: 'dwf-rc-more-faces' }, faces.map((member) => h(CardAvatar, { key: member.seq, member, run, mini: true }))),
      h('span', { className: 'dwf-rc-more-label' }, label),
      failed > 0
        ? h('span', { className: 'dwf-rc-more-failed', title: wt('card.more.failed', { count: failed }) }, CARD_GLYPH.cross({ width: 10, height: 10, strokeWidth: 1.8 }), String(failed))
        : null,
      h('span', { className: 'dwf-rc-tail' },
        h('span', { className: 'dwf-rc-chip-go dwf-rc-go-rest' }, CARD_GLYPH.go({ width: 14, height: 14 }))));
    }

    function PhaseRoll({ members, run, stopping, canStop, onPick, onStop }) {
      const groups = cardRollGroups(members);
      let ordinal = 0;
      return h('div', { className: 'dwf-rc-roll dwf-rc-unfold' },
        groups.flatMap((group) => [
          h('div', { key: 'head-' + group.status, className: 'dwf-rc-roll-head', 'data-roll': group.status, role: 'heading', 'aria-level': 4 },
            cardStateIcon(group.status === 'completed' ? 'completed' : group.status === 'running' ? 'running' : group.status === 'failed' ? 'failed' : 'stopped', 10),
            h('span', { className: 'dwf-rc-roll-label' }, wt(WF_CARD_ROLL_KEY[group.status], { count: group.members.length }))),
          ...group.members.map((member) => h(AgentChip, {
            key: member.seq, member, run, compact: true,
            delay: Math.min(WF_ROLL_STAGGER_MS * ordinal++, WF_ROLL_STAGGER_CAP),
            selected: false, stopping: stopping.has(member.seq), canStop,
            onPick: () => onPick(member), onStop: () => onStop(member),
          })),
        ]));
    }

    function CardLedge({ indexes, phases, side, stubWidth, top, onGo }) {
      if (!indexes.length) return null;
      const { shown, more } = ledgeLamps(indexes, side);
      const stub = stubWidth > 0 ? h('span', { className: 'dwf-rc-ledge-seg', 'aria-hidden': true, style: { width: stubWidth } }) : null;
      const count = more > 0 ? h('span', { className: 'dwf-rc-ledge-more', 'aria-hidden': true }, '+' + more) : null;
      const lamps = shown.map((index, k) => {
        const phase = phases[index];
        const before = k > 0 ? phases[shown[k - 1]] : null;
        const twin = Boolean(before && phase.stage && before.stage
          && (phase.parallel.has(before.timelineKey) || before.parallel.has(phase.timelineKey)));
        const label = wt('card.ledge.lamp', { name: cardPhaseLabel(phase), status: cardStatusLabel(phase.status) });
        return h(React.Fragment, { key: index },
          k === 0 ? null : twin
            ? h('span', { className: 'dwf-rc-ledge-twin', 'aria-hidden': true, style: { width: WF_LEDGE_PITCH - WF_LEDGE_LAMP } },
              h('span', { className: 'dwf-rc-ledge-line', 'data-line': 'top' }),
              h('span', { className: 'dwf-rc-ledge-line', 'data-line': 'bottom' }))
            : h('span', { className: 'dwf-rc-ledge-seg', 'aria-hidden': true, style: { width: WF_LEDGE_PITCH - WF_LEDGE_LAMP } }),
          h('button', {
            type: 'button', className: 'dwf-rc-ledge-lamp', 'data-station-index': index,
            'aria-label': label, title: label, onClick: () => onGo(index),
          }, h('span', { className: 'dwf-rc-ledge-dot', 'data-status': phase.status, 'aria-hidden': true })));
      });
      return h('div', {
        className: 'dwf-rc-ledge', 'data-side': side, role: 'group', style: { top },
        'aria-label': wt(side === 'left' ? 'card.ledge.earlier' : 'card.ledge.later', { count: indexes.length }),
      },
      side === 'left' ? count : stub, lamps, side === 'left' ? stub : count);
    }

    function PhaseTrack({ run, open, panel, stopping, canStop, unfolded, onUnfold, onPick, onStop, trackRef, fade, onScroll, onKeyDown }) {
      const phases = run.phases;
      const inset = 0;
      const arcs = assignArcLanes(cardArcs(phases));
      const layout = timelineLayout({ stations: phases, arcs });
      const slots = arcTerminalOffsets(arcs);
      const width = timelineWidth(phases.length, inset, Boolean(run.tailStub));
      const crowdedAt = phases.map((phase) => open && phase.members.length >= WF_CARD_FOLD_FROM);
      let tallest = 0;
      if (open) {
        phases.forEach((phase, index) => {
          if (crowdedAt[index] && unfolded.has(phase.key)) return;
          const count = crowdedAt[index] ? Math.min(WF_CARD_PINNED, phase.members.length) + 1 : phase.members.length;
          if (count) tallest = Math.max(tallest, count * WF_PILL_H + (count - 1) * WF_PILL_GAP);
        });
      }
      const height = open ? timelineHeight(layout, tallest) : layout.pillsTop + 8;
      const markerId = React.useId().replace(/[^a-zA-Z0-9_-]/g, '');
      const rowTop = layout.rowTop[0];

      const [view, setView] = useState({ left: 0, client: 0, span: 0 });
      const [dragging, setDragging] = useState(false);
      const [scrolling, setScrolling] = useState(false);
      const hold = useRef(null);
      const linkRefs = useRef([]);
      const [linkSpans, setLinkSpans] = useState([]);
      const measureLinks = useCallback(() => {
        const next = [];
        for (let i = 0; i < phases.length - 1; i += 1) {
          const el = linkRefs.current[i];
          if (el && el.offsetWidth > 0) next[i] = { left: el.offsetLeft, width: el.offsetWidth };
        }
        setLinkSpans((prev) => {
          if (prev.length === next.length && next.every((v, idx) => {
            const p = prev[idx];
            return Boolean(p) === Boolean(v) && (!v || (p.left === v.left && p.width === v.width));
          })) return prev;
          return next;
        });
      }, [phases.length]);
      const measure = useCallback(() => {
        const track = trackRef.current;
        if (!track) return;
        const next = { left: track.scrollLeft || 0, client: track.clientWidth || 0, span: track.scrollWidth || 0 };
        setView((prev) => (prev.left === next.left && prev.client === next.client && prev.span === next.span ? prev : next));
        measureLinks();
      }, [trackRef, measureLinks]);
      useEffect(() => {
        measure();
        const track = trackRef.current;
        if (!track || typeof ResizeObserver !== 'function') return undefined;
        const observer = new ResizeObserver(measure);
        observer.observe(track);
        return () => observer.disconnect();
      }, [measure]);
      useIsoLayoutEffect(() => { measure(); }, [measure, phases, open]);
      useEffect(() => () => { if (hold.current) clearTimeout(hold.current); }, []);
      const handleScroll = (event) => {
        if (typeof onScroll === 'function') onScroll(event);
        measure();
        setScrolling(true);
        if (hold.current) clearTimeout(hold.current);
        hold.current = setTimeout(() => setScrolling(false), WF_CARD_SCROLL_HOLD_MS);
      };

      const overflow = view.client > 0 && view.span > view.client + 1;
      const fold = foldStations(phases.length, view.left, view.client, inset);
      const foldedIndexes = new Set([...fold.left, ...fold.right]);
      const thumb = scrollbarThumb(view.left, view.client, view.span);
      const goTo = (index) => {
        const track = trackRef.current;
        if (!track) return;
        const left = stationCameraLeft(index, view.client, inset);
        try { track.scrollTo({ left, behavior: cardMotion() }); } catch (error) { track.scrollLeft = left; }
      };

      const drag = useRef(null);
      const onThumbDown = (event) => {
        event.stopPropagation();
        event.preventDefault();
        if (!overflow) return;
        drag.current = { id: event.pointerId, x: event.clientX, left: view.left };
        setDragging(true);
        try { event.currentTarget.setPointerCapture(event.pointerId); } catch (error) { /* ignore */ }
      };
      const onThumbMove = (event) => {
        const state = drag.current;
        const track = trackRef.current;
        if (!state || !track || state.id !== event.pointerId) return;
        track.scrollLeft = state.left + (event.clientX - state.x) * (view.span / Math.max(1, view.client));
        measure();
      };
      const onThumbUp = (event) => {
        if (!drag.current || drag.current.id !== event.pointerId) return;
        drag.current = null;
        setDragging(false);
        try { event.currentTarget.releasePointerCapture(event.pointerId); } catch (error) { /* ignore */ }
      };
      const onTrackDown = (event) => {
        event.stopPropagation();
        const track = trackRef.current;
        if (!thumb || !track) return;
        const rect = event.currentTarget.getBoundingClientRect();
        const direction = event.clientX - rect.left < thumb.left ? -1 : 1;
        cardScrollBy(track, direction * view.client);
        measure();
      };
      const stopClick = (event) => { event.stopPropagation(); };

      let pillOrdinal = 0;
      const stagger = () => {
        const d = WF_PILL_STAGGER_MS * pillOrdinal;
        pillOrdinal += 1;
        return d;
      };

      const columns = phases.map((phase, index) => {
        const members = phase.members;
        const crowded = crowdedAt[index];
        const rolled = crowded && unfolded.has(phase.key);
        const shown = crowded && !rolled ? cardPinned(members) : members;
        const label = cardPhaseLabel(phase);
        const last = index === phases.length - 1;
        const nextPhase = !last ? phases[index + 1] : null;
        const parallelAdj = Boolean(nextPhase && phase.stage && nextPhase.stage
          && (phase.parallel.has(nextPhase.timelineKey) || nextPhase.parallel.has(phase.timelineKey)));
        return h('div', {
          key: phase.key, className: 'dwf-rc-col', 'data-status': phase.status, 'data-folded': foldedIndexes.has(index) ? '' : undefined,
          style: { left: stationX(index, inset), top: rowTop, width: last ? WF_STATION_WIDTH : WF_STATION_PITCH },
        },
        h('div', { className: 'dwf-rc-node', title: label },
          h('span', { className: 'dwf-rc-lamp', 'aria-hidden': true }),
          h('span', { className: 'dwf-rc-station' },
            h('span', { className: 'dwf-rc-phase-name' }, label),
            phase.total ? h('span', { className: 'dwf-rc-phase-count' }, wt('card.phase.progress', { settled: phase.settled, total: phase.total })) : null,
            phase.rounds > 1
              ? h('span', { className: 'dwf-rc-phase-rounds', title: wt('card.phase.rounds', { count: phase.rounds }) },
                CARD_GLYPH.repeat({ width: 10, height: 10 }), String(phase.rounds))
              : null),
          !last
            ? h('span', {
              key: 'rail',
              ref: (el) => { linkRefs.current[index] = el; },
              className: 'dwf-rc-link',
              'aria-hidden': true,
              'data-deep': cardStarted(phase) && cardStarted(nextPhase) ? '' : undefined,
              'data-parallel': parallelAdj ? '' : undefined,
              'data-lit': cardStarted(phase) && cardStarted(nextPhase) && linkSpans[index] ? '' : undefined,
            })
            : run.tailStub ? h('span', { key: 'stub', className: 'dwf-rc-stub', 'aria-hidden': true }) : null),
        open && !rolled
          ? h('div', { className: 'dwf-rc-stack', style: { top: layout.pillsTop - rowTop } },
            shown.map((member) => h(AgentChip, {
              key: member.seq, member, run, delay: stagger(),
              selected: panel === member.seq, stopping: stopping.has(member.seq), canStop,
              onPick: () => onPick(member), onStop: () => onStop(member),
            })),
            crowded ? h(MoreRow, {
              key: 'more', run, delay: stagger(), onUnfold: () => onUnfold(phase.key),
              members: members.filter((member) => !shown.includes(member)),
            }) : null)
          : null);
      });

      // Bug 3 fix: SVG rail lit segments + animated march overlay + parallel/reentry arcs.
      const railY = layout.rowY[0];
      const railSegments = [];
      for (let i = 0; i < phases.length - 1; i += 1) {
        const cur = phases[i];
        const nxt = phases[i + 1];
        if (!cardStarted(cur)) continue;
        const span = linkSpans[i];
        const parallelAdj = Boolean(nxt && cur.stage && nxt.stage
          && (cur.parallel.has(nxt.timelineKey) || nxt.parallel.has(cur.timelineKey)));
        const x1 = span ? stationX(i, inset) + span.left : lampX(i, inset) + 7;
        const x2 = span ? Math.min(x1 + span.width, lampX(i + 1, inset) - 7) : lampX(i + 1, inset) - 7;
        if (x2 <= x1) continue;
        if (cardStarted(nxt)) {
          railSegments.push(h('line', {
            key: 'lit-' + i, className: 'dwf-rc-lit',
            x1, y1: railY, x2, y2: railY,
            ...(parallelAdj ? { strokeDasharray: '4 3' } : {}),
          }));
        }
        if (run.status === 'running' && (cur.status === 'running' || nxt.status === 'running')) {
          railSegments.push(h('line', { key: 'march-' + i, className: 'dwf-rc-march', x1, y1: railY, x2, y2: railY }));
        }
      }

      const arcsSvg = h('svg', {
        className: 'dwf-rc-arcs', width, height, viewBox: '0 0 ' + width + ' ' + height,
        'aria-hidden': true, focusable: 'false',
      },
      h('defs', null,
        h('marker', { id: markerId + '-faint', viewBox: '0 0 8 8', refX: 7, refY: 4, markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse' },
          h('path', { d: 'M0 0L8 4L0 8Z', fill: 'var(--dsw-alias-label-primary)', fillOpacity: 0.3 })),
        h('marker', { id: markerId + '-strong', viewBox: '0 0 8 8', refX: 7, refY: 4, markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse' },
          h('path', { d: 'M0 0L8 4L0 8Z', fill: 'var(--dsw-alias-label-primary)', fillOpacity: 0.55 }))),
      railSegments,
      arcs.map((arc, index) => {
        const ink = cardArcInk(phases[arc.from], phases[arc.to]);
        const d = arcGeometry(arc, layout, inset, slots[index]).d;
        const arcRunning = run.status === 'running' && (phases[arc.from]?.status === 'running' || phases[arc.to]?.status === 'running');
        return h(React.Fragment, { key: 'arc' + index },
          h('path', {
            className: 'dwf-rc-arc dwf-rc-draw', 'data-ink': ink,
            d, pathLength: 1, markerEnd: 'url(#' + markerId + '-' + ink + ')',
          }),
          arcRunning ? h('path', { className: 'dwf-rc-march', d }) : null);
      }));

      const rolls = open ? phases.filter((phase, index) => crowdedAt[index] && unfolded.has(phase.key)) : [];

      return h('div', { className: 'dwf-rc-frame' },
        h('div', { className: 'dwf-rc-scroll' },
          h('div', {
            className: 'dwf-rc-track', role: 'group', 'aria-label': wt('card.track.label'), tabIndex: 0,
            ref: trackRef, 'data-fade': fade || undefined, onScroll: handleScroll, onKeyDown,
          }, h('div', { className: 'dwf-rc-plot', style: { width, height } }, arcsSvg, columns)),
          h(CardLedge, { indexes: fold.left, phases, side: 'left', top: rowTop, onGo: goTo, stubWidth: ledgeStubWidth(fold, 'left', view.left, view.client, inset) }),
          h(CardLedge, { indexes: fold.right, phases, side: 'right', top: rowTop, onGo: goTo, stubWidth: ledgeStubWidth(fold, 'right', view.left, view.client, inset) }),
          thumb ? h('div', {
            className: 'dwf-rc-sb', role: 'scrollbar', 'aria-orientation': 'horizontal', 'aria-label': wt('card.scrollbar'),
            'aria-valuemin': 0, 'aria-valuemax': 100,
            'aria-valuenow': Math.round((100 * Math.min(view.left, view.span - view.client)) / Math.max(1, view.span - view.client)),
            'data-scrolling': scrolling ? '' : undefined, 'data-dragging': dragging ? '' : undefined,
            onClick: stopClick, onPointerDown: onTrackDown,
          }, h('span', {
            className: 'dwf-rc-sb-thumb', style: { left: thumb.left, width: thumb.width },
            onPointerDown: onThumbDown, onPointerMove: onThumbMove, onPointerUp: onThumbUp,
          })) : null),
        rolls.length ? h('div', { className: 'dwf-rc-rollpanel' }, rolls.map((phase) => h('div', { key: phase.key },
          h('div', { className: 'dwf-rc-roll-title' }, cardPhaseLabel(phase)),
          h(PhaseRoll, { members: phase.members, run, stopping, canStop, onPick, onStop })))) : null);
    }

    function AgentPanel({ member, run, phase, now, lang, canOpen, canStop, stopping, openError, onOpen, onStop, onClose }) {
      const name = member.label || wt('card.agent.unnamed');
      const start = Date.parse(member.startedAt || '');
      const end = Date.parse(member.endedAt || '');
      const measured = member.status === 'running'
        ? (Number.isFinite(start) ? now - start : NaN)
        : Number.isFinite(member.durationMs)
          ? member.durationMs
          : (Number.isFinite(start) ? (Number.isFinite(end) ? end : now) - start : NaN);
      const duration = Number.isFinite(measured) ? cardDuration(measured) : '';
      return h('div', { className: 'dwf-rc-panel', role: 'region', 'aria-label': wt('card.agent.detailFor', { name }) },
        h('div', { className: 'dwf-rc-panel-head' },
          h(CardAvatar, { member, run }),
          h('span', { className: 'dwf-rc-panel-title' }, name),
          h('span', { className: 'dwf-rc-panel-state' }, cardStateIcon(member.status), cardStatusLabel(member.status)),
          h('button', { type: 'button', className: 'dwf-rc-panel-close', 'aria-label': wt('card.close'), onClick: onClose }, CARD_GLYPH.close({ width: 12, height: 12 }))),
        cardFacts([
          [wt('card.agent.phase'), phase ? cardPhaseLabel(phase) : wt('card.phase.unassigned')],
          [wt('card.agent.status'), cardStatusLabel(member.status)],
          [wt('card.agent.started'), Number.isFinite(start) ? wfStamp(member.startedAt, lang) : ''],
          [wt('card.agent.duration'), duration && member.status === 'running' ? wt('card.agent.runningFor', { duration }) : duration],
          [wt('card.agent.result'), member.detail || ''],
        ]),
        member.childId || (canStop && member.status === 'running') || openError
          ? h('div', { className: 'dwf-rc-actions' },
            member.childId && canOpen
              ? h('button', { type: 'button', className: 'dwf-btn dwf-btn--sm dwf-btn--outline', onClick: onOpen }, CARD_GLYPH.open({ width: 12, height: 12 }), wt('card.agent.open'))
              : null,
            member.childId && !canOpen ? h('span', { className: 'dwf-rc-note' }, wt('card.agent.session', { id: member.childId })) : null,
            canStop && member.status === 'running' && member.childId
              ? h('button', {
                type: 'button', className: 'dwf-btn dwf-btn--sm dwf-btn--outline', 'aria-busy': stopping, disabled: stopping, onClick: onStop,
              }, CARD_GLYPH.stop({ width: 12, height: 12 }), stopping ? wt('card.agent.stopping') : wt('card.agent.stop'))
              : null,
            openError ? h('span', { className: 'dwf-rc-alert', role: 'alert' }, openError) : null)
          : null);
    }

    function ScriptPanel({ run, timeline, source, now, getLang, onClose }) {
      const name = run.name;
      const [showSource, setShowSource] = useState(false);
      const lang = getLang();
      const missing = timeline.status === 'error' && !timeline.data;
      const notFound = missing && timeline.error && timeline.error.code === 'not_found';
      const script = source.status === 'ready' && source.data && typeof source.data.script === 'string' ? source.data.script : '';
      const start = Date.parse(run.startedAt || '');
      const end = Date.parse(run.endedAt || '');
      return h('div', { className: 'dwf-rc-panel', role: 'region', 'aria-label': wt('card.script.log') },
        h('div', { className: 'dwf-rc-panel-head' },
          h('span', { className: 'dwf-rc-panel-icon' }, CARD_GLYPH.script({})),
          h('span', { className: 'dwf-rc-panel-title' }, wt('card.script.log')),
          h('button', { type: 'button', className: 'dwf-rc-panel-close', 'aria-label': wt('card.close'), onClick: onClose }, CARD_GLYPH.close({ width: 12, height: 12 }))),
        cardFacts([
          [wt('card.run.started'), Number.isFinite(start) ? wfStamp(run.startedAt, lang) : ''],
          [wt('card.run.duration'), Number.isFinite(start)
            ? (run.status === 'running' ? wt('card.agent.runningFor', { duration: cardDuration(now - start) }) : cardDuration((Number.isFinite(end) ? end : now) - start))
            : ''],
        ]),
        missing && !notFound
          ? h('p', { className: 'dwf-rc-error', role: 'alert' },
            wt('card.script.failed', { message: wfErrorText(timeline.error, wt) }),
            h('button', { type: 'button', className: 'dwf-btn dwf-btn--sm dwf-btn--ghost', onClick: timeline.retry }, wt('card.retry')))
          : null,
        notFound ? h('p', { className: 'dwf-rc-note' }, wt('card.script.noTimeline')) : null,
        !missing && !run.log.length
          ? h('p', { className: 'dwf-rc-note' }, timeline.status === 'loading' ? h('span', { className: 'dwf-spinner', 'aria-hidden': true }) : wt('card.script.logEmpty'))
          : null,
        run.log.length
          ? h('ol', { className: 'dwf-rc-log' }, run.log.map((line, index) => h('li', { key: index }, h('span', { className: 'dwf-rc-log-time' }, wfClockText(line.t, lang)), line.message)))
          : null,
        script
          ? h(React.Fragment, { key: 'source' },
            h('div', { className: 'dwf-rc-source-head' },
              h('span', { className: 'dwf-rc-panel-title' }, wt('card.script.for', { name })),
              h('span', null, wt('card.script.lines', { count: script.split('\n').length })),
              h('button', { type: 'button', className: 'dwf-btn dwf-btn--sm dwf-btn--ghost', 'aria-expanded': showSource, onClick: () => setShowSource((value) => !value) }, showSource ? wt('card.script.hide') : wt('card.script.show'))),
            showSource ? h('pre', { className: 'dwf-rc-source', 'aria-label': wt('card.script.source') }, script) : null)
          : null,
        source.status === 'error' && !(source.error && source.error.code === 'not_found')
          ? h('p', { className: 'dwf-rc-error', role: 'alert' },
            wt('card.script.sourceFailed', { message: wfErrorText(source.error, wt) }),
            h('button', { type: 'button', className: 'dwf-btn dwf-btn--sm dwf-btn--ghost', onClick: source.retry }, wt('card.retry')))
          : null);
    }

    function RunCardBody(props) {
      const { node, sessionId, memory, stopState, stopSubagent, openSession, getLang } = props;
      const data = node.data;
      const runId = cardRunId(node);
      const useSessions = typeof props.useSessions === 'function' ? props.useSessions : null;
      const sessionsSnap = useSessions ? useSessions((s) => s) : null;
      const projections = sessionsSnap ? cardProjections(sessionsSnap) : WF_CARD_EMPTY;
      const sessionCwd = sessionsSnap ? cardSessionCwd(sessionsSnap, sessionId) : '';
      const canStop = stopState ? Boolean(useSyncExternalStore(stopState.subscribe, stopState.getSnapshot)) : false;

      const timeline = useResource((signal) => wfApi.timeline(runId, signal), { enabled: Boolean(runId), key: runId });
      const live = timeline.data && typeof timeline.data === 'object' ? timeline.data : null;
      const run = useMemo(() => cardRun(data, live), [data, live]);
      const running = run.status === 'running';
      const visible = useDocumentVisible();
      const now = useTick(running ? 1000 : null);
      const lang = typeof getLang === 'function' ? getLang() : 'en';
      const bodyId = React.useId();

      // Register presence so WorkflowToolView collapses immediately once this card mounts.
      useEffect(() => cardPresenceStore.register(runId, run.name), [runId, run.name]);

      const notFound = timeline.status === 'error' && Boolean(timeline.error) && timeline.error.code === 'not_found';
      const missing = useRef(false);
      if (notFound) missing.current = true;
      else if (timeline.status === 'ready') missing.current = false;
      const retry = timeline.retry;
      const statusSeen = useRef(run.status);
      useEffect(() => {
        if (statusSeen.current === run.status) return;
        statusSeen.current = run.status;
        retry();
      }, [run.status, retry]);
      const sseActive = useWorkflowEvents({
        enabled: running && !missing.current,
        onTimeline: (ev) => {
          if (!ev.runId || String(ev.runId) === runId) retry();
        },
      });
      useInterval(!sseActive && running && visible && !missing.current ? WF_TIMELINE_POLL_MS : null, retry);

      const memoryKey = String(sessionId || '') + '\n' + runId;
      const [openState, setOpenState] = useState(() => memory.get(memoryKey) || { open: running, chosen: false });
      const toggleOpen = useCallback(() => {
        setOpenState((prev) => {
          const next = { open: !prev.open, chosen: true };
          memory.set(memoryKey, next);
          return next;
        });
      }, [memoryKey]);
      const [panel, setPanel] = useState(null);
      const pick = useCallback((value) => setPanel((prev) => (prev === value ? null : value)), []);

      const alive = useRef(true);
      useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
      const [stopping, setStopping] = useState(() => new Set());
      const [stopErrors, setStopErrors] = useState(() => new Map());
      const [openError, setOpenError] = useState('');
      const members = useMemo(() => run.phases.flatMap((phase) => phase.members), [run.phases]);
      useEffect(() => {
        const liveSeqs = new Set(members.filter((member) => member.status === 'running').map((member) => member.seq));
        setStopping((prev) => ([...prev].every((seq) => liveSeqs.has(seq)) ? prev : new Set([...prev].filter((seq) => liveSeqs.has(seq)))));
        setStopErrors((prev) => ([...prev.keys()].every((seq) => liveSeqs.has(seq)) ? prev : new Map([...prev].filter(([seq]) => liveSeqs.has(seq)))));
      }, [members]);
      const stop = useCallback(async (member) => {
        const seq = member.seq;
        setStopping((prev) => new Set(prev).add(seq));
        const attempt = async () => {
          try { return await stopSubagent(sessionId, member.childId); } catch (error) { return { ok: false, message: error && error.message ? error.message : '' }; }
        };
        let result = await attempt();
        if (!result || result.ok !== true) result = await attempt();
        if (!alive.current) return;
        setStopping((prev) => { const next = new Set(prev); next.delete(seq); return next; });
        if (!result || result.ok !== true) setStopErrors((prev) => new Map(prev).set(seq, (result && result.message) || wt('card.agent.stopUnknown')));
      }, [stopSubagent, sessionId]);
      const openChild = useCallback((member) => {
        if (typeof openSession !== 'function') return;
        const identity = projections[member.childId] && projections[member.childId].values && projections[member.childId].values.subagent;
        let result;
        try {
          result = openSession({ parentSessionId: sessionId, childSessionId: member.childId, mode: identity && typeof identity.mode === 'string' ? identity.mode : 'unknown' });
        } catch (error) { result = { ok: false, error }; }
        setOpenError(result && result.ok ? '' : wt('card.agent.openFailed', { message: result && result.error && result.error.message ? result.error.message : wt('card.agent.stopUnknown') }));
      }, [openSession, projections, sessionId]);
      const dismissStopError = useCallback((seq) => setStopErrors((prev) => {
        if (!prev.has(seq)) return prev;
        const next = new Map(prev); next.delete(seq); return next;
      }), []);
      const closePanel = useCallback(() => { setPanel(null); setOpenError(''); }, []);
      const canOpen = typeof openSession === 'function' && (typeof props.canOpenSession !== 'function' || props.canOpenSession() !== false);

      const cwd = props.cwd || sessionCwd;
      const settled = WF_CARD_FIGURE.has(run.status);
      const again = WF_CARD_AGAIN.has(run.status);
      const canLoad = Boolean(cwd && run.name);
      const needsSource = settled || panel === 'script';
      const source = useResource((signal) => wfApi.get(cwd, run.name, undefined, signal), { enabled: canLoad && needsSource, key: canLoad ? cwd + '\n' + run.name : null });
      const records = useResource((signal) => wfApi.runs(run.name, signal), { enabled: canLoad && again, key: canLoad ? 'runs\n' + run.name : null });
      const record = useMemo(() => {
        if (!again || records.status !== 'ready' || !records.data) return null;
        return cardRecord(records.data.items, runId);
      }, [again, records.status, records.data, runId]);
      const saved = source.status === 'ready' && source.data && typeof source.data === 'object' && cardText(source.data.name) ? source.data : null;
      const canAgain = Boolean(again && record && saved);

      const [dialog, setDialog] = useState(null);
      const [dialogTrigger, setDialogTrigger] = useState(null);
      const [runNote, setRunNote] = useState(null);
      const [runStopping, setRunStopping] = useState(false);
      const stopAsked = useRef(false);
      useEffect(() => {
        if (!runNote || runNote.tone === 'error') return undefined;
        const timer = setTimeout(() => setRunNote(null), WF_CARD_NOTICE_MS);
        return () => clearTimeout(timer);
      }, [runNote]);
      const noteStatus = useRef(run.status);
      useEffect(() => {
        if (noteStatus.current === run.status) return;
        noteStatus.current = run.status;
        setRunNote(null);
      }, [run.status]);
      const runStoppable = running && !missing.current;
      const stopRun = useCallback(async () => {
        setRunStopping(true);
        let result = null;
        let failure = null;
        try { result = await wfApi.stop(runId); } catch (error) { failure = error; }
        if (!alive.current) return;
        setRunStopping(false);
        if (failure || !result || result.ok !== true) {
          setRunNote({ tone: 'error', text: wt('card.run.stopFailed', { message: failure ? wfErrorText(failure, wt) : wt('card.agent.stopUnknown') }) });
          return;
        }
        stopAsked.current = true;
        const note = cardText(result.note).trim();
        if (Array.isArray(result.failed) && result.failed.length) setRunNote({ tone: 'warn', text: wt('card.run.stopPartial') });
        else if (note) setRunNote({ tone: 'ok', text: note });
        retry();
      }, [runId, retry]);

      const jumpTo = async (targetSessionId, text) => {
        setDialog(null);
        setDialogTrigger(null);
        setRunNote({ tone: 'ok', text });
        if (typeof targetSessionId !== 'string' || targetSessionId === '') return;
        await wfDelay(WF_CARD_JUMP_MS);
        if (!alive.current) return;
        const opened = openSessionTarget(targetSessionId);
        if (opened && opened.ok) return;
        const message = opened && opened.error && opened.error.message ? opened.error.message : targetSessionId;
        const unavailable = Boolean(opened) && opened.reason === 'unavailable';
        setRunNote({ tone: 'error', text: wt(unavailable ? 'card.jump.unavailable' : 'card.jump.failed', unavailable ? { id: targetSessionId } : { message }) });
      };
      const handleRerunSubmit = async (args, targetCwd) => {
        const result = await wfApi.run(targetCwd || cardText(record.cwd) || cwd, saved.name, args, saved.shadowed ? 'global' : undefined, { source: 'rerun', rerun: true });
        if (!alive.current) return;
        await jumpTo(result ? result.sessionId : undefined, wt(result && result.handoff ? 'card.revise.started' : 'card.rerun.started'));
      };
      const handleReviseSubmit = async (text) => {
        const result = await wfApi.revise({ name: saved.name, scope: wfScopeOf(saved), cwd: cwd || cardText(record && record.cwd), instructions: text });
        if (!alive.current) return;
        await jumpTo(result ? result.sessionId : undefined, wt('card.revise.started'));
      };
      const openDialog = (kind, trigger) => { setDialogTrigger(trigger); setDialog(kind); };
      const closeDialog = useCallback(() => { setDialog(null); setDialogTrigger(null); }, []);
      const returnFocusTo = useCallback(() => dialogTrigger, [dialogTrigger]);

      const all = members;
      const selected = typeof panel === 'number' ? all.find((member) => member.seq === panel) || null : null;
      const selectedPhase = selected ? run.phases.find((phase) => phase.members.some((member) => member.seq === selected.seq)) || null : null;
      const nameOf = (seq) => {
        const member = all.find((item) => item.seq === seq);
        return (member && member.label) || wt('card.agent.unnamed');
      };
      const open = Boolean(openState.open);
      const figure = useMemo(() => cardFigures(run, Boolean(live)), [run, live]);
      const aggregatedTokens = useMemo(() => (settled ? aggregateRunTokens(run, sessionsSnap) : null), [settled, run, sessionsSnap]);
      const tokenFigure = aggregatedTokens !== null ? formatCompactTokens(aggregatedTokens) : '';
      const aggregatedCost = useMemo(() => {
        if (!settled || typeof bridge.estimateCost !== 'function') return null;
        const parentSel = sessionsSnap && sessionsSnap.projectionsBySession && sessionsSnap.projectionsBySession[sessionId] && sessionsSnap.projectionsBySession[sessionId].values && sessionsSnap.projectionsBySession[sessionId].values.modelSelection;
        const fallbackModel = (parentSel && parentSel.lastUsed && parentSel.lastUsed.model) || (parentSel && parentSel.next && parentSel.next.model) || null;
        return aggregateRunCost(run, sessionsSnap, bridge.estimateCost, fallbackModel);
      }, [settled, run, sessionsSnap, sessionId]);
      const costFigure = aggregatedCost !== null && aggregatedCost > 0 && typeof bridge.formatMoney === 'function' ? '\u2248 ' + bridge.formatMoney(aggregatedCost) : '';

      const [unfolded, setUnfolded] = useState(() => new Set());
      const onUnfold = useCallback((key) => setUnfolded((prev) => { const next = new Set(prev); next.add(key); return next; }), []);
      const trackRef = useRef(null);
      const [fade, setFade] = useState('');
      const readFade = useCallback(() => {
        const track = trackRef.current;
        if (!track) return;
        const left = track.scrollLeft > 1;
        const right = track.scrollLeft + track.clientWidth < track.scrollWidth - 1;
        const next = left && right ? 'left right' : left ? 'left' : right ? 'right' : '';
        setFade((prev) => (prev === next ? prev : next));
      }, []);
      const runningAt = run.phases.findIndex((phase) => phase.status === 'running');
      const hasTrack = run.phases.length > 0;
      useEffect(() => {
        const track = trackRef.current;
        if (!track || typeof ResizeObserver !== 'function') return undefined;
        readFade();
        const observer = new ResizeObserver(readFade);
        observer.observe(track);
        return () => observer.disconnect();
      }, [readFade, hasTrack]);
      useEffect(readFade, [readFade, run.phases, open]);
      useEffect(() => {
        const track = trackRef.current;
        const column = track ? track.querySelectorAll('.dwf-rc-col')[runningAt] : null;
        if (track && column) cardReveal(track, column);
      }, [runningAt]);
      const onTrackKey = (event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        cardScrollBy(trackRef.current, event.key === 'ArrowLeft' ? -WF_CARD_STEP : WF_CARD_STEP);
      };
      const onKeyDown = (event) => {
        if (event.key !== 'Escape' || panel === null) return;
        setPanel(null);
        event.preventDefault();
      };
      const pressedAt = useRef(null);
      const onHeadClick = (event) => {
        const down = pressedAt.current;
        pressedAt.current = null;
        if (event.target.closest('button')) return;
        if (down && Math.abs(event.clientX - down[0]) + Math.abs(event.clientY - down[1]) > 6) return;
        toggleOpen();
      };

      const metricItems = [
        ['card.run.duration', figure.duration],
        ...(tokenFigure ? [['card.figure.tokens', tokenFigure]] : []),
        ...(costFigure ? [['card.figure.cost', costFigure]] : []),
        ['card.figure.agents', figure.agents],
        ['card.figure.phases', figure.phases],
      ];

      return h('section', { className: 'dwf-rc', 'data-run-status': run.status, 'data-open': open ? '' : undefined, 'data-dwf-run': runId || undefined, 'aria-label': wt('card.run.label', { name: run.name }), onKeyDown },
        h('div', { className: 'dwf-rc-head', onClick: onHeadClick, onPointerDown: (event) => { pressedAt.current = [event.clientX, event.clientY]; } },
          h('span', { className: 'dwf-rc-status-icon', 'aria-hidden': true }),
          h('span', { className: 'dwf-rc-status' },
            h('span', { key: cardStatusLabel(run.status), className: 'dwf-rc-swap' }, cardStatusLabel(run.status)),
            cardStopReason(run.stopReason) ? h('span', { className: 'dwf-rc-reason' }, ' \u00b7 ' + cardStopReason(run.stopReason)) : null),
          h('span', { className: 'dwf-rc-name', title: run.name }, run.name),
          h('span', { className: 'dwf-rc-counts' }, cardCounts(run)),
          runStoppable && !stopAsked.current
            ? h('button', {
              type: 'button', className: 'dwf-rc-runstop', 'aria-busy': runStopping, disabled: runStopping,
              onClick: stopRun,
            }, CARD_GLYPH.stop({ width: 10, height: 10 }), runStopping ? wt('card.run.stopping') : wt('card.run.stop'))
            : null,
          h('button', { type: 'button', className: 'dwf-rc-script', 'aria-pressed': panel === 'script', onClick: () => pick('script') },
            CARD_GLYPH.script({ width: 12, height: 12 }), wt('card.script.label')),
          h('button', {
            type: 'button', className: 'dwf-rc-toggle', 'aria-expanded': open, 'aria-controls': bodyId,
            'aria-label': open ? wt('card.collapse') : wt('card.expand'), onClick: toggleOpen,
          }, CARD_GLYPH.chevron({ className: 'dwf-rc-chevron' }))),
        settled
          ? h('div', { className: 'dwf-rc-figure' },
            metricItems.map(([key, val]) => h('span', { key, className: 'dwf-rc-fig' },
              h('span', { className: 'dwf-rc-fig-value' }, val),
              h('span', { className: 'dwf-rc-fig-label' }, wt(key)))),
            h('span', { className: 'dwf-rc-acts' },
              runId ? h('button', {
                type: 'button', className: 'dwf-btn dwf-btn--sm dwf-btn--ghost',
                onClick: () => drawerStore.open({ ...run, id: runId, runId, sessionId, cwd }),
              }, Glyph.timeline(), wt('card.figure.timeline')) : null,
              canAgain ? h('button', { type: 'button', className: 'dwf-btn dwf-btn--sm dwf-btn--outline', onClick: (event) => openDialog('run', event.currentTarget) }, CARD_GLYPH.play({ width: 12, height: 12 }), wt('card.rerun')) : null,
              canAgain ? h('button', { type: 'button', className: 'dwf-btn dwf-btn--sm dwf-btn--outline', onClick: (event) => openDialog('revise', event.currentTarget) }, CARD_GLYPH.pencil({ width: 12, height: 12 }), wt('card.revise')) : null,
              h(WorkflowRunSaveControls, {
                runId,
                sessionId,
                name: run.name,
                description: run.description || (saved && saved.description) || '',
                cwd,
                script: data && data.script,
                linkedSaved: saved,
                onJumpHub: (target) => { if (typeof bridge.openWorkflowsHub === 'function') bridge.openWorkflowsHub(target); },
              })))
          : null,
        runNote
          ? (runNote.tone === 'ok'
            ? h('p', { key: 'note', className: 'dwf-rc-note', role: 'status' }, runNote.text)
            : h('p', { key: 'note', className: 'dwf-rc-alert', role: runNote.tone === 'error' ? 'alert' : 'status', 'data-tone': runNote.tone === 'warn' ? 'warn' : undefined },
              h('span', { className: 'dwf-rc-alert-text' }, runNote.text),
              h('button', { type: 'button', className: 'dwf-rc-panel-close', 'aria-label': wt('card.close'), onClick: () => setRunNote(null) }, CARD_GLYPH.close({ width: 12, height: 12 }))))
          : null,
        h('div', { className: 'dwf-rc-body' + (open ? ' dwf-rc-unfold' : ''), id: bodyId },
          run.phases.length
            ? h(PhaseTrack, {
              run, open, panel, stopping, canStop, unfolded, onUnfold,
              trackRef, fade, onScroll: readFade, onKeyDown: onTrackKey, onPick: (member) => pick(member.seq), onStop: stop,
            })
            : h('p', { className: 'dwf-rc-empty' }, wt('card.track.empty')),
          [...stopErrors].map(([seq, message]) => h('p', { key: seq, className: 'dwf-rc-alert', role: 'alert' },
            h('span', { className: 'dwf-rc-alert-text' }, wt('card.agent.stopFailed', { name: nameOf(seq), message })),
            h('button', { type: 'button', className: 'dwf-rc-panel-close', 'aria-label': wt('card.close'), onClick: () => dismissStopError(seq) }, CARD_GLYPH.close({ width: 12, height: 12 })))),
          panel === 'script' ? h(ScriptPanel, { run, timeline, source, now, getLang, onClose: closePanel }) : null,
          selected ? h(AgentPanel, {
            key: selected.seq, member: selected, run, phase: selectedPhase, now, lang,
            canOpen, canStop, stopping: stopping.has(selected.seq), openError,
            onOpen: () => openChild(selected), onStop: () => stop(selected), onClose: closePanel,
          }) : null),
        dialog === 'run' && canAgain
          ? h(RunDialog, { workflow: saved, preset: record.args && typeof record.args === 'object' ? record.args : null, projects: WF_EMPTY, defaultCwd: cwd, onSubmit: handleRerunSubmit, onClose: closeDialog, returnFocusTo })
          : null,
        dialog === 'revise' && canAgain
          ? h(ReviseDialog, { workflow: saved, onSubmit: handleReviseSubmit, onClose: closeDialog, returnFocusTo })
          : null);
    }

    function WorkflowRunCard(props) {
      const node = props.node;
      const data = node && typeof node === 'object' && node.data && typeof node.data === 'object' ? node.data : null;
      if (!data) return null;
      return h(RunCardBody, { ...props, key: cardRunId(node) || node.key || 'run' });
    }

    class RunCardBoundary extends React.Component {
      constructor(props) { super(props); this.state = { failed: false }; }
      static getDerivedStateFromError() { return { failed: true }; }
      componentDidCatch(error) { if (typeof this.props.abdicate === 'function') this.props.abdicate(error); }
      render() { return this.state.failed ? null : this.props.children; }
    }

    // ---- Feature D: tool.call.toolview for `key: 'workflow'` ----------------------
    function extractBlockDraftInput(block) {
      if (!block || typeof block !== 'object') return { argsRaw: '', args: null };
      if (block.args && typeof block.args.text === 'function') {
        let name = '';
        let description = '';
        let script = '';
        try { name = (block.args.text('meta.name') ?? block.args.text('name') ?? '').trim(); } catch (e) { name = ''; }
        try { description = (block.args.text('meta.description') ?? block.args.text('description') ?? '').trim(); } catch (e) { description = ''; }
        try { script = block.args.text('script') ?? ''; } catch (e) { script = ''; }
        if (name || description || script) {
          return { argsRaw: '', args: { meta: { name, description }, script } };
        }
      }
      const raw = typeof block.argsRaw === 'string' ? block.argsRaw
        : (typeof block.arguments === 'string' ? block.arguments : '');
      const parsed = block.args && typeof block.args === 'object' && typeof block.args.text !== 'function'
        ? block.args
        : (block.input && typeof block.input === 'object' ? block.input : null);
      return { argsRaw: raw, args: parsed };
    }

    function WorkflowToolView({ block, phase, sessionId }) {
      const [showScript, setShowScript] = useState(false);
      const present = useSyncExternalStore(
        cardPresenceStore.subscribe,
        () => {
          const runId = block && block.meta && block.meta.runId ? String(block.meta.runId) : '';
          const { argsRaw, args } = extractBlockDraftInput(block);
          const draft = scanWorkflowDraft(argsRaw, args);
          return cardPresenceStore.has(runId, draft.name);
        },
      );
      const { argsRaw, args } = extractBlockDraftInput(block);
      const draft = useMemo(() => scanWorkflowDraft(argsRaw, args), [argsRaw, args]);
      const runId = block && block.meta && block.meta.runId ? String(block.meta.runId) : '';
      const displayName = draft.name || wt('wf.tool.workflow');
      const settled = phase === 'result' || Boolean(present);

      if (settled) {
        return h('div', { className: 'dwf-tv-summary' },
          flowGlyph({ width: 14, height: 14 }),
          h('span', { className: 'dwf-tv-title' }, wt('wf.tool.workflow') + ' \u00b7 ' + displayName),
          draft.phases.length > 0 ? h('span', { className: 'dwf-tv-badge' }, wt('wf.tool.phaseCount', { count: draft.phases.length })) : null,
          h('span', { className: 'dwf-tv-actions' },
            runId ? h(Button, {
              size: 'sm',
              variant: 'ghost',
              onClick: () => drawerStore.open({ id: runId, runId, name: displayName, sessionId, status: phase === 'result' ? 'completed' : 'running', script: draft.script }),
            }, wt('wf.tool.viewTimeline')) : null,
            draft.script ? h(Button, {
              size: 'sm',
              variant: 'ghost',
              'aria-expanded': showScript,
              onClick: () => setShowScript((v) => !v),
            }, wt(showScript ? 'wf.tool.hideScript' : 'wf.tool.showScript')) : null),
          showScript && draft.script ? h('pre', { className: 'dwf-tv-script', style: { flexBasis: '100%' } }, draft.script) : null);
      }

      return h('div', { className: 'dwf-tv-card' },
        h('div', { className: 'dwf-tv-head' },
          h('span', { className: 'dwf-tv-lamp', 'aria-hidden': true }),
          h('span', { className: 'dwf-tv-title' }, wt('wf.tool.drafting') + ' \u00b7 ' + displayName),
          draft.phases.length > 0 ? h('span', { className: 'dwf-tv-badge' }, wt('wf.tool.phasesDetected', { count: draft.phases.length })) : null,
          draft.script ? h(Button, {
            size: 'sm',
            variant: 'ghost',
            'aria-expanded': showScript,
            onClick: () => setShowScript((v) => !v),
          }, wt(showScript ? 'wf.tool.hideScript' : 'wf.tool.showScript')) : null),
        draft.description ? h('p', { className: 'dwf-tv-desc' }, draft.description) : null,
        draft.phases.length > 0 ? h('div', { className: 'dwf-tv-phases' },
          draft.phases.map((p, idx) => h('span', { key: idx + ':' + p.title, className: 'dwf-tv-phase' },
            h('span', { className: 'dwf-tv-phaseDot', 'aria-hidden': true }),
            p.title,
            p.agents.length > 0 ? h('span', { className: 'dwf-optional' }, '(' + p.agents.length + ')') : null))) : null,
        showScript && draft.script ? h('pre', { className: 'dwf-tv-script' }, draft.script) : null);
    }

    // ---- Hub Controller & ZCode Grouped Card UI (Feature E) ------------------------
    const WF_FILTERS = [['all', 'filter.all'], ['project', 'filter.project'], ['global', 'filter.global'], ['pinned', 'filter.pinned'], ['invalid', 'filter.invalid']];

    function matchLatestRun(runsList, item) {
      if (!Array.isArray(runsList) || !item) return null;
      const scope = wfScopeOf(item);
      for (const r of runsList) {
        if (!r || r.name !== item.name) continue;
        if (r.workflowScope) {
          if (r.workflowScope === scope) return r;
        } else if (!item.shadowed) {
          return r;
        }
      }
      return null;
    }

    function LastRunBadge({ run, locale, now }) {
      if (!run) return h('span', { className: 'dwf-lastRun' }, wt('hub.notRunYet'));
      const status = WF_STATUS_KEY[run.status] ? run.status : 'unknown';
      const rel = run.startedAt ? wfRelative(run.startedAt, locale, wt, now) : wt('time.unknown');
      return h('span', { className: wfCls('dwf-lastRun', 'dwf-lastRun--' + status) },
        h('span', { className: 'dwf-dot', 'aria-hidden': true }),
        wt('hub.lastRun', { status: wt(WF_STATUS_KEY[status] || 'status.unknown'), time: rel }));
    }

    function CardMenu({ item, onViewDetails, onRevise, onCopyPath, onPromote, onPromoteAi, onMoveToProject, onExport, onSchedule, onDelete }) {
      const [open, setOpen] = useState(false);
      const [pos, setPos] = useState({ top: 0, left: 0 });
      const btnRef = useRef(null);
      const menuRef = useRef(null);
      const scope = wfScopeOf(item);

      useEffect(() => {
        if (!open) return undefined;
        setPos(computeAnchoredPos(btnRef.current, 210, 260, true));
        const onKey = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
            if (btnRef.current) btnRef.current.focus();
          }
        };
        const onDown = (event) => {
          if (menuRef.current && menuRef.current.contains(event.target)) return;
          if (btnRef.current && btnRef.current.contains(event.target)) return;
          setOpen(false);
        };
        document.addEventListener('keydown', onKey, true);
        document.addEventListener('pointerdown', onDown, true);
        return () => {
          document.removeEventListener('keydown', onKey, true);
          document.removeEventListener('pointerdown', onDown, true);
        };
      }, [open]);

      const runAndClose = (fn, arg) => {
        setOpen(false);
        if (typeof fn === 'function') fn(arg);
      };

      return h('div', { className: 'dwf-menuWrap' },
        h('button', {
          ref: btnRef,
          type: 'button',
          className: 'dwf-menuBtn',
          'aria-haspopup': 'menu',
          'aria-expanded': open,
          'aria-label': wt('hub.actions'),
          title: wt('hub.actions'),
          onClick: (event) => { event.stopPropagation(); setOpen((v) => !v); },
        }, Glyph.more()),
        open && typeof document !== 'undefined' && document.body
          ? ReactDOM.createPortal(
            h('div', {
              ref: menuRef,
              className: 'dwf-menu',
              role: 'menu',
              'data-window-drag-exclude': '',
              style: { top: pos.top + 'px', left: pos.left + 'px' },
            },
              h('button', { type: 'button', role: 'menuitem', className: 'dwf-menuItem', onClick: () => runAndClose(onViewDetails, btnRef.current) }, Glyph.open(), wt('hub.viewDetails')),
              h('button', { type: 'button', role: 'menuitem', className: 'dwf-menuItem', onClick: () => runAndClose(onRevise, btnRef.current) }, Glyph.pencil(), wt('action.revise')),
              h('button', { type: 'button', role: 'menuitem', className: 'dwf-menuItem', onClick: () => runAndClose(onCopyPath) }, Glyph.copy(), wt('detail.copyPath')),
              h('button', { type: 'button', role: 'menuitem', className: 'dwf-menuItem', onClick: () => runAndClose(onExport) }, Glyph.download(), wt('hub.export')),
              item.valid !== false && onSchedule ? h('button', { type: 'button', role: 'menuitem', className: 'dwf-menuItem', onClick: () => runAndClose(onSchedule) }, Glyph.clock(), wt('hub.schedule')) : null,
              h('div', { className: 'dwf-menuSep', role: 'separator' }),
              scope === 'project'
                ? h(React.Fragment, null,
                  item.valid !== false ? h('button', { type: 'button', role: 'menuitem', className: 'dwf-menuItem', onClick: () => runAndClose(onPromote) }, Glyph.up(), wt('action.promote')) : null,
                  item.valid !== false ? h('button', { type: 'button', role: 'menuitem', className: 'dwf-menuItem', onClick: () => runAndClose(onPromoteAi) }, Glyph.up(), wt('hub.promoteAi')) : null)
                : (item.valid !== false ? h('button', { type: 'button', role: 'menuitem', className: 'dwf-menuItem', onClick: () => runAndClose(onMoveToProject, btnRef.current) }, Glyph.folder(), wt('hub.moveToProject')) : null),
              h('button', { type: 'button', role: 'menuitem', className: 'dwf-menuItem dwf-menuItem--danger', onClick: () => runAndClose(onDelete, btnRef.current) }, Glyph.close(), wt('action.delete'))),
            document.body,
          )
          : null);
    }

    function useWorkflowsController(props, { active = true, live = true } = {}) {
      const useMaybe = (hook, selector) => (typeof hook === 'function' ? hook(selector) : undefined);
      const workspaces = useMaybe(props.useWorkspaces, (snapshot) => (snapshot && Array.isArray(snapshot.items) ? snapshot.items : WF_EMPTY)) || WF_EMPTY;
      const sessionList = useMaybe(props.useSessions, (snapshot) => snapshot);
      const locale = wt('time.locale');

      const [pickedPath, setPickedPath] = useState(null);
      const [filter, setFilter] = useState('all');
      const [query, setQuery] = useState('');
      const [selected, setSelected] = useState(null);
      const [runView, setRunView] = useState(null);
      const [dialog, setDialog] = useState(null); // { type, workflow?, preset?, trigger?, error?, importFile? }
      const [notice, setNotice] = useState(null);
      const [promoteBusy, setPromoteBusy] = useState(false);
      const [deleteBusy, setDeleteBusy] = useState(false);
      const [moveBusy, setMoveBusy] = useState(false);
      const [importBusy, setImportBusy] = useState(false);
      const [actionError, setActionError] = useState(null);
      const [metaEditing, setMetaEditing] = useState(false);
      const [metaBusy, setMetaBusy] = useState(false);
      const [metaFailure, setMetaFailure] = useState(null);
      const [metaWarnings, setMetaWarnings] = useState(WF_EMPTY);
      const [metaEpoch, setMetaEpoch] = useState(0);
      const rowRef = useRef(null);
      const headingRef = useRef(null);
      const fileInputRef = useRef(null);
      const mounted = useRef(true);
      useEffect(() => () => { mounted.current = false; }, []);

      const currentSessionId = useMemo(() => wfMainSessionId(sessionList), [sessionList]);
      const projects = useMemo(() => workspaces.map(wfToProject), [workspaces]);
      const currentProject = useMemo(() => {
        const owner = workspaces.find((ws) => currentSessionId && Array.isArray(ws.sessionIds) && ws.sessionIds.includes(currentSessionId));
        return owner ? wfToProject(owner) : null;
      }, [workspaces, currentSessionId]);
      const project = projects.find((entry) => entry.path === pickedPath) || currentProject || projects[0] || null;
      const cwd = project ? project.path : null;

      const list = useResource((signal) => wfApi.list(cwd, signal), { enabled: active && cwd !== null, key: cwd });
      const allRuns = useResource((signal) => wfApi.runs('', signal, WF_HUB_RUNS_LIMIT), { enabled: live, key: live ? 'hub-runs' : null });
      const detail = useResource(
        (signal) => wfApi.get(cwd, selected.name, selected.scope, signal),
        { enabled: live && cwd !== null && selected !== null, key: selected ? cwd + '\n' + selected.scope + '/' + selected.name : null },
      );
      const runs = useResource(
        (signal) => wfApi.runs(selected.name, signal),
        { enabled: live && selected !== null, key: selected ? selected.name : null },
      );
      const runRecord = runView === null || !runs.data || !Array.isArray(runs.data.items)
        ? undefined
        : runs.data.items.find((run) => run && run.id === runView);
      const engineRunId = runRecord && runRecord.runId ? runRecord.runId : runView;
      const timeline = useResource((signal) => wfApi.timeline(engineRunId, signal), { enabled: live && runView !== null, key: runView });
      const visible = useDocumentVisible();
      const now = useTick(30000);

      const items = list.data && Array.isArray(list.data.items) ? list.data.items : WF_EMPTY;
      const allRunItems = allRuns.data && Array.isArray(allRuns.data.items) ? allRuns.data.items : WF_EMPTY;
      const pinList = useSyncExternalStore(wfPins.subscribe, wfPins.getSnapshot);
      const pinKeyOf = useCallback((item) => wfScopeOf(item) + ':' + item.name, []);
      const isPinned = useCallback((item) => pinList.includes(pinKeyOf(item)), [pinList, pinKeyOf]);
      const togglePin = useCallback((item) => wfPins.toggle(pinKeyOf(item)), [pinKeyOf]);
      const rows = useMemo(() => {
        const needle = query.trim().toLowerCase();
        const filtered = items.filter((item) => {
          const scope = wfScopeOf(item);
          const matchFilter = filter === 'all'
            || (filter === 'pinned' ? pinList.includes(scope + ':' + item.name)
              : filter === 'invalid' ? item.valid === false
                : scope === filter);
          return matchFilter && (needle === ''
            || String(item.name || '').toLowerCase().includes(needle)
            || String(item.description || '').toLowerCase().includes(needle)
            || String(item.whenToUse || '').toLowerCase().includes(needle));
        });
        return filtered.slice().sort((a, b) => {
          const pa = pinList.includes(wfScopeOf(a) + ':' + a.name) ? 0 : 1;
          const pb = pinList.includes(wfScopeOf(b) + ':' + b.name) ? 0 : 1;
          return pa - pb;
        });
      }, [items, filter, query, pinList]);

      useEffect(() => {
        if (selected && list.status === 'ready' && !items.some((item) => wfSameItem(item, selected))) setSelected(null);
      }, [items, list.status, selected]);

      const runsHasLive = Boolean(runs.data) && runs.data.items.some((r) => r && r.status === 'running');
      const allRunsHasLive = allRunItems.some((r) => r && r.status === 'running');
      const timelineRunning = live && runView !== null && Boolean(timeline.data) && timeline.data.status === 'running';

      const sseActive = useWorkflowEvents({
        enabled: live || active,
        onRuns: () => {
          if (live) allRuns.retry();
          if (live && selected) runs.retry();
        },
        onTimeline: (ev) => {
          if (live && runView !== null && (!ev.runId || String(ev.runId) === String(engineRunId))) timeline.retry();
        },
      });
      useInterval(!sseActive && live && (runsHasLive || allRunsHasLive) && visible ? WF_POLL_MS : null, () => {
        allRuns.retry();
        if (selected) runs.retry();
      });
      useInterval(!sseActive && timelineRunning && visible ? WF_TIMELINE_POLL_MS : null, timeline.retry);
      useEffect(() => {
        if (visible && live && (runsHasLive || allRunsHasLive)) {
          allRuns.retry();
          if (selected) runs.retry();
        }
      }, [visible]); // eslint-disable-line react-hooks/exhaustive-deps

      const notify = useCallback((tone, text) => setNotice({ tone, text, id: Date.now() + Math.random() }), []);
      useEffect(() => {
        if (!notice || notice.tone !== 'success') return undefined;
        const id = setTimeout(() => setNotice(null), WF_NOTICE_MS);
        return () => clearTimeout(id);
      }, [notice]);

      const select = useCallback((item, trigger) => {
        rowRef.current = trigger || null;
        setActionError(null);
        setRunView(null);
        setMetaEditing(false);
        setMetaFailure(null);
        setMetaWarnings(WF_EMPTY);
        setSelected({ name: item.name, scope: wfScopeOf(item) });
      }, []);

      const runRowRef = useRef(null);
      const openRun = (run, trigger) => { runRowRef.current = trigger || null; setRunView(run.id); };
      const closeRun = () => {
        setRunView(null);
        const row = runRowRef.current;
        runRowRef.current = null;
        if (row && row.isConnected) row.focus();
      };
      const closeDetail = () => {
        const row = rowRef.current;
        setSelected(null);
        setRunView(null);
        setActionError(null);
        setMetaEditing(false);
        setMetaFailure(null);
        setMetaWarnings(WF_EMPTY);
        rowRef.current = null;
        runRowRef.current = null;
        if (row && row.isConnected) row.focus();
        else if (headingRef.current) headingRef.current.focus();
      };
      const onPageKeyDown = (event) => {
        if (event.key !== 'Escape' || event.defaultPrevented || dialog || !selected) return;
        event.preventDefault();
        event.stopPropagation();
        if (metaEditing) { setMetaEditing(false); setMetaFailure(null); setMetaWarnings(WF_EMPTY); return; }
        if (runView !== null) closeRun();
        else closeDetail();
      };

      const jumpTo = async (sessionId) => {
        if (typeof sessionId !== 'string' || sessionId === '') throw new WfApiError('', 'shape');
        await wfDelay(WF_JUMP_DELAY_MS);
        if (!mounted.current) return;
        const opened = openSessionTarget({ sessionId });
        if (opened && opened.ok) return;
        const message = opened && opened.error && opened.error.message ? opened.error.message : sessionId;
        const unavailable = Boolean(opened) && opened.reason === 'unavailable';
        setNotice({ tone: 'error', id: Date.now() + Math.random(), text: wt(unavailable ? 'run.startedId' : 'runs.openFailed', unavailable ? { id: sessionId } : { message }) });
      };

      const startWorkflowRun = async (workflow, args, chosenCwd, extraOpts) => {
        const targetCwd = chosenCwd || cwd;
        const result = await wfApi.run(targetCwd, workflow.name, args, workflow.shadowed ? 'global' : (wfScopeOf(workflow) === 'global' ? 'global' : undefined), extraOpts || { source: 'hub' });
        if (!mounted.current) return;
        setDialog(null);
        notify('success', wt(result && result.handoff ? 'run.handoff' : 'notice.started'));
        allRuns.retry();
        if (selected) runs.retry();
        await jumpTo(result ? result.sessionId : undefined);
      };

      const triggerRunForItem = async (item, trigger) => {
        if (!item || item.valid === false || !cwd) return;
        const argNames = item.args && typeof item.args === 'object' ? Object.keys(item.args) : WF_EMPTY;
        if (wfScopeOf(item) === 'project' && argNames.length === 0) {
          try {
            await startWorkflowRun(item, {}, cwd, { source: 'hub' });
          } catch (error) {
            if (mounted.current) notify('error', wfErrorText(error, wt));
          }
          return;
        }
        setDialog({ type: 'run', workflow: item, trigger: trigger || null });
      };

      const handleRunSubmit = async (args, chosenCwd) => {
        const wf = (dialog && dialog.workflow) || selectedItem || selected;
        if (!wf) return;
        await startWorkflowRun(wf, args, chosenCwd, { source: dialog && dialog.preset ? 'rerun' : 'hub', ...(dialog && dialog.preset ? { rerun: true } : {}) });
      };

      const handleCreateSubmit = async (brief) => {
        const result = await wfApi.create(cwd, brief);
        if (!mounted.current) return;
        setDialog(null);
        notify('success', wt('notice.createStarted'));
        await jumpTo(result ? result.sessionId : undefined);
      };

      const rerun = (run, trigger) => {
        const wf = selectedItem || selected;
        setDialog({ type: 'run', workflow: wf, preset: run && run.args && typeof run.args === 'object' ? run.args : null, trigger: trigger || null });
      };
      const rerunLatest = (trigger) => {
        const latest = runs.data && Array.isArray(runs.data.items) ? runs.data.items[0] : null;
        rerun(latest || {}, trigger);
      };
      const revise = (itemOrTrigger, maybeTrigger) => {
        const wf = itemOrTrigger && itemOrTrigger.name ? itemOrTrigger : (selectedItem || selected);
        const trigger = itemOrTrigger && itemOrTrigger.name ? maybeTrigger : itemOrTrigger;
        setDialog({ type: 'revise', workflow: wf, trigger: trigger || null });
      };
      const handleReviseSubmit = async (text) => {
        const workflow = (dialog && dialog.workflow) || selectedItem || selected;
        const result = await wfApi.revise({ name: workflow.name, scope: wfScopeOf(workflow), cwd, instructions: text });
        if (!mounted.current) return;
        setDialog(null);
        notify('success', wt('notice.createStarted'));
        await jumpTo(result ? result.sessionId : undefined);
      };

      const toggleMetaEdit = () => { if (!metaBusy) { setMetaEditing((v) => !v); setMetaFailure(null); } };
      const discardMeta = () => { if (!metaBusy) { setMetaFailure(null); setMetaWarnings(WF_EMPTY); setMetaEpoch((v) => v + 1); } };
      const handleMetaSubmit = async (meta) => {
        if (metaBusy) return;
        setMetaBusy(true);
        setMetaFailure(null);
        let result = null;
        try {
          result = await wfApi.updateMeta(cwd, selected.name, selected.scope, meta);
        } catch (error) {
          if (mounted.current) setMetaFailure(error);
          return;
        } finally {
          if (mounted.current) setMetaBusy(false);
        }
        if (!mounted.current) return;
        setMetaEditing(false);
        setMetaWarnings(result && Array.isArray(result.warnings) ? result.warnings.filter((text) => typeof text === 'string' && text) : WF_EMPTY);
        notify('success', wt('action.saveMeta.done'));
        detail.retry();
        list.retry();
      };

      const copyPath = async (item) => {
        const target = item && item.path ? item : selectedItem;
        const path = target ? target.path : '';
        const ok = path ? await wfCopyText(path) : false;
        if (!mounted.current) return;
        notify(ok ? 'success' : 'error', wt(ok ? 'detail.pathCopied' : 'detail.copyPathFailed'));
      };

      const exportWorkflow = async (item) => {
        const target = item && item.name ? item : selectedItem;
        if (!target || !cwd) return;
        try {
          const data = typeof target.script === 'string' && target.script
            ? target
            : await wfApi.get(cwd, target.name, wfScopeOf(target));
          if (!mounted.current) return;
          wfDownloadScript(target.name, data.script || '');
        } catch (error) {
          if (mounted.current) notify('error', wfErrorText(error, wt));
        }
      };

      const handleDelete = async () => {
        const target = (dialog && dialog.workflow) || selectedItem || selected;
        if (deleteBusy || !target) return;
        setDeleteBusy(true);
        try {
          await wfApi.remove(cwd, target.name, target.shadowed || wfScopeOf(target) === 'global' ? 'global' : undefined);
        } catch (error) {
          if (mounted.current) setDialog((prev) => ({ ...prev, type: 'delete', error }));
          return;
        } finally {
          if (mounted.current) setDeleteBusy(false);
        }
        if (!mounted.current) return;
        setDialog(null);
        if (selected && wfSameItem(selected, target)) {
          setSelected(null);
          rowRef.current = null;
        }
        list.retry();
        notify('success', wt('action.delete.done', { name: target.name }));
        if (headingRef.current) headingRef.current.focus();
      };

      const handlePromote = async (item, mode) => {
        const target = item && item.name ? item : (selectedItem || selected);
        if (promoteBusy || !target) return;
        setPromoteBusy(true);
        setActionError(null);
        try {
          const result = await wfApi.promote(cwd, target.name, mode || 'copy');
          if (!mounted.current) return;
          if (mode === 'ai' && result && result.sessionId) {
            notify('success', wt('action.promoteAi.done'));
            await jumpTo(result.sessionId);
          } else {
            notify('success', wt('action.promote.done', { path: result && result.path ? result.path : '' }));
            list.retry();
          }
        } catch (error) {
          if (mounted.current) {
            if (selected) setActionError(error);
            else notify('error', wfErrorText(error, wt));
          }
        } finally {
          if (mounted.current) setPromoteBusy(false);
        }
      };

      const handleMoveToProject = async () => {
        const target = (dialog && dialog.workflow) || selectedItem || selected;
        if (moveBusy || !target || !cwd) return;
        setMoveBusy(true);
        try {
          const res = await wfApi.moveToProject(cwd, target.name);
          if (!mounted.current) return;
          setDialog(null);
          const nextWf = res && res.workflow ? res.workflow : { name: target.name, scope: 'project' };
          if (selected && wfSameItem(selected, target)) setSelected({ name: nextWf.name, scope: 'project' });
          list.retry();
          notify('success', wt('hub.movedDone', { name: target.name }));
        } catch (error) {
          if (mounted.current) setDialog((prev) => ({ ...prev, type: 'move', error }));
        } finally {
          if (mounted.current) setMoveBusy(false);
        }
      };

      const runImportPayload = async (payload) => {
        setImportBusy(true);
        try {
          const res = await wfApi.importFile(payload);
          if (!mounted.current) return;
          setDialog(null);
          if (res.mode === 'handoff' && res.sessionId) {
            notify('success', wt('hub.importHandoff'));
            await jumpTo(res.sessionId);
          } else {
            const wf = res.workflow || { name: payload.name || payload.filename, scope: payload.scope || 'project' };
            list.retry();
            notify('success', wt('hub.importSuccess', { name: wf.name }));
            if (wf && wf.name) setSelected({ name: wf.name, scope: wfScopeOf(wf) });
          }
        } catch (error) {
          if (!mounted.current) return;
          if (error instanceof WfApiError && error.code === 'exists' && !payload.force) {
            setDialog({ type: 'importOverwrite', name: payload.name || payload.filename || 'workflow', payload });
          } else {
            notify('error', wt('hub.importError', { message: wfErrorText(error, wt) }));
          }
        } finally {
          if (mounted.current) setImportBusy(false);
        }
      };

      const onImportFileChange = async (event) => {
        const input = event.target;
        const file = input && input.files && input.files[0];
        if (input) input.value = '';
        if (!file || !cwd) return;
        try {
          const content = await file.text();
          if (!mounted.current) return;
          const targetScope = filter === 'global' ? 'global' : 'project';
          await runImportPayload({ filename: file.name, content, scope: targetScope, cwd });
        } catch (error) {
          if (mounted.current) notify('error', wt('hub.importError', { message: wfErrorText(error, wt) }));
        }
      };

      const handleOpenRun = (run) => {
        const opened = openSessionTarget(run);
        if (opened && opened.ok) return;
        const message = opened && opened.error && opened.error.message ? opened.error.message : (run.childSessionId || run.sessionId || '');
        const unavailable = Boolean(opened) && opened.reason === 'unavailable';
        notify('error', wt(unavailable ? 'run.startedId' : 'runs.openFailed', unavailable ? { id: message } : { message }));
      };

      const refreshAll = () => {
        list.retry();
        allRuns.retry();
        if (selected) {
          detail.retry();
          runs.retry();
        }
      };

      const scheduleWorkflow = async (item) => {
        if (!item) return;
        const cmd = '/workflow ' + item.name;
        await wfCopyText(cmd);
        notify('success', wt('hub.schedule.copied', { cmd }));
      };

      const installTemplate = async (tpl) => {
        if (!tpl || !cwd) return;
        const targetScope = filter === 'global' ? 'global' : 'project';
        await runImportPayload({ filename: tpl.name + '.dwf.js', name: tpl.name, content: tpl.content, scope: targetScope, cwd });
        if (mounted.current) notify('success', wt('hub.templates.installed', { name: tpl.name }));
      };

      const handleSaveScript = async (content) => {
        if (!selected || !cwd) return;
        await wfApi.updateScript(cwd, selected.name, selected.scope, content);
        if (!mounted.current) return;
        notify('success', wt('detail.script.saved'));
        detail.retry();
        list.retry();
      };

      const newWorkflow = (event) => setDialog({ type: 'create', trigger: event ? event.currentTarget : null });
      const selectedItem = selected && detail.data ? detail.data : null;

      return {
        locale, now, project, projects, cwd, headingRef, fileInputRef,
        filter, setFilter, query, setQuery, selected, runView, dialog, setDialog, notice, setNotice, pickProject: setPickedPath,
        promoteBusy, deleteBusy, moveBusy, importBusy, actionError, list, allRuns, allRunItems, detail, runs, timeline, runRecord, rows, items,
        select, openRun, closeRun, closeDetail, onPageKeyDown, newWorkflow, refreshAll, onImportFileChange, runImportPayload,
        triggerRunForItem, handleRunSubmit, handleCreateSubmit, handleDelete, handlePromote, handleMoveToProject, handleOpenRun,
        metaEditing, metaBusy, metaFailure, metaWarnings, metaEpoch, toggleMetaEdit, discardMeta, handleMetaSubmit, copyPath, exportWorkflow,
        isPinned, togglePin, scheduleWorkflow, installTemplate, handleSaveScript,
        rerun, rerunLatest, revise, handleReviseSubmit,
        canOpen: canOpenAnySession(), selectedItem,
      };
    }

    function ProjectPicker({ c }) {
      const { projects, project } = c;
      if (projects.length === 0 || !project) return null;
      return h('span', { className: 'dwf-project' },
        h('span', { className: 'dwf-projectIcon' }, Glyph.folder()),
        h('select', {
          className: 'dwf-projectSelect', 'aria-label': wt('project.label'), title: wt('project.label'),
          value: project.path, onChange: (event) => c.pickProject(event.target.value),
        }, projects.map((entry) => h('option', { key: entry.id, value: entry.path }, entry.title || entry.path))),
        h('span', { className: 'dwf-projectChevron' }, Glyph.chevron()));
    }

    function HeaderActions({ c, label }) {
      return h('div', { className: 'dwf-headingActions' },
        h(ProjectPicker, { c }),
        h(Button, { variant: 'primary', icon: Glyph.plus(), disabled: c.cwd === null, onClick: c.newWorkflow }, wt(label)));
    }

    function ToolbarRow({ c }) {
      const refreshing = c.list.status === 'refreshing' || c.allRuns.status === 'refreshing';
      return h('div', { className: 'dwf-toolbar' },
        h('div', { className: 'dwf-filters', role: 'group', 'aria-label': wt('filter.label') },
          WF_FILTERS.map(([value, key]) => h('button', {
            key: value,
            type: 'button',
            className: 'dwf-chip',
            'aria-pressed': c.filter === value,
            onClick: () => c.setFilter(value),
          }, wt(key)))),
        h('div', { className: 'dwf-toolbarTools' },
          h('span', { className: 'dwf-count' }, wt('hub.count', { count: c.rows.length })),
          h(Button, { size: 'sm', variant: 'ghost', icon: Glyph.refresh(), busy: refreshing, onClick: c.refreshAll }, wt('hub.refresh')),
          h(Button, {
            size: 'sm',
            variant: 'ghost',
            icon: Glyph.template(),
            disabled: c.cwd === null,
            onClick: (event) => c.setDialog({ type: 'templates', trigger: event.currentTarget }),
          }, wt('hub.templates')),
          typeof bridge.openVisorSettings === 'function' ? h(Button, {
            size: 'icon',
            variant: 'ghost',
            'aria-label': wt('hub.settings'),
            title: wt('hub.settings'),
            onClick: () => bridge.openVisorSettings(),
          }, typeof bridge.settingsIcon === 'function' ? bridge.settingsIcon() : Glyph.more()) : null,
          h(Button, {
            size: 'sm',
            variant: 'outline',
            icon: Glyph.upload(),
            busy: c.importBusy,
            disabled: c.cwd === null,
            onClick: () => { if (c.fileInputRef.current) c.fileInputRef.current.click(); },
          }, wt('hub.import')),
          h('input', {
            ref: c.fileInputRef,
            type: 'file',
            accept: '.dwf.js,.dwf.ts,.js,.ts',
            className: 'dwf-fileInput',
            tabIndex: -1,
            onChange: c.onImportFileChange,
          })));
    }

    function SearchRow({ c }) {
      return h('div', { className: 'dwf-search' },
        h('span', { className: 'dwf-searchIcon', 'aria-hidden': true }, Glyph.search()),
        h('input', {
          className: 'dwf-searchInput',
          type: 'search',
          'aria-label': wt('search.label'),
          placeholder: wt('search.placeholder'),
          value: c.query,
          onChange: (event) => c.setQuery(event.target.value),
        }),
        c.query ? h(Button, { size: 'icon', variant: 'ghost', className: 'dwf-searchClear', 'aria-label': wt('search.clear'), onClick: () => c.setQuery('') }, Glyph.close()) : null);
    }

    function WorkflowCard({ item, c, index = 0 }) {
      const invalid = item.valid === false;
      const scope = wfScopeOf(item);
      const argNames = item.args && typeof item.args === 'object' ? Object.keys(item.args) : WF_EMPTY;
      const shownArgs = argNames.slice(0, 3);
      const hiddenArgs = argNames.slice(3);
      const extraArgs = hiddenArgs.length;
      const summary = invalid ? (item.error || '') : (item.description || wt('detail.noDescription'));
      const latestRun = matchLatestRun(c.allRunItems, item);
      const staggerIndex = Math.min(index, 8);
      return h('li', null,
        h('article', {
          className: wfCls('dwf-hub-card', scope === 'project' && 'dwf-hub-card--project', invalid && 'dwf-hub-card--invalid'),
          style: { '--dwf-i': staggerIndex },
        },
          h('div', { className: 'dwf-hub-cardHead' },
            h('button', {
              type: 'button',
              className: 'dwf-hub-cardTitleBtn',
              onClick: (event) => c.select(item, event.currentTarget),
            },
              h('span', {
                className: wfCls('dwf-hub-cardIcon', !invalid && scope === 'project' && 'dwf-hub-cardIcon--project', invalid && 'dwf-hub-cardIcon--invalid'),
                'aria-hidden': true,
              }, flowGlyph({ width: 15, height: 15 })),
              h('span', { className: 'dwf-hub-cardName', title: item.name }, item.name),
              h('span', { className: 'dwf-hub-cardArrow', 'aria-hidden': true }, Glyph.open({ width: 12, height: 12 }))),
            h(ScopeTag, { scope }),
            h('button', {
              type: 'button',
              className: 'dwf-pinBtn',
              'aria-pressed': c.isPinned(item),
              'aria-label': wt(c.isPinned(item) ? 'hub.unpin' : 'hub.pin'),
              title: wt(c.isPinned(item) ? 'hub.unpin' : 'hub.pin'),
              onClick: (event) => { event.stopPropagation(); c.togglePin(item); },
            }, Glyph.star(c.isPinned(item))),
            invalid ? Tag({ kind: 'invalid', label: wt('list.invalid') }) : null),
          h('p', { className: wfCls('dwf-hub-cardDesc', invalid && 'dwf-hub-cardDesc--error'), title: summary }, summary),
          argNames.length > 0
            ? h('div', { className: 'dwf-hub-cardArgs' },
              shownArgs.map((arg) => h('span', { key: arg, className: 'dwf-hub-argChip', title: arg }, arg)),
              extraArgs > 0 ? h('span', { className: 'dwf-hub-moreArgs', title: hiddenArgs.join(', ') }, wt('hub.moreArgs', { count: extraArgs })) : null)
            : null,
          h('div', { className: 'dwf-hub-cardFoot' },
            h(LastRunBadge, { run: latestRun, locale: c.locale, now: c.now }),
            h('div', { className: 'dwf-hub-cardActions' },
              h(Button, {
                size: 'sm',
                variant: 'outline',
                className: 'dwf-hub-runBtn',
                icon: Glyph.play(),
                disabled: invalid || c.cwd === null,
                onClick: (event) => c.triggerRunForItem(item, event.currentTarget),
              }, wt('action.run')),
              h(CardMenu, {
                item,
                onViewDetails: (trigger) => c.select(item, trigger),
                onRevise: (trigger) => c.revise(item, trigger),
                onCopyPath: () => c.copyPath(item),
                onPromote: () => c.handlePromote(item, 'copy'),
                onPromoteAi: () => c.handlePromote(item, 'ai'),
                onMoveToProject: (trigger) => c.setDialog({ type: 'move', workflow: item, trigger }),
                onExport: () => c.exportWorkflow(item),
                onSchedule: () => c.scheduleWorkflow(item),
                onDelete: (trigger) => c.setDialog({ type: 'delete', workflow: item, trigger }),
              })))));
    }

    function GroupedWorkflowCards({ c }) {
      if (c.cwd === null || !c.list.data || c.items.length === 0) return null;

      const validRows = c.rows.filter((item) => item.valid !== false);
      const invalidRows = c.rows.filter((item) => item.valid === false);
      const globalRows = validRows.filter((item) => wfScopeOf(item) === 'global');
      const projectRows = validRows.filter((item) => wfScopeOf(item) === 'project');
      const showGlobal = (c.filter === 'all' || c.filter === 'global') && (globalRows.length > 0 || !c.query.trim());
      const showProject = (c.filter === 'all' || c.filter === 'project') && projectRows.length > 0;

      if (!showGlobal && !showProject && invalidRows.length === 0) return null;

      return h('div', { className: 'dwf-hub-groups', role: 'region', 'aria-label': wt('list.label') },
        showGlobal ? h('section', { key: 'global', className: 'dwf-hub-group' },
          h('div', { className: 'dwf-hub-groupHead' },
            h('span', null, wt('hub.globalSection')),
            h('span', { className: 'dwf-hub-groupCount' }, String(globalRows.length)),
            h('span', { className: 'dwf-hub-groupLine', 'aria-hidden': true })),
          globalRows.length > 0
            ? h('ul', { className: 'dwf-hub-grid' }, globalRows.map((item, idx) => h(WorkflowCard, { key: 'g/' + item.name, item, c, index: idx })))
            : h('div', { className: 'dwf-hub-emptyGroup' },
              h('span', null, wt('list.empty.filter')),
              h(Button, { size: 'sm', variant: 'outline', icon: Glyph.plus(), onClick: c.newWorkflow }, wt('hub.emptyGlobalCta')))) : null,
        showProject ? h('section', { key: 'project', className: 'dwf-hub-group' },
          h('div', { className: 'dwf-hub-groupHead' },
            h('span', null, wt('hub.projectSection')),
            h('span', { className: 'dwf-hub-groupBadge' }, wt('hub.currentBadge')),
            c.project && c.project.title ? h('span', { className: 'dwf-count' }, c.project.title) : null,
            h('span', { className: 'dwf-hub-groupCount' }, String(projectRows.length)),
            h('span', { className: 'dwf-hub-groupLine', 'aria-hidden': true })),
          h('ul', { className: 'dwf-hub-grid' }, projectRows.map((item, idx) => h(WorkflowCard, { key: 'p/' + item.name, item, c, index: idx })))) : null,
        invalidRows.length > 0 ? h('section', { key: 'invalid', className: 'dwf-hub-group' },
          h('div', { className: 'dwf-hub-groupHead' },
            h('span', null, wt('hub.invalidGroup')),
            h('span', { className: 'dwf-hub-groupCount' }, String(invalidRows.length)),
            h('span', { className: 'dwf-hub-groupLine', 'aria-hidden': true })),
          h('ul', { className: 'dwf-hub-grid' }, invalidRows.map((item, idx) => h(WorkflowCard, { key: 'inv/' + wfScopeOf(item) + '/' + item.name, item, c, index: idx })))) : null);
    }

    function ListStates({ c }) {
      const { list, rows, items, cwd, query } = c;
      if (cwd === null && c.projects.length === 0) {
        return State({ icon: h(Blank, { size: 32 }), title: wt('project.empty.title'), children: h('p', null, wt('project.empty.body')) });
      }
      if (cwd !== null && list.status === 'loading') return Loading({ label: wt('list.loading') });
      if (cwd !== null && list.status === 'error' && !list.data) return h(ErrorState, { title: wt('list.error'), error: list.error, onRetry: list.retry });
      if (rows.length > 0 || list.status === 'error') return null;
      const empty = items.length === 0;
      const searched = query.trim();
      if (!empty && c.filter !== 'project' && !searched) return null; // empty global group CTA renders in GroupedWorkflowCards
      return h('div', null,
        State({
          icon: h(Blank, { size: 32 }),
          title: wt('list.empty.title'),
          children: empty ? [h('p', { key: 'chat' }, wt('list.empty.chat')), h('p', { key: 'page' }, wt('list.empty.page'))]
            : h('p', null, wt(searched ? 'list.empty.search' : 'list.empty.filter', searched ? { query: searched } : undefined)),
          action: empty ? h(Button, { variant: 'outline', icon: Glyph.plus(), onClick: c.newWorkflow }, wt('create.new')) : null,
        }),
        empty && cwd !== null ? h('section', { className: 'dwf-tplStrip', 'aria-label': wt('hub.templates.title') },
          h('p', { className: 'dwf-tplHead' }, wt('hub.templates.emptyLabel')),
          h('div', { className: 'dwf-tplGrid' }, WF_TEMPLATES.map((tpl) => {
            const isZh = String(c.locale || '').toLowerCase().startsWith('zh');
            return h('div', { key: tpl.name, className: 'dwf-tplCard' },
              h('span', { className: 'dwf-tplName' }, isZh ? tpl.titleZh : tpl.titleEn),
              h('p', { className: 'dwf-tplDesc' }, isZh ? tpl.descZh : tpl.descEn),
              h(Button, { size: 'sm', variant: 'outline', busy: c.importBusy, onClick: () => c.installTemplate(tpl) }, wt('hub.templates.use')));
          }))) : null);
    }

    function WorkflowsBody({ c }) {
      return [
        h(ToolbarRow, { key: 'toolbar', c }),
        h(SearchRow, { key: 'search', c }),
        c.list.status === 'error' && c.list.data ? h(ErrorBox, { key: 'refreshError', title: wt('list.error'), error: c.list.error, onRetry: c.list.retry, compact: true }) : null,
        h(GroupedWorkflowCards, { key: 'groups', c }),
        h(ListStates, { key: 'states', c }),
      ];
    }

    function DetailPaneFor({ c }) {
      const key = c.cwd + '\n' + c.selected.scope + '/' + c.selected.name;
      return h(DetailPane, {
        key,
        locale: c.locale, selected: c.selected, detail: c.detail, runs: c.runs, canOpen: c.canOpen, now: c.now,
        onOpenRun: c.handleOpenRun, onSelectRun: c.openRun, openRunId: c.runView, onClose: c.closeDetail, onKeyDown: c.onPageKeyDown,
        onRun: (event) => c.setDialog({ type: 'run', workflow: c.selectedItem, trigger: event.currentTarget }),
        onRerun: (run, trigger) => (run ? c.rerun(run, trigger) : c.rerunLatest(trigger)),
        onRevise: (trigger) => c.revise(c.selectedItem, trigger),
        onEdit: c.toggleMetaEdit, editing: c.metaEditing, metaBusy: c.metaBusy, metaFailure: c.metaFailure, metaWarnings: c.metaWarnings, metaEpoch: c.metaEpoch,
        onMetaSubmit: c.handleMetaSubmit, onMetaDiscard: c.discardMeta,
        onCopyPath: () => c.copyPath(c.selectedItem),
        onExport: () => c.exportWorkflow(c.selectedItem),
        onSchedule: () => c.scheduleWorkflow(c.selectedItem),
        onSaveScript: (content) => c.handleSaveScript(content),
        onPromote: () => c.handlePromote(c.selectedItem, 'copy'),
        onPromoteAi: () => c.handlePromote(c.selectedItem, 'ai'),
        onMoveToProject: (event) => c.setDialog({ type: 'move', workflow: c.selectedItem, trigger: event.currentTarget }),
        promoteBusy: c.promoteBusy, actionError: c.actionError,
        onDelete: (event) => c.setDialog({ type: 'delete', workflow: c.selectedItem, trigger: event.currentTarget }),
      });
    }

    function DetailFor({ c }) {
      if (!c.selected) return null;
      if (c.runView === null) return h(DetailPaneFor, { c });
      return h(RunTimeline, {
        key: 'run:' + c.runView,
        locale: c.locale, now: c.now, run: c.runRecord, timeline: c.timeline, canOpen: c.canOpen,
        onOpenSession: c.handleOpenRun, onClose: c.closeRun, onKeyDown: c.onPageKeyDown,
      });
    }

    function Dialogs({ c }) {
      const { dialog } = c;
      if (!dialog) return null;
      const returnFocusTo = () => dialog && dialog.trigger;
      if (dialog.type === 'run' && dialog.workflow) {
        return h(RunDialog, {
          workflow: dialog.workflow,
          preset: dialog.preset,
          projects: c.projects,
          defaultCwd: c.cwd,
          onSubmit: c.handleRunSubmit,
          onClose: () => c.setDialog(null),
          returnFocusTo,
        });
      }
      if (dialog.type === 'create') {
        return h(CreateDialog, { onSubmit: c.handleCreateSubmit, onClose: () => c.setDialog(null), returnFocusTo });
      }
      if (dialog.type === 'revise' && dialog.workflow) {
        return h(ReviseDialog, { workflow: dialog.workflow, onSubmit: c.handleReviseSubmit, onClose: () => c.setDialog(null), returnFocusTo });
      }
      if (dialog.type === 'delete' && dialog.workflow) {
        return h(DeleteDialog, { workflow: dialog.workflow, pending: c.deleteBusy, error: dialog.error || null, onConfirm: c.handleDelete, onClose: () => { if (!c.deleteBusy) c.setDialog(null); }, returnFocusTo });
      }
      if (dialog.type === 'move' && dialog.workflow) {
        return h(MoveToProjectDialog, { workflow: dialog.workflow, projectTitle: c.project ? c.project.title : c.cwd, pending: c.moveBusy, error: dialog.error || null, onConfirm: c.handleMoveToProject, onClose: () => { if (!c.moveBusy) c.setDialog(null); }, returnFocusTo });
      }
      if (dialog.type === 'importOverwrite' && dialog.payload) {
        return h(ImportOverwriteDialog, {
          name: dialog.name,
          pending: c.importBusy,
          error: null,
          onConfirm: () => c.runImportPayload({ ...dialog.payload, force: true }),
          onClose: () => { if (!c.importBusy) c.setDialog(null); },
          returnFocusTo,
        });
      }
      if (dialog.type === 'templates') {
        const isZh = String(c.locale || '').toLowerCase().startsWith('zh');
        return h(Dialog, {
          title: wt('hub.templates.title'),
          intro: wt('hub.templates.intro'),
          onClose: () => c.setDialog(null),
          returnFocusTo,
          footer: h(Button, { onClick: () => c.setDialog(null) }, wt('card.close')),
        }, h('div', { className: 'dwf-tplList' }, WF_TEMPLATES.map((tpl) => h('div', { key: tpl.name, className: 'dwf-tplRow' },
          h('div', { className: 'dwf-tplMeta' },
            h('span', { className: 'dwf-tplName' }, isZh ? tpl.titleZh : tpl.titleEn),
            h('span', { className: 'dwf-tplDesc' }, isZh ? tpl.descZh : tpl.descEn)),
          h(Button, { size: 'sm', variant: 'primary', busy: c.importBusy, onClick: () => c.installTemplate(tpl) }, wt('hub.templates.use'))))));
      }
      return null;
    }

    function Toast({ notice, onDismiss }) {
      if (!notice || typeof document === 'undefined' || !document.body) return null;
      return ReactDOM.createPortal(
        h('div', { key: notice.id, className: wfCls('dwf-toast', notice.tone === 'error' && 'dwf-toast--error'), role: notice.tone === 'error' ? 'alert' : 'status', 'data-window-drag-exclude': '' },
          h('span', { className: 'dwf-toastText' }, notice.text),
          notice.tone === 'error' ? h('button', { type: 'button', className: 'dwf-btn dwf-btn--icon', 'aria-label': wt('notice.dismiss'), onClick: onDismiss }, Glyph.close()) : null),
        document.body,
      );
    }

    function WorkflowsPage(props) {
      const c = useWorkflowsController(props, { active: true, live: true });
      const hubNav = useSyncExternalStore(hubNavStore.subscribe, hubNavStore.getSnapshot);
      const handledSeq = useRef(0);
      useEffect(() => {
        if (hubNav.seq > handledSeq.current) {
          handledSeq.current = hubNav.seq;
          c.refreshAll();
          if (hubNav.select && hubNav.select.name) c.select(hubNav.select);
        }
      }, [hubNav]); // eslint-disable-line react-hooks/exhaustive-deps

      return h('section', { className: 'dwf-page', 'aria-label': wt('title'), onKeyDown: c.onPageKeyDown },
        c.selected
          ? h(DetailFor, { c })
          : h('div', { className: 'dwf-listPane' },
            h('div', { className: 'dwf-scroll' },
              h('div', { className: 'dwf-content' },
                h('div', { className: 'dwf-heading' },
                  h('h1', { className: 'dwf-title', ref: c.headingRef, tabIndex: -1 }, wt('title')),
                  h(HeaderActions, { c, label: 'create.new' })),
                h(WorkflowsBody, { c })))),
        h(Dialogs, { c }),
        h(Toast, { notice: c.notice, onDismiss: () => c.setNotice(null) }));
    }

    // ---- SchedulesIntegrator & SidebarLabel ---------------------------------------
    const SCHEDULES_PANEL = 'schedules';
    const SCHEDULES_PAGE = 'section[data-testid="task-manager-page"]';
    const GRACE_MS = 2000;
    const sameSlots = (left, right) => Boolean(left && right)
      && left.slots.heading === right.slots.heading && left.slots.body === right.slots.body && left.slots.detail === right.slots.detail;

    function createIntegration() {
      const touched = new Map();
      const slots = { heading: null, body: null, detail: null };
      const handlers = { activateTitle: null, titleToTab: null };
      let boundTitle = null;
      const remember = (node, name) => {
        if (!touched.has(node)) touched.set(node, new Set());
        touched.get(node).add(name);
      };
      const setAttribute = (node, name, value) => { node.setAttribute(name, value); remember(node, name); };
      const toggleAttribute = (node, name, on) => {
        if (on) setAttribute(node, name, '');
        else if (node.hasAttribute(name)) node.removeAttribute(name);
      };
      const mark = (node, name) => { if (node && !node.hasAttribute(name)) setAttribute(node, name, ''); };
      const ensureSlot = (kind, tag, parent, before) => {
        let node = parent.querySelector(':scope > [data-dwf-slot="' + kind + '"]');
        if (!node) {
          node = document.createElement(tag);
          node.setAttribute('data-dwf-slot', kind);
          parent.insertBefore(node, before || null);
        }
        slots[kind] = node;
        return node;
      };
      const onTitleClick = (event) => { if (handlers.activateTitle) handlers.activateTitle(event); };
      const onTitleKeyDown = (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          if (handlers.activateTitle) handlers.activateTitle(event);
        } else if (event.key === 'ArrowRight') {
          event.preventDefault();
          if (handlers.titleToTab) handlers.titleToTab(event);
        }
      };
      const unbindTitle = () => {
        if (!boundTitle) return;
        boundTitle.removeEventListener('click', onTitleClick);
        boundTitle.removeEventListener('keydown', onTitleKeyDown);
        boundTitle = null;
      };
      const bindTitle = (heading) => {
        if (boundTitle === heading) return;
        unbindTitle();
        boundTitle = heading;
        heading.addEventListener('click', onTitleClick);
        heading.addEventListener('keydown', onTitleKeyDown);
      };

      function applyIntegration({ tab, detailOpen, activateTitle, titleToTab }) {
        if (typeof document === 'undefined') return null;
        const section = document.querySelector(SCHEDULES_PAGE);
        if (!section) return null;
        const heading = section.querySelector('h1');
        const row = heading ? heading.parentElement : null;
        const content = row ? row.parentElement : null;
        const listPane = section.firstElementChild;
        if (!heading || !row || !content || !listPane || !listPane.contains(heading)) return null;
        const last = row.lastElementChild;
        const actionsEl = last && last !== heading && !last.hasAttribute('data-dwf-slot') ? last : null;
        handlers.activateTitle = activateTitle || null;
        handlers.titleToTab = titleToTab || null;
        setAttribute(section, 'data-dwf-integrated', '');
        setAttribute(section, 'data-dwf-tab', tab);
        toggleAttribute(section, 'data-dwf-detail', Boolean(detailOpen));
        mark(heading, 'data-dwf-title');
        bindTitle(heading);
        const headingSlot = ensureSlot('heading', 'span', row, actionsEl);
        headingSlot.className = 'dwf-integrated-slot';
        ensureSlot('body', 'div', content, null);
        ensureSlot('detail', 'div', section, null);
        for (const node of Array.from(content.children)) {
          if (node !== row && !node.hasAttribute('data-dwf-slot')) mark(node, 'data-dwf-official');
        }
        mark(actionsEl, 'data-dwf-official-actions');
        mark(listPane, 'data-dwf-list-pane');
        for (const node of Array.from(section.children)) {
          if (node !== listPane && node.tagName === 'ASIDE') mark(node, 'data-dwf-official');
        }
        return { section, heading, row, content, listPane, actions: actionsEl, slots: { ...slots } };
      }

      function disposeIntegration() {
        unbindTitle();
        handlers.activateTitle = null;
        handlers.titleToTab = null;
        for (const node of Object.values(slots)) {
          if (node && node.parentNode) node.parentNode.removeChild(node);
        }
        for (const [node, names] of touched) {
          for (const name of names) node.removeAttribute(name);
        }
        touched.clear();
        for (const kind of Object.keys(slots)) slots[kind] = null;
      }

      return { apply: applyIntegration, dispose: disposeIntegration };
    }

    function WorkflowsTab({ active, onSelect, onLeave, tabRef }) {
      return h('div', { className: 'dwf-tabs', role: 'tablist', 'aria-label': wt('integrated.tabs.label') },
        h('button', {
          ref: tabRef,
          type: 'button',
          className: 'dwf-tab',
          role: 'tab',
          id: 'dwf-tab-workflows',
          'aria-selected': active,
          'aria-controls': active ? 'dwf-integrated-body' : undefined,
          tabIndex: 0,
          onClick: onSelect,
          onKeyDown: (event) => {
            if (event.key !== 'ArrowLeft') return;
            event.preventDefault();
            onLeave(event);
          },
        }, wt('integrated.tab.workflows')));
    }

    function SchedulesIntegrator(props) {
      const wfSettings = useSyncExternalStore(wfSettingsStore.subscribe, wfSettingsStore.getSnapshot);
      const wfEnabled = wfSettings.modules.workflows !== false;
      const useMaybe = (hook, selector) => (typeof hook === 'function' ? hook(selector) : undefined);
      const activePanel = useMaybe(props.usePanelInfo, (info) => (info ? info.activePanelId : null));
      const active = wfEnabled && activePanel === SCHEDULES_PANEL;
      const [tab, setTab] = useState('automations');
      const [anchors, setAnchors] = useState(null);
      const modeRef = useRef('idle');
      const integration = useRef(null);
      const tabRef = useRef(null);
      if (!integration.current) integration.current = createIntegration();
      const live = active && tab === 'workflows';
      const c = useWorkflowsController(props, { active, live });
      const detailOpen = live && c.selected !== null;

      const drawer = useSyncExternalStore(drawerStore.subscribe, drawerStore.getSnapshot);
      const toast = useSyncExternalStore(toastStore.subscribe, toastStore.getSnapshot);
      const hubNav = useSyncExternalStore(hubNavStore.subscribe, hubNavStore.getSnapshot);
      const handledSeq = useRef(0);

      useEffect(() => {
        if (hubNav.seq > handledSeq.current) {
          handledSeq.current = hubNav.seq;
          setTab('workflows');
          c.refreshAll();
          if (hubNav.select && hubNav.select.name) c.select(hubNav.select);
        }
      }, [hubNav]); // eslint-disable-line react-hooks/exhaustive-deps

      const enter = useCallback((next, reason) => {
        if (modeRef.current === next) return;
        modeRef.current = next;
        if (typeof props.onModeChange === 'function') props.onModeChange(next, reason || '');
      }, [props.onModeChange]);

      const activateTitle = useCallback(() => setTab('automations'), []);
      const titleToTab = useCallback(() => {
        setTab('workflows');
        const focus = () => { if (tabRef.current) tabRef.current.focus(); };
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focus);
        else setTimeout(focus, 0);
      }, []);
      const leaveToTitle = () => {
        setTab('automations');
        const title = anchors && anchors.heading;
        if (title && typeof title.focus === 'function') title.focus({ preventScroll: true });
      };
      const latest = useRef({});
      latest.current = { tab, detailOpen, activateTitle, titleToTab };

      useEffect(() => {
        if (!active) {
          c.setDialog(null);
          integration.current.dispose();
          setAnchors(null);
          setTab('automations');
          enter('idle');
          return undefined;
        }
        let waited = 0;
        let timer = null;
        let observer = null;
        const observed = typeof WeakSet === 'function' ? new WeakSet() : null;
        let stopped = false;
        const schedulePoll = () => {
          if (stopped || timer) return;
          const poll = () => {
            timer = null;
            if (stopped) return;
            if (attempt()) return;
            if (waited >= GRACE_MS) enter('standalone', 'tasks page header not found');
            const interval = modeRef.current === 'standalone' ? 1000 : 100;
            timer = setTimeout(poll, interval);
            waited += interval;
          };
          timer = setTimeout(poll, 100);
          waited += 100;
        };
        const attempt = () => {
          const found = integration.current.apply(latest.current);
          if (!found) return false;
          setAnchors((prev) => (sameSlots(prev, found) ? prev : found));
          if (typeof MutationObserver === 'function') {
            if (!observer) observer = new MutationObserver(() => { if (!stopped && !attempt()) schedulePoll(); });
            for (const node of [found.section.parentNode, found.section, found.row, found.content]) {
              if (node && (!observed || !observed.has(node))) {
                observer.observe(node, { childList: true });
                if (observed) observed.add(node);
              }
            }
          }
          enter('integrated');
          return true;
        };
        if (!attempt()) {
          enter('searching');
          schedulePoll();
        }
        return () => {
          stopped = true;
          if (timer) clearTimeout(timer);
          if (observer) observer.disconnect();
          integration.current.dispose();
          enter('idle');
        };
      }, [active, enter]); // eslint-disable-line react-hooks/exhaustive-deps

      useEffect(() => {
        if (!anchors || !active) return;
        const found = integration.current.apply({ tab, detailOpen, activateTitle, titleToTab });
        if (found) setAnchors((prev) => (sameSlots(prev, found) ? prev : found));
      }, [anchors, active, tab, detailOpen, activateTitle, titleToTab]);

      const globalOverlay = [
        drawer ? h(RunTimelineDrawer, { key: 'drawer-' + drawer.seq, run: drawer.run, onClose: () => drawerStore.close() }) : null,
        toast ? h(Toast, { key: 'global-toast', notice: toast, onDismiss: () => toastStore.clear() }) : null,
      ];

      if (!anchors) return h(React.Fragment, null, ...globalOverlay);
      const slots = anchors.slots;
      const children = [
        ...globalOverlay,
        ReactDOM.createPortal(
          h('div', { className: 'dwf-integrated-heading' },
            h(WorkflowsTab, { active: live, onSelect: () => setTab('workflows'), onLeave: leaveToTitle, tabRef }),
            live ? h(HeaderActions, { c, label: 'create.title' }) : null),
          slots.heading),
      ];
      if (live) {
        if (!detailOpen) {
          children.push(ReactDOM.createPortal(
            h('div', { className: 'dwf-body', id: 'dwf-integrated-body', role: 'tabpanel', 'aria-labelledby': 'dwf-tab-workflows', onKeyDown: c.onPageKeyDown },
              h(WorkflowsBody, { c })),
            slots.body));
        }
        if (c.selected) children.push(ReactDOM.createPortal(h(DetailFor, { c }), slots.detail));
        children.push(h(Dialogs, { c }));
        if (c.notice) children.push(h(Toast, { key: 'hub-toast', notice: c.notice, onDismiss: () => c.setNotice(null) }));
      }
      return h(React.Fragment, null, ...children);
    }

    const SIDEBAR_TITLES = ['\u81ea\u52a8\u5316\u4efb\u52a1', 'Automation tasks'];
    const SIDEBAR_HIDE = 'data-dwf-sidebar-hide';
    const SIDEBAR_SLOT = 'data-dwf-sidebar-slot';
    const SIDEBAR_POLL_MS = 1000;

    function scheduleTitles(resolveTitle) {
      let official = null;
      if (typeof resolveTitle === 'function') {
        try { official = resolveTitle(); } catch (error) { official = null; }
      }
      return new Set([official, ...SIDEBAR_TITLES].filter((title) => typeof title === 'string' && title !== ''));
    }

    function createSidebarIntegration(notify) {
      let found = null;
      let row = null;
      let watched = null;
      let queued = false;
      let disposed = false;
      const schedule = () => {
        if (queued || disposed) return;
        queued = true;
        Promise.resolve().then(() => { queued = false; if (!disposed) notify(); });
      };
      const observer = typeof MutationObserver === 'function' ? new MutationObserver(schedule) : null;

      function release() {
        if (!row) return;
        const { button, title, slot, had, value, mine } = row;
        row = null;
        if (slot && slot.parentNode) slot.parentNode.removeChild(slot);
        if (title && title.hasAttribute(SIDEBAR_HIDE)) title.removeAttribute(SIDEBAR_HIDE);
        if (button.getAttribute('aria-label') === mine) {
          if (had) button.setAttribute('aria-label', value);
          else button.removeAttribute('aria-label');
        }
      }

      const parts = (button) => {
        const children = Array.from(button.children);
        const glyphIdx = children.findIndex((child) => child.tagName === 'SPAN' && child.querySelector('svg'));
        if (glyphIdx === -1) return null;
        const title = children.slice(glyphIdx + 1).find((child) => child.tagName === 'SPAN' && !child.hasAttribute(SIDEBAR_SLOT)) || null;
        return { title };
      };

      function locate(titles) {
        if (row && row.button.isConnected) {
          const nav = row.button.closest('nav');
          if (nav) return { button: row.button, nav, ...parts(row.button) };
        }
        if (typeof document === 'undefined') return null;
        for (const button of Array.from(document.querySelectorAll('button[aria-label]'))) {
          if (!titles.has(button.getAttribute('aria-label'))) continue;
          const nav = button.closest('nav');
          const shape = parts(button);
          if (nav && shape) return { button, nav, ...shape };
        }
        return null;
      }

      function watch(nav) {
        if (!observer || watched === nav) return;
        observer.disconnect();
        watched = nav;
        observer.observe(nav, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-label'] });
      }

      function placeSlot(button, title) {
        let node = Array.from(button.children).find((child) => child.hasAttribute(SIDEBAR_SLOT));
        if (!node) {
          node = document.createElement('span');
          node.setAttribute(SIDEBAR_SLOT, '');
        }
        if (node !== title.nextElementSibling) button.insertBefore(node, title.nextSibling);
        return node;
      }

      function applySidebar({ label, titles }) {
        if (disposed) return { mode: 'idle' };
        const located = locate(titles);
        if (!located) {
          release();
          found = null;
          return { mode: 'missing', reason: 'no panel row titled ' + Array.from(titles).join(' / ') };
        }
        const { button, nav, title } = located;
        found = located;
        watch(nav);
        if (!title) { release(); return { mode: 'narrow' }; }
        if (!row || row.button !== button) {
          release();
          const value = button.getAttribute('aria-label');
          row = { button, title: null, slot: null, had: value !== null, value, mine: null };
        } else if (titles.has(button.getAttribute('aria-label'))) {
          row.value = button.getAttribute('aria-label');
        }
        if (row.title && row.title !== title && row.title.hasAttribute(SIDEBAR_HIDE)) row.title.removeAttribute(SIDEBAR_HIDE);
        row.title = title;
        if (button.getAttribute('aria-label') !== label) button.setAttribute('aria-label', label);
        row.mine = label;
        if (!title.hasAttribute(SIDEBAR_HIDE)) title.setAttribute(SIDEBAR_HIDE, '');
        row.slot = placeSlot(button, title);
        return { mode: 'integrated', slot: row.slot };
      }

      function tick() {
        if (found && found.button.isConnected) return;
        schedule();
      }

      function disposeSidebar() {
        disposed = true;
        if (observer) observer.disconnect();
        watched = null;
        release();
        found = null;
      }

      return { apply: applySidebar, tick, release, dispose: disposeSidebar };
    }

    const NO_MODE = { getSnapshot: () => 'idle', subscribe: () => () => {} };
    function SidebarLabel(props) {
      const wfSettings = useSyncExternalStore(wfSettingsStore.subscribe, wfSettingsStore.getSnapshot);
      const wfEnabled = wfSettings.modules.workflows !== false;
      const label = wt('sidebar.title');
      const [slot, setSlot] = useState(null);
      const integration = useRef(null);
      const reported = useRef('');
      const modeSource = props.integratorMode || NO_MODE;
      const standalone = !wfEnabled || useSyncExternalStore(modeSource.subscribe, modeSource.getSnapshot) === 'standalone';
      const latest = useRef({});
      latest.current = {
        label,
        standalone,
        titles: scheduleTitles(props.officialTitle),
        report: typeof props.reportSidebar === 'function' ? props.reportSidebar : null,
      };
      const sync = useCallback(() => {
        if (!integration.current) return;
        const current = latest.current;
        if (current.standalone) {
          integration.current.release();
          setSlot(null);
          const state = 'released';
          if (!current.report || reported.current === state) return;
          reported.current = state;
          current.report('released', 'the Tasks page is in the fallback mode');
          return;
        }
        const outcome = integration.current.apply(current);
        const node = outcome.slot || null;
        setSlot((prev) => (prev === node ? prev : node));
        const state = outcome.mode + ' ' + (outcome.reason || '');
        if (!current.report || reported.current === state) return;
        reported.current = state;
        current.report(outcome.mode, outcome.reason);
      }, []);

      useEffect(() => {
        integration.current = createSidebarIntegration(sync);
        const timer = setInterval(integration.current.tick, SIDEBAR_POLL_MS);
        sync();
        return () => {
          clearInterval(timer);
          integration.current.dispose();
          integration.current = null;
          reported.current = '';
          if (latest.current.report) latest.current.report('idle', '');
        };
      }, [sync]);
      useEffect(() => { if (integration.current) sync(); }, [label, standalone, sync]);

      if (!slot) return null;
      return ReactDOM.createPortal(h('span', { className: 'dwf-sidebar-title' }, label), slot);
    }

    function PanelIcon({ size = 16 }) {
      return flowGlyph({ width: size, height: size });
    }

    // ---- Slot Wiring & Diagnostics (Cordis 4.2 Safe) -------------------------------
    function installRunCard() {
      const services = { subagents: undefined };
      const listeners = new Set();
      const canInterrupt = () => {
        const subagents = services.subagents;
        return Boolean(subagents && (typeof subagents.interruptByUser === 'function' || typeof subagents.interruptByParent === 'function'));
      };
      const stopState = {
        getSnapshot: () => {
          try { return canInterrupt(); } catch (error) { return null; }
        },
        subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
      };
      const subagentsOf = (scope) => {
        try {
          return scope['remote.subagents'] || (scope.remote ? scope.remote.subagents : undefined);
        } catch (error) {
          return undefined;
        }
      };
      let remoteFiber = null;
      if (typeof ctx.inject === 'function') {
        remoteFiber = ctx.inject(['remote', 'remote.subagents'], (scope) => {
          services.subagents = subagentsOf(scope);
          for (const listener of [...listeners]) listener();
          return () => {
            services.subagents = undefined;
            for (const listener of [...listeners]) listener();
          };
        });
      }
      const releaseRemote = () => {
        const handle = remoteFiber;
        remoteFiber = null;
        if (!handle) return;
        try {
          const settled = typeof handle.dispose === 'function' ? handle.dispose() : (typeof handle === 'function' ? handle() : undefined);
          if (settled && typeof settled.catch === 'function') settled.catch(() => {});
        } catch (error) { /* ignore */ }
      };
      const stopSubagent = async (sessionId, childId) => {
        if (typeof bridge.stopSubagent === 'function') {
          try {
            const res = await bridge.stopSubagent(sessionId, childId);
            if (res && res.ok !== false && res.accepted !== false) return { ok: true };
            return { ok: false, message: (res && res.message) || '' };
          } catch (error) {
            return { ok: false, message: error && error.message ? error.message : '' };
          }
        }
        const subagents = services.subagents || null;
        try {
          let result = null;
          if (subagents && typeof subagents.interruptByUser === 'function') result = await subagents.interruptByUser(childId);
          else if (subagents && typeof subagents.interruptByParent === 'function') result = await subagents.interruptByParent(childId, sessionId, 'continuable');
          else return { ok: false, message: '' };
          if (result && result.ok !== false && result.accepted !== false) return { ok: true };
          return { ok: false, message: result && result.message ? String(result.message) : (result && result.error && result.error.message) || '' };
        } catch (error) {
          return { ok: false, message: error && error.message ? error.message : '' };
        }
      };

      const memory = new Map();
      const inject = () => ({
        memory,
        stopState,
        stopSubagent,
        openSession: openSessionTarget,
        canOpenSession: canOpenAnySession,
        getLang: () => (typeof bridge.currentLang === 'function' ? bridge.currentLang() : 'en'),
      });

      const CARD_SLOT = 'conversation.chat.node';
      const CARD_KEY = 'workflow-run';
      let dispose = null;
      let abdicated = false;
      const abdicate = (error) => {
        if (abdicated) return;
        abdicated = true;
        console.warn('[' + WF_PLUGIN_ID + '] workflow run card failed; the official node takes over', error);
        if (dispose) dispose();
        dispose = null;
      };
      const component = (props) => h(RunCardBoundary, { abdicate }, h(WorkflowRunCard, props));
      const seatHolder = () => {
        try {
          if (!ctx.slots || typeof ctx.slots.entriesOfSlot !== 'function') return undefined;
          const winners = ctx.slots.entriesOfSlot(CARD_SLOT) || [];
          return winners.find((entry) => entry && entry.options && entry.options.key === CARD_KEY) || null;
        } catch (error) {
          return undefined;
        }
      };
      try {
        dispose = ctx.slots.inject(CARD_SLOT, () => {
          const before = seatHolder();
          const unregister = ctx.slots.register(
            { name: CARD_SLOT, key: CARD_KEY, priority: -2, locale: WF_NS, inject },
            component,
          );
          const after = seatHolder();
          if (after && after === before && after.component !== component && after.inject !== inject) {
            unregister();
            return () => {};
          }
          return unregister;
        });
      } catch (error) {
        releaseRemote();
        return undefined;
      }
      return () => {
        if (typeof dispose === 'function') dispose();
        dispose = null;
        releaseRemote();
      };
    }

    ctx.effect(() => installRunCard() || (() => {}), WF_PLUGIN_ID + ': run card');

    // Feature D: register `tool.call.toolview` for `key: 'workflow'`.
    ctx.slots.inject('tool.call.toolview', () => {
      let disposeTool = null;
      const abdicate = (error) => {
        console.warn('[' + WF_PLUGIN_ID + '] workflow toolview failed; default tool row takes over', error);
        if (typeof disposeTool === 'function') disposeTool();
        disposeTool = null;
      };
      disposeTool = ctx.slots.register(
        { name: 'tool.call.toolview', key: 'workflow', priority: -2, locale: WF_NS },
        (props) => h(RunCardBoundary, { abdicate }, h(WorkflowToolView, props)),
      );
      return () => { if (typeof disposeTool === 'function') disposeTool(); };
    });

    const diagnostics = { mode: 'idle', reason: '', sidebar: { mode: 'idle', reason: '' } };
    const SIDEBAR_GRACE_MS = 5000;
    const modeListeners = new Set();
    const integratorMode = {
      getSnapshot: () => diagnostics.mode,
      subscribe(listener) { modeListeners.add(listener); return () => { modeListeners.delete(listener); }; },
    };
    let sidebarEntry = null;
    let entryWhy = '';
    let sidebarMissing = false;
    let missingTimer = null;
    const clearMissingTimer = () => { if (missingTimer) clearTimeout(missingTimer); missingTimer = null; };
    ctx.effect(() => () => clearMissingTimer(), WF_PLUGIN_ID + ': sidebar timer');

    const addSidebarEntry = (why) => {
      entryWhy = why;
      if (sidebarEntry) return;
      sidebarEntry = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
        { name: 'sidebar.panellist', id: WF_PANEL, order: 11, priority: -2, locale: WF_NS, label: () => wt('panel') },
        PanelIcon,
      ));
    };
    const removeSidebarEntry = () => {
      const dispose = sidebarEntry;
      sidebarEntry = null;
      entryWhy = '';
      if (typeof dispose === 'function') dispose();
    };
    const onModeChange = (mode, reason) => {
      diagnostics.mode = mode;
      diagnostics.reason = reason || '';
      for (const listener of [...modeListeners]) listener();
      if (mode === 'standalone') addSidebarEntry('standalone');
      else if (mode === 'integrated') removeSidebarEntry();
      else if (entryWhy === 'missing' && !sidebarMissing) removeSidebarEntry();
    };
    const reportSidebar = (mode, reason) => {
      diagnostics.sidebar = { mode, reason: reason || '' };
      if (mode !== 'idle') sidebarMissing = mode === 'missing';
      if (!sidebarMissing) {
        clearMissingTimer();
        if (entryWhy === 'missing' && mode !== 'idle' && diagnostics.mode !== 'standalone') removeSidebarEntry();
        return;
      }
      if (!missingTimer) {
        missingTimer = setTimeout(() => {
          missingTimer = null;
          addSidebarEntry('missing');
        }, SIDEBAR_GRACE_MS);
      }
    };

    const openWorkflowsHub = (focusTarget) => {
      hubNavStore.request(focusTarget);
      const panelId = diagnostics.mode === 'standalone' ? WF_PANEL : SCHEDULES_PANEL;
      const ws = bridge.uiWorkspace;
      try {
        if (ws && typeof ws.openPanel === 'function') { ws.openPanel(panelId); return; }
        if (ws && typeof ws.selectPanel === 'function') { ws.selectPanel(panelId); return; }
        if (ws && typeof ws.setActivePanel === 'function') { ws.setActivePanel(panelId); return; }
        if (ws && typeof ws.activatePanel === 'function') { ws.activatePanel(panelId); return; }
      } catch (error) { /* fallback to DOM */ }
      if (typeof document !== 'undefined') {
        const btn = document.querySelector('[data-panel-id="' + panelId + '"], [data-panel="' + panelId + '"]')
          || Array.from(document.querySelectorAll('nav button[aria-label]')).find((el) => {
            const lbl = el.getAttribute('aria-label') || '';
            return SIDEBAR_TITLES.includes(lbl) || lbl === wt('sidebar.title') || lbl === wt('panel');
          });
        if (btn && typeof btn.click === 'function') btn.click();
      }
    };

    const stopWorkflow = async (runId) => {
      if (!runId) return { ok: false };
      return wfApi.stop(runId);
    };

    if (typeof window !== 'undefined') {
      const ownGetter = () => Object.freeze({ ...diagnostics });
      for (const prop of ['__dshWorkflows', '__dshVisorWorkflows']) {
        Object.defineProperty(window, prop, { configurable: true, enumerable: false, get: ownGetter });
      }
      ctx.effect(() => () => {
        for (const prop of ['__dshWorkflows', '__dshVisorWorkflows']) {
          const current = Object.getOwnPropertyDescriptor(window, prop);
          if (current && current.get === ownGetter) delete window[prop];
        }
      }, WF_PLUGIN_ID + ': diagnostics');
    }

    const officialTitle = () => {
      try {
        const resolved = ctx.locale.bind('schedule.manager')('panel');
        return typeof resolved === 'string' && resolved && resolved !== 'panel' ? resolved : null;
      } catch (error) {
        return null;
      }
    };
    const inject = () => ({ onModeChange, reportSidebar, officialTitle, integratorMode });
    ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: WF_PANEL, priority: -2, locale: WF_NS, inject }, WorkflowsPage));
    ctx.slots.inject('shell.overlay', () => ctx.slots.register(
      { name: 'shell.overlay', id: WF_PLUGIN_ID + '-integrator', order: 100, locale: WF_NS, inject },
      SchedulesIntegrator,
    ));
    ctx.slots.inject('shell.overlay', () => ctx.slots.register(
      { name: 'shell.overlay', id: WF_PLUGIN_ID + '-sidebar', order: 101, locale: WF_NS, inject },
      SidebarLabel,
    ));

    return {
      wt,
      openWorkflowDrawer: (run) => drawerStore.open(run),
      closeWorkflowDrawer: () => drawerStore.close(),
      openWorkflowsHub,
      stopWorkflow,
      showToast: (text, tone) => toastStore.show(text, tone),
    };
  }
  // === WORKFLOWS MODULE END ===
