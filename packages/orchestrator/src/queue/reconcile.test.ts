import { beforeEach, afterEach, describe, expect, test, vi } from 'vitest'
import type { Task } from '../db/index.js'

const { mockGetRunningTasks, mockUpdateTask, mockInspectContainer, mockTrackTask } = vi.hoisted(
  () => ({
    mockGetRunningTasks: vi.fn<() => Task[]>(() => []),
    mockUpdateTask: vi.fn(),
    mockInspectContainer: vi.fn(async () => ({ State: { Status: 'running', ExitCode: 0 } })),
    mockTrackTask: vi.fn(async () => {}),
  }),
)

vi.mock('../db/index.js', () => ({
  getRunningTasks: mockGetRunningTasks,
  updateTask: mockUpdateTask,
}))

vi.mock('../docker/client.js', () => ({
  createDockerClient: () => ({
    inspectContainer: mockInspectContainer,
    getContainerLogs: vi.fn(async () => ''),
    removeContainer: vi.fn(async () => {}),
  }),
}))

vi.mock('./worker.js', () => ({
  trackTask: mockTrackTask,
}))

const { reconcileOnStartup } = await import('./reconcile.js')

const prevExecutor = process.env.EXECUTOR

beforeEach(() => {
  mockGetRunningTasks.mockReset()
  mockUpdateTask.mockReset()
  mockInspectContainer.mockReset()
  mockTrackTask.mockReset()
  process.env.EXECUTOR = 'docker'
})

afterEach(() => {
  if (prevExecutor === undefined) delete process.env.EXECUTOR
  else process.env.EXECUTOR = prevExecutor
})

describe('reconcileOnStartup', () => {
  test('re-attaches running Docker containers through worker trackTask', async () => {
    const runningTask: Task = {
      id: 'reconcile-1',
      repo: 'owner/repo',
      baseBranch: 'main',
      description: 'surviving task',
      status: 'running',
      branch: 'kalos/task-reconcile-1',
      prUrl: null,
      containerId: 'cid-alive',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      completedAt: null,
      error: null,
      ciFixAttempts: 0,
      parentTaskId: null,
      modelId: 'anthropic/claude-sonnet-5-5',
    }
    mockGetRunningTasks.mockReturnValue([runningTask])
    mockInspectContainer.mockResolvedValue({ State: { Status: 'running', ExitCode: 0 } })

    await reconcileOnStartup()

    expect(mockTrackTask).toHaveBeenCalledTimes(1)
    expect(mockTrackTask).toHaveBeenCalledWith(runningTask, 'cid-alive')
  })
})
