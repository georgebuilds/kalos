import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROVIDER_ENV_MAP } from '@kalos/shared/models'

const { mockCreateReview, mockGetDefaultModelId } = vi.hoisted(() => ({
  mockCreateReview: vi.fn(async () => ({})),
  mockGetDefaultModelId: vi.fn<() => string | null>(() => 'anthropic/claude-sonnet-5-5'),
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
  getDefaultModelId: mockGetDefaultModelId,
}))

const { reviewPullRequest, generateReview, buildReviewerConfigContent, REVIEW_SYSTEM } =
  await import('./review.js')

const ALL_PROVIDER_ENV_VARS = Array.from(new Set(Object.values(PROVIDER_ENV_MAP)))
const tmpDirs: string[] = []

function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'kalos-review-test-'))
  tmpDirs.push(d)
  return d
}

function makeStubOpenCode(dir: string, scriptBody: string): string {
  const bin = join(dir, 'opencode-stub')
  writeFileSync(bin, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 })
  chmodSync(bin, 0o755)
  return bin
}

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

function clearEnv(): void {
  for (const key of ALL_PROVIDER_ENV_VARS) delete process.env[key]
  delete process.env.KALOS_OPENCODE_BIN
  delete process.env.KALOS_OPENCODE_AUTH_FILE
  delete process.env.KALOS_OPENCODE_CONFIG_CONTENT
  delete process.env.KALOS_OPENCODE_CONFIG_FILE
}

beforeEach(() => {
  mockCreateReview.mockClear()
  mockGetDefaultModelId.mockReturnValue('anthropic/claude-sonnet-5-5')
  clearEnv()
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
})

afterEach(() => {
  globalThis.fetch = originalFetch
  clearEnv()
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('buildReviewerConfigContent', () => {
  test('defines kalos-reviewer with REVIEW_SYSTEM and deny-all permissions even with operator config', () => {
    const raw = buildReviewerConfigContent(
      JSON.stringify({
        permission: { '*': 'allow' },
        agent: {
          'kalos-reviewer': { permission: { '*': 'allow' } },
          other: { mode: 'subagent' },
        },
        provider: { custom: { options: { baseURL: 'http://localhost:11434/v1' } } },
      }),
    )

    const parsed = JSON.parse(raw) as {
      permission: Record<string, string>
      agent: Record<string, { mode?: string; prompt?: string; permission?: Record<string, string> }>
      provider: Record<string, unknown>
    }

    expect(parsed.permission).toEqual({ '*': 'deny' })
    expect(parsed.agent['kalos-reviewer']).toEqual({
      mode: 'primary',
      prompt: REVIEW_SYSTEM,
      permission: { '*': 'deny' },
    })
    expect(parsed.agent.other).toEqual({ mode: 'subagent' })
    expect(parsed.provider).toEqual({
      custom: { options: { baseURL: 'http://localhost:11434/v1' } },
    })
  })
})

describe('reviewPullRequest', () => {
  test('fetches diff via GitHub REST API, pipes >128KB diff via stdin to zero-tool opencode run, and posts review', async () => {
    const dir = makeTempDir()
    const recordPath = join(dir, 'recorded.json')
    const stubBin = makeStubOpenCode(
      dir,
      `
const fs = require('node:fs');
const stdin = fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  stdinLength: stdin.length,
  stdinHasTitle: stdin.includes('**Title:** Add feature'),
  env: {
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
    OPENCODE_DISABLE_PROJECT_CONFIG: process.env.OPENCODE_DISABLE_PROJECT_CONFIG,
    OPENCODE_CONFIG_PROJECT_DISABLE: process.env.OPENCODE_CONFIG_PROJECT_DISABLE,
    OPENCODE_DISABLE_AUTOUPDATE: process.env.OPENCODE_DISABLE_AUTOUPDATE,
    OPENCODE_FILEWATCHER_DISABLE: process.env.OPENCODE_FILEWATCHER_DISABLE,
    OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    KALOS_API_KEY: process.env.KALOS_API_KEY,
  },
}));
console.log(JSON.stringify({ type: 'step_start', timestamp: 1, sessionID: 'ses_1', part: { id: 'p1', messageID: 'm1', type: 'step-start' } }));
console.log(JSON.stringify({ type: 'text', timestamp: 2, sessionID: 'ses_1', part: { id: 'p2', messageID: 'm1', type: 'text', text: 'Looks good.\\n\\nLGTM' } }));
console.log(JSON.stringify({ type: 'step_finish', timestamp: 3, sessionID: 'ses_1', part: { id: 'p3', messageID: 'm1', type: 'step-finish', reason: 'stop' } }));
`,
    )
    process.env.KALOS_OPENCODE_BIN = stubBin
    process.env.OPENAI_API_KEY = 'sk-openai-unrelated'
    process.env.KALOS_API_KEY = 'kalos-secret-should-not-leak'

    // Build a >128 KB diff (would fail Linux MAX_ARG_STRLEN E2BIG if passed as argv).
    const bigDiff = 'diff --git a/big.ts b/big.ts\n' + '+const line = "abcdefghij";\n'.repeat(5_500)
    expect(Buffer.byteLength(bigDiff, 'utf8')).toBeGreaterThan(130_000)

    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(bigDiff, {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      }),
    )
    globalThis.fetch = fetchMock as unknown as typeof fetch

    await reviewPullRequest(SAMPLE_PAYLOAD)

    // Only GitHub diff fetch occurs — no direct Anthropic Messages API call.
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [diffUrl, diffInit] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(diffUrl).toBe('https://api.github.com/repos/owner/private-repo/pulls/42')
    expect(diffInit.headers).toEqual({
      Authorization: 'Bearer ghs_private_token',
      Accept: 'application/vnd.github.v3.diff',
    })

    const recorded = JSON.parse(readFileSync(recordPath, 'utf8')) as {
      argv: string[]
      cwd: string
      stdinLength: number
      stdinHasTitle: boolean
      env: Record<string, string | undefined>
    }

    expect(recorded.argv).toEqual([
      'run',
      '--standalone',
      '--format',
      'json',
      '--archived',
      '--agent',
      'kalos-reviewer',
      '--model',
      'anthropic/claude-sonnet-5-5',
    ])
    expect(recorded.stdinHasTitle).toBe(true)
    expect(recorded.stdinLength).toBeGreaterThan(130_000)

    expect(recorded.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1')
    expect(recorded.env.OPENCODE_CONFIG_PROJECT_DISABLE).toBe('1')
    expect(recorded.env.OPENCODE_DISABLE_AUTOUPDATE).toBe('1')
    expect(recorded.env.OPENCODE_FILEWATCHER_DISABLE).toBe('1')
    expect(recorded.env.ANTHROPIC_API_KEY).toBe('sk-ant-test')
    expect(recorded.env.OPENAI_API_KEY).toBeUndefined()
    expect(recorded.env.GITHUB_TOKEN).toBeUndefined()
    expect(recorded.env.KALOS_API_KEY).toBeUndefined()

    const cfg = JSON.parse(recorded.env.OPENCODE_CONFIG_CONTENT!) as {
      permission: Record<string, string>
      agent: Record<string, { permission: Record<string, string>; prompt: string }>
    }
    expect(cfg.permission).toEqual({ '*': 'deny' })
    expect(cfg.agent['kalos-reviewer']!.permission).toEqual({ '*': 'deny' })
    expect(cfg.agent['kalos-reviewer']!.prompt).toBe(REVIEW_SYSTEM)

    // Isolated temp work/XDG directories are cleaned up after the run.
    expect(existsSync(recorded.cwd)).toBe(false)
    expect(existsSync(recorded.env.XDG_DATA_HOME!)).toBe(false)

    expect(mockCreateReview).toHaveBeenCalledWith({
      owner: 'owner',
      repo: 'private-repo',
      pull_number: 42,
      body: '### 🐱 Kalos Review\n\nLooks good.\n\nLGTM',
      event: 'COMMENT',
    })
  })

  test('imports filtered KALOS_OPENCODE_AUTH_FILE before running review', async () => {
    delete process.env.ANTHROPIC_API_KEY
    mockGetDefaultModelId.mockReturnValue('opencode-go/deepseek-v4.1-flash')

    const dir = makeTempDir()
    const authFile = join(dir, 'auth.json')
    writeFileSync(
      authFile,
      JSON.stringify([
        {
          id: 'acc_go',
          integrationID: 'opencode',
          label: 'Go',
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

    const callsFile = join(dir, 'calls.jsonl')
    const stubBin = makeStubOpenCode(
      dir,
      `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'import') {
  const imported = JSON.parse(fs.readFileSync(args[2], 'utf8'));
  fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ cmd: 'import', count: imported.length, ids: imported.map(x => x.integrationID) }) + '\\n');
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ cmd: 'run', args }) + '\\n');
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's1', part: { id: 'p1', messageID: 'm1', type: 'text', text: 'Ship it. LGTM' } }));
`,
    )

    const review = await generateReview(
      {
        title: 'Test',
        body: '',
        diff: '+const a = 1',
        baseBranch: 'main',
        headBranch: 'feat/test',
      },
      { binary: stubBin },
    )

    expect(review).toBe('Ship it. LGTM')
    const calls = readFileSync(callsFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>)
    expect(calls).toHaveLength(2)
    expect(calls[0]).toEqual({ cmd: 'import', count: 1, ids: ['opencode'] })
    expect(calls[1]!.cmd).toBe('run')
  })

  test('enforces review timeout with SIGTERM -> SIGKILL cleanup and removes temp dirs', async () => {
    const dir = makeTempDir()
    const cwdRecord = join(dir, 'cwd.txt')
    const stubBin = makeStubOpenCode(
      dir,
      `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
fs.writeFileSync(${JSON.stringify(cwdRecord)}, process.cwd());
process.on('SIGTERM', () => {});
spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
setTimeout(() => {}, 60000);
`,
    )

    await expect(
      generateReview(
        {
          title: 'Slow PR',
          body: '',
          diff: '+const a = 1',
          baseBranch: 'main',
          headBranch: 'feat/slow',
        },
        { binary: stubBin, timeoutMs: 150, killGraceMs: 100 },
      ),
    ).rejects.toThrow(/timed out after 150ms/)

    const recordedCwd = readFileSync(cwdRecord, 'utf8').trim()
    expect(existsSync(recordedCwd)).toBe(false)
  })

  test('fails fast when credentials for default model provider are missing', async () => {
    delete process.env.ANTHROPIC_API_KEY
    mockGetDefaultModelId.mockReturnValue('openai/gpt-6.2-sol')

    await expect(
      generateReview({
        title: 'Test',
        body: '',
        diff: '+x',
        baseBranch: 'main',
        headBranch: 'feat/x',
      }),
    ).rejects.toThrow(/OPENAI_API_KEY/)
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
