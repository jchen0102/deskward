import { makeItem } from '../util.js'
import { source as dsh } from './dsh.js'
import { source as antigravity } from './antigravity.js'
import { source as claude } from './claude.js'
import { source as codex } from './codex.js'
import { source as cursor } from './cursor.js'
import { source as opencode } from './opencode.js'
import { source as gemini } from './gemini.js'

/** The seven built-in read-only sources, treated as equal citizens. */
export const BUILTIN_SOURCES = [dsh, antigravity, claude, codex, cursor, opencode, gemini]

/** Run `fn` over `items` with at most `limit` promises in flight. */
export async function mapLimit(items, limit, fn) {
  const list = Array.isArray(items) ? items : []
  const results = new Array(list.length)
  const width = Math.max(1, Math.min(limit, list.length))
  let index = 0
  const workers = Array.from({ length: width }, async () => {
    while (true) {
      const current = index
      index += 1
      if (current >= list.length) return
      results[current] = await fn(list[current], current)
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * Scan every source independently. One failing source never hides the others,
 * and the returned report is what the workbench shows in its Sources drawer.
 */
export async function scanSources({
  now = Date.now(),
  home,
  roots,
  sqlite,
  sources = BUILTIN_SOURCES,
  custom = [],
  concurrency = 4,
}) {
  const all = [...sources, ...custom]
  const env = { now, home, roots, sqlite }
  const reports = await mapLimit(all, concurrency, async (source) => {
    const startedAt = Date.now()
    const label = source.label ?? source.id
    const report = {
      id: String(source.id),
      label,
      scope: source.scope ?? 'session',
      custom: source.custom === true,
      available: false,
      ok: false,
      count: 0,
      items: [],
    }
    try {
      if (typeof source.probe === 'function') report.available = (await source.probe(env)) !== false
      else report.available = true
      if (!report.available) {
        report.ok = true
        report.ms = Date.now() - startedAt
        return report
      }
      const raw = await source.scan(env)
      const kind = String(source.kind ?? source.id)
      const items = []
      for (const entry of Array.isArray(raw) ? raw : []) {
        if (!entry || typeof entry !== 'object') continue
        const item = makeItem(String(source.id), String(entry.kind ?? kind), entry)
        if (source.custom === true) item.custom = true
        items.push(item)
      }
      report.items = items
      report.count = items.length
      report.ok = true
    } catch (error) {
      report.error = String(error?.message ?? error).slice(0, 200)
    }
    report.ms = Date.now() - startedAt
    return report
  })

  const seen = new Set()
  const items = []
  for (const report of reports) {
    for (const item of report.items) {
      if (!item || !item.id || seen.has(item.id)) continue
      seen.add(item.id)
      items.push(item)
    }
  }
  return {
    items,
    reports: reports.map(({ items: _items, ...rest }) => rest),
  }
}
