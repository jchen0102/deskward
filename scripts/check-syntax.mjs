#!/usr/bin/env node
/** Parse-check every JavaScript file in the project (no bundler, no build step). */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const SKIP = new Set(['node_modules', '.git', 'tmp', 'coverage'])

function walk(dir, found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, found)
    else if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.mjs'))) found.push(full)
  }
  return found
}

const files = walk(ROOT).sort()
let failed = 0
for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' })
  } catch (error) {
    failed += 1
    const detail = error?.stderr?.toString?.() ?? error?.message ?? String(error)
    console.error(`syntax error: ${path.relative(ROOT, file)}\n${detail}`)
  }
}
if (failed > 0) {
  console.error(`\n${failed}/${files.length} files failed the syntax check`)
  process.exit(1)
}
console.log(`syntax ok · ${files.length} files`)
