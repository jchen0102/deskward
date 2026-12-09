#!/usr/bin/env node
/**
 * v0.2 supervision contract probe.
 *
 * Exercises the complete path from real source files through the real scan
 * entry points, the engine, /api/state, status.json and the stdio MCP server.
 * Every fixture is fictional and lives in a disposable temporary directory.
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const BIN = path.join(ROOT, 'bin', 'deskward.mjs')
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'deskward-v02-'))
const HOME = path.join(WORK, 'home')
const DATA = path.join(WORK, 'data')
process.env.DESKWARD_HOME = DATA
process.env.DESKWARD_SCAN_HOME = HOME

let passed = 0
const failures = []

function check(name, condition, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push(detail ? `${name} — ${detail}` : name)
}

function equal(name, actual, expected) {
  check(name, Object.is(actual, expected), `expected ${String(expected)}, got ${String(actual)}`)
}

function includes(name, haystack, needle) {
  check(name, String(haystack ?? '').includes(needle), `missing ${needle}`)
}

function writeFile(file, value, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(file, value, { mode })
}

function json(value) {
  return JSON.stringify(value)
}

function setMtime(file, ms) {
  fs.utimesSync(file, ms / 1000, ms / 1000)
}

function zstdFrame(lines) {
  return zlib.zstdCompressSync(Buffer.from(lines.map((line) => json(line)).join('\n') + '\n'))
}

const now = Date.now()
const minute = 60_000
const COMMAND_MARKER = 'TOPSECRET_CMD_MARKER_9f3b'
const loopCommand = `npm test --fixture=${COMMAND_MARKER}`

/* ------------------------------------------------------------------ fixtures */

const dshProjectionRoot = path.join(HOME, '.dsh', 'storages', 'session_projcache', 'sessions')
const dshSessionsRoot = path.join(HOME, '.dsh', 'sessions')
const claudeRoot = path.join(HOME, '.claude', 'projects')

function projection(sessionId, cwd, title, open, changedAt) {
  return {
    version: 7,
    record: {
      identity: { formatVersion: 4, createdAt: changedAt, cwd },
      rows: {
        title: { ver: 1, seq: 1, val: title },
        sessionListMetadata: { ver: 1, seq: 1, val: { blank: false, lastPromptAt: changedAt } },
        turnBoundary: { ver: 2, seq: 1, val: { openTurnStartSeq: open ? 1 : null, lastTurn: 1 } },
        sessionStats: {
          ver: 1,
          seq: 1,
          val: { steps: 3, openStep: open ? { turn: 1, step: 2, startTime: changedAt } : null, pendingCalls: {} },
        },
        turnOutline: {
          ver: 2,
          seq: 1,
          val: { turns: [{ turn: 1, seq: 1, prompt: title, response: '' }], draft: '' },
        },
        userQuestions: { ver: 2, seq: 1, val: { questions: { active: [], settled: [] } } },
        modelSelection: { ver: 2, seq: 1, val: { lastUsed: { provider: 'fixture', model: 'fixture-model' } } },
        agentPreset: { ver: 1, seq: 1, val: 'standard' },
        timeContext: { ver: 1, seq: 1, val: { lastMessageTime: changedAt } },
      },
    },
  }
}

function dshCase(sessionId, cwd, title, { changedAt, log = null }) {
  writeFile(path.join(dshProjectionRoot, `${sessionId}.json`), json(projection(sessionId, cwd, title, true, changedAt)))
  setMtime(path.join(dshProjectionRoot, `${sessionId}.json`), changedAt)
  if (log) {
    const slug = '-' + cwd.replace(/[\\/]/g, '-') + '-'
    const file = path.join(dshSessionsRoot, slug, sessionId, 'session.v4.jsonl.zstd')
    writeFile(file, log.buffer)
    setMtime(file, log.mtime)
    return file
  }
  return undefined
}

const stallCwd = '/tmp/dsh-stall'
const stallAt = now - 10 * minute
const stallLog = zstdFrame([{ type: 'turn/start', seq: 1, time: stallAt }])
dshCase('dsh-stall', stallCwd, 'DSH stalled fixture', { changedAt: stallAt, log: { buffer: stallLog, mtime: stallAt } })
dshCase('dsh-stall-b', '/tmp/dsh-stall-b', 'DSH second stalled fixture', {
  changedAt: now - 11 * minute,
  log: { buffer: stallLog, mtime: now - 11 * minute },
})

const approvalCwd = '/tmp/dsh-approval'
const approvalAt = now - 8 * minute
dshCase('dsh-approval', approvalCwd, 'DSH approval fixture', {
  changedAt: approvalAt,
  log: {
    mtime: approvalAt,
    buffer: zstdFrame([
      { type: 'turn/start', seq: 1, time: approvalAt },
      { type: 'approval/asked', seq: 2, time: approvalAt, data: { id: 'approval-8m', toolName: 'Bash', reason: 'fixture approval' } },
    ]),
  },
})

const lateCwd = '/tmp/dsh-approval-late'
const lateAt = now - 31 * minute
dshCase('dsh-approval-late', lateCwd, 'DSH overdue approval fixture', {
  changedAt: lateAt,
  log: {
    mtime: lateAt,
    buffer: zstdFrame([
      { type: 'turn/start', seq: 1, time: lateAt },
      { type: 'approval/asked', seq: 2, time: lateAt, data: { id: 'approval-31m', toolName: 'Bash', reason: 'overdue approval' } },
    ]),
  },
})

const rolledAt = now - 31 * minute
const rolledLogFile = dshCase('dsh-rolled', '/tmp/dsh-rolled', 'DSH rolled approval fixture', {
  changedAt: rolledAt,
  log: {
    mtime: rolledAt,
    buffer: zstdFrame([
      { type: 'turn/start', seq: 1, time: rolledAt },
      { type: 'approval/asked', seq: 2, time: rolledAt, data: { id: 'rolled-approval', toolName: 'Bash', reason: 'rolled approval' } },
    ]),
  },
})

const missingAt = now - 12 * minute
dshCase('dsh-missing-log', '/tmp/dsh-missing', 'DSH missing log fixture', { changedAt: missingAt })

const touchedAt = now - 12 * minute
dshCase('dsh-touched-log', '/tmp/dsh-touched', 'DSH touched log fixture', {
  changedAt: touchedAt,
  // Projection is old, but the log was written just now: this is activity.
  log: { buffer: zstdFrame([{ type: 'turn/start', seq: 1, time: now }]), mtime: now },
})

/* claude: quiet unresolved tool call (cache regression) */
function claudeRecord(role, content, timestamp) {
  return role === 'user'
    ? { type: 'user', timestamp: new Date(timestamp).toISOString(), message: { role: 'user', content } }
    : { type: 'assistant', timestamp: new Date(timestamp).toISOString(), message: { role: 'assistant', content } }
}
const quietFile = path.join(claudeRoot, 'cache-fixture.jsonl')
writeFile(
  quietFile,
  [
    claudeRecord('user', [{ type: 'text', text: 'quiet cache fixture' }], now - 40 * minute),
    claudeRecord('assistant', [{ type: 'tool_use', id: 'quiet-tool-1', name: 'Read', input: { file_path: '/tmp/x' } }], now - 20 * minute),
  ].map(json).join('\n') + '\n',
)
setMtime(quietFile, now - 16 * minute)

/* claude: three identical failing Bash calls with long outputs */
const loopFile = path.join(claudeRoot, 'loop-fixture.jsonl')
const loopLines = [claudeRecord('user', [{ type: 'text', text: 'loop fixture task' }], now - 5 * minute)]
for (let index = 1; index <= 3; index += 1) {
  const id = `loop-tool-${index}`
  loopLines.push(
    claudeRecord('assistant', [{ type: 'tool_use', id, name: 'Bash', input: { command: loopCommand } }], now - 4 * minute + index * 1000),
  )
  loopLines.push(
    claudeRecord(
      'user',
      [{ type: 'tool_result', tool_use_id: id, is_error: true, content: `failure ${index}: ${'x'.repeat(74 * 1024)}` }],
      now - 4 * minute + index * 1000 + 500,
    ),
  )
}
writeFile(loopFile, loopLines.map(json).join('\n') + '\n')
setMtime(loopFile, now - minute)
check('loop fixture exceeds the old 64 KiB window', fs.statSync(loopFile).size > 64 * 1024, `${fs.statSync(loopFile).size} bytes`)
check('three failures still fit the 256 KiB window', fs.statSync(loopFile).size < 256 * 1024, `${fs.statSync(loopFile).size} bytes`)

/* one private adapter that proves full-list filtering beyond the 60-item UI cap */
writeFile(
  path.join(DATA, 'custom-sources', 'bulk.mjs'),
  `export default {
  id: 'bulk', label: 'Bulk fixture', kind: 'session', scope: 'machine',
  probe: () => true,
  scan: async () => Array.from({ length: 70 }, (_, index) => ({
    key: 'b' + index,
    title: 'Bulk task ' + index,
    status: index === 69 ? 'done' : 'idle',
    changedAt: Date.now() - 120_000,
  })),
}
`,
)

/* ------------------------------------------------------------------ imports */

const { makeItem, writeJsonAtomic } = await import('../lib/util.js')
const { scanClaude } = await import('../lib/sources/claude.js')
const { scanDsh } = await import('../lib/sources/dsh.js')
const { applyAlertState, deriveAlerts, createAlertStore, loadAlertStore } = await import('../lib/alerts.js')
const { rootsFor } = await import('../lib/paths.js')
const { createEngine } = await import('../lib/engine.js')
const { claudeStaticFromText } = await import('../lib/claude-status.js')
const { startServer } = await import('../lib/server.js')
const { truncateUtf8, redactSecrets } = await import('../lib/mcp.js')
const roots = rootsFor(HOME)

/* ----------------------------------------------------- makeItem passthrough */

const passthrough = makeItem('dsh', 'session', {
  key: 'passthrough',
  title: 'Passthrough fixture',
  lastProgressAt: 12345,
  approvalUncertain: true,
  hasUnresolvedApproval: true,
  looping: { tool: 'Bash', count: 3, signatureHash: 'a'.repeat(16), since: 1000, streakKey: 'tool-a' },
  alert: { id: 'alert-a', acked: true },
})
equal('makeItem keeps lastProgressAt', passthrough.lastProgressAt, 12345)
equal('makeItem keeps approvalUncertain', passthrough.approvalUncertain, true)
equal('makeItem keeps hasUnresolvedApproval', passthrough.hasUnresolvedApproval, true)
equal('makeItem keeps looping count', passthrough.looping?.count, 3)
equal('makeItem keeps only the signature hash', passthrough.looping?.signatureHash, 'a'.repeat(16))
equal('makeItem drops a legacy raw signature', passthrough.looping?.signature, undefined)
equal('makeItem keeps alert', passthrough.alert?.id, 'alert-a')

/* ------------------------------------------------ Claude cache + loop scan */

const quietScan = scanClaude({ now, roots })
const quietItem = quietScan.find((item) => item.key === 'cache-fixture')
equal('quiet claude file is idle after 16 minutes', quietItem?.status, 'idle')
const quietAgain = scanClaude({ now: now + minute, roots }).find((item) => item.key === 'cache-fixture')
equal('cached static facts still turn idle with the clock', quietAgain?.status, 'idle')

const loopScan = scanClaude({ now, roots })
const loopItem = loopScan.find((item) => item.key === 'loop-fixture')
equal('three repeated failures detected', loopItem?.looping?.count, 3)
equal('streak anchored to the first tool_use id', loopItem?.looping?.streakKey, 'loop-tool-1')
check('looping uses only a 16-hex signature hash', /^[a-f0-9]{16}$/.test(loopItem?.looping?.signatureHash ?? ''))
equal('looping never exposes the raw signature', loopItem?.looping?.signature, undefined)
const loopAgain = scanClaude({ now: now + 5000, roots }).find((item) => item.key === 'loop-fixture')
equal('repeat scan is idempotent', loopAgain?.looping?.count, 3)
equal('repeat scan keeps streakKey', loopAgain?.looping?.streakKey, 'loop-tool-1')
const loopText = loopLines.map(json).join('\n') + '\n'
equal('tool_result-only user records never reset the streak', claudeStaticFromText(loopText).looping?.count, 3)
const resetText = loopText + json(claudeRecord('user', [{ type: 'text', text: 'new instruction' }], now)) + '\n'
equal('a genuine user instruction resets the streak', claudeStaticFromText(resetText).looping, undefined)

const duplicateLines = [claudeRecord('user', [{ type: 'text', text: 'duplicate result fixture' }], now - 3 * minute)]
duplicateLines.push(
  claudeRecord('assistant', [{ type: 'tool_use', id: 'dup-1', name: 'Bash', input: { command: 'npm run duplicate' } }], now - 2 * minute),
)
for (let index = 0; index < 3; index += 1) {
  duplicateLines.push(
    claudeRecord('user', [{ type: 'tool_result', tool_use_id: 'dup-1', is_error: true, content: 'same failure' }], now - 2 * minute + index * 100),
  )
}
const duplicateFacts = claudeStaticFromText(duplicateLines.map(json).join('\n') + '\n')
equal('duplicate tool_result ids count only once', duplicateFacts.failureIds.length, 1)
equal('duplicate results never fabricate a loop', duplicateFacts.looping, undefined)

const differentLines = [claudeRecord('user', [{ type: 'text', text: 'different command fixture' }], now - 3 * minute)]
for (let index = 1; index <= 3; index += 1) {
  const id = `diff-a-${index}`
  differentLines.push(claudeRecord('assistant', [{ type: 'tool_use', id, name: 'Bash', input: { command: 'npm test' } }], now - 2 * minute + index * 1000))
  differentLines.push(claudeRecord('user', [{ type: 'tool_result', tool_use_id: id, is_error: true, content: 'no' }], now - 2 * minute + index * 1000 + 500))
}
differentLines.push(claudeRecord('assistant', [{ type: 'tool_use', id: 'diff-b-1', name: 'Bash', input: { command: 'npm build' } }], now - minute))
differentLines.push(claudeRecord('user', [{ type: 'tool_result', tool_use_id: 'diff-b-1', is_error: true, content: 'no' }], now - minute + 500))
const differentFacts = claudeStaticFromText(differentLines.map(json).join('\n') + '\n')
equal('a different command clears the old looping', differentFacts.looping, undefined)
equal('a different command starts a new one-call streak', differentFacts.failureIds.length, 1)

/* --------------------------------------------------------------- engine run */

const engine = createEngine({ home: HOME, dataDir: DATA, intervalMs: 60 * 60 * 1000 })
await engine.start()
const initial = engine.state
const dshStallItem = initial.items.find((item) => item.id === 'dsh:session:dsh-stall')
const dshApprovalItem = initial.items.find((item) => item.id === 'dsh:session:dsh-approval')
const dshLateItem = initial.items.find((item) => item.id === 'dsh:session:dsh-approval-late')
const dshMissingItem = initial.items.find((item) => item.id === 'dsh:session:dsh-missing-log')
const claudeLoopItem = initial.items.find((item) => item.id === 'claude:claude:loop-fixture')

equal('engine sees the Claude loop', claudeLoopItem?.looping?.count, 3)
equal('engine sees DSH approval as waiting', dshApprovalItem?.status, 'waiting')
equal('engine keeps the overdue approval unresolved', dshLateItem?.hasUnresolvedApproval, true)
equal('engine marks the missing log uncertain', dshMissingItem?.approvalUncertain, true)
equal('engine sees the stalled DSH turn', dshStallItem?.status, 'running')

const loopingAlerts = initial.alerts.filter((alert) => alert.kind === 'looping')
const stalledAlerts = initial.alerts.filter((alert) => alert.kind === 'stalled')
equal('one Claude looping alert', loopingAlerts.length, 1)
equal('two DSH stalled alerts', stalledAlerts.length, 2)
equal('stats.alerts counts unacked alerts', initial.stats.alerts, 3)
const loopAlert = loopingAlerts[0]
const loopAlertId = loopAlert?.id
check('alert exposes only tool and count', loopAlert?.tool === 'Bash' && loopAlert?.count === 3)
check('alert never carries a raw signature', loopAlert?.signature === undefined)
check('alert never carries the signature hash', loopAlert?.signatureHash === undefined)

/* DSH P0: an 8-minute approval is a waiting row, never silence. */
const dshApprovalScan = makeItem('dsh', 'session', scanDsh({ now, roots }).find((item) => item.key === 'dsh-approval'))
equal('8m approval stays waiting', dshApprovalScan?.status, 'waiting')
equal('8m approval does not alert', deriveAlerts([dshApprovalScan], now, { stallMinutes: 8 }).length, 0)

/* The very same approval, aged from 8m to 31m, still must not become a stall. */
const agedApproval = makeItem('dsh', 'session', scanDsh({ now: now + 23 * minute, roots }).find((item) => item.key === 'dsh-approval'))
equal('the same approval leaves waiting at 31m', agedApproval?.status, 'running')
equal('the same approval never becomes stalled at 31m', deriveAlerts([agedApproval], now + 23 * minute, { stallMinutes: 8 }).length, 0)

/* DSH P0: at 31m the waiting display expires, but no stalled alert appears. */
const dshLateScan = makeItem('dsh', 'session', scanDsh({ now, roots }).find((item) => item.key === 'dsh-approval-late'))
equal('31m approval leaves the waiting display', dshLateScan?.status, 'running')
equal('31m approval remains unresolved', dshLateScan?.hasUnresolvedApproval, true)
equal('31m approval never becomes stalled', deriveAlerts([dshLateScan], now, { stallMinutes: 8 }).length, 0)

/* Missing / unreadable log skips stalled detection. */
const dshMissingScan = makeItem('dsh', 'session', scanDsh({ now, roots }).find((item) => item.key === 'dsh-missing-log'))
equal('missing log is uncertain', dshMissingScan?.approvalUncertain, true)
equal('missing log produces no stalled alert', deriveAlerts([dshMissingScan], now, { stallMinutes: 8 }).length, 0)

/* Configurable threshold. */
const stallScan = makeItem('dsh', 'session', scanDsh({ now, roots }).find((item) => item.key === 'dsh-stall'))
equal('one-minute threshold alerts', deriveAlerts([stallScan], now, { stallMinutes: 1 }).length, 1)
equal('120-minute threshold suppresses', deriveAlerts([stallScan], now, { stallMinutes: 120 }).length, 0)

/* A log mtime update is real progress even when the projection is old. */
const dshTouchFresh = makeItem('dsh', 'session', scanDsh({ now: now + 2 * minute, roots }).find((item) => item.key === 'dsh-touched-log'))
equal('fresh log mtime suppresses stalled', deriveAlerts([dshTouchFresh], now + 2 * minute, { stallMinutes: 8 }).length, 0)
check('touched fixture exposes the fresh progress', typeof dshTouchFresh?.lastProgressAt === 'number')
check('touched progress is newer than the projection', (dshTouchFresh?.lastProgressAt ?? 0) > touchedAt)

/* Old idle sessions must not keep a looping alert alive forever. */
const staleLoopItem = makeItem('claude', 'claude', {
  key: 'stale-loop',
  title: 'Stale loop',
  status: 'idle',
  changedAt: now - 2 * 24 * 60 * minute,
  looping: { tool: 'Bash', count: 3, signatureHash: 'a'.repeat(16), since: now - 2 * 24 * 60 * minute, streakKey: 'stale-1' },
})
equal('old idle loops do not alert', deriveAlerts([staleLoopItem], now, { stallMinutes: 8 }).length, 0)
const freshLoopItem = makeItem('claude', 'claude', {
  key: 'fresh-loop',
  title: 'Fresh loop',
  status: 'idle',
  changedAt: now - minute,
  looping: { tool: 'Bash', count: 3, signatureHash: 'b'.repeat(16), since: now - 2 * minute, streakKey: 'fresh-1' },
})
equal('recent idle loops still alert', deriveAlerts([freshLoopItem], now, { stallMinutes: 8 }).length, 1)

/* No mtime-only source may produce stalled. */
const foreign = [
  { id: 'cursor:x', source: 'cursor', status: 'running', lastProgressAt: now - 60 * minute },
  { id: 'gemini:x', source: 'gemini', status: 'running', lastProgressAt: now - 60 * minute },
  { id: 'opencode:x', source: 'opencode', status: 'running', lastProgressAt: now - 60 * minute },
  { id: 'claude:x', source: 'claude', status: 'running', lastProgressAt: now - 60 * minute },
]
equal('mtime-only sources never stall', deriveAlerts(foreign, now, { stallMinutes: 8 }).length, 0)

/* ------------------------------------------------- review/ack action queue */

const actionsDir = path.join(DATA, 'actions')
const alertFile = path.join(DATA, 'alerts.json')
writeJsonAtomic(path.join(actionsDir, '0001-ack.json'), { type: 'ack-alert', alertId: loopAlertId })
await engine.refresh('probe-ack')
equal('ack action removes the alert from the active list', engine.state.alerts.filter((alert) => alert.id === loopAlertId).length, 0)
equal('ack action clears stats.alerts', engine.state.stats.alerts, 2)
check('acked alert stays on the item for detail', engine.state.items.find((item) => item.id === claudeLoopItem.id)?.alert?.acked === true)
check('ack action file removed after persistence', !fs.existsSync(path.join(actionsDir, '0001-ack.json')))
const ackSnapshot = JSON.parse(fs.readFileSync(alertFile, 'utf8'))
check('alerts.json persisted the ack', typeof ackSnapshot.entries[loopAlertId]?.ackedAt === 'number')

// Replaying the same action is idempotent and still removes the file.
const ackedAt = ackSnapshot.entries[loopAlertId].ackedAt
writeJsonAtomic(path.join(actionsDir, '0002-ack-replay.json'), { type: 'ack-alert', alertId: loopAlertId })
await engine.refresh('probe-ack-replay')
equal('replayed ack keeps the original timestamp', JSON.parse(fs.readFileSync(alertFile, 'utf8')).entries[loopAlertId].ackedAt, ackedAt)
check('replayed ack file removed', !fs.existsSync(path.join(actionsDir, '0002-ack-replay.json')))

/* fourth identical failure: same incident key, count updated, still quiet */
function appendLoopFailure(index) {
  const id = `loop-tool-${index}`
  const lines = [
    claudeRecord('assistant', [{ type: 'tool_use', id, name: 'Bash', input: { command: loopCommand } }], Date.now() - 1000),
    claudeRecord('user', [{ type: 'tool_result', tool_use_id: id, is_error: true, content: 'again: ' + 'y'.repeat(74 * 1024) }], Date.now() - 500),
  ]
  fs.appendFileSync(loopFile, lines.map(json).join('\n') + '\n')
  setMtime(loopFile, Date.now())
}
appendLoopFailure(4)
await engine.refresh('probe-fourth-failure')
const fourth = engine.state.items.find((item) => item.id === claudeLoopItem.id)
equal('fourth failure keeps the incident id', engine.state.alerts.filter((alert) => alert.id === loopAlertId).length, 0)
equal('fourth failure keeps the item quiet', fourth?.alert?.acked, true)
equal('fourth failure updates the count', fourth?.looping?.count, 4)
equal('fourth failure keeps the original streak key across the roll', fourth?.looping?.streakKey, 'loop-tool-1')
check('fourth failure pushes the tail past 256 KiB', fs.statSync(loopFile).size > 256 * 1024, `${fs.statSync(loopFile).size} bytes`)
equal('fourth failure keeps the other alerts', engine.state.stats.alerts, 2)

/* a successful edit resets the streak and resolves the incident */
fs.appendFileSync(
  loopFile,
  [
    claudeRecord('assistant', [{ type: 'tool_use', id: 'edit-ok', name: 'Edit', input: { file_path: '/tmp/fix', old_string: 'a', new_string: 'b' } }], Date.now() - 300),
    claudeRecord('user', [{ type: 'tool_result', tool_use_id: 'edit-ok', is_error: false, content: 'ok' }], Date.now() - 200),
  ].map(json).join('\n') + '\n',
)
setMtime(loopFile, Date.now())
await engine.refresh('probe-edit-success')
equal('successful edit clears looping', engine.state.items.find((item) => item.id === claudeLoopItem.id)?.looping, undefined)
check('successful edit resolves the alert entry', typeof JSON.parse(fs.readFileSync(alertFile, 'utf8')).entries[loopAlertId]?.resolvedAt === 'number')

/* three new failures create a new incident id */
for (let index = 5; index <= 7; index += 1) appendLoopFailure(index)
await engine.refresh('probe-new-streak')
const newAlerts = engine.state.alerts.filter((alert) => alert.kind === 'looping')
equal('new streak creates one alert', newAlerts.length, 1)
check('new streak uses a new incident id', newAlerts[0]?.id !== loopAlertId)
equal('new streak anchors to the new first id', newAlerts[0]?.id.includes('loop-tool-5'), true)
equal('new streak count is three', newAlerts[0]?.count, 3)

/* The approval ask is pushed out of the tail; memory must keep it unresolved. */
const rolledFiller = Array.from({ length: 3_000 }, (_, index) =>
  json({ type: 'log/note', seq: 100 + index, data: 'z'.repeat(100) }),
).join('\n') + '\n'
fs.appendFileSync(rolledLogFile, rolledFiller)
setMtime(rolledLogFile, rolledAt)
await engine.refresh('probe-dsh-rolled')
const rolledItem = engine.state.items.find((item) => item.id === 'dsh:session:dsh-rolled')
check('rolled log exceeds the tail window', fs.statSync(rolledLogFile).size > 256 * 1024, `${fs.statSync(rolledLogFile).size} bytes`)
equal('rolled approval stays unresolved from memory', rolledItem?.hasUnresolvedApproval, true)
equal('partial tail is marked uncertain', rolledItem?.approvalUncertain, true)
equal('rolled approval never becomes stalled', deriveAlerts([rolledItem], now, { stallMinutes: 8 }).length, 0)
check('rolled approval has no stalled alert', engine.state.alerts.every((alert) => alert.itemId !== 'dsh:session:dsh-rolled'))

/* ------------------------------------------------------- DSH engine status */

const statusText = fs.readFileSync(path.join(DATA, 'status.json'), 'utf8')
check('status.json never leaks the raw command', !statusText.includes(COMMAND_MARKER))
check('alerts.json never leaks the raw command', !fs.readFileSync(alertFile, 'utf8').includes(COMMAND_MARKER))
const statusSnapshot = JSON.parse(statusText)
equal('status json version', statusSnapshot.version, 2)
equal('status json exposes active alerts', statusSnapshot.alerts.length, engine.state.alerts.length)
equal('status json counts alerts', statusSnapshot.stats.alerts, engine.state.alerts.length)
check('status json keeps item alert', statusSnapshot.items.some((item) => item.alert?.id))
check(
  'status json strips supervision internals',
  statusSnapshot.items.every(
    (item) =>
      item.looping === undefined &&
      item.lastProgressAt === undefined &&
      item.approvalUncertain === undefined &&
      item.hasUnresolvedApproval === undefined,
  ),
)

/* ----------------------------------------------------- ack store lifecycle */

const clock = { value: now }
const storeFile = path.join(WORK, 'lifecycle', 'alerts.json')
const store = createAlertStore({ file: storeFile, now: () => clock.value })
store.reconcile(new Set(['stalled:item:1']), clock.value)
store.ack('stalled:item:1')
equal('store file is private', fs.statSync(storeFile).mode & 0o777, 0o600)
clock.value += 8 * 24 * 60 * minute
store.reconcile(new Set(['stalled:item:1']), clock.value)
equal('active ack survives beyond seven days', loadAlertStore(storeFile, clock.value)['stalled:item:1']?.ackedAt !== undefined, true)
const ackedOnce = loadAlertStore(storeFile, clock.value)['stalled:item:1'].ackedAt
const again = store.ack('stalled:item:1')
equal('repeated ack is idempotent', again.already, true)
equal('repeated ack keeps timestamp', loadAlertStore(storeFile, clock.value)['stalled:item:1'].ackedAt, ackedOnce)
clock.value += minute
store.reconcile(new Set(), clock.value)
check('disappeared alert records resolvedAt', typeof loadAlertStore(storeFile, clock.value)['stalled:item:1']?.resolvedAt === 'number')
clock.value += 6 * 24 * 60 * minute
store.reconcile(new Set(), clock.value)
check('resolved ack retained for six days', loadAlertStore(storeFile, clock.value)['stalled:item:1'] !== undefined)
clock.value += 2 * 24 * 60 * minute
store.reconcile(new Set(), clock.value)
equal('resolved ack pruned after seven days', loadAlertStore(storeFile, clock.value)['stalled:item:1'], undefined)
store.ack('looping:item:old')
store.reconcile(new Set(['looping:item:new']), clock.value)
equal('old ack never silences a new incident', store.status('looping:item:new').ackedAt, undefined)

/* ---------------------------------------------- persist before queue delete */

const pendingAlert = engine.state.alerts[0]
check('a pending alert exists for the durability test', Boolean(pendingAlert))
writeJsonAtomic(path.join(actionsDir, '0003-durable-ack.json'), { type: 'ack-alert', alertId: pendingAlert.id })
const dataMode = fs.statSync(DATA).mode & 0o777
try {
  fs.chmodSync(DATA, 0o500)
  await engine.refresh('probe-durability-failure')
  check('failed persistence keeps the queue file', fs.existsSync(path.join(actionsDir, '0003-durable-ack.json')))
  const before = loadAlertStore(alertFile, Date.now())[pendingAlert.id]?.ackedAt
  equal('failed persistence leaves alerts.json unchanged', before, undefined)
} finally {
  fs.chmodSync(DATA, dataMode)
}
await engine.refresh('probe-durability-recover')
check('recovered persistence consumes the queue file', !fs.existsSync(path.join(actionsDir, '0003-durable-ack.json')))
check('recovered persistence writes the ack', typeof loadAlertStore(alertFile, Date.now())[pendingAlert.id]?.ackedAt === 'number')

/* review persistence uses the same persist-before-delete rule */
const reviewAction = path.join(actionsDir, '0004-durable-review.json')
writeJsonAtomic(reviewAction, { type: 'review', id: 'manual:review:1' })
const reviewedFile = path.join(DATA, 'reviewed.json')
function reviewedItems() {
  try {
    return JSON.parse(fs.readFileSync(reviewedFile, 'utf8')).items ?? {}
  } catch {
    return {}
  }
}
const reviewDataMode = fs.statSync(DATA).mode & 0o777
try {
  fs.chmodSync(DATA, 0o500)
  await engine.refresh('probe-review-durability-failure')
  check('failed review persistence keeps the queue file', fs.existsSync(reviewAction))
  equal('failed review persistence leaves reviewed.json unchanged', reviewedItems()['manual:review:1'], undefined)
} finally {
  fs.chmodSync(DATA, reviewDataMode)
}
await engine.refresh('probe-review-durability-recover')
check('recovered review persistence consumes the queue file', !fs.existsSync(reviewAction))
check('recovered review persistence writes reviewed.json', typeof reviewedItems()['manual:review:1'] === 'number')

/* write failures must not abort the same action batch or the refresh */
const isolationData = path.join(WORK, 'isolation-data')
const throwingStore = {
  ack() {
    throw new Error('disk failure')
  },
  reconcile() {},
  status() {
    return {}
  },
}
const isolationEngine = createEngine({
  home: HOME,
  dataDir: isolationData,
  intervalMs: 60 * 60 * 1000,
  alertStore: throwingStore,
})
await isolationEngine.start()
writeJsonAtomic(path.join(isolationData, 'actions', '0001-ack.json'), { type: 'ack-alert', alertId: 'stalled:isolation:1' })
writeJsonAtomic(path.join(isolationData, 'actions', '0002-review.json'), { type: 'review', id: 'isolation:review' })
await isolationEngine.refresh('probe-isolation')
check('ack write failure keeps the ack queued', fs.existsSync(path.join(isolationData, 'actions', '0001-ack.json')))
check('ack write failure does not block the next review', !fs.existsSync(path.join(isolationData, 'actions', '0002-review.json')))
const isolationReviewed = JSON.parse(fs.readFileSync(path.join(isolationData, 'reviewed.json'), 'utf8')).items ?? {}
check('review after a failed ack is persisted', typeof isolationReviewed['isolation:review'] === 'number')
await isolationEngine.stop()

const unitItem = { id: 'unit:1', source: 'claude', status: 'running', changedAt: now }
const unitAlert = {
  id: 'looping:unit:1:tool-1',
  itemId: 'unit:1',
  source: 'claude',
  kind: 'looping',
  severity: 'warn',
  title: 'Repeated failure',
  detail: 'Same command failed 3 times',
  tool: 'Bash',
  count: 3,
  detectedAt: now,
  since: now,
}
const unitStore = { reconcile() { throw new Error('disk failure') }, status() { return {} } }
const unitActive = applyAlertState([unitItem], [unitAlert], unitStore, now)
equal('reconcile failure is non-fatal', unitActive.length, 1)
equal('reconcile failure still decorates the item', unitItem.alert?.id, unitAlert.id)

const clockedFile = path.join(WORK, 'clocked', 'alerts.json')
const clocked = createAlertStore({ file: clockedFile, now: () => 1000 })
clocked.reconcile(new Set(['clocked:1']), 4242)
equal('reconcile uses the supplied clock', clocked.status('clocked:1').detectedAt, 4242)

/* ------------------------------------------------------------- HTTP server */

const server = await startServer(engine, { port: 0 })
engine.setWebUrl(server.url)
await engine.refresh('probe-server')

function request({ method = 'GET', urlPath, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    const req = http.request(
      {
        host: '127.0.0.1',
        port: server.port,
        path: urlPath,
        method,
        headers: {
          host: `127.0.0.1:${server.port}`,
          ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let data
          try {
            data = JSON.parse(text)
          } catch {
            data = text
          }
          resolve({ status: res.statusCode, data })
        })
      },
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

const writeHeaders = { 'x-deskward-token': server.token }
const unauthAck = await request({
  method: 'POST',
  urlPath: '/api/alerts/ack',
  headers: { 'content-type': 'application/json' },
  body: { alertId: 'x' },
})
equal('ack endpoint rejects missing token', unauthAck.status, 403)
const activeAlert = engine.state.alerts[0]
const ackResponse = await request({
  method: 'POST',
  urlPath: '/api/alerts/ack',
  headers: { ...writeHeaders, 'content-type': 'application/json' },
  body: { alertId: activeAlert.id },
})
equal('ack endpoint accepts the token', ackResponse.status, 200)
equal('ack endpoint clears the alert', engine.state.alerts.filter((alert) => alert.id === activeAlert.id).length, 0)
const sharedAlert = engine.state.alerts[0]
check('one alert remains for the MCP ack', Boolean(sharedAlert))

const defaultState = await request({ urlPath: '/api/state' })
const fullState = await request({ urlPath: '/api/state?full=1' })
check('api state never leaks the raw command', !JSON.stringify(defaultState.data).includes(COMMAND_MARKER) && !JSON.stringify(fullState.data).includes(COMMAND_MARKER))
equal('default api state caps items', defaultState.data.items.length, 60)
check('full api state returns the complete list', fullState.data.items.length > 60, `${fullState.data.items.length}`)
check('full api state keeps transcript paths', fullState.data.items.some((item) => typeof item.transcriptPath === 'string'))
check('api state exposes alerts', Array.isArray(fullState.data.alerts))
check('api state never exposes internal looping', fullState.data.items.every((item) => item.looping === undefined))

const settingsResponse = await request({
  method: 'POST',
  urlPath: '/api/settings',
  headers: { ...writeHeaders, 'content-type': 'application/json' },
  body: { stallMinutes: 12 },
})
equal('settings accept stallMinutes', settingsResponse.data.settings?.stallMinutes, 12)

/* MCP live status/list must not leak the command either. */
const liveMcp = await runMcp(
  { DESKWARD_HOME: DATA, DESKWARD_SCAN_HOME: HOME },
  [
    { jsonrpc: '2.0', id: 40, method: 'tools/call', params: { name: 'deskward_status', arguments: {} } },
    { jsonrpc: '2.0', id: 41, method: 'tools/call', params: { name: 'deskward_list_tasks', arguments: { source: 'claude', limit: 100 } } },
  ],
)
check('mcp status never leaks the raw command', !liveMcp.stdout.includes(COMMAND_MARKER))
check('mcp list_tasks never leaks the raw command', !liveMcp.stdout.includes(COMMAND_MARKER))

/* ----------------------------------------------------- MCP offline protocol */

function runMcp(env, messages) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, 'mcp'], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('close', (code) => {
      const lines = stdout.split('\n').filter((line) => line.trim().length > 0)
      const parsed = []
      let parseFailures = 0
      for (const line of lines) {
        try {
          parsed.push(JSON.parse(line))
        } catch {
          parseFailures += 1
        }
      }
      resolve({ code, stdout, stderr, lines: parsed, parseFailures })
    })
    for (const message of messages) {
      child.stdin.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`)
    }
    child.stdin.end()
  })
}

const offlineHome = path.join(WORK, 'offline-home')
const offlineData = path.join(WORK, 'offline-data')
fs.mkdirSync(offlineHome, { recursive: true })
fs.mkdirSync(offlineData, { recursive: true })
const offlineItems = Array.from({ length: 60 }, (_, index) => ({
  id: `snapshot:${index}`,
  source: 'dsh',
  title: `Snapshot ${index}`,
  status: 'idle',
}))
writeJsonAtomic(path.join(offlineData, 'status.json'), {
  version: 2,
  updatedAt: now,
  stats: { total: 70, alerts: 0, waiting: 0, toReview: 0, executing: 0, sources: 1, sourcesTotal: 7 },
  alerts: [],
  sources: [],
  items: offlineItems,
})
const offline = await runMcp(
  { DESKWARD_HOME: offlineData, DESKWARD_SCAN_HOME: offlineHome },
  [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'deskward_status', arguments: {} } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'deskward_list_tasks', arguments: {} } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'deskward_read_tail', arguments: { id: 'x' } } },
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'deskward_ack_alert', arguments: { alertId: 'stalled:x:1' } } },
    { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'deskward_mark_seen', arguments: { id: 'dsh:session:x' } } },
    { jsonrpc: '2.0', id: 8, method: 'ping' },
    { jsonrpc: '2.0', id: 9, method: 'no/such/method' },
    '{bad json',
  ],
)
equal('mcp exits cleanly', offline.code, 0)
equal('mcp stdout is pure protocol', offline.parseFailures, 0)
equal('mcp stderr stays empty', offline.stderr.trim(), '')
equal('mcp answers every id plus the parse error', offline.lines.length, 10)
const byId = new Map(offline.lines.filter((line) => line.id !== null).map((line) => [line.id, line]))
const toolPayload = (id) => JSON.parse(byId.get(id)?.result?.content?.[0]?.text ?? '{}')
equal('mcp initialize server name', byId.get(1)?.result?.serverInfo?.name, 'deskward')
equal('mcp exposes five tools', byId.get(2)?.result?.tools?.length, 5)
equal('mcp status is offline', toolPayload(3).offline, true)
equal('mcp list is offline', toolPayload(4).offline, true)
equal('offline list reports the snapshot total', toolPayload(4).snapshotTotal, 70)
equal('offline list flags an incomplete snapshot', toolPayload(4).snapshotComplete, false)
equal('offline list returns the available snapshot items', toolPayload(4).total, 60)
equal('mcp read_tail is explicit offline', toolPayload(5).error, 'daemon_offline')
equal('mcp ack queues while offline', toolPayload(6).queued, true)
equal('mcp mark_seen queues while offline', toolPayload(7).queued, true)
equal('mcp ping result', JSON.stringify(byId.get(8)?.result), '{}')
equal('mcp unknown method error', byId.get(9)?.error?.code, -32601)
equal('mcp parse error', offline.lines.find((line) => line.id === null)?.error?.code, -32700)
const queuedFiles = fs.readdirSync(path.join(offlineData, 'actions')).map((name) =>
  JSON.parse(fs.readFileSync(path.join(offlineData, 'actions', name), 'utf8')),
)
check('mcp ack action persisted', queuedFiles.some((entry) => entry.type === 'ack-alert' && entry.alertId === 'stalled:x:1'))
check('mcp review action persisted', queuedFiles.some((entry) => entry.type === 'review' && entry.id === 'dsh:session:x'))

const completeData = path.join(WORK, 'offline-complete')
fs.mkdirSync(completeData, { recursive: true })
writeJsonAtomic(path.join(completeData, 'status.json'), {
  version: 2,
  updatedAt: now,
  stats: { total: 2, alerts: 0, waiting: 0, toReview: 0, executing: 0, sources: 1, sourcesTotal: 7 },
  alerts: [],
  sources: [],
  items: [
    { id: 'complete:1', source: 'dsh', title: 'Complete one', status: 'idle' },
    { id: 'complete:2', source: 'dsh', title: 'Complete two', status: 'idle' },
  ],
})
const complete = await runMcp(
  { DESKWARD_HOME: completeData, DESKWARD_SCAN_HOME: offlineHome },
  [{ jsonrpc: '2.0', id: 50, method: 'tools/call', params: { name: 'deskward_list_tasks', arguments: {} } }],
)
const completePayload = JSON.parse(complete.lines[0]?.result?.content?.[0]?.text ?? '{}')
equal('complete snapshot is flagged complete', completePayload.snapshotComplete, true)
equal('complete snapshot reports its total', completePayload.snapshotTotal, 2)
equal('complete snapshot returns every item', completePayload.total, 2)

/* ------------------------------------------------ MCP online + privacy edge */

const onlineHome = path.join(WORK, 'online-home')
const onlineData = path.join(WORK, 'online-data')
const validTranscript = path.join(onlineHome, '.claude', 'projects', 'valid.jsonl')
const outsideFile = path.join(WORK, 'outside-secret.txt')
const symlinkTranscript = path.join(onlineHome, '.claude', 'projects', 'evil.jsonl')
const binaryTranscript = path.join(onlineHome, '.claude', 'projects', 'binary.jsonl')
const zstdTranscript = path.join(onlineHome, '.claude', 'projects', 'big.zstd')
const missingTranscript = path.join(onlineHome, '.claude', 'projects', 'missing.jsonl')

const secrets = {
  bearer: 'Bearer abcdef1234567890',
  sk: 'sk-abcdefghijklmnop1234567890',
  ghp: 'ghp_abcdefghijklmnopqrstuvwxyz012345',
}
writeFile(
  validTranscript,
  [
    `Authorization: ${secrets.bearer}`,
    `api_key=${secrets.sk}`,
    `token=${secrets.ghp}`,
    '中文🙂 内容 '.repeat(1500),
    'password=hunter2',
    'tail-marker',
  ].join('\n'),
)
writeFile(outsideFile, 'outside secret')
fs.mkdirSync(path.dirname(symlinkTranscript), { recursive: true })
try {
  fs.symlinkSync(outsideFile, symlinkTranscript)
} catch {}
writeFile(binaryTranscript, Buffer.from([0, 1, 2, 3, 65, 66]))
writeFile(zstdTranscript, zlib.zstdCompressSync(Buffer.from('A'.repeat(600_000))))

const plainTranscript = path.join(onlineHome, '.claude', 'projects', 'latest.jsonl')
writeFile(plainTranscript, 'FIRST_PLAIN_MARKER\n' + 'x'.repeat(12 * 1024) + '\nLAST_PLAIN_MARKER\n')
const multiZstdTranscript = path.join(onlineHome, '.claude', 'projects', 'multi.zstd')
const multiFrames = []
for (let index = 0; index < 40; index += 1) {
  multiFrames.push(
    zlib.zstdCompressSync(Buffer.from(`FRAME_${index}: ${'q'.repeat(10 * 1024)}\nEND_FRAME_${index}\n`)),
  )
}
writeFile(multiZstdTranscript, Buffer.concat(multiFrames))

const onlineItems = []
for (let index = 0; index < 70; index += 1) {
  onlineItems.push({
    id: `bulk:session:b${index}`,
    source: 'bulk',
    kind: 'session',
    title: `Bulk task ${index}`,
    status: index === 69 ? 'done' : 'idle',
    changedAt: now,
  })
}
const alertItem = {
  id: 'claude:claude:valid',
  source: 'claude',
  kind: 'claude',
  title: 'Valid transcript',
  status: 'running',
  changedAt: now,
  transcriptPath: validTranscript,
  alert: { id: 'looping:claude:claude:valid:tool-1', itemId: 'claude:claude:valid', source: 'claude', kind: 'looping', count: 3, acked: false },
}
onlineItems.push(alertItem)
onlineItems.push({ id: 'claude:claude:symlink', source: 'claude', title: 'Symlink transcript', transcriptPath: symlinkTranscript, changedAt: now })
onlineItems.push({ id: 'claude:claude:binary', source: 'claude', title: 'Binary transcript', transcriptPath: binaryTranscript, changedAt: now })
onlineItems.push({ id: 'claude:claude:zstd', source: 'claude', title: 'Zstd transcript', transcriptPath: zstdTranscript, changedAt: now })
onlineItems.push({ id: 'claude:claude:plain', source: 'claude', title: 'Plain transcript', transcriptPath: plainTranscript, changedAt: now })
onlineItems.push({ id: 'claude:claude:multizstd', source: 'claude', title: 'Multi-frame zstd transcript', transcriptPath: multiZstdTranscript, changedAt: now })
onlineItems.push({ id: 'claude:claude:missing', source: 'claude', title: 'Missing transcript', transcriptPath: missingTranscript, changedAt: now })
onlineItems.push({ id: 'custom:session:secret', source: 'custom', custom: true, title: 'Custom source', transcriptPath: outsideFile, changedAt: now })

const capturedUrls = []
const fakeDaemon = http.createServer((req, res) => {
  capturedUrls.push(req.url)
  const body = JSON.stringify({
    version: 2,
    updatedAt: now,
    stats: { total: onlineItems.length, alerts: 1, waiting: 0, toReview: 0, executing: 1, sources: 2, sourcesTotal: 8 },
    alerts: [alertItem.alert],
    items: onlineItems,
    sources: [],
  })
  res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  res.end(body)
})
await new Promise((resolve) => fakeDaemon.listen(0, '127.0.0.1', resolve))
const fakePort = fakeDaemon.address().port
fs.mkdirSync(onlineData, { recursive: true })
writeFile(
  path.join(onlineData, 'daemon.json'),
  json({ pid: process.pid, port: fakePort, url: `http://127.0.0.1:${fakePort}/`, startedAt: now }),
)

const online = await runMcp(
  { DESKWARD_HOME: onlineData, DESKWARD_SCAN_HOME: onlineHome },
  [
    { jsonrpc: '2.0', id: 11, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'deskward_list_tasks', arguments: { source: 'bulk', limit: 5 } } },
    { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'deskward_list_tasks', arguments: { status: 'done', limit: 5 } } },
    { jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'deskward_list_tasks', arguments: { onlyAlerts: true } } },
    { jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'deskward_read_tail', arguments: { id: 'claude:claude:valid' } } },
    { jsonrpc: '2.0', id: 16, method: 'tools/call', params: { name: 'deskward_read_tail', arguments: { id: 'claude:claude:symlink' } } },
    { jsonrpc: '2.0', id: 17, method: 'tools/call', params: { name: 'deskward_read_tail', arguments: { id: 'custom:session:secret' } } },
    { jsonrpc: '2.0', id: 18, method: 'tools/call', params: { name: 'deskward_read_tail', arguments: { id: 'claude:claude:missing' } } },
    { jsonrpc: '2.0', id: 19, method: 'tools/call', params: { name: 'deskward_read_tail', arguments: { id: 'claude:claude:binary' } } },
    { jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'deskward_read_tail', arguments: { id: 'claude:claude:zstd' } } },
    { jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'deskward_read_tail', arguments: { id: 'claude:claude:nope' } } },
    { jsonrpc: '2.0', id: 22, method: 'tools/call', params: { name: 'deskward_read_tail', arguments: { id: 'claude:claude:plain' } } },
    { jsonrpc: '2.0', id: 23, method: 'tools/call', params: { name: 'deskward_read_tail', arguments: { id: 'claude:claude:multizstd' } } },
  ],
)
fakeDaemon.close()
equal('mcp online exits cleanly', online.code, 0)
equal('mcp online stdout pure', online.parseFailures, 0)
const onlineById = new Map(online.lines.filter((line) => line.id !== undefined).map((line) => [line.id, line]))
const onlineTool = (id) => JSON.parse(onlineById.get(id)?.result?.content?.[0]?.text ?? '{}')
check('mcp fetched the full state', capturedUrls.some((url) => url.includes('full=1')), capturedUrls.join(','))
equal('list filters the complete 70-item source', onlineTool(12).total, 70)
equal('list truncates after filtering', onlineTool(12).items.length, 5)
equal('list reports truncation', onlineTool(12).truncated, true)
equal('status filter sees the late done item', onlineTool(13).total, 1)
equal('onlyAlerts filters alerts', onlineTool(14).total, 1)
equal('onlyAlerts keeps the alert item', onlineTool(14).items[0]?.id, 'claude:claude:valid')

const tail = onlineTool(15)
equal('read_tail succeeds', tail.ok, true)
check('read_tail redacts bearer', !tail.text.includes('abcdef1234567890'))
check('read_tail redacts sk tokens', !tail.text.includes('abcdefghijklmnop1234567890'))
check('read_tail redacts github tokens', !tail.text.includes(secrets.ghp))
check('read_tail redacts passwords', !tail.text.includes('hunter2'))
check('read_tail keeps Chinese text', tail.text.includes('中文'))
check('read_tail never introduces replacement characters', !tail.text.includes('\uFFFD'))
check('read_tail caps at 8192 UTF-8 bytes', Buffer.byteLength(tail.text, 'utf8') <= 8192)
equal('read_tail marks truncation', tail.truncated, true)
check('read_tail keeps the newest transcript marker', tail.text.includes('tail-marker'))
equal('read_tail rejects a symlink escape', onlineTool(16).error, 'path_outside_source')
equal('read_tail rejects custom sources', onlineTool(17).error, 'forbidden_source')
equal('read_tail reports a missing file', onlineTool(18).error, 'transcript_missing')
equal('read_tail rejects binary content', onlineTool(19).error, 'unsupported_format')
const zstdTail = onlineTool(20)
equal('read_tail decodes zstd', zstdTail.ok, true)
check('read_tail caps zstd decompression', zstdTail.decompressedBytes <= 256 * 1024, `${zstdTail.decompressedBytes}`)
equal('read_tail reports unknown ids', onlineTool(21).error, 'not_found')
const plainTail = onlineTool(22)
equal('plain tail read succeeds', plainTail.ok, true)
check('plain tail keeps the newest marker', plainTail.text.includes('LAST_PLAIN_MARKER'))
check('plain tail drops the oldest marker', !plainTail.text.includes('FIRST_PLAIN_MARKER'))
check('plain tail stays within 8192 bytes', Buffer.byteLength(plainTail.text, 'utf8') <= 8192)
check('plain tail has no replacement characters', !plainTail.text.includes('\uFFFD'))
const multiTail = onlineTool(23)
equal('multi-frame zstd read succeeds', multiTail.ok, true)
check('multi-frame zstd keeps the last frame', multiTail.text.includes('END_FRAME_39'))
check('multi-frame zstd drops the first frame', !multiTail.text.includes('END_FRAME_0'))
check('multi-frame zstd keeps the newest marker', multiTail.text.includes('END_FRAME_39'))
check('multi-frame zstd stays within 8192 bytes', Buffer.byteLength(multiTail.text, 'utf8') <= 8192)
check('multi-frame zstd has no replacement characters', !multiTail.text.includes('\uFFFD'))
check('multi-frame zstd caps decompression', multiTail.decompressedBytes <= 256 * 1024, `${multiTail.decompressedBytes}`)

/* redaction / UTF-8 helpers */
check('redactSecrets removes bearer', !redactSecrets('Authorization: Bearer abcdef1234567890').includes('abcdef1234567890'))
check('redactSecrets removes sk', !redactSecrets('sk-abcdefghijklmnop1234567890').includes('abcdefghijklmnop'))
check('redactSecrets removes token pairs', !redactSecrets('token=topsecret').includes('topsecret'))
const boundary = truncateUtf8(`${'a'.repeat(8191)}😀`, 8192)
equal('utf8 tail truncation keeps the newest bytes', Buffer.byteLength(boundary.text, 'utf8'), 8192)
check('utf8 tail truncation keeps the final emoji intact', boundary.text.endsWith('😀'))
check('utf8 tail truncation does not inject replacement characters', !boundary.text.includes('\uFFFD'))
equal('utf8 truncation reports clipping', boundary.truncated, true)
const tailed = truncateUtf8('OLDEST_MARKER' + 'x'.repeat(9000) + 'NEWEST_MARKER', 8192)
check('utf8 tail truncation drops the oldest prefix', !tailed.text.includes('OLDEST_MARKER'))
check('utf8 tail truncation keeps the newest suffix', tailed.text.endsWith('NEWEST_MARKER'))

/* --------------------------------------------- shared alert ack via MCP */

if (sharedAlert) {
  const mcpAck = await runMcp(
    { DESKWARD_HOME: DATA, DESKWARD_SCAN_HOME: HOME },
    [{ jsonrpc: '2.0', id: 30, method: 'tools/call', params: { name: 'deskward_ack_alert', arguments: { alertId: sharedAlert.id } } }],
  )
  const acked = JSON.parse(mcpAck.lines[0]?.result?.content?.[0]?.text ?? '{}')
  equal('mcp ack queues for the live daemon', acked.queued, true)
  await engine.refresh('probe-mcp-ack')
  equal('mcp ack clears the shared alert', engine.state.alerts.filter((alert) => alert.id === sharedAlert.id).length, 0)
}

/* ------------------------------------------------------- docs and assets */

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
equal('package version is 0.2.0', pkg.version, '0.2.0')
const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')
const readmeZh = fs.readFileSync(path.join(ROOT, 'README.zh-CN.md'), 'utf8')
const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8')
includes('README documents alerts', readme.toLowerCase(), 'alert')
includes('README documents the MCP server', readme, 'deskward mcp')
includes('README scopes the zero-token claim', readme.toLowerCase(), 'zero token')
includes('zh README documents the MCP server', readmeZh, 'deskward mcp')
includes('zh README scopes the zero-token claim', readmeZh, '零 token')
includes('changelog has 0.2.0', changelog, '0.2.0')
const webApp = fs.readFileSync(path.join(ROOT, 'web', 'app.js'), 'utf8')
includes('web calls the ack endpoint', webApp, '/api/alerts/ack')
includes('web exposes the stall setting', webApp, 'stallMinutes')
check('web never renders an alert command signature', !webApp.includes('alert.signature'))
const capsule = fs.readFileSync(path.join(ROOT, 'helper', 'DeskwardCapsule.swift'), 'utf8')
includes('capsule reads stats alerts', capsule, 'stats.alerts')
includes('capsule writes ack actions', capsule, '"type": "ack-alert"')
includes('capsule renders dismissed alerts', capsule, 'ackedOngoing')
check('capsule never renders an alert command signature', !capsule.includes('alert.signature'))

/* -------------------------------------------------------------------- done */

await server.close()
const shutdownServer = null
await engine.stop()
void shutdownServer
fs.rmSync(WORK, { recursive: true, force: true })

console.log(`deskward v0.2 probe: ${passed}/${passed + failures.length} checks passed`)
if (failures.length > 0) {
  console.error('\nfailures:')
  for (const failure of failures) console.error(`  ✗ ${failure}`)
  process.exitCode = 1
}
