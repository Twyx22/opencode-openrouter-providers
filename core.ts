import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { applyEdits, modify, parse, printParseErrorCode, type ParseError } from "jsonc-parser"

export const OPENROUTER_API_BASE = "https://openrouter.ai/api/v1"
export const OPENCODE_CONFIG_SCHEMA = "https://opencode.ai/config.json"

export type SortKey = "price" | "throughput" | "latency" | "uptime" | "context" | "name"
export type RoutingSort = "price" | "throughput" | "latency"
export type RoutingMode = "pin" | "only" | "order" | "ignore" | "filters" | "auto"
export type DataCollection = "allow" | "deny"
export type AutoStrategy = "balanced" | "price" | "speed"

export const AUTO_DEFAULTS: Readonly<{
  strategy: AutoStrategy
  minUptime: number
  minThroughput: number
  cacheHitRate: number
  outputShare: number
}> = {
  strategy: "balanced",
  minUptime: 95,
  minThroughput: 30,
  // Typical coding-agent token mix: 90% of input tokens are prompt-cache reads and 5% of all tokens are output.
  cacheHitRate: 90,
  outputShare: 5,
}

export interface Endpoint {
  tag: string
  providerName: string
  endpointName: string
  modelID: string
  quantization: string | null
  contextLength: number | null
  maxCompletionTokens: number | null
  promptPerMillion: number | null
  completionPerMillion: number | null
  cacheReadPerMillion: number | null
  cacheWritePerMillion: number | null
  supportedParameters: string[]
  supportsTools: boolean
  supportsReasoning: boolean
  status: number
  healthy: boolean
  uptime5m: number | null
  uptime30m: number | null
  uptime1d: number | null
  latencyP50Ms: number | null
  throughputP50: number | null
  serviceTier: string | null
}

export interface ModelEndpoints {
  modelID: string
  name: string
  endpoints: Endpoint[]
  fetchedAt: string
}

export interface FetchOptions {
  apiKey?: string
  baseURL?: string
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}

export interface ListFilters {
  search?: string
  quantization?: string
  availableOnly?: boolean
  supportsTools?: boolean
  minContext?: number
  sort?: SortKey
  limit?: number
}

export interface SelectionInput {
  model?: string
  mode?: RoutingMode
  providers?: string[]
  allowFallbacks?: boolean
  quantizations?: string[]
  sort?: RoutingSort
  dataCollection?: DataCollection
  zdr?: boolean
  requireParameters?: boolean
  maxPricePrompt?: number
  maxPriceCompletion?: number
}

export interface AutoCriteria {
  quantizations?: readonly string[]
  /** Service tiers to exclude ("standard" matches non-tier endpoints, plus "flex", "priority", "ultrafast"). */
  excludeServiceTiers?: readonly string[]
  strategy?: AutoStrategy
  /** Minimum 30m/1d/5m uptime percentage (0-100) when known. */
  minUptime?: number
  /** Minimum median output throughput in tokens/second when known. */
  minThroughput?: number
  /** Share of input tokens served from prompt cache, in percent (0-100). Default 90. */
  cacheHitRate?: number
  /** Share of all billed tokens that are completion tokens, reasoning included, in percent (0-100). Default 5. */
  outputShare?: number
}

export interface AutoScore {
  endpoint: Endpoint
  /** Cache-aware weighted price per million tokens for the configured mix (USD/M). */
  rawPrice: number
  adjustedPrice: number
  /** Raw prompt (uncached input) price in USD per million tokens. */
  promptPrice: number
  /** Raw prompt-cache-read price in USD per million tokens (falls back to prompt price when unknown). */
  cacheReadPrice: number
  /** Raw completion (output) price in USD per million tokens. */
  completionPrice: number
  uptime: number | null
  uptimeFactor: number
  throughput: number | null
  throughputFactor: number
}

export interface AutoPick {
  endpoint: Endpoint | undefined
  strategy: AutoStrategy
  minUptime: number
  minThroughput: number
  cacheHitRate: number
  outputShare: number
  quantizations?: string[]
  excludeServiceTiers?: string[]
  relaxed: string[]
  candidates: AutoScore[]
  poolSize: number
  healthyPricedCount: number
}

export interface SelectRuntimeOptions {
  configPath?: string
  apiKey?: string
  baseURL?: string
  fetchImpl?: typeof fetch
  signal?: AbortSignal
  prefetched?: ModelEndpoints
}

export interface SelectResult {
  modelID: string
  modelName: string
  configPath: string
  routing: Record<string, unknown> | undefined
  previousRouting: Record<string, unknown> | undefined
  totalEndpoints: number
  healthyEndpoints: number
  candidates: Endpoint[]
  warnings: string[]
  unverified: string[]
  changed: boolean
  auto?: AutoPick
}

export interface ConfigFile {
  path: string
  text: string
  json: Record<string, unknown>
  exists: boolean
}

type JsonRecord = Record<string, unknown>

function asRecord(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function pricePerMillion(value: unknown): number | null {
  const perToken = toNumber(value)
  if (perToken === null || perToken < 0) return null
  return Math.round(perToken * 1e12) / 1e6
}

function percentile(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value
  const record = asRecord(value)
  if (!record) return null
  return toNumber(record.p50)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

function formatParseError(error: ParseError): string {
  return `${printParseErrorCode(error.error)} at offset ${error.offset}`
}

export function normalizeModelID(input: string): string {
  let id = input.trim()
  if (id.startsWith("openrouter/")) {
    const rest = id.slice("openrouter/".length)
    // OpenCode's qualified form is "openrouter/<author>/<slug>". Router models such as
    // "openrouter/auto" and "openrouter/free" have "openrouter" as their author and must be kept as-is.
    if (rest.includes("/")) id = rest
  }
  const hash = id.indexOf("#")
  if (hash >= 0) id = id.slice(0, hash)
  const parts = id.split("/")
  if (parts.length !== 2 || parts.some((part) => part.length === 0 || /\s/.test(part))) {
    throw new Error(
      `Invalid OpenRouter model ID "${input}". Expected "author/slug", for example "deepseek/deepseek-v4.1-flash-1214".`,
    )
  }
  return id
}

export function toEndpoint(raw: unknown, fallbackModelID: string): Endpoint | undefined {
  const record = asRecord(raw)
  if (!record) return undefined
  const tag = asString(record.tag) ?? asString(record.provider_name) ?? "unknown"
  const providerName = asString(record.provider_name) ?? tag.split("/")[0]
  const pricing = asRecord(record.pricing)
  const parameters = Array.isArray(record.supported_parameters)
    ? record.supported_parameters.filter((item): item is string => typeof item === "string")
    : []
  const quantization = asString(record.quantization) ?? null
  const status = toNumber(record.status) ?? 0
  return {
    tag,
    providerName,
    endpointName: asString(record.name) ?? tag,
    modelID: asString(record.model_id) ?? fallbackModelID,
    quantization,
    contextLength: toNumber(record.context_length),
    maxCompletionTokens: toNumber(record.max_completion_tokens),
    promptPerMillion: pricePerMillion(pricing?.prompt),
    completionPerMillion: pricePerMillion(pricing?.completion),
    cacheReadPerMillion: pricePerMillion(pricing?.input_cache_read),
    cacheWritePerMillion: pricePerMillion(pricing?.input_cache_write),
    supportedParameters: parameters,
    supportsTools: parameters.includes("tools") || parameters.includes("tool_choice"),
    supportsReasoning:
      parameters.includes("reasoning") ||
      parameters.includes("reasoning_effort") ||
      parameters.includes("include_reasoning"),
    status,
    healthy: status === 0,
    uptime5m: toNumber(record.uptime_last_5m),
    uptime30m: toNumber(record.uptime_last_30m),
    uptime1d: toNumber(record.uptime_last_1d),
    latencyP50Ms: percentile(record.latency_last_30m),
    throughputP50: percentile(record.throughput_last_30m),
    serviceTier: asString(record.service_tier) ?? null,
  }
}

export async function fetchModelEndpoints(modelInput: string, options: FetchOptions = {}): Promise<ModelEndpoints> {
  const modelID = normalizeModelID(modelInput)
  const baseURL = (options.baseURL ?? process.env.OPENROUTER_API_BASE ?? OPENROUTER_API_BASE).replace(/\/+$/, "")
  const url = `${baseURL}/models/${modelID.split("/").map(encodeURIComponent).join("/")}/endpoints`
  const headers: Record<string, string> = {
    Accept: "application/json",
    "HTTP-Referer": "https://opencode.ai/",
    "X-Title": "opencode-openrouter-providers",
  }
  if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`

  let response: Response
  try {
    response = await (options.fetchImpl ?? fetch)(url, { headers, signal: options.signal })
  } catch (error) {
    throw new Error(`Could not reach OpenRouter at ${url}: ${errorMessage(error)}`)
  }
  if (!response.ok) {
    const body = await response.text().catch(() => "")
    throw new Error(
      `OpenRouter returned HTTP ${response.status} for "${modelID}": ${truncate(body, 400) || response.statusText}`,
    )
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new Error(`OpenRouter returned invalid JSON for "${modelID}".`)
  }
  const data = asRecord(asRecord(payload)?.data)
  const rawEndpoints = data && Array.isArray(data.endpoints) ? data.endpoints : undefined
  if (!data || !rawEndpoints) {
    throw new Error(`Unexpected OpenRouter response for "${modelID}": missing data.endpoints.`)
  }
  const endpoints = rawEndpoints
    .map((item) => toEndpoint(item, modelID))
    .filter((item): item is Endpoint => item !== undefined)
  return {
    modelID: asString(data.id) ?? modelID,
    name: asString(data.name) ?? modelID,
    endpoints,
    fetchedAt: new Date().toISOString(),
  }
}

const compareText = (a: string, b: string) => a.localeCompare(b)

function nullableNumberLast(value: number | null): number {
  return value === null ? Number.POSITIVE_INFINITY : value
}

export function sortEndpoints(endpoints: readonly Endpoint[], sort: SortKey = "price"): Endpoint[] {
  const items = [...endpoints]
  items.sort((a, b) => {
    switch (sort) {
      case "throughput": {
        const av = a.throughputP50
        const bv = b.throughputP50
        if (av === null && bv === null) return compareText(a.tag, b.tag)
        if (av === null) return 1
        if (bv === null) return -1
        return bv - av || compareText(a.tag, b.tag)
      }
      case "latency": {
        const av = a.latencyP50Ms
        const bv = b.latencyP50Ms
        if (av === null && bv === null) return compareText(a.tag, b.tag)
        if (av === null) return 1
        if (bv === null) return -1
        return av - bv || compareText(a.tag, b.tag)
      }
      case "uptime": {
        const au = a.uptime30m ?? a.uptime1d ?? a.uptime5m
        const bu = b.uptime30m ?? b.uptime1d ?? b.uptime5m
        if (au === null && bu === null) return compareText(a.tag, b.tag)
        if (au === null) return 1
        if (bu === null) return -1
        return bu - au || compareText(a.tag, b.tag)
      }
      case "context": {
        const ac = a.contextLength
        const bc = b.contextLength
        if (ac === null && bc === null) return compareText(a.tag, b.tag)
        if (ac === null) return 1
        if (bc === null) return -1
        return bc - ac || compareText(a.tag, b.tag)
      }
      case "name":
        return compareText(a.providerName, b.providerName) || compareText(a.tag, b.tag)
      case "price":
      default: {
        const ap = a.promptPerMillion === null ? null : a.promptPerMillion + (a.completionPerMillion ?? 0)
        const bp = b.promptPerMillion === null ? null : b.promptPerMillion + (b.completionPerMillion ?? 0)
        if (ap === null && bp === null) return compareText(a.tag, b.tag)
        if (ap === null) return 1
        if (bp === null) return -1
        if (ap !== bp) return ap - bp
        if ((a.completionPerMillion ?? 0) !== (b.completionPerMillion ?? 0)) {
          return (a.completionPerMillion ?? 0) - (b.completionPerMillion ?? 0)
        }
        if ((a.promptPerMillion ?? 0) !== (b.promptPerMillion ?? 0)) {
          return (a.promptPerMillion ?? 0) - (b.promptPerMillion ?? 0)
        }
        return compareText(a.tag, b.tag)
      }
    }
  })
  return items
}

export function filterEndpoints(endpoints: readonly Endpoint[], filters: ListFilters = {}): Endpoint[] {
  let items = [...endpoints]
  if (filters.availableOnly) items = items.filter((item) => item.healthy)
  if (filters.quantization) {
    const quant = filters.quantization.toLowerCase()
    items = items.filter((item) => (item.quantization ?? "").toLowerCase() === quant)
  }
  if (filters.search) {
    const query = filters.search.toLowerCase()
    items = items.filter(
      (item) =>
        item.tag.toLowerCase().includes(query) ||
        item.providerName.toLowerCase().includes(query) ||
        item.endpointName.toLowerCase().includes(query) ||
        (item.quantization ?? "").toLowerCase().includes(query),
    )
  }
  if (filters.supportsTools) items = items.filter((item) => item.supportsTools)
  if (filters.minContext !== undefined) items = items.filter((item) => (item.contextLength ?? 0) >= filters.minContext!)
  items = sortEndpoints(items, filters.sort ?? "price")
  return filters.limit !== undefined ? items.slice(0, Math.max(0, filters.limit)) : items
}

export function availableQuantizations(endpoints: readonly Endpoint[]): string[] {
  const values = new Set<string>()
  for (const endpoint of endpoints) if (endpoint.quantization) values.add(endpoint.quantization)
  return [...values].sort(compareText)
}

/** Healthy endpoints with known pricing, cheapest first (lowest prompt + completion USD per million tokens). */
export function rankCheapestEndpoints(
  model: ModelEndpoints,
  options: { quantizations?: readonly string[] } = {},
): Endpoint[] {
  let items = model.endpoints.filter(
    (endpoint) => endpoint.healthy && endpoint.promptPerMillion !== null && endpoint.completionPerMillion !== null,
  )
  if (options.quantizations && options.quantizations.length > 0) {
    const allowed = new Set(options.quantizations.map((item) => item.toLowerCase()))
    items = items.filter((endpoint) => endpoint.quantization !== null && allowed.has(endpoint.quantization.toLowerCase()))
  }
  return sortEndpoints(items, "price")
}

/** Cheapest healthy endpoint with known input and output pricing. */
export function pickCheapestEndpoint(
  model: ModelEndpoints,
  options: { quantizations?: readonly string[] } = {},
): Endpoint | undefined {
  return rankCheapestEndpoints(model, options)[0]
}

export function effectiveUptime(endpoint: Endpoint): number | null {
  return endpoint.uptime30m ?? endpoint.uptime1d ?? endpoint.uptime5m ?? null
}

function normalizeAutoStrategy(value: unknown): AutoStrategy {
  return value === "price" || value === "speed" || value === "balanced" ? value : AUTO_DEFAULTS.strategy
}

function normalizePercent(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === "") return fallback
  const numeric = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(numeric)) return fallback
  return Math.min(100, Math.max(0, numeric))
}

function normalizeUptimeThreshold(value: unknown): number {
  return normalizePercent(value, AUTO_DEFAULTS.minUptime)
}

function normalizeThroughputThreshold(value: unknown): number {
  const numeric = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(numeric)) return AUTO_DEFAULTS.minThroughput
  return Math.max(0, numeric)
}

function normalizeCriteriaQuantizations(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const cleaned = [
    ...new Set(
      value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean),
    ),
  ]
  return cleaned.length > 0 ? cleaned : undefined
}

function normalizeCriteriaServiceTiers(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const cleaned = [
    ...new Set(
      value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean),
    ),
  ]
  return cleaned.length > 0 ? cleaned : undefined
}

export interface AutoPriceMix {
  /** Share of input tokens served from prompt cache, in percent (0-100). */
  cacheHitRate?: number
  /** Share of all billed tokens that are completion tokens, in percent (0-100). */
  outputShare?: number
}

export interface AutoPriceWeights {
  prompt: number
  cacheRead: number
  completion: number
}

/**
 * Converts the cache hit rate (share of input tokens read from prompt cache) and the output share (share of all
 * billed tokens that are completion tokens) into token-mix weights summing to 1.
 */
export function autoPriceWeights(mix: AutoPriceMix = {}): AutoPriceWeights {
  const cacheHitRate = normalizePercent(mix.cacheHitRate, AUTO_DEFAULTS.cacheHitRate) / 100
  const outputShare = normalizePercent(mix.outputShare, AUTO_DEFAULTS.outputShare) / 100
  const inputShare = 1 - outputShare
  return {
    prompt: inputShare * (1 - cacheHitRate),
    cacheRead: inputShare * cacheHitRate,
    completion: outputShare,
  }
}

/**
 * Scores an endpoint for auto-cheapest selection using the cache-aware weighted price:
 *   weights       = autoPriceWeights({ cacheHitRate, outputShare })
 *   rawPrice      = wPrompt * prompt + wCacheRead * cacheRead + wCompletion * completion   (USD per 1M tokens)
 *   uptimeFactor  = clamp(uptime / 100, 0.01, 1)           (1 when uptime is unknown)
 *   speedFactor   = sqrt(clamp(throughput / 100, 0.05, 10)) (1 when throughput is unknown)
 *   adjustedPrice = rawPrice / (uptimeFactor * speedFactor)                              (lower is better)
 * cacheRead falls back to the prompt price when the endpoint does not advertise a prompt-cache price.
 * 100 tok/s is the neutral throughput baseline; faster endpoints get a discount, slower ones a penalty.
 */
export function scoreAutoEndpoint(endpoint: Endpoint, mix: AutoPriceMix = {}): AutoScore {
  const weights = autoPriceWeights(mix)
  const promptPrice = endpoint.promptPerMillion!
  const completionPrice = endpoint.completionPerMillion!
  const cacheReadPrice = endpoint.cacheReadPerMillion ?? promptPrice
  const rawPrice =
    weights.prompt * promptPrice + weights.cacheRead * cacheReadPrice + weights.completion * completionPrice
  const uptime = effectiveUptime(endpoint)
  const uptimeFactor = uptime === null ? 1 : Math.min(1, Math.max(0.01, uptime / 100))
  const throughput = endpoint.throughputP50
  const throughputFactor = throughput === null ? 1 : Math.sqrt(Math.min(10, Math.max(0.05, throughput / 100)))
  return {
    endpoint,
    rawPrice,
    adjustedPrice: rawPrice / (uptimeFactor * throughputFactor),
    promptPrice,
    cacheReadPrice,
    completionPrice,
    uptime,
    uptimeFactor,
    throughput,
    throughputFactor,
  }
}

export interface SelectAutoOptions extends AutoCriteria {
  /** Endpoint tags to skip (for failover after a provider error); ignored if nothing else is eligible. */
  excludeTags?: readonly string[]
}

/**
 * Picks the endpoint to use in auto-cheapest mode from the live endpoints catalog.
 * Healthy (status 0) endpoints with known input/output pricing are scored using price, availability and throughput.
 * Endpoints with known uptime below minUptime or known throughput below minThroughput are excluded; if that leaves
 * nothing, thresholds are relaxed progressively (throughput first, then uptime) and the relaxation is reported.
 */
export function selectAutoEndpoint(model: ModelEndpoints, criteria: SelectAutoOptions = {}): AutoPick {
  const strategy = normalizeAutoStrategy(criteria.strategy)
  const minUptime = normalizeUptimeThreshold(criteria.minUptime)
  const minThroughput = normalizeThroughputThreshold(criteria.minThroughput)
  const cacheHitRate = normalizePercent(criteria.cacheHitRate, AUTO_DEFAULTS.cacheHitRate)
  const outputShare = normalizePercent(criteria.outputShare, AUTO_DEFAULTS.outputShare)
  const quantizations = normalizeCriteriaQuantizations(criteria.quantizations)
  const excludeServiceTiers = normalizeCriteriaServiceTiers(criteria.excludeServiceTiers)
  const mix: AutoPriceMix = { cacheHitRate, outputShare }

  let base = model.endpoints.filter(
    (endpoint) => endpoint.healthy && endpoint.promptPerMillion !== null && endpoint.completionPerMillion !== null,
  )
  if (quantizations) {
    const allowed = new Set(quantizations)
    base = base.filter((endpoint) => endpoint.quantization !== null && allowed.has(endpoint.quantization.toLowerCase()))
  }
  if (excludeServiceTiers) {
    const excluded = new Set(excludeServiceTiers)
    base = base.filter((endpoint) => !excluded.has((endpoint.serviceTier ?? "standard").toLowerCase()))
  }
  const healthyPricedCount = base.length

  const exclude = new Set((criteria.excludeTags ?? []).map((tag) => tag.toLowerCase()))
  if (exclude.size > 0) {
    const withoutExcluded = base.filter((endpoint) => !exclude.has(endpoint.tag.toLowerCase()))
    if (withoutExcluded.length > 0) base = withoutExcluded
  }
  const pool = base

  const evaluate = (useUptime: boolean, useThroughput: boolean): Endpoint[] =>
    pool.filter((endpoint) => {
      if (useUptime && minUptime > 0) {
        const uptime = effectiveUptime(endpoint)
        if (uptime !== null && uptime < minUptime) return false
      }
      if (useThroughput && minThroughput > 0) {
        const throughput = endpoint.throughputP50
        if (throughput !== null && throughput < minThroughput) return false
      }
      return true
    })

  let eligible = evaluate(true, true)
  let relaxed: string[] = []
  if (eligible.length === 0 && minThroughput > 0) {
    const withoutThroughput = evaluate(true, false)
    if (withoutThroughput.length > 0) {
      eligible = withoutThroughput
      relaxed = ["throughput"]
    }
  }
  if (eligible.length === 0 && minUptime > 0) {
    const withoutUptime = evaluate(false, minThroughput > 0)
    if (withoutUptime.length > 0) {
      eligible = withoutUptime
      relaxed = ["uptime"]
    }
  }
  if (eligible.length === 0) {
    const unfiltered = evaluate(false, false)
    if (unfiltered.length > 0) {
      eligible = unfiltered
      relaxed = [
        ...(minThroughput > 0 ? ["throughput"] : []),
        ...(minUptime > 0 ? ["uptime"] : []),
      ]
    }
  }

  const compareThroughput = (a: AutoScore, b: AutoScore): number => {
    if (a.throughput === null && b.throughput === null) return 0
    if (a.throughput === null) return 1
    if (b.throughput === null) return -1
    return b.throughput - a.throughput
  }
  const compareUptime = (a: AutoScore, b: AutoScore): number => {
    if (a.uptime === null && b.uptime === null) return 0
    if (a.uptime === null) return 1
    if (b.uptime === null) return -1
    return b.uptime - a.uptime
  }

  const candidates = eligible.map((endpoint) => scoreAutoEndpoint(endpoint, mix))
  candidates.sort((a, b) => {
    if (strategy === "price") {
      return (
        a.rawPrice - b.rawPrice ||
        a.adjustedPrice - b.adjustedPrice ||
        compareThroughput(a, b) ||
        compareUptime(a, b) ||
        compareText(a.endpoint.tag, b.endpoint.tag)
      )
    }
    if (strategy === "speed") {
      return (
        compareThroughput(a, b) ||
        a.rawPrice - b.rawPrice ||
        a.adjustedPrice - b.adjustedPrice ||
        compareUptime(a, b) ||
        compareText(a.endpoint.tag, b.endpoint.tag)
      )
    }
    return (
      a.adjustedPrice - b.adjustedPrice ||
      a.rawPrice - b.rawPrice ||
      compareThroughput(a, b) ||
      compareUptime(a, b) ||
      compareText(a.endpoint.tag, b.endpoint.tag)
    )
  })

  return {
    endpoint: candidates[0]?.endpoint,
    strategy,
    minUptime,
    minThroughput,
    cacheHitRate,
    outputShare,
    ...(quantizations ? { quantizations } : {}),
    ...(excludeServiceTiers ? { excludeServiceTiers } : {}),
    relaxed,
    candidates,
    poolSize: pool.length,
    healthyPricedCount,
  }
}

export function formatAutoPickInfo(pick: AutoPick): string {
  const top = pick.candidates[0]
  const weights = autoPriceWeights({ cacheHitRate: pick.cacheHitRate, outputShare: pick.outputShare })
  const excluded = pick.excludeServiceTiers?.length ? `; excluded service tiers ${pick.excludeServiceTiers.join(", ")}` : ""
  const criteria = `strategy ${pick.strategy}; quantizations ${pick.quantizations?.length ? pick.quantizations.join(", ") : "any"}; uptime >= ${pick.minUptime}%; throughput >= ${pick.minThroughput} tok/s; cache hit ${pick.cacheHitRate}%; output share ${pick.outputShare}%${excluded}`
  if (!top) return `Auto selection (${criteria}): no eligible endpoint.`
  const relaxed = pick.relaxed.length > 0 ? `; relaxed thresholds: ${pick.relaxed.join(", ")}` : ""
  const uptime = top.uptime === null ? "unknown" : formatUptime(top.uptime)
  const throughput = top.throughput === null ? "unknown" : `${formatThroughput(top.throughput)} tok/s`
  const latency = formatLatency(top.endpoint.latencyP50Ms)
  const mix = `prompt ${(weights.prompt * 100).toFixed(1)}% × ${formatPrice(top.promptPrice)}/M + cache read ${(weights.cacheRead * 100).toFixed(1)}% × ${formatPrice(top.cacheReadPrice)}/M + output ${(weights.completion * 100).toFixed(1)}% × ${formatPrice(top.completionPrice)}/M`
  return [
    `Auto selection (${criteria}${relaxed})`,
    `Score: adjusted $${top.adjustedPrice.toFixed(4)}/M = weighted $${top.rawPrice.toFixed(4)}/M (${mix}) ÷ (uptime ${uptime} × speed ${throughput})${latency !== "-" ? `; latency ${latency}` : ""}`,
  ].join("\n")
}

export function autoRouting(endpoint: Endpoint): Record<string, unknown> {
  return { only: [endpoint.tag], allow_fallbacks: false }
}

/**
 * Complete per-request provider override for auto-cheapest mode.
 * It pins one endpoint and neutralizes any stale routing fields merged from older model settings
 * (arrays and price caps are replaced), so a stale manual filter cannot make the request unroutable.
 */
export function autoRequestOverride(endpoint: Endpoint): Record<string, unknown> {
  return {
    only: [endpoint.tag],
    allow_fallbacks: false,
    ignore: [],
    order: [],
    quantizations: endpoint.quantization ? [endpoint.quantization] : [],
    data_collection: "allow",
    zdr: false,
    require_parameters: false,
    max_price: { prompt: 1_000_000, completion: 1_000_000 },
  }
}

export function resolveConfigPath(explicit?: string): string {
  if (explicit && explicit.trim()) return path.resolve(explicit)
  const fromEnv = process.env.OPENROUTER_PROVIDERS_CONFIG
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv)
  const dir = path.join(os.homedir(), ".config", "opencode")
  const jsonc = path.join(dir, "opencode.jsonc")
  const json = path.join(dir, "opencode.json")
  if (existsSync(jsonc)) return jsonc
  if (existsSync(json)) return json
  return jsonc
}

export interface Preferences {
  autoCheapest?: boolean
  autoQuantizations?: string[]
  autoExcludeServiceTiers?: string[]
  autoStrategy?: AutoStrategy
  autoMinUptime?: number
  autoMinThroughput?: number
  autoCacheHitRate?: number
  autoOutputShare?: number
}

export function resolvePreferencesPath(configPath?: string): string {
  return path.join(path.dirname(resolveConfigPath(configPath)), "openrouter-providers.json")
}

function normalizeQuantizationList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const cleaned = [
    ...new Set(
      value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean),
    ),
  ]
  return cleaned.length > 0 ? cleaned : undefined
}

function normalizeServiceTierList(value: unknown): string[] | undefined {
  const cleaned = normalizeQuantizationList(value)
  return cleaned ? [...new Set(cleaned.map((tier) => (tier === "default" || tier === "none" ? "standard" : tier)))] : undefined
}

function normalizePercentPreference(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return undefined
  return Math.min(100, Math.max(0, numeric))
}

export function readPreferences(configPath?: string): Preferences {
  try {
    const file = resolvePreferencesPath(configPath)
    if (!existsSync(file)) return {}
    const text = readFileSync(file, "utf8").replace(/^\uFEFF/, "")
    const record = asRecord(JSON.parse(text))
    if (!record) return {}
    const autoQuantizations = normalizeQuantizationList(record.autoQuantizations)
    const autoExcludeServiceTiers = normalizeServiceTierList(record.autoExcludeServiceTiers)
    const autoStrategy = record.autoStrategy === "price" || record.autoStrategy === "speed" || record.autoStrategy === "balanced"
      ? record.autoStrategy
      : undefined
    const autoCacheHitRate = normalizePercentPreference(record.autoCacheHitRate)
    const autoOutputShare = normalizePercentPreference(record.autoOutputShare)
    return {
      ...(typeof record.autoCheapest === "boolean" ? { autoCheapest: record.autoCheapest } : {}),
      ...(autoQuantizations ? { autoQuantizations } : {}),
      ...(autoExcludeServiceTiers ? { autoExcludeServiceTiers } : {}),
      ...(autoStrategy ? { autoStrategy } : {}),
      ...(record.autoMinUptime !== undefined && Number.isFinite(Number(record.autoMinUptime))
        ? { autoMinUptime: Math.min(100, Math.max(0, Number(record.autoMinUptime))) }
        : {}),
      ...(record.autoMinThroughput !== undefined && Number.isFinite(Number(record.autoMinThroughput))
        ? { autoMinThroughput: Math.max(0, Number(record.autoMinThroughput)) }
        : {}),
      ...(autoCacheHitRate !== undefined ? { autoCacheHitRate } : {}),
      ...(autoOutputShare !== undefined ? { autoOutputShare } : {}),
    }
  } catch {
    return {}
  }
}

function writePreferences(preferences: Preferences, configPath?: string): void {
  const file = resolvePreferencesPath(configPath)
  const output: Record<string, unknown> = {}
  if (typeof preferences.autoCheapest === "boolean") output.autoCheapest = preferences.autoCheapest
  const quantizations = normalizeQuantizationList(preferences.autoQuantizations)
  if (quantizations) output.autoQuantizations = quantizations
  const excludeServiceTiers = normalizeServiceTierList(preferences.autoExcludeServiceTiers)
  if (excludeServiceTiers) output.autoExcludeServiceTiers = excludeServiceTiers
  if (preferences.autoStrategy) output.autoStrategy = preferences.autoStrategy
  if (preferences.autoMinUptime !== undefined) output.autoMinUptime = preferences.autoMinUptime
  if (preferences.autoMinThroughput !== undefined) output.autoMinThroughput = preferences.autoMinThroughput
  if (preferences.autoCacheHitRate !== undefined) output.autoCacheHitRate = preferences.autoCacheHitRate
  if (preferences.autoOutputShare !== undefined) output.autoOutputShare = preferences.autoOutputShare
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(output, null, 2)}\n`, "utf8")
}

export function isAutoCheapestEnabled(configPath?: string): boolean {
  return readPreferences(configPath).autoCheapest !== false
}

export function setAutoCheapestEnabled(enabled: boolean, configPath?: string): void {
  const current = readPreferences(configPath)
  writePreferences({ ...current, autoCheapest: enabled }, configPath)
}

/** Effective auto criteria from preferences, falling back to defaults. */
export function autoCriteriaFromPreferences(
  configPath?: string,
): Required<Pick<AutoCriteria, "strategy" | "minUptime" | "minThroughput" | "cacheHitRate" | "outputShare">> & {
  quantizations?: string[]
  excludeServiceTiers?: string[]
} {
  const prefs = readPreferences(configPath)
  return {
    strategy: prefs.autoStrategy ?? AUTO_DEFAULTS.strategy,
    minUptime: prefs.autoMinUptime ?? AUTO_DEFAULTS.minUptime,
    minThroughput: prefs.autoMinThroughput ?? AUTO_DEFAULTS.minThroughput,
    cacheHitRate: prefs.autoCacheHitRate ?? AUTO_DEFAULTS.cacheHitRate,
    outputShare: prefs.autoOutputShare ?? AUTO_DEFAULTS.outputShare,
    ...(prefs.autoQuantizations ? { quantizations: prefs.autoQuantizations } : {}),
    ...(prefs.autoExcludeServiceTiers ? { excludeServiceTiers: prefs.autoExcludeServiceTiers } : {}),
  }
}

/** Pass null to clear a stored value; undefined keeps the current value. */
export function updateAutoPreferences(
  next: {
    autoCheapest?: boolean
    autoQuantizations?: string[] | null
    autoExcludeServiceTiers?: string[] | null
    autoStrategy?: AutoStrategy | null
    autoMinUptime?: number | null
    autoMinThroughput?: number | null
    autoCacheHitRate?: number | null
    autoOutputShare?: number | null
  },
  configPath?: string,
): void {
  const current = readPreferences(configPath)
  const autoCheapest = next.autoCheapest ?? current.autoCheapest
  const autoQuantizations =
    next.autoQuantizations === null
      ? undefined
      : normalizeQuantizationList(next.autoQuantizations) ?? current.autoQuantizations
  const autoExcludeServiceTiers =
    next.autoExcludeServiceTiers === null
      ? undefined
      : normalizeServiceTierList(next.autoExcludeServiceTiers) ?? current.autoExcludeServiceTiers
  const autoStrategy =
    next.autoStrategy === null
      ? undefined
      : next.autoStrategy ?? current.autoStrategy
  const autoMinUptime =
    next.autoMinUptime === null
      ? undefined
      : next.autoMinUptime !== undefined
        ? normalizeUptimeThreshold(next.autoMinUptime)
        : current.autoMinUptime
  const autoMinThroughput =
    next.autoMinThroughput === null
      ? undefined
      : next.autoMinThroughput !== undefined
        ? normalizeThroughputThreshold(next.autoMinThroughput)
        : current.autoMinThroughput
  const autoCacheHitRate =
    next.autoCacheHitRate === null
      ? undefined
      : next.autoCacheHitRate !== undefined
        ? normalizePercent(next.autoCacheHitRate, AUTO_DEFAULTS.cacheHitRate)
        : current.autoCacheHitRate
  const autoOutputShare =
    next.autoOutputShare === null
      ? undefined
      : next.autoOutputShare !== undefined
        ? normalizePercent(next.autoOutputShare, AUTO_DEFAULTS.outputShare)
        : current.autoOutputShare
  writePreferences(
    {
      autoCheapest,
      autoQuantizations,
      autoExcludeServiceTiers,
      autoStrategy,
      autoMinUptime,
      autoMinThroughput,
      autoCacheHitRate,
      autoOutputShare,
    },
    configPath,
  )
}

export function readConfig(explicit?: string): ConfigFile {
  const configPath = resolveConfigPath(explicit)
  const exists = existsSync(configPath)
  const raw = exists ? readFileSync(configPath, "utf8") : ""
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  if (!text.trim()) return { path: configPath, text, json: {}, exists }
  const errors: ParseError[] = []
  const parsed: unknown = parse(text, errors, { allowTrailingComma: true, disallowComments: false })
  if (errors.length > 0) {
    throw new Error(`Could not parse OpenCode config ${configPath}: ${formatParseError(errors[0]!)}.`)
  }
  const record = asRecord(parsed)
  if (!record) throw new Error(`OpenCode config ${configPath} must contain a JSON object.`)
  return { path: configPath, text, json: record, exists }
}

function valueAt(root: unknown, keys: readonly string[]): unknown {
  let current: unknown = root
  for (const key of keys) {
    const record = asRecord(current)
    if (!record || !(key in record)) return undefined
    current = record[key]
  }
  return current
}

export function defaultModelFromConfig(json: unknown, fallback?: string): string | undefined {
  const configured = valueAt(json, ["model"])
  if (typeof configured === "string" && configured.startsWith("openrouter/")) {
    return normalizeModelID(configured)
  }
  const configuredObject = asRecord(configured)
  if (configuredObject?.providerID === "openrouter" && typeof configuredObject.model === "string") {
    return normalizeModelID(configuredObject.model)
  }
  const models = asRecord(valueAt(json, ["providers", "openrouter", "models"]))
  const keys = models ? Object.keys(models) : []
  if (keys.length === 1) return normalizeModelID(keys[0]!)
  return fallback ? normalizeModelID(fallback) : undefined
}

/** Default OpenRouter model plus every model explicitly configured under providers.openrouter.models. */
export function configuredOpenRouterModels(json: unknown): string[] {
  const ids = new Set<string>()
  const configured = valueAt(json, ["model"])
  if (typeof configured === "string" && configured.startsWith("openrouter/")) {
    try {
      ids.add(normalizeModelID(configured))
    } catch {}
  } else {
    const configuredObject = asRecord(configured)
    if (configuredObject?.providerID === "openrouter" && typeof configuredObject.model === "string") {
      try {
        ids.add(normalizeModelID(configuredObject.model))
      } catch {}
    }
  }
  const models = asRecord(valueAt(json, ["providers", "openrouter", "models"]))
  for (const key of models ? Object.keys(models) : []) {
    try {
      ids.add(normalizeModelID(key))
    } catch {}
  }
  return [...ids]
}

/**
 * Models targeted by `--auto`: the explicitly listed model IDs when provided, otherwise every OpenRouter
 * model configured in OpenCode (default model plus `providers.openrouter.models`).
 */
export function autoTargetModels(explicit: readonly string[] | undefined, configPath?: string): string[] {
  const items = (explicit ?? []).map((item) => item.trim()).filter(Boolean)
  if (items.length > 0) {
    return [...new Set(items.map((item) => normalizeModelID(item)))]
  }
  const config = readConfig(configPath)
  const configured = configuredOpenRouterModels(config.json)
  if (configured.length === 0) {
    throw new Error(
      'No OpenRouter model specified and none is configured in OpenCode. Pass a model, for example "openrouter-provider --auto deepseek/deepseek-v4.1-flash-1214".',
    )
  }
  return configured
}

export function getProviderRouting(json: unknown, modelID: string): Record<string, unknown> | undefined {
  const value = valueAt(json, ["providers", "openrouter", "models", modelID, "settings", "provider"])
  return asRecord(value)
}

export function getReasoningSetting(json: unknown, modelID: string): unknown {
  return valueAt(json, ["providers", "openrouter", "models", modelID, "settings", "reasoning"])
}

export function writeProviderRouting(config: ConfigFile, modelID: string, routing: Record<string, unknown> | undefined): string {
  const eol = config.text.includes("\r\n") ? "\r\n" : "\n"
  const formattingOptions = { insertSpaces: true, tabSize: 2, eol }
  let text = config.text.trim()
    ? config.text
    : `{${eol}  "$schema": "${OPENCODE_CONFIG_SCHEMA}"${eol}}${eol}`
  const providerPath = ["providers", "openrouter", "models", modelID, "settings", "provider"]

  if (routing === undefined) {
    text = applyEdits(text, modify(text, providerPath, undefined, { formattingOptions }))
    const after = parse(text, [], { allowTrailingComma: true, disallowComments: false })
    const settings = asRecord(valueAt(after, ["providers", "openrouter", "models", modelID, "settings"]))
    if (settings && Object.keys(settings).length === 0) {
      text = applyEdits(
        text,
        modify(text, ["providers", "openrouter", "models", modelID, "settings"], undefined, { formattingOptions }),
      )
    }
  } else {
    text = applyEdits(text, modify(text, providerPath, routing, { formattingOptions }))
  }

  const errors: ParseError[] = []
  parse(text, errors, { allowTrailingComma: true, disallowComments: false })
  if (errors.length > 0) {
    throw new Error(`Refusing to write invalid OpenCode config: ${formatParseError(errors[0]!)}.`)
  }
  mkdirSync(path.dirname(config.path), { recursive: true })
  writeFileSync(config.path, text, "utf8")
  return text
}

function cleanStringList(value: unknown, fieldName: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error(`${fieldName} must be an array of strings.`)
  const items: string[] = []
  for (const item of value) {
    if (typeof item !== "string") throw new Error(`${fieldName} must contain only strings.`)
    const trimmed = item.trim()
    if (trimmed && !items.includes(trimmed)) items.push(trimmed)
  }
  return items
}

function tagMatchesEntry(tag: string, entry: string): boolean {
  if (tag === entry) return true
  if (tag.startsWith(`${entry}/`)) return true
  if (!entry.includes("/") && tag.split("/")[0] === entry) return true
  return false
}

function suggestTags(entry: string, endpoints: readonly Endpoint[]): string[] {
  const query = entry.toLowerCase()
  const base = query.split("/")[0] ?? query
  return endpoints
    .map((endpoint) => endpoint.tag)
    .filter((tag) => {
      const lower = tag.toLowerCase()
      return lower.includes(query) || query.includes(lower) || lower.split("/")[0] === base || lower.split("/")[0]!.includes(base)
    })
    .slice(0, 6)
}

function validateEntries(entries: readonly string[], endpoints: readonly Endpoint[], exact: boolean): void {
  for (const entry of entries) {
    const ok = endpoints.some((endpoint) => (exact ? endpoint.tag === entry : tagMatchesEntry(endpoint.tag, entry)))
    if (ok) continue
    const suggestions = suggestTags(entry, endpoints)
    const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : ""
    throw new Error(
      `Unknown OpenRouter endpoint "${entry}" for this model.${hint} Use the list tool (or \`openrouter-provider --list\`) to see the available tags.`,
    )
  }
}

function hasFilterOptions(input: SelectionInput): boolean {
  return (
    input.quantizations !== undefined ||
    input.sort !== undefined ||
    input.dataCollection !== undefined ||
    input.zdr !== undefined ||
    input.requireParameters !== undefined ||
    input.maxPricePrompt !== undefined ||
    input.maxPriceCompletion !== undefined
  )
}

export interface BuiltRouting {
  routing: Record<string, unknown> | undefined
  warnings: string[]
  candidates: Endpoint[]
  unverified: string[]
}

export function buildRouting(input: SelectionInput, model: ModelEndpoints): BuiltRouting {
  const endpoints = model.endpoints
  const providers = cleanStringList(input.providers, "providers") ?? []
  const warnings: string[] = []

  let mode: RoutingMode
  if (input.mode !== undefined) {
    const allowedModes: RoutingMode[] = ["pin", "only", "order", "ignore", "filters", "auto"]
    if (!allowedModes.includes(input.mode)) {
      throw new Error(`Unknown mode "${String(input.mode)}". Use pin, only, order, ignore, filters, or auto.`)
    }
    mode = input.mode
  } else if (providers.length === 1) {
    mode = "pin"
  } else if (providers.length > 1) {
    mode = "only"
  } else if (hasFilterOptions(input)) {
    mode = "filters"
  } else {
    throw new Error(
      'Nothing to configure. Provide provider tags (e.g. providers: ["morph/fp8"]), filter options, or mode "auto" to clear routing.',
    )
  }

  if (input.allowFallbacks !== undefined && typeof input.allowFallbacks !== "boolean") {
    throw new Error("allowFallbacks must be a boolean.")
  }

  if (mode === "auto") {
    if (providers.length > 0) throw new Error('Mode "auto" does not accept providers. Use it alone to clear routing.')
    return { routing: undefined, warnings, candidates: [], unverified: [] }
  }

  const routing: Record<string, unknown> = {}

  if (mode === "pin") {
    if (providers.length !== 1) throw new Error('Mode "pin" needs exactly one provider tag, for example ["morph/fp8"].')
    validateEntries(providers, endpoints, true)
    routing.only = [providers[0]!]
    routing.allow_fallbacks = input.allowFallbacks ?? false
    const chosen = endpoints.find((endpoint) => endpoint.tag === providers[0])
    if (chosen && !chosen.healthy) {
      warnings.push(`Endpoint "${chosen.tag}" currently reports status ${chosen.status} (not healthy); requests may fail.`)
    }
  } else if (mode === "only") {
    if (providers.length === 0) throw new Error('Mode "only" needs at least one provider tag.')
    validateEntries(providers, endpoints, false)
    routing.only = providers
    routing.allow_fallbacks = input.allowFallbacks ?? false
  } else if (mode === "order") {
    if (providers.length === 0) throw new Error('Mode "order" needs at least one provider tag.')
    validateEntries(providers, endpoints, false)
    routing.order = providers
    routing.allow_fallbacks = input.allowFallbacks ?? true
  } else if (mode === "ignore") {
    if (providers.length === 0) throw new Error('Mode "ignore" needs at least one provider tag.')
    validateEntries(providers, endpoints, false)
    routing.ignore = providers
    if (input.allowFallbacks !== undefined) routing.allow_fallbacks = input.allowFallbacks
  } else if (mode === "filters") {
    if (providers.length > 0) {
      throw new Error('Mode "filters" does not accept providers. Use pin, only, order, or ignore to specify providers.')
    }
    if (input.allowFallbacks !== undefined) routing.allow_fallbacks = input.allowFallbacks
  }

  const quantizations = cleanStringList(input.quantizations, "quantizations")
  if (quantizations !== undefined) {
    if (quantizations.length === 0) throw new Error("quantizations must contain at least one value when provided.")
    const offered = new Set(availableQuantizations(endpoints).map((item) => item.toLowerCase()))
    const normalized = quantizations.map((item) => item.toLowerCase())
    for (const quant of normalized) {
      if (!offered.has(quant)) {
        throw new Error(
          `Quantization "${quant}" is not offered for ${model.modelID}. Available: ${[...offered].sort().join(", ") || "none"}.`,
        )
      }
    }
    routing.quantizations = normalized
  }

  if (input.sort !== undefined) {
    if (!["price", "throughput", "latency"].includes(input.sort)) {
      throw new Error('sort must be one of "price", "throughput", or "latency".')
    }
    routing.sort = input.sort
  }
  if (input.dataCollection !== undefined) {
    if (input.dataCollection !== "allow" && input.dataCollection !== "deny") {
      throw new Error('dataCollection must be "allow" or "deny".')
    }
    routing.data_collection = input.dataCollection
  }
  if (input.zdr !== undefined) {
    if (typeof input.zdr !== "boolean") throw new Error("zdr must be a boolean.")
    routing.zdr = input.zdr
  }
  if (input.requireParameters !== undefined) {
    if (typeof input.requireParameters !== "boolean") throw new Error("requireParameters must be a boolean.")
    routing.require_parameters = input.requireParameters
  }

  const maxPrice: Record<string, number> = {}
  if (input.maxPricePrompt !== undefined) {
    if (typeof input.maxPricePrompt !== "number" || !Number.isFinite(input.maxPricePrompt) || input.maxPricePrompt < 0) {
      throw new Error("maxPricePrompt must be a non-negative number in USD per million prompt tokens.")
    }
    maxPrice.prompt = input.maxPricePrompt
  }
  if (input.maxPriceCompletion !== undefined) {
    if (
      typeof input.maxPriceCompletion !== "number" ||
      !Number.isFinite(input.maxPriceCompletion) ||
      input.maxPriceCompletion < 0
    ) {
      throw new Error("maxPriceCompletion must be a non-negative number in USD per million completion tokens.")
    }
    maxPrice.completion = input.maxPriceCompletion
  }
  if (Object.keys(maxPrice).length > 0) routing.max_price = maxPrice

  if (Object.keys(routing).length === 0) {
    throw new Error("No routing options were set. Provide providers or at least one filter.")
  }

  const simulation = simulateRouting(routing, model)
  warnings.push(...simulation.warnings)
  return { routing, warnings, candidates: simulation.candidates, unverified: simulation.unverified }
}

export interface SimulationResult {
  candidates: Endpoint[]
  warnings: string[]
  unverified: string[]
}

/**
 * Previews what an OpenRouter provider-routing object matches using the public endpoints catalog.
 * zdr, data_collection, and require_parameters cannot be evaluated from that catalog and are reported as unverified.
 */
export function simulateRouting(routing: Record<string, unknown>, model: ModelEndpoints): SimulationResult {
  const warnings: string[] = []
  const only = routing.only
  const ignore = routing.ignore
  const quants = routing.quantizations
  const price = asRecord(routing.max_price)

  let candidates = model.endpoints.filter((endpoint) => {
    if (Array.isArray(only) && !only.some((entry) => typeof entry === "string" && tagMatchesEntry(endpoint.tag, entry))) {
      return false
    }
    if (
      Array.isArray(ignore) &&
      ignore.some((entry) => typeof entry === "string" && tagMatchesEntry(endpoint.tag, entry))
    ) {
      return false
    }
    if (Array.isArray(quants) && !(endpoint.quantization && quants.includes(endpoint.quantization.toLowerCase()))) {
      return false
    }
    if (price) {
      const maxPrompt = toNumber(price.prompt)
      if (maxPrompt !== null && !(endpoint.promptPerMillion !== null && endpoint.promptPerMillion <= maxPrompt)) {
        return false
      }
      const maxCompletion = toNumber(price.completion)
      if (
        maxCompletion !== null &&
        !(endpoint.completionPerMillion !== null && endpoint.completionPerMillion <= maxCompletion)
      ) {
        return false
      }
    }
    return true
  })

  if (candidates.length === 0) {
    throw new Error(
      `This routing leaves no endpoints for ${model.modelID} on OpenRouter. Relax a filter or pick another provider.`,
    )
  }

  const order = routing.order
  if (Array.isArray(order) && order.length > 0) {
    const rank = (tag: string) => {
      const index = order.findIndex((entry) => typeof entry === "string" && tagMatchesEntry(tag, entry))
      return index === -1 ? Number.POSITIVE_INFINITY : index
    }
    candidates = [...candidates].sort((a, b) => rank(a.tag) - rank(b.tag) || compareText(a.tag, b.tag))
  } else if (typeof routing.sort === "string" && ["price", "throughput", "latency"].includes(routing.sort)) {
    candidates = sortEndpoints(candidates, routing.sort as RoutingSort)
  } else {
    candidates = sortEndpoints(candidates, "price")
  }

  const healthy = candidates.filter((endpoint) => endpoint.healthy).length
  if (healthy === 0) {
    warnings.push("None of the matching endpoints currently report healthy status (status 0).")
  }

  const unverified = ["data_collection", "zdr", "require_parameters"].filter((key) => key in routing)
  return { candidates, warnings, unverified }
}

export async function selectProvider(input: SelectionInput, options: SelectRuntimeOptions = {}): Promise<SelectResult> {
  if (input.model !== undefined && typeof input.model !== "string") throw new Error("model must be a string.")
  const config = readConfig(options.configPath)
  const modelInput = input.model?.trim() || defaultModelFromConfig(config.json)
  if (!modelInput) {
    throw new Error(
      'No OpenRouter model specified and no default OpenRouter model is configured. Pass model, for example "deepseek/deepseek-v4.1-flash-1214".',
    )
  }
  const modelID = normalizeModelID(modelInput)
  const previousRouting = getProviderRouting(config.json, modelID)

  // Resolve a static decision for "auto" without touching the network.
  const providers = cleanStringList(input.providers, "providers") ?? []
  const auto = input.mode === "auto"
  if (auto) {
    if (providers.length > 0) throw new Error('Mode "auto" does not accept providers. Use it alone to clear routing.')
    const changed = previousRouting !== undefined
    if (changed) writeProviderRouting(config, modelID, undefined)
    return {
      modelID,
      modelName: modelID,
      configPath: config.path,
      routing: undefined,
      previousRouting,
      totalEndpoints: 0,
      healthyEndpoints: 0,
      candidates: [],
      warnings: [],
      unverified: [],
      changed,
    }
  }

  const model =
    options.prefetched && options.prefetched.modelID === modelID
      ? options.prefetched
      : await fetchModelEndpoints(modelID, {
          apiKey: options.apiKey,
          baseURL: options.baseURL,
          fetchImpl: options.fetchImpl,
          signal: options.signal,
        })
  const built = buildRouting(input, model)
  const changed = JSON.stringify(previousRouting ?? null) !== JSON.stringify(built.routing ?? null)
  if (changed) writeProviderRouting(config, modelID, built.routing)
  return {
    modelID,
    modelName: model.name,
    configPath: config.path,
    routing: built.routing,
    previousRouting,
    totalEndpoints: model.endpoints.length,
    healthyEndpoints: model.endpoints.filter((endpoint) => endpoint.healthy).length,
    candidates: built.candidates,
    warnings: built.warnings,
    unverified: built.unverified,
    changed,
  }
}

export async function resetProvider(
  input: { model?: string },
  options: SelectRuntimeOptions = {},
): Promise<SelectResult> {
  return selectProvider({ model: input.model, mode: "auto" }, options)
}

export async function selectCheapestProvider(
  input: { model?: string },
  options: SelectRuntimeOptions & SelectAutoOptions = {},
): Promise<SelectResult> {
  if (input.model !== undefined && typeof input.model !== "string") throw new Error("model must be a string.")
  const config = readConfig(options.configPath)
  const modelInput = input.model?.trim() || defaultModelFromConfig(config.json)
  if (!modelInput) {
    throw new Error(
      'No OpenRouter model specified and no default OpenRouter model is configured. Pass model, for example "deepseek/deepseek-v4.1-flash-1214".',
    )
  }
  const modelID = normalizeModelID(modelInput)
  const previousRouting = getProviderRouting(config.json, modelID)
  const model =
    options.prefetched && options.prefetched.modelID === modelID
      ? options.prefetched
      : await fetchModelEndpoints(modelID, {
          apiKey: options.apiKey,
          baseURL: options.baseURL,
          fetchImpl: options.fetchImpl,
          signal: options.signal,
        })
  const pick = selectAutoEndpoint(model, options)
  const endpoint = pick.endpoint
  if (!endpoint) {
    if (model.endpoints.length === 0) {
      throw new Error(
        `OpenRouter model "${modelID}" has no provider endpoints (router models such as "openrouter/auto" or "openrouter/free" choose their model per request and cannot be pinned). Choose a concrete model instead.`,
      )
    }
    const quantNote =
      options.quantizations && options.quantizations.length > 0
        ? ` matching quantizations: ${options.quantizations.join(", ")}`
        : ""
    const tierNote =
      options.excludeServiceTiers && options.excludeServiceTiers.length > 0
        ? ` excluding service tiers: ${options.excludeServiceTiers.join(", ")}`
        : ""
    throw new Error(`No healthy endpoint with known pricing found for ${modelID}${quantNote}${tierNote}.`)
  }
  const routing = autoRouting(endpoint)
  const changed = JSON.stringify(previousRouting ?? null) !== JSON.stringify(routing)
  if (changed) writeProviderRouting(config, modelID, routing)
  const warnings: string[] = []
  if (pick.relaxed.length > 0) {
    warnings.push(
      `No endpoint met the configured thresholds (uptime >= ${pick.minUptime}%, throughput >= ${pick.minThroughput} tok/s); relaxed: ${pick.relaxed.join(", ")}.`,
    )
  }
  return {
    modelID,
    modelName: model.name,
    configPath: config.path,
    routing,
    previousRouting,
    totalEndpoints: model.endpoints.length,
    healthyEndpoints: model.endpoints.filter((item) => item.healthy).length,
    candidates: [endpoint],
    warnings,
    unverified: [],
    changed,
    auto: pick,
  }
}

export function formatPrice(value: number | null): string {
  if (value === null) return "-"
  if (value === 0) return "$0"
  const decimals = value >= 1 ? 2 : value >= 0.01 ? 3 : value >= 0.001 ? 4 : 6
  return `$${value.toFixed(decimals).replace(/\.?0+$/, "")}`
}

export function formatContext(value: number | null): string {
  if (value === null) return "-"
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`
  return String(value)
}

export function formatUptime(value: number | null): string {
  if (value === null) return "-"
  return `${value.toFixed(Number.isInteger(value) ? 0 : 1)}%`
}

export function formatLatency(value: number | null): string {
  if (value === null) return "-"
  return value >= 1000 ? `${(value / 1000).toFixed(1)}s` : `${Math.round(value)}ms`
}

export function formatThroughput(value: number | null): string {
  if (value === null) return "-"
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(Math.round(value))
}

export function endpointFlags(endpoint: Endpoint): string {
  const flags = `${endpoint.supportsTools ? "T" : ""}${endpoint.supportsReasoning ? "R" : ""}`
  return flags || "-"
}

export function routingSummary(routing: Record<string, unknown> | undefined): string {
  return routing === undefined ? "auto (OpenRouter default routing)" : JSON.stringify(routing)
}

export interface TableRow {
  index: number
  endpoint: Endpoint
  prefix?: string
  selected?: boolean
}

function pad(value: string, width: number, align: "left" | "right" = "left"): string {
  return align === "right" ? value.padStart(width) : value.padEnd(width)
}

export function formatEndpointTable(
  rows: readonly TableRow[],
  options: { includeIndex?: boolean; includeMarkers?: boolean } = {},
): string {
  const includeIndex = options.includeIndex !== false
  const includeMarkers = options.includeMarkers === true
  const cells = rows.map((row) => {
    const endpoint = row.endpoint
    return {
      marker: row.selected ? "◆" : (row.prefix ?? " "),
      index: String(row.index),
      tag: truncate(endpoint.tag, 28),
      provider: truncate(endpoint.providerName, 18),
      quant: endpoint.quantization ?? "-",
      input: formatPrice(endpoint.promptPerMillion),
      output: formatPrice(endpoint.completionPerMillion),
      context: formatContext(endpoint.contextLength),
      uptime: formatUptime(endpoint.uptime30m),
      latency: formatLatency(endpoint.latencyP50Ms),
      throughput: formatThroughput(endpoint.throughputP50),
      flags: endpointFlags(endpoint),
      status: endpoint.healthy ? "ok" : String(endpoint.status),
    }
  })

  const columns: Array<{
    key: keyof (typeof cells)[number]
    header: string
    align: "left" | "right"
  }> = [
    ...(includeMarkers ? [{ key: "marker" as const, header: "", align: "left" as const }] : []),
    ...(includeIndex ? [{ key: "index" as const, header: "#", align: "right" as const }] : []),
    { key: "tag", header: "TAG", align: "left" },
    { key: "provider", header: "PROVIDER", align: "left" },
    { key: "quant", header: "QUANT", align: "left" },
    { key: "input", header: "IN $/M", align: "right" },
    { key: "output", header: "OUT $/M", align: "right" },
    { key: "context", header: "CTX", align: "right" },
    { key: "uptime", header: "UPTIME", align: "right" },
    { key: "latency", header: "P50 LAT", align: "right" },
    { key: "throughput", header: "P50 TPS", align: "right" },
    { key: "flags", header: "FLAGS", align: "right" },
    { key: "status", header: "STATUS", align: "right" },
  ]

  const widths = columns.map((column) => {
    const values = cells.map((cell) => String(cell[column.key]))
    return Math.max(column.header.length, ...values.map((value) => value.length), 1)
  })
  const line = (values: string[]) =>
    columns
      .map((column, i) => pad(values[i] ?? "", widths[i]!, column.align))
      .join("  ")
      .replace(/\s+$/, "")
  const header = line(columns.map((column) => column.header))
  const separator = widths.map((width) => "-".repeat(width)).join("  ")
  const body = cells.map((cell) => line(columns.map((column) => String(cell[column.key]))).replace(/\s+$/, ""))
  return [header, separator, ...body].join("\n")
}

export function formatEndpointLine(endpoint: Endpoint): string {
  const uptime = formatUptime(endpoint.uptime30m ?? endpoint.uptime1d ?? endpoint.uptime5m)
  const throughput = endpoint.throughputP50 === null ? "" : ` · ${formatThroughput(endpoint.throughputP50)} tok/s`
  const latency = endpoint.latencyP50Ms === null ? "" : ` · ${formatLatency(endpoint.latencyP50Ms)}`
  return `- ${endpoint.tag} — ${endpoint.providerName} (${endpoint.quantization ?? "unknown"}) — ${formatPrice(endpoint.promptPerMillion)}/M in, ${formatPrice(endpoint.completionPerMillion)}/M out — ${uptime} uptime${throughput}${latency}${endpoint.healthy ? "" : ` — status ${endpoint.status}`}`
}

export function formatSelectResult(result: SelectResult): string {
  const lines: string[] = []
  if (result.routing === undefined) {
    lines.push(`OpenRouter provider routing cleared for ${result.modelID} (auto).`)
    lines.push(`Config: ${result.configPath}`)
    if (!result.changed) lines.push("Nothing changed; routing was already set to auto.")
    else if (result.previousRouting) lines.push(`Previous routing: ${JSON.stringify(result.previousRouting)}`)
    lines.push("OpenCode reloads config automatically; no restart is needed.")
    return lines.join("\n")
  }

  const healthy = result.candidates.filter((endpoint) => endpoint.healthy).length
  lines.push(`OpenRouter provider routing updated for ${result.modelID}${result.modelName !== result.modelID ? ` (${result.modelName})` : ""}.`)
  lines.push(`Config: ${result.configPath}${result.changed ? "" : " (already up to date)"}`)
  lines.push(`Provider routing: ${JSON.stringify(result.routing)}`)
  if (result.auto) lines.push(...formatAutoPickInfo(result.auto).split("\n"))
  lines.push(
    `Matching endpoints: ${result.candidates.length} of ${result.totalEndpoints} total (${healthy} healthy)`,
  )
  for (const endpoint of result.candidates.slice(0, 8)) lines.push(formatEndpointLine(endpoint))
  if (result.candidates.length > 8) lines.push(`- … and ${result.candidates.length - 8} more`)
  for (const warning of result.warnings) lines.push(`Warning: ${warning}`)
  if (result.unverified.length > 0) {
    lines.push(
      `Note: ${result.unverified.join(", ")} cannot be verified from the public endpoints API; they are still sent to OpenRouter.`,
    )
  }
  lines.push("OpenCode reloads config automatically; no restart is needed. Test with a new request.")
  return lines.join("\n")
}

export interface ListResult {
  model: ModelEndpoints
  configPath: string
  routing: Record<string, unknown> | undefined
  reasoning: unknown
  autoEnabled: boolean
  autoCriteria: ReturnType<typeof autoCriteriaFromPreferences>
  total: number
  available: number
  matched: number
  rows: Endpoint[]
}

export function resolveModelInput(
  inputModel: string | undefined,
  configPath?: string,
): { config: ConfigFile; modelID: string } {
  if (inputModel !== undefined && typeof inputModel !== "string") throw new Error("model must be a string.")
  const config = readConfig(configPath)
  const selected = inputModel?.trim() || defaultModelFromConfig(config.json)
  if (!selected) {
    throw new Error(
      'No OpenRouter model specified and no default OpenRouter model is configured. Pass model, for example "deepseek/deepseek-v4.1-flash-1214".',
    )
  }
  return { config, modelID: normalizeModelID(selected) }
}

export async function listProviders(
  input: ListFilters & { model?: string },
  options: SelectRuntimeOptions = {},
): Promise<ListResult> {
  const { config, modelID } = resolveModelInput(input.model, options.configPath)
  const model =
    options.prefetched && options.prefetched.modelID === modelID
      ? options.prefetched
      : await fetchModelEndpoints(modelID, {
          apiKey: options.apiKey,
          baseURL: options.baseURL,
          fetchImpl: options.fetchImpl,
          signal: options.signal,
        })
  const { limit, ...rest } = input
  const filters: ListFilters = { ...rest, availableOnly: input.availableOnly ?? true, sort: input.sort ?? "price" }
  const matches = filterEndpoints(model.endpoints, filters)
  const rows =
    typeof limit === "number" && Number.isFinite(limit) ? matches.slice(0, Math.max(0, Math.trunc(limit))) : matches
  return {
    model,
    configPath: config.path,
    routing: getProviderRouting(config.json, modelID),
    reasoning: getReasoningSetting(config.json, modelID),
    autoEnabled: isAutoCheapestEnabled(options.configPath),
    autoCriteria: autoCriteriaFromPreferences(options.configPath),
    total: model.endpoints.length,
    available: model.endpoints.filter((endpoint) => endpoint.healthy).length,
    matched: matches.length,
    rows,
  }
}

export function formatListResult(result: ListResult): string {
  const shown = result.rows
  const lines: string[] = []
  const autoCriteria = result.autoCriteria
  const tierRule = autoCriteria.excludeServiceTiers?.length
    ? `; excluded service tiers ${autoCriteria.excludeServiceTiers.join(", ")}`
    : ""
  const autoRule = `strategy ${autoCriteria.strategy}; quantizations ${autoCriteria.quantizations?.length ? autoCriteria.quantizations.join(", ") : "any"}; uptime >= ${autoCriteria.minUptime}%; throughput >= ${autoCriteria.minThroughput} tok/s; cache hit ${autoCriteria.cacheHitRate}%; output share ${autoCriteria.outputShare}%${tierRule}`
  lines.push(`OpenRouter endpoints for ${result.model.modelID} — ${result.model.name}`)
  lines.push(
    `Auto-cheapest mode: ${result.autoEnabled ? `enabled (${autoRule}; applied to every request of every OpenRouter model)` : "disabled (manual selection)"}`,
  )
  lines.push(`Current provider routing: ${routingSummary(result.routing)}`)
  if (result.reasoning !== undefined) {
    lines.push(
      `Reasoning setting: ${typeof result.reasoning === "object" ? JSON.stringify(result.reasoning) : String(result.reasoning)}`,
    )
  }
  lines.push(
    `${result.total} endpoints (${result.available} healthy); ${result.matched} match filters, showing ${shown.length}.`,
  )
  lines.push("")
  lines.push(
    formatEndpointTable(
      shown.map((endpoint, index) => ({ index: index + 1, endpoint })),
      { includeIndex: true },
    ),
  )
  lines.push("")
  lines.push("Legend: FLAGS T=tools, R=reasoning; IN/OUT = USD per million tokens; P50 LAT/TPS = last 30m medians when available.")
  if (shown.length < result.matched) {
    lines.push(`Showing ${shown.length} of ${result.matched} matches; narrow with search/quantization or raise the limit.`)
  }
  return lines.join("\n")
}
