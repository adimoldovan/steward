import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { discard, stage, unstage } from '../../../src/main/gitWrite.ts'
import type { GitFileStatus } from '../../../src/shared/gitStatus.ts'

/**
 * Integration tests for `gitWrite.ts` — ported from `GitStageServiceTests.swift`. Each test drives a
 * real temp repository (created here, removed in `afterEach`) and asserts on `git status --porcelain`
 * afterwards, not on the argv this module built: an argv assertion only proves the flags were typed,
 * not that they do what the flags are supposed to do.
 */

let repo: string

function git(args: string[], cwd = repo): void {
  execFileSync('/usr/bin/git', args, { cwd })
}

async function write(relativePath: string, contents: string): Promise<void> {
  await writeFile(join(repo, relativePath), contents)
}

async function read(relativePath: string): Promise<string | null> {
  return readFile(join(repo, relativePath), 'utf8').catch(() => null)
}

async function exists(relativePath: string): Promise<boolean> {
  return stat(join(repo, relativePath))
    .then(() => true)
    .catch(() => false)
}

/** Trailing newline stripped only — leading status column spaces (` M`) are load-bearing. */
function status(): string {
  const out = execFileSync('/usr/bin/git', ['status', '--porcelain'], { cwd: repo })
  return out.toString('utf8').replace(/\n+$/, '')
}

function fileStatus(overrides: Partial<GitFileStatus> = {}): GitFileStatus {
  return { kind: 'modified', path: 'tracked.txt', originalPath: null, pathIsValid: true, ...overrides }
}

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'steward-gitwrite-repo-'))
  git(['init', '-q'])
  git(['config', 'user.email', 'test@example.com'])
  git(['config', 'user.name', 'Test'])
  git(['checkout', '-q', '-b', 'main'])
  await write('tracked.txt', 'baseline\n')
  git(['add', '-A'])
  git(['commit', '-qm', 'init'])
})

afterEach(async () => {
  await rm(repo, { recursive: true, force: true })
})

describe('stage', () => {
  it('adds an unstaged modification to the index', async () => {
    await write('tracked.txt', 'changed\n')

    const outcome = await stage('tracked.txt', repo)

    expect(outcome.ok).toBe(true)
    expect(status()).toBe('M  tracked.txt')
  })

  it('adds a deletion of a tracked file to the index', async () => {
    await rm(join(repo, 'tracked.txt'))

    const outcome = await stage('tracked.txt', repo)

    expect(outcome.ok).toBe(true)
    expect(status()).toBe('D  tracked.txt')
  })

  // Proves the `--` guard: without it, git would try to parse this as an option and fail.
  it('stages a path beginning with "-" as a literal pathspec', async () => {
    await write('-oddname.txt', 'new\n')

    const outcome = await stage('-oddname.txt', repo)

    expect(outcome.ok).toBe(true)
    expect(status()).toBe('A  -oddname.txt')
  })

  it('fails with a "Could not stage file" message outside a repository', async () => {
    const plain = await mkdtemp(join(tmpdir(), 'steward-gitwrite-plain-'))
    try {
      const outcome = await stage('whatever.txt', plain)
      expect(outcome.ok).toBe(false)
      expect(!outcome.ok && outcome.message).toContain('Could not stage file')
    } finally {
      await rm(plain, { recursive: true, force: true })
    }
  })
})

describe('unstage', () => {
  it('returns a staged modification to the worktree half without touching the file', async () => {
    await write('tracked.txt', 'changed\n')
    git(['add', 'tracked.txt'])

    const outcome = await unstage('tracked.txt', repo)

    expect(outcome.ok).toBe(true)
    expect(status()).toBe(' M tracked.txt')
    expect(await read('tracked.txt')).toBe('changed\n')
  })

  it('leaves a staged-added file on disk but untracked', async () => {
    await write('new.txt', 'new\n')
    git(['add', 'new.txt'])

    const outcome = await unstage('new.txt', repo)

    expect(outcome.ok).toBe(true)
    expect(status()).toBe('?? new.txt')
  })

  it('unstages a path beginning with "-" as a literal pathspec', async () => {
    await write('-oddname.txt', 'new\n')
    git(['add', '--', '-oddname.txt'])

    const outcome = await unstage('-oddname.txt', repo)

    expect(outcome.ok).toBe(true)
    expect(status()).toBe('?? -oddname.txt')
  })
})

describe('discard — unstaged', () => {
  it('restores an unstaged modification from the index', async () => {
    await write('tracked.txt', 'changed\n')

    const outcome = await discard(fileStatus({ kind: 'modified' }), false, repo)

    expect(outcome.ok).toBe(true)
    expect(status()).toBe('')
    expect(await read('tracked.txt')).toBe('baseline\n')
  })

  it('permanently deletes an untracked file with clean -f -d', async () => {
    await write('junk.txt', 'junk\n')

    const outcome = await discard(fileStatus({ kind: 'untracked', path: 'junk.txt' }), false, repo)

    expect(outcome.ok).toBe(true)
    expect(status()).toBe('')
    expect(await exists('junk.txt')).toBe(false)
  })

  it('permanently deletes an untracked directory entry, including its contents', async () => {
    await mkdir(join(repo, 'scratch'))
    await write('scratch/x.txt', 'x\n')

    const outcome = await discard(fileStatus({ kind: 'untracked', path: 'scratch/' }), false, repo)

    expect(outcome.ok).toBe(true)
    expect(status()).toBe('')
    expect(await exists('scratch')).toBe(false)
  })

  it('permanently deletes an untracked path beginning with "-"', async () => {
    await write('-oddname.txt', 'junk\n')

    const outcome = await discard(fileStatus({ kind: 'untracked', path: '-oddname.txt' }), false, repo)

    expect(outcome.ok).toBe(true)
    expect(status()).toBe('')
    expect(await exists('-oddname.txt')).toBe(false)
  })

  it('drops only the unstaged half of a doubly-modified (MM) file, keeping the staged half', async () => {
    await write('tracked.txt', 'staged\n')
    git(['add', 'tracked.txt'])
    await write('tracked.txt', 'working\n')

    const outcome = await discard(fileStatus({ kind: 'modified' }), false, repo)

    expect(outcome.ok).toBe(true)
    expect(status()).toBe('M  tracked.txt')
    expect(await read('tracked.txt')).toBe('staged\n')
  })

  it('resolves a conflicted (unmerged) file to HEAD', async () => {
    git(['checkout', '-q', '-b', 'other'])
    await write('tracked.txt', 'theirs\n')
    git(['commit', '-qam', 'theirs'])
    git(['checkout', '-q', 'main'])
    await write('tracked.txt', 'ours\n')
    git(['commit', '-qam', 'ours'])
    try {
      git(['merge', 'other'])
    } catch {
      // expected: merge conflict
    }
    expect(status()).toBe('UU tracked.txt')

    const outcome = await discard(fileStatus({ kind: 'conflicted' }), false, repo)

    expect(outcome.ok).toBe(true)
    expect(status()).not.toContain('U')
    expect(await read('tracked.txt')).toBe('ours\n')
  })

  it('resolves a conflicted path beginning with "-" to HEAD', async () => {
    await write('-oddname.txt', 'base\n')
    git(['add', '--', '-oddname.txt'])
    git(['commit', '-qm', 'odd'])
    git(['checkout', '-q', '-b', 'other'])
    await write('-oddname.txt', 'theirs\n')
    git(['commit', '-qam', 'theirs'])
    git(['checkout', '-q', 'main'])
    await write('-oddname.txt', 'ours\n')
    git(['commit', '-qam', 'ours'])
    try {
      git(['merge', 'other'])
    } catch {
      // expected: merge conflict
    }
    expect(status()).toBe('UU -oddname.txt')

    const outcome = await discard(fileStatus({ kind: 'conflicted', path: '-oddname.txt' }), false, repo)

    expect(outcome.ok).toBe(true)
    expect(status()).not.toContain('U')
    expect(await read('-oddname.txt')).toBe('ours\n')
  })

  it('restores an unstaged modification of a path beginning with "-"', async () => {
    await write('-oddname.txt', 'baseline\n')
    git(['add', '--', '-oddname.txt'])
    git(['commit', '-qm', 'odd'])
    await write('-oddname.txt', 'changed\n')

    const outcome = await discard(fileStatus({ kind: 'modified', path: '-oddname.txt' }), false, repo)

    expect(outcome.ok).toBe(true)
    expect(status()).toBe('')
    expect(await read('-oddname.txt')).toBe('baseline\n')
  })
})

describe('discard — staged', () => {
  it('restores a staged modification to HEAD, in both the index and the working tree', async () => {
    await write('tracked.txt', 'changed\n')
    git(['add', 'tracked.txt'])

    const outcome = await discard(fileStatus({ kind: 'modified' }), true, repo)

    expect(outcome.ok).toBe(true)
    expect(status()).toBe('')
    expect(await read('tracked.txt')).toBe('baseline\n')
  })

  it('unstages and deletes a staged-added file with rm -f, not restore', async () => {
    await write('new.txt', 'new\n')
    git(['add', 'new.txt'])

    const outcome = await discard(fileStatus({ kind: 'added', path: 'new.txt' }), true, repo)

    expect(outcome.ok).toBe(true)
    expect(status()).toBe('')
    expect(await exists('new.txt')).toBe(false)
  })

  it('restores a staged modification of a path beginning with "-"', async () => {
    await write('-oddname.txt', 'baseline\n')
    git(['add', '--', '-oddname.txt'])
    git(['commit', '-qm', 'odd'])
    await write('-oddname.txt', 'changed\n')
    git(['add', '--', '-oddname.txt'])

    const outcome = await discard(fileStatus({ kind: 'modified', path: '-oddname.txt' }), true, repo)

    expect(outcome.ok).toBe(true)
    expect(status()).toBe('')
    expect(await read('-oddname.txt')).toBe('baseline\n')
  })

  it('deletes a staged-added path beginning with "-"', async () => {
    await write('-oddname.txt', 'new\n')
    git(['add', '--', '-oddname.txt'])

    const outcome = await discard(fileStatus({ kind: 'added', path: '-oddname.txt' }), true, repo)

    expect(outcome.ok).toBe(true)
    expect(status()).toBe('')
    expect(await exists('-oddname.txt')).toBe(false)
  })

  it('fully reverts a staged rename — the source is restored, the destination removed', async () => {
    git(['mv', 'tracked.txt', 'renamed.txt'])

    const outcome = await discard(
      fileStatus({ kind: 'renamed', path: 'renamed.txt', originalPath: 'tracked.txt' }),
      true,
      repo,
    )

    expect(outcome.ok).toBe(true)
    expect(status()).toBe('')
    expect(await exists('tracked.txt')).toBe(true)
    expect(await exists('renamed.txt')).toBe(false)
  })

  // Pins the behaviour the confirmation copy warns about: a staged discard reverts the *whole*
  // file, dropping a separate unstaged edit along with the staged one.
  it('discarding the staged half of an MM file also drops the unstaged working-tree edit', async () => {
    await write('tracked.txt', 'staged\n')
    git(['add', 'tracked.txt'])
    await write('tracked.txt', 'working\n')

    const outcome = await discard(fileStatus({ kind: 'modified' }), true, repo)

    expect(outcome.ok).toBe(true)
    expect(status()).toBe('')
    expect(await read('tracked.txt')).toBe('baseline\n')
  })
})

describe('discard — failure', () => {
  it('fails with a "Could not discard changes" message outside a repository', async () => {
    const plain = await mkdtemp(join(tmpdir(), 'steward-gitwrite-plain-'))
    try {
      const outcome = await discard(fileStatus({ path: 'whatever.txt' }), false, plain)
      expect(outcome.ok).toBe(false)
      expect(!outcome.ok && outcome.message).toContain('Could not discard changes')
    } finally {
      await rm(plain, { recursive: true, force: true })
    }
  })
})
