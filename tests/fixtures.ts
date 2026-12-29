import type { Endpoint, ModelEndpoints } from "../core"

export const MODEL_ID = "deepseek/deepseek-v4.1-flash-1214"

export function makeEndpoint(partial: Partial<Endpoint> & { tag: string }): Endpoint {
  const status = partial.status ?? 0
  const prompt = partial.promptPerMillion === undefined ? 0.1 : partial.promptPerMillion
  const completion = partial.completionPerMillion === undefined ? 0.2 : partial.completionPerMillion
  return {
    tag: partial.tag,
    providerName: partial.providerName ?? partial.tag.split("/")[0]!,
    endpointName: partial.endpointName ?? partial.tag,
    modelID: partial.modelID ?? MODEL_ID,
    quantization: partial.quantization === undefined ? "fp8" : partial.quantization,
    contextLength: partial.contextLength === undefined ? 131_072 : partial.contextLength,
    maxCompletionTokens: partial.maxCompletionTokens === undefined ? 65_536 : partial.maxCompletionTokens,
    promptPerMillion: prompt,
    completionPerMillion: completion,
    cacheReadPerMillion: partial.cacheReadPerMillion === undefined ? null : partial.cacheReadPerMillion,
    cacheWritePerMillion: partial.cacheWritePerMillion === undefined ? null : partial.cacheWritePerMillion,
    supportedParameters: partial.supportedParameters ?? ["tools", "reasoning"],
    supportsTools: partial.supportsTools ?? true,
    supportsReasoning: partial.supportsReasoning ?? true,
    status,
    healthy: partial.healthy ?? status === 0,
    uptime5m: partial.uptime5m === undefined ? null : partial.uptime5m,
    uptime30m: partial.uptime30m === undefined ? 100 : partial.uptime30m,
    uptime1d: partial.uptime1d === undefined ? null : partial.uptime1d,
    latencyP50Ms: partial.latencyP50Ms === undefined ? 500 : partial.latencyP50Ms,
    throughputP50: partial.throughputP50 === undefined ? 100 : partial.throughputP50,
    serviceTier: partial.serviceTier ?? null,
  }
}

export const SAMPLE_MODEL: ModelEndpoints = {
  modelID: MODEL_ID,
  name: "DeepSeek: DeepSeek V4.1 Flash 1214",
  fetchedAt: "2026-01-01T00:00:00.000Z",
  endpoints: [
    makeEndpoint({ tag: "cheap-slow", promptPerMillion: 0.02, completionPerMillion: 0.1, throughputP50: 20, uptime30m: 100 }),
    makeEndpoint({ tag: "cheap-flaky", promptPerMillion: 0.05, completionPerMillion: 0.1, throughputP50: 100, uptime30m: 90 }),
    makeEndpoint({ tag: "mid-good", promptPerMillion: 0.1, completionPerMillion: 0.2, throughputP50: 150, uptime30m: 100 }),
    makeEndpoint({
      tag: "cheap-good",
      quantization: "bf16",
      promptPerMillion: 0.06,
      completionPerMillion: 0.14,
      throughputP50: 50,
      uptime30m: 99,
    }),
    makeEndpoint({ tag: "fast-expensive", promptPerMillion: 0.5, completionPerMillion: 1.5, throughputP50: 500, uptime30m: 100 }),
    makeEndpoint({
      tag: "unhealthy-cheap",
      promptPerMillion: 0.001,
      completionPerMillion: 0.001,
      throughputP50: 10,
      uptime30m: 100,
      status: -2,
    }),
  ],
}

export function rawEndpoint(options: {
  tag: string
  providerName?: string
  prompt?: string
  completion?: string
  quant?: string | null
  status?: number
  throughput?: { p50: number } | number | null
  latency?: { p50: number } | number | null
  uptime?: number | null
  parameters?: string[]
}) {
  return {
    name: `${options.providerName ?? options.tag} | model`,
    model_id: MODEL_ID,
    model_name: "DeepSeek: DeepSeek V4.1 Flash 1214",
    context_length: 1_048_576,
    pricing: {
      prompt: options.prompt ?? "0.000000045",
      completion: options.completion ?? "0.00000027",
      input_cache_read: "0.000000002",
      input_cache_write: "0.0000000005",
    },
    provider_name: options.providerName ?? options.tag.split("/")[0],
    tag: options.tag,
    quantization: options.quant === undefined ? "fp8" : options.quant,
    max_completion_tokens: 943_718,
    supported_parameters: options.parameters ?? ["reasoning", "tools", "tool_choice", "reasoning_effort"],
    status: options.status ?? 0,
    uptime_last_30m: options.uptime === undefined ? 100 : options.uptime,
    latency_last_30m:
      options.latency === undefined
        ? { p50: 432.5, p75: 579 }
        : typeof options.latency === "number"
          ? { p50: options.latency }
          : options.latency,
    throughput_last_30m:
      options.throughput === undefined
        ? { p50: 200, p75: 157 }
        : typeof options.throughput === "number"
          ? { p50: options.throughput }
          : options.throughput,
  }
}

export function rawPayload(endpoints = SAMPLE_MODEL.endpoints) {
  return {
    data: {
      id: MODEL_ID,
      name: "DeepSeek: DeepSeek V4.1 Flash 1214",
      endpoints: endpoints.map((endpoint) =>
        rawEndpoint({
          tag: endpoint.tag,
          providerName: endpoint.providerName,
          prompt: endpoint.promptPerMillion === null ? "-1" : String(endpoint.promptPerMillion! / 1_000_000),
          completion: endpoint.completionPerMillion === null ? "-1" : String(endpoint.completionPerMillion! / 1_000_000),
          quant: endpoint.quantization,
          status: endpoint.status,
          throughput: endpoint.throughputP50 === null ? null : { p50: endpoint.throughputP50 },
          latency: endpoint.latencyP50Ms === null ? null : { p50: endpoint.latencyP50Ms },
          uptime: endpoint.uptime30m,
        }),
      ),
    },
  }
}

export function fakeFetch(payload: unknown = rawPayload(), calls: Array<{ url: string; headers: Headers }> = []): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    calls.push({ url, headers: new Headers(init?.headers) })
    return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } })
  }) as typeof fetch
}
