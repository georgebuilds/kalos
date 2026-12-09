---
type: "api"
title: "MCP and API"
tags: ["api", "rest", "mcp", "webhooks", "dashboard"]
status: "stable"
generated:
  by: "human:george"
  at: "2026-12-07T00:00:00Z"
---

# MCP and API

The orchestrator exposes a REST API, a stateless Streamable HTTP MCP server, a GitHub webhook receiver, and a read-only browser dashboard on `PORT` (default `3000`).

## REST Endpoints

All task, model, settings, and repository routes require `X-Api-Key` when `KALOS_API_KEY` is set.

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/tasks` | Queue a task (`{ repo, description, baseBranch?, modelId? }`) and return `{ id }` (`201`). Rate-limited per client IP; validates and normalizes `modelId` as `provider/model[#variant]` (including legacy bare IDs). |
| `GET` | `/tasks` | List recent tasks (`?status=pending,running&limit=50`). |
| `GET` | `/tasks/:id` | Fetch a single task record. |
| `POST` | `/tasks/:id/cancel` | Cancel a `pending` or `running` task (`409` if already terminal). |
| `GET` | `/tasks/:id/logs` | Stream task logs over Server-Sent Events (`event: done` on completion). |
| `GET` | `/models` | List curated multi-provider OpenCode models from `@kalos/shared/models` (`id`, `label`, `slug`, `provider`, `tier`, `providerEnvVar`, `current`). |
| `GET` | `/settings/default_model` | Read the normalized global default model ID and matching catalog entry (if cataloged). |
| `PUT` | `/settings/default_model` | Update the global default model ID (`{ modelId }`); accepts any syntactically valid `provider/model[#variant]` string and normalizes legacy bare IDs. |
| `GET` | `/repos` | List repositories with per-repo overrides. |
| `GET` | `/repos/:owner/:repo/settings` | Read per-repo override settings. |
| `PUT` | `/repos/:owner/:repo/settings` | Set or clear (`{ modelId: null }`) a per-repo model override; validates `provider/model[#variant]` and normalizes legacy bare IDs. |
| `DELETE` | `/repos/:owner/:repo/settings` | Delete a per-repo settings row. |
| `POST` | `/webhooks/github` | Signed GitHub webhook handler (`pull_request` review, `check_run` CI-fix retry). |
| `GET` | `/health` | Unauthenticated liveness probe returning `{"ok":true}`. |

## MCP Server (`/mcp`)

Kalos implements the Streamable HTTP MCP specification (`2025-03-26`) in stateless mode (`POST`, `GET`, and `DELETE` on `/mcp`; unsupported methods return `405`). Each incoming request instantiates a fresh `McpServer` whose `version` matches `packages/orchestrator/package.json` and connects it to a per-request `WebStandardStreamableHTTPServerTransport`.

Exposed tools:

- `create_task`: Validates `repo`, `description`, optional `baseBranch`, and optional `modelId` (`provider/model[#variant]` with legacy bare ID normalization), enforces the shared task-creation rate limit, and queues the task.
- `get_task`: Returns full JSON task details by `id`.
- `list_tasks`: Lists recent tasks with optional `status` array filter and `limit` (1 to 100).
- `cancel_task`: Cancels a `pending` or `running` task and returns `{ id, status }`.
- `get_task_logs`: Returns up to 200 log rows per call as `{ logs, nextCursor }`; pass the returned `nextCursor` back as `since` to continue after the last returned line.

## GitHub Webhooks

- **`pull_request` (`opened`, `synchronize`)**: Fetches the PR diff via the GitHub REST API with the installation token, pipes the PR metadata and diff (up to 200 KB) over `stdin` into a zero-tool headless `opencode run --standalone --format json --archived --agent kalos-reviewer --model <defaultModelId>` subprocess (enforcing `"permission": { "*": "deny" }` and a 60-second timeout), parses the NDJSON output with `@kalos/shared/opencode-stream`, posts a comment review, and records the result in `pr_reviews`.
- **`check_run` (`completed` with `failure`, `timed_out`, or `action_required`)**: When triggered on a `kalos/task-*` branch whose task has fewer than `CI_FIX_MAX_ATTEMPTS` retries, queues a follow-up task with the CI output appended, reusing the existing branch and preserving `task.modelId`.

## Related

- [Architecture](architecture.md)
- [Security](security.md)
- [Operations](operations.md)
