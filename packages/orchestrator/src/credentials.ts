import { existsSync, readFileSync } from 'node:fs'
import * as path from 'node:path'
import { FALLBACK_MODEL_ID, getProviderEnvVar, parseOpenCodeModelId } from '@kalos/shared/models'
import { config } from './config.js'

export type ResolvedProviderCredentials = {
  modelId: string
  provider: string
  envVar: string | undefined
  providerEnv: Record<string, string>
  opencodeAuthExport?: string
}

export type AgentSecretsPayload = {
  GITHUB_TOKEN: string
  PROVIDER_ENV: Record<string, string>
  OPENCODE_AUTH_EXPORT?: string
}

export type ProviderCredentialCheck = {
  key: string
  ok: boolean
  detail: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function maskSecret(s: string): string {
  return s.length <= 8 ? '••••' : `${s.slice(0, 4)}••••${s.slice(-4)}`
}

/**
 * Map a canonical OpenCode model provider prefix to the `integrationID` values
 * used in `opencode auth export` JSON bundles.
 *
 * In OpenCode v2.4.5, both `opencode` and `opencode-go` authenticate through
 * `integrationID: "opencode"`.
 */
export function getIntegrationIdsForProvider(provider: string): string[] {
  if (provider === 'opencode' || provider === 'opencode-go') {
    return ['opencode', 'opencode-go']
  }
  return [provider]
}

/**
 * Filter an `opencode auth export` JSON document down to only the entries that
 * cover `provider`, preventing unrelated provider credentials from leaking into
 * task containers or review subprocesses.
 */
export function filterAuthExportForProvider(rawJson: string, provider: string): string | undefined {
  const parsed: unknown = JSON.parse(rawJson)
  const allowed = new Set(getIntegrationIdsForProvider(provider))

  if (Array.isArray(parsed)) {
    const matching = parsed.filter(
      (entry) =>
        isPlainObject(entry) &&
        typeof entry.integrationID === 'string' &&
        allowed.has(entry.integrationID),
    )
    return matching.length > 0 ? JSON.stringify(matching) : undefined
  }

  if (isPlainObject(parsed)) {
    const filtered: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (allowed.has(k)) {
        filtered[k] = v
      }
    }
    return Object.keys(filtered).length > 0 ? JSON.stringify(filtered) : undefined
  }

  return undefined
}

/**
 * Load optional operator OpenCode config JSON from `KALOS_OPENCODE_CONFIG_CONTENT`
 * or `KALOS_OPENCODE_CONFIG_FILE`. Throws if `KALOS_OPENCODE_CONFIG_FILE` is set
 * to a path that cannot be read.
 */
export function loadExtraOpenCodeConfigContent(): string | undefined {
  const inline = config.opencodeConfigContent
  if (inline) return inline

  const filePath = config.opencodeConfigFile
  if (!filePath) return undefined

  if (!existsSync(filePath)) {
    throw new Error(`KALOS_OPENCODE_CONFIG_FILE not found: ${filePath}`)
  }
  const content = readFileSync(filePath, 'utf8').trim()
  return content.length > 0 ? content : undefined
}

type AuthFileLookup = {
  authFile?: string
  filteredExport?: string
  error?: string
}

function readAuthFileForProvider(provider: string): AuthFileLookup {
  const authFile = config.opencodeAuthFile
  if (!authFile) return {}

  if (!existsSync(authFile)) {
    return { authFile, error: `KALOS_OPENCODE_AUTH_FILE not found: ${authFile}` }
  }

  let raw: string
  try {
    raw = readFileSync(authFile, 'utf8')
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { authFile, error: `Failed to read KALOS_OPENCODE_AUTH_FILE (${authFile}): ${msg}` }
  }

  try {
    const filteredExport = filterAuthExportForProvider(raw, provider)
    return { authFile, ...(filteredExport ? { filteredExport } : {}) }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { authFile, error: `Invalid JSON in KALOS_OPENCODE_AUTH_FILE (${authFile}): ${msg}` }
  }
}

/**
 * Validate and resolve least-privilege credentials for the provider owning
 * `rawModelId` (falling back to `FALLBACK_MODEL_ID` when unset).
 *
 * Returns only the single `*_API_KEY` env var (if configured) and/or the
 * provider-filtered `opencode auth export` JSON entries needed for that
 * provider. Throws an actionable error if neither is available.
 */
export function resolveProviderCredentials(
  rawModelId?: string | null,
): ResolvedProviderCredentials {
  const candidate = rawModelId && rawModelId.trim().length > 0 ? rawModelId : FALLBACK_MODEL_ID
  const parsed = parseOpenCodeModelId(candidate)
  if (!parsed) {
    throw new Error(`Invalid model id: ${candidate}`)
  }

  const envVar = getProviderEnvVar(parsed.provider)
  const apiKey = config.getProviderApiKey(parsed.provider)
  const providerEnv: Record<string, string> = {}
  if (envVar && apiKey) {
    providerEnv[envVar] = apiKey
  }

  const authLookup = readAuthFileForProvider(parsed.provider)
  const opencodeAuthExport = authLookup.filteredExport

  if (envVar) {
    if (!providerEnv[envVar] && !opencodeAuthExport) {
      if (authLookup.error) {
        throw new Error(
          `Missing credentials for provider "${parsed.provider}" (model "${parsed.id}"): set ${envVar} or fix ${authLookup.error}`,
        )
      }
      if (authLookup.authFile) {
        const expectedIntegration = getIntegrationIdsForProvider(parsed.provider)[0]!
        throw new Error(
          `Missing credentials for provider "${parsed.provider}" (model "${parsed.id}"): set ${envVar} or include an "${expectedIntegration}" entry in KALOS_OPENCODE_AUTH_FILE (${authLookup.authFile})`,
        )
      }
      throw new Error(
        `Missing credentials for provider "${parsed.provider}" (model "${parsed.id}"): set ${envVar} or configure KALOS_OPENCODE_AUTH_FILE`,
      )
    }
  } else {
    const hasCustomConfig = Boolean(config.opencodeConfigContent || config.opencodeConfigFile)
    if (!opencodeAuthExport && !hasCustomConfig) {
      if (authLookup.error) {
        throw new Error(
          `Missing credentials for custom provider "${parsed.provider}" (model "${parsed.id}"): ${authLookup.error}`,
        )
      }
      throw new Error(
        `Missing credentials or configuration for custom provider "${parsed.provider}" (model "${parsed.id}"): configure KALOS_OPENCODE_AUTH_FILE or KALOS_OPENCODE_CONFIG_CONTENT / KALOS_OPENCODE_CONFIG_FILE`,
      )
    }
  }

  return {
    modelId: parsed.id,
    provider: parsed.provider,
    envVar,
    providerEnv,
    ...(opencodeAuthExport ? { opencodeAuthExport } : {}),
  }
}

/**
 * Build the JSON payload written to `/run/secrets/agent.json` (Docker) or
 * `<workspaceRoot>/.secrets-<taskId>.json` (process mode).
 */
export function buildAgentSecretsPayload(
  githubToken: string,
  creds: ResolvedProviderCredentials,
): AgentSecretsPayload {
  return {
    GITHUB_TOKEN: githubToken,
    PROVIDER_ENV: { ...creds.providerEnv },
    ...(creds.opencodeAuthExport ? { OPENCODE_AUTH_EXPORT: creds.opencodeAuthExport } : {}),
  }
}

/**
 * Produce a safe, masked status row for the dashboard System panel based on
 * the active default model's provider.
 */
export function inspectProviderCredentialStatus(
  rawModelId?: string | null,
): ProviderCredentialCheck {
  const candidate = rawModelId && rawModelId.trim().length > 0 ? rawModelId : FALLBACK_MODEL_ID
  const parsed = parseOpenCodeModelId(candidate)
  if (!parsed) {
    return {
      key: 'PROVIDER_AUTH',
      ok: false,
      detail: `invalid default model (${candidate})`,
    }
  }

  const envVar = getProviderEnvVar(parsed.provider)
  const key = envVar ?? `PROVIDER (${parsed.provider})`
  const apiKey = config.getProviderApiKey(parsed.provider)
  if (apiKey) {
    return {
      key,
      ok: true,
      detail: maskSecret(apiKey),
    }
  }

  const authLookup = readAuthFileForProvider(parsed.provider)
  if (authLookup.filteredExport && authLookup.authFile) {
    return {
      key,
      ok: true,
      detail: `auth file (${path.basename(authLookup.authFile)})`,
    }
  }

  if (!envVar && (config.opencodeConfigContent || config.opencodeConfigFile)) {
    return {
      key,
      ok: true,
      detail: config.opencodeConfigFile
        ? `custom config (${path.basename(config.opencodeConfigFile)})`
        : 'custom config (inline)',
    }
  }

  if (authLookup.error) {
    return {
      key,
      ok: false,
      detail: `auth file error (${path.basename(authLookup.authFile ?? 'auth')})`,
    }
  }

  if (authLookup.authFile) {
    return {
      key,
      ok: false,
      detail: `missing (not in ${path.basename(authLookup.authFile)})`,
    }
  }

  return {
    key,
    ok: false,
    detail: 'missing',
  }
}
