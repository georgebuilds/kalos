---
type: "operations"
title: "Operations"
tags: ["operations", "docker", "deployment", "ci", "worktrees"]
status: "stable"
generated:
  by: "human:george"
  at: "2026-12-07T00:00:00Z"
---

# Operations

`kalos` supports two self-hosting modes: local/PaaS host execution (`EXECUTOR=process`) and containerized Docker execution (`EXECUTOR=docker`).

## Docker Deployment

Both `docker-compose.yml` (local build) and `deploy/docker-compose.yml` (published GHCR images) set `EXECUTOR=docker` and pass `AGENT_MEMORY_MB` (default `2048`). The interactive provisioning script `deploy/setup.sh` writes `EXECUTOR=docker` into `.env` (`0600`), detects the host Docker socket GID into `DOCKER_GID`, sets `0600` ownership on `kalos.pem` and optional `opencode-auth.json` to `1000:1000` (matching container `USER node`) when run as root, generates `KALOS_API_KEY` if left blank, pulls the published images, starts the stack from the repository root as the Compose project directory, and configures the chosen provider's default model via `PUT /settings/default_model` once `/health` is ready. When the auth-export provider is selected, setup generates `deploy/docker-compose.auth.yml` so the bundle is mounted without a manual edit.

- **Non-root Docker socket access**: The orchestrator image runs as `USER node`; Compose adds the host Docker socket GID through `group_add`, populated by `deploy/setup.sh` or the `DOCKER_GID` Makefile detection. If the socket lives outside `/var/run/docker.sock`, set `DOCKER_GID` explicitly.
- **Persistent state**: Mount `kalos-data` at `/app/packages/orchestrator/data` (owned by `node:node` in the image) for `kalos.db`, mount `./kalos.pem` read-only at `/app/kalos.pem:ro`, and optionally mount a `0600` `./opencode-auth.json` bundle read-only at `/app/opencode-auth.json:ro` when using `KALOS_OPENCODE_AUTH_FILE`. Invoke the production Compose file with `--project-directory .` (as setup and `make deploy` do) so these root-relative paths and `.env` resolve from the repository root.
- **Container images and GHCR tags**: Both `packages/orchestrator/Dockerfile` and `packages/agent/Dockerfile` build on `node:26-slim` and install the pinned, SHA-256-verified `opencode` `v2.4.5` release binary for `amd64` and `arm64` with `OPENCODE_DISABLE_*` defaults (`packages/orchestrator/Dockerfile` uses `npm ci --ignore-scripts` so `better-sqlite3@13` uses its bundled N-API prebuilds without a native C++ toolchain in the slim image, while `packages/agent/Dockerfile` additionally bundles system `ripgrep` and pinned, SHA-256-verified `mise`). `.github/workflows/publish.yml` builds multi-arch (`linux/amd64`, `linux/arm64`) images for `ghcr.io/georgebuilds/kalos-orchestrator` and `ghcr.io/georgebuilds/kalos-agent` on pushes to `main` (`latest`, `sha-<short>`) and `v*` git tags (`{{version}}`, `{{major}}.{{minor}}`, `latest`, `sha-<short>`), using top-level `permissions: {}` with job-scoped `packages: write` and `contents: read`.
- **Startup `.env` loading and readiness checks**: On startup, `packages/orchestrator/src/load-env.ts` loads repo-root `.env` via `process.loadEnvFile()` when present (without overriding existing environment variables). `ensureSetupReady` (`packages/orchestrator/src/startup.ts`) runs the interactive wizard only in a TTY; on non-TTY boots (Docker Compose, PaaS) it marks setup complete automatically when required environment variables are set or exits with an actionable list of missing variables. `packages/orchestrator/src/index.ts` then checks `isMiseAvailable()` in process mode and `isOpenCodeAvailable()` whenever `EXECUTOR=process` or `GITHUB_WEBHOOK_SECRET` is configured, warning clearly if either binary is missing. The interactive wizard writes `.env` and `kalos.pem` with `0600` permissions.

## Key Configuration

| Variable | Default | Notes |
|---|---|---|
| `EXECUTOR` | `process` | Set to `docker` in container deployments. |
| `AGENT_MEMORY_MB` | `2048` | Positive integer memory cap in MB for Docker agent containers. |
| `KALOS_API_KEY` | required | Refuses to boot without it unless `KALOS_ALLOW_OPEN=true`. |
| `KALOS_TRUST_PROXY` | `false` | Enables `X-Forwarded-For`, `X-Forwarded-Proto`, `X-Forwarded-Host`, and `Secure` dashboard cookies behind TLS proxies. |
| `KALOS_TOOLCHAIN_VOLUME` | `kalos-mise-cache` | Named Docker volume mounted at `/cache/mise:ro`. |
| `KALOS_OPENCODE_BIN` | `opencode` | Optional path override for the `opencode` binary invoked by the orchestrator and agent. |
| `KALOS_OPENCODE_AUTH_FILE` | unset | Optional path to a `0600` `opencode auth export --standalone` JSON bundle; filtered per task/review to the resolved provider's `integrationID`. |
| `KALOS_OPENCODE_CONFIG_CONTENT` | unset | Optional inline OpenCode JSON config merged beneath Kalos's mandatory headless permission policy. |
| `KALOS_OPENCODE_CONFIG_FILE` | unset | Optional file path to OpenCode JSON config merged beneath Kalos's mandatory headless permission policy. |
| `KALOS_SECRETS_FILE` | `/run/secrets/agent.json` | Optional per-task ephemeral secret JSON file path read and immediately unlinked by `packages/agent`. |
| `CI_FIX_MAX_ATTEMPTS` | `3` | Set to `0` to disable automatic CI failure retries. |

## Verification, CI, and Git Worktrees

- **Local checks**: Run `npm run typecheck`, `npm run format:check`, `npm test`, and `knp --root docs/knowledge validate --strict --check-links-from AGENTS.md`.
- **CI workflow**: `.github/workflows/ci.yml` runs `Typecheck`, `Format`, `Test` (with Codecov upload), and `Knowledge` (`knp validate --strict`) on Node 26 for pushes and pull requests to `main`.
- **GitHub Pages**: `.github/workflows/pages.yml` deploys static site assets from `./landing` whenever files under `landing/**` change on `main`.
- **Dependabot**: `.github/dependabot.yml` tracks grouped weekly updates for `npm`, `github-actions`, and `docker` (`/packages/agent` and `/packages/orchestrator`).
- **Git worktrees**: Use `npm run tree:bootstrap` to hydrate `node_modules` and `npm run tree:teardown` to clean worktree-local build and SQLite artifacts.

## Related

- [Architecture](architecture.md)
- [Security](security.md)
- [MCP and API](mcp-and-api.md)
