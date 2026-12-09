import { describe, test, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const {
  mockInsertTask,
  mockGetTask,
  mockGetLogsForTaskSince,
  mockGetRecentTasksFiltered,
  mockCancelTask,
} = vi.hoisted(() => ({
  mockInsertTask: vi.fn((_task: unknown) => {}),
  mockGetTask: vi.fn((_id: string) => undefined as any),
  mockGetLogsForTaskSince: vi.fn((_id: string, _since: number, _limit?: number) => [] as any[]),
  mockGetRecentTasksFiltered: vi.fn((_status: unknown, _limit: number) => [] as any[]),
  mockCancelTask: vi.fn(async (_id: string) => true),
}))

vi.mock('../db/index.js', () => ({
  insertTask: mockInsertTask,
  getTask: mockGetTask,
  getLogsForTaskSince: mockGetLogsForTaskSince,
  getRecentTasksFiltered: mockGetRecentTasksFiltered,
  TASK_STATUSES: ['pending', 'running', 'completed', 'failed', 'cancelled'],
}))

vi.mock('../queue/worker.js', () => ({
  cancelTask: mockCancelTask,
}))

const { mcpRouter, MCP_MAX_BODY_BYTES } = await import('./router.js')
const { MCP_SERVER_VERSION, TASK_LOG_PAGE_SIZE } = await import('./server.js')
const { RATE_LIMIT_MAX, resetTaskCreateRateLimit } = await import('../rate-limit.js')

const here = dirname(fileURLToPath(import.meta.url))
const pkgVersion = (
  JSON.parse(readFileSync(join(here, '..', '..', 'package.json'), 'utf8')) as { version: string }
).version

const MCP_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
}

async function parseMcpResponse(res: Response): Promise<any> {
  const ct = res.headers.get('content-type') ?? ''
  const text = await res.text()
  if (ct.includes('text/event-stream')) {
    const dataLine = text
      .split('\n')
      .find((line) => line.startsWith('data: '))
      ?.slice('data: '.length)
    return dataLine ? JSON.parse(dataLine) : null
  }
  return JSON.parse(text)
}

function mcpPost(
  rpcBody: Record<string, unknown>,
  opts: { headers?: Record<string, string>; remoteAddress?: string } = {},
) {
  const env = opts.remoteAddress
    ? { incoming: { socket: { remoteAddress: opts.remoteAddress } } }
    : undefined
  return mcpRouter.request(
    'http://localhost:3000/',
    {
      method: 'POST',
      headers: { ...MCP_HEADERS, ...opts.headers },
      body: JSON.stringify(rpcBody),
    },
    env,
  )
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

describe('MCP server metadata and concurrency', () => {
  test('reports orchestrator package.json version on initialize', async () => {
    expect(MCP_SERVER_VERSION).toBe(pkgVersion)
    const res = await mcpPost({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      },
    })
    expect(res.status).toBe(200)
    const body = await parseMcpResponse(res)
    expect(body.result.serverInfo).toEqual({ name: 'kalos', version: pkgVersion })
  })

  test('handles concurrent stateless requests without transport race', async () => {
    mockGetRecentTasksFiltered.mockReturnValue([{ id: 't1', status: 'pending' }])

    const requests = Array.from({ length: 10 }, (_, idx) =>
      mcpPost({
        jsonrpc: '2.0',
        id: idx + 1,
        method: 'tools/call',
        params: { name: 'list_tasks', arguments: { limit: 5 } },
      }),
    )

    const responses = await Promise.all(requests)
    for (let i = 0; i < responses.length; i++) {
      expect(responses[i]!.status).toBe(200)
      const body = await parseMcpResponse(responses[i]!)
      expect(body.id).toBe(i + 1)
      expect(body.error).toBeUndefined()
      expect(JSON.parse(body.result.content[0].text)).toEqual([{ id: 't1', status: 'pending' }])
    }
  })
})

describe('MCP security controls', () => {
  test('allows non-browser requests without Origin header', async () => {
    const res = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    expect(res.status).toBe(200)
  })

  test('allows same-origin browser requests', async () => {
    const res = await mcpPost(
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { headers: { Origin: 'http://localhost:3000' } },
    )
    expect(res.status).toBe(200)
  })

  test('rejects cross-origin browser requests with 403', async () => {
    const res = await mcpPost(
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { headers: { Origin: 'https://evil.example.com' } },
    )
    expect(res.status).toBe(403)
  })

  test('rejects malformed or null Origin header with 403', async () => {
    const res = await mcpPost(
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { headers: { Origin: 'null' } },
    )
    expect(res.status).toBe(403)
  })

  test('honours X-Forwarded-Proto and X-Forwarded-Host when KALOS_TRUST_PROXY=true', async () => {
    process.env.KALOS_TRUST_PROXY = 'true'
    const res = await mcpPost(
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      {
        headers: {
          Origin: 'https://kalos.example.com',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'kalos.example.com',
        },
      },
    )
    expect(res.status).toBe(200)
  })

  test('rejects requests exceeding 64 KB Content-Length with 413', async () => {
    const res = await mcpRouter.request('http://localhost:3000/', {
      method: 'POST',
      headers: {
        ...MCP_HEADERS,
        'Content-Length': String(MCP_MAX_BODY_BYTES + 1),
      },
      body: '{}',
    })
    expect(res.status).toBe(413)
  })

  test('rejects streaming request bodies exceeding 64 KB without Content-Length', async () => {
    const oversized = new TextEncoder().encode(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'create_task',
          arguments: { repo: 'owner/repo', description: 'a'.repeat(MCP_MAX_BODY_BYTES + 100) },
        },
      }),
    )
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(oversized.subarray(0, 32768))
        controller.enqueue(oversized.subarray(32768))
        controller.close()
      },
    })
    const req = new Request('http://localhost:3000/', {
      method: 'POST',
      headers: MCP_HEADERS,
      body: stream,
      // @ts-expect-error duplex is required by Node's undici Request for streaming bodies
      duplex: 'half',
    })
    const res = await mcpRouter.fetch(req)
    expect(res.status).toBe(413)
  })

  test('enforces X-Api-Key when KALOS_API_KEY is set', async () => {
    process.env.KALOS_API_KEY = 'top-secret'
    const unauth = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    expect(unauth.status).toBe(401)

    const auth = await mcpPost(
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { headers: { 'X-Api-Key': 'top-secret' } },
    )
    expect(auth.status).toBe(200)
  })

  test('returns 405 for unsupported methods', async () => {
    const res = await mcpRouter.request('http://localhost:3000/', { method: 'PUT' })
    expect(res.status).toBe(405)
  })
})

describe('MCP tools and rate limiting', () => {
  test('rate limits create_task per client IP', async () => {
    for (let i = 0; i < RATE_LIMIT_MAX; i++) {
      const res = await mcpPost(
        {
          jsonrpc: '2.0',
          id: i + 1,
          method: 'tools/call',
          params: {
            name: 'create_task',
            arguments: { repo: 'owner/repo', description: `task ${i}` },
          },
        },
        { remoteAddress: '10.0.0.1' },
      )
      expect(res.status).toBe(200)
      const body = await parseMcpResponse(res)
      expect(body.result.isError).toBeUndefined()
    }

    // 21st request from the same IP is rate limited.
    const limited = await mcpPost(
      {
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: {
          name: 'create_task',
          arguments: { repo: 'owner/repo', description: 'overflow' },
        },
      },
      { remoteAddress: '10.0.0.1' },
    )
    expect(limited.status).toBe(200)
    const limitedBody = await parseMcpResponse(limited)
    expect(limitedBody.result.isError).toBe(true)
    expect(limitedBody.result.content[0].text).toContain('rate limit')
    expect(mockInsertTask).toHaveBeenCalledTimes(RATE_LIMIT_MAX)

    // A different client IP still succeeds.
    const otherClient = await mcpPost(
      {
        jsonrpc: '2.0',
        id: 100,
        method: 'tools/call',
        params: {
          name: 'create_task',
          arguments: { repo: 'owner/repo', description: 'other ip' },
        },
      },
      { remoteAddress: '10.0.0.2' },
    )
    const otherBody = await parseMcpResponse(otherClient)
    expect(otherBody.result.isError).toBeUndefined()
    expect(mockInsertTask).toHaveBeenCalledTimes(RATE_LIMIT_MAX + 1)
  })

  test('get_task, cancel_task, and get_task_logs work via MCP', async () => {
    mockGetTask.mockReturnValue({ id: 't-1', status: 'running' })
    mockGetLogsForTaskSince.mockReturnValue([{ id: 5, line: 'hello', ts: 123 }])

    const getRes = await mcpPost({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_task', arguments: { id: 't-1' } },
    })
    expect(JSON.parse((await parseMcpResponse(getRes)).result.content[0].text).id).toBe('t-1')

    const logsRes = await mcpPost({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'get_task_logs', arguments: { id: 't-1', since: 0 } },
    })
    expect(JSON.parse((await parseMcpResponse(logsRes)).result.content[0].text)).toEqual({
      logs: [{ id: 5, line: 'hello', ts: 123 }],
      nextCursor: 5,
    })

    const cancelRes = await mcpPost({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'cancel_task', arguments: { id: 't-1' } },
    })
    expect(mockCancelTask).toHaveBeenCalledWith('t-1')
    expect((await parseMcpResponse(cancelRes)).result.isError).toBeUndefined()
  })

  test('get_task_logs returns 200-line pages with cursor continuation and a final page', async () => {
    const allLogs = Array.from({ length: 450 }, (_, index) => ({
      id: index + 1,
      line: `line ${index}`,
      ts: 1_000 + index,
    }))
    mockGetTask.mockReturnValue({ id: 't-paged', status: 'running' })
    mockGetLogsForTaskSince.mockImplementation(
      (_id: string, since: number, limit = TASK_LOG_PAGE_SIZE) =>
        allLogs.filter((log) => log.id > since).slice(0, limit),
    )

    async function fetchPage(since: number): Promise<{
      logs: Array<{ id: number; line: string; ts: number }>
      nextCursor: number
    }> {
      const res = await mcpPost({
        jsonrpc: '2.0',
        id: since,
        method: 'tools/call',
        params: { name: 'get_task_logs', arguments: { id: 't-paged', since } },
      })
      const body = await parseMcpResponse(res)
      expect(body.result.isError).toBeUndefined()
      return JSON.parse(body.result.content[0].text)
    }

    const first = await fetchPage(0)
    expect(first.logs).toHaveLength(200)
    expect(first.logs[0]!.id).toBe(1)
    expect(first.logs[199]!.id).toBe(200)
    expect(first.nextCursor).toBe(200)

    const second = await fetchPage(first.nextCursor)
    expect(second.logs).toHaveLength(200)
    expect(second.logs[0]!.id).toBe(201)
    expect(second.logs[199]!.id).toBe(400)
    expect(second.nextCursor).toBe(400)

    const final = await fetchPage(second.nextCursor)
    expect(final.logs).toHaveLength(50)
    expect(final.logs[0]!.id).toBe(401)
    expect(final.logs[49]!.id).toBe(450)
    expect(final.nextCursor).toBe(450)

    const ids = [...first.logs, ...second.logs, ...final.logs].map((log) => log.id)
    expect(ids).toEqual(allLogs.map((log) => log.id))
    expect(new Set(ids).size).toBe(allLogs.length)
    expect(mockGetLogsForTaskSince).toHaveBeenCalledWith('t-paged', 0, TASK_LOG_PAGE_SIZE)

    const empty = await fetchPage(final.nextCursor)
    expect(empty).toEqual({ logs: [], nextCursor: 450 })
  })

  test('create_task normalizes one trailing .git from the repository name', async () => {
    const res = await mcpPost({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'create_task',
        arguments: { repo: 'owner/repo.git', description: 'clone it' },
      },
    })
    expect((await parseMcpResponse(res)).result.isError).toBeUndefined()
    expect((mockInsertTask.mock.calls[0]![0] as { repo: string }).repo).toBe('owner/repo')
  })

  test('create_task normalizes legacy modelId, accepts provider/model#variant, and rejects malformed IDs', async () => {
    const legacyRes = await mcpPost({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'create_task',
        arguments: { repo: 'owner/repo', description: 'legacy', modelId: 'haiku-4' },
      },
    })
    expect((await parseMcpResponse(legacyRes)).result.isError).toBeUndefined()
    expect((mockInsertTask.mock.calls[0]![0] as { modelId: string | null }).modelId).toBe(
      'anthropic/claude-haiku-4-5',
    )

    const variantRes = await mcpPost({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'create_task',
        arguments: {
          repo: 'owner/repo',
          description: 'variant',
          modelId: 'openrouter/anthropic/claude-sonnet-4-6:nitro#fast',
        },
      },
    })
    expect((await parseMcpResponse(variantRes)).result.isError).toBeUndefined()
    expect((mockInsertTask.mock.calls[1]![0] as { modelId: string | null }).modelId).toBe(
      'openrouter/anthropic/claude-sonnet-4-6:nitro#fast',
    )

    const badRes = await mcpPost({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'create_task',
        arguments: { repo: 'owner/repo', description: 'bad', modelId: '../evil/model' },
      },
    })
    const badBody = await parseMcpResponse(badRes)
    expect(badBody.result.isError).toBe(true)
    expect(badBody.result.content[0].text).toContain('Invalid modelId')
    expect(mockInsertTask).toHaveBeenCalledTimes(2)
  })
})
