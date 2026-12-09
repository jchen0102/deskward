import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'

/** Every process deskward is allowed to start, by bare executable name. */
export const ALLOWED_EXECUTABLES = new Set(['sqlite3', 'open', 'tmux'])

export function baseName(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) return undefined
  const parts = filePath.split(/[\\/]/).filter((part) => part.length > 0)
  return parts.length > 0 ? parts[parts.length - 1] : undefined
}

export function shortId(id) {
  const value = String(id ?? '')
  return value.length > 10 ? value.slice(0, 10) : value
}

export function clip(text, limit) {
  const value = String(text ?? '')
  return value.length > limit ? value.slice(0, limit - 1) + '…' : value
}

export function cleanMeta(values) {
  return values.filter((value) => typeof value === 'string' && value.length > 0).slice(0, 4)
}

export function cleanSummary(value, limit = 72) {
  const text = String(value ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
  return clip(text, limit)
}

export function textBlocks(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  const text = content
    .filter(
      (block) =>
        block &&
        typeof block === 'object' &&
        typeof block.text === 'string' &&
        (block.type === undefined || block.type === 'text'),
    )
    .map((block) => block.text)
    .join('\n')
  return text || undefined
}

/**
 * Normalize one source report into the wire `Item`.
 *
 * `startedAt` and `lastActivityAt` are groundwork for the v0.2 supervisor: the
 * former is when this turn entered `running`, the latter equals `changedAt`.
 * `transcriptPath` never reaches `status.json`; only `/api/state` carries it.
 */
export function makeItem(source, kind, raw) {
  const item = {
    id: `${source}:${kind}:${String(raw.key ?? '')}`,
    source,
    kind,
    title: clip(raw.title ?? '', 180),
    status: raw.status ?? 'unknown',
    depth: raw.depth ?? 'L1',
  }
  if (raw.subtitle) item.subtitle = clip(raw.subtitle, 180)
  const meta = cleanMeta(raw.meta ?? [])
  if (meta.length > 0) item.meta = meta
  if (raw.statusText) item.statusText = clip(raw.statusText, 60)
  if (raw.killed === true) item.killed = true
  if (typeof raw.summary === 'string' && raw.summary.trim()) item.summary = cleanSummary(raw.summary)
  if (raw.waitingOnMe === true) {
    item.waitingOnMe = true
    if (raw.waitingKind) item.waitingKind = raw.waitingKind
    if (typeof raw.waitingCount === 'number') item.waitingCount = raw.waitingCount
  }
  const tags = (raw.tags ?? []).filter((tag) => typeof tag === 'string').slice(0, 3)
  if (tags.length > 0) item.tags = tags
  if (typeof raw.changedAt === 'number' && Number.isFinite(raw.changedAt)) item.changedAt = raw.changedAt
  if (typeof raw.startedAt === 'number' && Number.isFinite(raw.startedAt)) item.startedAt = raw.startedAt
  if (typeof raw.transcriptPath === 'string' && raw.transcriptPath.length > 0) {
    item.transcriptPath = raw.transcriptPath
  }
  if (raw.jump) item.jump = raw.jump
  if (raw.custom === true) item.custom = true
  // v0.2 supervision fields. makeItem rebuilds the wire shape field by field, so
  // every new source signal must be copied explicitly or it is silently lost.
  if (typeof raw.lastProgressAt === 'number' && Number.isFinite(raw.lastProgressAt)) {
    item.lastProgressAt = raw.lastProgressAt
  }
  if (raw.approvalUncertain === true) item.approvalUncertain = true
  if (raw.hasUnresolvedApproval === true) item.hasUnresolvedApproval = true
  if (raw.looping && typeof raw.looping === 'object') {
    const loop = raw.looping
    if (
      typeof loop.tool === 'string' &&
      typeof loop.streakKey === 'string' &&
      loop.streakKey.length > 0 &&
      Number.isInteger(loop.count) &&
      loop.count >= 1
    ) {
      item.looping = {
        tool: clip(loop.tool, 64),
        count: loop.count,
        // Only a short hash of the normalized input may cross a module boundary;
        // raw commands/arguments must never reach status.json or the UI.
        signatureHash: /^[a-f0-9]{16}$/.test(String(loop.signatureHash ?? '')) ? String(loop.signatureHash) : '',
        since: typeof loop.since === 'number' && Number.isFinite(loop.since) ? loop.since : undefined,
        streakKey: clip(loop.streakKey, 128),
      }
    }
  }
  if (raw.alert && typeof raw.alert === 'object') item.alert = raw.alert
  return item
}

export function readHead(file, length) {
  return readSlice(file, 0, length)
}

export function readSlice(file, start, length) {
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const buffer = Buffer.alloc(length)
      const bytes = fs.readSync(fd, buffer, 0, length, start)
      return buffer.subarray(0, bytes).toString('utf8')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return ''
  }
}

export function readTailBytes(file, length) {
  try {
    const stat = fs.statSync(file)
    const start = Math.max(0, stat.size - length)
    const fd = fs.openSync(file, 'r')
    try {
      const buffer = Buffer.alloc(Math.min(length, stat.size))
      const bytes = fs.readSync(fd, buffer, 0, buffer.length, start)
      return { buffer: buffer.subarray(0, bytes), start, size: stat.size, mtimeMs: stat.mtimeMs }
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return undefined
  }
}

/** Bounded recursive walk returning the newest files carrying a suffix. */
export function newestFiles(root, suffix, limit) {
  const found = []
  let dirs = 0
  const walk = (dir, depth) => {
    if (depth > 6 || dirs > 400) return
    dirs += 1
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full, depth + 1)
      } else if (entry.isFile() && entry.name.endsWith(suffix)) {
        try {
          const stat = fs.statSync(full)
          found.push({ file: full, size: stat.size, mtime: stat.mtimeMs })
        } catch {}
      }
    }
  }
  walk(root, 0)
  found.sort((a, b) => b.mtime - a.mtime)
  return found.slice(0, limit)
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

/** Atomic JSON write: private mode, same-directory temp file, rename into place. */
export function writeJsonAtomic(file, value, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value), { mode })
  fs.renameSync(tmp, file)
  try {
    fs.chmodSync(file, mode)
  } catch {}
  return file
}

/**
 * Run one allowlisted command with a fixed argv vector. Never a shell string and
 * never a caller-provided executable name outside `ALLOWED_EXECUTABLES`.
 */
export function runAllowlisted(argv, options = {}) {
  if (!Array.isArray(argv) || argv.length === 0) {
    return Promise.reject(new Error('argv must be a non-empty array'))
  }
  const [command, ...args] = argv
  if (!ALLOWED_EXECUTABLES.has(command)) {
    return Promise.reject(new Error(`executable not allowlisted: ${String(command)}`))
  }
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.includes('\0')) {
      return Promise.reject(new Error('invalid argument for allowlisted command'))
    }
  }
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        timeout: options.timeoutMs ?? 2_500,
        maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024,
        windowsHide: true,
        env: options.env ?? process.env,
      },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          text: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          error: error ? String(error.message ?? error) : undefined,
        })
      },
    )
  })
}

export function dayClock(ms) {
  const date = new Date(ms)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const now = new Date()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  return sameDay ? `${hh}:${mm}` : `${date.getMonth() + 1}-${date.getDate()} ${hh}:${mm}`
}

export function firstJsonLine(text) {
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue
    try {
      return JSON.parse(line)
    } catch {}
  }
  return undefined
}

export function parseJsonLines(text, limit = 400) {
  const records = []
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue
    try {
      records.push(JSON.parse(line))
    } catch {}
    if (records.length >= limit) break
  }
  return records
}
