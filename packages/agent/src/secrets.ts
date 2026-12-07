import { existsSync, readFileSync, rmSync } from 'node:fs'
import { PROVIDER_ENV_MAP, getProviderEnvVar } from '@kalos/shared/models'

export const DEFAULT_SECRETS_FILE = '/run/secrets/agent.json'

export type AgentSecrets = {
  githubToken: string
  providerEnv: Record<string, string>
  opencodeAuthExport?: string
  fromFile: boolean
}

const KNOWN_PROVIDER_ENV_VARS = new Set<string>(Object.values(PROVIDER_ENV_MAP))

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeAuthExport(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value.trim().length > 0 ? value : undefined
  }
  if (Array.isArray(value) || isPlainObject(value)) {
    return JSON.stringify(value)
  }
  return undefined
}

/**
 * Load task credentials from `KALOS_SECRETS_FILE` (preferred), the Docker
 * default `/run/secrets/agent.json`, or host environment variables (fallback
 * for local dev and pre-Phase-3 process executor).
 *
 * Supports both the Phase 3 multi-provider schema:
 *   `{ GITHUB_TOKEN, PROVIDER_ENV, OPENCODE_AUTH_EXPORT? }`
 * and the backward-compatible legacy schema:
 *   `{ GITHUB_TOKEN, ANTHROPIC_API_KEY }`
 *
 * Unlinks ephemeral secret files immediately after reading so child processes
 * cannot inspect them. Never unlinks `KALOS_OPENCODE_AUTH_FILE`.
 */
export function loadAgentSecrets(
  env: NodeJS.ProcessEnv = process.env,
  defaultSecretsFile: string = DEFAULT_SECRETS_FILE,
): AgentSecrets {
  const configuredSecretsFile = env.KALOS_SECRETS_FILE?.trim()
  const secretsFile =
    configuredSecretsFile && configuredSecretsFile.length > 0
      ? configuredSecretsFile
      : defaultSecretsFile

  if (existsSync(secretsFile)) {
    let raw: string
    try {
      raw = readFileSync(secretsFile, 'utf-8')
    } finally {
      // Delete immediately so child processes cannot read the secret file.
      rmSync(secretsFile, { force: true })
    }

    const parsed: unknown = JSON.parse(raw)
    if (!isPlainObject(parsed)) {
      throw new Error(`Invalid secrets payload in ${secretsFile}: expected JSON object`)
    }

    const githubToken = typeof parsed.GITHUB_TOKEN === 'string' ? parsed.GITHUB_TOKEN : ''
    const providerEnv: Record<string, string> = {}

    if (isPlainObject(parsed.PROVIDER_ENV)) {
      for (const [k, v] of Object.entries(parsed.PROVIDER_ENV)) {
        if (k !== 'GITHUB_TOKEN' && typeof v === 'string' && v.length > 0) {
          providerEnv[k] = v
        }
      }
    }

    // Backward compatibility with legacy `{ GITHUB_TOKEN, ANTHROPIC_API_KEY }`
    // and top-level provider keys.
    for (const envVar of KNOWN_PROVIDER_ENV_VARS) {
      const val = parsed[envVar]
      if (!providerEnv[envVar] && typeof val === 'string' && val.length > 0) {
        providerEnv[envVar] = val
      }
    }

    const opencodeAuthExport = normalizeAuthExport(parsed.OPENCODE_AUTH_EXPORT)

    return {
      githubToken,
      providerEnv,
      ...(opencodeAuthExport ? { opencodeAuthExport } : {}),
      fromFile: true,
    }
  }

  // Fallback for local dev / pre-Phase-3 ChildProcessExecutor: read from env.
  const providerEnv: Record<string, string> = {}
  for (const envVar of KNOWN_PROVIDER_ENV_VARS) {
    const val = env[envVar]
    if (typeof val === 'string' && val.length > 0) {
      providerEnv[envVar] = val
    }
  }

  let opencodeAuthExport = normalizeAuthExport(env.OPENCODE_AUTH_EXPORT)
  if (!opencodeAuthExport && env.KALOS_OPENCODE_AUTH_FILE) {
    const authFilePath = env.KALOS_OPENCODE_AUTH_FILE.trim()
    if (authFilePath.length > 0 && existsSync(authFilePath)) {
      opencodeAuthExport = normalizeAuthExport(readFileSync(authFilePath, 'utf-8'))
    }
  }

  return {
    githubToken: env.GITHUB_TOKEN ?? '',
    providerEnv,
    ...(opencodeAuthExport ? { opencodeAuthExport } : {}),
    fromFile: false,
  }
}

/**
 * Scope provider credentials to the resolved model's provider when loaded from
 * host environment variables. Payloads injected via a per-task secret file are
 * already scoped by the orchestrator and preserved intact (excluding GITHUB_TOKEN).
 */
export function selectProviderEnvForModel(
  secrets: AgentSecrets,
  provider: string,
): Record<string, string> {
  if (secrets.fromFile) {
    return { ...secrets.providerEnv }
  }
  const expectedEnvVar = getProviderEnvVar(provider)
  if (!expectedEnvVar) {
    return { ...secrets.providerEnv }
  }
  const value = secrets.providerEnv[expectedEnvVar]
  return value ? { [expectedEnvVar]: value } : {}
}

/**
 * Delete orchestrator-side secrets and provider keys from `env` before
 * spawning OpenCode so even a bug in child env filtering cannot leak secrets.
 */
export function stripSecretsFromProcessEnv(
  env: NodeJS.ProcessEnv = process.env,
  extraKeys: Iterable<string> = [],
): void {
  const keysToDelete = new Set<string>([
    'GITHUB_TOKEN',
    'OPENCODE_AUTH_EXPORT',
    'KALOS_SECRETS_FILE',
    'KALOS_OPENCODE_AUTH_FILE',
    ...KNOWN_PROVIDER_ENV_VARS,
    ...extraKeys,
  ])
  for (const key of keysToDelete) {
    delete env[key]
  }
}
