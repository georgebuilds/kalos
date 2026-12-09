# Kalos — Agent Guide

Kalos is an autonomous coding agent system. It accepts tasks (REST or MCP), spins up isolated execution contexts (per-task Docker container or per-task host process), runs **OpenCode in headless standalone mode** inside that context to resolve the task, and opens a pull request with the result.

## Repository layout

```
packages/
  orchestrator/   HTTP server + task queue + DB + REST + MCP server + PR review runner
  agent/          Per-task wrapper that primes mise, spawns headless OpenCode, commits, opens the PR
  shared/         Cross-package OpenCode model registry and NDJSON stream parser
```

## Stack

| Package | Orchestrator | Agent |
|---|---|---|
| Runtime | Node 26 (run via `tsx`) | Node 26 (run via `tsx`) |
| `hono` + `@hono/node-server` | HTTP server | — |
| `better-sqlite3` | Raw SQL via prepared statements | — |
| `@octokit/rest` | GitHub API (hand-rolled JWT auth) | GitHub API (PR creation) |
| `ulid` | Task ID generation | — |
| `@modelcontextprotocol/sdk` | MCP server | — |
| `opencode` (pinned native binary) | Zero-tool PR reviews (`opencode run --standalone --agent kalos-reviewer`) | Coding loop (`opencode run --standalone --format json --auto --archived --agent build`) |
| `vitest` | Tests | Tests |

Node-everywhere — no Bun, no Vercel AI SDK, no custom provider mux. OpenCode is the agent loop and PR review runner.

## Database

SQLite via `better-sqlite3` (synchronous, prepared statements). Schema is created on startup with `CREATE TABLE IF NOT EXISTS`. WAL mode is enabled on open.

**Durability note**: `PRAGMA synchronous = NORMAL` with WAL means the last committed transaction can be lost on an OS crash (but not a process crash). This is an intentional trade-off for a self-hosted orchestrator. Do not raise it to `FULL` without benchmarking write throughput; do not drop it to `OFF`.

On startup, `packages/orchestrator/src/db/index.ts` runs an idempotent transactional migration (`settings.key = 'migration_opencode_model_ids_v1'`) that rewrites legacy bare model IDs (including retired `sonnet-4.5` → `anthropic/claude-sonnet-4-6` and `haiku-4` → `anthropic/claude-haiku-4-5`) across `settings` (`default_model_id`), `repo_settings.model_id`, and all `tasks.model_id` rows.

Tables: `settings` (k/v), `tasks`, `task_logs`, `pr_reviews`, `webhook_deliveries`, `repo_settings` (per-repo model overrides). Helper functions exported from `packages/orchestrator/src/db/index.ts`:
- `insertTask`, `getTask`, `updateTask`, `getPendingTasks`, `getRunningTasks`, `getRecentTasksFiltered`
- `insertLog`, `getLogsForTask`, `getLogsForTaskSince`, `appendLogs`
- `getSetting`, `setSetting`, `getDefaultModelId`, `setDefaultModelId`
- `getRepoSettings`, `setRepoModelId`, `clearRepoSettings`, `listRepoSettings`

## Models

The model registry lives at [`packages/shared/src/models/index.ts`](packages/shared/src/models/index.ts) and is the single source of truth across packages. Each entry uses a canonical OpenCode `provider/model` identifier (`{ id, label, slug, provider, tier, providerEnvVar, current }`) with vendor-neutral capability tiers (`frontier | standard | fast`) spanning OpenCode Go (`opencode-go`), Anthropic (`anthropic`), OpenAI (`openai`), Google (`google`), and OpenCode (`opencode`). `slug` equals `id` for backward compatibility with `GET /models` clients.

APIs accept any syntactically valid `provider/model[#variant]` identifier (validated by `parseOpenCodeModelId`) and automatically normalize legacy bare IDs via `normalizeModelId` / `LEGACY_MODEL_ID_MAP`.

Resolution at task dispatch (highest precedence wins):
1. `tasks.model_id` — per-task override (POST `/tasks { modelId }`)
2. `repo_settings.model_id` — per-repo override (PUT `/repos/:owner/:repo/settings`)
3. `settings.default_model_id` — global default (set by wizard or PUT `/settings/default_model`)
4. `FALLBACK_MODEL_ID` — registry fallback (`anthropic/claude-sonnet-5-5`)

## Docker

Hand-rolled client in `packages/orchestrator/src/docker/client.ts` — communicates with the Docker daemon over the Unix socket (`DOCKER_SOCKET` env, default `/var/run/docker.sock`) using `node:http`'s `socketPath` option. No third-party Docker SDK.

## Git (agent)

Git operations in the agent use `node:child_process.spawnSync` directly — no `simple-git` or other wrapper.

## Validation

REST route handlers use plain TypeScript validation functions that throw on bad input (no Zod). The MCP server uses Zod (a transitive dependency via `@modelcontextprotocol/sdk`) only for MCP tool input schemas.

## Conventions

**Commit messages**: Start with an emoji, a space, then a terse description in the imperative, present tense. Example: `✨ add user authentication flow`

**Runtime**: Node 26 everywhere — orchestrator, agent container, CI, and Dockerfiles (`engines.node` stays `>=22` for local host compatibility). TypeScript runs via `tsx` (no compile step). Use `better-sqlite3` for DB, `node:child_process` for subprocesses, `@hono/node-server` for HTTP. Avoid Bun-isms.

## Agent loop

The agent process ([`packages/agent/src/index.ts`](packages/agent/src/index.ts)) is a thin wrapper around headless OpenCode:

1. Load required env (`TASK_ID`, `TASK_DESCRIPTION`, `REPO`, `BASE_BRANCH`, `NEW_BRANCH`, `KALOS_MODEL_ID`)
2. Load secrets via `packages/agent/src/secrets.ts` from `KALOS_SECRETS_FILE` (used by `ChildProcessExecutor` with a `0600` per-task file) or `/run/secrets/agent.json` (injected by `DockerExecutor` with `0600` `node:node` ownership) — unlinked immediately after reading — or fall back to env vars in local dev. Supports least-privilege `{ GITHUB_TOKEN, PROVIDER_ENV, OPENCODE_AUTH_EXPORT? }` and backward-compatible `{ GITHUB_TOKEN, ANTHROPIC_API_KEY }` payloads
3. Normalize and validate `KALOS_MODEL_ID` as canonical `provider/model[#variant]` via `@kalos/shared/models`
4. Clone repo, create or fetch/check out branch (using bearer auth headers), prime mise (`installToolchain`)
5. Snapshot HEAD SHA
6. Strip `GITHUB_TOKEN`, `OPENCODE_AUTH_EXPORT`, `KALOS_SECRETS_FILE`, `KALOS_OPENCODE_AUTH_FILE`, and provider API keys from `process.env`; allocate a per-task `0700` scratch directory for `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, and `XDG_CACHE_HOME`; if `OPENCODE_AUTH_EXPORT` is present, write a `0600` temp file, import it via `opencode auth import <file> --standalone`, and unlink it; spawn `opencode run --standalone --format json --auto --archived --agent build --model <id>` in its own process group with `cwd = workspace`, task prompt piped over `stdin`, stripped allowlist env with `OPENCODE_DISABLE_PROJECT_CONFIG=1`, `OPENCODE_CONFIG_PROJECT_DISABLE=1`, `OPENCODE_DISABLE_AUTOUPDATE=1`, `OPENCODE_FILEWATCHER_DISABLE=1`, explicit `OPENCODE_CONFIG_CONTENT` permission policy, and only the resolved task provider's credentials (`GITHUB_TOKEN` is never exposed to OpenCode)
7. Stream OpenCode's NDJSON events prefixed with `[opencode]` / `[opencode:err]` to stdout and extract the final assistant summary via `@kalos/shared/opencode-stream` (`createOpenCodeJsonStreamParser`)
8. Clean up the per-task `0700` `XDG_*` scratch directory in `finally` (and on `SIGTERM` before emitting `PR_URL=`). After OpenCode exits cleanly: commit any leftover uncommitted changes, compare HEAD to the snapshot, push if there are commits, open the PR with the extracted summary (falling back to `Task completed via OpenCode (<modelId>).`)
9. Print `PR_URL=<url>` (or `PR_URL=` for empty) so the orchestrator can capture it

The wrapper does **not** define any tools — OpenCode provides its own. The wrapper just frames the run.

## Cancellation

`packages/orchestrator/src/queue/worker.ts` exposes `cancelTask(taskId)`. Marks the task `cancelled` first (so monitorTask doesn't overwrite the status when the executor's `wait()` resolves with exitCode -1), then asks the executor to tear down. Pending tasks are marked `cancelled` immediately without dispatch.

Task statuses: `pending` → `running` → `completed | failed | cancelled`.

## API

### REST

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/tasks` | Create a task. Body: `{ repo, description, baseBranch?, modelId? }` → `{ id }` |
| `GET` | `/tasks` | List recent. Query: `?status=pending,running&limit=50` (status is comma-separated) |
| `GET` | `/tasks/:id` | Full task object |
| `POST` | `/tasks/:id/cancel` | Cancel pending or running task. 409 if already terminal. |
| `GET` | `/tasks/:id/logs` | SSE stream of log events |
| `GET` | `/models` | Curated multi-provider OpenCode registry entries |
| `GET` | `/settings/default_model` | Current normalized global default |
| `PUT` | `/settings/default_model` | Body: `{ modelId }` (`provider/model[#variant]` or legacy bare ID) |
| `GET` | `/repos` | All repos with overrides |
| `GET` | `/repos/:owner/:repo/settings` | Per-repo overrides |
| `PUT` | `/repos/:owner/:repo/settings` | Body: `{ modelId }` (or `{ modelId: null }` to clear) |
| `DELETE` | `/repos/:owner/:repo/settings` | Drop the row entirely |
| `POST` | `/webhooks/github` | GitHub webhook (signed) |
| `GET` | `/health` | Liveness probe |

### Webhook events

- `pull_request` (opened, synchronize) — triggers automatic PR review: fetches the PR diff via GitHub REST API and pipes PR metadata + diff (up to 200 KB) over `stdin` into a headless zero-tool `opencode run --standalone --format json --archived --agent kalos-reviewer --model <defaultModelId>` subprocess in an empty `0700` temp directory with isolated `XDG_*` paths, `"permission": { "*": "deny" }`, least-privilege provider credentials, and a 60-second negative-PID timeout.
- `check_run` (completed, conclusion: failure / timed_out / action_required) — fires when CI fails on a `kalos/task-*` branch. If the originating task has fewer than `CI_FIX_MAX_ATTEMPTS` retries, a new task is queued with the CI failure output appended to the description. The new agent checks out the existing branch and pushes a fix, preserving `task.modelId`.

GitHub App permissions:
- Contents → Read & Write
- Pull requests → Read & Write
- Metadata → Read-only
- Checks → Read-only (required for CI follow-through)

Webhook events to subscribe:
- Pull request
- Check run

## MCP Server

Kalos exposes its task management as an MCP server via Streamable HTTP (spec `2025-03-26`).

**Endpoints**:

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/mcp` | Send JSON-RPC requests (tool calls, initialization) |
| `GET` | `/mcp` | Open an SSE stream to receive server-initiated messages |
| `DELETE` | `/mcp` | Tear down a session (returns 200; stateless server ignores session ID) |

**Transport**: Stateless Streamable HTTP — each request instantiates a fresh `McpServer` and transport; no `Mcp-Session-Id` required. Server version is read from `packages/orchestrator/package.json`.
**Auth & hardening**: Same `X-Api-Key` header as the REST API (orchestrator refuses to start without `KALOS_API_KEY` unless `KALOS_ALLOW_OPEN=true`), browser `Origin` validation (allowing non-browser MCP clients with no `Origin` header and same-origin requests; rejecting cross-origin browser requests with `403`), a 64 KB request body cap (`413`), and shared per-IP rate limiting on `create_task`.

### Tools

| Tool | Inputs | Returns |
|---|---|---|
| `create_task` | `repo` (owner/repo), `description`, `baseBranch?` (default: `main`), `modelId?` | `{ id }` |
| `get_task` | `id` | Full task object |
| `list_tasks` | `limit?` (default 20, max 100), `status?` (array of `pending\|running\|completed\|failed\|cancelled`) | Array of task objects |
| `cancel_task` | `id` | `{ id, status }` — error if task not cancellable |
| `get_task_logs` | `id`, `since?` (log row ID cursor, default 0) | `{ logs: [{id, line, ts}], nextCursor }`, up to 200 lines per call |

Pass `status: ["pending", "running"]` to `list_tasks` to get "active jobs".

### MCP client config

```json
{
  "mcpServers": {
    "kalos": {
      "type": "url",
      "url": "http://localhost:3000/mcp",
      "headers": { "X-Api-Key": "your-key-here" }
    }
  }
}
```

## Environment variables

| Variable | Used by | Purpose |
|---|---|---|
| `EXECUTOR` | orchestrator | `process` (default local child process) or `docker` (ephemeral non-root container; set explicitly in Docker Compose and `deploy/setup.sh`) |
| `DATABASE_URL` | orchestrator | SQLite file path (default: `kalos.db`) |
| `PORT` | orchestrator | HTTP port (default: `3000`) |
| `DOCKER_SOCKET` | orchestrator | Docker socket path |
| `KALOS_TRUST_PROXY` | orchestrator | Trust `X-Forwarded-For` / `X-Forwarded-Proto` / `X-Forwarded-Host` behind a reverse proxy (default: `false`; when `false`, rate limiting uses the socket remote address) |
| `GITHUB_APP_ID` | orchestrator | GitHub App ID |
| `GITHUB_APP_PRIVATE_KEY` | orchestrator | GitHub App private key (PEM string) |
| `GITHUB_APP_PRIVATE_KEY_PATH` | orchestrator | Path to PEM file (alternative to above) |
| `GITHUB_INSTALLATION_ID` | orchestrator | GitHub App installation ID |
| `GITHUB_WEBHOOK_SECRET` | orchestrator | Webhook HMAC secret |
| `KALOS_API_KEY` | orchestrator | Bearer token for the Kalos REST API + MCP server (and HMAC key for dashboard session cookies). Required — orchestrator refuses to start without it (wizard auto-generates one for new installs) |
| `KALOS_ALLOW_OPEN` | orchestrator | Opt back into open auth when `KALOS_API_KEY` is unset. Localhost dev only |
| `KALOS_WORKSPACE_ROOT` | orchestrator | Per-task clone scratch dir (`EXECUTOR=process` only, default `~/.local/share/kalos/workspaces`) |
| `KALOS_TOOLCHAIN_DIR` | orchestrator | Shared mise data dir (`EXECUTOR=process` only, default `~/.local/share/kalos/mise`) |
| `KALOS_TOOLCHAIN_VOLUME` | orchestrator | Named Docker volume mounted read-only at `/cache/mise:ro` (`EXECUTOR=docker` only, default `kalos-mise-cache`) |
| `AGENT_IMAGE` | orchestrator | Docker image to run for each task |
| `AGENT_MEMORY_MB` | orchestrator | Memory limit in MB for Docker agent containers (`EXECUTOR=docker` only, default: `2048`) |
| `WORKER_POLL_INTERVAL_MS` | orchestrator | How often the worker polls for pending tasks |
| `MAX_CONCURRENT_TASKS` | orchestrator | Maximum tasks running simultaneously |
| `TASK_TIMEOUT_MS` | orchestrator | Per-task timeout before the agent is killed |
| `OPENCODE_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, `XAI_API_KEY`, `GROQ_API_KEY`, `MISTRAL_API_KEY`, `CEREBRAS_API_KEY`, `FIREWORKS_API_KEY` | orchestrator + agent | Direct provider API keys defined in `PROVIDER_ENV_MAP`. Orchestrator resolves only the active task or review provider's key and delivers it via an ephemeral `0600` secret file (`/run/secrets/agent.json` in Docker mode or `KALOS_SECRETS_FILE` in process mode) |
| `KALOS_OPENCODE_AUTH_FILE` | orchestrator | Optional path to a `0600` JSON bundle created with `opencode auth export --standalone`. Filtered per task/review to the resolved provider's `integrationID` and delivered via the ephemeral secret file |
| `KALOS_OPENCODE_BIN` | orchestrator + agent | Optional path override for the `opencode` binary (default: `opencode` on `PATH`) |
| `KALOS_OPENCODE_CONFIG_CONTENT` | orchestrator + agent | Optional inline OpenCode JSON config merged beneath Kalos's mandatory headless permission policy |
| `KALOS_OPENCODE_CONFIG_FILE` | orchestrator | Optional file path to OpenCode JSON config merged beneath Kalos's mandatory headless permission policy |
| `KALOS_SECRETS_FILE` | agent | Optional per-task ephemeral `0600` secret JSON file path read and immediately unlinked by `packages/agent` (default `/run/secrets/agent.json`) |
| `GITHUB_TOKEN` | agent | GitHub installation token (orchestrator generates per-task; delivered via the ephemeral secret file and stripped before OpenCode starts) |
| `REPO` | agent | Repository in `owner/name` format |
| `BASE_BRANCH` | agent | Branch to fork from |
| `NEW_BRANCH` | agent | Branch the agent commits to |
| `TASK_ID` | agent | Task ID for logging |
| `TASK_DESCRIPTION` | agent | Issue/task text piped over `stdin` to `opencode run` |
| `KALOS_MODEL_ID` | agent | Canonical OpenCode `provider/model[#variant]` identifier passed to `opencode run --model` |
| `AGENT_WORKSPACE` | agent | Working directory (per-task path on process executor, `/workspace` in docker) |
| `MISE_DATA_DIR` | agent | Shared mise install cache (set by orchestrator on `EXECUTOR=process`) |
| `CI_FIX_MAX_ATTEMPTS` | orchestrator | Max CI fix retry loops per task (default 3, 0 = disabled) |
| `CHECKOUT_EXISTING_BRANCH` | agent | If 1, check out an existing remote branch instead of creating one |
| `FORCE_PUSH` | agent | If 1, push with --force-with-lease |

The default model is **not** an env var — it lives in `settings.default_model_id` in the kalos database. Set it via the wizard (first run) or `PUT /settings/default_model`.

## Toolchain resolution (mise)

Before OpenCode starts, `installToolchain` (in `packages/agent/src/runtime.ts`) reads the cloned workspace's `.tool-versions` (priority) or `.nvmrc` / `.node-version` / `go.mod` / `composer.json` / `package.json#packageManager`, and runs `mise install` with the resolved set. Because `/usr/local/bin/opencode` is a compiled native ELF executable rather than a Node script, prepending mise's shims to `PATH` does not interfere with OpenCode while shell commands executed by OpenCode resolve the pinned project versions.

**Cache locations:**

| Executor | Cache mechanism | Set by |
|---|---|---|
| `process` | host directory at `KALOS_TOOLCHAIN_DIR` (default `~/.local/share/kalos/mise`) | `MISE_DATA_DIR` env var on `spawn` |
| `docker` | named Docker volume `KALOS_TOOLCHAIN_VOLUME` (default `kalos-mise-cache`) bound read-only to `/cache/mise:ro` | `MISE_DATA_DIR=/cache/mise` env var, set in the container |

Both Dockerfiles (`packages/orchestrator/Dockerfile` and `packages/agent/Dockerfile`, based on `node:26-slim`, running as non-root `USER node`) install a pinned, checksum-verified `opencode` (`v2.4.5`) release binary and set `OPENCODE_DISABLE_*` defaults. The agent image additionally installs system `ripgrep` and pinned, checksum-verified `mise`, pre-seeding node 22/24/26 and go 1.26 into `/cache/mise`. On the first task ever, Docker's volume init copies the mise seeds into the named volume. Subsequent tasks mount the volume read-only (`/cache/mise:ro`) to prevent cross-task shim poisoning; if a project requests an unseeded runtime (e.g. PHP), `installToolchain` installs it into a per-task ephemeral directory under `/tmp` and prepends its shims to `PATH`. Build deps (`build-essential`, `libssl-dev`, `libonig-dev`, etc.) are in the image so any mise-supported language compiles cleanly.

Mise is optional in the process executor. If `mise` is not on PATH, `installToolchain` and `commandArgs` degrade gracefully and the agent runs against whatever interpreters the host already has. Tests rely on this fallback (`_setMiseAvailability(false)` in `runtime.test.ts`).

## Agent stdout protocol

The agent communicates its result to the orchestrator via a line printed to stdout:

```
PR_URL=https://github.com/owner/repo/pull/123
```

The orchestrator scans the captured stdout for the **last** line matching `PR_URL=<url>` and records it as the task result. The URL must be a valid `github.com/…/pull/<n>` URL with no trailing content. Because every OpenCode output line is prefixed with `[opencode] ` or `[opencode:err] `, agent logs cannot spoof the sentinel. If no valid line is found the task completes without a recorded PR URL.

On `SIGTERM` (timeout or cancellation) the agent terminates its OpenCode process group, removes its per-task `0700` `XDG_*` scratch directory, and emits `PR_URL=` (empty) so the orchestrator still gets a terminal signal rather than hanging.

## Tests

Run `npm test` (vitest) from the repo root. Highlights:

- `packages/orchestrator/src/queue/worker.smoke.test.ts` — end-to-end smoke covering the full POST → dispatch → executor → status writeback path with a stubbed executor (no real opencode / git / github calls)
- `packages/orchestrator/src/db/index.test.ts` — real in-memory SQLite, covers schema, helpers, and `migration_opencode_model_ids_v1`
- `packages/orchestrator/src/credentials.test.ts` — least-privilege provider credential resolution and `opencode auth export` filtering
- `packages/orchestrator/src/routes/*.test.ts` — Hono routers with stubbed db / worker
- `packages/agent/src/opencode.test.ts` — `stdin` prompt piping, NDJSON summary parsing, `XDG_*` isolation, secret stripping, and `SIGTERM` process-group cleanup
- `packages/agent/src/git.test.ts` — real `git` against a tmp dir
- `packages/agent/src/runtime.test.ts` — toolchain detection

## Git worktrees

Spin up or clean a linked git worktree from the repository root:

- `npm run tree:bootstrap` — hydrates `node_modules` (cloning from the primary checkout when `package-lock.json` matches and workspace links + `better-sqlite3` verify cleanly, otherwise running `npm ci --prefer-offline --no-audit --no-fund` against the shared npm cache). Safe to re-run; skips reinstall when already hydrated for the current lockfile and Node ABI.
- `npm run tree:teardown` — removes worktree-local `node_modules/`, `coverage/`, `dist/`, `*.tsbuildinfo`, and SQLite `*.db*` files while preserving shared npm caches and `.env` / `kalos.pem`.

## Knowledge Bundle Map

Repository documentation lives in the OKF v0.3 knowledge bundle at [docs/knowledge/index.md](docs/knowledge/index.md). Update the relevant concept files in the same pull request whenever architecture, security, API, or operational details change, and validate with `knp --root docs/knowledge validate --strict --check-links-from AGENTS.md`.

- [Bundle Index](docs/knowledge/index.md)
- [Activity Log](docs/knowledge/log.md)
- [Architecture](docs/knowledge/architecture.md)
- [Security](docs/knowledge/security.md)
- [MCP and API](docs/knowledge/mcp-and-api.md)
- [Operations](docs/knowledge/operations.md)
