import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'

const { mockCreateReview } = vi.hoisted(() => ({
  mockCreateReview: vi.fn(async () => ({})),
}))

vi.mock('@octokit/rest', () => ({
  Octokit: class {
    pulls = { createReview: mockCreateReview }
  },
}))

vi.mock('./auth.js', () => ({
  getGithubConfig: () => ({ appId: '1', privateKey: 'pem', installationId: '2' }),
  getCachedInstallationToken: async () => 'ghs_private_token',
}))

vi.mock('../db/index.js', () => ({
  getDefaultModelId: () => 'sonnet-4.6',
}))

const { reviewPullRequest } = await import('./review.js')

const SAMPLE_PAYLOAD = {
  action: 'opened',
  number: 42,
  pull_request: {
    title: 'Add feature',
    body: 'Details here',
    head: { ref: 'feat/add', sha: 'abc123' },
    base: { ref: 'main' },
    diff_url: 'https://github.com/owner/private-repo/pull/42.diff',
    html_url: 'https://github.com/owner/private-repo/pull/42',
  },
  repository: { full_name: 'owner/private-repo' },
}

const originalFetch = globalThis.fetch

beforeEach(() => {
  mockCreateReview.mockClear()
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('reviewPullRequest', () => {
  test('fetches diff via GitHub REST API endpoint with Bearer token and diff Accept header', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('diff --git a/a.ts b/a.ts\n+const x = 1\n', {
          status: 200,
          headers: { 'Content-Type': 'text/plain' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ content: [{ type: 'text', text: 'Looks good.\n\nLGTM' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
    globalThis.fetch = fetchMock as unknown as typeof fetch

    await reviewPullRequest(SAMPLE_PAYLOAD)

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [diffUrl, diffInit] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(diffUrl).toBe('https://api.github.com/repos/owner/private-repo/pulls/42')
    expect(diffInit.headers).toEqual({
      Authorization: 'Bearer ghs_private_token',
      Accept: 'application/vnd.github.v3.diff',
    })

    expect(mockCreateReview).toHaveBeenCalledWith({
      owner: 'owner',
      repo: 'private-repo',
      pull_number: 42,
      body: '### 🐱 Kalos Review\n\nLooks good.\n\nLGTM',
      event: 'COMMENT',
    })
  })

  test('skips review when Content-Length exceeds MAX_DIFF_BYTES', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response('huge', {
        status: 200,
        headers: { 'Content-Length': String(300_000) },
      }),
    )
    globalThis.fetch = fetchMock as unknown as typeof fetch

    await reviewPullRequest(SAMPLE_PAYLOAD)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(mockCreateReview).not.toHaveBeenCalled()
  })

  test('throws when diff API returns non-2xx', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
    globalThis.fetch = fetchMock as unknown as typeof fetch

    await expect(reviewPullRequest(SAMPLE_PAYLOAD)).rejects.toThrow('Failed to fetch diff: 404')
    expect(mockCreateReview).not.toHaveBeenCalled()
  })
})
