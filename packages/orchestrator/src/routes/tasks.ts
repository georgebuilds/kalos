import { Hono } from 'hono'
import { ulid } from 'ulid'
import {
  insertTask,
  getTask,
  getLogsForTaskSince,
  getRecentTasksFiltered,
  TASK_STATUSES,
  type TaskStatus,
} from '../db/index.js'
import { cancelTask } from '../queue/worker.js'
import { parseOpenCodeModelId } from '@kalos/shared/models'
import { normalizeRepoFullName } from '@kalos/shared'
import { apiKeyMiddleware } from '../auth.js'
import { checkTaskCreateRateLimit, getClientIp } from '../rate-limit.js'

// Git refnames are restrictive; we narrow further to defeat argument injection
// when the value flows into `git checkout -b <new> <base>` as a positional arg.
// Allowed: ASCII letters, digits, dot, underscore, slash, hyphen. Rejected:
// leading '-' (would be parsed as a git option), '..', and '@{' (reflog spec).
const BRANCH_RE = /^[A-Za-z0-9._/-]+$/

function validateBranchName(value: string, field: string): void {
  if (!BRANCH_RE.test(value)) throw new Error(`${field} contains disallowed characters`)
  if (value.startsWith('-')) throw new Error(`${field} must not start with '-'`)
  if (value.includes('..')) throw new Error(`${field} must not contain '..'`)
}

function validateCreateTask(body: unknown): {
  repo: string
  baseBranch: string
  description: string
  modelId: string | null
} {
  if (typeof body !== 'object' || body === null) throw new Error('Invalid body')
  const b = body as Record<string, unknown>
  if (typeof b.repo !== 'string' || !b.repo) throw new Error('repo is required')
  const repo = normalizeRepoFullName(b.repo)
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || repo.includes('..'))
    throw new Error('repo must be in owner/repo format')
  if (typeof b.description !== 'string' || !b.description)
    throw new Error('description is required')
  let baseBranch = 'main'
  if (b.baseBranch !== undefined) {
    if (typeof b.baseBranch !== 'string' || !b.baseBranch)
      throw new Error('baseBranch must be a non-empty string')
    validateBranchName(b.baseBranch, 'baseBranch')
    baseBranch = b.baseBranch
  }
  let modelId: string | null = null
  if (b.modelId !== undefined && b.modelId !== null) {
    if (typeof b.modelId !== 'string' || !b.modelId)
      throw new Error('modelId must be a non-empty string')
    const parsed = parseOpenCodeModelId(b.modelId)
    if (!parsed) throw new Error(`Invalid modelId: ${b.modelId}`)
    modelId = parsed.id
  }
  return {
    repo,
    baseBranch,
    description: b.description,
    modelId,
  }
}

function parseStatusParam(raw: string | undefined): TaskStatus[] | null {
  if (!raw) return null
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  if (items.length === 0) return null
  for (const s of items) {
    if (!TASK_STATUSES.includes(s as TaskStatus)) {
      throw new Error(`Unknown status: ${s}. Valid: ${TASK_STATUSES.join(',')}`)
    }
  }
  return items as TaskStatus[]
}

export const tasksRouter = new Hono()

// API key auth — required when KALOS_API_KEY is set
tasksRouter.use('*', apiKeyMiddleware)

tasksRouter.post('/', async (c) => {
  const ip = getClientIp(c)
  if (!checkTaskCreateRateLimit(ip)) {
    return c.json({ error: 'Too many requests' }, 429)
  }
  let data: { repo: string; baseBranch: string; description: string; modelId: string | null }
  try {
    const body = await c.req.json<unknown>()
    data = validateCreateTask(body)
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Invalid request' }, 400)
  }

  const id = ulid()
  insertTask({
    id,
    repo: data.repo,
    baseBranch: data.baseBranch,
    description: data.description,
    modelId: data.modelId,
  })
  return c.json({ id }, 201)
})

tasksRouter.get('/', (c) => {
  let statuses: TaskStatus[] | null
  try {
    statuses = parseStatusParam(c.req.query('status'))
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Invalid status' }, 400)
  }
  const limitRaw = c.req.query('limit')
  const limit = limitRaw ? Math.min(Math.max(parseInt(limitRaw, 10) || 20, 1), 100) : 20
  const tasks = getRecentTasksFiltered(statuses, limit)
  return c.json(tasks)
})

tasksRouter.get('/:id', (c) => {
  const id = c.req.param('id')
  const task = getTask(id)
  if (!task) return c.json({ error: 'Not found' }, 404)
  return c.json(task)
})

tasksRouter.post('/:id/cancel', async (c) => {
  const id = c.req.param('id')
  const task = getTask(id)
  if (!task) return c.json({ error: 'Not found' }, 404)
  const ok = await cancelTask(id)
  if (!ok) {
    return c.json({ error: `Task is not cancellable in status: ${task.status}` }, 409)
  }
  const updated = getTask(id)
  return c.json({ id, status: updated?.status ?? 'cancelled' })
})

tasksRouter.get('/:id/logs', async (c) => {
  const task = getTask(c.req.param('id'))
  if (!task) return c.json({ error: 'not found' }, 404)

  let interval: ReturnType<typeof setInterval> | undefined

  return new Response(
    new ReadableStream({
      async start(controller) {
        const encode = (data: string) => new TextEncoder().encode(`data: ${data}\n\n`)

        let lastLogId = 0

        const flush = () => {
          const logs = getLogsForTaskSince(task.id, lastLogId)
          for (const log of logs) {
            controller.enqueue(encode(JSON.stringify({ line: log.line, ts: log.ts })))
            lastLogId = log.id
          }
        }

        flush()

        if (
          task.status === 'completed' ||
          task.status === 'failed' ||
          task.status === 'cancelled'
        ) {
          controller.enqueue(new TextEncoder().encode('event: done\ndata: {}\n\n'))
          controller.close()
          return
        }

        interval = setInterval(() => {
          try {
            flush()
            const current = getTask(task.id)
            if (!current) {
              controller.close()
              clearInterval(interval)
              return
            }
            if (
              current.status === 'completed' ||
              current.status === 'failed' ||
              current.status === 'cancelled'
            ) {
              flush()
              controller.enqueue(new TextEncoder().encode('event: done\ndata: {}\n\n'))
              controller.close()
              clearInterval(interval)
            }
          } catch {
            clearInterval(interval)
          }
        }, 1000)
      },
      cancel() {
        clearInterval(interval)
      },
    }),
    {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    },
  )
})
