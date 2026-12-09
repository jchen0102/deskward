#!/usr/bin/env node
/**
 * deskward contract probe.
 *
 * Builds a disposable home tree, then drives the real modules against it:
 * all seven read-only sources, the custom-source loader, completion/review clock
 * invariants, the hook bus and terminal allowlists, the live loopback server
 * (including every CSRF rejection path), the CLI, and the zero-sensitive-data
 * audit. Nothing here touches a real agent directory.
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const BIN = path.join(ROOT, 'bin', 'deskward.mjs')
const HOOKS = path.join(ROOT, 'helper', 'hooks.mjs')
const HOOK_REPORT = path.join(ROOT, 'helper', 'hook-report.mjs')

const failures = []
let passed = 0

function trace(label) {
  if (process.env.DESKWARD_PROBE_TRACE) console.error(`· ${label}`)
}

function check(name, condition, detail) {
  if (condition) {
    passed += 1
    return true
  }
  failures.push(detail ? `${name} — ${detail}` : name)
  return false
}

function equal(name, actual, expected) {
  return check(name, Object.is(actual, expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

function includes(name, haystack, needle) {
  return check(name, String(haystack ?? '').includes(needle), `missing ${JSON.stringify(needle)}`)
}

async function rejects(name, fn) {
  try {
    await fn()
  } catch {
    passed += 1
    return true
  }
  failures.push(`${name} — expected a rejection`)
  return false
}

async function waitFor(predicate, timeoutMs = 2_000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return false
}

function writeFile(file, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content, { mode })
}

function json(obj) {
  return JSON.stringify(obj)
}

function at(minutesAgo = 0) {
  return Date.now() - minutesAgo * 60_000
}

function setMtime(file, minutesAgo) {
  const seconds = at(minutesAgo) / 1000
  fs.utimesSync(file, seconds, seconds)
}

function writeHookEvent(name, { source = 'claude', sessionId, state = 'done', title, atMs = Date.now() }) {
  writeFile(
    path.join(DATA, 'events', name),
    json({ v: 1, source, sessionId, state, at: atMs, title, summary: 'Hook summary', cwd: '/tmp/hook-done' }),
  )
}

function writeAction(name, body) {
  writeFile(path.join(DATA, 'actions', name), json(body))
}

function reviewedIds() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(DATA, 'reviewed.json'), 'utf8'))
    return new Set(Object.keys(raw.items ?? {}))
  } catch {
    return new Set()
  }
}

/* ------------------------------------------------------------------ fixture */

const FIXTURE = fs.mkdtempSync(path.join(os.tmpdir(), 'deskward-probe-'))
const HOME = path.join(FIXTURE, 'home')
const DATA = path.join(FIXTURE, 'data')
fs.mkdirSync(HOME, { recursive: true })
fs.mkdirSync(DATA, { recursive: true, mode: 0o700 })
process.env.DESKWARD_SCAN_HOME = HOME
process.env.DESKWARD_HOME = DATA

const hasZstd = typeof zlib.zstdCompressSync === 'function' && typeof zlib.zstdDecompressSync === 'function'
const sqliteProbe = spawnSync('sqlite3', ['--version'], { stdio: 'ignore' })
const hasSqlite = !sqliteProbe.error && sqliteProbe.status === 0

/* claude ------------------------------------------------------------------ */

const claudeDir = path.join(HOME, '.claude', 'projects', '-tmp-claude')
writeFile(
  path.join(claudeDir, 'claude-running.jsonl'),
  json({ type: 'user', sessionId: 'claude-running-1', cwd: '/tmp/claude-project', message: { role: 'user', content: [{ type: 'text', text: 'claude demo task' }] } }) + '\n',
)
setMtime(path.join(claudeDir, 'claude-running.jsonl'), 2)

writeFile(
  path.join(claudeDir, 'claude-question.jsonl'),
  [
    json({ type: 'user', sessionId: 'claude-question-1', cwd: '/tmp/claude-project', message: { role: 'user', content: [{ type: 'text', text: 'claude asks a question' }] } }),
    json({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'I need your decision first.' },
          { type: 'tool_use', id: 'tool-ask-1', name: 'AskUserQuestion' },
        ],
      },
    }),
  ].join('\n') + '\n',
)
setMtime(path.join(claudeDir, 'claude-question.jsonl'), 3)

writeFile(
  path.join(claudeDir, 'claude-idle.jsonl'),
  [
    json({ type: 'user', sessionId: 'claude-idle-1', cwd: '/tmp/claude-idle-project', message: { role: 'user', content: [{ type: 'text', text: 'claude idle task' }] } }),
    json({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'claude finished summary' }], stop_reason: 'end_turn' } }),
  ].join('\n') + '\n',
)
setMtime(path.join(claudeDir, 'claude-idle.jsonl'), 180)

/* codex ------------------------------------------------------------------- */

const codexDir = path.join(HOME, '.codex', 'sessions', '2026', '12', '08')
function codexRollout(name, { sessionId, cwd, records, minutesAgo }) {
  const file = path.join(codexDir, name)
  const stamp = (offsetMs) => new Date(Date.now() - minutesAgo * 60_000 + offsetMs).toISOString()
  const lines = [
    json({ type: 'session_meta', ordinal: 1, timestamp: stamp(0), payload: { session_id: sessionId, cwd, cli_version: '9.9.9', model_provider: 'openai', source: 'cli' } }),
    ...records.map((record, index) => json({ ...record, ordinal: index + 2, timestamp: stamp(index * 1000) })),
  ]
  writeFile(file, lines.join('\n') + '\n')
  setMtime(file, minutesAgo)
  return file
}
codexRollout('rollout-run.jsonl', {
  sessionId: 'codex-run-1',
  cwd: '/tmp/codex-project',
  minutesAgo: 2,
  records: [{ type: 'event_msg', payload: { type: 'task_started' } }],
})
codexRollout('rollout-wait.jsonl', {
  sessionId: 'codex-wait-1',
  cwd: '/tmp/codex-project',
  minutesAgo: 4,
  records: [
    { type: 'event_msg', payload: { type: 'task_started' } },
    { type: 'event_msg', payload: { type: 'exec_approval_request', tool: 'bash' } },
  ],
})
codexRollout('rollout-done.jsonl', {
  sessionId: 'codex-done-1',
  cwd: '/tmp/codex-done-project',
  minutesAgo: 60 * 48,
  records: [
    { type: 'event_msg', payload: { type: 'task_started' } },
    { type: 'event_msg', payload: { type: 'task_complete' } },
  ],
})
codexRollout('rollout-stale.jsonl', {
  sessionId: 'codex-stale-1',
  cwd: '/tmp/codex-stale-project',
  minutesAgo: 150,
  records: [{ type: 'event_msg', payload: { type: 'task_started' } }],
})

/* cursor ------------------------------------------------------------------ */

const cursorTranscript = path.join(HOME, '.cursor', 'projects', 'proj-cursor', 'agent-transcripts', 'cursor-1')
writeFile(
  path.join(cursorTranscript, 'transcript.jsonl'),
  [
    json({ sessionId: 'cursor-1', cwd: '/tmp/cursor-project', role: 'user', content: 'cursor demo task' }),
    json({ role: 'assistant', content: 'cursor finished summary' }),
  ].join('\n') + '\n',
)
setMtime(path.join(cursorTranscript, 'transcript.jsonl'), 120)
const cursorRunning = path.join(HOME, '.cursor', 'projects', 'proj-cursor', 'agent-transcripts', 'cursor-2')
writeFile(path.join(cursorRunning, 'transcript.jsonl'), json({ sessionId: 'cursor-2', cwd: '/tmp/cursor-live', role: 'user', content: 'cursor live task' }) + '\n')
setMtime(path.join(cursorRunning, 'transcript.jsonl'), 1)
writeFile(path.join(HOME, '.cursor', 'projects', 'proj-cursor', 'noise.jsonl'), json({ sessionId: 'noise', role: 'user', content: 'outside transcript noise' }) + '\n')
const cursorSubagent = path.join(HOME, '.cursor', 'projects', 'proj-cursor', 'agent-transcripts', 'subagents', 'sub-1')
writeFile(path.join(cursorSubagent, 'transcript.jsonl'), json({ sessionId: 'subagent-1', role: 'user', content: 'subagent noise' }) + '\n')

/* gemini ------------------------------------------------------------------ */

const geminiChats = path.join(HOME, '.gemini', 'tmp', 'gem-proj', 'chats')
writeFile(
  path.join(geminiChats, 'gemini-one.json'),
  json({
    sessionId: 'gemini-1',
    projectPath: '/tmp/gemini-project',
    messages: [
      { role: 'user', content: [{ text: 'gemini demo task' }] },
      { role: 'model', content: [{ text: 'gemini finished summary' }] },
    ],
  }),
)
setMtime(path.join(geminiChats, 'gemini-one.json'), 90)
writeFile(path.join(geminiChats, 'gemini-run.json'), json({ sessionId: 'gemini-2', projectPath: '/tmp/gemini-live', messages: [{ role: 'user', content: [{ text: 'gemini live task' }] }] }))
setMtime(path.join(geminiChats, 'gemini-run.json'), 1)
writeFile(path.join(HOME, '.gemini', 'tmp', 'gem-proj', 'other', 'noise.json'), json({ sessionId: 'gem-noise', messages: [] }))

/* dsh projections --------------------------------------------------------- */

const projectionRoot = path.join(HOME, '.dsh', 'storages', 'session_projcache', 'sessions')
const DSH_CWD = '/tmp/fixture-project'

function projection(overrides = {}) {
  const createdAt = overrides.createdAt ?? at(60)
  const lastMessageTime = overrides.lastMessageTime ?? at(1)
  const rows = {
    title: { ver: 1, seq: 5, val: overrides.title ?? '' },
    sessionListMetadata: { ver: 1, seq: 5, val: { blank: overrides.blank === true, lastPromptAt: createdAt } },
    turnBoundary: {
      ver: 2,
      seq: 5,
      val: { openTurnStartSeq: overrides.openTurn ? 5 : null, lastStepStartSeq: 7, lastTurn: 1 },
    },
    sessionStats: {
      ver: 1,
      seq: 5,
      val: {
        turns: 1,
        steps: overrides.steps ?? 3,
        lastTurn: 1,
        openStep: overrides.openTurn ? { turn: 1, step: 1, startTime: overrides.openStepStart ?? at(2) } : null,
        pendingCalls: {},
      },
    },
    turnOutline: { ver: 2, seq: 5, val: { turns: overrides.turns ?? [], draft: overrides.draft ?? '' } },
    userQuestions: {
      ver: 2,
      seq: 5,
      val: { questions: { active: (overrides.questions ?? []).map((text, index) => ({ callId: `q-${index}`, questions: [{ question: text }] })), settled: [] } },
    },
    modelSelection: { ver: 2, seq: 5, val: { lastUsed: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' } } },
    agentPreset: { ver: 1, seq: 5, val: 'standard' },
    timeContext: { ver: 1, seq: 5, val: { lastMessageTime } },
    approvalState: { ver: 1, seq: 5, val: { policy: 'ask', turnOpen: overrides.openTurn === true } },
  }
  if (overrides.subagentLabel) rows.subagent = { ver: 2, seq: 5, val: { identity: { mode: 'continuable', label: overrides.subagentLabel } } }
  return { version: 7, record: { identity: { formatVersion: 4, createdAt, cwd: overrides.cwd ?? DSH_CWD }, rows } }
}

function writeProjection(name, overrides) {
  writeFile(path.join(projectionRoot, `${name}.json`), json(projection(overrides)))
}

writeProjection('session-run-0001', {
  title: 'DSH running demo',
  openTurn: true,
  draft: 'partial answer in progress',
  turns: [{ turn: 1, seq: 5, prompt: 'run the dsh demo', response: '' }],
})
writeProjection('session-question-0001', { title: 'DSH waiting demo', openTurn: true, questions: ['Approve the deployment?'] })
writeProjection('session-approval-0001', { title: 'DSH approval demo', openTurn: true })
writeProjection('session-approval-cleared-0001', { title: 'DSH cleared demo', openTurn: true })
writeProjection('session-duplicate-0001', { title: 'DSH duplicate demo', openTurn: true })
writeProjection('session-approval-ttl-0001', { title: 'DSH ttl demo', openTurn: true })
writeProjection('session-idle-0001', {
  title: 'DSH idle demo',
  openTurn: false,
  turns: [{ turn: 1, seq: 5, prompt: 'finish the dsh demo', response: 'Everything finished cleanly.' }],
  lastMessageTime: at(120),
})
writeProjection('session-blank-0001', { title: '', blank: true, openTurn: false, lastMessageTime: at(30) })
writeProjection('session-subagent-0001', {
  title: 'DSH subagent demo',
  openTurn: false,
  subagentLabel: 'child 1',
  turns: [{ turn: 1, seq: 5, prompt: 'child task', response: 'child done' }],
  lastMessageTime: at(20),
})

function writeDshLog(sessionId, events) {
  const slug = '-' + DSH_CWD.replace(/[\\/]/g, '-') + '-'
  const file = path.join(HOME, '.dsh', 'sessions', slug, sessionId, 'session.v4.jsonl.zstd')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const frames = events.map((event) => zlib.zstdCompressSync(Buffer.from(json(event) + '\n', 'utf8')))
  fs.writeFileSync(file, Buffer.concat(frames), { mode: 0o600 })
  return file
}

let approvalLog
let clearedLog
if (hasZstd) {
  approvalLog = writeDshLog('session-approval-0001', [
    { type: 'turn/start', seq: 1, time: at(3), data: {} },
    { type: 'approval/asked', seq: 2, time: at(2), data: { id: 'approval-1', toolName: 'bash', callId: 'call-1', reason: 'Run the release script' } },
  ])
  clearedLog = writeDshLog('session-approval-cleared-0001', [
    { type: 'turn/start', seq: 1, time: at(4), data: {} },
    { type: 'approval/asked', seq: 2, time: at(3), data: { id: 'approval-2', toolName: 'bash', reason: 'Temporary approval' } },
    { type: 'approval/decided', seq: 3, time: at(3), data: { id: 'approval-2', outcome: 'allowed-once' } },
  ])
  // The same frame twice: a decoder that spans frames must not double count.
  writeDshLog('session-duplicate-0001', [
    { type: 'turn/start', seq: 1, time: at(3), data: {} },
    { type: 'approval/asked', seq: 2, time: at(1), data: { id: 'dup-approval', toolName: 'bash', reason: 'Duplicate frame' } },
    { type: 'approval/asked', seq: 2, time: at(1), data: { id: 'dup-approval', toolName: 'bash', reason: 'Duplicate frame' } },
  ])
  writeDshLog('session-approval-ttl-0001', [
    { type: 'turn/start', seq: 1, time: at(3), data: {} },
    { type: 'approval/asked', seq: 2, time: at(1), data: { id: 'ttl-approval', toolName: 'bash', reason: 'Stale approval' } },
  ])
}

/* sqlite dbs -------------------------------------------------------------- */

function sqliteExec(file, statements) {
  if (!hasSqlite) return false
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const result = spawnSync('sqlite3', [file, statements], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`sqlite3 failed for ${file}: ${result.stderr || result.stdout}`)
  return true
}

if (hasSqlite) {
  sqliteExec(path.join(HOME, '.codex', 'sqlite', 'codex.db'), `
    create table active_chat_turns(thread_id text, account_id text, user_id text, observed_at_ms integer);
    create table local_thread_catalog(thread_id text, display_title text, cwd text, source_updated_at integer, source_kind text, host_id text);
    insert into local_thread_catalog values('codex-run-1','Catalog running','/tmp/codex-project',${Math.floor(at(2) / 1000)},'cli','');
    insert into local_thread_catalog values('thread-remote','Remote catalog','/tmp/remote-project',${Math.floor(at(5) / 1000)},'cli','host-abc');
    insert into local_thread_catalog values('thread-chatgpt','ChatGPT catalog','/tmp/chatgpt-project',${Math.floor(at(6) / 1000)},'chatgpt','chatgpt:acct:user');
    insert into local_thread_catalog values('thread-active','Active catalog','/tmp/active-project',${Math.floor(at(1) / 1000)},'vscode','');
    insert into active_chat_turns values('thread-active','','',${at(1)});
  `)
  sqliteExec(path.join(HOME, '.gemini', 'antigravity', 'conversation_summaries.db'), `
    create table conversation_summaries(conversation_id text, title text, last_modified_time text, status text, agent_name text, step_count integer, workspace_uris text);
    insert into conversation_summaries values('ag-wait','Antigravity approval demo','${new Date(at(2)).toISOString()}','WAITING','agent',4,'["file:///tmp/ag-project"]');
    insert into conversation_summaries values('ag-run','Antigravity busy demo','${new Date(at(1)).toISOString()}','BUSY','agent',7,'["file:///tmp/ag-project"]');
    insert into conversation_summaries values('ag-idle','','${new Date(at(600)).toISOString()}','IDLE','agent',2,'[]');
  `)
  sqliteExec(path.join(HOME, '.local', 'share', 'opencode', 'opencode.db'), `
    create table session(id text, title text, directory text, time_updated integer, parent_id text, time_archived integer);
    insert into session values('oc-1','OpenCode demo','/tmp/oc-project',${at(1)},null,null);
    insert into session values('oc-2','OpenCode old','/tmp/oc-old',${at(600)},null,null);
    insert into session values('oc-3','OpenCode archived','/tmp/oc-arch',${at(1)},null,${at(1)});
    insert into session values('oc-4','OpenCode child','/tmp/oc-child',${at(1)},'oc-1',null);
  `)
}

/* custom sources ---------------------------------------------------------- */

const customDir = path.join(DATA, 'custom-sources')
writeFile(
  path.join(customDir, 'demo.mjs'),
  `export default {
  id: 'demoapp',
  label: 'Demo App',
  kind: 'session',
  scope: 'session',
  jumpApps: ['Demo App'],
  jumpThreadSchemes: ['demoapp'],
  probe: () => true,
  scan: () => [{ key: 'demo-1', title: 'Custom source demo', status: 'idle', changedAt: Date.now(), subtitle: '/tmp/custom-project' }],
}
`,
)
writeFile(path.join(customDir, 'broken.mjs'), `export default { id: 'Broken Id', label: 'nope' }\n`)
const linkedTarget = path.join(FIXTURE, 'linked-source.mjs')
writeFile(
  linkedTarget,
  `export default {
  id: 'linkedapp',
  label: 'Linked App',
  kind: 'session',
  scope: 'session',
  probe: () => true,
  scan: () => [{ key: 'linked-1', title: 'Linked demo', status: 'idle', changedAt: Date.now() }],
}
`,
)
try {
  fs.symlinkSync(linkedTarget, path.join(customDir, 'linked.mjs'))
} catch {}

/* review baseline --------------------------------------------------------- */

writeFile(path.join(DATA, 'reviewed.json'), json({ items: {}, baselineAt: 0 }))

/* ------------------------------------------------------------------ imports */

trace('importing modules')
const paths = await import('../lib/paths.js')
const util = await import('../lib/util.js')
const completions = await import('../lib/completions.js')
const attention = await import('../lib/attention.js')
const settings = await import('../lib/settings.js')
const jump = await import('../lib/jump.js')
const hooks = await import('../lib/hooks.js')
const customSources = await import('../lib/custom-sources.js')
const sourcesIndex = await import('../lib/sources/index.js')
const dshSource = await import('../lib/sources/dsh.js')
const codexSource = await import('../lib/sources/codex.js')
const antigravitySource = await import('../lib/sources/antigravity.js')
const opencodeSource = await import('../lib/sources/opencode.js')
const sqliteModule = await import('../lib/sqlite.js')
const engineModule = await import('../lib/engine.js')
const serverModule = await import('../lib/server.js')
const launchdModule = await import('../lib/launchd.js')
const hookReport = await import('../helper/hook-report.mjs')

trace('fixtures built')

/* -------------------------------------------------------------- core checks */

equal('package name', JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).name, 'deskward')
equal('package version', JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version, '0.2.0')
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
check('no runtime dependencies', !pkg.dependencies || Object.keys(pkg.dependencies).length === 0)
equal('esm package', pkg.type, 'module')
equal('node engine floor', pkg.engines.node, '>=22')
equal('data dir honors DESKWARD_HOME', paths.DATA_DIR, DATA)
equal('source ids', paths.SOURCE_IDS.join(','), 'dsh,codex,antigravity,claude,cursor,opencode,gemini')
check('seven builtin sources', sourcesIndex.BUILTIN_SOURCES.length === 7)
equal(
  'seven source reports target',
  sourcesIndex.BUILTIN_SOURCES.map((source) => source.id).sort().join(','),
  [...paths.SOURCE_IDS].sort().join(','),
)

trace('modules imported')

/* ------------------------------------------------------------ source checks */

const roots = paths.rootsFor(HOME)
trace('scanning sources')
const initialScan = await sourcesIndex.scanSources({ now: Date.now(), home: HOME, roots, sqlite: sqliteModule.querySqliteJson })
const byId = new Map(initialScan.reports.map((report) => [report.id, report]))
for (const id of paths.SOURCE_IDS) check(`report exists: ${id}`, byId.has(id))
if (hasSqlite) {
  for (const id of ['antigravity', 'opencode']) check(`sqlite source available: ${id}`, byId.get(id)?.available === true)
}
check('all seven sources ok', paths.SOURCE_IDS.every((id) => byId.get(id)?.ok === true))

const itemOf = (id) => initialScan.items.find((item) => item.id === id)

/* claude */
check('claude running item', itemOf('claude:claude:claude-running-1')?.status === 'running')
check('claude question waiting', itemOf('claude:claude:claude-question-1')?.waitingKind === 'question')
check('claude idle item', itemOf('claude:claude:claude-idle-1')?.status === 'idle')
check('claude transcript path', itemOf('claude:claude:claude-running-1')?.transcriptPath?.endsWith('claude-running.jsonl'))

/* codex */
const codexWait = itemOf('codex:codex:codex-wait-1')
check('codex approval waiting', codexWait?.status === 'waiting' && codexWait?.waitingKind === 'approval')
check('codex stale idle', itemOf('codex:codex:codex-stale-1')?.status === 'idle')
if (hasSqlite) {
  const remote = initialScan.items.find((item) => item.title === 'Remote catalog')
  check('codex remote host deep link', remote?.jump?.url === `codex://threads/thread-remote?hostId=host-abc`)
  const chatgpt = initialScan.items.find((item) => item.title === 'ChatGPT catalog')
  check('codex chatgpt app jump', chatgpt?.jump?.kind === 'app' && chatgpt?.jump?.app === 'ChatGPT')
  const active = initialScan.items.find((item) => item.title === 'Active catalog')
  check('codex active turn running', active?.status === 'running' && active?.jump?.url === 'codex://threads/thread-active')
}
const merged = codexSource.mergeCodexDbRows(
  [{ kind: 'codex', key: 'thread-x', title: 'before', status: 'idle' }],
  [{ thread_id: 'thread-x', display_title: 'after', cwd: '/tmp/x', source_updated_at: 1000, source_kind: 'cli', host_id: 'host-z', active: 1 }],
)
check('codex merge prefers catalog title', merged[0].title === 'after')
check('codex merge keeps host query', merged[0].jump?.url === 'codex://threads/thread-x?hostId=host-z')

/* cursor */
check('cursor running item', itemOf('cursor:cursor:cursor-2')?.status === 'running')
check('cursor idle item', itemOf('cursor:cursor:cursor-1')?.status === 'idle')
check('cursor subagent excluded', !initialScan.items.some((item) => item.id.includes('subagent-1')))
check('cursor non-transcript noise excluded', !initialScan.items.some((item) => item.id.includes(':noise')))

/* gemini */
check('gemini idle item', itemOf('gemini:gemini:gemini-1')?.status === 'idle')
check('gemini running item', itemOf('gemini:gemini:gemini-2')?.status === 'running')
check('gemini non-chats noise excluded', !initialScan.items.some((item) => item.id.includes('gem-noise')))

/* antigravity + opencode */
if (hasSqlite) {
  check('antigravity waiting', itemOf('antigravity:antigravity:ag-wait')?.status === 'waiting')
  check('antigravity busy', itemOf('antigravity:antigravity:ag-run')?.status === 'running')
  check('antigravity idle without title dropped', !itemOf('antigravity:antigravity:ag-idle'))
  check('opencode newest session', itemOf('opencode:opencode:oc-1')?.status === 'running')
  check('opencode archived excluded', !itemOf('opencode:opencode:oc-3'))
  check('opencode child excluded', !itemOf('opencode:opencode:oc-4'))
  check('antigravity jump app', itemOf('antigravity:antigravity:ag-wait')?.jump?.app === 'Antigravity')
} else {
  check('antigravity items parse without sqlite', antigravitySource.antigravityItems([{ status: 'BUSY', title: 'x' }])[0].status === 'running')
  check('opencode items parse without sqlite', opencodeSource.openCodeItems([{ id: 'a', title: 'b', time_updated: Date.now() }])[0].status === 'running')
}

/* dsh */
const dshItems = initialScan.items.filter((item) => item.source === 'dsh')
check('dsh blank session skipped', !dshItems.some((item) => item.id.includes('session-blank-0001')))
check('dsh running session', dshItems.find((item) => item.id.endsWith('session-run-0001'))?.status === 'running')
check('dsh running summary prefers draft', dshItems.find((item) => item.id.endsWith('session-run-0001'))?.summary?.includes('partial answer'))
check('dsh question waiting', dshItems.find((item) => item.id.endsWith('session-question-0001'))?.waitingKind === 'question')
check('dsh question summary', dshItems.find((item) => item.id.endsWith('session-question-0001'))?.summary === 'Approve the deployment?')
check('dsh idle summary', dshItems.find((item) => item.id.endsWith('session-idle-0001'))?.summary === 'Everything finished cleanly.')
check('dsh subagent tag', dshItems.find((item) => item.id.endsWith('session-subagent-0001'))?.statusText === 'subagent')
check('dsh subagent tag list', (dshItems.find((item) => item.id.endsWith('session-subagent-0001'))?.tags ?? []).includes('subagent'))
check('dsh jump app', dshItems[0]?.jump?.kind === 'app' && dshItems[0]?.jump?.app === 'DeepSeek Harness')
check('dsh running startedAt from open step', typeof dshItems.find((item) => item.id.endsWith('session-run-0001'))?.startedAt === 'number')
if (hasZstd) {
  check('dsh approval waiting', dshItems.find((item) => item.id.endsWith('session-approval-0001'))?.waitingKind === 'approval')
  check('dsh approval reason summary', dshItems.find((item) => item.id.endsWith('session-approval-0001'))?.summary === 'Run the release script')
  check('dsh decided approval is not waiting', dshItems.find((item) => item.id.endsWith('session-approval-cleared-0001'))?.status === 'running')
  check('dsh approval transcript path', dshItems.find((item) => item.id.endsWith('session-approval-0001'))?.transcriptPath === approvalLog)
  const duplicateItem = dshItems.find((item) => item.id.endsWith('session-duplicate-0001'))
  equal('dsh duplicate frame counts once', duplicateItem?.waitingCount, 1)
  const ttlItem = dshItems.find((item) => item.id.endsWith('session-approval-ttl-0001'))
  equal('dsh fresh approval is waiting', ttlItem?.status, 'waiting')
  const ttlLater = dshSource
    .scanDsh({ now: Date.now() + 31 * 60 * 1000, roots })
    .find((item) => item.key === 'session-approval-ttl-0001')
  equal('dsh cached approval still expires', ttlLater?.status, 'running')
  const duplicateFrame = Buffer.from(
    json({ type: 'approval/asked', seq: 9, time: 1_700_000_000_000, data: { id: 'unit-dup' } }) + '\n',
  )
  const doubled = Buffer.concat([
    zlib.zstdCompressSync(duplicateFrame),
    zlib.zstdCompressSync(duplicateFrame),
  ])
  equal('decode dedupes identical frames', dshSource.decodeZstdFrames(doubled).length, 1)
  equal('parse dedupes by seq', dshSource.parseApprovalEvents(doubled).length, 1)
  equal(
    'fold dedupes by id',
    dshSource.foldApprovalEvents([
      { type: 'approval/asked', seq: 1, data: { id: 'x' } },
      { type: 'approval/asked', seq: 2, data: { id: 'x' } },
    ]).length,
    1,
  )
} else {
  check('dsh approval skipped without zstd', true)
}

/* dsh units */
const pendingAfter = dshSource.foldApprovalEvents([
  { type: 'approval/asked', seq: 1, data: { id: 'a', toolName: 'bash' } },
  { type: 'approval/decided', seq: 2, data: { id: 'a' } },
])
equal('approval fold removes decided', pendingAfter.length, 0)
const pendingTurn = dshSource.foldApprovalEvents([
  { type: 'approval/asked', seq: 1, data: { id: 'a', toolName: 'bash' } },
  { type: 'turn/end', seq: 2, data: {} },
])
equal('approval fold clears on turn end', pendingTurn.length, 0)
const facts = dshSource.dshFactsFromProjection(
  {
    identity: { cwd: '/tmp/x', createdAt: 5 },
    rows: {
      title: { val: 't' },
      turnBoundary: { val: { openTurnStartSeq: 3, lastTurn: 2 } },
      sessionStats: { val: { steps: 4, openStep: { startTime: 9 } } },
      turnOutline: { val: { turns: [{ prompt: 'p', response: 'r' }], draft: 'd' } },
      userQuestions: { val: { questions: { active: [{ questions: [{ question: 'why' }] }] } } },
    },
  },
  { sessionId: 's1', mtimeMs: 100, now: 200 },
)
equal('dsh facts title', facts.title, 't')
equal('dsh facts openTurn', facts.openTurn, true)
equal('dsh facts question count', facts.questionCount, 1)
equal('dsh facts question text', facts.questions[0], 'why')
equal('dsh facts prefers response', facts.summaryText, 'r')
equal('dsh facts startedAt', facts.startedAt, 9)
equal('dsh facts changedAt floor', facts.changedAt, 100)

trace('source checks done')

/* ----------------------------------------------------------- custom sources */

const custom = await customSources.loadCustomSources({ dir: customDir, schemesFile: path.join(DATA, 'custom-schemes.json') })
equal('custom source count', custom.sources.length, 1)
equal('custom source id', custom.sources[0].id, 'demoapp')
check('custom symlink skipped', !custom.sources.some((source) => source.id === 'linkedapp'))
const schemesFile = JSON.parse(fs.readFileSync(path.join(DATA, 'custom-schemes.json'), 'utf8'))
equal('custom schemes written', schemesFile.schemes.join(','), 'demoapp')
const customScan = await sourcesIndex.scanSources({
  now: Date.now(),
  home: HOME,
  roots,
  sqlite: sqliteModule.querySqliteJson,
  custom: custom.sources,
})
const customItem = customScan.items.find((item) => item.source === 'demoapp')
check('custom item produced', customItem?.id === 'demoapp:session:demo-1')
check('custom item flagged', customItem?.custom === true)
check('custom source reported', customScan.reports.some((report) => report.id === 'demoapp' && report.custom === true))

trace('custom sources done')

/* ------------------------------------------------------ completion contracts */

let observed = {}
let store = {}
let step = completions.reconcileCompletions(observed, store, [{ id: 'claude:x', source: 'claude', status: 'running' }], 1_000)
const firstRunningSince = step.observed['claude:x'].runningSince
equal('running starts clock', firstRunningSince, 1_000)
step = completions.reconcileCompletions(step.observed, step.completions, [{ id: 'claude:x', source: 'claude', status: 'waiting' }], 5_000)
equal('waiting keeps original clock', step.observed['claude:x'].runningSince, firstRunningSince)
equal('waiting produces no completion', Object.keys(step.completions).length, 0)
step = completions.reconcileCompletions(step.observed, step.completions, [{ id: 'claude:x', source: 'claude', status: 'running' }], 9_000)
equal('waiting -> running keeps clock', step.observed['claude:x'].runningSince, firstRunningSince)
step = completions.reconcileCompletions(step.observed, step.completions, [{ id: 'claude:x', source: 'claude', status: 'idle' }], 12_000)
equal('idle records one completion', step.completions['claude:x'].completedAt, 12_000)
equal('idle clears running clock', step.observed['claude:x'].runningSince, null)
step = completions.reconcileCompletions(step.observed, step.completions, [{ id: 'claude:x', source: 'claude', status: 'running' }], 20_000)
equal('new turn restarts clock', step.observed['claude:x'].runningSince, 20_000)

const items = [
  { id: 'a', source: 'claude', status: 'running', changedAt: 1 },
  { id: 'b', source: 'claude', status: 'waiting', changedAt: 1 },
]
completions.applyObservedCompletions(items, { a: { completedAt: 5_000 }, b: { completedAt: 5_000 } }, 6_000, attention.REVIEW_WINDOW_MS)
equal('completion never overrides running', items[0].status, 'running')
equal('completion never overrides waiting', items[1].status, 'waiting')
const doneItem = [{ id: 'c', source: 'claude', status: 'idle', changedAt: 1 }]
completions.applyObservedCompletions(doneItem, { c: { completedAt: 5_000 } }, 6_000, attention.REVIEW_WINDOW_MS)
equal('completion overrides idle', doneItem[0].status, 'done')
equal('completion rewrite changedAt', doneItem[0].changedAt, 5_000)

/* ---------------------------------------------------------------- review/seen */

const reviewState = { items: {}, baselineAt: 100 }
check('review window accepts recent done', attention.needsReview({ id: 'x', status: 'done', changedAt: 5_000 }, reviewState, 6_000))
check('review window rejects running', !attention.needsReview({ id: 'x', status: 'running', changedAt: 5_000 }, reviewState, 6_000))
check('review window rejects old', !attention.needsReview({ id: 'x', status: 'done', changedAt: 1 }, reviewState, 6_000))
reviewState.items.x = 5_000
check('seen suppresses review', !attention.needsReview({ id: 'x', status: 'done', changedAt: 5_000 }, reviewState, 6_000))
check('newer change re-opens review', attention.needsReview({ id: 'x', status: 'done', changedAt: 6_000 }, reviewState, 7_000))

/* attention store */
const attentionStore = attention.createAttentionStore({
  reviewedFile: path.join(FIXTURE, 'attention-review.json'),
  attentionFile: path.join(FIXTURE, 'attention.json'),
})
const snoozeUntil = attention.snoozeUntilFor('30m', 1_000_000)
equal('snooze preset 30m', snoozeUntil, 1_000_000 + 30 * 60_000)
equal('snooze preset invalid', attention.snoozeUntilFor('nope', 1_000_000), undefined)
const tomorrow = new Date(attention.snoozeUntilFor('tomorrow-9', 1_000_000))
equal('tomorrow-9 hour', tomorrow.getHours(), 9)
equal('tomorrow-9 is future', tomorrow.getTime() > 1_000_000, true)
attentionStore.pin('p1')
attentionStore.pin('p2')
attentionStore.pin('p3')
const pinLimit = attentionStore.pin('p4')
equal('pin limit enforced', pinLimit.ok, false)
equal('pin limit reason', pinLimit.reason, 'pin-limit')
attentionStore.unpin('p1')
equal('unpin works', attentionStore.attentionState.pinned.length, 2)
attentionStore.snooze('s1', '2h', { id: 's1', status: 'waiting', waitingOnMe: true }, 1_000_000)
check('snooze stored', typeof attentionStore.attentionState.snoozed.s1?.until === 'number')
attentionStore.unsnooze('s1')
check('unsnooze clears', attentionStore.attentionState.snoozed.s1 === undefined)
check(
  'snooze cleared by newer activity',
  attention.snoozeClearedByActivity(
    { id: 's1', status: 'waiting', waitingOnMe: true, changedAt: 2_000 },
    { until: 9_999, setAt: 1_000, setCount: 1 },
    1_500,
  ),
)

trace('unit contracts done')

/* ------------------------------------------------------------------ settings */

const normalized = settings.normalizeSettings({ lang: 'klingon', theme: 'dark', hiddenSources: ['dsh', 'Bad Id', 'dsh', 'cursor'], view: 'nope' })
equal('settings drops bad lang', normalized.lang, 'auto')
equal('settings keeps valid theme', normalized.theme, 'dark')
equal('settings sanitizes sources', normalized.hiddenSources.join(','), 'dsh,cursor')
equal('settings drops bad view', normalized.view, 'all')

/* -------------------------------------------------------------- jump safety */

check('url allows https', jump.isAllowedJumpUrl('https://example.com/x'))
check('url allows codex thread', jump.isAllowedJumpUrl('codex://threads/abc'))
check('url rejects javascript', !jump.isAllowedJumpUrl('javascript:alert(1)'))
check('url rejects file', !jump.isAllowedJumpUrl('file:///etc/passwd'))
check('url rejects data', !jump.isAllowedJumpUrl('data:text/html,<script>'))
check('url rejects whitespace', !jump.isAllowedJumpUrl('https://example.com/a b'))
check('url allows custom scheme', jump.isAllowedJumpUrl('demoapp://threads/abc', ['demoapp']))
equal('terminal host allowlist', jump.normalizeTerminalHost('iTerm.app'), 'iTerm')
equal('vscode maps to full app name', jump.normalizeTerminalHost('vscode'), 'Visual Studio Code')
check('vscode app allowlisted', jump.APP_ALLOWLIST.has('Visual Studio Code'))
check('loopback workbench url accepted', jump.isLoopbackWorkbenchUrl('http://127.0.0.1:17325/'))
check('non-loopback workbench url rejected', !jump.isLoopbackWorkbenchUrl('http://evil.example/'))
check('loopback without trailing slash rejected', !jump.isLoopbackWorkbenchUrl('http://127.0.0.1:17325'))
check('localhost workbench url rejected', !jump.isLoopbackWorkbenchUrl('http://localhost:17325/'))
equal('terminal host rejects unknown', jump.normalizeTerminalHost('EvilTerminal'), undefined)
equal('tmux pane accepted', jump.normalizeTmuxPane('%12'), '%12')
equal('tmux pane rejects command', jump.normalizeTmuxPane('%12; rm -rf /'), undefined)
equal('tmux pane rejects bare number', jump.normalizeTmuxPane('12'), undefined)
const termJump = jump.terminalJump({ termProgram: 'ghostty', tmuxPane: '%3' })
equal('terminal jump app', termJump.app, 'Ghostty')
equal('terminal jump pane', termJump.tmuxPane, '%3')
await rejects('terminal app allowlist rejects unknown', () => jump.openJump({ kind: 'terminal', app: 'Finder' }, {}))
await rejects('app allowlist rejects unknown', () => jump.openJump({ kind: 'app', app: 'Evil.app' }, {}))
const customAppCalls = []
await jump.openJump(
  { kind: 'app', app: 'Demo App' },
  {
    customApps: ['Demo App'],
    run: async (argv) => {
      customAppCalls.push(argv)
      return { ok: true, exitCode: 0, text: '', stderr: '' }
    },
  },
)
equal('custom source app jump is allowed by the daemon', customAppCalls[0]?.join(' '), 'open -a Demo App')
await rejects('bad tmux pane rejected', () => jump.openJump({ kind: 'terminal', app: 'iTerm', tmuxPane: 'nope' }, {}))
await rejects('unsupported jump kind', () => jump.openJump({ kind: 'magic' }, {}))
const terminalCalls = []
const terminalRun = async (argv) => {
  terminalCalls.push(argv)
  return { ok: argv[0] !== 'tmux', exitCode: 0, text: '', stderr: '' }
}
await jump.openJump({ kind: 'terminal', app: 'Visual Studio Code', tmuxPane: '%7' }, { run: terminalRun })
equal('terminal selects window first', terminalCalls[0]?.join(' '), 'tmux select-window -t %7')
equal('terminal selects pane second', terminalCalls[1]?.join(' '), 'tmux select-pane -t %7')
equal('terminal activates the app last', terminalCalls[2]?.join(' '), 'open -a Visual Studio Code')
equal('tmux failure still activates app', terminalCalls.length, 3)

/* ------------------------------------------------------------- hook reporter */

const built = hookReport.buildEvent({
  source: 'claude',
  payload: { hook_event_name: 'PermissionRequest', session_id: 'hook-1', cwd: '/tmp/hook', last_assistant_message: 'Approve?' },
  env: { TERM_PROGRAM: 'iTerm.app', TMUX_PANE: '%9', ITERM_SESSION_ID: 'w0t0p0:XY' },
  at: 1_700_000_000_000,
})
equal('hook reporter state', built.state, 'waiting')
equal('hook reporter waiting kind', built.waitingKind, 'approval')
equal('hook reporter term program', built.termProgram, 'iTerm.app')
equal('hook reporter tmux pane', built.tmuxPane, '%9')
equal('hook reporter iterm id', built.itermSessionId, 'w0t0p0:XY')
const builtBad = hookReport.buildEvent({
  source: 'claude',
  payload: { hook_event_name: 'Stop', session_id: 'hook-2' },
  env: { TERM_PROGRAM: 'EvilTerminal', TMUX_PANE: '%9; reboot' },
})
equal('hook reporter drops bad host', builtBad.termProgram, undefined)
equal('hook reporter drops bad pane', builtBad.tmuxPane, undefined)
equal('hook reporter stop state', builtBad.state, 'done')

const eventsDir = path.join(DATA, 'events')
writeFile(
  path.join(eventsDir, 'claude-hook-1.json'),
  json({
    v: 1,
    source: 'claude',
    sessionId: 'hook-claude-1',
    state: 'waiting',
    at: Date.now(),
    waitingKind: 'approval',
    summary: 'Hook approval',
    cwd: '/tmp/hook-proj',
    title: 'Hook claude task',
    termProgram: 'iTerm.app',
    tmuxPane: '%12',
    itermSessionId: 'w0t0p0:AAAA',
  }),
)
writeFile(
  path.join(eventsDir, 'claude-hook-2.json'),
  json({ v: 1, source: 'claude', sessionId: 'hook-bad-host', state: 'running', at: Date.now(), termProgram: 'EvilTerminal', tmuxPane: '%1; reboot' }),
)
const loadedEvents = hooks.loadHookEvents(eventsDir, Date.now())
equal('hook events loaded', loadedEvents.length, 2)
const loadedById = new Map(loadedEvents.map((event) => [event.sessionId, event]))
equal('hook store normalizes host', loadedById.get('hook-claude-1').termProgram, 'iTerm.app')
equal('hook store keeps pane', loadedById.get('hook-claude-1').tmuxPane, '%12')
equal('hook store drops bad host', loadedById.get('hook-bad-host').termProgram, undefined)
equal('hook store drops bad pane', loadedById.get('hook-bad-host').tmuxPane, undefined)

const hookItems = []
hooks.applyHookEvents(hookItems, loadedEvents, Date.now())
const syntheticWaiting = hookItems.find((item) => item.id === 'claude:claude:hook-claude-1')
check('hook creates synthetic item', syntheticWaiting?.status === 'waiting')
check('hook attaches terminal jump', syntheticWaiting?.jump?.kind === 'terminal' && syntheticWaiting?.jump?.app === 'iTerm')
check('hook attaches tmux pane', syntheticWaiting?.jump?.tmuxPane === '%12')
const badHostItem = hookItems.find((item) => item.id === 'claude:claude:hook-bad-host')
check('hook without host keeps no jump', badHostItem?.jump === undefined)
const cursorHookItems = hooks.applyHookEvents(
  [{ id: 'cursor:cursor:c1', source: 'cursor', title: 'cursor', status: 'running', jump: { kind: 'app', app: 'Cursor' } }],
  [{ v: 1, source: 'cursor', sessionId: 'c1', state: 'running', at: Date.now(), termProgram: 'Apple_Terminal' }],
  Date.now(),
)
check('existing deep link wins over terminal jump', cursorHookItems[0].jump.app === 'Cursor')

/* real hook reporter process */
const spawned = spawnSync(process.execPath, [HOOK_REPORT, 'claude', '--deskward-hook'], {
  input: json({ hook_event_name: 'Notification', session_id: 'hook-spawn-1', message: 'Please answer' }),
  env: { ...process.env, DESKWARD_SCAN_HOME: HOME, DESKWARD_HOME: DATA, TERM_PROGRAM: 'WarpTerminal', TMUX_PANE: '%4' },
  encoding: 'utf8',
})
equal('hook reporter exit', spawned.status, 0)
const spawnedEvent = JSON.parse(fs.readFileSync(path.join(eventsDir, 'claude-hook-spawn-1.json'), 'utf8'))
equal('hook reporter writes state', spawnedEvent.state, 'waiting')
equal('hook reporter writes host', spawnedEvent.termProgram, 'WarpTerminal')
equal('hook reporter writes pane', spawnedEvent.tmuxPane, '%4')
equal('hook reporter writes kind', spawnedEvent.waitingKind, 'input')

trace('hook reporter checks done')

/* ------------------------------------------------------------------- engine */

const opened = []
const engine = engineModule.createEngine({
  home: HOME,
  dataDir: DATA,
  statusFile: path.join(DATA, 'status.json'),
  settingsFile: path.join(DATA, 'settings.json'),
  completionsFile: path.join(DATA, 'completions.json'),
  reviewedFile: path.join(DATA, 'reviewed.json'),
  attentionFile: path.join(DATA, 'attention.json'),
  actionsDir: path.join(DATA, 'actions'),
  eventsDir,
  customSourcesDir: customDir,
  openJump: async (body, options) => {
    opened.push({ body, options })
    return { ok: true, action: body.kind, target: body.app ?? body.url }
  },
})
trace('starting engine')
await engine.start()
trace('engine started')
const deskState = engine.state
check('engine scanned items', deskState.items.length >= 12, `got ${deskState.items.length}`)
equal('engine sort starts with waiting', deskState.items[0].status, 'waiting')
check('every item has lastActivityAt', deskState.items.every((item) => item.lastActivityAt === item.changedAt))
check('every item has a group', deskState.items.every((item) => item.group && typeof item.group.label === 'string'))
check('no transcript path on the claude scan item? (kept for api only)', deskState.items.some((item) => typeof item.transcriptPath === 'string'))
const runningClaude = deskState.items.find((item) => item.title === 'claude demo task')
check('claude running startedAt observed', typeof runningClaude?.startedAt === 'number')
equal('running item status', runningClaude?.status, 'running')

const statusSnapshot = JSON.parse(fs.readFileSync(path.join(DATA, 'status.json'), 'utf8'))
equal('status owner', statusSnapshot.owner, 'daemon')
check('status has webUrl after server', statusSnapshot.webUrl === undefined || typeof statusSnapshot.webUrl === 'string')
check('status omits transcriptPath', statusSnapshot.items.every((item) => item.transcriptPath === undefined))
check('status items capped', statusSnapshot.items.length <= paths.SNAPSHOT_ITEMS)
check('status stats present', typeof statusSnapshot.stats.waiting === 'number')
equal('status sources count', statusSnapshot.sources.length, 8)

const dshRunning = deskState.items.find((item) => item.title === 'DSH running demo')
check('dsh running startedAt survives engine', typeof dshRunning?.startedAt === 'number')
equal('dsh project group label', dshRunning?.group?.label, 'fixture-project')

/* completion transition: claude running -> idle becomes done + to review */
const claudeRunningFile = path.join(claudeDir, 'claude-running.jsonl')
writeFile(
  claudeRunningFile,
  [
    json({ type: 'user', sessionId: 'claude-running-1', cwd: '/tmp/claude-project', message: { role: 'user', content: [{ type: 'text', text: 'claude demo task' }] } }),
    json({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'claude completed the demo' }], stop_reason: 'end_turn' } }),
  ].join('\n') + '\n',
)
await engine.refresh('probe-transition')
const afterTransition = engine.state.items.find((item) => item.title === 'claude demo task')
equal('observed completion marks done', afterTransition?.status, 'done')
check('observed completion flagged', afterTransition?.observedCompletion === true)
check('observed completion enters review', afterTransition?.needsReview === true)
check('to review stat counts it', engine.state.stats.toReview >= 1, `got ${engine.state.stats.toReview}`)

trace('review + action regressions')

// Two reviewable items: the transitioned claude one plus a fresh hook "done".
writeHookEvent('claude-done-1.json', { sessionId: 'hook-done-1', title: 'Hook finished task' })
await engine.refresh('probe-review-1')
const reviewIds = engine.state.items.filter((item) => item.needsReview).map((item) => item.id)
check('two review items exist', reviewIds.length >= 2, `got ${reviewIds.length}`)

// markAllSeen must not clear an item the user explicitly snoozed.
const snoozeReviewId = reviewIds[0]
await engine.snooze(snoozeReviewId, '2h')
const snoozedReview = engine.state.items.find((item) => item.id === snoozeReviewId)
check('review item can be snoozed', snoozedReview?.snoozed === true && snoozedReview?.needsReview === true)
const markedCount = await engine.markAllSeen()
const reviewedAfterMark = reviewedIds()
check('mark all seen marked something', markedCount >= 1)
check('mark all seen skips the snoozed item', !reviewedAfterMark.has(snoozeReviewId))
check('snoozed review item stays reviewable', engine.state.items.find((item) => item.id === snoozeReviewId)?.needsReview === true)
equal('mark all seen clears the active review count', engine.state.stats.toReview, 0)
await engine.unsnooze(snoozeReviewId)
check('unsnoozed item is reviewable again', engine.state.items.find((item) => item.id === snoozeReviewId)?.needsReview === true)

// action: review -> seen, action: open -> daemon allowlisted jump
writeHookEvent('claude-action-review.json', { sessionId: 'hook-action-review', title: 'Action review target' })
await engine.refresh('probe-action-target')
const actionReviewItem = engine.state.items.find((item) => item.title === 'Action review target')
check('action review target exists', actionReviewItem?.needsReview === true)
writeAction('0001-review.json', { type: 'review', id: actionReviewItem.id })
writeAction('0002-open.json', { type: 'open', jump: { kind: 'url', url: 'https://example.com/action' } })
const openedBeforeActions = opened.length
await engine.refresh('probe-actions')
check('action review marked the item seen', reviewedIds().has(actionReviewItem.id))
equal('action review cleared the flag', engine.state.items.find((item) => item.id === actionReviewItem.id)?.needsReview, false)
equal('action open routed through the daemon', opened.length, openedBeforeActions + 1)
equal('action open receives the jump', opened.at(-1)?.body?.url, 'https://example.com/action')
check('action files were consumed', fs.readdirSync(path.join(DATA, 'actions')).length === 0)

// action: review-all must respect snooze as well
writeHookEvent('claude-all-1.json', { sessionId: 'hook-all-1', title: 'All seen one' })
writeHookEvent('claude-all-2.json', { sessionId: 'hook-all-2', title: 'All seen two' })
await engine.refresh('probe-all')
const allIds = ['All seen one', 'All seen two'].map((title) => engine.state.items.find((item) => item.title === title)?.id)
check('both action review targets exist', allIds.every(Boolean))
await engine.snooze(allIds[1], '2h')
await engine.refresh('probe-all-snooze')
writeAction('0003-review-all.json', { type: 'review-all' })
await engine.refresh('probe-review-all')
check('review-all marks the non-snoozed target', reviewedIds().has(allIds[0]))
check('review-all leaves the snoozed target unseen', !reviewedIds().has(allIds[1]))
equal('review-all leaves no active review', engine.state.stats.toReview, 0)

// keep one reviewable item for the HTTP review test below
writeHookEvent('claude-server-review.json', { sessionId: 'hook-server-review', title: 'Server review target' })
await engine.refresh('probe-server-review')
check('server review target exists', engine.state.stats.toReview >= 1)

trace('engine checks done')

/* ------------------------------------------------------------------- server */

trace('starting server')
const server = await serverModule.startServer(engine, {
  port: 0,
  daemonFile: path.join(DATA, 'daemon.json'),
})
const daemon = JSON.parse(fs.readFileSync(path.join(DATA, 'daemon.json'), 'utf8'))
equal('daemon pid', daemon.pid, process.pid)
equal('daemon port', daemon.port, server.port)
check('daemon url', daemon.url === `http://127.0.0.1:${server.port}/`)
check('daemon startedAt', typeof daemon.startedAt === 'number')
const daemonMode = fs.statSync(path.join(DATA, 'daemon.json')).mode & 0o777
equal('daemon.json mode 0600', daemonMode, 0o600)
check('csrf token is 48 hex chars', /^[0-9a-f]{48}$/.test(server.token))

trace('server started')
const stateResponse = await fetch(`${server.url}api/state`)
equal('api state over loopback', stateResponse.status, 200)
const apiState = await stateResponse.json()
check('api state has items', Array.isArray(apiState.items) && apiState.items.length > 0)
check('api state keeps transcriptPath', apiState.items.some((item) => typeof item.transcriptPath === 'string'))
equal('api state stats sources', apiState.stats.sources, hasSqlite ? 8 : 6)
const healthResponse = await fetch(`${server.url}api/health`)
equal('api health', healthResponse.status, 200)
const health = await healthResponse.json()
equal('api health version', health.version, '0.2.0')
check('api health pid', health.pid === process.pid)

const pageResponse = await fetch(server.url)
equal('page ok', pageResponse.status, 200)
const page = await pageResponse.text()
includes('page injects boot token', page, server.token)
includes('page keeps local css', page, '/app.css')
includes('page keeps local js', page, '/app.js')
check('page has no remote reference', !/https?:\/\//.test(page), 'found an absolute URL')
const csp = pageResponse.headers.get('content-security-policy') ?? ''
includes('csp nonce', csp, "script-src 'self' 'nonce-")
includes('csp default none', csp, "default-src 'none'")
check('csp frame-ancestors', csp.includes("frame-ancestors 'none'"))
const cssResponse = await fetch(`${server.url}app.css`)
equal('css served', cssResponse.status, 200)
check('css has no remote url', !/@import|url\(\s*['"]?https?:/i.test(await cssResponse.text()))
const jsResponse = await fetch(`${server.url}app.js`)
equal('js served', jsResponse.status, 200)
const appJs = await jsResponse.text()
check('app js has no remote url', !/https?:\/\//.test(appJs))
check('app js uses textContent only', !/innerHTML\s*=/.test(appJs))

trace('http checks starting')

function rawRequest({ method = 'GET', urlPath = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port: server.port, method, path: urlPath, headers },
      (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () =>
          resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') }),
        )
      },
    )
    request.on('error', reject)
    if (body !== undefined) request.write(json(body))
    request.end()
  })
}

const goodHost = `127.0.0.1:${server.port}`
const openBody = { kind: 'url', url: 'https://example.com/deskward' }

let rejection = await rawRequest({ method: 'POST', urlPath: '/api/open', headers: { host: goodHost, 'content-type': 'application/json' }, body: openBody })
equal('POST /api/open without token is 403', rejection.status, 403)
includes('missing token reason', rejection.text, 'forbidden')

rejection = await rawRequest({ method: 'POST', urlPath: '/api/open', headers: { host: goodHost, 'content-type': 'application/json', 'x-deskward-token': 'deadbeef' }, body: openBody })
equal('POST /api/open wrong token is 403', rejection.status, 403)
includes('wrong token reason', rejection.text, 'bad-token')

rejection = await rawRequest({ method: 'POST', urlPath: '/api/open', headers: { host: 'evil.example', 'content-type': 'application/json', 'x-deskward-token': server.token }, body: openBody })
equal('POST /api/open bad host is 403', rejection.status, 403)
includes('bad host reason', rejection.text, 'forbidden-host')

rejection = await rawRequest({ method: 'POST', urlPath: '/api/open', headers: { host: goodHost, origin: 'http://evil.example', 'content-type': 'application/json', 'x-deskward-token': server.token }, body: openBody })
equal('POST /api/open bad origin is 403', rejection.status, 403)
includes('bad origin reason', rejection.text, 'bad-origin')

rejection = await rawRequest({ method: 'POST', urlPath: '/api/settings', headers: { host: goodHost, 'content-type': 'application/json' }, body: { theme: 'dark' } })
equal('POST /api/settings without token is 403', rejection.status, 403)
rejection = await rawRequest({ method: 'POST', urlPath: '/api/review', headers: { host: goodHost, 'content-type': 'application/json' }, body: { all: true } })
equal('POST /api/review without token is 403', rejection.status, 403)
rejection = await rawRequest({ method: 'POST', urlPath: '/api/attention', headers: { host: goodHost, 'content-type': 'application/json' }, body: { id: 'x', action: 'pin' } })
equal('POST /api/attention without token is 403', rejection.status, 403)
rejection = await rawRequest({ method: 'GET', urlPath: '/api/state', headers: { host: 'evil.example' } })
equal('GET /api/state bad host is 403', rejection.status, 403)
rejection = await rawRequest({ method: 'GET', urlPath: '/api/state', headers: { host: `localhost:${server.port}` } })
equal('GET /api/state localhost host is 403', rejection.status, 403)

const writeHeaders = { host: goodHost, 'content-type': 'application/json', 'x-deskward-token': server.token }
const openedBeforeHttp = opened.length
const openedResponse = await rawRequest({ method: 'POST', urlPath: '/api/open', headers: writeHeaders, body: { kind: 'app', app: 'Cursor' } })
equal('POST /api/open with token is 200', openedResponse.status, 200)
equal('open stub called once', opened.length, openedBeforeHttp + 1)
equal('open stub receives jump', opened.at(-1).body.app, 'Cursor')

const pinResponse = await rawRequest({ method: 'POST', urlPath: '/api/attention', headers: writeHeaders, body: { id: engine.state.items[0].id, action: 'pin' } })
equal('pin over http', pinResponse.status, 200)
const settingsResponse = await rawRequest({ method: 'POST', urlPath: '/api/settings', headers: writeHeaders, body: { lang: 'zh', theme: 'dark' } })
equal('settings over http', settingsResponse.status, 200)
const savedSettings = JSON.parse(fs.readFileSync(path.join(DATA, 'settings.json'), 'utf8'))
equal('settings persisted lang', savedSettings.lang, 'zh')
equal('settings persisted theme', savedSettings.theme, 'dark')

const badEndpoint = await rawRequest({ method: 'POST', urlPath: '/api/nope', headers: writeHeaders, body: {} })
equal('unknown endpoint 404', badEndpoint.status, 404)
const badJson = await rawRequest({ method: 'POST', urlPath: '/api/open', headers: writeHeaders, body: 'not-json' })
equal('invalid json 400', badJson.status, 400)

trace('csrf checks done')

/* engine-driven review flow */
const reviewBefore = engine.state.stats.toReview
const reviewResponse = await rawRequest({ method: 'POST', urlPath: '/api/review', headers: writeHeaders, body: { all: true } })
equal('mark all seen over http', reviewResponse.status, 200)
await engine.refresh('probe-review')
equal('mark all seen clears review', engine.state.stats.toReview, 0)
check('review had something to clear', reviewBefore >= 1)

trace('review flow done')

/* daemon file removed on close */
await server.close()
check('daemon.json removed on close', !fs.existsSync(path.join(DATA, 'daemon.json')))

trace('main server closed')

/* port fallback */
let blocker
let fallback
try {
  blocker = http.createServer((_req, res) => res.end('busy'))
  blocker.listen(17325, '127.0.0.1')
  await new Promise((resolve) => blocker.once('error', resolve).once('listening', resolve))
  if (blocker.listening) {
    fallback = await serverModule.startServer(engine, {
      port: 17325,
      daemonFile: path.join(FIXTURE, 'daemon-fallback.json'),
    })
    check('busy port falls back to ephemeral', fallback.port !== 17325 && fallback.port > 0, `port ${fallback.port}`)
    check('each server gets its own token', fallback.token !== server.token)
    await fallback.close()
  } else {
    check('busy port fallback skipped (17325 unavailable)', true)
  }
} finally {
  if (blocker?.listening) await new Promise((resolve) => blocker.close(resolve))
}

trace('port fallback done')

/* ------------------------------------------------------------- engine extras */

const pinTarget = engine.state.items.find((item) => item.status === 'waiting')
if (pinTarget) {
  const pinResult = await engine.pin(pinTarget.id)
  check('engine pin works', pinResult.ok === true)
  check('pinned item marked', engine.state.items.find((item) => item.id === pinTarget.id)?.pinned === true)
  await engine.unpin(pinTarget.id)
  const snoozeResult = await engine.snooze(pinTarget.id, '30m')
  check('engine snooze works', snoozeResult.ok === true)
  const snoozedItem = engine.state.items.find((item) => item.id === pinTarget.id)
  check('snoozed item marked', snoozedItem?.snoozed === true && typeof snoozedItem?.snoozedUntil === 'number')
  await engine.unsnooze(pinTarget.id)
  check('snooze cleared', engine.state.items.find((item) => item.id === pinTarget.id)?.snoozed !== true)
}

const actionsDir = path.join(DATA, 'actions')
fs.mkdirSync(actionsDir, { recursive: true })
const openedBeforeWatch = opened.length
writeAction('watch-1.json', { type: 'open', jump: { kind: 'app', app: 'Cursor' } })
await waitFor(() => opened.length > openedBeforeWatch, 3_000)
equal('action watcher opened the target', opened.at(-1)?.body?.app, 'Cursor')
check('action file removed by watcher', fs.readdirSync(actionsDir).length === 0)

await engine.stop()

trace('engine extras done')

/* ---------------------------------------------------------------------- CLI */

const cliEnv = { ...process.env, DESKWARD_SCAN_HOME: HOME, DESKWARD_HOME: DATA }
const versionRun = spawnSync(process.execPath, [BIN, '--version'], { encoding: 'utf8', env: cliEnv })
equal('cli version', versionRun.stdout.trim(), '0.2.0')
const helpRun = spawnSync(process.execPath, [BIN, 'help'], { encoding: 'utf8', env: cliEnv })
includes('cli help start', helpRun.stdout, 'deskward start')
includes('cli help hooks', helpRun.stdout, 'deskward hooks status')
const statusRun = spawnSync(process.execPath, [BIN, 'status'], { encoding: 'utf8', env: cliEnv })
includes('cli status not running', statusRun.stdout, 'not running')
includes('cli status snapshot', statusRun.stdout, 'snapshot')

const evilData = path.join(FIXTURE, 'evil-data')
fs.mkdirSync(evilData, { recursive: true, mode: 0o700 })
writeFile(
  path.join(evilData, 'daemon.json'),
  json({ pid: process.pid, port: 9, url: 'http://evil.example/', startedAt: Date.now() }),
)
const evilOpen = spawnSync(process.execPath, [BIN, 'open'], {
  encoding: 'utf8',
  env: { ...process.env, DESKWARD_SCAN_HOME: HOME, DESKWARD_HOME: evilData },
})
equal('cli open refuses a non-loopback workbench url', evilOpen.status, 1)
includes('cli open explains the refusal', evilOpen.stderr, 'non-loopback')
check('cli open did not launch anything', !evilOpen.stdout.includes('opened'))

/* hook install / uninstall round trip (fake home only) */
const claudeSettings = path.join(HOME, '.claude', 'settings.json')
writeFile(claudeSettings, json({ hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'echo keep-me' }] }] } }, null, 2))
let run = spawnSync(process.execPath, [HOOKS, 'install', 'claude'], { encoding: 'utf8', env: cliEnv })
equal('hooks install exit', run.status, 0)
let claudeConfig = JSON.parse(fs.readFileSync(claudeSettings, 'utf8'))
const installedCommands = JSON.stringify(claudeConfig)
includes('hooks install marker', installedCommands, '--deskward-hook')
includes('hooks install preserves existing', installedCommands, 'echo keep-me')
run = spawnSync(process.execPath, [HOOKS, 'status'], { encoding: 'utf8', env: cliEnv })
includes('hooks status reports installed', run.stdout, 'claude: installed')
run = spawnSync(process.execPath, [HOOKS, 'uninstall', 'claude'], { encoding: 'utf8', env: cliEnv })
equal('hooks uninstall exit', run.status, 0)
claudeConfig = JSON.parse(fs.readFileSync(claudeSettings, 'utf8'))
const afterUninstall = JSON.stringify(claudeConfig)
check('hooks uninstall removes marker', !afterUninstall.includes('--deskward-hook'))
includes('hooks uninstall preserves existing', afterUninstall, 'echo keep-me')


/* -------------------------------------------------- launchd / capsule / docs */

trace('launchd + capsule checks')

const agentsDir = path.join(FIXTURE, 'agents')
fs.mkdirSync(agentsDir, { recursive: true })
const daemonPlist = launchdModule.buildDaemonPlist({ dataDir: DATA, port: 17325, scanHome: HOME })
const capsulePlist = launchdModule.buildCapsulePlist({ dataDir: DATA })
const daemonPlistFile = path.join(agentsDir, `${launchdModule.DAEMON_LABEL}.plist`)
const capsulePlistFile = path.join(agentsDir, `${launchdModule.CAPSULE_LABEL}.plist`)
writeFile(daemonPlistFile, daemonPlist, 0o644)
writeFile(capsulePlistFile, capsulePlist, 0o644)
equal('daemon label', launchdModule.DAEMON_LABEL, 'com.deskward.daemon')
equal('capsule label', launchdModule.CAPSULE_LABEL, 'com.deskward.capsule')
includes('daemon plist label', daemonPlist, '<string>com.deskward.daemon</string>')
includes('capsule plist label', capsulePlist, '<string>com.deskward.capsule</string>')
includes('daemon plist runs the CLI', daemonPlist, 'deskward.mjs')
includes('daemon plist keeps alive', daemonPlist, '<key>KeepAlive</key><true/>')
includes('daemon plist carries the data home', daemonPlist, DATA)
includes('daemon plist log path', daemonPlist, path.join(DATA, 'logs', 'daemon.log'))
check('capsule plist points at the binary', capsulePlist.includes(path.join(DATA, 'DeskwardCapsule')))
includes('capsule plist is a user agent', capsulePlist, '<string>Aqua</string>')
for (const [name, file] of [['daemon', daemonPlistFile], ['capsule', capsulePlistFile]]) {
  const lint = spawnSync('plutil', ['-lint', file], { encoding: 'utf8' })
  check(`plutil accepts the ${name} plist`, lint.status === 0, lint.stderr)
}

const dryAgents = path.join(FIXTURE, 'dry-agents')
const dryData = path.join(FIXTURE, 'dry-data')
const dryEnv = {
  ...process.env,
  DESKWARD_HOME: dryData,
  DESKWARD_LAUNCH_AGENTS_DIR: dryAgents,
  DESKWARD_NO_LAUNCHCTL: '1',
}
const installDry = spawnSync(process.execPath, [BIN, 'install', '--dry-run'], { encoding: 'utf8', env: dryEnv })
equal('install dry-run exit', installDry.status, 0)
includes('install dry-run is explicit', installDry.stdout, 'dry run')
check('install dry-run wrote no plist', !fs.existsSync(dryAgents))
check('install dry-run wrote no data directory', !fs.existsSync(dryData))

fs.mkdirSync(dryAgents, { recursive: true })
writeFile(daemonPlistFile.replace(agentsDir, dryAgents), daemonPlist, 0o644)
writeFile(capsulePlistFile.replace(agentsDir, dryAgents), capsulePlist, 0o644)
const uninstallDry = spawnSync(process.execPath, [BIN, 'uninstall', '--dry-run', '--purge'], {
  encoding: 'utf8',
  env: dryEnv,
})
equal('uninstall dry-run exit', uninstallDry.status, 0)
includes('uninstall dry-run lists removals', uninstallDry.stdout, 'would')
check('uninstall dry-run kept the plists', fs.existsSync(path.join(dryAgents, `${launchdModule.DAEMON_LABEL}.plist`)))

const tempData = path.join(FIXTURE, 'temp-uninstall-data')
fs.mkdirSync(tempData, { recursive: true, mode: 0o700 })
writeFile(path.join(tempData, 'status.json'), '{}')
const capsuleHome = path.join(FIXTURE, 'capsule-home')
const capsuleBuild = spawnSync('/bin/bash', [path.join(ROOT, 'helper', 'install-capsule.sh'), '--local', '--force'], {
  encoding: 'utf8',
  timeout: 120_000,
  env: { ...process.env, DESKWARD_HOME: capsuleHome, DESKWARD_VERSION: '0.2.0', DESKWARD_CAPSULE_LOCAL: '1' },
})
equal('capsule local build exit', capsuleBuild.status, 0)
const capsuleBinary = path.join(capsuleHome, 'DeskwardCapsule')
check('capsule binary installed', fs.existsSync(capsuleBinary))
check('capsule binary is executable', (fs.statSync(capsuleBinary).mode & 0o111) !== 0)
const fileType = spawnSync('file', ['-b', capsuleBinary], { encoding: 'utf8' })
includes('capsule is a Mach-O binary', fileType.stdout, 'Mach-O')
const signature = spawnSync('codesign', ['--verify', '--strict', capsuleBinary], { encoding: 'utf8' })
equal('capsule is signed', signature.status, 0)

const capsulePng = path.join(FIXTURE, 'capsule-render.png')
const render = spawnSync(capsuleBinary, ['--render-preview', capsulePng], {
  encoding: 'utf8',
  env: { ...process.env, DESKWARD_HOME: capsuleHome },
})
equal('capsule offscreen render exit', render.status, 0)
check('capsule render produced a PNG', fs.existsSync(capsulePng))
const capsulePngBytes = fs.readFileSync(capsulePng)
equal('capsule render signature', capsulePngBytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
equal('capsule render width', capsulePngBytes.readUInt32BE(16), 2400)
check('capsule render is tall enough', capsulePngBytes.readUInt32BE(20) >= 1400)
const alphaCheck = spawnSync(capsuleBinary, ['--verify-alpha', path.join(ROOT, 'assets', 'capsule.png')], {
  encoding: 'utf8',
  env: { ...process.env, DESKWARD_HOME: capsuleHome },
})
equal('committed capsule asset is fully opaque', alphaCheck.status, 0, alphaCheck.stderr)
includes('alpha verifier reports min=255', alphaCheck.stdout, 'min=255')
includes('alpha verifier reports no transparent pixels', alphaCheck.stdout, 'nonOpaque=0')

// uninstall in a fully isolated temporary launch-agents directory
writeFile(path.join(dryAgents, `${launchdModule.DAEMON_LABEL}.plist`), daemonPlist, 0o644)
writeFile(path.join(dryAgents, `${launchdModule.CAPSULE_LABEL}.plist`), capsulePlist, 0o644)
const uninstallRun = spawnSync(process.execPath, [BIN, 'uninstall', '--purge'], {
  encoding: 'utf8',
  env: { ...process.env, DESKWARD_HOME: tempData, DESKWARD_LAUNCH_AGENTS_DIR: dryAgents, DESKWARD_NO_LAUNCHCTL: '1' },
})
equal('temp uninstall exit', uninstallRun.status, 0)
check('temp uninstall removed the daemon plist', !fs.existsSync(path.join(dryAgents, `${launchdModule.DAEMON_LABEL}.plist`)))
check('temp uninstall removed the capsule plist', !fs.existsSync(path.join(dryAgents, `${launchdModule.CAPSULE_LABEL}.plist`)))
check('temp uninstall purged the data directory', !fs.existsSync(tempData))

/* package / docs / release assets */

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
for (const entry of ['bin', 'lib', 'helper', 'web', 'assets', 'README.md', 'README.zh-CN.md', 'CHANGELOG.md', 'LICENSE']) {
  check(`package files include ${entry}`, manifest.files.includes(entry))
}
check('package excludes tests', !manifest.files.includes('test') && !manifest.files.includes('scripts'))
equal('package bin mapping', manifest.bin.deskward, './bin/deskward.mjs')
const readmeEn = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')
const readmeZh = fs.readFileSync(path.join(ROOT, 'README.zh-CN.md'), 'utf8')
includes('README language switch', readmeEn, 'English | [简体中文](README.zh-CN.md)')
includes('zh README language switch', readmeZh, '[English](README.md) | 简体中文')
for (const harness of ['DSH', 'Codex', 'Antigravity', 'Claude Code', 'Cursor', 'OpenCode', 'Gemini CLI']) {
  includes(`README documents ${harness}`, readmeEn, harness)
}
includes('README links the hero', readmeEn, 'assets/hero.png')
includes('README links the capsule', readmeEn, 'assets/capsule.png')
includes('README roadmap v0.3', readmeEn, 'Approval gatekeeper')
check('CONTRIBUTING exists', fs.existsSync(path.join(ROOT, 'CONTRIBUTING.md')))
const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8')
includes('changelog version', changelog, '0.2.0')
for (const name of ['hero.png', 'capsule.png']) {
  const file = path.join(ROOT, 'assets', name)
  check(`asset exists: ${name}`, fs.existsSync(file))
  const bytes = fs.readFileSync(file)
  equal(`asset is a PNG: ${name}`, bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  check(`asset is high resolution: ${name}`, bytes.readUInt32BE(16) >= 2000 && bytes.readUInt32BE(20) >= 1400)
}
const ciWorkflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')
includes('ci runs on macOS', ciWorkflow, 'macos-latest')
includes('ci runs preflight', ciWorkflow, 'npm run preflight')
includes('ci typechecks swift', ciWorkflow, 'swiftc -swift-version 5 -typecheck')
const releaseWorkflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8')
for (const fragment of ['arm64-apple-macos13.0', 'x86_64-apple-macos13.0', 'lipo -create', 'SHA256SUMS.txt', 'codesign --force --sign -']) {
  includes(`release workflow has ${fragment}`, releaseWorkflow, fragment)
}
includes('package repository points at the real repo', manifest.repository.url, 'jchen0102/deskward')
includes('package homepage points at the real repo', manifest.homepage, 'jchen0102/deskward')
const installScript = fs.readFileSync(path.join(ROOT, 'helper', 'install-capsule.sh'), 'utf8')
includes('capsule installer default repo', installScript, 'DESKWARD_REPO:-jchen0102/deskward')
includes('capsule installer signs ad-hoc', installScript, 'ad-hoc signed prebuilt')
const contributing = fs.readFileSync(path.join(ROOT, 'CONTRIBUTING.md'), 'utf8')
includes('CONTRIBUTING points at the real repo', contributing, 'jchen0102/deskward')
includes('README points at the real repo', readmeEn, 'jchen0102/deskward')
includes('zh README points at the real repo', readmeZh, 'jchen0102/deskward')
check('README no placeholder repo', !readmeEn.includes(['deskward', 'deskward'].join('/')))
check('zh README no placeholder repo', !readmeZh.includes(['deskward', 'deskward'].join('/')))
check('package no placeholder repo', !JSON.stringify(manifest).includes(['deskward', 'deskward'].join('/')))
const capsuleSource = fs.readFileSync(path.join(ROOT, 'helper', 'DeskwardCapsule.swift'), 'utf8')
check('capsule preview no longer calls cacheDisplay', !capsuleSource.includes('view.cacheDisplay('))
includes('capsule preview disables font smoothing', capsuleSource, 'setAllowsFontSmoothing(false)')
includes('capsule preview disables smooth fonts', capsuleSource, 'setShouldSmoothFonts(false)')
includes('capsule preview sets pill appearance', capsuleSource, 'pill.appearance = appearance')
includes('capsule preview sets card appearance', capsuleSource, 'card.appearance = appearance')
includes('capsule forwards private app jumps', capsuleSource, 'writeAction(["type": "open", "jump": ["kind": "app", "app": app]])')
for (const literal of ['等我', '待 review', '执行中', '全部已看', '追溯已做完 → 工作台', '离线']) {
  includes(`capsule has zh string ${literal}`, capsuleSource, literal)
}
for (const literal of ['Waiting', 'Review', 'Running', 'Mark all seen', 'History → Desk', 'Offline']) {
  includes(`capsule has en string ${literal}`, capsuleSource, literal)
}

trace('cli checks done')

/* ------------------------------------------------------- sensitive-word audit */

const forbidden = [
  ['kai', 'shou'].join(''),
  '快' + '手',
  ['jia', 'ochen'].join(''),
  ['my', 'flick', 'er'].join(''),
  ['dsh', 'inbox'].join('-'),
  ['local', 'desk'].join(''),
  ['my', 'desk'].join(''),
  ['ks', '://'].join(''),
]
const SKIP_DIRS = new Set(['.git', 'node_modules', 'tmp', 'coverage'])
function walkFiles(dir, found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, found)
    else if (entry.isFile()) found.push(full)
  }
  return found
}
const audited = walkFiles(ROOT)
let sensitiveHits = 0
for (const file of audited) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    continue
  }
  const lower = text.toLowerCase()
  for (const word of forbidden) {
    if (lower.includes(word.toLowerCase())) {
      sensitiveHits += 1
      failures.push(`sensitive word in ${path.relative(ROOT, file)}`)
    }
  }
  if (text.includes('/' + 'Users' + '/')) {
    sensitiveHits += 1
    failures.push(`absolute user path in ${path.relative(ROOT, file)}`)
  }
  // Case-sensitive: the old owner/name placeholder must never come back, while
  // the legitimate "<data>/deskward/DeskwardCapsule" path must not trip it.
  if (text.includes(['deskward', 'deskward'].join('/'))) {
    sensitiveHits += 1
    failures.push(`placeholder repository in ${path.relative(ROOT, file)}`)
  }
}
equal('no sensitive words or absolute user paths', sensitiveHits, 0)
check('audit covered the project', audited.length >= 20, `only ${audited.length} files`)

trace('audit done')

/* --------------------------------------------------------------- web assets */

for (const name of ['index.html', 'app.css', 'app.js']) {
  const text = fs.readFileSync(path.join(ROOT, 'web', name), 'utf8')
  check(`web/${name} has no external URL`, !/https?:\/\//.test(text))
  check(`web/${name} has no external font/import`, !/@import|fonts\.googleapis/.test(text))
}
const html = fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8')
includes('html has boot marker', html, '/*__DESKWARD_BOOT__*/null')
includes('html has nonce marker', html, '__DESKWARD_NONCE__')
const rendered = serverModule.renderIndex(html, { token: 'a'.repeat(48), port: 17325, version: '0.2.0' })
includes('render injects token', rendered.page, 'a'.repeat(48))
check('render removes nonce marker', !rendered.page.includes('__DESKWARD_NONCE__'))
check('render removes boot marker', !rendered.page.includes('/*__DESKWARD_BOOT__*/null'))
check('render nonce is unique', rendered.nonce.length > 10)

const authUnit = serverModule.authorizeWrite(
  { headers: { host: '127.0.0.1:9', 'x-deskward-token': 'abc' } },
  { port: 9, token: 'abc' },
)
check('authorizeWrite accepts matching host/token', authUnit.ok === true)
equal(
  'authorizeWrite rejects missing token',
  serverModule.authorizeWrite({ headers: { host: '127.0.0.1:9' } }, { port: 9, token: 'abc' }).reason,
  'bad-token',
)
equal(
  'authorizeWrite rejects short token',
  serverModule.authorizeWrite({ headers: { host: '127.0.0.1:9', 'x-deskward-token': 'ab' } }, { port: 9, token: 'abc' }).reason,
  'bad-token',
)

trace('web asset checks done')

/* ---------------------------------------------------------------- isolation */

check('status json written under DESKWARD_HOME', fs.existsSync(path.join(DATA, 'status.json')))
check('no data directory created in fake home', !fs.existsSync(path.join(HOME, 'Library', 'Application Support', 'deskward')))
equal('DATA_DIR equals DESKWARD_HOME', paths.DATA_DIR, DATA)
check('sources do not write into agent home', !fs.existsSync(path.join(HOME, '.dsh', 'storages', 'session_projcache', 'sessions', 'deskward')))

/* -------------------------------------------------------------------- report */

const total = passed + failures.length
console.log(`\ndeskward probe: ${passed}/${total} checks passed`)
if (failures.length > 0) {
  console.error('\nfailures:')
  for (const failure of failures) console.error(`  ✗ ${failure}`)
}
if (!process.env.DESKWARD_KEEP_FIXTURE) {
  try {
    fs.rmSync(FIXTURE, { recursive: true, force: true })
  } catch {}
}
process.exitCode = failures.length === 0 ? 0 : 1
