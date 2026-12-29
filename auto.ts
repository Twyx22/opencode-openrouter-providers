import {
  AUTO_DEFAULTS,
  autoRequestOverride,
  autoRouting,
  configuredOpenRouterModels,
  fetchModelEndpoints,
  formatPrice,
  formatThroughput,
  formatUptime,
  getProviderRouting,
  isAutoCheapestEnabled,
  normalizeModelID,
  readConfig,
  readPreferences,
  selectAutoEndpoint,
  writeProviderRouting,
  type AutoCriteria,
  type AutoPick,
  type AutoStrategy,
  type Endpoint,
  type ModelEndpoints,
} from "./core"

const DEFAULT_REFRESH_MINUTES = 10
const MIN_REFRESH_MINUTES = 1
const MAX_REFRESH_MINUTES = 24 * 60
const ERROR_LOG_COOLDOWN_MS = 5 * 60_000
const FAILOVER_COOLDOWN_MS = 2 * 60_000
const REQUEST_FRESHNESS_MS = 1_000

export interface AutoSettings {
  hardEnabled: boolean
  refreshMinutes: number
  quantizations?: string[]
  excludeServiceTiers?: string[]
  strategy?: AutoStrategy
  minUptime?: number
  minThroughput?: number
  cacheHitRate?: number
  outputShare?: number
}

export interface AutoCheapestOptions {
  configPath?: string
  baseURL?: string
  fetchImpl?: typeof fetch
  resolveApiKey: () => Promise<string | undefined>
  settings: AutoSettings
  log?: (message: string) => void
}

export interface AutoCheapestState {
  modelID: string
  modelName: string
  endpoint: Endpoint
  pick: AutoPick
  routing: Record<string, unknown>
  configPath: string
  changed: boolean
}

interface CacheEntry {
  pick: AutoPick
  modelName: string
  fetchedAt: number
  criteriaKey: string
}

function listFromOption(value: unknown): string[] | undefined {
  const raw =
    Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : typeof value === "string"
        ? value.split(",")
        : undefined
  if (!raw) return undefined
  const cleaned = [...new Set(raw.map((item) => item.trim().toLowerCase()).filter(Boolean))]
  return cleaned.length > 0 ? cleaned : undefined
}

function strategyFromOption(value: unknown): AutoStrategy | undefined {
  return value === "balanced" || value === "price" || value === "speed" ? value : undefined
}

function numberFromOption(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined
  const numeric = typeof value === "number" ? value : Number(value)
  return Number.isFinite(numeric) ? numeric : undefined
}

export function autoSettingsFrom(options: Record<string, unknown>): AutoSettings {
  let hardEnabled = true
  if (typeof options.autoCheapest === "boolean") {
    hardEnabled = options.autoCheapest
  } else {
    const env = process.env.OPENROUTER_PROVIDERS_AUTO_CHEAPEST
    if (env !== undefined) {
      const value = env.trim().toLowerCase()
      if (["0", "false", "off", "no"].includes(value)) hardEnabled = false
    }
  }

  let refreshMinutes = DEFAULT_REFRESH_MINUTES
  const refreshParsed = numberFromOption(options.autoRefreshMinutes ?? process.env.OPENROUTER_PROVIDERS_REFRESH_MINUTES)
  if (refreshParsed !== undefined) {
    refreshMinutes = Math.min(MAX_REFRESH_MINUTES, Math.max(MIN_REFRESH_MINUTES, refreshParsed))
  }

  const quantizations =
    listFromOption(options.autoQuantizations) ??
    listFromOption(process.env.OPENROUTER_PROVIDERS_AUTO_QUANTIZATIONS)

  const excludeServiceTiers =
    listFromOption(options.autoExcludeServiceTiers) ??
    listFromOption(process.env.OPENROUTER_PROVIDERS_EXCLUDE_SERVICE_TIERS)

  const strategy =
    strategyFromOption(options.autoStrategy) ??
    strategyFromOption(process.env.OPENROUTER_PROVIDERS_AUTO_STRATEGY)

  const minUptimeRaw = numberFromOption(options.autoMinUptime ?? process.env.OPENROUTER_PROVIDERS_MIN_UPTIME)
  const minUptime = minUptimeRaw === undefined ? undefined : Math.min(100, Math.max(0, minUptimeRaw))

  const minThroughputRaw = numberFromOption(
    options.autoMinThroughput ?? process.env.OPENROUTER_PROVIDERS_MIN_THROUGHPUT,
  )
  const minThroughput = minThroughputRaw === undefined ? undefined : Math.max(0, minThroughputRaw)

  const cacheHitRateRaw = numberFromOption(options.autoCacheHitRate ?? process.env.OPENROUTER_PROVIDERS_CACHE_HIT_RATE)
  const cacheHitRate = cacheHitRateRaw === undefined ? undefined : Math.min(100, Math.max(0, cacheHitRateRaw))

  const outputShareRaw = numberFromOption(options.autoOutputShare ?? process.env.OPENROUTER_PROVIDERS_OUTPUT_SHARE)
  const outputShare = outputShareRaw === undefined ? undefined : Math.min(100, Math.max(0, outputShareRaw))

  return {
    hardEnabled,
    refreshMinutes,
    ...(quantizations ? { quantizations } : {}),
    ...(excludeServiceTiers ? { excludeServiceTiers } : {}),
    ...(strategy ? { strategy } : {}),
    ...(minUptime !== undefined ? { minUptime } : {}),
    ...(minThroughput !== undefined ? { minThroughput } : {}),
    ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
    ...(outputShare !== undefined ? { outputShare } : {}),
  }
}

function criteriaKey(criteria: AutoCriteria): string {
  return JSON.stringify([
    criteria.quantizations ?? [],
    criteria.excludeServiceTiers ?? [],
    criteria.strategy,
    criteria.minUptime,
    criteria.minThroughput,
    criteria.cacheHitRate,
    criteria.outputShare,
  ])
}

/**
 * Auto-cheapest service:
 * - picks the best endpoint from live OpenRouter data using price, uptime and throughput;
 * - reapplies fresh data on every model request and every resolved model;
 * - writes the selected routing to the model config in OpenCode;
 * - overrides the final request body so the current request is guaranteed to use it;
 * - falls over to the next best endpoint after a provider HTTP failure.
 */
export class AutoCheapestService {
  private readonly cache = new Map<string, CacheEntry>()
  private readonly inflight = new Map<string, Promise<AutoCheapestState | undefined>>()
  private readonly tracked = new Set<string>()
  private readonly controllers = new Set<AbortController>()
  private readonly failedUntil = new Map<string, Map<string, number>>()
  private readonly lastErrorLog = new Map<string, number>()
  private readonly ttlMs: number
  private readonly log: (message: string) => void
  private timer: ReturnType<typeof setInterval> | undefined
  private debounce: ReturnType<typeof setTimeout> | undefined
  private started = false
  private stopped = false

  constructor(private readonly options: AutoCheapestOptions) {
    const minutes = Math.min(
      MAX_REFRESH_MINUTES,
      Math.max(MIN_REFRESH_MINUTES, options.settings.refreshMinutes || DEFAULT_REFRESH_MINUTES),
    )
    this.ttlMs = minutes * 60_000
    this.log = options.log ?? ((message) => console.log(`[openrouter-providers] ${message}`))
  }

  isEnabled(): boolean {
    if (this.options.settings.hardEnabled === false) return false
    return isAutoCheapestEnabled(this.options.configPath)
  }

  reportError(modelID: string, error: unknown): void {
    const now = Date.now()
    const last = this.lastErrorLog.get(modelID) ?? 0
    if (now - last < ERROR_LOG_COOLDOWN_MS) return
    this.lastErrorLog.set(modelID, now)
    const message = error instanceof Error ? error.message : String(error)
    this.log(`auto-cheapest skipped for ${modelID}: ${message}`)
  }

  /** Records a provider failure so the next selection fails over to the next best endpoint. */
  reportFailure(modelIDInput: string, status: number): void {
    if (!(status === 404 || status === 408 || status === 429 || status >= 500)) return
    let modelID: string
    try {
      modelID = normalizeModelID(modelIDInput)
    } catch {
      return
    }
    const entry = this.cache.get(modelID)
    const tag = entry?.pick.endpoint?.tag
    if (!tag) return
    let failed = this.failedUntil.get(modelID)
    if (!failed) {
      failed = new Map()
      this.failedUntil.set(modelID, failed)
    }
    failed.set(tag, Date.now() + FAILOVER_COOLDOWN_MS)
    this.cache.delete(modelID)
    this.log(`auto-cheapest failover: ${tag} returned HTTP ${status} for ${modelID}; will switch to the next endpoint`)
  }

  private activeFailedTags(modelID: string): string[] {
    const failed = this.failedUntil.get(modelID)
    if (!failed) return []
    const now = Date.now()
    const active: string[] = []
    for (const [tag, until] of failed) {
      if (until > now) active.push(tag)
      else failed.delete(tag)
    }
    if (failed.size === 0) this.failedUntil.delete(modelID)
    return active
  }

  /** Effective criteria: stored preferences, then plugin/env defaults, then built-in defaults. */
  criteria(): AutoCriteria & {
    strategy: AutoStrategy
    minUptime: number
    minThroughput: number
    cacheHitRate: number
    outputShare: number
  } {
    const prefs = readPreferences(this.options.configPath)
    const settings = this.options.settings
    return {
      strategy: prefs.autoStrategy ?? settings.strategy ?? AUTO_DEFAULTS.strategy,
      minUptime: prefs.autoMinUptime ?? settings.minUptime ?? AUTO_DEFAULTS.minUptime,
      minThroughput: prefs.autoMinThroughput ?? settings.minThroughput ?? AUTO_DEFAULTS.minThroughput,
      cacheHitRate: prefs.autoCacheHitRate ?? settings.cacheHitRate ?? AUTO_DEFAULTS.cacheHitRate,
      outputShare: prefs.autoOutputShare ?? settings.outputShare ?? AUTO_DEFAULTS.outputShare,
      quantizations: prefs.autoQuantizations ?? settings.quantizations,
      excludeServiceTiers: prefs.autoExcludeServiceTiers ?? settings.excludeServiceTiers,
    }
  }

  private async fetchSelection(
    modelID: string,
    options: { force?: boolean; maxAgeMs?: number } = {},
  ): Promise<CacheEntry> {
    const criteria = this.criteria()
    const key = criteriaKey(criteria)
    const cached = this.cache.get(modelID)
    const compatible = cached && cached.criteriaKey === key ? cached : undefined
    if (compatible) {
      const age = Date.now() - compatible.fetchedAt
      const maxAge = options.force ? -1 : (options.maxAgeMs ?? this.ttlMs)
      if (age < maxAge) return compatible
    }

    const controller = new AbortController()
    this.controllers.add(controller)
    let model: ModelEndpoints
    try {
      const apiKey = await this.options.resolveApiKey()
      model = await fetchModelEndpoints(modelID, {
        apiKey,
        baseURL: this.options.baseURL,
        fetchImpl: this.options.fetchImpl,
        signal: controller.signal,
      })
    } catch (error) {
      this.controllers.delete(controller)
      // Keep serving the last known selection while OpenRouter is temporarily unreachable.
      if (compatible) return compatible
      throw error
    }
    this.controllers.delete(controller)

    const failedTags = this.activeFailedTags(modelID)
    const pick = selectAutoEndpoint(model, { ...criteria, excludeTags: failedTags })
    if (!pick.endpoint) {
      const quantNote = criteria.quantizations?.length
        ? ` and quantization ${criteria.quantizations.join("/")}`
        : ""
      const tierNote = criteria.excludeServiceTiers?.length
        ? ` excluding service tiers ${criteria.excludeServiceTiers.join("/")}`
        : ""
      throw new Error(
        model.endpoints.length === 0
          ? "router model without provider endpoints (openrouter/auto, openrouter/free); skipping"
          : criteria.quantizations?.length || criteria.excludeServiceTiers?.length
            ? `no healthy endpoint with known pricing${quantNote}${tierNote}`
            : "no healthy endpoint with known prompt/completion pricing",
      )
    }
    const entry: CacheEntry = {
      pick,
      modelName: model.name,
      fetchedAt: Date.now(),
      criteriaKey: key,
    }
    this.cache.set(modelID, entry)
    return entry
  }

  private async ensureApplied(
    modelIDInput: string,
    options: { force?: boolean; maxAgeMs?: number } = {},
  ): Promise<AutoCheapestState | undefined> {
    const modelID = normalizeModelID(modelIDInput)
    if (this.stopped || !this.isEnabled()) return undefined

    const existing = this.inflight.get(modelID)
    if (existing) return existing

    const task = (async (): Promise<AutoCheapestState | undefined> => {
      const entry = await this.fetchSelection(modelID, options)
      if (this.stopped || !this.isEnabled()) return undefined
      const endpoint = entry.pick.endpoint!
      const routing = autoRouting(endpoint)
      const config = readConfig(this.options.configPath)
      const previous = getProviderRouting(config.json, modelID)
      const changed = JSON.stringify(previous ?? null) !== JSON.stringify(routing)
      if (changed) {
        if (this.stopped || !this.isEnabled()) return undefined
        writeProviderRouting(config, modelID, routing)
        const top = entry.pick.candidates[0]
        this.log(
          `auto-cheapest ${modelID} -> ${endpoint.tag} (${formatPrice(endpoint.promptPerMillion)}/M in, ${formatPrice(endpoint.completionPerMillion)}/M out, adjusted score $${(top?.adjustedPrice ?? 0).toFixed(4)}/M, uptime ${formatUptime(top?.uptime ?? null)}, throughput ${formatThroughput(top?.throughput ?? null)} tok/s, strategy ${entry.pick.strategy})`,
        )
      }
      this.tracked.add(modelID)
      return {
        modelID,
        modelName: entry.modelName,
        endpoint,
        pick: entry.pick,
        routing,
        configPath: config.path,
        changed,
      }
    })()

    this.inflight.set(modelID, task)
    const cleanup = () => {
      if (this.inflight.get(modelID) === task) this.inflight.delete(modelID)
    }
    void task.then(cleanup, cleanup)
    return task
  }

  /** Used by the openrouter_auto tool: force-refresh and apply the best endpoint now. */
  async applyNow(modelIDInput: string): Promise<AutoCheapestState | undefined> {
    const modelID = normalizeModelID(modelIDInput)
    const existing = this.inflight.get(modelID)
    if (existing) await existing.catch(() => undefined)
    return this.ensureApplied(modelID, { force: true })
  }

  /**
   * Per-request override applied immediately to the outgoing request.
   * With `force: true` (used at the start of every model request in the context/compaction/generate/title hooks) the
   * OpenRouter endpoint catalog is re-fetched and the selection is recomputed even if the cache is younger than
   * REQUEST_FRESHNESS_MS. Without it, the selection refreshed by the current request is reused; a missing cache
   * (e.g. after an HTTP failure invalidated it for failover) triggers a fresh selection anyway.
   */
  async providerOverride(
    modelIDInput: string,
    options: { force?: boolean } = {},
  ): Promise<Record<string, unknown> | undefined> {
    if (this.stopped || !this.isEnabled()) return undefined
    const state = await this.ensureApplied(
      modelIDInput,
      options.force ? { force: true } : { maxAgeMs: REQUEST_FRESHNESS_MS },
    )
    return state ? autoRequestOverride(state.endpoint) : undefined
  }

  /** Returns the selected endpoint for a model without requiring it to be resolved elsewhere. */
  async selectFor(modelIDInput: string): Promise<Endpoint | undefined> {
    try {
      const state = await this.ensureApplied(modelIDInput, { maxAgeMs: REQUEST_FRESHNESS_MS })
      return state?.endpoint
    } catch (error) {
      this.reportError(modelIDInput, error)
      return undefined
    }
  }

  start(): void {
    if (this.started || this.stopped || this.options.settings.hardEnabled === false) return
    this.started = true
    void this.initialReconcile()
    this.timer = setInterval(() => {
      void this.refreshAll()
    }, this.ttlMs)
    this.timer.unref?.()
  }

  private trackedFromConfig(): string[] {
    try {
      const config = readConfig(this.options.configPath)
      return configuredOpenRouterModels(config.json)
    } catch {
      return []
    }
  }

  private async initialReconcile(): Promise<void> {
    try {
      for (const modelID of this.trackedFromConfig()) this.tracked.add(modelID)
      for (const modelID of [...this.tracked]) {
        if (this.stopped || !this.isEnabled()) return
        try {
          await this.ensureApplied(modelID, { force: true })
        } catch (error) {
          this.reportError(modelID, error)
        }
      }
    } catch (error) {
      this.reportError("configured models", error)
    }
  }

  private async refreshAll(): Promise<void> {
    if (this.stopped || !this.isEnabled()) return
    for (const modelID of this.trackedFromConfig()) this.tracked.add(modelID)
    for (const modelID of [...this.tracked]) {
      if (this.stopped || !this.isEnabled()) return
      try {
        await this.ensureApplied(modelID, { force: true })
      } catch (error) {
        this.reportError(modelID, error)
      }
    }
  }

  /** Debounced reconcile after configuration changes; skips writing when the selected routing is already applied. */
  onConfigUpdated(): void {
    if (this.stopped || !this.isEnabled()) return
    if (this.debounce) clearTimeout(this.debounce)
    this.debounce = setTimeout(() => {
      this.debounce = undefined
      void this.reconcileTracked()
    }, 250)
    this.debounce.unref?.()
  }

  private async reconcileTracked(): Promise<void> {
    if (this.stopped || !this.isEnabled()) return
    for (const modelID of this.trackedFromConfig()) this.tracked.add(modelID)
    for (const modelID of [...this.tracked]) {
      if (this.stopped || !this.isEnabled()) return
      try {
        await this.ensureApplied(modelID)
      } catch (error) {
        this.reportError(modelID, error)
      }
    }
  }

  stop(): void {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    if (this.debounce) {
      clearTimeout(this.debounce)
      this.debounce = undefined
    }
    for (const controller of this.controllers) {
      try {
        controller.abort()
      } catch {}
    }
    this.controllers.clear()
    this.inflight.clear()
  }
}
