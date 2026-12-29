#!/usr/bin/env bun
import readline from "node:readline/promises"
import {
  AUTO_DEFAULTS,
  autoCriteriaFromPreferences,
  autoTargetModels,
  availableQuantizations,
  fetchModelEndpoints,
  formatAutoPickInfo,
  formatContext,
  formatEndpointLine,
  formatEndpointTable,
  formatPrice,
  formatUptime,
  getProviderRouting,
  isAutoCheapestEnabled,
  listProviders,
  resetProvider,
  resolveModelInput,
  routingSummary,
  selectCheapestProvider,
  selectProvider,
  setAutoCheapestEnabled,
  simulateRouting,
  sortEndpoints,
  updateAutoPreferences,
  type AutoStrategy,
  type Endpoint,
  type ListFilters,
  type ListResult,
  type ModelEndpoints,
  type SelectResult,
  type SelectionInput,
  type SortKey,
} from "./core"
import { computeSavings, formatSavingsFr, type SavingsBaseline } from "./savings"

const SORT_KEYS: SortKey[] = ["price", "throughput", "latency", "uptime", "context", "name"]
const ROUTING_SORTS = ["price", "throughput", "latency"] as const

interface CliOptions {
  help: boolean
  simple: boolean
  json: boolean
  model?: string
  list: boolean
  status: boolean
  savings: boolean
  set?: string
  only?: string
  order?: string
  ignore?: string
  filters: boolean
  reset: boolean
  auto: boolean
  manual: boolean
  strategy?: string
  minUptime?: string
  minThroughput?: string
  cacheHitRate?: string
  outputShare?: string
  excludeServiceTiers?: string
  allowFallbacks?: boolean
  quantizations?: string
  sort?: string
  dataCollection?: string
  zdr: boolean
  requireParameters: boolean
  maxPricePrompt?: string
  maxPriceCompletion?: string
  quantization?: string
  search?: string
  limit?: string
  all: boolean
  tools: boolean
  minContext?: string
  days?: string
  db?: string
  baseline?: string
  positionals: string[]
}

const HELP = `openrouter-provider — choisir et automatiser les providers OpenRouter de votre modèle OpenCode

Mode auto permanent (activé par défaut) :
  À CHAQUE requête de CHAQUE modèle OpenRouter, le plugin récupère les données OpenRouter en direct et
  choisit le meilleur endpoint selon le prix pondéré (entrée non cachée + cache read + sortie, par million
  de tokens), la disponibilité (uptime 30 min / 1 j / 5 min) et le débit (tok/s), puis l'applique à la
  requête et à la config du modèle. Le prix pondéré tient compte du cache read :
      prix pondéré = (1 - part sortie) × [(1 - taux cache) × prix prompt + taux cache × prix cache read]
                     + part sortie × prix completion
  avec par défaut : taux de cache 90 %, part de sortie 5 %. Le score "balanced" minimise :
      prix ajusté = prix pondéré / (facteur uptime × sqrt(débit / 100 tok/s))
  avec des seuils par défaut : uptime >= 95 %, débit >= 30 tok/s. Les seuils sont relâchés progressivement
  si aucun endpoint ne les respecte. Un échec HTTP du provider déclenche un basculement automatique.

Usage :
  openrouter-provider --auto [modèles...] [options]  Activer le mode auto, enregistrer les préférences et les appliquer
                                                     (sans modèle : tous les modèles OpenRouter configurés dans OpenCode)
  openrouter-provider --manual                       Désactiver explicitement le mode auto (mode manuel)
  openrouter-provider --status [--json]              Afficher le mode, le routage actuel et les endpoints correspondants
  openrouter-provider --list [options]               Lister les endpoints disponibles
  openrouter-provider --savings [options]            Calculer l'argent économisé sur l'historique OpenCode local

  Sélections manuelles (nécessitent --manual au préalable) :
  openrouter-provider [options]                      Sélecteur interactif manuel
  openrouter-provider <tag>                          Épingler un endpoint, ex. : openrouter-provider morph/fp8
  openrouter-provider --set <tag>                    Épingler un endpoint (only + sans fallback)
  openrouter-provider --only a,b [--allow-fallbacks]
  openrouter-provider --order a,b [--no-fallbacks]
  openrouter-provider --ignore a,b
  openrouter-provider --filters [options]
  openrouter-provider --reset                        Revenir au routage automatique OpenRouter

Options :
  -m, --model <id>               Modèle OpenRouter ciblé (défaut : modèle OpenRouter par défaut de la config OpenCode)
                                 Avec --auto, les modèles peuvent aussi être passés en arguments :
                                 --auto auteur/modele [autre-auteur/autre-modele ...] (ou --auto=auteur/modele)
  --allow-fallbacks              Autoriser OpenRouter à basculer vers un autre provider
  --no-fallbacks                 Interdire les fallbacks
  --quantizations fp8,fp16       Restreindre les quantifications (--auto ou sélections manuelles)
  --exclude-service-tiers flex   Auto : exclure des tiers de service (standard, flex, priority, ultrafast)
  --cache-hit-rate <pct>         Auto : part des tokens d'entrée lus dans le cache (0-100, défaut : 90)
  --output-share <pct>           Auto : part des tokens facturés qui sont de la sortie (0-100, défaut : 5)
  --strategy <mode>              Auto : balanced (défaut), price (prix pondéré le plus bas), speed (le plus rapide)
  --min-uptime <pct>             Auto : uptime minimal en % (défaut : 95)
  --min-throughput <tok/s>       Auto : débit minimal en tok/s (défaut : 30)
  --days <n>                     --savings : période en jours (défaut : 30, 0 = tout l'historique)
  --baseline <mode>              --savings : référence list (défaut, prix catalogue), average (moyenne des
                                 endpoints sains) ou max (endpoint sain le plus cher)
  --db <chemin>                  --savings : chemin vers opencode.db (défaut : ~/.local/share/opencode/opencode.db,
                                 ou variable OPENCODE_DB)
  --sort <tri>                   Routage : price, throughput, latency ; --list accepte aussi uptime, context, name
  --max-price-prompt <$/M>       Prix max par million de tokens d'entrée
  --max-price-completion <$/M>   Prix max par million de tokens de sortie
  --data-collection <allow|deny> Politique de collecte des données OpenRouter
  --zdr                          Exiger la rétention zéro
  --require-parameters           Exiger le support de tous les paramètres de requête
  --all                          Inclure les endpoints non sains dans --list
  --search <texte>               Filtrer --list (tag, provider, quantification)
  --quantization <q>             Filtrer --list par quantification
  --tools                        Filtrer --list sur les endpoints avec support des outils
  --min-context <tokens>         Filtrer --list sur la fenêtre de contexte minimale
  --limit <n>                    Limiter les lignes de --list (défaut : 25)
  --json                         Sortie JSON pour --list, --status, --savings et les sélections manuelles
  --simple                       Sélecteur interactif numéroté (sans mode plein écran)
  -h, --help                     Afficher cette aide

Raccourcis du sélecteur interactif (mode manuel) :
  ↑/↓ ou j/k   naviguer          Entrée   épingler l'endpoint surligné
  Espace       multi-sélection   a        appliquer la sélection (only)
  o            fallbacks oui/non t        changer le tri
  q            filtrer par quantification    /   rechercher
  r            routage automatique OpenRouter   Échap ou Ctrl+C  quitter

Exemples :
  openrouter-provider --auto --cache-hit-rate 90 --output-share 5 --exclude-service-tiers flex
  openrouter-provider --auto                                # tous les modèles OpenRouter configurés dans OpenCode
  openrouter-provider --auto deepseek/deepseek-v4.1-flash-1214
  openrouter-provider --auto deepseek/deepseek-v4.1-flash-1214 openai/gpt-6-luna
  openrouter-provider --auto -m deepseek/deepseek-v4.1-flash-1214 --quantizations fp8
  openrouter-provider --auto --strategy speed --min-uptime 99 --min-throughput 150
  openrouter-provider --savings                             # économies des 30 derniers jours
  openrouter-provider --savings --days 0 --json             # tout l'historique en JSON
  openrouter-provider --manual                              # passer en mode manuel
  openrouter-provider --set morph/fp8                       # choix manuel (mode manuel requis)
  openrouter-provider --list --sort throughput --quantization fp8 --limit 15

Configuration en une fois : lancez --auto avec vos préférences (elles sont enregistrées dans
openrouter-providers.json). Ensuite, choisissez n'importe quel modèle OpenRouter dans OpenCode : le plugin
le résout, applique ces préférences et le routage automatiquement, sans commande supplémentaire.
Sans modèle, --auto applique le mode auto à tous les modèles OpenRouter configurés dans OpenCode (modèle par
défaut et providers.openrouter.models) et ignore les modèles routeurs sans endpoints (openrouter/auto,
openrouter/free). Les critères (stratégie, seuils, quantifications, tiers exclus, cache read, part de sortie)
sont communs à tous les modèles. Le mode auto s'applique à absolument chaque requête de chaque modèle
OpenRouter et bascule automatiquement vers le meilleur endpoint dès que les prix, la disponibilité ou le
débit changent. Les commandes manuelles sont refusées tant que le mode auto est actif : faites --manual
d'abord, puis --auto pour le réactiver.
`

class CliError extends Error {}

function splitList(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
}

function parseNonNegativeNumber(value: string, option: string): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) throw new CliError(`${option} doit être un nombre positif ou nul.`)
  return parsed
}

function parsePositiveInt(value: string, option: string): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 1) throw new CliError(`${option} doit être un entier positif.`)
  return Math.trunc(parsed)
}

function parseNonNegativeInt(value: string, option: string): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) throw new CliError(`${option} doit être un entier positif ou nul.`)
  return Math.trunc(parsed)
}

function parsePercent(value: string, option: string): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
    throw new CliError(`${option} doit être un pourcentage entre 0 et 100.`)
  }
  return parsed
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    help: false,
    simple: false,
    json: false,
    list: false,
    status: false,
    savings: false,
    filters: false,
    reset: false,
    auto: false,
    manual: false,
    zdr: false,
    requireParameters: false,
    all: false,
    tools: false,
    positionals: [],
  }
  const needsValue = new Set([
    "--model",
    "-m",
    "--set",
    "--only",
    "--order",
    "--ignore",
    "--quantizations",
    "--exclude-service-tiers",
    "--cache-hit-rate",
    "--output-share",
    "--strategy",
    "--min-uptime",
    "--min-throughput",
    "--sort",
    "--data-collection",
    "--max-price-prompt",
    "--max-price-completion",
    "--quantization",
    "--search",
    "--limit",
    "--min-context",
    "--days",
    "--db",
    "--baseline",
  ])

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!
    if (!raw.startsWith("-") || raw === "-") {
      opts.positionals.push(raw)
      continue
    }
    let name = raw
    let inline: string | undefined
    const eq = raw.indexOf("=")
    if (raw.startsWith("--") && eq > 2) {
      name = raw.slice(0, eq)
      inline = raw.slice(eq + 1)
    }
    const takeValue = (): string => {
      if (inline !== undefined) return inline
      const next = argv[++i]
      if (next === undefined) throw new CliError(`Option ${name} : valeur manquante.`)
      return next
    }
    switch (name) {
      case "-h":
      case "--help":
        opts.help = true
        break
      case "--simple":
        opts.simple = true
        break
      case "--json":
        opts.json = true
        break
      case "-m":
      case "--model":
        opts.model = takeValue()
        break
      case "--list":
        opts.list = true
        break
      case "--status":
        opts.status = true
        break
      case "--savings":
        opts.savings = true
        break
      case "--set":
        opts.set = takeValue()
        break
      case "--only":
        opts.only = takeValue()
        break
      case "--order":
        opts.order = takeValue()
        break
      case "--ignore":
        opts.ignore = takeValue()
        break
      case "--filters":
        opts.filters = true
        break
      case "--reset":
        opts.reset = true
        break
      case "--auto":
        opts.auto = true
        if (inline !== undefined) {
          if (!inline.trim()) throw new CliError("Option --auto : modèle manquant après « = ».")
          opts.positionals.push(inline)
        }
        break
      case "--manual":
        opts.manual = true
        break
      case "--allow-fallbacks":
        opts.allowFallbacks = true
        break
      case "--no-fallbacks":
        opts.allowFallbacks = false
        break
      case "--quantizations":
        opts.quantizations = takeValue()
        break
      case "--exclude-service-tiers":
        opts.excludeServiceTiers = takeValue()
        break
      case "--cache-hit-rate":
        opts.cacheHitRate = takeValue()
        break
      case "--output-share":
        opts.outputShare = takeValue()
        break
      case "--strategy":
        opts.strategy = takeValue()
        break
      case "--min-uptime":
        opts.minUptime = takeValue()
        break
      case "--min-throughput":
        opts.minThroughput = takeValue()
        break
      case "--sort":
        opts.sort = takeValue()
        break
      case "--data-collection":
        opts.dataCollection = takeValue()
        break
      case "--zdr":
        opts.zdr = true
        break
      case "--require-parameters":
        opts.requireParameters = true
        break
      case "--max-price-prompt":
        opts.maxPricePrompt = takeValue()
        break
      case "--max-price-completion":
        opts.maxPriceCompletion = takeValue()
        break
      case "--quantization":
        opts.quantization = takeValue()
        break
      case "--search":
        opts.search = takeValue()
        break
      case "--limit":
        opts.limit = takeValue()
        break
      case "--all":
        opts.all = true
        break
      case "--tools":
        opts.tools = true
        break
      case "--min-context":
        opts.minContext = takeValue()
        break
      case "--days":
        opts.days = takeValue()
        break
      case "--db":
        opts.db = takeValue()
        break
      case "--baseline":
        opts.baseline = takeValue()
        break
      default:
        if (needsValue.has(name)) throw new CliError(`Option ${name} : valeur manquante.`)
        throw new CliError(`Option inconnue : ${name}`)
    }
  }

  const hasAction =
    opts.list ||
    opts.status ||
    opts.savings ||
    opts.set !== undefined ||
    opts.only !== undefined ||
    opts.order !== undefined ||
    opts.ignore !== undefined ||
    opts.filters ||
    opts.reset ||
    opts.auto ||
    opts.manual
  if (!hasAction && opts.positionals.length === 1) {
    opts.set = opts.positionals[0]!
    opts.positionals = []
  }
  // With --auto, positional arguments are the OpenRouter model IDs to apply auto mode to.
  if (opts.positionals.length > 0 && !opts.auto) {
    throw new CliError(`Argument inattendu : ${opts.positionals.join(" ")}. Utilisez --help pour l'aide.`)
  }
  const modes = [
    opts.list,
    opts.status,
    opts.savings,
    opts.set !== undefined,
    opts.only !== undefined,
    opts.order !== undefined,
    opts.ignore !== undefined,
    opts.filters,
    opts.reset,
    opts.auto,
    opts.manual,
  ].filter(Boolean).length
  if (modes > 1) {
    throw new CliError(
      "Une seule action à la fois : --auto, --manual, --list, --status, --savings, --set, --only, --order, --ignore, --filters ou --reset.",
    )
  }
  return opts
}

function resolveCliApiKey(): string | undefined {
  if (process.env.OPENROUTER_API_KEY) return process.env.OPENROUTER_API_KEY
  try {
    const exe = Bun.which("opencode") ?? "opencode"
    const result = Bun.spawnSync([exe, "auth", "export"], { stdout: "pipe", stderr: "pipe" })
    if (result.exitCode !== 0) return undefined
    const parsed: unknown = JSON.parse(result.stdout.toString())
    const entries = Array.isArray(parsed) ? parsed : [parsed]
    for (const raw of entries) {
      if (!raw || typeof raw !== "object") continue
      const entry = raw as { integrationID?: unknown; active?: unknown; value?: unknown }
      if (entry.integrationID !== "openrouter" || entry.active !== true) continue
      const value = entry.value as { type?: unknown; key?: unknown } | undefined
      if (value?.type === "key" && typeof value.key === "string") return value.key
    }
  } catch {
    return undefined
  }
  return undefined
}

function selectionFilters(args: CliOptions): Partial<SelectionInput> {
  const filters: Partial<SelectionInput> = {}
  if (args.quantizations !== undefined) filters.quantizations = splitList(args.quantizations)
  if (args.sort !== undefined) filters.sort = args.sort as SelectionInput["sort"]
  if (args.dataCollection !== undefined) filters.dataCollection = args.dataCollection as SelectionInput["dataCollection"]
  if (args.zdr) filters.zdr = true
  if (args.requireParameters) filters.requireParameters = true
  if (args.maxPricePrompt !== undefined) {
    filters.maxPricePrompt = parseNonNegativeNumber(args.maxPricePrompt, "--max-price-prompt")
  }
  if (args.maxPriceCompletion !== undefined) {
    filters.maxPriceCompletion = parseNonNegativeNumber(args.maxPriceCompletion, "--max-price-completion")
  }
  return filters
}

function selectionFromArgs(args: CliOptions): SelectionInput {
  const model = args.model
  if (args.reset) return { model, mode: "auto" }
  if (args.set !== undefined) {
    return {
      model,
      mode: "pin",
      providers: [args.set],
      allowFallbacks: args.allowFallbacks,
      ...selectionFilters(args),
    }
  }
  if (args.only !== undefined) {
    return {
      model,
      mode: "only",
      providers: splitList(args.only),
      allowFallbacks: args.allowFallbacks,
      ...selectionFilters(args),
    }
  }
  if (args.order !== undefined) {
    return {
      model,
      mode: "order",
      providers: splitList(args.order),
      allowFallbacks: args.allowFallbacks,
      ...selectionFilters(args),
    }
  }
  if (args.ignore !== undefined) {
    return {
      model,
      mode: "ignore",
      providers: splitList(args.ignore),
      allowFallbacks: args.allowFallbacks,
      ...selectionFilters(args),
    }
  }
  return { model, mode: "filters", allowFallbacks: args.allowFallbacks, ...selectionFilters(args) }
}

function describeAutoCriteriaFr(criteria: {
  strategy: AutoStrategy
  minUptime: number
  minThroughput: number
  cacheHitRate: number
  outputShare: number
  quantizations?: string[]
  excludeServiceTiers?: string[]
}): string {
  const tiers = criteria.excludeServiceTiers?.length ? `, tiers exclus ${criteria.excludeServiceTiers.join(", ")}` : ""
  return `strategy ${criteria.strategy}, uptime >= ${criteria.minUptime}%, débit >= ${criteria.minThroughput} tok/s, cache read ${criteria.cacheHitRate}%, sortie ${criteria.outputShare}%, quantifications ${criteria.quantizations?.length ? criteria.quantizations.join(", ") : "toutes"}${tiers}`
}

function formatSelectResultFr(result: SelectResult): string {
  const lines: string[] = []
  if (result.routing === undefined) {
    lines.push(`Routage OpenRouter remis sur automatique pour ${result.modelID}.`)
    lines.push(`Config : ${result.configPath}`)
    if (!result.changed) lines.push("Aucun changement : le routage était déjà automatique.")
    else if (result.previousRouting) lines.push(`Ancien routage : ${JSON.stringify(result.previousRouting)}`)
    lines.push("OpenCode recharge la config automatiquement ; aucun redémarrage nécessaire.")
    return lines.join("\n")
  }
  const healthy = result.candidates.filter((endpoint) => endpoint.healthy).length
  lines.push(`Routage OpenRouter mis à jour pour ${result.modelID}${result.modelName !== result.modelID ? ` (${result.modelName})` : ""}.`)
  lines.push(`Config : ${result.configPath}${result.changed ? "" : " (déjà à jour)"}`)
  lines.push(`Routage : ${JSON.stringify(result.routing)}`)
  if (result.auto) for (const line of formatAutoPickInfo(result.auto).split("\n")) lines.push(line)
  lines.push(`Endpoints correspondants : ${result.candidates.length} / ${result.totalEndpoints} (${healthy} sains)`)
  for (const endpoint of result.candidates.slice(0, 8)) lines.push(formatEndpointLine(endpoint))
  if (result.candidates.length > 8) lines.push(`- … et ${result.candidates.length - 8} autres`)
  for (const warning of result.warnings) lines.push(`Avertissement : ${warning}`)
  if (result.unverified.length > 0) {
    lines.push(
      `Note : ${result.unverified.join(", ")} ne peuvent pas être vérifiés via l'API publique des endpoints ; ils sont bien envoyés à OpenRouter.`,
    )
  }
  lines.push("OpenCode recharge la config automatiquement ; testez avec une nouvelle requête.")
  return lines.join("\n")
}

function formatListResultFr(result: ListResult): string {
  const lines: string[] = []
  lines.push(`Endpoints OpenRouter pour ${result.model.modelID} — ${result.model.name}`)
  lines.push(
    `Mode auto : ${result.autoEnabled ? `actif — ${describeAutoCriteriaFr(result.autoCriteria)} — appliqué à chaque requête de chaque modèle` : "inactif (mode manuel)"}`,
  )
  lines.push(`Routage actuel : ${routingSummary(result.routing)}`)
  if (result.reasoning !== undefined) {
    const reasoning =
      typeof result.reasoning === "object" ? JSON.stringify(result.reasoning) : String(result.reasoning)
    lines.push(`Raisonnement : ${reasoning}`)
  }
  lines.push(
    `${result.total} endpoints (${result.available} sains) ; ${result.matched} correspondent aux filtres, ${result.rows.length} affichés.`,
  )
  lines.push("")
  lines.push(
    formatEndpointTable(
      result.rows.map((endpoint, index) => ({ index: index + 1, endpoint })),
      { includeIndex: true },
    ),
  )
  lines.push("")
  lines.push("Légende : FLG T=outils, R=raisonnement ; IN/OUT = $US par million de tokens ; P50 LAT/TPS = médianes sur 30 min si disponibles.")
  if (result.rows.length < result.matched) {
    lines.push(
      `${result.rows.length} affichés sur ${result.matched} ; affinez avec --search/--quantization ou augmentez --limit.`,
    )
  }
  return lines.join("\n")
}

async function runList(args: CliOptions, apiKey: string | undefined): Promise<number> {
  const filters: ListFilters & { model?: string } = {
    model: args.model,
    availableOnly: !args.all,
    sort: (args.sort as SortKey | undefined) ?? "price",
    limit: args.limit !== undefined ? parsePositiveInt(args.limit, "--limit") : 25,
  }
  if (args.sort !== undefined && !SORT_KEYS.includes(args.sort as SortKey)) {
    throw new CliError(`Tri invalide pour --list : ${args.sort}. Valeurs : ${SORT_KEYS.join(", ")}.`)
  }
  if (args.search !== undefined) filters.search = args.search
  if (args.quantization !== undefined) filters.quantization = args.quantization
  if (args.tools) filters.supportsTools = true
  if (args.minContext !== undefined) filters.minContext = parsePositiveInt(args.minContext, "--min-context")
  const result = await listProviders(filters, { apiKey })
  if (args.json) {
    console.log(
      JSON.stringify(
        {
          model: result.model.modelID,
          name: result.model.name,
          configPath: result.configPath,
          autoEnabled: result.autoEnabled,
          autoCriteria: result.autoCriteria,
          routing: result.routing ?? null,
          totalEndpoints: result.total,
          healthyEndpoints: result.available,
          matched: result.matched,
          endpoints: result.rows,
        },
        null,
        2,
      ),
    )
    return 0
  }
  console.log(formatListResultFr(result))
  return 0
}

async function runStatus(args: CliOptions, apiKey: string | undefined): Promise<number> {
  const { config, modelID } = resolveModelInput(args.model)
  const autoEnabled = isAutoCheapestEnabled()
  const autoCriteria = autoCriteriaFromPreferences()
  const model = await fetchModelEndpoints(modelID, { apiKey })
  const routing = getProviderRouting(config.json, modelID)
  const total = model.endpoints.length
  const healthy = model.endpoints.filter((endpoint) => endpoint.healthy).length
  if (args.json) {
    let candidates: Endpoint[] = sortEndpoints(model.endpoints, "price")
    let warnings: string[] = []
    let unverified: string[] = []
    if (routing) {
      const simulation = simulateRouting(routing, model)
      candidates = simulation.candidates
      warnings = simulation.warnings
      unverified = simulation.unverified
    }
    console.log(
      JSON.stringify(
        {
          model: model.modelID,
          name: model.name,
          configPath: config.path,
          autoEnabled,
          autoCriteria,
          routing: routing ?? null,
          totalEndpoints: total,
          healthyEndpoints: healthy,
          matchingEndpoints: candidates,
          warnings,
          unverified,
        },
        null,
        2,
      ),
    )
    return 0
  }
  const lines: string[] = []
  lines.push(`Modèle : ${model.modelID} — ${model.name}`)
  lines.push(`Config : ${config.path}`)
  lines.push(
    `Mode auto : ${autoEnabled ? `actif — ${describeAutoCriteriaFr(autoCriteria)} — chaque requête de chaque modèle` : "inactif (mode manuel)"}`,
  )
  lines.push(`Routage actuel : ${routingSummary(routing)}`)
  if (!routing) {
    lines.push(`Endpoints disponibles : ${total} (${healthy} sains) — routage automatique OpenRouter.`)
    return (console.log(lines.join("\n")), 0)
  }
  const simulation = simulateRouting(routing, model)
  const matchedHealthy = simulation.candidates.filter((endpoint) => endpoint.healthy).length
  lines.push(`Endpoints correspondants : ${simulation.candidates.length} / ${total} (${matchedHealthy} sains)`)
  for (const endpoint of simulation.candidates.slice(0, 12)) lines.push(formatEndpointLine(endpoint))
  if (simulation.candidates.length > 12) lines.push(`- … et ${simulation.candidates.length - 12} autres`)
  for (const warning of simulation.warnings) lines.push(`Avertissement : ${warning}`)
  if (simulation.unverified.length > 0) {
    lines.push(`Non vérifiable via l'API publique : ${simulation.unverified.join(", ")}.`)
  }
  console.log(lines.join("\n"))
  return 0
}

// ---------------------------------------------------------------------------
// Interactive picker
// ---------------------------------------------------------------------------

type PickChoice =
  | { action: "pin"; tag: string }
  | { action: "only"; tags: string[]; allowFallbacks: boolean }
  | { action: "reset" }
  | undefined

function tagMatches(tag: string, entry: string): boolean {
  return tag === entry || tag.startsWith(`${entry}/`) || (!entry.includes("/") && tag.split("/")[0] === entry)
}

function routedTags(routing: Record<string, unknown> | undefined): string[] {
  if (!routing) return []
  for (const key of ["only", "order"] as const) {
    const value = routing[key]
    if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string")
  }
  return []
}

function truncateText(value: string, width: number): string {
  if (value.length <= width) return value
  if (width <= 1) return value.slice(0, width)
  return `${value.slice(0, width - 1)}…`
}

function padText(value: string, width: number, align: "left" | "right" = "left"): string {
  if (align === "right") return value.padStart(width)
  return value.padEnd(width)
}

function sortLabel(sort: SortKey): string {
  switch (sort) {
    case "price":
      return "prix"
    case "throughput":
      return "débit"
    case "latency":
      return "latence"
    case "uptime":
      return "uptime"
    case "context":
      return "contexte"
    default:
      return "nom"
  }
}

async function pickInteractive(
  model: ModelEndpoints,
  currentRouting: Record<string, unknown> | undefined,
  configPath: string,
): Promise<PickChoice> {
  const stdin = process.stdin as NodeJS.ReadStream & { setRawMode?: (mode: boolean) => void }
  const stdout = process.stdout
  let sort: SortKey = "price"
  let quantFilter = "all"
  const quantOptions = ["all", ...availableQuantizations(model.endpoints)]
  let search = ""
  let allowFallbacks = false
  let cursor = 0
  let offset = 0
  const selected = new Set<string>()
  let searchMode = false
  let searchBuffer = ""
  let notice = ""
  let noticeError = false
  let finished = false

  const pinnedEntries = routedTags(currentRouting)

  const computeVisible = (): Endpoint[] => {
    let items = model.endpoints
    if (quantFilter !== "all") {
      items = items.filter((endpoint) => (endpoint.quantization ?? "").toLowerCase() === quantFilter.toLowerCase())
    }
    if (search) {
      const query = search.toLowerCase()
      items = items.filter(
        (endpoint) =>
          endpoint.tag.toLowerCase().includes(query) ||
          endpoint.providerName.toLowerCase().includes(query) ||
          endpoint.endpointName.toLowerCase().includes(query) ||
          (endpoint.quantization ?? "").toLowerCase().includes(query),
      )
    }
    return sortEndpoints(items, sort)
  }

  let visible = computeVisible()
  const healthyCount = model.endpoints.filter((endpoint) => endpoint.healthy).length

  const clamp = () => {
    if (visible.length === 0) {
      cursor = 0
      offset = 0
      return
    }
    cursor = Math.max(0, Math.min(visible.length - 1, cursor))
    const rows = Math.max(5, (stdout.rows || 30) - 12)
    if (cursor < offset) offset = cursor
    if (cursor >= offset + rows) offset = cursor - rows + 1
    offset = Math.max(0, Math.min(offset, Math.max(0, visible.length - rows)))
  }

  const refreshVisible = () => {
    visible = computeVisible()
    clamp()
  }

  const render = () => {
    clamp()
    const width = stdout.columns || 120
    const height = stdout.rows || 30
    const rows = Math.max(5, height - 12)
    const current = visible[cursor]
    const fixed = 1 + 6 + 8 + 8 + 6 + 5 + 3 + 4 + 9 * 2
    const flexible = Math.max(20, width - fixed - 1)
    const tagWidth = Math.max(12, Math.min(24, Math.floor(flexible * 0.6)))
    const providerWidth = Math.max(8, Math.min(16, flexible - tagWidth))
    const cols = {
      marker: 1,
      tag: tagWidth,
      provider: providerWidth,
      quant: 6,
      input: 8,
      output: 8,
      context: 6,
      uptime: 5,
      flags: 3,
      status: 4,
    }
    const headerCells: Array<[string, keyof typeof cols, "left" | "right"]> = [
      ["", "marker", "left"],
      ["TAG", "tag", "left"],
      ["PROVIDER", "provider", "left"],
      ["QUANT", "quant", "left"],
      ["IN $/M", "input", "right"],
      ["OUT $/M", "output", "right"],
      ["CTX", "context", "right"],
      ["UP", "uptime", "right"],
      ["FLG", "flags", "right"],
      ["ST", "status", "right"],
    ]
    const headerLine = headerCells
      .map(([label, key, align]) => padText(label, cols[key], align))
      .join("  ")
      .replace(/\s+$/, "")
    const separator = headerCells.map(([, key]) => "-".repeat(cols[key])).join("  ")

    const lines: string[] = []
    lines.push(`\x1b[1mOpenRouter Provider Picker\x1b[0m — ${model.name} (${model.modelID})`)
    lines.push(`Config : ${configPath}`)
    lines.push("Mode manuel : sélection manuelle (auto désactivé)")
    lines.push(`Routage actuel : ${routingSummary(currentRouting)}`)
    const selectedCount = selected.size
    const quantLabel = quantFilter === "all" ? "toutes" : quantFilter
    lines.push(
      `Tri : ${sortLabel(sort)} · Quant : ${quantLabel} · Fallbacks : ${allowFallbacks ? "oui" : "non"} · Multi-sélection : ${selectedCount} · ${visible.length}/${model.endpoints.length} affichés (${healthyCount} sains)`,
    )
    if (search) lines.push(`Recherche : "${search}" (appuyez sur / puis Entrée vide pour effacer)`)
    lines.push("")
    lines.push(headerLine)
    lines.push(separator)

    const slice = visible.slice(offset, offset + rows)
    if (slice.length === 0) {
      lines.push("  Aucun endpoint ne correspond aux filtres.")
    }
    slice.forEach((endpoint, index) => {
      const absolute = offset + index
      const isCurrent = absolute === cursor
      const pinned = pinnedEntries.some((entry) => tagMatches(endpoint.tag, entry))
      const marker = selected.has(endpoint.tag) ? "+" : pinned ? "*" : " "
      const cells: Array<[string, keyof typeof cols, "left" | "right"]> = [
        [marker, "marker", "left"],
        [truncateText(endpoint.tag, cols.tag), "tag", "left"],
        [truncateText(endpoint.providerName, cols.provider), "provider", "left"],
        [truncateText(endpoint.quantization ?? "-", cols.quant), "quant", "left"],
        [formatPrice(endpoint.promptPerMillion), "input", "right"],
        [formatPrice(endpoint.completionPerMillion), "output", "right"],
        [formatContext(endpoint.contextLength), "context", "right"],
        [formatUptime(endpoint.uptime30m), "uptime", "right"],
        [endpoint.supportsTools ? "T" : "-", "flags", "right"],
        [endpoint.healthy ? "ok" : String(endpoint.status), "status", "right"],
      ]
      let line = cells.map(([value, key, align]) => padText(value, cols[key], align)).join("  ").replace(/\s+$/, "")
      if (isCurrent) line = `\x1b[7m${line}\x1b[0m`
      else if (selected.has(endpoint.tag)) line = `\x1b[36m${line}\x1b[0m`
      else if (!endpoint.healthy) line = `\x1b[2m${line}\x1b[0m`
      else if (pinned) line = `\x1b[32m${line}\x1b[0m`
      lines.push(line)
    })

    lines.push("")
    if (current) {
      const flags = `outils: ${current.supportsTools ? "oui" : "non"} · raisonnement: ${current.supportsReasoning ? "oui" : "non"}`
      const maxOut = current.maxCompletionTokens ? ` · max sortie: ${formatContext(current.maxCompletionTokens)}` : ""
      const cache =
        current.cacheReadPerMillion !== null ? ` · cache read: ${formatPrice(current.cacheReadPerMillion)}/M` : ""
      lines.push(
        truncateText(
          `${current.providerName} — ${current.tag} · ${current.quantization ?? "quant inconnue"} · ctx ${formatContext(current.contextLength)}${maxOut}${cache} · ${flags} · statut ${current.healthy ? "ok" : current.status}`,
          Math.max(40, width - 1),
        ),
      )
    } else {
      lines.push("")
    }
    if (notice) {
      lines.push(noticeError ? `\x1b[31m${notice}\x1b[0m` : `\x1b[33m${notice}\x1b[0m`)
    } else {
      lines.push("")
    }
    if (searchMode) {
      lines.push(`\x1b[1mRecherche :\x1b[0m ${searchBuffer}█   (Entrée valider · Échap annuler)`)
    } else {
      lines.push(
        "↑/↓ ou j/k naviguer · Entrée épingler · Espace sélectionner · a appliquer · o fallbacks · t tri · q quant · / rechercher · r auto · Échap quitter",
      )
    }
    stdout.write(`\x1b[H${lines.map((line) => `${line}\x1b[K`).join("\n")}\n\x1b[J`)
  }

  return new Promise<PickChoice>((resolve, reject) => {
    const cleanup = () => {
      if (finished) return
      finished = true
      stdin.off("data", onData)
      try {
        stdin.setRawMode?.(false)
      } catch {}
      stdin.pause()
      stdout.write("\x1b[?25h\x1b[?1049l")
    }
    const done = (choice: PickChoice) => {
      cleanup()
      resolve(choice)
    }
    const fail = (error: unknown) => {
      cleanup()
      reject(error)
    }

    const onData = (chunk: string) => {
      let i = 0
      const setNotice = (message: string, error = false) => {
        notice = message
        noticeError = error
      }
      while (i < chunk.length) {
        const ch = chunk[i]!
        if (searchMode) {
          if (ch === "\x1b") {
            // Bare Escape cancels search; arrow sequences are ignored in search input.
            if (chunk.length - i === 1 || chunk[i + 1] !== "[") {
              searchMode = false
              searchBuffer = ""
              i++
              continue
            }
          }
          if (ch === "\r" || ch === "\n") {
            search = searchBuffer.trim()
            searchMode = false
            cursor = 0
            offset = 0
            setNotice(search ? `Filtre de recherche : "${search}"` : "Recherche effacée")
            refreshVisible()
            i++
            continue
          }
          if (ch === "\x7f" || ch === "\b") {
            searchBuffer = searchBuffer.slice(0, -1)
            i++
            continue
          }
          if (ch === "\x03") {
            done(undefined)
            return
          }
          if (ch >= " " && ch !== "\x1b") {
            searchBuffer += ch
            i++
            continue
          }
          // Skip remaining escape sequence bytes in search mode.
          if (ch === "\x1b" && chunk[i + 1] === "[") {
            let j = i + 2
            while (j < chunk.length && !/[A-Za-z~]/.test(chunk[j]!)) j++
            i = Math.min(chunk.length, j + 1)
            continue
          }
          i++
          continue
        }

        if (ch === "\x1b") {
          if (chunk.startsWith("\x1b[A", i) || chunk.startsWith("\x1bOA", i)) {
            cursor = Math.max(0, cursor - 1)
            notice = ""
            i += 3
            continue
          }
          if (chunk.startsWith("\x1b[B", i) || chunk.startsWith("\x1bOB", i)) {
            cursor = Math.min(Math.max(0, visible.length - 1), cursor + 1)
            notice = ""
            i += 3
            continue
          }
          if (chunk.startsWith("\x1b[5~", i)) {
            cursor = Math.max(0, cursor - Math.max(5, (stdout.rows || 30) - 12))
            i += 4
            continue
          }
          if (chunk.startsWith("\x1b[6~", i)) {
            cursor = Math.min(
              Math.max(0, visible.length - 1),
              cursor + Math.max(5, (stdout.rows || 30) - 12),
            )
            i += 4
            continue
          }
          if (chunk[i + 1] === "[" || chunk[i + 1] === "O") {
            let j = i + 2
            while (j < chunk.length && !/[A-Za-z~]/.test(chunk[j]!)) j++
            i = Math.min(chunk.length, j + 1)
            continue
          }
          done(undefined)
          return
        }

        if (ch === "\x03") {
          done(undefined)
          return
        }
        if (ch === "k") {
          cursor = Math.max(0, cursor - 1)
          notice = ""
          i++
          continue
        }
        if (ch === "j") {
          cursor = Math.min(Math.max(0, visible.length - 1), cursor + 1)
          notice = ""
          i++
          continue
        }
        if (ch === "\r" || ch === "\n") {
          const current = visible[cursor]
          if (!current) {
            setNotice("Aucun endpoint disponible à sélectionner.", true)
            i++
            continue
          }
          done({ action: "pin", tag: current.tag })
          return
        }
        if (ch === " ") {
          const current = visible[cursor]
          if (current) {
            if (selected.has(current.tag)) selected.delete(current.tag)
            else selected.add(current.tag)
            setNotice(
              selected.has(current.tag)
                ? `${current.tag} ajouté à la multi-sélection (${selected.size})`
                : `${current.tag} retiré de la multi-sélection (${selected.size})`,
            )
          }
          i++
          continue
        }
        if (ch === "a") {
          if (selected.size === 0) {
            setNotice("Aucun endpoint sélectionné : utilisez Espace pour en sélectionner.", true)
            i++
            continue
          }
          const ordered = model.endpoints.filter((endpoint) => selected.has(endpoint.tag)).map((endpoint) => endpoint.tag)
          done({ action: "only", tags: ordered, allowFallbacks })
          return
        }
        if (ch === "o") {
          allowFallbacks = !allowFallbacks
          setNotice(`Fallbacks autorisés : ${allowFallbacks ? "oui" : "non"}`)
          i++
          continue
        }
        if (ch === "t") {
          sort = SORT_KEYS[(SORT_KEYS.indexOf(sort) + 1) % SORT_KEYS.length]!
          cursor = 0
          offset = 0
          setNotice(`Tri : ${sortLabel(sort)}`)
          refreshVisible()
          i++
          continue
        }
        if (ch === "q") {
          const index = quantOptions.findIndex((item) => item.toLowerCase() === quantFilter.toLowerCase())
          quantFilter = quantOptions[(index + 1) % quantOptions.length] ?? "all"
          cursor = 0
          offset = 0
          setNotice(`Quantification : ${quantFilter === "all" ? "toutes" : quantFilter}`)
          refreshVisible()
          i++
          continue
        }
        if (ch === "/") {
          searchMode = true
          searchBuffer = search
          notice = ""
          i++
          continue
        }
        if (ch === "r") {
          done({ action: "reset" })
          return
        }
        // Any other key is ignored.
        i++
      }
      if (!finished) render()
    }

    try {
      stdout.write("\x1b[?1049h\x1b[?25l\x1b[H\x1b[2J")
      stdin.setEncoding("utf8")
      if (typeof stdin.setRawMode !== "function") throw new Error("stdin.setRawMode indisponible")
      stdin.setRawMode(true)
      stdin.resume()
      stdin.on("data", onData)
      render()
    } catch (error) {
      cleanup()
      reject(error)
    }
  })
}

async function simplePicker(
  model: ModelEndpoints,
  currentRouting: Record<string, unknown> | undefined,
  configPath: string,
): Promise<PickChoice> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try {
    const rows = model.endpoints
    console.log(`\nOpenRouter Provider Picker — ${model.name} (${model.modelID})`)
    console.log(`Config : ${configPath}`)
    console.log("Mode manuel : sélection manuelle (auto désactivé)")
    console.log(`Routage actuel : ${routingSummary(currentRouting)}`)
    console.log("")
    const tableRows = sortEndpoints(rows, "price").map((endpoint, index) => ({ index: index + 1, endpoint }))
    const table = formatEndpointTable(tableRows, { includeIndex: true }).split("\n")
    console.log(table.join("\n"))
    console.log("\nFLG: T=outils ; UP = uptime 30 min ; les endpoints non sains sont inclus.")
    console.log(
      "Entrez un numéro pour épingler un endpoint, plusieurs numéros séparés par des virgules pour une liste \"only\" (sans fallback), \"auto\" pour réinitialiser, ou Entrée pour quitter.",
    )
    const answer = (await rl.question("Votre choix : ")).trim()
    if (!answer) return undefined
    if (answer.toLowerCase() === "auto" || answer.toLowerCase() === "reset") return { action: "reset" }
    const numbers = answer
      .split(/[,\s]+/)
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item) => Number(item))
    if (numbers.length === 0 || numbers.some((value) => !Number.isInteger(value))) {
      console.log("Choix invalide.")
      return undefined
    }
    const chosen: string[] = []
    for (const value of numbers) {
      const row = tableRows[value - 1]
      if (!row) {
        console.log(`Numéro hors limites : ${value}`)
        return undefined
      }
      chosen.push(row.endpoint.tag)
    }
    if (chosen.length === 1) return { action: "pin", tag: chosen[0]! }
    return { action: "only", tags: chosen, allowFallbacks: false }
  } finally {
    rl.close()
  }
}

const MANUAL_MODE_NOTE =
  "Mode manuel : ce routage est conservé. Utilisez `openrouter-provider --auto` pour réactiver le mode auto permanent."

const AUTO_BLOCKS_MANUAL =
  "Mode auto permanent actif : les sélections manuelles sont bloquées pour garantir le meilleur endpoint à chaque requête de chaque modèle. Utilisez `openrouter-provider --manual` pour désactiver le mode auto, puis relancez votre sélection."

function envAutoQuantizations(): string[] | undefined {
  const raw = process.env.OPENROUTER_PROVIDERS_AUTO_QUANTIZATIONS
  if (!raw) return undefined
  const items = [...new Set(raw.split(",").map((item) => item.trim().toLowerCase()).filter(Boolean))]
  return items.length > 0 ? items : undefined
}

function parseCliStrategy(value: string): AutoStrategy {
  const normalized = value.trim().toLowerCase()
  if (normalized === "balanced" || normalized === "price" || normalized === "speed") return normalized
  throw new CliError(`Stratégie invalide : ${value}. Valeurs : balanced, price, speed.`)
}

function normalizeServiceTierList(values: string[]): string[] | undefined {
  const items = [
    ...new Set(
      values
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean)
        .map((item) => (item === "default" || item === "none" ? "standard" : item)),
    ),
  ]
  return items.length > 0 ? items : undefined
}

function envList(name: string): string[] | undefined {
  const raw = process.env[name]
  if (!raw) return undefined
  const items = raw
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
  return items.length > 0 ? [...new Set(items)] : undefined
}

function parseCliAutoCriteria(args: CliOptions): {
  quantizations?: string[]
  excludeServiceTiers?: string[]
  strategy: AutoStrategy
  minUptime: number
  minThroughput: number
  cacheHitRate: number
  outputShare: number
} {
  const quantizations =
    args.quantizations !== undefined
      ? (() => {
          const items = [...new Set(splitList(args.quantizations).map((item) => item.toLowerCase()))]
          return items.length > 0 ? items : undefined
        })()
      : envAutoQuantizations()

  const excludeServiceTiers =
    args.excludeServiceTiers !== undefined
      ? normalizeServiceTierList(splitList(args.excludeServiceTiers))
      : (() => {
          const env = envList("OPENROUTER_PROVIDERS_EXCLUDE_SERVICE_TIERS")
          return env ? normalizeServiceTierList(env) : undefined
        })()

  const strategyRaw = args.strategy ?? process.env.OPENROUTER_PROVIDERS_AUTO_STRATEGY
  const strategy = strategyRaw === undefined ? AUTO_DEFAULTS.strategy : parseCliStrategy(strategyRaw)

  const uptimeRaw = args.minUptime ?? process.env.OPENROUTER_PROVIDERS_MIN_UPTIME
  const minUptime =
    uptimeRaw === undefined
      ? AUTO_DEFAULTS.minUptime
      : Math.min(100, Math.max(0, parseNonNegativeNumber(uptimeRaw, "--min-uptime")))

  const throughputRaw = args.minThroughput ?? process.env.OPENROUTER_PROVIDERS_MIN_THROUGHPUT
  const minThroughput =
    throughputRaw === undefined
      ? AUTO_DEFAULTS.minThroughput
      : parseNonNegativeNumber(throughputRaw, "--min-throughput")

  const cacheHitRateRaw = args.cacheHitRate ?? process.env.OPENROUTER_PROVIDERS_CACHE_HIT_RATE
  const cacheHitRate =
    cacheHitRateRaw === undefined
      ? AUTO_DEFAULTS.cacheHitRate
      : parsePercent(cacheHitRateRaw, "--cache-hit-rate")

  const outputShareRaw = args.outputShare ?? process.env.OPENROUTER_PROVIDERS_OUTPUT_SHARE
  const outputShare =
    outputShareRaw === undefined
      ? AUTO_DEFAULTS.outputShare
      : parsePercent(outputShareRaw, "--output-share")

  return { quantizations, excludeServiceTiers, strategy, minUptime, minThroughput, cacheHitRate, outputShare }
}

function autoFailureNote(modelID: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (/has no provider endpoints/i.test(message)) {
    return `Modèle ignoré : ${modelID} — routeur OpenRouter sans endpoints providers (openrouter/auto, openrouter/free) ; choisissez un modèle concret.`
  }
  return `Échec pour ${modelID} : ${message}`
}

async function runAuto(args: CliOptions, apiKey: string | undefined): Promise<number> {
  const criteria = parseCliAutoCriteria(args)
  const explicitModels = [...(args.model !== undefined ? [args.model] : []), ...args.positionals]
  let models: string[]
  try {
    models = autoTargetModels(explicitModels)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (explicitModels.length > 0 || !/none is configured/i.test(message)) throw error
    // No OpenRouter model configured yet: still persist the preferences so the plugin applies them to every
    // model picked later in OpenCode.
    updateAutoPreferences({
      autoCheapest: true,
      autoQuantizations: criteria.quantizations ?? null,
      autoExcludeServiceTiers: criteria.excludeServiceTiers ?? null,
      autoStrategy: criteria.strategy,
      autoMinUptime: criteria.minUptime,
      autoMinThroughput: criteria.minThroughput,
      autoCacheHitRate: criteria.cacheHitRate,
      autoOutputShare: criteria.outputShare,
    })
    console.log(
      "Mode auto permanent actif : préférences enregistrées. Aucun modèle OpenRouter n'est encore configuré dans OpenCode ; le plugin appliquera automatiquement ces préférences dès que vous choisirez un modèle dans OpenCode.",
    )
    return 0
  }
  const results: SelectResult[] = []
  const failures: Array<{ modelID: string; error: unknown }> = []
  for (const model of models) {
    try {
      results.push(await selectCheapestProvider({ model }, { apiKey, ...criteria }))
    } catch (error) {
      failures.push({ modelID: model, error })
    }
  }
  if (results.length === 0) {
    const first = failures[0]
    throw first ? first.error : new Error("Aucun modèle OpenRouter à configurer.")
  }
  updateAutoPreferences({
    autoCheapest: true,
    autoQuantizations: criteria.quantizations ?? null,
    autoExcludeServiceTiers: criteria.excludeServiceTiers ?? null,
    autoStrategy: criteria.strategy,
    autoMinUptime: criteria.minUptime,
    autoMinThroughput: criteria.minThroughput,
    autoCacheHitRate: criteria.cacheHitRate,
    autoOutputShare: criteria.outputShare,
  })
  console.log("Mode auto permanent actif : le meilleur endpoint est sélectionné et appliqué à chaque requête de chaque modèle.\n")
  results.forEach((result, index) => {
    if (index > 0) console.log("")
    console.log(formatSelectResultFr(result))
  })
  for (const failure of failures) {
    console.error(autoFailureNote(failure.modelID, failure.error))
  }
  // Explicitly requested models are expected to work: report partial failures in the exit code.
  return explicitModels.length > 0 && failures.length > 0 ? 1 : 0
}

function parseSavingsBaseline(value: string | undefined): SavingsBaseline {
  if (value === undefined) return "list"
  const normalized = value.trim().toLowerCase()
  if (normalized === "list" || normalized === "average" || normalized === "max") return normalized
  throw new CliError(`Référence invalide : ${value}. Valeurs : list, average, max.`)
}

async function runSavings(args: CliOptions, apiKey: string | undefined): Promise<number> {
  const days = args.days !== undefined ? parseNonNegativeInt(args.days, "--days") : 30
  const result = await computeSavings({
    dbPath: args.db,
    days,
    model: args.model,
    baseline: parseSavingsBaseline(args.baseline),
    apiKey,
    autoEnabled: isAutoCheapestEnabled(),
  })
  if (args.json) {
    console.log(JSON.stringify(result, null, 2))
    return 0
  }
  console.log(formatSavingsFr(result))
  return 0
}

async function runInteractive(args: CliOptions, apiKey: string | undefined): Promise<number> {
  if (isAutoCheapestEnabled()) throw new CliError(AUTO_BLOCKS_MANUAL)
  const { config, modelID } = resolveModelInput(args.model)
  const model = await fetchModelEndpoints(modelID, { apiKey })
  const currentRouting = getProviderRouting(config.json, modelID)
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new CliError(
      "Le sélecteur interactif nécessite un terminal. Utilisez --list, --set, --only, --filters ou --reset.",
    )
  }
  let choice: PickChoice
  if (args.simple) {
    choice = await simplePicker(model, currentRouting, config.path)
  } else {
    try {
      choice = await pickInteractive(model, currentRouting, config.path)
    } catch {
      choice = await simplePicker(model, currentRouting, config.path)
    }
  }
  if (!choice) {
    console.log("Annulé, aucun changement.")
    return 0
  }
  let result: SelectResult
  if (choice.action === "reset") {
    result = await resetProvider({ model: modelID }, { configPath: config.path })
  } else if (choice.action === "pin") {
    result = await selectProvider(
      { model: modelID, mode: "pin", providers: [choice.tag], allowFallbacks: false },
      { configPath: config.path, apiKey, prefetched: model },
    )
  } else {
    result = await selectProvider(
      { model: modelID, mode: "only", providers: choice.tags, allowFallbacks: choice.allowFallbacks },
      { configPath: config.path, apiKey, prefetched: model },
    )
  }
  console.log(formatSelectResultFr(result))
  console.log(MANUAL_MODE_NOTE)
  return 0
}

async function main(): Promise<number> {
  let args: CliOptions
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`Erreur : ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }
  if (args.help) {
    console.log(HELP)
    return 0
  }
  try {
    const apiKey = resolveCliApiKey()
    if (args.list) return await runList(args, apiKey)
    if (args.status) return await runStatus(args, apiKey)
    if (args.savings) return await runSavings(args, apiKey)
    if (args.auto) return await runAuto(args, apiKey)
    if (args.manual) {
      setAutoCheapestEnabled(false)
      console.log(
        "Mode manuel activé : le routage actuel est conservé. Utilisez `openrouter-provider --auto` pour réactiver le mode auto permanent.",
      )
      return 0
    }
    const hasSelectionAction =
      args.reset ||
      args.set !== undefined ||
      args.only !== undefined ||
      args.order !== undefined ||
      args.ignore !== undefined ||
      args.filters
    if (isAutoCheapestEnabled()) throw new CliError(AUTO_BLOCKS_MANUAL)
    if (!hasSelectionAction) return await runInteractive(args, apiKey)
    const selection = selectionFromArgs(args)
    const result = await selectProvider(selection, { apiKey })
    console.log(
      args.json
        ? JSON.stringify({ ...result, autoEnabled: false }, null, 2)
        : `${formatSelectResultFr(result)}\n${MANUAL_MODE_NOTE}`,
    )
    return 0
  } catch (error) {
    if (error instanceof CliError) {
      console.error(`Erreur : ${error.message}`)
      return 2
    }
    console.error(`Erreur : ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

process.exitCode = await main()
