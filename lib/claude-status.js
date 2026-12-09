import { textBlocks } from './util.js'

/**
 * Claude Code phase + repetition detection.
 *
 * Two jobs are deliberately separated:
 *
 *   `claudeStaticFromText`  parses only facts that depend on file bytes. It is
 *                           safe to cache by (size, mtime).
 *   `claudeStatusFromFacts` applies the current clock, so a file that stopped
 *                           changing for 16 minutes always turns idle.
 *
 * Repetition counting is per tool_use.id, not per line: Anthropic encodes tool
 * results inside `role: "user"` records, so treating every user record as a new
 * instruction would erase the streak after every failure. Only a user record
 * carrying real text (not just tool_result blocks) resets it.
 */
export const LOOP_THRESHOLD = 3
const MAX_SIGNATURE = 400
const MAX_INPUT_DEPTH = 4

function timestampOf(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string' || value.length === 0) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function canonicalJson(value, depth = 0) {
  if (value === null || value === undefined) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value)
  if (depth >= MAX_INPUT_DEPTH) return '"…"'
  if (Array.isArray(value)) {
    return `[${value.slice(0, 30).map((entry) => canonicalJson(entry, depth + 1)).join(',')}]`
  }
  const keys = Object.keys(value).sort().slice(0, 40)
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key], depth + 1)}`).join(',')}}`
}

/**
 * Stable signature for "the same call". Bash is normalized to its command (the
 * common retry shape); every other tool uses a canonical, key-sorted JSON of its
 * input so identical Edit/Write retries compare equal.
 */
export function inputSignatureFor(tool, input) {
  if (!input || typeof input !== 'object') return ''
  const raw = tool === 'Bash' ? String(input.command ?? '') : canonicalJson(input)
  return raw.replace(/\s+/g, ' ').trim().slice(0, MAX_SIGNATURE)
}

export function parseClaudeRecords(text) {
  const records = []
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue
    try {
      const record = JSON.parse(line)
      if (record && typeof record === 'object') records.push(record)
    } catch {}
  }
  return records
}

/**
 * Static facts for one tail window.
 *
 * Returns lastRole, lastAssistant, firstUser, pendingTool, looping and the
 * current failure streak. Nothing here reads the clock.
 */
export function claudeStaticFromText(text) {
  const records = parseClaudeRecords(text)
  if (records.length === 0) return { empty: true, lastRole: undefined, pendingTool: undefined, looping: undefined }

  const calls = new Map()
  const ordered = []
  let streak = []
  let looping
  let lastRole
  let lastAssistant
  let firstUser
  let stopReason

  const resetStreak = () => {
    streak = []
    looping = undefined
  }

  for (const record of records) {
    const role = record.role ?? record.message?.role ?? record.type
    const content = record.message?.content ?? record.content
    const at = timestampOf(record.timestamp)

    if (role === 'assistant') {
      lastRole = 'assistant'
      const textValue = textBlocks(content)
      if (textValue?.trim()) lastAssistant = textValue
      if (record.message?.stop_reason !== undefined) stopReason = record.message.stop_reason
      else if (record.stop_reason !== undefined) stopReason = record.stop_reason
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type !== 'tool_use' || !block.id) continue
          const id = String(block.id)
          if (calls.has(id)) continue
          const call = {
            id,
            name: String(block.name ?? 'tool'),
            signature: inputSignatureFor(block.name, block.input),
            isError: undefined,
            at,
          }
          calls.set(id, call)
          ordered.push(call)
        }
      }
      continue
    }

    if (role === 'user') {
      const blocks = Array.isArray(content) ? content : []
      const userText = typeof content === 'string' ? content.trim() : textBlocks(content)?.trim()
      const hasToolResult = blocks.some((block) => block?.type === 'tool_result')
      if (userText) {
        if (!firstUser) firstUser = userText
        lastRole = 'user'
        // A real new instruction resets the failure streak. A tool_result-only
        // record must never reach this branch.
        resetStreak()
      } else if (hasToolResult) {
        lastRole = 'tool_result'
      } else {
        lastRole = 'user'
      }
      for (const block of blocks) {
        if (block?.type !== 'tool_result' || !block.tool_use_id) continue
        const call = calls.get(String(block.tool_use_id))
        if (!call) continue
        call.isError = block.is_error === true
        call.resultAt = at
        if (!call.isError) {
          resetStreak()
          continue
        }
        const previous = streak[streak.length - 1]
        if (previous && previous.name === call.name && previous.signature === call.signature) {
          streak.push(call)
        } else {
          streak = [call]
        }
        if (streak.length >= LOOP_THRESHOLD) {
          looping = {
            tool: call.name,
            count: streak.length,
            signature: call.signature,
            since: streak[0].at ?? call.resultAt,
            streakKey: streak[0].id,
          }
        }
      }
      continue
    }

    if (record.type === 'last-prompt') lastRole = 'assistant'
  }

  let pendingTool
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    if (ordered[index].isError === undefined) {
      pendingTool = { id: ordered[index].id, name: ordered[index].name }
      break
    }
  }

  return {
    empty: false,
    lastRole,
    lastAssistant,
    firstUser,
    stopReason,
    pendingTool,
    looping,
  }
}

/**
 * Time-dependent projection. A pending tool call older than 15 minutes is no
 * longer "running"; a plain user turn older than 10 minutes is idle.
 */
export function claudeStatusFromFacts(facts, mtimeMs, now = Date.now()) {
  const age = Math.max(0, now - (Number.isFinite(mtimeMs) ? mtimeMs : now))
  const pending = facts?.pendingTool
  if (pending && age <= 15 * 60 * 1000) {
    if (pending.name === 'AskUserQuestion') {
      return { status: 'waiting', waitingOnMe: true, waitingKind: 'question', summary: facts.lastAssistant }
    }
    return { status: 'running', summary: facts.lastAssistant }
  }
  if (facts?.lastRole === 'assistant') {
    return { status: 'idle', summary: facts.lastAssistant }
  }
  if ((facts?.lastRole === 'user' || facts?.lastRole === 'tool_result') && age <= 10 * 60 * 1000) {
    return { status: 'running', summary: facts.lastAssistant }
  }
  return { status: 'idle', summary: facts.lastAssistant }
}

/** Backwards-compatible one-shot helper used by older callers/tests. */
export function claudeStatusFromText(text, mtimeMs, now = Date.now()) {
  const facts = claudeStaticFromText(text)
  const phase = claudeStatusFromFacts(facts, mtimeMs, now)
  return { ...phase, looping: facts.looping, lastRole: facts.lastRole }
}
