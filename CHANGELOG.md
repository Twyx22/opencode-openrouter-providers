# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

### Added

- **Cache-read-aware pricing in auto selection**: weighted price now combines prompt (uncached input), prompt-cache read and completion prices. Configurable via `--cache-hit-rate` (default 90% of input tokens) and `--output-share` (default 5% of all tokens), stored as `autoCacheHitRate` / `autoOutputShare`, exposed in `openrouter_auto` (`cacheHitRate`, `outputShare`) and env vars `OPENROUTER_PROVIDERS_CACHE_HIT_RATE` / `OPENROUTER_PROVIDERS_OUTPUT_SHARE`. `--strategy price` also uses the weighted price.
- **Service tier exclusion**: `--exclude-service-tiers flex` (or `standard`, `priority`, `ultrafast`), preference `autoExcludeServiceTiers`, tool param `excludeServiceTiers`, env `OPENROUTER_PROVIDERS_EXCLUDE_SERVICE_TIERS`. Excluded tiers are never relaxed.
- **Savings report**: `openrouter-provider --savings [--days N] [--baseline list|average|max] [--model ID] [--db PATH] [--json]` and the `openrouter_savings` OpenCode tool. Reads real OpenRouter usage from OpenCode's local `opencode.db` (assistant message costs and tokens including cache reads/writes) and compares actual cost against the OpenRouter catalog price (default), the average healthy endpoint price, or the most expensive healthy endpoint price.
- **Configure once, pick any model**: preferences saved by `--auto` / `openrouter_auto` are applied automatically by the plugin to any OpenRouter model resolved later in OpenCode (even models never listed in `opencode.jsonc`). `--auto` and `openrouter_auto` now succeed and save preferences when no OpenRouter model is configured yet.
- `openrouter-provider --auto` now accepts OpenRouter model IDs as positional arguments (`--auto author/model [other/model ...]`), as `--auto=<model>`, or through `-m/--model`, so auto-cheapest can be applied to a chosen model instead of only the default one.
- Without a model, `--auto` applies to every OpenRouter model configured in OpenCode (default model plus `providers.openrouter.models`) and skips router-only models (`openrouter/auto`, `openrouter/free`) with a notice instead of failing.
- **Forced live refresh on every OpenRouter request**: `context`, `compaction`, `generate` and `title` hooks now call `providerOverride(modelID, { force: true })`, so the endpoint catalog is re-fetched and the selection recomputed at the start of every model call (even within the same second). `http.request` reuses that fresh selection for the same request and only refreshes on missing/stale cache (e.g. failover after an HTTP error), avoiding double fetches. The experimental `experimental.model.resolve` hook is no longer used for refresh.
- Linux/macOS installer (`scripts/install.sh`) now configures PATH for bash (`~/.bashrc`), zsh (`${ZDOTDIR:-$HOME}/.zshrc`, idempotent marker block) and fish (`${XDG_CONFIG_HOME:-~/.config}/fish/conf.d/openrouter-providers.fish`, auto-loaded snippet). Options: `--no-shell-config`, `--help`; overrides `OPENROUTER_PROVIDERS_SHELLS` (`bash zsh fish` or `none`), `OPENROUTER_PROVIDERS_PLUGIN_DIR`, `OPENROUTER_PROVIDERS_NO_SHELL_CONFIG`, and `XDG_CONFIG_HOME` / `ZDOTDIR` / `BUN_INSTALL` are respected.
- End-to-end CLI tests with a local fake OpenRouter server, savings tests with temporary SQLite databases (57 tests total).

### Fixed

- `normalizeModelID` is now idempotent and keeps OpenRouter router model IDs (`openrouter/auto`, `openrouter/free`, and the OpenCode-qualified `openrouter/openrouter/free` form) instead of rejecting them.
- Router models without provider endpoints now produce a clear error message in the CLI and a single explicit skip log in the plugin.
- `--status` and `--list` work when the configured default model is `openrouter/auto` or `openrouter/free`.
- Endpoint pricing now also parses `input_cache_write`; the savings baseline accounts for cache writes, cache reads and long-context price overrides.

## [1.0.0] - 2026-12-28

### Added

- OpenCode V2 plugin (`opencode-openrouter-providers`) auto-discovered from `~/.config/opencode/plugins/`.
- Permanent auto-cheapest routing for every request of every OpenRouter model.
- Live OpenRouter endpoint catalog refresh on every model resolution, plus 1-second per-request freshness and periodic background refresh.
- Endpoint scoring using price, uptime (30m/1d/5m) and output throughput (tok/s), with `balanced`, `price` and `speed` strategies and configurable `minUptime` / `minThroughput` thresholds with progressive relaxation.
- Config synchronization in `opencode.jsonc`/`opencode.json` preserving comments, BOM handling and unrelated settings (`reasoning`, etc.).
- Request-level enforcement through `experimental.model.resolve`, `context`, `compaction`, `generate`, `title`, `http.request` and `http.response` hooks.
- Automatic 2-minute failover on `404`, `408`, `429` and `5xx` provider responses.
- OpenCode tools: `openrouter_auto`, `openrouter_list`, `openrouter_select`, `openrouter_reset`.
- Windows/POSIX `openrouter-provider` CLI with full-screen interactive picker, numbered picker, status/list commands, manual routing commands and JSON output.
- Manual mode (`--manual`) with explicit blocking of manual changes while auto-cheapest is active.
- Preferences file `openrouter-providers.json` and environment-variable configuration.
- Test suite (31 tests) with Bun test, TypeScript typecheck, bundle check and GitHub Actions CI on Ubuntu and Windows.