import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  autoCriteriaFromPreferences,
  autoRequestOverride,
  autoRouting,
  autoTargetModels,
  buildRouting,
  configuredOpenRouterModels,
  defaultModelFromConfig,
  fetchModelEndpoints,
  filterEndpoints,
  formatAutoPickInfo,
  formatEndpointLine,
  formatPrice,
  getProviderRouting,
  isAutoCheapestEnabled,
  normalizeModelID,
  readConfig,
  readPreferences,
  selectAutoEndpoint,
  setAutoCheapestEnabled,
  simulateRouting,
  sortEndpoints,
  toEndpoint,
  updateAutoPreferences,
  writeProviderRouting,
} from "../core"
import { fakeFetch, makeEndpoint, MODEL_ID, rawEndpoint, rawPayload, SAMPLE_MODEL } from "./fixtures"

function withTempDir<T>(run: (dir: string) => T): T {
  const dir = mkdtempSync(path.join(tmpdir(), "openrouter-providers-test-"))
  try {
    return run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("normalizeModelID", () => {
  test("strips openrouter prefix and variant and validates shape", () => {
    expect(normalizeModelID("openrouter/deepseek/deepseek-v4.1-flash-1214#high")).toBe(MODEL_ID)
    expect(normalizeModelID(`  ${MODEL_ID}  `)).toBe(MODEL_ID)
    expect(() => normalizeModelID("not-a-model")).toThrow(/Invalid OpenRouter model ID/)
    expect(() => normalizeModelID("author/model with space")).toThrow(/Invalid OpenRouter model ID/)
    expect(() => normalizeModelID("openrouter/")).toThrow(/Invalid OpenRouter model ID/)
  })

  test("keeps router model IDs, handles the qualified form and is idempotent", () => {
    expect(normalizeModelID("openrouter/auto")).toBe("openrouter/auto")
    expect(normalizeModelID("openrouter/free")).toBe("openrouter/free")
    expect(normalizeModelID("openrouter/openrouter/auto#high")).toBe("openrouter/auto")
    expect(normalizeModelID("openrouter/openrouter/free")).toBe("openrouter/free")
    for (const input of [
      "openrouter/deepseek/deepseek-v4.1-flash-1214#high",
      "openrouter/openrouter/free",
      "openrouter/auto",
      MODEL_ID,
    ]) {
      const once = normalizeModelID(input)
      expect(normalizeModelID(once)).toBe(once)
    }
  })
})

describe("autoTargetModels", () => {
  test("uses explicit normalized and deduplicated models, otherwise every configured OpenRouter model", () => {
    withTempDir((dir) => {
      const configPath = path.join(dir, "opencode.jsonc")
      writeFileSync(
        configPath,
        `{
  "model": "openrouter/openrouter/free",
  "providers": {
    "openrouter": {
      "models": {
        "openai/gpt-6-luna": { "settings": {} },
        "${MODEL_ID}": { "settings": {} }
      }
    }
  }
}
`,
        "utf8",
      )
      expect(
        autoTargetModels(["openrouter/deepseek/deepseek-v4.1-flash-1214", MODEL_ID, " "], configPath),
      ).toEqual([MODEL_ID])
      expect(autoTargetModels(["openrouter/auto", "openrouter/free"], configPath)).toEqual([
        "openrouter/auto",
        "openrouter/free",
      ])
      expect(autoTargetModels(undefined, configPath)).toEqual([
        "openrouter/free",
        "openai/gpt-6-luna",
        MODEL_ID,
      ])
      expect(autoTargetModels([], configPath)).toEqual(["openrouter/free", "openai/gpt-6-luna", MODEL_ID])
    })
  })

  test("throws when no model is given and none is configured for OpenRouter", () => {
    withTempDir((dir) => {
      const configPath = path.join(dir, "opencode.jsonc")
      writeFileSync(configPath, `{ "model": "anthropic/claude-sonnet-4" }`, "utf8")
      expect(() => autoTargetModels(undefined, configPath)).toThrow(/No OpenRouter model specified/)
    })
  })
})

describe("toEndpoint", () => {
  test("maps pricing, uptime, throughput, latency, status and capabilities", () => {
    const endpoint = toEndpoint(
      rawEndpoint({
        tag: "morph/fp8",
        providerName: "Morph",
        prompt: "0.000000045",
        completion: "0.00000027",
        status: 0,
      }),
      MODEL_ID,
    )!
    expect(endpoint.tag).toBe("morph/fp8")
    expect(endpoint.providerName).toBe("Morph")
    expect(endpoint.promptPerMillion).toBe(0.045)
    expect(endpoint.completionPerMillion).toBe(0.27)
    expect(endpoint.cacheReadPerMillion).toBe(0.002)
    expect(endpoint.cacheWritePerMillion).toBe(0.0005)
    expect(endpoint.uptime30m).toBe(100)
    expect(endpoint.throughputP50).toBe(200)
    expect(endpoint.latencyP50Ms).toBe(432.5)
    expect(endpoint.healthy).toBe(true)
    expect(endpoint.supportsTools).toBe(true)
    expect(endpoint.supportsReasoning).toBe(true)
  })

  test("handles sentinel/unhealthy/null metric values", () => {
    const endpoint = toEndpoint(
      rawEndpoint({
        tag: "fireworks/flex",
        prompt: "-1",
        completion: "-1",
        status: -2,
        uptime: null,
        throughput: null,
        latency: null,
        parameters: ["max_tokens"],
      }),
      MODEL_ID,
    )!
    expect(endpoint.promptPerMillion).toBeNull()
    expect(endpoint.completionPerMillion).toBeNull()
    expect(endpoint.healthy).toBe(false)
    expect(endpoint.uptime30m).toBeNull()
    expect(endpoint.throughputP50).toBeNull()
    expect(endpoint.latencyP50Ms).toBeNull()
    expect(endpoint.supportsTools).toBe(false)
    expect(endpoint.supportsReasoning).toBe(false)
  })
})

describe("fetchModelEndpoints", () => {
  test("calls the model endpoints URL with bearer auth and maps the response", async () => {
    const calls: Array<{ url: string; headers: Headers }> = []
    const model = await fetchModelEndpoints(MODEL_ID, {
      apiKey: "test-key",
      fetchImpl: fakeFetch(rawPayload(), calls),
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(`https://openrouter.ai/api/v1/models/${MODEL_ID}/endpoints`)
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer test-key")
    expect(calls[0]!.headers.get("accept")).toBe("application/json")
    expect(model.modelID).toBe(MODEL_ID)
    expect(model.endpoints).toHaveLength(SAMPLE_MODEL.endpoints.length)
    expect(model.endpoints.map((endpoint) => endpoint.tag)).toContain("mid-good")
  })

  test("throws a useful error on HTTP failure", async () => {
    const failing = (async () => new Response("model not found", { status: 404 })) as unknown as typeof fetch
    await expect(fetchModelEndpoints("unknown/model", { fetchImpl: failing })).rejects.toThrow(/HTTP 404/)
  })
})

describe("sorting and filtering", () => {
  test("sorts by blended price, throughput, latency, uptime, context and name", () => {
    expect(sortEndpoints(SAMPLE_MODEL.endpoints, "price")[0]!.tag).toBe("unhealthy-cheap")
    expect(sortEndpoints(SAMPLE_MODEL.endpoints.filter((endpoint) => endpoint.healthy), "price")[0]!.tag).toBe("cheap-slow")
    expect(sortEndpoints(SAMPLE_MODEL.endpoints, "throughput")[0]!.tag).toBe("fast-expensive")
    expect(sortEndpoints(SAMPLE_MODEL.endpoints, "name").map((endpoint) => endpoint.tag)).toContain("mid-good")
  })

  test("filters healthy, quantization, search and tools", () => {
    expect(filterEndpoints(SAMPLE_MODEL.endpoints, { availableOnly: true }).some((endpoint) => endpoint.tag === "unhealthy-cheap")).toBe(false)
    expect(filterEndpoints(SAMPLE_MODEL.endpoints, { quantization: "bf16" }).map((endpoint) => endpoint.tag)).toEqual(["cheap-good"])
    expect(filterEndpoints(SAMPLE_MODEL.endpoints, { search: "flaky" }).map((endpoint) => endpoint.tag)).toEqual(["cheap-flaky"])
    expect(filterEndpoints(SAMPLE_MODEL.endpoints, { limit: 2, availableOnly: true })).toHaveLength(2)
  })
})

describe("auto selection scoring", () => {
  test("default balanced strategy filters uptime/throughput and scores speed", () => {
    const pick = selectAutoEndpoint(SAMPLE_MODEL)
    expect(pick.strategy).toBe("balanced")
    expect(pick.minUptime).toBe(95)
    expect(pick.minThroughput).toBe(30)
    expect(pick.cacheHitRate).toBe(90)
    expect(pick.outputShare).toBe(5)
    expect(pick.endpoint?.tag).toBe("mid-good")
    expect(pick.relaxed).toEqual([])
    const top = pick.candidates[0]!
    expect(top.endpoint.tag).toBe("mid-good")
    // Default mix: 9.5% prompt, 85.5% cache read (falls back to prompt price when unknown), 5% completion.
    expect(top.rawPrice).toBeCloseTo(0.105, 6)
    expect(top.promptPrice).toBeCloseTo(0.1, 6)
    expect(top.cacheReadPrice).toBeCloseTo(0.1, 6)
    expect(top.completionPrice).toBeCloseTo(0.2, 6)
    expect(top.uptime).toBe(100)
    expect(top.throughput).toBe(150)
    expect(top.throughputFactor).toBeCloseTo(Math.sqrt(1.5), 6)
    expect(top.adjustedPrice).toBeCloseTo(0.105 / Math.sqrt(1.5), 6)
    const tags = pick.candidates.map((candidate) => candidate.endpoint.tag)
    expect(tags).not.toContain("unhealthy-cheap")
    expect(tags).not.toContain("cheap-slow")
    expect(tags).not.toContain("cheap-flaky")
  })

  test("price strategy picks the lowest raw price among endpoints meeting thresholds", () => {
    const pick = selectAutoEndpoint(SAMPLE_MODEL, { strategy: "price" })
    expect(pick.endpoint?.tag).toBe("cheap-good")
    const loose = selectAutoEndpoint(SAMPLE_MODEL, { strategy: "price", minUptime: 80, minThroughput: 10 })
    expect(loose.endpoint?.tag).toBe("cheap-slow")
  })

  test("speed strategy picks the fastest endpoint", () => {
    expect(selectAutoEndpoint(SAMPLE_MODEL, { strategy: "speed" }).endpoint?.tag).toBe("fast-expensive")
  })

  test("balanced with lower thresholds prefers cheap endpoints and weights uptime", () => {
    const pick = selectAutoEndpoint(SAMPLE_MODEL, { minUptime: 80, minThroughput: 10 })
    // cheap-slow: 0.024 / sqrt(0.2) = 0.0537 beats cheap-flaky: 0.0525 / 0.9 = 0.0583
    expect(pick.endpoint?.tag).toBe("cheap-slow")

    const flaky = makeEndpoint({
      tag: "flaky-cheap",
      promptPerMillion: 0.02,
      completionPerMillion: 0.1,
      cacheReadPerMillion: 0.02,
      uptime30m: 90,
      throughputP50: 100,
    })
    const uptimeWeighted = selectAutoEndpoint(
      {
        ...SAMPLE_MODEL,
        endpoints: [SAMPLE_MODEL.endpoints.find((endpoint) => endpoint.tag === "cheap-slow")!, flaky],
      },
      { minUptime: 80, minThroughput: 10 },
    )
    expect(uptimeWeighted.endpoint?.tag).toBe("flaky-cheap")
    const top = uptimeWeighted.candidates[0]!
    expect(top.uptimeFactor).toBeCloseTo(0.9, 6)
    expect(top.rawPrice).toBeCloseTo(0.024, 6)
    expect(top.adjustedPrice).toBeCloseTo(0.024 / 0.9, 6)
  })

  test("cache read price is weighted into raw and adjusted price", () => {
    const expensiveCache = makeEndpoint({
      tag: "expensive-cache",
      promptPerMillion: 0.05,
      completionPerMillion: 0.1,
      cacheReadPerMillion: 0.05,
      uptime30m: 100,
      throughputP50: 100,
    })
    const cheapCache = makeEndpoint({
      tag: "cheap-cache",
      promptPerMillion: 0.2,
      completionPerMillion: 0.1,
      cacheReadPerMillion: 0.001,
      uptime30m: 100,
      throughputP50: 100,
    })
    const model = { ...SAMPLE_MODEL, endpoints: [expensiveCache, cheapCache] }

    const cacheAware = selectAutoEndpoint(model)
    expect(cacheAware.endpoint?.tag).toBe("cheap-cache")
    // 9.5% x 0.2 + 85.5% x 0.001 + 5% x 0.1 = 0.024855
    expect(cacheAware.candidates[0]!.rawPrice).toBeCloseTo(0.024855, 6)

    // Without any cache discount assumption, the ordering flips to the cheaper prompt price.
    const noCache = selectAutoEndpoint(model, { cacheHitRate: 0, outputShare: 50 })
    expect(noCache.endpoint?.tag).toBe("expensive-cache")
    expect(noCache.candidates[0]!.rawPrice).toBeCloseTo(0.5 * 0.05 + 0.5 * 0.1, 6)
    expect(noCache.cacheHitRate).toBe(0)
    expect(noCache.outputShare).toBe(50)
  })

  test("quantization filter restricts the candidate pool", () => {
    const pick = selectAutoEndpoint(SAMPLE_MODEL, { quantizations: ["BF16"] })
    expect(pick.endpoint?.tag).toBe("cheap-good")
    expect(pick.quantizations).toEqual(["bf16"])
  })

  test("service tier exclusion removes tiers without relaxing the filter", () => {
    const flex = makeEndpoint({
      tag: "provider/flex",
      promptPerMillion: 0.02,
      completionPerMillion: 0.05,
      cacheReadPerMillion: 0.002,
      uptime30m: 100,
      throughputP50: 100,
      serviceTier: "flex",
    })
    const standard = makeEndpoint({
      tag: "provider/standard",
      promptPerMillion: 0.2,
      completionPerMillion: 0.5,
      cacheReadPerMillion: 0.02,
      uptime30m: 100,
      throughputP50: 100,
      serviceTier: null,
    })
    const model = { ...SAMPLE_MODEL, endpoints: [flex, standard] }

    expect(selectAutoEndpoint(model).endpoint?.tag).toBe("provider/flex")

    const noFlex = selectAutoEndpoint(model, { excludeServiceTiers: ["FLEX"] })
    expect(noFlex.endpoint?.tag).toBe("provider/standard")
    expect(noFlex.excludeServiceTiers).toEqual(["flex"])

    const onlyFlex = selectAutoEndpoint(model, { excludeServiceTiers: ["standard"] })
    expect(onlyFlex.endpoint?.tag).toBe("provider/flex")

    const none = selectAutoEndpoint(model, { excludeServiceTiers: ["flex", "standard"] })
    expect(none.endpoint).toBeUndefined()
    expect(none.candidates).toHaveLength(0)
  })

  test("unknown uptime and throughput are neutral factors", () => {
    const unknown = makeEndpoint({
      tag: "unknown",
      promptPerMillion: 0.02,
      completionPerMillion: 0,
      uptime30m: null,
      throughputP50: null,
    })
    const pick = selectAutoEndpoint({
      ...SAMPLE_MODEL,
      endpoints: [unknown, SAMPLE_MODEL.endpoints.find((endpoint) => endpoint.tag === "mid-good")!],
    })
    const top = pick.candidates[0]!
    expect(top.endpoint.tag).toBe("unknown")
    expect(top.uptimeFactor).toBe(1)
    expect(top.throughputFactor).toBe(1)
    expect(top.adjustedPrice).toBeCloseTo(0.019, 6)
  })

  test("relaxes throughput first, then uptime, and reports it", () => {
    const slow = makeEndpoint({ tag: "slow", uptime30m: 100, throughputP50: 20, promptPerMillion: 0.02, completionPerMillion: 0.1 })
    const flaky = makeEndpoint({ tag: "flaky", uptime30m: 90, throughputP50: 100, promptPerMillion: 0.05, completionPerMillion: 0.1 })
    const bothBad = makeEndpoint({ tag: "bad", uptime30m: 90, throughputP50: 20, promptPerMillion: 0.02, completionPerMillion: 0.1 })

    const dropThroughput = selectAutoEndpoint({ ...SAMPLE_MODEL, endpoints: [slow, flaky] })
    expect(dropThroughput.endpoint?.tag).toBe("slow")
    expect(dropThroughput.relaxed).toEqual(["throughput"])

    const dropUptime = selectAutoEndpoint({ ...SAMPLE_MODEL, endpoints: [flaky] })
    expect(dropUptime.endpoint?.tag).toBe("flaky")
    expect(dropUptime.relaxed).toEqual(["uptime"])

    const dropBoth = selectAutoEndpoint({ ...SAMPLE_MODEL, endpoints: [bothBad] })
    expect(dropBoth.endpoint?.tag).toBe("bad")
    expect(dropBoth.relaxed).toEqual(["throughput", "uptime"])
  })

  test("excludes failed tags for failover and ignores exclusions if nothing remains", () => {
    const defaultPick = selectAutoEndpoint(SAMPLE_MODEL)
    expect(defaultPick.endpoint?.tag).toBe("mid-good")
    const failover = selectAutoEndpoint(SAMPLE_MODEL, { excludeTags: ["mid-good"] })
    expect(failover.endpoint?.tag).toBe("cheap-good")
    const allExcluded = selectAutoEndpoint(SAMPLE_MODEL, {
      excludeTags: SAMPLE_MODEL.endpoints.map((endpoint) => endpoint.tag),
    })
    expect(allExcluded.endpoint?.tag).toBe("mid-good")
  })

  test("returns no endpoint when nothing healthy with pricing matches the quantization", () => {
    const pick = selectAutoEndpoint(SAMPLE_MODEL, { quantizations: ["int4"] })
    expect(pick.endpoint).toBeUndefined()
    expect(pick.candidates).toHaveLength(0)
  })

  test("formats auto pick info and endpoint lines with uptime, throughput and latency", () => {
    const pick = selectAutoEndpoint(SAMPLE_MODEL)
    const info = formatAutoPickInfo(pick)
    expect(info).toContain("strategy balanced")
    expect(info).toContain("uptime >= 95%")
    expect(info).toContain("throughput >= 30 tok/s")
    expect(info).toContain("cache hit 90%")
    expect(info).toContain("output share 5%")
    expect(info).toContain("cache read 85.5%")
    expect(info).toContain("weighted $0.1050/M")
    expect(info).toContain("adjusted $")
    expect(info).toContain("uptime 100%")
    expect(info).toContain("150 tok/s")
    const line = formatEndpointLine(pick.endpoint!)
    expect(line).toContain("tok/s")
    expect(line).toContain("mid-good")
    expect(line).toContain("$0.1/M in")
    expect(line).toContain("$0.2/M out")
    expect(formatPrice(null)).toBe("-")
  })
})

describe("preferences", () => {
  test("defaults to auto enabled, toggles and updates criteria, persists JSON", () => {
    withTempDir((dir) => {
      const configPath = path.join(dir, "opencode.jsonc")
      expect(isAutoCheapestEnabled(configPath)).toBe(true)
      expect(readPreferences(configPath)).toEqual({})

      setAutoCheapestEnabled(false, configPath)
      expect(isAutoCheapestEnabled(configPath)).toBe(false)
      expect(readPreferences(configPath).autoCheapest).toBe(false)

      updateAutoPreferences(
        {
          autoCheapest: true,
          autoQuantizations: ["FP8", " fp8 ", "fp16"],
          autoStrategy: "speed",
          autoMinUptime: 150,
          autoMinThroughput: -5,
        },
        configPath,
      )
      expect(readPreferences(configPath)).toEqual({
        autoCheapest: true,
        autoQuantizations: ["fp8", "fp16"],
        autoStrategy: "speed",
        autoMinUptime: 100,
        autoMinThroughput: 0,
      })

      updateAutoPreferences({ autoQuantizations: null, autoStrategy: null, autoMinUptime: null }, configPath)
      expect(readPreferences(configPath)).toEqual({
        autoCheapest: true,
        autoMinThroughput: 0,
      })

      updateAutoPreferences(
        {
          autoExcludeServiceTiers: ["FLEX", "default", " flex "],
          autoCacheHitRate: 150,
          autoOutputShare: -5,
        },
        configPath,
      )
      expect(readPreferences(configPath)).toEqual({
        autoCheapest: true,
        autoExcludeServiceTiers: ["flex", "standard"],
        autoMinThroughput: 0,
        autoCacheHitRate: 100,
        autoOutputShare: 0,
      })
      expect(autoCriteriaFromPreferences(configPath)).toEqual({
        strategy: "balanced",
        minUptime: 95,
        minThroughput: 0,
        cacheHitRate: 100,
        outputShare: 0,
        excludeServiceTiers: ["flex", "standard"],
      })

      updateAutoPreferences(
        { autoExcludeServiceTiers: null, autoCacheHitRate: null, autoOutputShare: null },
        configPath,
      )
      expect(readPreferences(configPath)).toEqual({
        autoCheapest: true,
        autoMinThroughput: 0,
      })

      const persisted = JSON.parse(readFileSync(path.join(dir, "openrouter-providers.json"), "utf8"))
      expect(persisted.autoCheapest).toBe(true)
    })
  })
})

describe("JSONC config editing", () => {
  test("writes and deletes provider routing while preserving comments, BOM handling and reasoning", () => {
    withTempDir((dir) => {
      const configPath = path.join(dir, "opencode.jsonc")
      const source = `\uFEFF// keep this comment\n{\n  "model": "openrouter/${MODEL_ID}",\n  "providers": {\n    "openrouter": {\n      "models": {\n        "${MODEL_ID}": {\n          "settings": {\n            "reasoning": { "enabled": true } // keep reasoning\n          }\n        }\n      }\n    }\n  }\n}\n`
      writeFileSync(configPath, source, "utf8")
      const config = readConfig(configPath)
      expect(defaultModelFromConfig(config.json)).toBe(MODEL_ID)
      expect(configuredOpenRouterModels(config.json)).toEqual([MODEL_ID])

      writeProviderRouting(config, MODEL_ID, { only: ["mid-good"], allow_fallbacks: false })
      const written = readFileSync(configPath, "utf8")
      expect(written).toContain("// keep this comment")
      expect(written).toContain("// keep reasoning")
      const parsed = readConfig(configPath).json as Record<string, any>
      expect(parsed.providers.openrouter.models[MODEL_ID].settings.reasoning).toEqual({ enabled: true })
      expect(getProviderRouting(parsed, MODEL_ID)).toEqual({ only: ["mid-good"], allow_fallbacks: false })

      const updated = readConfig(configPath)
      writeProviderRouting(updated, MODEL_ID, undefined)
      const clearedText = readFileSync(configPath, "utf8")
      expect(clearedText).toContain("// keep this comment")
      expect(clearedText).toContain("// keep reasoning")
      const cleared = readConfig(configPath).json as Record<string, any>
      expect(getProviderRouting(cleared, MODEL_ID)).toBeUndefined()
      expect(cleared.providers.openrouter.models[MODEL_ID].settings.reasoning).toEqual({ enabled: true })
    })
  })

  test("creates a minimal config when the file does not exist", () => {
    withTempDir((dir) => {
      const configPath = path.join(dir, "nested", "opencode.jsonc")
      const config = readConfig(configPath)
      writeProviderRouting(config, MODEL_ID, autoRouting(makeEndpoint({ tag: "mid-good" })))
      const parsed = readConfig(configPath).json as Record<string, any>
      expect(parsed.$schema).toBe("https://opencode.ai/config.json")
      expect(getProviderRouting(parsed, MODEL_ID)).toEqual({ only: ["mid-good"], allow_fallbacks: false })
    })
  })
})

describe("manual routing builder", () => {
  test("pin/only/order/ignore/filters produce OpenRouter provider objects and validate", () => {
    const pin = buildRouting({ providers: ["mid-good"] }, SAMPLE_MODEL)
    expect(pin.routing).toEqual({ only: ["mid-good"], allow_fallbacks: false })
    expect(pin.candidates.map((endpoint) => endpoint.tag)).toEqual(["mid-good"])

    const slugModel = {
      ...SAMPLE_MODEL,
      endpoints: [
        makeEndpoint({ tag: "provider/fast", promptPerMillion: 0.2, completionPerMillion: 0.2 }),
        makeEndpoint({ tag: "other/endpoint", promptPerMillion: 0.1, completionPerMillion: 0.1 }),
      ],
    }
    const baseSlug = buildRouting({ mode: "only", providers: ["provider"], allowFallbacks: true }, slugModel)
    expect(baseSlug.routing).toEqual({ only: ["provider"], allow_fallbacks: true })
    expect(baseSlug.candidates.map((endpoint) => endpoint.tag)).toEqual(["provider/fast"])

    const order = buildRouting({ mode: "order", providers: ["cheap-good", "mid-good"] }, SAMPLE_MODEL)
    expect(order.routing).toEqual({ order: ["cheap-good", "mid-good"], allow_fallbacks: true })
    expect(order.candidates.slice(0, 2).map((endpoint) => endpoint.tag)).toEqual(["cheap-good", "mid-good"])

    const ignore = buildRouting({ mode: "ignore", providers: ["mid-good"] }, SAMPLE_MODEL)
    expect(ignore.routing).toEqual({ ignore: ["mid-good"] })
    expect(ignore.candidates.some((endpoint) => endpoint.tag === "mid-good")).toBe(false)

    const filters = buildRouting(
      {
        mode: "filters",
        quantizations: ["fp8"],
        sort: "throughput",
        maxPricePrompt: 0.5,
        maxPriceCompletion: 2,
      },
      SAMPLE_MODEL,
    )
    expect(filters.routing).toEqual({
      quantizations: ["fp8"],
      sort: "throughput",
      max_price: { prompt: 0.5, completion: 2 },
    })
    expect(filters.candidates[0]!.tag).toBe("fast-expensive")
    expect(filters.unverified).toEqual([])
  })

  test("rejects unknown tags, impossible thresholds and empty filters", () => {
    expect(() => buildRouting({ mode: "pin", providers: ["mid"] }, SAMPLE_MODEL)).toThrow(/Did you mean: mid-good/)
    expect(() => buildRouting({ mode: "only", providers: ["does-not-exist"] }, SAMPLE_MODEL)).toThrow(/Unknown OpenRouter endpoint/)
    expect(() => buildRouting({ mode: "pin", providers: ["mid-good"], quantizations: ["bf16"] }, SAMPLE_MODEL)).toThrow(/leaves no endpoints/)
    expect(() => buildRouting({ mode: "filters" }, SAMPLE_MODEL)).toThrow(/No routing options/)
    expect(() => buildRouting({ mode: "pin", providers: ["mid-good"], maxPricePrompt: 0.01 }, SAMPLE_MODEL)).toThrow(/leaves no endpoints/)
    expect(() => buildRouting({ mode: "auto", providers: ["mid-good"] }, SAMPLE_MODEL)).toThrow(/does not accept providers/)
  })

  test("simulateRouting applies only/ignore/quantizations/max_price and reports unverified filters", () => {
    const result = simulateRouting(
      {
        only: ["mid-good", "cheap-good"],
        quantizations: ["fp8"],
        zdr: true,
        data_collection: "deny",
        require_parameters: true,
      },
      SAMPLE_MODEL,
    )
    expect(result.candidates.map((endpoint) => endpoint.tag)).toEqual(["mid-good"])
    expect(result.unverified.sort()).toEqual(["data_collection", "require_parameters", "zdr"])
  })

  test("autoRequestOverride neutralizes stale routing fields", () => {
    const endpoint = SAMPLE_MODEL.endpoints.find((item) => item.tag === "mid-good")!
    expect(autoRequestOverride(endpoint)).toEqual({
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
  })
})
