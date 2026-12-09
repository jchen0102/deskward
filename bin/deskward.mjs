#!/usr/bin/env node
/**
 * deskward CLI.
 *
 *   deskward install    load the daemon (and capsule) as user LaunchAgents
 *   deskward start      run the daemon + workbench in the foreground
 *   deskward stop       unload the LaunchAgents
 *   deskward restart    reload the LaunchAgents
 *   deskward status     show what the desk sees right now
 *   deskward open       open the workbench in the default browser
 *   deskward uninstall  unload and remove agents (+ capsule, data on --purge)
 *   deskward hooks      status | install | uninstall terminal hooks
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createEngine } from '../lib/engine.js'
import { startServer } from '../lib/server.js'
import { DAEMON_FILE, DATA_DIR, SCAN_HOME, STATUS_FILE } from '../lib/paths.js'
import { readJson, runAllowlisted } from '../lib/util.js'
import { isLoopbackWorkbenchUrl } from '../lib/jump.js'
import { startMcpServer } from '../lib/mcp.js'
import {
  CAPSULE_LABEL,
  DAEMON_LABEL,
  buildCapsulePlist,
  buildDaemonPlist,
  capsuleBinaryPath,
  capsulePlistPath,
  daemonPlistPath,
  ensureDataDirs,
  isLoaded,
  launchAgentsDir,
  loadAgent,
  bootout,
  runCapsuleInstaller,
  waitForDaemon,
  writePlist,
} from '../lib/launchd.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const HELPERS = path.join(HERE, '..', 'helper', 'hooks.mjs')
const VERSION = readJson(path.join(HERE, '..', 'package.json'), { version: '0.0.0' }).version

function usage() {
  return `deskward v${VERSION}

Usage:
  deskward install [--no-capsule] [--port <port>] [--local-capsule] [--dry-run]
                                   install and start the background daemon
  deskward start [--port <port>]   run the daemon + workbench in the foreground
  deskward stop [--dry-run]        unload the daemon and capsule LaunchAgents
  deskward restart [--dry-run]     reload the LaunchAgents
  deskward status                  show what the desk sees right now
  deskward open                    open the workbench in your browser
  deskward uninstall [--purge] [--dry-run]
                                   remove the agents and capsule binary
  deskward hooks status            inspect installed terminal hooks
  deskward hooks install <name>    install a hook (claude|codex|cursor)
  deskward hooks uninstall <name>  remove a hook (claude|codex|cursor|all)
  deskward mcp                     speak MCP over stdio (local, no network)
  deskward help | --version

Everything runs locally. Reads only local agent state, binds 127.0.0.1, and
never phones home.`
}

function parseFlags(args) {
  const flags = { rest: [] }
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (argument === '--no-capsule') flags.noCapsule = true
    else if (argument === '--dry-run') flags.dryRun = true
    else if (argument === '--purge') flags.purge = true
    else if (argument === '--local-capsule') flags.localCapsule = true
    else if (argument === '--port' || argument === '-p') {
      const value = Number(args[index + 1])
      if (Number.isInteger(value) && value >= 1024 && value <= 65535) flags.port = value
      index += 1
    } else flags.rest.push(argument)
  }
  return flags
}

async function fetchJson(url, timeoutMs = 1_500) {
  const response = await fetch(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json()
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

function pad(label) {
  return label.padEnd(9)
}

function renderState(state, { pid, url }) {
  const stats = state.stats ?? {}
  const lines = []
  lines.push(`deskward v${VERSION}`)
  lines.push(`${pad('daemon')} running · pid ${pid} · ${url}`)
  lines.push(`${pad('home')} ${SCAN_HOME}`)
  lines.push(`${pad('data')} ${DATA_DIR}`)
  const agent = `${fs.existsSync(daemonPlistPath()) ? 'installed' : 'not installed'} · capsule ${
    fs.existsSync(capsulePlistPath()) ? 'installed' : 'not installed'
  }`
  lines.push(`${pad('agents')} daemon ${agent}`)
  const age =
    typeof state.updatedAt === 'number' ? Math.max(0, Math.round((Date.now() - state.updatedAt) / 1000)) : undefined
  lines.push(`${pad('scanned')} ${age === undefined ? 'never' : `${age}s ago`} · ${state.scanMs ?? 0}ms`)
  lines.push(
    `${pad('desk')} waiting ${stats.waiting ?? 0} · alerts ${stats.alerts ?? 0} · executing ${
      stats.executing ?? 0
    } · to review ${stats.toReview ?? 0} · sources ${stats.sources ?? 0}/${stats.sourcesTotal ?? 0}`,
  )
  const items = Array.isArray(state.items) ? state.items : []
  const waiting = items.filter((item) => item.waitingOnMe || item.status === 'waiting').slice(0, 8)
  const review = items.filter((item) => item.needsReview).slice(0, 8)
  const running = items.filter((item) => item.status === 'running').slice(0, 8)
  const alerts = Array.isArray(state.alerts) ? state.alerts.slice(0, 8) : []
  const section = (title, list) => {
    if (list.length === 0) return
    lines.push('')
    lines.push(title)
    for (const item of list) {
      const source = state.sources?.find((entry) => entry.id === item.source)?.label ?? item.source
      lines.push(`  · ${source} · ${item.title}`)
    }
  }
  section('waiting on you', waiting)
  if (alerts.length > 0) {
    lines.push('')
    lines.push('anomalies')
    for (const alert of alerts) {
      lines.push(`  ! ${alert.detail ?? alert.title} · ${alert.source ?? ''}`)
    }
  }
  section('to review', review)
  section('executing', running)
  if (items.length === 0) {
    lines.push('')
    lines.push('  nothing yet — start a session in one of your coding agents')
  }
  lines.push('')
  lines.push(`${pad('web')} ${url}`)
  return lines.join('\n')
}

async function commandStart(args) {
  const flags = parseFlags(args)
  const engine = createEngine()
  await engine.start()
  const server = await startServer(engine, flags.port === undefined ? {} : { port: flags.port })
  engine.setWebUrl(server.url)
  await engine.refresh('bootstrap')

  console.log(`deskward v${VERSION}`)
  console.log(`  web      ${server.url}`)
  console.log(`  home     ${SCAN_HOME}`)
  console.log(`  data     ${DATA_DIR}`)
  console.log(`  bound    127.0.0.1:${server.port} (local only, no network exposure)`)
  console.log('  stop     Ctrl+C')

  let stopping = false
  const shutdown = async (signal) => {
    if (stopping) return
    stopping = true
    console.log(`\ndeskward: stopping (${signal})`)
    try {
      await engine.stop()
    } catch {}
    try {
      await server.close()
    } catch {}
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('uncaughtException', (error) => {
    console.error('deskward: uncaught', error?.message ?? error)
    void shutdown('uncaughtException')
  })
}

async function commandInstall(args) {
  const flags = parseFlags(args)
  if (process.platform !== 'darwin') {
    console.error('deskward: install requires macOS (LaunchAgents)')
    process.exitCode = 1
    return
  }
  const agentsDir = launchAgentsDir()
  const daemonPath = daemonPlistPath(agentsDir)
  const capsulePath = capsulePlistPath(agentsDir)
  const scanHome = process.env.DESKWARD_SCAN_HOME || undefined
  const daemonXml = buildDaemonPlist({ dataDir: DATA_DIR, port: flags.port, scanHome })
  const capsuleXml = buildCapsulePlist({ dataDir: DATA_DIR, scanHome })

  if (flags.dryRun) {
    console.log(`deskward v${VERSION} · install (dry run)`)
    console.log(`${pad('data')} ${DATA_DIR}`)
    console.log(`${pad('agents')} ${agentsDir}`)
    console.log(`${pad('daemon')} would write ${daemonPath}`)
    console.log(`${pad('daemon')} would load ${DAEMON_LABEL}`)
    if (flags.noCapsule) {
      console.log(`${pad('capsule')} skipped (--no-capsule)`)
    } else {
      console.log(`${pad('capsule')} would install ${capsuleBinaryPath(DATA_DIR)}`)
      console.log(`${pad('capsule')} would write ${capsulePath}`)
      console.log(`${pad('capsule')} would load ${CAPSULE_LABEL}`)
    }
    return
  }

  if (fs.existsSync(DAEMON_FILE)) {
    const existing = readJson(DAEMON_FILE, undefined)
    if (existing && pidAlive(existing.pid)) {
      console.error(
        `deskward: a daemon is already running (pid ${existing.pid}); stop it first (Ctrl+C in the foreground, or \`deskward stop\`)`,
      )
      process.exitCode = 1
      return
    }
    try {
      fs.unlinkSync(DAEMON_FILE)
    } catch {}
  }

  ensureDataDirs(DATA_DIR)
  writePlist(daemonPath, daemonXml)
  const daemonResult = await loadAgent(DAEMON_LABEL, daemonPath)
  if (!daemonResult.ok) {
    console.error(`deskward: failed to load ${DAEMON_LABEL}: ${daemonResult.stderr || daemonResult.stdout}`)
    process.exitCode = 1
    return
  }
  console.log(`deskward: daemon agent loaded (${DAEMON_LABEL})`)

  const daemon = await waitForDaemon(DAEMON_FILE, 8_000)
  if (daemon) console.log(`${pad('web')} ${daemon.url}`)
  else console.log(`${pad('web')} starting… (see ${path.join(DATA_DIR, 'logs', 'daemon.error.log')})`)

  if (flags.noCapsule) {
    if (fs.existsSync(capsulePath)) {
      await bootout(CAPSULE_LABEL)
      console.log(`deskward: capsule agent unloaded (--no-capsule); its plist stays for a later install`)
    }
  } else {
    const code = await runCapsuleInstaller({
      dataDir: DATA_DIR,
      local: flags.localCapsule,
      version: VERSION,
    })
    if (code !== 0) {
      console.error('deskward: capsule install failed; the daemon is still running')
    } else {
      writePlist(capsulePath, capsuleXml)
      const capsuleResult = await loadAgent(CAPSULE_LABEL, capsulePath)
      if (capsuleResult.ok) console.log(`deskward: capsule agent loaded (${CAPSULE_LABEL})`)
      else console.error(`deskward: failed to load ${CAPSULE_LABEL}: ${capsuleResult.stderr || capsuleResult.stdout}`)
    }
  }
  console.log(`deskward: installed. \`deskward status\` for state, \`deskward uninstall\` to remove.`)
}

async function commandStop(args) {
  const flags = parseFlags(args)
  const loaded = { daemon: await isLoaded(DAEMON_LABEL), capsule: await isLoaded(CAPSULE_LABEL) }
  if (flags.dryRun) {
    console.log('deskward: stop (dry run)')
    console.log(`${pad('daemon')} ${loaded.daemon ? 'loaded' : 'not loaded'} · would unload ${DAEMON_LABEL}`)
    console.log(`${pad('capsule')} ${loaded.capsule ? 'loaded' : 'not loaded'} · would unload ${CAPSULE_LABEL}`)
    return
  }
  const stoppedCapsule = await bootout(CAPSULE_LABEL)
  const stoppedDaemon = await bootout(DAEMON_LABEL)
  if (!stoppedDaemon || !stoppedCapsule) {
    const still = [!stoppedDaemon ? 'daemon' : '', !stoppedCapsule ? 'capsule' : ''].filter(Boolean).join(' + ')
    console.error(`deskward: could not unload ${still}; try \`deskward restart\` then \`deskward stop\``)
    process.exitCode = 1
    return
  }
  console.log(`deskward: stopped (${DAEMON_LABEL}, ${CAPSULE_LABEL}); plists kept for restart`)
}

async function commandRestart(args) {
  const flags = parseFlags(args)
  const daemonPath = daemonPlistPath()
  if (!fs.existsSync(daemonPath)) {
    console.error('deskward: not installed — run `deskward install` first')
    process.exitCode = 1
    return
  }
  if (flags.dryRun) {
    console.log('deskward: restart (dry run)')
    console.log(`${pad('daemon')} would reload ${DAEMON_LABEL}`)
    if (fs.existsSync(capsulePlistPath())) console.log(`${pad('capsule')} would reload ${CAPSULE_LABEL}`)
    return
  }
  const daemonResult = await loadAgent(DAEMON_LABEL, daemonPath)
  if (!daemonResult.ok) {
    console.error(`deskward: failed to restart ${DAEMON_LABEL}: ${daemonResult.stderr || daemonResult.stdout}`)
    process.exitCode = 1
    return
  }
  if (fs.existsSync(capsulePlistPath())) {
    await loadAgent(CAPSULE_LABEL, capsulePlistPath())
  }
  const daemon = await waitForDaemon(DAEMON_FILE, 8_000)
  console.log(`deskward: restarted${daemon ? ` · ${daemon.url}` : ''}`)
}

async function commandStatus() {
  const daemon = readJson(DAEMON_FILE, undefined)
  if (daemon && pidAlive(daemon.pid)) {
    try {
      const state = await fetchJson(`${daemon.url}api/state`)
      console.log(renderState(state, daemon))
      return
    } catch (error) {
      console.log(`deskward v${VERSION}`)
      console.log(
        `${pad('daemon')} pid ${daemon.pid} is alive but the workbench did not answer (${String(error?.message ?? error)})`,
      )
      console.log(`${pad('web')} ${daemon.url}`)
      return
    }
  }
  const snapshot = readJson(STATUS_FILE, undefined)
  console.log(`deskward v${VERSION}`)
  console.log(`${pad('daemon')} not running`)
  console.log(
    `${pad('agents')} daemon ${fs.existsSync(daemonPlistPath()) ? 'installed' : 'not installed'} · capsule ${
      fs.existsSync(capsulePlistPath()) ? 'installed' : 'not installed'
    }`,
  )
  if (snapshot) {
    const age =
      typeof snapshot.updatedAt === 'number' ? Math.round((Date.now() - snapshot.updatedAt) / 1000) : undefined
    console.log(`${pad('snapshot')} ${age === undefined ? 'unknown age' : `${age}s old`} · ${snapshot.items?.length ?? 0} items`)
    console.log(
      `${pad('desk')} waiting ${snapshot.stats?.waiting ?? 0} · executing ${snapshot.stats?.executing ?? 0} · to review ${
        snapshot.stats?.toReview ?? 0
      }`,
    )
  } else {
    console.log(`${pad('snapshot')} none yet — run \`deskward start\` or \`deskward install\``)
  }
}

async function commandOpen() {
  const daemon = readJson(DAEMON_FILE, undefined)
  if (!daemon || !pidAlive(daemon.pid)) {
    console.error('deskward: no running daemon — run `deskward start` first')
    process.exitCode = 1
    return
  }
  if (!isLoopbackWorkbenchUrl(daemon.url)) {
    console.error('deskward: refusing to open a non-loopback workbench URL')
    process.exitCode = 1
    return
  }
  const result = await runAllowlisted(['open', daemon.url])
  if (!result.ok) {
    console.error(`deskward: could not open ${daemon.url}: ${result.stderr || result.error}`)
    process.exitCode = 1
    return
  }
  console.log(`deskward: opened ${daemon.url}`)
}

async function commandUninstall(args) {
  const flags = parseFlags(args)
  const agentsDir = launchAgentsDir()
  const files = [daemonPlistPath(agentsDir), capsulePlistPath(agentsDir), capsuleBinaryPath(DATA_DIR)]
  const existing = files.filter((file) => fs.existsSync(file))
  if (flags.dryRun) {
    console.log('deskward: uninstall (dry run)')
    console.log(`${pad('agents')} would unload ${DAEMON_LABEL} and ${CAPSULE_LABEL}`)
    for (const file of existing) console.log(`${pad('remove')} ${file}`)
    console.log(flags.purge ? `${pad('purge')} would remove ${DATA_DIR}` : `${pad('data')} ${DATA_DIR} kept`)
    console.log(`${pad('hooks')} if you installed terminal hooks: deskward hooks uninstall all`)
    return
  }
  const stoppedCapsule = await bootout(CAPSULE_LABEL)
  const stoppedDaemon = await bootout(DAEMON_LABEL)
  if (!stoppedDaemon || !stoppedCapsule) {
    console.error('deskward: one or both agents could not be unloaded; retry or reboot before deleting them')
    process.exitCode = 1
    return
  }
  for (const file of files) {
    try {
      fs.rmSync(file, { force: true })
    } catch {}
  }
  if (flags.purge) {
    try {
      fs.rmSync(DATA_DIR, { recursive: true, force: true })
    } catch {}
  }
  console.log(`deskward: uninstalled (${DAEMON_LABEL}, ${CAPSULE_LABEL})`)
  console.log(flags.purge ? `deskward: purged ${DATA_DIR}` : `deskward: kept ${DATA_DIR} (use --purge to remove)`)
  console.log('deskward: if you installed terminal hooks, remove them with `deskward hooks uninstall all`')
}

function commandMcp() {
  // stdout belongs to JSON-RPC: never print a banner here.
  startMcpServer()
}

function commandHooks(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HELPERS, ...args], { stdio: 'inherit' })
    child.on('exit', (code) => {
      process.exitCode = code ?? 1
      resolve()
    })
    child.on('error', (error) => {
      console.error(`deskward: hooks helper failed: ${error?.message ?? error}`)
      process.exitCode = 1
      resolve()
    })
  })
}

async function main() {
  const [command = 'help', ...args] = process.argv.slice(2)
  if (command === '--version' || command === '-v') {
    console.log(VERSION)
    return
  }
  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(usage())
    return
  }
  if (command === 'install') return commandInstall(args)
  if (command === 'start') return commandStart(args)
  if (command === 'stop') return commandStop(args)
  if (command === 'restart') return commandRestart(args)
  if (command === 'status') return commandStatus()
  if (command === 'open') return commandOpen()
  if (command === 'uninstall') return commandUninstall(args)
  if (command === 'hooks') return commandHooks(args.length > 0 ? args : ['status'])
  if (command === 'mcp') return commandMcp()
  console.error(`deskward: unknown command "${command}"\n`)
  console.log(usage())
  process.exitCode = 1
}

main().catch((error) => {
  console.error(`deskward: ${error?.message ?? error}`)
  process.exitCode = 1
})
