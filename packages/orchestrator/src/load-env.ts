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

loadDotEnv()
