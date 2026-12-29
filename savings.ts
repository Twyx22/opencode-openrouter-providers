import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  OPENROUTER_API_BASE,
  fetchModelEndpoints,
  isAutoCheapestEnabled,
  normalizeModelID,
  type Endpoint,
  type FetchOptions,
} from "./core"

export type SavingsBaseline = "list" | "average" | "max"

export interface TokenTotals {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

/** Prices in USD per million tokens. */
export interface TokenPrice {
  prompt: number
  completion: number
  cacheRead: number
  cacheWrite: number
}

interface CatalogPrice extends TokenPrice {
  overrides: Array<{ minPromptTokens: number; price: Partial<TokenPrice> }>
}

export interface UsageRecord {
  timestamp: number
  modelID: string
  cost: number
  tokens: TokenTotals
}

export interface ModelSavings {
  modelID: string
  requests: number
  tokens: TokenTotals
  actualCost: number
  baselineCost: number
  saved: number
  savedPercent: number
}

export interface SavingsResult {
  generatedAt: string
  dbPath: string
  baseline: SavingsBaseline
  days: number
  since: string | null
  until: string
  autoEnabled: boolean
  totals: ModelSavings & { modelID: "TOTAL" }
  models: ModelSavings[]
  notes: string[]
}

export interface SavingsOptions {
  dbPath?: string
  days?: number
  model?: string
  baseline?: SavingsBaseline
  apiKey?: string
  baseURL?: string
  fetchImpl?: typeof fetch
  signal?: AbortSignal
  now?: number
  configPath?: string
  autoEnabled?: boolean
}

export interface OpenCodeUsage {
  dbPath: string
  records: UsageRecord[]
  since: number | null
}

const MS_PER_DAY = 86_400_000

const BASELINE_LABELS: Record<SavingsBaseline, string> = {
  list: "prix catalogue OpenRouter du modèle (sans optimisation de provider)",
  average: "moyenne des endpoints sains du modèle",
  max: "endpoint sain le plus cher du modèle",
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function resolveOpenCodeDbPath(explicit?: string): string {
  if (explicit && explicit.trim()) return path.resolve(explicit)
  const fromEnv = process.env.OPENCODE_DB
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv)
  const dataHome = process.env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), ".local", "share")
  return path.join(dataHome, "opencode", "opencode.db")
}

function parseUsageRecord(dataText: string): UsageRecord | undefined {
  let data: unknown
  try {
    data = JSON.parse(dataText)
  } catch {
    return undefined
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined
  const record = data as Record<string, any>
  const model = record.model
  if (!model || typeof model !== "object" || model.providerID !== "openrouter" || typeof model.id !== "string") {
    return undefined
  }
  if (typeof record.cost !== "number" || !Number.isFinite(record.cost) || record.cost < 0) return undefined
  const rawTokens = record.tokens
  if (!rawTokens || typeof rawTokens !== "object") return undefined
  const positive = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
  let modelID: string
  try {
    modelID = normalizeModelID(model.id)
  } catch {
    return undefined
  }
  const cache = rawTokens.cache && typeof rawTokens.cache === "object" ? rawTokens.cache : {}
  return {
    timestamp: positive(record.time?.completed) || positive(record.time?.created),
    modelID,
    cost: record.cost,
    tokens: {
      input: positive(rawTokens.input),
      output: positive(rawTokens.output),
      reasoning: positive(rawTokens.reasoning),
      cacheRead: positive(cache.read),
      cacheWrite: positive(cache.write),
    },
  }
}

/**
 * Reads OpenRouter assistant messages (cost + token breakdown) from the local OpenCode SQLite database.
 * Only messages with a recorded numeric cost and an OpenRouter model are returned.
 */
export function readOpenCodeUsage(
  options: { dbPath?: string; days?: number; model?: string; now?: number } = {},
): OpenCodeUsage {
  const dbPath = resolveOpenCodeDbPath(options.dbPath)
  if (!existsSync(dbPath)) {
    throw new Error(
      `OpenCode database not found at ${dbPath}. Use --db <path> or OPENCODE_DB to point to opencode.db.`,
    )
  }
  const days = options.days ?? 30
  if (!Number.isFinite(days) || days < 0) throw new Error("days must be a non-negative number.")
  const now = options.now ?? Date.now()
  const since = days > 0 ? Math.trunc(now - days * MS_PER_DAY) : null
  const modelFilter = options.model ? normalizeModelID(options.model) : undefined

  let db: Database
  try {
    db = new Database(dbPath, { readonly: true })
  } catch (error) {
    throw new Error(`Could not open OpenCode database ${dbPath}: ${errorMessage(error)}`)
  }
  try {
    const statement =
      since === null
        ? db.query("SELECT data FROM session_message WHERE type = 'assistant' ORDER BY time_created ASC")
        : db.query(
            "SELECT data FROM session_message WHERE type = 'assistant' AND time_created >= ? ORDER BY time_created ASC",
          )
    let rows: Array<{ data: string }>
    try {
      rows = (since === null ? statement.all() : statement.all(since)) as Array<{ data: string }>
    } finally {
      statement.finalize()
    }
    const records: UsageRecord[] = []
    for (const row of rows) {
      const record = parseUsageRecord(row.data)
      if (!record) continue
      if (modelFilter && record.modelID !== modelFilter) continue
      records.push(record)
    }
    return { dbPath, records, since }
  } catch (error) {
    throw new Error(`Could not read OpenCode usage from ${dbPath}: ${errorMessage(error)}`)
  } finally {
    db.close()
  }
}

function perMillion(value: unknown): number | null {
  const numeric =
    typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN
  if (!Number.isFinite(numeric) || numeric < 0) return null
  return Math.round(numeric * 1e12) / 1e6
}

/** Fetches the OpenRouter model catalog (`GET /models`) and keeps usable per-million prices. */
export async function fetchModelCatalogPricing(options: FetchOptions = {}): Promise<Map<string, CatalogPrice>> {
  const baseURL = (options.baseURL ?? process.env.OPENROUTER_API_BASE ?? OPENROUTER_API_BASE).replace(/\/+$/, "")
  const headers: Record<string, string> = {
    Accept: "application/json",
    "HTTP-Referer": "https://opencode.ai/",
    "X-Title": "opencode-openrouter-providers",
  }
  if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`
  const url = `${baseURL}/models`
  let response: Response
  try {
    response = await (options.fetchImpl ?? fetch)(url, { headers, signal: options.signal })
  } catch (error) {
    throw new Error(`Could not reach OpenRouter at ${url}: ${errorMessage(error)}`)
  }
  if (!response.ok) {
    const body = await response.text().catch(() => "")
    throw new Error(`OpenRouter returned HTTP ${response.status} for /models: ${body.slice(0, 300) || response.statusText}`)
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new Error("OpenRouter returned invalid JSON for /models.")
  }
  const list = Array.isArray((payload as { data?: unknown })?.data) ? ((payload as { data: unknown[] }).data) : []
  const catalog = new Map<string, CatalogPrice>()
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    const id = typeof record.id === "string" ? record.id : undefined
    if (!id) continue
    const pricing =
      record.pricing && typeof record.pricing === "object" && !Array.isArray(record.pricing)
        ? (record.pricing as Record<string, unknown>)
        : {}
    const prompt = perMillion(pricing.prompt)
    const completion = perMillion(pricing.completion)
    if (prompt === null || completion === null) continue // variable/router pricing (-1) has no usable baseline
    const cacheRead = perMillion(pricing.input_cache_read) ?? prompt
    const cacheWrite = perMillion(pricing.input_cache_write) ?? 0
    const overrides: CatalogPrice["overrides"] = []
    if (Array.isArray(pricing.overrides)) {
      for (const raw of pricing.overrides) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue
        const entry = raw as Record<string, unknown>
        const minPromptTokens =
          typeof entry.min_prompt_tokens === "number" && Number.isFinite(entry.min_prompt_tokens)
            ? entry.min_prompt_tokens
            : 0
        if (minPromptTokens <= 0) continue
        const price: Partial<TokenPrice> = {}
        const overridePrompt = perMillion(entry.prompt)
        if (overridePrompt !== null) price.prompt = overridePrompt
        const overrideCompletion = perMillion(entry.completion)
        if (overrideCompletion !== null) price.completion = overrideCompletion
        const overrideCacheRead = perMillion(entry.input_cache_read)
        if (overrideCacheRead !== null) price.cacheRead = overrideCacheRead
        const overrideCacheWrite = perMillion(entry.input_cache_write)
        if (overrideCacheWrite !== null) price.cacheWrite = overrideCacheWrite
        if (Object.keys(price).length > 0) overrides.push({ minPromptTokens, price })
      }
    }
    overrides.sort((a, b) => b.minPromptTokens - a.minPromptTokens)
    catalog.set(id, { prompt, completion, cacheRead, cacheWrite, overrides })
  }
  return catalog
}

/** Applies the highest matching long-context override (min_prompt_tokens) for the record's prompt size. */
function catalogPriceFor(price: CatalogPrice, tokens: TokenTotals): TokenPrice {
  const base: TokenPrice = {
    prompt: price.prompt,
    completion: price.completion,
    cacheRead: price.cacheRead,
    cacheWrite: price.cacheWrite,
  }
  const totalPrompt = tokens.input + tokens.cacheRead + tokens.cacheWrite
  const override = price.overrides.find((candidate) => totalPrompt >= candidate.minPromptTokens)
  return override ? { ...base, ...override.price } : base
}

function endpointTokenPrice(endpoint: Endpoint): TokenPrice | undefined {
  if (!endpoint.healthy || endpoint.promptPerMillion === null || endpoint.completionPerMillion === null) return undefined
  return {
    prompt: endpoint.promptPerMillion,
    completion: endpoint.completionPerMillion,
    cacheRead: endpoint.cacheReadPerMillion ?? endpoint.promptPerMillion,
    cacheWrite: endpoint.cacheWritePerMillion ?? 0,
  }
}

/** Cost in USD for a token breakdown at the given per-million prices (reasoning is billed as output). */
export function tokenCost(tokens: TokenTotals, price: TokenPrice): number {
  return (
    tokens.input * price.prompt +
    (tokens.output + tokens.reasoning) * price.completion +
    tokens.cacheRead * price.cacheRead +
    tokens.cacheWrite * price.cacheWrite
  ) / 1_000_000
}

function emptyTokens(): TokenTotals {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
}

function addTokens(target: TokenTotals, source: TokenTotals): void {
  target.input += source.input
  target.output += source.output
  target.reasoning += source.reasoning
  target.cacheRead += source.cacheRead
  target.cacheWrite += source.cacheWrite
}

function percentSaved(baselineCost: number, actualCost: number): number {
  if (baselineCost <= 0) return 0
  return ((baselineCost - actualCost) / baselineCost) * 100
}

/**
 * Computes how much money provider routing saved on real OpenCode usage.
 * Actual cost comes from OpenCode's recorded per-message cost (billed at the endpoint price, cache reads included).
 * Baseline cost re-prices the same token breakdown at:
 *   - "list"    the OpenRouter model catalog price (default; what the model costs without provider optimization),
 *   - "average" the mean cost across the model's healthy priced endpoints,
 *   - "max"     the cost at the most expensive healthy priced endpoint.
 */
export async function computeSavings(options: SavingsOptions = {}): Promise<SavingsResult> {
  const baseline = options.baseline ?? "list"
  const days = options.days ?? 30
  const now = options.now ?? Date.now()
  const usage = readOpenCodeUsage({ dbPath: options.dbPath, days, model: options.model, now })
  const notes: string[] = []

  const grouped = new Map<string, UsageRecord[]>()
  for (const record of usage.records) {
    const list = grouped.get(record.modelID) ?? []
    list.push(record)
    grouped.set(record.modelID, list)
  }

  let catalog: Map<string, CatalogPrice> | undefined
  if (baseline === "list" && grouped.size > 0) {
    catalog = await fetchModelCatalogPricing({
      apiKey: options.apiKey,
      baseURL: options.baseURL,
      fetchImpl: options.fetchImpl,
      signal: options.signal,
    })
  }

  const models: ModelSavings[] = []
  for (const [modelID, records] of grouped) {
    let baselineCost = 0
    let computable = true
    if (baseline === "list") {
      const price = catalog?.get(modelID)
      if (!price) {
        notes.push(`${modelID} : absent du catalogue /models ou prix variable (modèle routeur) — ignoré`)
        computable = false
      } else {
        for (const record of records) {
          baselineCost += tokenCost(record.tokens, catalogPriceFor(price, record.tokens))
        }
      }
    } else {
      try {
        const model = await fetchModelEndpoints(modelID, {
          apiKey: options.apiKey,
          baseURL: options.baseURL,
          fetchImpl: options.fetchImpl,
          signal: options.signal,
        })
        const prices = model.endpoints
          .map((endpoint) => endpointTokenPrice(endpoint))
          .filter((price): price is TokenPrice => price !== undefined)
        if (prices.length === 0) {
          notes.push(`${modelID} : aucun endpoint sain avec un prix connu — ignoré`)
          computable = false
        } else {
          for (const record of records) {
            const costs = prices.map((price) => tokenCost(record.tokens, price))
            baselineCost +=
              baseline === "average"
                ? costs.reduce((sum, value) => sum + value, 0) / costs.length
                : Math.max(...costs)
          }
        }
      } catch (error) {
        notes.push(`${modelID} : endpoints indisponibles (${errorMessage(error)}) — ignoré`)
        computable = false
      }
    }
    if (!computable) continue

    const tokens = emptyTokens()
    let actualCost = 0
    for (const record of records) {
      actualCost += record.cost
      addTokens(tokens, record.tokens)
    }
    models.push({
      modelID,
      requests: records.length,
      tokens,
      actualCost,
      baselineCost,
      saved: baselineCost - actualCost,
      savedPercent: percentSaved(baselineCost, actualCost),
    })
  }

  models.sort((a, b) => b.actualCost - a.actualCost || a.modelID.localeCompare(b.modelID))
  const totalTokens = emptyTokens()
  let totalActual = 0
  let totalBaseline = 0
  let totalRequests = 0
  for (const model of models) {
    addTokens(totalTokens, model.tokens)
    totalActual += model.actualCost
    totalBaseline += model.baselineCost
    totalRequests += model.requests
  }
  const totals = {
    modelID: "TOTAL" as const,
    requests: totalRequests,
    tokens: totalTokens,
    actualCost: totalActual,
    baselineCost: totalBaseline,
    saved: totalBaseline - totalActual,
    savedPercent: percentSaved(totalBaseline, totalActual),
  }

  return {
    generatedAt: new Date(now).toISOString(),
    dbPath: usage.dbPath,
    baseline,
    days,
    since: usage.since === null ? null : new Date(usage.since).toISOString(),
    until: new Date(now).toISOString(),
    autoEnabled: options.autoEnabled ?? isAutoCheapestEnabled(options.configPath),
    totals,
    models,
    notes,
  }
}

function formatUsd(value: number): string {
  const abs = Math.abs(value)
  const digits = abs === 0 || abs >= 0.01 ? 4 : 6
  return `${value < 0 ? "-" : ""}$${abs.toFixed(digits)}`
}

function formatPercent(value: number): string {
  const sign = value < 0 ? "-" : ""
  return `${sign}${Math.abs(value).toFixed(1)}%`
}

function formatDateFr(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const day = String(date.getDate()).padStart(2, "0")
  const month = String(date.getMonth() + 1).padStart(2, "0")
  return `${day}/${month}/${date.getFullYear()}`
}

function formatCompactTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.?0+$/, "")}k`
  return String(Math.round(value))
}

export function formatSavingsFr(result: SavingsResult): string {
  const lines: string[] = []
  const periodLabel = result.days > 0 ? `${result.days} derniers jours` : "tout l'historique"
  const requestLabel = `${result.totals.requests} requête${result.totals.requests === 1 ? "" : "s"}`
  lines.push(`Économies OpenRouter — ${requestLabel} (${periodLabel})`)
  lines.push(`Base OpenCode : ${result.dbPath}`)
  lines.push(`Référence : ${BASELINE_LABELS[result.baseline]}`)
  if (result.since) lines.push(`Période : du ${formatDateFr(result.since)} au ${formatDateFr(result.until)}`)
  else lines.push(`Période : jusqu'au ${formatDateFr(result.until)} (tout l'historique)`)
  lines.push(`Mode auto : ${result.autoEnabled ? "actif" : "inactif (mode manuel)"}`)
  lines.push("")

  if (result.models.length === 0) {
    lines.push("Aucune requête OpenRouter avec un coût exploitable sur cette période.")
    for (const note of result.notes) lines.push(`Note : ${note}`)
    return lines.join("\n")
  }

  const modelWidth = Math.max("Modèle".length, "TOTAL".length, ...result.models.map((model) => model.modelID.length))
  const header = `${"Modèle".padEnd(modelWidth)}  ${"Requêtes".padStart(8)}  ${"Coût réel".padStart(10)}  ${"Référence".padStart(10)}  ${"Économisé".padStart(10)}  ${"%".padStart(7)}`
  lines.push(header)
  lines.push("-".repeat(header.length))
  for (const model of result.models) {
    lines.push(
      `${model.modelID.padEnd(modelWidth)}  ${String(model.requests).padStart(8)}  ${formatUsd(model.actualCost).padStart(10)}  ${formatUsd(model.baselineCost).padStart(10)}  ${formatUsd(model.saved).padStart(10)}  ${formatPercent(model.savedPercent).padStart(7)}`,
    )
  }
  lines.push("-".repeat(header.length))
  const totals = result.totals
  lines.push(
    `${"TOTAL".padEnd(modelWidth)}  ${String(totals.requests).padStart(8)}  ${formatUsd(totals.actualCost).padStart(10)}  ${formatUsd(totals.baselineCost).padStart(10)}  ${formatUsd(totals.saved).padStart(10)}  ${formatPercent(totals.savedPercent).padStart(7)}`,
  )
  lines.push("")
  if (totals.saved > 0) {
    lines.push(
      `Économie totale : ${formatUsd(totals.saved)} (${formatPercent(totals.savedPercent)} de moins que la référence).`,
    )
  } else if (totals.saved < 0) {
    lines.push(
      `Surcoût total : ${formatUsd(-totals.saved)} (${formatPercent(Math.abs(totals.savedPercent))} de plus que la référence).`,
    )
  } else {
    lines.push("Économie totale : aucune (coût réel égal à la référence).")
  }
  lines.push(
    `Coût réel : ${formatUsd(totals.actualCost)} · Référence : ${formatUsd(totals.baselineCost)} · Tokens : ${formatCompactTokens(totals.tokens.input)} entrée, ${formatCompactTokens(totals.tokens.cacheRead)} cache read, ${formatCompactTokens(totals.tokens.output + totals.tokens.reasoning)} sortie`,
  )
  for (const note of result.notes) lines.push(`Note : ${note}`)
  return lines.join("\n")
}
