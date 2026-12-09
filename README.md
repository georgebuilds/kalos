# Kalos

[![codecov](https://codecov.io/gh/georgebuilds/kalos/graph/badge.svg?branch=main)](https://codecov.io/gh/georgebuilds/kalos)

Kalos is an open-source, self-hosted coding agent orchestrator. You give it a task via REST API or MCP, it spins up OpenCode headless against the target repo (clone → branch → write code → commit → open PR), and hands you back a pull request URL. Optionally, it can also review PRs and retry failed CI automatically.

---

## How it works

1. You `POST /tasks` with a repo and a description of what you want done
2. Kalos queues the task and dispatches an agent when a slot is free
3. The agent clones the repo, primes mise, runs `opencode run --standalone --format json --auto --archived --agent build --model <id>` headless (piping the task prompt over `stdin`), then commits, pushes, and opens a PR
4. Task status and logs are available via REST + SSE in real time
5. Optionally: Kalos reviews the PR via webhook using headless zero-tool OpenCode, and re-queues a fix task if CI fails

---

## Stack

- **Runtime:** Node 26 everywhere — orchestrator, agent, Dockerfiles (`engines.node: >=22` for local host compatibility). TypeScript runs via `tsx` (no compile step).
- **HTTP:** Hono on `@hono/node-server`
- **Database:** `better-sqlite3` — raw SQL, WAL mode, no ORM
- **Agent loop:** [OpenCode](https://opencode.ai) in headless standalone mode (`opencode run --standalone --format json --auto --archived`) for both coding tasks and zero-tool PR reviews. Multi-provider (OpenCode Go, Anthropic, OpenAI, Google, OpenRouter, DeepSeek, and more).
- **Models:** curated multi-provider registry in [`packages/shared/src/models/index.ts`](packages/shared/src/models/index.ts) using canonical `provider/model[#variant]` identifiers across `frontier`, `standard`, and `fast` tiers (with automatic normalization of legacy bare IDs).
- **GitHub:** `@octokit/rest`, GitHub App auth via hand-rolled JWT
- **Docker:** hand-rolled Unix socket client over `node:http` — used only when `EXECUTOR=docker`
- **MCP:** Streamable HTTP server exposing task management tools to MCP clients (OpenCode, desktop clients, CLI tools)
- **Tests:** vitest
- **Monorepo:** npm workspaces — `packages/orchestrator`, `packages/agent`, `packages/shared`

---

## Self-hosting

There are two deployment paths. Both require a GitHub App and credentials for at least one OpenCode provider (a direct provider API key such as `ANTHROPIC_API_KEY`, `OPENCODE_API_KEY`, `OPENAI_API_KEY`, or `GOOGLE_GENERATIVE_AI_API_KEY`, or an `opencode auth export --standalone` JSON bundle). The difference is how agent tasks are executed.

| | PaaS | VPS + Docker |
|---|---|---|
| `EXECUTOR` | `process` (default) | `docker` |
| Docker required | No | Yes |
| Deploy to | Railway, Fly, Render, etc. | Any Linux VPS |
| Isolation | OS process | Docker container |
| On orchestrator restart | Running tasks fail | Running tasks re-attach |

### Step 0 — Create a GitHub App (required for both paths)

Go to **GitHub → Settings → Developer settings → GitHub Apps → New GitHub App** and configure:

- **Homepage URL:** anything (e.g. `http://localhost`)
- **Webhook URL:** your deployment URL + `/webhooks/github` (e.g. `https://kalos.example.com/webhooks/github`) — required only for PR review and CI fix features

**Permissions:**

| Permission | Level | Required for |
|---|---|---|
| Contents | Read & Write | clone, branch, commit, push |
| Pull requests | Read & Write | open and review PRs |
| Metadata | Read-only | repo access |
| Checks | Read-only | CI follow-through |

**Subscribe to events** (only needed for PR review / CI fix):
- Pull request
- Check run

After saving: generate a **private key** (downloads as a `.pem` file), then **install the app** on your account or org. Note the **App ID** (shown on the app settings page) and the **Installation ID** (the number at the end of the install URL: `github.com/settings/installations/XXXXXXX`).

---

### Path A — PaaS deployment (no Docker, recommended for individuals)

`EXECUTOR=process` runs the agent as a child Node process on the same machine as the orchestrator. No Docker daemon needed, so you can deploy to any platform that runs a persistent Node process.

**Works on:** Railway, Fly.io, Render, any VPS, your laptop.

**Requirements:**
- Node 26 on the host (`>=22` supported). (The orchestrator and agent both run as Node processes; in process mode the agent shares the orchestrator's host.)
- Persistent disk for the SQLite database (`DATABASE_URL`). Most PaaS platforms offer this as a volume.
- [OpenCode](https://opencode.ai) on `PATH` (or pointed to via `KALOS_OPENCODE_BIN`). The agent shells out to `opencode` for every task, and the orchestrator uses it for automated PR reviews.
- Recommended: install [mise](https://mise.jdx.dev) on the host (`curl https://mise.run | sh`). The agent reads the target repo's `.tool-versions` / `.nvmrc` / `go.mod` / `composer.json` and uses mise to provide the right node/go/php version when running tests. Without mise the agent falls back to whatever interpreters are already on PATH. Cache lives at `KALOS_TOOLCHAIN_DIR` (default `~/.local/share/kalos/mise`) and is shared across tasks.

> Process mode means the host carries the full agent toolchain (node, mise, opencode, build-essential for any compiled languages) plus per-task workspace disk. Docker mode keeps the orchestrator host slim — the heavy stuff lives inside the per-task container instead.

#### 1. Clone the repo

```bash
git clone https://github.com/georgebuilds/kalos
cd kalos
npm install
```

#### 2. Run the wizard

```bash
npm run dev:orchestrator
```

The first run drops you into an interactive setup wizard that prompts for your AI provider (OpenCode / OpenCode Go, Anthropic, OpenAI, Google Gemini, OpenRouter, or an `opencode auth export --standalone` file), validates credentials live via `opencode models --standalone`, lets you choose a default model, configures your GitHub App, and writes the result to `.env` + the kalos database. Re-run the orchestrator after the wizard completes.

If you'd rather skip the wizard, set `setup_complete=true` in the `settings` table and provide these env vars manually:

```env
EXECUTOR=process

# Provide the API key for your active model's provider (or KALOS_OPENCODE_AUTH_FILE)
ANTHROPIC_API_KEY=sk-ant-...
# OPENCODE_API_KEY=...
# OPENAI_API_KEY=...
# GOOGLE_GENERATIVE_AI_API_KEY=...
# KALOS_OPENCODE_AUTH_FILE=opencode-auth.json

GITHUB_APP_ID=
GITHUB_APP_PRIVATE_KEY_PATH=kalos.pem   # path to the .pem file you downloaded
GITHUB_INSTALLATION_ID=

KALOS_API_KEY=...                       # required — generate with: openssl rand -hex 32
KALOS_TRUST_PROXY=true                  # set this if running behind a reverse proxy
```

**`KALOS_API_KEY` is required.** The orchestrator refuses to start without it (the wizard auto-generates one for new installs). Set `KALOS_ALLOW_OPEN=true` to opt back into open auth — intended for trusted localhost dev only; do not set in production.

#### 3. Verify

```bash
curl http://localhost:3000/health
```

You should get `{"ok":true}`.

**Security note:** with `EXECUTOR=process` the agent shares the orchestrator's OS user and filesystem. Only run tasks from repos and users you trust.

---

### Path B — VPS with Docker

`EXECUTOR=docker` runs each agent inside an isolated non-root Docker container (2048 MB default RAM cap configurable via `AGENT_MEMORY_MB`, `--cap-drop ALL`, `no-new-privileges`). Use this for team deployments or when you want stronger isolation.

**Requires:** a Linux VPS with Docker daemon, and the `kalos-agent` image built or pulled. Both the orchestrator and agent images include a pinned, checksum-verified `opencode` release binary (`v2.4.5`) and Node 26; the agent image also includes `ripgrep` and pinned, checksum-verified `mise`.

Pre-built images are published to GHCR at `ghcr.io/georgebuilds/kalos-orchestrator:latest` and `ghcr.io/georgebuilds/kalos-agent:latest` (plus semver tags on `v*` releases).

The agent image ships with [mise](https://mise.jdx.dev) and pre-seeded copies of node 22/24/26 and go 1.26. A named Docker volume (`KALOS_TOOLCHAIN_VOLUME`, default `kalos-mise-cache`) is mounted read-only at `/cache/mise:ro` so a compromised task cannot poison shared shims for subsequent tasks. If a task requests an unseeded runtime (such as PHP), `runtime.ts` installs it into a per-task ephemeral directory inside the container.

**Minimum spec:** 1 vCPU / 1 GB RAM / 25 GB disk (a $7/mo Hetzner or DigitalOcean box works fine).

#### 1. Provision the server

SSH into a fresh Ubuntu 24.04 server and run:

```bash
curl -fsSL https://get.docker.com | sh && \
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile && \
  echo '/swapfile none swap sw 0 0' >> /etc/fstab && \
  git clone https://github.com/georgebuilds/kalos.git /opt/kalos && \
  chmod +x /opt/kalos/deploy/setup.sh
```

#### 2. Upload your PEM

From your local machine:

```bash
scp ~/Downloads/your-app.pem root@YOUR_SERVER_IP:/opt/kalos/kalos.pem
```

#### 3. Run the setup script

```bash
bash /opt/kalos/deploy/setup.sh
```

The script walks you through provider credentials (API key or `KALOS_OPENCODE_AUTH_FILE` mount) and every environment variable interactively, pulls the published images, starts the stack, and configures Docker socket group access from the host socket. Takes about two minutes.

#### 4. Verify

```bash
curl http://localhost:3000/health
```

**Day-to-day commands** (run from `/opt/kalos`):

```bash
make deploy    # pull the latest image and restart
make logs-prod # tail live logs
```

---

## Local development

```bash
git clone https://github.com/georgebuilds/kalos
cd kalos
npm install
npm run dev:orchestrator
```

The first invocation runs the setup wizard. After that, `npm run dev:orchestrator` reloads on file changes via `tsx watch`.

Docker is not required for local development — `EXECUTOR=process` is the default.

If you want to test the Docker executor locally:

```bash
make agent-image      # builds kalos-agent:latest
EXECUTOR=docker npm run dev:orchestrator
```

---

## Dashboard

Visit `http://localhost:3000/` in a browser for a live read-only view of recent tasks, provider-aware env-var health checks, and the active default model. Same `X-Api-Key` (passed via `?key=` on the URL or the `X-Api-Key` header) — gated by the same auth as the REST API.

---

## REST API

All endpoints require the `X-Api-Key` header. (The orchestrator refuses to start without `KALOS_API_KEY`; the only way to run open is to explicitly set `KALOS_ALLOW_OPEN=true`.)

### Create a task

```http
POST /tasks
Content-Type: application/json
X-Api-Key: your-api-key

{
  "repo": "owner/repo",
  "description": "Add input validation to the login form",
  "baseBranch": "main",                        // optional, defaults to "main"
  "modelId": "opencode-go/deepseek-v4.1-flash" // optional; defaults to repo override → global default
}
```

Response:

```json
{ "id": "01HXYZ..." }
```

### List recent tasks

```http
GET /tasks
GET /tasks?status=pending,running        // filter — comma-separated
GET /tasks?status=running&limit=50
```

### Get a task

```http
GET /tasks/:id
```

Task statuses: `pending` → `running` → `completed` | `failed` | `cancelled`.

Completed tasks include a `prUrl` field with the pull request URL.

### Cancel a task

```http
POST /tasks/:id/cancel
```

Cancels a pending or running task. Returns 409 if the task is already in a terminal state.

### Stream task logs

```http
GET /tasks/:id/logs
```

Returns a Server-Sent Events stream. Each event is a JSON object with `line` and `ts`. A final `event: done` is emitted when the task finishes.

```bash
curl -N -H "X-Api-Key: your-key" http://localhost:3000/tasks/01HXYZ.../logs
```

### Models & defaults

```http
GET    /models                           # list curated multi-provider OpenCode registry entries
GET    /settings/default_model
PUT    /settings/default_model           # body: { "modelId": "anthropic/claude-sonnet-5-5" }
GET    /repos/:owner/:repo/settings      # per-repo override
PUT    /repos/:owner/:repo/settings      # body: { "modelId": "opencode-go/deepseek-v4.1-flash" } or { "modelId": null }
DELETE /repos/:owner/:repo/settings
```

Any syntactically valid OpenCode `provider/model[#variant]` identifier is accepted (legacy bare IDs such as `sonnet-4.6` are normalized automatically). Model precedence at dispatch: per-task `modelId` → per-repo override → global default → registry fallback (`anthropic/claude-sonnet-5-5`).

### GitHub webhook

```http
POST /webhooks/github
```

Handles `pull_request` events (triggers automatic zero-tool OpenCode PR review) and `check_run` events (triggers CI fix retry). Requires `GITHUB_WEBHOOK_SECRET`.

---

## MCP server

Kalos exposes its task management as an MCP server via Streamable HTTP at `/mcp`. Tools: `create_task`, `get_task`, `list_tasks` (with optional `status` filter), `cancel_task`, `get_task_logs`. See [AGENTS.md](./AGENTS.md) for the full schema and an MCP client config snippet.

---

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `EXECUTOR` | `process` | `process` — agent runs as a child process; `docker` — agent runs in a container |
| `PORT` | `3000` | HTTP port |
| `DATABASE_URL` | `kalos.db` | SQLite file path (must be on persistent storage in PaaS deployments) |
| `KALOS_API_KEY` | — | Bearer token for the REST API + MCP server. **Required** — orchestrator refuses to start without it (wizard auto-generates one) |
| `KALOS_ALLOW_OPEN` | `false` | Opt back into open auth when `KALOS_API_KEY` is unset. Localhost dev only — do not set in production |
| `KALOS_TRUST_PROXY` | `false` | Trust `X-Forwarded-For` for rate limiting — set to `true` behind a reverse proxy |
| `MAX_CONCURRENT_TASKS` | `1` | Max agents running simultaneously |
| `WORKER_POLL_INTERVAL_MS` | `2000` | How often the worker checks for pending tasks |
| `TASK_TIMEOUT_MS` | `600000` | Per-task timeout in ms |
| `CI_FIX_MAX_ATTEMPTS` | `3` | Max CI fix retries per task. Set to `0` to disable |
| `OPENCODE_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, `XAI_API_KEY`, `GROQ_API_KEY`, `MISTRAL_API_KEY`, `CEREBRAS_API_KEY`, `FIREWORKS_API_KEY` | — | Direct provider API keys. Set the key matching your active model's provider; only the resolved task provider's credential is injected per run |
| `KALOS_OPENCODE_AUTH_FILE` | — | Optional path to a `0600` JSON bundle created with `opencode auth export --standalone` (enables OpenCode Go and OAuth/subscription integrations in Docker and process modes) |
| `KALOS_OPENCODE_BIN` | `opencode` | Optional path override for the `opencode` binary |
| `KALOS_OPENCODE_CONFIG_CONTENT` | — | Optional inline OpenCode JSON config merged beneath Kalos's mandatory headless permission policy |
| `KALOS_OPENCODE_CONFIG_FILE` | — | Optional file path to OpenCode JSON config merged beneath Kalos's mandatory headless permission policy |
| `GITHUB_APP_ID` | — | GitHub App ID |
| `GITHUB_APP_PRIVATE_KEY_PATH` | `kalos.pem` | Path to the GitHub App private key PEM file |
| `GITHUB_APP_PRIVATE_KEY` | — | Inline PEM string (alternative to path) |
| `GITHUB_INSTALLATION_ID` | — | GitHub App installation ID |
| `GITHUB_WEBHOOK_SECRET` | — | HMAC secret for validating GitHub webhook payloads |
| `KALOS_WORKSPACE_ROOT` | `~/.local/share/kalos/workspaces` | Per-task clone scratch (`EXECUTOR=process` only) |
| `KALOS_TOOLCHAIN_DIR` | `~/.local/share/kalos/mise` | Shared mise data dir for cached runtimes (`EXECUTOR=process` only) |
| `DOCKER_SOCKET` | `/var/run/docker.sock` | Docker daemon socket (`EXECUTOR=docker` only) |
| `AGENT_IMAGE` | `kalos-agent:latest` | Docker image for agent containers (`EXECUTOR=docker` only) |
| `AGENT_MEMORY_MB` | `2048` | Memory limit in MB for agent containers (`EXECUTOR=docker` only) |
| `KALOS_TOOLCHAIN_VOLUME` | `kalos-mise-cache` | Docker named volume mounted read-only at `/cache/mise:ro` (`EXECUTOR=docker` only) |

The default model lives in the kalos database (`settings.default_model_id`), set by the wizard or via `PUT /settings/default_model`.

---

## Concurrency

Kalos defaults to `MAX_CONCURRENT_TASKS=1` — one agent runs at a time, the rest queue. This is the right default for personal use.

For team or org deployments, increase `MAX_CONCURRENT_TASKS` to match your resources. With `EXECUTOR=docker`, each agent defaults to a 2048 MB RAM cap (configurable via `AGENT_MEMORY_MB`). With `EXECUTOR=process`, agents share the host's memory — size accordingly.

---

## Security

- **`EXECUTOR=process`:** the agent runs as the orchestrator's OS user with access to the host filesystem, though the orchestrator filters inherited environment variables through an explicit allowlist that excludes host `XDG_*` paths (preventing access to host `opencode.db` / `opencode.jsonc`) and all secrets (`KALOS_API_KEY`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_APP_PRIVATE_KEY`, provider API keys). Per-task credentials are delivered via an ephemeral `0600` secret file (`KALOS_SECRETS_FILE`) unlinked on startup and cleanup. Set `KALOS_API_KEY` and only accept tasks from repos you trust. Not suitable for multi-tenant use.
- **`EXECUTOR=docker`:** containers run as non-root (`USER node`) with `--cap-drop ALL`, `no-new-privileges`, and a configurable memory limit (`AGENT_MEMORY_MB`, default 2048 MB). Least-privilege per-provider credentials (`{ GITHUB_TOKEN, PROVIDER_ENV, OPENCODE_AUTH_EXPORT? }`) are injected via an ephemeral `0600` `/run/secrets/agent.json` file that the agent unlinks at startup rather than via container `Env`. The shared toolchain volume (`kalos-mise-cache`) is mounted read-only (`/cache/mise:ro`) so tasks cannot poison shared shims. Better isolation than process mode, but prompt injection could still exfiltrate data over the network.
- **OpenCode isolation:** before invoking `opencode`, the agent strips `GITHUB_TOKEN`, `OPENCODE_AUTH_EXPORT`, and provider API keys from `process.env`, allocates isolated per-task `0700` `XDG_*` directories (cleaned up in `finally` and on `SIGTERM`), enforces `OPENCODE_DISABLE_PROJECT_CONFIG=1`, `OPENCODE_CONFIG_PROJECT_DISABLE=1`, `OPENCODE_DISABLE_AUTOUPDATE=1`, `OPENCODE_FILEWATCHER_DISABLE=1`, and an explicit `OPENCODE_CONFIG_CONTENT` permission policy, and scopes only the task provider's credentials to the `opencode` subprocess. OpenCode cannot access `GITHUB_TOKEN`, host OpenCode state, or orchestrator secrets. Automated PR reviews run zero-tool (`"permission": { "*": "deny" }`) in an empty ephemeral directory with diffs piped over `stdin`.
- API key auth via `KALOS_API_KEY` (required by default), HMAC-SHA256 dashboard session cookies (never storing raw `KALOS_API_KEY`), and `/mcp` `Origin` validation + 64 KB request body cap
- Webhook payloads validated with HMAC-SHA256 against `GITHUB_WEBHOOK_SECRET`
- Rate limiting on task creation (REST `POST /tasks` and MCP `create_task`): 20 requests per client IP per minute

---

## Development

```bash
# Type check all packages
npm run typecheck

# Run tests (vitest)
npm test

# Format
npm run format

# Format check (used in CI)
npm run format:check
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for contribution guidelines and [AGENTS.md](./AGENTS.md) for the full architecture reference.

---

## License

MIT
