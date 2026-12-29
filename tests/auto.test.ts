import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { AutoCheapestService, autoSettingsFrom } from "../auto"
import {
  formatListResult,
  getProviderRouting,
  listProviders,
  readConfig,
  selectCheapestProvider,
  setAutoCheapestEnabled,
  updateAutoPreferences,
  writeProviderRouting,
} from "../core"
import { fakeFetch, MODEL_ID, rawPayload, SAMPLE_MODEL } from "./fixtures"

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), "openrouter-auto-test-"))
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function writeBaseConfig(dir: string, options: { withConflict?: boolean } = {}): string {
  const configPath = path.join(dir, "opencode.jsonc")
  const conflict = options.withConflict
    ? `,\n            "provider": {\n              "only": ["fast-expensive"],\n              "allow_fallbacks": false,\n              "quantizations": ["fp8"],\n              "max_price": { "prompt": 0.001, "completion": 0.001 },\n              "ignore": ["mid-good"],\n              "order": ["cheap-slow"]\n            }`
    : ""
  writeFileSync(
    configPath,
    `// user comment
{
  "model": "openrouter/${MODEL_ID}",
  "providers": {
    "openrouter": {
      "models": {
        "${MODEL_ID}": {
          "settings": {
            "reasoning": { "enabled": true }${conflict}
          }
        }
      }
    }
  }
}
`,
    "utf8",
  )
  return configPath
}

describe("AutoCheapestService", () => {
  test("applies the best endpoint, refreshes per request, overrides requests, honors preferences and failover", async () => {
    await withTempDir(async (dir) => {
      const configPath = writeBaseConfig(dir, { withConflict: true })
      const calls: Array<{ url: string; headers: Headers }> = []
      const logs: string[] = []
      const service = new AutoCheapestService({
        configPath,
        fetchImpl: fakeFetch(rawPayload(), calls),
        resolveApiKey: async () => "test-key",
        settings: { hardEnabled: true, refreshMinutes: 10 },
        log: (message) => logs.push(message),
      })

      expect(service.isEnabled()).toBe(true)
      expect(service.criteria()).toEqual({
        strategy: "balanced",
        minUptime: 95,
        minThroughput: 30,
        cacheHitRate: 90,
        outputShare: 5,
        quantizations: undefined,
        excludeServiceTiers: undefined,
      })

      await service.providerOverride(MODEL_ID, { force: true })
      expect(calls).toHaveLength(1)
      expect(calls[0]!.url).toBe(`https://openrouter.ai/api/v1/models/${MODEL_ID}/endpoints`)
      expect(calls[0]!.headers.get("authorization")).toBe("Bearer test-key")
      let parsed = readConfig(configPath)
      expect(getProviderRouting(parsed.json, MODEL_ID)).toEqual({ only: ["mid-good"], allow_fallbacks: false })
      expect((parsed.json as any).providers.openrouter.models[MODEL_ID].settings.reasoning).toEqual({ enabled: true })
      expect(logs.some((line) => line.includes("mid-good") && line.includes("strategy balanced"))).toBe(true)

      const override = await service.providerOverride(MODEL_ID)
      expect(override).toEqual({
        only: ["mid-good"],
        allow_fallbacks: false,
        ignore: [],
        order: [],
        quantizations: ["fp8"],
        data_collection: "allow",
        zdr: false,
        require_parameters: false,
        max_price: { prompt: 1_000_000, completion: 1_000_000 },
      })
      expect(calls).toHaveLength(1) // fresh cache reused within the request freshness window

      await service.providerOverride(MODEL_ID, { force: true })
      expect(calls).toHaveLength(2) // each resolved model request refreshes live OpenRouter data

      updateAutoPreferences({ autoQuantizations: ["bf16"] }, configPath)
      await service.providerOverride(MODEL_ID, { force: true })
      parsed = readConfig(configPath)
      expect(getProviderRouting(parsed.json, MODEL_ID)).toEqual({ only: ["cheap-good"], allow_fallbacks: false })

      updateAutoPreferences(
        {
          autoQuantizations: null,
          autoStrategy: "price",
          autoMinUptime: 80,
          autoMinThroughput: 10,
        },
        configPath,
      )
      const priced = await service.applyNow(MODEL_ID)
      expect(priced?.pick.strategy).toBe("price")
      expect(priced?.endpoint.tag).toBe("cheap-slow")
      expect(getProviderRouting(readConfig(configPath).json, MODEL_ID)).toEqual({
        only: ["cheap-slow"],
        allow_fallbacks: false,
      })

      updateAutoPreferences({ autoStrategy: "balanced", autoMinUptime: 95, autoMinThroughput: 30 }, configPath)
      const balanced = await service.applyNow(MODEL_ID)
      expect(balanced?.endpoint.tag).toBe("mid-good")

      service.reportFailure(MODEL_ID, 500)
      await service.providerOverride(MODEL_ID, { force: true })
      parsed = readConfig(configPath)
      expect(getProviderRouting(parsed.json, MODEL_ID)).toEqual({ only: ["cheap-good"], allow_fallbacks: false })
      expect(logs.some((line) => line.includes("failover") && line.includes("mid-good"))).toBe(true)

      service.reportFailure(MODEL_ID, 404)
      await service.providerOverride(MODEL_ID, { force: true })
      expect(getProviderRouting(readConfig(configPath).json, MODEL_ID)).toEqual({
        only: ["fast-expensive"],
        allow_fallbacks: false,
      })

      setAutoCheapestEnabled(false, configPath)
      expect(service.isEnabled()).toBe(false)
      expect(await service.providerOverride(MODEL_ID)).toBeUndefined()
      await service.providerOverride(MODEL_ID, { force: true })
      expect(getProviderRouting(readConfig(configPath).json, MODEL_ID)).toEqual({
        only: ["fast-expensive"],
        allow_fallbacks: false,
      })

      setAutoCheapestEnabled(true, configPath)
      expect(service.isEnabled()).toBe(true)
      service.stop()
      expect(await service.providerOverride(MODEL_ID)).toBeUndefined()
    })
  })

  test("refreshes the endpoint catalog on every request (forced providerOverride), then reuses it within that request", async () => {
    await withTempDir(async (dir) => {
      const configPath = writeBaseConfig(dir)
      const calls: Array<{ url: string; headers: Headers }> = []
      const service = new AutoCheapestService({
        configPath,
        fetchImpl: fakeFetch(rawPayload(), calls),
        resolveApiKey: async () => "test-key",
        settings: { hardEnabled: true, refreshMinutes: 10 },
        log: () => {},
      })
      // Three consecutive model requests (context/compaction/generate/title hooks) -> three live refreshes,
      // even though they happen within the same second.
      await service.providerOverride(MODEL_ID, { force: true })
      await service.providerOverride(MODEL_ID, { force: true })
      await service.providerOverride(MODEL_ID, { force: true })
      expect(calls).toHaveLength(3)
      // The http.request hook of the same request reuses the just-refreshed selection.
      const override = await service.providerOverride(MODEL_ID)
      expect(override?.only).toEqual(["mid-good"])
      expect(calls).toHaveLength(3)
      service.stop()
    })
  })

  test("applies saved preferences automatically to any model picked later in OpenCode", async () => {
    await withTempDir(async (dir) => {
      const configPath = writeBaseConfig(dir)
      updateAutoPreferences(
        { autoExcludeServiceTiers: ["flex"], autoCacheHitRate: 95, autoOutputShare: 2 },
        configPath,
      )
      const service = new AutoCheapestService({
        configPath,
        fetchImpl: fakeFetch(),
        resolveApiKey: async () => "test-key",
        settings: { hardEnabled: true, refreshMinutes: 10 },
        log: () => {},
      })
      // Model not present anywhere in opencode.jsonc before the user picks it in OpenCode.
      const picked = "z-ai/glm-5.3-flash"
      const forced = await service.providerOverride(picked, { force: true })
      expect(forced?.only).toEqual(["mid-good"])
      expect(service.criteria()).toMatchObject({
        cacheHitRate: 95,
        outputShare: 2,
        excludeServiceTiers: ["flex"],
      })
      const parsed = readConfig(configPath)
      expect(getProviderRouting(parsed.json, picked)).toEqual({ only: ["mid-good"], allow_fallbacks: false })
      const override = await service.providerOverride(picked)
      expect(override?.only).toEqual(["mid-good"])
      service.stop()
    })
  })

  test("reconciles manual config edits after onConfigUpdated when auto is enabled", async () => {
    await withTempDir(async (dir) => {
      const configPath = writeBaseConfig(dir)
      const service = new AutoCheapestService({
        configPath,
        fetchImpl: fakeFetch(),
        resolveApiKey: async () => undefined,
        settings: { hardEnabled: true, refreshMinutes: 10 },
        log: () => {},
      })
      await service.providerOverride(MODEL_ID, { force: true })
      const config = readConfig(configPath)
      writeProviderRouting(config, MODEL_ID, { only: ["fast-expensive"], allow_fallbacks: false })
      expect(getProviderRouting(readConfig(configPath).json, MODEL_ID)).toEqual({
        only: ["fast-expensive"],
        allow_fallbacks: false,
      })
      service.onConfigUpdated()
      await Bun.sleep(400)
      expect(getProviderRouting(readConfig(configPath).json, MODEL_ID)).toEqual({
        only: ["mid-good"],
        allow_fallbacks: false,
      })
      service.stop()
    })
  })

  test("hard disabled service never applies or overrides", async () => {
    await withTempDir(async (dir) => {
      const configPath = writeBaseConfig(dir)
      const service = new AutoCheapestService({
        configPath,
        fetchImpl: fakeFetch(),
        resolveApiKey: async () => undefined,
        settings: { hardEnabled: false, refreshMinutes: 10 },
        log: () => {},
      })
      expect(service.isEnabled()).toBe(false)
      expect(await service.providerOverride(MODEL_ID)).toBeUndefined()
      expect(getProviderRouting(readConfig(configPath).json, MODEL_ID)).toBeUndefined()
      service.stop()
    })
  })

  test("autoSettingsFrom reads options and environment fallbacks", () => {
    const previous = { ...process.env }
    try {
      process.env.OPENROUTER_PROVIDERS_AUTO_CHEAPEST = "0"
      process.env.OPENROUTER_PROVIDERS_REFRESH_MINUTES = "42"
      process.env.OPENROUTER_PROVIDERS_AUTO_QUANTIZATIONS = "FP8, fp16"
      process.env.OPENROUTER_PROVIDERS_EXCLUDE_SERVICE_TIERS = "flex, standard"
      process.env.OPENROUTER_PROVIDERS_AUTO_STRATEGY = "speed"
      process.env.OPENROUTER_PROVIDERS_MIN_UPTIME = "99"
      process.env.OPENROUTER_PROVIDERS_MIN_THROUGHPUT = "120"
      process.env.OPENROUTER_PROVIDERS_CACHE_HIT_RATE = "95"
      process.env.OPENROUTER_PROVIDERS_OUTPUT_SHARE = "2"
      expect(autoSettingsFrom({})).toEqual({
        hardEnabled: false,
        refreshMinutes: 42,
        quantizations: ["fp8", "fp16"],
        excludeServiceTiers: ["flex", "standard"],
        strategy: "speed",
        minUptime: 99,
        minThroughput: 120,
        cacheHitRate: 95,
        outputShare: 2,
      })
      expect(autoSettingsFrom({ autoCheapest: true, autoRefreshMinutes: 0.2 }).refreshMinutes).toBe(1)
    } finally {
      for (const key of [
        "OPENROUTER_PROVIDERS_AUTO_CHEAPEST",
        "OPENROUTER_PROVIDERS_REFRESH_MINUTES",
        "OPENROUTER_PROVIDERS_AUTO_QUANTIZATIONS",
        "OPENROUTER_PROVIDERS_EXCLUDE_SERVICE_TIERS",
        "OPENROUTER_PROVIDERS_AUTO_STRATEGY",
        "OPENROUTER_PROVIDERS_MIN_UPTIME",
        "OPENROUTER_PROVIDERS_MIN_THROUGHPUT",
        "OPENROUTER_PROVIDERS_CACHE_HIT_RATE",
        "OPENROUTER_PROVIDERS_OUTPUT_SHARE",
      ]) {
        if (previous[key] === undefined) delete process.env[key]
        else process.env[key] = previous[key]
      }
    }
  })
})

describe("selectCheapestProvider", () => {
  test("applies strategy, thresholds and quantization filters and preserves config", async () => {
    await withTempDir(async (dir) => {
      const configPath = writeBaseConfig(dir, { withConflict: true })
      const options = { configPath, fetchImpl: fakeFetch() }

      const balanced = await selectCheapestProvider({}, options)
      expect(balanced.routing).toEqual({ only: ["mid-good"], allow_fallbacks: false })
      expect(balanced.auto?.strategy).toBe("balanced")
      expect(balanced.auto?.endpoint?.tag).toBe("mid-good")
      expect(balanced.previousRouting).toEqual({
        only: ["fast-expensive"],
        allow_fallbacks: false,
        quantizations: ["fp8"],
        max_price: { prompt: 0.001, completion: 0.001 },
        ignore: ["mid-good"],
        order: ["cheap-slow"],
      })
      const text = readFileSync(configPath, "utf8")
      expect(text).toContain("// user comment")
      expect(text).toContain("mid-good")
      expect((readConfig(configPath).json as any).providers.openrouter.models[MODEL_ID].settings.reasoning).toEqual({
        enabled: true,
      })

      const price = await selectCheapestProvider({}, { ...options, strategy: "price", minUptime: 80, minThroughput: 10 })
      expect(price.routing).toEqual({ only: ["cheap-slow"], allow_fallbacks: false })

      const speed = await selectCheapestProvider({}, { ...options, strategy: "speed" })
      expect(speed.routing).toEqual({ only: ["fast-expensive"], allow_fallbacks: false })

      const bf16 = await selectCheapestProvider({}, { ...options, quantizations: ["bf16"] })
      expect(bf16.routing).toEqual({ only: ["cheap-good"], allow_fallbacks: false })

      const relaxed = await selectCheapestProvider(
        {},
        { ...options, minUptime: 100, minThroughput: 10_000 },
      )
      expect(relaxed.auto?.relaxed).toEqual(["throughput"])
      expect(relaxed.warnings.join(" ")).toContain("relaxed: throughput")
      // In the fetched fixture payload every endpoint has the same cache-read price, so mid-good still wins once
      // the throughput threshold is relaxed.
      expect(relaxed.routing).toEqual({ only: ["mid-good"], allow_fallbacks: false })

      await expect(selectCheapestProvider({}, { ...options, quantizations: ["int4"] })).rejects.toThrow(
        /No healthy endpoint with known pricing/,
      )
      await expect(selectCheapestProvider({ model: 42 as any }, options)).rejects.toThrow(/model must be a string/)
    })
  })

  test("explains why router models without provider endpoints cannot be pinned", async () => {
    await withTempDir(async (dir) => {
      const configPath = writeBaseConfig(dir)
      const emptyFetch = (async () =>
        new Response(
          JSON.stringify({ data: { id: "openrouter/free", name: "Free Models Router", endpoints: [] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch
      await expect(
        selectCheapestProvider({ model: "openrouter/free" }, { configPath, fetchImpl: emptyFetch }),
      ).rejects.toThrow(/has no provider endpoints/)
      await expect(
        selectCheapestProvider({ model: "openrouter/openrouter/free" }, { configPath, fetchImpl: emptyFetch }),
      ).rejects.toThrow(/has no provider endpoints/)
    })
  })

  test("uses prefetched endpoints without fetching and errors when no model can be resolved", async () => {
    await withTempDir(async (dir) => {
      const configPath = writeBaseConfig(dir)
      const neverCalled = (async () => {
        throw new Error("should not fetch")
      }) as unknown as typeof fetch
      const result = await selectCheapestProvider({}, { configPath, fetchImpl: neverCalled, prefetched: SAMPLE_MODEL })
      expect(result.auto?.endpoint?.tag).toBe("mid-good")

      const emptyConfig = path.join(dir, "empty.jsonc")
      writeFileSync(emptyConfig, `{ "providers": {} }`, "utf8")
      await expect(selectCheapestProvider({}, { configPath: emptyConfig, prefetched: SAMPLE_MODEL })).rejects.toThrow(
        /no default OpenRouter model/i,
      )
    })
  })
})

describe("listProviders", () => {
  test("reports auto mode, criteria and formatted output", async () => {
    await withTempDir(async (dir) => {
      const configPath = writeBaseConfig(dir)
      const result = await listProviders(
        { limit: 3, availableOnly: false },
        { configPath, prefetched: SAMPLE_MODEL },
      )
      expect(result.autoEnabled).toBe(true)
      expect(result.autoCriteria).toEqual({
        strategy: "balanced",
        minUptime: 95,
        minThroughput: 30,
        cacheHitRate: 90,
        outputShare: 5,
      })
      expect(result.total).toBe(SAMPLE_MODEL.endpoints.length)
      expect(result.rows).toHaveLength(3)
      const output = formatListResult(result)
      expect(output).toContain("Auto-cheapest mode: enabled")
      expect(output).toContain("strategy balanced")
      expect(output).toContain("uptime >= 95%")
      expect(output).toContain("throughput >= 30 tok/s")
      expect(output).toContain("applied to every request of every OpenRouter model")

      updateAutoPreferences(
        { autoQuantizations: ["fp8"], autoStrategy: "speed", autoMinUptime: 98, autoMinThroughput: 120 },
        configPath,
      )
      const updated = await listProviders({}, { configPath, prefetched: SAMPLE_MODEL })
      expect(updated.autoCriteria).toEqual({
        strategy: "speed",
        minUptime: 98,
        minThroughput: 120,
        cacheHitRate: 90,
        outputShare: 5,
        quantizations: ["fp8"],
      })
      expect(formatListResult(updated)).toContain("quantizations fp8")
    })
  })
})
