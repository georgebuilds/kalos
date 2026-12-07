import { describe, test, expect, vi, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  extractSummaryFromStreamJson,
  resolveAgentSummary,
  runClaudeCode,
  stopActiveClaudeProcess,
} from './claude.js'

const tmpDirs: string[] = []

function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'kalos-claude-test-'))
  tmpDirs.push(d)
  return d
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('stream-json summary extraction', () => {
  test('prefers final non-error result event text', () => {
    const lines = [
      JSON.stringify({ type: 'system', subtype: 'init' }),
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Working on it...' }] },
      }),
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'Fixed the auth bug and added unit tests.',
      }),
    ]
    expect(extractSummaryFromStreamJson(lines)).toBe('Fixed the auth bug and added unit tests.')
  })

  test('falls back to last assistant text when no result event is present', () => {
    const lines = [
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'First step.' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', name: 'Bash' },
            { type: 'text', text: 'Updated the router and verified tests.' },
          ],
        },
      }),
    ]
    expect(extractSummaryFromStreamJson(lines)).toBe('Updated the router and verified tests.')
  })

  test('ignores malformed lines and error result events', () => {
    const lines = [
      'not json at all',
      '{broken json',
      JSON.stringify({ type: 'result', is_error: true, result: 'error output' }),
    ]
    expect(extractSummaryFromStreamJson(lines)).toBeNull()
  })

  test('resolveAgentSummary falls back cleanly when summary is missing or blank', () => {
    expect(resolveAgentSummary('Implemented X.', 'sonnet-4.6')).toBe('Implemented X.')
    expect(resolveAgentSummary('   ', 'sonnet-4.6')).toBe(
      'Task completed via Claude Code (sonnet-4.6).',
    )
    expect(resolveAgentSummary(null, 'opus-4.7')).toBe('Task completed via Claude Code (opus-4.7).')
  })
})

describe('runClaudeCode and stopActiveClaudeProcess', () => {
  test('extracts summary from subprocess stdout and terminates active process on stop', async () => {
    const dir = makeTempDir()
    const fakeBin = join(dir, 'fake-claude')
    writeFileSync(
      fakeBin,
      `#!${process.execPath}
console.log(JSON.stringify({ type: 'result', is_error: false, result: 'Done from fake claude.' }))
`,
    )
    chmodSync(fakeBin, 0o755)

    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const res = await runClaudeCode({
      workspace: dir,
      prompt: 'test',
      modelSlug: 'claude-sonnet-4-6',
      apiKey: 'sk-ant-test',
      binary: fakeBin,
    })
    writeSpy.mockRestore()

    expect(res.exitCode).toBe(0)
    expect(res.summary).toBe('Done from fake claude.')
  })

  test('stopActiveClaudeProcess escalates SIGTERM to SIGKILL if claude ignores SIGTERM', async () => {
    const dir = makeTempDir()
    const fakeBin = join(dir, 'stubborn-claude')
    writeFileSync(
      fakeBin,
      `#!${process.execPath}
process.on('SIGTERM', () => {})
console.log('READY')
setTimeout(() => {}, 60000)
`,
    )
    chmodSync(fakeBin, 0o755)

    let markReady!: () => void
    const ready = new Promise<void>((r) => {
      markReady = r
    })
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      if (String(chunk).includes('READY')) markReady()
      return true
    })

    const runPromise = runClaudeCode({
      workspace: dir,
      prompt: 'test',
      modelSlug: 'claude-sonnet-4-6',
      apiKey: 'sk-ant-test',
      binary: fakeBin,
    })

    await ready
    await stopActiveClaudeProcess(150)
    const res = await runPromise
    writeSpy.mockRestore()

    expect(res.signal).toBe('SIGKILL')
  })
})
