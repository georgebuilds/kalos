/**
 * Normalize a user-supplied GitHub repository full name.
 *
 * Clone URLs and GitHub issue text often append `.git`; Kalos stores and
 * compares repositories as `owner/repo`, so strip one trailing suffix before
 * validating or building a clone URL.
 */
export function normalizeRepoFullName(repo: string): string {
  return repo.length > '.git'.length && repo.endsWith('.git') ? repo.slice(0, -4) : repo
}
