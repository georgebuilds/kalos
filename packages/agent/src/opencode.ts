import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { createOpenCodeJsonStreamParser } from '@kalos/shared/opencode-stream'

const DEFAULT_STOP_GRACE_MS = 5000

/**
 * Explicit minimal allowlist of host environment variables forwarded to the
 * OpenCode subprocess. Excludes GITHUB_TOKEN, KALOS_* secrets, provider keys
 * (injected explicitly via `providerEnv`), and host XDG_* paths (overridden
 * to an isolated per-task 0700 temp directory).
 */
export const SAFE_OPENCODE_ENV_ALLOWLIST = new Set([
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
  'MISE_DATA_DIR',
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

const LOCKDOWN_ENV_KEYS = new Set([
  'OPENCODE_DISABLE_PROJECT_CONFIG',
  'OPENCODE_CONFIG_PROJECT_DISABLE',
  'OPENCODE_DISABLE_AUTOUPDATE',
  'OPENCODE_FILEWATCHER_DISABLE',
  'OPENCODE_CONFIG_CONTENT',
  'XDG_DATA_HOME',
  'XDG_CONFIG_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'GITHUB_TOKEN',
])

export type OpenCodeRunResult = {
  exitCode: number | null
  signal: NodeJS.Signals | null
  summary: string | null
  errorMessage: string | null
}

export type RunOpenCodeOptions = {
  workspace: string
  prompt: string
  modelId: string
  providerEnv?: Readonly<Record<string, string>> | undefined
  authExport?: string | undefined
  miseDataDirs?: readonly string[] | undefined
  extraConfigContent?: string | undefined
  binary?: string | undefined
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toDirectoryGlob(dir: string): string | null {
  const normalized = dir.trim().replace(/\/+$/, '')
  if (normalized.length === 0) return null
  return `${normalized}/*`
}

/**
 * Build the mandatory headless `OPENCODE_CONFIG_CONTENT` JSON policy.
 *
 * Allows workspace tool execution (`*`: allow) while denying interactive
 * questions, doom loops, browser tools, and external directory access outside
 * `tmpDir` and the configured `mise` data directory (or directories). If an
 * operator provides `extraConfigContent`, it is merged beneath Kalos's
 * mandatory `permission` policy so operator config cannot weaken permissions.
 */
export function buildOpenCodeConfigContent(opts?: {
  tmpDir?: string | undefined
  miseDataDirs?: readonly string[] | undefined
  extraConfigContent?: string | undefined
}): string {
  const externalDirectory: Record<string, string> = { '*': 'deny' }
  const rawDirs: string[] = [opts?.tmpDir ?? tmpdir()]
  if (opts?.miseDataDirs) {
    rawDirs.push(...opts.miseDataDirs)
  } else if (process.env.MISE_DATA_DIR) {
    rawDirs.push(process.env.MISE_DATA_DIR)
  }

  for (const dir of rawDirs) {
    const glob = toDirectoryGlob(dir)
    if (glob) externalDirectory[glob] = 'allow'
  }

  const mandatoryPermission = {
    '*': 'allow',
    question: 'deny',
    doom_loop: 'deny',
    browser: 'deny',
    external_directory: externalDirectory,
  }

  let baseConfig: Record<string, unknown> = {}
  if (opts?.extraConfigContent && opts.extraConfigContent.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(opts.extraConfigContent)
      if (isPlainObject(parsed)) {
        baseConfig = parsed
      }
    } catch {
      // Ignore malformed operator config rather than weakening mandatory policy.
    }
  }

  const existingAgents = isPlainObject(baseConfig.agent) ? baseConfig.agent : {}
  const existingBuild = isPlainObject(existingAgents.build) ? existingAgents.build : {}

  return JSON.stringify({
    ...baseConfig,
    permission: mandatoryPermission,
    agent: {
      ...existingAgents,
      build: {
        ...existingBuild,
        permission: mandatoryPermission,
      },
    },
  })
}

/**
 * Build a stripped, isolated environment for an OpenCode subprocess.
 */
export function buildOpenCodeEnv(opts: {
  opencodeHome: string
  providerEnv?: Readonly<Record<string, string>> | undefined
  miseDataDirs?: readonly string[] | undefined
  extraConfigContent?: string | undefined
  baseEnv?: NodeJS.ProcessEnv | undefined
}): Record<string, string> {
  const sourceEnv = opts.baseEnv ?? process.env
  const out: Record<string, string> = {}

  for (const [k, v] of Object.entries(sourceEnv)) {
    if (v !== undefined && SAFE_OPENCODE_ENV_ALLOWLIST.has(k)) {
      out[k] = v
    }
  }

  if (opts.providerEnv) {
    for (const [k, v] of Object.entries(opts.providerEnv)) {
      if (typeof v === 'string' && v.length > 0 && !LOCKDOWN_ENV_KEYS.has(k)) {
        out[k] = v
      }
    }
  }

  out.XDG_DATA_HOME = join(opts.opencodeHome, 'data')
  out.XDG_CONFIG_HOME = join(opts.opencodeHome, 'config')
  out.XDG_STATE_HOME = join(opts.opencodeHome, 'state')
  out.XDG_CACHE_HOME = join(opts.opencodeHome, 'cache')

  out.OPENCODE_DISABLE_PROJECT_CONFIG = '1'
  out.OPENCODE_CONFIG_PROJECT_DISABLE = '1'
  out.OPENCODE_DISABLE_AUTOUPDATE = '1'
  out.OPENCODE_FILEWATCHER_DISABLE = '1'
  out.OPENCODE_CONFIG_CONTENT = buildOpenCodeConfigContent({
    tmpDir: out.TMPDIR || tmpdir(),
    miseDataDirs: opts.miseDataDirs ?? (out.MISE_DATA_DIR ? [out.MISE_DATA_DIR] : []),
    extraConfigContent: opts.extraConfigContent,
  })

  return out
}

export function resolveAgentSummary(summary: string | null | undefined, modelId: string): string {
  const trimmed = summary?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : `Task completed via OpenCode (${modelId}).`
}

export const SIGTERM_EXIT_CODE = 143

/**
 * Determine whether an OpenCode invocation should fail the task.
 * Non-zero exits always fail; a zero exit with an NDJSON `error` event and no
 * produced working-tree changes or commits also fails so provider/auth errors
 * are not silently reported as completed tasks.
 */
export function getOpenCodeFailureReason(opts: {
  exitCode: number | null
  signal: NodeJS.Signals | null
  errorMessage: string | null
  hasWorkingTreeChanges: boolean
  hasNewCommits: boolean
}): string | null {
  if (opts.exitCode !== 0) {
    return opts.errorMessage ?? `OpenCode exited with code ${opts.exitCode} (signal=${opts.signal})`
  }
  if (opts.errorMessage && !opts.hasWorkingTreeChanges && !opts.hasNewCommits) {
    return opts.errorMessage
  }
  return null
}

let activeOpenCodeProc: ChildProcess | null = null
let activeOpenCodeHome: string | null = null
let stopRequested = false

function cleanupOpenCodeHome(dir: string | null): void {
  if (!dir) return
  if (activeOpenCodeHome === dir) activeOpenCodeHome = null
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // Best-effort scratch directory cleanup.
  }
}

function signalOpenCodeProcess(proc: ChildProcess, signal: NodeJS.Signals): void {
  if (proc.pid && process.platform !== 'win32') {
    try {
      process.kill(-proc.pid, signal)
      return
    } catch {
      // Process group may not exist; fall back to direct child signal.
    }
  }
  try {
    proc.kill(signal)
  } catch {
    // Already exited.
  }
}

/**
 * Forward SIGTERM to the active OpenCode process group, escalate to SIGKILL
 * after `graceMs` if it has not exited, and remove the active isolated XDG
 * temp directory. Safe to call when no OpenCode process is running.
 */
export async function stopActiveOpenCodeProcess(
  graceMs: number = DEFAULT_STOP_GRACE_MS,
): Promise<void> {
  stopRequested = true
  const proc = activeOpenCodeProc

  if (proc && proc.exitCode === null && proc.signalCode === null) {
    const exited = new Promise<void>((resolve) => {
      proc.once('exit', () => resolve())
    })

    signalOpenCodeProcess(proc, 'SIGTERM')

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
      signalOpenCodeProcess(proc, 'SIGKILL')
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          const killWait = setTimeout(resolve, 1000)
          killWait.unref()
        }),
      ])
    }
  }

  cleanupOpenCodeHome(activeOpenCodeHome)
}

function createIsolatedOpenCodeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kalos-opencode-'))
  chmodSync(dir, 0o700)
  for (const sub of ['data', 'config', 'state', 'cache']) {
    mkdirSync(join(dir, sub), { mode: 0o700, recursive: true })
  }
  return dir
}

async function importOpenCodeAuthExport(opts: {
  binary: string
  opencodeHome: string
  authExport: string
  env: Record<string, string>
}): Promise<void> {
  const authFile = join(opts.opencodeHome, 'auth-export.json')
  writeFileSync(authFile, opts.authExport, { encoding: 'utf8', mode: 0o600 })
  chmodSync(authFile, 0o600)

  try {
    await new Promise<void>((resolve, reject) => {
      const proc = spawn(opts.binary, ['auth', 'import', authFile, '--standalone'], {
        cwd: opts.opencodeHome,
        env: opts.env,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      activeOpenCodeProc = proc

      const stderrChunks: string[] = []
      const stdoutRl = createInterface({ input: proc.stdout, crlfDelay: Infinity })
      const stderrRl = createInterface({ input: proc.stderr, crlfDelay: Infinity })

      const stdoutDone = new Promise<void>((r) => stdoutRl.once('close', () => r()))
      const stderrDone = new Promise<void>((r) => stderrRl.once('close', () => r()))

      stdoutRl.on('line', (line) => {
        process.stdout.write(`[opencode] ${line}\n`)
      })
      stderrRl.on('line', (line) => {
        stderrChunks.push(line)
        process.stderr.write(`[opencode:err] ${line}\n`)
      })

      const clearActive = () => {
        if (activeOpenCodeProc === proc) activeOpenCodeProc = null
      }

      proc.on('error', (err) => {
        clearActive()
        reject(err)
      })
      proc.on('close', (code, signal) => {
        clearActive()
        void Promise.all([stdoutDone, stderrDone]).then(() => {
          if (code === 0) {
            resolve()
            return
          }
          const detail = stderrChunks.join(' ').trim()
          reject(
            new Error(
              `opencode auth import failed (code=${code}, signal=${signal})${detail ? `: ${detail}` : ''}`,
            ),
          )
        })
      })
    })
  } finally {
    rmSync(authFile, { force: true })
  }
}

/**
 * Run OpenCode in headless standalone mode against `workspace` with `prompt`
 * piped over stdin. Streams NDJSON events to stdout prefixed with `[opencode] `
 * (and stderr prefixed with `[opencode:err] `) so the orchestrator captures
 * them in the task log without risking `PR_URL=` sentinel spoofing.
 */
export async function runOpenCode(opts: RunOpenCodeOptions): Promise<OpenCodeRunResult> {
  stopRequested = false
  const binary = opts.binary ?? process.env.KALOS_OPENCODE_BIN ?? 'opencode'
  const opencodeHome = createIsolatedOpenCodeHome()
  activeOpenCodeHome = opencodeHome

  try {
    const env = buildOpenCodeEnv({
      opencodeHome,
      providerEnv: opts.providerEnv,
      miseDataDirs: opts.miseDataDirs,
      extraConfigContent: opts.extraConfigContent,
    })

    if (opts.authExport && opts.authExport.trim().length > 0) {
      await importOpenCodeAuthExport({
        binary,
        opencodeHome,
        authExport: opts.authExport,
        env,
      })
      if (stopRequested) {
        return { exitCode: null, signal: 'SIGTERM', summary: null, errorMessage: null }
      }
    }

    const args = [
      'run',
      '--standalone',
      '--format',
      'json',
      '--auto',
      '--archived',
      '--agent',
      'build',
      '--model',
      opts.modelId,
    ]

    return await new Promise<OpenCodeRunResult>((resolve, reject) => {
      const proc = spawn(binary, args, {
        cwd: opts.workspace,
        env,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      activeOpenCodeProc = proc

      // Pipe prompt over stdin and close immediately so leading dashes are never
      // parsed as CLI flags and long CI-fix prompts avoid Linux E2BIG limits.
      proc.stdin.on('error', () => {
        // Ignore EPIPE if subprocess terminates before draining stdin.
      })
      proc.stdin.end(opts.prompt, 'utf8')

      const parser = createOpenCodeJsonStreamParser()

      const stdoutRl = createInterface({ input: proc.stdout, crlfDelay: Infinity })
      const stderrRl = createInterface({ input: proc.stderr, crlfDelay: Infinity })

      const stdoutDone = new Promise<void>((r) => stdoutRl.once('close', () => r()))
      const stderrDone = new Promise<void>((r) => stderrRl.once('close', () => r()))

      stdoutRl.on('line', (line) => {
        parser.feed(line)
        process.stdout.write(`[opencode] ${line}\n`)
      })

      stderrRl.on('line', (line) => {
        process.stderr.write(`[opencode:err] ${line}\n`)
      })

      const clearActive = () => {
        if (activeOpenCodeProc === proc) activeOpenCodeProc = null
      }

      proc.on('error', (err) => {
        clearActive()
        reject(err)
      })
      proc.on('close', (code, signal) => {
        clearActive()
        void Promise.all([stdoutDone, stderrDone]).then(() => {
          const parsed = parser.getResult()
          resolve({
            exitCode: code,
            signal,
            summary: parsed.finalText,
            errorMessage: parsed.error?.message ?? null,
          })
        })
      })
    })
  } finally {
    cleanupOpenCodeHome(opencodeHome)
  }
}
