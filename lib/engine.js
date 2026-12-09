import fs from 'node:fs'
import path from 'node:path'
import { DATA_DIR, SCAN_HOME, SNAPSHOT_ITEMS, rootsFor } from './paths.js'
import { scanSources } from './sources/index.js'
import { querySqliteJson } from './sqlite.js'
import { REVIEW_WINDOW_MS, createAttentionStore } from './attention.js'
import {
  applyObservedCompletions,
  loadCompletionsFile,
  reconcileCompletions,
  saveCompletionsFile,
  startedAtFor,
} from './completions.js'
import { applyHookEvents, loadHookEvents, readActionRequests, removeActionRequest } from './hooks.js'
import { invalidateCustomSources, loadCustomSources } from './custom-sources.js'
import { loadSettings, saveSettings } from './settings.js'
import { applyAlertState, createAlertStore, deriveAlerts } from './alerts.js'
import { openJump } from './jump.js'
import { baseName, writeJsonAtomic } from './util.js'

const packageVersion = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

const DEBOUNCE_MS = 120
const SAVE_INTERVAL_MS = 15_000

function rankOf(item) {
  if (item.snoozed) return 90
  if (item.pinned) return 0
  if (item.waitingOnMe || item.status === 'waiting') return 10
  if (item.needsReview) return 20
  if (item.status === 'failed') return 30
  if (item.status === 'running') return 35
  if (item.status === 'done') return 40
  return 50
}

export function sortItems(items) {
  return [...items].sort((a, b) => {
    const rank = rankOf(a) - rankOf(b)
    if (rank !== 0) return rank
    const changed = (b.changedAt ?? 0) - (a.changedAt ?? 0)
    if (changed !== 0) return changed
    return String(a.id).localeCompare(String(b.id))
  })
}

function groupFor(item, labels) {
  const candidate =
    typeof item.subtitle === 'string' && path.isAbsolute(item.subtitle) ? item.subtitle : undefined
  if (candidate) {
    return { key: `dir:${candidate}`, label: baseName(candidate) ?? candidate, kind: 'project' }
  }
  return { key: `source:${item.source}`, label: labels.get(item.source) ?? item.source, kind: 'source' }
}

export function computeStats(items, reports, hiddenSources = [], alertCount = 0) {
  const hidden = new Set(hiddenSources)
  const visible = items.filter((item) => !hidden.has(item.source))
  const active = visible.filter((item) => !item.snoozed)
  return {
    total: visible.length,
    alerts: alertCount,
    waiting: active.filter((item) => item.waitingOnMe || item.status === 'waiting').length,
    toReview: active.filter((item) => item.needsReview).length,
    executing: active.filter((item) => item.status === 'running').length,
    pinned: visible.filter((item) => item.pinned).length,
    snoozed: visible.filter((item) => item.snoozed).length,
    done: active.filter((item) => item.status === 'done').length,
    sources: reports.filter((report) => report.available).length,
    sourcesTotal: reports.length,
  }
}

function apiItem(item) {
  const {
    looping: _looping,
    lastProgressAt: _lastProgressAt,
    approvalUncertain: _approvalUncertain,
    hasUnresolvedApproval: _hasUnresolvedApproval,
    ...rest
  } = item
  return rest
}

function snapshotItem(item) {
  const {
    transcriptPath: _transcriptPath,
    lastProgressAt: _lastProgressAt,
    approvalUncertain: _approvalUncertain,
    hasUnresolvedApproval: _hasUnresolvedApproval,
    looping: _looping,
    ...rest
  } = item
  return rest
}

/**
 * The engine owns the whole scan cycle:
 *
 *   - a 3s timer plus fs.watch on `actions/` and `events/` (debounced) so pin,
 *     review and hook writes refresh immediately instead of waiting a tick
 *   - single-flight scanning: an overlapping refresh is coalesced into exactly
 *     one follow-up run, never two concurrent scans
 *   - at most four sources in flight (see `scanSources`)
 *   - `status.json` is the lightweight, daemon-owned snapshot; `/api/state`
 *     additionally carries transcript paths for the future supervisor
 */
export function createEngine(options = {}) {
  const home = options.home ?? SCAN_HOME
  const dataDir = options.dataDir ?? DATA_DIR
  const intervalMs = options.intervalMs ?? 3_000
  const concurrency = options.concurrency ?? 4
  const statusFile = options.statusFile ?? path.join(dataDir, 'status.json')
  const settingsFile = options.settingsFile ?? path.join(dataDir, 'settings.json')
  const reviewedFile = options.reviewedFile ?? path.join(dataDir, 'reviewed.json')
  const attentionFile = options.attentionFile ?? path.join(dataDir, 'attention.json')
  const completionsFile = options.completionsFile ?? path.join(dataDir, 'completions.json')
  const alertsFile = options.alertsFile ?? path.join(dataDir, 'alerts.json')
  const actionsDir = options.actionsDir ?? path.join(dataDir, 'actions')
  const eventsDir = options.eventsDir ?? path.join(dataDir, 'events')
  const customSourcesDir = options.customSourcesDir ?? path.join(dataDir, 'custom-sources')
  const schemesFile = options.customSchemesFile ?? path.join(dataDir, 'custom-schemes.json')
  const roots = rootsFor(home)

  const attention = createAttentionStore({ reviewedFile, attentionFile })
  const alertStore = options.alertStore ?? createAlertStore({ file: alertsFile })
  let completions = loadCompletionsFile(completionsFile)
  let observed = {}
  let custom = { sources: [], apps: [], schemes: [] }
  let settings = loadSettings(settingsFile)
  let lastSavedCompletions = 0

  let state = {
    items: [],
    alerts: [],
    reports: [],
    stats: computeStats([], [], settings.hiddenSources, 0),
    updatedAt: 0,
    scannedAt: 0,
    scanMs: 0,
  }
  const openImpl = options.openJump ?? openJump
  let webUrl
  let inflight = null
  let followUp = false
  let closed = false
  let timer = null
  const watchers = []
  const debounces = new Set()
  const startedAt = Date.now()

  function setWebUrl(url) {
    webUrl = typeof url === 'string' ? url : undefined
  }

  function persistCompletions(now, force = false) {
    if (!force && now - lastSavedCompletions < SAVE_INTERVAL_MS) return
    try {
      completions = saveCompletionsFile(completionsFile, completions, now)
      lastSavedCompletions = now
    } catch {}
  }

  function buildStatusSnapshot(now, scanMs) {
    return {
      version: 2,
      owner: 'daemon',
      webUrl,
      updatedAt: now,
      scanMs,
      stats: state.stats,
      sources: state.reports,
      settings,
      alerts: state.alerts,
      items: state.items.slice(0, SNAPSHOT_ITEMS).map(snapshotItem),
    }
  }

  function idsForReviewAll(items) {
    return (items ?? state.items)
      .filter((item) => item.needsReview === true && item.snoozed !== true)
      .map((item) => item.id)
  }

  /**
   * Route one drained action. `actions/` is written by the desktop capsule; the
   * contract is intentionally tiny and every branch is validated:
   *
   *   review      -> mark one item seen
   *   review-all  -> mark every reviewable, non-snoozed item seen
   *   open        -> run one allowlisted jump (the capsule delegates tmux/app
   *                  activation here instead of spawning processes itself)
   */
  function actionId(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 300 ? value : undefined
  }

  /**
   * Route one queued action. Returns `{ applied, reviewChanged }`:
   *
   *   applied        state is durably persisted (or the request was invalid and
   *                  can never become valid); the queue file may be removed.
   *   reviewChanged  the derived needsReview flags must be recomputed.
   *
   * Ack persistence happens before `applied` is returned, so the caller only
   * deletes the queue file after alerts.json was written.
   */
  async function applyAction(body, items) {
    if (!body || typeof body !== 'object') return { applied: true, reviewChanged: false }
    const type = String(body.type ?? '')
    if (type === 'review') {
      const id = actionId(body.id)
      if (!id) return { applied: true, reviewChanged: false }
      const persisted = attention.markSeen(id)
      return { applied: persisted === true, reviewChanged: persisted === true }
    }
    if (type === 'review-all') {
      const ids = idsForReviewAll(items)
      if (ids.length === 0) return { applied: true, reviewChanged: false }
      const count = attention.markAllSeen(ids)
      return { applied: count > 0, reviewChanged: count > 0 }
    }
    if (type === 'ack-alert') {
      const id = actionId(body.alertId)
      if (!id) return { applied: true, reviewChanged: false }
      try {
        const result = alertStore.ack(id)
        // A malformed id can never become valid; drop it instead of poisoning the
        // queue forever. A write failure is different and keeps the file.
        return { applied: result.ok === true || result.reason === 'invalid-alert-id', reviewChanged: false }
      } catch {
        // Keep the queue file and let the same refresh continue with later
        // actions; the next scan retries this ack.
        return { applied: false, reviewChanged: false }
      }
    }
    if (type === 'open') {
      const jump = body.jump && typeof body.jump === 'object' ? body.jump : body
      try {
        await api.open(jump)
      } catch {}
      // An activation is a one-shot request, not persisted state: dropping the
      // queue file after the attempt avoids a permanently poisoned queue.
      return { applied: true, reviewChanged: false }
    }
    return { applied: true, reviewChanged: false }
  }

  /**
   * Drain the action queue once. Files are removed only after applyAction
   * reports durable success, so a crash between persistence and unlink replays
   * an idempotent action instead of losing it.
   */
  async function drainActions(items) {
    const entries = readActionRequests(actionsDir)
    let reviewChanged = false
    for (const entry of entries) {
      if (entry.corrupt) {
        removeActionRequest(entry)
        continue
      }
      const result = await applyAction(entry.body, items)
      if (result.applied) removeActionRequest(entry)
      if (result.reviewChanged) reviewChanged = true
    }
    return reviewChanged
  }

  async function runRefresh(reason) {
    const started = Date.now()
    custom = await loadCustomSources({ dir: customSourcesDir, schemesFile })
    settings = loadSettings(settingsFile)
    const now = Date.now()
    const hookEvents = loadHookEvents(eventsDir, now)
    const { items, reports } = await scanSources({
      now,
      home,
      roots,
      sqlite: querySqliteJson,
      custom: custom.sources,
      concurrency,
    })
    applyHookEvents(items, hookEvents, now)

    const reconciled = reconcileCompletions(observed, completions, items, now, { goalSessions: [] })
    observed = reconciled.observed
    completions = reconciled.completions
    if (reconciled.changed) persistCompletions(now, true)
    else persistCompletions(now)

    applyObservedCompletions(items, completions, now, REVIEW_WINDOW_MS)

    const labels = new Map(reports.map((report) => [report.id, report.label]))
    const hidden = new Set(settings.hiddenSources)
    for (const item of items) {
      // Review flags are derived first: snooze expiry logic reads them.
      item.needsReview = attention.needsReview(item, now)
      item.lastActivityAt = item.changedAt
      item.group = groupFor(item, labels)
      const startedAtValue = startedAtFor(item, observed)
      if (typeof startedAtValue === 'number') item.startedAt = startedAtValue
      else delete item.startedAt
    }

    // The observed-completion pass can rewrite changedAt, so attention runs last.
    attention.apply(items, now)

    // fs.watch is an optimization, never a guarantee: always drain the action
    // queue during a refresh so a missed event cannot lose a capsule click.
    const actionsChangedReview = await drainActions(items)
    if (actionsChangedReview) {
      for (const item of items) item.needsReview = attention.needsReview(item, now)
    }

    const sorted = sortItems(items.filter((item) => !hidden.has(item.source)))
    // Alerts are derived after actions, so an ack consumed in this same refresh
    // is reflected immediately. Hidden or snoozed items never nag.
    const candidates = sorted.filter((item) => !item.snoozed)
    const derivedAlerts = deriveAlerts(candidates, now, { stallMinutes: settings.stallMinutes })
    const alerts = applyAlertState(sorted, derivedAlerts, alertStore, now)
    state = {
      items: sorted,
      alerts,
      reports,
      stats: computeStats(sorted, reports, settings.hiddenSources, alerts.length),
      updatedAt: now,
      scannedAt: started,
      scanMs: Date.now() - started,
      reason,
    }

    try {
      writeJsonAtomic(statusFile, buildStatusSnapshot(now, state.scanMs), 0o600)
    } catch {}

    return state
  }

  function refresh(reason = 'manual') {
    if (closed) return Promise.resolve(state)
    if (inflight) {
      followUp = true
      return inflight
    }
    inflight = runRefresh(reason)
      .catch(() => state)
      .finally(() => {
        inflight = null
        if (followUp && !closed) {
          followUp = false
          void refresh('coalesced')
        }
      })
    return inflight
  }

  function debounce(fn) {
    let handle = null
    const entry = () => {
      if (handle) clearTimeout(handle)
      handle = setTimeout(() => {
        handle = null
        debounces.delete(entry)
        fn()
      }, DEBOUNCE_MS)
      if (!debounces.has(entry)) debounces.add(entry)
    }
    return entry
  }

  function watchDir(dir, onChange) {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      const watcher = fs.watch(dir, { persistent: false }, onChange)
      watcher.on('error', () => {})
      watchers.push(watcher)
      return true
    } catch {
      return false
    }
  }

  function startWatchers() {
    watchDir(
      actionsDir,
      debounce(() => {
        void refresh('actions')
      }),
    )
    watchDir(
      eventsDir,
      debounce(() => {
        void refresh('events')
      }),
    )
    watchDir(
      customSourcesDir,
      debounce(() => {
        invalidateCustomSources()
        void refresh('custom-sources')
      }),
    )
  }

  function apiState({ full = false } = {}) {
    return {
      version: 2,
      webUrl,
      updatedAt: state.updatedAt,
      scanMs: state.scanMs,
      stats: state.stats,
      settings,
      sources: state.reports,
      alerts: state.alerts,
      items: (full ? state.items : state.items.slice(0, SNAPSHOT_ITEMS)).map(apiItem),
    }
  }

  const api = {
    get state() {
      return state
    },
    get settings() {
      return settings
    },
    get webUrl() {
      return webUrl
    },
    get home() {
      return home
    },
    get dataDir() {
      return dataDir
    },
    packageVersion,
    startedAt,
    refresh,
    apiState,
    setWebUrl,

    async markSeen(id) {
      const changed = attention.markSeen(id)
      if (changed) await refresh('review')
      return changed
    },
    async markAllSeen() {
      // A snoozed item is explicitly "not now"; "mark all seen" must not clear it.
      const ids = state.items
        .filter((item) => item.needsReview === true && item.snoozed !== true)
        .map((item) => item.id)
      const count = attention.markAllSeen(ids)
      if (count > 0) await refresh('review')
      return count
    },
    async pin(id) {
      const result = attention.pin(id)
      if (result.ok) await refresh('attention')
      return result
    },
    async unpin(id) {
      const changed = attention.unpin(id)
      if (changed) await refresh('attention')
      return changed
    },
    async snooze(id, preset) {
      const item = state.items.find((candidate) => candidate.id === id)
      const result = attention.snooze(id, preset, item)
      if (result.ok) await refresh('attention')
      return result
    },
    async unsnooze(id) {
      const changed = attention.unsnooze(id)
      if (changed) await refresh('attention')
      return changed
    },
    async updateSettings(patch) {
      settings = saveSettings(settingsFile, patch, settings)
      await refresh('settings')
      return settings
    },
    async ackAlert(alertId) {
      const result = alertStore.ack(alertId)
      if (!result.ok) {
        const error = new Error(result.reason ?? 'ack failed')
        error.statusCode = 400
        throw error
      }
      if (!result.already) await refresh('alerts')
      return result
    },
    async open(body) {
      return openImpl(body, { customApps: custom.apps, customSchemes: custom.schemes })
    },

    async start() {
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
      for (const dir of [actionsDir, eventsDir, customSourcesDir]) {
        try {
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
        } catch {}
      }
      await refresh('startup')
      timer = setInterval(() => {
        void refresh('timer')
      }, intervalMs)
      startWatchers()
      return api
    },

    async stop() {
      closed = true
      if (timer) clearInterval(timer)
      timer = null
      for (const handle of debounces) clearTimeout(handle)
      debounces.clear()
      for (const watcher of watchers) {
        try {
          watcher.close()
        } catch {}
      }
      watchers.length = 0
      try {
        await inflight
      } catch {}
      if (completions && Object.keys(completions).length > 0) persistCompletions(Date.now(), true)
    },

    health() {
      return {
        ok: true,
        pid: process.pid,
        version: packageVersion,
        webUrl,
        startedAt,
        uptimeMs: Date.now() - startedAt,
        updatedAt: state.updatedAt,
        scanMs: state.scanMs,
        scanning: inflight !== null,
        items: state.items.length,
      }
    },
  }

  return api
}
