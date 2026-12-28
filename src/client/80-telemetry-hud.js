
      // ------------------------------------------------------------------
      // 输入框下方 TPS / 花费 / 缓存 / 上下文 HUD（conversation.composer.dock）
      // ------------------------------------------------------------------

      const RECENT_TPS_STEPS = 20;
      const CONTEXT_WARN_PERCENT = 50;
      const CONTEXT_DANGER_PERCENT = 70;
      const USD_CNY = 7.2;
      const usdPrice = (input, hit, output) => ({
        input: Number((input * USD_CNY).toFixed(4)),
        hit: Number((hit * USD_CNY).toFixed(4)),
        output: Number((output * USD_CNY).toFixed(4)),
        usd: { input, hit, output },
      });
      // DeepSeek 官方人民币价目（元/百万 token，空闲价；高峰翻倍），其余内置模型按公开美元挂牌价 × usdCny 折算（默认 7.2，可在 Visor 设置调整/覆盖）。
      const TPS_PRICES = {
        'deepseek-flash': { input: 1, hit: 0.02, output: 4, deepseek: true },
        'deepseek-v4-pro': { input: 4.5, hit: 0.15, output: 13.5, deepseek: true },
        'glm-5.3': usdPrice(1.4, 0.26, 4.4),
        'glm-5.3-flash': usdPrice(0.15, 0.03, 0.5),
        'glm-5.3-flashx': usdPrice(0.37, 0.075, 1.25),
        'glm-5.4': usdPrice(1.4, 0.26, 4.4),
        'glm-5.2': usdPrice(1.4, 0.26, 4.4),
        'glm-5.1': usdPrice(1.4, 0.26, 4.4),
        'glm-5': usdPrice(1, 0.2, 3.2),
        'glm-5-turbo': usdPrice(1.2, 0.24, 4),
        'glm-4.7': usdPrice(0.6, 0.11, 2.2),
        'glm-4.7-flashx': usdPrice(0.07, 0.01, 0.4),
        'mimo-v2.6-pro': usdPrice(0.435, 0.0036, 0.87),
        'mimo-v2.6-pro-ultraspeed': usdPrice(4.35, 0.036, 8.7),
        'mimo-v2.6-flash': usdPrice(0.14, 0.0028, 0.28),
        'gpt-5': usdPrice(1.25, 0.125, 10),
        'gpt-4.1': usdPrice(2, 0.5, 8),
        'o3': usdPrice(2, 0.5, 8),
        'claude-sonnet-4': usdPrice(3, 0.3, 15),
        'claude-opus-4': usdPrice(15, 1.5, 75),
        'gemini-2.5-pro': usdPrice(1.25, 0.3125, 10),
        'gemini-2.5-flash': usdPrice(0.3, 0.075, 2.5),
        'qwen3.8-max': usdPrice(1.5, 0.15, 4.5),
        'qwen3.8-flash': usdPrice(0.15, 0.016, 0.47),
        'kimi-k3': usdPrice(2, 0.2, 10),
        'kimi-k2.6': usdPrice(0.95, 0.16, 4),
        'minimax-m3': usdPrice(0.3, 0.03, 1.2),
        'minimax-m2.7': usdPrice(0.3, 0.03, 1.2),
      };
      const TPS_MODEL_ALIASES = {
        'deepseek-v4-flash': 'deepseek-flash',
        'deepseek-v4-flash-vision-exp': 'deepseek-flash',
        'deepseek-v4.1-flash': 'deepseek-flash',
        'deepseek-v4.1-flash-1017': 'deepseek-flash',
        'deepseek-v4.1-flash-1214': 'deepseek-flash',
        'deepseek-v4-pro-0813': 'deepseek-v4-pro',
        'claude-sonnet-4-0': 'claude-sonnet-4',
        'claude-opus-4-0': 'claude-opus-4',
      };

      function normalizeModel(model) {
        return String(model).trim().toLowerCase().replace(/^.*\//, '');
      }

      function canonicalModel(model) {
        const key = normalizeModel(model);
        return TPS_MODEL_ALIASES[key] ?? key;
      }

      function parseCustomPrices(text) {
        const map = {};
        if (typeof text !== 'string' || !text.trim()) return map;
        for (const rawLine of text.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line || line.startsWith('#')) continue;
          const eq = line.indexOf('=');
          if (eq <= 0) continue;
          const key = normalizeModel(line.slice(0, eq));
          if (!key) continue;
          const rhs = line.slice(eq + 1).trim();
          const isUsd = /\busd$/i.test(rhs);
          const nums = rhs.replace(/\s*(?:usd|cny)$/i, '').split(',').map((s) => Number(s.trim()));
          if (nums.length !== 3 || nums.some((n) => !Number.isFinite(n) || n < 0)) continue;
          map[key] = isUsd
            ? { input: nums[0], hit: nums[1], output: nums[2], isUsd: true, custom: true }
            : { input: nums[0], hit: nums[1], output: nums[2], isUsd: false, custom: true };
        }
        return map;
      }

      /** DeepSeek 官方高峰时段（UTC 周一至周五 01–04、06–10）。 */
      function isDeepSeekPeak(date = new Date()) {
        const day = date.getUTCDay();
        if (day === 0 || day === 6) return false;
        const hour = date.getUTCHours();
        return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
      }

      function priceFor(model, peak = false, options) {
        if (!model) return null;
        const fx = options && Number.isFinite(options.usdCny) && options.usdCny > 0 ? options.usdCny : USD_CNY;
        const rawKey = normalizeModel(model);
        const canonKey = TPS_MODEL_ALIASES[rawKey] ?? rawKey;
        const customMap = options && options.customPrices
          ? (typeof options.customPrices === 'string' ? parseCustomPrices(options.customPrices) : options.customPrices)
          : null;
        const custom = customMap ? (customMap[rawKey] ?? customMap[canonKey]) : null;
        if (custom) {
          const mult = custom.isUsd ? fx : 1;
          return {
            input: Number((custom.input * mult).toFixed(4)),
            hit: Number((custom.hit * mult).toFixed(4)),
            output: Number((custom.output * mult).toFixed(4)),
            deepseek: false,
            peakApplied: false,
            custom: true,
          };
        }
        const base = TPS_PRICES[canonKey];
        if (!base) return null;
        if (base.usd) {
          return {
            input: Number((base.usd.input * fx).toFixed(4)),
            hit: Number((base.usd.hit * fx).toFixed(4)),
            output: Number((base.usd.output * fx).toFixed(4)),
            deepseek: false,
            peakApplied: false,
          };
        }
        const factor = base.deepseek && peak ? 2 : 1;
        return {
          input: base.input * factor,
          hit: base.hit * factor,
          output: base.output * factor,
          deepseek: Boolean(base.deepseek),
          peakApplied: factor === 2,
        };
      }

      function computeCost(usage, rate) {
        if (!usage || !rate) return null;
        const inputTokens = (usage.uncachedInputTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
        return (
          inputTokens * rate.input
          + (usage.cacheReadTokens ?? 0) * rate.hit
          + (usage.outputTokens ?? 0) * rate.output
        ) / 1_000_000;
      }

      function cacheHitPercent(usage) {
        if (!usage) return null;
        const billed = (usage.uncachedInputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
        if (!(billed > 0)) return null;
        const percent = Math.min(100, Math.max(0, (usage.cacheReadTokens ?? 0) / billed * 100));
        return Math.round(percent * 10) / 10;
      }

      function cacheTier(percent, settings) {
        const good = settings && Number.isFinite(settings.cacheGood) ? settings.cacheGood : 95;
        const warn = settings && Number.isFinite(settings.cacheWarn) ? settings.cacheWarn : 85;
        if (percent >= good) return 'green';
        if (percent >= warn) return 'amber';
        return 'red';
      }

      /** 与原生 ContextMeter 同口径（优先 projectedTokens，其次 pressureTokens，四舍五入百分比）。 */
      function contextUsagePercent(pressure) {
        if (!pressure) return null;
        const used = pressure.projectedTokens ?? pressure.pressureTokens;
        const capacity = pressure.contextWindow;
        if (typeof used !== 'number' || typeof capacity !== 'number' || !(capacity > 0)) return null;
        return Math.min(100, Math.round(used / capacity * 100));
      }

      function contextTier(percent, settings) {
        if (percent === null || percent === undefined) return null;
        const warn = settings && Number.isFinite(settings.ctxWarn) ? settings.ctxWarn : CONTEXT_WARN_PERCENT;
        const danger = settings && Number.isFinite(settings.ctxDanger) ? settings.ctxDanger : CONTEXT_DANGER_PERCENT;
        if (percent >= danger) return 'red';
        if (percent > warn) return 'amber';
        return 'green';
      }

      function tpsTier(value, settings) {
        const ultraThreshold = settings && Number.isFinite(settings.tpsUltra) ? settings.tpsUltra : 300;
        if (value > ultraThreshold) return 'ultra';
        if (value >= 250) return 'violet';
        if (value >= 180) return 'blue';
        if (value >= 120) return 'green';
        if (value >= 70) return 'amber';
        return 'red';
      }

      function formatTpsNumber(value) {
        const clamped = Math.max(0, value);
        return clamped >= 10 ? Math.round(clamped) : Math.round(clamped * 10) / 10;
      }

      const emptyRolling = () => ({ lastTokens: null, lastMs: null, lastSteps: null, records: [] });
      const rollingCache = new Map();

      function advanceRollingState(state, stats, maxSamples = RECENT_TPS_STEPS) {
        const base = state ?? emptyRolling();
        if (!stats) return base;
        const cap = Number.isFinite(maxSamples) && maxSamples >= 1 ? Math.round(maxSamples) : RECENT_TPS_STEPS;
        const tokens = stats.decodeTokens ?? 0;
        const ms = stats.decodeMs ?? 0;
        const steps = stats.steps ?? 0;
        if (base.lastTokens === null || base.lastMs === null || base.lastSteps === null) {
          return { ...base, lastTokens: tokens, lastMs: ms, lastSteps: steps };
        }
        const same = tokens === base.lastTokens && ms === base.lastMs && steps === base.lastSteps;
        if (same) return base;
        if (tokens > base.lastTokens && ms > base.lastMs) {
          const record = {
            tokens: tokens - base.lastTokens,
            ms: ms - base.lastMs,
            steps: Math.max(1, steps - base.lastSteps),
          };
          return {
            lastTokens: tokens,
            lastMs: ms,
            lastSteps: steps,
            records: [...base.records, record].slice(-cap),
          };
        }
        if (tokens < base.lastTokens || ms < base.lastMs) {
          return { lastTokens: tokens, lastMs: ms, lastSteps: steps, records: [] };
        }
        return { ...base, lastTokens: tokens, lastMs: ms, lastSteps: steps };
      }

      function rollingFromState(state) {
        const records = state?.records ?? [];
        if (records.length === 0) return null;
        let tokens = 0;
        let ms = 0;
        let steps = 0;
        for (const record of records) {
          tokens += record.tokens;
          ms += record.ms;
          steps += record.steps;
        }
        if (!(ms > 0)) return null;
        return { tps: tokens / (ms / 1000), steps, samples: records.length, tokens, ms };
      }

      const ROLLING_KEY_PREFIX = PLUGIN_ID + ':rolling:v1:';
      const LEDGER_KEY_PREFIX = PLUGIN_ID + ':ledger:v1:';
      const DAILY_KEY = PLUGIN_ID + ':daily:v1';
      const MAX_ROLLING_SESSIONS = 60;
      const MAX_DAILY_DAYS = 31;
      const MAX_SPARK_POINTS = 20;
      let lastRollingTs = 0;

      const storageSyncSource = createRevisionSource();

      function rollingKey(sessionId) {
        return ROLLING_KEY_PREFIX + sessionId;
      }

      function parseRollingRaw(raw) {
        if (!raw) return null;
        try {
          const saved = JSON.parse(raw);
          if (
            saved && Array.isArray(saved.records)
            && saved.records.every((record) =>
              record && Number.isFinite(record.tokens) && record.tokens >= 0
              && Number.isFinite(record.ms) && record.ms >= 0
              && Number.isFinite(record.steps) && record.steps >= 0)
          ) {
            return { ...emptyRolling(), ...saved };
          }
        } catch (error) { /* ignore malformed rolling entry */ }
        return null;
      }

      function peekRolling(sessionId) {
        if (!sessionId) return emptyRolling();
        const cached = rollingCache.get(sessionId);
        if (cached) return cached;
        try {
          const raw = window.localStorage.getItem(rollingKey(sessionId))
            ?? window.localStorage.getItem('dsh-tps-aurora:rolling:v1:' + sessionId);
          const parsed = parseRollingRaw(raw);
          if (parsed) return parsed;
        } catch (error) { /* localStorage 不可用时退回空态 */ }
        return emptyRolling();
      }

      function touchRollingCache(sessionId, state) {
        if (rollingCache.has(sessionId)) rollingCache.delete(sessionId);
        rollingCache.set(sessionId, state);
        while (rollingCache.size > MAX_ROLLING_SESSIONS) {
          const oldest = rollingCache.keys().next().value;
          if (oldest === undefined) break;
          rollingCache.delete(oldest);
        }
      }

      function prunePrefixedStorage(prefix, keepKey, cacheMap) {
        try {
          const storage = window.localStorage;
          if (!storage || typeof storage.length !== 'number') return;
          const entries = [];
          for (let i = 0; i < storage.length; i += 1) {
            const k = storage.key(i);
            if (typeof k === 'string' && k.startsWith(prefix)) {
              let ts = 0;
              try {
                const parsed = JSON.parse(storage.getItem(k) || '');
                if (parsed && Number.isFinite(parsed.updatedAt)) ts = parsed.updatedAt;
              } catch (error) { /* treat corrupt entry as oldest */ }
              entries.push({ key: k, ts });
            }
          }
          if (entries.length <= MAX_ROLLING_SESSIONS) return;
          entries.sort((a, b) => a.ts - b.ts);
          let excess = entries.length - MAX_ROLLING_SESSIONS;
          for (const entry of entries) {
            if (excess <= 0) break;
            if (entry.key === keepKey) continue;
            storage.removeItem(entry.key);
            if (cacheMap) cacheMap.delete(entry.key.slice(prefix.length));
            excess -= 1;
          }
        } catch (error) { /* 存储不可用时静默 */ }
      }

      function loadRolling(sessionId) {
        const cached = rollingCache.get(sessionId);
        if (cached) return cached;
        const state = peekRolling(sessionId);
        touchRollingCache(sessionId, state);
        return state;
      }

      function observeRolling(sessionId, stats, maxSamples) {
        if (!sessionId) return emptyRolling();
        const previous = loadRolling(sessionId);
        const next = advanceRollingState(previous, stats, maxSamples);
        if (next !== previous) {
          lastRollingTs = Math.max(Date.now(), lastRollingTs + 1);
          const stamped = { ...next, updatedAt: lastRollingTs };
          touchRollingCache(sessionId, stamped);
          const key = rollingKey(sessionId);
          try {
            window.localStorage.setItem(key, JSON.stringify(stamped));
            prunePrefixedStorage(ROLLING_KEY_PREFIX, key, rollingCache);
          } catch (error) { /* 存储配额满时静默 */ }
          return stamped;
        }
        return next;
      }

      // ---- Segmented session cost ledger + daily totals + sparkline ----
      const ledgerCache = new Map();
      const emptyLedger = () => ({ last: null, costCny: 0, hasPriced: false, unpricedTokens: 0, lastTtftMs: null, lastTtftSteps: null, spark: [] });
      const dateKeyOf = (date = new Date()) => {
        const y = date.getFullYear();
        const m = String(date.getMonth() + 1).padStart(2, '0');
        const d = String(date.getDate()).padStart(2, '0');
        return y + '-' + m + '-' + d;
      };

      function peekLedger(sessionId) {
        if (!sessionId) return emptyLedger();
        const cached = ledgerCache.get(sessionId);
        if (cached) return cached;
        try {
          const raw = window.localStorage.getItem(LEDGER_KEY_PREFIX + sessionId);
          if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object') return { ...emptyLedger(), ...parsed, spark: Array.isArray(parsed.spark) ? parsed.spark : [] };
          }
        } catch (error) { /* ignore */ }
        return emptyLedger();
      }

      function advanceLedgerState(state, usage, stats, modelName, peak, options) {
        const base = state ?? emptyLedger();
        if (!usage) return base;
        const u = {
          uncached: Math.max(0, usage.uncachedInputTokens ?? 0),
          read: Math.max(0, usage.cacheReadTokens ?? 0),
          write: Math.max(0, usage.cacheWriteTokens ?? 0),
          output: Math.max(0, usage.outputTokens ?? 0),
        };
        const total = u.uncached + u.read + u.write + u.output;
        if (total === 0) return base;
        const prev = base.last;
        const reset = prev && (u.uncached < prev.uncached || u.read < prev.read || u.write < prev.write || u.output < prev.output);
        const delta = (!prev || reset)
          ? u
          : {
              uncached: u.uncached - prev.uncached,
              read: u.read - prev.read,
              write: u.write - prev.write,
              output: u.output - prev.output,
            };
        const deltaTotal = delta.uncached + delta.read + delta.write + delta.output;
        const ttftSteps = stats && typeof stats.ttftSteps === 'number' ? stats.ttftSteps : null;
        const ttftMs = stats && typeof stats.ttftMs === 'number' ? stats.ttftMs : null;
        const ttftChanged = ttftSteps !== null && ttftSteps !== base.lastTtftSteps;
        if (prev && !reset && deltaTotal === 0 && !ttftChanged) return base;

        const rate = modelName ? priceFor(modelName, peak, options) : null;
        const deltaCost = rate ? computeCost({
          uncachedInputTokens: delta.uncached,
          cacheReadTokens: delta.read,
          cacheWriteTokens: delta.write,
          outputTokens: delta.output,
        }, rate) : null;

        let spark = base.spark;
        if (stats && ttftChanged && ttftSteps > (base.lastTtftSteps ?? 0) && ttftMs !== null && ttftMs >= (base.lastTtftMs ?? 0)) {
          const dSteps = ttftSteps - (base.lastTtftSteps ?? 0);
          const dTtft = (ttftMs - (base.lastTtftMs ?? 0)) / Math.max(1, dSteps);
          const cachePct = cacheHitPercent({ uncachedInputTokens: delta.uncached, cacheReadTokens: delta.read, cacheWriteTokens: delta.write });
          const nextPt = { ttftMs: Math.round(dTtft), cachePct, ts: Date.now() };
          spark = [...spark, nextPt].slice(-MAX_SPARK_POINTS);
        }

        const startCost = reset ? 0 : base.costCny;
        const startHasPriced = reset ? false : base.hasPriced;
        const startUnpriced = reset ? 0 : base.unpricedTokens;
        return {
          last: u,
          costCny: startCost + (deltaCost ?? 0),
          hasPriced: startHasPriced || deltaCost !== null,
          unpricedTokens: startUnpriced + (deltaCost === null ? deltaTotal : 0),
          lastTtftMs: ttftMs,
          lastTtftSteps: ttftSteps,
          spark,
          deltaCost: deltaCost ?? 0,
          deltaTokens: reset ? 0 : deltaTotal,
          updatedAt: Date.now(),
        };
      }

      function addDailyDelta(costCny, tokens) {
        if (!(tokens > 0) && !(costCny > 0)) return;
        try {
          const raw = window.localStorage.getItem(DAILY_KEY);
          const map = raw ? JSON.parse(raw) : {};
          const clean = map && typeof map === 'object' && !Array.isArray(map) ? map : {};
          const today = dateKeyOf();
          const cur = clean[today] && typeof clean[today] === 'object' ? clean[today] : { costCny: 0, tokens: 0 };
          clean[today] = {
            costCny: (Number(cur.costCny) || 0) + (Number.isFinite(costCny) ? costCny : 0),
            tokens: (Number(cur.tokens) || 0) + (Number.isFinite(tokens) ? tokens : 0),
            updatedAt: Date.now(),
          };
          const keys = Object.keys(clean).sort();
          while (keys.length > MAX_DAILY_DAYS) delete clean[keys.shift()];
          window.localStorage.setItem(DAILY_KEY, JSON.stringify(clean));
        } catch (error) { /* ignore */ }
      }

      function readDailyTotals() {
        try {
          const raw = window.localStorage.getItem(DAILY_KEY);
          const map = raw ? JSON.parse(raw) : {};
          if (!map || typeof map !== 'object') return { todayCost: 0, weekCost: 0, todayTokens: 0, weekTokens: 0 };
          const now = new Date();
          const todayKey = dateKeyOf(now);
          const todayEntry = map[todayKey] || {};
          let weekCost = 0;
          let weekTokens = 0;
          for (let i = 0; i < 7; i += 1) {
            const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
            const e = map[dateKeyOf(d)];
            if (e && typeof e === 'object') {
              weekCost += Number(e.costCny) || 0;
              weekTokens += Number(e.tokens) || 0;
            }
          }
          return {
            todayCost: Number(todayEntry.costCny) || 0,
            todayTokens: Number(todayEntry.tokens) || 0,
            weekCost,
            weekTokens,
          };
        } catch (error) {
          return { todayCost: 0, weekCost: 0, todayTokens: 0, weekTokens: 0 };
        }
      }

      function observeLedger(sessionId, usage, stats, modelName, peak, options) {
        if (!sessionId || !usage) return emptyLedger();
        const prev = peekLedger(sessionId);
        const isSeed = prev.last === null;
        const next = advanceLedgerState(prev, usage, stats, modelName, peak, options);
        if (next !== prev) {
          const { deltaCost, deltaTokens, ...persisted } = next;
          if (ledgerCache.has(sessionId)) ledgerCache.delete(sessionId);
          ledgerCache.set(sessionId, persisted);
          while (ledgerCache.size > MAX_ROLLING_SESSIONS) {
            const oldest = ledgerCache.keys().next().value;
            if (oldest === undefined) break;
            ledgerCache.delete(oldest);
          }
          const key = LEDGER_KEY_PREFIX + sessionId;
          try {
            window.localStorage.setItem(key, JSON.stringify(persisted));
            prunePrefixedStorage(LEDGER_KEY_PREFIX, key, ledgerCache);
          } catch (error) { /* ignore */ }
          // Skip adding historical session totals on initial seed so opening an old chat does not spike "today".
          if (!isSeed && (deltaCost > 0 || deltaTokens > 0)) addDailyDelta(deltaCost, deltaTokens);
          return persisted;
        }
        return prev;
      }

      function detectAnomalies({ stats, usage, ledger, t }) {
        const out = [];
        if (usage && stats && stats.steps >= 3) {
          const billed = (usage.uncachedInputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
          const pct = cacheHitPercent(usage);
          if (billed >= 50_000 && pct !== null && pct < 50) {
            out.push({ kind: 'cache-drop', text: t('tps.anomaly.cacheDrop', { percent: formatPercent(pct) }) });
          }
        }
        if (stats && stats.ttftSteps >= 3 && stats.ttftMs > 0 && ledger && Array.isArray(ledger.spark) && ledger.spark.length > 0) {
          const avgTtft = stats.ttftMs / stats.ttftSteps;
          const latestTtft = ledger.spark[ledger.spark.length - 1]?.ttftMs ?? 0;
          if (latestTtft > 3000 && latestTtft > avgTtft * 2.5) {
            out.push({ kind: 'ttft-spike', text: t('tps.anomaly.ttftSpike', { value: formatStatDuration(latestTtft, t) }) });
          }
        }
        return out;
      }

      function installStorageSync() {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {};
        const onStorage = (event) => {
          const key = event && event.key;
          if (!key) return;
          if (key === VISOR_SETTINGS_KEY) {
            visorSettingsStore.reloadFromStorage();
          } else if (key === WF_PINS_KEY) {
            wfPinsStore.reloadFromStorage();
          } else if (key.startsWith(ROLLING_KEY_PREFIX)) {
            rollingCache.delete(key.slice(ROLLING_KEY_PREFIX.length));
            storageSyncSource.bump();
          } else if (key.startsWith(LEDGER_KEY_PREFIX)) {
            ledgerCache.delete(key.slice(LEDGER_KEY_PREFIX.length));
            storageSyncSource.bump();
          } else if (key === DAILY_KEY) {
            storageSyncSource.bump();
          }
        };
        window.addEventListener('storage', onStorage);
        return () => window.removeEventListener('storage', onStorage);
      }

      function formatPercent(value) {
        const rounded = Math.round(value * 10) / 10;
        return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
      }

      function formatCompact(value) {
        const scaled = (candidate) => (candidate >= 100 ? String(Math.round(candidate)) : String(Math.round(candidate * 10) / 10));
        if (value < 1_000) return String(value);
        if (value < 1_000_000) return scaled(value / 1_000) + 'K';
        return scaled(value / 1_000_000) + 'M';
      }

      function formatCny(value) {
        if (!Number.isFinite(value) || value <= 0) return '¥0.00';
        if (value >= 1) return '¥' + value.toFixed(2);
        if (value >= 0.01) return '¥' + value.toFixed(3);
        return '¥' + value.toFixed(4);
      }

      function formatMoney(cnyValue, settings) {
        if (settings && settings.currency === 'USD') {
          const fx = Number.isFinite(settings.usdCny) && settings.usdCny > 0 ? settings.usdCny : USD_CNY;
          const usd = cnyValue / fx;
          if (!Number.isFinite(usd) || usd <= 0) return '$0.00';
          if (usd >= 1) return '$' + usd.toFixed(2);
          if (usd >= 0.01) return '$' + usd.toFixed(3);
          return '$' + usd.toFixed(4);
        }
        return formatCny(cnyValue);
      }

      function formatRate(value) {
        return String(Number(value.toFixed(2)));
      }

      function formatExact(value) {
        const num = Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
        return num.toLocaleString('en-US');
      }

      function formatStatDuration(ms, t) {
        if (!Number.isFinite(ms) || ms < 0) return '—';
        const sec = ms / 1000;
        const tenths = Math.round(sec * 10);
        if (tenths < 600) {
          const rounded = sec > 0 && tenths === 0 ? '<0.1' : String(tenths / 10);
          return t('tps.dialog.durationSec', { seconds: rounded });
        }
        const whole = Math.round(sec);
        if (whole < 3600) {
          return t('tps.dialog.durationMin', { minutes: Math.floor(whole / 60), seconds: whole % 60 });
        }
        return t('tps.dialog.durationHour', { hours: Math.floor(whole / 3600), minutes: Math.floor((whole % 3600) / 60) });
      }

      function tierStyle(tier) {
        return { '--dsc-tps-c': 'var(--dsc-tps-' + (tier === 'ultra' ? 'violet' : tier) + ')' };
      }

      function Sparkline({ records, tier, t }) {
        const points = useMemo(() => {
          if (!Array.isArray(records)) return [];
          return records
            .filter((r) => r && r.ms > 0 && r.tokens > 0)
            .map((r) => formatTpsNumber(r.tokens / (r.ms / 1000)));
        }, [records]);
        if (points.length < 2) return null;
        const w = 180;
        const ht = 28;
        const min = Math.min(...points);
        const max = Math.max(...points);
        const span = Math.max(1, max - min);
        const coords = points.map((v, i) => [
          Number(((i / (points.length - 1)) * w).toFixed(1)),
          Number((ht - 3 - ((v - min) / span) * (ht - 6)).toFixed(1)),
        ]);
        const linePath = coords.map((p, i) => (i === 0 ? 'M' : 'L') + p[0] + ',' + p[1]).join(' ');
        const areaPath = linePath + ' L' + w + ',' + ht + ' L0,' + ht + ' Z';
        const last = coords[coords.length - 1];
        return h(
          'div',
          { className: 'dsc-tps-sparkbox', style: tierStyle(tier || 'green') },
          h(
            'div',
            { className: 'dsc-tps-sparkhead' },
            h('span', null, t('tps.dialog.sparkTitle')),
            h('span', null, t('tps.dialog.sparkRange', { min, max })),
          ),
          h(
            'svg',
            { className: 'dsc-tps-sparksvg', viewBox: '0 0 ' + w + ' ' + ht, preserveAspectRatio: 'none', 'aria-hidden': 'true' },
            h('path', { className: 'dsc-tps-sparkarea', d: areaPath }),
            h('path', { className: 'dsc-tps-sparkline', d: linePath }),
            h('circle', { className: 'dsc-tps-sparkdot', cx: last[0], cy: last[1], r: 2.3 }),
          ),
        );
      }

      function GaugeIcon() {
        return h(
          'svg',
          { className: 'dsc-tps-icon', viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', 'aria-hidden': 'true' },
          h('path', { d: 'M2.5 10.6a5.7 5.7 0 1 1 11 0', stroke: 'currentColor', strokeWidth: 1.35, strokeLinecap: 'round' }),
          h('path', { d: 'M8 9.3 10.9 5.5', stroke: 'currentColor', strokeWidth: 1.45, strokeLinecap: 'round' }),
          h('circle', { cx: 8, cy: 9.3, r: 1.15, fill: 'currentColor' }),
        );
      }

      function DatabaseIcon() {
        return h(
          'svg',
          { className: 'dsc-tps-icon', viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', 'aria-hidden': 'true' },
          h('ellipse', { cx: 8, cy: 3.8, rx: 4.5, ry: 1.9, stroke: 'currentColor', strokeWidth: 1.25 }),
          h('path', { d: 'M3.5 3.8v4.1c0 1.1 2 1.9 4.5 1.9s4.5-.8 4.5-1.9V3.8', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round' }),
          h('path', { d: 'M3.5 7.9v4.1c0 1.1 2 1.9 4.5 1.9s4.5-.8 4.5-1.9V7.9', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round' }),
        );
      }

      function ActivityHud(props) {
        const visorSettings = useVisorSettings();
        const storageRev = useSyncExternalStore(storageSyncSource.subscribe, storageSyncSource.getSnapshot);
        void storageRev;
        const useProjection = props.useProjection;
        const t = useMemo(() => makeT(props.t, props.lang), [props.t, props.lang]);
        const perfStore = props.performanceUsage;
        const performanceMode = useSyncExternalStore(perfStore.subscribe, perfStore.getSnapshot);
        const stats = useProjection('sessionStats');
        const usage = useProjection('tokenUsage');
        const selection = useProjection('modelSelection');
        const pressure = useProjection('contextPressure');
        const compact = performanceMode === 'compact';
        const hudEnabled = visorSettings.modules.hud !== false;

        const [open, setOpen] = useState(false);
        const openRef = useRef(false);
        openRef.current = open;
        const anchorRef = useRef(null);
        const rootRef = useRef(null);
        const close = useCallback(() => setOpen(false), []);
        useEffect(() => (props.popoverCoord ? props.popoverCoord.register(close) : undefined), [props.popoverCoord, close]);
        const toggle = useCallback(() => {
          if (openRef.current) {
            setOpen(false);
          } else {
            if (props.popoverCoord) props.popoverCoord.opened(close);
            setOpen(true);
          }
        }, [props.popoverCoord, close]);

        const model = selection?.lastUsed ?? selection?.next ?? null;
        const modelName = model?.model ?? t('tps.session.nomodel');
        const peak = isDeepSeekPeak();
        const priceOpts = useMemo(() => ({ usdCny: visorSettings.usdCny, customPrices: visorSettings.customPrices }), [visorSettings.usdCny, visorSettings.customPrices]);

        const hasStats = hudEnabled && Boolean(stats && stats.steps > 0);
        const [, setRollingTick] = useState(0);
        const rollingBase = props.sessionId ? peekRolling(props.sessionId) : emptyRolling();
        const rollingNext = hasStats ? advanceRollingState(rollingBase, stats, visorSettings.rollingWindow) : rollingBase;
        const recent = rollingFromState(rollingNext);
        const ledgerSnap = props.sessionId ? peekLedger(props.sessionId) : emptyLedger();
        useEffect(() => {
          if (!hasStats || !props.sessionId) return;
          const prev = rollingCache.get(props.sessionId);
          const saved = observeRolling(props.sessionId, stats, visorSettings.rollingWindow);
          const prevL = ledgerCache.get(props.sessionId);
          const savedL = usage ? observeLedger(props.sessionId, usage, stats, model?.model ?? null, peak, priceOpts) : prevL;
          if (saved !== prev || savedL !== prevL) setRollingTick((n) => n + 1);
        }, [hasStats, props.sessionId, stats?.decodeTokens, stats?.decodeMs, stats?.steps, stats?.ttftMs, stats?.ttftSteps, usage?.uncachedInputTokens, usage?.cacheReadTokens, usage?.cacheWriteTokens, usage?.outputTokens, model?.model, visorSettings.rollingWindow, priceOpts]);

        // Diagnostic attribute so regressions in host ContextMeter DOM (CSS :has() match) are detectable.
        useEffect(() => {
          const el = rootRef.current;
          if (!el || !hasStats || typeof document === 'undefined') return;
          try {
            const matched = Boolean(document.querySelector('[data-composer-dock] button[aria-haspopup="dialog"]:not(.dsc-tps-trigger):has(svg circle + circle)'));
            el.setAttribute('data-dsc-ctx-matched', matched ? 'true' : 'false');
          } catch (error) { /* ignore unsupported :has */ }
        }, [hasStats, pressure?.projectedTokens, pressure?.pressureTokens]);

        const sessionTps = stats && stats.decodeMs > 0 ? stats.decodeTokens / (stats.decodeMs / 1000) : null;
        const tps = recent ? recent.tps : sessionTps;
        const tpsNumber = tps === null ? null : formatTpsNumber(tps);
        const tier = tpsNumber === null ? null : tpsTier(tpsNumber, visorSettings);
        const ultra = tier === 'ultra';
        const hasVisible = hasStats && (!compact || tpsNumber !== null || Boolean(usage));

        const wasUltra = useRef(false);
        const [burstKey, setBurstKey] = useState(0);
        useEffect(() => {
          if (ultra && !wasUltra.current) setBurstKey((key) => key + 1);
          wasUltra.current = ultra;
        }, [ultra]);
        useEffect(() => {
          setOpen(false);
        }, [props.sessionId]);
        useEffect(() => {
          if (!hasVisible) setOpen(false);
        }, [hasVisible]);

        if (!hasStats) return null;

        const contextPercent = contextUsagePercent(pressure);
        const contextLevel = contextTier(contextPercent, visorSettings);
        const countsText = t('tps.counts', { turns: stats.turns, steps: stats.steps });
        const countsTitle = t('tps.counts.tooltip', { turns: stats.turns, steps: stats.steps });
        const speedTitle = tpsNumber === null ? undefined : recent
          ? t('tps.speed.tooltip', {
              tps: tpsNumber,
              tier: t('tps.tier.' + tier),
              steps: recent.steps,
              samples: recent.samples,
              average: sessionTps === null ? '—' : formatTpsNumber(sessionTps),
            })
          : t('tps.speed.tooltip.session', { tps: tpsNumber, tier: t('tps.tier.' + tier) });

        const rate = model ? priceFor(model.model, peak, priceOpts) : null;
        const fallbackCost = usage && rate ? computeCost(usage, rate) : null;
        const cost = ledgerSnap.hasPriced ? ledgerSnap.costCny : fallbackCost;
        const period = rate
          ? t(rate.custom ? 'tps.session.period.custom' : rate.peakApplied ? 'tps.session.period.peak' : rate.deepseek ? 'tps.session.period.offPeak' : 'tps.session.period.list')
          : '';
        const isUsd = visorSettings.currency === 'USD';
        const rateText = rate
          ? t('tps.session.rate', {
              input: formatRate(isUsd ? rate.input / visorSettings.usdCny : rate.input),
              hit: formatRate(isUsd ? rate.hit / visorSettings.usdCny : rate.hit),
              output: formatRate(isUsd ? rate.output / visorSettings.usdCny : rate.output),
            })
          : '';
        const costText = cost === null ? t('tps.session.unknown') : t('tps.session.cost', { amount: formatMoney(cost, visorSettings) });
        const anomalies = detectAnomalies({ stats, usage, ledger: ledgerSnap, t });
        const daily = open ? readDailyTotals() : null;

        let costChip = null;
        if (usage) {
          const title = rate
            ? t('tps.session.tooltip', {
                amount: costText,
                model: modelName,
                period,
                rate: rateText,
              })
            : t('tps.session.norate.tooltip', { model: modelName });
          costChip = h(
            'span',
            { className: 'dsc-tps-cost', title: open ? undefined : title, 'data-cost-known': cost !== null ? 'true' : 'false' },
            h('span', { className: 'dsc-tps-coin', 'aria-hidden': 'true' }, isUsd ? '$' : '¥'),
            h('span', { className: 'dsc-tps-cost-label' }, t('tps.session.label')),
            h('span', { className: 'dsc-tps-cost-val' }, costText),
          );
        }

        const detailRows = [];
        if (typeof stats.llmMs === 'number' && stats.llmMs > 0) {
          detailRows.push({ key: 'llm', label: t('tps.dialog.llmTime'), value: formatStatDuration(stats.llmMs, t) });
        }
        if (typeof stats.toolMs === 'number' && stats.toolMs > 0) {
          detailRows.push({ key: 'tool', label: t('tps.dialog.toolTime'), value: formatStatDuration(stats.toolMs, t) });
        }
        if (typeof stats.ttftSteps === 'number' && stats.ttftSteps > 0 && typeof stats.ttftMs === 'number' && stats.ttftMs >= 0) {
          detailRows.push({ key: 'ttft', label: t('tps.dialog.ttft'), value: formatStatDuration(stats.ttftMs / stats.ttftSteps, t) });
        }
        if (tpsNumber !== null) {
          detailRows.push({
            key: 'speed',
            label: t('tps.dialog.speed'),
            value: t('tps.dialog.speedValue', { tps: tpsNumber, tier: t('tps.tier.' + tier) }),
            tier,
          });
          if (recent && sessionTps !== null) {
            detailRows.push({ key: 'speedAvg', label: t('tps.dialog.speedAvg'), value: formatTpsNumber(sessionTps) + ' tok/s' });
          }
        }
        if (usage) {
          detailRows.push({ key: 'cost', label: t('tps.dialog.cost'), value: costText });
        }
        if (model?.model) {
          detailRows.push({ key: 'model', label: t('tps.dialog.model'), value: model.model, title: model.model });
        }
        if (detailRows.length === 0) {
          detailRows.push({ key: 'turns', label: t('tps.dialog.turns'), value: String(stats.turns) });
          detailRows.push({ key: 'steps', label: t('tps.dialog.steps'), value: String(stats.steps) });
        }

        const popTitle = t('tps.dialog.activityTitle');
        return h(
          'span',
          {
            ref: rootRef,
            className: 'dsc-tps-root',
            'data-dsc-hud': 'activity',
            'data-context-tier': contextLevel ?? undefined,
            'data-performance-usage': compact ? 'compact' : 'detailed',
          },
          hasVisible
            ? h(
                'button',
                {
                  ref: anchorRef,
                  type: 'button',
                  className: 'dsc-tps-trigger',
                  'aria-haspopup': 'dialog',
                  'aria-expanded': open,
                  'aria-label': t('tps.dialog.activityAria', { counts: countsText }),
                  onClick: toggle,
                },
                compact
                  ? null
                  : h(
                      'span',
                      { className: 'dsc-tps-soft', 'data-tps-part': 'counts', title: open ? undefined : countsTitle },
                      h(GaugeIcon),
                      h('span', null, countsText),
                    ),
                tpsNumber !== null
                  ? h(
                      'span',
                      {
                        className: 'dsc-tps-chip dsc-tps-speed',
                        'data-tier': tier,
                        style: tierStyle(tier),
                        title: open ? undefined : speedTitle,
                      },
                      ultra && burstKey > 0
                        ? h('span', { key: burstKey, className: 'dsc-tps-burst', 'aria-hidden': 'true' })
                        : null,
                      h('span', { className: 'dsc-tps-speed-num' }, tpsNumber),
                      h('span', { className: 'dsc-tps-speed-unit' }, 'tok/s'),
                      ultra
                        ? [
                            h('span', { key: 'a', className: 'dsc-tps-spark dsc-tps-spark-a', 'aria-hidden': 'true' }, '✦'),
                            h('span', { key: 'b', className: 'dsc-tps-spark dsc-tps-spark-b', 'aria-hidden': 'true' }, '✧'),
                            h('span', { key: 'c', className: 'dsc-tps-spark dsc-tps-spark-c', 'aria-hidden': 'true' }, '✦'),
                          ]
                        : null,
                    )
                  : null,
                costChip,
                anomalies.length > 0
                  ? h('span', { className: 'dsc-tps-anomaly-dot', title: anomalies.map((a) => a.text).join('\n'), 'aria-label': anomalies[0].text })
                  : null,
              )
            : null,
          hasVisible
            ? h(
                Popover,
                { open, anchorRef, onClose: close, label: popTitle },
                h(
                  'div',
                  { className: 'dsc-tps-pop', 'data-dsc-tps-popover': 'activity' },
                  h(
                    'div',
                    { className: 'dsc-tps-pop-head' },
                    h('span', { className: 'dsc-tps-pop-title' }, h(GaugeIcon), h('span', null, popTitle)),
                    h(
                      'span',
                      { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
                      h('span', { className: 'dsc-tps-pop-val' }, countsText),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dsc-tps-gear',
                          title: t('tps.dialog.settings'),
                          'aria-label': t('tps.dialog.settings'),
                          onClick: () => {
                            setOpen(false);
                            visorSettingsModalStore.open({ lang: props.lang, t });
                          },
                        },
                        ICON.settings(),
                      ),
                    ),
                  ),
                  h('div', { className: 'dsc-tps-pop-rule', 'aria-hidden': 'true' }),
                  h(
                    'dl',
                    { className: 'dsc-tps-dl', 'data-session-stats-details': 'true' },
                    detailRows.map((row) =>
                      h(
                        React.Fragment,
                        { key: row.key },
                        h('dt', { className: 'dsc-tps-dt' }, row.label),
                        h(
                          'dd',
                          {
                            className: 'dsc-tps-dd',
                            'data-tier': row.tier ?? undefined,
                            style: row.tier ? tierStyle(row.tier) : undefined,
                            title: row.title,
                          },
                          row.value,
                        ),
                      ),
                    ),
                  ),
                  anomalies.map((item) => h('div', { key: item.kind, className: 'dsc-tps-anomaly' }, h('span', { className: 'dsc-tps-anomaly-dot', 'aria-hidden': 'true' }), item.text)),
                  h(Sparkline, { records: rollingNext.records, tier, t }),
                  daily && (daily.todayTokens > 0 || daily.weekTokens > 0 || daily.todayCost > 0 || daily.weekCost > 0)
                    ? h(
                        'div',
                        { className: 'dsc-tps-totals' },
                        h('span', null, t('tps.dialog.todayCost') + ': ' + formatMoney(daily.todayCost, visorSettings)),
                        h('span', null, t('tps.dialog.weekCost') + ': ' + formatMoney(daily.weekCost, visorSettings)),
                      )
                    : null,
                  usage
                    ? h(
                        'p',
                        { className: 'dsc-tps-pop-note' },
                        rate
                          ? t(isUsd ? 'tps.dialog.rateNoteUsd' : 'tps.dialog.rateNote', {
                              period,
                              input: formatRate(isUsd ? rate.input / visorSettings.usdCny : rate.input),
                              hit: formatRate(isUsd ? rate.hit / visorSettings.usdCny : rate.hit),
                              output: formatRate(isUsd ? rate.output / visorSettings.usdCny : rate.output),
                            })
                          : t('tps.dialog.noRateNote'),
                      )
                    : null,
                ),
              )
            : null,
        );
      }

      function UsageHud(props) {
        const visorSettings = useVisorSettings();
        const useProjection = props.useProjection;
        const t = useMemo(() => makeT(props.t, props.lang), [props.t, props.lang]);
        const usage = useProjection('tokenUsage');
        const [open, setOpen] = useState(false);
        const openRef = useRef(false);
        openRef.current = open;
        const anchorRef = useRef(null);
        const close = useCallback(() => setOpen(false), []);
        useEffect(() => (props.popoverCoord ? props.popoverCoord.register(close) : undefined), [props.popoverCoord, close]);
        const toggle = useCallback(() => {
          if (openRef.current) {
            setOpen(false);
          } else {
            if (props.popoverCoord) props.popoverCoord.opened(close);
            setOpen(true);
          }
        }, [props.popoverCoord, close]);

        const billed = usage ? (usage.uncachedInputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) : 0;
        const total = usage ? billed + (usage.outputTokens ?? 0) : 0;
        const hasUsage = visorSettings.modules.hud !== false && Boolean(usage && total > 0);

        useEffect(() => {
          setOpen(false);
        }, [props.sessionId]);
        useEffect(() => {
          if (!hasUsage) setOpen(false);
        }, [hasUsage]);

        if (!hasUsage) return null;

        const percent = cacheHitPercent(usage);
        const percentText = percent === null ? null : formatPercent(percent);
        const tier = percent === null ? null : cacheTier(percent, visorSettings);
        const cacheTitle = percent === null ? undefined : t('tps.cache.tooltip', { percent: percentText });
        const tokenText = t('tps.tokens', { value: formatCompact(total) });
        const exactTotal = t('tps.tokens', { value: formatExact(total) });
        const tokensTitle = t('tps.tokens.tooltip', {
          total: tokenText,
          input: formatCompact(billed),
          output: formatCompact(usage.outputTokens ?? 0),
          cache: formatCompact(usage.cacheReadTokens ?? 0),
        });
        const popTitle = t('tps.dialog.usageTitle');

        const usageRows = [];
        if (percent !== null) {
          usageRows.push({ key: 'cacheHit', label: t('tps.dialog.cacheHit'), value: percentText + '%', tier });
        }
        usageRows.push(
          { key: 'uncachedInput', label: t('tps.dialog.uncachedInput'), value: formatExact(usage.uncachedInputTokens ?? 0) },
          { key: 'cacheRead', label: t('tps.dialog.cacheRead'), value: formatExact(usage.cacheReadTokens ?? 0) },
          { key: 'cacheWrite', label: t('tps.dialog.cacheWrite'), value: formatExact(usage.cacheWriteTokens ?? 0) },
          { key: 'output', label: t('tps.dialog.output'), value: formatExact(usage.outputTokens ?? 0) },
        );
        if (typeof usage.reasoningTokens === 'number' && usage.reasoningTokens > 0) {
          usageRows.push({ key: 'reasoning', label: t('tps.dialog.reasoning'), value: formatExact(usage.reasoningTokens) });
        }

        return h(
          'span',
          {
            className: 'dsc-tps-root',
            'data-dsc-hud': 'usage',
          },
          h(
            'button',
            {
              ref: anchorRef,
              type: 'button',
              className: 'dsc-tps-trigger',
              'aria-haspopup': 'dialog',
              'aria-expanded': open,
              'aria-label': t('tps.dialog.usageAria', { total: tokenText }),
              onClick: toggle,
            },
            h(
              'span',
              { className: 'dsc-tps-soft', 'data-tps-part': 'total', title: open ? undefined : tokensTitle },
              h(DatabaseIcon),
              h('span', null, tokenText),
            ),
            percent === null
              ? null
              : h(
                  'span',
                  {
                    className: 'dsc-tps-chip dsc-tps-cache',
                    'data-tier': tier,
                    style: tierStyle(tier),
                    title: open ? undefined : cacheTitle,
                  },
                  h('span', { className: 'dsc-tps-cache-val' }, t('tps.cache.hit', { percent: percentText })),
                ),
          ),
          h(
            Popover,
            { open, anchorRef, onClose: close, label: popTitle },
            h(
              'div',
              { className: 'dsc-tps-pop', 'data-dsc-tps-popover': 'usage' },
              h(
                'div',
                { className: 'dsc-tps-pop-head' },
                h('span', { className: 'dsc-tps-pop-title' }, h(DatabaseIcon), h('span', null, popTitle)),
                h('span', { className: 'dsc-tps-pop-val' }, exactTotal),
              ),
              h('div', { className: 'dsc-tps-pop-rule', 'aria-hidden': 'true' }),
              h(
                'dl',
                { className: 'dsc-tps-dl', 'data-session-stats-usage': 'true' },
                usageRows.map((row) =>
                  h(
                    React.Fragment,
                    { key: row.key },
                    h('dt', { className: 'dsc-tps-dt' }, row.label),
                    h(
                      'dd',
                      {
                        className: 'dsc-tps-dd',
                        'data-tier': row.tier ?? undefined,
                        style: row.tier ? tierStyle(row.tier) : undefined,
                      },
                      row.value,
                    ),
                  ),
                ),
              ),
            ),
          ),
        );
      }

