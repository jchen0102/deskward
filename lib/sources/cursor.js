import fs from 'node:fs'
import path from 'node:path'
import { CURSOR_FILES, CURSOR_HEAD_BYTES, CURSOR_TAIL_BYTES } from '../paths.js'
import { baseName, clip, dayClock, newestFiles, readSlice, shortId, textBlocks } from '../util.js'

const cache = new Map()

function cursorText(value) {
  return textBlocks(value) ?? (typeof value === 'string' ? value : undefined)
}

function factsFor(entry) {
  const cached = cache.get(entry.file)
  if (cached && cached.size === entry.size && cached.mtime === entry.mtime) return cached
  let sessionId
  let cwd
  let firstUser
  let summary
  let lastRole

  let head = ''
  try {
    head = readSlice(entry.file, 0, Math.min(entry.size, CURSOR_HEAD_BYTES))
  } catch {}
  for (const line of head.split('\n').slice(0, 200)) {
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    if (!sessionId) sessionId = record.sessionId ?? record.session_id ?? record.conversationId ?? record.id
    if (!cwd) cwd = typeof record.cwd === 'string' ? record.cwd : typeof record.projectPath === 'string' ? record.projectPath : undefined
    if (firstUser) continue
    const role = record.role ?? record.message?.role
    if (role !== 'user') continue
    const value = cursorText(record.content ?? record.message?.content)
    if (value?.trim()) firstUser = value.replace(/\s+/g, ' ').trim()
  }

  try {
    const start = Math.max(0, entry.size - CURSOR_TAIL_BYTES)
    const tail = readSlice(entry.file, start, entry.size - start)
    const lines = tail.split('\n')
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      let record
      try {
        record = JSON.parse(lines[index])
      } catch {
        continue
      }
      const role = record.role ?? record.message?.role
      if (!lastRole) lastRole = role
      const value = cursorText(record.content ?? record.message?.content)
      if (!summary && role === 'assistant' && value?.trim()) summary = value
      if (!sessionId) sessionId = record.sessionId ?? record.session_id ?? record.conversationId ?? record.id
      if (!cwd) cwd = typeof record.cwd === 'string' ? record.cwd : typeof record.projectPath === 'string' ? record.projectPath : undefined
      if (role === 'assistant' && record.stop_reason === 'end_turn') break
    }
  } catch {}

  const facts = {
    size: entry.size,
    mtime: entry.mtime,
    sessionId: String(sessionId ?? path.basename(entry.file, '.jsonl')),
    cwd,
    firstUser,
    summary,
    lastRole,
  }
  cache.set(entry.file, facts)
  if (cache.size > 200) cache.clear()
  return facts
}

export function scanCursor({ now, roots }) {
  if (!fs.existsSync(roots.cursorProjects)) return []
  const items = []
  const transcriptSegment = `${path.sep}agent-transcripts${path.sep}`
  const subagentSegment = `${path.sep}subagents${path.sep}`
  for (const entry of newestFiles(roots.cursorProjects, '.jsonl', CURSOR_FILES * 4)) {
    // Agent transcripts only; `subagents/` are child runs, not desk-level sessions.
    if (!entry.file.includes(transcriptSegment) || entry.file.includes(subagentSegment)) continue
    if (items.length >= CURSOR_FILES) break
    const facts = factsFor(entry)
    const parts = entry.file.split(path.sep)
    const transcriptIndex = parts.lastIndexOf('agent-transcripts')
    const projectName = transcriptIndex > 0 ? parts[transcriptIndex - 1] : undefined
    const status = facts.lastRole === 'user' && now - entry.mtime < 10 * 60 * 1000 ? 'running' : 'idle'
    items.push({
      kind: 'cursor',
      key: facts.sessionId,
      title: facts.firstUser ? clip(facts.firstUser, 80) : `Cursor · ${shortId(facts.sessionId)} · ${dayClock(entry.mtime)}`,
      subtitle: facts.cwd || projectName,
      status,
      summary: facts.summary,
      changedAt: entry.mtime,
      meta: ['Cursor'],
      jump: { kind: 'app', app: 'Cursor' },
      transcriptPath: entry.file,
    })
  }
  return items
}

export const source = {
  id: 'cursor',
  label: 'Cursor',
  scope: 'session',
  probe({ roots }) {
    return fs.existsSync(roots.cursorProjects)
  },
  scan: scanCursor,
}
