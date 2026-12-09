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

- **`packages/orchestrator`**: Hono HTTP server (`@hono/node-server`), synchronous SQLite database (`better-sqlite3` in WAL mode with `PRAGMA synchronous = NORMAL`), task queue worker, startup reconciler, multi-provider credential resolver (`packages/orchestrator/src/credentials.ts`), GitHub App authentication and webhooks (running headless zero-tool OpenCode PR reviews), interactive multi-provider setup wizard, stateless Streamable HTTP MCP server, and read-only web dashboard.
- **`packages/agent`**: Per-task wrapper process invoked by either executor. It loads credentials from `KALOS_SECRETS_FILE`, `/run/secrets/agent.json`, or host environment variables (supporting both `{ GITHUB_TOKEN, PROVIDER_ENV, OPENCODE_AUTH_EXPORT }` and legacy `{ GITHUB_TOKEN, ANTHROPIC_API_KEY }`), clones the repository, creates or fetches the target branch, primes project toolchains via `mise`, runs OpenCode in headless standalone mode (`opencode run --standalone --format json --auto --archived --agent build --model <provider/model[#variant]>` with the prompt piped over `stdin` and isolated per-task `0700` `XDG_*` directories), imports optional `OPENCODE_AUTH_EXPORT` bundles via `opencode auth import <file> --standalone`, streams `[opencode]` and `[opencode:err]` logs, commits leftover changes, pushes the branch, opens a pull request with the final summary parsed by `@kalos/shared/opencode-stream` (falling back to `Task completed via OpenCode (<modelId>).`), and emits `PR_URL=<url>`.
- **`packages/shared`**: Cross-package shared modules (`@kalos/shared`): the multi-provider OpenCode model registry (`packages/shared/src/models/index.ts`, with canonical `provider/model[#variant]` identifiers, vendor-neutral `frontier | standard | fast` tiers, `PROVIDER_ENV_MAP`, `LEGACY_MODEL_ID_MAP`, `normalizeModelId`, and `parseOpenCodeModelId`) and the OpenCode `--format json` NDJSON stream parser (`packages/shared/src/opencode-stream/index.ts`, `createOpenCodeJsonStreamParser`).

## Execution Modes

1. **`EXECUTOR=process` (`ChildProcessExecutor`)**: Validates least-privilege provider credentials up front, writes a per-task `0600` secret JSON file (`<workspaceRoot>/.secrets-<taskId>.json`), and spawns the agent from the resolved repository root (`import.meta.url`) in its own detached process group with an explicit allowlist of host environment variables (`buildAgentEnv`, excluding host `XDG_*` paths and all secrets), `KALOS_SECRETS_FILE`, a per-task workspace under `KALOS_WORKSPACE_ROOT`, and shared `KALOS_TOOLCHAIN_DIR`. Process-mode startup sweeps leftover `.secrets-*.json` files from a prior crash. Async spawn errors unlink the secret file and settle cleanly without crashing the orchestrator. On completion, failure, cancellation, or timeout, `monitorTask` / `cleanup` terminates the process group (escalating `SIGTERM` to `SIGKILL` after a grace period), clears the timeout timer, deletes both the workspace and ephemeral secret file, and releases the execution entry.
2. **`EXECUTOR=docker` (`DockerExecutor`)**: Validates least-privilege provider credentials before creating the container, talks to the Docker daemon over `DOCKER_SOCKET` via a hand-rolled `node:http` Unix-socket client (`packages/orchestrator/src/docker/client.ts`), and injects `{ GITHUB_TOKEN, PROVIDER_ENV, OPENCODE_AUTH_EXPORT? }` into `/run/secrets/agent.json`. Each task runs in a non-root container (`USER node`, `--cap-drop ALL`, `no-new-privileges`, `PidsLimit: 256`, configurable `AGENT_MEMORY_MB` defaulting to `2048` MB). Intermediate log polls pass `until=fetchAt` so trailing logs and `PR_URL=` lines emitted in the same second are not skipped. Startup reconciliation (`reconcileOnStartup`) re-attaches surviving containers via `worker.ts`'s `trackTask` so `cancelTask` and `stopWorker` track them cleanly.

## Task Lifecycle and Stdout Protocol

Task rows transition through `pending -> running -> completed | failed | cancelled`. On startup, `packages/orchestrator/src/db/index.ts` runs an idempotent transactional SQLite migration (`settings.key = 'migration_opencode_model_ids_v1'`) that rewrites legacy bare model IDs (including retired `sonnet-4.5` to `anthropic/claude-sonnet-4-6` and `haiku-4` to `anthropic/claude-haiku-4-5`) across `settings` (`default_model_id`), `repo_settings.model_id`, and all `tasks.model_id` rows. Before dispatching, `resolveTaskModel` normalizes and validates candidates via `parseOpenCodeModelId` in precedence order: per-task `modelId`, then per-repo override (`repo_settings`), then global default (`settings.default_model_id`), then `FALLBACK_MODEL_ID` (`anthropic/claude-sonnet-5-5`).

The orchestrator and agent communicate completion through stdout: the worker scans captured stdout for the final line matching `PR_URL=<url>` (including empty `PR_URL=` sentinels, which clear earlier matches). Because every OpenCode output line is prefixed with `[opencode] ` or `[opencode:err] `, agent logs cannot spoof the sentinel. On `SIGTERM`, the agent terminates its active OpenCode process group (escalating to `SIGKILL` after 5 seconds), removes its per-task `0700` `XDG_*` scratch directory, prints `PR_URL=`, and exits with status `143` so externally terminated runs are never misrecorded as completed. If OpenCode exits `0` after emitting an NDJSON `error` event without producing working-tree changes or commits, the agent exits non-zero with the error detail.

## Toolchain Pinning

Before launching OpenCode, `installToolchain` (`packages/agent/src/runtime.ts`) inspects `.tool-versions` (exclusive priority) or `.nvmrc`, `.node-version`, `go.mod`, `composer.json`, and `package.json#packageManager`. Because `/usr/local/bin/opencode` is a self-contained native ELF executable rather than a Node script, prepending `mise` shims to `PATH` does not interfere with the OpenCode runtime while shell commands executed by OpenCode resolve the target repository's pinned tool versions. In Docker mode, the shared `kalos-mise-cache` volume (pre-seeded with Node 22/24/26 and Go 1.26) is mounted read-only at `/cache/mise:ro`; if all requested versions are already present, they are used directly, and any unseeded runtime is installed into a per-task ephemeral directory under `/tmp` whose `shims/` directory is prepended to `PATH`.

## Related

- [Security](security.md)
- [MCP and API](mcp-and-api.md)
- [Operations](operations.md)
