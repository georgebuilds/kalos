import { describe, test, expect, vi, beforeEach } from 'vitest'

const {
  mockInsertTask,
  mockGetTask,
  mockGetLogsForTaskSince,
  mockGetRecentTasksFiltered,
  mockCancelTask,
} = vi.hoisted(() => ({
  mockInsertTask: vi.fn(() => {}),
  mockGetTask: vi.fn((_id: string) => undefined as any),
  mockGetLogsForTaskSince: vi.fn(() => [] as any[]),
  mockGetRecentTasksFiltered: vi.fn(() => [] as any[]),
  mockCancelTask: vi.fn(async () => true),
}))

vi.mock('../db/index.js', () => ({
  insertTask: mockInsertTask,
  getTask: mockGetTask,
  getLogsForTaskSince: mockGetLogsForTaskSince,
  getRecentTasks: () => [],
  getRecentTasksFiltered: mockGetRecentTasksFiltered,
  TASK_STATUSES: ['pending', 'running', 'completed', 'failed', 'cancelled'],
  // Stubs for the rest of the db exports.
  getTaskByBranch: () => undefined,
  updateTask: () => {},
  getPendingTasks: () => [],
  getRunningTasks: () => [],
  getNextPendingTask: () => null,
  getRunningTaskCount: () => 0,
  insertLog: () => {},
  getLogsForTask: () => [],
  getLogTailForTask: () => [],
  appendLogs: () => {},
  getSetting: () => null,
  setSetting: () => {},
  getDefaultModelId: () => null,
  setDefaultModelId: () => {},
  getRepoSettings: () => null,
  setRepoModelId: () => {},
  clearRepoSettings: () => {},
  listRepoSettings: () => [],
  isSetupComplete: () => false,
  insertPrReview: () => {},
  tryRecordWebhookDelivery: () => true,
  cleanupOldData: () => {},
}))

// tasks.ts imports cancelTask from worker; stub it so the test doesn't bring
// up the real worker (which would spin up the executor and DB).
vi.mock('../queue/worker.js', () => ({
  cancelTask: mockCancelTask,
}))

const { tasksRouter } = await import('./tasks.js')
const { RATE_LIMIT_MAX, resetTaskCreateRateLimit } = await import('../rate-limit.js')

function request(path: string, init?: RequestInit, env?: unknown) {
  return tasksRouter.request(path, init, env)
}

beforeEach(() => {
  mockInsertTask.mockClear()
  mockGetTask.mockClear()
  mockGetLogsForTaskSince.mockClear()
  mockGetRecentTasksFiltered.mockClear()
  mockCancelTask.mockClear()
  resetTaskCreateRateLimit()
  delete process.env.KALOS_API_KEY
  delete process.env.KALOS_TRUST_PROXY
})

describe('POST / — validateCreateTask', () => {
  test('returns 400 when body is not JSON object', async () => {
    const res = await request('/', {
      method: 'POST',
      body: '"just a string"',
      headers: { 'Content-Type': 'application/json' },
    })
    expect(res.status).toBe(400)
  })

  test('returns 400 when repo is missing', async () => {
    const res = await request('/', {
      method: 'POST',
      body: JSON.stringify({ description: 'do something' }),
      headers: { 'Content-Type': 'application/json' },
    })
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toContain('repo')
  })

  test('returns 400 when repo is empty string', async () => {
    const res = await request('/', {
      method: 'POST',
      body: JSON.stringify({ repo: '', description: 'do something' }),
      headers: { 'Content-Type': 'application/json' },
    })
    expect(res.status).toBe(400)
  })

  test('returns 400 when repo is wrong type', async () => {
    const res = await request('/', {
      method: 'POST',
      body: JSON.stringify({ repo: 42, description: 'do something' }),
      headers: { 'Content-Type': 'application/json' },
    })
    expect(res.status).toBe(400)
  })

  test('returns 400 when description is missing', async () => {
    const res = await request('/', {
      method: 'POST',
      body: JSON.stringify({ repo: 'owner/repo' }),
      headers: { 'Content-Type': 'application/json' },
    })
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toContain('description')
  })

  test('returns 400 when description is empty string', async () => {
    const res = await request('/', {
      method: 'POST',
      body: JSON.stringify({ repo: 'owner/repo', description: '' }),
      headers: { 'Content-Type': 'application/json' },
    })
    expect(res.status).toBe(400)
  })

  test('returns 201 with id for valid request', async () => {
    const res = await request('/', {
      method: 'POST',
      body: JSON.stringify({ repo: 'owner/repo', description: 'add tests' }),
      headers: { 'Content-Type': 'application/json' },
    })
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(typeof body.id).toBe('string')
    expect(body.id.length).toBeGreaterThan(0)
  })

  test('uses main as default baseBranch when not provided', async () => {
    await request('/', {
      method: 'POST',
      body: JSON.stringify({ repo: 'owner/repo', description: 'task' }),
      headers: { 'Content-Type': 'application/json' },
    })
    const [insertArg] = mockInsertTask.mock.calls[0]! as unknown as [{ baseBranch: string }]
    expect(insertArg.baseBranch).toBe('main')
  })

  test('uses provided baseBranch', async () => {
    await request('/', {
      method: 'POST',
      body: JSON.stringify({ repo: 'owner/repo', description: 'task', baseBranch: 'develop' }),
      headers: { 'Content-Type': 'application/json' },
    })
    const [insertArg] = mockInsertTask.mock.calls[0]! as unknown as [{ baseBranch: string }]
    expect(insertArg.baseBranch).toBe('develop')
  })

  test('extra fields are ignored (not included in insertTask)', async () => {
    await request('/', {
      method: 'POST',
      body: JSON.stringify({ repo: 'owner/repo', description: 'task', hacked: 'value' }),
      headers: { 'Content-Type': 'application/json' },
    })
    const [insertArg] = mockInsertTask.mock.calls[0]! as unknown as [Record<string, unknown>]
    expect(insertArg.hacked).toBeUndefined()
  })

  test('returns 400 for repo with .. path traversal', async () => {
    const res = await request('/', {
      method: 'POST',
      body: JSON.stringify({ repo: '../evil', description: 'task' }),
      headers: { 'Content-Type': 'application/json' },
    })
    expect(res.status).toBe(400)
  })

  test('returns 400 for repo missing slash', async () => {
    const res = await request('/', {
      method: 'POST',
      body: JSON.stringify({ repo: 'noslash', description: 'task' }),
      headers: { 'Content-Type': 'application/json' },
    })
    expect(res.status).toBe(400)
  })

  test('accepts repo with dots and hyphens and strips one .git suffix before storing', async () => {
    const res = await request('/', {
      method: 'POST',
      body: JSON.stringify({ repo: 'owner-name/repo.git', description: 'task' }),
      headers: { 'Content-Type': 'application/json' },
    })
    expect(res.status).toBe(201)
    const [insertArg] = mockInsertTask.mock.calls[0]! as unknown as [{ repo: string }]
    expect(insertArg.repo).toBe('owner-name/repo')
  })

  test('normalizes legacy modelId (including retired sonnet-4.5) and accepts provider/model#variant', async () => {
    const legacyRes = await request('/', {
      method: 'POST',
      body: JSON.stringify({
        repo: 'owner/repo',
        description: 'legacy model',
        modelId: 'sonnet-4.5',
      }),
      headers: { 'Content-Type': 'application/json' },
    })
    expect(legacyRes.status).toBe(201)
    const [legacyArg] = mockInsertTask.mock.calls[0]! as unknown as [{ modelId: string | null }]
    expect(legacyArg.modelId).toBe('anthropic/claude-sonnet-4-6')

    const variantRes = await request('/', {
      method: 'POST',
      body: JSON.stringify({
        repo: 'owner/repo',
        description: 'variant model',
        modelId: 'openai/gpt-6.2-sol#high',
      }),
      headers: { 'Content-Type': 'application/json' },
    })
    expect(variantRes.status).toBe(201)
    const [variantArg] = mockInsertTask.mock.calls[1]! as unknown as [{ modelId: string | null }]
    expect(variantArg.modelId).toBe('openai/gpt-6.2-sol#high')
  })

  test('returns 400 for malformed modelId', async () => {
    for (const bad of ['bogus', '../evil/model', '-bad/model', 'openai/gpt#']) {
      const res = await request('/', {
        method: 'POST',
        body: JSON.stringify({ repo: 'owner/repo', description: 'task', modelId: bad }),
        headers: { 'Content-Type': 'application/json' },
      })
      expect(res.status).toBe(400)
    }
    expect(mockInsertTask).not.toHaveBeenCalled()
  })
})

describe('API key auth', () => {
  test('returns 401 when KALOS_API_KEY is set and no key provided', async () => {
    process.env.KALOS_API_KEY = 'secret123'
    const res = await request('/', {
      method: 'POST',
      body: JSON.stringify({ repo: 'owner/repo', description: 'task' }),
      headers: { 'Content-Type': 'application/json' },
    })
    expect(res.status).toBe(401)
  })

  test('returns 401 when KALOS_API_KEY is set and wrong key provided', async () => {
    process.env.KALOS_API_KEY = 'secret123'
    const res = await request('/', {
      method: 'POST',
      body: JSON.stringify({ repo: 'owner/repo', description: 'task' }),
      headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'wrong' },
    })
    expect(res.status).toBe(401)
  })

  test('allows request when correct API key is provided', async () => {
    process.env.KALOS_API_KEY = 'secret123'
    const res = await request('/', {
      method: 'POST',
      body: JSON.stringify({ repo: 'owner/repo', description: 'task' }),
      headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'secret123' },
    })
    expect(res.status).toBe(201)
  })

  test('allows request when KALOS_API_KEY is not set', async () => {
    const res = await request('/', {
      method: 'POST',
      body: JSON.stringify({ repo: 'owner/repo', description: 'task' }),
      headers: { 'Content-Type': 'application/json' },
    })
    expect(res.status).toBe(201)
  })
})

describe('GET /', () => {
  test('returns task list', async () => {
    mockGetRecentTasksFiltered.mockImplementation(() => [{ id: 'task-1' }])
    const res = await request('/')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(Array.isArray(body)).toBe(true)
  })

  test('passes parsed status array to getRecentTasksFiltered', async () => {
    mockGetRecentTasksFiltered.mockImplementation(() => [])
    const res = await request('/?status=pending,running')
    expect(res.status).toBe(200)
    const call = mockGetRecentTasksFiltered.mock.calls[0]! as unknown as [string[] | null, number]
    expect(call[0]).toEqual(['pending', 'running'])
  })

  test('returns 400 for unknown status', async () => {
    const res = await request('/?status=bogus')
    expect(res.status).toBe(400)
  })
})

describe('POST /:id/cancel', () => {
  test('returns 404 when task not found', async () => {
    mockGetTask.mockImplementation(() => undefined)
    const res = await request('/missing/cancel', { method: 'POST' })
    expect(res.status).toBe(404)
  })

  test('returns 200 + cancelled status when worker cancels', async () => {
    mockGetTask.mockImplementation(() => ({ id: 'task-1', status: 'running' }) as any)
    mockCancelTask.mockImplementation(async () => true)
    // After cancel, getTask() reflects the new status.
    let calls = 0
    mockGetTask.mockImplementation(() => {
      calls++
      return { id: 'task-1', status: calls === 1 ? 'running' : 'cancelled' } as any
    })
    const res = await request('/task-1/cancel', { method: 'POST' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.status).toBe('cancelled')
  })

  test('returns 409 when worker reports task is not cancellable', async () => {
    mockGetTask.mockImplementation(() => ({ id: 'task-1', status: 'completed' }) as any)
    mockCancelTask.mockImplementation(async () => false)
    const res = await request('/task-1/cancel', { method: 'POST' })
    expect(res.status).toBe(409)
  })
})

describe('GET /:id', () => {
  test('returns 404 when task not found', async () => {
    mockGetTask.mockImplementation(() => undefined)
    const res = await request('/unknown-id')
    expect(res.status).toBe(404)
  })

  test('returns task when found', async () => {
    mockGetTask.mockImplementation(() => ({ id: 'task-1', status: 'pending' }))
    const res = await request('/task-1')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.id).toBe('task-1')
  })
})

describe('GET /:id/logs', () => {
  test('streams existing logs and cleans up interval cleanly when reader cancels', async () => {
    mockGetTask.mockImplementation(() => ({ id: 'task-stream', status: 'running' }) as any)
    mockGetLogsForTaskSince.mockImplementation(() => [{ id: 1, line: 'hello', ts: 123 }])

    const res = await request('/task-stream/logs')
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(new TextDecoder().decode(first.value)).toContain('hello')
    await reader.cancel()
  })
})

describe('rate limiting client IP derivation', () => {
  test('isolates clients by socket remoteAddress when KALOS_TRUST_PROXY=false and ignores X-Forwarded-For', async () => {
    process.env.KALOS_TRUST_PROXY = 'false'
    const envA = { incoming: { socket: { remoteAddress: '192.168.1.10' } } }
    const envB = { incoming: { socket: { remoteAddress: '192.168.1.11' } } }

    for (let i = 0; i < RATE_LIMIT_MAX; i++) {
      const res = await request(
        '/',
        {
          method: 'POST',
          body: JSON.stringify({ repo: 'owner/repo', description: `task ${i}` }),
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': `10.0.0.${i}`,
          },
        },
        envA,
      )
      expect(res.status).toBe(201)
    }

    // Same socket IP with a different spoofed X-Forwarded-For is still limited.
    const blocked = await request(
      '/',
      {
        method: 'POST',
        body: JSON.stringify({ repo: 'owner/repo', description: 'overflow' }),
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '203.0.113.99',
        },
      },
      envA,
    )
    expect(blocked.status).toBe(429)

    // A different socket IP gets its own independent bucket.
    const otherClient = await request(
      '/',
      {
        method: 'POST',
        body: JSON.stringify({ repo: 'owner/repo', description: 'allowed' }),
        headers: { 'Content-Type': 'application/json' },
      },
      envB,
    )
    expect(otherClient.status).toBe(201)
  })

  test('uses X-Forwarded-For first hop when KALOS_TRUST_PROXY=true', async () => {
    process.env.KALOS_TRUST_PROXY = 'true'
    const proxyEnv = { incoming: { socket: { remoteAddress: '127.0.0.1' } } }

    for (let i = 0; i < RATE_LIMIT_MAX; i++) {
      const res = await request(
        '/',
        {
          method: 'POST',
          body: JSON.stringify({ repo: 'owner/repo', description: `task ${i}` }),
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': '198.51.100.5, 10.0.0.1',
          },
        },
        proxyEnv,
      )
      expect(res.status).toBe(201)
    }

    const blocked = await request(
      '/',
      {
        method: 'POST',
        body: JSON.stringify({ repo: 'owner/repo', description: 'overflow' }),
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '198.51.100.5',
        },
      },
      proxyEnv,
    )
    expect(blocked.status).toBe(429)

    const differentForwarded = await request(
      '/',
      {
        method: 'POST',
        body: JSON.stringify({ repo: 'owner/repo', description: 'other' }),
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '198.51.100.6',
        },
      },
      proxyEnv,
    )
    expect(differentForwarded.status).toBe(201)
  })
})
