/**
 * HTTP surface of dsh-prompt-inject: the settings card's config, its option
 * candidates, and the per-session injection override. Same-origin fence, 256KB
 * body cap, JSON in and JSON out.
 * @module dsh-prompt-inject/host/routes
 */
import { randomBytes } from 'node:crypto'
import { DIMENSIONS, appendRule, normalizeConfig, readConfig, readConfigReport, writeConfig } from './config-store.js'
import { matches } from './match.js'
import { clearOverride, overrideOf, referencedRuleIds, setOverride } from './session-store.js'

/** Prefix shared with the browser half. */
export const API_PREFIX = '/api/prompt-inject'

/** GET reads the config, POST replaces it. */
export const CONFIG_ROUTE = API_PREFIX + '/config'

/** GET lists the candidate values for the three match dimensions. */
export const OPTIONS_ROUTE = API_PREFIX + '/options'

/** GET reads, POST replaces and DELETE clears one session's override. */
export const SESSION_ROUTE = API_PREFIX + '/session'

/** Largest accepted POST body. */
export const MAX_BODY_BYTES = 256 * 1024

/** Longest accepted `customText`, in characters. */
export const MAX_CUSTOM_TEXT_CHARS = 20000

/** Longest rule name echoed back by GET; a longer name is cut and flagged. */
export const MAX_RULE_NAME_CHARS = 120

/** Shown whenever an existing config.json cannot be read, so injection is off. */
export const BROKEN_CONFIG_WARNING =
  '配置文件 config.json 读不出来，当前不会注入任何规则；修好它或重新保存即可恢复（覆盖前会先把坏文件备份到旁边）。'

/** Web servers this module already registered every route on. */
const registered = new WeakSet()

function messageOf(error) {
  if (error === null || error === undefined) return 'unknown error'
  return error.message === undefined ? String(error) : String(error.message)
}

function attempt(run) {
  try {
    return run()
  } catch {
    return undefined
  }
}

function logLine(ctx, level, line) {
  try {
    ctx?.logger?.[level]?.('dsh-prompt-inject: ' + line)
  } catch {
    /* logging must never break a request */
  }
}

function send(response, status, payload) {
  response.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(payload))
}

/** Hostnames that name this machine without a lookup. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/** @returns the extra hostnames the operator allowed, lowercased. */
function allowedHosts() {
  const raw = attempt(() => process.env.DSH_PROMPT_INJECT_ALLOWED_HOSTS)
  if (typeof raw !== 'string' || raw === '') return []
  return raw
    .split(',')
    .map(entry => entry.trim().toLowerCase())
    .filter(entry => entry !== '')
}

/** @returns the hostname inside an authority-form `host` header, lowercased. */
function hostnameOf(host) {
  const parsed = attempt(() => new URL('http://' + host))
  return typeof parsed?.hostname === 'string' && parsed.hostname !== '' ? parsed.hostname.toLowerCase() : undefined
}

/**
 * @returns whether the Host header names this machine. A rebinding page arrives
 * with its own hostname in both Host and Origin, so agreeing origins is not
 * enough: the host itself has to be loopback, this socket's own address, or
 * named in DSH_PROMPT_INJECT_ALLOWED_HOSTS.
 */
function isLocalHost(request, hostname) {
  if (LOOPBACK_HOSTS.has(hostname)) return true
  const local = attempt(() => request?.socket?.localAddress)
  if (typeof local === 'string' && local.toLowerCase() === hostname) return true
  return allowedHosts().includes(hostname)
}

/**
 * @returns whether the request came to this machine under a name that belongs
 * to it, and, when an Origin header is present, from that same authority.
 */
export function isSameOrigin(request) {
  const host = attempt(() => request?.headers?.host)
  if (typeof host !== 'string' || host === '') return false
  const hostname = hostnameOf(host)
  if (hostname === undefined || !isLocalHost(request, hostname)) return false
  const origin = attempt(() => request?.headers?.origin)
  if (origin === undefined) return true
  return attempt(() => new URL(origin).host === host) === true
}

/** @returns the request body as UTF-8 text; rejects with status 413 above the cap. */
export function readBody(request, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0
    let settled = false
    const chunks = []
    const fail = error => {
      if (settled) return
      settled = true
      reject(error)
    }
    request.on('data', chunk => {
      if (settled) return
      size += chunk.length
      if (size > limit) {
        fail(Object.assign(new Error('body exceeds ' + limit + ' bytes'), { status: 413 }))
        attempt(() => request.destroy())
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    request.on('error', fail)
  })
}

/** Official Chinese labels for the built-in presets (a built-in row has no name). */
const PRESET_LABELS = {
  standard: '标准模式',
  chat: '聊天模式',
  ptc: 'PTC 模式',
  minimal: '极简模式',
  cordis: '创造模式',
}

/** Official Chinese labels for the permission presets. */
const PERMISSION_LABELS = {
  'read-only': '仅可查看',
  'workspace-write': '工作区内修改',
  'danger-full-access': '完全权限',
  auto: '自动审查',
}

/** Official Chinese labels for the reasoning efforts, including the ones only a live model advertises. */
const EFFORT_LABELS = { off: '关闭', low: '低', medium: '中', high: '高', max: '最高' }

/** The efforts offered while no live model answers: the three this host used to hard-code. */
const EFFORT_BASELINE = ['low', 'medium', 'high']

/** How long one successful live lookup is reused, in milliseconds. */
const EFFORT_CACHE_TTL_MS = 120000

/** Hard deadline of one live lookup, so a slow adapter never holds an HTTP handler open. */
const EFFORT_LOOKUP_TIMEOUT_MS = 8000

/** Memoized result of the last successful live lookup; a fallback never lands here. */
let effortCache = { at: 0, options: undefined }

/** Drop the memoized lookup, so the next read of the candidates asks the runtime again. */
export function clearEffortCache() {
  effortCache = { at: 0, options: undefined }
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** @returns one candidate; an empty label reads as the id, so a label is always a string. */
function optionOf(id, label) {
  const text = textOf(label)
  return { id, label: text === '' ? id : text }
}

/** @returns a whole static label table as candidates, in table order. */
function staticOptions(table) {
  return Object.keys(table).map(id => optionOf(id, table[id]))
}

/** Append one candidate, keeping first-seen order; an empty or repeated id is ignored. */
function addOption(list, entry) {
  if (entry.id === '' || list.some(item => item.id === entry.id)) return
  list.push(entry)
}

/**
 * Read one optional host service. A Cordis context throws on `ctx.<name>` when this
 * fiber never injected that service, while `ctx.get(name)` reads the same store
 * without the inject requirement; a bare test context only carries the property.
 * Each read sits behind attempt, so a throwing getter cannot sink a request.
 */
function serviceOf(ctx, name) {
  return (
    attempt(() => (typeof ctx?.get === 'function' ? ctx.get(name) : undefined)) ??
    attempt(() => ctx?.[name])
  )
}

/**
 * Every id the stored rules already condition on for one dimension, in config
 * order. Those ids stay offerable even after their preset left this machine, so
 * an old rule's condition is still visible and editable.
 */
function storedDimensionIds(key) {
  const ids = []
  const config = attempt(() => readConfig())
  for (const rule of Array.isArray(config?.rules) ? config.rules : []) {
    const value = attempt(() => rule?.when?.[key])
    for (const entry of Array.isArray(value) ? value : []) {
      const id = textOf(entry)
      if (id !== '' && !ids.includes(id)) ids.push(id)
    }
  }
  return ids
}

/**
 * Rows of the injected agent-preset registry — every preset this machine has,
 * built in or installed by the user (for example 梁神模式). Its `list()` is
 * async, so a synchronous read returns a pending Promise rather than the rows.
 * When nothing answers, the static built-ins stand in; ids the stored rules
 * already use are merged in either way.
 * @returns `[{ id, label }]`; an empty or failing registry falls back to the static table.
 */
async function presetOptions(ctx) {
  const list = []
  let answered = false
  try {
    const service = serviceOf(ctx, 'agentPresets')
    const rows = typeof service?.list === 'function' ? await service.list() : undefined
    for (const row of Array.isArray(rows) ? rows : []) {
      const id = textOf(attempt(() => row?.id))
      if (id === '') continue
      const name = textOf(attempt(() => row?.name))
      addOption(list, optionOf(id, name === '' ? PRESET_LABELS[id] : name))
      answered = true
    }
  } catch {
    /* a registry that refuses to list the presets falls through to the static table */
  }
  if (!answered) {
    for (const entry of staticOptions(PRESET_LABELS)) addOption(list, entry)
  }
  for (const id of storedDimensionIds('presets')) addOption(list, optionOf(id, PRESET_LABELS[id]))
  return list
}

/**
 * Options of the permission-preset catalog, which is synchronous. A missing or
 * failing catalog falls back to the static table; the `custom` row is never a
 * switch target, and ids the stored rules already use are merged in either way.
 * @returns `[{ id, label }]`; a label is always a string.
 */
function permissionOptions(ctx) {
  const list = []
  const service = serviceOf(ctx, 'permissionPresets')
  const catalog = attempt(() => service?.catalog?.())
  const rows = attempt(() => catalog?.options)
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = textOf(attempt(() => row?.value)) || textOf(attempt(() => row?.id))
    if (id === '' || id === 'custom') continue
    const name = textOf(attempt(() => row?.name))
    addOption(list, optionOf(id, PERMISSION_LABELS[id] ?? (name !== '' && name !== id ? name : id)))
  }
  if (list.length === 0) {
    for (const entry of staticOptions(PERMISSION_LABELS)) addOption(list, entry)
  }
  for (const id of storedDimensionIds('permissions')) {
    if (id !== 'custom') addOption(list, optionOf(id, PERMISSION_LABELS[id]))
  }
  return list
}

/** Run one lookup against a hard deadline, so a slow adapter cannot hold the request open. */
async function withDeadline(run, ms) {
  let timer
  try {
    return await Promise.race([
      Promise.resolve().then(run),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timed out after ' + ms + 'ms')), ms)
        if (typeof timer?.unref === 'function') timer.unref()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Every reasoning effort the live model registry advertises, over its providers and
 * models. A provider or model that fails is skipped rather than sinking the rest.
 * @returns `[{ id, label }]` in first-seen order; an unreadable provider list reads as empty.
 */
async function advertisedEfforts(llm) {
  const providers = await attempt(() => llm.listProviders())
  const list = []
  for (const provider of Array.isArray(providers) ? providers : []) {
    const providerId = textOf(attempt(() => provider?.id)) || textOf(provider)
    if (providerId === '') continue
    let models
    try {
      models = await llm.listModels(providerId)
    } catch {
      continue
    }
    for (const model of Array.isArray(models) ? models : []) {
      const modelId = textOf(attempt(() => model?.id)) || textOf(model)
      if (modelId === '') continue
      let resolved
      try {
        resolved = await llm.resolveModelInfo(providerId, modelId)
      } catch {
        continue
      }
      const efforts = attempt(() => resolved?.reasoning?.efforts)
      for (const effort of Array.isArray(efforts) ? efforts : []) {
        const id = textOf(attempt(() => effort?.id)) || textOf(effort)
        if (id === '') continue
        addOption(list, optionOf(id, EFFORT_LABELS[id] ?? attempt(() => effort?.name)))
      }
    }
  }
  return list
}

/**
 * The efforts the host's model registry advertises, read lazily through
 * `ctx.get('llm')` so this row needs no `inject: ['llm']`, and memoized for
 * {@link EFFORT_CACHE_TTL_MS}. Only a complete answer is cached: a timeout, an
 * unreadable service or an empty catalog reads as undefined and is retried next time.
 * @returns `[{ id, label }]`, or undefined when nothing answered.
 */
async function liveEffortOptions(ctx) {
  if (effortCache.options !== undefined && Date.now() - effortCache.at < EFFORT_CACHE_TTL_MS) {
    return effortCache.options
  }
  const llm = attempt(() => (typeof ctx?.get === 'function' ? ctx.get('llm') : ctx?.llm))
  if (llm === null || typeof llm !== 'object') return undefined
  if (typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function' || typeof llm.resolveModelInfo !== 'function') {
    return undefined
  }
  let list
  try {
    list = await withDeadline(() => advertisedEfforts(llm), EFFORT_LOOKUP_TIMEOUT_MS)
  } catch {
    return undefined
  }
  if (!Array.isArray(list) || list.length === 0) return undefined
  effortCache = { at: Date.now(), options: list }
  return list
}

/**
 * The reasoning effort candidates: what the live model registry advertises, else the
 * three this host used to hard-code, plus every effort the stored rules already use.
 * @returns `[{ id, label }]` in first-seen order; a label is always a string.
 */
async function effortOptions(ctx) {
  const live = await liveEffortOptions(ctx)
  const list = []
  for (const entry of live ?? []) addOption(list, entry)
  if (live === undefined) {
    for (const id of EFFORT_BASELINE) addOption(list, optionOf(id, EFFORT_LABELS[id]))
  }
  for (const id of storedDimensionIds('efforts')) addOption(list, optionOf(id, EFFORT_LABELS[id]))
  return list
}

/**
 * Collect the candidates the settings card offers: ids with the label to show,
 * de-duplicated, in the order the source (or the static table) gives them.
 * @returns `{ presets, permissions, efforts }`
 */
export async function collectOptions(ctx) {
  return {
    presets: await presetOptions(ctx),
    permissions: permissionOptions(ctx),
    efforts: await effortOptions(ctx),
  }
}

async function handleConfig(ctx, request, response) {
  const method = request?.method ?? 'GET'
  if (method === 'GET') {
    if (!isSameOrigin(request)) {
      logLine(ctx, 'warn', 'cross-origin config read refused')
      send(response, 403, { ok: false, error: 'cross-origin config read refused' })
      return
    }
    try {
      const report = readConfigReport()
      const payload = { ok: true, config: report.config }
      if (report.state === 'broken') {
        logLine(ctx, 'warn', 'config.json is unreadable; injecting nothing: ' + (report.error ?? 'unknown error'))
        payload.warning = BROKEN_CONFIG_WARNING
      }
      send(response, 200, payload)
    } catch (error) {
      send(response, 500, { ok: false, error: messageOf(error) })
    }
    return
  }
  if (method !== 'POST') {
    send(response, 405, { ok: false, error: 'method ' + method + ' is not allowed' })
    return
  }
  if (!isSameOrigin(request)) {
    logLine(ctx, 'warn', 'cross-origin config write refused')
    send(response, 403, { ok: false, error: 'cross-origin config write refused' })
    return
  }
  let text
  try {
    text = await readBody(request)
  } catch (error) {
    send(response, error?.status ?? 400, { ok: false, error: messageOf(error) })
    return
  }
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    send(response, 400, { ok: false, error: 'invalid JSON' })
    return
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    send(response, 400, { ok: false, error: 'expected an object of the shape { config }' })
    return
  }
  const normalized = normalizeConfig(payload.config)
  if (!normalized.ok) {
    send(response, 400, { ok: false, error: normalized.error, errors: normalized.errors })
    return
  }
  try {
    // A settings card loaded before a sweep still carries the orphan in its draft:
    // drop it here rather than writing dead weight back to disk.
    const config = sweepSessionRules(ctx, writeConfig(normalized.config)).config
    logLine(ctx, 'info', 'config saved with ' + config.rules.length + ' rule(s)')
    send(response, 200, { ok: true, config })
  } catch (error) {
    send(response, 500, { ok: false, error: messageOf(error) })
  }
}

async function handleOptions(ctx, request, response) {
  const method = request?.method ?? 'GET'
  if (method !== 'GET') {
    send(response, 405, { ok: false, error: 'method ' + method + ' is not allowed' })
    return
  }
  if (!isSameOrigin(request)) {
    logLine(ctx, 'warn', 'cross-origin options read refused')
    send(response, 403, { ok: false, error: 'cross-origin options read refused' })
    return
  }
  try {
    send(response, 200, { ok: true, ...(await collectOptions(ctx)) })
  } catch (error) {
    send(response, 500, { ok: false, error: messageOf(error) })
  }
}

/** @returns the query of a request; a missing url reads as an empty query. */
function queryOf(request) {
  const target = attempt(() => request?.url)
  if (typeof target !== 'string' || target === '') return new URLSearchParams()
  return attempt(() => new URL(target, 'http://localhost').searchParams) ?? new URLSearchParams()
}

/** @returns the `sessionId` query parameter, trimmed, or undefined when it is absent. */
export function sessionIdFromQuery(request) {
  const value = attempt(() => queryOf(request).get('sessionId'))
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** @returns whether a condition spec can ever select a rule: "all", or a non-empty list. */
function inEffect(spec) {
  return spec === 'all' || (Array.isArray(spec) && spec.length > 0)
}

/**
 * A rule no condition can select, because at least one dimension is not in
 * effect. `when: {}` is the usual case: only a session override injects such a rule.
 * @returns whether the rule is reachable through an override alone.
 */
export function isSessionOnly(when) {
  const spec = when !== null && typeof when === 'object' && !Array.isArray(when) ? when : {}
  return !DIMENSIONS.every(dimension => inEffect(spec[dimension]))
}

/**
 * The card-sized view of one rule: no text, a capped name, and whether a
 * condition can select it at all.
 * @returns `{ id, name, enabled, sessionOnly }`, plus `truncated` when the name was cut.
 */
export function ruleSummary(rule) {
  const raw = typeof rule?.name === 'string' ? rule.name : ''
  const name = raw.length > MAX_RULE_NAME_CHARS ? raw.slice(0, MAX_RULE_NAME_CHARS) : raw
  const summary = { id: rule?.id, name, enabled: rule?.enabled !== false, sessionOnly: isSessionOnly(rule?.when) }
  if (name !== raw) summary.truncated = true
  return summary
}

/**
 * The rule ids a session receives without an override. A rule no condition can
 * select (see `isSessionOnly`) is reachable through an override alone, so it
 * never belongs to the default set: a fresh session must not pre-tick a rule
 * that only ever injected because some other session asked for it.
 * @param facts - the session's match facts; without them every enabled rule in
 *   effect counts.
 * @returns the ids, in config order.
 */
export function defaultRuleIds(config, facts) {
  const rules = Array.isArray(config?.rules) ? config.rules : []
  return rules
    .filter(rule => (facts === undefined ? rule?.enabled !== false && !isSessionOnly(rule?.when) : matches(rule, facts)))
    .map(rule => rule?.id)
}

/**
 * The GET body, and the echo POST returns.
 * @param facts - resolved session facts, or undefined to fall back to "every enabled rule".
 */
export function sessionPayload(config, sessionId, facts) {
  const rules = Array.isArray(config?.rules) ? config.rules : []
  return {
    ok: true,
    sessionId: sessionId ?? null,
    override: sessionId === undefined ? null : overrideOf(sessionId),
    defaultRuleIds: defaultRuleIds(config, facts),
    rules: rules.map(ruleSummary),
  }
}

/** Characters the random suffix of a session rule id draws from. */
const ID_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz'

function randomSuffix() {
  const bytes = attempt(() => randomBytes(4)) ?? []
  let suffix = ''
  for (let index = 0; index < 4; index += 1) {
    const byte = typeof bytes[index] === 'number' ? bytes[index] : Math.floor(Math.random() * 256)
    suffix += ID_ALPHABET[byte % ID_ALPHABET.length]
  }
  return suffix
}

function pad2(value) {
  return String(value).padStart(2, '0')
}

/** @returns the `YYYY-MM-DD HH:MM` label a session rule carries. */
export function sessionRuleName(now = new Date()) {
  const date = now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate())
  return '会话自定义 ' + date + ' ' + pad2(now.getHours()) + ':' + pad2(now.getMinutes())
}

/**
 * Build the rule a session's `customText` becomes. `when: {}` leaves every
 * dimension out of effect, so no condition can select it: only the override
 * naming its id injects it.
 * @returns the rule to append, with an id no other rule uses.
 */
export function customRule(config, text, now = new Date()) {
  const taken = new Set((Array.isArray(config?.rules) ? config.rules : []).map(rule => rule?.id))
  const prefix = 'r-sess-' + now.getTime()
  let id = prefix + '-' + randomSuffix()
  while (taken.has(id)) id = prefix + '-' + randomSuffix()
  return { id, name: sessionRuleName(now), enabled: true, text, when: {} }
}

/** Prefix every generated session rule id carries. */
const SESSION_RULE_PREFIX = 'r-sess-'

/**
 * A generated session rule is reachable through an override alone (`when: {}`),
 * and overrides live in memory: once no live override names it, the rule can
 * never inject again and is only dead weight in config.json.
 * @returns whether this is a generated session rule nobody pins any more.
 */
export function isOrphanSessionRule(rule, referenced) {
  const id = typeof rule?.id === 'string' ? rule.id : ''
  return id.startsWith(SESSION_RULE_PREFIX) && isSessionOnly(rule?.when) && !referenced.has(id)
}

/**
 * Drop every generated session rule no live override pins, writing the config
 * back only when something was let go. A rule an operator wrote by hand (any id
 * outside the generated prefix) is never touched.
 * @returns `{ config, removed }` — the config now on disk, and the ids dropped.
 */
function sweepSessionRules(ctx, config) {
  const rules = Array.isArray(config?.rules) ? config.rules : []
  const referenced = referencedRuleIds()
  const kept = rules.filter(rule => !isOrphanSessionRule(rule, referenced))
  if (kept.length === rules.length) return { config, removed: [] }
  const removed = rules.filter(rule => !kept.includes(rule)).map(rule => rule.id)
  try {
    const saved = writeConfig({ ...config, rules: kept })
    logLine(ctx, 'info', 'dropped ' + removed.length + ' orphan session rule(s)')
    return { config: saved, removed }
  } catch (error) {
    logLine(ctx, 'warn', 'session rule sweep failed: ' + messageOf(error))
    return { config, removed: [] }
  }
}

/**
 * Sweep the config as it sits on disk. Called once when the plugin loads (no
 * override from a previous process survives) and after every override change.
 * @returns the ids that were dropped.
 */
export function sweepOrphanSessionRules(ctx) {
  try {
    return sweepSessionRules(ctx, readConfig()).removed
  } catch (error) {
    logLine(ctx, 'warn', 'session rule sweep skipped: ' + messageOf(error))
    return []
  }
}

/** @returns the facts the hook resolves for this session, or undefined when it cannot. */
function factsOf(hooks, sessionId) {
  if (sessionId === undefined || typeof hooks?.factsForSession !== 'function') return undefined
  const facts = attempt(() => hooks.factsForSession(sessionId))
  return facts !== null && typeof facts === 'object' ? facts : undefined
}

async function handleSession(ctx, request, response, hooks) {
  const method = request?.method ?? 'GET'
  if (method === 'GET') {
    if (!isSameOrigin(request)) {
      logLine(ctx, 'warn', 'cross-origin session read refused')
      send(response, 403, { ok: false, error: 'cross-origin session read refused' })
      return
    }
    try {
      const sessionId = sessionIdFromQuery(request)
      const report = readConfigReport()
      const payload = sessionPayload(report.config, sessionId, factsOf(hooks, sessionId))
      if (report.state === 'broken') payload.warning = BROKEN_CONFIG_WARNING
      send(response, 200, payload)
    } catch (error) {
      send(response, 500, { ok: false, error: messageOf(error) })
    }
    return
  }
  if (method !== 'POST' && method !== 'DELETE') {
    send(response, 405, { ok: false, error: 'method ' + method + ' is not allowed' })
    return
  }
  if (!isSameOrigin(request)) {
    logLine(ctx, 'warn', 'cross-origin session write refused')
    send(response, 403, { ok: false, error: 'cross-origin session write refused' })
    return
  }
  if (method === 'DELETE') {
    const sessionId = sessionIdFromQuery(request)
    if (sessionId === undefined) {
      send(response, 400, { ok: false, error: 'sessionId is required' })
      return
    }
    clearOverride(sessionId)
    sweepSessionRules(ctx, readConfig())
    logLine(ctx, 'info', 'session override cleared')
    send(response, 200, { ok: true, sessionId })
    return
  }
  let text
  try {
    text = await readBody(request)
  } catch (error) {
    send(response, error?.status ?? 400, { ok: false, error: messageOf(error) })
    return
  }
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    send(response, 400, { ok: false, error: 'invalid JSON' })
    return
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    send(response, 400, { ok: false, error: 'expected an object of the shape { sessionId, ruleIds, customText }' })
    return
  }
  const rawSessionId = payload.sessionId
  const sessionId = typeof rawSessionId === 'string' && rawSessionId.trim() !== '' ? rawSessionId.trim() : undefined
  if (sessionId === undefined) {
    send(response, 400, { ok: false, error: 'sessionId is required' })
    return
  }
  if (!Array.isArray(payload.ruleIds)) {
    send(response, 400, { ok: false, error: 'ruleIds must be an array of rule ids' })
    return
  }
  const ruleIds = []
  for (const item of payload.ruleIds) {
    if (typeof item !== 'string' || item.trim() === '') {
      send(response, 400, { ok: false, error: 'ruleIds must be an array of rule ids' })
      return
    }
    if (!ruleIds.includes(item.trim())) ruleIds.push(item.trim())
  }
  const customText = payload.customText === undefined || payload.customText === null ? undefined : payload.customText
  if (customText !== undefined && typeof customText !== 'string') {
    send(response, 400, { ok: false, error: 'customText must be a string' })
    return
  }
  if (customText !== undefined && customText.length > MAX_CUSTOM_TEXT_CHARS) {
    send(response, 413, { ok: false, error: 'too large' })
    return
  }
  let config = readConfig()
  const known = new Set((Array.isArray(config.rules) ? config.rules : []).map(rule => rule.id))
  const missing = ruleIds.find(ruleId => !known.has(ruleId))
  if (missing !== undefined) {
    logLine(ctx, 'warn', 'unknown rule id refused: ' + missing)
    send(response, 400, { ok: false, error: 'unknown rule id' })
    return
  }
  if (customText !== undefined && customText.trim() !== '') {
    // Saving the same text a second time must not grow the config: an enabled
    // session-only rule that already carries these exact bytes is reused.
    const reusable = (Array.isArray(config.rules) ? config.rules : []).find(
      rule =>
        typeof rule?.id === 'string' &&
        rule.id.startsWith(SESSION_RULE_PREFIX) &&
        rule?.text === customText &&
        rule?.enabled !== false &&
        isSessionOnly(rule?.when),
    )
    if (reusable !== undefined) {
      if (!ruleIds.includes(reusable.id)) ruleIds.push(reusable.id)
    } else {
      const rule = customRule(config, customText)
      try {
        config = appendRule(rule)
      } catch (error) {
        send(response, error?.status ?? 500, { ok: false, error: messageOf(error) })
        return
      }
      ruleIds.push(rule.id)
    }
  }
  const saved = setOverride(sessionId, ruleIds)
  // A session that replaced its custom text leaves the old generated rule with
  // no override naming it: sweep so config.json does not grow with every edit.
  config = sweepSessionRules(ctx, config).config
  logLine(ctx, 'info', 'session override saved with ' + saved.ruleIds.length + ' rule(s)')
  send(response, 200, { ok: true, session: sessionPayload(config, sessionId, factsOf(hooks, sessionId)) })
}

/**
 * One async fence around a route handler: a synchronous throw and a rejected
 * promise both land in `fail`, so a host that ignores the returned promise still
 * never sees an unhandled rejection. Every handler this module builds is async.
 */
function guarded(ctx, handler) {
  return async (request, response) => {
    try {
      await handler(request, response)
    } catch (error) {
      logLine(ctx, 'warn', 'request failed: ' + messageOf(error))
      attempt(() => {
        if (typeof response?.writeHead !== 'function') return
        if (response.headersSent === true || response.writableEnded === true) return
        send(response, 500, { ok: false, error: 'internal error' })
      })
    }
  }
}

/** @returns the three request handlers bound to this host context; a rejection never escapes. */
export function createHandlers(ctx, hooks = {}) {
  return {
    config: guarded(ctx, (request, response) => handleConfig(ctx, request, response)),
    options: guarded(ctx, (request, response) => handleOptions(ctx, request, response)),
    session: guarded(ctx, (request, response) => handleSession(ctx, request, response, hooks)),
  }
}

function install(ctx, webServer, hooks) {
  const handlers = createHandlers(ctx, hooks)
  const disposers = []
  const routes = [[CONFIG_ROUTE, handlers.config], [OPTIONS_ROUTE, handlers.options], [SESSION_ROUTE, handlers.session]]
  for (const [path, handler] of routes) {
    try {
      disposers.push(webServer.register({ kind: 'exact', path, handler }))
    } catch (error) {
      logLine(ctx, 'warn', 'route ' + path + ' not registered: ' + messageOf(error))
    }
  }
  if (disposers.length === 0) return undefined
  return () => {
    for (const dispose of disposers) {
      attempt(() => {
        if (typeof dispose === 'function') dispose()
      })
    }
  }
}

/**
 * Register every route once per web server; a host without a web server is a
 * no-op rather than a failure.
 * @param hooks - optional `factsForSession(sessionId)`, so GET reports the exact match.
 * @returns whether any route went live.
 */
export function registerRoutes(ctx, hooks) {
  const webServer = attempt(() => ctx?.webServer ?? ctx?.get?.('webServer'))
  if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') return false
  if (registered.has(webServer)) return true
  let dispose
  const run = () => {
    const teardown = install(ctx, webServer, hooks)
    if (typeof teardown !== 'function') return teardown
    dispose = () => {
      registered.delete(webServer)
      teardown()
    }
    return dispose
  }
  try {
    if (typeof ctx.effect === 'function') ctx.effect(run, 'prompt-inject: http routes')
    else run()
  } catch (error) {
    logLine(ctx, 'warn', 'routes not installed: ' + messageOf(error))
  }
  if (typeof dispose !== 'function') return false
  registered.add(webServer)
  return true
}

/**
 * Mount every route now, or wait for a web server the profile loads after this row.
 * @param hooks - optional `factsForSession(sessionId)`, forwarded to the session route.
 * @returns whether the routes are live, or scheduled to go live on injection.
 */
export function mountRoutes(ctx, hooks) {
  if (typeof ctx?.inject !== 'function') return registerRoutes(ctx, hooks)
  try {
    ctx.inject(['webServer'], scoped => {
      if (registerRoutes(scoped, hooks) !== true) registerRoutes(ctx, hooks)
    })
    return true
  } catch (error) {
    logLine(ctx, 'warn', 'webServer injection not requested: ' + messageOf(error))
    return registerRoutes(ctx, hooks)
  }
}
