import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
export const PROJECT_ROOT = resolve(__dirname, '../../..')

/**
 * Load `<repo>/.env` into `process.env` when present without overwriting
 * variables already provided by the shell, Docker Compose, or PaaS runtime.
 */
export function loadDotEnv(envPath: string = join(PROJECT_ROOT, '.env')): boolean {
  if (!existsSync(envPath)) return false
  process.loadEnvFile(envPath)
  return true
}

export type EnsureSetupReadyOptions = {
  isTTY: boolean
  isSetupComplete: () => boolean
  markSetupComplete: () => void
  runWizard: () => Promise<void>
  env?: NodeJS.ProcessEnv
}

/**
 * Gate first-run setup safely across both interactive local terminals and
 * non-interactive Docker/PaaS deployments.
 *
 * - If setup is already complete in SQLite, return immediately.
 * - In an interactive TTY, run the setup wizard.
 * - In a non-TTY runtime (Docker Compose, PaaS), never launch TTY prompts:
 *   mark setup complete when required environment variables are present, or
 *   throw an actionable configuration error listing what is missing.
 */
export async function ensureSetupReady(opts: EnsureSetupReadyOptions): Promise<void> {
  if (opts.isSetupComplete()) return

  if (opts.isTTY) {
    await opts.runWizard()
    return
  }

  const env = opts.env ?? process.env
  const missing: string[] = []
  if (!env.GITHUB_APP_ID?.trim()) missing.push('GITHUB_APP_ID')
  if (!env.GITHUB_INSTALLATION_ID?.trim()) missing.push('GITHUB_INSTALLATION_ID')
  if (!env.GITHUB_APP_PRIVATE_KEY_PATH?.trim() && !env.GITHUB_APP_PRIVATE_KEY?.trim()) {
    missing.push('GITHUB_APP_PRIVATE_KEY_PATH or GITHUB_APP_PRIVATE_KEY')
  }
  if (!env.KALOS_API_KEY?.trim() && env.KALOS_ALLOW_OPEN !== 'true') {
    missing.push('KALOS_API_KEY')
  }

  if (missing.length > 0) {
    throw new Error(
      'Kalos has not completed initial setup and stdin is not a TTY (cannot launch interactive wizard). ' +
        `Run interactively in a terminal or configure: ${missing.join(', ')}`,
    )
  }

  console.log(
    '[orchestrator] non-interactive startup with configured environment detected; marking setup complete',
  )
  opts.markSetupComplete()
}
