import fs from 'node:fs'
import { writeJsonAtomic } from './util.js'

export const COMPLETION_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const COMPLETION_GAP_MS = 30_000
export const DSH_COMPLETION_MIN_MS = 30_000

export const SCANNABLE_SOURCES = new Set([
  'antigravity',
  'codex',
  'claude',
  'cursor',
  'opencode',
  'gemini',
])

export function completionWithinWindow(completedAt, now, windowMs) {
  return typeof completedAt === 'number' && now - completedAt <= windowMs
}

export function loadCompletionsFile(file, now = Date.now()) {
  const entries = {}
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const source = raw && typeof raw.entries === 'object' && raw.entries !== null ? raw.entries : {}
    for (const [id, value] of Object.entries(source)) {
      const completedAt = typeof value === 'number' ? value : value?.completedAt
      if (typeof completedAt === 'number' && now - completedAt <= COMPLETION_TTL_MS) {
        entries[id] = { completedAt }
      }
    }
  } catch {}
  return entries
}

export function saveCompletionsFile(file, entries, now = Date.now()) {
  const clean = {}
  for (const [id, value] of Object.entries(entries ?? {})) {
    if (typeof value?.completedAt === 'number' && now - value.completedAt <= COMPLETION_TTL_MS) {
      clean[id] = { completedAt: value.completedAt }
    }
  }
  writeJsonAtomic(file, { version: 1, entries: clean }, 0o600)
  return clean
}

/**
 * Observe raw source statuses and remember only transitions that happened while
 * deskward was watching.
 *
 * Two invariants are load-bearing and covered by tests:
 *   1. `running -> waiting -> running` keeps the original `runningSince`, so an
 *      approval pause never restarts (or resets) the duration clock.
 *   2. `waiting` is never promoted to a completion; only a real drop to idle is.
 *      `idle` always clears `runningSince`.
 */
export function reconcileCompletions(observed, completions, items, now, options = {}) {
  const gapMs = options.gapMs ?? COMPLETION_GAP_MS
  const dshMinMs = options.dshMinMs ?? DSH_COMPLETION_MIN_MS
  const goalSessions = new Set((options.goalSessions ?? []).map((id) => String(id)))
  const nextObserved = { ...(observed ?? {}) }
  const nextCompletions = { ...(completions ?? {}) }
  const eligible = (items ?? []).filter((item) => {
    if (item.source === 'dsh') {
      const sessionId = String(item.jump?.sessionId ?? '')
      const subagent = item.statusText === 'subagent' || (Array.isArray(item.tags) && item.tags.includes('subagent'))
      return item.kind === 'session' && sessionId.length > 0 && !subagent && !goalSessions.has(sessionId)
    }
    return SCANNABLE_SOURCES.has(item.source) || item.custom === true
  })
  const present = new Set(eligible.map((item) => item.id))
  for (const [id, entry] of Object.entries(nextObserved)) {
    if (!present.has(id)) entry.missed = true
  }

  let changed = false
  for (const item of eligible) {
    const id = item.id
    const raw = item.status === 'waiting' ? 'waiting' : item.status === 'running' ? 'running' : 'idle'
    const prior = nextObserved[id]
    if (!prior || prior.missed || now - prior.lastSeenAt > gapMs) {
      nextObserved[id] = {
        status: raw,
        lastSeenAt: now,
        runningSince: raw === 'running' ? now : null,
        missed: false,
      }
      if (raw === 'running' && nextCompletions[id]) {
        delete nextCompletions[id]
        changed = true
      }
      continue
    }
    if (raw === 'waiting') {
      // Waiting is still in flight. A running -> waiting transition must not
      // become a completion, and the original runningSince is preserved for the
      // eventual waiting -> idle completion.
      prior.status = 'waiting'
      prior.lastSeenAt = now
      prior.missed = false
      if (nextCompletions[id]) {
        delete nextCompletions[id]
        changed = true
      }
      continue
    }
    if (raw === 'running') {
      // Keep the original start across running -> waiting -> running so an
      // approval pause cannot reset the completion floor.
      if (prior.status !== 'running' && prior.status !== 'waiting') prior.runningSince = now
      prior.status = 'running'
      prior.lastSeenAt = now
      prior.missed = false
      if (nextCompletions[id]) {
        delete nextCompletions[id]
        changed = true
      }
      continue
    }
    const wasActive = prior.status === 'running' || prior.status === 'waiting'
    if (wasActive && prior.runningSince) {
      const duration = now - (prior.runningSince ?? now)
      const longEnough = !(item.source === 'dsh' && duration < dshMinMs)
      if (longEnough) {
        nextCompletions[id] = { completedAt: now }
        changed = true
      }
    }
    prior.status = 'idle'
    prior.runningSince = null
    prior.lastSeenAt = now
    prior.missed = false
  }

  for (const [id, value] of Object.entries(nextCompletions)) {
    if (now - value.completedAt > COMPLETION_TTL_MS) {
      delete nextCompletions[id]
      changed = true
    }
  }
  if (Object.keys(nextObserved).length > 500) {
    for (const [id, entry] of Object.entries(nextObserved)) {
      if (!present.has(id) && now - (entry.lastSeenAt ?? 0) > 60 * 60 * 1000) delete nextObserved[id]
    }
  }
  return { observed: nextObserved, completions: nextCompletions, changed }
}

/**
 * Turn a revision observed while deskward was running into a `done` item.
 * Running/waiting items are never overridden: a stale completion must not hide a
 * turn that has started again.
 */
export function applyObservedCompletions(items, completions, now, windowMs) {
  for (const item of items) {
    const completion = completions[item.id]
    if (!completion || !completionWithinWindow(completion.completedAt, now, windowMs)) continue
    if (item.status === 'running' || item.status === 'waiting') continue
    item.observedCompletion = true
    item.rawStatus = item.status
    item.rawChangedAt = item.changedAt
    item.status = 'done'
    item.changedAt = completion.completedAt
  }
  return items
}

/** `startedAt` for one item: the source's own turn start, else the observed one. */
export function startedAtFor(item, observed) {
  if (item.status !== 'running') return undefined
  if (typeof item.startedAt === 'number') return item.startedAt
  const runningSince = observed?.[item.id]?.runningSince
  return typeof runningSince === 'number' ? runningSince : undefined
}
