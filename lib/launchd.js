import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

/**
 * launchd integration. Every artifact is scoped to deskward: its own labels,
 * its own plists, and its own data directory. Nothing here reads or writes a
 * launch agent that deskward did not create.
 */
export const DAEMON_LABEL = 'com.deskward.daemon'
export const CAPSULE_LABEL = 'com.deskward.capsule'

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const DAEMON_SCRIPT = path.join(PROJECT_ROOT, 'bin', 'deskward.mjs')
export const CAPSULE_INSTALLER = path.join(PROJECT_ROOT, 'helper', 'install-capsule.sh')
export const CAPSULE_SOURCE = path.join(PROJECT_ROOT, 'helper', 'DeskwardCapsule.swift')

export function launchAgentsDir() {
  return process.env.DESKWARD_LAUNCH_AGENTS_DIR || path.join(os.homedir(), 'Library', 'LaunchAgents')
}

export function daemonPlistPath(dir = launchAgentsDir()) {
  return path.join(dir, `${DAEMON_LABEL}.plist`)
}

export function capsulePlistPath(dir = launchAgentsDir()) {
  return path.join(dir, `${CAPSULE_LABEL}.plist`)
}

export function capsuleBinaryPath(dataDir) {
  return path.join(dataDir, 'DeskwardCapsule')
}

export function logsDir(dataDir) {
  return path.join(dataDir, 'logs')
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function plistValue(value) {
  if (typeof value === 'boolean') return value ? '<true/>' : '<false/>'
  if (typeof value === 'number' && Number.isInteger(value)) return `<integer>${value}</integer>`
  if (Array.isArray(value)) return `<array>${value.map(plistValue).join('')}</array>`
  if (value && typeof value === 'object') {
    return `<dict>${Object.entries(value)
      .map(([key, entry]) => `<key>${escapeXml(key)}</key>${plistValue(entry)}`)
      .join('')}</dict>`
  }
  return `<string>${escapeXml(value ?? '')}</string>`
}

export function renderPlist(dictionary) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${plistValue(dictionary)}
</plist>
`
}

function launchEnvironment(dataDir, scanHome) {
  const environment = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    DESKWARD_HOME: dataDir,
  }
  if (scanHome) environment.DESKWARD_SCAN_HOME = scanHome
  return environment
}

export function buildDaemonPlist({ dataDir, port, scanHome, nodePath = process.execPath }) {
  const arguments_ = [nodePath, DAEMON_SCRIPT, 'start']
  if (Number.isInteger(port)) arguments_.push('--port', String(port))
  return renderPlist({
    Label: DAEMON_LABEL,
    ProgramArguments: arguments_,
    WorkingDirectory: dataDir,
    RunAtLoad: true,
    KeepAlive: true,
    ThrottleInterval: 10,
    ProcessType: 'Background',
    EnvironmentVariables: launchEnvironment(dataDir, scanHome),
    StandardOutPath: path.join(logsDir(dataDir), 'daemon.log'),
    StandardErrorPath: path.join(logsDir(dataDir), 'daemon.error.log'),
  })
}

export function buildCapsulePlist({ dataDir, scanHome }) {
  return renderPlist({
    Label: CAPSULE_LABEL,
    ProgramArguments: [capsuleBinaryPath(dataDir)],
    RunAtLoad: true,
    KeepAlive: true,
    ThrottleInterval: 10,
    ProcessType: 'Interactive',
    LimitLoadToSessionType: 'Aqua',
    EnvironmentVariables: launchEnvironment(dataDir, scanHome),
    StandardOutPath: path.join(logsDir(dataDir), 'capsule.log'),
    StandardErrorPath: path.join(logsDir(dataDir), 'capsule.error.log'),
  })
}

export function writePlist(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 })
  const temporary = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temporary, contents, { mode: 0o644 })
  fs.renameSync(temporary, file)
  return file
}

export function ensureDataDirs(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  fs.mkdirSync(logsDir(dataDir), { recursive: true, mode: 0o700 })
  const actions = path.join(dataDir, 'actions')
  fs.mkdirSync(actions, { recursive: true, mode: 0o700 })
}

/* ------------------------------------------------------------------ launchctl */

function guiDomain() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 501
  return `gui/${uid}`
}

export function runLaunchctl(args, { timeoutMs = 5_000 } = {}) {
  // Test seam: contract probes must never stop a user's real agents.
  if (process.env.DESKWARD_NO_LAUNCHCTL === '1') {
    return Promise.resolve({ ok: false, code: 0, stdout: '', stderr: '', skipped: true })
  }
  return new Promise((resolve) => {
    execFile('/bin/launchctl', args, { timeout: timeoutMs, windowsHide: true }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
      })
    })
  })
}

export async function isLoaded(label) {
  const result = await runLaunchctl(['print', `${guiDomain()}/${label}`], { timeoutMs: 3_000 })
  return result.ok
}

/**
 * Unload one agent and verify it is really gone. `launchctl bootout` can return
 * EINPROGRESS while a just-restarted job settles, which would otherwise leave a
 * daemon running after `deskward stop`; retry, then fall back to SIGTERM.
 */
export async function bootout(label, { attempts = 3 } = {}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await runLaunchctl(['bootout', `${guiDomain()}/${label}`])
    await new Promise((resolve) => setTimeout(resolve, 120 + attempt * 180))
    if (!(await isLoaded(label))) return true
    if (attempt < attempts - 1) {
      await runLaunchctl(['kill', 'SIGTERM', `${guiDomain()}/${label}`])
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }
  return !(await isLoaded(label))
}

export async function bootstrap(plistPath) {
  const result = await runLaunchctl(['bootstrap', guiDomain(), plistPath], { timeoutMs: 8_000 })
  return result
}

export async function kickstart(label) {
  const result = await runLaunchctl(['kickstart', '-k', `${guiDomain()}/${label}`], { timeoutMs: 8_000 })
  return result
}

export async function enable(label) {
  const result = await runLaunchctl(['enable', `${guiDomain()}/${label}`])
  return result.ok
}

/** Load (or reload) one agent idempotently. */
export async function loadAgent(label, plistPath) {
  await bootout(label)
  await enable(label)
  const result = await bootstrap(plistPath)
  if (!result.ok) return result
  await kickstart(label)
  return result
}

export function runCapsuleInstaller({ dataDir, local = false, version, stdio = 'inherit' }) {
  return new Promise((resolve) => {
    const args = [CAPSULE_INSTALLER, '--force']
    if (local) args.push('--local')
    const child = spawn('/bin/bash', args, {
      stdio,
      env: {
        ...process.env,
        DESKWARD_HOME: dataDir,
        DESKWARD_VERSION: version,
        DESKWARD_CAPSULE_LOCAL: local ? '1' : process.env.DESKWARD_CAPSULE_LOCAL ?? '0',
      },
    })
    child.on('exit', (code) => resolve(code ?? 1))
    child.on('error', () => resolve(1))
  })
}

/** Poll for the daemon to answer, used right after `install` boots it. */
export async function waitForDaemon(daemonFile, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const daemon = JSON.parse(fs.readFileSync(daemonFile, 'utf8'))
      if (daemon && typeof daemon.url === 'string') return daemon
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return undefined
}
