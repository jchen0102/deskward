import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DAEMON_FILE } from './paths.js'
import { writeJsonAtomic } from './util.js'
import { SNOOZE_PRESETS } from './attention.js'

const HOST = '127.0.0.1'
const DEFAULT_PORT = 17325
const BODY_LIMIT = 16 * 1024
const BINARY_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_WEB_ROOT = path.join(BINARY_DIR, '..', 'web')

const STATIC_FILES = new Map([
  ['/app.css', { file: 'app.css', type: 'text/css; charset=utf-8' }],
  ['/app.js', { file: 'app.js', type: 'text/javascript; charset=utf-8' }],
])

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

function sendText(res, status, text, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'content-type': type,
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(text)
}

async function readJsonBody(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > BODY_LIMIT) {
      const error = new Error('body too large')
      error.statusCode = 413
      throw error
    }
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text.trim()) return {}
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
    return parsed
  } catch {
    const error = new Error('invalid json body')
    error.statusCode = 400
    throw error
  }
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left))
  const b = Buffer.from(String(right))
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

/**
 * Write endpoint gate. Two independent checks, both required:
 *
 *   1. `Host` is exactly 127.0.0.1:<port>, which defeats DNS rebinding.
 *   2. `X-Deskward-Token` equals the per-process token injected into our own HTML.
 *
 * Together they stop an arbitrary web page from calling `POST /api/open` on the
 * loopback daemon, which would otherwise be able to launch local applications.
 */
export function authorizeWrite(req, { port, token }) {
  if (req.headers.host !== `${HOST}:${port}`) return { ok: false, reason: 'bad-host' }
  const given = req.headers['x-deskward-token']
  if (typeof given !== 'string' || !safeEqual(given, token)) return { ok: false, reason: 'bad-token' }
  const origin = req.headers.origin
  if (typeof origin === 'string' && origin !== `http://${HOST}:${port}`) return { ok: false, reason: 'bad-origin' }
  return { ok: true }
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve(server.address().port)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, HOST)
  })
}

export function renderIndex(html, { token, port, version }) {
  const nonce = crypto.randomBytes(16).toString('base64')
  const boot = JSON.stringify({
    token,
    port,
    version,
    lang: 'auto',
    bootAt: Date.now(),
  }).replace(/</g, '\\u003c')
  const page = html
    .replaceAll('__DESKWARD_NONCE__', nonce)
    .replace('/*__DESKWARD_BOOT__*/null', boot)
  return { page, nonce }
}

/**
 * Start the loopback-only control plane. Binds 127.0.0.1 on the preferred port
 * and falls back to an ephemeral one when it is taken; writes daemon.json with
 * the final coordinates so CLI commands can find this instance.
 */
export async function startServer(engine, options = {}) {
  const preferredPort = options.port ?? DEFAULT_PORT
  const webRoot = options.webRoot ?? DEFAULT_WEB_ROOT
  const daemonFile = options.daemonFile ?? DAEMON_FILE
  const token = options.token ?? crypto.randomBytes(24).toString('hex')
  let port = preferredPort
  let bootstrapped = false

  const handler = async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${HOST}:${port}`)
    const pathname = url.pathname

    if (req.headers.host !== `${HOST}:${port}`) {
      sendJson(res, 403, { ok: false, error: 'forbidden-host' })
      return
    }

    if (pathname === '/api/state' && req.method === 'GET') {
      // `full=1` is used by the stdio MCP server: filtering must happen over the
      // complete item list, not over the 60-item UI snapshot.
      sendJson(res, 200, engine.apiState({ full: url.searchParams.get('full') === '1' }))
      return
    }
    if (pathname === '/api/health' && req.method === 'GET') {
      sendJson(res, 200, engine.health())
      return
    }

    if (pathname === '/' && req.method === 'GET') {
      let html = ''
      try {
        html = fs.readFileSync(path.join(webRoot, 'index.html'), 'utf8')
      } catch {
        sendText(res, 500, 'web workbench missing')
        return
      }
      const { page, nonce } = renderIndex(html, { token, port, version: engine.packageVersion })
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'x-frame-options': 'DENY',
        'content-security-policy': [
          "default-src 'none'",
          `script-src 'self' 'nonce-${nonce}'`,
          "style-src 'self'",
          "img-src 'self' data:",
          "font-src 'self'",
          "connect-src 'self'",
          "base-uri 'none'",
          "form-action 'none'",
          "frame-ancestors 'none'",
        ].join('; '),
      })
      res.end(page)
      return
    }

    const asset = STATIC_FILES.get(pathname)
    if (asset && req.method === 'GET') {
      try {
        const body = fs.readFileSync(path.join(webRoot, asset.file))
        res.writeHead(200, {
          'content-type': asset.type,
          'content-length': body.length,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        res.end(body)
      } catch {
        sendText(res, 404, 'not found')
      }
      return
    }

    if (pathname.startsWith('/api/')) {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
        return
      }
      const auth = authorizeWrite(req, { port, token })
      if (!auth.ok) {
        sendJson(res, 403, { ok: false, error: 'forbidden', reason: auth.reason })
        return
      }
      try {
        const body = await readJsonBody(req)
        const result = await routeWrite(pathname, body, engine)
        if (result.status !== 200) {
          sendJson(res, result.status, { ok: false, ...result.payload })
          return
        }
        sendJson(res, 200, { ok: true, ...result.payload, updatedAt: engine.state.updatedAt })
      } catch (error) {
        sendJson(res, error.statusCode ?? 400, { ok: false, error: String(error.message ?? error) })
      }
      return
    }

    sendText(res, 404, 'not found')
  }

  const server = http.createServer((req, res) => {
    handler(req, res).catch(() => {
      try {
        sendJson(res, 500, { ok: false, error: 'internal-error' })
      } catch {}
    })
  })
  server.keepAliveTimeout = 5_000
  server.headersTimeout = 10_000

  try {
    port = await listen(server, preferredPort)
  } catch (error) {
    if (error?.code !== 'EADDRINUSE') throw error
    port = await listen(server, 0)
  }
  bootstrapped = true
  const url = `http://${HOST}:${port}/`
  const startedAt = Date.now()

  engine.setWebUrl(url)
  try {
    writeJsonAtomic(daemonFile, { pid: process.pid, port, url, startedAt }, 0o600)
  } catch {}

  const previousClose = server.close.bind(server)
  let closed = false
  server.close = (callback) => {
    if (!closed) {
      closed = true
      try {
        const current = JSON.parse(fs.readFileSync(daemonFile, 'utf8'))
        if (current.pid === process.pid && current.port === port) fs.unlinkSync(daemonFile)
      } catch {}
    }
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
    return previousClose(callback)
  }

  return {
    server,
    port,
    url,
    token,
    host: HOST,
    get listening() {
      return bootstrapped && server.listening
    },
    close() {
      return new Promise((resolve) => {
        if (!server.listening) {
          server.close(() => resolve())
          return
        }
        server.close(() => resolve())
      })
    },
  }
}

function toId(body) {
  const id = body?.id
  return typeof id === 'string' && id.length > 0 && id.length <= 300 ? id : undefined
}

async function routeWrite(pathname, body, engine) {
  if (pathname === '/api/review') {
    if (body.all === true) {
      const count = await engine.markAllSeen()
      return { status: 200, payload: { marked: count } }
    }
    const id = toId(body)
    if (!id) return { status: 400, payload: { error: 'id required' } }
    const persisted = await engine.markSeen(id)
    if (!persisted) return { status: 500, payload: { error: 'persist-failed' } }
    return { status: 200, payload: { id } }
  }

  if (pathname === '/api/attention') {
    const id = toId(body)
    if (!id) return { status: 400, payload: { error: 'id required' } }
    const action = body.action
    if (action === 'pin') {
      const result = await engine.pin(id)
      if (!result.ok) return { status: 409, payload: { error: result.reason ?? 'pin failed' } }
      return { status: 200, payload: { id, pinned: true } }
    }
    if (action === 'unpin') {
      await engine.unpin(id)
      return { status: 200, payload: { id, pinned: false } }
    }
    if (action === 'snooze') {
      const preset = String(body.preset ?? '')
      if (!SNOOZE_PRESETS.has(preset)) return { status: 400, payload: { error: 'unknown preset' } }
      const result = await engine.snooze(id, preset)
      if (!result.ok) return { status: 400, payload: { error: result.reason ?? 'snooze failed' } }
      return { status: 200, payload: { id, snoozedUntil: result.until } }
    }
    if (action === 'unsnooze') {
      await engine.unsnooze(id)
      return { status: 200, payload: { id, snoozed: false } }
    }
    return { status: 400, payload: { error: 'unknown action' } }
  }

  if (pathname === '/api/alerts/ack') {
    const alertId = typeof body.alertId === 'string' ? body.alertId : undefined
    if (!alertId || alertId.length > 300) return { status: 400, payload: { error: 'alertId required' } }
    const result = await engine.ackAlert(alertId)
    return { status: 200, payload: { alertId, acked: true, already: result.already === true } }
  }

  if (pathname === '/api/settings') {
    const patch = {}
    if (body.lang !== undefined) patch.lang = body.lang
    if (body.theme !== undefined) patch.theme = body.theme
    if (body.view !== undefined) patch.view = body.view
    if (body.hiddenSources !== undefined) patch.hiddenSources = body.hiddenSources
    if (body.stallMinutes !== undefined) patch.stallMinutes = body.stallMinutes
    const settings = await engine.updateSettings(patch)
    return { status: 200, payload: { settings } }
  }

  if (pathname === '/api/open') {
    const result = await engine.open(body)
    return { status: 200, payload: result }
  }

  return { status: 404, payload: { error: 'unknown endpoint' } }
}
