import os from 'node:os'
import path from 'node:path'

/**
 * Two independent seams keep deskward testable without touching real data:
 *
 *   DESKWARD_SCAN_HOME  replaces the home directory that read-only sources scan
 *   DESKWARD_HOME       replaces the private data directory deskward writes to
 *
 * Production defaults are the real home and `~/Library/Application Support/deskward`.
 */
export const SCAN_HOME = process.env.DESKWARD_SCAN_HOME || os.homedir()
export const DATA_DIR =
  process.env.DESKWARD_HOME || path.join(SCAN_HOME, 'Library', 'Application Support', 'deskward')

/**
 * Read-only roots for one scanned home. Sources never hard-code paths, so tests
 * can point a whole scan at a disposable fixture tree.
 */
export function rootsFor(home = SCAN_HOME) {
  return {
    codexRoot: path.join(home, '.codex', 'sessions'),
    codexDb: path.join(home, '.codex', 'sqlite', 'codex.db'),
    claudeRoot: path.join(home, '.claude', 'projects'),
    cursorProjects: path.join(home, '.cursor', 'projects'),
    geminiRoot: path.join(home, '.gemini', 'tmp'),
    antigravityDb: path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db'),
    dshProjectionRoot: path.join(home, '.dsh', 'storages', 'session_projcache', 'sessions'),
    dshSessionsRoot: path.join(home, '.dsh', 'sessions'),
    opencodeDbs: [
      process.env.OPENCODE_DB,
      process.env.XDG_DATA_HOME ? path.join(process.env.XDG_DATA_HOME, 'opencode', 'opencode.db') : undefined,
      path.join(home, '.local', 'share', 'opencode', 'opencode.db'),
      path.join(home, 'Library', 'Application Support', 'opencode', 'opencode.db'),
    ].filter((value) => typeof value === 'string' && value.length > 0),
  }
}

/* ------------------------------------------------------------------- state */

export const STATUS_FILE = path.join(DATA_DIR, 'status.json')
export const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json')
export const REVIEWED_FILE = path.join(DATA_DIR, 'reviewed.json')
export const ATTENTION_FILE = path.join(DATA_DIR, 'attention.json')
export const COMPLETIONS_FILE = path.join(DATA_DIR, 'completions.json')
export const DAEMON_FILE = path.join(DATA_DIR, 'daemon.json')
export const ACTIONS_DIR = path.join(DATA_DIR, 'actions')
export const EVENTS_DIR = path.join(DATA_DIR, 'events')
export const CUSTOM_SOURCES_DIR = path.join(DATA_DIR, 'custom-sources')
export const CUSTOM_SCHEMES_FILE = path.join(DATA_DIR, 'custom-schemes.json')

/* --------------------------------------------------------------- constants */

export const SOURCE_IDS = ['dsh', 'codex', 'antigravity', 'claude', 'cursor', 'opencode', 'gemini']

export const SOURCE_LABELS = {
  dsh: 'DSH',
  codex: 'Codex',
  antigravity: 'Antigravity',
  claude: 'Claude Code',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  gemini: 'Gemini CLI',
}

/** CLI harnesses that can fall back to a terminal-host jump. */
export const CLI_SOURCES = new Set(['claude', 'codex', 'opencode', 'gemini'])

export const CLAUDE_FILES = 12
export const CLAUDE_HEAD_BYTES = 128 * 1024
export const CLAUDE_TAIL_BYTES = 256 * 1024

export const CODEX_FILES = 12
export const CODEX_CATALOG_LIMIT = 16
export const CODEX_HEAD_BYTES = 256 * 1024
export const CODEX_TAIL_BYTES = 256 * 1024

export const CURSOR_FILES = 12
export const CURSOR_HEAD_BYTES = 128 * 1024
export const CURSOR_TAIL_BYTES = 128 * 1024

export const GEMINI_FILES = 12
export const GEMINI_HEAD_BYTES = 256 * 1024
export const GEMINI_TAIL_BYTES = 128 * 1024

export const OPENCODE_CACHE_MS = 3_000

export const ANTIGRAVITY_CACHE_MS = 3_000
export const ANTIGRAVITY_QUERY =
  'select conversation_id, title, last_modified_time, status, agent_name, step_count, workspace_uris from conversation_summaries order by last_modified_time desc limit 24;'

export const DSH_FILES = 24
export const DSH_LOG_TAIL_BYTES = 256 * 1024
export const DSH_LOG_FRAME_LIMIT = 400

export const SNAPSHOT_ITEMS = 60
