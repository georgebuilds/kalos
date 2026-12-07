import { beforeEach, describe, expect, test, vi } from 'vitest'

const { mockGetDefaultModelId, mockSetDefaultModelId } = vi.hoisted(() => ({
  mockGetDefaultModelId: vi.fn(() => null as string | null),
  mockSetDefaultModelId: vi.fn((_id: string) => {}),
}))

vi.mock('../db/index.js', () => ({
  getDefaultModelId: mockGetDefaultModelId,
  setDefaultModelId: mockSetDefaultModelId,
}))

const { settingsRouter } = await import('./settings.js')

beforeEach(() => {
  mockGetDefaultModelId.mockReset()
  mockSetDefaultModelId.mockReset()
  delete process.env.KALOS_API_KEY
})

describe('GET /default_model', () => {
  test('returns null when nothing is set', async () => {
    mockGetDefaultModelId.mockImplementation(() => null)
    const res = await settingsRouter.request('/default_model')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.modelId).toBeNull()
    expect(body.model).toBeNull()
  })

  test('normalizes legacy stored IDs and returns the registry entry alongside the canonical id', async () => {
    mockGetDefaultModelId.mockImplementation(() => 'sonnet-4.6')
    const res = await settingsRouter.request('/default_model')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.modelId).toBe('anthropic/claude-sonnet-4-6')
    expect(body.model.label).toBe('Claude Sonnet 4.6')
  })

  test('returns model: null when a valid non-catalog or #variant model is stored', async () => {
    mockGetDefaultModelId.mockImplementation(() => 'openai/gpt-6.2-sol#high')
    const res = await settingsRouter.request('/default_model')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.modelId).toBe('openai/gpt-6.2-sol#high')
    expect(body.model).toBeNull()
  })
})

describe('PUT /default_model', () => {
  test('400 when modelId is missing', async () => {
    const res = await settingsRouter.request('/default_model', {
      method: 'PUT',
      body: '{}',
      headers: { 'Content-Type': 'application/json' },
    })
    expect(res.status).toBe(400)
  })

  test('400 when modelId is malformed', async () => {
    for (const bad of ['bogus', '../evil/model', '-bad/model', 'openai/gpt#']) {
      const res = await settingsRouter.request('/default_model', {
        method: 'PUT',
        body: JSON.stringify({ modelId: bad }),
        headers: { 'Content-Type': 'application/json' },
      })
      expect(res.status).toBe(400)
    }
    expect(mockSetDefaultModelId).not.toHaveBeenCalled()
  })

  test('normalizes a legacy modelId before persisting and echoes the canonical id', async () => {
    const res = await settingsRouter.request('/default_model', {
      method: 'PUT',
      body: JSON.stringify({ modelId: 'opus-4.7' }),
      headers: { 'Content-Type': 'application/json' },
    })
    expect(res.status).toBe(200)
    expect(mockSetDefaultModelId).toHaveBeenCalledWith('anthropic/claude-opus-4-7')
    const body = await res.json()
    expect(body.modelId).toBe('anthropic/claude-opus-4-7')
  })

  test('remaps retired legacy sonnet-4.5 and haiku-4 IDs', async () => {
    const res1 = await settingsRouter.request('/default_model', {
      method: 'PUT',
      body: JSON.stringify({ modelId: 'sonnet-4.5' }),
      headers: { 'Content-Type': 'application/json' },
    })
    expect(res1.status).toBe(200)
    expect(mockSetDefaultModelId).toHaveBeenCalledWith('anthropic/claude-sonnet-4-6')

    const res2 = await settingsRouter.request('/default_model', {
      method: 'PUT',
      body: JSON.stringify({ modelId: 'haiku-4' }),
      headers: { 'Content-Type': 'application/json' },
    })
    expect(res2.status).toBe(200)
    expect(mockSetDefaultModelId).toHaveBeenCalledWith('anthropic/claude-haiku-4-5')
  })

  test('accepts any syntactically valid provider/model[#variant] string', async () => {
    const res = await settingsRouter.request('/default_model', {
      method: 'PUT',
      body: JSON.stringify({ modelId: 'openai/gpt-6.2-sol#high' }),
      headers: { 'Content-Type': 'application/json' },
    })
    expect(res.status).toBe(200)
    expect(mockSetDefaultModelId).toHaveBeenCalledWith('openai/gpt-6.2-sol#high')
    const body = await res.json()
    expect(body.modelId).toBe('openai/gpt-6.2-sol#high')
  })

  test('400 on invalid JSON body', async () => {
    const res = await settingsRouter.request('/default_model', {
      method: 'PUT',
      body: 'not json',
      headers: { 'Content-Type': 'application/json' },
    })
    expect(res.status).toBe(400)
  })
})
