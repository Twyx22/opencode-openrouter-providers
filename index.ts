import { Plugin } from "@opencode/plugin"
import { AutoCheapestService, autoSettingsFrom, type AutoCheapestState } from "./auto"
import {
  AUTO_DEFAULTS,
  formatAutoPickInfo,
  formatEndpointLine,
  formatListResult,
  formatSelectResult,
  listProviders,
  readPreferences,
  resetProvider,
  resolveConfigPath,
  resolveModelInput,
  selectProvider,
  updateAutoPreferences,
  type AutoStrategy,
  type ListFilters,
  type SelectionInput,
  type SortKey,
} from "./core"
import { computeSavings, formatSavingsFr, type SavingsBaseline } from "./savings"

const NAMESPACE = "openrouter"
const OPENROUTER_INTEGRATION_ID = "openrouter"

const MODEL_PROP = {
  type: "string",
  description:
    'OpenRouter model ID, for example "deepseek/deepseek-v4.1-flash-1214". Defaults to the configured default OpenRouter model.',
} as const

const LIST_INPUT = {
  type: "object",
  properties: {
    model: MODEL_PROP,
    search: {
      type: "string",
      description: "Case-insensitive filter on endpoint tag, provider name, endpoint name, or quantization.",
    },
    quantization: {
      type: "string",
      description: 'Only show endpoints with this quantization, for example "fp8", "fp16", "bf16", or "fp4".',
    },
    availableOnly: {
      type: "boolean",
      description: "Only show healthy endpoints (status 0). Defaults to true.",
    },
    supportsTools: {
      type: "boolean",
      description: "Only show endpoints that advertise tool calling support.",
    },
    minContext: {
      type: "integer",
      minimum: 1,
      description: "Only show endpoints whose context window is at least this many tokens.",
    },
    sort: {
      type: "string",
      enum: ["price", "throughput", "latency", "uptime", "context", "name"],
      description: "Sort order. Defaults to price (cheapest blended prompt+completion first).",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: 200,
      description: "Maximum number of rows to return. Defaults to 25.",
    },
  },
  additionalProperties: false,
} as const

const SELECT_INPUT = {
  type: "object",
  properties: {
    model: MODEL_PROP,
    mode: {
      type: "string",
      enum: ["pin", "only", "order", "ignore", "filters", "auto"],
      description:
        'Routing mode. "pin": one exact endpoint tag; "only": allowlist; "order": preferred order with fallback; "ignore": exclude tags; "filters": only quantization/price/sort/data-policy filters; "auto": clear routing. When omitted: one provider means "pin", several mean "only", and filters alone mean "filters". Manual selection disables auto-cheapest mode.',
    },
    providers: {
      type: "array",
      items: { type: "string" },
      description:
        'Endpoint tags from openrouter_list, for example ["morph/fp8"]. Base provider slugs such as "morph" are accepted for only/order/ignore; pin requires an exact tag.',
    },
    allowFallbacks: {
      type: "boolean",
      description:
        "OpenRouter allow_fallbacks. Defaults to false for pin/only, true for order, and is omitted for ignore/filters unless set.",
    },
    quantizations: {
      type: "array",
      items: { type: "string" },
      description: 'Allowed quantization levels, for example ["fp8", "fp16"].',
    },
    sort: {
      type: "string",
      enum: ["price", "throughput", "latency"],
      description: "OpenRouter provider sort preference.",
    },
    dataCollection: {
      type: "string",
      enum: ["allow", "deny"],
      description: 'OpenRouter data_collection policy. Use "deny" to avoid providers that may store or train on prompts.',
    },
    zdr: {
      type: "boolean",
      description: "Require zero data retention providers.",
    },
    requireParameters: {
      type: "boolean",
      description: "Only route to providers supporting every request parameter.",
    },
    maxPricePrompt: {
      type: "number",
      minimum: 0,
      description: "Maximum USD price per million prompt tokens.",
    },
    maxPriceCompletion: {
      type: "number",
      minimum: 0,
      description: "Maximum USD price per million completion tokens.",
    },
  },
  additionalProperties: false,
} as const

const MODEL_ONLY_INPUT = {
  type: "object",
  properties: {
    model: MODEL_PROP,
  },
  additionalProperties: false,
} as const

const AUTO_INPUT = {
  type: "object",
  properties: {
    model: MODEL_PROP,
    quantizations: {
      type: "array",
      items: { type: "string" },
      description:
        'Optional quantization restriction for auto-cheapest selection, for example ["fp8"]. Omit (or pass []) to allow any quantization and pick the absolute cheapest endpoint.',
    },
    excludeServiceTiers: {
      type: "array",
      items: { type: "string" },
      description:
        'Optional service tiers to exclude from auto selection, for example ["flex"] or ["standard", "flex"]. "standard" matches non-tier endpoints; "flex", "priority" and "ultrafast" match tier endpoints. Omitted or [] clears the restriction.',
    },
    strategy: {
      type: "string",
      enum: ["balanced", "price", "speed"],
      description:
        'Auto selection strategy. "balanced" (default): lowest adjusted weighted price after uptime and throughput weighting; "price": lowest weighted price among endpoints meeting uptime/throughput thresholds; "speed": fastest endpoint meeting criteria.',
    },
    minUptime: {
      type: "number",
      minimum: 0,
      maximum: 100,
      description: "Minimum provider uptime percentage over the last 30m/1d/5m when known. Defaults to 95.",
    },
    minThroughput: {
      type: "number",
      minimum: 0,
      description: "Minimum median output throughput in tokens/second when known. Defaults to 30.",
    },
    cacheHitRate: {
      type: "number",
      minimum: 0,
      maximum: 100,
      description:
        "Assumed share of input tokens served from prompt cache, in percent. Weighted price = (1 - outputShare) x [(1 - cacheHitRate) x prompt + cacheHitRate x cacheRead] + outputShare x completion. Defaults to 90.",
    },
    outputShare: {
      type: "number",
      minimum: 0,
      maximum: 100,
      description: "Assumed share of all billed tokens that are completion tokens (reasoning included), in percent. Defaults to 5.",
    },
  },
  additionalProperties: false,
} as const

const SAVINGS_INPUT = {
  type: "object",
  properties: {
    model: MODEL_PROP,
    days: {
      type: "integer",
      minimum: 0,
      description: "Only include OpenCode requests from the last N days. Defaults to 30; 0 means all history.",
    },
    baseline: {
      type: "string",
      enum: ["list", "average", "max"],
      description:
        'Reference price: "list" (default) = OpenRouter model catalog price without provider optimization; "average" = mean of healthy priced endpoints; "max" = most expensive healthy priced endpoint.',
    },
  },
  additionalProperties: false,
} as const

function parseAutoQuantizations(value: unknown): string[] | null {
  if (value === undefined) return null
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error("quantizations must be an array of strings.")
  }
  const cleaned = [...new Set(value.map((item) => (item as string).trim().toLowerCase()).filter(Boolean))]
  return cleaned.length > 0 ? cleaned : null
}

function parseAutoServiceTiers(value: unknown): string[] | null {
  if (value === undefined) return null
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error("excludeServiceTiers must be an array of strings.")
  }
  const cleaned = [
    ...new Set(
      value
        .map((item) => (item as string).trim().toLowerCase())
        .filter(Boolean)
        .map((item) => (item === "default" || item === "none" ? "standard" : item)),
    ),
  ]
  return cleaned.length > 0 ? cleaned : null
}

function parseAutoStrategy(value: unknown, fallback: AutoStrategy): AutoStrategy {
  if (value === undefined) return fallback
  if (value === "balanced" || value === "price" || value === "speed") return value
  throw new Error('strategy must be one of "balanced", "price", or "speed".')
}

function parseAutoNumber(value: unknown, field: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${field} must be a finite number.`)
  return Math.min(max, Math.max(min, value))
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function toListFilters(input: Record<string, unknown>): ListFilters & { model?: string } {
  const filters: ListFilters & { model?: string } = {}
  if (typeof input.model === "string") filters.model = input.model
  if (typeof input.search === "string") filters.search = input.search
  if (typeof input.quantization === "string") filters.quantization = input.quantization
  if (typeof input.availableOnly === "boolean") filters.availableOnly = input.availableOnly
  if (typeof input.supportsTools === "boolean") filters.supportsTools = input.supportsTools
  if (typeof input.minContext === "number" && Number.isFinite(input.minContext)) {
    filters.minContext = Math.max(1, Math.trunc(input.minContext))
  }
  if (typeof input.sort === "string") filters.sort = input.sort as SortKey
  if (typeof input.limit === "number" && Number.isFinite(input.limit)) {
    filters.limit = Math.max(1, Math.min(200, Math.trunc(input.limit)))
  }
  return filters
}

function toolError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

export default Plugin.define({
  id: "openrouter-providers",
  async setup(ctx) {
    const configPath = typeof ctx.options.configPath === "string" ? ctx.options.configPath : undefined
    const baseURL = typeof ctx.options.apiBaseURL === "string" ? ctx.options.apiBaseURL : undefined
    const autoSettings = autoSettingsFrom(asRecord(ctx.options))

    const resolveApiKey = async (): Promise<string | undefined> => {
      if (process.env.OPENROUTER_API_KEY) return process.env.OPENROUTER_API_KEY
      try {
        const connection = await ctx.integration.connection.active(OPENROUTER_INTEGRATION_ID)
        if (!connection) return undefined
        const credential = (await ctx.integration.connection.resolve(connection)) as
          | { type?: string; key?: string }
          | undefined
        if (credential?.type === "key" && typeof credential.key === "string") return credential.key
      } catch {
        return undefined
      }
      return undefined
    }

    const auto = new AutoCheapestService({
      configPath,
      baseURL,
      resolveApiKey,
      settings: autoSettings,
    })

    const assertConfigEdit = (context: {
      sessionID: string
      agent: string
      messageID: string
      id: string
    }) => {
      const target = resolveConfigPath(configPath)
      return ctx.permission.assert({
        sessionID: context.sessionID,
        agent: context.agent,
        source: { type: "tool", messageID: context.messageID, id: context.id },
        action: "edit",
        resources: [target],
        save: [target],
      })
    }

    const ensureManualAllowed = () => {
      if (auto.isEnabled()) {
        throw new Error(
          "Auto-cheapest mode is permanently active on every request of every OpenRouter model; manual routing is blocked. Disable it explicitly first with `openrouter-provider --manual` (or OPENROUTER_PROVIDERS_AUTO_CHEAPEST=0), then retry.",
        )
      }
    }

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: NAMESPACE,
        description:
          "Inspect OpenRouter model endpoints (providers, quantization, pricing, uptime, throughput, latency) and configure OpenRouter provider routing in OpenCode. Auto-cheapest mode is permanently enabled by default: every request of every OpenRouter model is routed to the best endpoint scored on cache-aware weighted price (prompt + prompt-cache read + completion), uptime and tokens/s, according to saved preferences.",
      })

      editor.add({
        name: "list",
        description:
          'List the live OpenRouter endpoints/providers serving a model, with each endpoint tag (used as the provider identifier for pin/only/order/ignore), quantization, USD price per million tokens, context, uptime, latency, throughput, and tool/reasoning support. Also shows whether auto-cheapest mode is enabled and the provider routing currently configured in OpenCode. Call this first, then use openrouter_select with the desired tag(s). Defaults to the configured default OpenRouter model.',
        input: LIST_INPUT,
        options: { namespace: NAMESPACE, codemode: true },
        execute: async (rawInput, context) => {
          try {
            const input = asRecord(rawInput)
            const filters = toListFilters(input)
            const limit = typeof filters.limit === "number" ? filters.limit : 25
            const apiKey = await resolveApiKey()
            const result = await listProviders(
              { ...filters, limit },
              { configPath, apiKey, baseURL, signal: context.signal },
            )
            return {
              content: formatListResult(result),
              metadata: {
                model: result.model.modelID,
                autoEnabled: result.autoEnabled,
                totalEndpoints: result.total,
                healthyEndpoints: result.available,
                matched: result.matched,
                shown: result.rows.length,
                routing: result.routing ?? null,
              },
            }
          } catch (error) {
            throw toolError(error)
          }
        },
      })

      editor.add({
        name: "select",
        description:
          "Choose and save MANUAL OpenRouter provider routing for a model in the global OpenCode config (auto-reloaded). Only available when auto-cheapest mode is disabled (openrouter-provider --manual or OPENROUTER_PROVIDERS_AUTO_CHEAPEST=0); while auto-cheapest is active this tool refuses manual changes because the best endpoint is enforced on every request. Modes: pin (one exact endpoint tag, no fallbacks by default), only (allowlist), order (priority order), ignore (exclude), filters (quantization/price/sort/data-policy only), auto (clear). Validates tag names and confirms at least one endpoint matches before writing.",
        input: SELECT_INPUT,
        options: { namespace: NAMESPACE, codemode: true },
        execute: async (rawInput, context) => {
          try {
            const input = asRecord(rawInput) as SelectionInput
            ensureManualAllowed()
            await assertConfigEdit(context)
            const apiKey = await resolveApiKey()
            const result = await selectProvider(input, {
              configPath,
              apiKey,
              baseURL,
              signal: context.signal,
            })
            return {
              content: `${formatSelectResult(result)}\nManual mode is active; use openrouter_auto to re-enable permanent auto-cheapest selection.`,
              metadata: {
                model: result.modelID,
                configPath: result.configPath,
                autoEnabled: false,
                routing: result.routing ?? null,
                changed: result.changed,
                matchingEndpoints: result.candidates.length,
                healthyMatchingEndpoints: result.candidates.filter((endpoint) => endpoint.healthy).length,
                totalEndpoints: result.totalEndpoints,
              },
            }
          } catch (error) {
            throw toolError(error)
          }
        },
      })

      editor.add({
        name: "reset",
        description:
          "Clear OpenRouter provider routing for a model in the global OpenCode config so OpenRouter's automatic routing is used again (MANUAL mode only; refuses while auto-cheapest is active). Keeps other settings such as reasoning enabled.",
        input: MODEL_ONLY_INPUT,
        options: { namespace: NAMESPACE, codemode: true },
        execute: async (rawInput, context) => {
          try {
            const input = asRecord(rawInput)
            if (input.model !== undefined && typeof input.model !== "string") {
              throw new Error("model must be a string.")
            }
            ensureManualAllowed()
            await assertConfigEdit(context)
            const result = await resetProvider(
              { model: typeof input.model === "string" ? input.model : undefined },
              { configPath },
            )
            return {
              content: `${formatSelectResult(result)}\nManual mode is active; use openrouter_auto to re-enable permanent auto-cheapest selection.`,
              metadata: {
                model: result.modelID,
                configPath: result.configPath,
                autoEnabled: false,
                routing: null,
                changed: result.changed,
                previousRouting: result.previousRouting ?? null,
              },
            }
          } catch (error) {
            throw toolError(error)
          }
        },
      })

      editor.add({
        name: "auto",
        description:
          'Enable permanent auto-cheapest mode, save the routing preferences, and immediately apply the best OpenRouter endpoint to the selected/default model. Weighted price accounts for prompt (uncached input), prompt-cache read (cacheHitRate, default 90% of input tokens) and completion (outputShare, default 5% of all tokens) pricing, plus provider uptime and output throughput (tok/s). Default strategy "balanced" minimizes adjusted price = weighted price / (uptime factor × sqrt(throughput/100)); "price" picks the lowest weighted price meeting thresholds; "speed" picks the fastest. Defaults: strategy balanced, minUptime 95%, minThroughput 30 tok/s, cacheHitRate 90%, outputShare 5%. Once enabled, the selection is refreshed and enforced on every request of every OpenRouter model you pick in OpenCode. Optional quantizations (e.g. ["fp8"]) and excludeServiceTiers (e.g. ["flex"], or ["standard"] for non-tier endpoints) restrict the pool; omitting them (or []) clears the restriction. When no model is configured yet, preferences are still saved and applied automatically to the next model picked in OpenCode.',
        input: AUTO_INPUT,
        options: { namespace: NAMESPACE, codemode: true },
        execute: async (rawInput, context) => {
          try {
            const input = asRecord(rawInput)
            if (input.model !== undefined && typeof input.model !== "string") {
              throw new Error("model must be a string.")
            }
            if (autoSettings.hardEnabled === false) {
              throw new Error("Auto-cheapest mode is disabled by plugin configuration (autoCheapest: false).")
            }
            const quantizations = parseAutoQuantizations(input.quantizations)
            const excludeServiceTiers = parseAutoServiceTiers(input.excludeServiceTiers)
            const strategy = parseAutoStrategy(
              input.strategy,
              autoSettings.strategy ?? AUTO_DEFAULTS.strategy,
            )
            const minUptime = parseAutoNumber(
              input.minUptime,
              "minUptime",
              autoSettings.minUptime ?? AUTO_DEFAULTS.minUptime,
              0,
              100,
            )
            const minThroughput = parseAutoNumber(
              input.minThroughput,
              "minThroughput",
              autoSettings.minThroughput ?? AUTO_DEFAULTS.minThroughput,
              0,
              Number.MAX_SAFE_INTEGER,
            )
            const cacheHitRate = parseAutoNumber(
              input.cacheHitRate,
              "cacheHitRate",
              autoSettings.cacheHitRate ?? AUTO_DEFAULTS.cacheHitRate,
              0,
              100,
            )
            const outputShare = parseAutoNumber(
              input.outputShare,
              "outputShare",
              autoSettings.outputShare ?? AUTO_DEFAULTS.outputShare,
              0,
              100,
            )
            await assertConfigEdit(context)
            const requestedModel = typeof input.model === "string" ? input.model : undefined
            let modelID: string | undefined
            try {
              modelID = resolveModelInput(requestedModel, configPath).modelID
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              if (requestedModel !== undefined || !/no default OpenRouter model/i.test(message)) throw error
            }
            const previous = readPreferences(configPath)
            updateAutoPreferences(
              {
                autoCheapest: true,
                autoQuantizations: quantizations,
                autoExcludeServiceTiers: excludeServiceTiers,
                autoStrategy: strategy,
                autoMinUptime: minUptime,
                autoMinThroughput: minThroughput,
                autoCacheHitRate: cacheHitRate,
                autoOutputShare: outputShare,
              },
              configPath,
            )
            if (modelID === undefined) {
              return {
                content: [
                  "Auto-cheapest mode enabled; preferences saved.",
                  ...formatAutoPickInfo({
                    endpoint: undefined,
                    strategy,
                    minUptime,
                    minThroughput,
                    cacheHitRate,
                    outputShare,
                    ...(quantizations ? { quantizations } : {}),
                    ...(excludeServiceTiers ? { excludeServiceTiers } : {}),
                    relaxed: [],
                    candidates: [],
                    poolSize: 0,
                    healthyPricedCount: 0,
                  })
                    .split("\n")
                    .slice(0, 1),
                  "No default OpenRouter model is configured yet. The plugin will apply these preferences automatically to every OpenRouter model you pick in OpenCode.",
                ].join("\n"),
                metadata: {
                  model: null,
                  configPath: resolveConfigPath(configPath),
                  autoEnabled: true,
                  autoQuantizations: quantizations,
                  autoExcludeServiceTiers: excludeServiceTiers,
                  strategy,
                  minUptime,
                  minThroughput,
                  cacheHitRate,
                  outputShare,
                },
              }
            }
            let state: AutoCheapestState | undefined
            try {
              state = await auto.applyNow(modelID)
            } catch (error) {
              updateAutoPreferences(
                {
                  autoCheapest: previous.autoCheapest ?? true,
                  autoQuantizations: previous.autoQuantizations ?? null,
                  autoExcludeServiceTiers: previous.autoExcludeServiceTiers ?? null,
                  autoStrategy: previous.autoStrategy ?? null,
                  autoMinUptime: previous.autoMinUptime ?? null,
                  autoMinThroughput: previous.autoMinThroughput ?? null,
                  autoCacheHitRate: previous.autoCacheHitRate ?? null,
                  autoOutputShare: previous.autoOutputShare ?? null,
                },
                configPath,
              )
              throw error
            }
            if (!state) throw new Error(`Could not apply auto-cheapest mode for ${modelID}.`)
            const endpoint = state.endpoint
            const top = state.pick.candidates[0]
            const content = [
              `Auto-cheapest mode enabled for ${modelID}${state.modelName !== modelID ? ` (${state.modelName})` : ""}.`,
              ...formatAutoPickInfo(state.pick).split("\n"),
              `Provider routing: ${JSON.stringify(state.routing)}`,
              formatEndpointLine(endpoint),
              `Config: ${state.configPath}${state.changed ? "" : " (already up to date)"}`,
              "Permanent auto-cheapest is enforced on every request of every OpenRouter model; live data is refreshed on each model request and prices/providers switch automatically.",
            ].join("\n")
            return {
              content,
              metadata: {
                model: modelID,
                configPath: state.configPath,
                autoEnabled: true,
                autoQuantizations: quantizations,
                autoExcludeServiceTiers: excludeServiceTiers,
                strategy: state.pick.strategy,
                minUptime: state.pick.minUptime,
                minThroughput: state.pick.minThroughput,
                cacheHitRate: state.pick.cacheHitRate,
                outputShare: state.pick.outputShare,
                routing: state.routing,
                changed: state.changed,
                provider: endpoint.tag,
                promptPerMillion: endpoint.promptPerMillion,
                completionPerMillion: endpoint.completionPerMillion,
                cacheReadPerMillion: endpoint.cacheReadPerMillion,
                weightedPricePerMillion: top?.rawPrice ?? null,
                adjustedScore: top?.adjustedPrice ?? null,
                uptime30m: top?.uptime ?? null,
                throughputP50: top?.throughput ?? null,
                relaxed: state.pick.relaxed,
              },
            }
          } catch (error) {
            throw toolError(error)
          }
        },
      })

      editor.add({
        name: "savings",
        description:
          'Calculate how much money auto-cheapest routing saved on real OpenCode OpenRouter usage. Reads assistant message tokens and recorded costs (which include prompt-cache reads at the routed endpoint price) from the local OpenCode database and compares actual cost against a reference price: "list" (default) = OpenRouter model catalog price without provider optimization, "average" = mean of healthy priced endpoints, "max" = most expensive healthy priced endpoint. Returns totals and a per-model breakdown in USD.',
        input: SAVINGS_INPUT,
        options: { namespace: NAMESPACE, codemode: true },
        execute: async (rawInput, context) => {
          try {
            const input = asRecord(rawInput)
            if (input.model !== undefined && typeof input.model !== "string") {
              throw new Error("model must be a string.")
            }
            if (input.days !== undefined && (typeof input.days !== "number" || !Number.isFinite(input.days) || input.days < 0)) {
              throw new Error("days must be a non-negative number.")
            }
            let baseline: SavingsBaseline = "list"
            if (input.baseline !== undefined) {
              if (input.baseline === "list" || input.baseline === "average" || input.baseline === "max") {
                baseline = input.baseline
              } else {
                throw new Error('baseline must be one of "list", "average", or "max".')
              }
            }
            const apiKey = await resolveApiKey()
            const result = await computeSavings({
              model: typeof input.model === "string" ? input.model : undefined,
              days: typeof input.days === "number" ? Math.trunc(input.days) : 30,
              baseline,
              apiKey,
              baseURL,
              signal: context.signal,
              configPath,
              autoEnabled: auto.isEnabled(),
            })
            return {
              content: formatSavingsFr(result),
              metadata: {
                baseline: result.baseline,
                dbPath: result.dbPath,
                days: result.days,
                requests: result.totals.requests,
                actualCost: result.totals.actualCost,
                baselineCost: result.totals.baselineCost,
                saved: result.totals.saved,
                savedPercent: result.totals.savedPercent,
                models: result.models.map((model) => ({
                  model: model.modelID,
                  requests: model.requests,
                  actualCost: model.actualCost,
                  baselineCost: model.baselineCost,
                  saved: model.saved,
                  savedPercent: model.savedPercent,
                })),
                notes: result.notes,
              },
            }
          } catch (error) {
            throw toolError(error)
          }
        },
      })
    })

    if (autoSettings.hardEnabled === false) return

    // Every model call goes through exactly one of these hooks (primary agent loop, compaction, transient
    // generate, title). Force-refresh the live catalog here so each OpenRouter request is routed with fresh data.
    const attachRequestHook = async (name: "context" | "compaction" | "generate" | "title") => {
      await ctx.session.hook(
        name,
        async (event) => {
          if (event.model.providerID !== "openrouter") return
          try {
            const override = await auto.providerOverride(event.model.id, { force: true })
            if (override) event.options.provider = override
          } catch (error) {
            auto.reportError(event.model.id, error)
          }
        },
        { providerID: "openrouter" },
      )
    }
    await attachRequestHook("context")
    await attachRequestHook("compaction")
    await attachRequestHook("generate")
    await attachRequestHook("title")

    // Final safety net: rewrite the provider field in the outgoing JSON body for every OpenRouter request.
    // It reuses the selection just refreshed by the request hook above; if the cache is missing (HTTP failover) or
    // older than the freshness window, providerOverride refreshes before rewriting.
    await ctx.session.hook(
      "http.request",
      async (event) => {
        if (event.model.providerID !== "openrouter") return
        try {
          const override = await auto.providerOverride(event.model.id)
          if (!override) return
          if (event.request.headers.get("content-encoding")) return
          const text = await event.request.clone().text()
          if (!text) return
          let payload: unknown
          try {
            payload = JSON.parse(text)
          } catch {
            return
          }
          if (!payload || typeof payload !== "object" || Array.isArray(payload)) return
          const record = payload as Record<string, unknown>
          record.provider = override
          const headers = new Headers(event.request.headers)
          headers.delete("content-length")
          event.request = new Request(event.request.url, {
            method: event.request.method,
            headers,
            body: JSON.stringify(record),
          })
        } catch (error) {
          auto.reportError(event.model.id, error)
        }
      },
      { providerID: "openrouter" },
    )

    await ctx.session.hook(
      "http.response",
      (event) => {
        if (event.model.providerID !== "openrouter") return
        auto.reportFailure(event.model.id, event.response.status)
      },
      { providerID: "openrouter" },
    )

    auto.start()

    const abort = new AbortController()
    void (async () => {
      try {
        for await (const _event of ctx.event.subscribe({ types: ["config.updated"], signal: abort.signal })) {
          auto.onConfigUpdated()
        }
      } catch {}
    })()

    return async () => {
      abort.abort()
      auto.stop()
    }
  },
})
