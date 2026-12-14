import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runGit } from '../../../src/main/git.ts'
import { readGitStatus } from '../../../src/main/gitStatus.ts'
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

function initRepo(cwd = repo): void {
  git(['init', '--quiet'], cwd)
  git(['config', 'user.email', 'test@example.com'], cwd)
  git(['config', 'user.name', 'Test'], cwd)
}

/** A repository on `main` with `files` committed, so later changes show as diffs. */
async function committedRepo(files: string[] = ['tracked.txt']): Promise<void> {
  initRepo()
  for (const file of files) await write(file, 'baseline\n')
  git(['add', '-A'])
  git(['commit', '-qm', 'init'])
  git(['branch', '-M', 'main'])
}

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'steward-gitstatus-repo-'))
  plain = await mkdtemp(join(tmpdir(), 'steward-gitstatus-plain-'))
})

afterEach(async () => {
  await rm(repo, { recursive: true, force: true })
  await rm(plain, { recursive: true, force: true })
})

describe('readGitStatus', () => {
  // The positive control is a plain `git status` that does run the same fsmonitor command.
  it("does not run the repository's core.fsmonitor command", async () => {
    await committedRepo()
    const marker = join(plain, 'fsmonitor-ran')
    const script = join(plain, 'fsmonitor.sh')
    await writeFile(script, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 })
    git(['config', 'core.fsmonitor', script])

    await readGitStatus(repo)
    await expect(stat(marker)).rejects.toThrow()

    git(['status'])
    expect((await stat(marker)).isFile()).toBe(true)
  })

  it('reports a non-repository directory as notARepositoryStatus', async () => {
    expect(await readGitStatus(plain)).toEqual(notARepositoryStatus)
  })

  it('groups a staged-then-modified file into both staged and unstaged, plus reads the branch', async () => {
    await committedRepo()
    git(['checkout', '-q', '-b', 'feature-x'])
    await write('tracked.txt', 'staged change\n')
    git(['add', 'tracked.txt'])
    await write('tracked.txt', 'further change\n')
    await write('untracked.txt', 'new\n')

    const result = await readGitStatus(repo)

    expect(result.staged.map((s) => s.path)).toEqual(['tracked.txt'])
    expect(result.unstaged.map((s) => s.path).sort()).toEqual(['tracked.txt', 'untracked.txt'])
    expect(result.branch).toEqual({ type: 'named', name: 'feature-x' })
    expect(result.statusUnreadable).toBe(false)
  })

  it('resolves the true repo root and full repo-relative paths from a subdirectory workspace', async () => {
    await committedRepo(['tracked.txt', 'sub/existing.txt'])
    await write('sub/nested.txt', 'hi\n')

    const result = await readGitStatus(join(repo, 'sub'))

    expect(result.repositoryRoot).not.toBeNull()
    expect(result.unstaged.map((s) => s.path)).toEqual(['sub/nested.txt'])
  })

  it('re-discovers under a cached root and reports notARepositoryStatus once the repo is de-initialized', async () => {
    await committedRepo()
    const cachedRoot = (await readGitStatus(repo)).repositoryRoot
    expect(cachedRoot).not.toBeNull()
    await rm(join(repo, '.git'), { recursive: true, force: true })

    // MUTATION: trusting the cache without re-checking returns `repositoryRoot: cachedRoot,
    // statusUnreadable: true` instead.
    expect(await readGitStatus(repo, cachedRoot)).toEqual(notARepositoryStatus)
  })

  it('reports statusUnreadable (never a false-clean empty tree) when git status itself fails against a live repo', async () => {
    await committedRepo()
    await writeFile(join(repo, '.git', 'index'), 'not a valid git index')

    const result = await readGitStatus(repo)

    expect(result.repositoryRoot).not.toBeNull()
    expect(result.statusUnreadable).toBe(true)
    expect(result.staged).toEqual([])
    expect(result.unstaged).toEqual([])
  })

  it('runs the status read in the workspace root, not a supplied (possibly cached) repository root', async () => {
    initRepo(repo)
    await write('onlyInWorkspace.txt', 'a\n')
    const repoB = await mkdtemp(join(tmpdir(), 'steward-gitstatus-repob-'))
    try {
      initRepo(repoB)
      await write('onlyInKnownRoot.txt', 'b\n', repoB)

      const result = await readGitStatus(repo, repoB)

      expect(result.unstaged.map((s) => s.path)).toEqual(['onlyInWorkspace.txt'])
      expect(result.repositoryRoot).toBe(repoB)
    } finally {
      await rm(repoB, { recursive: true, force: true })
    }
  })

  // The FSEvents watcher would see an index rewrite and trigger this exact read again.
  it('does not rewrite .git/index, where a plain status in the same state does', async () => {
    await committedRepo()
    // A stale stat cache with no content change: the condition under which status refreshes the index.
    const past = new Date(Date.now() - 60_000)
    await utimes(join(repo, 'tracked.txt'), past, past)
    const indexTime = async (): Promise<number> => (await stat(join(repo, '.git', 'index'))).mtimeMs
    const before = await indexTime()

    await readGitStatus(repo)
    expect(await indexTime()).toBe(before)

    await runGit(['status', '--porcelain=v1', '-z'], repo)
    expect(await indexTime()).not.toBe(before)
  })

  it('lists each file moved into a brand-new untracked directory individually (--untracked-files=all)', async () => {
    await committedRepo(['tracked.txt', 'sub/existing.txt'])
    await mkdir(join(repo, 'moved'), { recursive: true })
    await rename(join(repo, 'tracked.txt'), join(repo, 'moved', 'tracked.txt'))
    await rename(join(repo, 'sub', 'existing.txt'), join(repo, 'moved', 'existing.txt'))

    const result = await readGitStatus(repo)

    const untracked = result.unstaged.filter((s) => s.kind === 'untracked')
    expect(untracked.map((s) => s.path).sort()).toEqual(['moved/existing.txt', 'moved/tracked.txt'])
  })

  it('reads ahead and behind as of the last fetch, and never fetches on its own', async () => {
    await committedRepo()
    const bare = await mkdtemp(join(tmpdir(), 'steward-gitstatus-bare-'))
    const otherClone = await mkdtemp(join(tmpdir(), 'steward-gitstatus-clone-'))
    try {
      git(['init', '--bare', '-q'], bare)
      git(['remote', 'add', 'origin', bare])
      git(['push', '-q', '-u', 'origin', 'main'])
      await write('tracked.txt', 'local change 1\n')
      git(['commit', '-qam', 'local 1'])
      await write('tracked.txt', 'local change 2\n')
      git(['commit', '-qam', 'local 2'])

      git(['clone', '-q', bare, otherClone], repo)
      initRepo(otherClone)
      await write('remote-only.txt', 'x\n', otherClone)
      git(['add', '-A'], otherClone)
      git(['commit', '-qm', 'remote commit'], otherClone)
      git(['push', '-q'], otherClone)

      expect(await readGitStatus(repo)).toMatchObject({ aheadCount: 2, behindCount: 0 })
      git(['fetch', '-q', 'origin'])
      expect(await readGitStatus(repo)).toMatchObject({ aheadCount: 2, behindCount: 1 })
    } finally {
      await rm(bare, { recursive: true, force: true })
      await rm(otherClone, { recursive: true, force: true })
    }
  })
})

describe('paneState', () => {
  const base: WorkspaceGitStatus = { ...notARepositoryStatus, repositoryRoot: '/repo' }
  const file = { kind: 'modified', path: 'a.txt', originalPath: null, pathIsValid: true } as const

  // `statusUnreadable` comes with empty groups, so it must be checked before `empty`.
  it.each([
    ['notARepository', { ...base, repositoryRoot: null }],
    ['statusUnreadable', { ...base, statusUnreadable: true }],
    ['empty', base],
    ['populated', { ...base, unstaged: [file] }],
  ] as const)('%s', (expected, state) => {
    expect(paneState(state)).toBe(expected)
  })
})
