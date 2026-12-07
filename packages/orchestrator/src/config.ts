import { homedir } from 'node:os'
import { join } from 'node:path'
import { PROVIDER_ENV_MAP, getProviderEnvVar } from '@kalos/shared/models'

const UNIQUE_PROVIDER_ENV_VARS = Array.from(new Set(Object.values(PROVIDER_ENV_MAP)))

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
  get workspaceRoot() {
    return expandHome(process.env.KALOS_WORKSPACE_ROOT ?? '~/.local/share/kalos/workspaces')
  },
  get toolchainDir() {
    return expandHome(process.env.KALOS_TOOLCHAIN_DIR ?? '~/.local/share/kalos/mise')
  },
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
  // ── OpenCode runtime & multi-provider credentials. Lazy reads. ───────────
  get opencodeBin() {
    const raw = process.env.KALOS_OPENCODE_BIN?.trim()
    return raw && raw.length > 0 ? raw : 'opencode'
  },
  get opencodeAuthFile() {
    const raw = process.env.KALOS_OPENCODE_AUTH_FILE?.trim()
    return raw && raw.length > 0 ? expandHome(raw) : undefined
  },
  get opencodeConfigContent() {
    const raw = process.env.KALOS_OPENCODE_CONFIG_CONTENT?.trim()
    return raw && raw.length > 0 ? raw : undefined
  },
  get opencodeConfigFile() {
    const raw = process.env.KALOS_OPENCODE_CONFIG_FILE?.trim()
    return raw && raw.length > 0 ? expandHome(raw) : undefined
  },
  /** All configured provider API keys indexed by their environment variable name. */
  get providerApiKeys(): Record<string, string> {
    const keys: Record<string, string> = {}
    for (const envVar of UNIQUE_PROVIDER_ENV_VARS) {
      const val = process.env[envVar]?.trim()
      if (val && val.length > 0) {
        keys[envVar] = val
      }
    }
    return keys
  },
  /** Look up the configured direct API key for a canonical OpenCode provider prefix. */
  getProviderApiKey(provider: string): string | undefined {
    const envVar = getProviderEnvVar(provider)
    if (!envVar) return undefined
    const val = process.env[envVar]?.trim()
    return val && val.length > 0 ? val : undefined
  },
  // ── Wizard-mutable. Lazy reads. ──────────────────────────────────────────
  get kalosApiKey() {
    return process.env.KALOS_API_KEY
  },
  get githubWebhookSecret() {
    return process.env.GITHUB_WEBHOOK_SECRET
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
