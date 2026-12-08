import { textBlocks } from './util.js'

/**
 * Derive Claude Code's current phase from the last records in a session file.
 * Deliberately conservative: absence of a clear user/tool prompt or unresolved
 * tool call means idle, never a synthetic running window.
 */
export function claudeStatusFromText(text, mtimeMs, now = Date.now()) {
  const records = []
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue
    try {
      records.push(JSON.parse(line))
    } catch {}
  }
  if (records.length === 0) return { status: 'idle' }
  const toolUses = new Map()
  const toolResults = new Set()
  let lastRole
  let lastAssistant
  let stopReason
  for (const record of records) {
    const role = record.role ?? record.message?.role ?? record.type
    const content = record.message?.content ?? record.content
    if (role === 'assistant') {
      lastRole = 'assistant'
      const textValue = textBlocks(content)
      if (textValue?.trim()) lastAssistant = textValue
      if (record.message?.stop_reason !== undefined) stopReason = record.message.stop_reason
      else if (record.stop_reason !== undefined) stopReason = record.stop_reason
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === 'tool_use' && block.id) toolUses.set(String(block.id), block.name ?? 'tool')
        }
      }
    } else if (role === 'user') {
      lastRole = 'user'
      stopReason = undefined
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === 'tool_result' && block.tool_use_id) toolResults.add(String(block.tool_use_id))
        }
      }
    } else if (record.type === 'last-prompt') {
      lastRole = 'assistant'
    }
  }
  const pending = [...toolUses.entries()].filter(([id]) => !toolResults.has(id))
  const age = Math.max(0, now - (Number.isFinite(mtimeMs) ? mtimeMs : now))
  // An unresolved tool call is the current turn's state. A stale end_turn from
  // an earlier assistant record must not hide a pending approval/question.
  const latest = pending[pending.length - 1]
  if (latest && age <= 15 * 60 * 1000) {
    const [, name] = latest
    if (name === 'AskUserQuestion') {
      return { status: 'waiting', waitingOnMe: true, waitingKind: 'question', summary: lastAssistant }
    }
    return { status: 'running', summary: lastAssistant }
  }
  if (lastRole === 'assistant') {
    return { status: 'idle', summary: lastAssistant }
  }
  if (lastRole === 'user' && age <= 10 * 60 * 1000) return { status: 'running', summary: lastAssistant }
  return { status: 'idle', summary: lastAssistant }
}
