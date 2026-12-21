/**
 * dsh-visor —— Host 半边。
 *
 * 1. GLM Coding Plan 额度代理路由（GET /api/dsh-visor/quota[?force=1]）：
 *    API key 由 DSH 的凭据服务按引用名保管（默认 `ZAI_CODING_CN_API_KEY`，与
 *    `zai-coding-cn` 路由读的是同一条），只在 Host 进程内拼进上游请求头，绝不进入下发
 *    的 payload、日志或错误文本。
 *
 * 2. ZCode 风格的工作流引擎与管理中枢后端（/workflow 命令 + /api/dsh-workflows/* 路由 +
 *    workflow/* 时间线监听 + 运行记录持久化 + SSE 实时推送）：
 *    通过 `ctx.inject(['commands', 'tools'], ...)` 挂载，在没有 `commands`/`tools` 的测试或
 *    最小环境中自动跳过而不影响额度路由。
 *
 * 做法参考了 Everglow28/dsh-glm-quota-dock（MIT），改编说明见 NOTICE.md。
 */
import { createRequire } from 'node:module';
import { applyWorkflows } from './lib/workflows/plugin.js';

const require = createRequire(import.meta.url);
const { version } = require('./package.json');

const TAG = 'dsh-visor';
const DEFAULT_ENDPOINT = 'https://open.bigmodel.cn';
const DEFAULT_API_KEY_REF = 'ZAI_CODING_CN_API_KEY';
const DEFAULT_MIN_INTERVAL_SEC = 60;
const MIN_INTERVAL_SEC = 30;
const REQUEST_TIMEOUT_MS = 20_000;
const ROUTE_PATH = '/api/dsh-visor/quota';
const UPSTREAM_PATH = '/api/monitor/usage/quota/limit';
const MAX_UPSTREAM_MESSAGE = 200;
const REDACTED = '[redacted]';
// 与 DSH 凭据引用名的语法一致（@deepseek-ai/dsh-credentials 的 REF_PATTERN）。
const REF_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const NOOP = () => {};

/**
 * 最小 Standard Schema（`~standard.validate`，零依赖）：加载时校验类型、补默认值；
 * 非法配置返回 issues，Loader 以此让插件加载失败并给出明确信息。
 */
export const Config = {
  '~standard': {
    version: 1,
    vendor: TAG,
    validate: validateConfig,
  },
};

function validateConfig(value) {
  if (value === undefined || value === null) value = {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { issues: [{ message: 'config must be an object', path: [] }] };
  }
  const out = {};
  const issues = [];
  // 缺省（undefined / null）走默认值；给了但不是非空字符串才算非法。
  const optionalText = (key) => {
    const raw = value[key];
    if (raw === undefined || raw === null) return { given: false, text: '' };
    if (typeof raw !== 'string' || raw.trim() === '') {
      issues.push({ message: `${key} must be a non-empty string`, path: [key] });
      return { given: false, text: '' };
    }
    return { given: true, text: raw.trim() };
  };

  const endpoint = optionalText('endpoint');
  if (!endpoint.given) out.endpoint = DEFAULT_ENDPOINT;
  else if (isHttpUrl(endpoint.text)) out.endpoint = endpoint.text.replace(/\/+$/, '');
  else {
    issues.push({
      message: `endpoint must be an http(s) URL (https://, or http:// for localhost only) such as ${DEFAULT_ENDPOINT}`,
      path: ['endpoint'],
    });
  }

  const apiKeyRef = optionalText('apiKeyRef');
  if (!apiKeyRef.given) out.apiKeyRef = DEFAULT_API_KEY_REF;
  else if (REF_NAME.test(apiKeyRef.text)) out.apiKeyRef = apiKeyRef.text;
  else {
    issues.push({
      message: `apiKeyRef must be an environment-variable-style name such as ${DEFAULT_API_KEY_REF}`,
      path: ['apiKeyRef'],
    });
  }

  const apiKey = optionalText('apiKey');
  if (apiKey.given) out.apiKey = apiKey.text;

  const interval = value.minIntervalSec;
  if (interval === undefined || interval === null) out.minIntervalSec = DEFAULT_MIN_INTERVAL_SEC;
  else if (typeof interval !== 'number' || !Number.isFinite(interval) || interval <= 0) {
    issues.push({
      message: `minIntervalSec must be a positive number of seconds (${MIN_INTERVAL_SEC} or more takes effect)`,
      path: ['minIntervalSec'],
    });
  } else {
    out.minIntervalSec = Math.max(MIN_INTERVAL_SEC, interval);
  }

  return issues.length > 0 ? { issues } : { value: out };
}

const LOCAL_HTTP_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function isHttpUrl(text) {
  try {
    const { protocol, hostname } = new URL(text);
    if (protocol === 'https:') return true;
    if (protocol === 'http:') return LOCAL_HTTP_HOSTS.has(hostname.toLowerCase());
    return false;
  } catch {
    return false;
  }
}

/** 声明依赖：排在这两个服务之后激活。 */
export const inject = ['connection', 'credentials'];

/**
 * Host 插件：注册经鉴权的 /api/dsh-visor/quota 精确 Fetch 路由，并在支持时挂载工作流子系统；
 * 返回组合 disposer。connection 服务缺席时 warn 一次、返回安全的 disposer。
 */
export function apply(ctx, config) {
  const validated = validateConfig(config);
  if (validated.issues) {
    throw new Error(`${TAG}: invalid config: ${validated.issues.map((issue) => issue.message).join('; ')}`);
  }
  const settings = validated.value;

  let connection;
  try {
    connection = ctx?.get?.('connection');
  } catch {
    connection = undefined;
  }

  let quotaDispose = NOOP;
  if (typeof connection?.fetch?.register !== 'function') {
    console.warn(`${TAG}: connection service is unavailable; GET ${ROUTE_PATH} is not served (the UI is unaffected)`);
  } else {
    if (settings.apiKey) {
      console.warn(`${TAG}: config.apiKey is set in plain config; prefer a credential reference (apiKeyRef)`);
    }
    // 缓存与去重状态属于这一次 apply：配置变更重启插件时自然清空，不同实例互不串味。
    const state = { cached: null, inflight: null };
    quotaDispose = connection.fetch.register({
      path: ROUTE_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: (request) => serve(ctx, settings, state, request),
    });
  }

  if (typeof ctx?.inject !== 'function') {
    return quotaDispose;
  }

  let wfDispose;
  const wfHandle = ctx.inject(['commands', 'tools'], (wfCtx) => {
    wfDispose = applyWorkflows(wfCtx, {
      version,
      rootCtx: ctx,
      connectionFallback: connection,
    });
  });

  return () => {
    let quotaResult;
    let wfResult;
    try {
      if (typeof quotaDispose === 'function') quotaResult = quotaDispose();
      else if (typeof quotaDispose?.dispose === 'function') quotaResult = quotaDispose.dispose();
    } catch { /* ignore */ }
    try {
      if (typeof wfHandle === 'function') wfResult = wfHandle();
      else if (typeof wfHandle?.dispose === 'function') wfResult = wfHandle.dispose();
      else if (typeof wfDispose === 'function') wfResult = wfDispose();
    } catch { /* ignore */ }
    if (quotaResult && typeof quotaResult.then === 'function' || wfResult && typeof wfResult.then === 'function') {
      return Promise.allSettled([quotaResult, wfResult]);
    }
    return undefined;
  };
}

/** 路由处理：任何情况下都是 HTTP 200 的 JSON（内部异常也不例外）。 */
async function serve(ctx, settings, state, request) {
  let payload;
  try {
    payload = await getQuota(ctx, settings, state, wantsForce(request));
  } catch (error) {
    payload = {
      ok: false,
      configured: true,
      error: redact(`internal error: ${describe(error)}`, settings.apiKey),
      fetchedAt: Date.now(),
    };
  }
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function wantsForce(request) {
  try {
    return new URL(request.url).searchParams.get('force') === '1';
  } catch {
    return false;
  }
}

// 带最小间隔的缓存读取：缓存足够新直接返回；force 跳过新鲜度判断；
// 并发请求共享同一个进行中的刷新（inflight 去重）。
function getQuota(ctx, settings, state, force) {
  const fresh = state.cached !== null && Date.now() - state.cached.fetchedAt < settings.minIntervalSec * 1000;
  if (fresh && !force) return Promise.resolve({ ...state.cached, cached: true });
  if (state.inflight === null) {
    state.inflight = refresh(ctx, settings, state).finally(() => {
      state.inflight = null;
    });
  }
  return state.inflight;
}

// 刷新一次：先解析 key（失败 = 未配置，configured:false），再打上游。
// 上游失败时已有缓存就降级为 stale 数据，没有缓存就整体失败。
async function refresh(ctx, settings, state) {
  let key;
  try {
    key = await resolveKey(ctx, settings);
  } catch (error) {
    return { ok: false, configured: false, error: describe(error), fetchedAt: Date.now() };
  }
  try {
    const quota = await fetchQuota(settings.endpoint, key);
    const payload = { ok: true, configured: true, quota, fetchedAt: Date.now(), cached: false };
    state.cached = payload;
    return payload;
  } catch (error) {
    const message = clip(redact(describe(error), key));
    if (state.cached !== null) return { ...state.cached, cached: true, stale: true, lastError: message };
    return { ok: false, configured: true, error: message, fetchedAt: Date.now() };
  }
}

// 解析上游鉴权 key：优先 config.apiKey（内联兜底），否则按引用名问凭据服务。
// key 只留在这一次刷新的调用栈里，不进 state。
async function resolveKey(ctx, settings) {
  if (settings.apiKey) return settings.apiKey;
  const credentials = ctx.get('credentials');
  if (typeof credentials?.resolve !== 'function') throw new Error('credentials service is unavailable');
  const ref = settings.apiKeyRef;
  let resolved;
  try {
    resolved = await credentials.resolve(ref);
  } catch (error) {
    throw new Error(`credential "${ref}" could not be resolved: ${describe(error)}`);
  }
  const value = typeof resolved?.value === 'string' ? resolved.value.trim() : '';
  if (value === '') throw new Error(`credential "${ref}" is not configured`);
  return value;
}

// 上游：GET {endpoint}/api/monitor/usage/quota/limit，Authorization 为裸 key（不加 Bearer），
// 响应 { code: 200, success: true, data: ... }。错误文本的脱敏与截断统一在 refresh 的 catch 里做。
async function fetchQuota(endpoint, key) {
  const fail = (text) => new Error(text);
  let response;
  try {
    response = await fetch(endpoint + UPSTREAM_PATH, {
      headers: { Authorization: key, accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw fail(`upstream request failed: ${describe(error?.cause ?? error)}`);
  }
  if (!response.ok) throw fail(`upstream HTTP ${response.status}`);
  let body;
  try {
    body = await response.json();
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw fail(`upstream request failed: ${describe(error)}`);
    }
    throw fail('upstream returned a non-JSON body');
  }
  const object = body !== null && typeof body === 'object';
  if (!object || body.code !== 200 || body.success === false) {
    const code = object && body.code !== undefined ? String(body.code) : '?';
    const msg = object && typeof body.msg === 'string' ? body.msg : 'unknown';
    throw fail(`upstream error ${code}: ${msg}`);
  }
  return scrubJson(body.data ?? null, key);
}

// 脱敏：上游若把 key 回显进 data（不该发生，但 key 不出 Host 是硬约束），
// 递归遍历对象自身属性名与字符串值并替换为 [redacted]；不破坏 JSON 布尔/数字字面量，
// 同时保持 __proto__ 自有属性安全并防范循环引用。
function scrubJson(value, key) {
  if (value === null || value === undefined) return null;
  if (typeof key !== 'string' || key === '') return value;
  const escaped = JSON.stringify(key).slice(1, -1);
  const scrubText = (text) => {
    let out = text.split(key).join(REDACTED);
    if (escaped && escaped !== key) out = out.split(escaped).join(REDACTED);
    return out;
  };
  const seen = new WeakMap();
  const walk = (node) => {
    if (typeof node === 'string') return scrubText(node);
    if (node === null || typeof node !== 'object') return node;
    if (seen.has(node)) return seen.get(node);
    if (Array.isArray(node)) {
      const out = [];
      seen.set(node, out);
      for (let i = 0; i < node.length; i += 1) out.push(walk(node[i]));
      return out;
    }
    const out = {};
    seen.set(node, out);
    for (const ownKey of Object.keys(node)) {
      const cleanKey = scrubText(ownKey);
      Object.defineProperty(out, cleanKey, {
        value: walk(node[ownKey]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  };
  return walk(value);
}

function redact(text, secret) {
  return secret && text ? text.split(secret).join(REDACTED) : text;
}

function clip(text) {
  return text.length > MAX_UPSTREAM_MESSAGE ? text.slice(0, MAX_UPSTREAM_MESSAGE) + '…' : text;
}

// 错误 → 一行文本。非普通 Error 带上类名（TimeoutError: …）；
// Node 的连接失败是 message 为空的 AggregateError，真正的原因在 errors[0]。
function describe(error) {
  if (error === undefined || error === null) return 'unknown error';
  if (typeof error !== 'object') return String(error);
  const message = typeof error.message === 'string' ? error.message : '';
  if (message === '' && Array.isArray(error.errors) && error.errors.length > 0) return describe(error.errors[0]);
  const name = typeof error.name === 'string' && error.name !== 'Error' ? `${error.name}: ` : '';
  return name + (message || String(error));
}
