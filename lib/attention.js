import fs from 'node:fs'
import { writeJsonAtomic } from './util.js'

export const REVIEW_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const REVIEW_WINDOW_MS = 72 * 60 * 60 * 1000
export const MAX_PINS = 3
export const PIN_STALE_MS = 7 * 24 * 60 * 60 * 1000
export const SNOOZE_PRESETS = new Set(['30m', '2h', 'tomorrow-9'])

export function loadReviewState(file, now = Date.now()) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const items = {}
    if (raw && typeof raw.items === 'object' && raw.items !== null) {
      for (const [id, at] of Object.entries(raw.items)) {
        if (typeof at === 'number' && now - at < REVIEW_TTL_MS) items[id] = at
      }
    }
    return { items, baselineAt: typeof raw?.baselineAt === 'number' ? raw.baselineAt : now }
  } catch {
    return { items: {}, baselineAt: now }
  }
}

export function saveReviewState(file, state) {
  writeJsonAtomic(file, state, 0o600)
}

export function loadAttentionFile(file, now = Date.now()) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const pinned = []
    for (const entry of Array.isArray(raw?.pinned) ? raw.pinned : []) {
      const item =
        typeof entry === 'string'
          ? { id: entry, at: now, missingSince: null }
          : entry && typeof entry.id === 'string'
            ? {
                id: String(entry.id),
                at: typeof entry.at === 'number' ? entry.at : now,
                missingSince: typeof entry.missingSince === 'number' ? entry.missingSince : null,
              }
            : null
      if (!item || pinned.some((pin) => pin.id === item.id)) continue
      pinned.push(item)
    }
    const snoozed = {}
    const source = raw && typeof raw.snoozed === 'object' && raw.snoozed !== null ? raw.snoozed : {}
    for (const [id, value] of Object.entries(source)) {
      const until = typeof value === 'number' ? value : value?.until
      if (typeof until !== 'number' || until <= now) continue
      snoozed[id] = {
        until,
        setAt: typeof value?.setAt === 'number' ? value.setAt : now,
        setCount: typeof value?.setCount === 'number' ? value.setCount : undefined,
      }
    }
    return { pinned: pinned.slice(0, MAX_PINS), snoozed }
  } catch {
    return { pinned: [], snoozed: {} }
  }
}

export function saveAttentionFile(file, state) {
  writeJsonAtomic(file, { version: 1, ...state }, 0o600)
}

export function snoozeUntilFor(preset, now = Date.now()) {
  if (preset === '30m') return now + 30 * 60 * 1000
  if (preset === '2h') return now + 2 * 60 * 60 * 1000
  if (preset !== 'tomorrow-9') return undefined
  const date = new Date(now)
  const target = new Date(date)
  target.setHours(9, 0, 0, 0)
  if (date.getHours() >= 9) target.setDate(target.getDate() + 1)
  return target.getTime()
}

export function countOfAttention(item) {
  if (typeof item.waitingCount === 'number') return item.waitingCount
  const match = String(item.statusText ?? '').match(/^(\d+)\s*未读/)
  return match ? Number(match[1]) : 1
}

export function snoozeClearedByActivity(item, snooze, now) {
  if (!snooze) return false
  if (snooze.until <= now) return true
  const newCount = countOfAttention(item)
  const oldCount = typeof snooze.setCount === 'number' ? snooze.setCount : newCount
  const newerChanged = typeof item.changedAt === 'number' && item.changedAt > snooze.setAt
  return Boolean((item.needsReview || item.waitingOnMe || item.status === 'waiting') && (newCount > oldCount || newerChanged))
}

/**
 * Apply pins and snoozes to the freshly scanned items.
 *
 * A pin survives a temporarily missing item for a week, then is dropped. A
 * snooze ends on expiry, on pin, or as soon as the item shows newer activity —
 * that is the difference between "later" and "never".
 */
export function applyAttention(items, attentionState, now, persist) {
  const byId = new Map(items.map((item) => [item.id, item]))
  let changed = false
  const nextPins = []
  for (const pin of attentionState.pinned) {
    const item = byId.get(pin.id)
    if (item) {
      if (pin.missingSince !== null) {
        pin.missingSince = null
        changed = true
      }
      item.pinned = true
      nextPins.push(pin)
      continue
    }
    if (typeof pin.missingSince !== 'number') {
      pin.missingSince = now
      changed = true
    }
    if (now - pin.missingSince < PIN_STALE_MS) {
      nextPins.push(pin)
    } else {
      changed = true
    }
  }
  if (nextPins.length !== attentionState.pinned.length) {
    attentionState.pinned = nextPins
    changed = true
  }
  for (const item of items) {
    if (item.pinned && attentionState.snoozed[item.id]) {
      delete attentionState.snoozed[item.id]
      changed = true
    }
  }
  for (const [id, snooze] of Object.entries(attentionState.snoozed)) {
    const item = byId.get(id)
    if (!item) {
      delete attentionState.snoozed[id]
      changed = true
      continue
    }
    if (snooze.until <= now) {
      delete attentionState.snoozed[id]
      changed = true
      continue
    }
    if (item.pinned) {
      delete attentionState.snoozed[id]
      changed = true
      continue
    }
    if (!item.needsReview && !item.waitingOnMe && item.status !== 'waiting') {
      delete attentionState.snoozed[id]
      changed = true
      continue
    }
    if (snoozeClearedByActivity(item, snooze, now)) {
      delete attentionState.snoozed[id]
      changed = true
      continue
    }
    item.snoozed = true
    item.snoozedUntil = snooze.until
  }
  if (changed && typeof persist === 'function') persist()
  return changed
}

/**
 * A finished item is "to review" only if it finished while deskward was up and
 * inside the review window, and has not been seen since its last change.
 */
export function needsReview(item, reviewState, now) {
  if (item.status !== 'done' && item.status !== 'failed') return false
  if (typeof item.changedAt !== 'number') return false
  if (now - item.changedAt > REVIEW_WINDOW_MS) return false
  if (item.changedAt <= reviewState.baselineAt) return false
  const at = reviewState.items[item.id]
  return typeof at !== 'number' || item.changedAt > at
}

export function createAttentionStore({ reviewedFile, attentionFile, now = Date.now() }) {
  const reviewState = loadReviewState(reviewedFile, now)
  const attentionState = loadAttentionFile(attentionFile, now)
  const saveReview = () => {
    try {
      saveReviewState(reviewedFile, reviewState)
      return true
    } catch {
      return false
    }
  }
  const saveAttention = () => {
    try {
      saveAttentionFile(attentionFile, attentionState)
    } catch {}
  }
  if (!fs.existsSync(reviewedFile)) saveReview()

  return {
    reviewState,
    attentionState,
    saveReview,
    saveAttention,
    markSeen(id, at = Date.now()) {
      if (typeof id !== 'string' || id.length === 0) return false
      const previous = reviewState.items[id]
      reviewState.items[id] = at
      if (!saveReview()) {
        // Never report success for an in-memory-only mark: the action queue keeps
        // the request so a disk failure is retried instead of losing the click.
        if (previous === undefined) delete reviewState.items[id]
        else reviewState.items[id] = previous
        return false
      }
      return true
    },
    markAllSeen(ids, at = Date.now()) {
      const previous = new Map()
      let count = 0
      for (const id of ids) {
        if (typeof id !== 'string' || id.length === 0) continue
        if (!previous.has(id)) previous.set(id, reviewState.items[id])
        reviewState.items[id] = at
        count += 1
      }
      if (count > 0 && !saveReview()) {
        for (const [id, value] of previous) {
          if (value === undefined) delete reviewState.items[id]
          else reviewState.items[id] = value
        }
        return 0
      }
      return count
    },
    pin(id, at = Date.now()) {
      if (attentionState.pinned.some((pin) => pin.id === id)) return { ok: true }
      if (attentionState.pinned.length >= MAX_PINS) return { ok: false, reason: 'pin-limit' }
      attentionState.pinned.push({ id, at, missingSince: null })
      delete attentionState.snoozed[id]
      saveAttention()
      return { ok: true }
    },
    unpin(id) {
      const before = attentionState.pinned.length
      attentionState.pinned = attentionState.pinned.filter((pin) => pin.id !== id)
      const changed = attentionState.pinned.length !== before
      if (changed) saveAttention()
      return changed
    },
    snooze(id, preset, item, at = Date.now()) {
      const until = snoozeUntilFor(preset, at)
      if (typeof until !== 'number') return { ok: false, reason: 'bad-preset' }
      attentionState.snoozed[id] = { until, setAt: at, setCount: countOfAttention(item ?? {}) }
      attentionState.pinned = attentionState.pinned.filter((pin) => pin.id !== id)
      saveAttention()
      return { ok: true, until }
    },
    unsnooze(id) {
      if (!attentionState.snoozed[id]) return false
      delete attentionState.snoozed[id]
      saveAttention()
      return true
    },
    apply(items, at = Date.now()) {
      return applyAttention(items, attentionState, at, saveAttention)
    },
    needsReview(item, at = Date.now()) {
      return needsReview(item, reviewState, at)
    },
  }
}
