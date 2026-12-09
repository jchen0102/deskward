import fs from 'node:fs'
import { writeJsonAtomic } from './util.js'

/**
 * Deterministic anomaly alerts and their persistent acknowledgement state.
 *
 * Ack is intentionally decoupled from the alert's lifetime: an ack for a live
 * incident is kept for as long as that incident exists, even beyond a week. Once
 * the incident disappears it is resolved and retained for seven more days. The
 * alert id embeds the incident anchor (`lastProgressAt` or the first failing
 * tool_use id), so an old ack can never silence a newer incident.
 */
export const ALERT_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const ALERT_STALL_MINUTES = 8
const MAX_ID_LENGTH = 300
const CONTROL_RE = /[\u0000-\u001f\u007f]/

function validId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= MAX_ID_LENGTH && !CONTROL_RE.test(id)
}

function validTime(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

export function loadAlertStore(file, now = Date.now()) {
  const entries = {}
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const source = raw && typeof raw.entries === 'object' && raw.entries !== null ? raw.entries : {}
    for (const [id, value] of Object.entries(source)) {
      if (!validId(id) || !value || typeof value !== 'object') continue
      const entry = {}
      if (validTime(value.ackedAt)) entry.ackedAt = value.ackedAt
      if (validTime(value.resolvedAt)) entry.resolvedAt = value.resolvedAt
      if (validTime(value.detectedAt)) entry.detectedAt = value.detectedAt
      if (!entry.ackedAt && !entry.resolvedAt && !entry.detectedAt) continue
      // A resolved incident is only history; forget it after the retention window.
      if (entry.resolvedAt && now - entry.resolvedAt > ALERT_TTL_MS) continue
      entries[id] = entry
    }
  } catch {}
  return entries
}

export function saveAlertStore(file, entries) {
  const clean = {}
  for (const [id, value] of Object.entries(entries ?? {})) {
    if (!validId(id) || !value || typeof value !== 'object') continue
    const entry = {}
    if (validTime(value.ackedAt)) entry.ackedAt = value.ackedAt
    if (validTime(value.resolvedAt)) entry.resolvedAt = value.resolvedAt
    if (validTime(value.detectedAt)) entry.detectedAt = value.detectedAt
    if (Object.keys(entry).length > 0) clean[id] = entry
  }
  writeJsonAtomic(file, { version: 1, entries: clean }, 0o600)
}

export function createAlertStore({ file, now = () => Date.now() }) {
  let entries = loadAlertStore(file, now())

  function save() {
    saveAlertStore(file, entries)
  }

  return {
    file,
    get entries() {
      return entries
    },
    status(id) {
      return entries[id] ? { ...entries[id] } : {}
    },
    /** Persist an ack. Repeating the same ack changes nothing. */
    ack(id) {
      if (!validId(id)) return { ok: false, reason: 'invalid-alert-id' }
      const at = now()
      const previous = entries[id]
      if (previous?.ackedAt) return { ok: true, already: true, ackedAt: previous.ackedAt }
      const next = { ...(previous ?? {}) }
      next.ackedAt = at
      if (!next.detectedAt) next.detectedAt = at
      entries[id] = next
      try {
        save()
      } catch (error) {
        // Never keep an in-memory ack that did not reach disk: the queue file is
        // still present and must be retried, not mistaken for "already done".
        if (previous) entries[id] = previous
        else delete entries[id]
        throw error
      }
      return { ok: true, already: false, ackedAt: at }
    },
    /**
     * Reconcile against the active alert ids. Active incidents keep their ack
     * forever; disappeared ones get a resolvedAt and are pruned after 7 days.
     * A reappearing incident with the same id clears resolvedAt but keeps ack.
     */
    reconcile(activeIds, at = now()) {
      const active = activeIds instanceof Set ? activeIds : new Set(activeIds ?? [])
      const backup = JSON.parse(JSON.stringify(entries))
      let changed = false
      for (const id of active) {
        if (!validId(id)) continue
        const entry = entries[id] ?? {}
        if (!entry.detectedAt) {
          entry.detectedAt = at
          changed = true
        }
        if (entry.resolvedAt) {
          delete entry.resolvedAt
          changed = true
        }
        entries[id] = entry
      }
      for (const [id, entry] of Object.entries(entries)) {
        if (active.has(id)) continue
        if (!entry.resolvedAt) {
          entry.resolvedAt = at
          changed = true
        }
        if (entry.resolvedAt && at - entry.resolvedAt > ALERT_TTL_MS) {
          delete entries[id]
          changed = true
        }
      }
      if (changed) {
        try {
          save()
        } catch (error) {
          entries = backup
          throw error
        }
      }
    },
  }
}

export function stalledAlertId(itemId, lastProgressAt) {
  return `stalled:${itemId}:${lastProgressAt}`
}

export function loopingAlertId(itemId, streakKey) {
  return `looping:${itemId}:${streakKey}`
}

/**
 * Derive alerts from the freshly scanned items. Only sources with reliable
 * signals participate:
 *
 *   - DSH: an open turn with no activity for `stallMinutes`, suppressed while an
 *     approval is unresolved or the approval log cannot be read.
 *   - Claude Code: the same tool call failed three times in a row.
 *
 * mtime-only sources (OpenCode / Cursor / Gemini / hook-less Claude) never
 * produce a stalled alert.
 */
export function deriveAlerts(items, now, { stallMinutes = ALERT_STALL_MINUTES } = {}) {
  const alerts = []
  const threshold = Math.min(120, Math.max(1, Number(stallMinutes) || ALERT_STALL_MINUTES)) * 60_000
  for (const item of items ?? []) {
    if (item.source === 'dsh') {
      const eligible =
        item.status === 'running' &&
        item.waitingOnMe !== true &&
        item.hasUnresolvedApproval !== true &&
        item.approvalUncertain !== true &&
        typeof item.lastProgressAt === 'number' &&
        Number.isFinite(item.lastProgressAt)
      if (eligible && now - item.lastProgressAt >= threshold) {
        const minutes = Math.max(1, Math.round((now - item.lastProgressAt) / 60_000))
        alerts.push({
          id: stalledAlertId(item.id, item.lastProgressAt),
          itemId: item.id,
          source: item.source,
          kind: 'stalled',
          severity: 'warn',
          title: 'No activity',
          detail: `No activity for ${minutes}m`,
          minutes,
          detectedAt: now,
          since: item.lastProgressAt,
        })
      }
    }
    const recent =
      item.status === 'running' ||
      (typeof item.changedAt === 'number' && now - item.changedAt <= 30 * 60 * 1000)
    if (item.looping && Number(item.looping.count) >= 3 && recent) {
      const loop = item.looping
      alerts.push({
        id: loopingAlertId(item.id, loop.streakKey),
        itemId: item.id,
        source: item.source,
        kind: 'looping',
        severity: 'warn',
        title: 'Repeated failure',
        detail: `Same command failed ${loop.count} times`,
        tool: loop.tool,
        count: loop.count,
        detectedAt: now,
        since: typeof loop.since === 'number' && Number.isFinite(loop.since) ? loop.since : now,
      })
    }
  }
  return alerts.sort((a, b) => (a.since ?? 0) - (b.since ?? 0) || a.id.localeCompare(b.id))
}

/**
 * Attach ack metadata, set `item.alert` for detail views, and return the active,
 * unacked list that consumers show and count.
 */
export function applyAlertState(items, alerts, store, now = Date.now()) {
  try {
    store.reconcile(new Set(alerts.map((alert) => alert.id)), now)
  } catch {
    // Ack/reconcile persistence must never take down the refresh. The store
    // rolls back its in-memory mutation on failure; the queue action (if any)
    // remains for the next retry.
  }
  const decorated = []
  const byItem = new Map()
  for (const alert of alerts) {
    const status = store.status(alert.id)
    const enriched = {
      ...alert,
      detectedAt: status.detectedAt ?? alert.detectedAt,
      acked: Boolean(status.ackedAt),
    }
    if (status.ackedAt) enriched.ackedAt = status.ackedAt
    decorated.push(enriched)
    const current = byItem.get(alert.itemId)
    if (!current || (current.acked && !enriched.acked)) byItem.set(alert.itemId, enriched)
  }
  for (const item of items ?? []) {
    const alert = byItem.get(item.id)
    if (alert) item.alert = alert
    else delete item.alert
  }
  return decorated.filter((alert) => !alert.acked)
}
