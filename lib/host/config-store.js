/**
 * dsh-prompt-inject config file: `<DSH_HOME>/prompt-inject/config.json`, read
 * through an mtime+size keyed cache and written atomically (temp file + rename).
 * @module dsh-prompt-inject/host/config-store
 */
import { copyFileSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { BUILTIN_RULES } from './builtin-rules.js'

/** Directory created below DSH_HOME. */
export const CONFIG_DIR = 'prompt-inject'

/** File name inside CONFIG_DIR. */
export const CONFIG_FILE = 'config.json'

/** Schema version written into every file this plugin produces. */
export const CONFIG_VERSION = 1

/** The three match dimensions, in a fixed order. */
export const DIMENSIONS = ['presets', 'efforts', 'permissions']

/** Last read, keyed by path + mtime + size; `state` records how it went. */
let cache = { file: undefined, mtimeMs: undefined, size: undefined, config: undefined, state: 'missing', error: undefined }

/** @returns DSH_HOME from the environment, else ~/.dsh. */
export function dshHome() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured.trim() !== '') return configured.trim()
  return join(homedir(), '.dsh')
}

/** @returns the absolute path of this plugin's config file. */
export function configPath() {
  return join(dshHome(), CONFIG_DIR, CONFIG_FILE)
}

/** @returns a fresh default config: enabled, with the built-in rules. */
export function defaultConfig() {
  return { version: CONFIG_VERSION, enabled: true, rules: clone(BUILTIN_RULES) }
}

/**
 * The config injected while an existing file cannot be read: no rules at all.
 * Failing closed keeps a broken file from quietly turning the built-in rules
 * back on behind the operator's back.
 */
export function emptyConfig() {
  return { version: CONFIG_VERSION, enabled: true, rules: [] }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function dimension(value, label, errors) {
  if (value === undefined || value === null) return undefined
  if (value === 'all') return 'all'
  if (!Array.isArray(value)) {
    errors.push(label + ' must be "all" or an array of strings')
    return undefined
  }
  const accepted = []
  for (const item of value) {
    if (typeof item !== 'string') {
      errors.push(label + ' must contain only strings')
      return undefined
    }
    const trimmed = item.trim()
    if (trimmed === '') {
      errors.push(label + ' must not contain empty strings')
      return undefined
    }
    if (!accepted.includes(trimmed)) accepted.push(trimmed)
  }
  return accepted
}

/**
 * Validate one config object and return its normalized form.
 * @returns `{ ok: true, config }`, or `{ ok: false, error, errors, config }` with the first problem in `error`.
 */
export function normalizeConfig(value) {
  const errors = []
  if (!isPlainObject(value)) {
    const message = 'config must be a JSON object'
    return { ok: false, error: message, errors: [message], config: defaultConfig() }
  }
  const version = value.version === undefined ? CONFIG_VERSION : value.version
  if (typeof version !== 'number' || !Number.isFinite(version)) errors.push('version must be a number')
  const enabled = value.enabled === undefined ? true : value.enabled
  if (typeof enabled !== 'boolean') errors.push('enabled must be a boolean')
  const rules = []
  const rawRules = value.rules === undefined || value.rules === null ? [] : value.rules
  if (!Array.isArray(rawRules)) errors.push('rules must be an array')
  else {
    // Ids an explicit rule claims are reserved up front, so a generated fallback
    // never collides with a rule that comes later in the file. Duplicates among
    // the explicit ids are refused below.
    const declared = new Set()
    for (const raw of rawRules) {
      if (isPlainObject(raw) && typeof raw.id === 'string' && raw.id.trim() !== '') declared.add(raw.id.trim())
    }
    const used = new Set()
    rawRules.forEach((raw, index) => {
      const at = 'rules[' + index + ']'
      if (!isPlainObject(raw)) {
        errors.push(at + ' must be an object')
        return
      }
      if (typeof raw.text !== 'string') {
        errors.push(at + '.text must be a string')
        return
      }
      if (raw.text.trim() === '') {
        errors.push(at + '.text must not be empty')
        return
      }
      const ruleEnabled = raw.enabled === undefined ? true : raw.enabled
      if (typeof ruleEnabled !== 'boolean') {
        errors.push(at + '.enabled must be a boolean')
        return
      }
      const rawWhen = raw.when === undefined || raw.when === null ? {} : raw.when
      if (!isPlainObject(rawWhen)) {
        errors.push(at + '.when must be an object')
        return
      }
      if (raw.id !== undefined && typeof raw.id !== 'string') {
        errors.push(at + '.id must be a string')
        return
      }
      if (raw.name !== undefined && typeof raw.name !== 'string') {
        errors.push(at + '.name must be a string')
        return
      }
      const when = {}
      for (const name of DIMENSIONS) {
        const spec = dimension(rawWhen[name], at + '.when.' + name, errors)
        if (spec !== undefined) when[name] = spec
      }
      const label = typeof raw.name === 'string' ? raw.name.trim() : ''
      let id = typeof raw.id === 'string' && raw.id.trim() !== '' ? raw.id.trim() : undefined
      if (id === undefined) {
        let candidate = index + 1
        while (declared.has('r-' + candidate) || used.has('r-' + candidate)) candidate += 1
        id = 'r-' + candidate
      } else if (used.has(id)) {
        errors.push(at + '.id "' + id + '" is already used; every rule needs an id of its own')
      }
      used.add(id)
      rules.push({ id, name: label, enabled: ruleEnabled, text: raw.text, when })
    })
  }
  const config = {
    version: typeof version === 'number' && Number.isFinite(version) ? version : CONFIG_VERSION,
    enabled: typeof enabled === 'boolean' ? enabled : true,
    rules,
  }
  return errors.length === 0 ? { ok: true, config } : { ok: false, error: errors[0], errors, config }
}

/** Drop the cache so the next read re-stats the file. */
export function forgetConfig() {
  cache = { file: undefined, mtimeMs: undefined, size: undefined, config: undefined, state: 'missing', error: undefined }
}

/** @returns the outward copy of one cached read; the cache itself is never handed out. */
function reportOf(entry) {
  const report = { config: clone(entry.config), state: entry.state }
  if (entry.error !== undefined) report.error = entry.error
  return report
}

/**
 * Read the config along with how the read went.
 *
 * A missing file reads as the default config (fresh install). An existing file
 * that is corrupt or structurally invalid reads as an empty rule set instead:
 * falling back to the defaults there would quietly switch the built-in rules
 * back on, so a broken file injects nothing until it is fixed or saved again.
 * @returns `{ config, state, error? }`; state is `'missing'`, `'ok'` or `'broken'`.
 */
export function readConfigReport() {
  const file = configPath()
  let stat
  try {
    stat = statSync(file)
  } catch {
    forgetConfig()
    return { config: defaultConfig(), state: 'missing' }
  }
  if (cache.file === file && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size && cache.config !== undefined) {
    return reportOf(cache)
  }
  let config
  let state = 'ok'
  let error
  try {
    const normalized = normalizeConfig(JSON.parse(readFileSync(file, 'utf8')))
    if (normalized.ok) {
      config = normalized.config
    } else {
      config = emptyConfig()
      state = 'broken'
      error = normalized.error
    }
  } catch (thrown) {
    config = emptyConfig()
    state = 'broken'
    error = thrown === null || thrown === undefined || thrown.message === undefined ? String(thrown) : String(thrown.message)
  }
  cache = { file, mtimeMs: stat.mtimeMs, size: stat.size, config, state, error }
  return reportOf(cache)
}

/**
 * Read the config; a missing file reads as the default, a broken one as an empty
 * rule set (see {@link readConfigReport}).
 * @returns a normalized copy of the config, never the cached object itself.
 */
export function readConfig() {
  return readConfigReport().config
}

/**
 * An unreadable config.json is about to be replaced: copy it aside first, so a
 * save over a typo-ed file never destroys the only copy of the rules.
 * @returns the backup path, or undefined when the file was missing or readable.
 */
function keepBrokenCopy(file) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
  let readable = false
  try {
    readable = normalizeConfig(JSON.parse(raw)).ok
  } catch {
    readable = false
  }
  if (readable) return undefined
  const stamp = new Date().toISOString().replace(/[-:.]/g, '')
  const backup = file + '.broken-' + stamp
  try {
    copyFileSync(file, backup)
    return backup
  } catch {
    return undefined
  }
}

/**
 * Write the config atomically: temp file in the same directory, then rename over the target.
 * A broken file being replaced is copied aside first (see {@link keepBrokenCopy}).
 * @returns the normalized config that landed on disk.
 */
export function writeConfig(value) {
  const normalized = normalizeConfig(value)
  if (!normalized.ok) {
    const error = new Error(normalized.error)
    error.status = 400
    error.errors = normalized.errors
    throw error
  }
  const file = configPath()
  mkdirSync(dirname(file), { recursive: true })
  keepBrokenCopy(file)
  const temporary = file + '.' + process.pid + '-' + Date.now().toString(36) + '.tmp'
  try {
    writeFileSync(temporary, JSON.stringify(normalized.config, null, 2) + '\n', 'utf8')
    renameSync(temporary, file)
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {
      /* the rename already consumed it */
    }
    throw error
  }
  forgetConfig()
  return clone(normalized.config)
}

/**
 * Append one rule to the file, leaving every other rule untouched.
 * @param rule - the rule to add; it is normalized together with the rest of the file.
 * @returns the config that landed on disk, now holding the appended rule.
 */
export function appendRule(rule) {
  const current = readConfig()
  const rules = Array.isArray(current.rules) ? current.rules : []
  return writeConfig({ ...current, rules: [...rules, rule] })
}
