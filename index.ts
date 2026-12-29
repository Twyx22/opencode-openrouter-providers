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
    strategy: {
      type: "string",
      enum: ["balanced", "price", "speed"],
      description:
        'Auto selection strategy. "balanced" (default): lowest adjusted price after uptime and throughput weighting; "price": lowest raw price among endpoints meeting uptime/throughput thresholds; "speed": fastest endpoint meeting criteria.',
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
          "Inspect OpenRouter model endpoints (providers, quantization, pricing, uptime, throughput, latency) and configure OpenRouter provider routing in OpenCode. Auto-cheapest mode is permanently enabled by default: every request of every OpenRouter model is routed to the best endpoint scored on price, uptime and tokens/s.",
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
          'Enable permanent auto-cheapest mode and immediately apply the best OpenRouter endpoint to the selected/default model. Selection accounts for live prompt + completion pricing, provider uptime, and output throughput (tok/s). Default strategy "balanced" minimizes adjusted price = blended price / (uptime factor × sqrt(throughput/100)); "price" picks the cheapest endpoint meeting thresholds; "speed" picks the fastest. Defaults: strategy balanced, minUptime 95%, minThroughput 30 tok/s. Once enabled, the selection is refreshed and enforced on every request of every OpenRouter model. Optional quantizations (e.g. ["fp8"]) restricts the pool; omitting it (or []) clears the restriction.',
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
            await assertConfigEdit(context)
            const { modelID } = resolveModelInput(
              typeof input.model === "string" ? input.model : undefined,
              configPath,
            )
            const previous = readPreferences(configPath)
            updateAutoPreferences(
              {
                autoCheapest: true,
                autoQuantizations: quantizations,
                autoStrategy: strategy,
                autoMinUptime: minUptime,
                autoMinThroughput: minThroughput,
              },
              configPath,
            )
            let state: AutoCheapestState | undefined
            try {
              state = await auto.applyNow(modelID)
            } catch (error) {
              updateAutoPreferences(
                {
                  autoCheapest: previous.autoCheapest ?? true,
                  autoQuantizations: previous.autoQuantizations ?? null,
                  autoStrategy: previous.autoStrategy ?? null,
                  autoMinUptime: previous.autoMinUptime ?? null,
                  autoMinThroughput: previous.autoMinThroughput ?? null,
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
                strategy: state.pick.strategy,
                minUptime: state.pick.minUptime,
                minThroughput: state.pick.minThroughput,
                routing: state.routing,
                changed: state.changed,
                provider: endpoint.tag,
                promptPerMillion: endpoint.promptPerMillion,
                completionPerMillion: endpoint.completionPerMillion,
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
    })

    if (autoSettings.hardEnabled === false) return

    await ctx.session.hook(
      "experimental.model.resolve",
      async (event) => {
        if (event.model.providerID !== "openrouter") return
        await auto.onModelResolved(event.model.id)
      },
      { providerID: "openrouter" },
    )

    const attachRequestHook = async (name: "context" | "compaction" | "generate" | "title") => {
      await ctx.session.hook(
        name,
        async (event) => {
          if (event.model.providerID !== "openrouter") return
          try {
            const override = await auto.providerOverride(event.model.id)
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
