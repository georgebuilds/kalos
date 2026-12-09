import { spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable } from 'node:stream'
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ulid } from 'ulid'
import { getCachedInstallationToken, getGithubConfig } from '../github/auth.js'
import { config } from '../config.js'
import { RetainedLines, TailText } from './bounded.js'
import {
  buildAgentSecretsPayload,
  loadExtraOpenCodeConfigContent,
  resolveProviderCredentials,
} from '../credentials.js'
import type { Task } from '../db/index.js'
import type { Executor, ExecutionResult } from './executor.js'

type AgentChildProcess = ChildProcessByStdio<null, Readable, Readable>

const DEFAULT_KILL_GRACE_MS = 5000
const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
export const DEFAULT_AGENT_ENTRY = join(PROJECT_ROOT, 'packages/agent/src/index.ts')

/**
 * Explicit allowlist of host environment variables forwarded to the agent
 * child process. Keeps orchestrator secrets (KALOS_API_KEY,
 * GITHUB_WEBHOOK_SECRET, GITHUB_APP_PRIVATE_KEY, provider API keys) and host
 * XDG_* paths (opencode.db / opencode.jsonc) out of agent env.
 */
export const SAFE_HOST_ENV_ALLOWLIST = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'LANG',
  'LC_ALL',
  'TZ',
  'TMPDIR',
  'TEMP',
  'TMP',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
])

/**
 * Remove per-task secret files left behind by an orchestrator crash. Called
 * once at process-mode startup before the worker dispatches anything; live
 * tasks are not possible yet, and the agent unlinks its file immediately.
 */
export function sweepStaleSecrets(workspaceRoot: string = config.workspaceRoot): number {
  if (!existsSync(workspaceRoot)) return 0
  let entries
  try {
    entries = readdirSync(workspaceRoot, { withFileTypes: true })
  } catch {
    return 0
  }
  let removed = 0
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith('.secrets-') || !entry.name.endsWith('.json')) {
      continue
    }
    try {
      rmSync(join(workspaceRoot, entry.name), { force: true })
      removed++
    } catch {
      // Best-effort cleanup; the dashboard still reports missing credentials.
    }
  }
  return removed
}

export function buildAgentEnv(
  task: Task,
  opts: {
    secretsFile: string
    workspace: string
    toolchainDir: string
    modelId?: string | undefined
    opencodeBin?: string | undefined
    opencodeConfigContent?: string | undefined
  },
  hostEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const baseEnv: Record<string, string> = {}
  for (const [k, v] of Object.entries(hostEnv)) {
    if (v !== undefined && SAFE_HOST_ENV_ALLOWLIST.has(k)) {
      baseEnv[k] = v
    }
  }

  const isCiFix = task.ciFixAttempts > 0
  const resolvedModelId = opts.modelId ?? task.modelId
  return {
    ...baseEnv,
    TASK_ID: task.id,
    TASK_DESCRIPTION: task.description,
    REPO: task.repo,
    BASE_BRANCH: task.baseBranch,
    NEW_BRANCH: task.branch!,
    KALOS_SECRETS_FILE: opts.secretsFile,
    // Canonical OpenCode provider/model[#variant] identifier.
    ...(resolvedModelId ? { KALOS_MODEL_ID: resolvedModelId } : {}),
    ...(opts.opencodeBin ? { KALOS_OPENCODE_BIN: opts.opencodeBin } : {}),
    ...(opts.opencodeConfigContent
      ? { KALOS_OPENCODE_CONFIG_CONTENT: opts.opencodeConfigContent }
      : {}),
    AGENT_WORKSPACE: opts.workspace,
    MISE_DATA_DIR: opts.toolchainDir,
    ...(isCiFix ? { CHECKOUT_EXISTING_BRANCH: '1', FORCE_PUSH: '1' } : {}),
  }
}

function signalProcessGroup(proc: AgentChildProcess, signal: NodeJS.Signals): void {
  if (proc.pid && process.platform !== 'win32') {
    try {
      process.kill(-proc.pid, signal)
      return
    } catch {
      // Fall back to direct child signal if process group no longer exists.
    }
  }
  try {
    proc.kill(signal)
  } catch {
    // Process already exited.
  }
}

async function terminateProcessGroup(proc: AgentChildProcess, graceMs: number): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return

  const exited = new Promise<void>((resolve) => {
    proc.once('exit', () => resolve())
  })

  signalProcessGroup(proc, 'SIGTERM')

  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = await Promise.race([
    exited.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), graceMs)
      timer.unref()
    }),
  ])
  if (timer) clearTimeout(timer)

  if (timedOut && proc.exitCode === null && proc.signalCode === null) {
    signalProcessGroup(proc, 'SIGKILL')
    await Promise.race([
      exited,
      new Promise<void>((resolve) => {
        const killWait = setTimeout(resolve, 1000)
        killWait.unref()
      }),
    ])
  }
}

/**
 * Runs the agent as a child process on the orchestrator host using node:child_process.spawn.
 *
 * Trade-offs vs DockerExecutor:
 * - No container isolation: the agent runs as the same OS user, with full access to
 *   the host filesystem and network. Intentional for single-user self-hosted setups
 *   where Docker is unavailable or undesired.
 * - No resource limits (memory, PID count, capabilities) — rely on OS defaults.
 * - On orchestrator restart, in-flight processes are orphaned and their tasks are
 *   marked failed (unlike Docker, we cannot re-attach after restart).
 */
export class ChildProcessExecutor implements Executor {
  private executions = new Map<string, ChildExecution>()
  private readonly killGraceMs: number
  private readonly spawnCommand: { command: string; args: string[] }

  constructor(
    opts: {
      killGraceMs?: number
      spawnCommand?: { command: string; args: string[] }
    } = {},
  ) {
    this.killGraceMs = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS
    this.spawnCommand = opts.spawnCommand ?? {
      command: 'npx',
      args: ['tsx', DEFAULT_AGENT_ENTRY],
    }
  }

  async run(task: Task): Promise<{ executionId: string }> {
    // Validate least-privilege provider credentials before preparing the run.
    const creds = resolveProviderCredentials(task.modelId)
    const extraConfigContent = loadExtraOpenCodeConfigContent()

    const githubConfig = getGithubConfig()
    const token = await getCachedInstallationToken(githubConfig)

    // Per-task workspace lives under config.workspaceRoot. The shared mise
    // data dir lets every task reuse downloaded language runtimes.
    const workspaceRoot = config.workspaceRoot
    const workspace = join(workspaceRoot, task.id)
    const toolchainDir = config.toolchainDir
    mkdirSync(workspace, { recursive: true })
    mkdirSync(toolchainDir, { recursive: true })

    // Deliver least-privilege credentials via an ephemeral 0600 file rather
    // than child process env (keeping secrets out of /proc/<pid>/environ).
    // The agent reads and unlinks it immediately at startup; we also delete
    // it on spawn failure, process exit, and cleanup() as a safeguard.
    const secretsFile = join(workspaceRoot, `.secrets-${task.id}.json`)
    writeFileSync(secretsFile, JSON.stringify(buildAgentSecretsPayload(token, creds)), {
      encoding: 'utf8',
      mode: 0o600,
    })
    chmodSync(secretsFile, 0o600)

    const env = buildAgentEnv(task, {
      secretsFile,
      workspace,
      toolchainDir,
      modelId: creds.modelId,
      opencodeBin: process.env.KALOS_OPENCODE_BIN?.trim() || undefined,
      opencodeConfigContent: extraConfigContent,
    })

    let proc: AgentChildProcess
    try {
      proc = spawn(this.spawnCommand.command, this.spawnCommand.args, {
        cwd: PROJECT_ROOT,
        env,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (err) {
      rmSync(secretsFile, { force: true })
      throw err
    }

    const id = ulid()
    const exec = new ChildExecution(proc, workspace, secretsFile)
    this.executions.set(id, exec)

    exec.start().catch((err: unknown) => {
      console.error(`[child-process-executor] driver error for ${id}:`, err)
      exec.forceDone(-1)
    })

    return { executionId: id }
  }

  async *logs(executionId: string): AsyncIterable<string> {
    const exec = this.executions.get(executionId)
    if (!exec) return

    let consumed = 0
    while (true) {
      if (consumed < exec.lines.earliestIndex) consumed = exec.lines.earliestIndex
      while (consumed < exec.lines.length) {
        const line = exec.lines.at(consumed)
        consumed++
        if (line !== undefined) yield line
      }
      if (exec.done) return
      await exec.notifierPromise
    }
  }

  async wait(executionId: string): Promise<ExecutionResult> {
    const exec = this.executions.get(executionId)
    if (!exec) return { exitCode: -1, stdout: '', stderr: '' }

    while (!exec.done) {
      await exec.notifierPromise
    }

    return {
      exitCode: exec.exitCode ?? -1,
      stdout: exec.stdoutText,
      stderr: exec.stderrText,
    }
  }

  async cleanup(executionId: string): Promise<void> {
    const exec = this.executions.get(executionId)
    if (!exec) return

    exec.forceDone(-1)
    await terminateProcessGroup(exec.proc, this.killGraceMs)

    try {
      rmSync(exec.secretsFile, { force: true })
    } catch (err) {
      console.warn(
        `[child-process-executor] failed to remove secrets file ${exec.secretsFile}:`,
        err,
      )
    }

    try {
      rmSync(exec.workspace, { recursive: true, force: true })
    } catch (err) {
      console.warn(`[child-process-executor] failed to remove workspace ${exec.workspace}:`, err)
    }

    this.executions.delete(executionId)
  }
}

class ChildExecution {
  readonly proc: AgentChildProcess
  readonly workspace: string
  readonly secretsFile: string
  readonly lines = new RetainedLines()
  stdoutText = ''
  stderrText = ''
  done = false
  exitCode: number | null = null

  private _notifier = makeNotifier()

  get notifierPromise(): Promise<void> {
    return this._notifier.promise
  }

  constructor(proc: AgentChildProcess, workspace: string, secretsFile: string) {
    this.proc = proc
    this.workspace = workspace
    this.secretsFile = secretsFile

    this.proc.once('error', (err) => {
      const msg = err instanceof Error ? err.message : String(err)
      this.stderrText = this.stderrText ? `${this.stderrText}\n${msg}` : msg
      this.lines.push(msg)
      try {
        rmSync(this.secretsFile, { force: true })
      } catch {
        // Best-effort cleanup on spawn error.
      }
      this.forceDone(-1)
    })
  }

  private notify(): void {
    const old = this._notifier
    this._notifier = makeNotifier()
    old.resolve()
  }

  forceDone(code: number): void {
    if (this.done) return
    this.done = true
    this.exitCode = code
    this.notify()
  }

  async start(): Promise<void> {
    const [stdout, stderr] = await Promise.all([
      readLines(this.proc.stdout, (line) => {
        this.lines.push(line)
        this.notify()
      }),
      readLines(this.proc.stderr, (line) => {
        this.lines.push(line)
        this.notify()
      }),
    ])

    this.stdoutText = stdout
    if (stderr) {
      this.stderrText = this.stderrText ? `${stderr}\n${this.stderrText}` : stderr
    }

    const code = await new Promise<number>((resolve) => {
      if (this.done) {
        resolve(this.exitCode ?? -1)
        return
      }
      if (this.proc.exitCode !== null) {
        resolve(this.proc.exitCode)
        return
      }
      this.proc.once('exit', (exitCode) => resolve(exitCode ?? -1))
      this.proc.once('error', () => resolve(-1))
    })
    try {
      rmSync(this.secretsFile, { force: true })
    } catch {
      // Best-effort safeguard in case the agent crashed before unlinking.
    }
    if (!this.done) {
      this.done = true
      this.exitCode = code
      this.notify()
    }
  }
}

type Notifier = { promise: Promise<void>; resolve: () => void }

function makeNotifier(): Notifier {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

async function readLines(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void,
): Promise<string> {
  const tail = new TailText()
  const rl = createInterface({ input: stream, crlfDelay: Infinity })
  for await (const line of rl) {
    onLine(line)
    tail.push(`${line}\n`)
  }
  return tail.toString()
}
