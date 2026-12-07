import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROVIDER_ENV_MAP } from '@kalos/shared/models'
import type { Task } from '../db/index.js'

const {
  mockCreateContainer,
  mockPutContainerArchive,
  mockStartContainer,
  mockStopContainer,
  mockRemoveContainer,
  mockInspectContainer,
  mockGetContainerLogs,
} = vi.hoisted(() => ({
  mockCreateContainer: vi.fn(async () => ({ id: 'container-123' })),
  mockPutContainerArchive: vi.fn(async () => {}),
  mockStartContainer: vi.fn(async () => {}),
  mockStopContainer: vi.fn(async () => {}),
  mockRemoveContainer: vi.fn(async () => {}),
  mockInspectContainer: vi.fn(async () => ({ State: { Status: 'exited', ExitCode: 0 } })),
  mockGetContainerLogs: vi.fn(
    async (_id: string, _since?: number, _until?: number) =>
      'PR_URL=https://github.com/o/r/pull/1\n',
  ),
}))

vi.mock('../docker/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../docker/client.js')>()
  return {
    ...actual,
    createDockerClient: () => ({
      createContainer: mockCreateContainer,
      putContainerArchive: mockPutContainerArchive,
      startContainer: mockStartContainer,
      stopContainer: mockStopContainer,
      removeContainer: mockRemoveContainer,
      inspectContainer: mockInspectContainer,
      getContainerLogs: mockGetContainerLogs,
    }),
  }
})

vi.mock('../github/auth.js', () => ({
  getGithubConfig: () => ({ appId: '1', privateKey: 'pem', installationId: '2' }),
  getCachedInstallationToken: async () => 'ghs_test_token',
}))

const { DockerExecutor } = await import('./docker.js')
const { createSingleFileTar } = await import('../docker/client.js')

const ALL_PROVIDER_ENV_VARS = Array.from(new Set(Object.values(PROVIDER_ENV_MAP)))
const tmpDirs: string[] = []

function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'kalos-docker-test-'))
  tmpDirs.push(d)
  return d
}

const SAMPLE_TASK: Task = {
  id: 'TASK01',
  repo: 'owner/repo',
  baseBranch: 'main',
  description: 'Fix bug',
  status: 'running',
  branch: 'kalos/task-TASK01',
  modelId: 'anthropic/claude-sonnet-5-5',
  prUrl: null,
  containerId: null,
  createdAt: Date.now(),
  updatedAt: Date.now(),
  completedAt: null,
  error: null,
  ciFixAttempts: 0,
  parentTaskId: null,
}

function clearProviderEnv(): void {
  for (const key of ALL_PROVIDER_ENV_VARS) delete process.env[key]
  delete process.env.KALOS_OPENCODE_AUTH_FILE
  delete process.env.KALOS_OPENCODE_CONFIG_CONTENT
  delete process.env.KALOS_OPENCODE_CONFIG_FILE
  delete process.env.AGENT_MEMORY_MB
}

beforeEach(() => {
  mockCreateContainer.mockClear()
  mockPutContainerArchive.mockClear()
  mockStartContainer.mockClear()
  mockStopContainer.mockClear()
  mockRemoveContainer.mockClear()
  mockInspectContainer.mockClear()
  mockGetContainerLogs.mockClear()
  clearProviderEnv()
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
})

afterEach(() => {
  clearProviderEnv()
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function extractTarSingleFile(tar: Buffer): {
  name: string
  mode: number
  uid: number
  gid: number
  content: string
} {
  const header = tar.subarray(0, 512)
  const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
  const mode = parseInt(header.subarray(100, 108).toString('ascii').replace(/\0.*$/, ''), 8)
  const uid = parseInt(header.subarray(108, 116).toString('ascii').replace(/\0.*$/, ''), 8)
  const gid = parseInt(header.subarray(116, 124).toString('ascii').replace(/\0.*$/, ''), 8)
  const size = parseInt(header.subarray(124, 136).toString('ascii').replace(/\0.*$/, ''), 8)
  const content = tar.subarray(512, 512 + size).toString('utf8')
  return { name, mode, uid, gid, content }
}

describe('DockerExecutor', () => {
  test('injects least-privilege provider-scoped secrets via /run/secrets/agent.json tar, mounts mise :ro, and defaults to 2048 MB RAM', async () => {
    process.env.OPENAI_API_KEY = 'sk-openai-unrelated'
    process.env.OPENCODE_API_KEY = 'sk-opencode-unrelated'

    const exec = new DockerExecutor()
    const { executionId } = await exec.run(SAMPLE_TASK)
    expect(executionId).toBe('container-123')
    await exec.wait(executionId)

    expect(mockCreateContainer).toHaveBeenCalledTimes(1)
    const createOpts = (mockCreateContainer.mock.calls[0] as unknown as [any])[0]
    expect(createOpts.env.GITHUB_TOKEN).toBeUndefined()
    expect(createOpts.env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(createOpts.env.OPENAI_API_KEY).toBeUndefined()
    expect(createOpts.env.OPENCODE_API_KEY).toBeUndefined()
    expect(createOpts.env.TASK_ID).toBe('TASK01')
    expect(createOpts.env.KALOS_MODEL_ID).toBe('anthropic/claude-sonnet-5-5')
    expect(createOpts.binds).toEqual(['kalos-mise-cache:/cache/mise:ro'])
    expect(createOpts.memoryBytes).toBe(2048 * 1024 * 1024)
    expect(createOpts.capDrop).toEqual(['ALL'])

    expect(mockPutContainerArchive).toHaveBeenCalledTimes(1)
    const [cid, targetDir, tarBuf] = mockPutContainerArchive.mock.calls[0] as unknown as [
      string,
      string,
      Buffer,
    ]
    expect(cid).toBe('container-123')
    expect(targetDir).toBe('/run/secrets')

    const entry = extractTarSingleFile(tarBuf)
    expect(entry.name).toBe('agent.json')
    expect(entry.mode).toBe(0o600)
    expect(entry.uid).toBe(1000)
    expect(entry.gid).toBe(1000)
    expect(JSON.parse(entry.content)).toEqual({
      GITHUB_TOKEN: 'ghs_test_token',
      PROVIDER_ENV: {
        ANTHROPIC_API_KEY: 'sk-ant-test',
      },
    })
  })

  test('injects filtered OPENCODE_AUTH_EXPORT for opencode-go tasks without exposing unrelated integrations', async () => {
    delete process.env.ANTHROPIC_API_KEY
    const dir = makeTempDir()
    const authFile = join(dir, 'opencode-auth.json')
    writeFileSync(
      authFile,
      JSON.stringify([
        {
          id: 'acc_go',
          integrationID: 'opencode',
          label: 'OpenCode Go',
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
      ]),
    )
    process.env.KALOS_OPENCODE_AUTH_FILE = authFile

    const exec = new DockerExecutor()
    const { executionId } = await exec.run({
      ...SAMPLE_TASK,
      modelId: 'opencode-go/deepseek-v4.1-flash',
    })
    await exec.wait(executionId)

    const [, , tarBuf] = mockPutContainerArchive.mock.calls[0] as unknown as [
      string,
      string,
      Buffer,
    ]
    const payload = JSON.parse(extractTarSingleFile(tarBuf).content) as {
      GITHUB_TOKEN: string
      PROVIDER_ENV: Record<string, string>
      OPENCODE_AUTH_EXPORT?: string
    }
    expect(payload.GITHUB_TOKEN).toBe('ghs_test_token')
    expect(payload.PROVIDER_ENV).toEqual({})
    expect(payload.OPENCODE_AUTH_EXPORT).toBeDefined()
    const authEntries = JSON.parse(payload.OPENCODE_AUTH_EXPORT!) as Array<{
      integrationID: string
    }>
    expect(authEntries).toHaveLength(1)
    expect(authEntries[0]!.integrationID).toBe('opencode')
  })

  test('fails fast before container creation when resolved provider credentials are missing', async () => {
    const exec = new DockerExecutor()
    await expect(exec.run({ ...SAMPLE_TASK, modelId: 'openai/gpt-6.2-sol' })).rejects.toThrow(
      /OPENAI_API_KEY/,
    )
    expect(mockCreateContainer).not.toHaveBeenCalled()
    expect(mockPutContainerArchive).not.toHaveBeenCalled()
  })

  test('forwards KALOS_OPENCODE_CONFIG_CONTENT into container env when configured', async () => {
    const cfg = JSON.stringify({ provider: { custom: {} } })
    process.env.KALOS_OPENCODE_CONFIG_CONTENT = cfg

    const exec = new DockerExecutor()
    const { executionId } = await exec.run(SAMPLE_TASK)
    await exec.wait(executionId)

    const createOpts = (mockCreateContainer.mock.calls[0] as unknown as [any])[0]
    expect(createOpts.env.KALOS_OPENCODE_CONFIG_CONTENT).toBe(cfg)
  })

  test('respects configurable AGENT_MEMORY_MB', async () => {
    process.env.AGENT_MEMORY_MB = '4096'
    const exec = new DockerExecutor()
    const { executionId } = await exec.run(SAMPLE_TASK)
    await exec.wait(executionId)

    const createOpts = (mockCreateContainer.mock.calls[0] as unknown as [any])[0]
    expect(createOpts.memoryBytes).toBe(4096 * 1024 * 1024)
  })

  test('bounds intermediate polls with until=fetchAt so trailing logs in the same second are not skipped', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_100_400)
    mockInspectContainer
      .mockResolvedValueOnce({ State: { Status: 'running', ExitCode: 0 } })
      .mockResolvedValueOnce({ State: { Status: 'exited', ExitCode: 0 } })
    mockGetContainerLogs
      .mockResolvedValueOnce('[opencode] working\n')
      .mockResolvedValueOnce('PR_URL=https://github.com/o/r/pull/77\n')

    const exec = new DockerExecutor()
    const { executionId } = await exec.run(SAMPLE_TASK)
    const res = await exec.wait(executionId)

    expect(res.exitCode).toBe(0)
    expect(res.stdout).toContain('PR_URL=https://github.com/o/r/pull/77')
    expect(mockGetContainerLogs).toHaveBeenNthCalledWith(1, 'container-123', 0, 1_700_000_100)
    expect(mockGetContainerLogs).toHaveBeenNthCalledWith(2, 'container-123', 1_700_000_100)
    vi.restoreAllMocks()
  })

  test('removes container if secret injection or container start fails', async () => {
    mockStartContainer.mockRejectedValueOnce(new Error('start failed'))
    const exec = new DockerExecutor()
    await expect(exec.run(SAMPLE_TASK)).rejects.toThrow('start failed')
    expect(mockRemoveContainer).toHaveBeenCalledWith('container-123')
  })

  test('createSingleFileTar computes a valid POSIX ustar header checksum', () => {
    const tar = createSingleFileTar('agent.json', Buffer.from('{"a":1}'), { mode: 0o600 })
    const header = tar.subarray(0, 512)
    const stored = parseInt(header.subarray(148, 156).toString('ascii').trim(), 8)
    let computed = 0
    for (let i = 0; i < 512; i++) {
      computed += i >= 148 && i < 156 ? 0x20 : header[i]!
    }
    expect(stored).toBe(computed)
    expect(tar.length % 512).toBe(0)
  })
})
