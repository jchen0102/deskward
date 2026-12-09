import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { ACTIONS_DIR, DAEMON_FILE, SCAN_HOME, STATUS_FILE, rootsFor } from './paths.js'
import { writeJsonAtomic } from './util.js'
import { zstdFrameLength } from './sources/dsh.js'

/**
 * Zero-dependency MCP control plane over stdio.
 *
 * Tool results are ordinary JSON text content. Nothing outside the protocol is
 * ever written to stdout. Every tool is explicit about its online/offline
 * boundary; `read_tail` is the only tool that reads transcript bytes and it
 * refuses anything outside a known built-in source root.
 */
const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

const RAW_READ_BYTES = 128 * 1024
const MAX_DECOMPRESSED_BYTES = 256 * 1024
const MAX_TEXT_BYTES = 8192
const MAX_TASKS = 100
const DEFAULT_TASKS = 20
const CONTROL_RE = /[\u0000-\u001f\u007f]/
const LOOPBACK_URL_RE = /^http:\/\/127\.0\.0\.1:\d+\/$/

const TRANSCRIPT_ROOTS = {
  dsh: (roots) => roots.dshSessionsRoot,
  claude: (roots) => roots.claudeRoot,
  codex: (roots) => roots.codexRoot,
  cursor: (roots) => roots.cursorProjects,
  gemini: (roots) => roots.geminiRoot,
}

const TOOLS = [
  {
    name: 'deskward_status',
    description:
      'Return the local desk summary: offline flag, snapshot age, global stats and active unacknowledged anomalies. Reads the loopback daemon when it is running, otherwise the on-disk status.json snapshot.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'deskward_list_tasks',
    description:
      'List local agent tasks, optionally filtered by status/source and anomalies. Online mode filters the complete list before truncating; offline mode uses the status.json snapshot. Transcript paths are never returned.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: 'Exact item status, e.g. waiting, running, idle, done.' },
        source: { type: 'string', description: 'Exact source id: dsh, codex, claude, cursor, opencode, gemini, antigravity.' },
        onlyAlerts: { type: 'boolean', description: 'Only items with an active, unacknowledged alert.' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_TASKS, description: 'Maximum items to return (default 20).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'deskward_read_tail',
    description:
      'Read a bounded tail of one built-in source transcript by item id. Requires the local daemon (offline snapshots contain no transcript paths). Rejects custom sources, arbitrary paths, symlinks escaping the source root and unsupported formats. Credentials are redacted before the text is truncated to 8192 UTF-8 bytes.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Exact deskward item id from deskward_list_tasks.' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'deskward_ack_alert',
    description:
      'Queue an acknowledgement for one anomaly alert id. The daemon consumes it from actions/ and persists it in alerts.json; queuing while offline is honest and idempotent.',
    inputSchema: {
      type: 'object',
      properties: { alertId: { type: 'string', description: 'Exact alert id from deskward_status or deskward_list_tasks.' } },
      required: ['alertId'],
      additionalProperties: false,
    },
  },
  {
    name: 'deskward_mark_seen',
    description:
      'Queue a review acknowledgement for one task id. The daemon consumes it from actions/ and persists it in reviewed.json; queuing while offline is honest and idempotent.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Exact deskward item id.' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
]

function isId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 300 && !CONTROL_RE.test(value)
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function daemonCoordinates() {
  try {
    const daemon = JSON.parse(fs.readFileSync(DAEMON_FILE, 'utf8'))
    if (!daemon || typeof daemon.url !== 'string' || !LOOPBACK_URL_RE.test(daemon.url)) return undefined
    if (!pidAlive(daemon.pid)) return undefined
    return daemon
  } catch {
    return undefined
  }
}

function readSnapshot() {
  try {
    return JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'))
  } catch {
    return undefined
  }
}

async function fetchState({ full = false } = {}) {
  const daemon = daemonCoordinates()
  if (daemon) {
    try {
      const response = await fetch(`${daemon.url}api/state${full ? '?full=1' : ''}`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(1500),
      })
      if (response.ok) return { offline: false, state: await response.json() }
    } catch {}
  }
  return { offline: true, snapshot: readSnapshot() }
}

function emptyStats() {
  return { total: 0, alerts: 0, waiting: 0, toReview: 0, executing: 0, pinned: 0, snoozed: 0, done: 0, sources: 0, sourcesTotal: 0 }
}

function publicItem(item) {
  const {
    transcriptPath: _transcriptPath,
    lastProgressAt: _lastProgressAt,
    approvalUncertain: _approvalUncertain,
    hasUnresolvedApproval: _hasUnresolvedApproval,
    looping: _looping,
    ...rest
  } = item ?? {}
  return rest
}

function isOnline() {
  return Boolean(daemonCoordinates())
}

function queueAction(payload) {
  const file = path.join(
    ACTIONS_DIR,
    `mcp-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.json`,
  )
  writeJsonAtomic(file, payload, 0o600)
  return file
}

function readTailBuffer(file, maxBytes) {
  let stat
  try {
    stat = fs.statSync(file)
  } catch {
    return undefined
  }
  const start = Math.max(0, stat.size - maxBytes)
  const length = Math.min(maxBytes, stat.size)
  const buffer = Buffer.alloc(length)
  let fd
  try {
    fd = fs.openSync(file, 'r')
    const bytes = fs.readSync(fd, buffer, 0, length, start)
    return { buffer: buffer.subarray(0, bytes), size: stat.size, start, read: bytes }
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {}
    }
  }
}

async function decompressFrameTail(frame, maxBytes) {
  return new Promise((resolve) => {
    const stream = zlib.createZstdDecompress()
    let tail = Buffer.alloc(0)
    let total = 0
    let done = false
    const finish = (truncated) => {
      if (done) return
      done = true
      try {
        stream.destroy()
      } catch {}
      resolve({ buffer: tail, truncated })
    }
    stream.on('data', (chunk) => {
      if (done) return
      total += chunk.length
      tail = tail.length === 0 ? chunk : Buffer.concat([tail, chunk])
      if (tail.length > maxBytes) tail = tail.subarray(tail.length - maxBytes)
    })
    stream.on('end', () => finish(total > maxBytes))
    stream.on('error', () => finish(true))
    stream.end(frame)
  })
}

async function decodeZstdTail(buffer, maxBytes) {
  if (typeof zlib.createZstdDecompress !== 'function') {
    const error = new Error('zstd_unavailable')
    error.code = 'zstd_unavailable'
    throw error
  }
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const frames = []
  let offset = buffer.indexOf(magic, 0)
  while (offset >= 0 && frames.length < 2_000) {
    const length = zstdFrameLength(buffer, offset)
    if (length === undefined) {
      offset = buffer.indexOf(magic, offset + 1)
      continue
    }
    frames.push({ offset, length })
    offset = buffer.indexOf(magic, offset + length)
  }
  if (frames.length === 0) {
    const error = new Error('no_readable_frames')
    error.code = 'no_readable_frames'
    throw error
  }
  const parts = []
  let remaining = maxBytes
  let truncated = false
  // The newest frames matter most: decode backwards, then re-order the buffers.
  for (let index = frames.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const frame = frames[index]
    const decoded = await decompressFrameTail(buffer.subarray(frame.offset, frame.offset + frame.length), remaining)
    parts.unshift(decoded.buffer)
    remaining -= decoded.buffer.length
    if (decoded.truncated) {
      truncated = true
      break
    }
    if (remaining <= 0) {
      if (index > 0) truncated = true
      break
    }
  }
  return { text: Buffer.concat(parts).toString('utf8'), truncated }
}

/**
 * Remove the common bearer/token shapes BEFORE any truncation, so a cut cannot
 * leave half a credential behind.
 */
export function redactSecrets(text) {
  return String(text ?? '')
    .replace(/(authorization\s*[:=]\s*)(?:bearer\s+)?[^\s"']+/gi, '$1[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/\-=]{8,}/g, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-[REDACTED]')
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{20,}/g, 'gh_[REDACTED]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}/g, 'github_pat_[REDACTED]')
    .replace(/\b((?:api[_-]?key|token|password|passwd|secret)\s*[=:]\s*["']?)[^\s"'&]+/gi, '$1[REDACTED]')
}

/**
 * UTF-8-safe *tail* truncation. Transcripts are read to see the newest work, so
 * the last bytes win; skip continuation bytes until the next character start.
 */
export function truncateUtf8(text, maxBytes = MAX_TEXT_BYTES) {
  const buffer = Buffer.from(String(text ?? ''), 'utf8')
  if (buffer.length <= maxBytes) return { text: buffer.toString('utf8'), truncated: false }
  let start = buffer.length - maxBytes
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start += 1
  return { text: buffer.subarray(start).toString('utf8'), truncated: true }
}

function isInside(root, candidate) {
  return candidate === root || candidate.startsWith(root + path.sep)
}

async function readTail(id) {
  if (!isOnline()) return { ok: false, error: 'daemon_offline' }
  const { offline, state } = await fetchState({ full: true })
  if (offline || !state) return { ok: false, error: 'daemon_offline' }
  const item = (state.items ?? []).find((candidate) => candidate.id === id)
  if (!item) return { ok: false, error: 'not_found' }
  if (item.custom === true) return { ok: false, error: 'forbidden_source' }
  const rootFor = TRANSCRIPT_ROOTS[item.source]
  if (!rootFor) return { ok: false, error: 'unsupported_source' }
  if (typeof item.transcriptPath !== 'string' || item.transcriptPath.length === 0) {
    return { ok: false, error: 'unsupported_source' }
  }
  let root
  let file
  try {
    root = fs.realpathSync(rootFor(rootsFor(SCAN_HOME)))
  } catch {
    return { ok: false, error: 'source_root_missing' }
  }
  try {
    file = fs.realpathSync(item.transcriptPath)
  } catch {
    return { ok: false, error: 'transcript_missing' }
  }
  if (!isInside(root, file)) return { ok: false, error: 'path_outside_source' }
  try {
    if (!fs.statSync(file).isFile()) return { ok: false, error: 'not_a_file' }
  } catch {
    return { ok: false, error: 'transcript_missing' }
  }
  const tail = readTailBuffer(file, RAW_READ_BYTES)
  if (!tail) return { ok: false, error: 'read_failed' }
  const format = /\.zst(?:d)?$/i.test(file) ? 'zstd' : 'text'
  let decoded
  try {
    decoded = format === 'zstd' ? await decodeZstdTail(tail.buffer, MAX_DECOMPRESSED_BYTES) : { text: tail.buffer.toString('utf8'), truncated: false }
  } catch (error) {
    return { ok: false, error: String(error?.code ?? 'unsupported_format') }
  }
  if (format === 'text' && tail.buffer.includes(0)) return { ok: false, error: 'unsupported_format' }
  const redacted = redactSecrets(decoded.text)
  const clipped = truncateUtf8(redacted, MAX_TEXT_BYTES)
  return {
    ok: true,
    id,
    source: item.source,
    format,
    rawBytes: tail.read,
    fileBytes: tail.size,
    decompressedBytes: Buffer.byteLength(decoded.text, 'utf8'),
    truncated: decoded.truncated || tail.size > RAW_READ_BYTES || clipped.truncated,
    redacted: redacted !== decoded.text,
    bytes: Buffer.byteLength(clipped.text, 'utf8'),
    text: clipped.text,
  }
}

async function toolStatus() {
  const { offline, state, snapshot } = await fetchState()
  const data = offline ? snapshot : state
  return {
    offline,
    updatedAt: typeof data?.updatedAt === 'number' ? data.updatedAt : null,
    stats: data?.stats ?? emptyStats(),
    alerts: Array.isArray(data?.alerts) ? data.alerts : [],
    sources: Array.isArray(data?.sources)
      ? data.sources.map((source) => ({
          id: source.id,
          label: source.label,
          available: source.available === true,
          count: source.count ?? 0,
        }))
      : [],
  }
}

async function toolListTasks(args = {}) {
  const limit = Math.max(1, Math.min(MAX_TASKS, Number.isInteger(args.limit) ? args.limit : DEFAULT_TASKS))
  const { offline, state, snapshot } = await fetchState({ full: true })
  const data = offline ? snapshot : state
  const items = Array.isArray(data?.items) ? data.items : []
  const filtered = items
    .filter((item) => (typeof args.status !== 'string' || item.status === args.status))
    .filter((item) => (typeof args.source !== 'string' || item.source === args.source))
    .filter((item) => (args.onlyAlerts !== true ? true : Boolean(item.alert && item.alert.acked !== true)))
  const result = {
    offline,
    updatedAt: typeof data?.updatedAt === 'number' ? data.updatedAt : null,
    total: filtered.length,
    truncated: filtered.length > limit,
    items: filtered.slice(0, limit).map(publicItem),
  }
  if (offline) {
    // status.json carries at most 60 items. Say so explicitly instead of letting
    // an agent mistake the snapshot for the complete live list.
    result.snapshotTotal = typeof data?.stats?.total === 'number' ? data.stats.total : items.length
    result.snapshotComplete = !(
      typeof data?.stats?.total === 'number' && data.stats.total > items.length
    )
  }
  return result
}

async function toolAckAlert(args = {}) {
  if (!isId(args.alertId)) return { ok: false, error: 'invalid_alert_id' }
  queueAction({ type: 'ack-alert', alertId: args.alertId })
  return { ok: true, queued: true, alertId: args.alertId, offline: !isOnline() }
}

async function toolMarkSeen(args = {}) {
  if (!isId(args.id)) return { ok: false, error: 'invalid_id' }
  queueAction({ type: 'review', id: args.id })
  return { ok: true, queued: true, id: args.id, offline: !isOnline() }
}

const HANDLERS = {
  deskward_status: toolStatus,
  deskward_list_tasks: toolListTasks,
  deskward_read_tail: async (args) => readTail(args?.id),
  deskward_ack_alert: toolAckAlert,
  deskward_mark_seen: toolMarkSeen,
}

/**
 * Start the JSON-RPC loop. Returns a close handle; stdout is reserved for
 * protocol messages only.
 */
export function startMcpServer({ input = process.stdin, output = process.stdout } = {}) {
  const reader = readline.createInterface({ input, crlfDelay: Infinity })

  const send = (payload) => {
    try {
      output.write(`${JSON.stringify(payload)}\n`)
    } catch {}
  }

  const respond = (id, result) => send({ jsonrpc: '2.0', id, result })
  const respondError = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } })

  async function handle(message) {
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      if (message && message.id !== undefined) respondError(message.id, -32600, 'Invalid Request')
      return
    }
    const hasId = message.id !== undefined && message.id !== null
    const id = hasId ? message.id : undefined
    if (!hasId) {
      // Notifications (initialized, cancelled, ...) never get a response.
      return
    }
    try {
      if (message.method === 'initialize') {
        respond(id, {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'deskward', version: VERSION },
        })
        return
      }
      if (message.method === 'notifications/initialized' || message.method === 'initialized') {
        return
      }
      if (message.method === 'ping') {
        respond(id, {})
        return
      }
      if (message.method === 'tools/list') {
        respond(id, { tools: TOOLS })
        return
      }
      if (message.method === 'tools/call') {
        const params = message.params && typeof message.params === 'object' ? message.params : {}
        const name = params.name
        const handler = HANDLERS[name]
        if (!handler) {
          respondError(id, -32602, `Unknown tool: ${String(name)}`)
          return
        }
        const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
        const payload = await handler(args)
        respond(id, {
          content: [{ type: 'text', text: JSON.stringify(payload) }],
        })
        return
      }
      respondError(id, -32601, 'Method not found')
    } catch (error) {
      respond(id, {
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: String(error?.message ?? error) }) }],
        isError: true,
      })
    }
  }

  reader.on('line', (line) => {
    if (!line.trim()) return
    let message
    try {
      message = JSON.parse(line)
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }
    void handle(message)
  })
  reader.on('close', () => {})
  return {
    close() {
      reader.close()
    },
  }
}
