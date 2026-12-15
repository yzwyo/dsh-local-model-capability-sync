/**
 * Keep every local model route's context window, output limit and selectable
 * reasoning levels in step with the local server that serves it (Strata,
 * Basalt, or another OpenAI-compatible local engine).
 *
 * DSH 0.3 reads a model's context window from the route config only: its
 * `/v1/models` interrogation is a settings-page helper that stores nothing.
 * This plugin resolves the capacities a model would serve with and, when they
 * differ from the `llm-pi-ai` row, rewrites just those fields through
 * `configEditor`, which applies through the normal Loader path.
 *
 * Sources:
 *  1. The URLs listed in this plugin's `config.endpoints` are asked at
 *     `{baseURL}/models`. A URL may be written as `127.0.0.1:8081`, with or
 *     without `http://` and `/v1`.
 *  2. With an empty list, each `llm-pi-ai` provider whose `baseURL` is a
 *     loopback address is asked instead. Changing the engine or its port
 *     therefore only requires changing that route's `baseURL`.
 *  3. For the `strata` provider, when `config.launcherRunDir` names the
 *     StrataDeck launcher's `run` directory, that directory's per-profile files
 *     remain a fallback for models that are not loaded today: their
 *     `--max-context` argument is the value that profile would serve.
 *
 * Triggers: plugin load (Harness start) and every new session.
 * Every outcome is appended to `<tmp>/local-model-capability-sync.log`.
 */

import z from '@deepseek-ai/schemastery'
import { appendFileSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const LAUNCHER_PROVIDER = 'strata'
/* Servers that do not advertise an output limit can still generate up to
 * context minus the small reserve the Strata launcher profiles used. */
const OUTPUT_RESERVE = 8
/* A server that reports no output limit gets this conservative per-response
 * cap instead of context minus the reserve: DSH charges maxTokens against the
 * same window, keeps it for compaction pressure and needs the rest for
 * messages, so a cap of nearly the whole context leaves no room to compact. */
const DEFAULT_MAX_OUTPUT_TOKENS = 32768
/* pi-ai's selectable reasoning levels, in DSH's canonical escalation order. */
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const TIMEOUT_MS = 6000
const COOLDOWN_MS = 1500
/* Deferred past the stack that loaded this plugin: configEditor writes run in
 * the Loader's HMR transaction, and a nested one is refused. */
const DEFER_MS = 100
const LOG_PATH = join(tmpdir(), 'local-model-capability-sync.log')
const LOG_MAX_BYTES = 262144

export const name = 'local-model-capability-sync'
export const inject = ['configEditor']

/** A form-editable field; changes are persisted by DSH Settings/configEditor. */
const editable = (schema) => schema.extra('volatile', true)

export const Config = z.object({
  endpoints: editable(z.array(z.string())).description(
    'Local OpenAI-compatible API base URLs to read model context, output and reasoning capabilities from, for example http://127.0.0.1:8081/v1. Add as many as needed; an empty list still follows loopback providers configured in llm-pi-ai.',
  ),
  maxOutputTokens: editable(z.number().step(1).min(1).default(DEFAULT_MAX_OUTPUT_TOKENS)).description(
    'Per-response output cap written as the model maxTokens when the server advertises no output limit. Keep it well below the context window so DSH keeps room for messages and compaction (default 32768).',
  ),
  launcherRunDir: editable(z.string().default('')).description(
    'Optional StrataDeck launcher run directory, for example C:\\StrataDeck\\run. Its saved per-profile JSON files are a fallback for strata models that are not loaded now. Leave empty to skip that fallback.',
  ),
}).loose()

function log(line) {
  try {
    if (statSync(LOG_PATH, { throwIfNoEntry: false })?.size > LOG_MAX_BYTES) return
  } catch {
    /* first write, or unreadable: appending still tells us more than dropping it */
  }
  try {
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${line}\n`)
  } catch {
    /* diagnostics must never break the sync */
  }
}

function positive(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

/** Match keys ignore case, dashes, underscores and spaces: `AD-IQ4_XS` === `ad iq4 xs`. */
function normalize(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** Read a volatile Config field whether it is a live reference or a plain value. */
function valueOf(field) {
  return field !== null && typeof field === 'object' && typeof field.get === 'function'
    ? field.get()
    : field
}

/** URLs the user entered in the plugin configuration form. */
function configuredEndpoints(config) {
  const raw = valueOf(config?.endpoints)
  if (!Array.isArray(raw)) return []
  return raw
    .map((entry) => typeof valueOf(entry) === 'string' ? valueOf(entry).trim() : '')
    .filter((entry) => entry.length > 0)
}

/**
 * Normalize one API address to an OpenAI-compatible base URL. A missing scheme
 * defaults to http, a bare host/port gets `/v1`, and a pasted `/models` suffix
 * is removed; the models request then always appends `/models`.
 */
function normalizeEndpoint(raw) {
  let input = String(raw ?? '').trim()
  if (input.length === 0) return undefined
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) input = `http://${input}`
  let url
  try {
    url = new URL(input)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  let path = url.pathname.replace(/\/+$/, '')
  if (/\/models$/i.test(path)) path = path.slice(0, -'/models'.length)
  if (path.length === 0) path = '/v1'
  url.pathname = path
  url.search = ''
  url.hash = ''
  return url.toString().replace(/\/+$/, '')
}

function isLoopback(hostname) {
  return hostname === 'localhost'
    || hostname === '127.0.0.1'
    || hostname === '::1'
    || hostname === '[::1]'
}

function note(target, key, capacity, source) {
  const previous = target.get(key)
  /* A live reading outranks a launcher profile; never replace it with a guess. */
  if (previous !== undefined && (previous.live || !source.live)) return
  target.set(key, { ...capacity, source: source.label, live: source.live === true })
}

/** Providers in `config` that list explicit models. */
function providersWithModels(config) {
  const providers = config?.providers
  if (providers === null || typeof providers !== 'object') return []
  const found = []
  for (const [providerName, provider] of Object.entries(providers)) {
    if (provider === null || typeof provider !== 'object') continue
    if (!Array.isArray(provider.models) || provider.models.length === 0) continue
    found.push({
      providerName,
      provider,
      baseURL: typeof provider.baseURL === 'string' ? provider.baseURL : undefined,
    })
  }
  return found
}

function isLoopbackBaseURL(baseURL) {
  if (typeof baseURL !== 'string' || baseURL.length === 0) return false
  try {
    return isLoopback(new URL(baseURL).hostname)
  } catch {
    return false
  }
}

/**
 * Selectable reasoning levels from a model's metadata. Basalt reports
 * `reasoning.supported_efforts`; other local servers may use one of the other
 * common spellings. DSH only accepts pi-ai's level keys and needs one real
 * level besides `off`, so unknown or off-only answers are ignored.
 */
function reasoningEffortsFrom(raw) {
  const lists = [
    raw?.reasoning?.supported_efforts,
    raw?.reasoning?.efforts,
    raw?.reasoning_efforts,
    raw?.reasoningEfforts,
    raw?.supported_reasoning_efforts,
    raw?.capabilities?.reasoning?.efforts,
    raw?.meta?.reasoning?.supported_efforts,
  ]
  const listed = lists.find((value) => Array.isArray(value))
  if (listed === undefined) return undefined
  const present = new Set()
  for (const entry of listed) {
    if (typeof entry !== 'string') continue
    const level = entry.trim().toLowerCase()
    if (level === 'none' || level === 'off') present.add('off')
    else if (THINKING_LEVELS.includes(level)) present.add(level)
  }
  if (![...present].some((level) => level !== 'off')) return undefined
  const efforts = {}
  for (const level of THINKING_LEVELS) {
    if (!present.has(level)) continue
    efforts[level] = level === 'off' ? null : level
  }
  return efforts
}

function sameReasoningEfforts(current, next) {
  if (current === null || typeof current !== 'object' || Array.isArray(current)) return false
  const currentKeys = Object.keys(current)
  const nextKeys = Object.keys(next)
  if (currentKeys.length !== nextKeys.length) return false
  for (const key of nextKeys) {
    if (!Object.hasOwn(current, key)) return false
    if ((current[key] ?? null) !== (next[key] ?? null)) return false
  }
  return true
}

/** Capacities the server advertises for the models it has loaded right now. */
async function readLive(baseURL, signal, fallbackMaxTokens) {
  const endpoint = `${baseURL.replace(/\/+$/, '')}/models`
  const response = await fetch(endpoint, { signal })
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
  const body = await response.json()
  const listed = Array.isArray(body?.data)
    ? body.data
    : Array.isArray(body?.models) ? body.models : []
  const found = new Map()
  for (const raw of listed) {
    if (raw === null || typeof raw !== 'object') continue
    if (typeof raw.id !== 'string' || raw.id.length === 0) continue
    const contextWindow = positive(raw.context_length)
      ?? positive(raw.max_model_len)
      ?? positive(raw.limit?.context)
      ?? positive(raw.meta?.n_ctx)
    let maxTokens = positive(raw.limit?.output)
      ?? positive(raw.max_tokens)
      ?? positive(raw.meta?.llamaswap?.max_output_tokens)
    if (contextWindow !== undefined && maxTokens === undefined) {
      maxTokens = Math.max(1, Math.min(fallbackMaxTokens, contextWindow - OUTPUT_RESERVE))
    } else if (contextWindow !== undefined && maxTokens !== undefined) {
      maxTokens = Math.min(maxTokens, Math.max(1, contextWindow - OUTPUT_RESERVE))
    }
    const reasoningEfforts = reasoningEffortsFrom(raw)
    if (contextWindow === undefined && maxTokens === undefined && reasoningEfforts === undefined) continue
    const capacity = {
      ...contextWindow === undefined ? {} : { contextWindow },
      ...maxTokens === undefined ? {} : { maxTokens },
      ...reasoningEfforts === undefined ? {} : { reasoningEfforts },
    }
    note(found, normalize(raw.id), capacity, { label: `live:${endpoint}`, live: true })
  }
  return found
}

/**
 * Capacities the launcher's saved profiles would serve. Each profile file
 * carries its own `--max-context`, so a model that is not loaded today still
 * has the value it will start with. `base_model` is deliberately ignored: the
 * launcher duplicates it across profiles.
 */
function readLauncher(runDir, fallbackMaxTokens) {
  const found = new Map()
  const dir = typeof runDir === 'string' ? runDir.trim() : ''
  if (dir.length === 0) return found
  let names = []
  try {
    names = readdirSync(dir).filter((name) => name.toLowerCase().endsWith('.json'))
  } catch (error) {
    log(`launcher: cannot read ${dir} (${String(error?.message ?? error)})`)
    return found
  }
  for (const name of names) {
    if (name === 'launcher_state.json') continue
    let raw
    try {
      raw = JSON.parse(readFileSync(join(dir, name), 'utf8'))
    } catch {
      continue
    }
    const args = Array.isArray(raw?.args) ? raw.args.map(String) : []
    const index = args.indexOf('--max-context')
    if (index < 0) continue
    const value = Number(args[index + 1])
    if (!Number.isInteger(value) || value <= 0) continue
    const capacity = {
      contextWindow: value,
      maxTokens: Math.max(1, Math.min(fallbackMaxTokens, value - OUTPUT_RESERVE)),
    }
    const profile = name.replace(/\.json$/i, '')
    const source = { label: `launcher:${profile}` }
    note(found, normalize(profile), capacity, source)
    if (typeof raw.model_name === 'string') note(found, normalize(raw.model_name), capacity, source)
  }
  return found
}

/**
 * Return a copy of `config` with the resolved capacities written onto the
 * matching models, or `null` when nothing would change. `capacitiesByProvider`
 * maps provider names to per-model capacity maps.
 */
function synchronize(config, capacitiesByProvider) {
  const next = structuredClone(config)
  const providers = next?.providers
  if (providers === null || typeof providers !== 'object') return null
  let changed = false
  for (const [providerName, provider] of Object.entries(providers)) {
    const capacities = capacitiesByProvider.get(providerName)
    if (capacities === undefined || capacities.size === 0) continue
    const models = provider?.models
    if (!Array.isArray(models)) continue
    for (const model of models) {
      if (model === null || typeof model !== 'object') continue
      const capacity = capacities.get(normalize(model.id)) ?? capacities.get(normalize(model.name))
      if (capacity === undefined) {
        log(`model ${providerName}/${String(model.id)}: no live or launcher capacity, left unchanged`)
        continue
      }
      log(`model ${providerName}/${String(model.id)}: resolved ${String(capacity.contextWindow)}/${String(capacity.maxTokens)} from ${capacity.source}`)
      if (capacity.contextWindow !== undefined && model.contextWindow !== capacity.contextWindow) {
        log(`model ${providerName}/${String(model.id)}: contextWindow ${String(model.contextWindow)} -> ${String(capacity.contextWindow)} (${capacity.source})`)
        model.contextWindow = capacity.contextWindow
        changed = true
      }
      if (capacity.maxTokens !== undefined && model.maxTokens !== capacity.maxTokens) {
        log(`model ${providerName}/${String(model.id)}: maxTokens ${String(model.maxTokens)} -> ${String(capacity.maxTokens)} (${capacity.source})`)
        model.maxTokens = capacity.maxTokens
        changed = true
      }
      if (capacity.reasoningEfforts !== undefined && !sameReasoningEfforts(model.reasoningEfforts, capacity.reasoningEfforts)) {
        log(`model ${providerName}/${String(model.id)}: reasoningEfforts ${JSON.stringify(model.reasoningEfforts)} -> ${JSON.stringify(capacity.reasoningEfforts)} (${capacity.source})`)
        model.reasoningEfforts = structuredClone(capacity.reasoningEfforts)
        changed = true
      }
    }
  }
  return changed ? next : null
}

/**
 * Find the row that serves `llm-pi-ai` providers. Row identities are
 * loader entry ids (`include:llm-pi-ai`) rather than package names, so match on
 * the effective configuration instead of a name.
 */
function findRow(ctx) {
  const rows = ctx.configEditor.configuration() ?? []
  let chosen
  for (const row of rows) {
    const effective = { ...(row?.inherited ?? {}), ...(row?.override ?? {}) }
    const providers = providersWithModels(effective)
    if (providers.length === 0) continue
    const id = String(row?.entry?.options?.id ?? '')
    const moduleName = String(row?.entry?.options?.name ?? '')
    /* Prefer the row that actually owns the llm-pi-ai providers, so another
     * row that happens to carry a `providers` table cannot shadow it. */
    const preferred = id === 'llm-pi-ai' || moduleName.includes('llm-pi-ai')
    if (chosen === undefined || (preferred && !chosen.preferred)) {
      chosen = { row, effective, providers, preferred }
    }
  }
  if (chosen === undefined) {
    log(`no row serves a provider with explicit models (checked ${String(rows.length)} rows)`)
    return undefined
  }
  log(`row ${String(chosen.row?.entry?.id)} serves providers ${JSON.stringify(chosen.providers.map((entry) => entry.providerName))}`)
  return chosen
}

async function synchronizeRoute(ctx, trigger, config) {
  const match = findRow(ctx)
  if (match === undefined) return

  /* A non-empty configured list is authoritative; an empty list falls back to
   * loopback providers configured in llm-pi-ai. */
  const endpoints = new Map()
  for (const raw of configuredEndpoints(config)) {
    const normalized = normalizeEndpoint(raw)
    if (normalized === undefined) {
      log(`${trigger}: ignoring invalid configured endpoint ${JSON.stringify(raw)}`)
      continue
    }
    const entry = endpoints.get(normalized) ?? { url: normalized, providerNames: new Set(), configured: false, order: endpoints.size }
    entry.configured = true
    endpoints.set(normalized, entry)
  }
  if (endpoints.size === 0) {
    for (const { providerName, baseURL } of match.providers) {
      if (!isLoopbackBaseURL(baseURL)) continue
      const normalized = normalizeEndpoint(baseURL)
      if (normalized === undefined) {
        log(`${trigger}: ignoring invalid baseURL ${JSON.stringify(baseURL)} for provider ${providerName}`)
        continue
      }
      const entry = endpoints.get(normalized) ?? { url: normalized, providerNames: new Set(), configured: false, order: endpoints.size }
      entry.providerNames.add(providerName)
      endpoints.set(normalized, entry)
    }
  } else {
    /* A configured URL that exactly matches a provider baseURL updates only that
     * provider; other configured URLs are matched by model id across providers. */
    for (const { providerName, baseURL } of match.providers) {
      const normalized = normalizeEndpoint(baseURL)
      if (normalized === undefined) continue
      const entry = endpoints.get(normalized)
      if (entry !== undefined) entry.providerNames.add(providerName)
    }
  }
  log(`${trigger}: endpoints ${JSON.stringify([...endpoints.values()].map((entry) => ({
    url: entry.url,
    configured: entry.configured,
    providers: [...entry.providerNames],
  })))}`)

  const liveSources = []
  const fallbackMaxTokens = positive(valueOf(config?.maxOutputTokens)) ?? DEFAULT_MAX_OUTPUT_TOKENS
  await Promise.all([...endpoints.values()].map(async (entry) => {
    try {
      const capacities = await readLive(entry.url, AbortSignal.timeout(TIMEOUT_MS), fallbackMaxTokens)
      log(`${trigger}: ${entry.url} live models ${JSON.stringify([...capacities.keys()])}`)
      if (capacities.size > 0) {
        liveSources.push({ order: entry.order, url: entry.url, capacities, providerNames: entry.providerNames })
      }
    } catch (error) {
      const reason = String(error?.message ?? error)
      log(`${trigger}: live read ${entry.url}/models FAILED ${reason}`)
    }
  }))
  liveSources.sort((left, right) => left.order - right.order)

  const launcher = readLauncher(valueOf(config?.launcherRunDir), fallbackMaxTokens)
  const capacitiesByProvider = new Map()
  for (const { providerName, provider } of match.providers) {
    const models = Array.isArray(provider.models) ? provider.models : []
    const capacities = new Map()
    for (const model of models) {
      if (model === null || typeof model !== 'object') continue
      const keys = [normalize(model.id), normalize(model.name)]
        .filter((key, index, all) => key.length > 0 && all.indexOf(key) === index)
      let resolved
      for (const source of liveSources) {
        if (source.providerNames.size > 0 && !source.providerNames.has(providerName)) continue
        for (const key of keys) {
          const capacity = source.capacities.get(key)
          if (capacity !== undefined) {
            resolved = { ...capacity, source: `live:${source.url}/models`, live: true }
            break
          }
        }
        if (resolved !== undefined) break
      }
      if (resolved === undefined && providerName === LAUNCHER_PROVIDER) {
        for (const key of keys) {
          const capacity = launcher.get(key)
          if (capacity !== undefined) {
            resolved = capacity
            break
          }
        }
      }
      if (resolved !== undefined) capacities.set(keys[0] ?? normalize(model.id), resolved)
    }
    if (capacities.size > 0) capacitiesByProvider.set(providerName, capacities)
  }
  const sourceSummary = [...capacitiesByProvider.entries()].map(([providerName, models]) => [providerName, [...models.entries()]])
  log(`${trigger}: sources ${JSON.stringify(sourceSummary)}`)
  if (capacitiesByProvider.size === 0) return

  /* Decide from the values the route actually serves, then write only on a real difference. */
  if (synchronize(match.effective, capacitiesByProvider) === null) {
    log(`${trigger}: route already matches, no write`)
    return
  }

  await ctx.configEditor.editRow(match.row.entry, (current, inherited) => {
    const base = { ...(inherited ?? {}), ...(current ?? {}) }
    return synchronize(base, capacitiesByProvider) ?? base
  })
  log(`${trigger}: editRow applied`)
}

export function apply(ctx, config) {
  let inFlight = false
  let settledAt = 0
  const timers = new Set()

  const run = (trigger) => {
    if (inFlight) return
    if (Date.now() - settledAt < COOLDOWN_MS) return
    inFlight = true
    void synchronizeRoute(ctx, trigger, config)
      .catch((error) => {
        const reason = String(error?.message ?? error)
        if (reason.includes('HMR transactions cannot be nested')) {
          /* A write from inside the HMR transaction can never succeed, and a
           * timer created here inherits that transaction context. The next
           * session/created event runs outside it and retries naturally. */
          log(`${trigger}: write deferred by an active HMR transaction; retry on the next session or restart`)
        } else {
          log(`${trigger}: FAILED ${reason}`)
        }
      })
      .finally(() => {
        inFlight = false
        settledAt = Date.now()
      })
  }

  const schedule = (trigger) => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      run(trigger)
    }, DEFER_MS)
    timers.add(timer)
  }

  ctx.effect(() => () => {
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
  })
  ctx.on('session/created', () => schedule('session/created'))
  schedule('load')
}
