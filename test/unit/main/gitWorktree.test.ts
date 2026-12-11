import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmod, mkdir, mkdtemp, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Spawn } from '../../../src/main/externalApps.ts'
import { runGit } from '../../../src/main/git.ts'
import {
  addPullRequestWorktree,
  addWorktree,
  currentBranch,
  existingBranchNames,
  existingWorktrees,
  hasUncommittedChanges,
  parseWorktreeList,
  pullRequestCheckoutFailure,
  readBranch,
  removeWorktree,
  renameBranch,
} from '../../../src/main/gitWorktree.ts'

/**
 * `parseWorktreeList` is pure text parsing, ported here beside `gitWorktree.ts`'s real-git suite
 * below. Each fixture is built so the rule under test actually changes the result if it's removed —
 * a rule tested only at a value that reads the same either way isn't tested.
 */
describe('parseWorktreeList', () => {
  const mainRecord = 'worktree /real/main-repo\nHEAD aaaa\nbranch refs/heads/main'
  const wtA = 'worktree /real/a\nHEAD bbbb\nbranch refs/heads/feature-a'
  const wtB = 'worktree /real/b\nHEAD cccc\nbranch refs/heads/feature-b'

  // A repo path that matches nothing isolates the positional drop from rule 4.
  it('drops the first record by position alone, even when no record matches the repo path', () => {
    const output = [mainRecord, wtA, wtB].join('\n\n')
    expect(parseWorktreeList(output, '/no/such/path')).toEqual([
      { path: '/real/a', branch: 'feature-a' },
      { path: '/real/b', branch: 'feature-b' },
    ])
  })

  // Rule 1: a record with no "worktree " line is discarded before dropFirst, not after. A record
  // that carries only stray text (no "worktree " line at all) occupying position 0 would otherwise
  // be the one dropFirst removes, leaving the true main-worktree record (whose path equals the repo
  // path here) behind in the output — exactly the "repo itself stays in the list" bug.
  it('discards a record with no "worktree " line before the positional drop, not after', () => {
    const strayRecord = 'a stray line carrying no worktree prefix at all'
    const output = [strayRecord, mainRecord, wtA, wtB].join('\n\n')
    const result = parseWorktreeList(output, '/real/a')
    expect(result).toEqual([{ path: '/real/b', branch: 'feature-b' }])
    expect(result.some((w) => w.path === '/real/main-repo')).toBe(false)
  })

  it('skips a bare record and a prunable record, but keeps a locked one', () => {
    const bare = 'worktree /real/bare-repo\nbare'
    const prunable = 'worktree /real/gone\nHEAD dddd\nbranch refs/heads/gone-branch\nprunable gitdir file points to a non-existent location'
    const locked = 'worktree /real/locked\nHEAD eeee\nbranch refs/heads/locked-branch\nlocked'
    const output = [mainRecord, bare, prunable, locked].join('\n\n')
    expect(parseWorktreeList(output, '/real/main-repo')).toEqual([{ path: '/real/locked', branch: 'locked-branch' }])
  })

  // Rule 4: every record matching the repo path is dropped, not only the first. Position 0 already
  // goes to dropFirst (rule 2), so this needs *two more* matching records after it — with only one
  // match left post-dropFirst, "drop the first match" and "drop every match" agree by coincidence and
  // the rule goes untested.
  it('drops every record matching the repo path, not only the first one dropFirst removes', () => {
    const output = [mainRecord, wtA, mainRecord, wtB, mainRecord].join('\n\n')
    expect(parseWorktreeList(output, '/real/main-repo')).toEqual([
      { path: '/real/a', branch: 'feature-a' },
      { path: '/real/b', branch: 'feature-b' },
    ])
  })

  it('reports a detached-HEAD worktree with a null branch', () => {
    const detached = 'worktree /real/detached\nHEAD ffff\ndetached'
    const output = [mainRecord, detached].join('\n\n')
    expect(parseWorktreeList(output, '/real/main-repo')).toEqual([{ path: '/real/detached', branch: null }])
  })
})

describe('renameBranch guards', () => {
  it.each([
    ['an empty trimmed name', 'old-name', '   ', { ok: false, message: "The branch name can't be empty." }],
    ['an unchanged name', 'same', 'same', { ok: true }],
  ])('%s is answered without git', async (_name, oldName, newName, expected) => {
    expect(await renameBranch(oldName, newName, '/no/such/repo')).toEqual(expected)
  })
})

describe('pullRequestCheckoutFailure', () => {
  it.each([
    [{ status: 0, stderr: '', timedOut: false }, null],
    [{ status: null, stderr: '', timedOut: true }, 'Could not check out PR #12: gh timed out.'],
    [{ status: null, stderr: '', timedOut: false }, 'Could not check out PR #12: could not launch gh.'],
    [{ status: 1, stderr: '\n  could not find pull request  \nmore\n', timedOut: false }, 'Could not check out PR #12:\ncould not find pull request'],
    [{ status: 1, stderr: '', timedOut: false }, 'Could not check out PR #12:\ngh pr checkout exited with an error.'],
  ])('%j', (run, expected) => {
    expect(pullRequestCheckoutFailure(12, { ...run, stdout: '' })).toBe(expected)
  })
})

/**
 * Real, throwaway git repositories under `os.tmpdir()`: a stubbed `worktree add`
 * proves nothing about the container path, the `-b`-versus-attach argv form, or the empty-container
 * rollback. Each `it` builds its own repo(s) and `afterEach` removes everything, including anything
 * left mid-test by a failing assertion.
 */
describe(
  'gitWorktree, against real repositories',
  { timeout: 30_000 },
  () => {
    let repo: string
    let cleanupDirs: string[]

    function git(args: string[], cwd = repo): string {
      return execFileSync('/usr/bin/git', args, { cwd }).toString('utf8')
    }

    function makeRepoWithCommit(cwd: string): void {
      git(['init', '-q'], cwd)
      git(['config', 'user.email', 'test@example.com'], cwd)
      git(['config', 'user.name', 'Test'], cwd)
      git(['checkout', '-q', '-b', 'main'], cwd)
      execFileSync('sh', ['-c', 'echo baseline > tracked.txt'], { cwd })
      git(['add', '-A'], cwd)
      git(['commit', '-qm', 'init'], cwd)
    }

    /** Sibling of `repo`'s basename, matching `<repo>/../<repo-basename>-worktrees/<name>`. */
    function worktreePath(name: string, base = repo): string {
      return join(dirname(base), `${base.split('/').pop()}-worktrees`, name)
    }

    beforeEach(async () => {
      repo = await mkdtemp(join(tmpdir(), 'steward-gitworktree-repo-'))
      cleanupDirs = [repo]
    })

    afterEach(async () => {
      for (const dir of cleanupDirs) {
        await chmod(dir, 0o755).catch(() => undefined)
        await rm(dir, { recursive: true, force: true })
      }
    })

    it('addWorktree with a fresh branch (-b) creates the branch and the sibling directory', async () => {
      makeRepoWithCommit(repo)
      const path = worktreePath('feature-a')
      cleanupDirs.push(dirname(path))

      const outcome = await addWorktree('feature-a', path, repo)

      expect(outcome).toEqual({ ok: true })
      expect((await stat(join(path, 'tracked.txt'))).isFile()).toBe(true)
      expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], path).trim()).toBe('feature-a')
    })

    it('addWorktree attaching to an existing branch (no -b) checks that branch out', async () => {
      makeRepoWithCommit(repo)
      git(['branch', 'issue-80'])
      const path = worktreePath('issue-80')
      cleanupDirs.push(dirname(path))

      const outcome = await addWorktree('issue-80', path, repo, false)

      expect(outcome).toEqual({ ok: true })
      expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], path).trim()).toBe('issue-80')
    })

    // Container cleanup, half 1: a failure that leaves the container it just made empty removes it.
    // Attaching to a branch that doesn't exist is a reliable, version-independent way to make
    // `worktree add` fail outright (a fresh `git init`'s unborn HEAD no longer fails modern git,
    // which infers `--orphan` instead), so nothing is ever inside the container.
    it('addWorktree removes the container it made when the create fails and leaves it empty', async () => {
      makeRepoWithCommit(repo)
      const path = worktreePath('feature-a')
      const container = dirname(path)
      cleanupDirs.push(container)

      const outcome = await addWorktree('does-not-exist', path, repo, false)

      expect(outcome.ok).toBe(false)
      await expect(stat(container)).rejects.toThrow()
    })

    // Container cleanup, half 2: a failure against a container that already holds another worktree
    // must not touch it. Same branch name for both attempts is the simplest reliable way to make the
    // second `add` fail without disturbing the first worktree already inside the container.
    it('addWorktree leaves the container alone when a sibling worktree is already inside it', async () => {
      makeRepoWithCommit(repo)
      const pathA = worktreePath('taken')
      const container = dirname(pathA)
      cleanupDirs.push(container)
      const first = await addWorktree('taken', pathA, repo)
      expect(first).toEqual({ ok: true })

      const pathB = worktreePath('taken-again')
      const outcome = await addWorktree('taken', pathB, repo)

      expect(outcome.ok).toBe(false)
      expect((await stat(container)).isDirectory()).toBe(true)
      expect((await stat(pathA)).isDirectory()).toBe(true)
    })

    /** Stands in for `gh pr checkout`: never runs a shell, only ends with `code`. */
    function fakeGh(code: number, launched: unknown[][] = []): Spawn {
      return ((_file: string, args: readonly string[], options: { cwd?: unknown }) => {
        launched.push([args[3], options.cwd])
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true })
        setTimeout(() => child.emit('close', code), 0)
        return child
      }) as unknown as Spawn
    }

    it('addPullRequestWorktree runs <gh> pr checkout in a detached worktree, leaving the main checkout alone', async () => {
      makeRepoWithCommit(repo)
      const path = worktreePath('pr-12')
      cleanupDirs.push(dirname(path))
      const launched: unknown[][] = []

      const outcome = await addPullRequestWorktree(12, path, repo, 'ghe', null, { spawn: fakeGh(0, launched) })

      expect(outcome).toEqual({ ok: true })
      expect(launched).toEqual([['ghe pr checkout 12', path]])
      expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], path).trim()).toBe('HEAD')
      expect(git(['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('main')
    })

    it('addPullRequestWorktree removes the empty container and runs no gh when the worktree add fails', async () => {
      // Not a repository, so `git worktree add` fails after the container was made.
      const path = worktreePath('pr-12')
      cleanupDirs.push(dirname(path))
      const launched: unknown[][] = []

      const outcome = await addPullRequestWorktree(12, path, repo, 'gh', null, { spawn: fakeGh(0, launched) })

      expect(outcome.ok).toBe(false)
      await expect(stat(dirname(path))).rejects.toThrow()
      expect(launched).toEqual([])
    })

    it('addPullRequestWorktree removes the worktree and its empty container when the checkout fails', async () => {
      makeRepoWithCommit(repo)
      const path = worktreePath('pr-12')
      cleanupDirs.push(dirname(path))

      const outcome = await addPullRequestWorktree(12, path, repo, 'gh', null, { spawn: fakeGh(1) })

      expect(outcome).toEqual({ ok: false, message: 'Could not check out PR #12:\ngh pr checkout exited with an error.' })
      await expect(stat(dirname(path))).rejects.toThrow()
      expect(git(['worktree', 'list', '--porcelain'])).not.toContain('pr-12')
    })

    it('removeWorktree without force refuses a dirty worktree, and git\'s own message survives', async () => {
      makeRepoWithCommit(repo)
      const path = worktreePath('feature-a')
      cleanupDirs.push(dirname(path))
      await addWorktree('feature-a', path, repo)
      await writeFile(join(path, 'untracked.txt'), 'dirty\n')

      const outcome = await removeWorktree(path, repo, false)

      expect(outcome.ok).toBe(false)
      if (!outcome.ok) expect(outcome.message).toContain('--force')
      expect((await stat(path)).isDirectory()).toBe(true)
    })

    // MUTATION: without the `.git` restore git refuses this one on every retry, and the purge
    // leaves the row in the archive for good. The untracked file also needs `--force`.
    it('removeWorktree with force finishes a worktree a killed remove left without its .git file', async () => {
      makeRepoWithCommit(repo)
      const path = worktreePath('feature-a')
      cleanupDirs.push(dirname(path))
      await addWorktree('feature-a', path, repo)
      await writeFile(join(path, 'left-behind.txt'), 'x\n')
      await rm(join(path, '.git'))

      const outcome = await removeWorktree(path, repo, true)

      expect(outcome).toEqual({ ok: true })
      await expect(stat(path)).rejects.toThrow()
      expect(git(['worktree', 'list', '--porcelain'])).not.toContain('feature-a')
    })

    // MUTATION: without the check git deletes what it can, then its record, and leaves an orphan
    // folder that every later remove refuses as "not a working tree".
    it('removeWorktree refuses up front when a folder inside cannot be emptied, and keeps git\'s record', async () => {
      makeRepoWithCommit(repo)
      const path = worktreePath('feature-a')
      cleanupDirs.push(dirname(path))
      await addWorktree('feature-a', path, repo)
      const stuck = join(path, 'stuck')
      await mkdir(stuck)
      await writeFile(join(stuck, 'file.txt'), 'x\n')
      await chmod(stuck, 0o555)

      try {
        const outcome = await removeWorktree(path, repo, true)

        expect(outcome).toEqual({ ok: false, message: `Could not remove worktree: this account can't delete ${stuck}, so nothing was removed.` })
        expect(git(['worktree', 'list', '--porcelain'])).toContain('feature-a')
        expect((await stat(join(path, '.git'))).isFile()).toBe(true)
      } finally {
        await chmod(stuck, 0o755)
      }
      expect(await removeWorktree(path, repo, true)).toEqual({ ok: true })
    })

    it('removeWorktree names a folder git no longer tracks instead of passing on git\'s bare refusal', async () => {
      makeRepoWithCommit(repo)
      const path = worktreePath('orphan')
      cleanupDirs.push(dirname(path))
      await mkdir(path, { recursive: true })

      const outcome = await removeWorktree(path, repo, true)

      expect(outcome.ok).toBe(false)
      if (!outcome.ok) expect(outcome.message).toContain(`git no longer knows ${path} as a worktree`)
    })

    it('removeWorktree with force leaves a locked worktree without its .git file alone', async () => {
      makeRepoWithCommit(repo)
      const path = worktreePath('feature-a')
      cleanupDirs.push(dirname(path))
      await addWorktree('feature-a', path, repo)
      git(['worktree', 'lock', path])
      await rm(join(path, '.git'))

      const outcome = await removeWorktree(path, repo, true)

      expect(outcome.ok).toBe(false)
      expect((await stat(path)).isDirectory()).toBe(true)
      // Git would refuse the locked remove anyway; the guard is that nothing was written into it.
      await expect(stat(join(path, '.git'))).rejects.toThrow()
    })

    it('removeWorktree with force writes nothing into a folder no worktree record names', async () => {
      makeRepoWithCommit(repo)
      const path = worktreePath('feature-a')
      const stranger = worktreePath('stranger')
      cleanupDirs.push(dirname(path))
      await addWorktree('feature-a', path, repo)
      await mkdir(stranger, { recursive: true })
      await writeFile(join(stranger, 'keep.txt'), 'x\n')

      const outcome = await removeWorktree(stranger, repo, true)

      expect(outcome.ok).toBe(false)
      expect((await stat(join(stranger, 'keep.txt'))).isFile()).toBe(true)
      await expect(stat(join(stranger, '.git'))).rejects.toThrow()
    })

    it('removeWorktree with force refuses the main worktree and leaves it whole', async () => {
      makeRepoWithCommit(repo)

      const outcome = await removeWorktree(repo, repo, true)

      expect(outcome.ok).toBe(false)
      expect((await stat(join(repo, '.git'))).isDirectory()).toBe(true)
    })

    // `git worktree prune` would take every record whose folder git can't see — a worktree made
    // inside an OrbStack VM, or on an unmounted volume — not just the one being removed.
    it('removeWorktree with force keeps the record of another worktree git cannot see', async () => {
      makeRepoWithCommit(repo)
      const path = worktreePath('feature-a')
      const elsewhere = worktreePath('feature-b')
      cleanupDirs.push(dirname(path))
      await addWorktree('feature-a', path, repo)
      await addWorktree('feature-b', elsewhere, repo)
      await rm(elsewhere, { recursive: true })
      await rm(join(path, '.git'))

      expect(await removeWorktree(path, repo, true)).toEqual({ ok: true })

      expect(git(['worktree', 'list', '--porcelain'])).toContain('feature-b')
    })

    it('removeWorktree without force leaves a worktree without its .git file alone', async () => {
      makeRepoWithCommit(repo)
      const path = worktreePath('feature-a')
      cleanupDirs.push(dirname(path))
      await addWorktree('feature-a', path, repo)
      await rm(join(path, '.git'))

      const outcome = await removeWorktree(path, repo, false)

      expect(outcome.ok).toBe(false)
      expect((await stat(path)).isDirectory()).toBe(true)
    })

    it('hasUncommittedChanges is false on a clean worktree and true once it is dirtied', async () => {
      makeRepoWithCommit(repo)
      const path = worktreePath('feature-a')
      cleanupDirs.push(dirname(path))
      await addWorktree('feature-a', path, repo)

      expect(await hasUncommittedChanges(path)).toBe(false)

      await writeFile(join(path, 'untracked.txt'), 'dirty\n')
      expect(await hasUncommittedChanges(path)).toBe(true)
    })

    it('hasUncommittedChanges does not rewrite the worktree index, where a plain status does', async () => {
      makeRepoWithCommit(repo)
      const path = worktreePath('feature-a')
      cleanupDirs.push(dirname(path))
      await addWorktree('feature-a', path, repo)
      const past = new Date(Date.now() - 60_000)
      await utimes(join(path, 'tracked.txt'), past, past)
      const index = git(['rev-parse', '--path-format=absolute', '--git-path', 'index'], path).trim()
      const before = (await stat(index)).mtimeMs

      await hasUncommittedChanges(path)
      expect((await stat(index)).mtimeMs).toBe(before)

      await runGit(['status', '--porcelain'], path)
      expect((await stat(index)).mtimeMs).not.toBe(before)
    })

    it('renameBranch renames the ref, and the worktree that had it checked out follows', async () => {
      makeRepoWithCommit(repo)
      const path = worktreePath('old-name')
      cleanupDirs.push(dirname(path))
      await addWorktree('old-name', path, repo)

      const outcome = await renameBranch('old-name', 'new-name', repo)

      expect(outcome).toEqual({ ok: true })
      expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], path).trim()).toBe('new-name')
      expect(await existingBranchNames(repo)).not.toContain('old-name')
    })

    it('renameBranch refuses a name that already names a local branch', async () => {
      makeRepoWithCommit(repo)
      git(['branch', 'other'])
      const outcome = await renameBranch('main', 'other', repo)
      expect(outcome).toEqual({ ok: false, message: 'A branch named "other" already exists.' })
    })

    it('readBranch: found, for an ordinary checked-out branch', async () => {
      makeRepoWithCommit(repo)
      const path = worktreePath('feature-a')
      cleanupDirs.push(dirname(path))
      await addWorktree('feature-a', path, repo)

      expect(await readBranch(path)).toEqual({ type: 'found', branch: 'feature-a' })
      expect(await currentBranch(path)).toBe('feature-a')
    })

    it('readBranch: absent, on a detached HEAD — git answered and had no branch to name', async () => {
      makeRepoWithCommit(repo)
      const path = worktreePath('feature-a')
      cleanupDirs.push(dirname(path))
      await addWorktree('feature-a', path, repo)
      git(['checkout', '-q', '--detach', 'HEAD'], path)

      expect(await readBranch(path)).toEqual({ type: 'absent' })
      expect(await currentBranch(path)).toBeNull()
    })

    // The third, easiest-to-drop branch: a launch failure whose directory is gone reads as `absent`,
    // not `failed` — otherwise a removed worktree pins its last-known branch forever.
    it('readBranch: absent, when the worktree directory no longer exists at all', async () => {
      makeRepoWithCommit(repo)
      const path = worktreePath('feature-a')
      cleanupDirs.push(dirname(path))
      await addWorktree('feature-a', path, repo)
      await removeWorktree(path, repo, true)

      expect(await readBranch(path)).toEqual({ type: 'absent' })
    })

    // A launch failure while the directory is still there is `failed`, not `absent`. Revoking the
    // worktree directory's own execute bit makes `git`'s `chdir` into it fail (a genuine spawn
    // failure) while `stat` on the directory itself — which only needs search permission on its
    // *parent* — still succeeds, so the "still exists" half of the rule is genuinely exercised.
    it('readBranch: failed, on a launch failure while the directory still exists', async () => {
      makeRepoWithCommit(repo)
      const path = worktreePath('feature-a')
      cleanupDirs.push(dirname(path))
      await addWorktree('feature-a', path, repo)
      await chmod(path, 0o000)

      try {
        expect(await readBranch(path)).toEqual({ type: 'failed' })
      } finally {
        await chmod(path, 0o755)
      }
    })

    it('existingWorktrees reports failure with git\'s own message rather than an empty list', async () => {
      const notARepo = await mkdtemp(join(tmpdir(), 'steward-gitworktree-notrepo-'))
      cleanupDirs.push(notARepo)

      const result = await existingWorktrees(notARepo)

      expect(result.type).toBe('unavailable')
      if (result.type === 'unavailable') expect(result.message).toContain('not a git repository')
    })

    // Run inside a linked worktree, reached through a symlink: git lists the main repo first
    // (dropped by position) and this worktree later, by its resolved path (dropped by rule 4 only
    // once the symlink is resolved). Otherwise the workspace sees itself as an openable worktree.
    it('existingWorktrees, run through a symlink into a linked worktree, excludes the main repo and itself', async () => {
      makeRepoWithCommit(repo)
      const pathA = worktreePath('feature-a')
      const pathB = worktreePath('feature-b')
      cleanupDirs.push(dirname(pathA))
      await addWorktree('feature-a', pathA, repo)
      await addWorktree('feature-b', pathB, repo)

      const link = join(tmpdir(), `steward-gitworktree-symlink-${process.pid}-${Date.now()}`)
      await symlink(pathA, link)
      cleanupDirs.push(link)

      const result = await existingWorktrees(link)

      expect(result.type).toBe('worktrees')
      if (result.type === 'worktrees') {
        const resolvedB = await realpath(pathB)
        expect(result.worktrees).toEqual([{ path: resolvedB, branch: 'feature-b' }])
      }
    })
  },
)
