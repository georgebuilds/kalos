import { homedir } from 'node:os'
import { join } from 'node:path'

function requireInt(name: string, defaultVal: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return defaultVal
  const n = parseInt(raw, 10)
  if (Number.isNaN(n)) throw new Error(`${name} must be an integer, got '${raw}'`)
  return n
}

function requirePositiveInt(name: string, defaultVal: number): number {
  const n = requireInt(name, defaultVal)
  if (n <= 0) throw new Error(`${name} must be a positive integer, got '${n}'`)
  return n
}

function expandHome(p: string): string {
  return p.startsWith('~/') ? join(homedir(), p.slice(2)) : p
}

function requireBool(name: string, defaultVal: boolean): boolean {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return defaultVal
  if (raw === '1' || raw === 'true') return true
  if (raw === '0' || raw === 'false') return false
  throw new Error(`${name} must be '0', '1', 'false', or 'true', got '${raw}'`)
}

// Validate boot-time values for env vars that are also read lazily via getters.
requirePositiveInt('AGENT_MEMORY_MB', 2048)
requireBool('KALOS_TRUST_PROXY', false)

// Static fields are captured at module load — they don't change at runtime.
// Wizard-mutable fields (API keys, GitHub App vars, webhook secret) are exposed
// as getters so reads always hit the live process.env. The first-run wizard
// writes these values into process.env after this module has already loaded;
// without lazy reads, every dispatch / review / dashboard call after a fresh
// install would see undefined until the next orchestrator restart.
export const config = Object.freeze({
  executor: process.env['EXECUTOR'] ?? 'process',
  databaseUrl: process.env.DATABASE_URL ?? 'kalos.db',
  port: requireInt('PORT', 3000),
  workerPollIntervalMs: requireInt('WORKER_POLL_INTERVAL_MS', 2000),
  maxConcurrentTasks: requireInt('MAX_CONCURRENT_TASKS', 1),
  taskTimeoutMs: requireInt('TASK_TIMEOUT_MS', 600000),
  ciFixMaxAttempts: requireInt('CI_FIX_MAX_ATTEMPTS', 3),
  shutdownTimeoutMs: requireInt('SHUTDOWN_TIMEOUT_MS', 15000),
  dockerFetchTimeoutMs: requireInt('DOCKER_FETCH_TIMEOUT_MS', 30000),
  dockerSocket: process.env.DOCKER_SOCKET ?? '/var/run/docker.sock',
  agentImage: process.env.AGENT_IMAGE ?? 'kalos-agent:latest',
  // Process-executor scratch directories. Each task gets its own subdir under
  // workspaceRoot for the cloned repo; toolchainDir is the shared mise data
  // root so language runtimes are downloaded once and reused across tasks.
  workspaceRoot: expandHome(process.env.KALOS_WORKSPACE_ROOT ?? '~/.local/share/kalos/workspaces'),
  toolchainDir: expandHome(process.env.KALOS_TOOLCHAIN_DIR ?? '~/.local/share/kalos/mise'),
  // Docker-executor named volume that backs the mise cache inside the agent
  // container. Auto-created on first task; populated lazily as projects ask
  // for new (lang, version) pairs. Pre-seeded versions baked into the agent
  // image are copied in by Docker on the volume's first mount.
  toolchainVolume: process.env.KALOS_TOOLCHAIN_VOLUME ?? 'kalos-mise-cache',
  get agentMemoryMb() {
    return requirePositiveInt('AGENT_MEMORY_MB', 2048)
  },
  get trustProxy() {
    return requireBool('KALOS_TRUST_PROXY', false)
  },
  // ── Wizard-mutable. Lazy reads. ──────────────────────────────────────────
  get kalosApiKey() {
    return process.env.KALOS_API_KEY
  },
  get githubWebhookSecret() {
    return process.env.GITHUB_WEBHOOK_SECRET
  },
  // Anthropic-only — Kalos drives Claude Code, which only speaks Anthropic.
  get anthropicApiKey() {
    return process.env.ANTHROPIC_API_KEY
  },
  get githubAppId() {
    return process.env.GITHUB_APP_ID
  },
  get githubAppPrivateKeyPath() {
    return process.env.GITHUB_APP_PRIVATE_KEY_PATH
  },
  get githubAppPrivateKey() {
    return process.env.GITHUB_APP_PRIVATE_KEY
  },
  get githubInstallationId() {
    return process.env.GITHUB_INSTALLATION_ID
  },
})
