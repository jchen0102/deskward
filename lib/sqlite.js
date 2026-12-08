import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runAllowlisted } from './util.js'

/**
 * Read a live SQLite database through a private copy of its main file and WAL
 * sidecars. `immutable=1` would ignore a WAL that has not been checkpointed,
 * which is exactly where Antigravity/Codex put their newest state.
 *
 * The copy is created in a private 0700 temp directory, every file is 0600, and
 * the directory is removed even when sqlite3 fails. No query is ever assembled
 * from shell text: sqlite3 receives one fixed argv vector.
 */
export async function querySqliteJson(database, query, options = {}) {
  if (!database || !fs.existsSync(database)) return []
  if (typeof query !== 'string' || query.length === 0) throw new Error('query required')
  let dir
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deskward-sqlite-'))
    fs.chmodSync(dir, 0o700)
    const copy = path.join(dir, path.basename(database))
    const pairs = [
      [database, copy],
      [`${database}-wal`, `${copy}-wal`],
      [`${database}-shm`, `${copy}-shm`],
    ]
    for (const [source, destination] of pairs) {
      if (!fs.existsSync(source)) continue
      fs.copyFileSync(source, destination)
      fs.chmodSync(destination, 0o600)
    }
    const result = await runAllowlisted(['sqlite3', '-readonly', '-json', copy, query], {
      timeoutMs: options.timeoutMs ?? 2_500,
    })
    if (!result.ok) throw new Error(result.stderr || result.error || `sqlite3 exit ${result.exitCode}`)
    const text = result.text.trim()
    return text ? JSON.parse(text) : []
  } catch (error) {
    if (options.failOpen === true) return []
    throw error
  } finally {
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {}
    }
  }
}

export function hasSqliteCli() {
  return new Promise((resolve) => {
    runAllowlisted(['sqlite3', '--version'], { timeoutMs: 1_500 }).then((result) => resolve(result.ok))
  })
}
