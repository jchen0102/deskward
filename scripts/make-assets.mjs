#!/usr/bin/env node
/**
 * Build the two real component assets:
 *
 *   assets/hero.png    headless Chrome rendering the actual web/ workbench (2x)
 *   assets/capsule.png the real Swift PillView + CardView rendered offscreen (2x)
 *
 * All content is fictional demo data written into a temporary home; nothing from
 * the machine's real agent state is read or captured.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createEngine } from '../lib/engine.js'
import { startServer } from '../lib/server.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'deskward-assets-'))
const HOME = path.join(WORK, 'home')
const DATA = path.join(WORK, 'data')
// Avoid a literal absolute user path in the repository while still showing a
// realistic macOS path in the rendered demo.
const USERS_ROOT = path.join(path.sep, 'Users', 'example', 'work')

function write(file, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content, { mode })
}

function at(minutesAgo = 0) {
  return Date.now() - minutesAgo * 60_000
}

/* ------------------------------------------------------------ demo fixtures */

function buildDemo() {
  fs.mkdirSync(DATA, { recursive: true, mode: 0o700 })
  write(
    path.join(DATA, 'reviewed.json'),
    JSON.stringify({ items: {}, baselineAt: 0 }),
  )
  write(
    path.join(DATA, 'settings.json'),
    JSON.stringify({ version: 1, lang: 'en', theme: 'light', hiddenSources: [], view: 'all' }),
  )

  // DSH projection cache — only the rows the source actually reads.
  const projections = path.join(HOME, '.dsh', 'storages', 'session_projcache', 'sessions')
  const projection = (title, cwd, options = {}) => ({
    version: 7,
    record: {
      identity: { formatVersion: 4, createdAt: at(120), cwd },
      rows: {
        title: { ver: 1, seq: 5, val: title },
        sessionListMetadata: { ver: 1, seq: 5, val: { blank: false, lastPromptAt: at(120) } },
        turnBoundary: { ver: 2, seq: 5, val: { openTurnStartSeq: options.open ? 5 : null, lastTurn: 1 } },
        sessionStats: {
          ver: 1,
          seq: 5,
          val: {
            steps: 12,
            openStep: options.open ? { turn: 1, step: 9, startTime: at(9) } : null,
            pendingCalls: {},
          },
        },
        turnOutline: {
          ver: 2,
          seq: 5,
          val: {
            turns: [{ turn: 1, seq: 5, prompt: options.prompt ?? title, response: options.response ?? '' }],
            draft: options.draft ?? '',
          },
        },
        userQuestions: {
          ver: 2,
          seq: 5,
          val: {
            questions: {
              active: (options.questions ?? []).map((text, index) => ({ callId: `q-${index}`, questions: [{ question: text }] })),
              settled: [],
            },
          },
        },
        modelSelection: { ver: 2, seq: 5, val: { lastUsed: { provider: 'deepseek-account', model: 'deepseek-flash' } } },
        agentPreset: { ver: 1, seq: 5, val: 'standard' },
        timeContext: { ver: 1, seq: 5, val: { lastMessageTime: options.last ?? at(1) } },
      },
    },
  })
  write(
    path.join(projections, 'session-release.json'),
    JSON.stringify(
      projection('Draft the release checklist', path.join(USERS_ROOT, 'deskward'), {
        open: true,
        draft: 'Validating the CI matrix and the release signing step…',
      }),
    ),
  )
  const loginFile = path.join(projections, 'session-login.json')
  write(
    loginFile,
    JSON.stringify(
      projection('Investigate flaky login retry test', path.join(USERS_ROOT, 'web-dashboard'), {
        open: true,
        questions: ['Should the retry cap stay at 3 attempts?'],
        last: at(2),
      }),
    ),
  )
  const loginSeconds = at(6) / 1000
  fs.utimesSync(loginFile, loginSeconds, loginSeconds)
  write(
    path.join(projections, 'session-settings.json'),
    JSON.stringify(
      projection('Port settings drawer to the new shell', path.join(USERS_ROOT, 'web-dashboard'), {
        open: false,
        response: 'Port complete: all 41 component tests pass and the drawer is keyboard reachable.',
        last: at(12),
      }),
    ),
  )

  // Hook events power the waiting / review rows.
  const events = path.join(DATA, 'events')
  const hook = (name, payload) => write(path.join(events, name), JSON.stringify({ v: 1, at: at(1), ...payload }))
  hook('claude-approval.json', {
    source: 'claude',
    sessionId: 'demo-approval',
    state: 'waiting',
    waitingKind: 'approval',
    title: 'Approve the fixture upgrade for the billing suite',
    summary: 'Permission requested to install a local test dependency',
    cwd: path.join(USERS_ROOT, 'billing-api'),
    termProgram: 'iTerm.app',
    tmuxPane: '%12',
    at: at(1),
  })
  hook('codex-coverage.json', {
    source: 'codex',
    sessionId: 'demo-coverage',
    state: 'done',
    title: 'Raise billing module coverage above 85%',
    summary: 'Coverage report generated at 87.4% for the billing module',
    cwd: path.join(USERS_ROOT, 'billing-api'),
    at: at(4),
  })
  hook('gemini-parser.json', {
    source: 'gemini',
    sessionId: 'demo-parser',
    state: 'done',
    title: 'Parser bumped, changelog updated',
    summary: 'Tests green after the 2.17.0 dependency bump',
    cwd: path.join(USERS_ROOT, 'parser'),
    at: at(7),
  })
  hook('claude-migration.json', {
    source: 'claude',
    sessionId: 'demo-migration',
    state: 'done',
    title: 'Write migration notes for the parser loader',
    summary: 'Notes drafted; links checked and examples run',
    cwd: path.join(USERS_ROOT, 'parser'),
    at: at(11),
  })

  // Claude Code idle session.
  const claude = path.join(HOME, '.claude', 'projects', '-Users-example-work-cli')
  const claudeFile = path.join(claude, 'session.jsonl')
  write(
    claudeFile,
    [
      JSON.stringify({
        type: 'user',
        sessionId: 'demo-cli',
        cwd: path.join(USERS_ROOT, 'cli'),
        message: { role: 'user', content: [{ type: 'text', text: 'Refactor the config loader to accept env overrides' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Config loader refactored; 34 unit tests pass and the docs are updated.' }],
          stop_reason: 'end_turn',
        },
      }),
    ].join('\n') + '\n',
  )
  const claudeSeconds = at(25) / 1000
  fs.utimesSync(claudeFile, claudeSeconds, claudeSeconds)

  // Cursor idle session (agent transcript only).
  const cursor = path.join(HOME, '.cursor', 'projects', 'demo-project', 'agent-transcripts', 'cursor-demo')
  write(
    path.join(cursor, 'transcript.jsonl'),
    [
      JSON.stringify({ sessionId: 'demo-cursor', cwd: path.join(USERS_ROOT, 'design-system'), role: 'user', content: 'Normalize the icon sizing scale' }),
      JSON.stringify({ role: 'assistant', content: 'Icon scale normalized to a 4px grid across 62 components.' }),
    ].join('\n') + '\n',
  )
  const cursorSeconds = at(40) / 1000
  fs.utimesSync(path.join(cursor, 'transcript.jsonl'), cursorSeconds, cursorSeconds)

  // Gemini CLI idle chat.
  const gemini = path.join(HOME, '.gemini', 'tmp', 'demo-project', 'chats')
  write(
    path.join(gemini, 'chat.json'),
    JSON.stringify({
      sessionId: 'demo-gemini',
      projectPath: path.join(USERS_ROOT, 'docs-site'),
      messages: [
        { role: 'user', content: [{ text: 'Audit the docs site for stale CLI examples' }] },
        { role: 'model', content: [{ text: 'Found 6 stale examples; patch prepared for review.' }] },
      ],
    }),
  )
  const geminiSeconds = at(55) / 1000
  fs.utimesSync(path.join(gemini, 'chat.json'), geminiSeconds, geminiSeconds)
}

/* --------------------------------------------------------------- screenshot */

function chromePath() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ].filter(Boolean)
  return candidates.find((candidate) => fs.existsSync(candidate))
}

async function renderHero() {
  const chrome = chromePath()
  if (!chrome) throw new Error('chrome not found; set CHROME_PATH')
  const engine = createEngine({ home: HOME, dataDir: DATA, intervalMs: 60_000 })
  await engine.start()
  const server = await startServer(engine, { port: 0 })
  engine.setWebUrl(server.url)
  await engine.refresh('assets')
  console.log(`deskward: hero fixture serving at ${server.url}`)
  try {
    const output = path.join(ROOT, 'assets', 'hero.png')
    fs.mkdirSync(path.dirname(output), { recursive: true })
    await new Promise((resolve, reject) => {
      // Async on purpose: the HTTP server lives in this process, so a blocking
      // execFileSync would deadlock the page load.
      const child = spawn(
        chrome,
        [
          '--headless=new',
          '--no-sandbox',
          '--disable-gpu',
          '--disable-dev-shm-usage',
          '--hide-scrollbars',
          '--no-first-run',
          '--no-default-browser-check',
          `--user-data-dir=${path.join(WORK, 'chrome')}`,
          '--force-device-scale-factor=2',
          '--window-size=1200,1420',
          '--virtual-time-budget=7000',
          `--screenshot=${output}`,
          server.url,
        ],
        { stdio: 'inherit' },
      )
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error('chrome screenshot timed out'))
      }, 45_000)
      child.on('exit', (code) => {
        clearTimeout(timer)
        if (code === 0 && fs.existsSync(output)) resolve()
        else reject(new Error(`chrome exited with ${code}`))
      })
      child.on('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
    console.log(`deskward: hero written to ${output}`)
  } finally {
    await server.close()
    await engine.stop()
  }
}

/* ------------------------------------------------------------------ capsule */

function renderCapsule() {
  const capsuleHome = path.join(WORK, 'capsule')
  execFileSync('/bin/bash', [path.join(ROOT, 'helper', 'install-capsule.sh'), '--local', '--force'], {
    stdio: 'inherit',
    env: { ...process.env, DESKWARD_HOME: capsuleHome, DESKWARD_VERSION: VERSION, DESKWARD_CAPSULE_LOCAL: '1' },
  })
  const binary = path.join(capsuleHome, 'DeskwardCapsule')
  const output = path.join(ROOT, 'assets', 'capsule.png')
  fs.mkdirSync(path.dirname(output), { recursive: true })
  execFileSync(binary, ['--render-preview', output], { stdio: 'inherit' })
  console.log(`deskward: capsule written to ${output}`)
}

/* --------------------------------------------------------------------- main */

function pngSize(file) {
  const buffer = fs.readFileSync(file)
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error(`${file} is not a PNG`)
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

async function main() {
  buildDemo()
  await renderHero()
  renderCapsule()
  for (const name of ['hero.png', 'capsule.png']) {
    const file = path.join(ROOT, 'assets', name)
    const size = pngSize(file)
    console.log(`deskward: assets/${name} ${size.width}×${size.height}`)
  }
}

main()
  .catch((error) => {
    console.error(`deskward: assets failed: ${error?.stack ?? error}`)
    process.exitCode = 1
  })
  .finally(() => {
    if (!process.env.DESKWARD_KEEP_ASSETS) {
      try {
        fs.rmSync(WORK, { recursive: true, force: true })
      } catch {}
    }
  })
