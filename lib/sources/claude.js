import fs from 'node:fs'
import path from 'node:path'
import { CLAUDE_FILES, CLAUDE_HEAD_BYTES, CLAUDE_TAIL_BYTES } from '../paths.js'
import { baseName, cleanMeta, clip, dayClock, newestFiles, readSlice, textBlocks } from '../util.js'
import { claudeStaticFromText, claudeStatusFromFacts } from '../claude-status.js'

/**
 * Cache only byte-derived facts. The previous implementation cached the phase
 * too, which froze a long-quiet session at `running` until the file changed
 * again. Status and waiting are now recomputed from the current clock on every
 * scan.
 */
const cache = new Map()
// Cross-scan failure streaks, keyed by session. The tail window rolls, but the
// first failing tool_use id must survive so an old ack keeps covering the same
// incident instead of a new alert id appearing every time the window moves.
const streakStates = new Map()

function mergedLooping(sessionKey, facts, now) {
  const ids = Array.isArray(facts.failureIds) ? facts.failureIds : []
  const tail = facts.tailFailure
  if (!tail || ids.length === 0) {
    streakStates.delete(sessionKey)
    return facts.looping
  }
  const previous = streakStates.get(sessionKey)
  if (
    previous &&
    previous.tool === tail.name &&
    previous.signatureHash === tail.signatureHash &&
    ids.some((id) => previous.ids.has(id))
  ) {
    for (const id of ids) previous.ids.add(id)
    previous.updatedAt = now
    const count = previous.ids.size
    if (count < 3) return undefined
    return {
      tool: previous.tool,
      count,
      signatureHash: previous.signatureHash,
      since: previous.since,
      streakKey: previous.streakKey,
    }
  }
  const state = {
    tool: tail.name,
    signatureHash: tail.signatureHash,
    ids: new Set(ids),
    since: facts.firstFailureAt ?? tail.at ?? now,
    streakKey: ids[0],
    updatedAt: now,
  }
  streakStates.set(sessionKey, state)
  if (streakStates.size > 200) streakStates.clear()
  if (ids.length < 3) return facts.looping
  return {
    tool: state.tool,
    count: ids.length,
    signatureHash: state.signatureHash,
    since: state.since,
    streakKey: state.streakKey,
  }
}

function factsFor(entry) {
  const key = entry.file
  const cached = cache.get(key)
  if (cached && cached.size === entry.size && cached.mtime === entry.mtime) return cached

  let cwd
  let sessionId
  let firstUser
  try {
    const head = readSlice(entry.file, 0, Math.min(entry.size, CLAUDE_HEAD_BYTES))
    for (const line of head.split('\n').slice(0, 200)) {
      let record
      try {
        record = JSON.parse(line)
      } catch {
        continue
      }
      if (!cwd && typeof record.cwd === 'string') cwd = record.cwd
      if (!sessionId && record.sessionId) sessionId = String(record.sessionId)
      if (firstUser) continue
      if (record.type !== 'user' || record.message?.role !== 'user') continue
      const content = record.message.content
      const part =
        typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content.find((block) => typeof block?.text === 'string')?.text
            : undefined
      if (typeof part === 'string' && part.trim()) firstUser = part.replace(/\s+/g, ' ').trim()
    }
  } catch {}

  let tailFacts = { empty: true }
  try {
    const start = Math.max(0, entry.size - CLAUDE_TAIL_BYTES)
    const tail = readSlice(entry.file, start, entry.size - start)
    tailFacts = claudeStaticFromText(tail)
  } catch {}

  const facts = {
    size: entry.size,
    mtime: entry.mtime,
    text: firstUser,
    cwd,
    sessionId: sessionId ?? path.basename(entry.file, '.jsonl'),
    summary: tailFacts.lastAssistant,
    lastRole: tailFacts.lastRole,
    pendingTool: tailFacts.pendingTool,
    looping: tailFacts.looping,
    failureIds: tailFacts.failureIds ?? [],
    tailFailure: tailFacts.tailFailure,
    firstFailureAt: tailFacts.firstFailureAt,
  }
  cache.set(key, facts)
  if (cache.size > 200) cache.clear()
  return facts
}

export function scanClaude({ now, roots }) {
  if (!fs.existsSync(roots.claudeRoot)) return []
  return newestFiles(roots.claudeRoot, '.jsonl', CLAUDE_FILES).map((entry) => {
    const facts = factsFor(entry)
    const phase = claudeStatusFromFacts(facts, entry.mtime, now)
    const looping = mergedLooping(facts.sessionId, facts, now)
    return {
      kind: 'claude',
      key: facts.sessionId,
      title: facts.text ? clip(facts.text, 80) : `${baseName(facts.cwd) ?? 'Claude Code'} · ${dayClock(entry.mtime)}`,
      subtitle: facts.cwd,
      status: phase.status,
      summary: phase.summary,
      waitingOnMe: phase.waitingOnMe === true,
      waitingKind: phase.waitingKind,
      looping,
      meta: cleanMeta(['Claude Code']),
      changedAt: entry.mtime,
      transcriptPath: entry.file,
    }
  })
}

export const source = {
  id: 'claude',
  label: 'Claude Code',
  scope: 'session',
  probe({ roots }) {
    return fs.existsSync(roots.claudeRoot)
  },
  scan: scanClaude,
}
