import fs from 'node:fs'
import path from 'node:path'
import { CODEX_CATALOG_LIMIT, CODEX_FILES, CODEX_HEAD_BYTES, CODEX_TAIL_BYTES } from '../paths.js'
import { baseName, cleanMeta, clip, dayClock, firstJsonLine, newestFiles, readSlice, shortId, textBlocks } from '../util.js'

const cache = new Map()

export const CODEX_MARKERS = new Set(['task_started', 'task_complete', 'turn_aborted'])
const CODEX_PROGRESS = new Set(['task_complete', 'turn_aborted', 'item_completed', 'agent_message', 'user_message'])
export const CODEX_WAITING = new Map([
  ['exec_approval_request', 'approval'],
  ['apply_patch_approval_request', 'approval'],
  ['request_user_input', 'question'],
])
const CODEX_DB_CACHE_MS = 3_000

export const CODEX_DB_QUERY = `
  select thread_id,
         max(display_title) as display_title,
         max(cwd) as cwd,
         max(source_updated_at) as source_updated_at,
         max(source_kind) as source_kind,
         max(host_id) as host_id,
         max(active) as active,
         max(observed_at_ms) as observed_at_ms
  from (
    select t.thread_id as thread_id,
           c.display_title as display_title,
           c.cwd as cwd,
           c.source_updated_at as source_updated_at,
           c.source_kind as source_kind,
           coalesce(
             c.host_id,
             case when t.account_id != '' and t.user_id != ''
               then 'chatgpt:' || t.account_id || ':' || t.user_id
             end
           ) as host_id,
           1 as active,
           t.observed_at_ms as observed_at_ms
    from active_chat_turns t
    left join local_thread_catalog c on c.thread_id = t.thread_id
    union all
    select thread_id, display_title, cwd, source_updated_at, source_kind, host_id, 0 as active, null as observed_at_ms
    from local_thread_catalog
  )
  group by thread_id
  order by active desc, coalesce(source_updated_at, 0) desc
  limit ${CODEX_CATALOG_LIMIT};
`

let dbCache = { at: 0, rows: [] }

function codexAssistantText(record) {
  const payload = record?.payload
  if (record?.type === 'response_item' && payload?.type === 'message' && payload?.role === 'assistant') {
    return textBlocks(payload.content)
  }
  if (record?.type === 'event_msg' && payload?.type === 'agent_message') {
    return textBlocks(payload.content) ?? (typeof payload.message === 'string' ? payload.message : undefined)
  }
  return undefined
}

function readCodexTail(file, size) {
  const start = Math.max(0, size - CODEX_TAIL_BYTES)
  const text = readSlice(file, start, size - start)
  const lines = text.split('\n').filter((line) => line.trim().length > 0)
  let last
  let marker
  let lastAssistant
  let approval
  let newerProgress = false
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    let record
    try {
      record = JSON.parse(lines[index])
    } catch {
      continue
    }
    if (!last) last = record
    const payloadType = record?.payload?.type
    if (!marker && record?.type === 'event_msg' && CODEX_MARKERS.has(payloadType)) marker = payloadType
    if (!lastAssistant) {
      const textValue = codexAssistantText(record)
      if (textValue && textValue.trim()) lastAssistant = textValue
    }
    if (CODEX_WAITING.has(payloadType)) {
      // Reverse scan: a newer progress record means this (older) approval was
      // already handled. Never resurrect it as the current waiting state.
      if (!newerProgress && !approval) {
        const stamp = Date.parse(record?.timestamp ?? '')
        approval = {
          kind: CODEX_WAITING.get(payloadType),
          type: payloadType,
          tool: record?.payload?.tool ?? record?.payload?.name,
          at: Number.isFinite(stamp) ? stamp : undefined,
        }
      }
    } else if (CODEX_PROGRESS.has(payloadType) || record?.type === 'response_item') {
      newerProgress = true
    }
  }
  return { last, marker, lastAssistant, approval }
}

function firstCodexUserText(text) {
  for (const line of text.split('\n').slice(0, 200)) {
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    const payload = record?.payload
    if (record?.type === 'response_item' && payload?.type === 'message' && payload?.role === 'user') {
      const part = Array.isArray(payload.content) ? payload.content.find((item) => typeof item?.text === 'string') : undefined
      if (part?.text) return part.text.replace(/\s+/g, ' ').trim()
    }
    if (record?.type === 'event_msg' && payload?.type === 'user_message') {
      const value = payload.message ?? payload.text
      if (typeof value === 'string' && value.trim()) return value.replace(/\s+/g, ' ').trim()
    }
  }
  return undefined
}

function codexFacts(entry) {
  const cached = cache.get(entry.file)
  if (cached && cached.size === entry.size && cached.mtime === entry.mtime) return cached

  let sessionMeta
  let firstUserText
  try {
    const head = readSlice(entry.file, 0, Math.min(entry.size, CODEX_HEAD_BYTES))
    const record = firstJsonLine(head)
    if (record?.type === 'session_meta' && record.payload) sessionMeta = record.payload
    firstUserText = firstCodexUserText(head)
  } catch {}
  const { last, marker, lastAssistant, approval } = readCodexTail(entry.file, entry.size)
  const stamp = Date.parse(last?.timestamp ?? '')
  const facts = {
    size: entry.size,
    mtime: entry.mtime,
    sessionId: String(sessionMeta?.session_id ?? sessionMeta?.id ?? path.basename(entry.file, '.jsonl')),
    cwd: typeof sessionMeta?.cwd === 'string' ? sessionMeta.cwd : undefined,
    cliVersion: typeof sessionMeta?.cli_version === 'string' ? sessionMeta.cli_version : undefined,
    provider: typeof sessionMeta?.model_provider === 'string' ? sessionMeta.model_provider : undefined,
    origin: typeof sessionMeta?.source === 'string' ? sessionMeta.source : undefined,
    ordinal: typeof last?.ordinal === 'number' ? last.ordinal : undefined,
    changedAt: Number.isFinite(stamp) ? stamp : entry.mtime,
    marker,
    firstUserText,
    summary: lastAssistant,
    waitingKind: approval?.kind,
    waitingAt: approval?.at,
    approvalType: approval?.type,
    file: entry.file,
  }
  cache.set(entry.file, facts)
  if (cache.size > 200) cache.clear()
  return facts
}

function codexRolloutItems(now, roots) {
  if (!fs.existsSync(roots.codexRoot)) return []
  const items = []
  for (const entry of newestFiles(roots.codexRoot, '.jsonl', CODEX_FILES)) {
    const facts = codexFacts(entry)
    const waiting =
      facts.marker === 'task_started' &&
      facts.waitingKind &&
      typeof facts.waitingAt === 'number' &&
      now - facts.waitingAt < 15 * 60 * 1000
    const running = !waiting && facts.marker === 'task_started' && now - entry.mtime < 60 * 60 * 1000
    const status = waiting ? 'waiting' : running ? 'running' : 'idle'
    items.push({
      kind: 'codex',
      key: facts.sessionId,
      title: facts.firstUserText
        ? clip(facts.firstUserText, 80)
        : `${baseName(facts.cwd) ?? shortId(facts.sessionId)} · ${dayClock(facts.changedAt)}`,
      subtitle: facts.cwd,
      status,
      waitingOnMe: waiting,
      waitingKind: waiting ? facts.waitingKind : undefined,
      summary: facts.summary,
      meta: cleanMeta([
        typeof facts.ordinal === 'number' ? `${facts.ordinal} events` : '',
        facts.cliVersion ? `cli ${facts.cliVersion}` : '',
        facts.provider ?? '',
      ]),
      changedAt: facts.changedAt,
      tags: facts.origin ? [facts.origin] : [],
      transcriptPath: facts.file,
    })
  }
  return items
}

/**
 * Fold the Codex catalog over rollout items. `host_id` is the three-way routing
 * key: empty/local is this machine, `chatgpt:` is the web app, anything else is a
 * paired remote host that needs an explicit `hostId` query on the deep link.
 */
export function mergeCodexDbRows(items, rows) {
  const byKey = new Map(items.map((item) => [item.key, item]))
  for (const row of rows) {
    const key = String(row.thread_id ?? '')
    if (!key) continue
    const prior = byKey.get(key)
    const active = Number(row.active) > 0
    const seconds = Number(row.source_updated_at)
    const observed = Number(row.observed_at_ms)
    const changedAt = Number.isFinite(observed) && observed > 0
      ? observed
      : Number.isFinite(seconds) && seconds > 0
        ? seconds * 1000
        : prior?.changedAt
    const sourceKind = String(row.source_kind ?? '')
    const sourceLabel = sourceKind === 'chatgpt' ? 'ChatGPT' : sourceKind === 'vscode' ? 'vscode' : sourceKind
    const title = String(row.display_title ?? '').trim()
    const cwd = typeof row.cwd === 'string' && row.cwd.length > 0 ? row.cwd : prior?.subtitle
    const hostId = String(row.host_id ?? '')
    const chatgptHost = sourceKind === 'chatgpt' || hostId.startsWith('chatgpt:')
    const localHost = hostId === '' || hostId === 'local'
    const remoteHost = !localHost && !hostId.startsWith('chatgpt:')
    const encodedHost = remoteHost ? encodeURIComponent(hostId) : ''
    const hostQuery =
      encodedHost && /^[A-Za-z0-9:._%-]{1,200}$/.test(encodedHost) ? `?hostId=${encodedHost}` : ''
    let threadJump = prior?.jump ?? (chatgptHost ? { kind: 'app', app: 'ChatGPT' } : undefined)
    if (/^[A-Za-z0-9_-]{1,128}$/.test(key)) {
      if (chatgptHost) {
        threadJump = { kind: 'app', app: 'ChatGPT' }
      } else if (localHost && (sourceKind === 'vscode' || active)) {
        threadJump = { kind: 'url', url: `codex://threads/${key}` }
      } else if (remoteHost && hostQuery) {
        threadJump = { kind: 'url', url: `codex://threads/${key}${hostQuery}` }
      }
    }
    byKey.set(key, {
      ...(prior ?? { kind: 'codex', key }),
      key,
      title: clip(title || prior?.title || `Codex · ${shortId(key)}`, 80),
      subtitle: cwd,
      status: active ? 'running' : prior?.status ?? 'idle',
      summary: prior?.summary,
      changedAt,
      meta: cleanMeta([sourceLabel, ...(prior?.meta ?? [])]),
      tags: prior?.tags,
      jump: threadJump,
    })
  }
  return [...byKey.values()]
}

async function readCodexDb({ now, roots, sqlite }) {
  if (!fs.existsSync(roots.codexDb)) return []
  if (now - dbCache.at < CODEX_DB_CACHE_MS) return dbCache.rows
  try {
    const rows = await sqlite(roots.codexDb, CODEX_DB_QUERY)
    dbCache = { at: now, rows }
    return rows
  } catch {
    return dbCache.rows
  }
}

export async function scanCodex({ now, roots, sqlite }) {
  const rollout = codexRolloutItems(now, roots)
  const rows = await readCodexDb({ now, roots, sqlite })
  return mergeCodexDbRows(rollout, rows)
}

export const source = {
  id: 'codex',
  label: 'Codex',
  scope: 'session',
  probe({ roots }) {
    return fs.existsSync(roots.codexRoot) || fs.existsSync(roots.codexDb)
  },
  scan: scanCodex,
}
