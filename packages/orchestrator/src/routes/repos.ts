import { Hono } from 'hono'
import {
  getRepoSettings,
  setRepoModelId,
  clearRepoSettings,
  listRepoSettings,
} from '../db/index.js'
import { normalizeModelId, parseOpenCodeModelId } from '@kalos/shared/models'
import { normalizeRepoFullName } from '@kalos/shared'
import { apiKeyMiddleware } from '../auth.js'

export const reposRouter = new Hono()
reposRouter.use('*', apiKeyMiddleware)

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

function repoFromParams(c: { req: { param: (k: string) => string } }): string | null {
  const owner = c.req.param('owner')
  const repo = c.req.param('repo')
  if (!owner || !repo) return null
  const full = normalizeRepoFullName(`${owner}/${repo}`)
  if (!REPO_RE.test(full) || full.includes('..')) return null
  return full
}

reposRouter.get('/', (c) => {
  return c.json(
    listRepoSettings().map((r) => ({
      repo: r.repo,
      modelId: r.modelId ? normalizeModelId(r.modelId) : null,
    })),
  )
})

reposRouter.get('/:owner/:repo/settings', (c) => {
  const repo = repoFromParams(c)
  if (!repo) return c.json({ error: 'Invalid repo path' }, 400)
  const settings = getRepoSettings(repo)
  if (!settings) return c.json({ repo, modelId: null })
  return c.json({
    repo: settings.repo,
    modelId: settings.modelId ? normalizeModelId(settings.modelId) : null,
  })
})

reposRouter.put('/:owner/:repo/settings', async (c) => {
  const repo = repoFromParams(c)
  if (!repo) return c.json({ error: 'Invalid repo path' }, 400)
  let body: unknown
  try {
    body = await c.req.json<unknown>()
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }
  const b = body as Record<string, unknown> | null
  if (!b) return c.json({ error: 'Invalid body' }, 400)
  let modelId: string | null = null
  if (b.modelId !== null) {
    if (typeof b.modelId !== 'string' || !b.modelId) {
      return c.json({ error: 'modelId must be a non-empty string or null' }, 400)
    }
    const parsed = parseOpenCodeModelId(b.modelId)
    if (!parsed) {
      return c.json({ error: `Invalid modelId: ${b.modelId}` }, 400)
    }
    modelId = parsed.id
  }
  setRepoModelId(repo, modelId)
  return c.json({ repo, modelId })
})

reposRouter.delete('/:owner/:repo/settings', (c) => {
  const repo = repoFromParams(c)
  if (!repo) return c.json({ error: 'Invalid repo path' }, 400)
  clearRepoSettings(repo)
  return c.json({ ok: true })
})
