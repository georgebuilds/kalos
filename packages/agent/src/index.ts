import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { FALLBACK_MODEL_ID, getProviderEnvVar, parseOpenCodeModelId } from '@kalos/shared/models'
import { cloneRepo, createBranch, commitAll, pushBranch, hasChanges } from './git.js'
import {
  SIGTERM_EXIT_CODE,
  getOpenCodeFailureReason,
  resolveAgentSummary,
  runOpenCode,
  stopActiveOpenCodeProcess,
} from './opencode.js'
import { openPullRequest } from './pr.js'
import { installToolchain } from './runtime.js'
import {
  loadAgentSecrets,
  selectProviderEnvForModel,
  stripSecretsFromProcessEnv,
} from './secrets.js'

const REQUIRED_ENV = ['TASK_ID', 'TASK_DESCRIPTION', 'REPO', 'BASE_BRANCH', 'NEW_BRANCH'] as const

type Env = { [K in (typeof REQUIRED_ENV)[number]]: string }

function loadEnv(): Env {
  const env: Record<string, string> = {}
  for (const name of REQUIRED_ENV) {
    const value = process.env[name]
    if (!value) {
      console.error(`[agent] Missing required env var: ${name}`)
      process.exit(1)
    }
    env[name] = value
  }
  return env as Env
}

function loadExtraConfigContent(): string | undefined {
  const inline = process.env.KALOS_OPENCODE_CONFIG_CONTENT?.trim()
  if (inline && inline.length > 0) return inline
  const filePath = process.env.KALOS_OPENCODE_CONFIG_FILE?.trim()
  if (filePath && filePath.length > 0 && existsSync(filePath)) {
    const content = readFileSync(filePath, 'utf-8').trim()
    if (content.length > 0) return content
  }
  return undefined
}

// Docker executor mounts /workspace; the process executor sets AGENT_WORKSPACE
// to a per-task host directory.
const WORKSPACE = process.env.AGENT_WORKSPACE ?? '/workspace'

// Emit a PR_URL= sentinel on SIGTERM so the orchestrator records a meaningful
// failure reason ("timeout" / "cancelled") rather than leaving the field blank.
// Forward SIGTERM (escalating to SIGKILL) to any running OpenCode subprocess
// group and remove its isolated XDG temp directory before exiting.
let shuttingDown = false
process.on('SIGTERM', () => {
  if (shuttingDown) return
  shuttingDown = true
  console.log('[agent] received SIGTERM, shutting down')
  void stopActiveOpenCodeProcess().finally(() => {
    console.log('PR_URL=')
    process.exit(SIGTERM_EXIT_CODE)
  })
})

function currentHeadSha(workDir: string): string {
  const r = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: workDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (r.status !== 0) throw new Error(`git rev-parse HEAD failed: ${r.stderr?.toString()}`)
  return r.stdout.toString().trim()
}

async function main(): Promise<void> {
  const env = loadEnv()
  const secrets = loadAgentSecrets()

  if (!secrets.githubToken) {
    console.error('[agent] Missing GITHUB_TOKEN')
    process.exit(1)
  }

  // Normalize and validate the requested model ID (`provider/model[#variant]`).
  // Legacy bare IDs (e.g. `sonnet-4.6`) normalize automatically via @kalos/shared.
  const rawModelId = process.env.KALOS_MODEL_ID ?? FALLBACK_MODEL_ID
  const parsedModel = parseOpenCodeModelId(rawModelId)
  if (!parsedModel) {
    console.error(`[agent] Invalid model id: ${rawModelId}`)
    process.exit(1)
  }
  const modelId = parsedModel.id

  const providerEnv = selectProviderEnvForModel(secrets, parsedModel.provider)
  const expectedProviderEnvVar = getProviderEnvVar(parsedModel.provider)
  if (
    expectedProviderEnvVar &&
    !providerEnv[expectedProviderEnvVar] &&
    !secrets.opencodeAuthExport
  ) {
    console.error(
      `[agent] Missing credentials for provider "${parsedModel.provider}": set ${expectedProviderEnvVar} or provide OPENCODE_AUTH_EXPORT`,
    )
    process.exit(1)
  }

  console.log(`[agent] Task: ${env.TASK_ID}`)
  console.log(`[agent] Repo: ${env.REPO}`)
  console.log(`[agent] Model: ${modelId}`)

  const CHECKOUT_EXISTING = process.env.CHECKOUT_EXISTING_BRANCH === '1'
  const FORCE_PUSH = process.env.FORCE_PUSH === '1'
  const extraConfigContent = loadExtraConfigContent()
  const initialMiseDataDir = process.env.MISE_DATA_DIR

  // Ensure the workspace directory exists (process executor passes a fresh
  // per-task path; in docker /workspace is created by the Dockerfile).
  mkdirSync(WORKSPACE, { recursive: true })

  cloneRepo(env.REPO, secrets.githubToken, WORKSPACE, env.BASE_BRANCH)
  createBranch(env.NEW_BRANCH, env.BASE_BRANCH, WORKSPACE, CHECKOUT_EXISTING, secrets.githubToken)

  // Resolve the project's pinned runtime versions via mise before handing off
  // to OpenCode so shell commands (npm test, go test, etc.) see the right
  // node/go/php/etc. versions.
  installToolchain(WORKSPACE)

  const miseDataDirs = Array.from(
    new Set([initialMiseDataDir, process.env.MISE_DATA_DIR].filter((d): d is string => Boolean(d))),
  )

  // Snapshot HEAD before the run so we can detect whether anything was
  // committed (either by us at the end, or by OpenCode itself mid-run).
  const baseHead = currentHeadSha(WORKSPACE)

  // Strip orchestrator-side secrets from process.env before invoking OpenCode.
  // opencode.ts also re-filters via an explicit allowlist, but stripping here
  // guarantees GITHUB_TOKEN and provider keys cannot leak through process.env.
  stripSecretsFromProcessEnv(process.env, [
    ...Object.keys(secrets.providerEnv),
    'KALOS_OPENCODE_CONFIG_CONTENT',
    'KALOS_OPENCODE_CONFIG_FILE',
  ])

  const result = await runOpenCode({
    workspace: WORKSPACE,
    prompt: env.TASK_DESCRIPTION,
    modelId,
    providerEnv,
    authExport: secrets.opencodeAuthExport,
    miseDataDirs,
    extraConfigContent,
  })

  if (result.exitCode !== 0) {
    console.error(`[agent] OpenCode exited with code ${result.exitCode} (signal=${result.signal})`)
    if (result.errorMessage) {
      console.error(`[agent] OpenCode error: ${result.errorMessage}`)
    }
    console.log('PR_URL=')
    process.exit(result.exitCode ?? 1)
  }

  const workingTreeDirty = hasChanges(WORKSPACE)
  // Commit anything OpenCode left uncommitted in the working tree.
  if (workingTreeDirty) {
    const summary = env.TASK_DESCRIPTION.slice(0, 60)
    commitAll(`kalos: ${summary}`, WORKSPACE)
  }

  // If neither OpenCode nor we committed anything, fail if OpenCode emitted an
  // NDJSON error event (so provider errors are not silently marked completed);
  // otherwise exit cleanly without opening a PR.
  const finalHead = currentHeadSha(WORKSPACE)
  const failureReason = getOpenCodeFailureReason({
    exitCode: result.exitCode,
    signal: result.signal,
    errorMessage: result.errorMessage,
    hasWorkingTreeChanges: workingTreeDirty,
    hasNewCommits: finalHead !== baseHead,
  })
  if (failureReason) {
    console.error(`[agent] OpenCode error: ${failureReason}`)
    console.log('PR_URL=')
    process.exit(1)
  }

  if (finalHead === baseHead) {
    console.log('[agent] No commits produced, exiting without PR')
    console.log('PR_URL=')
    return
  }

  pushBranch(env.NEW_BRANCH, secrets.githubToken, WORKSPACE, FORCE_PUSH)

  const prUrl = await openPullRequest({
    token: secrets.githubToken,
    repo: env.REPO,
    branch: env.NEW_BRANCH,
    baseBranch: env.BASE_BRANCH,
    taskDescription: env.TASK_DESCRIPTION,
    agentSummary: resolveAgentSummary(result.summary, modelId),
  })

  console.log(`[agent] PR: ${prUrl}`)
  console.log(`PR_URL=${prUrl}`)
}

main().catch((err) => {
  console.error('[agent] Fatal error:', err)
  process.exit(1)
})
