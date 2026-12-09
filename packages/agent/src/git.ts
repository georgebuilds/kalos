import { spawnSync } from 'node:child_process'
import { normalizeRepoFullName } from '@kalos/shared'

function git(args: string[], workDir: string): string {
  const result = spawnSync('git', args, {
    cwd: workDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.status !== 0) {
    throw new Error(
      result.stderr?.toString() ?? `git ${args.join(' ')} exited with ${result.status}`,
    )
  }
  return result.stdout.toString()
}

// Pass auth via a transient git config environment variable rather than the
// URL or argv. `-c http.extraheader=...` would expose the token in
// /proc/<pid>/cmdline and `ps` output while clone/fetch/push run.
export function buildGitAuthEnv(
  token: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = { ...baseEnv }
  const parsed = Number.parseInt(env.GIT_CONFIG_COUNT ?? '', 10)
  const count = Number.isInteger(parsed) && parsed >= 0 ? parsed : 0
  env.GIT_CONFIG_COUNT = String(count + 1)
  env[`GIT_CONFIG_KEY_${count}`] = 'http.extraheader'
  env[`GIT_CONFIG_VALUE_${count}`] = `AUTHORIZATION: bearer ${token}`
  return env
}

function gitWithAuth(token: string, args: string[], workDir?: string): string {
  const result = spawnSync('git', args, {
    ...(workDir ? { cwd: workDir } : {}),
    env: buildGitAuthEnv(token),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.status !== 0) {
    throw new Error(
      result.stderr?.toString() ?? `git ${args.join(' ')} exited with ${result.status}`,
    )
  }
  return result.stdout.toString()
}

export function cloneRepo(repo: string, token: string, targetDir: string, branch?: string): void {
  const branchArgs = branch ? ['--branch', branch, '--single-branch'] : []
  gitWithAuth(token, [
    'clone',
    ...branchArgs,
    `https://github.com/${normalizeRepoFullName(repo)}.git`,
    targetDir,
  ])
  git(['config', 'user.email', 'kalos-agent'], targetDir)
  git(['config', 'user.name', 'kalos[bot]'], targetDir)
}

export function createBranch(
  branch: string,
  from: string,
  workDir: string,
  checkoutExisting = false,
  token?: string,
): void {
  if (checkoutExisting) {
    const fetchArgs = ['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]
    if (token) {
      gitWithAuth(token, fetchArgs, workDir)
    } else {
      git(fetchArgs, workDir)
    }
    git(['checkout', '-B', branch, `refs/remotes/origin/${branch}`], workDir)
    return
  }
  git(['checkout', '-b', branch, from], workDir)
}

export function commitAll(message: string, workDir: string): void {
  git(['add', '-A'], workDir)
  const check = spawnSync('git', ['diff', '--cached', '--quiet'], { cwd: workDir })
  if (check.status === 0) return
  git(['commit', '-m', message], workDir)
}

export function pushBranch(branch: string, token: string, workDir: string, force = false): void {
  const args = ['push', 'origin', branch]
  if (force) args.splice(2, 0, '--force-with-lease')
  gitWithAuth(token, args, workDir)
}

export function hasChanges(workDir: string): boolean {
  return git(['status', '--porcelain'], workDir).trim().length > 0
}
