import { describe, test, expect, vi, afterEach } from 'vitest'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROJECT_ROOT, loadDotEnv } from './load-env.js'
import { ensureSetupReady } from './startup.js'

const tmpDirs: string[] = []
const touchedEnvKeys: string[] = []

function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'kalos-startup-test-'))
  tmpDirs.push(d)
  return d
}

afterEach(() => {
  for (const key of touchedEnvKeys.splice(0)) delete process.env[key]
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('loadDotEnv', () => {
  test('resolves PROJECT_ROOT to repository root containing package.json', () => {
    expect(existsSync(join(PROJECT_ROOT, 'package.json'))).toBe(true)
  })

  test('loads variables from .env without overriding existing process.env values', () => {
    const dir = makeTempDir()
    const envPath = join(dir, '.env')
    writeFileSync(
      envPath,
      'KALOS_TEST_LOADED=from-dotenv\nKALOS_TEST_EXISTING=from-dotenv-should-not-win\n',
      'utf8',
    )
    touchedEnvKeys.push('KALOS_TEST_LOADED', 'KALOS_TEST_EXISTING')
    process.env.KALOS_TEST_EXISTING = 'from-process-env'

    expect(loadDotEnv(envPath)).toBe(true)
    expect(process.env.KALOS_TEST_LOADED).toBe('from-dotenv')
    expect(process.env.KALOS_TEST_EXISTING).toBe('from-process-env')
  })

  test('returns false when .env does not exist', () => {
    const dir = makeTempDir()
    expect(loadDotEnv(join(dir, 'missing.env'))).toBe(false)
  })
})

describe('ensureSetupReady', () => {
  test('returns immediately when setup is already complete', async () => {
    const runWizard = vi.fn(async () => {})
    const markSetupComplete = vi.fn()

    await ensureSetupReady({
      isTTY: false,
      isSetupComplete: () => true,
      markSetupComplete,
      runWizard,
      env: {},
    })

    expect(runWizard).not.toHaveBeenCalled()
    expect(markSetupComplete).not.toHaveBeenCalled()
  })

  test('launches interactive wizard when stdin is a TTY', async () => {
    const runWizard = vi.fn(async () => {})
    const markSetupComplete = vi.fn()

    await ensureSetupReady({
      isTTY: true,
      isSetupComplete: () => false,
      markSetupComplete,
      runWizard,
      env: {},
    })

    expect(runWizard).toHaveBeenCalledTimes(1)
    expect(markSetupComplete).not.toHaveBeenCalled()
  })

  test('auto-completes setup without launching wizard on non-TTY boot when required env vars are configured', async () => {
    const runWizard = vi.fn(async () => {})
    const markSetupComplete = vi.fn()

    await ensureSetupReady({
      isTTY: false,
      isSetupComplete: () => false,
      markSetupComplete,
      runWizard,
      env: {
        GITHUB_APP_ID: '12345',
        GITHUB_INSTALLATION_ID: '67890',
        GITHUB_APP_PRIVATE_KEY_PATH: '/app/kalos.pem',
        KALOS_API_KEY: 'secret-key',
      },
    })

    expect(runWizard).not.toHaveBeenCalled()
    expect(markSetupComplete).toHaveBeenCalledTimes(1)
  })

  test('fails fast with actionable error on non-TTY boot when required env vars are missing', async () => {
    const runWizard = vi.fn(async () => {})
    const markSetupComplete = vi.fn()

    await expect(
      ensureSetupReady({
        isTTY: false,
        isSetupComplete: () => false,
        markSetupComplete,
        runWizard,
        env: { GITHUB_APP_ID: '12345' },
      }),
    ).rejects.toThrow(/GITHUB_INSTALLATION_ID.*GITHUB_APP_PRIVATE_KEY_PATH.*KALOS_API_KEY/)

    expect(runWizard).not.toHaveBeenCalled()
    expect(markSetupComplete).not.toHaveBeenCalled()
  })
})
