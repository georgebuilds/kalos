import { describe, test, expect, vi, beforeEach } from 'vitest'

const { mockSpawnSync } = vi.hoisted(() => ({
  mockSpawnSync: vi.fn(() => ({
    status: 0,
    stdout: Buffer.from(''),
    stderr: Buffer.from(''),
  })),
}))

vi.mock('node:child_process', () => ({
  spawnSync: mockSpawnSync,
}))

const { createBranch } = await import('./git.js')

beforeEach(() => {
  mockSpawnSync.mockClear()
})

describe('createBranch auth header', () => {
  test('uses gitWithAuth with bearer token header when fetching an existing branch', () => {
    createBranch('kalos/task-42', 'main', '/tmp/ws', true, 'ghs_private_token')

    expect(mockSpawnSync).toHaveBeenCalledTimes(2)
    expect(mockSpawnSync.mock.calls[0]).toEqual([
      'git',
      [
        '-c',
        'http.extraheader=AUTHORIZATION: bearer ghs_private_token',
        'fetch',
        'origin',
        '+refs/heads/kalos/task-42:refs/remotes/origin/kalos/task-42',
      ],
      { cwd: '/tmp/ws', stdio: ['ignore', 'pipe', 'pipe'] },
    ])
    expect(mockSpawnSync.mock.calls[1]).toEqual([
      'git',
      ['checkout', '-B', 'kalos/task-42', 'refs/remotes/origin/kalos/task-42'],
      { cwd: '/tmp/ws', stdio: ['ignore', 'pipe', 'pipe'] },
    ])
  })
})
