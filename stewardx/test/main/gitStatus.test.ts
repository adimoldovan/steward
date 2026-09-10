import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runGit } from '../../src/main/git.ts'
import { notARepositoryStatus, paneState, readGitStatus, RepositoryRootCache } from '../../src/main/gitStatus.ts'
import type { WorkspaceGitStatus } from '../../src/main/gitStatus.ts'

let repo: string
let plain: string

function git(args: string[], cwd = repo): void {
  execFileSync('/usr/bin/git', args, { cwd })
}

async function write(relativePath: string, contents: string, cwd = repo): Promise<void> {
  const path = join(cwd, relativePath)
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, contents)
}

/** A committed baseline so later changes show as diffs, matching `GitStatusReaderTests`' helper. */
function makeRepoWithBaseline(cwd = repo): void {
  git(['init', '--quiet'], cwd)
  git(['config', 'user.email', 'test@example.com'], cwd)
  git(['config', 'user.name', 'Test'], cwd)
}

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'stewardx-gitstatus-repo-'))
  plain = await mkdtemp(join(tmpdir(), 'stewardx-gitstatus-plain-'))
})

afterEach(async () => {
  await rm(repo, { recursive: true, force: true })
  await rm(plain, { recursive: true, force: true })
})

describe('readGitStatus', () => {
  it('reports a non-repository directory as notARepositoryStatus', async () => {
    const result = await readGitStatus(plain)
    expect(result).toEqual(notARepositoryStatus)
  })

  it('reports a clean, freshly-committed repository as empty and readable', async () => {
    makeRepoWithBaseline()
    await write('tracked.txt', 'baseline\n')
    git(['add', '-A'])
    git(['commit', '-qm', 'init'])

    const result = await readGitStatus(repo)

    expect(result.repositoryRoot).not.toBeNull()
    expect(result.staged).toEqual([])
    expect(result.unstaged).toEqual([])
    expect(result.statusUnreadable).toBe(false)
  })

  it('groups a staged-then-modified file into both staged and unstaged, plus reads the branch', async () => {
    makeRepoWithBaseline()
    await write('tracked.txt', 'baseline\n')
    git(['add', '-A'])
    git(['commit', '-qm', 'init'])
    git(['checkout', '-q', '-b', 'feature-x'])
    await write('tracked.txt', 'staged change\n')
    git(['add', 'tracked.txt'])
    await write('tracked.txt', 'further change\n')
    await write('untracked.txt', 'new\n')

    const result = await readGitStatus(repo)

    expect(result.staged.map((s) => s.path)).toEqual(['tracked.txt'])
    expect(result.unstaged.map((s) => s.path).sort()).toEqual(['tracked.txt', 'untracked.txt'])
    expect(result.branch).toEqual({ type: 'named', name: 'feature-x' })
  })

  it('resolves the true repo root and full repo-relative paths from a subdirectory workspace', async () => {
    makeRepoWithBaseline()
    await write('tracked.txt', 'baseline\n')
    await write('sub/existing.txt', 'baseline\n')
    git(['add', '-A'])
    git(['commit', '-qm', 'init'])
    await write('sub/nested.txt', 'hi\n')
    const subdir = join(repo, 'sub')

    const result = await readGitStatus(subdir)

    expect(result.repositoryRoot).not.toBeNull()
    expect(result.unstaged.map((s) => s.path)).toEqual(['sub/nested.txt'])
  })

  it('detects a later `git init` for a workspace read with no cached root', async () => {
    const before = await readGitStatus(repo)
    expect(before.repositoryRoot).toBeNull()

    makeRepoWithBaseline()
    await write('tracked.txt', 'baseline\n')
    git(['add', '-A'])
    git(['commit', '-qm', 'init'])

    const after = await readGitStatus(repo)
    expect(after.repositoryRoot).not.toBeNull()
  })

  it('re-discovers under a cached root and reports notARepositoryStatus once the repo is de-initialized', async () => {
    makeRepoWithBaseline()
    await write('tracked.txt', 'baseline\n')
    git(['add', '-A'])
    git(['commit', '-qm', 'init'])
    const discovered = await readGitStatus(repo)
    const cachedRoot = discovered.repositoryRoot
    expect(cachedRoot).not.toBeNull()
    await rm(join(repo, '.git'), { recursive: true, force: true })

    const result = await readGitStatus(repo, cachedRoot)

    // MUTATION: replacing the re-discovery recursion with `statusUnreadable: true` under the stale
    // root (i.e. trusting the cache without re-checking) turns this into `repositoryRoot: cachedRoot,
    // statusUnreadable: true` — this assertion goes red.
    expect(result).toEqual(notARepositoryStatus)
  })

  it('reports statusUnreadable (never a false-clean empty tree) when git status itself fails against a live repo', async () => {
    makeRepoWithBaseline()
    await write('tracked.txt', 'baseline\n')
    git(['add', '-A'])
    git(['commit', '-qm', 'init'])
    await writeFile(join(repo, '.git', 'index'), 'not a valid git index')

    const result = await readGitStatus(repo)

    expect(result.repositoryRoot).not.toBeNull()
    expect(result.statusUnreadable).toBe(true)
    // The trap: both flags read "clean" if a consumer checks isEmpty first. Task 3's contract is
    // that statusUnreadable is present precisely when a naive isEmpty check would lie.
    expect(result.staged).toEqual([])
    expect(result.unstaged).toEqual([])
  })

  it('runs the status read in the workspace root, not a supplied (possibly cached) repository root', async () => {
    // Two independent, unrelated repos. `repoB` stands in for a "known repository root" (as a cache
    // would supply) that must NOT become the status read's cwd — only its *label*.
    makeRepoWithBaseline(repo)
    await write('onlyInWorkspace.txt', 'a\n')
    const repoB = await mkdtemp(join(tmpdir(), 'stewardx-gitstatus-repob-'))
    try {
      makeRepoWithBaseline(repoB)
      await write('onlyInKnownRoot.txt', 'b\n', repoB)

      const result = await readGitStatus(repo, repoB)

      // MUTATION: running the status command in `knownRepositoryRoot` instead of `workspaceRoot`
      // would report repoB's untracked file instead of repo's, flipping this assertion.
      expect(result.unstaged.map((s) => s.path)).toEqual(['onlyInWorkspace.txt'])
      // The returned root is still the caller-supplied one — read/discovery is independent of it.
      expect(result.repositoryRoot).toBe(repoB)
    } finally {
      await rm(repoB, { recursive: true, force: true })
    }
  })

  it('does not rewrite .git/index (the FSEvents feedback loop --no-optional-locks prevents)', async () => {
    makeRepoWithBaseline()
    await write('tracked.txt', 'baseline\n')
    git(['add', '-A'])
    git(['commit', '-qm', 'init'])
    // Bump the tracked file's mtime with no content change: this is exactly the condition under
    // which a plain `git status` opportunistically rewrites `.git/index` to refresh its stat cache.
    const past = new Date(Date.now() - 60_000)
    await utimes(join(repo, 'tracked.txt'), past, past)
    const before = (await stat(join(repo, '.git', 'index'))).mtimeMs

    await readGitStatus(repo)

    const after = (await stat(join(repo, '.git', 'index'))).mtimeMs
    // MUTATION: dropping `--no-optional-locks` from the argv leaves the index write unguarded, and
    // this equality goes red on a filesystem with coarser-than-microsecond mtime resolution too,
    // since the control test below proves the same setup DOES move the mtime without the flag.
    expect(after).toBe(before)
  })

  it('control: the same setup rewrites .git/index without --no-optional-locks, proving the prior test is not vacuous', async () => {
    makeRepoWithBaseline()
    await write('tracked.txt', 'baseline\n')
    git(['add', '-A'])
    git(['commit', '-qm', 'init'])
    const past = new Date(Date.now() - 60_000)
    await utimes(join(repo, 'tracked.txt'), past, past)
    const before = (await stat(join(repo, '.git', 'index'))).mtimeMs

    await runGit(['status', '--porcelain=v1', '-z'], repo)

    const after = (await stat(join(repo, '.git', 'index'))).mtimeMs
    expect(after).not.toBe(before)
  })
})

describe('paneState', () => {
  const base: WorkspaceGitStatus = {
    repositoryRoot: '/repo',
    branch: { type: 'unknown' },
    aheadCount: 0,
    behindCount: 0,
    staged: [],
    unstaged: [],
    statusUnreadable: false,
  }

  it('is notARepository when there is no repository root', () => {
    expect(paneState({ ...base, repositoryRoot: null })).toBe('notARepository')
  })

  it('is statusUnreadable — checked before empty — when both statusUnreadable and empty groups hold', () => {
    // MUTATION: swapping the order to check `empty` first would report 'empty' here instead.
    expect(paneState({ ...base, statusUnreadable: true })).toBe('statusUnreadable')
  })

  it('is empty for a readable, clean repository', () => {
    expect(paneState(base)).toBe('empty')
  })

  it('is populated when either group has entries', () => {
    const populated: WorkspaceGitStatus = {
      ...base,
      unstaged: [{ kind: 'modified', path: 'a.txt', originalPath: null, pathIsValid: true }],
    }
    expect(paneState(populated)).toBe('populated')
  })
})

describe('RepositoryRootCache', () => {
  it('returns null for an unset workspace, then the set value', () => {
    const cache = new RepositoryRootCache()
    expect(cache.get('w1')).toBeNull()
    cache.set('w1', '/repo/root')
    expect(cache.get('w1')).toBe('/repo/root')
  })

  it('clears the entry when set to null', () => {
    const cache = new RepositoryRootCache()
    cache.set('w1', '/repo/root')
    cache.set('w1', null)
    expect(cache.get('w1')).toBeNull()
  })
})
