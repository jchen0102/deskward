#!/usr/bin/env node
/**
 * deskward hook reporter.
 *
 * Installed by `deskward hooks install` into a harness' hook configuration. It
 * receives one JSON payload on stdin (or as the last argv value), maps it to a
 * deskward event, records which terminal host launched the CLI, and writes one
 * atomically-replaced file into `deskward/events/`. It never fails the caller.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { EVENTS_DIR } from '../lib/paths.js'
import { normalizeTerminalHost, normalizeTmuxPane } from '../lib/jump.js'

const MARKER = '--deskward-hook'
const SOURCES = new Set(['claude', 'codex', 'cursor', 'gemini'])

function text(value) {
  return typeof value === 'string' ? value : undefined
}

export function mapEvent(source, name) {
  const value = String(name ?? '').toLowerCase()
  if (!value) return null
  if (source === 'claude') {
    if (value.includes('permissionrequest')) return { state: 'waiting', waitingKind: 'approval' }
    if (value.includes('notification')) return { state: 'waiting', waitingKind: 'input' }
    if (value.includes('userpromptsubmit') || value.includes('pretooluse') || value.includes('posttooluse')) {
      return { state: 'running' }
    }
    if (value === 'stop' || value.endsWith('stop')) return { state: 'done' }
  }
  if (source === 'codex') {
    if (value.includes('permissionrequest')) return { state: 'waiting', waitingKind: 'approval' }
    if (value.includes('pretooluse') || value.includes('userpromptsubmit')) return { state: 'running' }
    if (value === 'stop' || value.includes('agent-turn-complete')) return { state: 'done' }
  }
  if (source === 'cursor') {
    if (value.includes('beforeshellexecution') || value.includes('beforesubmitprompt')) return { state: 'running' }
    if (value === 'stop' || value.endsWith('stop')) return { state: 'done' }
  }
  if (source === 'gemini') {
    if (value.includes('notification')) return { state: 'waiting', waitingKind: 'input' }
    if (value.includes('beforetool') || value.includes('beforeagent')) return { state: 'running' }
    if (value.includes('afteragent') || value.includes('sessionend')) return { state: 'done' }
  }
  return null
}

export function terminalHostFromEnv(env = process.env) {
  const host = {
    termProgram: normalizeTerminalHost(env.TERM_PROGRAM) ? String(env.TERM_PROGRAM).trim() : undefined,
    tmuxPane: normalizeTmuxPane(env.TMUX_PANE),
    itermSessionId:
      typeof env.ITERM_SESSION_ID === 'string' && env.ITERM_SESSION_ID.length > 0 && env.ITERM_SESSION_ID.length <= 200
        ? env.ITERM_SESSION_ID
        : undefined,
  }
  return Object.fromEntries(Object.entries(host).filter(([, value]) => value !== undefined))
}

function safeName(value) {
  return String(value).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'default'
}

export function buildEvent({ source, payload, env = process.env, at = Date.now() }) {
  if (!SOURCES.has(source) || !payload || typeof payload !== 'object') return undefined
  const name =
    payload.hook_event_name ?? payload.hookEventName ?? payload.event_name ?? payload.eventName ?? payload.event ?? payload.type
  const mapped = mapEvent(source, name)
  if (!mapped) return undefined
  const sessionId = String(
    payload.session_id ??
      payload.sessionId ??
      payload.thread_id ??
      payload.threadId ??
      payload['thread-id'] ??
      payload['session-id'] ??
      payload.conversation_id ??
      payload.conversationId ??
      payload.id ??
      'default',
  )
  const summary = text(
    payload.last_assistant_message ??
      payload.lastAssistantMessage ??
      payload['last-assistant-message'] ??
      payload.summary ??
      payload.message ??
      payload.prompt,
  )
  const cwd = text(payload.cwd ?? payload.working_directory ?? payload.workingDirectory)
  const title = text(payload.title ?? payload.name)
  const tool = text(payload.tool ?? payload.tool_name ?? payload.toolName)
  return {
    v: 1,
    source,
    sessionId,
    state: mapped.state,
    at,
    ...(mapped.waitingKind ? { waitingKind: mapped.waitingKind } : {}),
    ...(tool ? { tool } : {}),
    ...(summary ? { summary } : {}),
    ...(cwd ? { cwd } : {}),
    ...(title ? { title } : {}),
    ...terminalHostFromEnv(env),
  }
}

function writeEvent(event) {
  fs.mkdirSync(EVENTS_DIR, { recursive: true, mode: 0o700 })
  const file = path.join(EVENTS_DIR, `${event.source}-${safeName(event.sessionId)}.json`)
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(event), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

function main() {
  const source = String(process.argv[2] ?? '').toLowerCase()
  if (!SOURCES.has(source)) return
  let raw = ''
  if (!process.stdin.isTTY) {
    try {
      raw = fs.readFileSync(0, 'utf8')
    } catch {}
  }
  if (!raw.trim()) {
    const candidates = process.argv.slice(3).filter((value) => value !== source && value !== MARKER)
    const last = candidates[candidates.length - 1]
    if (last) raw = last
  }
  if (!raw.trim()) return
  let payload
  try {
    payload = JSON.parse(raw)
  } catch {
    return
  }
  const event = buildEvent({ source, payload })
  if (event) writeEvent(event)
}

try {
  const self = fileURLToPath(import.meta.url)
  if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(self)) main()
} catch {}
process.exitCode = 0
