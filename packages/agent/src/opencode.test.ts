import { describe, test, expect, vi, afterEach } from 'vitest'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SIGTERM_EXIT_CODE,
  buildOpenCodeConfigContent,
  buildOpenCodeEnv,
  getOpenCodeFailureReason,
  resolveAgentSummary,
  runOpenCode,
  stopActiveOpenCodeProcess,
} from './opencode.js'
import {
  loadAgentSecrets,
  selectProviderEnvForModel,
  stripSecretsFromProcessEnv,
} from './secrets.js'

const tmpDirs: string[] = []

function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'kalos-opencode-test-'))
  tmpDirs.push(d)
  return d
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('resolveAgentSummary', () => {
  test('returns trimmed summary or OpenCode fallback', () => {
    expect(resolveAgentSummary('  Implemented feature X.  ', 'anthropic/claude-sonnet-5-5')).toBe(
      'Implemented feature X.',
    )
    expect(resolveAgentSummary('   ', 'anthropic/claude-sonnet-5-5')).toBe(
      'Task completed via OpenCode (anthropic/claude-sonnet-5-5).',
    )
    expect(resolveAgentSummary(null, 'opencode-go/deepseek-v4.1-flash')).toBe(
      'Task completed via OpenCode (opencode-go/deepseek-v4.1-flash).',
    )
  })
})

describe('buildOpenCodeConfigContent and buildOpenCodeEnv', () => {
  test('enforces mandatory headless permission policy and external_directory allowlist', () => {
    const raw = buildOpenCodeConfigContent({
      tmpDir: '/tmp/',
      miseDataDirs: ['/cache/mise/'],
    })
    const parsed = JSON.parse(raw) as {
      permission: {
        '*': string
        question: string
        doom_loop: string
        browser: string
        external_directory: Record<string, string>
      }
    }
    expect(parsed.permission).toEqual({
      '*': 'allow',
      question: 'deny',
      doom_loop: 'deny',
      browser: 'deny',
      external_directory: {
        '*': 'deny',
        '/tmp/*': 'allow',
        '/cache/mise/*': 'allow',
      },
    })
  })

  test('merges operator extraConfigContent beneath mandatory permission rules including agent.build', () => {
    const raw = buildOpenCodeConfigContent({
      tmpDir: '/tmp',
      miseDataDirs: ['/cache/mise'],
      extraConfigContent: JSON.stringify({
        provider: { custom: { baseURL: 'http://localhost:11434/v1' } },
        permission: { '*': 'allow', question: 'allow', browser: 'allow' },
        agent: {
          build: {
            description: 'custom build note',
            permission: {
              '*': 'allow',
              question: 'allow',
              browser: 'allow',
              external_directory: { '*': 'allow' },
            },
          },
          other: { mode: 'subagent' },
        },
      }),
    })
    const parsed = JSON.parse(raw) as {
      provider: Record<string, unknown>
      permission: Record<string, unknown>
      agent: {
        build: { description?: string; permission: Record<string, unknown> }
        other: Record<string, unknown>
      }
    }
    expect(parsed.provider).toEqual({ custom: { baseURL: 'http://localhost:11434/v1' } })
    expect(parsed.permission.question).toBe('deny')
    expect(parsed.permission.browser).toBe('deny')
    expect(parsed.permission.doom_loop).toBe('deny')
    expect(parsed.agent.build.description).toBe('custom build note')
    expect(parsed.agent.build.permission).toEqual(parsed.permission)
    expect(parsed.agent.other).toEqual({ mode: 'subagent' })
  })

  test('getOpenCodeFailureReason fails zero-exit NDJSON errors with no produced changes and uses 143 for SIGTERM', () => {
    expect(SIGTERM_EXIT_CODE).toBe(143)
    expect(
      getOpenCodeFailureReason({
        exitCode: 0,
        signal: null,
        errorMessage: 'Invalid API key',
        hasWorkingTreeChanges: false,
        hasNewCommits: false,
      }),
    ).toBe('Invalid API key')
    expect(
      getOpenCodeFailureReason({
        exitCode: 0,
        signal: null,
        errorMessage: 'Transient warning',
        hasWorkingTreeChanges: false,
        hasNewCommits: true,
      }),
    ).toBeNull()
    expect(
      getOpenCodeFailureReason({
        exitCode: 0,
        signal: null,
        errorMessage: null,
        hasWorkingTreeChanges: false,
        hasNewCommits: false,
      }),
    ).toBeNull()
    expect(
      getOpenCodeFailureReason({
        exitCode: 1,
        signal: null,
        errorMessage: null,
        hasWorkingTreeChanges: true,
        hasNewCommits: true,
      }),
    ).toContain('exited with code 1')
  })

  test('strips non-allowlisted host env vars and blocks lockdown overrides from providerEnv', () => {
    const opencodeHome = makeTempDir()
    const env = buildOpenCodeEnv({
      opencodeHome,
      baseEnv: {
        PATH: '/usr/bin',
        HOME: '/home/node',
        MISE_DATA_DIR: '/cache/mise',
        GITHUB_TOKEN: 'ghs_secret_should_never_pass',
        KALOS_API_KEY: 'kalos_secret',
        ANTHROPIC_API_KEY: 'sk-ant-host-leak',
        XDG_DATA_HOME: '/home/host/.local/share',
        XDG_CONFIG_HOME: '/home/host/.config',
      },
      providerEnv: {
        OPENCODE_API_KEY: 'oc_live_key',
        GITHUB_TOKEN: 'ghs_sneaky_override',
        OPENCODE_DISABLE_PROJECT_CONFIG: '0',
        XDG_DATA_HOME: '/tmp/override',
      },
    })

    expect(env.PATH).toBe('/usr/bin')
    expect(env.OPENCODE_API_KEY).toBe('oc_live_key')
    expect(env.GITHUB_TOKEN).toBeUndefined()
    expect(env.KALOS_API_KEY).toBeUndefined()
    expect(env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(env.XDG_DATA_HOME).toBe(join(opencodeHome, 'data'))
    expect(env.XDG_CONFIG_HOME).toBe(join(opencodeHome, 'config'))
    expect(env.XDG_STATE_HOME).toBe(join(opencodeHome, 'state'))
    expect(env.XDG_CACHE_HOME).toBe(join(opencodeHome, 'cache'))
    expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1')
    expect(env.OPENCODE_CONFIG_PROJECT_DISABLE).toBe('1')
    expect(env.OPENCODE_DISABLE_AUTOUPDATE).toBe('1')
    expect(env.OPENCODE_FILEWATCHER_DISABLE).toBe('1')
    expect(env.OPENCODE_CONFIG_CONTENT).toBeTruthy()
  })
})

describe('runOpenCode and stopActiveOpenCodeProcess', () => {
  test('pipes prompt over stdin, passes canonical args, extracts NDJSON summary, strips secrets, and cleans XDG home', async () => {
    const dir = makeTempDir()
    const recordPath = join(dir, 'invocation.json')
    const fakeBin = join(dir, 'fake-opencode')

    writeFileSync(
      fakeBin,
      `#!${process.execPath}
const fs = require('node:fs')
const chunks = []
process.stdin.on('data', (c) => chunks.push(c))
process.stdin.on('end', () => {
  const prompt = Buffer.concat(chunks).toString('utf8')
  const xdgData = process.env.XDG_DATA_HOME
  const homeDir = require('node:path').dirname(xdgData)
  const mode = fs.statSync(homeDir).mode & 0o777
  fs.writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({
    argv: process.argv.slice(2),
    promptLength: prompt.length,
    promptPrefix: prompt.slice(0, 32),
    homeDir,
    homeMode: mode,
    xdg: {
      data: process.env.XDG_DATA_HOME,
      config: process.env.XDG_CONFIG_HOME,
      state: process.env.XDG_STATE_HOME,
      cache: process.env.XDG_CACHE_HOME,
    },
    lockdown: {
      disableProject: process.env.OPENCODE_DISABLE_PROJECT_CONFIG,
      configProjectDisable: process.env.OPENCODE_CONFIG_PROJECT_DISABLE,
      disableAutoupdate: process.env.OPENCODE_DISABLE_AUTOUPDATE,
      filewatcherDisable: process.env.OPENCODE_FILEWATCHER_DISABLE,
      configContent: process.env.OPENCODE_CONFIG_CONTENT,
    },
    githubToken: process.env.GITHUB_TOKEN ?? null,
    kalosSecret: process.env.KALOS_API_KEY ?? null,
    providerKey: process.env.OPENAI_API_KEY ?? null,
  }))
  console.log(JSON.stringify({ type: 'step_start', timestamp: 1, sessionID: 's1', part: { messageID: 'm1', type: 'step-start' } }))
  console.log(JSON.stringify({ type: 'text', timestamp: 2, sessionID: 's1', part: { messageID: 'm1', type: 'text', text: 'Investigating...' } }))
  console.log(JSON.stringify({ type: 'text', timestamp: 3, sessionID: 's1', part: { messageID: 'm2', type: 'text', text: 'Fixed bug ' } }))
  console.log(JSON.stringify({ type: 'text', timestamp: 4, sessionID: 's1', part: { messageID: 'm2', type: 'text', text: 'and added tests.' } }))
  console.error('diagnostic warning')
})
`,
    )
    chmodSync(fakeBin, 0o755)

    // Inject parent-process secrets temporarily to confirm runOpenCode strips them.
    const prevGithub = process.env.GITHUB_TOKEN
    const prevKalos = process.env.KALOS_API_KEY
    const prevBin = process.env.KALOS_OPENCODE_BIN
    process.env.GITHUB_TOKEN = 'ghs_leaked_parent'
    process.env.KALOS_API_KEY = 'kalos_leaked_parent'
    process.env.KALOS_OPENCODE_BIN = fakeBin

    const stdoutLines: string[] = []
    const stderrLines: string[] = []
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdoutLines.push(String(chunk))
      return true
    })
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrLines.push(String(chunk))
      return true
    })

    // Prompt starts with `--` and exceeds Linux's 128 KB MAX_ARG_STRLEN.
    const bigPrompt = `--leading-dash-prompt\n${'x'.repeat(160_000)}`
    try {
      const res = await runOpenCode({
        workspace: dir,
        prompt: bigPrompt,
        modelId: 'openai/gpt-6.2-sol#high',
        providerEnv: { OPENAI_API_KEY: 'sk-openai-test' },
        miseDataDirs: ['/cache/mise'],
      })

      expect(res.exitCode).toBe(0)
      expect(res.signal).toBeNull()
      expect(res.summary).toBe('Fixed bug and added tests.')
      expect(res.errorMessage).toBeNull()
    } finally {
      stdoutSpy.mockRestore()
      stderrSpy.mockRestore()
      if (prevGithub === undefined) delete process.env.GITHUB_TOKEN
      else process.env.GITHUB_TOKEN = prevGithub
      if (prevKalos === undefined) delete process.env.KALOS_API_KEY
      else process.env.KALOS_API_KEY = prevKalos
      if (prevBin === undefined) delete process.env.KALOS_OPENCODE_BIN
      else process.env.KALOS_OPENCODE_BIN = prevBin
    }

    const recorded = JSON.parse(readFileSync(recordPath, 'utf-8')) as {
      argv: string[]
      promptLength: number
      promptPrefix: string
      homeDir: string
      homeMode: number
      xdg: Record<string, string>
      lockdown: Record<string, string>
      githubToken: string | null
      kalosSecret: string | null
      providerKey: string | null
    }

    expect(recorded.argv).toEqual([
      'run',
      '--standalone',
      '--format',
      'json',
      '--auto',
      '--archived',
      '--agent',
      'build',
      '--model',
      'openai/gpt-6.2-sol#high',
    ])
    expect(recorded.promptLength).toBe(bigPrompt.length)
    expect(recorded.promptPrefix.startsWith('--leading-dash-prompt\n')).toBe(true)
    expect(recorded.homeMode).toBe(0o700)
    expect(recorded.xdg.data).toBe(join(recorded.homeDir, 'data'))
    expect(recorded.xdg.config).toBe(join(recorded.homeDir, 'config'))
    expect(recorded.xdg.state).toBe(join(recorded.homeDir, 'state'))
    expect(recorded.xdg.cache).toBe(join(recorded.homeDir, 'cache'))
    expect(recorded.lockdown.disableProject).toBe('1')
    expect(recorded.lockdown.configProjectDisable).toBe('1')
    expect(recorded.lockdown.disableAutoupdate).toBe('1')
    expect(recorded.lockdown.filewatcherDisable).toBe('1')
    const cfg = JSON.parse(recorded.lockdown.configContent!) as {
      permission: { external_directory: Record<string, string> }
    }
    expect(cfg.permission.external_directory['/cache/mise/*']).toBe('allow')
    expect(recorded.githubToken).toBeNull()
    expect(recorded.kalosSecret).toBeNull()
    expect(recorded.providerKey).toBe('sk-openai-test')

    // Per-task isolated XDG directory must be removed in finally.
    expect(existsSync(recorded.homeDir)).toBe(false)

    // Verify stdout/stderr line prefixes.
    expect(stdoutLines.every((l) => l.startsWith('[opencode] '))).toBe(true)
    expect(stderrLines.some((l) => l === '[opencode:err] diagnostic warning\n')).toBe(true)
  })

  test('records NDJSON error events from opencode stream', async () => {
    const dir = makeTempDir()
    const fakeBin = join(dir, 'error-opencode')
    writeFileSync(
      fakeBin,
      `#!${process.execPath}
process.stdin.resume()
console.log(JSON.stringify({ type: 'error', timestamp: 1, sessionID: 's1', error: { type: 'AuthError', message: 'Invalid API key' } }))
process.exit(1)
`,
    )
    chmodSync(fakeBin, 0o755)

    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const res = await runOpenCode({
      workspace: dir,
      prompt: 'test',
      modelId: 'anthropic/claude-sonnet-5-5',
      binary: fakeBin,
    })
    stdoutSpy.mockRestore()

    expect(res.exitCode).toBe(1)
    expect(res.errorMessage).toBe('Invalid API key')
    expect(res.summary).toBeNull()
  })

  test('imports OPENCODE_AUTH_EXPORT via 0600 file into isolated XDG_DATA_HOME and unlinks export file before run', async () => {
    const dir = makeTempDir()
    const logPath = join(dir, 'calls.jsonl')
    const fakeBin = join(dir, 'auth-opencode')

    writeFileSync(
      fakeBin,
      `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
const xdgData = process.env.XDG_DATA_HOME

if (args[0] === 'auth' && args[1] === 'import') {
  const filePath = args[2]
  const mode = fs.statSync(filePath).mode & 0o777
  const content = fs.readFileSync(filePath, 'utf8')
  const markerDir = path.join(xdgData, 'opencode')
  fs.mkdirSync(markerDir, { recursive: true })
  fs.writeFileSync(path.join(markerDir, 'imported.json'), content, { mode: 0o600 })
  fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
    phase: 'import',
    args,
    fileMode: mode,
    content,
    xdgData,
  }) + '\\n')
  console.log('Imported 1 credential')
  process.exit(0)
}

if (args[0] === 'run') {
  const homeDir = path.dirname(xdgData)
  const exportStillExists = fs.existsSync(path.join(homeDir, 'auth-export.json'))
  const importedPath = path.join(xdgData, 'opencode', 'imported.json')
  const imported = fs.existsSync(importedPath) ? fs.readFileSync(importedPath, 'utf8') : null
  fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
    phase: 'run',
    args,
    exportStillExists,
    imported,
    xdgData,
    homeDir,
  }) + '\\n')
  console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's1', part: { messageID: 'm1', type: 'text', text: 'Imported and ran.' } }))
  process.exit(0)
}
process.exit(2)
`,
    )
    chmodSync(fakeBin, 0o755)

    const authPayload = JSON.stringify([{ integration: 'opencode', token: 'tok_secret' }])
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const res = await runOpenCode({
      workspace: dir,
      prompt: 'do work',
      modelId: 'opencode-go/deepseek-v4.1-flash',
      authExport: authPayload,
      binary: fakeBin,
    })
    stdoutSpy.mockRestore()

    expect(res.exitCode).toBe(0)
    expect(res.summary).toBe('Imported and ran.')

    const lines = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>)

    expect(lines).toHaveLength(2)
    const importCall = lines[0]!
    const runCall = lines[1]!

    expect(importCall.phase).toBe('import')
    expect((importCall.args as string[])[0]).toBe('auth')
    expect((importCall.args as string[])[1]).toBe('import')
    expect((importCall.args as string[])[3]).toBe('--standalone')
    expect(importCall.fileMode).toBe(0o600)
    expect(importCall.content).toBe(authPayload)

    expect(runCall.phase).toBe('run')
    expect(runCall.xdgData).toBe(importCall.xdgData)
    expect(runCall.exportStillExists).toBe(false)
    expect(runCall.imported).toBe(authPayload)
    expect(existsSync(runCall.homeDir as string)).toBe(false)
  })

  test('cleans up export file and isolated XDG home if opencode auth import fails', async () => {
    const dir = makeTempDir()
    const homeMarker = join(dir, 'home-path.txt')
    const fakeBin = join(dir, 'fail-import-opencode')

    writeFileSync(
      fakeBin,
      `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
fs.writeFileSync(${JSON.stringify(homeMarker)}, path.dirname(process.env.XDG_DATA_HOME))
console.error('bad auth bundle')
process.exit(1)
`,
    )
    chmodSync(fakeBin, 0o755)

    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    await expect(
      runOpenCode({
        workspace: dir,
        prompt: 'test',
        modelId: 'opencode-go/deepseek-v4.1-flash',
        authExport: 'not-valid',
        binary: fakeBin,
      }),
    ).rejects.toThrow(/opencode auth import failed.*bad auth bundle/)
    stderrSpy.mockRestore()

    const capturedHome = readFileSync(homeMarker, 'utf8')
    expect(existsSync(capturedHome)).toBe(false)
  })

  test('stopActiveOpenCodeProcess escalates SIGTERM to SIGKILL and removes isolated XDG home', async () => {
    const dir = makeTempDir()
    const homeMarker = join(dir, 'home-path.txt')
    const fakeBin = join(dir, 'stubborn-opencode')
    writeFileSync(
      fakeBin,
      `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
process.on('SIGTERM', () => {})
fs.writeFileSync(${JSON.stringify(homeMarker)}, path.dirname(process.env.XDG_DATA_HOME))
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

    const runPromise = runOpenCode({
      workspace: dir,
      prompt: 'test',
      modelId: 'anthropic/claude-sonnet-5-5',
      providerEnv: { ANTHROPIC_API_KEY: 'sk-ant-test' },
      binary: fakeBin,
    })

    await ready
    const activeHome = readFileSync(homeMarker, 'utf8')
    expect(existsSync(activeHome)).toBe(true)

    await stopActiveOpenCodeProcess(150)
    // XDG temp directory must already be removed before SIGTERM handler prints PR_URL=.
    expect(existsSync(activeHome)).toBe(false)

    const res = await runPromise
    writeSpy.mockRestore()

    expect(res.signal).toBe('SIGKILL')
    expect(existsSync(activeHome)).toBe(false)
  })
})

describe('loadAgentSecrets, selectProviderEnvForModel, and stripSecretsFromProcessEnv', () => {
  test('reads and unlinks KALOS_SECRETS_FILE with new multi-provider schema', () => {
    const dir = makeTempDir()
    const secretsFile = join(dir, 'secrets.json')
    writeFileSync(
      secretsFile,
      JSON.stringify({
        GITHUB_TOKEN: 'ghs_new_schema',
        PROVIDER_ENV: {
          OPENCODE_API_KEY: 'oc_key_123',
          GITHUB_TOKEN: 'must_be_ignored',
        },
        OPENCODE_AUTH_EXPORT: '[{"integration":"opencode"}]',
      }),
      { mode: 0o600 },
    )

    const secrets = loadAgentSecrets({ KALOS_SECRETS_FILE: secretsFile }, join(dir, 'unused.json'))
    expect(existsSync(secretsFile)).toBe(false)
    expect(secrets.fromFile).toBe(true)
    expect(secrets.githubToken).toBe('ghs_new_schema')
    expect(secrets.providerEnv).toEqual({ OPENCODE_API_KEY: 'oc_key_123' })
    expect(secrets.opencodeAuthExport).toBe('[{"integration":"opencode"}]')
  })

  test('reads and unlinks default secrets file with backward-compatible legacy schema', () => {
    const dir = makeTempDir()
    const defaultFile = join(dir, 'agent.json')
    writeFileSync(
      defaultFile,
      JSON.stringify({
        GITHUB_TOKEN: 'ghs_legacy',
        ANTHROPIC_API_KEY: 'sk-ant-legacy',
      }),
      { mode: 0o600 },
    )

    const secrets = loadAgentSecrets({}, defaultFile)
    expect(existsSync(defaultFile)).toBe(false)
    expect(secrets.fromFile).toBe(true)
    expect(secrets.githubToken).toBe('ghs_legacy')
    expect(secrets.providerEnv).toEqual({ ANTHROPIC_API_KEY: 'sk-ant-legacy' })
    expect(secrets.opencodeAuthExport).toBeUndefined()
  })

  test('falls back to environment variables and scopes to resolved provider without unlinking KALOS_OPENCODE_AUTH_FILE', () => {
    const dir = makeTempDir()
    const authFile = join(dir, 'user-auth.json')
    writeFileSync(authFile, '[{"integration":"opencode"}]', { mode: 0o600 })

    const secrets = loadAgentSecrets(
      {
        GITHUB_TOKEN: 'ghs_env',
        ANTHROPIC_API_KEY: 'sk-ant-env',
        OPENAI_API_KEY: 'sk-openai-env',
        KALOS_OPENCODE_AUTH_FILE: authFile,
      },
      join(dir, 'missing-agent.json'),
    )

    expect(secrets.fromFile).toBe(false)
    expect(secrets.githubToken).toBe('ghs_env')
    expect(secrets.opencodeAuthExport).toBe('[{"integration":"opencode"}]')
    // Host auth file must NOT be unlinked.
    expect(existsSync(authFile)).toBe(true)
    expect(statSync(authFile).mode & 0o777).toBe(0o600)

    expect(selectProviderEnvForModel(secrets, 'openai')).toEqual({
      OPENAI_API_KEY: 'sk-openai-env',
    })
    expect(selectProviderEnvForModel(secrets, 'anthropic')).toEqual({
      ANTHROPIC_API_KEY: 'sk-ant-env',
    })
  })

  test('stripSecretsFromProcessEnv removes GITHUB_TOKEN, provider keys, auth export, and extra keys', () => {
    const env: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      GITHUB_TOKEN: 'ghs_token',
      ANTHROPIC_API_KEY: 'sk-ant',
      OPENAI_API_KEY: 'sk-openai',
      OPENCODE_API_KEY: 'oc-key',
      GOOGLE_GENERATIVE_AI_API_KEY: 'goog-key',
      OPENCODE_AUTH_EXPORT: '[]',
      KALOS_SECRETS_FILE: '/tmp/sec.json',
      CUSTOM_PROVIDER_TOKEN: 'custom-secret',
    }

    stripSecretsFromProcessEnv(env, ['CUSTOM_PROVIDER_TOKEN'])

    expect(env.PATH).toBe('/usr/bin')
    expect(env.GITHUB_TOKEN).toBeUndefined()
    expect(env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.OPENCODE_API_KEY).toBeUndefined()
    expect(env.GOOGLE_GENERATIVE_AI_API_KEY).toBeUndefined()
    expect(env.OPENCODE_AUTH_EXPORT).toBeUndefined()
    expect(env.KALOS_SECRETS_FILE).toBeUndefined()
    expect(env.CUSTOM_PROVIDER_TOKEN).toBeUndefined()
  })
})
