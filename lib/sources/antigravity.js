import fs from 'node:fs'
import { ANTIGRAVITY_CACHE_MS, ANTIGRAVITY_QUERY } from '../paths.js'
import { cleanMeta, clip, baseName } from '../util.js'

let cache = { at: 0, items: [] }

export function antigravityItems(rows, now = Date.now()) {
  return (rows ?? [])
    .map((row) => {
      const rawStatus = String(row.status ?? '').toUpperCase()
      const status = rawStatus.includes('WAITING')
        ? 'waiting'
        : rawStatus.includes('RUNNING') || rawStatus.includes('BUSY')
          ? 'running'
          : 'idle'
      const rawTitle = String(row.title ?? '').trim()
      if (!rawTitle && status !== 'running' && status !== 'waiting') return null
      const changedAt = Date.parse(String(row.last_modified_time ?? ''))
      let workspace
      try {
        const uris = JSON.parse(String(row.workspace_uris ?? '[]'))
        const first = Array.isArray(uris) ? String(uris[0] ?? '') : ''
        workspace = baseName(decodeURIComponent(first.replace(/^file:\/\//, '')))
      } catch {}
      const id = String(row.conversation_id ?? '')
      const title = rawTitle || (status === 'waiting' ? 'Antigravity waiting' : 'Antigravity running')
      return {
        kind: 'antigravity',
        key: id,
        title: clip(title, 90),
        subtitle: workspace || 'Antigravity',
        status,
        statusText: status === 'running' ? 'Antigravity' : status === 'waiting' ? 'Antigravity waiting' : undefined,
        waitingOnMe: status === 'waiting',
        waitingKind: status === 'waiting' ? 'approval' : undefined,
        meta: cleanMeta([`${Number(row.step_count) || 0} steps`]),
        changedAt: Number.isFinite(changedAt) ? changedAt : undefined,
        jump: { kind: 'app', app: 'Antigravity' },
      }
    })
    .filter(Boolean)
}

export async function scanAntigravity({ now, roots, sqlite }) {
  if (!fs.existsSync(roots.antigravityDb)) return []
  if (now - cache.at < ANTIGRAVITY_CACHE_MS) return cache.items
  let rows = []
  try {
    // The live DB is WAL-locked by Antigravity; query a private copy including
    // -wal/-shm so a BUSY turn is visible before its next checkpoint.
    rows = await sqlite(roots.antigravityDb, ANTIGRAVITY_QUERY)
  } catch {
    return cache.items
  }
  const items = antigravityItems(rows, now)
  cache = { at: now, items }
  return items
}

export const source = {
  id: 'antigravity',
  label: 'Antigravity',
  scope: 'session',
  probe({ roots }) {
    return fs.existsSync(roots.antigravityDb)
  },
  scan: scanAntigravity,
}
