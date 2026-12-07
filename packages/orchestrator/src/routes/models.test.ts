import { beforeEach, describe, expect, test } from 'vitest'
import { modelsRouter } from './models.js'

beforeEach(() => {
  delete process.env.KALOS_API_KEY
})

describe('GET /', () => {
  test('returns the registry as JSON', async () => {
    const res = await modelsRouter.request('/')
    expect(res.status).toBe(200)
    const body = (await res.json()) as Array<{
      id: string
      slug: string
      provider: string
      tier: string
      providerEnvVar: string
      current: boolean
    }>
    expect(Array.isArray(body)).toBe(true)
    expect(body.length).toBeGreaterThan(0)
    for (const m of body) {
      expect(typeof m.id).toBe('string')
      expect(m.slug).toBe(m.id)
      expect(typeof m.provider).toBe('string')
      expect(['frontier', 'standard', 'fast']).toContain(m.tier)
      expect(typeof m.providerEnvVar).toBe('string')
      expect(typeof m.current).toBe('boolean')
    }
  })

  test('honors KALOS_API_KEY when set', async () => {
    process.env.KALOS_API_KEY = 'secret-models'
    const fail = await modelsRouter.request('/')
    expect(fail.status).toBe(401)
    const ok = await modelsRouter.request('/', { headers: { 'X-Api-Key': 'secret-models' } })
    expect(ok.status).toBe(200)
  })
})
