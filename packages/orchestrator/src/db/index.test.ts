import Database from 'better-sqlite3'
import { describe, test, expect } from 'vitest'

// Vitest scopes vi.mock() per-file, so we don't need to restore module mocks here.

// Set DATABASE_URL before the module is imported so it uses an in-memory DB.
process.env.DATABASE_URL = ':memory:'

const {
  insertTask,
  getTask,
  getTaskByBranch,
  updateTask,
  getPendingTasks,
  getRunningTasks,
  getNextPendingTask,
  getRunningTaskCount,
  appendLogs,
  getLogsForTask,
  getLogsForTaskSince,
  getSetting,
  setSetting,
  isSetupComplete,
  getRecentTasks,
  getRecentTasksFiltered,
  getRepoSettings,
  setRepoModelId,
  clearRepoSettings,
  listRepoSettings,
  getDefaultModelId,
  setDefaultModelId,
  migrateLegacyModelIds,
  OPENCODE_MODEL_IDS_MIGRATION_KEY,
} = await import('./index.js')

describe('insertTask / getTask', () => {
  test('inserts and retrieves a task with correct fields', () => {
    insertTask({ id: 'db-1', repo: 'owner/repo', baseBranch: 'main', description: 'do stuff' })
    const task = getTask('db-1')
    expect(task).toBeDefined()
    expect(task!.id).toBe('db-1')
    expect(task!.repo).toBe('owner/repo')
    expect(task!.baseBranch).toBe('main')
    expect(task!.description).toBe('do stuff')
    expect(task!.status).toBe('pending')
    expect(task!.branch).toBeNull()
    expect(task!.prUrl).toBeNull()
    expect(task!.containerId).toBeNull()
    expect(task!.error).toBeNull()
    expect(task!.completedAt).toBeNull()
    expect(typeof task!.createdAt).toBe('number')
    expect(typeof task!.updatedAt).toBe('number')
  })

  test('returns undefined for unknown id', () => {
    expect(getTask('nonexistent-id')).toBeUndefined()
  })

  test('getTaskByBranch scopes lookup by repo when repo is supplied', () => {
    insertTask({
      id: 'db-branch-a',
      repo: 'owner/repo-a',
      baseBranch: 'main',
      description: 'task a',
      branch: 'kalos/task-shared',
    })
    insertTask({
      id: 'db-branch-b',
      repo: 'owner/repo-b',
      baseBranch: 'main',
      description: 'task b',
      branch: 'kalos/task-shared',
    })
    expect(getTaskByBranch('kalos/task-shared', 'owner/repo-a')?.id).toBe('db-branch-a')
    expect(getTaskByBranch('kalos/task-shared', 'owner/repo-b')?.id).toBe('db-branch-b')
    expect(getTaskByBranch('kalos/task-shared', 'owner/repo-c')).toBeUndefined()
  })
})

describe('updateTask', () => {
  test('updates status and branch', () => {
    insertTask({ id: 'db-2', repo: 'owner/repo', baseBranch: 'main', description: 'task 2' })
    updateTask('db-2', { status: 'running', branch: 'kalos/task-db-2' })
    const task = getTask('db-2')
    expect(task!.status).toBe('running')
    expect(task!.branch).toBe('kalos/task-db-2')
  })

  test('updates prUrl and completedAt on completion', () => {
    insertTask({ id: 'db-3', repo: 'owner/repo', baseBranch: 'main', description: 'task 3' })
    const ts = Date.now()
    updateTask('db-3', {
      status: 'completed',
      prUrl: 'https://github.com/owner/repo/pull/1',
      completedAt: ts,
    })
    const task = getTask('db-3')
    expect(task!.status).toBe('completed')
    expect(task!.prUrl).toBe('https://github.com/owner/repo/pull/1')
    expect(task!.completedAt).toBe(ts)
  })

  test('sets error and status on failure', () => {
    insertTask({ id: 'db-4', repo: 'owner/repo', baseBranch: 'main', description: 'task 4' })
    updateTask('db-4', { status: 'failed', error: 'something went wrong' })
    const task = getTask('db-4')
    expect(task!.status).toBe('failed')
    expect(task!.error).toBe('something went wrong')
  })

  test('updates updatedAt on each call', () => {
    insertTask({ id: 'db-5', repo: 'owner/repo', baseBranch: 'main', description: 'task 5' })
    const before = getTask('db-5')!.updatedAt
    updateTask('db-5', { status: 'running' })
    const after = getTask('db-5')!.updatedAt
    expect(after).toBeGreaterThanOrEqual(before)
  })
})

describe('getPendingTasks', () => {
  test('returns all pending tasks', () => {
    const pending = getPendingTasks()
    expect(pending.every((t) => t.status === 'pending')).toBe(true)
    expect(pending.some((t) => t.id === 'db-1')).toBe(true)
  })

  test('does not include running/completed/failed tasks', () => {
    const pending = getPendingTasks()
    expect(pending.some((t) => t.id === 'db-2')).toBe(false)
    expect(pending.some((t) => t.id === 'db-3')).toBe(false)
    expect(pending.some((t) => t.id === 'db-4')).toBe(false)
  })
})

describe('getNextPendingTask', () => {
  test('returns the oldest pending task', () => {
    const next = getNextPendingTask()
    expect(next).toBeDefined()
    expect(next!.status).toBe('pending')
    // db-1 was inserted first among pending
    expect(next!.id).toBe('db-1')
  })
})

describe('getRunningTasks / getRunningTaskCount', () => {
  test('returns running tasks only', () => {
    const running = getRunningTasks()
    expect(running.every((t) => t.status === 'running')).toBe(true)
    expect(running.some((t) => t.id === 'db-2')).toBe(true)
  })

  test('count matches the running task list length', () => {
    expect(getRunningTaskCount()).toBe(getRunningTasks().length)
  })
})

describe('appendLogs / getLogsForTask / getLogsForTaskSince', () => {
  test('splits on newlines and stores each line', () => {
    appendLogs('db-1', 'line one\nline two\nline three')
    const logs = getLogsForTask('db-1')
    expect(logs.length).toBe(3)
    expect(logs[0]!.line).toBe('line one')
    expect(logs[1]!.line).toBe('line two')
    expect(logs[2]!.line).toBe('line three')
    expect(logs.every((l) => l.taskId === 'db-1')).toBe(true)
  })

  test('skips empty lines', () => {
    const before = getLogsForTask('db-1').length
    appendLogs('db-1', '\n\n   \n')
    // Only blank/whitespace lines — none should be inserted
    // (filter is `line.length > 0`, whitespace passes — verify behavior)
    const after = getLogsForTask('db-1')
    // The original code filters `line.length > 0`, so ' ' and '   ' are kept
    // but truly empty lines '' are skipped. Only '\n' splits produce '' entries.
    expect(after.length).toBe(before)
  })

  test('does nothing for fully empty input', () => {
    const before = getLogsForTask('db-1').length
    appendLogs('db-1', '')
    expect(getLogsForTask('db-1').length).toBe(before)
  })

  test('getLogsForTaskSince returns only logs after given id', () => {
    const all = getLogsForTask('db-1')
    expect(all.length).toBeGreaterThan(0)
    const firstId = all[0]!.id
    const since = getLogsForTaskSince('db-1', firstId)
    expect(since.length).toBe(all.length - 1)
    expect(since.every((l) => l.id > firstId)).toBe(true)
  })

  test('getLogsForTaskSince returns all logs when afterId is 0', () => {
    const all = getLogsForTask('db-1')
    const since = getLogsForTaskSince('db-1', 0)
    expect(since.length).toBe(all.length)
  })

  test('getLogsForTaskSince pages exactly 200 rows and continues without gaps or duplicates', () => {
    const lines = Array.from({ length: 450 }, (_, index) => `paged line ${index}`)
    appendLogs('db-page', lines.join('\n'))

    const first = getLogsForTaskSince('db-page', 0, 200)
    const second = getLogsForTaskSince('db-page', first[first.length - 1]!.id, 200)
    const final = getLogsForTaskSince('db-page', second[second.length - 1]!.id, 200)

    expect(first).toHaveLength(200)
    expect(second).toHaveLength(200)
    expect(final).toHaveLength(50)

    const all = [...first, ...second, ...final]
    expect(all.map((log) => log.line)).toEqual(lines)
    expect(new Set(all.map((log) => log.id)).size).toBe(lines.length)
    expect(getLogsForTaskSince('db-page', final[final.length - 1]!.id, 200)).toEqual([])
  })
})

describe('getSetting / setSetting / isSetupComplete', () => {
  test('getSetting returns null for unknown key', () => {
    expect(getSetting('no_such_key')).toBeNull()
  })

  test('setSetting and getSetting roundtrip', () => {
    setSetting('my_key', 'hello')
    expect(getSetting('my_key')).toBe('hello')
  })

  test('setSetting overwrites existing value', () => {
    setSetting('my_key', 'updated')
    expect(getSetting('my_key')).toBe('updated')
  })

  test('isSetupComplete is false by default', () => {
    expect(isSetupComplete()).toBe(false)
  })

  test('isSetupComplete returns true after setting setup_complete=true', () => {
    setSetting('setup_complete', 'true')
    expect(isSetupComplete()).toBe(true)
  })
})

describe('getRecentTasks', () => {
  test('returns tasks in descending creation order', () => {
    const tasks = getRecentTasks(10)
    for (let i = 1; i < tasks.length; i++) {
      expect(tasks[i - 1]!.createdAt).toBeGreaterThanOrEqual(tasks[i]!.createdAt)
    }
  })

  test('respects the limit parameter', () => {
    expect(getRecentTasks(2).length).toBeLessThanOrEqual(2)
  })

  test('defaults to 20', () => {
    expect(getRecentTasks().length).toBeLessThanOrEqual(20)
  })
})

describe('getRecentTasksFiltered', () => {
  test('null/empty filter falls back to getRecentTasks', () => {
    const all = getRecentTasksFiltered(null, 100)
    expect(all.length).toBe(getRecentTasks(100).length)
    const empty = getRecentTasksFiltered([], 100)
    expect(empty.length).toBe(getRecentTasks(100).length)
  })

  test('single status filter returns only tasks in that status', () => {
    const pending = getRecentTasksFiltered(['pending'], 100)
    expect(pending.every((t) => t.status === 'pending')).toBe(true)
  })

  test('multi status filter returns the union (e.g. "active jobs")', () => {
    const active = getRecentTasksFiltered(['pending', 'running'], 100)
    expect(active.every((t) => t.status === 'pending' || t.status === 'running')).toBe(true)
  })

  test('respects the limit parameter', () => {
    expect(getRecentTasksFiltered(['pending'], 1).length).toBeLessThanOrEqual(1)
  })
})

describe('insertTask with modelId', () => {
  test('roundtrips modelId on the row', () => {
    insertTask({
      id: 'db-model-1',
      repo: 'owner/repo',
      baseBranch: 'main',
      description: 'pick a model',
      modelId: 'opus-4.7',
    })
    expect(getTask('db-model-1')!.modelId).toBe('opus-4.7')
  })

  test('defaults modelId to null when omitted', () => {
    insertTask({
      id: 'db-model-2',
      repo: 'owner/repo',
      baseBranch: 'main',
      description: 'no model',
    })
    expect(getTask('db-model-2')!.modelId).toBeNull()
  })

  test('updateTask can set modelId after insert', () => {
    insertTask({
      id: 'db-model-3',
      repo: 'owner/repo',
      baseBranch: 'main',
      description: 'late binding',
    })
    updateTask('db-model-3', { modelId: 'haiku-4.5' })
    expect(getTask('db-model-3')!.modelId).toBe('haiku-4.5')
  })
})

describe('default model setting', () => {
  test('returns null before set', () => {
    expect(getDefaultModelId()).toBeNull()
  })

  test('roundtrips through setDefaultModelId', () => {
    setDefaultModelId('sonnet-4.6')
    expect(getDefaultModelId()).toBe('sonnet-4.6')
  })

  test('setDefaultModelId overwrites previous value', () => {
    setDefaultModelId('opus-4.7')
    expect(getDefaultModelId()).toBe('opus-4.7')
  })
})

describe('repo settings', () => {
  test('returns null for an unknown repo', () => {
    expect(getRepoSettings('not/known')).toBeNull()
  })

  test('setRepoModelId / getRepoSettings roundtrip', () => {
    setRepoModelId('owner/repo', 'haiku-4.5')
    expect(getRepoSettings('owner/repo')).toEqual({ repo: 'owner/repo', modelId: 'haiku-4.5' })
  })

  test('setRepoModelId(null) keeps the row but clears the override', () => {
    setRepoModelId('owner/repo2', 'opus-4.7')
    setRepoModelId('owner/repo2', null)
    expect(getRepoSettings('owner/repo2')).toEqual({ repo: 'owner/repo2', modelId: null })
  })

  test('clearRepoSettings drops the row', () => {
    setRepoModelId('owner/repo3', 'sonnet-4.6')
    clearRepoSettings('owner/repo3')
    expect(getRepoSettings('owner/repo3')).toBeNull()
  })

  test('listRepoSettings returns all configured repos sorted', () => {
    clearRepoSettings('owner/repo')
    clearRepoSettings('owner/repo2')
    setRepoModelId('zzz/late', 'haiku-4.5')
    setRepoModelId('aaa/early', 'opus-4.7')
    const all = listRepoSettings()
    const repos = all.map((r) => r.repo)
    expect(repos[0]).toBe('aaa/early')
    expect(repos[repos.length - 1]).toBe('zzz/late')
  })
})

describe('migrateLegacyModelIds', () => {
  function createLegacyDb(): Database.Database {
    const testDb = new Database(':memory:')
    testDb.exec(`
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE repo_settings (repo TEXT PRIMARY KEY, model_id TEXT);
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        base_branch TEXT NOT NULL DEFAULT 'main',
        description TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        model_id TEXT
      );
    `)
    return testDb
  }

  test('startup DB automatically applies migration_opencode_model_ids_v1', () => {
    expect(getSetting(OPENCODE_MODEL_IDS_MIGRATION_KEY)).not.toBeNull()
  })

  test('rewrites all 6 legacy model IDs across settings, repo_settings, and tasks (all statuses) while preserving canonical and null rows', () => {
    const testDb = createLegacyDb()
    try {
      const now = Date.now()
      testDb
        .prepare(`INSERT INTO settings (key, value) VALUES (?, ?)`)
        .run('default_model_id', 'sonnet-4.5')
      testDb.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)`).run('other_key', 'haiku-4')

      const insertRepo = testDb.prepare(`INSERT INTO repo_settings (repo, model_id) VALUES (?, ?)`)
      insertRepo.run('org/r1', 'opus-4.7')
      insertRepo.run('org/r2', 'sonnet-4.6')
      insertRepo.run('org/r3', 'haiku-4.5')
      insertRepo.run('org/r4', 'opus-4.6')
      insertRepo.run('org/r5', 'sonnet-4.5')
      insertRepo.run('org/r6', 'haiku-4')
      insertRepo.run('org/canonical', 'openai/gpt-6.2-sol#high')
      insertRepo.run('org/null-repo', null)

      const insertTaskStmt = testDb.prepare(
        `INSERT INTO tasks (id, repo, description, status, created_at, updated_at, model_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      insertTaskStmt.run('t1', 'org/r1', 'd', 'pending', now, now, 'opus-4.7')
      insertTaskStmt.run('t2', 'org/r2', 'd', 'running', now, now, 'sonnet-4.6')
      insertTaskStmt.run('t3', 'org/r3', 'd', 'completed', now, now, 'haiku-4.5')
      insertTaskStmt.run('t4', 'org/r4', 'd', 'failed', now, now, 'opus-4.6')
      insertTaskStmt.run('t5', 'org/r5', 'd', 'completed', now, now, 'sonnet-4.5')
      insertTaskStmt.run('t6', 'org/r6', 'd', 'cancelled', now, now, 'haiku-4')
      insertTaskStmt.run(
        't7',
        'org/c',
        'd',
        'completed',
        now,
        now,
        'opencode-go/deepseek-v4.1-flash',
      )
      insertTaskStmt.run('t8', 'org/n', 'd', 'pending', now, now, null)

      expect(migrateLegacyModelIds(testDb)).toBe(true)

      const getSettingVal = (k: string) =>
        (
          testDb.prepare(`SELECT value FROM settings WHERE key = ?`).get(k) as
            { value: string } | undefined
        )?.value ?? null
      expect(getSettingVal('default_model_id')).toBe('anthropic/claude-sonnet-4-6')
      // Unrelated settings keys must not be touched.
      expect(getSettingVal('other_key')).toBe('haiku-4')
      expect(getSettingVal(OPENCODE_MODEL_IDS_MIGRATION_KEY)).not.toBeNull()

      const repoRows = testDb
        .prepare(`SELECT repo, model_id FROM repo_settings ORDER BY repo`)
        .all() as Array<{ repo: string; model_id: string | null }>
      expect(repoRows).toEqual([
        { repo: 'org/canonical', model_id: 'openai/gpt-6.2-sol#high' },
        { repo: 'org/null-repo', model_id: null },
        { repo: 'org/r1', model_id: 'anthropic/claude-opus-4-7' },
        { repo: 'org/r2', model_id: 'anthropic/claude-sonnet-4-6' },
        { repo: 'org/r3', model_id: 'anthropic/claude-haiku-4-5' },
        { repo: 'org/r4', model_id: 'anthropic/claude-opus-4-6' },
        { repo: 'org/r5', model_id: 'anthropic/claude-sonnet-4-6' },
        { repo: 'org/r6', model_id: 'anthropic/claude-haiku-4-5' },
      ])

      const taskRows = testDb.prepare(`SELECT id, model_id FROM tasks ORDER BY id`).all() as Array<{
        id: string
        model_id: string | null
      }>
      expect(taskRows).toEqual([
        { id: 't1', model_id: 'anthropic/claude-opus-4-7' },
        { id: 't2', model_id: 'anthropic/claude-sonnet-4-6' },
        { id: 't3', model_id: 'anthropic/claude-haiku-4-5' },
        { id: 't4', model_id: 'anthropic/claude-opus-4-6' },
        { id: 't5', model_id: 'anthropic/claude-sonnet-4-6' },
        { id: 't6', model_id: 'anthropic/claude-haiku-4-5' },
        { id: 't7', model_id: 'opencode-go/deepseek-v4.1-flash' },
        { id: 't8', model_id: null },
      ])
    } finally {
      testDb.close()
    }
  })

  test('is idempotent and skips re-execution once migration_opencode_model_ids_v1 is set', () => {
    const testDb = createLegacyDb()
    try {
      testDb
        .prepare(`INSERT INTO settings (key, value) VALUES (?, ?)`)
        .run('default_model_id', 'haiku-4')

      expect(migrateLegacyModelIds(testDb)).toBe(true)
      const firstSentinel = (
        testDb
          .prepare(`SELECT value FROM settings WHERE key = ?`)
          .get(OPENCODE_MODEL_IDS_MIGRATION_KEY) as { value: string }
      ).value

      // Manually insert a legacy value after migration ran; second call must be a no-op.
      testDb
        .prepare(`INSERT INTO repo_settings (repo, model_id) VALUES (?, ?)`)
        .run('org/after', 'opus-4.7')
      expect(migrateLegacyModelIds(testDb)).toBe(false)

      const secondSentinel = (
        testDb
          .prepare(`SELECT value FROM settings WHERE key = ?`)
          .get(OPENCODE_MODEL_IDS_MIGRATION_KEY) as { value: string }
      ).value
      expect(secondSentinel).toBe(firstSentinel)

      const row = testDb
        .prepare(`SELECT model_id FROM repo_settings WHERE repo = ?`)
        .get('org/after') as { model_id: string }
      expect(row.model_id).toBe('opus-4.7')
    } finally {
      testDb.close()
    }
  })
})
