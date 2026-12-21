/* DSH Visor 离线测试台：用 React 渲染插件本体，宿主服务（slots / sessions / jobs / locale / configForms）全部 Mock。
 * 页面暴露 window.__h：set / reset 改状态，capsule / seek / faceLog 做断言取证。 */
(function () {
  'use strict';
  window.__hErrors = [];
  window.addEventListener('error', function (event) {
    window.__hErrors.push(String(event.message) + ' @ ' + event.filename + ':' + event.lineno + ':' + event.colno);
  });
  // 未处理的 Promise 拒绝同样算页面错误（异步链断掉时 window.onerror 抓不到）。
  window.addEventListener('unhandledrejection', function (event) {
    window.__hErrors.push('unhandled rejection: ' + String((event.reason && event.reason.stack) || event.reason));
  });
  var React = window.React;
  var ReactDOM = window.ReactDOM;
  var h = React.createElement;
  var SID = 's1';
  var listeners = new Set();
  var localeRegistry = {};
  var slotEntries = [];
  var calls = { job: [], session: [], select: [], model: [], fetch: [], links: [], team: [], panel: [] };

  // ---- remote.agentTeams 替身：模型面板底部「启用智能体团队协作」开关的对端（官方 setEnabled(sessionId, enabled)）----
  // 每次调用记进 __h.calls.team：[sessionId, enabled]。应答由 __h.team.respond(spec) 配置，缺省 { result: { ok: true } }：
  //   { result }            原样返回——RemoteResult 形状：{ ok: true }，或失败 { ok: false, error: { message } }（失败不 reject）
  //   { reject }            返回拒绝的 Promise：给 Error 实例原样用，给字符串包成 Error
  //   { throw }             同步抛错：给 Error 实例原样抛，给字符串包成 TypeError（真机上让开关卡死的就是这一条）
  //   { hold: true, then }  挂起到 __h.team.release() 才按 then（缺省 { result: { ok: true } }）应答——造「在途」
  // 传 null 恢复缺省。替身不动投影：开关的状态读的是 agentTeam 投影，由用例自己 __h.set。
  var teamRespond = null;
  var teamHeld = [];
  var agentTeamsService = {
    setEnabled: function (sessionId, enabled) {
      calls.team.push([sessionId, enabled]);
      const respond = (spec) => {
        if (spec.throw) throw typeof spec.throw === 'string' ? new TypeError(spec.throw) : spec.throw;
        if (spec.reject) return Promise.reject(typeof spec.reject === 'string' ? new Error(spec.reject) : spec.reject);
        return Promise.resolve(spec.result);
      };
      const spec = teamRespond || {};
      if (spec.hold) {
        return new Promise((resolve) => {
          teamHeld.push({ fire: () => resolve(respond(spec.then || { result: { ok: true } })) });
        });
      }
      return respond(spec);
    },
  };

  // ---- 模型目录替身：与宿主 modelDirectories.directoryFor(sessionId) 的返回同形 { store, load, select } ----
  var effortLevels = [
    { id: 'minimal', name: 'Minimal' },
    { id: 'low', name: 'Low' },
    { id: 'medium', name: 'Medium' },
    { id: 'high', name: 'High' },
    { id: 'max', name: 'Max' },
  ];
  var modelState = {
    current: { provider: 'deepseek-official', model: 'glm-5.4', reasoningEffort: 'max' },
    groups: [
      { id: 'deepseek-account', name: 'deepseek-account', models: [{ id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', reasoning: { efforts: effortLevels, defaultEffort: 'medium' } }] },
      {
        id: 'deepseek-official',
        name: 'DeepSeek Official',
        models: [
          { id: 'glm-5.4', name: 'GLM-5.4', badge: { tone: 'info', text: 'Vision' }, reasoning: { efforts: effortLevels, defaultEffort: 'medium' } },
          { id: 'glm-5.3-flashx', name: 'GLM-5.3-FlashX', badge: { tone: 'success', text: 'Fast' }, reasoning: { efforts: effortLevels, defaultEffort: 'low' } },
        ],
      },
      { id: 'local-ollama', name: 'Ollama · Local', models: [{ id: 'qwen3:8b', name: 'Qwen3 8B' }] },
    ],
    failures: [],
    status: 'ready',
    pending: null,
    error: null,
    retainedEffort: null,
  };
  var modelListeners = new Set();
  window.__modelEmit = function () {
    modelListeners.forEach(function (fn) {
      fn();
    });
  };
  window.__modelState = modelState;
  var modelDirectory = {
    store: {
      getSnapshot: function () {
        return modelState;
      },
      subscribe: function (fn) {
        modelListeners.add(fn);
        return function () {
          modelListeners.delete(fn);
        };
      },
    },
    load: function () {
      return Promise.resolve();
    },
    // 与宿主 ModelDirectory.select 同形的提交时序：
    //   ① 立刻置 pending（status='selecting'）→ ② 等会话写入 → ③ 落 current、清 pending。
    // 真机上 ② 的回执与「持久选择的投影帧」谁先到不固定：__modelSelectOrder = 'current-first'（缺省）
    // 在一半延迟时先落 current（此时仍在 pending），'clear-first' 则先清 pending 再落 current。
    // __modelSelectDelay（毫秒，缺省 0）= 0 时三步并在同一次快照里完成——保持原有用例不变。
    select: function (selection) {
      calls.model.push(selection);
      const delay = Number(window.__modelSelectDelay) || 0;
      const next = { provider: selection.provider, model: selection.model, reasoningEffort: selection.reasoningEffort };
      // 落 current 来自投影帧（syncInputs），清 pending 来自 RPC 回执——两次独立的快照更新。
      const land = () => {
        modelState = Object.assign({}, modelState, { current: next });
        window.__modelState = modelState;
        window.__modelEmit();
      };
      const clearPending = () => {
        modelState = Object.assign({}, modelState, { status: 'ready', pending: null });
        window.__modelState = modelState;
        window.__modelEmit();
      };
      // 真机上切换模型 / 档位后宿主会后台重拉一遍模型列表（列表还在，status='loading'）。
      // __modelSelectReload（毫秒，缺省 0）> 0 时提交结束后置 'loading' 这么久再回 'ready'。
      const reloadList = () => {
        const ms = Number(window.__modelSelectReload) || 0;
        if (ms <= 0) return;
        modelState = Object.assign({}, modelState, { status: 'loading' });
        window.__modelState = modelState;
        window.__modelEmit();
        setTimeout(() => {
          modelState = Object.assign({}, modelState, { status: 'ready' });
          window.__modelState = modelState;
          window.__modelEmit();
        }, ms);
      };
      if (delay <= 0) {
        land();
        clearPending();
        reloadList();
        return Promise.resolve(true);
      }
      // ① 置 pending：此刻起 busy = true，直到 RPC 回执到达才解除。
      modelState = Object.assign({}, modelState, { status: 'selecting', pending: next });
      window.__modelState = modelState;
      window.__modelEmit();
      const currentFirst = window.__modelSelectOrder !== 'clear-first';
      const mid = currentFirst ? land : clearPending;
      const end = currentFirst ? clearPending : land;
      setTimeout(mid, delay / 2);
      return new Promise((resolve) => {
        setTimeout(() => {
          end();
          reloadList();
          resolve(true);
        }, delay);
      });
    },
  };
  // ---- 右侧边栏替身：按宿主规则校验地址，不是来者不拒。----
  // 规则逐字取自 DSH 0.2.2-rc.5：
  //   dsh-client-ui-sidebar-right/src/client/service.ts placeResource：地址不以 'dsh-resource://' 开头 → 同步 throw；
  //   同包 tab-registry.ts claim(kind) → dsh-client-ui-subagent/src/client/sidebar-chat/index.tsx parseSubagentChatAddress：
  //   主机名 subagentchat、路径 /session/<child>、parent 非空、mode 只认 one-shot / continuable / unknown，否则 throw。
  // openResource 返回 void、不 reject：错误只会以同步异常出现（调用方必须自己 try）。
  // 旧替身什么都收：地址少一道斜杠（'dsh-resource:subagentchat/…'）时用例照样全绿，真机上却点了没反应。
  var SIDEBAR_MODES = ['one-shot', 'continuable', 'unknown'];
  function checkSidebarAddress(resource, options) {
    if (typeof resource !== 'string' || resource.indexOf('dsh-resource://') !== 0) {
      throw new Error('sidebarRight: no registered tab type claims "' + resource + '"');
    }
    var kind = options && options.kind;
    if (kind !== 'subagentchat') throw new Error('sidebarRight: no tab type is registered as "' + kind + '"');
    var url = null;
    try { url = new URL(resource); } catch (error) { url = null; }
    var parts = url ? url.pathname.split('/').filter(Boolean) : [];
    var parent = url ? url.searchParams.get('parent') : null;
    var mode = url ? url.searchParams.get('mode') : null;
    if (!url || url.hostname !== 'subagentchat' || parts.length !== 2 || parts[0] !== 'session' || !parent || SIDEBAR_MODES.indexOf(mode) === -1) {
      throw new Error('sidebarRight: tab type "subagentchat" refuses "' + resource + '"');
    }
  }
  // ---- configForms 替身：ui-chat 的 performanceUsage（compact / detailed）----
  var chatFormSnapshot = { value: { performanceUsage: 'detailed' } };
  var chatFormListeners = new Set();
  var chatForm = {
    getSnapshot: function () { return chatFormSnapshot; },
    subscribe: function (fn) {
      chatFormListeners.add(fn);
      return function () { chatFormListeners.delete(fn); };
    },
  };
  var configFormsService = {
    get: function (name) { return name === 'ui-chat' ? chatForm : null; },
  };
  var modelDirectoriesService = { directoryFor: function () { return modelDirectory; } };
  var services = {
    jobs: null,
    configForms: configFormsService,
    remote: {
      subagents: { interruptByUser: function (id) { calls.session.push(['stop', id]); return Promise.resolve({ accepted: true }); } },
      // 命名空间 remote.agentTeams（与宿主同一个带点的服务名）：模型面板的团队开关靠它接线。
      agentTeams: agentTeamsService,
    },
    sidebarRight: {
      openResource: function (resource, options) {
        checkSidebarAddress(resource, options);
        // 故障注入：window.__hSidebarFail = true → 地址合法、认领之后宿主仍抛错（如当前没有挂载的会话面）。
        if (window.__hSidebarFail === true) throw new Error('sidebarRight: no session surface is mounted');
        calls.session.push(['aside', resource, options]);
      },
    },
    modelDirectories: modelDirectoriesService,
  };

  function defaults() {
    return {
      todos: [],
      sessions: { projectionsBySession: {}, byId: {} },
      statuses: new Map(),
      conversation: null,
      rows: {},
      permissions: undefined,
      // agentTeam 投影在场、且 remote.agentTeams 服务到位（真实接线，见 services.remote.agentTeams）→ 面板底部出现
      // 团队协作开关；缺任何一样都不画。
      agentTeam: { enabled: false },
      sessionStats: undefined,
      tokenUsage: undefined,
      modelSelection: undefined,
      contextPressure: undefined,
      workspaces: { items: [] },
    };
  }
  var state = defaults();
  var revision = 0;
  function emit() {
    revision += 1;
    listeners.forEach(function (fn) {
      fn();
    });
  }
  function subscribe(fn) {
    listeners.add(fn);
    return function () {
      listeners.delete(fn);
    };
  }
  function useStore(selector) {
    return React.useSyncExternalStore(subscribe, function () {
      return selector(state);
    });
  }
  // 宿主的槽出口本身订阅会话 / 状态存储：任何一次状态变化都会带着新的 ownerProps 重渲染条目。
  function useRevision() {
    return React.useSyncExternalStore(subscribe, function () {
      return revision;
    });
  }

  var lang = function () {
    return window.__h && window.__h.lang === 'en' ? 'en' : 'zh';
  };
  // 与槽运行时同一语义：t 绑到「条目自己声明的 locale 命名空间」；t.ns 暴露出来供断言。
  function bind(ns) {
    var fn = function (key, params) {
      var dict = (localeRegistry[ns] || {})[lang()] || {};
      var text = dict[key];
      if (typeof text !== 'string') return key;
      if (params) {
        Object.keys(params).forEach(function (name) {
          text = text.split('{' + name + '}').join(String(params[name]));
        });
      }
      return text;
    };
    fn.ns = ns;
    return fn;
  }

  var jobsService = {
    state: { getSnapshot: function () { return { rows: state.rows }; }, subscribe: subscribe },
    watchRows: function () { return function () {}; },
    kill: function (sessionId, id) {
      calls.job.push([sessionId, id]);
      return Promise.resolve({ ok: true });
    },
  };
  services.jobs = jobsService;
  // #nojobs：插件加载时 jobs 服务缺席，之后由 window.__h.provide('jobs') 模拟「服务晚到」。
  // #noteams：宿主上没有 remote.agentTeams（官方 agent-team 不在）——团队开关不画，模型面板其余照常；
  //           之后同样可以 __h.provide('remote.agentTeams') 模拟晚到。
  var pendingInject = {};
  if (location.hash === '#nojobs') services.jobs = null;
  if (location.hash === '#noteams') services.remote.agentTeams = null;

  // ---- ctx.inject 替身与 Cordis 4.2 严格代理 ----
  // 真实 Cordis 的 ReflectService.handler.get 严格校验 inject 声明：
  // 任何未在顶层 inject 或外层 ctx.inject(deps) 中声明的服务，直接读 ctx.<name> 会同步抛出
  // `Error: cannot get property "<name>" without inject`。并且只有名单里所有服务都到位时回调才执行。
  var CORDIS_BUILTINS = new Set(['effect', 'inject', 'on', 'once', 'emit', 'reflect', 'get', 'provide']);
  function serviceAt(name) {
    return name.split('.').reduce(function (current, part) {
      return current === undefined || current === null ? undefined : current[part];
    }, services);
  }
  function makeStrictCtx(baseCtx, allowedSet) {
    return new Proxy(baseCtx, {
      get: function (target, prop, receiver) {
        if (typeof prop === 'symbol' || CORDIS_BUILTINS.has(prop)) {
          if (prop === 'inject') {
            return function (names, cb) { return runInject(names, cb, allowedSet); };
          }
          return Reflect.get(target, prop, receiver);
        }
        if (allowedSet.has(prop)) {
          if (Object.prototype.hasOwnProperty.call(target, prop)) return target[prop];
          return serviceAt(prop);
        }
        throw new Error('cannot get property "' + String(prop) + '" without inject');
      },
    });
  }
  function runInject(names, cb, parentAllowed) {
    var allowed = new Set(parentAllowed || []);
    names.forEach(function (name) {
      allowed.add(name);
      if (name.indexOf('.') >= 0) allowed.add(name.split('.')[0]);
    });
    var ready = names.every(function (name) {
      var val = serviceAt(name);
      return val !== undefined && val !== null;
    });
    var dispose = ready ? cb(makeStrictCtx(ctx, allowed)) : undefined;
    var finish = typeof dispose === 'function' ? dispose : function () {};
    pendingInject[names.join('+')] = { names: names, cb: cb, parentAllowed: parentAllowed, dispose: finish };
    return finish;
  }
  function reenter(name, service) {
    const records = Object.keys(pendingInject).map((key) => pendingInject[key]).filter((rec) => rec.names.indexOf(name) !== -1);
    if (records.length === 0) return false;
    const parts = name.split('.');
    let target = services;
    for (let i = 0; i < parts.length - 1; i += 1) target = target[parts[i]];
    target[parts[parts.length - 1]] = service;
    records.forEach((rec) => {
      rec.dispose();
      rec.dispose = runInject(rec.names, rec.cb, rec.parentAllowed);
    });
    return true;
  }

  // ---- window.fetch 替身：额度路由按路径编程应答，没编程的一律 404；绝不落到真实网络 ----
  // （测试页是 file://，真 fetch 也只会抛错，这里要的是确定性。）
  // 应答规格 __h.fetch.set(path, spec)：
  //   { json }              200 + JSON（payload 与 Host 半边下发的同形）
  //   { status, text }      非 JSON 应答（缺省 404 'not found'；status 200 + HTML = 网关回了页面）
  //   { reject }            fetch 直接抛（断网）：给 Error 实例原样抛，给字符串就包成 TypeError(message)
  //   { hold: true, then }  挂起，直到 __h.fetch.release(path) 才按 then 应答（造「在途」）
  //   函数                  每次调用现算：(url, init, nth) => 规格（第 n 次才失败 / 才成功）
  // 每次调用都记进 __h.calls.fetch：{ url, route, force, accept, nth, at }（at = 页面时钟）。
  var fetchRoutes = Object.create(null);
  var fetchHeld = [];
  window.fetch = function (url, init) {
    var path = String(url);
    var route = path.split('?')[0];
    var nth = calls.fetch.filter(function (call) { return call.route === route; }).length + 1;
    calls.fetch.push({ url: path, route: route, method: (init && init.method) || 'GET', body: (init && init.body) || null, force: path.indexOf('force=1') >= 0, accept: (init && init.headers && init.headers.accept) || null, nth: nth, at: Date.now() });
    var spec = fetchRoutes[route];
    if (typeof spec === 'function') spec = spec(path, init, nth);
    return new Promise(function (resolve, reject) {
      var respond = function (current) {
        if (current && current.reject) return reject(typeof current.reject === 'string' ? new TypeError(current.reject) : current.reject);
        if (current && Object.prototype.hasOwnProperty.call(current, 'json')) {
          return resolve(new Response(JSON.stringify(current.json), { status: current.status || 200, headers: { 'content-type': 'application/json; charset=utf-8' } }));
        }
        return resolve(new Response(current && current.text !== undefined ? current.text : 'not found', { status: (current && current.status) || 404 }));
      };
      if (spec && spec.hold) {
        fetchHeld.push({ route: route, fire: function () { respond(spec.then || { status: 404 }); } });
        return;
      }
      respond(spec || { status: 404 });
    });
  };
  // 点链接不真的跳转（那会离开测试页 / 访问外网）：记下 href / target / rel 并取消缺省动作。
  // capture 阶段只拦缺省行为，事件照常冒泡，React 的 onClick 仍会触发。
  document.addEventListener('click', function (event) {
    var link = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!link) return;
    calls.links.push({ href: link.getAttribute('href'), target: link.getAttribute('target'), rel: link.getAttribute('rel') });
    event.preventDefault();
  }, true);
  var timerScale = 1;
  var timerScaleWrapped = false;
  var realDateNow = null;

  var ctx = {
    effect: function (fn) {
      var dispose = fn();
      return typeof dispose === 'function' ? dispose : function () {};
    },
    locale: {
      getLocale: function () {
        return { active: lang() === 'en' ? 'en-US' : 'zh-CN' };
      },
      register: function (ns, d) {
        localeRegistry[ns] = d;
        return function () {};
      },
      bind: bind,
      resolveText: function (x) { return x; },
    },
    slots: {
      inject: function (name, cb) {
        var dispose = cb();
        return typeof dispose === 'function' ? dispose : function () {};
      },
      // 与宿主 StoredEntry 同形：component 在顶层，inject 也在顶层（运行时 runInject 读 entry.inject）。
      register: function (options, component) {
        var entry = { options: options, component: component, inject: options.inject, alive: true };
        slotEntries.push(entry);
        return function () {
          entry.alive = false;
        };
      },
      // 不经过故障注入的原始列表：给测试台自己的视图找「本插件的那条」用。
      raw: function (name) {
        return slotEntries.filter(function (e) {
          return e.alive && e.options.name === name;
        });
      },
      entries: function (name) {
        // 故障注入：window.__hBreakEntries 为 true 时模拟宿主查询抛错，为 'nonarray' 时返回非数组
        // （权限座位此时必须让位，而不是画空）。
        if (window.__hBreakEntries === true) throw new Error('entries broken (fault injection)');
        if (window.__hBreakEntries === 'nonarray') return {};
        return slotEntries.filter(function (e) {
          return e.alive && e.options.name === name;
        });
      },
      entriesOfSlot: function (name) {
        // 与宿主同义：同一格（同 id；没写 id 的条目各自成格）里优先级最高（数值最小）的在跑条目。
        var cells = new Map();
        this.entries(name).forEach(function (entry, index) {
          var cellId = entry.options.id === undefined ? 'auto-' + name + '-' + index + '-' + (entry.component.name || '') : entry.options.id;
          var best = cells.get(cellId);
          if (!best || (entry.options.priority ?? 0) < (best.options.priority ?? 0)) cells.set(cellId, entry);
        });
        return Array.from(cells.values());
      },
      onEntryError: function () {
        return function () {};
      },
    },
    sessions: {
      refreshProjections: function (id) {
        calls.session.push(['refresh', id]);
      },
      // 返回 undefined = 当前 composer 不是子智能体会话（座位可用）。
      subagentAddress: function () {
        return undefined;
      },
    },
    remote: services.remote,
    uiWorkspace: {
      openSession: function (address) {
        calls.session.push(['open', address]);
        // 故障注入：window.__hOpenFail = true → 主区也打不开（如 sessions.retain 认不出这个会话）。
        if (window.__hOpenFail === true) throw new Error('sessions.retain: unknown session');
      },
      openPanel: function (id) {
        calls.panel.push(id);
      },
    },
    sidebarRight: services.sidebarRight,
    // 可选服务 modelDirectories 的直接读取（名册行上的模型标签用它把型号 id 翻成显示名）；__h.directoryFor 可临时替换。
    modelDirectories: services.modelDirectories,
    configForms: services.configForms,
    // 可选服务注入（见 runInject）：名字到位就带真实替身调用回调，缺席给空对象；名字可以带点（'remote.agentTeams'）。
    inject: function (names, cb) {
      return runInject(names, cb);
    },
  };

  // ---- 宿主内置待办面板替身：同 id（todo）、默认优先级。本插件必须靠更低的 priority 遮蔽它。 ----
  function HostTodo() {
    return h('div', { id: 'host-todo', style: { padding: 4 } }, 'HOST TODO PANEL');
  }
  ctx.slots.register({ name: 'conversation.input.dock', id: 'todo' }, HostTodo);

  // ---- 宿主权限条目替身：结构照抄 dsh-client-ui-permission-presets 的 PermissionSelect 触发器 ----
  var permissionCatalogState = { value: { options: [] } };
  var permissionCatalog = {
    // 快照必须是稳定引用（useSyncExternalStore 契约），和宿主 SnapshotStore 一致。
    getSnapshot: function () {
      return permissionCatalogState;
    },
    subscribe: subscribe,
  };
  // 四个内置预设在触发器上的显示名与图标（宿主 PermissionSelect 的样子：图标跟随 currentColor；本仓库自画的线条图，不是宿主的图标文件）。
  var PERMISSION_PRESETS = {
    'danger-full-access': { zh: '完全权限', en: 'Full access', icon: 'alert' },
    'workspace-write': { zh: '工作区内修改', en: 'Workspace write', icon: 'edit' },
    'read-only': { zh: '仅可查看', en: 'Read only', icon: 'check' },
    'auto': { zh: '自动审查', en: 'Auto review', icon: 'auto' },
  };
  function permissionIcon(kind) {
    var stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' };
    var shield = h('path', { key: 'shield', d: 'M8 1.6l5.2 2v4.1c0 3.2-2.2 5.6-5.2 6.7-3-1.1-5.2-3.5-5.2-6.7V3.6z' });
    var marks = {
      alert: [h('path', { key: 'a', d: 'M8 5.2v3' }), h('path', { key: 'b', d: 'M8 10.6h.01' })],
      edit: [h('path', { key: 'a', d: 'M5.6 10.4l.5-1.9 3-3 1.4 1.4-3 3z' })],
      check: [h('path', { key: 'a', d: 'M5.6 7.9l1.6 1.6 3.2-3.3' })],
    };
    if (kind === 'auto') {
      return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14 }, h('g', stroke, h('circle', { key: 'c', cx: 8, cy: 8, r: 6.2 }), h('path', { key: 'a', d: 'M5.8 10.4l2.2-5.6 2.2 5.6M6.6 8.8h2.8' })));
    }
    return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14 }, h('g', stroke, shield, marks[kind] || [h('path', { key: 'd', d: 'M8 8h.01' })]));
  }
  // 参照按钮：与宿主触发器同样的类但不经过本插件的包装，用来取「未着色」的计算色。
  function HostPermission(props) {
    var selection = props.useProjection('permissions');
    var catalog = props.usePermissionCatalog(function (s) {
      return s.value;
    });
    var value = selection && selection.currentValue;
    var preset = PERMISSION_PRESETS[value];
    // 与宿主 PermissionSelect 同形：锚点按钮直接是 Fragment 的子节点（没有外层盒子）。
    return h(
      'button',
      {
        type: 'button',
        id: 'host-trigger',
        className: 'host-trigger',
        disabled: Boolean(props.locked),
        'data-catalog': catalog ? 'ok' : 'missing',
        'data-has-select': typeof props.select === 'function' ? 'yes' : 'no',
        'data-t-ns': props.t && props.t.ns ? props.t.ns : 'none',
        'aria-label': props.t('mode', { name: value }),
        onClick: function () {
          if (typeof props.select === 'function') props.select(value);
        },
      },
      h('span', { className: 'host-icon' }, permissionIcon(preset ? preset.icon : 'dot')),
      h('span', { className: 'host-label' }, value ? (preset ? preset[lang()] : value) : '?'),
      h('span', { className: 'host-chevron' }, '⌄'),
    );
  }
  var dropHost = ctx.slots.register(
    {
      name: 'conversation.input.permission',
      locale: 'permission.access',
      inject: function (sessionId) {
        return {
          hooks: { permissionCatalog: permissionCatalog },
          select: function (preset) {
            calls.select.push([sessionId, preset]);
            return Promise.resolve(true);
          },
        };
      },
    },
    HostPermission,
  );

  // ---- 插件加载 ----
  window.__ModuleLoader__ = {
    load: function (def) {
      try {
        var mod = def.factory(function (name) {
          if (name === 'react') return React;
          if (name === 'react-dom') return ReactDOM;
          throw new Error('harness: no module ' + name);
        });
        var declared = new Set(Array.isArray(mod.inject) ? mod.inject : []);
        mod.apply(makeStrictCtx(ctx, declared));
        window.__h.ready = true;
      } catch (error) {
        window.__h.loadError = String((error && error.stack) || error);
      }
    },
  };

  function entryOf(name, pick) {
    var list = ctx.slots.entries(name).filter(pick || function () {
      return true;
    });
    return list[0];
  }

  function useStandardProps() {
    useRevision();
    return {
      sessionId: SID,
      useProjection: function (key) {
        return useStore(function (s) {
          return s[key];
        });
      },
      useSessions: function (selector) {
        return useStore(function (s) {
          return selector(s.sessions);
        });
      },
      useSession: function () {
        return undefined;
      },
      useSessionStatus: function (selector) {
        return useStore(function (s) {
          return selector(s.statuses);
        });
      },
      useConversation: function (selector) {
        return useStore(function (s) {
          return selector(s.conversation);
        });
      },
      useWorkspaces: function (selector) {
        return useStore(function (s) {
          return selector(s.workspaces);
        });
      },
      lang: lang(),
    };
  }

  function Dock() {
    // 走选举：同格（id = todo）里赢的那个才渲染——被遮蔽的宿主面板不该出现在这里。
    var entry = ctx.slots.entriesOfSlot('conversation.input.dock').find(function (e) {
      return e.options.id === 'todo';
    });
    var props = useStandardProps();
    props.t = ctx.locale.bind(entry.options.locale);
    return h(
      'div',
      { className: 'composer-root' },
      h('div', { className: 'composer-dock', id: 'dock' }, h(entry.component, props)),
      h('div', { className: 'composer-card', id: 'card' }),
    );
  }

  function Perm() {
    var mine = ctx.slots.raw('conversation.input.permission').filter(function (e) {
      return e.component !== HostPermission;
    });
    var self = mine.sort(function (a, b) {
      return (a.options.priority ?? 0) - (b.options.priority ?? 0);
    })[0];
    var props = useStandardProps();
    props.locked = Boolean(window.__h && window.__h.locked);
    var body;
    if (!self) body = 'no permission seat registered';
    else {
      props.t = ctx.locale.bind(self.options.locale);
      // Spy：把真正传进插件座位组件的 props 留在 window.__spy 供断言。
      body = h(function Spy(spyProps) {
        window.__spy = spyProps;
        return h(self.component, spyProps);
      }, props);
    }
    return h(
      'div',
      { className: 'host-row' },
      h('div', { className: 'host-modes', id: 'modes' }, body),
      h('button', { type: 'button', className: 'host-trigger', id: 'ref-trigger' }, 'ref'),
    );
  }

  function Tool() {
    var toolName = (window.__h && window.__h.toolName) || 'subagent';
    var entry = entryOf('tool.call.toolview', function (e) {
      return e.options.key === toolName;
    });
    if (!entry) return h('div', { id: 'tool' }, 'no tool entry ' + toolName);
    var props = {
      toolName: toolName,
      block: window.__h.block,
      phase: window.__h.phase,
      sessionId: SID,
      useSessions: useStandardProps().useSessions,
      useSessionStatus: useStandardProps().useSessionStatus,
      t: ctx.locale.bind(entry.options.locale),
      lang: lang(),
    };
    return h('div', { id: 'tool' }, h(entry.component, props));
  }

  var root = null;
  var mountKey = 0;
  // 模型座位：按真实运行时的约定组装 props——标准 kit + 条目自己 inject 的结果，t 绑条目的 locale。
  // 外面的骨架照抄宿主 composer（见 harness.html 的 .composer-*）：卡片贴窗口底部居中，底部一行
  // 右侧对齐 [模型触发器][发送按钮]——触发器贴右，文字变宽时左边沿移动、右边沿不动。
  function Model() {
    // 渲染计数：给「重渲染不能重置 Toast 计时」之类的用例证明重渲染真的发生了。
    window.__hModelRenders = (window.__hModelRenders || 0) + 1;
    const entry = entryOf('conversation.input.model');
    const props = useStandardProps();
    // 真宿主的标准 props 里没有界面语言（模型座位是我们自己补进去的）：这里同样删掉，
    // 否则「面板里的日期跟着界面语言走」这条回归在测试台里永远测不出来。
    delete props.lang;
    props.locked = Boolean(window.__h && window.__h.locked);
    // 这里不替座位补 onTeamToggle：团队开关的接线必须走真实的 apply(ctx)（remote.agentTeams 注入 → 座位 → ModelSeat）。
    // 旧测试台在这里塞过一个空函数，开关画得出来、却谁都测不到「一点就卡死」。
    if (entry) props.t = ctx.locale.bind(entry.options.locale);
    return h(
      'div',
      { id: 'model', className: 'composer-host' },
      h(
        'div',
        { className: 'composer-card composer-card--model', id: 'card' },
        h('div', { className: 'composer-editor', id: 'editor' }),
        h(
          'div',
          { className: 'composer-row', id: 'row' },
          h('div', { className: 'composer-tools' }, h('span', { className: 'composer-add', 'aria-hidden': 'true' }, '+')),
          h(
            'div',
            { className: 'composer-trailing', id: 'trailing' },
            h(
              'div',
              { className: 'composer-standard', id: 'standard' },
              entry ? h(entry.component, Object.assign(props, entry.inject('s1'))) : 'no model seat registered',
            ),
            h('button', { type: 'button', className: 'composer-send', id: 'send', 'aria-label': 'send' }, '↑'),
          ),
        ),
      ),
    );
  }

  // ---- 出图专用场景（shots.cjs 的 README 配图）。都用 .shot-stage 摆在视口正中；现有用例不挂这些场景。----
  // 本插件自己注册在某条槽上的条目（权限槽上要绕开测试台的宿主替身）。
  function ownEntry(name) {
    return ctx.slots.raw(name)
      .filter(function (e) {
        return e.component !== HostPermission;
      })
      .sort(function (a, b) {
        return (a.options.priority ?? 0) - (b.options.priority ?? 0);
      })[0];
  }
  // 完整的输入区。挂载前用 window.__h.composerSpec 定制：
  //   width   卡片宽度（缺省 780，与宿主 composer 的最大宽度一致）
  //   dock    是否画上方的状态胶囊行（缺省 true）
  //   card    是否画输入卡片（缺省 true）
  //   hud     是否在卡片下方画 conversation.composer.dock 状态条 + ContextMeter（缺省 false）
  //   lines   输入框里的示例文字，一行一个元素（空数组 = 空输入框）
  //   add / perm  卡片底行左侧的 ／ 权限座位 画不画（缺省都画）
  // 右侧固定是 [模型座位][发送按钮]，几何与 Model 场景同一套 .composer-row 规则。
  function renderTpsDock(base, id, style) {
    var winners = ctx.slots.entriesOfSlot('conversation.composer.dock').slice().sort(function (a, b) {
      return (a.options.order ?? 0) - (b.options.order ?? 0);
    });
    var pressure = base.useProjection('contextPressure');
    var used = pressure ? (pressure.projectedTokens ?? pressure.pressureTokens) : null;
    var pct = typeof used === 'number' && typeof pressure?.contextWindow === 'number' && pressure.contextWindow > 0
      ? Math.min(100, Math.round((used / pressure.contextWindow) * 100))
      : null;
    var ringLen = 2 * Math.PI * 6;
    var ringOffset = ringLen * (1 - (pct === null ? 0 : pct / 100));
    return h(
      'div',
      { id: id, 'data-composer-dock': '', style: style },
      winners.map(function (entry) {
        var entryProps = Object.assign({}, base, { t: ctx.locale.bind(entry.options.locale) });
        return h(entry.component, Object.assign({ key: entry.options.id || entry.options.order }, entryProps));
      }),
      h(
        'button',
        { type: 'button', id: 'ctx-meter', 'aria-haspopup': 'dialog', 'aria-expanded': 'false', style: { display: 'inline-flex', alignItems: 'center' } },
        h(
          'svg',
          { viewBox: '0 0 16 16', width: 14, height: 14 },
          h('circle', { cx: 8, cy: 8, r: 6, fill: 'none', strokeWidth: 2 }),
          h('circle', {
            cx: 8,
            cy: 8,
            r: 6,
            fill: 'none',
            strokeWidth: 2,
            strokeDasharray: ringLen.toFixed(2),
            strokeDashoffset: ringOffset.toFixed(2),
            strokeLinecap: 'round',
            transform: 'rotate(-90 8 8)',
          }),
        ),
        h('span', null, pct === null ? '0%' : pct + '%'),
      ),
    );
  }
  function Composer() {
    var spec = Object.assign({ width: 780, dock: true, card: true, hud: false, lines: [], add: true, perm: true }, (window.__h && window.__h.composerSpec) || {});
    var base = useStandardProps();
    var locked = Boolean(window.__h && window.__h.locked);
    var dockEntry = ctx.slots.entriesOfSlot('conversation.input.dock').find(function (e) {
      return e.options.id === 'todo';
    });
    var modelEntry = entryOf('conversation.input.model');
    var permSelf = ownEntry('conversation.input.permission');
    var dockProps = Object.assign({}, base);
    if (dockEntry) dockProps.t = ctx.locale.bind(dockEntry.options.locale);
    var permProps = Object.assign({}, base, { locked: locked });
    if (permSelf) permProps.t = ctx.locale.bind(permSelf.options.locale);
    // 模型座位：标准 kit + 条目自己 inject 的结果，t 绑条目的 locale（与 Model 场景同一套约定，没有界面语言，
    // 也不替座位补 onTeamToggle——团队开关同样走真实接线）。
    var modelProps = Object.assign({}, base, { locked: locked });
    delete modelProps.lang;
    if (modelEntry) modelProps.t = ctx.locale.bind(modelEntry.options.locale);
    return h(
      'div',
      { id: 'stage', className: 'shot-stage' },
      h(
        'div',
        { id: 'composer', className: 'composer-full', style: { width: spec.width + 'px' } },
        spec.dock ? h('div', { className: 'composer-dock', id: 'dock' }, dockEntry ? h(dockEntry.component, dockProps) : null) : null,
        spec.card
          ? h(
              'div',
              { className: 'composer-card composer-card--full', id: 'card' },
              h('div', { className: 'composer-editor composer-editor--text', id: 'editor' }, (spec.lines || []).map(function (line, index) { return h('div', { key: index }, line); })),
              h(
                'div',
                { className: 'composer-row', id: 'row' },
                h(
                  'div',
                  { className: 'composer-tools', id: 'tools' },
                  spec.add ? h('span', { className: 'composer-add', 'aria-hidden': 'true' }, '+') : null,
                  spec.perm ? h('div', { id: 'perm' }, permSelf ? h(permSelf.component, permProps) : null) : null,
                ),
                h(
                  'div',
                  { className: 'composer-trailing', id: 'trailing' },
                  h('div', { className: 'composer-standard', id: 'standard' }, modelEntry ? h(modelEntry.component, Object.assign(modelProps, modelEntry.inject('s1'))) : null),
                  h('button', { type: 'button', className: 'composer-send', id: 'send', 'aria-label': 'send' }, '↑'),
                ),
              ),
            )
          : null,
        spec.hud ? renderTpsDock(base, 'composer-hud', { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', width: '100%', boxSizing: 'border-box', padding: '10px 4px 2px', flexWrap: 'wrap' }) : null,
      ),
    );
  }
  // 四个档位的权限触发器排成两行两列：每个格子里都是本插件的权限座位包着宿主替身，各喂一个固定的 permissions 投影。
  function PermGrid() {
    var self = ownEntry('conversation.input.permission');
    var modes = ((window.__h && window.__h.permModes) || ['danger-full-access', 'workspace-write', 'read-only', 'auto']).filter(function (mode) {
      return Boolean(PERMISSION_PRESETS[mode]);
    });
    var base = useStandardProps();
    return h(
      'div',
      { id: 'stage', className: 'shot-stage' },
      h(
        'div',
        { id: 'permgrid', className: 'perm-grid' },
        modes.map(function (mode) {
          var props = {
            sessionId: SID,
            useProjection: function (key) {
              return key === 'permissions' ? { currentValue: mode } : base.useProjection(key);
            },
            locked: Boolean(window.__h && window.__h.locked),
          };
          if (self) props.t = ctx.locale.bind(self.options.locale);
          return h('div', { key: mode, className: 'perm-cell', 'data-mode': mode }, self ? h(self.component, props) : null);
        }),
      ),
    );
  }
  // 对话流里竖排的几张子智能体卡片，外面是时间线那一列的圆角面板底（样式见 harness.html 的 .toolstack），
  // 卡片之间用插件自己的 .dsc-sep 分隔线。挂载前用 window.__h.cards = [{ phase, block }, …] 给每一张自己的调用块
  // （各自对应不同的子会话，见 test-toolcard.cjs 的写法）。
  function Tools() {
    var entry = entryOf('tool.call.toolview', function (e) {
      return e.options.key === 'subagent';
    });
    var cards = (window.__h && window.__h.cards) || [];
    var base = useStandardProps();
    if (!entry) return h('div', { id: 'toolstack' }, 'no tool entry subagent');
    var rows = [];
    cards.forEach(function (card, index) {
      if (index > 0) rows.push(h('div', { key: 'sep' + index, className: 'dsc-sep' }));
      rows.push(h('div', { key: index, id: 'tool-' + index }, h(entry.component, {
        toolName: 'subagent',
        block: card.block,
        phase: card.phase,
        sessionId: SID,
        useSessions: base.useSessions,
        useSessionStatus: base.useSessionStatus,
        t: ctx.locale.bind(entry.options.locale),
        lang: lang(),
      })));
    });
    return h('div', { id: 'stage', className: 'shot-stage' }, h('div', { id: 'toolstack', className: 'toolstack' }, rows));
  }

  // 输入框下方状态条场景：conversation.composer.dock 的 activity / usage 两格 + 相邻的原生 ContextMeter 按钮替身。
  function TpsDock() {
    return renderTpsDock(useStandardProps(), 'tps-dock', { display: 'flex', alignItems: 'center', gap: '8px', padding: '12px' });
  }

  // 工作流集成测试场景：按 window.__h.wfSpec 挂载 WorkflowsPage / WorkflowRunCard / WorkflowToolView / Dock + SchedulesIntegrator 抽屉浮层。
  function WorkflowsStage() {
    var spec = (window.__h && window.__h.wfSpec) || {};
    var base = useStandardProps();
    var integratorEntry = entryOf('shell.overlay', function (e) {
      return e.options.id === 'dsh-visor-workflows-integrator';
    });
    var sidebarEntry = entryOf('shell.overlay', function (e) {
      return e.options.id === 'dsh-visor-workflows-sidebar';
    });
    var cardEntry = entryOf('conversation.chat.node', function (e) {
      return e.options.key === 'workflow-run';
    });
    var toolEntry = entryOf('tool.call.toolview', function (e) {
      return e.options.key === 'workflow';
    });
    var hubEntry = entryOf('main', function (e) {
      return e.options.key === 'workflows';
    });
    var integratorProps = integratorEntry
      ? Object.assign({}, base, integratorEntry.inject(), {
        usePanelInfo: function (selector) { return selector({ activePanelId: spec.activePanelId || null }); },
        t: ctx.locale.bind(integratorEntry.options.locale),
      })
      : null;
    var toolProps = spec.toolBlock && toolEntry
      ? {
        toolName: 'workflow',
        block: spec.toolBlock,
        phase: spec.toolPhase || 'preparing',
        sessionId: SID,
        useSessions: base.useSessions,
        useSessionStatus: base.useSessionStatus,
        t: ctx.locale.bind(toolEntry.options.locale),
        lang: lang(),
      }
      : null;
    var cardProps = spec.runNode && cardEntry
      ? Object.assign({}, base, cardEntry.inject(), {
        node: spec.runNode,
        cwd: spec.cwd,
        t: ctx.locale.bind(cardEntry.options.locale),
      })
      : null;
    var hubProps = spec.hub && hubEntry
      ? Object.assign({}, base, hubEntry.inject(), {
        t: ctx.locale.bind(hubEntry.options.locale),
      })
      : null;
    var sidebarProps = spec.sidebar && sidebarEntry
      ? Object.assign({}, base, sidebarEntry.inject(), {
        t: ctx.locale.bind(sidebarEntry.options.locale),
      })
      : null;
    return h(
      'div',
      { id: 'workflows-stage' },
      integratorEntry ? h(integratorEntry.component, integratorProps) : null,
      spec.sidebar
        ? h(
            'nav',
            { id: 'wf-sidebar-nav' },
            h(
              'button',
              {
                id: 'wf-sidebar-btn',
                type: 'button',
                'aria-label': '自动化任务',
                style: { display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '6px 12px' },
                onClick: function () {
                  window.__h.calls.panel.push('sidebar-click');
                },
              },
              h('span', null, h('svg', { width: 16, height: 16, viewBox: '0 0 16 16' })),
              h('span', null, '自动化任务'),
            ),
          )
        : null,
      sidebarProps ? h(sidebarEntry.component, sidebarProps) : null,
      spec.dock ? h(Dock) : null,
      toolProps ? h('div', { id: 'wf-tool' }, h(toolEntry.component, toolProps)) : null,
      cardProps ? h('div', { id: 'wf-card' }, h(cardEntry.component, cardProps)) : null,
      hubProps ? h('div', { id: 'wf-hub', style: { height: '640px', display: 'flex' } }, h(hubEntry.component, hubProps)) : null,
    );
  }

  var realEventSource = window.EventSource;
  var sseClients = new Set();
  function MockEventSource(url) {
    var self = this;
    this.url = url;
    this.readyState = 0;
    this.listeners = new Map();
    sseClients.add(this);
    setTimeout(function () {
      if (self.readyState === 2) return;
      self.readyState = 1;
      if (typeof self.onopen === 'function') self.onopen(new Event('open'));
    }, 0);
  }
  MockEventSource.prototype.addEventListener = function (type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  };
  MockEventSource.prototype.removeEventListener = function (type, fn) {
    var set = this.listeners.get(type);
    if (set) set.delete(fn);
  };
  MockEventSource.prototype.close = function () {
    this.readyState = 2;
    sseClients.delete(this);
  };

  function render(scenario) {
    // blank：把 dock 卸掉——模拟「切走会话」（账本保留在模块里，重挂时走 rejoin）。
    var view = scenario === 'perm' ? Perm : scenario === 'tool' ? Tool : scenario === 'model' ? Model : scenario === 'tps' ? TpsDock : scenario === 'workflows' ? WorkflowsStage : scenario === 'blank' ? function Blank() { return h('div', { id: 'blank' }, 'blank'); } : scenario === 'composer' ? Composer : scenario === 'permgrid' ? PermGrid : scenario === 'tools' ? Tools : Dock;
    if (!root) root = ReactDOM.createRoot(document.getElementById('root'));
    // 每次 mount 换 key：等价于一次全新的挂载（模拟页面加载 / 流式新插入的节点）。
    root.render(h(view, { key: mountKey }));
  }

  // ---- 取证辅助 ----
  function capsule() {
    var presence = document.querySelector('#dock .dsc-presence');
    var button = document.querySelector('#dock .dsc-capsule[data-mode]');
    var popover = document.querySelector('.dsc-popover');
    return {
      present: Boolean(presence),
      phase: presence ? presence.dataset.phase : null,
      presence: presence ? presence.dataset.presence : null,
      inert: presence ? presence.hasAttribute('inert') : null,
      mode: button ? button.dataset.mode : null,
      label: button ? button.querySelector('.dsc-capsule-label').textContent : null,
      count: button ? button.querySelector('.dsc-capsule-count').textContent : null,
      aria: button ? button.getAttribute('aria-label') : null,
      faces: button ? Array.from(button.querySelectorAll('.dsc-face')).map(function (face) { return face.dataset.state; }) : [],
      popover: popover ? popover.textContent : null,
      title: button ? button.getAttribute('title') : null,
      rows: popover ? popover.querySelectorAll('.dsc-item').length : 0,
    };
  }

  // 把某个动画定格到指定毫秒，返回此刻的计算样式（确定性取证，不靠抓帧）。
  function seek(selector, animationName, ms) {
    var root = document.querySelector(selector);
    if (!root) return null;
    var target = root.getAnimations({ subtree: true }).find(function (animation) {
      return animation.animationName === animationName;
    });
    if (!target) return null;
    target.pause();
    target.currentTime = ms;
    var style = getComputedStyle(target.effect.target);
    return { opacity: style.opacity, transform: style.transform };
  }

  function animations(selector) {
    var root = document.querySelector(selector);
    if (!root) return [];
    return root.getAnimations({ subtree: true }).map(function (animation) {
      var timing = animation.effect.getTiming();
      // CSS 动画的 animation-timing-function 落在关键帧区间上（getKeyframes().easing），effect 级恒为 linear。
      var frames = animation.effect.getKeyframes();
      return { name: animation.animationName, target: animation.effect.target.className && animation.effect.target.className.baseVal !== undefined ? animation.effect.target.className.baseVal : animation.effect.target.className, duration: timing.duration, ease: frames.length ? frames[0].easing : timing.easing, iterations: timing.iterations };
    });
  }

  function faceLog(selector, ms) {
    return new Promise(function (resolve) {
      var face = document.querySelector(selector);
      if (!face) return resolve({ error: 'no face' });
      var events = [];
      var last = face.dataset.motion + '/' + face.dataset.expression + '/' + face.style.getPropertyValue('--dsc-face-x');
      events.push(last);
      var observer = new MutationObserver(function () {
        var next = face.dataset.motion + '/' + face.dataset.expression + '/' + face.style.getPropertyValue('--dsc-face-x');
        if (next !== last) {
          last = next;
          events.push(Math.round(performance.now()) + 'ms ' + next);
        }
      });
      observer.observe(face, { attributes: true, attributeFilter: ['data-motion', 'data-expression', 'style'] });
      setTimeout(function () {
        observer.disconnect();
        resolve({ events: events });
      }, ms);
    });
  }

  function loadPlugin() {
    var script = document.createElement('script');
    script.src = window.__CLIENT_URL;
    script.onload = function () {
      window.__h.pluginLoaded = true;
    };
    script.onerror = function () {
      window.__h.loadError = 'script load failed: ' + window.__CLIENT_URL;
    };
    document.body.appendChild(script);
  }

  window.__h = {
    ready: false,
    lang: 'zh',
    calls: calls,
    dropHost: function () {
      dropHost();
    },
    entries: function (name) {
      return ctx.slots.entries(name).map(function (e) {
        return { name: e.options.name, key: e.options.key, id: e.options.id, priority: e.options.priority, locale: e.options.locale, component: e.component.name || (e.component === HostPermission ? 'HostPermission' : '?') };
      });
    },
    // 目录服务替身：__h.directoryFor(fn) 临时替换 modelDirectories.directoryFor（传 null 恢复）——测「会话解析不到目录」等异常路径。
    directoryFor: function (fn) {
      modelDirectoriesService.directoryFor = fn || function () { return modelDirectory; };
    },
    // __h.catalogService(false) 模拟可选服务 modelDirectories 撤离（true 恢复）。
    catalogService: function (present) {
      reenter('modelDirectories', present === false ? null : modelDirectoriesService);
    },
    reset: function (next) {
      Object.keys(state).forEach(function (key) {
        delete state[key];
      });
      state = Object.assign(defaults(), next || {});
      calls.job.length = 0;
      calls.session.length = 0;
      calls.select.length = 0;
      calls.fetch.length = 0;
      calls.links.length = 0;
      calls.team.length = 0;
      calls.panel.length = 0;
      emit();
    },
    set: function (patch) {
      Object.assign(state, patch);
      emit();
    },
    mount: function (scenario) {
      mountKey += 1;
      render(scenario);
    },
    // 丢掉当前 React root（未捕获的渲染错误会让 createRoot 注销自己），下次 mount 用新 root。
    resetRoot: function () {
      root = null;
    },
    // 直接改写模型目录的 current（场景准备用），同一步清掉 pending。
    model: function (current) {
      modelState = Object.assign({}, modelState, {
        current: current ? { provider: current.provider, model: current.model, reasoningEffort: current.reasoningEffort } : null,
        status: 'ready',
        pending: null,
      });
      window.__modelState = modelState;
      window.__modelEmit();
    },
    // 给某个模型改名（不可变更新：快照必须是新对象，订阅方才会重渲染）——长名字的布局用例用。
    renameModel(provider, modelId, name) {
      modelState = Object.assign({}, modelState, {
        groups: modelState.groups.map((group) => (group.id === provider ? { ...group, models: group.models.map((model) => (model.id === modelId ? { ...model, name } : model)) } : group)),
      });
      window.__modelState = modelState;
      window.__modelEmit();
    },
    // 往模型目录里加一个 GLM Coding Plan 的 provider：当前会话选它时额度圆环才出现。
    codingProvider: function () {
      if (!modelState.groups.some(function (group) { return group.id === 'zai-coding-cn'; })) {
        modelState = Object.assign({}, modelState, {
          groups: modelState.groups.concat([{ id: 'zai-coding-cn', name: 'Z.ai Coding Plan', models: [{ id: 'glm-4.6', name: 'GLM-4.6', reasoning: { efforts: effortLevels, defaultEffort: 'high' } }] }]),
        });
        window.__modelState = modelState;
        window.__modelEmit();
      }
    },
    // 给某个 provider 改显示名（同样是不可变更新）——出图时用宿主的中文显示名。
    renameProvider(id, name) {
      modelState = Object.assign({}, modelState, {
        groups: modelState.groups.map((group) => (group.id === id ? { ...group, name } : group)),
      });
      window.__modelState = modelState;
      window.__modelEmit();
    },
    // 往某个 provider 下再加一个模型（目录里已有同 id 的就不动）。
    addModel(providerId, model) {
      const group = modelState.groups.find((item) => item.id === providerId);
      if (group && !group.models.some((item) => item.id === model.id)) {
        modelState = Object.assign({}, modelState, {
          groups: modelState.groups.map((item) => (item.id === providerId ? { ...item, models: item.models.concat([model]) } : item)),
        });
        window.__modelState = modelState;
        window.__modelEmit();
      }
    },
    // 出图用：整份替换模型目录（示例目录要像真机：GLM 型号只出现在 zai-coding-cn 下）。测试用的是上面的默认目录，不受影响。
    setGroups(groups) {
      modelState = Object.assign({}, modelState, { groups: groups });
      window.__modelState = modelState;
      window.__modelEmit();
    },
    // 出图用：给滚动容器画一枚细滚动条滑块。Chrome 是带 --hide-scrollbars 起的（见 cdp.cjs），原生滚动条
    // 一律不画，连 ::-webkit-scrollbar / scrollbar-color 都不起作用——「限高、内部滚动」的样子只能这样补出来。
    // 颜色跟 tokens.css 的 --dsw-alias-scrollbar-* 一个口径；返回画出来的几何，调用方在内容再变之后重画。
    scrollbar(selector, color) {
      const el = document.querySelector(selector);
      const old = document.getElementById('__h-scrollbar');
      if (old) old.remove();
      if (!el || el.scrollHeight <= el.clientHeight) return null;
      const box = el.getBoundingClientRect();
      const inset = 3;
      const track = box.height - inset * 2;
      const thumb = Math.max(24, Math.round((track * el.clientHeight) / el.scrollHeight));
      const max = el.scrollHeight - el.clientHeight;
      const top = box.top + inset + Math.round((track - thumb) * (max > 0 ? el.scrollTop / max : 0));
      const bar = document.createElement('div');
      bar.id = '__h-scrollbar';
      bar.setAttribute('aria-hidden', 'true');
      bar.style.cssText = 'position:fixed;z-index:1200;pointer-events:none;width:6px;border-radius:3px;background:' + (color || 'rgba(13,13,13,.18)') + ';left:' + (box.right - inset - 6) + 'px;top:' + top + 'px;height:' + thumb + 'px';
      document.body.appendChild(bar);
      return { left: box.right - inset - 6, top, width: 6, height: thumb };
    },
    // remote.agentTeams.setEnabled 的应答编程（规格见 agentTeamsService）。respond(null) 恢复缺省 { ok: true }；
    // release() 放行挂起中的调用，返回放行了几次。
    team: {
      respond: function (spec) {
        teamRespond = spec || null;
      },
      release: function () {
        const due = teamHeld;
        teamHeld = [];
        due.forEach((held) => held.fire());
        return due.length;
      },
    },
    fetch: {
      set: function (path, spec) { fetchRoutes[path] = spec; },
      clear: function () { fetchRoutes = Object.create(null); },
      release: function (path) {
        var due = fetchHeld.filter(function (held) { return held.route === path; });
        fetchHeld = fetchHeld.filter(function (held) { return held.route !== path; });
        due.forEach(function (held) { held.fire(); });
        return due.length;
      },
    },
    mockSSE: function (enabled) {
      if (enabled) window.EventSource = MockEventSource;
      else {
        sseClients.forEach(function (client) { client.close(); });
        window.EventSource = realEventSource;
      }
    },
    emitSSE: function (payload) {
      var data = typeof payload === 'string' ? payload : JSON.stringify(payload);
      var msg = { data: data };
      sseClients.forEach(function (client) {
        if (client.readyState !== 1) return;
        if (typeof client.onmessage === 'function') client.onmessage(msg);
      });
    },
    // 快进定时器：≥ 30 秒的延时（只有额度的轮询 / 退避会用到）按 scale 倍缩短；更短的（动画、Toast）原样。
    fastTimers: function (scale) {
      if (!timerScaleWrapped) {
        timerScaleWrapped = true;
        var realSetTimeout = window.setTimeout;
        window.setTimeout = function (fn, ms) {
          var delay = Number(ms) || 0;
          var rest = Array.prototype.slice.call(arguments, 2);
          return realSetTimeout.apply(window, [fn, delay >= 30000 ? Math.max(1, Math.round(delay / timerScale)) : delay].concat(rest));
        };
      }
      timerScale = scale || 1;
    },
    // 把页面时钟拨快 ms 毫秒（额度的闲置判定看的是 Date.now）；传 0 复位。
    clockShift: function (ms) {
      if (realDateNow === null) realDateNow = Date.now;
      Date.now = ms ? function () { return realDateNow() + ms; } : realDateNow;
    },
    // 模拟页面隐藏 / 重新可见：document.visibilityState 只读，用 getter 顶掉，再派发 visibilitychange。
    visibility: function (state) {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: function () { return state; } });
      document.dispatchEvent(new Event('visibilitychange'));
    },
    // 可选服务晚到 / 撤离（见 reenter）：先跑上一次注入的 disposer，再按现在的服务状态重新注入（与 cordis 作用域重入同义）。
    // 名字可以带点：__h.provide('jobs')、__h.provide('remote.agentTeams')（各自用对应的替身）、__h.withdraw('remote.agentTeams')。
    provide: function (name) {
      const stubs = { jobs: jobsService, 'remote.agentTeams': agentTeamsService, configForms: configFormsService, modelDirectories: modelDirectoriesService };
      return Object.prototype.hasOwnProperty.call(stubs, name) ? reenter(name, stubs[name]) : false;
    },
    withdraw: function (name) {
      return reenter(name, null);
    },
    setPerformanceUsage: function (mode) {
      chatFormSnapshot = { value: { performanceUsage: mode } };
      chatFormListeners.forEach(function (fn) { fn(); });
    },
    // 把 dropHost 撤掉的宿主权限条目恢复在场。
    restoreHost: function () {
      slotEntries.forEach(function (e) {
        if (e.component === HostPermission) e.alive = true;
      });
    },
    // 选举结果：某个槽位每个格子的赢家（组件名 / id / priority）。
    winners: function (name) {
      return ctx.slots.entriesOfSlot(name).map(function (e) {
        return { component: e.component.name || '?', id: e.options.id === undefined ? null : e.options.id, priority: e.options.priority ?? 0 };
      });
    },
    capsule: capsule,
    seek: seek,
    animations: animations,
    faceLog: faceLog,
    load: loadPlugin,
    color: function (selector, property) {
      var el = document.querySelector(selector);
      if (!el) return null;
      return getComputedStyle(el)[property || 'color'];
    },
    rect: function (selector) {
      var el = document.querySelector(selector);
      if (!el) return null;
      var r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    },
    text: function (selector) {
      var el = document.querySelector(selector);
      return el ? el.textContent : null;
    },
    click: function (selector) {
      var el = document.querySelector(selector);
      if (!el) return false;
      el.click();
      return true;
    },
    // 点掉 selector 范围内第一个文字包含 text 的元素（目录行 / 列表行这类没有稳定 class 的目标）。
    clickText: function (selector, text) {
      var els = Array.from(document.querySelectorAll(selector));
      var hit = els.find(function (el) { return (el.textContent || '').indexOf(text) >= 0; });
      if (!hit) return false;
      hit.click();
      return true;
    },
    // 逐帧取证：先记一帧基线，执行 action()，之后 ms 毫秒内每个 rAF 采一帧。rAF 回调在本帧布局 / 绘制之前跑，
    // 采样时读 rect 会强制同步布局——采到的就是这一帧真正画出来的几何（定位若有滞后，会原样留在样本里）。
    // anchor 是浮层锚点的选择器（缺省：模型触发器）；rows 是要盯透明度的行的选择器（缺省：面板里的行）。
    frames: function (action, ms, anchor, rows) {
      anchor = anchor || '#model .dsc-modeltrigger';
      rows = rows || '.dsc-popover .dsc-mrow';
      return new Promise(function (resolve) {
        var rect = function (el) {
          if (!el) return null;
          var r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
        };
        var snap = function () {
          var list = Array.prototype.slice.call(document.querySelectorAll(rows));
          var opacities = list.map(function (el) { return Number(getComputedStyle(el).opacity); });
          var active = document.activeElement;
          var focus = 'none';
          if (active) focus = active === document.body ? 'body' : String(active.className || '').indexOf('dsc-mrow') >= 0 ? 'row' : active.tagName.toLowerCase() + (active.id ? '#' + active.id : '');
          return {
            t: Math.round(performance.now()),
            pop: rect(document.querySelector('.dsc-popover')),
            trig: rect(document.querySelector(anchor)),
            glyph: rect(document.querySelector(anchor + ' > span:last-child')),
            rowMin: opacities.length ? Math.min.apply(Math, opacities) : null,
            nativeDisabled: document.querySelectorAll('.dsc-popover [disabled]').length,
            focus: focus,
          };
        };
        var first = snap();
        action();
        var started = performance.now();
        var list = [];
        // 每一帧都走 rAF 采：插件的对位回调先于采样器注册、先执行，采到的就是「对位之后、绘制之前」的几何。
        // （动作之后同步采的那一下不是画出来的帧，不算。）
        var tick = function () {
          list.push(snap());
          if (performance.now() - started < ms) requestAnimationFrame(tick);
          else resolve({ first: first, frames: list });
        };
        requestAnimationFrame(tick);
      });
    },
    // 相当于在 range 输入上按了一次方向键：值变（onChange → 预览）后松键（keyup → 提交）。
    // 合成键盘事件不会触发原生控件的缺省行为，所以值用原生 setter 写（绕开 React 的值追踪，onChange 才会触发）。
    pressRange: function (selector, value) {
      var input = document.querySelector(selector);
      if (!input) return false;
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, String(value));
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true }));
      return true;
    },
  };
  if (window.__CLIENT_URL) loadPlugin();
  else window.__h.loadError = 'window.__CLIENT_URL is not set';
})();
