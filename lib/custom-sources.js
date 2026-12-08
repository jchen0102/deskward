import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { writeJsonAtomic } from './util.js'

const ID_RE = /^[a-z][a-z0-9-]{1,30}$/
const SCHEME_RE = /^[a-z][a-z0-9-]{1,30}$/
const APP_RE = /^[A-Za-z0-9 ._-]{1,64}$/
const MAX_BYTES = 512 * 1024

let customCache = null

export function invalidateCustomSources() {
  customCache = null
}

export function validCustomSource(value) {
  if (!value || typeof value !== 'object') return false
  if (!ID_RE.test(String(value.id ?? ''))) return false
  if (typeof value.label !== 'string' || value.label.trim().length === 0 || value.label.length > 80) return false
  if (!ID_RE.test(String(value.kind ?? ''))) return false
  if (!['machine', 'process', 'session'].includes(String(value.scope ?? ''))) return false
  if (typeof value.probe !== 'function' || typeof value.scan !== 'function') return false
  return true
}

function safeList(value, pattern, limit) {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((entry) => typeof entry === 'string' && pattern.test(entry)).slice(0, limit))]
}

/**
 * Load user-owned local adapters (`custom-sources/*.mjs`).
 *
 * Intentionally fail-open: a broken private module never prevents the built-in
 * sources from loading, and a symlinked file is never followed.
 */
export async function loadCustomSources({ dir, schemesFile }) {
  if (customCache) return customCache
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const sources = []
  const ids = new Set()
  const apps = new Set()
  const schemes = new Set()
  let names = []
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.mjs')).sort()
  } catch {}
  for (const name of names) {
    const file = path.join(dir, name)
    try {
      const stat = fs.lstatSync(file)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid() || stat.size > MAX_BYTES) continue
      const module = await import(`${pathToFileURL(file).href}?v=${stat.mtimeMs}`)
      const entry = module.default ?? module
      if (!validCustomSource(entry) || ids.has(entry.id)) continue
      const source = {
        ...entry,
        custom: true,
        optional: true,
        jumpApps: safeList(entry.jumpApps, APP_RE, 16),
        jumpThreadSchemes: safeList(entry.jumpThreadSchemes, SCHEME_RE, 16),
      }
      ids.add(source.id)
      for (const app of source.jumpApps) apps.add(app)
      for (const scheme of source.jumpThreadSchemes) schemes.add(scheme)
      sources.push(source)
    } catch {}
  }
  customCache = { sources, apps: [...apps], schemes: [...schemes].sort() }
  try {
    writeJsonAtomic(schemesFile, { version: 1, schemes: customCache.schemes }, 0o600)
  } catch {}
  return customCache
}
