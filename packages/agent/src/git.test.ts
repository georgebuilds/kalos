import { describe, test, expect, afterEach } from 'vitest'
import { hasChanges, createBranch } from './git.js'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

const tmpDirs: string[] = []

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tmpDirs.push(d)
  return d
}

function spawnGit(args: string[], cwd?: string): string {
  const result = spawnSync('git', args, {
    ...(cwd ? { cwd } : {}),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.status !== 0)
    throw new Error(
      result.stderr?.toString() ?? `git ${args.join(' ')} exited with ${result.status}`,
    )
  return result.stdout.toString().trim()
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('hasChanges', () => {
  test('returns false on clean repo', () => {
    const testDir = makeTempDir('kalos-git-clean-')
    spawnGit(['init'], testDir)
    spawnGit(
      [
        '-c',
        'user.email=test@test.com',
        '-c',
        'user.name=Test',
        'commit',
        '--allow-empty',
        '-m',
        'init',
      ],
      testDir,
    )
    expect(hasChanges(testDir)).toBe(false)
  })

  test('returns true with uncommitted changes', () => {
    const testDir = makeTempDir('kalos-git-dirty-')
    spawnGit(['init'], testDir)
    spawnGit(
      [
        '-c',
        'user.email=test@test.com',
        '-c',
        'user.name=Test',
        'commit',
        '--allow-empty',
        '-m',
        'init',
      ],
      testDir,
    )
    writeFileSync(join(testDir, 'test.txt'), 'hello')
    expect(hasChanges(testDir)).toBe(true)
  })
})

describe('createBranch', () => {
  test('fetches and checks out an existing remote branch on a single-branch clone using auth header', () => {
    const root = makeTempDir('kalos-git-branch-')
    const bareDir = join(root, 'origin.git')
    const seedDir = join(root, 'seed')
    const cloneDir = join(root, 'clone')
    mkdirSync(bareDir)
    mkdirSync(seedDir)

    spawnGit(['init', '--bare', '-b', 'main'], bareDir)
    spawnGit(['init', '-b', 'main'], seedDir)
    spawnGit(['config', 'user.email', 'test@test.com'], seedDir)
    spawnGit(['config', 'user.name', 'Test'], seedDir)
    writeFileSync(join(seedDir, 'file.txt'), 'main-content')
    spawnGit(['add', '-A'], seedDir)
    spawnGit(['commit', '-m', 'init main'], seedDir)
    spawnGit(['remote', 'add', 'origin', bareDir], seedDir)
    spawnGit(['push', 'origin', 'main'], seedDir)

    spawnGit(['checkout', '-b', 'kalos/task-123'], seedDir)
    writeFileSync(join(seedDir, 'file.txt'), 'feature-content')
    spawnGit(['add', '-A'], seedDir)
    spawnGit(['commit', '-m', 'feature commit'], seedDir)
    spawnGit(['push', 'origin', 'kalos/task-123'], seedDir)

    // Clone only main (--single-branch), mirroring cloneRepo().
    spawnGit(['clone', '--branch', 'main', '--single-branch', bareDir, cloneDir])

    createBranch('kalos/task-123', 'main', cloneDir, true, 'ghs_test_token')

    expect(spawnGit(['branch', '--show-current'], cloneDir)).toBe('kalos/task-123')
    expect(readFileSync(join(cloneDir, 'file.txt'), 'utf8')).toBe('feature-content')
  })
})
