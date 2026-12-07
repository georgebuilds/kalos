import { describe, test, expect, vi, beforeEach } from 'vitest'

vi.mock('../db/index.js', () => ({
  getSetting: () => null,
  getRecentTasks: () => [],
  getDefaultModelId: () => 'sonnet-4.6',
}))

const { uiRouter, createSessionToken, verifySessionToken } = await import('./ui.js')

beforeEach(() => {
  delete process.env.KALOS_API_KEY
  delete process.env.KALOS_TRUST_PROXY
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
})
