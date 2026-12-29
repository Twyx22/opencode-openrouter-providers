import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  computeSavings,
  fetchModelCatalogPricing,
  formatSavingsFr,
  readOpenCodeUsage,
  resolveOpenCodeDbPath,
  tokenCost,
} from "../savings"
import { MODEL_ID } from "./fixtures"

const OTHER_MODEL = "z-ai/glm-5.3-flash"
const NOW = Date.UTC(2026, 11, 28, 12, 0, 0)
const DAY = 86_400_000

function makeDb(dir: string, rows: Array<{ type?: string; createdAt: number; data: unknown }>): string {
  const dbPath = path.join(dir, "opencode.db")
  const db = new Database(dbPath)
  db.run(`CREATE TABLE session_message (
    id text PRIMARY KEY,
    session_id text NOT NULL,
    type text NOT NULL,
    seq integer NOT NULL,
    time_created integer NOT NULL,
    time_updated integer NOT NULL,
    data text NOT NULL
  )`)
  const insert = db.prepare(
    "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
  rows.forEach((row, index) => {
    insert.run(
      `msg_${index}`,
      "ses_test",
      row.type ?? "assistant",
      index + 1,
      row.createdAt,
      row.createdAt,
      typeof row.data === "string" ? row.data : JSON.stringify(row.data),
    )
  })
  insert.finalize()
  db.close()
  return dbPath
}

function assistant(
  modelID: string,
  cost: number | undefined,
  tokens: { input?: number; output?: number; reasoning?: number; cacheRead?: number; cacheWrite?: number },
  options: { providerID?: string; createdAt: number },
) {
  return {
    type: "assistant",
    createdAt: options.createdAt,
    data: {
      time: { created: options.createdAt, completed: options.createdAt + 1000 },
      model: { id: modelID, providerID: options.providerID ?? "openrouter" },
      ...(cost === undefined ? {} : { cost }),
      tokens: {
        input: tokens.input ?? 0,
        output: tokens.output ?? 0,
        reasoning: tokens.reasoning ?? 0,
        cache: { read: tokens.cacheRead ?? 0, write: tokens.cacheWrite ?? 0 },
      },
    },
  }
}

function catalogPayload() {
  return {
    data: [
      {
        id: MODEL_ID,
        pricing: {
          prompt: "0.00000002",
          completion: "0.0000001",
          input_cache_read: "0.000000018",
          input_cache_write: "0.000000005",
        },
      },
      {
        id: OTHER_MODEL,
        pricing: {
          prompt: "0.000000075",
          completion: "0.00000025",
          input_cache_read: "0.000000015",
          input_cache_write: "0.00000002",
        },
      },
      { id: "openrouter/free", pricing: { prompt: "0", completion: "0" } },
      { id: "openrouter/auto", pricing: { prompt: "-1", completion: "-1" } },
    ],
  }
}

function endpointPayload(modelID: string, endpoints: unknown[]) {
  return { data: { id: modelID, name: modelID, endpoints } }
}

function rawEndpointPayload(options: {
  tag: string
  prompt: string
  completion: string
  cacheRead?: string
  cacheWrite?: string
  status?: number
}) {
  return {
    tag: options.tag,
    provider_name: options.tag.split("/")[0],
    name: options.tag,
    model_id: MODEL_ID,
    status: options.status ?? 0,
    quantization: "fp8",
    context_length: 128000,
    supported_parameters: ["tools"],
    pricing: {
      prompt: options.prompt,
      completion: options.completion,
      ...(options.cacheRead !== undefined ? { input_cache_read: options.cacheRead } : {}),
      ...(options.cacheWrite !== undefined ? { input_cache_write: options.cacheWrite } : {}),
    },
  }
}

function fakeOpenRouter(options: { endpoints?: unknown[] } = {}): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    if (url.endsWith("/models")) return Response.json(catalogPayload())
    if (url.endsWith(`/models/${MODEL_ID}/endpoints`)) {
      return Response.json(endpointPayload(MODEL_ID, options.endpoints ?? []))
    }
    return new Response("not found", { status: 404 })
  }) as unknown as typeof fetch
}

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), "openrouter-savings-test-"))
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

describe("savings helpers", () => {
  test("tokenCost includes prompt, cache read, cache write and output with reasoning", () => {
    const price = { prompt: 0.1, completion: 0.5, cacheRead: 0.01, cacheWrite: 0.02 }
    const tokens = { input: 1_000_000, output: 100_000, reasoning: 50_000, cacheRead: 2_000_000, cacheWrite: 500_000 }
    // 0.1 + 0.075 + 0.02 + 0.01 = 0.205
    expect(tokenCost(tokens, price)).toBeCloseTo(0.205, 9)
  })

  test("resolveOpenCodeDbPath honours explicit path, OPENCODE_DB and defaults", () => {
    const previous = process.env.OPENCODE_DB
    try {
      delete process.env.OPENCODE_DB
      expect(resolveOpenCodeDbPath("C:/tmp/custom.db")).toBe(path.resolve("C:/tmp/custom.db"))
      process.env.OPENCODE_DB = "C:/tmp/env.db"
      expect(resolveOpenCodeDbPath()).toBe(path.resolve("C:/tmp/env.db"))
      delete process.env.OPENCODE_DB
      expect(resolveOpenCodeDbPath()).toContain(path.join("opencode", "opencode.db"))
    } finally {
      if (previous === undefined) delete process.env.OPENCODE_DB
      else process.env.OPENCODE_DB = previous
    }
  })

  test("fetchModelCatalogPricing parses per-million prices and long-context overrides", async () => {
    const catalog = await fetchModelCatalogPricing({ fetchImpl: fakeOpenRouter() })
    expect(catalog.get(MODEL_ID)).toMatchObject({
      prompt: 0.02,
      completion: 0.1,
      cacheRead: 0.018,
      cacheWrite: 0.005,
    })
    expect(catalog.get("openrouter/free")).toMatchObject({ prompt: 0, completion: 0, cacheRead: 0 })
    expect(catalog.has("openrouter/auto")).toBe(false)
  })
})

describe("computeSavings", () => {
  function seed(dbPath: string) {
    return makeDb(
      path.dirname(dbPath),
      [
        // DeepSeek message 1 (in period)
        assistant(
          MODEL_ID,
          0.004,
          { input: 1000, output: 200, reasoning: 100, cacheRead: 1_000_000 },
          { createdAt: NOW - DAY },
        ),
        // DeepSeek message 2 (in period)
        assistant(
          "openrouter/" + MODEL_ID,
          0.001,
          { input: 2000, output: 100, reasoning: 0, cacheRead: 2_000_000, cacheWrite: 100_000 },
          { createdAt: NOW - 2 * DAY },
        ),
        // GLM message (in period)
        assistant(
          OTHER_MODEL,
          0.0005,
          { input: 1000, output: 1000, reasoning: 0, cacheRead: 1_000_000 },
          { createdAt: NOW - 3 * DAY },
        ),
        // GLM message older than 30 days (excluded by default)
        assistant(
          OTHER_MODEL,
          1,
          { input: 1_000_000, output: 1_000_000 },
          { createdAt: NOW - 45 * DAY },
        ),
        // Free router model (zero cost, zero baseline)
        assistant("openrouter/free", 0, { input: 100, output: 10 }, { createdAt: NOW - DAY }),
        // Variable-pricing router (no usable baseline -> ignored with a note)
        assistant("openrouter/auto", 0.01, { input: 100, output: 10 }, { createdAt: NOW - DAY }),
        // Ignored: non-assistant message
        { type: "user", createdAt: NOW - DAY, data: { text: "hello" } },
        // Ignored: other provider
        assistant("some/model", 5, { input: 1000 }, { providerID: "anthropic", createdAt: NOW - DAY }),
        // Ignored: no recorded cost yet
        assistant(MODEL_ID, undefined, { input: 1000 }, { createdAt: NOW - DAY }),
        // Ignored: invalid JSON
        { type: "assistant", createdAt: NOW - DAY, data: "{not json" },
      ],
    )
  }

  test("compares recorded cost to the OpenRouter catalog price, cache read included", async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, "opencode.db")
      seed(dbPath)
      const result = await computeSavings({
        dbPath,
        now: NOW,
        fetchImpl: fakeOpenRouter(),
        autoEnabled: true,
      })

      expect(result.baseline).toBe("list")
      expect(result.days).toBe(30)
      expect(result.dbPath).toBe(dbPath)
      expect(result.autoEnabled).toBe(true)
      expect(result.models.map((model) => model.modelID)).toEqual([MODEL_ID, OTHER_MODEL, "openrouter/free"])
      expect(result.notes).toHaveLength(1)
      expect(result.notes[0]).toContain("openrouter/auto")

      const deepseek = result.models[0]!
      expect(deepseek.requests).toBe(2)
      expect(deepseek.actualCost).toBeCloseTo(0.005, 9)
      // msg1: 1000*0.02 + 300*0.1 + 1e6*0.018 = 18050/M -> 0.01805
      // msg2: 2000*0.02 + 100*0.1 + 2e6*0.018 + 100000*0.005 = 36550/M -> 0.03655
      expect(deepseek.baselineCost).toBeCloseTo(0.01805 + 0.03655, 9)
      expect(deepseek.saved).toBeCloseTo(0.01805 + 0.03655 - 0.005, 9)
      expect(deepseek.savedPercent).toBeCloseTo(((0.01805 + 0.03655 - 0.005) / (0.01805 + 0.03655)) * 100, 6)
      expect(deepseek.tokens).toEqual({
        input: 3000,
        output: 300,
        reasoning: 100,
        cacheRead: 3_000_000,
        cacheWrite: 100_000,
      })

      const glm = result.models[1]!
      expect(glm.requests).toBe(1)
      expect(glm.actualCost).toBeCloseTo(0.0005, 9)
      // 1000*0.075 + 1000*0.25 + 1e6*0.015 = 15325/M -> 0.015325
      expect(glm.baselineCost).toBeCloseTo(0.015325, 9)

      const free = result.models[2]!
      expect(free.actualCost).toBe(0)
      expect(free.baselineCost).toBe(0)
      expect(free.savedPercent).toBe(0)

      const expectedActual = 0.0055
      const expectedBaseline = 0.01805 + 0.03655 + 0.015325
      expect(result.totals.requests).toBe(4)
      expect(result.totals.actualCost).toBeCloseTo(expectedActual, 9)
      expect(result.totals.baselineCost).toBeCloseTo(expectedBaseline, 9)
      expect(result.totals.saved).toBeCloseTo(expectedBaseline - expectedActual, 9)
      expect(result.totals.modelID).toBe("TOTAL")
    })
  })

  test("filters by days and model", async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, "opencode.db")
      seed(dbPath)
      const allTime = await computeSavings({
        dbPath,
        days: 0,
        model: "openrouter/" + OTHER_MODEL,
        now: NOW,
        fetchImpl: fakeOpenRouter(),
      })
      expect(allTime.since).toBeNull()
      expect(allTime.models).toHaveLength(1)
      const glm = allTime.models[0]!
      expect(glm.modelID).toBe(OTHER_MODEL)
      expect(glm.requests).toBe(2)
      expect(glm.actualCost).toBeCloseTo(1.0005, 9)
      // Old message: 0.075 + 0.25 = 0.325; in-period message: 0.015325
      expect(glm.baselineCost).toBeCloseTo(0.340325, 9)

      const last7 = await computeSavings({ dbPath, days: 7, now: NOW, fetchImpl: fakeOpenRouter() })
      expect(last7.since).toBe(new Date(NOW - 7 * DAY).toISOString())
      expect(last7.models.map((model) => model.requests)).toEqual([2, 1, 1])
    })
  })

  test("supports average and max healthy-endpoint baselines", async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, "opencode.db")
      seed(dbPath)
      const endpoints = [
        rawEndpointPayload({
          tag: "cheap",
          prompt: "0.00000002",
          completion: "0.0000001",
          cacheRead: "0.000000018",
          cacheWrite: "0.000000005",
        }),
        rawEndpointPayload({ tag: "pricey", prompt: "0.00000004", completion: "0.0000002", cacheRead: "0.000000004" }),
        rawEndpointPayload({
          tag: "unhealthy",
          prompt: "0.000000001",
          completion: "0.000000001",
          cacheRead: "0.000000001",
          status: -2,
        }),
      ]
      const fetchImpl = fakeOpenRouter({ endpoints })
      const average = await computeSavings({
        dbPath,
        model: MODEL_ID,
        baseline: "average",
        now: NOW,
        fetchImpl,
      })
      // msg1: cheap 0.01805, pricey 0.0041 -> avg 0.011075
      // msg2: cheap 0.03655, pricey: 2000*0.04 + 100*0.2 + 2e6*0.004 + 100000*cacheWrite(unknown->0) = 8100/M -> 0.0081 -> avg 0.022325
      expect(average.models[0]!.baselineCost).toBeCloseTo(0.011075 + 0.022325, 9)
      expect(average.models[0]!.saved).toBeCloseTo(0.011075 + 0.022325 - 0.005, 9)

      const max = await computeSavings({ dbPath, model: MODEL_ID, baseline: "max", now: NOW, fetchImpl })
      expect(max.models[0]!.baselineCost).toBeCloseTo(0.01805 + 0.03655, 9)
    })
  })

  test("handles an empty database, missing database and missing table", async () => {
    await withTempDir(async (dir) => {
      const emptyDb = makeDb(dir, [])
      const empty = await computeSavings({ dbPath: emptyDb, now: NOW, fetchImpl: fakeOpenRouter() })
      expect(empty.totals.requests).toBe(0)
      expect(empty.models).toEqual([])
      expect(formatSavingsFr(empty)).toContain("Aucune requête OpenRouter")

      const missing = resolveOpenCodeDbPath(path.join(dir, "missing.db"))
      expect(() => readOpenCodeUsage({ dbPath: missing })).toThrow(/OpenCode database not found/)

      const noTable = path.join(dir, "no-table.db")
      const emptySchema = new Database(noTable)
      emptySchema.run("CREATE TABLE other (id text)")
      emptySchema.close()
      expect(() => readOpenCodeUsage({ dbPath: noTable })).toThrow(/Could not read OpenCode usage/)
    })
  })

  test("formats a French report with totals, model rows and notes", async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, "opencode.db")
      seed(dbPath)
      const result = await computeSavings({ dbPath, now: NOW, fetchImpl: fakeOpenRouter(), autoEnabled: true })
      const output = formatSavingsFr(result)
      expect(output).toContain("Économies OpenRouter — 4 requêtes (30 derniers jours)")
      expect(output).toContain("Référence : prix catalogue OpenRouter du modèle")
      expect(output).toContain("Mode auto : actif")
      expect(output).toContain(MODEL_ID)
      expect(output).toContain(OTHER_MODEL)
      expect(output).toContain("TOTAL")
      expect(output).toContain("Économie totale : $")
      expect(output).toContain("Note : openrouter/auto")
      expect(output).toContain("cache read")
      expect(() => JSON.stringify(result)).not.toThrow()
    })
  })

  test("reports a surcoût when actual cost is above the baseline", async () => {
    await withTempDir(async (dir) => {
      const dbPath = makeDb(dir, [
        assistant(MODEL_ID, 0.05, { input: 1000, output: 100 }, { createdAt: NOW - DAY }),
      ])
      const result = await computeSavings({ dbPath, now: NOW, fetchImpl: fakeOpenRouter() })
      expect(result.totals.saved).toBeLessThan(0)
      const output = formatSavingsFr(result)
      expect(output).toContain("Surcoût total :")
      expect(output).toContain("-")
    })
  })
})
