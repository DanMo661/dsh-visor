/**
 * Run records (CONTRACT.md section 5): one JSON array under `<DSH_HOME>/dsh-workflows/runs.json`,
 * written atomically, capped at 200 entries, newest first.
 *
 * Two durability rules:
 * - A record left `running` by this process, or by another process that is still alive, is kept:
 *   the run belongs to an Agent's job and goes on; its `workflow/end` settles it. Only records of
 *   processes that are gone become `failed`.
 * - A write that fails is retried with a delay and again on the next persist or flush, so a
 *   transient `EPERM` / `EBUSY` from the rename never loses the last settlement.
 */
import fs from 'node:fs'
import path from 'node:path'

export const MAX_RUNS = 200
export const SUMMARY_MAX_CHARS = 2000
export const RUNS_FILE = 'runs.json'
/** An unreadable runs.json is kept under this suffix instead of being overwritten. */
export const CORRUPT_SUFFIX = '.corrupt'
/** Delays of the automatic retries after a failed write; later writes try again regardless. */
export const RETRY_DELAYS_MS = [250, 1000, 4000]
/** How many more times `flush()` tries while the file is still unwritten. */
const FLUSH_ATTEMPTS = 3

/** Valid run provenance sources. */
export const RUN_SOURCES = ['hub', 'chat', 'rerun', 'command']
const VALID_SOURCES = new Set(RUN_SOURCES)
const VALID_WORKFLOW_SCOPES = new Set(['project', 'global', null])

/** `workflow/end` stop reason -> run status. */
export function statusOfStop(stopReason) {
  switch (stopReason) {
    case 'completed': return 'completed'
    case 'cancelled': return 'cancelled'
    case 'error': return 'failed'
    default: return 'failed'
  }
}

/** The first characters of a result or error text. */
export function clip(text, max = SUMMARY_MAX_CHARS) {
  if (text === undefined || text === null) return undefined
  const value = typeof text === 'string' ? text : (() => { try { return JSON.stringify(text) } catch { return String(text) } })()
  return value.length > max ? `${value.slice(0, max)}…` : value
}

/** Whether a process with this pid exists (signal 0 probes it; `EPERM` still means it exists). */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * Records left `running` by a process that no longer exists become `failed`.
 * Pure; returns the same array when nothing changes.
 * @param {object} [options] - `{ pid, isAlive, now }`; `pid` is the current process by default.
 */
export function markInterrupted(records, summary, { pid = process.pid, isAlive = isProcessAlive, now = () => new Date().toISOString() } = {}) {
  if (!Array.isArray(records)) return []
  let changed = false
  const next = records.map((record) => {
    if (!record || record.status !== 'running') return record
    const owner = record.owner?.pid
    if (owner === pid || isAlive(owner)) return record
    changed = true
    return { ...record, status: 'failed', endedAt: now(), summary }
  })
  return changed ? next : records
}

/** Every status a record may carry. */
export const RUN_STATUSES = ['running', 'completed', 'failed', 'cancelled']

/**
 * Clean the entries read from runs.json: anything that is not an object (`null`, a stray string)
 * is dropped, and a status is folded to lower case or, when it is not one of the four, read as `failed`
 * so a deformed entry can never linger as "running" or crash a listing.
 * Invalid provenance values (`source`, `workflowScope`) are dropped if malformed.
 */
export function sanitizeRecords(records) {
  if (!Array.isArray(records)) return []
  return records.flatMap((record) => {
    if (record === null || typeof record !== 'object' || Array.isArray(record)) return []
    const status = typeof record.status === 'string' ? record.status.toLowerCase() : undefined
    let next = RUN_STATUSES.includes(status) ? (status === record.status ? record : { ...record, status }) : { ...record, status: 'failed' }
    if ('source' in next && !VALID_SOURCES.has(next.source)) {
      const { source: _drop, ...rest } = next
      next = rest
    }
    if ('workflowScope' in next && !VALID_WORKFLOW_SCOPES.has(next.workflowScope)) {
      const { workflowScope: _drop, ...rest } = next
      next = rest
    }
    return [next]
  })
}

/** Apply one settlement to the record with that `runId`. Pure; returns the same array when no record matches. */
export function applyEnd(records, runId, patch) {
  const id = String(runId)
  let changed = false
  const next = records.map((record) => {
    if (!record || record.runId === undefined || String(record.runId) !== id) return record
    if (record.status !== 'running') return record
    changed = true
    return { ...record, ...patch }
  })
  return changed ? next : records
}

/** Newest first, optionally filtered by name, capped to `limit`. */
export function selectRuns(records, { name, limit = 50 } = {}) {
  const sorted = [...records].sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0))
  const filtered = name === undefined ? sorted : sorted.filter((record) => record.name === name)
  const size = Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_RUNS) : 50
  return filtered.slice(0, size)
}

/** Drop everything but plain JSON data so the file never carries functions or exotic objects. */
function jsonCopy(value) {
  return JSON.parse(JSON.stringify(value))
}

/**
 * Run record store.
 */
export class RunStore {
  /**
   * @param {object} options
   * @param {string} options.dir - `<DSH_HOME>/dsh-workflows`
   * @param {number} [options.max]
   * @param {string} [options.interruptedSummary] - text written into records whose owner is gone
   * @param {(message: string) => void} [options.warn]
   * @param {number} [options.pid] - owner written into new records
   * @param {(pid: number) => boolean} [options.isAlive]
   * @param {typeof fs.promises} [options.io] - async filesystem, replaceable in tests
   * @param {number[]} [options.retryDelays]
   * @param {(records: object[]) => void} [options.onEvict] - called with the records the cap drops
   * @param {(event: object) => void} [options.onChange] - called when records mutate (used by SSE)
   */
  constructor({
    dir, max = MAX_RUNS, interruptedSummary = '', warn = () => {}, pid = process.pid, isAlive = isProcessAlive,
    io = fs.promises, retryDelays = RETRY_DELAYS_MS, onEvict = () => {}, onChange = () => {},
  } = {}) {
    this.dir = dir
    this.file = path.join(dir, RUNS_FILE)
    this.max = max
    this.interruptedSummary = interruptedSummary
    this.warn = warn
    this.onEvict = onEvict
    this.onChange = onChange
    this.pid = pid
    this.isAlive = isAlive
    this.io = io
    this.retryDelays = retryDelays
    this.records = []
    this.queue = Promise.resolve()
    /** True while the file on disk does not reflect `records`. */
    this.dirty = false
    this.retries = 0
    this.timer = undefined
    this.lastWarning = undefined
    this.writes = 0
    /** Set by `load()` when runs.json was unreadable and moved aside (its records are gone). */
    this.quarantined = false
  }

  /**
   * Read the file, settle what previous processes left running, and persist the fix-up when it changed anything.
   * An unreadable file is moved aside as `runs.json.corrupt`; the store then starts empty.
   */
  load() {
    let records = []
    let text
    try {
      text = fs.readFileSync(this.file, 'utf8')
    } catch (error) {
      if (error.code !== 'ENOENT') this.warn(`runs.json could not be read: ${String(error.message ?? error)}`)
    }
    // Set when the file on disk needed cleaning, so the cleaned records are written back.
    let cleaned = false
    if (text !== undefined) {
      try {
        const parsed = JSON.parse(text)
        if (!Array.isArray(parsed)) throw new Error('the content is not an array')
        records = sanitizeRecords(parsed)
        cleaned = records.length !== parsed.length || records.some((record, index) => record !== parsed[index])
      } catch (error) {
        this.quarantine(error)
      }
    }
    const fixed = markInterrupted(records, this.interruptedSummary, { pid: this.pid, isAlive: this.isAlive })
    this.records = fixed
    if (fixed !== records || cleaned) this.persist()
    return fixed
  }

  quarantine(error) {
    this.quarantined = true
    const backup = this.file + CORRUPT_SUFFIX
    try {
      fs.rmSync(backup, { force: true })
      fs.renameSync(this.file, backup)
    } catch (renameError) {
      this.warn(`runs.json could not be read (${String(error.message ?? error)}) and could not be moved aside: ${String(renameError.message ?? renameError)}`)
      return
    }
    this.warn(`runs.json could not be read (${String(error.message ?? error)}); the file was kept as ${path.basename(backup)} and a new one starts empty`)
  }

  /** Snapshot of the records (newest first). */
  list(options = {}) {
    return selectRuns(this.records, options)
  }

  /** Append one record owned by this process; keeps at most `max`, newest first. Returns the stored record. */
  start(record) {
    const stored = { ...jsonCopy(record), owner: { pid: this.pid } }
    const all = [stored, ...this.records]
    const kept = all.slice(0, this.max)
    this.records = kept
    this.persist()
    try { this.onChange({ action: 'start', runId: stored.runId, id: stored.id, status: stored.status }) } catch { /* listener is best effort */ }
    // What the cap dropped is reported after the write is queued, so a listener may clean up after it.
    const evicted = all.slice(this.max)
    if (evicted.length > 0) {
      try { this.onEvict(evicted) } catch (error) { this.warn(`the eviction listener failed: ${String(error?.message ?? error)}`) }
    }
    return record
  }

  /** Settle the record with that `runId`; `false` when no running record matches. */
  end(runId, patch) {
    const next = applyEnd(this.records, runId, patch)
    if (next === this.records) return false
    this.records = next
    this.persist()
    try { this.onChange({ action: 'end', runId: String(runId), status: patch?.status }) } catch { /* listener is best effort */ }
    return true
  }

  /** Queue one write; writes are serialised so a later state never lands before an earlier one. */
  persist() {
    this.queue = this.queue.then(() => this.writeCycle())
    return this.queue
  }

  async writeCycle() {
    try {
      await this.writeOnce()
      this.dirty = false
      this.retries = 0
      this.lastWarning = undefined
      return true
    } catch (error) {
      this.dirty = true
      const message = `runs.json could not be written: ${String(error.message ?? error)}`
      if (message !== this.lastWarning) {
        this.lastWarning = message
        this.warn(message)
      }
      this.scheduleRetry()
      return false
    }
  }

  /** Retry a failed write after a delay, a few times; afterwards the next persist or flush tries again. */
  scheduleRetry() {
    if (this.timer !== undefined || this.retries >= this.retryDelays.length) return
    const delay = this.retryDelays[this.retries]
    this.retries += 1
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.persist()
    }, delay)
    this.timer.unref?.()
  }

  async writeOnce() {
    const snapshot = JSON.stringify(this.records, null, 2)
    await this.io.mkdir(this.dir, { recursive: true })
    const tmp = `${this.file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    this.writes += 1
    // Both the write and the rename clean the temporary file up, so a failed write leaves nothing behind.
    try {
      await this.io.writeFile(tmp, snapshot)
      await this.io.rename(tmp, this.file)
    } catch (error) {
      try { await this.io.unlink(tmp) } catch { /* nothing to clean */ }
      throw error
    }
  }

  /** Wait for the queued writes and try again while the file is still unwritten; `false` if it still is. */
  async flush() {
    await this.queue
    for (let attempt = 0; this.dirty && attempt < FLUSH_ATTEMPTS; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)))
      await this.persist()
    }
    return !this.dirty
  }

  /** Cancel the pending retry timer (the process is going away, or a test is done). */
  close() {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
  }
}
