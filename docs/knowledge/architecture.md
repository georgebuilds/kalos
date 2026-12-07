---
type: "architecture"
title: "Architecture"
tags: ["architecture", "node26", "orchestrator", "agent", "sqlite"]
status: "stable"
generated:
  by: "human:george"
  at: "2026-12-07T00:00:00Z"
---

# Architecture

`kalos` is a Node 26 npm workspaces monorepo (`packages/orchestrator`, `packages/agent`, `packages/shared`, with `engines.node >= 22` for local host compatibility) executed directly with `tsx` without a build step.

## Workspace Packages

- **`packages/orchestrator`**: Hono HTTP server (`@hono/node-server`), synchronous SQLite database (`better-sqlite3` in WAL mode with `PRAGMA synchronous = NORMAL`), task queue worker, startup reconciler, GitHub App authentication and webhooks, stateless Streamable HTTP MCP server, and read-only web dashboard.
- **`packages/agent`**: Per-task wrapper process invoked by either executor. It loads credentials, clones the repository, creates or fetches the target branch, primes project toolchains via `mise`, runs Claude Code in headless mode (`claude -p ... --output-format stream-json --dangerously-skip-permissions --verbose`), commits leftover changes, pushes the branch, opens a pull request with Claude's extracted final summary, and emits `PR_URL=<url>`.
- **`packages/shared`**: Cross-package shared modules (`@kalos/shared`): the multi-provider OpenCode model registry (`packages/shared/src/models/index.ts`, with canonical `provider/model[#variant]` identifiers, vendor-neutral `frontier | standard | fast` tiers, `PROVIDER_ENV_MAP`, `LEGACY_MODEL_ID_MAP`, `normalizeModelId`, and `parseOpenCodeModelId`) and the OpenCode `--format json` NDJSON stream parser (`packages/shared/src/opencode-stream/index.ts`, `createOpenCodeJsonStreamParser`).

## Execution Modes

1. **`EXECUTOR=process` (`ChildProcessExecutor`)**: Spawns the agent directly on the host in its own detached process group with an explicit allowlist of host environment variables (`buildAgentEnv`), a per-task workspace under `KALOS_WORKSPACE_ROOT`, and shared `KALOS_TOOLCHAIN_DIR`. On cancellation or timeout, the orchestrator sends `SIGTERM` to the entire process group and escalates to `SIGKILL` after a grace period.
2. **`EXECUTOR=docker` (`DockerExecutor`)**: Talks to the Docker daemon over `DOCKER_SOCKET` via a hand-rolled `node:http` Unix-socket client (`packages/orchestrator/src/docker/client.ts`). Each task runs in a non-root container (`USER node`, `--cap-drop ALL`, `no-new-privileges`, `PidsLimit: 256`, configurable `AGENT_MEMORY_MB` defaulting to `2048` MB). Startup reconciliation (`reconcileOnStartup`) re-attaches to containers that survive an orchestrator restart.

## Task Lifecycle and Stdout Protocol

Task rows transition through `pending -> running -> completed | failed | cancelled`. On startup, `packages/orchestrator/src/db/index.ts` runs an idempotent transactional SQLite migration (`settings.key = 'migration_opencode_model_ids_v1'`) that rewrites legacy bare model IDs (including retired `sonnet-4.5` to `anthropic/claude-sonnet-4-6` and `haiku-4` to `anthropic/claude-haiku-4-5`) across `settings` (`default_model_id`), `repo_settings.model_id`, and all `tasks.model_id` rows. Before dispatching, `resolveTaskModel` normalizes and validates candidates via `parseOpenCodeModelId` in precedence order: per-task `modelId`, then per-repo override (`repo_settings`), then global default (`settings.default_model_id`), then `FALLBACK_MODEL_ID` (`anthropic/claude-sonnet-5-5`).

The orchestrator and agent communicate completion through stdout: the worker scans captured stdout for the final line matching `PR_URL=<url>`. On `SIGTERM`, the agent terminates its active Claude Code process group (escalating to `SIGKILL` if needed) and prints `PR_URL=` before exiting so timeouts and cancellations settle deterministically.

## Toolchain Pinning

Before launching Claude Code, `installToolchain` (`packages/agent/src/runtime.ts`) inspects `.tool-versions` (exclusive priority) or `.nvmrc`, `.node-version`, `go.mod`, `composer.json`, and `package.json#packageManager`. In Docker mode, the shared `kalos-mise-cache` volume (pre-seeded with Node 22/24/26 and Go 1.26) is mounted read-only at `/cache/mise:ro`; if all requested versions are already present, they are used directly, and any unseeded runtime is installed into a per-task ephemeral directory under `/tmp` whose `shims/` directory is prepended to `PATH`.

## Related

- [Security](security.md)
- [MCP and API](mcp-and-api.md)
- [Operations](operations.md)
