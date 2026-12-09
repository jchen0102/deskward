import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { DSH_FILES, DSH_LOG_TAIL_BYTES } from '../paths.js'
import { baseName, cleanMeta, cleanSummary, clip, dayClock, readTailBytes } from '../util.js'

/**
 * DSH source — pure read-only, no plugin runtime required.
 *
 * The projection cache (`~/.dsh/storages/session_projcache/sessions/*.json`) is
 * the authoritative cheap view: title, open turn, pending questions, token/model
 * detail and the last turn outline. Approval waits are not projected there, so we
 * fold `approval/asked` / `approval/decided` out of the tail of the session log
 * when zstd decoding is available. Nothing is ever written into `~/.dsh`.
 */

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

const projectionCache = new Map()
const approvalCache = new Map()
const logPathCache = new Map()
// Unresolved approvals survive tail-window rolls, keyed by session and the
// current open-turn start sequence. Cleared only by a decision, turn boundary,
// a new turn, or the turn closing.
const approvalMemory = new Map()
const APPROVAL_MEMORY_TTL_MS = 24 * 60 * 60 * 1000

function textOf(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function pendingQuestionText(entry) {
  if (typeof entry?.question === 'string' && entry.question.trim()) return entry.question.trim()
  const questions = Array.isArray(entry?.questions) ? entry.questions : []
  for (const question of questions) {
    if (typeof question?.question === 'string' && question.question.trim()) return question.question.trim()
  }
  return undefined
}

/** Fold approval events into the currently pending set. */
export function foldApprovalEvents(events) {
  let pending = []
  for (const event of events ?? []) {
    if (!event || typeof event.type !== 'string') continue
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      pending = []
      continue
    }
    if (event.type === 'approval/asked') {
      const data = event.data ?? {}
      const id = String(data.id ?? '')
      // The same approval may be replayed by a duplicated frame; keep one entry.
      if (pending.some((entry) => entry.id === id)) continue
      pending = pending.concat([
        {
          id,
          toolName: textOf(data.toolName) ?? 'tool',
          reason: textOf(data.reason),
          at: typeof event.time === 'number' ? event.time : undefined,
        },
      ])
      continue
    }
    if (event.type === 'approval/decided') {
      const id = String(event.data?.id ?? '')
      pending = pending.filter((entry) => entry.id !== id)
    }
  }
  return pending
}

/**
 * Measure one zstd frame by walking its header and block table. Returns the exact
 * byte length, or undefined when the bytes are not a complete/frames we can
 * measure (for example the tail started in the middle of a frame).
 */
export function zstdFrameLength(buffer, offset) {
  if (!buffer || offset < 0 || offset + 6 > buffer.length) return undefined
  if (buffer.readUInt32LE(offset) !== 0xfd2fb528) return undefined
  let cursor = offset + 4
  const descriptor = buffer[cursor]
  cursor += 1
  const contentSizeFlag = descriptor >> 6
  const singleSegment = (descriptor >> 5) & 1
  const checksum = (descriptor >> 2) & 1
  const dictionaryFlag = descriptor & 3
  if (!singleSegment) {
    if (cursor >= buffer.length) return undefined
    cursor += 1
  }
  const dictionaryBytes = dictionaryFlag === 0 ? 0 : dictionaryFlag === 1 ? 1 : dictionaryFlag === 2 ? 2 : 4
  cursor += dictionaryBytes
  const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : contentSizeFlag === 1 ? 2 : contentSizeFlag === 2 ? 4 : 8
  cursor += contentSizeBytes
  while (cursor + 3 <= buffer.length) {
    const header = buffer[cursor] | (buffer[cursor + 1] << 8) | (buffer[cursor + 2] << 16)
    const lastBlock = header & 1
    const blockType = (header >> 1) & 3
    const blockSize = header >>> 3
    cursor += 3
    // 0 = raw, 1 = RLE (one byte only), 2 = compressed.
    cursor += blockType === 1 ? 1 : blockSize
    if (cursor > buffer.length) return undefined
    if (lastBlock) {
      if (checksum) cursor += 4
      return cursor <= buffer.length ? cursor - offset : undefined
    }
  }
  return undefined
}

/**
 * Decode every complete zstd frame contained in a buffer slice.
 *
 * DSH appends one independent frame per log batch. We measure each frame and
 * decode exactly its bytes, then advance past it: a decoder that happily spans
 * concatenated frames can never make us decode (or count) the same frame twice.
 * Unmeasurable frames still get a tolerant fallback, and duplicate text is
 * dropped, so a partial tail degrades instead of double counting.
 */
export function decodeZstdFrames(buffer) {
  const texts = []
  if (!buffer || buffer.length === 0) return texts
  const seen = new Set()
  const push = (decoded) => {
    if (!decoded || decoded.length === 0) return
    const text = decoded.toString('utf8')
    if (seen.has(text)) return
    seen.add(text)
    texts.push(text)
  }
  let offset = buffer.indexOf(ZSTD_MAGIC, 0)
  let tries = 0
  while (offset >= 0 && tries < 4_000) {
    tries += 1
    const length = zstdFrameLength(buffer, offset)
    if (length !== undefined) {
      try {
        push(zlib.zstdDecompressSync(buffer.subarray(offset, offset + length)))
      } catch {}
      offset = buffer.indexOf(ZSTD_MAGIC, offset + length)
      continue
    }
    try {
      push(zlib.zstdDecompressSync(buffer.subarray(offset)))
    } catch {}
    offset = buffer.indexOf(ZSTD_MAGIC, offset + 1)
  }
  return texts
}

export function parseApprovalEvents(buffer) {
  const bySeq = new Map()
  for (const text of decodeZstdFrames(buffer)) {
    for (const line of text.split('\n')) {
      if (!line.includes('approval/') && !line.includes('turn/')) continue
      let event
      try {
        event = JSON.parse(line)
      } catch {
        continue
      }
      if (!event || typeof event.type !== 'string') continue
      const seq = Number(event.seq)
      // Dedupe by seq: overlapping frame reads must not replay an event twice.
      const key = Number.isFinite(seq) && seq > 0 ? `seq:${seq}` : `raw:${line}`
      bySeq.set(key, event)
    }
  }
  return [...bySeq.values()].sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0))
}

export function dshLogAvailable() {
  return typeof zlib.zstdDecompressSync === 'function'
}

function resolveLogPath(sessionId, cwd, roots) {
  if (!sessionId) return undefined
  const cached = logPathCache.get(sessionId)
  if (cached && fs.existsSync(cached)) return cached
  if (typeof cwd === 'string' && path.isAbsolute(cwd)) {
    const slug = '-' + cwd.replace(/[\\/]/g, '-') + '-'
    const candidate = path.join(roots.dshSessionsRoot, slug, sessionId, 'session.v4.jsonl.zstd')
    if (fs.existsSync(candidate)) {
      logPathCache.set(sessionId, candidate)
      return candidate
    }
  }
  try {
    for (const dir of fs.readdirSync(roots.dshSessionsRoot)) {
      const candidate = path.join(roots.dshSessionsRoot, dir, sessionId, 'session.v4.jsonl.zstd')
      if (fs.existsSync(candidate)) {
        logPathCache.set(sessionId, candidate)
        return candidate
      }
    }
  } catch {}
  return undefined
}

/**
 * Read the approval state of the current turn.
 *
 * `valid` is the approval set shown as waiting (30 minute display window).
 * `unresolved` is every approval asked in this turn that has not been decided
 * and has not hit a turn boundary, regardless of age. The latter is the P0
 * signal that suppresses a stalled alert: an approval older than 30 minutes
 * stops being a waiting row, but must never be reclassified as "no activity".
 *
 * Approval asks are remembered per (session, openTurnStartSeq). A large log
 * append can push the original `approval/asked` record out of the 256 KiB tail;
 * the memory keeps that unresolved approval alive until a decision or boundary is
 * actually observed. If the tail is partial and does not contain the current
 * turn's start, the history is incomplete and `uncertain` suppresses stalls.
 */
function approvalMemoryFor(sessionId, facts, now) {
  if (!facts.openTurn) {
    approvalMemory.delete(sessionId)
    return undefined
  }
  const turnKey = String(facts.openTurnStartSeq ?? 'open')
  let record = approvalMemory.get(sessionId)
  if (!record || record.turnKey !== turnKey) {
    record = { turnKey, pending: new Map(), seenAt: now }
    approvalMemory.set(sessionId, record)
  }
  record.seenAt = now
  // Drop session memory that has not been observed for a day.
  for (const [id, entry] of approvalMemory) {
    if (now - entry.seenAt > APPROVAL_MEMORY_TTL_MS) approvalMemory.delete(id)
  }
  return record
}

function fillApprovalState(state, record, now) {
  if (!record) return
  const pending = [...record.pending.values()]
  state.unresolved = pending
  state.valid = pending.filter((entry) => typeof entry.at !== 'number' || now - entry.at < 30 * 60 * 1000)
}

function approvalState(sessionId, facts, roots, now) {
  const state = { valid: [], unresolved: [], uncertain: false, mtimeMs: undefined }
  if (!facts.openTurn) {
    approvalMemory.delete(sessionId)
    return state
  }
  const record = approvalMemoryFor(sessionId, facts, now)
  if (!dshLogAvailable()) {
    state.uncertain = true
    fillApprovalState(state, record, now)
    return state
  }
  const logPath = resolveLogPath(sessionId, facts.cwd, roots)
  if (!logPath) {
    state.uncertain = true
    fillApprovalState(state, record, now)
    return state
  }
  let stat
  try {
    stat = fs.statSync(logPath)
  } catch {
    state.uncertain = true
    fillApprovalState(state, record, now)
    return state
  }
  state.mtimeMs = stat.mtimeMs
  const key = `${stat.size}:${stat.mtimeMs}`
  const cached = approvalCache.get(logPath)
  let events
  let tailStart = 0
  if (cached && cached.key === key) {
    events = cached.events
    tailStart = cached.tailStart
  } else {
    const tail = readTailBytes(logPath, DSH_LOG_TAIL_BYTES)
    if (!tail) {
      state.uncertain = true
      fillApprovalState(state, record, now)
      return state
    }
    tailStart = tail.start
    try {
      events = parseApprovalEvents(tail.buffer)
    } catch {
      state.uncertain = true
      fillApprovalState(state, record, now)
      return state
    }
    approvalCache.set(logPath, { key, events, tailStart })
    if (approvalCache.size > 200) approvalCache.clear()
  }

  let hasTurnStart = false
  let ended = false
  const expectedStart = typeof facts.openTurnStartSeq === 'number' ? facts.openTurnStartSeq : undefined
  for (const event of events) {
    if (event.type === 'turn/start') {
      // Only the current turn's start proves the tail is complete enough; an
      // older turn's start must not mask a missing current-turn history.
      const seq = Number(event.seq)
      if (expectedStart === undefined || (Number.isFinite(seq) && seq === expectedStart)) {
        hasTurnStart = true
      }
      record.pending.clear()
      continue
    }
    if (event.type === 'turn/end') {
      ended = true
      record.pending.clear()
      continue
    }
    if (event.type === 'approval/asked') {
      const data = event.data ?? {}
      const id = String(data.id ?? '')
      if (!id) continue
      record.pending.set(id, {
        id,
        toolName: textOf(data.toolName) ?? 'tool',
        reason: textOf(data.reason),
        at: typeof event.time === 'number' ? event.time : undefined,
      })
      continue
    }
    if (event.type === 'approval/decided') {
      record.pending.delete(String(event.data?.id ?? ''))
    }
  }

  fillApprovalState(state, record, now)
  // A partial tail without the current turn's start cannot prove the turn's
  // first half had no approvals; a visible turn end also makes the projection
  // stale. Both are conservative reasons to skip stall detection.
  state.uncertain = (tailStart > 0 && !hasTurnStart) || ended
  return state
}

/**
 * Normalize one projection-cache record. Exported so tests can drive the exact
 * shapes observed on disk without inventing a second parser.
 */
export function dshFactsFromProjection(record, { sessionId, mtimeMs = Date.now(), now = Date.now() } = {}) {
  // Accept both the projection file wrapper ({ version, record }) and the record.
  const scope = record && typeof record.record === 'object' && record.record !== null ? record.record : record
  const identity = scope?.identity ?? {}
  const rows = scope?.rows ?? {}
  const listMeta = rows.sessionListMetadata?.val ?? {}
  const boundary = rows.turnBoundary?.val ?? {}
  const stats = rows.sessionStats?.val ?? {}
  const outline = rows.turnOutline?.val ?? {}
  const questions = rows.userQuestions?.val?.questions?.active
  const titleRow = typeof rows.title?.val === 'string' ? rows.title.val.trim() : ''
  const turns = Array.isArray(outline.turns) ? outline.turns : []
  const firstTurn = turns[0]
  const lastTurn = turns[turns.length - 1]
  const prompt = textOf(firstTurn?.prompt)
  const lastResponse = textOf(lastTurn?.response)
  const draft = textOf(outline.draft)
  const subagent = rows.subagent?.val?.identity
  const model = rows.modelSelection?.val?.lastUsed
  const openTurn = boundary.openTurnStartSeq !== null && boundary.openTurnStartSeq !== undefined
  const openTurnStartSeq = typeof boundary.openTurnStartSeq === 'number' ? boundary.openTurnStartSeq : null
  const lastMessageTime = Number(rows.timeContext?.val?.lastMessageTime)
  const activeQuestions = Array.isArray(questions) ? questions : []

  return {
    sessionId,
    cwd: textOf(identity.cwd),
    createdAt: typeof identity.createdAt === 'number' ? identity.createdAt : undefined,
    blank: listMeta.blank === true,
    title: titleRow || undefined,
    prompt,
    lastResponse,
    draft,
    openTurn,
    openTurnStartSeq,
    startedAt: typeof stats.openStep?.startTime === 'number' ? stats.openStep.startTime : undefined,
    steps: Number(stats.steps) || 0,
    lastTurnNumber: Number(boundary.lastTurn) || 0,
    questions: activeQuestions.map(pendingQuestionText).filter(Boolean),
    questionCount: activeQuestions.length,
    summaryText: lastResponse ?? (openTurn ? draft : undefined),
    subagentLabel: textOf(subagent?.label),
    model: textOf(model?.model),
    reasoningEffort: textOf(model?.reasoningEffort),
    preset: textOf(rows.agentPreset?.val),
    changedAt: Math.max(mtimeMs, Number.isFinite(lastMessageTime) && lastMessageTime > 0 ? lastMessageTime : 0),
    now,
  }
}

function projectionFacts(file, now) {
  let stat
  try {
    stat = fs.statSync(file)
  } catch {
    return undefined
  }
  const key = `${stat.size}:${stat.mtimeMs}`
  const cached = projectionCache.get(file)
  if (cached && cached.key === key) return { ...cached.facts, now }
  let record
  try {
    record = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
  const sessionId = path.basename(file, '.json')
  const facts = dshFactsFromProjection(record, { sessionId, mtimeMs: stat.mtimeMs, now })
  projectionCache.set(file, { key, facts })
  if (projectionCache.size > 200) projectionCache.clear()
  return { ...facts, now }
}

export function dshStatus({ facts, approvals }) {
  if (facts.questionCount > 0 && approvals.length > 0) return { status: 'waiting', kind: 'mixed' }
  if (facts.questionCount > 0) return { status: 'waiting', kind: 'question' }
  if (approvals.length > 0) return { status: 'waiting', kind: 'approval' }
  if (facts.openTurn) return { status: 'running', kind: undefined }
  return { status: 'idle', kind: undefined }
}

export function scanDsh({ now, roots }) {
  if (!fs.existsSync(roots.dshProjectionRoot)) return []
  let entries
  try {
    entries = fs.readdirSync(roots.dshProjectionRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const files = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const file = path.join(roots.dshProjectionRoot, entry.name)
    try {
      files.push({ file, mtime: fs.statSync(file).mtimeMs })
    } catch {}
  }
  files.sort((a, b) => b.mtime - a.mtime)

  const items = []
  for (const candidate of files.slice(0, DSH_FILES)) {
    const facts = projectionFacts(candidate.file, now)
    if (!facts) continue
    if (facts.blank && !facts.openTurn && facts.questionCount === 0) continue
    const approvals = approvalState(facts.sessionId, facts, roots, now)
    const { status, kind } = dshStatus({ facts, approvals: approvals.valid })
    if (status === 'idle' && !facts.title && !facts.prompt) continue
    const approval = approvals.valid[0]
    const waitingSummary =
      facts.questions[0] ??
      approval?.reason ??
      (approval ? `Approval needed: ${approval.toolName}` : undefined)
    const title =
      facts.title ||
      (facts.prompt ? clip(cleanSummary(facts.prompt, 80), 80) : undefined) ||
      `${baseName(facts.cwd) ?? 'DSH'} · ${dayClock(facts.createdAt ?? facts.changedAt)}`
    const logPath = resolveLogPath(facts.sessionId, facts.cwd, roots)
    const tags = facts.subagentLabel ? ['subagent'] : []
    const openTurn = facts.openTurn === true
    const lastProgressAt = Math.max(
      facts.changedAt ?? 0,
      openTurn && typeof approvals.mtimeMs === 'number' ? approvals.mtimeMs : 0,
    )
    const approvalUncertain = openTurn && approvals.uncertain === true
    const hasUnresolvedApproval = openTurn && approvals.unresolved.length > 0

    items.push({
      kind: 'session',
      key: facts.sessionId,
      title,
      subtitle: facts.cwd,
      status,
      statusText: facts.subagentLabel ? 'subagent' : undefined,
      meta: cleanMeta([
        facts.model ?? '',
        facts.preset ?? '',
        facts.steps > 0 ? `${facts.steps} steps` : '',
        facts.reasoningEffort ? `effort ${facts.reasoningEffort}` : '',
      ]),
      summary: waitingSummary !== undefined ? cleanSummary(waitingSummary) : cleanSummary(facts.summaryText ?? ''),
      waitingOnMe: status === 'waiting',
      waitingKind: kind === 'question' || kind === 'approval' || kind === 'mixed' ? kind : undefined,
      waitingCount: Math.max(1, facts.questionCount + approvals.valid.length),
      lastProgressAt,
      approvalUncertain,
      hasUnresolvedApproval,
      changedAt: facts.changedAt,
      startedAt: status === 'running' ? facts.startedAt : undefined,
      tags,
      jump: { kind: 'app', app: 'DeepSeek Harness' },
      transcriptPath: logPath,
    })
  }
  return items
}

export const source = {
  id: 'dsh',
  label: 'DSH',
  scope: 'session',
  probe({ roots }) {
    return fs.existsSync(roots.dshProjectionRoot)
  },
  scan: scanDsh,
}
