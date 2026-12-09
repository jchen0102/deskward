import { readJson, writeJsonAtomic } from './util.js'

export const LANGS = new Set(['auto', 'zh', 'en'])
export const THEMES = new Set(['auto', 'light', 'dark'])
export const VIEWS = new Set(['all', 'waiting', 'running', 'review', 'done', 'snoozed'])
const SOURCE_ID_RE = /^[a-z][a-z0-9-]{1,30}$/

export const DEFAULT_SETTINGS = Object.freeze({
  version: 1,
  lang: 'auto',
  theme: 'auto',
  hiddenSources: [],
  view: 'all',
  stallMinutes: 8,
})

export const STALL_MIN_MINUTES = 1
export const STALL_MAX_MINUTES = 120

export function normalizeStallMinutes(value, fallback = DEFAULT_SETTINGS.stallMinutes) {
  const minutes = Number(value)
  if (!Number.isInteger(minutes) || minutes < STALL_MIN_MINUTES || minutes > STALL_MAX_MINUTES) return fallback
  return minutes
}

export function normalizeSettings(raw) {
  const settings = { ...DEFAULT_SETTINGS }
  if (!raw || typeof raw !== 'object') return settings
  if (LANGS.has(raw.lang)) settings.lang = raw.lang
  if (THEMES.has(raw.theme)) settings.theme = raw.theme
  if (VIEWS.has(raw.view)) settings.view = raw.view
  settings.stallMinutes = normalizeStallMinutes(raw.stallMinutes, DEFAULT_SETTINGS.stallMinutes)
  if (Array.isArray(raw.hiddenSources)) {
    settings.hiddenSources = [
      ...new Set(raw.hiddenSources.filter((id) => typeof id === 'string' && SOURCE_ID_RE.test(id))),
    ].slice(0, 32)
  }
  return settings
}

export function loadSettings(file) {
  return normalizeSettings(readJson(file, undefined))
}

/**
 * Apply a validated patch and persist. Unknown or malformed values are ignored,
 * so a bad client payload can never wipe a valid setting.
 */
export function saveSettings(file, patch, current) {
  const base = normalizeSettings(current ?? loadSettings(file))
  const next = { ...base }
  const source = patch && typeof patch === 'object' ? patch : {}
  if (LANGS.has(source.lang)) next.lang = source.lang
  if (THEMES.has(source.theme)) next.theme = source.theme
  if (VIEWS.has(source.view)) next.view = source.view
  if (source.stallMinutes !== undefined) {
    next.stallMinutes = normalizeStallMinutes(source.stallMinutes, next.stallMinutes)
  }
  if (Array.isArray(source.hiddenSources)) {
    next.hiddenSources = [
      ...new Set(source.hiddenSources.filter((id) => typeof id === 'string' && SOURCE_ID_RE.test(id))),
    ].slice(0, 32)
  }
  writeJsonAtomic(file, next, 0o600)
  return next
}
