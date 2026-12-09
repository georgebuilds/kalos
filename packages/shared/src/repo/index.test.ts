import { describe, expect, test } from 'vitest'
import { normalizeRepoFullName } from './index.js'

describe('normalizeRepoFullName', () => {
  test('strips one trailing .git suffix', () => {
    expect(normalizeRepoFullName('owner/repo.git')).toBe('owner/repo')
    expect(normalizeRepoFullName('owner/repo')).toBe('owner/repo')
    expect(normalizeRepoFullName('owner/repo.git.git')).toBe('owner/repo.git')
  })

  test('leaves short or unrelated values untouched', () => {
    expect(normalizeRepoFullName('.git')).toBe('.git')
    expect(normalizeRepoFullName('owner/repo.gitlab')).toBe('owner/repo.gitlab')
  })
})
