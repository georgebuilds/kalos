import { Hono } from 'hono'
import { getDefaultModelId, setDefaultModelId } from '../db/index.js'
import { getModel, normalizeModelId, parseOpenCodeModelId } from '@kalos/shared/models'
import { apiKeyMiddleware } from '../auth.js'

export const settingsRouter = new Hono()
settingsRouter.use('*', apiKeyMiddleware)

settingsRouter.get('/default_model', (c) => {
  const raw = getDefaultModelId()
  const id = raw ? normalizeModelId(raw) : null
  return c.json({ modelId: id, model: id ? (getModel(id) ?? null) : null })
})

settingsRouter.put('/default_model', async (c) => {
  let body: unknown
  try {
    body = await c.req.json<unknown>()
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }
  const b = body as Record<string, unknown> | null
  if (!b || typeof b.modelId !== 'string' || !b.modelId) {
    return c.json({ error: 'modelId is required' }, 400)
  }
  const parsed = parseOpenCodeModelId(b.modelId)
  if (!parsed) {
    return c.json({ error: `Invalid modelId: ${b.modelId}` }, 400)
  }
  setDefaultModelId(parsed.id)
  return c.json({ modelId: parsed.id })
})
