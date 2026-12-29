# opencode-openrouter-providers

[![CI](https://github.com/Twyx22/opencode-openrouter-providers/actions/workflows/ci.yml/badge.svg)](https://github.com/Twyx22/opencode-openrouter-providers/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Bun](https://img.shields.io/badge/runtime-Bun-black?logo=bun)](https://bun.sh)

OpenCode plugin + CLI that automatically routes **every request of every OpenRouter model** to the best provider endpoint, using live OpenRouter data for **price**, **uptime** and **output throughput (tok/s)**.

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

- **Permanent auto-cheapest on every request, every OpenRouter model** — no per-model setup; any model resolved by a session, subagent, title generation, compaction or generation request is handled.
- **Price + availability + throughput scoring** — selects among healthy endpoints (`status: 0`) with known pricing.
- **Three strategies** — `balanced` (default), `price` and `speed`, plus configurable `minUptime` and `minThroughput` thresholds with automatic relaxation if nothing meets them.
- **Live refresh on every model request** — OpenRouter's `/models/{author}/{slug}/endpoints` catalog is re-read when a model is resolved, so the selection follows real price, uptime and throughput changes.
- **Config sync** — writes `providers.openrouter.models.<model>.settings.provider` to `~/.config/opencode/opencode.jsonc` (or `opencode.json`) as `{ "only": ["<tag>"], "allow_fallbacks": false }`, preserving JSONC comments and other settings such as `reasoning`.
- **Request-level guarantee** — applies the provider as a native request option in the `context`, `compaction`, `generate` and `title` hooks, and rewrites the final JSON body in `http.request` as a safety net.
- **Automatic failover** — a provider HTTP failure (`404`, `408`, `429`, `5xx`) temporarily excludes the failed endpoint and immediately selects the next best one.
- **OpenCode tools** — `openrouter_auto`, `openrouter_list`, `openrouter_select`, `openrouter_reset` in the Code Mode `openrouter` namespace.
- **Model-targeted CLI** — `openrouter-provider --auto` applies to every OpenRouter model configured in OpenCode, or only to the model(s) you pass: `openrouter-provider --auto deepseek/deepseek-v4.1-flash-1214 [other/model ...]`.
- **Interactive CLI** — full-screen provider picker plus non-interactive commands.

## How auto-cheapest works

### 1. Endpoint catalog

On each model resolution (and at least once per second otherwise), the plugin calls:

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
- if uptime is known: `uptime >= minUptime` (default **95%**);
- if throughput is known: `throughput >= minThroughput` (default **30 tok/s**).

Uptime uses `uptime_last_30m`, then `uptime_last_1d`, then `uptime_last_5m`. Throughput is `p50` of `throughput_last_30m`.

Unknown uptime/throughput are **neutral** (no exclusion, factor `1`). If strict thresholds leave no endpoint, they are relaxed progressively and the relaxation is reported in warnings:

1. drop `minThroughput`;
2. drop `minUptime` (keeping throughput);
3. drop both.

`quantizations` and "healthy + known pricing" are never relaxed.

### 3. Score

For each eligible endpoint:

```text
rawPrice       = promptPerMillion + completionPerMillion        (USD per 1M tokens)
uptimeFactor   = clamp(uptime / 100, 0.01, 1)                   (1 when unknown)
speedFactor    = sqrt(clamp(throughput / 100, 0.05, 10))        (1 when unknown)
adjustedPrice  = rawPrice / (uptimeFactor * speedFactor)         (lower is better)
```

- `100 tok/s` is the neutral throughput baseline: faster endpoints get a discount, slower endpoints a penalty, damped by `sqrt`.
- A `90%` uptime endpoint is `10%` more expensive in adjusted terms; `100%` is neutral.
- Example: raw `$0.12/M` at `100%` uptime and `93 tok/s` → `0.12 / (1 × sqrt(0.93)) = $0.1244/M` adjusted.

Strategies:

| Strategy | Order |
| --- | --- |
| `balanced` (default) | `adjustedPrice`, then `rawPrice`, throughput ↓, uptime ↓, tag |
| `price` | `rawPrice`, then `adjustedPrice`, throughput ↓, uptime ↓, tag |
| `speed` | throughput ↓, `rawPrice`, `adjustedPrice`, uptime ↓, tag |

### 4. Applying and enforcing

- `experimental.model.resolve` (scoped to `providerID: "openrouter"`) calls `ensureApplied(modelID, { force: true })`: fresh catalog fetch, selection, config write if the winner changed.
- `context`, `compaction`, `generate` and `title` hooks set `event.options.provider` to a complete override pinning the selected endpoint.
- `http.request` parses the final JSON body and rewrites `body.provider` with the same override for every OpenRouter request. This neutralizes any stale manual filters that might still be merged from older config. The override is:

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

### Manual installation

Copy `index.ts`, `auto.ts`, `core.ts`, `cli.ts`, `package.json` and `bun.lock` into `~/.config/opencode/plugins/openrouter-providers/`, then run:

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

# Only consider FP8 endpoints
openrouter-provider --auto deepseek/deepseek-v4.1-flash-1214 --quantizations fp8

# Speed-first, only providers with >= 99% uptime and >= 150 tok/s
openrouter-provider --auto --strategy speed --min-uptime 99 --min-throughput 150

# Price-first with quality guardrails
openrouter-provider --auto --strategy price --min-uptime 95 --min-throughput 50

# Plain --auto clears previously stored quantization/strategy/threshold preferences
openrouter-provider --auto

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
| `openrouter_auto` | Enable permanent auto-cheapest and apply it now. Params: `model?`, `quantizations?: string[]`, `strategy?: "balanced"\|"price"\|"speed"`, `minUptime?: number`, `minThroughput?: number`. Omitted params reset stored criteria to defaults/env. |
| `openrouter_list` | Live endpoint catalog for a model: tag, provider, quantization, `$/M` prices, context, uptime, latency, throughput, flags, status; shows auto mode, criteria and current routing. Filters: `model?`, `search?`, `quantization?`, `availableOnly?` (default true), `supportsTools?`, `minContext?`, `sort?`, `limit?` (default 25, max 200). |
| `openrouter_select` | Manual routing only (blocked while auto-cheapest is active). Modes: `pin`, `only`, `order`, `ignore`, `filters`, `auto`; validates tags and that at least one endpoint matches. |
| `openrouter_reset` | Manual mode only: clear `provider` routing for a model. |

Example prompts:

```text
Active le mode auto et prends le meilleur endpoint.
Prends le moins cher mais uniquement en fp8, avec au moins 99% d'uptime et 100 tok/s.
Liste les providers OpenRouter disponibles pour mon modèle, triés par débit.
Passe en mode manuel et épingle morph/fp8.
Remets le mode auto permanent.
```

## Preferences

Stored at `~/.config/opencode/openrouter-providers.json` (same directory as the resolved OpenCode config file):

```json
{
  "autoCheapest": true,
  "autoQuantizations": ["fp8"],
  "autoStrategy": "balanced",
  "autoMinUptime": 95,
  "autoMinThroughput": 30
}
```

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `autoCheapest` | boolean | `true` (absent = enabled) | Permanent auto-cheapest mode. `false` = manual mode. |
| `autoQuantizations` | string[] | all | Optional quantization allow-list (`fp8`, `fp16`, `bf16`, `fp4`, `mxfp4`, `unknown`, ...). |
| `autoStrategy` | `"balanced"` \| `"price"` \| `"speed"` | `"balanced"` | Scoring strategy. |
| `autoMinUptime` | number 0–100 | `95` | Minimum known uptime percentage. `0` disables the filter. |
| `autoMinThroughput` | number ≥ 0 | `30` | Minimum known median output tok/s. `0` disables the filter. |

`--auto` / `openrouter_auto` persist the effective criteria they used. `--manual` only sets `autoCheapest: false` and keeps the rest.

Auto criteria are shared by all models. Passing model IDs to `--auto` only chooses which model(s) the selection is applied to immediately (the routing written to `opencode.jsonc`); once auto mode is active, the plugin enforces the same criteria on every OpenRouter request, including models that were not listed.

## Environment variables

| Variable | Description |
| --- | --- |
| `OPENROUTER_API_KEY` | OpenRouter API key. If unset, the OpenCode OpenRouter integration credential is used for catalog metrics in the plugin, and `opencode auth export` is used by the CLI. |
| `OPENROUTER_PROVIDERS_CONFIG` | Path to an alternative OpenCode config file. Preferences live beside it. |
| `OPENROUTER_PROVIDERS_AUTO_CHEAPEST` | Set to `0`/`false`/`off`/`no` to hard-disable the auto service (overrides preferences). |
| `OPENROUTER_PROVIDERS_AUTO_QUANTIZATIONS` | Default quantization allow-list for `--auto` when not stored (comma-separated, e.g. `fp8,fp16`). |
| `OPENROUTER_PROVIDERS_AUTO_STRATEGY` | Default strategy for `--auto` (`balanced`, `price`, `speed`). |
| `OPENROUTER_PROVIDERS_MIN_UPTIME` | Default minimum uptime for `--auto` (0–100). |
| `OPENROUTER_PROVIDERS_MIN_THROUGHPUT` | Default minimum tok/s for `--auto` (≥ 0). |
| `OPENROUTER_PROVIDERS_REFRESH_MINUTES` | Background refresh interval for tracked models (default `10`, min `1`, max `1440`). |
| `OPENROUTER_API_BASE` | Override the OpenRouter API base URL (default `https://openrouter.ai/api/v1`). |

Plugin options (when loaded explicitly with `{ "package": "/path/to/plugin", "options": { ... } }`): `configPath`, `apiBaseURL`, `autoCheapest`, `autoRefreshMinutes`, `autoQuantizations`, `autoStrategy`, `autoMinUptime`, `autoMinThroughput`.

## CLI reference

| Option | Description |
| --- | --- |
| `--auto [models...]` | Enable permanent auto-cheapest and apply it now to the listed model(s) (positional arguments or `--auto=<model>`). With no model, applies to every OpenRouter model configured in OpenCode and skips router-only models (`openrouter/auto`, `openrouter/free`) with a notice. Accepts `--quantizations`, `--strategy`, `--min-uptime`, `--min-throughput`. |
| `--manual` | Switch to manual mode (keeps current routing). Required before manual selection commands. |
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
| `--json` | JSON output for `--list`, `--status` and manual selections. |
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
| `index.ts` | OpenCode plugin entry (`Plugin.define`): tools, hooks (`experimental.model.resolve`, `context`, `compaction`, `generate`, `title`, `http.request`, `http.response`), `config.updated` subscription. |
| `auto.ts` | `AutoCheapestService`: criteria resolution, live refresh, cache, config sync, failover, periodic refresh, startup reconciliation. |
| `core.ts` | Shared logic: OpenRouter API client, scoring (`selectAutoEndpoint`, `scoreAutoEndpoint`), routing builder/validator, JSONC config editing, preferences, formatting. |
| `cli.ts` | `openrouter-provider` CLI: interactive picker, non-interactive commands, status/list. |
| `tests/` | Bun test suite (fixtures, scoring, config/JSONC, preferences, auto service, failover, manual routing, list/format). |
| `bin/` | `openrouter-provider` launchers for Windows and POSIX. |
| `scripts/` | Installers (`install.ps1`, `install.sh`). |
| `examples/` | Example OpenCode config and preferences file. |
| `.github/workflows/ci.yml` | GitHub Actions CI (Ubuntu + Windows: install, `bun test`, `bun run build`). |

## Development and tests

```sh
bun install
bun test            # 40 tests, no network required (fake fetch + local fake server + temp dirs)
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
- **`zdr`, `data_collection`, `require_parameters`** are not exposed by the public endpoints catalog; manual filtering marks them as unverified. Auto mode does not apply them (the request override neutralizes them).
- **Preferences precedence**: stored preferences are used first, then plugin/env defaults, then built-in defaults. Plain `--auto` or `openrouter_auto({})` resets stored criteria to effective defaults/env values.
- No secrets are stored in this repository. `openrouter-providers.json`, `opencode.json(c)` and `node_modules/` are gitignored.

## License

[MIT](./LICENSE) © 2026 Twyx22
