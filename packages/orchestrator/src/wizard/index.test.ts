import { describe, test, expect, afterEach } from 'vitest'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  GITHUB_APP_PERMISSIONS,
  WIZARD_PROVIDERS,
  buildWizardModelOptions,
  resolveAuthExportFilePath,
  validateCredentialsWithOpenCode,
  writeEnv,
} from './index.js'

const tmpDirs: string[] = []

function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'kalos-wizard-test-'))
  tmpDirs.push(d)
  return d
}

function makeStubOpenCode(dir: string, scriptBody: string): string {
  const bin = join(dir, 'opencode-stub')
  writeFileSync(bin, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 })
  chmodSync(bin, 0o755)
  return bin
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('wizard OpenCode validation', () => {
  test('GitHub App instructions include the Checks read permission needed for check_run events', () => {
    expect(GITHUB_APP_PERMISSIONS).toContainEqual({ name: 'Checks', level: 'Read-only' })
    expect(GITHUB_APP_PERMISSIONS).toContainEqual({ name: 'Contents', level: 'Read & Write' })
  })

  test('validates provider API key in isolated ephemeral XDG_* directories and cleans them up', async () => {
    const dir = makeTempDir()
    const recordFile = join(dir, 'record.json')
    const stub = makeStubOpenCode(
      dir,
      `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({
  args: process.argv.slice(2),
  xdgData: process.env.XDG_DATA_HOME,
  disableAutoupdate: process.env.OPENCODE_DISABLE_AUTOUPDATE,
  openaiKey: process.env.OPENAI_API_KEY,
  anthropicKey: process.env.ANTHROPIC_API_KEY,
}));
console.log('opencode/deepseek-v4.1-flash-free');
console.log('openai/gpt-6.2-sol');
console.log('openai/gpt-6-luna');
`,
    )

    const openaiChoice = WIZARD_PROVIDERS.find((p) => p.id === 'openai')!
    const res = await validateCredentialsWithOpenCode({
      choice: openaiChoice,
      credentialValue: 'sk-openai-valid',
      binary: stub,
    })

    expect(res.matchingModels).toEqual(['openai/gpt-6.2-sol', 'openai/gpt-6-luna'])
    expect(res.resolvedProviders).toEqual(['openai'])

    const recorded = JSON.parse(readFileSync(recordFile, 'utf8')) as {
      args: string[]
      xdgData: string
      disableAutoupdate: string
      openaiKey: string
      anthropicKey?: string
    }
    expect(recorded.args).toEqual(['models', '--standalone'])
    expect(recorded.disableAutoupdate).toBe('1')
    expect(recorded.openaiKey).toBe('sk-openai-valid')
    expect(recorded.anthropicKey).toBeUndefined()
    expect(existsSync(recorded.xdgData)).toBe(false)
  })

  test('rejects opencode/opencode-go validation if only free models are returned', async () => {
    const dir = makeTempDir()
    const stub = makeStubOpenCode(
      dir,
      `
console.log('opencode/deepseek-v4.1-flash-free');
console.log('opencode/big-pickle-free');
`,
    )

    const opencodeChoice = WIZARD_PROVIDERS.find((p) => p.id === 'opencode-go')!
    await expect(
      validateCredentialsWithOpenCode({
        choice: opencodeChoice,
        credentialValue: 'bad-key',
        binary: stub,
      }),
    ).rejects.toThrow(/No authenticated models resolved/)
  })

  test('validates auth export file by running auth import then models --standalone', async () => {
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

    const stub = makeStubOpenCode(
      dir,
      `
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'import') {
  process.exit(0);
}
if (args[0] === 'models') {
  console.log('opencode-go/deepseek-v4.1-flash');
  console.log('opencode-go/gemini-4-argon');
}
`,
    )

    const authChoice = WIZARD_PROVIDERS.find((p) => p.id === 'auth-file')!
    const res = await validateCredentialsWithOpenCode({
      choice: authChoice,
      credentialValue: authPath,
      binary: stub,
    })

    expect(res.resolvedProviders).toEqual(['opencode', 'opencode-go'])
    expect(res.matchingModels).toEqual([
      'opencode-go/deepseek-v4.1-flash',
      'opencode-go/gemini-4-argon',
    ])
  })

  test('buildWizardModelOptions filters curated catalog and falls back to discovered models for uncataloged providers', () => {
    const anthropicOpts = buildWizardModelOptions(['anthropic'], ['anthropic/claude-sonnet-5-5'])
    expect(anthropicOpts.every((m) => m.id.startsWith('anthropic/'))).toBe(true)
    expect(anthropicOpts.length).toBeGreaterThan(0)

    const openrouterOpts = buildWizardModelOptions(
      ['openrouter'],
      ['openrouter/anthropic/claude-sonnet-5-5', 'openrouter/openai/gpt-6.2-sol'],
    )
    expect(openrouterOpts.map((m) => m.id)).toEqual([
      'openrouter/anthropic/claude-sonnet-5-5',
      'openrouter/openai/gpt-6.2-sol',
    ])
  })

  test('writeEnv writes .env with 0600 permissions and tightens pre-existing looser files', () => {
    const dir = makeTempDir()
    const envPath = join(dir, '.env')
    writeFileSync(envPath, 'OLD_KEY=1\nKALOS_API_KEY=old\n', { mode: 0o644 })
    chmodSync(envPath, 0o644)

    writeEnv({ KALOS_API_KEY: 'new-secret', OPENAI_API_KEY: 'sk-test' }, envPath)

    expect(statSync(envPath).mode & 0o777).toBe(0o600)
    const content = readFileSync(envPath, 'utf8')
    expect(content).toContain('OLD_KEY=1')
    expect(content).toContain('KALOS_API_KEY=new-secret')
    expect(content).toContain('OPENAI_API_KEY=sk-test')
    expect(content).not.toContain('KALOS_API_KEY=old')
  })

  test('resolveAuthExportFilePath rejects empty or whitespace-only paths', () => {
    expect(() => resolveAuthExportFilePath('')).toThrow(/cannot be empty/)
    expect(() => resolveAuthExportFilePath('   ')).toThrow(/cannot be empty/)
    expect(resolveAuthExportFilePath('/tmp/opencode-auth.json')).toBe('/tmp/opencode-auth.json')
  })
})
