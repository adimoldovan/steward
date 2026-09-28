import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { activityKey, activityLog } from '../../../src/main/activityLog.ts'
import { runGit } from '../../../src/main/git.ts'
import { defaultBranch, readGitStatus, RepositoryRootCache } from '../../../src/main/gitStatus.ts'
import { isFailure } from '../../../src/shared/activityLog.ts'
import { notARepositoryStatus, paneState } from '../../../src/shared/gitStatus.ts'
import type { WorkspaceGitStatus } from '../../../src/shared/gitStatus.ts'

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
    // The trap: both flags read "clean" if a consumer checks isEmpty first. The contract is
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

  it('lists each file moved into a brand-new untracked directory individually (--untracked-files=all)', async () => {
    makeRepoWithBaseline()
    await write('tracked.txt', 'baseline\n')
    await write('sub/existing.txt', 'baseline\n')
    git(['add', '-A'])
    git(['commit', '-qm', 'init'])
    // A plain filesystem move (not `git mv`): git sees the sources deleted and the destinations, in
    // a directory it has never tracked, as untracked. Git's default `--untracked-files=normal` would
    // collapse the whole new directory into one `?? moved/` record instead of listing each file.
    await mkdir(join(repo, 'moved'), { recursive: true })
    await rename(join(repo, 'tracked.txt'), join(repo, 'moved', 'tracked.txt'))
    await rename(join(repo, 'sub', 'existing.txt'), join(repo, 'moved', 'existing.txt'))

    const result = await readGitStatus(repo)

    const untracked = result.unstaged.filter((s) => s.kind === 'untracked')
    // MUTATION: dropping `--untracked-files=all` collapses this to a single `moved/` row instead.
    expect(untracked.map((s) => s.path).sort()).toEqual(['moved/existing.txt', 'moved/tracked.txt'])
  })

  it('reads an ahead count from an unpushed local commit', async () => {
    makeRepoWithBaseline()
    await write('tracked.txt', 'baseline\n')
    git(['add', '-A'])
    git(['commit', '-qm', 'init'])
    git(['branch', '-M', 'main'])
    const bare = await mkdtemp(join(tmpdir(), 'stewardx-gitstatus-bare-'))
    try {
      git(['init', '--bare', '-q'], bare)
      git(['remote', 'add', 'origin', bare])
      git(['push', '-q', '-u', 'origin', 'main'])
      await write('tracked.txt', 'local change\n')
      git(['commit', '-qam', 'local commit'])

      const result = await readGitStatus(repo)

      // MUTATION: dropping `--branch` from the argv is caught by the branch field alone; this pins
      // the count specifically, which nothing else in the suite reads.
      expect(result.aheadCount).toBe(1)
      expect(result.behindCount).toBe(0)
    } finally {
      await rm(bare, { recursive: true, force: true })
    }
  })

  it('reads ahead and behind together from `[ahead N, behind M]`', async () => {
    makeRepoWithBaseline()
    await write('tracked.txt', 'baseline\n')
    git(['add', '-A'])
    git(['commit', '-qm', 'init'])
    git(['branch', '-M', 'main'])
    const bare = await mkdtemp(join(tmpdir(), 'stewardx-gitstatus-bare-'))
    const otherClone = await mkdtemp(join(tmpdir(), 'stewardx-gitstatus-clone-'))
    try {
      git(['init', '--bare', '-q'], bare)
      git(['remote', 'add', 'origin', bare])
      git(['push', '-q', '-u', 'origin', 'main'])

      // Ahead: two unpushed local commits.
      await write('tracked.txt', 'local change 1\n')
      git(['commit', '-qam', 'local 1'])
      await write('tracked.txt', 'local change 2\n')
      git(['commit', '-qam', 'local 2'])

      // Behind: a second clone pushes a commit this repo only fetches, never merges — `git status`
      // never reaches the network itself, so the behind count reflects the last fetch, not live state.
      git(['clone', '-q', bare, otherClone], repo)
      git(['config', 'user.email', 'test@example.com'], otherClone)
      git(['config', 'user.name', 'Test'], otherClone)
      await write('remote-only.txt', 'x\n', otherClone)
      git(['add', '-A'], otherClone)
      git(['commit', '-qm', 'remote commit'], otherClone)
      git(['push', '-q'], otherClone)
      git(['fetch', '-q', 'origin'])

      const result = await readGitStatus(repo)

      expect(result.aheadCount).toBe(2)
      expect(result.behindCount).toBe(1)
    } finally {
      await rm(bare, { recursive: true, force: true })
      await rm(otherClone, { recursive: true, force: true })
    }
  })

  // Finding B3: `readGitStatus` must never reach the network on its own — the behind count is only
  // as fresh as the last explicit fetch ("read for free"). The test above always fetches
  // before reading, so it can't catch a "helpful" `git fetch` added inside `readGitStatus` itself;
  // this one deliberately never fetches.
  it('never fetches on its own — behindCount stays 0 for a remote commit this repo has not fetched', async () => {
    makeRepoWithBaseline()
    await write('tracked.txt', 'baseline\n')
    git(['add', '-A'])
    git(['commit', '-qm', 'init'])
    git(['branch', '-M', 'main'])
    const bare = await mkdtemp(join(tmpdir(), 'stewardx-gitstatus-bare-'))
    const otherClone = await mkdtemp(join(tmpdir(), 'stewardx-gitstatus-clone-'))
    try {
      git(['init', '--bare', '-q'], bare)
      git(['remote', 'add', 'origin', bare])
      git(['push', '-q', '-u', 'origin', 'main'])

      git(['clone', '-q', bare, otherClone], repo)
      git(['config', 'user.email', 'test@example.com'], otherClone)
      git(['config', 'user.name', 'Test'], otherClone)
      await write('remote-only.txt', 'x\n', otherClone)
      git(['add', '-A'], otherClone)
      git(['commit', '-qm', 'remote commit'], otherClone)
      git(['push', '-q'], otherClone)
      // Deliberately no `git fetch` here — `readGitStatus` must not do it either.

      // MUTATION: `await runGit(['fetch', '--quiet'], workspaceRoot)` added inside `readGitStatus`
      // advances the local `origin/main` ref before the status read, turning `behindCount` into 1.
      const result = await readGitStatus(repo)

      expect(result.behindCount).toBe(0)
    } finally {
      await rm(bare, { recursive: true, force: true })
      await rm(otherClone, { recursive: true, force: true })
    }
  })
})

describe('the committed changes a pull request would show', () => {
  async function repoWithFeatureBranch(): Promise<void> {
    makeRepoWithBaseline()
    await write('kept.txt', 'kept\n')
    await write('gone.txt', 'gone\n')
    await write('old-name.txt', 'moved content that is long enough to be detected as a rename\n')
    git(['add', '-A'])
    git(['commit', '-qm', 'init'])
    git(['checkout', '-q', '-b', 'feature'])
    await write('kept.txt', 'kept, changed\n')
    await write('added.txt', 'new\n')
    await rm(join(repo, 'gone.txt'))
    await rename(join(repo, 'old-name.txt'), join(repo, 'new-name.txt'))
    git(['add', '-A'])
    git(['commit', '-qm', 'feature work'])
  }

  it('lists what the branch committed since it left main, with the rename kept whole', async () => {
    await repoWithFeatureBranch()

    const result = await readGitStatus(repo)

    expect(result.baseRef).toBe('main')
    expect(result.staged).toEqual([])
    expect(result.unstaged).toEqual([])
    expect(result.committed).toEqual(
      expect.arrayContaining([
        { kind: 'added', path: 'added.txt', originalPath: null, pathIsValid: true },
        { kind: 'deleted', path: 'gone.txt', originalPath: null, pathIsValid: true },
        { kind: 'modified', path: 'kept.txt', originalPath: null, pathIsValid: true },
        { kind: 'renamed', path: 'new-name.txt', originalPath: 'old-name.txt', pathIsValid: true },
      ]),
    )
    expect(result.committed).toHaveLength(4)
    expect(paneState(result)).toBe('populated')
  })

  // MUTATION: diffing from `base.commit` instead of the merge base shows what main gained since as reverted here.
  it('diffs from the merge base, so what main gained since is not shown', async () => {
    await repoWithFeatureBranch()
    git(['checkout', '-q', 'main'])
    await write('main-only.txt', 'main\n')
    git(['add', '-A'])
    git(['commit', '-qm', 'main moves on'])
    git(['checkout', '-q', 'feature'])

    const result = await readGitStatus(repo)

    expect(result.committed.map((file) => file.path)).not.toContain('main-only.txt')
    expect(result.committed).toHaveLength(4)
  })

  it('is empty on the default branch itself', async () => {
    makeRepoWithBaseline()
    await write('a.txt', 'a\n')
    git(['add', '-A'])
    git(['commit', '-qm', 'init'])

    const result = await readGitStatus(repo)

    expect(result.baseRef).toBe('main')
    expect(result.committed).toEqual([])
  })

  it('prefers the recorded origin/HEAD, then origin/main, over a local main', async () => {
    makeRepoWithBaseline()
    await write('a.txt', 'a\n')
    git(['add', '-A'])
    git(['commit', '-qm', 'init'])
    git(['update-ref', 'refs/remotes/origin/main', 'HEAD'])
    expect((await defaultBranch(repo))?.name).toBe('origin/main')

    git(['branch', 'trunk'])
    git(['update-ref', 'refs/remotes/origin/trunk', 'HEAD'])
    git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk'])
    expect(await defaultBranch(repo)).toMatchObject({ name: 'origin/trunk', ref: 'refs/remotes/origin/trunk' })
  })

  // Every failed git run is its own red row in the Activity pane, and this runs on every
  // debounced file change: a repo with no origin at all must read without a single failure.
  it('reads a repository with no origin, and a branch with no merge base, without a failed git run', async () => {
    await repoWithFeatureBranch()
    git(['checkout', '-q', '--orphan', 'unrelated'])
    git(['commit', '-qm', 'orphan'])
    activityLog.removeAll()

    const first = await readGitStatus(repo)
    const second = await readGitStatus(repo)

    expect(first.committed).toEqual([])
    expect(second.committed).toEqual([])
    const entries = activityLog.entries(await activityKey(repo))
    // `merge-base` has nothing to find here and says so once; the cached answer stops the second read asking again.
    expect(entries.filter((entry) => isFailure(entry.outcome)).map((entry) => entry.command)).toEqual([
      expect.stringContaining('merge-base'),
    ])
    // Positive control: the reads really did run git.
    expect(entries.some((entry) => entry.command.includes('for-each-ref'))).toBe(true)
  })

  it('reads a detached HEAD the same as the branch it was detached from', async () => {
    await repoWithFeatureBranch()
    git(['checkout', '-q', '--detach'])

    const result = await readGitStatus(repo)

    expect(result.branch).toEqual({ type: 'detached' })
    expect(result.committed).toHaveLength(4)
  })

  it('falls back past an origin/HEAD whose target is gone, without a failed git run', async () => {
    await repoWithFeatureBranch()
    git(['update-ref', 'refs/remotes/origin/main', 'main'])
    git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/gone'])
    activityLog.removeAll()

    const result = await readGitStatus(repo)

    expect(result.baseRef).toBe('origin/main')
    expect(result.committed).toHaveLength(4)
    expect(activityLog.entries(await activityKey(repo)).filter((entry) => isFailure(entry.outcome))).toEqual([])
  })

  // MUTATION: leaving the base's commit out of the cache key keeps the four files listed after
  // main has taken them all in.
  it('sees the base move while HEAD stands still', async () => {
    await repoWithFeatureBranch()
    expect((await readGitStatus(repo)).committed).toHaveLength(4)

    git(['update-ref', 'refs/heads/main', 'feature'])

    expect((await readGitStatus(repo)).committed).toEqual([])
  })

  it('shares one computation between two reads that start together', async () => {
    await repoWithFeatureBranch()
    activityLog.removeAll()

    const [first, second] = await Promise.all([readGitStatus(repo), readGitStatus(repo)])

    expect(first.committed).toEqual(second.committed)
    const diffs = activityLog.entries(await activityKey(repo)).filter((entry) => entry.command.includes('--name-status'))
    expect(diffs.map((entry) => entry.repeats)).toEqual([1])
  })

  // MUTATION: dropping `--no-relative` reports `c.txt` for `sub/c.txt` under this config.
  it('reports repo-root paths from a nested workspace even under diff.relative', async () => {
    await repoWithFeatureBranch()
    git(['config', 'diff.relative', 'true'])
    await mkdir(join(repo, 'sub'))
    await write('sub/c.txt', 'c\n')
    git(['add', '-A'])
    git(['commit', '-qm', 'nested'])

    const result = await readGitStatus(join(repo, 'sub'))

    expect(result.committed.map((file) => file.path)).toContain('sub/c.txt')
    expect(result.committed.map((file) => file.path)).toContain('kept.txt')
  })

  it('sees a new commit on the next read', async () => {
    await repoWithFeatureBranch()
    expect((await readGitStatus(repo)).committed).toHaveLength(4)

    await write('later.txt', 'later\n')
    git(['add', '-A'])
    git(['commit', '-qm', 'later'])

    expect((await readGitStatus(repo)).committed).toHaveLength(5)
  })

  it('reports no base in a repository without any of the usual branch names', async () => {
    makeRepoWithBaseline()
    await write('a.txt', 'a\n')
    git(['add', '-A'])
    git(['commit', '-qm', 'init'])
    git(['branch', '-m', 'trunk'])

    const result = await readGitStatus(repo)

    expect(result.baseRef).toBeNull()
    expect(result.committed).toEqual([])
    // Positive control: the read itself still worked.
    expect(result.statusUnreadable).toBe(false)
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
    committed: [],
    baseRef: null,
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
