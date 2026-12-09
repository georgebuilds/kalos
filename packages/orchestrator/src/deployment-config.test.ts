import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

function readRepoFile(path: string): string {
  return readFileSync(join(repoRoot, path), 'utf8')
}

describe('production Docker deployment contract', () => {
  test('setup and Makefile invoke compose with the repository root as project directory', () => {
    const setup = readRepoFile('deploy/setup.sh')
    const makefile = readRepoFile('Makefile')

    expect(setup).toContain('--project-directory "${REPO_ROOT}"')
    expect(setup).toContain('--project-name deploy')
    expect(makefile).toContain('--project-directory .')
    expect(makefile).toContain('--project-name deploy')
  })

  test('deploy compose receives the host docker socket group', () => {
    const deployCompose = readRepoFile('deploy/docker-compose.yml')
    const localCompose = readRepoFile('docker-compose.yml')
    const setup = readRepoFile('deploy/setup.sh')
    const makefile = readRepoFile('Makefile')

    for (const compose of [deployCompose, localCompose]) {
      expect(compose).toContain('group_add:')
      expect(compose).toContain('${DOCKER_GID:-0}')
    }
    expect(setup).toContain('DOCKER_GID=')
    expect(makefile).toContain('DOCKER_GID ?=')
  })

  test('setup generates the auth-export compose override and gitignore hides credentials', () => {
    const setup = readRepoFile('deploy/setup.sh')
    const gitignore = readRepoFile('.gitignore')

    expect(setup).toContain('deploy/docker-compose.auth.yml')
    expect(setup).toContain('./opencode-auth.json:/app/opencode-auth.json:ro')
    expect(gitignore.split('\n')).toContain('opencode-auth.json')
    expect(gitignore.split('\n')).toContain('deploy/docker-compose.auth.yml')
  })
})
