import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { readFileSync } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { ulid } from 'ulid'
import {
  insertTask,
  getTask,
  getRecentTasksFiltered,
  getLogsForTaskSince,
  TASK_STATUSES,
  type TaskStatus,
} from '../db/index.js'
import { cancelTask } from '../queue/worker.js'
import { parseOpenCodeModelId } from '@kalos/shared/models'
import { normalizeRepoFullName } from '@kalos/shared'
import { checkTaskCreateRateLimit } from '../rate-limit.js'

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const BRANCH_RE = /^[A-Za-z0-9._/-]+$/
const TASK_STATUS_VALUES = TASK_STATUSES as readonly TaskStatus[]

const here = path.dirname(fileURLToPath(import.meta.url))

export const TASK_LOG_PAGE_SIZE = 200

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(path.join(here, '..', '..', 'package.json'), 'utf8')) as {
      version?: string
    }
    return pkg.version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
}

export const MCP_SERVER_VERSION = readPackageVersion()

function toolError(message: string) {
  return { content: [{ type: 'text' as const, text: message }], isError: true as const }
}

/**
 * Create a fresh McpServer instance bound to a single stateless HTTP request.
 * Avoids transport-overwrite races when concurrent requests hit /mcp.
 */
export function createMcpServer(opts: { clientIp?: string } = {}): McpServer {
  const clientIp = opts.clientIp ?? 'unknown'
  const server = new McpServer({ name: 'kalos', version: MCP_SERVER_VERSION })

  server.registerTool(
    'create_task',
    {
      description: 'Create a new Kalos agent task for a GitHub repository.',
      inputSchema: {
        repo: z
          .string()
          .regex(REPO_RE, 'repo must be in owner/repo format')
          .refine((r) => !r.includes('..'), { message: 'repo must not contain ..' }),
        description: z.string().min(1, 'description is required'),
        baseBranch: z
          .string()
          .regex(BRANCH_RE, 'baseBranch contains disallowed characters')
          .refine((b) => !b.startsWith('-'), { message: "baseBranch must not start with '-'" })
          .refine((b) => !b.includes('..'), { message: "baseBranch must not contain '..'" })
          .optional(),
        modelId: z.string().optional(),
      },
    },
    ({ repo, description, baseBranch, modelId }) => {
      if (!checkTaskCreateRateLimit(clientIp)) {
        return toolError('Too many requests: rate limit exceeded')
      }
      let normalizedModelId: string | null = null
      if (modelId !== undefined) {
        const parsed = parseOpenCodeModelId(modelId)
        if (!parsed) {
          return toolError(`Invalid modelId: ${modelId}`)
        }
        normalizedModelId = parsed.id
      }
      const id = ulid()
      insertTask({
        id,
        repo: normalizeRepoFullName(repo),
        description,
        baseBranch: baseBranch ?? 'main',
        modelId: normalizedModelId,
      })
      return { content: [{ type: 'text' as const, text: JSON.stringify({ id }) }] }
    },
  )

  server.registerTool(
    'get_task',
    {
      description: 'Get the status and details of a Kalos task by ID.',
      inputSchema: { id: z.string() },
    },
    ({ id }) => {
      const task = getTask(id)
      if (!task) return toolError(`Task not found: ${id}`)
      return { content: [{ type: 'text' as const, text: JSON.stringify(task) }] }
    },
  )

  server.registerTool(
    'list_tasks',
    {
      description:
        'List recent Kalos tasks. Pass `status` to filter (e.g. ["pending","running"] for active jobs).',
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional(),
        status: z.array(z.enum(TASK_STATUS_VALUES as [TaskStatus, ...TaskStatus[]])).optional(),
      },
    },
    ({ limit, status }) => {
      const tasks = getRecentTasksFiltered(status ?? null, Math.min(limit ?? 20, 100))
      return { content: [{ type: 'text' as const, text: JSON.stringify(tasks) }] }
    },
  )

  server.registerTool(
    'cancel_task',
    {
      description:
        'Cancel a pending or running Kalos task. Returns the new status. ' +
        'Returns an error if the task is already in a terminal state or unknown.',
      inputSchema: { id: z.string() },
    },
    async ({ id }) => {
      const task = getTask(id)
      if (!task) return toolError(`Task not found: ${id}`)
      const ok = await cancelTask(id)
      if (!ok) return toolError(`Task is not cancellable in status: ${task.status}`)
      const updated = getTask(id)
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({ id, status: updated?.status ?? 'cancelled' }),
          },
        ],
      }
    },
  )

  server.registerTool(
    'get_task_logs',
    {
      description: `Get up to ${TASK_LOG_PAGE_SIZE} logs for a Kalos task. Pass the returned nextCursor as since to continue.`,
      inputSchema: {
        id: z.string(),
        since: z.number().int().min(0).optional(),
      },
    },
    ({ id, since }) => {
      const task = getTask(id)
      if (!task) return toolError(`Task not found: ${id}`)
      const cursor = since ?? 0
      const logs = getLogsForTaskSince(id, cursor, TASK_LOG_PAGE_SIZE)
      const nextCursor = logs.length > 0 ? logs[logs.length - 1]!.id : cursor
      return {
        content: [{ type: 'text' as const, text: JSON.stringify({ logs, nextCursor }) }],
      }
    },
  )

  return server
}
