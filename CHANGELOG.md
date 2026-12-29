# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

### Added

- `openrouter-provider --auto` now accepts OpenRouter model IDs as positional arguments (`--auto author/model [other/model ...]`), as `--auto=<model>`, or through `-m/--model`, so auto-cheapest can be applied to a chosen model instead of only the default one.
- Without a model, `--auto` applies to every OpenRouter model configured in OpenCode (default model plus `providers.openrouter.models`) and skips router-only models (`openrouter/auto`, `openrouter/free`) with a notice instead of failing.
- End-to-end CLI tests with a local fake OpenRouter server (40 tests total).

### Fixed

- `normalizeModelID` is now idempotent and keeps OpenRouter router model IDs (`openrouter/auto`, `openrouter/free`, and the OpenCode-qualified `openrouter/openrouter/free` form) instead of rejecting them.
- Router models without provider endpoints now produce a clear error message in the CLI and a single explicit skip log in the plugin.
- `--status` and `--list` work when the configured default model is `openrouter/auto` or `openrouter/free`.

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