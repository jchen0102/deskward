import fs from 'node:fs'
import { OPENCODE_CACHE_MS } from '../paths.js'
import { baseName, clip, dayClock } from '../util.js'

export const OPENCODE_QUERY = `
  select id, title, directory, time_updated
  from session
  where parent_id is null and time_archived is null
  order by time_updated desc
  limit 16;
`

let cache = { at: 0, items: [] }

export function opencodeDatabase(roots) {
  return roots.opencodeDbs.find((candidate) => fs.existsSync(candidate))
}

export function openCodeItems(rows, now = Date.now()) {
  return (rows ?? [])
    .map((row) => {
      const raw = Number(row.time_updated)
      const changedAt = Number.isFinite(raw) && raw > 0 ? (raw < 1e12 ? raw * 1000 : raw) : undefined
      const directory = typeof row.directory === 'string' ? row.directory : undefined
      const sessionId = String(row.id ?? '')
      if (!sessionId) return null
      return {
        kind: 'opencode',
        key: sessionId,
        title: clip(String(row.title ?? '').trim() || baseName(directory) || `OpenCode ${sessionId.slice(0, 8)}`, 80),
        subtitle: directory,
        status: changedAt && now - changedAt < 3 * 60 * 1000 ? 'running' : 'idle',
        changedAt,
        meta: ['OpenCode'],
      }
    })
    .filter(Boolean)
}

export async function scanOpenCode({ now, roots, sqlite }) {
  if (now - cache.at < OPENCODE_CACHE_MS) return cache.items
  const database = opencodeDatabase(roots)
  if (!database) return []
  let rows
  try {
    rows = await sqlite(database, OPENCODE_QUERY)
  } catch {
    return cache.items
  }
  const items = openCodeItems(rows, now)
  cache = { at: now, items }
  return items
}

export const source = {
  id: 'opencode',
  label: 'OpenCode',
  scope: 'session',
  probe({ roots }) {
    return Boolean(opencodeDatabase(roots))
  },
  scan: scanOpenCode,
}
