# Contributing to Kalos

## Welcome

Kalos is open to contributions! If you're planning a large change, please open an issue first to discuss it — that saves everyone time and avoids duplicate effort.

## Development setup

```bash
git clone https://github.com/georgebuilds/kalos
cd kalos
npm install
cp .env.example .env  # fill in your keys

# Optional: build agent image (only needed for EXECUTOR=docker)
make agent-image

# Start orchestrator in dev mode (hot reload)
npm run dev:orchestrator
```

## Project structure

- **`packages/orchestrator`** — HTTP server, task queue, SQLite DB, Docker and child-process executors, MCP server, dashboard, setup wizard, and GitHub webhook handler (including headless zero-tool OpenCode PR reviews).
- **`packages/agent`** — Per-task agent wrapper invoked in process or Docker mode. Clones the repo, primes mise, runs headless OpenCode (`opencode run --standalone`), commits changes, and opens a pull request.
- **`packages/shared`** — Cross-package OpenCode model registry (`provider/model[#variant]`) and NDJSON stream parser.

See `AGENTS.md` for the full architectural context.

## Making changes

- Fork the repo and create a branch from `main`
- Run `npm run typecheck` (or `make typecheck`) before pushing
- Tests: `npm test` from root
- Open a PR — CI must pass before merge

## What we're looking for

- Bug fixes
- Curated OpenCode model catalog additions
- Agent workflow and executor improvements
- Documentation improvements

## What to discuss first (open an issue)

- New features
- Breaking API changes
- Changes to OpenCode invocation flags or PR review prompts

## Code style

- TypeScript strict mode, no `any`
- Prettier defaults (run `npm run format` to auto-fix, `npm run format:check` to verify)
- No new runtime dependencies without discussion
