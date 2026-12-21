// Host 半边（index.js）的纯 Node 单测：不需要浏览器、不需要 DSH、不碰真实上游。
//
// 用假的 ctx（get('connection') → 带 fetch.register 的替身以捕获路由定义，
// get('credentials') → 可控的 resolve）加一个替换 globalThis.fetch 的假上游来驱动路由。
// 断言风格与 test/cdp.cjs 一致（check / summary），任何一项失败即非零退出。
//
// 用法：node test/test-host.cjs
//       ZUI_HOST=<路径\index.js> node test/test-host.cjs   （指向任意副本，例如新 clone 的那一份）
'use strict';
const { deepStrictEqual } = require('node:assert');
const path = require('path');
const { pathToFileURL } = require('url');

const ROUTE = '/api/dsh-visor/quota';
const UPSTREAM_PATH = '/api/monitor/usage/quota/limit';
const DEFAULT_ENDPOINT = 'https://open.bigmodel.cn';
const DEFAULT_REF = 'ZAI_CODING_CN_API_KEY';
// 被测的 Host 半边：可用 ZUI_HOST 指向任意副本。
const HOST_SOURCE = process.env.ZUI_HOST || path.join(__dirname, '..', 'index.js');
// 哨兵 key：整轮跑完后，任何 payload / 控制台输出里都不允许出现它。
const KEY = 'SENTINEL.key-0123456789abcdefSENTINEL';
const DATA = {
  limits: [
    { type: 'TIME_WINDOW', percentage: 42 },
    { type: 'MODEL_USAGE', percentage: 7 },
  ],
  level: 'pro',
};

// ---- 断言器（与 test/cdp.cjs 同风格） ----
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  process.stdout.write(
    (ok ? 'PASS ' : 'FAIL ') + name + (detail !== undefined ? '  ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '') + '\n',
  );
  return ok;
}
function summary() {
  const failed = results.filter((item) => !item.ok);
  process.stdout.write(`\n${results.length - failed.length}/${results.length} passed\n`);
  return failed.length;
}
function isDeep(actual, expected) {
  try {
    deepStrictEqual(actual, expected);
    return true;
  } catch {
    return false;
  }
}
function section(title) {
  process.stdout.write('\n-- ' + title + '\n');
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
// 闸门：让假上游挂住，直到测试放行——用来制造真正并发的请求。
function gated() {
  let release;
  const opened = new Promise((resolve) => {
    release = resolve;
  });
  return { opened, release };
}
// 一段文本里是否出现了 secret：原样出现、或以 JSON 转义后的形态出现，都算。
function leaks(text, secret) {
  return text.includes(secret) || text.includes(JSON.stringify(secret).slice(1, -1));
}

// ---- 假上游 ----
const okBody = (data = DATA) => Response.json({ code: 200, success: true, data });
const http = (status) => new Response('nope', { status });
const biz = (code, msg) => Response.json({ code, success: false, msg });
// 记录每次调用，按 handler 应答（返回 Response / Promise，或直接抛）。
function fakeUpstream(handler = () => okBody()) {
  const calls = [];
  const up = {
    calls,
    handler,
    fetch: async (url, init) => {
      const call = { url: String(url), headers: new Headers(init.headers), signal: init.signal };
      calls.push(call);
      return up.handler(call, calls.length);
    },
  };
  return up;
}

// ---- 运行环境 ----
let plugin;
let now = 1_700_000_000_000;
const payloadTexts = [];
const consoleLines = [];
const consoleAll = [];
const advance = (ms) => {
  now += ms;
};

// 搭一个最小的运行环境。config 以 Loader 的方式先过一遍 Config 校验再交给 apply。
// credentials：函数 = resolve 的替身（收到引用名，返回 { value } 或 undefined）；null = 凭据服务缺席。
// connection：'ok' | 'none'（服务缺席）| 'no-fetch'（有服务但没有 fetch.register）。
async function setup({ config, credentials = () => ({ value: KEY, source: 'file' }), connection = 'ok', up = fakeUpstream() } = {}) {
  const routes = [];
  const disposed = [];
  const resolveCalls = [];
  const ctx = {
    get(name) {
      if (name === 'connection') {
        if (connection === 'none') return undefined;
        if (connection === 'no-fetch') return {};
        return {
          fetch: {
            register: (route) => {
              routes.push(route);
              return () => {
                disposed.push(route.path);
              };
            },
          },
        };
      }
      if (name === 'credentials') {
        if (typeof credentials !== 'function') return credentials;
        return {
          resolve: async (ref) => {
            resolveCalls.push(ref);
            return credentials(ref);
          },
        };
      }
      return undefined;
    },
  };
  globalThis.fetch = up.fetch;
  const settings = plugin.Config['~standard'].validate(config).value;
  const dispose = plugin.apply(ctx, settings);
  const route = routes[0];
  const get = async (query = '') => {
    const response = await route.fetch(new Request('http://dsh.internal' + ROUTE + query));
    const text = await response.text();
    payloadTexts.push(text);
    return { response, payload: JSON.parse(text) };
  };
  return { route, routes, disposed, resolveCalls, calls: up.calls, dispose, get };
}

async function main() {
  const validate = (input) => plugin.Config['~standard'].validate(input);
  const issuePaths = (input) => (validate(input).issues || []).map((issue) => issue.path.join('.'));

  section('Config');
  {
    const expected = { endpoint: DEFAULT_ENDPOINT, apiKeyRef: DEFAULT_REF, minIntervalSec: 60 };
    check(
      'Config: defaults for missing / empty config',
      [undefined, null, {}, { endpoint: null, apiKeyRef: null, minIntervalSec: null }].every((input) => isDeep(validate(input).value, expected)),
      validate(undefined),
    );
    check(
      'Config: synchronous result carrying either value or issues',
      [validate({}), validate({ endpoint: 1 })].every(
        (result) => typeof result === 'object' && !('then' in result) && ('value' in result) !== ('issues' in result),
      ),
    );
    check(
      'Config: trailing slashes are stripped from endpoint',
      validate({ endpoint: 'https://quota.example.test///' }).value.endpoint === 'https://quota.example.test',
    );
    check(
      'Config: minIntervalSec defaults to 60 and is floored at 30',
      isDeep([5, 0.5, 30, 45.5, 90].map((n) => validate({ minIntervalSec: n }).value.minIntervalSec), [30, 30, 30, 45.5, 90]),
    );
    check('Config: inline apiKey is kept (trimmed)', validate({ apiKey: ' inline-key ' }).value.apiKey === 'inline-key');
    check(
      'Config: rejects an endpoint that is not an http(s) URL',
      ['open.bigmodel.cn', 'ftp://x.test', '', 'https://', 42].every((input) => issuePaths({ endpoint: input }).join() === 'endpoint'),
    );
    check(
      'Config: allows plaintext http:// only for localhost / 127.0.0.1 / [::1] and rejects remote http://',
      ['http://localhost:8080/', 'http://127.0.0.1:8787', 'http://[::1]:8787'].every((input) => !validate({ endpoint: input }).issues) &&
        ['http://open.bigmodel.cn', 'http://quota.example.test', 'http://localhost.evil.test'].every((input) => issuePaths({ endpoint: input }).join() === 'endpoint'),
    );
    check(
      'Config: rejects a malformed apiKeyRef',
      ['not a ref', '', 7, 'a-b'].every((input) => issuePaths({ apiKeyRef: input }).join() === 'apiKeyRef'),
    );
    check(
      'Config: rejects a bad minIntervalSec',
      [0, -5, '60', NaN, Infinity, true].every((input) => issuePaths({ minIntervalSec: input }).join() === 'minIntervalSec'),
    );
    check('Config: rejects an empty or non-string apiKey', ['', '   ', 123].every((input) => issuePaths({ apiKey: input }).join() === 'apiKey'));
    check('Config: rejects a non-object config', [[], 'x', 42].every((input) => isDeep(issuePaths(input), [''])));
    check(
      'Config: reports every issue at once',
      isDeep(issuePaths({ endpoint: 'x', apiKeyRef: '', minIntervalSec: 0 }), ['endpoint', 'apiKeyRef', 'minIntervalSec']),
    );
    check('Config: issue messages are readable', /http\(s\) URL/.test(validate({ endpoint: 'x' }).issues[0].message));
    const input = { endpoint: 'https://q.test/', extra: 1 };
    const snapshot = JSON.stringify(input);
    const value = validate(input).value;
    check(
      'Config: unknown keys are dropped and the input is not mutated',
      !('extra' in value) && JSON.stringify(input) === snapshot && input !== value,
    );
  }

  section('apply / route');
  {
    check('apply: inject declares connection and credentials', isDeep(plugin.inject, ['connection', 'credentials']), plugin.inject);
    const env = await setup({});
    const route = env.routes[0];
    check(
      'apply: registers exactly one exact GET route',
      env.routes.length === 1 &&
        route.path === ROUTE &&
        isDeep(route.methods, ['GET']) &&
        route.requestBody === 'buffered' &&
        typeof route.fetch === 'function',
      { path: route?.path, methods: route?.methods, requestBody: route?.requestBody },
    );
    const disposable = typeof env.dispose === 'function';
    env.dispose();
    check('apply: returns the disposer handed back by register', disposable && isDeep(env.disposed, [ROUTE]), env.disposed);

    const before = consoleLines.length;
    const missing = await setup({ connection: 'none' });
    const warned = consoleLines.slice(before);
    check(
      'apply without a connection service: no throw, nothing registered, warns once',
      typeof missing.dispose === 'function' && missing.routes.length === 0 && isDeep(warned.map((line) => line.level), ['warn']) && warned[0].text.includes(ROUTE),
      warned,
    );
    consoleLines.length = 0;
    const noFetch = await setup({ connection: 'no-fetch' });
    check(
      'apply with a connection lacking fetch.register: same degrade, warns once',
      typeof noFetch.dispose === 'function' && noFetch.routes.length === 0 && isDeep(consoleLines.map((line) => line.level), ['warn']),
      consoleLines,
    );
    consoleLines.length = 0;
    const bare = plugin.apply({}, {});
    check(
      'apply with a bare ctx (no services at all): no throw, warns once',
      typeof bare === 'function' && isDeep(consoleLines.map((line) => line.level), ['warn']),
      consoleLines,
    );
    consoleLines.length = 0;
    let threw = '';
    try {
      plugin.apply({}, { endpoint: 'nope' });
    } catch (error) {
      threw = error.message;
    }
    check(
      'apply with an invalid config fails loudly with a clear message',
      /invalid config: .*endpoint must be an http\(s\) URL/.test(threw) && consoleLines.length === 0,
      threw,
    );
    // 不经 Config 直接喂原始配置（Loader 之外的调用方）：apply 自己也会规范化。
    const up = fakeUpstream();
    let registered;
    const ctx = {
      get: (name) =>
        name === 'connection'
          ? { fetch: { register: (candidate) => { registered = candidate; return () => {}; } } }
          : { resolve: async () => ({ value: KEY }) },
    };
    globalThis.fetch = up.fetch;
    plugin.apply(ctx, { endpoint: 'https://q.test/' });
    const response = await registered.fetch(new Request('http://dsh.internal' + ROUTE));
    payloadTexts.push(await response.text());
    check('apply: normalizes raw config itself (trailing slash, defaults)', up.calls[0].url === 'https://q.test' + UPSTREAM_PATH, up.calls[0].url);
  }

  section('key resolution and upstream request');
  {
    const env = await setup({});
    await env.get();
    const call = env.calls[0];
    check('key: resolved by reference through credentials.resolve', isDeep(env.resolveCalls, [DEFAULT_REF]), env.resolveCalls);
    check('headers: Authorization is the bare key, no Bearer prefix', call.headers.get('authorization') === KEY);
    check(
      'headers: accept asks for JSON and nothing else is sent',
      isDeep([...call.headers.keys()].sort(), ['accept', 'authorization']) && call.headers.get('accept') === 'application/json',
      [...call.headers.entries()],
    );
    check('url: default endpoint + upstream path', call.url === DEFAULT_ENDPOINT + UPSTREAM_PATH, call.url);
    check('request: a timeout signal is attached', call.signal instanceof AbortSignal);
    const custom = await setup({ config: { endpoint: 'https://quota.example.test/' } });
    await custom.get();
    check('url: custom endpoint, no doubled slash', custom.calls[0].url === 'https://quota.example.test' + UPSTREAM_PATH, custom.calls[0].url);
    const inline = await setup({ config: { apiKey: ' inline-key ' }, credentials: null });
    await inline.get();
    check(
      'key: inline config.apiKey is used and credentials are never asked',
      inline.calls[0].headers.get('authorization') === 'inline-key' && inline.resolveCalls.length === 0 && inline.calls.length === 1,
    );
    const refd = await setup({ config: { apiKeyRef: 'MY_OWN_REF' } });
    await refd.get();
    check('key: apiKeyRef override is what gets resolved', isDeep(refd.resolveCalls, ['MY_OWN_REF']) && refd.calls.length === 1);
    let current = KEY;
    const rotating = await setup({ credentials: () => (current === null ? undefined : { value: current, source: 'env' }) });
    await rotating.get();
    current = 'rotated-key-2';
    advance(60_000);
    await rotating.get();
    check(
      'key: re-resolved on every refresh (never cached across operations)',
      rotating.calls.length === 2 &&
        rotating.calls[0].headers.get('authorization') === KEY &&
        rotating.calls[1].headers.get('authorization') === 'rotated-key-2',
    );
    current = null;
    advance(60_000);
    const removed = await rotating.get();
    check(
      'key: a credential removed mid-flight turns into configured:false (no stale quota served)',
      isDeep(removed.payload, { ok: false, configured: false, error: `credential "${DEFAULT_REF}" is not configured`, fetchedAt: now }) &&
        rotating.calls.length === 2,
      removed.payload,
    );
  }

  section('payload shapes');
  {
    const up = fakeUpstream();
    const env = await setup({ up });
    const first = await env.get();
    check(
      'fresh success: { ok, configured, quota, fetchedAt, cached:false }',
      isDeep(first.payload, { ok: true, configured: true, quota: DATA, fetchedAt: now, cached: false }),
      first.payload,
    );
    check(
      'response: HTTP 200, cache-control no-store, JSON',
      first.response.status === 200 &&
        first.response.headers.get('cache-control') === 'no-store' &&
        /^application\/json/.test(first.response.headers.get('content-type')),
    );
    const hit = await env.get();
    check(
      'cache hit: cached:true, original fetchedAt, no second upstream call',
      isDeep(hit.payload, { ok: true, configured: true, quota: DATA, fetchedAt: first.payload.fetchedAt, cached: true }) && up.calls.length === 1,
      hit.payload,
    );
    const fetchedAt = first.payload.fetchedAt;
    advance(60_000);
    up.handler = () => http(500);
    const stale = await env.get();
    check(
      'stale: upstream failure after expiry keeps the last good quota',
      isDeep(stale.payload, {
        ok: true,
        configured: true,
        quota: DATA,
        fetchedAt,
        cached: true,
        stale: true,
        lastError: 'upstream HTTP 500',
      }),
      stale.payload,
    );
    check('stale: still HTTP 200 with no-store', stale.response.status === 200 && stale.response.headers.get('cache-control') === 'no-store');
    up.handler = () => okBody({ ...DATA, level: 'max' });
    const recovered = await env.get();
    check(
      'recovery: the next success replaces the stale payload (no stale / lastError keys)',
      isDeep(recovered.payload, { ok: true, configured: true, quota: { ...DATA, level: 'max' }, fetchedAt: now, cached: false }) && up.calls.length === 3,
      recovered.payload,
    );

    const cold = await setup({ up: fakeUpstream(() => biz(401, 'invalid token')) });
    const failed = await cold.get();
    check(
      'fail without cache: { ok:false, configured:true, error, fetchedAt }',
      isDeep(failed.payload, { ok: false, configured: true, error: 'upstream error 401: invalid token', fetchedAt: now }),
      failed.payload,
    );
    check(
      'fail without cache: HTTP 200 + no-store as well',
      failed.response.status === 200 && failed.response.headers.get('cache-control') === 'no-store',
    );

    const absent = await setup({ credentials: () => undefined });
    const unconfigured = await absent.get();
    check(
      'unconfigured: resolve → undefined gives configured:false and never calls upstream',
      isDeep(unconfigured.payload, {
        ok: false,
        configured: false,
        error: `credential "${DEFAULT_REF}" is not configured`,
        fetchedAt: now,
      }) &&
        absent.calls.length === 0 &&
        unconfigured.response.status === 200,
      unconfigured.payload,
    );
    const blank = await setup({ credentials: () => ({ value: '   ', source: 'file' }) });
    check('unconfigured: a blank credential value counts as missing', (await blank.get()).payload.configured === false && blank.calls.length === 0);
    const broken = await setup({
      credentials: () => {
        throw new Error('vault sealed');
      },
    });
    const thrown = await broken.get();
    check(
      'unconfigured: a throwing resolve is reported, not crashed',
      thrown.payload.ok === false && thrown.payload.configured === false && /vault sealed/.test(thrown.payload.error) && broken.calls.length === 0,
      thrown.payload,
    );
    const gone = await setup({ credentials: null });
    const noService = await gone.get();
    check(
      'unconfigured: missing credentials service',
      isDeep(noService.payload, { ok: false, configured: false, error: 'credentials service is unavailable', fetchedAt: now }) && gone.calls.length === 0,
      noService.payload,
    );
    const noData = await setup({ up: fakeUpstream(() => Response.json({ code: 200, success: true })) });
    check('upstream data missing → quota:null', isDeep((await noData.get()).payload.quota, null));
  }

  section('force=1');
  {
    const up = fakeUpstream();
    const env = await setup({ up });
    const first = await env.get();
    advance(1_000);
    const forced = await env.get('?force=1');
    check(
      'force=1 bypasses the fresh cache',
      up.calls.length === 2 && isDeep(forced.payload, { ...first.payload, fetchedAt: now }),
      { calls: up.calls.length, payload: forced.payload },
    );
    await env.get('?force=true');
    await env.get('?force=0');
    await env.get('?x=force=1');
    check('force is exact: only force=1 bypasses', up.calls.length === 2, up.calls.length);

    const gate = gated();
    const slow = fakeUpstream(() => gate.opened.then(() => okBody()));
    const inflight = await setup({ up: slow });
    const pending = [inflight.get(), inflight.get('?force=1'), inflight.get('?force=1')];
    await tick();
    const joined = slow.calls.length === 1;
    gate.release();
    const all = await Promise.all(pending);
    check(
      'force=1 joins the in-flight refresh instead of starting another',
      joined && all.every((item) => item.payload.cached === false && item.payload.fetchedAt === all[0].payload.fetchedAt),
      { calls: slow.calls.length },
    );
  }

  section('min interval and concurrency');
  {
    const up = fakeUpstream();
    const env = await setup({ up });
    await env.get();
    advance(59_999);
    const stillCached = (await env.get()).payload.cached === true && up.calls.length === 1;
    advance(1);
    await env.get();
    check('interval: cached at 59.999 s, refreshed at 60 s (default)', stillCached && up.calls.length === 2, up.calls.length);

    const flooredUp = fakeUpstream();
    const floored = await setup({ config: { minIntervalSec: 5 }, up: flooredUp });
    await floored.get();
    advance(29_999);
    await floored.get();
    const at29 = flooredUp.calls.length === 1;
    advance(1);
    await floored.get();
    check('interval: minIntervalSec below the 30 s floor behaves as 30 s', at29 && flooredUp.calls.length === 2, flooredUp.calls.length);

    const longUp = fakeUpstream();
    const long = await setup({ config: { minIntervalSec: 120 }, up: longUp });
    await long.get();
    advance(100_000);
    check('interval: a longer minIntervalSec is honoured', (await long.get()).payload.cached === true && longUp.calls.length === 1);

    const gate = gated();
    const slow = fakeUpstream(() => gate.opened.then(() => okBody()));
    const shared = await setup({ up: slow });
    const pending = Array.from({ length: 5 }, () => shared.get());
    await tick();
    const once = slow.calls.length === 1;
    gate.release();
    const all = await Promise.all(pending);
    check('dedupe: five concurrent requests hit upstream once', once && slow.calls.length === 1, slow.calls.length);
    check(
      'dedupe: all five receive the same fresh payload',
      all.every((item) => isDeep(item.payload, all[0].payload)) && all[0].payload.cached === false,
    );
    const after = await shared.get();
    check('dedupe: the request right after is a cache hit', after.payload.cached === true && slow.calls.length === 1);

    let n = 0;
    const flaky = fakeUpstream(() => ((n += 1) % 2 ? http(503) : okBody()));
    const retrying = await setup({ up: flaky });
    const a = await retrying.get();
    const b = await retrying.get();
    check(
      'failures are not cached: the next request retries and recovers',
      a.payload.ok === false && a.payload.error === 'upstream HTTP 503' && b.payload.ok === true && b.payload.cached === false && flaky.calls.length === 2,
      [a.payload, b.payload],
    );

    const common = fakeUpstream();
    const one = await setup({ up: common });
    const two = await setup({ up: common });
    await one.get();
    await two.get();
    check('cache is per apply: two instances do not share', common.calls.length === 2, common.calls.length);
  }

  section('upstream degradations');
  {
    const seen = [];
    const realTimeout = AbortSignal.timeout;
    // AbortSignal.timeout 的定时器不撑事件循环：这里留一个会撑的定时器，并让 20 秒在 20 毫秒内触发。
    AbortSignal.timeout = (ms) => {
      seen.push(ms);
      return realTimeout(20);
    };
    const keepAlive = setTimeout(() => {}, 5_000);
    try {
      const slow = (call) => new Promise((_, reject) => call.signal.addEventListener('abort', () => reject(call.signal.reason)));
      const timedUp = fakeUpstream(slow);
      const timedEnv = await setup({ up: timedUp });
      const timedOut = await timedEnv.get();
      const reason = 'upstream request failed: TimeoutError: The operation was aborted due to timeout';
      check('timeout: the upstream request is guarded by AbortSignal.timeout(20000)', isDeep(seen, [20_000]), seen);
      check(
        'timeout without cache → ok:false with the timeout reason',
        isDeep(timedOut.payload, { ok: false, configured: true, error: reason, fetchedAt: now }),
        timedOut.payload,
      );
      const warmUp = fakeUpstream();
      const warm = await setup({ up: warmUp });
      const good = await warm.get();
      advance(60_000);
      warmUp.handler = slow;
      const stale = await warm.get();
      check('timeout with cache → stale + lastError', isDeep(stale.payload, { ...good.payload, cached: true, stale: true, lastError: reason }), stale.payload);
    } finally {
      clearTimeout(keepAlive);
      AbortSignal.timeout = realTimeout;
    }

    for (const status of [401, 429, 500, 503]) {
      const failed = await setup({ up: fakeUpstream(() => http(status)) });
      const { payload } = await failed.get();
      check(
        `non-200: upstream HTTP ${status} → ok:false naming the status`,
        isDeep(payload, { ok: false, configured: true, error: `upstream HTTP ${status}`, fetchedAt: now }),
        payload,
      );
    }

    const unauthorized = await setup({ up: fakeUpstream(() => biz(401, 'invalid token')) });
    check('business failure: code / msg surface in error', (await unauthorized.get()).payload.error === 'upstream error 401: invalid token');
    const silent = await setup({ up: fakeUpstream(() => Response.json({ code: 500 })) });
    check('business failure: a missing msg reads "unknown"', (await silent.get()).payload.error === 'upstream error 500: unknown');
    const nullBody = await setup({ up: fakeUpstream(() => Response.json(null)) });
    check('business failure: a non-object envelope fails cleanly', (await nullBody.get()).payload.error === 'upstream error ?: unknown');
    const wordy = await setup({ up: fakeUpstream(() => biz(429, 'x'.repeat(500))) });
    const clipped = (await wordy.get()).payload.error;
    check(
      'business failure: a long msg is clipped to 200 characters',
      clipped === ('upstream error 429: ' + 'x'.repeat(500)).slice(0, 200) + '…' && clipped.length === 201,
      clipped.length,
    );
    const html = await setup({ up: fakeUpstream(() => new Response('<html>gateway</html>', { status: 200 })) });
    check('non-JSON body → clear error', (await html.get()).payload.error === 'upstream returned a non-JSON body');

    const refused = new AggregateError([new Error('connect ECONNREFUSED 127.0.0.1:1')]);
    const netdown = await setup({
      up: fakeUpstream(() => {
        throw new TypeError('fetch failed', { cause: refused });
      }),
    });
    check(
      'network error: the cause is what gets reported (AggregateError unwrapped)',
      isDeep((await netdown.get()).payload, { ok: false, configured: true, error: 'upstream request failed: connect ECONNREFUSED 127.0.0.1:1', fetchedAt: now }),
    );
    const plain = await setup({
      up: fakeUpstream(() => {
        throw new TypeError('fetch failed');
      }),
    });
    const plainPayload = (await plain.get()).payload;
    check('network error: no cause → the error itself, with its class', plainPayload.error === 'upstream request failed: TypeError: fetch failed', plainPayload);
    const midBody = await setup({
      up: fakeUpstream(() => ({ ok: true, status: 200, json: () => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')) })),
    });
    check(
      'abort while reading the body → reported as a request failure',
      /upstream request failed: TimeoutError/.test((await midBody.get()).payload.error),
    );

    const clockly = await setup({});
    let failures = 2;
    Date.now = () => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('clock broke');
      }
      return now;
    };
    const broken = await clockly.get();
    Date.now = () => now;
    check(
      'internal error: still HTTP 200 JSON with ok:false and the reason',
      isDeep(broken.payload, { ok: false, configured: true, error: 'internal error: clock broke', fetchedAt: now }) && broken.response.status === 200,
      broken.payload,
    );
  }

  section('the key never leaks');
  {
    const auth = (call) => call.headers.get('authorization');
    const echoing = fakeUpstream((call) => okBody({ echo: auth(call), limits: [1], nested: { again: auth(call) } }));
    const env = await setup({ up: echoing });
    const echoed = await env.get();
    check(
      'no leak: an upstream echo inside data is redacted, shape intact',
      isDeep(echoed.payload.quota, { echo: '[redacted]', limits: [1], nested: { again: '[redacted]' } }),
      echoed.payload,
    );
    const noisyMsg = await setup({ up: fakeUpstream((call) => biz(401, 'rejected ' + auth(call))) });
    const rejected = await noisyMsg.get();
    check(
      'no leak: an upstream echo inside msg is redacted',
      isDeep(rejected.payload, { ok: false, configured: true, error: 'upstream error 401: rejected [redacted]', fetchedAt: now }),
      rejected.payload,
    );
    const noisyThrow = await setup({
      up: fakeUpstream((call) => {
        throw new Error('socket wrote ' + auth(call));
      }),
    });
    check(
      'no leak: an echo inside a thrown error is redacted',
      (await noisyThrow.get()).payload.error === 'upstream request failed: socket wrote [redacted]',
    );
    const warmUp = fakeUpstream();
    const warm = await setup({ up: warmUp });
    const good = await warm.get();
    warmUp.handler = (call) => biz(500, 'leaky ' + auth(call));
    const stale = await warm.get('?force=1');
    check(
      'no leak: the stale payload carries only redacted text',
      isDeep(stale.payload, { ...good.payload, cached: true, stale: true, lastError: 'upstream error 500: leaky [redacted]' }),
      stale.payload,
    );

    // JSON 文本里会被转义的 key（引号 / 反斜杠）也要能命中。
    const ODD = 'a"b\\c';
    const odd = await setup({ credentials: () => ({ value: ODD }), up: fakeUpstream((call) => okBody({ echo: auth(call) })) });
    const oddText = (await odd.get()).payload;
    check(
      'no leak: a key with JSON-special characters is redacted too',
      oddText.quota.echo === '[redacted]' && !leaks(JSON.stringify(oddText), ODD),
      oddText,
    );
    // 序列化 → 脱敏 → 反序列化这一趟不能弄坏别扭的数据（如 __proto__ 自有属性）。
    const protoUp = fakeUpstream(() => okBody(JSON.parse('{"__proto__":{"x":1},"ok":2}')));
    const proto = await setup({ up: protoUp });
    const protoPayload = (await proto.get()).payload;
    check(
      'no leak: redaction round-trips awkward data untouched',
      protoPayload.quota?.ok === 2 &&
        Object.prototype.hasOwnProperty.call(protoPayload.quota, '__proto__') &&
        protoPayload.quota.__proto__?.x === 1,
      protoPayload,
    );
    // 短/JSON 关键字 key（如 "true" / "null"）不能破坏响应里的布尔/空值字面量，且仍需脱敏字符串值和属性名。
    const kwUp = fakeUpstream(() => okBody({ ok: true, count: 1, nil: null, echo: 'true', true: 'val', list: ['true', true, null] }));
    const kw = await setup({ credentials: () => ({ value: 'true' }), up: kwUp });
    const kwPayload = (await kw.get()).payload;
    check(
      'no leak: short JSON-keyword secret ("true") scrubs strings & keys without corrupting booleans/numbers',
      kwPayload.ok === true &&
        kwPayload.quota?.ok === true &&
        kwPayload.quota?.count === 1 &&
        kwPayload.quota?.nil === null &&
        kwPayload.quota?.echo === '[redacted]' &&
        kwPayload.quota?.['[redacted]'] === 'val' &&
        !Object.prototype.hasOwnProperty.call(kwPayload.quota, 'true') &&
        isDeep(kwPayload.quota?.list, ['[redacted]', true, null]),
      kwPayload,
    );

    consoleLines.length = 0;
    const loud = await setup({ config: { apiKey: KEY }, credentials: null });
    await loud.get();
    const inlineWarns = consoleLines.slice();
    check(
      'no leak: the inline-key nudge warns without printing the key',
      isDeep(inlineWarns.map((line) => line.level), ['warn']) && /apiKey/.test(inlineWarns[0].text) && !leaks(inlineWarns[0].text, KEY),
      inlineWarns,
    );
    check(
      'no leak: the key appears in no payload of the whole run',
      !payloadTexts.some((text) => leaks(text, KEY) || leaks(text, ODD)),
      payloadTexts.length + ' payloads checked',
    );
    check(
      'no leak: the key never reaches the console',
      !consoleAll.some((line) => leaks(line.text, KEY) || leaks(line.text, ODD)),
      consoleAll.length + ' console lines checked',
    );
  }
}

(async () => {
  // ---- 全局接管：时钟、网络、控制台（跑完在 finally 里还原） ----
  // 先接管再 import：被测模块在加载期间若有任何网络动作，也会被这里拦下。
  const real = { fetch: globalThis.fetch, now: Date.now, log: console.log, info: console.info, warn: console.warn, error: console.error };
  Date.now = () => now;
  // 没被场景接管的 fetch 一律算测试错误：绝不落到真实网络。
  globalThis.fetch = () => {
    throw new Error('test-host: unexpected fetch (no fake upstream installed)');
  };
  for (const level of ['log', 'info', 'warn', 'error']) {
    console[level] = (...args) => {
      const line = { level, text: args.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join(' ') };
      consoleLines.push(line);
      consoleAll.push(line);
    };
  }
  // 没跑到 summary 就退出（事件循环被抽空等）→ 非零，防假绿。
  process.exitCode = 3;

  try {
    plugin = await import(pathToFileURL(HOST_SOURCE).href);
    await main();
  } catch (error) {
    check('test run completed without an unexpected exception', false, (error && error.stack) || String(error));
  } finally {
    globalThis.fetch = real.fetch;
    Date.now = real.now;
    Object.assign(console, { log: real.log, info: real.info, warn: real.warn, error: real.error });
  }
  process.exitCode = summary() === 0 ? 0 : 1;
})().catch((error) => {
  process.stderr.write(String((error && error.stack) || error) + '\n');
  process.exit(2);
});
