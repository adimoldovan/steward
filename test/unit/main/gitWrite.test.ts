import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { discard, stage, unstage } from '../../../src/main/gitWrite.ts'
import type { GitFileStatus } from '../../../src/shared/gitStatus.ts'

/**
 * Real temp repositories, asserted on `git status --porcelain` afterwards, not on the argv this
 * module built. Every path starts with "-", so each command's `--` guard is exercised by the same
 * test that checks what the command does: without the guard git reads the path as an option.
 */

const TRACKED = '-tracked.txt'
const NEW = '-new.txt'

let repo: string

function git(args: string[]): void {
  execFileSync('/usr/bin/git', args, { cwd: repo, stdio: 'pipe' })
}

async function write(relativePath: string, contents: string): Promise<void> {
  await writeFile(join(repo, relativePath), contents)
}

async function read(relativePath: string): Promise<string | null> {
  return readFile(join(repo, relativePath), 'utf8').catch(() => null)
}

async function exists(relativePath: string): Promise<boolean> {
  return stat(join(repo, relativePath)).then(
    () => true,
    () => false,
  )
}

/** Trailing newline stripped only — leading status column spaces (` M`) are load-bearing. */
function status(): string {
  return execFileSync('/usr/bin/git', ['status', '--porcelain'], { cwd: repo }).toString('utf8').replace(/\n+$/, '')
}

function fileStatus(overrides: Partial<GitFileStatus> = {}): GitFileStatus {
  return { kind: 'modified', path: TRACKED, originalPath: null, pathIsValid: true, ...overrides }
}

async function stageEdit(staged: string, working?: string): Promise<void> {
  await write(TRACKED, staged)
  git(['add', '--', TRACKED])
  if (working !== undefined) await write(TRACKED, working)
}

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'steward-gitwrite-repo-'))
  git(['init', '-q'])
  git(['config', 'user.email', 'test@example.com'])
  git(['config', 'user.name', 'Test'])
  git(['checkout', '-q', '-b', 'main'])
  await write(TRACKED, 'baseline\n')
  git(['add', '-A'])
  git(['commit', '-qm', 'init'])
})

afterEach(async () => {
  await rm(repo, { recursive: true, force: true })
})

describe('stage', () => {
  it('adds an unstaged modification to the index', async () => {
    await write(TRACKED, 'changed\n')
    expect(await stage(TRACKED, repo)).toEqual({ ok: true })
    expect(status()).toBe(`M  ${TRACKED}`)
  })

  it('adds a deletion of a tracked file to the index', async () => {
    await rm(join(repo, TRACKED))
    expect(await stage(TRACKED, repo)).toEqual({ ok: true })
    expect(status()).toBe(`D  ${TRACKED}`)
  })
})

describe('unstage', () => {
  it('returns a staged modification to the worktree half without touching the file', async () => {
    await stageEdit('changed\n')
    expect(await unstage(TRACKED, repo)).toEqual({ ok: true })
    expect(status()).toBe(` M ${TRACKED}`)
    expect(await read(TRACKED)).toBe('changed\n')
  })

  it('leaves a staged-added file on disk but untracked', async () => {
    await write(NEW, 'new\n')
    git(['add', '--', NEW])
    expect(await unstage(NEW, repo)).toEqual({ ok: true })
    expect(status()).toBe(`?? ${NEW}`)
  })
})

describe('discard — unstaged', () => {
  it('restores an unstaged modification from the index', async () => {
    await write(TRACKED, 'changed\n')
    expect(await discard(fileStatus(), false, repo)).toEqual({ ok: true })
    expect(status()).toBe('')
    expect(await read(TRACKED)).toBe('baseline\n')
  })

  it('permanently deletes an untracked file', async () => {
    await write(NEW, 'junk\n')
    expect(await discard(fileStatus({ kind: 'untracked', path: NEW }), false, repo)).toEqual({ ok: true })
    expect(status()).toBe('')
    expect(await exists(NEW)).toBe(false)
  })

  it('permanently deletes an untracked directory entry, including its contents', async () => {
    await mkdir(join(repo, '-scratch'))
    await write('-scratch/x.txt', 'x\n')
    expect(await discard(fileStatus({ kind: 'untracked', path: '-scratch/' }), false, repo)).toEqual({ ok: true })
    expect(status()).toBe('')
    expect(await exists('-scratch')).toBe(false)
  })

  it('drops only the unstaged half of a doubly-modified (MM) file, keeping the staged half', async () => {
    await stageEdit('staged\n', 'working\n')
    expect(await discard(fileStatus(), false, repo)).toEqual({ ok: true })
    expect(status()).toBe(`M  ${TRACKED}`)
    expect(await read(TRACKED)).toBe('staged\n')
  })

  it('resolves a conflicted (unmerged) file to HEAD', async () => {
    git(['checkout', '-q', '-b', 'other'])
    await write(TRACKED, 'theirs\n')
    git(['commit', '-qam', 'theirs'])
    git(['checkout', '-q', 'main'])
    await write(TRACKED, 'ours\n')
    git(['commit', '-qam', 'ours'])
    expect(() => git(['merge', 'other'])).toThrow()
    expect(status()).toBe(`UU ${TRACKED}`)

    expect(await discard(fileStatus({ kind: 'conflicted' }), false, repo)).toEqual({ ok: true })
    expect(status()).toBe('')
    expect(await read(TRACKED)).toBe('ours\n')
  })
})

describe('discard — staged', () => {
  it('restores a staged modification to HEAD, in both the index and the working tree', async () => {
    await stageEdit('changed\n')
    expect(await discard(fileStatus(), true, repo)).toEqual({ ok: true })
    expect(status()).toBe('')
    expect(await read(TRACKED)).toBe('baseline\n')
  })

  // Pins the behaviour the confirmation copy warns about: a staged discard reverts the *whole*
  // file, dropping a separate unstaged edit along with the staged one.
  it('discarding the staged half of an MM file also drops the unstaged working-tree edit', async () => {
    await stageEdit('staged\n', 'working\n')
    expect(await discard(fileStatus(), true, repo)).toEqual({ ok: true })
    expect(status()).toBe('')
    expect(await read(TRACKED)).toBe('baseline\n')
  })

  it('unstages and deletes a staged-added file', async () => {
    await write(NEW, 'new\n')
    git(['add', '--', NEW])
    expect(await discard(fileStatus({ kind: 'added', path: NEW }), true, repo)).toEqual({ ok: true })
    expect(status()).toBe('')
    expect(await exists(NEW)).toBe(false)
  })

  it('fully reverts a staged rename — the source is restored, the destination removed', async () => {
    git(['mv', '--', TRACKED, '-renamed.txt'])
    const renamed = fileStatus({ kind: 'renamed', path: '-renamed.txt', originalPath: TRACKED })
    expect(await discard(renamed, true, repo)).toEqual({ ok: true })
    expect(status()).toBe('')
    expect(await exists(TRACKED)).toBe(true)
    expect(await exists('-renamed.txt')).toBe(false)
  })
})

describe('outside a repository', () => {
  it.each([
    ['stage', (plain: string) => stage('whatever.txt', plain), 'Could not stage file:\n'],
    ['discard', (plain: string) => discard(fileStatus({ path: 'whatever.txt' }), false, plain), 'Could not discard changes:\n'],
  ])("%s fails with its own context and git's message", async (_name, run, context) => {
    const plain = await mkdtemp(join(tmpdir(), 'steward-gitwrite-plain-'))
    try {
      const outcome = await run(plain)
      expect(outcome.ok).toBe(false)
      expect(!outcome.ok && outcome.message.startsWith(context)).toBe(true)
    } finally {
      await rm(plain, { recursive: true, force: true })
    }
  })
})
