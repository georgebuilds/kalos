import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { box, stepHeader, statusLine, dim, cyan, red, indent } from '../tui/format.js'
import { ask, secret, confirm, pressEnter, withSpinner } from '../tui/prompt.js'
import { signAppJwt } from '../github/auth.js'
import { setSetting, setDefaultModelId } from '../db/index.js'
import { config } from '../config.js'
import {
  MODELS,
  FALLBACK_MODEL_ID,
  getModel,
  parseOpenCodeModelId,
  type Model,
} from '@kalos/shared/models'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = path.resolve(__dirname, '../../../..')

export type WizardProviderChoice = {
  id: string
  label: string
  providers: readonly string[]
  envVar: string
  isAuthFile?: boolean
  docsUrl?: string
  keyHint?: string
}

export const WIZARD_PROVIDERS: readonly WizardProviderChoice[] = [
  {
    id: 'opencode-go',
    label: 'OpenCode / OpenCode Go',
    providers: ['opencode-go', 'opencode'],
    envVar: 'OPENCODE_API_KEY',
    docsUrl: 'https://opencode.ai',
    keyHint: 'OpenCode API key',
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    providers: ['anthropic'],
    envVar: 'ANTHROPIC_API_KEY',
    docsUrl: 'https://console.anthropic.com/settings/keys',
    keyHint: 'Anthropic API key (sk-ant-...)',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    providers: ['openai'],
    envVar: 'OPENAI_API_KEY',
    docsUrl: 'https://platform.openai.com/api-keys',
    keyHint: 'OpenAI API key (sk-...)',
  },
  {
    id: 'google',
    label: 'Google Gemini',
    providers: ['google'],
    envVar: 'GOOGLE_GENERATIVE_AI_API_KEY',
    docsUrl: 'https://aistudio.google.com/apikey',
    keyHint: 'Google Gemini API key',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    providers: ['openrouter'],
    envVar: 'OPENROUTER_API_KEY',
    docsUrl: 'https://openrouter.ai/keys',
    keyHint: 'OpenRouter API key (sk-or-...)',
  },
  {
    id: 'auth-file',
    label: 'Import existing opencode auth export file',
    providers: [],
    envVar: 'KALOS_OPENCODE_AUTH_FILE',
    isAuthFile: true,
  },
] as const

export const GITHUB_APP_PERMISSIONS = [
  { name: 'Contents', level: 'Read & Write' },
  { name: 'Pull requests', level: 'Read & Write' },
  { name: 'Metadata', level: 'Read-only' },
  { name: 'Checks', level: 'Read-only' },
] as const

const SAFE_VALIDATE_ENV_ALLOWLIST = new Set([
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

function mask(value: string): string {
  return value.slice(0, 4) + '••••••••'
}

function expandHome(p: string): string {
  return p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p
}

export function resolveAuthExportFilePath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) {
    throw new Error('Auth export file path cannot be empty')
  }
  return path.resolve(expandHome(trimmed))
}

export function writeEnv(
  updates: Record<string, string>,
  envPath: string = path.join(PROJECT_ROOT, '.env'),
): void {
  const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : ''

  const lines = existing.split('\n').filter((line) => {
    const eq = line.indexOf('=')
    const key = eq === -1 ? line.trim() : line.slice(0, eq).trim()
    return key ? !Object.keys(updates).includes(key) : true
  })

  const newLines = Object.entries(updates).map(([k, v]) => `${k}=${v}`)
  const result = [...lines.filter((l) => l !== ''), ...newLines].join('\n') + '\n'
  fs.writeFileSync(envPath, result, { encoding: 'utf8', mode: 0o600 })
  fs.chmodSync(envPath, 0o600)
}

function runCommandAsync(
  binary: string,
  args: string[],
  env: Record<string, string>,
  cwd: string,
  timeoutMs = 20_000,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(binary, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    proc.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })

    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        // already exited
      }
      reject(new Error(`Timed out running ${binary} ${args.join(' ')}`))
    }, timeoutMs)
    timer.unref()

    proc.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    proc.on('close', (code) => {
      clearTimeout(timer)
      resolve({ exitCode: code, stdout, stderr })
    })
  })
}

function extractAuthExportProviders(rawJson: string): string[] {
  const parsed: unknown = JSON.parse(rawJson)
  const providers = new Set<string>()
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (
        typeof item === 'object' &&
        item !== null &&
        'integrationID' in item &&
        typeof (item as { integrationID?: unknown }).integrationID === 'string'
      ) {
        const id = (item as { integrationID: string }).integrationID
        providers.add(id)
        if (id === 'opencode') providers.add('opencode-go')
      }
    }
  } else if (typeof parsed === 'object' && parsed !== null) {
    for (const key of Object.keys(parsed)) {
      providers.add(key)
      if (key === 'opencode') providers.add('opencode-go')
    }
  }
  return Array.from(providers)
}

/**
 * Validate provider credentials by running `opencode models --standalone` inside
 * an isolated 0700 ephemeral XDG_* directory. For auth export files, imports the
 * export bundle via `opencode auth import <file> --standalone` first.
 *
 * Returns the list of valid model IDs matching the selected provider(s).
 */
export async function validateCredentialsWithOpenCode(opts: {
  choice: WizardProviderChoice
  credentialValue: string
  binary?: string
  timeoutMs?: number
}): Promise<{ matchingModels: string[]; resolvedProviders: string[] }> {
  const binary = opts.binary ?? config.opencodeBin
  const timeoutMs = opts.timeoutMs ?? 20_000
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kalos-wizard-opencode-'))
  fs.chmodSync(tempRoot, 0o700)

  try {
    for (const sub of ['data', 'config', 'state', 'cache']) {
      fs.mkdirSync(path.join(tempRoot, sub), { mode: 0o700, recursive: true })
    }

    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && SAFE_VALIDATE_ENV_ALLOWLIST.has(k)) {
        env[k] = v
      }
    }
    env.XDG_DATA_HOME = path.join(tempRoot, 'data')
    env.XDG_CONFIG_HOME = path.join(tempRoot, 'config')
    env.XDG_STATE_HOME = path.join(tempRoot, 'state')
    env.XDG_CACHE_HOME = path.join(tempRoot, 'cache')
    env.OPENCODE_DISABLE_AUTOUPDATE = '1'
    env.OPENCODE_DISABLE_PROJECT_CONFIG = '1'
    env.OPENCODE_CONFIG_PROJECT_DISABLE = '1'
    env.OPENCODE_FILEWATCHER_DISABLE = '1'

    let targetProviders: string[] = [...opts.choice.providers]

    if (opts.choice.isAuthFile) {
      const authPath = expandHome(opts.credentialValue.trim())
      if (!fs.existsSync(authPath)) {
        throw new Error(`Auth export file not found: ${authPath}`)
      }
      const raw = fs.readFileSync(authPath, 'utf8')
      try {
        targetProviders = extractAuthExportProviders(raw)
      } catch {
        throw new Error(`Auth export file is not valid JSON: ${authPath}`)
      }
      if (targetProviders.length === 0) {
        throw new Error(`No credentials found in auth export file: ${authPath}`)
      }

      const importRes = await runCommandAsync(
        binary,
        ['auth', 'import', authPath, '--standalone'],
        env,
        tempRoot,
        timeoutMs,
      )
      if (importRes.exitCode !== 0) {
        const detail = importRes.stderr.trim() || importRes.stdout.trim()
        throw new Error(`opencode auth import failed${detail ? `: ${detail}` : ''}`)
      }
    } else {
      const key = opts.credentialValue.trim()
      if (!key) throw new Error(`${opts.choice.envVar} cannot be empty`)
      env[opts.choice.envVar] = key
    }

    const modelsRes = await runCommandAsync(
      binary,
      ['models', '--standalone'],
      env,
      tempRoot,
      timeoutMs,
    )
    if (modelsRes.exitCode !== 0) {
      const detail = modelsRes.stderr.trim() || modelsRes.stdout.trim()
      throw new Error(`opencode models --standalone failed${detail ? `: ${detail}` : ''}`)
    }

    const allModels = modelsRes.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => parseOpenCodeModelId(line) !== null)

    const targetSet = new Set(targetProviders)
    const matchingModels = allModels.filter((id) => {
      const parsed = parseOpenCodeModelId(id)
      if (!parsed) return false
      if (!targetSet.has(parsed.provider)) return false
      // Exclude unauthenticated `opencode/*-free` models when checking paid/authenticated
      // OpenCode / OpenCode Go credentials so empty auth does not falsely validate.
      if (parsed.provider === 'opencode' && parsed.model.endsWith('-free')) return false
      return true
    })

    if (matchingModels.length === 0) {
      throw new Error(
        `No authenticated models resolved for ${opts.choice.label}. Check your credentials and try again.`,
      )
    }

    return { matchingModels, resolvedProviders: targetProviders }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
}

export type WizardModelOption = {
  id: string
  label: string
  current: boolean
}

/**
 * Filter curated `MODELS` to the selected provider(s), falling back to models
 * discovered by `opencode models --standalone` (e.g. for OpenRouter or custom
 * auth-export providers not listed in the curated catalog).
 */
export function buildWizardModelOptions(
  resolvedProviders: readonly string[],
  discoveredModels: readonly string[],
): WizardModelOption[] {
  const providerSet = new Set(resolvedProviders)
  const curated: Model[] = MODELS.filter((m) => providerSet.has(m.provider))

  if (curated.length > 0) {
    return curated.map((m) => ({ id: m.id, label: m.label, current: m.current }))
  }

  return discoveredModels.slice(0, 12).map((id) => {
    const existing = getModel(id)
    return existing
      ? { id: existing.id, label: existing.label, current: existing.current }
      : { id, label: id, current: true }
  })
}

export async function runWizard(): Promise<void> {
  try {
    await wizard()
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    process.stdout.write(`\n${red('Error: ' + msg)}\n`)
    process.exit(1)
  }
}

async function wizard(): Promise<void> {
  // Banner
  process.stdout.write(
    '\n' + box(['🐱  Kalos — First Run Setup', "Let's get you set up in a few steps."]) + '\n\n',
  )

  // ── Step 1: What you'll need ──────────────────────────────────────────────
  process.stdout.write(stepHeader(1, 6, '📋', 'Before you begin'))
  process.stdout.write(
    indent(
      [
        dim("Here's what you'll need to complete setup:"),
        '',
        dim('• An LLM provider API key (OpenCode, Anthropic, OpenAI, Google, OpenRouter)'),
        dim('  or an `opencode auth export` JSON file'),
        dim('• A GitHub account to create a GitHub App'),
        '',
        dim('The wizard will walk you through each step.'),
      ].join('\n'),
    ) + '\n',
  )
  await pressEnter()

  // ── Step 2: AI provider credentials + default model ───────────────────────
  process.stdout.write(stepHeader(2, 6, '🤖', 'AI provider & default model'))
  process.stdout.write(
    indent(
      [
        dim('Kalos runs OpenCode headless for agent tasks and PR reviews.'),
        dim('Select your AI provider:'),
        '',
        ...WIZARD_PROVIDERS.map((p, i) => `  ${i + 1}. ${p.label} ${dim('(' + p.envVar + ')')}`),
      ].join('\n'),
    ) + '\n\n',
  )

  const providerChoiceRaw = await ask('Provider [2]')
  const providerIdx = providerChoiceRaw.trim() === '' ? 2 : parseInt(providerChoiceRaw.trim(), 10)
  if (!Number.isInteger(providerIdx) || providerIdx < 1 || providerIdx > WIZARD_PROVIDERS.length) {
    throw new Error(`Invalid provider choice: ${providerChoiceRaw}`)
  }
  const providerChoice = WIZARD_PROVIDERS[providerIdx - 1]!

  let credentialValue: string
  if (providerChoice.isAuthFile) {
    process.stdout.write(
      '\n' +
        indent(
          [
            dim('Generate an auth export file with:'),
            '  ' +
              cyan(
                'opencode auth export --standalone > opencode-auth.json && chmod 600 opencode-auth.json',
              ),
          ].join('\n'),
        ) +
        '\n\n',
    )
    const rawPath = await ask('Path to opencode auth export JSON file')
    credentialValue = resolveAuthExportFilePath(rawPath)
  } else {
    if (providerChoice.docsUrl) {
      process.stdout.write(
        '\n' + indent(dim('Get a key at: ') + cyan(providerChoice.docsUrl)) + '\n\n',
      )
    }
    credentialValue = await secret(`Paste your ${providerChoice.keyHint ?? providerChoice.label}`)
  }

  const { matchingModels, resolvedProviders } = await withSpinner(
    'Validating credentials via OpenCode…',
    () =>
      validateCredentialsWithOpenCode({
        choice: providerChoice,
        credentialValue,
      }),
    'Credentials validated',
  )

  const modelOptions = buildWizardModelOptions(resolvedProviders, matchingModels)

  process.stdout.write('\n' + indent(dim('Pick the default model for new tasks:')) + '\n\n')
  const numbered = modelOptions.map((m, i) => {
    const tag = m.current ? '' : dim(' (older gen)')
    return `  ${i + 1}. ${m.label}${tag} ${dim('[' + m.id + ']')}`
  })
  process.stdout.write(indent(numbered.join('\n')) + '\n\n')

  const fallbackIdx = modelOptions.findIndex((m) => m.id === FALLBACK_MODEL_ID)
  const defaultIdx = (fallbackIdx >= 0 ? fallbackIdx : 0) + 1
  const choiceRaw = await ask(`Choice [${defaultIdx}] (or type a custom provider/model ID)`)
  const trimmedChoice = choiceRaw.trim()

  let defaultModel: WizardModelOption
  if (trimmedChoice === '') {
    defaultModel = modelOptions[defaultIdx - 1]!
  } else if (/^\d+$/.test(trimmedChoice)) {
    const choiceNum = parseInt(trimmedChoice, 10)
    if (choiceNum < 1 || choiceNum > modelOptions.length) {
      throw new Error(`Invalid choice: ${choiceRaw}`)
    }
    defaultModel = modelOptions[choiceNum - 1]!
  } else {
    const parsedCustom = parseOpenCodeModelId(trimmedChoice)
    if (!parsedCustom) {
      throw new Error(`Invalid model ID (expected provider/model): ${trimmedChoice}`)
    }
    const existing = getModel(parsedCustom.id)
    defaultModel = existing
      ? { id: existing.id, label: existing.label, current: existing.current }
      : { id: parsedCustom.id, label: parsedCustom.id, current: true }
  }

  await pressEnter()

  // ── Step 3: Create GitHub App ─────────────────────────────────────────────
  process.stdout.write(stepHeader(3, 6, '🐙', 'Create a GitHub App'))
  process.stdout.write(
    indent(
      [
        dim('Kalos needs a GitHub App to clone repos,'),
        dim('push branches, and open pull requests.'),
        '',
        dim('1. Go to:'),
        '   ' + cyan('https://github.com/settings/apps/new'),
        '   ' +
          dim('(or for an org: ') +
          cyan('https://github.com/organizations/ORG/settings/apps/new') +
          dim(')'),
        '',
        dim('2. Fill in:'),
        dim('   • Name:          ') + cyan('anything (e.g. "kalos-agent")'),
        dim('   • Homepage URL:  ') + cyan('http://localhost'),
        dim('   • Webhooks:      ') + cyan('uncheck "Active"'),
        '',
        dim('3. Set these permissions:'),
        ...GITHUB_APP_PERMISSIONS.map(
          (permission) => dim(`   • ${permission.name.padEnd(15)}→  `) + cyan(permission.level),
        ),
        '',
        dim('4. Click ') + cyan('"Create GitHub App"'),
      ].join('\n'),
    ) + '\n',
  )
  await pressEnter('Press Enter once your app is created')

  // ── Step 4: Configure GitHub App ──────────────────────────────────────────
  process.stdout.write(stepHeader(4, 6, '🔑', 'Configure GitHub App'))
  process.stdout.write(
    indent(
      [
        dim("On your new app's settings page:"),
        '',
        dim('1. Copy the "App ID" at the top of the page'),
        dim('2. Under "Private keys" → click "Generate a private key"'),
        dim('   A .pem file will download automatically'),
        dim('3. In the sidebar click "Install App"'),
        dim('   → Install it on the repos you want Kalos to access'),
      ].join('\n'),
    ) + '\n\n',
  )

  const appIdRaw = await ask('App ID')
  if (!/^\d+$/.test(appIdRaw)) throw new Error('App ID must be numeric')
  const appId = appIdRaw.trim()

  const pemPath = await ask('Path to downloaded .pem file')
  let privateKeyPem: string
  try {
    privateKeyPem = fs.readFileSync(pemPath.trim().replace(/^~/, process.env.HOME ?? '~'), 'utf8')
  } catch {
    throw new Error(`Could not read file: ${pemPath}`)
  }
  if (!privateKeyPem.trimStart().startsWith('-----BEGIN')) {
    throw new Error('File does not look like a valid PEM private key')
  }

  const installationId = await withSpinner(
    'Validating GitHub App…',
    async () => {
      const jwt = signAppJwt(appId, privateKeyPem)
      const res = await fetch('https://api.github.com/app/installations', {
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: AbortSignal.timeout(15_000),
      })
      if (!res.ok) throw new Error(`GitHub API error (HTTP ${res.status})`)
      const data = (await res.json()) as Array<{ id: number }>
      if (!Array.isArray(data) || data.length === 0) {
        throw new Error(
          'No installations found. Make sure you installed the app on at least one repo.',
        )
      }
      return String(data[0]!.id)
    },
    'App validated',
  )

  process.stdout.write(statusLine('✅', 'Installation detected', `ID: ${installationId}`) + '\n')
  await pressEnter()

  // ── Step 5: Configure Webhook (optional) ─────────────────────────────────
  process.stdout.write(stepHeader(5, 6, '🪝', 'Enable PR Reviews (optional)'))
  process.stdout.write(
    indent(
      [
        dim('Kalos can automatically review pull requests'),
        dim('when they are opened.'),
        '',
        dim('To enable:'),
        dim('1. In your GitHub App settings → "Webhook"'),
        dim('   • Check "Active"'),
        dim('   • Set URL: ') + cyan('http://YOUR_SERVER:3000/webhooks/github'),
        dim('   • Content type: ') + cyan('application/json'),
        dim('   • Generate a webhook secret and paste it below'),
      ].join('\n'),
    ) + '\n\n',
  )

  const webhookSecret = await secret('Webhook secret (leave blank to skip)')
  await pressEnter()

  // ── Step 6: Save Configuration ────────────────────────────────────────────
  process.stdout.write(stepHeader(6, 6, '💾', 'Save Configuration'))

  const displayedCred = providerChoice.isAuthFile ? credentialValue : mask(credentialValue)

  process.stdout.write(
    indent(
      [
        dim('Writing the following to .env:'),
        '',
        `  ${providerChoice.envVar.padEnd(28)} ${displayedCred}`,
        `  ${'GITHUB_APP_ID'.padEnd(28)} ${appId}`,
        `  ${'GITHUB_APP_PRIVATE_KEY_PATH'.padEnd(28)} kalos.pem (written separately, chmod 600)`,
        `  ${'GITHUB_INSTALLATION_ID'.padEnd(28)} ${installationId}`,
        ...(webhookSecret
          ? [`  ${'GITHUB_WEBHOOK_SECRET'.padEnd(28)} ${mask(webhookSecret)}`]
          : [`  ${'GITHUB_WEBHOOK_SECRET'.padEnd(28)} (skipped)`]),
        `  ${'KALOS_API_KEY'.padEnd(28)} ${process.env.KALOS_API_KEY ? '(from env)' : 'auto-generated, shown after save'}`,
        '',
        dim('And to the kalos database:'),
        '',
        `  ${'default_model_id'.padEnd(28)} ${defaultModel.id}  ${dim('(' + defaultModel.label + ')')}`,
      ].join('\n'),
    ) + '\n\n',
  )

  const ok = await confirm('Confirm?')
  if (!ok) {
    process.stdout.write('\nSetup cancelled.\n')
    process.exit(0)
  }

  const pemFilePath = path.join(PROJECT_ROOT, 'kalos.pem')
  fs.writeFileSync(pemFilePath, privateKeyPem.trim() + '\n', { mode: 0o600 })
  fs.chmodSync(pemFilePath, 0o600)

  // Generate a KALOS_API_KEY if the env doesn't already provide one. The
  // orchestrator refuses to start without it (open-by-default is a footgun on
  // a public host), so the wizard guarantees one is in place before exit.
  const kalosApiKey = process.env.KALOS_API_KEY ?? randomBytes(32).toString('hex')

  const envUpdates: Record<string, string> = {
    [providerChoice.envVar]: credentialValue,
    GITHUB_APP_ID: appId,
    GITHUB_APP_PRIVATE_KEY_PATH: pemFilePath,
    GITHUB_INSTALLATION_ID: installationId,
    KALOS_API_KEY: kalosApiKey,
  }
  if (webhookSecret) envUpdates.GITHUB_WEBHOOK_SECRET = webhookSecret
  writeEnv(envUpdates)

  // Mirror to process.env so the rest of the boot sequence (apiKeyMiddleware,
  // boot enforcement, agent dispatch) sees the new values without a restart.
  for (const [k, v] of Object.entries(envUpdates)) {
    process.env[k] = v
  }

  const parsedDefault = parseOpenCodeModelId(defaultModel.id)
  if (!parsedDefault) {
    throw new Error(`Selected model is not a valid OpenCode model ID: ${defaultModel.id}`)
  }
  setDefaultModelId(parsedDefault.id)
  setSetting('setup_complete', 'true')
  setSetting('github_installation_id', installationId)
  setSetting('setup_completed_at', new Date().toISOString())

  // Done banner
  process.stdout.write(
    '\n' +
      box(['✅  Kalos is ready']) +
      '\n\n' +
      indent(
        [
          dim('API running at  →  ') + cyan('http://localhost:3000'),
          '',
          dim('Your KALOS_API_KEY (required for every REST + MCP request):'),
          '  ' + cyan(kalosApiKey),
          dim(
            "  Saved to .env. Don't share it — anyone with this key can spawn tasks on your behalf.",
          ),
          '',
          dim('Try your first task:'),
          '',
          cyan('curl -X POST http://localhost:3000/tasks \\'),
          cyan('  -H "Content-Type: application/json" \\'),
          cyan(`  -H "X-Api-Key: ${kalosApiKey}" \\`),
          cyan('  -d \'{"repo":"org/repo","description":"Your task here"}\''),
        ].join('\n'),
      ) +
      '\n\n',
  )
}
