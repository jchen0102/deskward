#!/usr/bin/env node
/**
 * deskward hook installer.
 *
 *   node helper/hooks.mjs status
 *   node helper/hooks.mjs install <claude|codex|cursor>
 *   node helper/hooks.mjs uninstall <claude|codex|cursor|all>
 *
 * Only entries carrying the deskward marker are ever added or removed; every
 * other hook in the target file is preserved byte-for-byte (plus a one-time .bak).
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SCAN_HOME } from '../lib/paths.js'

const MARKER = '--deskward-hook'
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'hook-report.mjs')

const CONFIGS = {
  claude: {
    file: path.join(SCAN_HOME, '.claude', 'settings.json'),
    events: ['PermissionRequest', 'Notification', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'],
    style: 'claude',
  },
  codex: {
    file: path.join(SCAN_HOME, '.codex', 'hooks.json'),
    events: ['PermissionRequest', 'PreToolUse', 'UserPromptSubmit', 'Stop'],
    style: 'codex',
  },
  cursor: {
    file: path.join(SCAN_HOME, '.cursor', 'hooks.json'),
    events: ['beforeShellExecution', 'beforeSubmitPrompt', 'stop'],
    style: 'flat',
  },
}

function shellQuote(value) {
  return `"${String(value).replace(/(["\\$`])/g, '\\$1')}"`
}

function command(source) {
  return `node ${shellQuote(SCRIPT)} ${source} ${MARKER}`
}

function readConfig(target) {
  try {
    return JSON.parse(fs.readFileSync(target.file, 'utf8'))
  } catch {
    return null
  }
}

function writeConfig(target, config) {
  fs.mkdirSync(path.dirname(target.file), { recursive: true, mode: 0o700 })
  if (fs.existsSync(target.file)) {
    const backup = `${target.file}.bak`
    if (!fs.existsSync(backup)) {
      try {
        fs.copyFileSync(target.file, backup)
        fs.chmodSync(backup, 0o600)
      } catch {}
    }
  }
  const tmp = `${target.file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(tmp, target.file)
}

function hasMarker(value) {
  return typeof value === 'string' && value.includes(MARKER)
}

function nestedEntry(source, matcher) {
  return { ...(matcher === undefined ? {} : { matcher }), hooks: [{ type: 'command', command: command(source) }] }
}

function flatEntry(source) {
  return { command: command(source) }
}

function isNested(style) {
  return style === 'claude' || style === 'codex'
}

function isOurs(entry, style) {
  if (isNested(style)) {
    return Array.isArray(entry?.hooks) && entry.hooks.some((hook) => hasMarker(hook?.command))
  }
  return hasMarker(entry?.command)
}

function installOne(name) {
  const target = CONFIGS[name]
  if (!target) throw new Error('unknown harness')
  const existing = readConfig(target)
  if (existing === null && fs.existsSync(target.file)) throw new Error(`cannot parse ${target.file}`)
  const config = existing && typeof existing === 'object' ? existing : { version: 1, hooks: {} }
  if (!config.hooks || typeof config.hooks !== 'object' || Array.isArray(config.hooks)) config.hooks = {}
  for (const event of target.events) {
    const list = Array.isArray(config.hooks[event]) ? config.hooks[event] : []
    config.hooks[event] = list.filter((entry) => !isOurs(entry, target.style))
    config.hooks[event].push(
      target.style === 'claude' ? nestedEntry(name, '') : isNested(target.style) ? nestedEntry(name, undefined) : flatEntry(name),
    )
  }
  writeConfig(target, config)
  console.log(`${name}: installed ${target.file}`)
  if (name === 'codex') console.log('codex: run /hooks inside Codex to trust the new hook command')
}

function uninstallOne(name) {
  const target = CONFIGS[name]
  if (!target) throw new Error('unknown harness')
  const config = readConfig(target)
  if (!config || !config.hooks || typeof config.hooks !== 'object') return
  let changed = false
  for (const event of Object.keys(config.hooks)) {
    if (!Array.isArray(config.hooks[event])) continue
    const next = config.hooks[event].filter((entry) => !isOurs(entry, target.style))
    if (next.length !== config.hooks[event].length) changed = true
    if (next.length === 0) delete config.hooks[event]
    else config.hooks[event] = next
  }
  if (changed) writeConfig(target, config)
  console.log(`${name}: uninstalled`)
}

function statusOne(name) {
  const target = CONFIGS[name]
  const config = target ? readConfig(target) : null
  let installed = false
  if (config && config.hooks && typeof config.hooks === 'object') {
    installed = Object.values(config.hooks).some((list) => Array.isArray(list) && list.some((entry) => isOurs(entry, target.style)))
  }
  console.log(`${name}: ${installed ? 'installed' : 'not installed'}`)
}

function main() {
  const commandName = process.argv[2] ?? 'status'
  const target = process.argv[3]
  if (commandName === 'status') {
    for (const name of Object.keys(CONFIGS)) statusOne(name)
    return
  }
  if (commandName === 'install') {
    if (!CONFIGS[target]) throw new Error('usage: hooks.mjs install <claude|codex|cursor>')
    installOne(target)
    return
  }
  if (commandName === 'uninstall') {
    if (target === 'all') {
      for (const name of Object.keys(CONFIGS)) uninstallOne(name)
      return
    }
    if (!CONFIGS[target]) throw new Error('usage: hooks.mjs uninstall <claude|codex|cursor|all>')
    uninstallOne(target)
    return
  }
  throw new Error('usage: hooks.mjs status|install|uninstall')
}

try {
  main()
} catch (error) {
  console.error(String(error?.message ?? error))
  process.exitCode = 1
}
