import { describe, expect, test } from 'vitest'
import {
  MODELS,
  FALLBACK_MODEL_ID,
  PROVIDER_ENV_MAP,
  LEGACY_MODEL_ID_MAP,
  getProviderEnvVar,
  normalizeModelId,
  parseOpenCodeModelId,
  getModel,
  resolveModelSlug,
} from './index.js'

describe('model registry shape', () => {
  test('exposes multi-provider curated catalog', () => {
    expect(MODELS.length).toBeGreaterThanOrEqual(15)
    const providers = new Set(MODELS.map((m) => m.provider))
    expect(providers).toEqual(new Set(['opencode-go', 'anthropic', 'openai', 'google', 'opencode']))
  })

  test('every entry has canonical provider/model id, matching slug, tier, providerEnvVar, and current flag', () => {
    for (const m of MODELS) {
      expect(typeof m.id).toBe('string')
      expect(m.id.length).toBeGreaterThan(0)
      expect(typeof m.label).toBe('string')
      expect(m.label.length).toBeGreaterThan(0)
      expect(m.slug).toBe(m.id)
      expect(['frontier', 'standard', 'fast']).toContain(m.tier)
      expect(typeof m.current).toBe('boolean')
      expect(m.providerEnvVar).toBe(PROVIDER_ENV_MAP[m.provider])

      const parsed = parseOpenCodeModelId(m.id)
      expect(parsed).not.toBeNull()
      expect(parsed!.provider).toBe(m.provider)
      expect(parsed!.variant).toBeNull()
    }
  })

  test('ids are unique', () => {
    const ids = new Set(MODELS.map((m) => m.id))
    expect(ids.size).toBe(MODELS.length)
  })

  test('every tier has at least one current model', () => {
    for (const tier of ['frontier', 'standard', 'fast'] as const) {
      const inTier = MODELS.filter((m) => m.tier === tier)
      expect(inTier.length).toBeGreaterThan(0)
      expect(inTier.some((m) => m.current)).toBe(true)
    }
  })
})

describe('FALLBACK_MODEL_ID', () => {
  test('defaults to anthropic/claude-sonnet-5-5 and resolves to a real registry entry', () => {
    expect(FALLBACK_MODEL_ID).toBe('anthropic/claude-sonnet-5-5')
    const entry = getModel(FALLBACK_MODEL_ID)
    expect(entry).toBeDefined()
    expect(entry?.provider).toBe('anthropic')
    expect(entry?.current).toBe(true)
  })
})

describe('PROVIDER_ENV_MAP / getProviderEnvVar', () => {
  test('maps expected OpenCode provider env vars', () => {
    expect(getProviderEnvVar('opencode')).toBe('OPENCODE_API_KEY')
    expect(getProviderEnvVar('opencode-go')).toBe('OPENCODE_API_KEY')
    expect(getProviderEnvVar('anthropic')).toBe('ANTHROPIC_API_KEY')
    expect(getProviderEnvVar('openai')).toBe('OPENAI_API_KEY')
    expect(getProviderEnvVar('google')).toBe('GOOGLE_GENERATIVE_AI_API_KEY')
    expect(getProviderEnvVar('openrouter')).toBe('OPENROUTER_API_KEY')
    expect(getProviderEnvVar('deepseek')).toBe('DEEPSEEK_API_KEY')
    expect(getProviderEnvVar('xai')).toBe('XAI_API_KEY')
    expect(getProviderEnvVar('groq')).toBe('GROQ_API_KEY')
    expect(getProviderEnvVar('mistral')).toBe('MISTRAL_API_KEY')
    expect(getProviderEnvVar('cerebras')).toBe('CEREBRAS_API_KEY')
    expect(getProviderEnvVar('fireworks')).toBe('FIREWORKS_API_KEY')
  })

  test('returns undefined for unknown providers and Object.prototype keys', () => {
    expect(getProviderEnvVar('unknown-provider')).toBeUndefined()
    expect(getProviderEnvVar('toString')).toBeUndefined()
    expect(getProviderEnvVar('constructor')).toBeUndefined()
  })
})

describe('LEGACY_MODEL_ID_MAP / normalizeModelId', () => {
  test('maps all 6 legacy Kalos IDs including retired sonnet-4.5 and haiku-4', () => {
    expect(Object.keys(LEGACY_MODEL_ID_MAP)).toHaveLength(6)
    expect(normalizeModelId('opus-4.7')).toBe('anthropic/claude-opus-4-7')
    expect(normalizeModelId('sonnet-4.6')).toBe('anthropic/claude-sonnet-4-6')
    expect(normalizeModelId('haiku-4.5')).toBe('anthropic/claude-haiku-4-5')
    expect(normalizeModelId('opus-4.6')).toBe('anthropic/claude-opus-4-6')
    expect(normalizeModelId('sonnet-4.5')).toBe('anthropic/claude-sonnet-4-6')
    expect(normalizeModelId('haiku-4')).toBe('anthropic/claude-haiku-4-5')

    for (const target of Object.values(LEGACY_MODEL_ID_MAP)) {
      expect(getModel(target)).toBeDefined()
    }
  })

  test('leaves canonical IDs, variants, and unknown strings unchanged', () => {
    expect(normalizeModelId('anthropic/claude-sonnet-5-5')).toBe('anthropic/claude-sonnet-5-5')
    expect(normalizeModelId('openai/gpt-6.2-sol#high')).toBe('openai/gpt-6.2-sol#high')
    expect(normalizeModelId('bogus-9000')).toBe('bogus-9000')
    expect(normalizeModelId('constructor')).toBe('constructor')
  })
})

describe('parseOpenCodeModelId', () => {
  test('parses canonical provider/model IDs', () => {
    expect(parseOpenCodeModelId('anthropic/claude-sonnet-5-5')).toEqual({
      id: 'anthropic/claude-sonnet-5-5',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      variant: null,
    })
    expect(parseOpenCodeModelId('opencode-go/deepseek-v4.1-flash')).toEqual({
      id: 'opencode-go/deepseek-v4.1-flash',
      provider: 'opencode-go',
      model: 'deepseek-v4.1-flash',
      variant: null,
    })
  })

  test('normalizes legacy bare IDs including retired sonnet-4.5 and haiku-4', () => {
    expect(parseOpenCodeModelId('opus-4.7')).toEqual({
      id: 'anthropic/claude-opus-4-7',
      provider: 'anthropic',
      model: 'claude-opus-4-7',
      variant: null,
    })
    expect(parseOpenCodeModelId('sonnet-4.5')).toEqual({
      id: 'anthropic/claude-sonnet-4-6',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      variant: null,
    })
    expect(parseOpenCodeModelId('haiku-4')).toEqual({
      id: 'anthropic/claude-haiku-4-5',
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      variant: null,
    })
  })

  test('parses #variant suffixes and nested model paths', () => {
    expect(parseOpenCodeModelId('openai/gpt-6.2-sol#high')).toEqual({
      id: 'openai/gpt-6.2-sol#high',
      provider: 'openai',
      model: 'gpt-6.2-sol',
      variant: 'high',
    })
    expect(parseOpenCodeModelId('openrouter/anthropic/claude-sonnet-4-6:nitro#fast')).toEqual({
      id: 'openrouter/anthropic/claude-sonnet-4-6:nitro#fast',
      provider: 'openrouter',
      model: 'anthropic/claude-sonnet-4-6:nitro',
      variant: 'fast',
    })
    expect(parseOpenCodeModelId('custom-provider/my_model.v2')).toEqual({
      id: 'custom-provider/my_model.v2',
      provider: 'custom-provider',
      model: 'my_model.v2',
      variant: null,
    })
  })

  test('rejects malformed IDs', () => {
    const invalid = [
      '',
      '   ',
      'bogus-9000',
      ' sonnet-4.6',
      'sonnet-4.6 ',
      'anthropic/claude-sonnet-5-5 ',
      'anthropic/claude sonnet',
      'anthropic/claude-sonnet-5-5\n',
      '/claude-sonnet-5-5',
      'anthropic/',
      '-anthropic/claude-sonnet-5-5',
      'Anthropic/claude-sonnet-5-5',
      '../evil/model',
      'anthropic/claude..evil',
      'anthropic/claude-sonnet-5-5#a..b',
      'openai/gpt-6.2-sol#',
      'openai/gpt-6.2-sol#high#extra',
      'openai/gpt-6.2-sol;rm',
      'openai/$(whoami)',
      'constructor',
    ]
    for (const id of invalid) {
      expect(parseOpenCodeModelId(id), `expected rejection for ${JSON.stringify(id)}`).toBeNull()
    }
  })
})

describe('getModel', () => {
  test('returns the catalog entry for canonical and legacy IDs', () => {
    expect(getModel('anthropic/claude-opus-4-7')?.label).toBe('Claude Opus 4.7')
    expect(getModel('opus-4.7')?.id).toBe('anthropic/claude-opus-4-7')
    expect(getModel('sonnet-4.5')?.id).toBe('anthropic/claude-sonnet-4-6')
    expect(getModel('haiku-4')?.id).toBe('anthropic/claude-haiku-4-5')
    expect(getModel('opencode-go/deepseek-v4.1-flash')?.provider).toBe('opencode-go')
  })

  test('returns undefined for unknown or non-catalog IDs', () => {
    expect(getModel('bogus-9000')).toBeUndefined()
    expect(getModel('custom/not-in-catalog')).toBeUndefined()
  })
})

describe('resolveModelSlug (Phase 1 compatibility)', () => {
  test('returns bare Claude slug for Anthropic canonical and legacy IDs', () => {
    expect(resolveModelSlug('sonnet-4.6')).toBe('claude-sonnet-4-6')
    expect(resolveModelSlug('sonnet-4.5')).toBe('claude-sonnet-4-6')
    expect(resolveModelSlug('haiku-4')).toBe('claude-haiku-4-5')
    expect(resolveModelSlug('anthropic/claude-sonnet-5-5')).toBe('claude-sonnet-5-5')
    expect(resolveModelSlug('anthropic/claude-opus-4-7#high')).toBe('claude-opus-4-7')
  })

  test('returns canonical provider/model for non-Anthropic providers', () => {
    expect(resolveModelSlug('openai/gpt-6.2-sol')).toBe('openai/gpt-6.2-sol')
    expect(resolveModelSlug('opencode-go/deepseek-v4.1-flash#fast')).toBe(
      'opencode-go/deepseek-v4.1-flash#fast',
    )
  })

  test('throws on invalid model id', () => {
    expect(() => resolveModelSlug('does-not-exist')).toThrow(/Unknown model id/)
    expect(() => resolveModelSlug('../evil/model')).toThrow(/Unknown model id/)
  })
})
