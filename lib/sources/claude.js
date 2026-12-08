import fs from 'node:fs'
import path from 'node:path'
import { CLAUDE_FILES, CLAUDE_HEAD_BYTES, CLAUDE_TAIL_BYTES } from '../paths.js'
import { baseName, cleanMeta, clip, dayClock, newestFiles, readSlice, textBlocks } from '../util.js'
import { claudeStatusFromText } from '../claude-status.js'

const cache = new Map()

function assistantText(record) {
  if (record?.type !== 'assistant' || record?.message?.role !== 'assistant') return undefined
  return textBlocks(record.message.content)
}

function factsFor(entry, now) {
  const key = `${path.dirname(entry.file)}\u0000${entry.file}`
  const cached = cache.get(key)
  if (cached && cached.size === entry.size && cached.mtime === entry.mtime) return cached
  let text
  let cwd
  let sessionId
  let summary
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
      if (text) continue
      if (record.type !== 'user' || record.message?.role !== 'user') continue
      const content = record.message.content
      const part =
        typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content.find((block) => typeof block?.text === 'string')?.text
            : undefined
      if (typeof part === 'string' && part.trim()) text = part.replace(/\s+/g, ' ').trim()
    }
  } catch {}
  let phase = { status: 'idle' }
  try {
    const start = Math.max(0, entry.size - CLAUDE_TAIL_BYTES)
    const tail = readSlice(entry.file, start, entry.size - start)
    const lines = tail.split('\n')
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      let record
      try {
        record = JSON.parse(lines[index])
      } catch {
        continue
      }
      const candidate = assistantText(record)
      if (candidate && candidate.trim()) {
        summary = candidate
        break
      }
    }
    phase = claudeStatusFromText(tail, entry.mtime, now)
  } catch {}
  const facts = {
    size: entry.size,
    mtime: entry.mtime,
    text,
    cwd,
    sessionId: sessionId ?? path.basename(entry.file, '.jsonl'),
    summary,
    status: phase.status,
    waitingOnMe: phase.waitingOnMe === true,
    waitingKind: phase.waitingKind,
  }
  cache.set(key, facts)
  if (cache.size > 200) cache.clear()
  return facts
}

export function scanClaude({ now, roots }) {
  if (!fs.existsSync(roots.claudeRoot)) return []
  return newestFiles(roots.claudeRoot, '.jsonl', CLAUDE_FILES).map((entry) => {
    const facts = factsFor(entry, now)
    return {
      kind: 'claude',
      key: facts.sessionId,
      title: facts.text ? clip(facts.text, 80) : `${baseName(facts.cwd) ?? 'Claude Code'} · ${dayClock(entry.mtime)}`,
      subtitle: facts.cwd,
      status: facts.status,
      summary: facts.summary,
      waitingOnMe: facts.waitingOnMe,
      waitingKind: facts.waitingKind,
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
