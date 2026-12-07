import { describe, test, expect, vi, beforeEach } from 'vitest'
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
  mockGetContainerLogs: vi.fn(async () => 'PR_URL=https://github.com/o/r/pull/1\n'),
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

const SAMPLE_TASK: Task = {
  id: 'TASK01',
  repo: 'owner/repo',
  baseBranch: 'main',
  description: 'Fix bug',
  status: 'running',
  branch: 'kalos/task-TASK01',
  modelId: 'sonnet-4.6',
  prUrl: null,
  containerId: null,
  createdAt: Date.now(),
  updatedAt: Date.now(),
  completedAt: null,
  error: null,
  ciFixAttempts: 0,
  parentTaskId: null,
}

beforeEach(() => {
  mockCreateContainer.mockClear()
  mockPutContainerArchive.mockClear()
  mockStartContainer.mockClear()
  mockStopContainer.mockClear()
  mockRemoveContainer.mockClear()
  mockInspectContainer.mockClear()
  mockGetContainerLogs.mockClear()
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
  delete process.env.AGENT_MEMORY_MB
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
  test('injects secrets via /run/secrets/agent.json tar, mounts mise :ro, and defaults to 2048 MB RAM', async () => {
    const exec = new DockerExecutor()
    const { executionId } = await exec.run(SAMPLE_TASK)
    expect(executionId).toBe('container-123')
    await exec.wait(executionId)

    expect(mockCreateContainer).toHaveBeenCalledTimes(1)
    const createOpts = (mockCreateContainer.mock.calls[0] as unknown as [any])[0]
    expect(createOpts.env.GITHUB_TOKEN).toBeUndefined()
    expect(createOpts.env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(createOpts.env.TASK_ID).toBe('TASK01')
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
      ANTHROPIC_API_KEY: 'sk-ant-test',
    })
  })

  test('respects configurable AGENT_MEMORY_MB', async () => {
    process.env.AGENT_MEMORY_MB = '4096'
    const exec = new DockerExecutor()
    const { executionId } = await exec.run(SAMPLE_TASK)
    await exec.wait(executionId)

    const createOpts = (mockCreateContainer.mock.calls[0] as unknown as [any])[0]
    expect(createOpts.memoryBytes).toBe(4096 * 1024 * 1024)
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
