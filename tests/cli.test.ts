import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { getProviderRouting, readConfig, readPreferences } from "../core"
import { MODEL_ID, rawPayload } from "./fixtures"

const CLI = path.join(import.meta.dir, "..", "cli.ts")
const OTHER_MODEL = "openai/gpt-6-luna"

function gptPayload() {
  return {
    data: {
      id: OTHER_MODEL,
      name: "OpenAI: GPT-6 Luna",
      endpoints: [
        {
          name: "OpenAI | openai/flex",
          model_id: OTHER_MODEL,
          model_name: "OpenAI: GPT-6 Luna",
          context_length: 128_000,
          pricing: { prompt: "0.000001", completion: "0.000002" },
          provider_name: "OpenAI",
          tag: "openai/flex",
          quantization: "fp8",
          supported_parameters: ["tools"],
          status: 0,
          uptime_last_30m: 100,
          throughput_last_30m: { p50: 120 },
        },
      ],
    },
  }
}

function routerPayload(id: string, name: string) {
  return { data: { id, name, endpoints: [] } }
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
          prompt: "0.0000001",
          completion: "0.0000005",
          input_cache_read: "0.00000001",
        },
      },
      { id: "openrouter/free", pricing: { prompt: "0", completion: "0" } },
    ],
  }
}

let baseURL = ""
const server = Bun.serve({
  port: 0,
  fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === "/api/v1/models") return Response.json(catalogPayload())
    if (url.pathname === `/api/v1/models/${MODEL_ID}/endpoints`) return Response.json(rawPayload())
    if (url.pathname === `/api/v1/models/${OTHER_MODEL}/endpoints`) return Response.json(gptPayload())
    if (url.pathname === "/api/v1/models/openrouter/free/endpoints") {
      return Response.json(routerPayload("openrouter/free", "Free Models Router"))
    }
    if (url.pathname === "/api/v1/models/openrouter/auto/endpoints") {
      return Response.json(routerPayload("openrouter/auto", "Auto Router"))
    }
    return new Response("not found", { status: 404 })
  },
})

beforeAll(() => {
  baseURL = `http://127.0.0.1:${server.port}/api/v1`
})

afterAll(() => {
  server.stop(true)
})

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), "openrouter-cli-test-"))
  try {
    return await run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function writeConfig(dir: string): string {
  const configPath = path.join(dir, "opencode.jsonc")
  writeFileSync(
    configPath,
    `{
  "model": "openrouter/openrouter/free",
  "providers": {
    "openrouter": {
      "models": {
        "${MODEL_ID}": {
          "settings": {
            "reasoning": { "enabled": true },
            "provider": { "only": ["primalabs/mxfp4"], "allow_fallbacks": false }
          }
        },
        "${OTHER_MODEL}": {
          "settings": {
            "provider": { "only": ["openai/legacy"], "allow_fallbacks": false }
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

async function runCli(configPath: string, args: string[]) {
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    env: {
      ...process.env,
      OPENROUTER_PROVIDERS_CONFIG: configPath,
      OPENROUTER_API_BASE: baseURL,
      OPENROUTER_API_KEY: "test-key",
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, exitCode }
}

describe("CLI --auto model selection", () => {
  test("--auto <model> applies auto routing only to the requested model", async () => {
    await withTempDir(async (dir) => {
      const configPath = writeConfig(dir)
      const result = await runCli(configPath, ["--auto", MODEL_ID])
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain(
        "Mode auto permanent actif : le meilleur endpoint est sélectionné et appliqué à chaque requête de chaque modèle.",
      )
      expect(result.stdout).toContain(`Routage OpenRouter mis à jour pour ${MODEL_ID}`)
      expect(result.stdout).not.toContain(OTHER_MODEL)
      expect(result.stderr.trim()).toBe("")
      const parsed = readConfig(configPath).json as any
      expect(getProviderRouting(parsed, MODEL_ID)).toEqual({ only: ["mid-good"], allow_fallbacks: false })
      expect(parsed.providers.openrouter.models[MODEL_ID].settings.reasoning).toEqual({ enabled: true })
      expect(getProviderRouting(parsed, OTHER_MODEL)).toEqual({ only: ["openai/legacy"], allow_fallbacks: false })
      expect(readPreferences(configPath).autoCheapest).toBe(true)
    })
  })

  test("--auto without a model applies to every configured OpenRouter model and skips router models", async () => {
    await withTempDir(async (dir) => {
      const configPath = writeConfig(dir)
      const result = await runCli(configPath, ["--auto"])
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain(`Routage OpenRouter mis à jour pour ${MODEL_ID}`)
      expect(result.stdout).toContain(`Routage OpenRouter mis à jour pour ${OTHER_MODEL}`)
      expect(result.stderr).toContain("Modèle ignoré : openrouter/free")
      const parsed = readConfig(configPath).json as any
      expect(getProviderRouting(parsed, MODEL_ID)).toEqual({ only: ["mid-good"], allow_fallbacks: false })
      expect(getProviderRouting(parsed, OTHER_MODEL)).toEqual({ only: ["openai/flex"], allow_fallbacks: false })
      expect(parsed.providers.openrouter.models.openrouter).toBeUndefined()
      expect(readPreferences(configPath).autoCheapest).toBe(true)
    })
  })

  test("accepts several positional models, the openrouter/ prefix and --auto=<model>", async () => {
    await withTempDir(async (dir) => {
      const configPath = writeConfig(dir)
      const multiple = await runCli(configPath, ["--auto", `openrouter/${MODEL_ID}`, OTHER_MODEL])
      expect(multiple.exitCode).toBe(0)
      expect(multiple.stderr.trim()).toBe("")
      let parsed = readConfig(configPath).json as any
      expect(getProviderRouting(parsed, MODEL_ID)).toEqual({ only: ["mid-good"], allow_fallbacks: false })
      expect(getProviderRouting(parsed, OTHER_MODEL)).toEqual({ only: ["openai/flex"], allow_fallbacks: false })

      const single = await runCli(writeConfig(dir), [`--auto=openrouter/${OTHER_MODEL}`])
      expect(single.exitCode).toBe(0)
      parsed = readConfig(configPath).json as any
      expect(getProviderRouting(parsed, OTHER_MODEL)).toEqual({ only: ["openai/flex"], allow_fallbacks: false })
    })
  })

  test("passes auto criteria with a selected model and combines -m with positionals", async () => {
    await withTempDir(async (dir) => {
      const configPath = writeConfig(dir)
      const result = await runCli(configPath, [
        "--auto",
        "-m",
        MODEL_ID,
        "--strategy",
        "speed",
        "--min-uptime",
        "0",
        "--min-throughput",
        "0",
      ])
      expect(result.exitCode).toBe(0)
      const parsed = readConfig(configPath).json as any
      expect(getProviderRouting(parsed, MODEL_ID)).toEqual({ only: ["fast-expensive"], allow_fallbacks: false })
      expect(getProviderRouting(parsed, OTHER_MODEL)).toEqual({ only: ["openai/legacy"], allow_fallbacks: false })
      const prefs = readPreferences(configPath)
      expect(prefs.autoStrategy).toBe("speed")
      expect(prefs.autoMinUptime).toBe(0)
      expect(prefs.autoMinThroughput).toBe(0)
    })
  })

  test("reports router models without endpoints and fails when an explicit model cannot be applied", async () => {
    await withTempDir(async (dir) => {
      const configPath = writeConfig(dir)
      const onlyRouter = await runCli(configPath, ["--auto", "openrouter/free"])
      expect(onlyRouter.exitCode).toBe(1)
      expect(onlyRouter.stderr).toContain(`OpenRouter model "openrouter/free" has no provider endpoints`)
      expect(readPreferences(configPath)).toEqual({})
      const parsedBefore = readConfig(configPath).json as any
      expect(getProviderRouting(parsedBefore, MODEL_ID)).toEqual({
        only: ["primalabs/mxfp4"],
        allow_fallbacks: false,
      })

      const partial = await runCli(configPath, ["--auto", MODEL_ID, "openrouter/auto"])
      expect(partial.exitCode).toBe(1)
      expect(partial.stdout).toContain(`Routage OpenRouter mis à jour pour ${MODEL_ID}`)
      expect(partial.stderr).toContain("Modèle ignoré : openrouter/auto")
      const parsed = readConfig(configPath).json as any
      expect(getProviderRouting(parsed, MODEL_ID)).toEqual({ only: ["mid-good"], allow_fallbacks: false })
      expect(readPreferences(configPath).autoCheapest).toBe(true)
    })
  })

  test("persists cache-aware criteria and excluded service tiers with --auto", async () => {
    await withTempDir(async (dir) => {
      const configPath = writeConfig(dir)
      const result = await runCli(configPath, [
        "--auto",
        MODEL_ID,
        "--cache-hit-rate",
        "95",
        "--output-share",
        "2",
        "--exclude-service-tiers",
        "flex",
      ])
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain("cache hit 95%")
      expect(result.stdout).toContain("output share 2%")
      expect(result.stdout).toContain("excluded service tiers flex")
      expect(readPreferences(configPath)).toMatchObject({
        autoCheapest: true,
        autoCacheHitRate: 95,
        autoOutputShare: 2,
        autoExcludeServiceTiers: ["flex"],
      })
    })
  })

  test("--auto without any configured OpenRouter model still saves the preferences for later models", async () => {
    await withTempDir(async (dir) => {
      const configPath = path.join(dir, "opencode.jsonc")
      writeFileSync(configPath, `{ "model": "anthropic/claude-sonnet-4" }\n`, "utf8")
      const result = await runCli(configPath, ["--auto", "--cache-hit-rate", "80"])
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain("préférences enregistrées")
      expect(readPreferences(configPath)).toMatchObject({
        autoCheapest: true,
        autoCacheHitRate: 80,
        autoOutputShare: 5,
      })
      const parsed = readConfig(configPath).json as any
      expect(parsed.providers).toBeUndefined()
    })
  })
})

describe("CLI --savings", () => {
  function writeUsageDb(dir: string): string {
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
    const now = Date.now()
    db.query(
      "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "msg_1",
      "ses_test",
      "assistant",
      1,
      now - 1000,
      now - 1000,
      JSON.stringify({
        time: { created: now - 1000, completed: now - 500 },
        model: { id: MODEL_ID, providerID: "openrouter" },
        cost: 0.001,
        tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 1_000_000, write: 0 } },
      }),
    )
    db.close()
    return dbPath
  }

  test("prints savings vs OpenRouter catalog price including cache reads (text and JSON)", async () => {
    await withTempDir(async (dir) => {
      const configPath = writeConfig(dir)
      const dbPath = writeUsageDb(dir)
      const text = await runCli(configPath, ["--savings", "--db", dbPath, "--days", "0"])
      expect(text.exitCode).toBe(0)
      // 1000*0.02 + 100*0.1 + 1e6*0.018 = 18030/M -> baseline $0.01803; actual $0.001 -> saved $0.01703
      expect(text.stdout).toContain("Économie totale : $0.0170")
      expect(text.stdout).toContain("Référence : prix catalogue OpenRouter du modèle")
      expect(text.stdout).toContain(MODEL_ID)
      expect(text.stdout).toContain("cache read")

      const json = await runCli(configPath, ["--savings", "--db", dbPath, "--days", "0", "--json"])
      expect(json.exitCode).toBe(0)
      const parsed = JSON.parse(json.stdout)
      expect(parsed.baseline).toBe("list")
      expect(parsed.totals.requests).toBe(1)
      expect(parsed.totals.actualCost).toBeCloseTo(0.001, 9)
      expect(parsed.totals.baselineCost).toBeCloseTo(0.01803, 9)
      expect(parsed.totals.saved).toBeCloseTo(0.01703, 9)
      expect(parsed.models[0].modelID).toBe(MODEL_ID)

      const average = await runCli(configPath, [
        "--savings",
        "--db",
        dbPath,
        "--days",
        "0",
        "--baseline",
        "average",
        "--json",
      ])
      expect(average.exitCode).toBe(0)
      expect(JSON.parse(average.stdout).baseline).toBe("average")
    })
  })

  test("reports an error for an unknown baseline or missing database", async () => {
    await withTempDir(async (dir) => {
      const configPath = writeConfig(dir)
      const badBaseline = await runCli(configPath, ["--savings", "--baseline", "nope"])
      expect(badBaseline.exitCode).toBe(2)
      expect(badBaseline.stderr).toContain("Référence invalide")

      const missingDb = await runCli(configPath, ["--savings", "--db", path.join(dir, "missing.db")])
      expect(missingDb.exitCode).toBe(1)
      expect(missingDb.stderr).toContain("OpenCode database not found")
    })
  })
})
