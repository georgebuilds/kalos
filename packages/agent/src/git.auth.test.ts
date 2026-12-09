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
  test('passes the bearer token through git config env instead of argv', () => {
    delete process.env.GIT_CONFIG_COUNT
    createBranch('kalos/task-42', 'main', '/tmp/ws', true, 'ghs_private_token')

    expect(mockSpawnSync).toHaveBeenCalledTimes(2)

    const fetchCall = mockSpawnSync.mock.calls[0] as unknown as [
      string,
      string[],
      { env: NodeJS.ProcessEnv },
    ]
    expect(fetchCall[0]).toBe('git')
    expect(fetchCall[1]).toEqual([
      'fetch',
      'origin',
      '+refs/heads/kalos/task-42:refs/remotes/origin/kalos/task-42',
    ])
    expect(fetchCall[1].join(' ')).not.toContain('ghs_private_token')
    expect(fetchCall[2].env.GIT_CONFIG_COUNT).toBe('1')
    expect(fetchCall[2].env.GIT_CONFIG_KEY_0).toBe('http.extraheader')
    expect(fetchCall[2].env.GIT_CONFIG_VALUE_0).toBe('AUTHORIZATION: bearer ghs_private_token')

    expect(mockSpawnSync.mock.calls[1]).toEqual([
      'git',
      ['checkout', '-B', 'kalos/task-42', 'refs/remotes/origin/kalos/task-42'],
      { cwd: '/tmp/ws', stdio: ['ignore', 'pipe', 'pipe'] },
    ])
  })
})
