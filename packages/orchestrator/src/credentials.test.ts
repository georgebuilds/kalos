import { describe, test, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROVIDER_ENV_MAP } from '@kalos/shared/models'
import {
  buildAgentSecretsPayload,
  filterAuthExportForProvider,
  inspectProviderCredentialStatus,
  resolveProviderCredentials,
} from './credentials.js'

const ALL_PROVIDER_ENV_VARS = Array.from(new Set(Object.values(PROVIDER_ENV_MAP)))
const tmpDirs: string[] = []

function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'kalos-creds-test-'))
  tmpDirs.push(d)
  return d
}

function clearProviderEnv(): void {
  for (const key of ALL_PROVIDER_ENV_VARS) {
    delete process.env[key]
  }
  delete process.env.KALOS_OPENCODE_AUTH_FILE
  delete process.env.KALOS_OPENCODE_CONFIG_CONTENT
  delete process.env.KALOS_OPENCODE_CONFIG_FILE
}

beforeEach(() => {
  clearProviderEnv()
})

afterEach(() => {
  clearProviderEnv()
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('filterAuthExportForProvider', () => {
  const sampleExport = JSON.stringify([
    {
      id: 'acc_oc',
      integrationID: 'opencode',
      label: 'OpenCode Console',
      active: true,
      value: { type: 'key', key: 'oc-secret' },
    },
    {
      id: 'acc_oai',
      integrationID: 'openai',
      label: 'OpenAI',
      active: true,
      value: { type: 'key', key: 'oai-secret' },
    },
  ])

  test('maps opencode-go and opencode to integrationID "opencode" and strips unrelated entries', () => {
    const filteredGo = filterAuthExportForProvider(sampleExport, 'opencode-go')
    expect(filteredGo).toBeDefined()
    const parsedGo = JSON.parse(filteredGo!) as Array<{ integrationID: string }>
    expect(parsedGo).toHaveLength(1)
    expect(parsedGo[0]!.integrationID).toBe('opencode')

    const filteredZen = filterAuthExportForProvider(sampleExport, 'opencode')
    expect(filteredZen).toBeDefined()
    expect(JSON.parse(filteredZen!)).toHaveLength(1)
  })

  test('returns undefined when no entry matches the provider', () => {
    expect(filterAuthExportForProvider(sampleExport, 'anthropic')).toBeUndefined()
  })
})

describe('resolveProviderCredentials', () => {
  test('scopes credentials strictly to the resolved model provider and excludes unrelated keys', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-unrelated'
    process.env.OPENAI_API_KEY = 'sk-openai-target'
    process.env.OPENCODE_API_KEY = 'sk-oc-unrelated'

    const creds = resolveProviderCredentials('openai/gpt-6.2-sol#high')
    expect(creds.modelId).toBe('openai/gpt-6.2-sol#high')
    expect(creds.provider).toBe('openai')
    expect(creds.providerEnv).toEqual({ OPENAI_API_KEY: 'sk-openai-target' })
    expect(creds.opencodeAuthExport).toBeUndefined()

    const payload = buildAgentSecretsPayload('ghs_tok', creds)
    expect(payload).toEqual({
      GITHUB_TOKEN: 'ghs_tok',
      PROVIDER_ENV: { OPENAI_API_KEY: 'sk-openai-target' },
    })
  })

  test('normalizes legacy bare model IDs and resolves Anthropic credentials', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-legacy'
    const creds = resolveProviderCredentials('sonnet-4.6')
    expect(creds.modelId).toBe('anthropic/claude-sonnet-4-6')
    expect(creds.provider).toBe('anthropic')
    expect(creds.providerEnv).toEqual({ ANTHROPIC_API_KEY: 'sk-ant-legacy' })
  })

  test('accepts KALOS_OPENCODE_AUTH_FILE covering the target provider without *_API_KEY', () => {
    const dir = makeTempDir()
    const authPath = join(dir, 'opencode-auth.json')
    writeFileSync(
      authPath,
      JSON.stringify([
        {
          id: 'acc_1',
          integrationID: 'opencode',
          label: 'Go',
          active: true,
          value: { type: 'oauth', access: 'tok' },
        },
        {
          id: 'acc_2',
          integrationID: 'anthropic',
          label: 'Claude',
          active: true,
          value: { type: 'key', key: 'sk-ant-other' },
        },
      ]),
    )
    process.env.KALOS_OPENCODE_AUTH_FILE = authPath

    const creds = resolveProviderCredentials('opencode-go/deepseek-v4.1-flash')
    expect(creds.provider).toBe('opencode-go')
    expect(creds.providerEnv).toEqual({})
    expect(creds.opencodeAuthExport).toBeDefined()
    const entries = JSON.parse(creds.opencodeAuthExport!) as Array<{ integrationID: string }>
    expect(entries).toHaveLength(1)
    expect(entries[0]!.integrationID).toBe('opencode')
  })

  test('fails fast when neither provider API key nor matching auth export entry exists', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-only'
    expect(() => resolveProviderCredentials('google/gemini-4-carbon')).toThrow(
      /GOOGLE_GENERATIVE_AI_API_KEY/,
    )
  })

  test('fails fast when KALOS_OPENCODE_AUTH_FILE does not cover the requested provider', () => {
    const dir = makeTempDir()
    const authPath = join(dir, 'opencode-auth.json')
    writeFileSync(
      authPath,
      JSON.stringify([
        {
          id: 'acc_1',
          integrationID: 'openai',
          label: 'OpenAI',
          active: true,
          value: { type: 'key', key: 'sk-oai' },
        },
      ]),
    )
    process.env.KALOS_OPENCODE_AUTH_FILE = authPath

    expect(() => resolveProviderCredentials('opencode-go/deepseek-v4.1-flash')).toThrow(
      /include an "opencode" entry in KALOS_OPENCODE_AUTH_FILE/,
    )
  })

  test('allows custom provider when KALOS_OPENCODE_CONFIG_CONTENT is configured', () => {
    process.env.KALOS_OPENCODE_CONFIG_CONTENT = JSON.stringify({
      provider: { ollama: { options: { baseURL: 'http://localhost:11434/v1' } } },
    })
    const creds = resolveProviderCredentials('ollama/qwen2.5-coder')
    expect(creds.provider).toBe('ollama')
    expect(creds.providerEnv).toEqual({})
  })
})

describe('inspectProviderCredentialStatus', () => {
  test('reports masked API key for active default model provider', () => {
    process.env.OPENCODE_API_KEY = 'oc-1234567890-abcd'
    const row = inspectProviderCredentialStatus('opencode-go/deepseek-v4.1-flash')
    expect(row).toEqual({
      key: 'OPENCODE_API_KEY',
      ok: true,
      detail: 'oc-1••••abcd',
    })
  })

  test('reports auth file status when covered by KALOS_OPENCODE_AUTH_FILE', () => {
    const dir = makeTempDir()
    const authPath = join(dir, 'opencode-auth.json')
    writeFileSync(
      authPath,
      JSON.stringify([
        {
          id: 'acc_1',
          integrationID: 'opencode',
          label: 'Go',
          active: true,
          value: { type: 'key', key: 'secret' },
        },
      ]),
    )
    process.env.KALOS_OPENCODE_AUTH_FILE = authPath

    const row = inspectProviderCredentialStatus('opencode-go/deepseek-v4.1-flash')
    expect(row).toEqual({
      key: 'OPENCODE_API_KEY',
      ok: true,
      detail: 'auth file (opencode-auth.json)',
    })
  })

  test('reports missing when provider credentials are absent', () => {
    const row = inspectProviderCredentialStatus('openai/gpt-6.2-sol')
    expect(row).toEqual({
      key: 'OPENAI_API_KEY',
      ok: false,
      detail: 'missing',
    })
  })
})
