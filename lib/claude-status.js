import crypto from 'node:crypto'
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
 *
 * The normalized input is hashed before it leaves this module. Raw commands and
 * arguments never appear in `looping`, alerts, status.json, /api/state, MCP
 * results, or the UI.
 */
export const LOOP_THRESHOLD = 3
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
 * Stable, non-reversible fingerprint for "the same call". Bash is normalized to
 * its command; every other tool uses a canonical, key-sorted JSON of its input.
 * Only the 16-hex SHA-256 prefix is ever kept.
 */
export function signatureHashFor(tool, input) {
  if (!input || typeof input !== 'object') return ''
  const raw = tool === 'Bash' ? String(input.command ?? '') : canonicalJson(input)
  const normalized = raw.replace(/\s+/g, ' ').trim()
  if (!normalized) return ''
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16)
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
 * `looping` is the visible same-signature streak. `failureIds`, `tailFailure`
 * and `firstFailureAt` let the source carry the streak across a tail-window roll
 * without ever exposing the command text.
 */
export function claudeStaticFromText(text) {
  const records = parseClaudeRecords(text)
  if (records.length === 0) {
    return {
      empty: true,
      lastRole: undefined,
      pendingTool: undefined,
      looping: undefined,
      failureIds: [],
      tailFailure: undefined,
      firstFailureAt: undefined,
    }
  }

  const calls = new Map()
  const ordered = []
  const seenResultIds = new Set()
  let streak = []
  let looping
  let failureIds = []
  let lastKnownFailure
  let firstFailureAt
  let lastRole
  let lastAssistant
  let firstUser
  let stopReason

  const resetFailures = () => {
    streak = []
    looping = undefined
    failureIds = []
    lastKnownFailure = undefined
    firstFailureAt = undefined
  }

  const noteFailure = (call) => {
    const previous = streak[streak.length - 1]
    if (call.name && previous && previous.name === call.name && previous.signatureHash === call.signatureHash) {
      streak.push(call)
      if (!failureIds.includes(call.id)) failureIds.push(call.id)
      lastKnownFailure = call
    } else {
      // A different command starts a new streak. The old looping alert must not
      // survive the switch.
      streak = [call]
      looping = undefined
      failureIds = [call.id]
      lastKnownFailure = call.name ? call : undefined
      firstFailureAt = call.at
    }
    if (call.name) {
      if (firstFailureAt === undefined && call.at !== undefined) firstFailureAt = call.at
      if (streak.length >= LOOP_THRESHOLD) {
        looping = {
          tool: call.name,
          count: streak.length,
          signatureHash: call.signatureHash,
          since: streak[0].at ?? call.at,
          streakKey: streak[0].id,
        }
      }
    }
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
          const name = String(block.name ?? 'tool')
          const call = {
            id,
            name,
            signatureHash: signatureHashFor(name, block.input),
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
        resetFailures()
      } else if (hasToolResult) {
        lastRole = 'tool_result'
      } else {
        lastRole = 'user'
      }
      for (const block of blocks) {
        if (block?.type !== 'tool_result' || !block.tool_use_id) continue
        const id = String(block.tool_use_id)
        // The same tool result can be replayed in a duplicated tail window.
        if (seenResultIds.has(id)) continue
        seenResultIds.add(id)
        const call = calls.get(id) ?? {
          id,
          name: undefined,
          signatureHash: undefined,
          isError: undefined,
          at: undefined,
        }
        call.isError = block.is_error === true
        call.resultAt = at
        if (!call.isError) {
          resetFailures()
          continue
        }
        noteFailure(call)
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
    failureIds,
    tailFailure: lastKnownFailure
      ? {
          id: lastKnownFailure.id,
          name: lastKnownFailure.name,
          signatureHash: lastKnownFailure.signatureHash,
          at: lastKnownFailure.at,
        }
      : undefined,
    firstFailureAt,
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
