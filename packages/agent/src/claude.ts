import { spawn, type ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'

const DEFAULT_STOP_GRACE_MS = 5000

/**
 * Strip secrets that should never be visible to Claude Code's Bash tool.
 * Claude Code inherits our env by default; we lock it down to just the
 * Anthropic API key + harmless PATH/HOME/etc. so a prompt-injected `env`
 * call can't leak the GitHub token or anything else.
 */
function safeEnv(): Record<string, string> {
  const allow = new Set([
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
    'ANTHROPIC_API_KEY',
  ])
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && allow.has(k)) out[k] = v
  }
  return out
}

export type ClaudeRunResult = {
  exitCode: number | null
  signal: NodeJS.Signals | null
  summary: string | null
}

type StreamJsonEvent = {
  type?: unknown
  is_error?: unknown
  result?: unknown
  message?: {
    content?: Array<{ type?: unknown; text?: unknown }>
  }
}

export function createStreamJsonSummaryExtractor(): {
  feed: (line: string) => void
  getSummary: () => string | null
} {
  let resultSummary: string | null = null
  let lastAssistantText: string | null = null

  return {
    feed(line: string) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('{')) return
      let event: StreamJsonEvent
      try {
        event = JSON.parse(trimmed) as StreamJsonEvent
      } catch {
        return
      }

      if (
        event.type === 'result' &&
        event.is_error !== true &&
        typeof event.result === 'string' &&
        event.result.trim().length > 0
      ) {
        resultSummary = event.result.trim()
        return
      }

      if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
        const text = event.message.content
          .filter(
            (block): block is { type: 'text'; text: string } =>
              block?.type === 'text' && typeof block.text === 'string',
          )
          .map((block) => block.text)
          .join('')
          .trim()
        if (text.length > 0) {
          lastAssistantText = text
        }
      }
    },

    getSummary() {
      return resultSummary ?? lastAssistantText
    },
  }
}

export function extractSummaryFromStreamJson(lines: Iterable<string>): string | null {
  const extractor = createStreamJsonSummaryExtractor()
  for (const line of lines) extractor.feed(line)
  return extractor.getSummary()
}

export function resolveAgentSummary(summary: string | null | undefined, modelId: string): string {
  const trimmed = summary?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : `Task completed via Claude Code (${modelId}).`
}

let activeClaudeProc: ChildProcess | null = null

function signalClaudeProcess(proc: ChildProcess, signal: NodeJS.Signals): void {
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
 * Forward SIGTERM to the active Claude Code process group and escalate to
 * SIGKILL after `graceMs` if it has not exited. Safe to call when no Claude
 * process is running.
 */
export async function stopActiveClaudeProcess(
  graceMs: number = DEFAULT_STOP_GRACE_MS,
): Promise<void> {
  const proc = activeClaudeProc
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return

  const exited = new Promise<void>((resolve) => {
    proc.once('exit', () => resolve())
  })

  signalClaudeProcess(proc, 'SIGTERM')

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
    signalClaudeProcess(proc, 'SIGKILL')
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
 * Run Claude Code in headless mode against `workspace` with `prompt`. Streams
 * stream-json events to our stdout so the orchestrator captures them in the
 * task log. Resolves when claude exits.
 *
 * Caller is responsible for everything around the Claude invocation: cloning
 * the repo, creating the branch (already done before this fires), committing
 * any leftover dirty state, pushing, and opening the PR.
 */
export function runClaudeCode(opts: {
  workspace: string
  prompt: string
  modelSlug: string
  apiKey: string
  binary?: string
}): Promise<ClaudeRunResult> {
  return new Promise((resolve, reject) => {
    const env = safeEnv()
    env.ANTHROPIC_API_KEY = opts.apiKey

    const args = [
      '-p',
      opts.prompt,
      '--model',
      opts.modelSlug,
      '--output-format',
      'stream-json',
      '--dangerously-skip-permissions',
      '--verbose',
    ]

    const proc = spawn(opts.binary ?? 'claude', args, {
      cwd: opts.workspace,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    activeClaudeProc = proc

    const summaryExtractor = createStreamJsonSummaryExtractor()

    // Pipe stream-json events line-by-line to our stdout. The orchestrator's
    // appendLogs splits on \n, so we want one event per line — readline gives
    // us that even if claude writes partial chunks.
    const stdoutRl = createInterface({ input: proc.stdout, crlfDelay: Infinity })
    stdoutRl.on('line', (line) => {
      summaryExtractor.feed(line)
      process.stdout.write(`[claude] ${line}\n`)
    })

    const stderrRl = createInterface({ input: proc.stderr, crlfDelay: Infinity })
    stderrRl.on('line', (line) => {
      process.stderr.write(`[claude:err] ${line}\n`)
    })

    const clearActive = () => {
      if (activeClaudeProc === proc) activeClaudeProc = null
    }

    proc.on('error', (err) => {
      clearActive()
      reject(err)
    })
    proc.on('exit', (code, signal) => {
      clearActive()
      resolve({ exitCode: code, signal, summary: summaryExtractor.getSummary() })
    })
  })
}
