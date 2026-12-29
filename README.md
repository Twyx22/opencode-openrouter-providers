# opencode-openrouter-providers

[![CI](https://github.com/Twyx22/opencode-openrouter-providers/actions/workflows/ci.yml/badge.svg)](https://github.com/Twyx22/opencode-openrouter-providers/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Bun](https://img.shields.io/badge/runtime-Bun-black?logo=bun)](https://bun.sh)

OpenCode plugin + CLI that automatically routes **every request of every OpenRouter model** to the best provider endpoint, using live OpenRouter data for a **cache-read-aware price** (uncached prompt + prompt-cache read + completion), **uptime** and **output throughput (tok/s)**.

No more manual provider pinning: on each model request the plugin refreshes OpenRouter's endpoint catalog, scores the healthy endpoints, applies the winner to the OpenCode model config and enforces it on the outgoing request. If prices, uptime or speed change, or a provider fails, it switches automatically.

---

## Table of contents

- [Features](#features)
- [How auto-cheapest works](#how-auto-cheapest-works)
- [Requirements](#requirements)
- [Installation](#installation)
- [CLI usage](#cli-usage)
- [OpenCode tools](#opencode-tools)
- [Preferences](#preferences)
- [Environment variables](#environment-variables)
- [CLI reference](#cli-reference)
- [Manual mode](#manual-mode)
- [Repository layout](#repository-layout)
- [Development and tests](#development-and-tests)
- [Limitations and notes](#limitations-and-notes)
- [License](#license)

---

## Features

- **Configure once, then pick any model in OpenCode** — run `openrouter-provider --auto` once with your preferences; afterwards, whichever OpenRouter model you choose in OpenCode is resolved, routed, written to the config and enforced automatically by the plugin, with no further command.
- **Permanent auto-cheapest on every request, every OpenRouter model** — no per-model setup; any model resolved by a session, subagent, title generation, compaction or generation request is handled.
- **Cache-aware price + availability + throughput scoring** — weighted price uses uncached prompt price, **prompt-cache read price** and completion price according to your assumed token mix (`--cache-hit-rate`, `--output-share`), then applies uptime and throughput factors on healthy endpoints (`status: 0`).
- **Three strategies** — `balanced` (default), `price` and `speed`, plus configurable `minUptime` and `minThroughput` thresholds with automatic relaxation if nothing meets them, and service-tier exclusion (`--exclude-service-tiers flex`).
- **Live refresh on every OpenRouter request** — at the start of every model call (`context`, `compaction`, `generate` and `title` hooks) the plugin force-refreshes OpenRouter's `/models/{author}/{slug}/endpoints` catalog and recomputes the winner, even if the previous request happened less than a second ago; the `http.request` hook of that same call reuses the fresh selection, so the routing always follows real price, uptime and throughput changes.
- **Config sync** — writes `providers.openrouter.models.<model>.settings.provider` to `~/.config/opencode/opencode.jsonc` (or `opencode.json`) as `{ "only": ["<tag>"], "allow_fallbacks": false }`, preserving JSONC comments and other settings such as `reasoning`.
- **Request-level guarantee** — applies the provider as a native request option in the `context`, `compaction`, `generate` and `title` hooks, and rewrites the final JSON body in `http.request` as a safety net.
- **Automatic failover** — a provider HTTP failure (`404`, `408`, `429`, `5xx`) temporarily excludes the failed endpoint and immediately selects the next best one.
- **Savings report** — `openrouter-provider --savings` (or `openrouter_savings`) re-prices the real token usage recorded in OpenCode's local database (cache reads included) against the OpenRouter catalog price and reports how much money the routing saved.
- **OpenCode tools** — `openrouter_auto`, `openrouter_savings`, `openrouter_list`, `openrouter_select`, `openrouter_reset` in the Code Mode `openrouter` namespace.
- **Model-targeted CLI** — `openrouter-provider --auto` applies to every OpenRouter model configured in OpenCode, or only to the model(s) you pass: `openrouter-provider --auto deepseek/deepseek-v4.1-flash-1214 [other/model ...]`.
- **Interactive CLI** — full-screen provider picker plus non-interactive commands.

## How auto-cheapest works

### 1. Endpoint catalog

At the start of every model request (and at least once per second as a fallback in the HTTP hooks), the plugin calls:

```http
GET https://openrouter.ai/api/v1/models/{author}/{slug}/endpoints
Authorization: Bearer <OpenRouter key>   # optional; needed for latency/throughput metrics
```

The API key is taken from `OPENROUTER_API_KEY`, otherwise from the OpenRouter account already connected in OpenCode. Without a key the public catalog still works, but latency/throughput metrics are usually `null` and treated as neutral.

### 2. Eligibility

An endpoint is eligible when:

- `status === 0` (healthy);
- `pricing.prompt` and `pricing.completion` are known, non-negative values;
- its quantization matches `autoQuantizations` if one is configured;
- its service tier is not in `autoExcludeServiceTiers` if one is configured (`standard` matches non-tier endpoints, plus `flex`, `priority`, `ultrafast`);
- if uptime is known: `uptime >= minUptime` (default **95%**);
- if throughput is known: `throughput >= minThroughput` (default **30 tok/s**).

Uptime uses `uptime_last_30m`, then `uptime_last_1d`, then `uptime_last_5m`. Throughput is `p50` of `throughput_last_30m`.

Unknown uptime/throughput are **neutral** (no exclusion, factor `1`). If strict thresholds leave no endpoint, they are relaxed progressively and the relaxation is reported in warnings:

1. drop `minThroughput`;
2. drop `minUptime` (keeping throughput);
3. drop both.

`quantizations`, `excludeServiceTiers` and "healthy + known pricing" are never relaxed.

### 3. Score (cache-read aware)

The weighted price accounts for prompt caching, which dominates OpenCode/coding-agent traffic (most input tokens are cache reads):

```text
cacheHitRate  = share of input tokens served from prompt cache    (percent, default 90)
outputShare   = share of all billed tokens that are completion    (percent, default 5)
weightPrompt  = (1 - outputShare) * (1 - cacheHitRate)
weightCache   = (1 - outputShare) * cacheHitRate
weightOutput  = outputShare

rawPrice       = weightPrompt * promptPerMillion
               + weightCache  * cacheReadPerMillion   (falls back to promptPerMillion when unknown)
               + weightOutput * completionPerMillion  (USD per 1M mixed tokens)
uptimeFactor   = clamp(uptime / 100, 0.01, 1)            (1 when unknown)
speedFactor    = sqrt(clamp(throughput / 100, 0.05, 10)) (1 when unknown)
adjustedPrice  = rawPrice / (uptimeFactor * speedFactor)  (lower is better)
```

With the defaults, the mix is **9.5% uncached prompt, 85.5% cache read, 5% output**. Set `--cache-hit-rate 0 --output-share 50` to score the old equal prompt+completion blend without any cache discount; `--cache-hit-rate 95 --output-share 2` models a very cache-heavy agent session.

- `100 tok/s` is the neutral throughput baseline: faster endpoints get a discount, slower endpoints a penalty, damped by `sqrt`.
- A `90%` uptime endpoint is `10%` more expensive in adjusted terms; `100%` is neutral.
- Example (`z-ai/glm-5.3-flash`): `fireworks/spot/flex` at $0.0375/M prompt, $0.0075/M cache read and $0.125/M completion has `rawPrice = 0.095×0.0375 + 0.855×0.0075 + 0.05×0.125 = $0.0162/M`; at `100%` uptime and `50 tok/s` its adjusted score is `0.0162 / sqrt(0.5) = $0.0229/M`.
- A cache-heavy endpoint can win even with a higher prompt price: e.g. DeepSeek V4.1 Flash `baidu` ($0.0375 prompt / $0.00075 cache read / $0.15 completion) scores `$0.0117/M` vs `primalabs/mxfp4` ($0.02 / $0.018 / $0.10) at `$0.0223/M`.

Strategies:

| Strategy | Order |
| --- | --- |
| `balanced` (default) | `adjustedPrice`, then `rawPrice`, throughput ↓, uptime ↓, tag |
| `price` | `rawPrice`, then `adjustedPrice`, throughput ↓, uptime ↓, tag |
| `speed` | throughput ↓, `rawPrice`, `adjustedPrice`, uptime ↓, tag |

### 4. Applying and enforcing

- Every model call goes through exactly one of `context` (agent loop, including tool continuations), `compaction`, `generate` or `title` (all scoped to `providerID: "openrouter"`). Each hook calls `providerOverride(modelID, { force: true })`: forced live catalog fetch, fresh selection, config write if the winner changed, then sets `event.options.provider` to a complete override pinning the selected endpoint. This is a real refresh per OpenRouter request, not a TTL cache.
- `http.request` parses the final JSON body and rewrites `body.provider` with the selection just refreshed by the request hook (reused within a 1-second freshness window, no extra API call). If the cache is missing — e.g. after an HTTP failure triggered failover — or older than that window, it refreshes before rewriting. This neutralizes any stale manual filters that might still be merged from older config. The override is:

```json
{
  "only": ["<selected-tag>"],
  "allow_fallbacks": false,
  "ignore": [],
  "order": [],
  "quantizations": ["<selected-quantization>"],
  "data_collection": "allow",
  "zdr": false,
  "require_parameters": false,
  "max_price": { "prompt": 1000000, "completion": 1000000 }
}
```

- `http.response` reports `404`/`408`/`429`/`5xx` to the service: the failed endpoint is excluded for **2 minutes**, the cache is invalidated and the next selection fails over to the next best endpoint.
- `config.updated` triggers a debounced reconciliation, so manual edits to the routing in `opencode.jsonc` are restored to the automatic selection when auto mode is enabled.
- A periodic timer (10 minutes by default) force-refreshes every tracked/configured OpenRouter model.
- On startup, the default OpenRouter model and every model listed under `providers.openrouter.models` are reconciled.
- **Any model picked later in OpenCode is handled on first use**: when you switch a session to an OpenRouter model that is not in the config yet, the next model request (`context`, `compaction`, `generate` or `title` hook) force-refreshes that model's catalog, applies the stored preferences, writes its `settings.provider` routing and enforces it on that request and every following one. You never need to run the CLI again for a new model.
- Note: `experimental.model.resolve` is intentionally not used for refresh anymore — it is experimental, and refreshing in the four request hooks guarantees one live refresh per OpenRouter request without double-fetching.

Config written for a selected model:

```jsonc
"providers": {
  "openrouter": {
    "models": {
      "deepseek/deepseek-v4.1-flash-1214": {
        "settings": {
          "reasoning": { "enabled": true },
          "provider": {
            "only": ["primalabs/mxfp4"],
            "allow_fallbacks": false
          }
        }
      }
    }
  }
}
```

OpenCode reloads config automatically; no restart is required.

## Requirements

- [OpenCode](https://opencode.ai) V2 (tested on `2.6.7`).
- [Bun](https://bun.sh) (tested on `1.5.0`).
- An OpenRouter account connected in OpenCode (`/connect` → OpenRouter) or `OPENROUTER_API_KEY` in the OpenCode server environment.

## Installation

### Windows (PowerShell)

```powershell
git clone https://github.com/Twyx22/opencode-openrouter-providers.git "$env:USERPROFILE\opencode-openrouter-providers"
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\opencode-openrouter-providers\scripts\install.ps1"
```

The installer copies the runtime files to `%USERPROFILE%\.config\opencode\plugins\openrouter-providers`, runs `bun install --production`, and writes `openrouter-provider.cmd` to `%USERPROFILE%\.bun\bin`.

### macOS / Linux

```sh
git clone https://github.com/Twyx22/opencode-openrouter-providers.git ~/opencode-openrouter-providers
sh ~/opencode-openrouter-providers/scripts/install.sh
```

The installer copies the runtime files to `${XDG_CONFIG_HOME:-~/.config}/opencode/plugins/openrouter-providers`, runs `bun install --production`, and writes a POSIX `openrouter-provider` wrapper (usable from bash, zsh and fish) to `${BUN_INSTALL:-~/.bun}/bin`.

It also adds that directory to `PATH` for the shells in use:

| Shell | File modified | How |
| --- | --- | --- |
| bash | `~/.bashrc` | marker block `# >>> openrouter-providers >>>` … `# <<< openrouter-providers <<<` (replaced on re-install, never duplicated) |
| zsh | `${ZDOTDIR:-$HOME}/.zshrc` | same marker block |
| fish | `${XDG_CONFIG_HOME:-~/.config}/fish/conf.d/openrouter-providers.fish` | auto-loaded fish snippet, `config.fish` is never edited |

A shell is configured when it is your login shell (`$SHELL`), or when its config file/directory already exists (so zsh + fish users keep both working). Reload your shell after install (`source ~/.zshrc` or `exec fish`) and run `openrouter-provider --status`.

```sh
# Only configure specific shells (valid: bash, zsh, fish; "none" skips)
OPENROUTER_PROVIDERS_SHELLS="zsh fish" sh scripts/install.sh

# Do not touch any shell config; add PATH manually if needed
sh scripts/install.sh --no-shell-config

# Custom locations are respected: XDG_CONFIG_HOME, ZDOTDIR, BUN_INSTALL
# Other overrides: OPENROUTER_PROVIDERS_PLUGIN_DIR, OPENROUTER_PROVIDERS_NO_SHELL_CONFIG=1
```

### Manual installation

Copy `index.ts`, `auto.ts`, `core.ts`, `cli.ts`, `savings.ts`, `package.json` and `bun.lock` into `~/.config/opencode/plugins/openrouter-providers/`, then run:

```sh
cd ~/.config/opencode/plugins/openrouter-providers
bun install --production
```

OpenCode auto-discovers directories under `~/.config/opencode/plugins/` and reloads plugins/config automatically. Verify with:

```sh
openrouter-provider --status
```

or from an OpenCode conversation:

```text
Utilise openrouter_list avec limit=5 et indique-moi le provider actuellement sélectionné.
```

> The local plugin directory is a package with `"exports": { ".": "./index.ts" }`. The CLI is `cli.ts`; wrapper scripts are provided in `bin/` and generated by the installers.

## One-time setup: set auto once, then just pick your model in OpenCode

Run `--auto` once with the preferences you want. They are stored in `~/.config/opencode/openrouter-providers.json` and applied to every OpenRouter model, forever:

```powershell
# Example: cache-heavy coding usage, cheapest adjusted endpoint, no slow flex tier
openrouter-provider --auto --cache-hit-rate 90 --output-share 5 --exclude-service-tiers flex
```

That's it. Afterwards, in OpenCode, just pick any OpenRouter model in `/models` (or set `model` in `opencode.jsonc`): on the first request for that model the plugin resolves it, fetches the live OpenRouter catalog, applies your saved preferences, writes the winning `settings.provider` into `opencode.jsonc` and enforces it on the request. This also works for models that were never configured in `opencode.jsonc` before. Even if no OpenRouter model is configured yet, `--auto` succeeds and saves the preferences for the first model you pick.

To change preferences later, run `--auto` again with the new flags. Plain `openrouter-provider --auto` resets the stored criteria to the built-in/env defaults (and re-applies them to the configured models).

## CLI usage

```powershell
# Auto-cheapest is enabled by default; apply it now to every OpenRouter model configured in OpenCode
# (default model + providers.openrouter.models; router-only models like openrouter/auto and openrouter/free are skipped)
openrouter-provider --auto

# Or target specific model(s): positional arguments, --auto=<model>, or -m/--model
openrouter-provider --auto deepseek/deepseek-v4.1-flash-1214
openrouter-provider --auto deepseek/deepseek-v4.1-flash-1214 openai/gpt-6-luna
openrouter-provider --auto=openai/gpt-6-luna
openrouter-provider --auto -m deepseek/deepseek-v4.1-flash-1214

# Cache-aware pricing: 95% of input tokens from prompt cache, 2% of all tokens are output
openrouter-provider --auto deepseek/deepseek-v4.1-flash-1214 --cache-hit-rate 95 --output-share 2

# Exclude slow flex-tier endpoints (standard, flex, priority, ultrafast are valid tier names)
openrouter-provider --auto z-ai/glm-5.3-flash --exclude-service-tiers flex

# Only consider FP8 endpoints
openrouter-provider --auto deepseek/deepseek-v4.1-flash-1214 --quantizations fp8

# Speed-first, only providers with >= 99% uptime and >= 150 tok/s
openrouter-provider --auto --strategy speed --min-uptime 99 --min-throughput 150

# Price-first with quality guardrails
openrouter-provider --auto --strategy price --min-uptime 95 --min-throughput 50

# Plain --auto clears previously stored quantization/tiers/cache/strategy/threshold preferences
openrouter-provider --auto

# How much money did provider routing save? (reads OpenCode's local opencode.db)
openrouter-provider --savings
openrouter-provider --savings --days 7 --baseline average
openrouter-provider --savings --days 0 --model z-ai/glm-5.3-flash --json

# Inspect
openrouter-provider --status
openrouter-provider --status --json
openrouter-provider --list
openrouter-provider --list --sort throughput --quantization fp8 --limit 15
openrouter-provider --list --search morph --all

# Switch to manual mode (required before any manual routing command)
openrouter-provider --manual
openrouter-provider --set morph/fp8
openrouter-provider --only morph/fp8,deepinfra/fp8 --allow-fallbacks
openrouter-provider --order morph/fp8,deepinfra/fp8 --no-fallbacks
openrouter-provider --ignore morph/fast
openrouter-provider --filters --quantizations fp8 --sort throughput --max-price-prompt 0.5 --max-price-completion 1
openrouter-provider --reset

# Back to permanent auto-cheapest
openrouter-provider --auto
```

### Interactive selector (manual mode)

Run `openrouter-provider --manual` first, then `openrouter-provider` (or `openrouter-provider --simple` for a numbered prompt):

| Key | Action |
| --- | --- |
| `↑`/`↓` or `j`/`k` | Move selection |
| `Enter` | Pin highlighted endpoint (`only: [tag]`, `allow_fallbacks: false`) |
| `Space` | Toggle multi-selection |
| `a` | Apply multi-selection as `only` with current fallback setting |
| `o` | Toggle fallbacks allowed |
| `t` | Cycle sort (price, throughput, latency, uptime, context, name) |
| `q` | Cycle quantization filter |
| `/` | Search (tag, provider, endpoint, quantization) |
| `r` | Clear routing (OpenRouter automatic routing) |
| `Esc` / `Ctrl+C` | Quit without changes |

The picker shows tag, provider, quantization, input/output price per million tokens, context, uptime, latency, throughput, tool support and status for each endpoint, plus a detail line for the highlighted endpoint.

## OpenCode tools

Namespace: `openrouter` (Code Mode: `tools.openrouter.*`, direct tool names `openrouter_*`).

| Tool | Purpose |
| --- | --- |
| `openrouter_auto` | Enable permanent auto-cheapest, save the routing preferences, and apply them now to the selected/default model (or just save them if no OpenRouter model is configured yet). Params: `model?`, `quantizations?: string[]`, `excludeServiceTiers?: string[]`, `strategy?: "balanced"\|"price"\|"speed"`, `minUptime?: number`, `minThroughput?: number`, `cacheHitRate?: number` (0–100, default 90), `outputShare?: number` (0–100, default 5). Omitted params reset stored criteria to defaults/env. |
| `openrouter_savings` | Re-price OpenCode's local OpenRouter usage (tokens + recorded cost, cache reads included) and report savings. Params: `model?`, `days?` (default 30, 0 = all history), `baseline?: "list"\|"average"\|"max"` (default `list` = OpenRouter catalog price). |
| `openrouter_list` | Live endpoint catalog for a model: tag, provider, quantization, `$/M` prices, context, uptime, latency, throughput, flags, status; shows auto mode, criteria and current routing. Filters: `model?`, `search?`, `quantization?`, `availableOnly?` (default true), `supportsTools?`, `minContext?`, `sort?`, `limit?` (default 25, max 200). |
| `openrouter_select` | Manual routing only (blocked while auto-cheapest is active). Modes: `pin`, `only`, `order`, `ignore`, `filters`, `auto`; validates tags and that at least one endpoint matches. |
| `openrouter_reset` | Manual mode only: clear `provider` routing for a model. |

Example prompts:

```text
Active le mode auto avec 90% de cache read et 5% de sortie, et exclue les endpoints flex.
Combien d'argent le routage automatique m'a-t-il fait économiser ce mois-ci ?
Prends le moins cher mais uniquement en fp8, avec au moins 99% d'uptime et 100 tok/s.
Liste les providers OpenRouter disponibles pour mon modèle, triés par débit.
Passe en mode manuel et épingle morph/fp8.
Remets le mode auto permanent.
```

## Savings report

`openrouter-provider --savings` (or the `openrouter_savings` tool) estimates how much money auto-cheapest/provider routing saved on your real OpenCode usage:

- It reads assistant messages from the local OpenCode SQLite database (`~/.local/share/opencode/opencode.db`, override with `--db` or `OPENCODE_DB`). OpenCode records each message's actual `cost` (billed at the routed endpoint price) and token breakdown: uncached `input`, `output`, `reasoning`, `cache.read` and `cache.write`.
- The same token breakdown is re-priced at a reference baseline:
  - `list` (default): the OpenRouter model catalog price (`/api/v1/models`), i.e. the model price without provider optimization; cache reads use `input_cache_read`, long-context overrides are honoured;
  - `average`: mean cost across the model's healthy priced endpoints;
  - `max`: cost at the most expensive healthy priced endpoint.
- Savings = baseline cost − actual cost. A negative result is reported as a surcoût (paid more than the reference). Router models with variable pricing (`openrouter/auto`) are skipped with a note; free models (`openrouter/free`) count as $0.
- Options: `--days <n>` (default 30, `0` = all history), `--model <id>`, `--baseline <list|average|max>`, `--db <path>`, `--json`.

```text
Économies OpenRouter — 468 requêtes (30 derniers jours)
Base OpenCode : C:\Users\...\opencode.db
Référence : prix catalogue OpenRouter du modèle (sans optimisation de provider)
Période : du 28/11/2026 au 28/12/2026
Mode auto : actif

Modèle                             Requêtes   Coût réel   Référence   Économisé        %
----------------------------------------------------------------------------------------
deepseek/deepseek-v4.1-flash-1214       377     $1.6419     $2.0100     $0.3681    18.3%
openrouter/free                          91     $0.0000     $0.0000     $0.0000     0.0%
----------------------------------------------------------------------------------------
TOTAL                                   468     $1.6419     $2.0100     $0.3681    18.3%

Économie totale : $0.3681 (18.3% de moins que la référence).
Coût réel : $1.6419 · Référence : $2.0100 · Tokens : 3.68M entrée, 107.87M cache read, 553.1k sortie
```

## Preferences

Stored at `~/.config/opencode/openrouter-providers.json` (same directory as the resolved OpenCode config file):

```json
{
  "autoCheapest": true,
  "autoQuantizations": ["fp8"],
  "autoExcludeServiceTiers": ["flex"],
  "autoStrategy": "balanced",
  "autoMinUptime": 95,
  "autoMinThroughput": 30,
  "autoCacheHitRate": 90,
  "autoOutputShare": 5
}
```

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `autoCheapest` | boolean | `true` (absent = enabled) | Permanent auto-cheapest mode. `false` = manual mode. |
| `autoQuantizations` | string[] | all | Optional quantization allow-list (`fp8`, `fp16`, `bf16`, `fp4`, `mxfp4`, `unknown`, ...). |
| `autoExcludeServiceTiers` | string[] | none | Optional service tiers to exclude: `standard` (non-tier endpoints), `flex`, `priority`, `ultrafast`. `flex` removes slow cheap-flex endpoints. |
| `autoStrategy` | `"balanced"` \| `"price"` \| `"speed"` | `"balanced"` | Scoring strategy. |
| `autoMinUptime` | number 0–100 | `95` | Minimum known uptime percentage. `0` disables the filter. |
| `autoMinThroughput` | number ≥ 0 | `30` | Minimum known median output tok/s. `0` disables the filter. |
| `autoCacheHitRate` | number 0–100 | `90` | Assumed share of input tokens served from prompt cache when computing weighted price. `0` ignores cache-read discounts. |
| `autoOutputShare` | number 0–100 | `5` | Assumed share of all billed tokens that are completion tokens (reasoning included). `50` with `autoCacheHitRate: 0` reproduces the old equal prompt+completion blend. |

`--auto` / `openrouter_auto` persist the effective criteria they used. `--manual` only sets `autoCheapest: false` and keeps the rest.

Auto criteria are shared by all models and read live by the plugin on every selection. Passing model IDs to `--auto` only chooses which model(s) the selection is applied to immediately (the routing written to `opencode.jsonc`); once auto mode is active, the plugin enforces the same criteria on every OpenRouter request, including any model you pick later in OpenCode that was not listed.

## Environment variables

| Variable | Description |
| --- | --- |
| `OPENROUTER_API_KEY` | OpenRouter API key. If unset, the OpenCode OpenRouter integration credential is used for catalog metrics in the plugin, and `opencode auth export` is used by the CLI. |
| `OPENROUTER_PROVIDERS_CONFIG` | Path to an alternative OpenCode config file. Preferences live beside it. |
| `OPENROUTER_PROVIDERS_AUTO_CHEAPEST` | Set to `0`/`false`/`off`/`no` to hard-disable the auto service (overrides preferences). |
| `OPENROUTER_PROVIDERS_AUTO_QUANTIZATIONS` | Default quantization allow-list for `--auto` when not stored (comma-separated, e.g. `fp8,fp16`). |
| `OPENROUTER_PROVIDERS_EXCLUDE_SERVICE_TIERS` | Default service tiers to exclude for `--auto` when not stored (comma-separated, e.g. `flex,standard`). |
| `OPENROUTER_PROVIDERS_AUTO_STRATEGY` | Default strategy for `--auto` (`balanced`, `price`, `speed`). |
| `OPENROUTER_PROVIDERS_MIN_UPTIME` | Default minimum uptime for `--auto` (0–100). |
| `OPENROUTER_PROVIDERS_MIN_THROUGHPUT` | Default minimum tok/s for `--auto` (≥ 0). |
| `OPENROUTER_PROVIDERS_CACHE_HIT_RATE` | Default assumed prompt-cache hit rate for weighted pricing (0–100, default `90`). |
| `OPENROUTER_PROVIDERS_OUTPUT_SHARE` | Default assumed output token share for weighted pricing (0–100, default `5`). |
| `OPENROUTER_PROVIDERS_REFRESH_MINUTES` | Background refresh interval for tracked models (default `10`, min `1`, max `1440`). |
| `OPENROUTER_API_BASE` | Override the OpenRouter API base URL (default `https://openrouter.ai/api/v1`). |
| `OPENCODE_DB` | Path to the OpenCode SQLite database used by `--savings` / `openrouter_savings` (default `~/.local/share/opencode/opencode.db`). |

Plugin options (when loaded explicitly with `{ "package": "/path/to/plugin", "options": { ... } }`): `configPath`, `apiBaseURL`, `autoCheapest`, `autoRefreshMinutes`, `autoQuantizations`, `autoExcludeServiceTiers`, `autoStrategy`, `autoMinUptime`, `autoMinThroughput`, `autoCacheHitRate`, `autoOutputShare`.

## CLI reference

| Option | Description |
| --- | --- |
| `--auto [models...]` | Enable permanent auto-cheapest, persist the criteria, and apply them now to the listed model(s) (positional arguments or `--auto=<model>`). With no model, applies to every OpenRouter model configured in OpenCode and skips router-only models (`openrouter/auto`, `openrouter/free`) with a notice; if no OpenRouter model is configured at all, it still saves the preferences for the next model picked in OpenCode. Accepts `--quantizations`, `--exclude-service-tiers`, `--cache-hit-rate`, `--output-share`, `--strategy`, `--min-uptime`, `--min-throughput`. |
| `--manual` | Switch to manual mode (keeps current routing). Required before manual selection commands. |
| `--savings` | Compute money saved on OpenCode's local OpenRouter usage vs a reference price. Options: `--days <n>` (default 30, 0 = all history), `--baseline <list\|average\|max>`, `--db <path>`, `--model <id>`, `--json`. |
| `--status [--json]` | Show auto mode, effective criteria, current routing and matching endpoints. |
| `--list` | List endpoints. Options: `--sort <price\|throughput\|latency\|uptime\|context\|name>`, `--quantization <q>`, `--search <text>`, `--tools`, `--min-context <tokens>`, `--all`, `--limit <n>`, `--json`. |
| `--set <tag>` / positional `<tag>` | Manual: pin one exact endpoint (`only`, no fallback by default). |
| `--only a,b` | Manual: allowlist. `--allow-fallbacks` / `--no-fallbacks`. |
| `--order a,b` | Manual: preferred order (fallback allowed by default). |
| `--ignore a,b` | Manual: exclude endpoints/providers. |
| `--filters` | Manual: filters only (`--quantizations`, `--sort`, `--max-price-prompt`, `--max-price-completion`, `--data-collection`, `--zdr`, `--require-parameters`, `--allow-fallbacks`). |
| `--reset` | Manual: clear routing for the model (OpenRouter automatic routing). |
| `-m, --model <id>` | OpenRouter model ID; defaults to the configured OpenRouter default model. With `--auto`, can be combined with positional model IDs. |
| `--simple` | Numbered interactive selector instead of the full-screen picker. |
| `--json` | JSON output for `--list`, `--status`, `--savings` and manual selections. |
| `-h, --help` | Help. |

Manual commands are **blocked** while auto-cheapest is active:

```text
Mode auto permanent actif : les sélections manuelles sont bloquées ...
```

Use `--manual` first, then any manual command, and `--auto` to return to permanent auto-cheapest.

## Manual mode

Manual mode exists for explicit control and debugging:

```powershell
openrouter-provider --manual
openrouter-provider --set morph/fp8
openrouter-provider --status   # Mode auto : inactif
openrouter-provider --auto     # back to permanent auto-cheapest
```

While manual mode is active (`autoCheapest: false`), no auto hooks override requests, `config.updated` reconciliation is skipped, and manual CLI/tool routing is kept. While auto mode is active, manual tool commands throw and manual CLI commands exit with a clear error; config edits are reconciled back to the automatic selection within ~250 ms.

## Repository layout

| Path | Role |
| --- | --- |
| `index.ts` | OpenCode plugin entry (`Plugin.define`): tools, hooks (`context`, `compaction`, `generate`, `title`, `http.request`, `http.response`), `config.updated` subscription. |
| `auto.ts` | `AutoCheapestService`: criteria resolution, forced live refresh per request, cache/freshness window, config sync, failover, periodic refresh, startup reconciliation. |
| `core.ts` | Shared logic: OpenRouter API client, cache-aware scoring (`autoPriceWeights`, `selectAutoEndpoint`, `scoreAutoEndpoint`), routing builder/validator, JSONC config editing, preferences, formatting. |
| `savings.ts` | Savings report: reads OpenCode's local `opencode.db` usage (`session_message`), fetches OpenRouter catalog/endpoint prices and compares actual cost to reference baselines. |
| `cli.ts` | `openrouter-provider` CLI: interactive picker, non-interactive commands, status/list/savings. |
| `tests/` | Bun test suite (fixtures, scoring including cache read and tiers, config/JSONC, preferences, auto service, failover, manual routing, list/format, savings, CLI end-to-end). |
| `bin/` | `openrouter-provider` launchers for Windows and POSIX. |
| `scripts/` | Installers (`install.ps1`, `install.sh`). |
| `examples/` | Example OpenCode config and preferences file. |
| `.github/workflows/ci.yml` | GitHub Actions CI (Ubuntu + Windows: install, `bun test`, `bun run build`). |

## Development and tests

```sh
bun install
bun test            # 57 tests, no network required (fake fetch + fake server + temp SQLite DBs)
bun run typecheck   # tsc --noEmit (TypeScript + Bun types, @opencode/plugin shim)
bun run build       # bundles index.ts (external @opencode/plugin) and cli.ts into .build/
bun run check       # bun test && bun run typecheck && bun run build
```

Tests use a fake `fetch` implementation, a local fake OpenRouter HTTP server for the CLI end-to-end tests, and temp directories, so they never call OpenRouter or modify your real OpenCode configuration.

## Limitations and notes

- **OpenRouter models only**: hooks are scoped to `providerID: "openrouter"`. Other providers are not touched.
- **Router models have no provider catalog**: `openrouter/auto` (Auto Router) and `openrouter/free` (Free Models Router) return zero endpoints from the endpoints API, so auto-cheapest cannot pin them. `--auto` skips them with a notice and their requests keep OpenRouter's default routing; auto mode still applies to every concrete model.
- **Cheapest healthy by your criteria** is pinned (`only: [tag]`, `allow_fallbacks: false`). If OpenRouter's metadata is stale and the pinned endpoint fails, `http.response` triggers a 2-minute failover to the next best endpoint on the next attempt.
- **Unknown metrics are neutral**: endpoints without uptime/throughput (e.g. no API key) still compete on price; configure `OPENROUTER_API_KEY` for full scoring.
- **Cache-aware price is an assumption**: `cacheHitRate` (default 90% of input tokens) and `outputShare` (default 5% of all tokens) define the token mix used to weight prompt, cache-read and completion prices. Tune them to your workload; they do not change how OpenRouter bills you.
- **Savings are estimates vs a reference**: `--savings` uses OpenCode's recorded per-message cost as actual spend and re-prices its token counts at the OpenRouter catalog price (default) or at the average/max healthy endpoint price. Models with variable/router pricing (`openrouter/auto`) or absent from `/models` are skipped with a note; image/audio/request fees are not modelled.
- **`zdr`, `data_collection`, `require_parameters`** are not exposed by the public endpoints catalog; manual filtering marks them as unverified. Auto mode does not apply them (the request override neutralizes them).
- **Preferences precedence**: stored preferences are used first, then plugin/env defaults, then built-in defaults. Plain `--auto` or `openrouter_auto({})` resets stored criteria to effective defaults/env values.
- No secrets are stored in this repository. `openrouter-providers.json`, `opencode.json(c)` and `node_modules/` are gitignored.

## License

[MIT](./LICENSE) © 2026 Twyx22
