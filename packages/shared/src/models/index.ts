/**
 * The Kalos model registry and OpenCode model identifier helpers.
 *
 * Each entry's `id` is a canonical OpenCode `provider/model` identifier persisted
 * in SQLite (`tasks.model_id`, `settings.default_model_id`, `repo_settings.model_id`)
 * and exposed by `GET /models`. APIs accept any syntactically valid
 * `provider/model[#variant]` string (as well as legacy bare Kalos model IDs, which
 * are normalized automatically), while `MODELS` serves the curated catalog.
 */

export type ModelTier = 'frontier' | 'standard' | 'fast'

export type Model = {
  /** Canonical OpenCode identifier persisted in SQLite and accepted by APIs (e.g. "anthropic/claude-sonnet-5-5"). */
  id: string
  /** Human-readable display label for the dashboard and wizard. */
  label: string
  /** CLI --model value; equals `id` and is retained so existing GET /models clients continue working. */
  slug: string
  /** OpenCode provider prefix (e.g. "opencode-go", "opencode", "anthropic", "openai", "google"). */
  provider: string
  /** Vendor-neutral capability tier. */
  tier: ModelTier
  /** Primary environment variable that authenticates direct API-key access for this provider. */
  providerEnvVar: string
  /** Whether this model is a current-generation recommendation in the setup wizard. */
  current: boolean
}

export type ParsedOpenCodeModelId = {
  /** Canonical normalized identifier including optional `#variant` suffix. */
  id: string
  /** Provider prefix before the first `/` (e.g. "anthropic", "opencode-go"). */
  provider: string
  /** Model identifier after the first `/` and before any `#variant`. */
  model: string
  /** Optional `#variant` suffix without the leading `#`, or null when omitted. */
  variant: string | null
}

/**
 * Primary environment variable names used by OpenCode's built-in providers.
 * Both `opencode` and `opencode-go` authenticate through `OPENCODE_API_KEY`.
 */
export const PROVIDER_ENV_MAP: Readonly<Record<string, string>> = {
  opencode: 'OPENCODE_API_KEY',
  'opencode-go': 'OPENCODE_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  google: 'GOOGLE_GENERATIVE_AI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  xai: 'XAI_API_KEY',
  groq: 'GROQ_API_KEY',
  mistral: 'MISTRAL_API_KEY',
  cerebras: 'CEREBRAS_API_KEY',
  fireworks: 'FIREWORKS_API_KEY',
}

/**
 * Mapping from legacy Kalos bare Anthropic model IDs to canonical OpenCode
 * `provider/model` identifiers. Retired slugs (`sonnet-4.5` and `haiku-4`)
 * remap to their nearest current equivalents present in OpenCode's catalog.
 */
export const LEGACY_MODEL_ID_MAP: Readonly<Record<string, string>> = {
  'opus-4.7': 'anthropic/claude-opus-4-7',
  'sonnet-4.6': 'anthropic/claude-sonnet-4-6',
  'haiku-4.5': 'anthropic/claude-haiku-4-5',
  'opus-4.6': 'anthropic/claude-opus-4-6',
  'sonnet-4.5': 'anthropic/claude-sonnet-4-6',
  'haiku-4': 'anthropic/claude-haiku-4-5',
}

export const MODELS: readonly Model[] = [
  // OpenCode Go
  {
    id: 'opencode-go/deepseek-v4.1-flash',
    label: 'DeepSeek V4.1 Flash (OpenCode Go)',
    slug: 'opencode-go/deepseek-v4.1-flash',
    provider: 'opencode-go',
    tier: 'fast',
    providerEnvVar: PROVIDER_ENV_MAP['opencode-go']!,
    current: true,
  },
  {
    id: 'opencode-go/gemini-4-argon',
    label: 'Gemini 4 Argon (OpenCode Go)',
    slug: 'opencode-go/gemini-4-argon',
    provider: 'opencode-go',
    tier: 'standard',
    providerEnvVar: PROVIDER_ENV_MAP['opencode-go']!,
    current: true,
  },
  {
    id: 'opencode-go/gpt-6-luna',
    label: 'GPT-6 Luna (OpenCode Go)',
    slug: 'opencode-go/gpt-6-luna',
    provider: 'opencode-go',
    tier: 'fast',
    providerEnvVar: PROVIDER_ENV_MAP['opencode-go']!,
    current: true,
  },
  {
    id: 'opencode-go/claude-haiku-5-5',
    label: 'Claude Haiku 5.5 (OpenCode Go)',
    slug: 'opencode-go/claude-haiku-5-5',
    provider: 'opencode-go',
    tier: 'fast',
    providerEnvVar: PROVIDER_ENV_MAP['opencode-go']!,
    current: true,
  },
  // Anthropic
  {
    id: 'anthropic/claude-opus-5-5',
    label: 'Claude Opus 5.5',
    slug: 'anthropic/claude-opus-5-5',
    provider: 'anthropic',
    tier: 'frontier',
    providerEnvVar: PROVIDER_ENV_MAP.anthropic!,
    current: true,
  },
  {
    id: 'anthropic/claude-sonnet-5-5',
    label: 'Claude Sonnet 5.5',
    slug: 'anthropic/claude-sonnet-5-5',
    provider: 'anthropic',
    tier: 'standard',
    providerEnvVar: PROVIDER_ENV_MAP.anthropic!,
    current: true,
  },
  {
    id: 'anthropic/claude-haiku-5-5',
    label: 'Claude Haiku 5.5',
    slug: 'anthropic/claude-haiku-5-5',
    provider: 'anthropic',
    tier: 'fast',
    providerEnvVar: PROVIDER_ENV_MAP.anthropic!,
    current: true,
  },
  {
    id: 'anthropic/claude-opus-4-7',
    label: 'Claude Opus 4.7',
    slug: 'anthropic/claude-opus-4-7',
    provider: 'anthropic',
    tier: 'frontier',
    providerEnvVar: PROVIDER_ENV_MAP.anthropic!,
    current: false,
  },
  {
    id: 'anthropic/claude-sonnet-4-6',
    label: 'Claude Sonnet 4.6',
    slug: 'anthropic/claude-sonnet-4-6',
    provider: 'anthropic',
    tier: 'standard',
    providerEnvVar: PROVIDER_ENV_MAP.anthropic!,
    current: false,
  },
  {
    id: 'anthropic/claude-haiku-4-5',
    label: 'Claude Haiku 4.5',
    slug: 'anthropic/claude-haiku-4-5',
    provider: 'anthropic',
    tier: 'fast',
    providerEnvVar: PROVIDER_ENV_MAP.anthropic!,
    current: false,
  },
  {
    id: 'anthropic/claude-opus-4-6',
    label: 'Claude Opus 4.6',
    slug: 'anthropic/claude-opus-4-6',
    provider: 'anthropic',
    tier: 'frontier',
    providerEnvVar: PROVIDER_ENV_MAP.anthropic!,
    current: false,
  },
  // OpenAI
  {
    id: 'openai/gpt-6.2-astra',
    label: 'GPT-6.2 Astra',
    slug: 'openai/gpt-6.2-astra',
    provider: 'openai',
    tier: 'frontier',
    providerEnvVar: PROVIDER_ENV_MAP.openai!,
    current: true,
  },
  {
    id: 'openai/gpt-6.2-sol',
    label: 'GPT-6.2 Sol',
    slug: 'openai/gpt-6.2-sol',
    provider: 'openai',
    tier: 'standard',
    providerEnvVar: PROVIDER_ENV_MAP.openai!,
    current: true,
  },
  {
    id: 'openai/gpt-6.1-terra',
    label: 'GPT-6.1 Terra',
    slug: 'openai/gpt-6.1-terra',
    provider: 'openai',
    tier: 'standard',
    providerEnvVar: PROVIDER_ENV_MAP.openai!,
    current: true,
  },
  {
    id: 'openai/gpt-6-luna',
    label: 'GPT-6 Luna',
    slug: 'openai/gpt-6-luna',
    provider: 'openai',
    tier: 'fast',
    providerEnvVar: PROVIDER_ENV_MAP.openai!,
    current: true,
  },
  // Google
  {
    id: 'google/gemini-4-carbon',
    label: 'Gemini 4 Carbon',
    slug: 'google/gemini-4-carbon',
    provider: 'google',
    tier: 'frontier',
    providerEnvVar: PROVIDER_ENV_MAP.google!,
    current: true,
  },
  {
    id: 'google/gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen',
    slug: 'google/gemini-4-hydrogen',
    provider: 'google',
    tier: 'standard',
    providerEnvVar: PROVIDER_ENV_MAP.google!,
    current: true,
  },
  {
    id: 'google/gemini-4-neon',
    label: 'Gemini 4 Neon',
    slug: 'google/gemini-4-neon',
    provider: 'google',
    tier: 'fast',
    providerEnvVar: PROVIDER_ENV_MAP.google!,
    current: true,
  },
  // OpenCode Zen
  {
    id: 'opencode/claude-sonnet-5-5',
    label: 'Claude Sonnet 5.5 (OpenCode)',
    slug: 'opencode/claude-sonnet-5-5',
    provider: 'opencode',
    tier: 'standard',
    providerEnvVar: PROVIDER_ENV_MAP.opencode!,
    current: true,
  },
  {
    id: 'opencode/gpt-6.2-sol',
    label: 'GPT-6.2 Sol (OpenCode)',
    slug: 'opencode/gpt-6.2-sol',
    provider: 'opencode',
    tier: 'standard',
    providerEnvVar: PROVIDER_ENV_MAP.opencode!,
    current: true,
  },
  {
    id: 'opencode/gemini-4-carbon',
    label: 'Gemini 4 Carbon (OpenCode)',
    slug: 'opencode/gemini-4-carbon',
    provider: 'opencode',
    tier: 'frontier',
    providerEnvVar: PROVIDER_ENV_MAP.opencode!,
    current: true,
  },
] as const

/** The default fallback model proposed on fresh installs. */
export const FALLBACK_MODEL_ID = 'anthropic/claude-sonnet-5-5'

const OPENCODE_MODEL_ID_RE =
  /^([a-z0-9][a-z0-9._-]*)\/([a-zA-Z0-9][a-zA-Z0-9._:/-]*)(?:#([a-zA-Z0-9._-]+))?$/

/** Look up the primary API-key environment variable for an OpenCode provider prefix. */
export function getProviderEnvVar(provider: string): string | undefined {
  return Object.hasOwn(PROVIDER_ENV_MAP, provider) ? PROVIDER_ENV_MAP[provider] : undefined
}

/** Rewrite legacy bare Kalos model IDs to canonical OpenCode `provider/model` IDs. */
export function normalizeModelId(raw: string): string {
  return Object.hasOwn(LEGACY_MODEL_ID_MAP, raw) ? LEGACY_MODEL_ID_MAP[raw]! : raw
}

/**
 * Normalize and validate an OpenCode model identifier (`provider/model[#variant]`).
 * Returns null if the input is empty, contains whitespace or `..`, starts with `-`,
 * or does not match the canonical `provider/model[#variant]` grammar.
 */
export function parseOpenCodeModelId(raw: string): ParsedOpenCodeModelId | null {
  if (typeof raw !== 'string' || raw.length === 0) return null
  if (/\s/.test(raw)) return null
  const normalized = normalizeModelId(raw)
  if (normalized.includes('..') || normalized.startsWith('-')) return null
  const match = OPENCODE_MODEL_ID_RE.exec(normalized)
  if (!match) return null
  return {
    id: normalized,
    provider: match[1]!,
    model: match[2]!,
    variant: match[3] ?? null,
  }
}

/** Look up a curated catalog entry by canonical or legacy model ID. */
export function getModel(id: string): Model | undefined {
  const normalized = normalizeModelId(id)
  return MODELS.find((m) => m.id === normalized)
}

/**
 * Backward-compatible Phase 1 helper for the existing Claude Code agent and
 * direct Anthropic Messages PR reviewer until Phases 2 and 3 switch execution
 * over to OpenCode. Strips the `anthropic/` prefix so Anthropic callers keep
 * receiving bare Claude slugs (`claude-sonnet-5-5`), and throws on invalid IDs.
 */
export function resolveModelSlug(id: string): string {
  const parsed = parseOpenCodeModelId(id)
  if (!parsed) throw new Error(`Unknown model id: ${id}`)
  return parsed.provider === 'anthropic' ? parsed.model : parsed.id
}
