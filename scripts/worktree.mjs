#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const stampRelativePath = path.join('node_modules', '.tree-lock-hash')
const artifactFilePattern = /\.(db|db-wal|db-shm|tsbuildinfo)$/

function sha256File(filePath) {
  if (!existsSync(filePath)) return null
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function getExpectedStamp(lockHash) {
  return `${lockHash}:${process.platform}:${process.arch}:${process.versions.modules}`
}

function getWorkspacePackages(rootDir) {
  const packagesDir = path.join(rootDir, 'packages')
  if (!existsSync(packagesDir)) return []

  const workspaces = []
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = path.join(packagesDir, entry.name)
    const pkgJsonPath = path.join(dir, 'package.json')
    if (!existsSync(pkgJsonPath)) continue
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
    if (typeof pkg.name === 'string' && pkg.name.length > 0) {
      workspaces.push({ dir, name: pkg.name, folder: entry.name })
    }
  }
  return workspaces
}

function getPrimaryCheckoutRoot(rootDir) {
  const res = spawnSync('git', ['rev-parse', '--git-common-dir'], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (res.status !== 0) return null
  const raw = res.stdout.trim()
  if (!raw) return null
  const commonGitDir = path.resolve(rootDir, raw)
  if (path.basename(commonGitDir) !== '.git') return null
  return path.dirname(commonGitDir)
}

function verifyHydration(rootDir) {
  const requiredBins = ['tsc', 'vitest', 'prettier']
  for (const bin of requiredBins) {
    const binPath = path.join(
      rootDir,
      'node_modules',
      '.bin',
      process.platform === 'win32' ? `${bin}.cmd` : bin,
    )
    if (!existsSync(binPath)) return false
  }

  for (const ws of getWorkspacePackages(rootDir)) {
    const linkedPath = path.join(rootDir, 'node_modules', ...ws.name.split('/'))
    if (!existsSync(linkedPath)) return false
    try {
      if (realpathSync(linkedPath) !== realpathSync(ws.dir)) {
        return false
      }
    } catch {
      return false
    }
  }

  // Verify better-sqlite3 native addon loads for this Node ABI
  const orchestratorPkg = path.join(rootDir, 'packages', 'orchestrator', 'package.json')
  const probe = spawnSync(
    process.execPath,
    [
      '-e',
      [
        "const { createRequire } = require('node:module');",
        'const req = createRequire(process.argv[1]);',
        "const Database = req('better-sqlite3');",
        "const db = new Database(':memory:');",
        "db.pragma('journal_mode = WAL');",
        'db.close();',
      ].join(' '),
      orchestratorPkg,
    ],
    { cwd: rootDir, stdio: 'pipe' },
  )
  return probe.status === 0
}

function copyDirCow(src, dst) {
  if (process.platform === 'linux') {
    const res = spawnSync('cp', ['-a', '--reflink=auto', src, dst], { stdio: 'pipe' })
    return res.status === 0
  }
  if (process.platform === 'darwin') {
    const res = spawnSync('cp', ['-c', '-R', '-p', src, dst], { stdio: 'pipe' })
    return res.status === 0
  }
  return false
}

function removeNodeModules(rootDir) {
  rmSync(path.join(rootDir, 'node_modules'), { recursive: true, force: true })
  for (const ws of getWorkspacePackages(rootDir)) {
    rmSync(path.join(ws.dir, 'node_modules'), { recursive: true, force: true })
  }
}

function tryHydrateFromPrimary(rootDir, lockHash, expectedStamp) {
  const primaryRoot = getPrimaryCheckoutRoot(rootDir)
  if (!primaryRoot) return false

  try {
    if (realpathSync(primaryRoot) === realpathSync(rootDir)) return false
  } catch {
    return false
  }

  if (sha256File(path.join(primaryRoot, 'package-lock.json')) !== lockHash) {
    return false
  }

  const primaryNodeModules = path.join(primaryRoot, 'node_modules')
  if (!existsSync(path.join(primaryNodeModules, '.package-lock.json'))) {
    return false
  }

  removeNodeModules(rootDir)

  if (!copyDirCow(primaryNodeModules, path.join(rootDir, 'node_modules'))) {
    removeNodeModules(rootDir)
    return false
  }

  for (const ws of getWorkspacePackages(rootDir)) {
    const primaryWsNm = path.join(primaryRoot, 'packages', ws.folder, 'node_modules')
    if (existsSync(primaryWsNm)) {
      if (!copyDirCow(primaryWsNm, path.join(ws.dir, 'node_modules'))) {
        removeNodeModules(rootDir)
        return false
      }
    }
  }

  if (!verifyHydration(rootDir)) {
    removeNodeModules(rootDir)
    return false
  }

  writeFileSync(path.join(rootDir, stampRelativePath), `${expectedStamp}\n`, 'utf8')
  return true
}

function runNpmCi(rootDir) {
  const args = ['ci', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund']
  const npmExecPath = process.env.npm_execpath
  const res =
    npmExecPath && /\.(c|m)?js$/.test(npmExecPath) && existsSync(npmExecPath)
      ? spawnSync(process.execPath, [npmExecPath, ...args], { cwd: rootDir, stdio: 'inherit' })
      : spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
          cwd: rootDir,
          stdio: 'inherit',
        })

  if (res.error) throw res.error
  if (res.status !== 0) {
    throw new Error(`npm ci exited with status ${res.status ?? 'unknown'}`)
  }
}

function bootstrap(rootDir) {
  const lockHash = sha256File(path.join(rootDir, 'package-lock.json'))
  if (!lockHash) {
    throw new Error('package-lock.json not found; cannot bootstrap worktree')
  }

  const expectedStamp = getExpectedStamp(lockHash)
  const stampPath = path.join(rootDir, stampRelativePath)
  if (
    existsSync(stampPath) &&
    readFileSync(stampPath, 'utf8').trim() === expectedStamp &&
    verifyHydration(rootDir)
  ) {
    console.log('tree:bootstrap: node_modules already up to date')
    return
  }

  if (tryHydrateFromPrimary(rootDir, lockHash, expectedStamp)) {
    console.log('tree:bootstrap: hydrated node_modules from primary checkout')
    return
  }

  runNpmCi(rootDir)

  if (!verifyHydration(rootDir)) {
    throw new Error(
      'tree:bootstrap: node_modules verification failed (workspace links or better-sqlite3 native addon)',
    )
  }

  writeFileSync(stampPath, `${expectedStamp}\n`, 'utf8')
  console.log('tree:bootstrap: hydrated node_modules via npm ci')
}

function teardown(rootDir) {
  const removed = []
  const workspaces = getWorkspacePackages(rootDir)

  const dirsToRemove = [
    path.join(rootDir, 'node_modules'),
    path.join(rootDir, 'coverage'),
    path.join(rootDir, 'dist'),
    ...workspaces.flatMap((ws) => [
      path.join(ws.dir, 'node_modules'),
      path.join(ws.dir, 'coverage'),
      path.join(ws.dir, 'dist'),
    ]),
  ]

  for (const dir of dirsToRemove) {
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true })
      removed.push(path.relative(rootDir, dir))
    }
  }

  const artifactDirs = [
    rootDir,
    path.join(rootDir, 'data'),
    ...workspaces.flatMap((ws) => [ws.dir, path.join(ws.dir, 'data')]),
  ]

  for (const dir of artifactDirs) {
    if (!existsSync(dir)) continue
    let dirStat
    try {
      dirStat = statSync(dir)
    } catch {
      continue
    }
    if (!dirStat.isDirectory()) continue

    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !artifactFilePattern.test(entry.name)) continue
      const target = path.join(dir, entry.name)
      rmSync(target, { force: true })
      removed.push(path.relative(rootDir, target))
    }
  }

  if (removed.length === 0) {
    console.log('tree:teardown: worktree already clean')
  } else {
    console.log(`tree:teardown: removed ${removed.join(', ')}`)
  }
}

const command = process.argv[2]
if (command === 'bootstrap') {
  bootstrap(repoRoot)
} else if (command === 'teardown') {
  teardown(repoRoot)
} else {
  console.error('Usage: node scripts/worktree.mjs <bootstrap|teardown>')
  process.exit(1)
}
