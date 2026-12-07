import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import type { Task } from '../db/index.js'

vi.mock('../github/auth.js', () => ({
  getGithubConfig: () => ({ appId: '1', privateKey: 'pem', installationId: '2' }),
  getCachedInstallationToken: async () => 'ghs_test_token',
}))

const { buildAgentEnv, ChildProcessExecutor } = await import('./child-process.js')

const SAMPLE_TASK: Task = {
  id: 'TASK01',
  repo: 'owner/repo',
  baseBranch: 'main',
  description: 'Fix bug',
  status: 'running',
  branch: 'kalos/task-TASK01',
  modelId: 'opus-4.7',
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

beforeEach(() => {
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
})

afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('buildAgentEnv', () => {
  test('only forwards allowlisted host env vars and strips orchestrator secrets', () => {
    const env = buildAgentEnv(
      SAMPLE_TASK,
      {
        githubToken: 'ghs_tok',
        anthropicApiKey: 'sk-ant-agent',
        workspace: '/tmp/ws',
        toolchainDir: '/tmp/mise',
      },
      {
        PATH: '/usr/bin:/bin',
        HOME: '/home/kalos',
        LANG: 'en_US.UTF-8',
        KALOS_API_KEY: 'must-not-leak',
        GITHUB_WEBHOOK_SECRET: 'must-not-leak',
        GITHUB_APP_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----',
        AWS_SECRET_ACCESS_KEY: 'must-not-leak',
      },
    )

    expect(env.PATH).toBe('/usr/bin:/bin')
    expect(env.HOME).toBe('/home/kalos')
    expect(env.LANG).toBe('en_US.UTF-8')

    expect(env.KALOS_API_KEY).toBeUndefined()
    expect(env.GITHUB_WEBHOOK_SECRET).toBeUndefined()
    expect(env.GITHUB_APP_PRIVATE_KEY).toBeUndefined()
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined()

    expect(env.TASK_ID).toBe('TASK01')
    expect(env.GITHUB_TOKEN).toBe('ghs_tok')
    expect(env.ANTHROPIC_API_KEY).toBe('sk-ant-agent')
    expect(env.KALOS_MODEL_ID).toBe('opus-4.7')
    expect(env.AGENT_WORKSPACE).toBe('/tmp/ws')
    expect(env.MISE_DATA_DIR).toBe('/tmp/mise')
    expect(env.CHECKOUT_EXISTING_BRANCH).toBeUndefined()
  })

  test('sets CHECKOUT_EXISTING_BRANCH and FORCE_PUSH on CI fix tasks', () => {
    const env = buildAgentEnv(
      { ...SAMPLE_TASK, ciFixAttempts: 1 },
      {
        githubToken: 'ghs_tok',
        anthropicApiKey: 'sk-ant-agent',
        workspace: '/tmp/ws',
        toolchainDir: '/tmp/mise',
      },
      {},
    )
    expect(env.CHECKOUT_EXISTING_BRANCH).toBe('1')
    expect(env.FORCE_PUSH).toBe('1')
  })
})

describe('ChildProcessExecutor cancellation', () => {
  test('cleanup terminates process group (escalating to SIGKILL) and deletes workspace', async () => {
    const ws = makeTempDir()
    const marker = join(ws, 'file.txt')
    writeFileSync(marker, 'hello')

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
    // exercise cleanup() without invoking tsx / real git / real claude.
    const executions = (executor as unknown as { executions: Map<string, unknown> }).executions
    executions.set('exec-1', {
      proc,
      workspace: ws,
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
  })
})
