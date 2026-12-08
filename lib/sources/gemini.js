import fs from 'node:fs'
import path from 'node:path'
import { GEMINI_FILES, GEMINI_HEAD_BYTES, GEMINI_TAIL_BYTES } from '../paths.js'
import { baseName, clip, dayClock, newestFiles, readHead, readSlice, textBlocks } from '../util.js'

function geminiText(value) {
  return textBlocks(value) ?? (typeof value === 'string' ? value : undefined)
}

function geminiRecords(file, size) {
  const head = readHead(file, Math.min(size, GEMINI_HEAD_BYTES))
  const trimmed = head.trim()
  if (!trimmed) return []
  if (trimmed.startsWith('{')) {
    try {
      const object = JSON.parse(trimmed)
      if (Array.isArray(object.messages)) return object.messages
      if (Array.isArray(object.history)) return object.history
      return [object]
    } catch {}
  }
  if (trimmed.startsWith('[')) {
    try {
      const array = JSON.parse(trimmed)
      if (Array.isArray(array)) return array
    } catch {}
  }
  const tailStart = Math.max(0, size - GEMINI_TAIL_BYTES)
  const text = size <= GEMINI_HEAD_BYTES ? head : readSlice(file, tailStart, size - tailStart)
  const records = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      records.push(JSON.parse(line))
    } catch {}
  }
  return records
}

function geminiFacts(file, size) {
  const records = geminiRecords(file, size)
  let sessionId
  let projectPath
  try {
    const head = readHead(file, Math.min(size, GEMINI_HEAD_BYTES)).trim()
    if (head.startsWith('{')) {
      const root = JSON.parse(head)
      if (root && !Array.isArray(root)) {
        sessionId = root.sessionId ?? root.session_id
        projectPath = root.projectPath ?? root.project_path
      }
    }
  } catch {}
  let firstUser
  let summary
  let lastRole
  for (const record of records) {
    if (!sessionId) sessionId = record.sessionId ?? record.session_id ?? record.id
    if (!projectPath) projectPath = record.projectPath ?? record.project_path ?? record.cwd
    const role = record.role ?? record.author ?? record.type
    const content = geminiText(record.content ?? record.message?.content ?? record.parts ?? record.text)
    if (role === 'user' && !firstUser && content?.trim()) firstUser = content.replace(/\s+/g, ' ').trim()
    if (['model', 'gemini', 'assistant'].includes(role)) {
      lastRole = role
      if (content?.trim()) summary = content
    } else if (role === 'user') {
      lastRole = role
    }
  }
  return { sessionId, projectPath, firstUser, summary, lastRole }
}

export function scanGemini({ now, roots }) {
  if (!fs.existsSync(roots.geminiRoot)) return []
  const chatSegment = `${path.sep}chats${path.sep}`
  const entries = [...newestFiles(roots.geminiRoot, '.json', GEMINI_FILES), ...newestFiles(roots.geminiRoot, '.jsonl', GEMINI_FILES)]
    .filter((entry) => entry.file.includes(chatSegment))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, GEMINI_FILES)
  return entries.map((entry) => {
    const facts = geminiFacts(entry.file, entry.size)
    const sessionId = String(facts.sessionId ?? path.basename(entry.file).replace(/\.jsonl?$/, ''))
    const running = facts.lastRole === 'user' && now - entry.mtime < 10 * 60 * 1000
    return {
      kind: 'gemini',
      key: sessionId,
      title: facts.firstUser ? clip(facts.firstUser, 80) : `Gemini · ${dayClock(entry.mtime)}`,
      subtitle: facts.projectPath || baseName(path.dirname(path.dirname(entry.file))),
      status: running ? 'running' : 'idle',
      summary: facts.summary,
      changedAt: entry.mtime,
      meta: ['Gemini CLI'],
      transcriptPath: entry.file,
    }
  })
}

export const source = {
  id: 'gemini',
  label: 'Gemini CLI',
  scope: 'session',
  probe({ roots }) {
    return fs.existsSync(roots.geminiRoot)
  },
  scan: scanGemini,
}
