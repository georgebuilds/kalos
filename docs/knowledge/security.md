---
type: "security"
title: "Security"
tags: ["security", "secrets", "docker", "auth", "mcp"]
status: "stable"
generated:
  by: "human:george"
  at: "2026-12-07T00:00:00Z"
---

# Security

`kalos` enforces defense-in-depth across API authentication, secret delivery, container isolation, and webhook handling.

## API, Dashboard, and MCP Authentication

- **Fail-closed API key**: The orchestrator refuses to boot unless `KALOS_API_KEY` is configured (or `KALOS_ALLOW_OPEN=true` is explicitly set for trusted localhost development). All REST and `/mcp` requests verify `X-Api-Key` with SHA-256 pre-hashed `timingSafeEqual` (`safeEqual` in `packages/orchestrator/src/auth.ts`).
- **HMAC dashboard cookies**: Browser logins via `GET /?key=...` mint an expiring HMAC-SHA256 session token (`<expiresAt>.<hex-mac>`) derived from `KALOS_API_KEY`, set `HttpOnly; SameSite=Strict`, and add `Secure` when served over HTTPS or behind `KALOS_TRUST_PROXY=true` (unless `X-Forwarded-Proto` is `http`). The raw `KALOS_API_KEY` is never stored in cookies and is rejected if presented in `kalos_session`.
- **Hardened `/mcp` endpoint**: Each HTTP request constructs a fresh stateless `McpServer` and transport (avoiding cross-request transport races), validates browser `Origin` headers (allowing non-browser MCP clients with no `Origin` header and same-origin requests while rejecting cross-origin requests with `403`), enforces a 64 KB request body cap (`413`) on both `Content-Length` and streaming bodies, and applies shared per-IP rate limiting to `create_task`.
- **Rate limiting**: REST `POST /tasks` and MCP `create_task` share a bounded in-memory sliding-window limiter (20 creations per client IP per minute, max 10,000 tracked buckets). When `KALOS_TRUST_PROXY=false`, client keys come from the socket `remoteAddress` rather than collapsing all callers into a single bucket; `X-Forwarded-For` is trusted only when `KALOS_TRUST_PROXY=true`.

## Secret Isolation and Container Hardening

- **Non-root containers**: Both `packages/orchestrator/Dockerfile` and `packages/agent/Dockerfile` run as `USER node` (UID/GID 1000), install locked dependencies with `npm ci`, bundle the pinned, SHA-256-verified `opencode` (`v2.4.5`) release binary for `amd64` and `arm64`, and set `OPENCODE_DISABLE_AUTOUPDATE=1`, `OPENCODE_DISABLE_PROJECT_CONFIG=1`, `OPENCODE_CONFIG_PROJECT_DISABLE=1`, and `OPENCODE_FILEWATCHER_DISABLE=1` by default. The agent image additionally installs pinned, SHA-256-verified `mise` (`v2026.12.5`) and system `ripgrep`.
- **Least-privilege ephemeral secret files**: Neither `DockerExecutor` nor `ChildProcessExecutor` places `GITHUB_TOKEN`, provider API keys, or `OPENCODE_AUTH_EXPORT` into agent process `Env`. Before starting a task, the orchestrator resolves credentials strictly for the task's resolved model provider (filtering any `KALOS_OPENCODE_AUTH_FILE` down to that provider's `integrationID` entries and excluding unrelated provider keys). `DockerExecutor` streams `{ GITHUB_TOKEN, PROVIDER_ENV, OPENCODE_AUTH_EXPORT? }` as an in-memory POSIX ustar tar archive into `/run/secrets/agent.json` (`0600`, `node:node`) before `startContainer` (removing the container if injection or start fails). `ChildProcessExecutor` writes the same payload to a `0600` `<workspaceRoot>/.secrets-<taskId>.json` file, passes `KALOS_SECRETS_FILE`, and deletes the file on spawn error, process exit, and `cleanup()`; a process-mode startup sweep also removes leftover secret files from an orchestrator crash. The agent reads and immediately unlinks the secret file at startup.
- **Process-mode environment allowlist**: `ChildProcessExecutor` forwards only an explicit allowlist of non-sensitive host environment variables (`PATH`, `HOME`, locale, proxy, CA cert paths), excluding `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, and `XDG_DATA_HOME` so host `opencode.db` and `opencode.jsonc` are never exposed, as well as excluding `KALOS_API_KEY`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_APP_PRIVATE_KEY`, and provider API keys.
- **OpenCode subprocess scoping and untrusted-repo hardening**: Before spawning `opencode`, the agent deletes `GITHUB_TOKEN`, `OPENCODE_AUTH_EXPORT`, `KALOS_SECRETS_FILE`, `KALOS_OPENCODE_AUTH_FILE`, and provider API keys from its own `process.env`, builds a minimal allowlisted environment with isolated per-task `0700` `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, and `XDG_CACHE_HOME` subdirectories (cleaned up in `finally` and on `SIGTERM` before emitting `PR_URL=`), and enforces `OPENCODE_DISABLE_PROJECT_CONFIG=1`, `OPENCODE_CONFIG_PROJECT_DISABLE=1`, `OPENCODE_DISABLE_AUTOUPDATE=1`, `OPENCODE_FILEWATCHER_DISABLE=1`, and an explicit `OPENCODE_CONFIG_CONTENT` permission policy applied to both top-level `permission` and `agent.build.permission` (allowing `*`, denying `question`, `doom_loop`, and `browser`, and restricting `external_directory` to `tmpdir` and `MISE_DATA_DIR`). Automated PR reviews (`packages/orchestrator/src/github/review.ts`) run `opencode run --standalone --format json --archived --agent kalos-reviewer` in an empty ephemeral `0700` directory with isolated `XDG_*` subdirectories, `OPENCODE_DISABLE_*` lockdown flags, `"permission": { "*": "deny" }` globally and on `kalos-reviewer`, PR diffs piped via `stdin`, least-privilege provider credentials, and a 60-second timeout with negative-PID `SIGTERM` to `SIGKILL` cleanup. When `OPENCODE_AUTH_EXPORT` is provided, it is written to a `0600` file inside the isolated scratch directory, imported via `opencode auth import <file> --standalone`, and unlinked before `opencode run` starts. `GITHUB_TOKEN` is never exposed to OpenCode.
- **Read-only shared toolchain volume**: `DockerExecutor` mounts `KALOS_TOOLCHAIN_VOLUME` at `/cache/mise:ro` so a compromised task cannot overwrite shared shims for future tasks.
- **Authenticated private-repo git and PR diffs**: Git fetches and pushes pass a transient `http.extraheader` through the `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_0`/`GIT_CONFIG_VALUE_0` environment variables, so the token is never persisted in `.git/config` and never appears in the process argument list, including when fetching an existing branch during CI fix retries. Automated PR reviews fetch diffs from the GitHub REST API (`https://api.github.com/repos/{owner}/{repo}/pulls/{number}` with `Accept: application/vnd.github.v3.diff` and Bearer token) rather than public web `.diff` URLs.

## Webhook Verification

`POST /webhooks/github` validates `X-Hub-Signature-256` with HMAC-SHA256 against `GITHUB_WEBHOOK_SECRET`, deduplicates redeliveries by `X-GitHub-Delivery` in SQLite (`webhook_deliveries`) only after signature verification passes, validates required `pull_request` (`head.sha`, `head.ref`, `base.ref`) and `check_run` fields, and scopes CI-fix branch lookups strictly by `(repo, branch)` while skipping `cancelled` tasks.

## Related

- [Architecture](architecture.md)
- [MCP and API](mcp-and-api.md)
- [Operations](operations.md)
