import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { PROVIDER_ENV_MAP } from '@kalos/shared/models'
import type { Task } from '../db/index.js'

vi.mock('../github/auth.js', () => ({
  getGithubConfig: () => ({ appId: '1', privateKey: 'pem', installationId: '2' }),
  getCachedInstallationToken: async () => 'ghs_test_token',
}))

const {
  SAFE_HOST_ENV_ALLOWLIST,
  DEFAULT_AGENT_ENTRY,
  buildAgentEnv,
  ChildProcessExecutor,
  sweepStaleSecrets,
} = await import('./child-process.js')
const { MAX_RETAINED_STDOUT_CHARS } = await import('./bounded.js')

const ALL_PROVIDER_ENV_VARS = Array.from(new Set(Object.values(PROVIDER_ENV_MAP)))

const SAMPLE_TASK: Task = {
  id: 'TASK01',
  repo: 'owner/repo',
  baseBranch: 'main',
  description: 'Fix bug',
  status: 'running',
  branch: 'kalos/task-TASK01',
  modelId: 'anthropic/claude-opus-4-7',
  prUrl: null,
  containerId: null,
  createdAt: Date.now(),
  updatedAt: Date.now(),
  completedAt: null,
  error: null,
  ciFixAttempts: 0,
  parentTaskId: null,
}

const tmpDirs: string[] = []

function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'kalos-cp-test-'))
  tmpDirs.push(d)
  return d
}

function clearTestEnv(): void {
  for (const key of ALL_PROVIDER_ENV_VARS) delete process.env[key]
  delete process.env.KALOS_OPENCODE_AUTH_FILE
  delete process.env.KALOS_OPENCODE_CONFIG_CONTENT
  delete process.env.KALOS_OPENCODE_CONFIG_FILE
  delete process.env.KALOS_WORKSPACE_ROOT
  delete process.env.KALOS_TOOLCHAIN_DIR
}

beforeEach(() => {
  clearTestEnv()
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
})

afterEach(() => {
  clearTestEnv()
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('buildAgentEnv', () => {
  test('only forwards allowlisted host env vars and strips secrets and host XDG_* paths', () => {
    expect(SAFE_HOST_ENV_ALLOWLIST.has('XDG_CONFIG_HOME')).toBe(false)
    expect(SAFE_HOST_ENV_ALLOWLIST.has('XDG_CACHE_HOME')).toBe(false)
    expect(SAFE_HOST_ENV_ALLOWLIST.has('XDG_DATA_HOME')).toBe(false)
    expect(SAFE_HOST_ENV_ALLOWLIST.has('XDG_STATE_HOME')).toBe(false)

    const env = buildAgentEnv(
      SAMPLE_TASK,
      {
        secretsFile: '/tmp/ws-root/.secrets-TASK01.json',
        workspace: '/tmp/ws',
        toolchainDir: '/tmp/mise',
        modelId: 'anthropic/claude-opus-4-7',
      },
      {
        PATH: '/usr/bin:/bin',
        HOME: '/home/kalos',
        LANG: 'en_US.UTF-8',
        XDG_CONFIG_HOME: '/home/kalos/.config',
        XDG_CACHE_HOME: '/home/kalos/.cache',
        XDG_DATA_HOME: '/home/kalos/.local/share',
        XDG_STATE_HOME: '/home/kalos/.local/state',
        KALOS_API_KEY: 'must-not-leak',
        GITHUB_WEBHOOK_SECRET: 'must-not-leak',
        GITHUB_APP_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----',
        ANTHROPIC_API_KEY: 'must-not-leak-via-env',
        OPENAI_API_KEY: 'must-not-leak-via-env',
        GITHUB_TOKEN: 'must-not-leak-via-env',
        AWS_SECRET_ACCESS_KEY: 'must-not-leak',
      },
    )

    expect(env.PATH).toBe('/usr/bin:/bin')
    expect(env.HOME).toBe('/home/kalos')
    expect(env.LANG).toBe('en_US.UTF-8')

    expect(env.XDG_CONFIG_HOME).toBeUndefined()
    expect(env.XDG_CACHE_HOME).toBeUndefined()
    expect(env.XDG_DATA_HOME).toBeUndefined()
    expect(env.XDG_STATE_HOME).toBeUndefined()

    expect(env.KALOS_API_KEY).toBeUndefined()
    expect(env.GITHUB_WEBHOOK_SECRET).toBeUndefined()
    expect(env.GITHUB_APP_PRIVATE_KEY).toBeUndefined()
    expect(env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.GITHUB_TOKEN).toBeUndefined()
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined()

    expect(env.TASK_ID).toBe('TASK01')
    expect(env.KALOS_SECRETS_FILE).toBe('/tmp/ws-root/.secrets-TASK01.json')
    expect(env.KALOS_MODEL_ID).toBe('anthropic/claude-opus-4-7')
    expect(env.AGENT_WORKSPACE).toBe('/tmp/ws')
    expect(env.MISE_DATA_DIR).toBe('/tmp/mise')
    expect(env.CHECKOUT_EXISTING_BRANCH).toBeUndefined()
  })

  test('sets CHECKOUT_EXISTING_BRANCH and FORCE_PUSH on CI fix tasks', () => {
    const env = buildAgentEnv(
      { ...SAMPLE_TASK, ciFixAttempts: 1 },
      {
        secretsFile: '/tmp/ws-root/.secrets-TASK01.json',
        workspace: '/tmp/ws',
        toolchainDir: '/tmp/mise',
      },
      {},
    )
    expect(env.CHECKOUT_EXISTING_BRANCH).toBe('1')
    expect(env.FORCE_PUSH).toBe('1')
  })
})

describe('ChildProcessExecutor secret file delivery', () => {
  test('sweepStaleSecrets removes only leftover .secrets-*.json files', () => {
    const wsRoot = makeTempDir()
    writeFileSync(join(wsRoot, '.secrets-old-task.json'), '{"GITHUB_TOKEN":"stale"}')
    writeFileSync(join(wsRoot, '.secrets-note.txt'), 'not a secret file')
    writeFileSync(join(wsRoot, 'keep.json'), '{}')

    expect(sweepStaleSecrets(wsRoot)).toBe(1)
    expect(existsSync(join(wsRoot, '.secrets-old-task.json'))).toBe(false)
    expect(existsSync(join(wsRoot, '.secrets-note.txt'))).toBe(true)
    expect(existsSync(join(wsRoot, 'keep.json'))).toBe(true)
    expect(sweepStaleSecrets(join(wsRoot, 'missing'))).toBe(0)
  })

  test('writes 0600 provider-scoped secret JSON to KALOS_SECRETS_FILE and cleans up after exit', async () => {
    const wsRoot = makeTempDir()
    const miseDir = makeTempDir()
    process.env.KALOS_WORKSPACE_ROOT = wsRoot
    process.env.KALOS_TOOLCHAIN_DIR = miseDir
    process.env.OPENAI_API_KEY = 'sk-openai-target'
    process.env.ANTHROPIC_API_KEY = 'sk-ant-unrelated'

    const script = [
      "const fs = require('node:fs');",
      'const f = process.env.KALOS_SECRETS_FILE;',
      'const mode = fs.statSync(f).mode & 0o777;',
      "const content = JSON.parse(fs.readFileSync(f, 'utf8'));",
      'console.log(JSON.stringify({',
      '  secretsFile: f,',
      '  mode,',
      '  content,',
      '  envHasGithub: Boolean(process.env.GITHUB_TOKEN),',
      '  envHasOpenai: Boolean(process.env.OPENAI_API_KEY),',
      '  envHasAnthropic: Boolean(process.env.ANTHROPIC_API_KEY),',
      '  envHasXdgData: Boolean(process.env.XDG_DATA_HOME),',
      '}));',
    ].join(' ')

    const executor = new ChildProcessExecutor({
      spawnCommand: { command: process.execPath, args: ['-e', script] },
    })

    const { executionId } = await executor.run({
      ...SAMPLE_TASK,
      id: 'TASK99',
      modelId: 'openai/gpt-6.2-sol',
    })
    const result = await executor.wait(executionId)

    expect(result.exitCode).toBe(0)
    const observed = JSON.parse(result.stdout.trim()) as {
      secretsFile: string
      mode: number
      content: { GITHUB_TOKEN: string; PROVIDER_ENV: Record<string, string> }
      envHasGithub: boolean
      envHasOpenai: boolean
      envHasAnthropic: boolean
      envHasXdgData: boolean
    }
    const expectedSecretsFile = join(wsRoot, '.secrets-TASK99.json')
    expect(observed.secretsFile).toBe(expectedSecretsFile)
    expect(observed.mode).toBe(0o600)
    expect(observed.content).toEqual({
      GITHUB_TOKEN: 'ghs_test_token',
      PROVIDER_ENV: { OPENAI_API_KEY: 'sk-openai-target' },
    })
    expect(observed.envHasGithub).toBe(false)
    expect(observed.envHasOpenai).toBe(false)
    expect(observed.envHasAnthropic).toBe(false)
    expect(observed.envHasXdgData).toBe(false)
    expect(existsSync(expectedSecretsFile)).toBe(false)

    await executor.cleanup(executionId)
    expect(existsSync(join(wsRoot, 'TASK99'))).toBe(false)
  })

  test('resolves default agent entrypoint as an absolute path independent of process.cwd()', () => {
    expect(DEFAULT_AGENT_ENTRY.endsWith('packages/agent/src/index.ts')).toBe(true)
    expect(existsSync(DEFAULT_AGENT_ENTRY)).toBe(true)
  })

  test('handles async spawn errors without crashing and deletes the ephemeral secrets file', async () => {
    const wsRoot = makeTempDir()
    const miseDir = makeTempDir()
    process.env.KALOS_WORKSPACE_ROOT = wsRoot
    process.env.KALOS_TOOLCHAIN_DIR = miseDir

    const executor = new ChildProcessExecutor({
      spawnCommand: { command: '/nonexistent/kalos-missing-binary', args: [] },
    })

    const { executionId } = await executor.run({
      ...SAMPLE_TASK,
      id: 'TASKSPAWNERR',
      modelId: 'anthropic/claude-sonnet-5-5',
    })
    const result = await executor.wait(executionId)

    expect(result.exitCode).toBe(-1)
    expect(result.stderr).toMatch(/ENOENT/)
    expect(existsSync(join(wsRoot, '.secrets-TASKSPAWNERR.json'))).toBe(false)

    await executor.cleanup(executionId)
    expect(existsSync(join(wsRoot, 'TASKSPAWNERR'))).toBe(false)
  })

  test('bounds captured stdout while retaining the final PR_URL bytes', async () => {
    const wsRoot = makeTempDir()
    const miseDir = makeTempDir()
    process.env.KALOS_WORKSPACE_ROOT = wsRoot
    process.env.KALOS_TOOLCHAIN_DIR = miseDir

    const script =
      `process.stdout.write('x'.repeat(${MAX_RETAINED_STDOUT_CHARS + 100}));` +
      "process.stdout.write('PR_URL=https://github.com/owner/repo/pull/9\\n');"
    const executor = new ChildProcessExecutor({
      spawnCommand: { command: process.execPath, args: ['-e', script] },
    })

    const { executionId } = await executor.run({ ...SAMPLE_TASK, id: 'TASKBIG' })
    const result = await executor.wait(executionId)

    expect(result.exitCode).toBe(0)
    expect(result.stdout.length).toBeLessThanOrEqual(MAX_RETAINED_STDOUT_CHARS)
    expect(result.stdout).toContain('PR_URL=https://github.com/owner/repo/pull/9')
    await executor.cleanup(executionId)
  })

  test('fails fast before creating workspace or secret file when provider credentials are missing', async () => {
    const wsRoot = makeTempDir()
    process.env.KALOS_WORKSPACE_ROOT = wsRoot

    const executor = new ChildProcessExecutor()
    await expect(
      executor.run({ ...SAMPLE_TASK, id: 'TASKFAIL', modelId: 'google/gemini-4-carbon' }),
    ).rejects.toThrow(/GOOGLE_GENERATIVE_AI_API_KEY/)

    expect(existsSync(join(wsRoot, 'TASKFAIL'))).toBe(false)
    expect(existsSync(join(wsRoot, '.secrets-TASKFAIL.json'))).toBe(false)
  })
})

describe('ChildProcessExecutor cancellation', () => {
  test('cleanup terminates process group (escalating to SIGKILL) and deletes workspace and secrets file', async () => {
    const wsRoot = makeTempDir()
    const ws = join(wsRoot, 'TASK01')
    const secretsFile = join(wsRoot, '.secrets-TASK01.json')
    const marker = join(ws, 'file.txt')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(ws, { recursive: true })
    writeFileSync(marker, 'hello')
    writeFileSync(secretsFile, '{"GITHUB_TOKEN":"x"}', { mode: 0o600 })

    // Spawn a detached child that traps SIGTERM and spawns a grandchild sleep,
    // verifying cleanup escalates to SIGKILL on the process group.
    const proc = spawn(
      process.execPath,
      [
        '-e',
        [
          "const { spawn } = require('node:child_process');",
          "process.on('SIGTERM', () => {});",
          "spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });",
          "console.log('READY');",
          'setTimeout(() => {}, 60000);',
        ].join(' '),
      ],
      { detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
    )

    // Wait until the child prints READY so its SIGTERM trap is installed.
    await new Promise<void>((resolve) => {
      proc.stdout.once('data', () => resolve())
    })

    const executor = new ChildProcessExecutor({ killGraceMs: 150 })
    // Register the real process directly into the executor's internal map to
    // exercise cleanup() without invoking tsx / real git / real opencode.
    const executions = (executor as unknown as { executions: Map<string, unknown> }).executions
    executions.set('exec-1', {
      proc,
      workspace: ws,
      secretsFile,
      allLines: [],
      stdoutText: '',
      stderrText: '',
      done: false,
      exitCode: null,
      forceDone: vi.fn(),
    })

    await executor.cleanup('exec-1')

    expect(proc.exitCode !== null || proc.signalCode !== null).toBe(true)
    expect(existsSync(ws)).toBe(false)
    expect(existsSync(secretsFile)).toBe(false)
  })
})
