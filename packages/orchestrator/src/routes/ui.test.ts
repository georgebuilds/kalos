import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROVIDER_ENV_MAP } from '@kalos/shared/models'

const { mockGetDefaultModelId } = vi.hoisted(() => ({
  mockGetDefaultModelId: vi.fn<() => string | null>(() => 'anthropic/claude-sonnet-5-5'),
}))

vi.mock('../db/index.js', () => ({
  getSetting: () => null,
  getRecentTasks: () => [],
  getDefaultModelId: mockGetDefaultModelId,
}))

const { uiRouter, createSessionToken, verifySessionToken } = await import('./ui.js')

const ALL_PROVIDER_ENV_VARS = Array.from(new Set(Object.values(PROVIDER_ENV_MAP)))
const tmpDirs: string[] = []

function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'kalos-ui-test-'))
  tmpDirs.push(d)
  return d
}

function clearEnv(): void {
  delete process.env.KALOS_API_KEY
  delete process.env.KALOS_TRUST_PROXY
  delete process.env.KALOS_OPENCODE_AUTH_FILE
  delete process.env.KALOS_OPENCODE_CONFIG_CONTENT
  delete process.env.KALOS_OPENCODE_CONFIG_FILE
  for (const key of ALL_PROVIDER_ENV_VARS) delete process.env[key]
}

beforeEach(() => {
  clearEnv()
  mockGetDefaultModelId.mockReturnValue('anthropic/claude-sonnet-5-5')
})

afterEach(() => {
  clearEnv()
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('dashboard HMAC session cookie', () => {
  test('createSessionToken and verifySessionToken round-trip and reject expiry or key rotation', () => {
    const now = 1_700_000_000_000
    const token = createSessionToken('my-api-key', now, 60)
    expect(token).not.toContain('my-api-key')
    expect(verifySessionToken(token, 'my-api-key', now + 30_000)).toBe(true)
    expect(verifySessionToken(token, 'my-api-key', now + 60_000)).toBe(false)
    expect(verifySessionToken(token, 'rotated-key', now + 10_000)).toBe(false)
    expect(verifySessionToken('my-api-key', 'my-api-key', now)).toBe(false)
    expect(verifySessionToken('notanumber.deadbeef', 'my-api-key', now)).toBe(false)
  })

  test('?key= sets HttpOnly HMAC cookie (never raw API key) and authenticates subsequent requests', async () => {
    process.env.KALOS_API_KEY = 'super-secret-api-key'

    const loginRes = await uiRouter.request('http://localhost:3000/?key=super-secret-api-key')
    expect(loginRes.status).toBe(303)
    expect(loginRes.headers.get('location')).toBe('/')

    const setCookie = loginRes.headers.get('set-cookie') ?? ''
    expect(setCookie).toContain('kalos_session=')
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('SameSite=Strict')
    expect(setCookie).not.toContain('Secure')
    expect(setCookie).not.toContain('super-secret-api-key')

    const cookiePair = setCookie.split(';')[0]!

    // Authenticated dashboard load and /ui/data work with the HMAC cookie.
    const dashRes = await uiRouter.request('http://localhost:3000/', {
      headers: { Cookie: cookiePair },
    })
    expect(dashRes.status).toBe(200)

    const dataRes = await uiRouter.request('http://localhost:3000/ui/data', {
      headers: { Cookie: cookiePair },
    })
    expect(dataRes.status).toBe(200)

    // Raw API key in the cookie is rejected.
    const rawKeyCookieRes = await uiRouter.request('http://localhost:3000/ui/data', {
      headers: { Cookie: 'kalos_session=super-secret-api-key' },
    })
    expect(rawKeyCookieRes.status).toBe(401)
  })

  test('sets Secure cookie attribute on HTTPS requests', async () => {
    process.env.KALOS_API_KEY = 'secret-key'
    const res = await uiRouter.request('https://kalos.example.com/?key=secret-key')
    expect(res.status).toBe(303)
    expect(res.headers.get('set-cookie')).toContain('; Secure')
  })

  test('sets Secure cookie attribute when KALOS_TRUST_PROXY=true unless X-Forwarded-Proto is http', async () => {
    process.env.KALOS_API_KEY = 'secret-key'
    process.env.KALOS_TRUST_PROXY = 'true'

    const behindHttps = await uiRouter.request('http://localhost:3000/?key=secret-key', {
      headers: { 'X-Forwarded-Proto': 'https' },
    })
    expect(behindHttps.headers.get('set-cookie')).toContain('; Secure')

    const behindProxyDefault = await uiRouter.request('http://localhost:3000/?key=secret-key')
    expect(behindProxyDefault.headers.get('set-cookie')).toContain('; Secure')

    const behindHttp = await uiRouter.request('http://localhost:3000/?key=secret-key', {
      headers: { 'X-Forwarded-Proto': 'http' },
    })
    expect(behindHttp.headers.get('set-cookie')).not.toContain('; Secure')
  })

  test('rejects wrong ?key= with 401', async () => {
    process.env.KALOS_API_KEY = 'secret-key'
    const res = await uiRouter.request('http://localhost:3000/?key=wrong')
    expect(res.status).toBe(401)
  })

  test('rejects malformed percent-encoded kalos_session cookie with 401 instead of 500', async () => {
    process.env.KALOS_API_KEY = 'secret-key'
    const res = await uiRouter.request('http://localhost:3000/ui/data', {
      headers: { Cookie: 'kalos_session=%ZZ' },
    })
    expect(res.status).toBe(401)
  })

  test('serves dashboard bundle with live patching for default model, system env panel, and failed task error text', async () => {
    const res = await uiRouter.request('http://localhost:3000/')
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('r.defaultModel.data')
    expect(html).toContain('fillSystem(data.env)')
    expect(html).toContain('entry.lastError !== task.error')
  })
})

describe('/ui/data provider-aware checkEnv', () => {
  test('reports masked provider key for the active default model provider', async () => {
    mockGetDefaultModelId.mockReturnValue('openai/gpt-6.2-sol')
    process.env.OPENAI_API_KEY = 'sk-proj-1234567890-wxyz'

    const res = await uiRouter.request('http://localhost:3000/ui/data')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      env: Array<{ key: string; ok: boolean; detail: string }>
      defaultModel: { id: string; label: string }
    }

    expect(body.defaultModel).toEqual({ id: 'openai/gpt-6.2-sol', label: 'GPT-6.2 Sol' })
    expect(body.env[0]).toEqual({
      key: 'OPENAI_API_KEY',
      ok: true,
      detail: 'sk-p••••wxyz',
    })
  })

  test('reports auth file status when opencode-go default model is backed by KALOS_OPENCODE_AUTH_FILE', async () => {
    mockGetDefaultModelId.mockReturnValue('opencode-go/deepseek-v4.1-flash')
    const dir = makeTempDir()
    const authFile = join(dir, 'opencode-auth.json')
    writeFileSync(
      authFile,
      JSON.stringify([
        {
          id: 'acc_1',
          integrationID: 'opencode',
          label: 'Go',
          active: true,
          value: { type: 'key', key: 'secret' },
        },
      ]),
    )
    process.env.KALOS_OPENCODE_AUTH_FILE = authFile

    const res = await uiRouter.request('http://localhost:3000/ui/data')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      env: Array<{ key: string; ok: boolean; detail: string }>
    }

    expect(body.env[0]).toEqual({
      key: 'OPENCODE_API_KEY',
      ok: true,
      detail: 'auth file (opencode-auth.json)',
    })
  })

  test('normalizes legacy default model IDs and reports missing provider credentials', async () => {
    mockGetDefaultModelId.mockReturnValue('sonnet-4.6')

    const res = await uiRouter.request('http://localhost:3000/ui/data')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      env: Array<{ key: string; ok: boolean; detail: string }>
      defaultModel: { id: string; label: string }
    }

    expect(body.defaultModel).toEqual({
      id: 'anthropic/claude-sonnet-4-6',
      label: 'Claude Sonnet 4.6',
    })
    expect(body.env[0]).toEqual({
      key: 'ANTHROPIC_API_KEY',
      ok: false,
      detail: 'missing',
    })
  })
})
