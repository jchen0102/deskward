import { runAllowlisted } from './util.js'

/**
 * Terminal hosts we are willing to activate, keyed by TERM_PROGRAM. Anything else
 * is ignored, so a hook event can never name an arbitrary application to launch.
 */
export const TERMINAL_HOSTS = Object.freeze({
  'iTerm.app': 'iTerm',
  WarpTerminal: 'Warp',
  ghostty: 'Ghostty',
  Apple_Terminal: 'Terminal',
  vscode: 'Visual Studio Code',
})

export const TERMINAL_APP_ALLOWLIST = new Set(Object.values(TERMINAL_HOSTS))

/** Desktop apps deskward may activate by name. */
export const APP_ALLOWLIST = new Set([
  'DeepSeek Harness',
  'Cursor',
  'Antigravity',
  'ChatGPT',
  'iTerm',
  'Warp',
  'Ghostty',
  'Terminal',
  'Visual Studio Code',
])

const TMUX_PANE_RE = /^%\d+$/
const LOOPBACK_URL_RE = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/$/
const THREAD_URL_RE = /^codex:\/\/threads\/[A-Za-z0-9_-]{1,128}(?:\?hostId=[A-Za-z0-9:._%-]{1,200})?$/

export function normalizeTerminalHost(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 64) return undefined
  return TERMINAL_HOSTS[trimmed]
}

/** Only the daemon's own loopback workbench URL may be opened by fallbacks. */
export function isLoopbackWorkbenchUrl(value) {
  if (typeof value !== 'string') return false
  const match = LOOPBACK_URL_RE.exec(value)
  if (!match) return false
  const port = Number(match[1])
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

export function normalizeTmuxPane(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!TMUX_PANE_RE.test(trimmed)) return undefined
  return trimmed
}

/**
 * A safe terminal jump for a CLI session: only a whitelisted host, and only the
 * pane identifier shape tmux itself emits.
 */
export function terminalJump(event) {
  if (!event || typeof event !== 'object') return undefined
  const app = normalizeTerminalHost(event.termProgram)
  if (!app) return undefined
  const tmuxPane = normalizeTmuxPane(event.tmuxPane)
  return tmuxPane ? { kind: 'terminal', app, tmuxPane } : { kind: 'terminal', app }
}

export function isAllowedJumpUrl(value, extraSchemes = []) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048 || /\s/.test(value)) return false
  if (/^https?:\/\//i.test(value)) return true
  if (THREAD_URL_RE.test(value)) return true
  for (const scheme of extraSchemes) {
    if (typeof scheme !== 'string' || !/^[a-z][a-z0-9-]{1,30}$/.test(scheme)) continue
    if (new RegExp(`^${scheme}:\\/\\/threads\\/[A-Za-z0-9_-]{1,128}$`).test(value)) return true
  }
  return false
}

function appAllowed(app, extraApps) {
  return APP_ALLOWLIST.has(app) || (Array.isArray(extraApps) && extraApps.includes(app))
}

/**
 * Execute one jump with a fixed argv vector. No shell string is ever built, and
 * every kind is checked against an allowlist before anything is launched.
 */
export async function openJump(body, options = {}) {
  const run = options.run ?? runAllowlisted
  const kind = body?.kind
  if (kind === 'app') {
    const app = String(body.app ?? '')
    if (!appAllowed(app, options.customApps)) throw new Error('app not allowlisted')
    const result = await run(['open', '-a', app], { timeoutMs: 2_500 })
    if (!result.ok) throw new Error(result.stderr || result.error || 'open failed')
    return { ok: true, action: 'app', target: app }
  }
  if (kind === 'url') {
    const url = String(body.url ?? '')
    if (!isAllowedJumpUrl(url, options.customSchemes)) throw new Error('url rejected')
    const result = await run(['open', url], { timeoutMs: 2_500 })
    if (!result.ok) throw new Error(result.stderr || result.error || 'open failed')
    return { ok: true, action: 'url', target: url }
  }
  if (kind === 'terminal') {
    const app = String(body.app ?? '')
    if (!TERMINAL_APP_ALLOWLIST.has(app)) throw new Error('terminal app not allowlisted')
    const pane = normalizeTmuxPane(body.tmuxPane)
    if (body.tmuxPane !== undefined && pane === undefined) throw new Error('invalid tmux pane')
    // tmux is optional: a missing binary must not block activating the terminal.
    // Panes live inside windows, so select the window first, then the pane. Both
    // calls use fixed argv and their failures are ignored on purpose.
    if (pane) {
      try {
        await run(['tmux', 'select-window', '-t', pane], { timeoutMs: 1_500 })
        await run(['tmux', 'select-pane', '-t', pane], { timeoutMs: 1_500 })
      } catch {}
    }
    const result = await run(['open', '-a', app], { timeoutMs: 2_500 })
    if (!result.ok) throw new Error(result.stderr || result.error || 'open failed')
    return { ok: true, action: 'terminal', target: app, pane }
  }
  throw new Error('unsupported jump kind')
}
