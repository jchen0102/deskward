#!/usr/bin/env node
/** Typecheck the native capsule with the local Swift toolchain (macOS only). */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE = path.join(ROOT, 'helper', 'DeskwardCapsule.swift')

if (process.platform !== 'darwin') {
  console.log('swift check skipped · not macOS')
  process.exit(0)
}
try {
  execFileSync('swiftc', ['--version'], { stdio: 'ignore' })
} catch {
  console.log('swift check skipped · swiftc not installed')
  process.exit(0)
}

const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'deskward-swift-'))
try {
  execFileSync(
    'swiftc',
    ['-swift-version', '5', '-typecheck', '-module-cache-path', cache, SOURCE],
    { stdio: 'inherit' },
  )
  console.log(`swift ok · ${path.relative(ROOT, SOURCE)}`)
} finally {
  try {
    fs.rmSync(cache, { recursive: true, force: true })
  } catch {}
}
