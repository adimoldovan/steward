import { execFileSync } from 'node:child_process'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildDiff } from '../../src/main/gitDiff.ts'
import { MAX_EDITABLE_BYTES } from '../../src/shared/fileTree.ts'
import type { GitFileStatus } from '../../src/shared/gitStatus.ts'

/**
 * Real-temp-repository outcome tests, one per row of Ruling P4-R1's table, plus binary/identical/
 * too-large/dash-path. `gitDiffArgv.test.ts` is the layer that pins the exact argv; this layer proves
 * the argv actually reads the right bytes.
 */

let repo: string

function git(args: string[], cwd = repo): void {
  execFileSync('/usr/bin/git', args, { cwd })
}

async function write(relativePath: string, contents: string | Buffer): Promise<void> {
  await writeFile(join(repo, relativePath), contents)
}

function fileStatus(overrides: Partial<GitFileStatus> = {}): GitFileStatus {
  return { kind: 'modified', path: 'tracked.txt', originalPath: null, pathIsValid: true, ...overrides }
}

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'stewardx-gitdiff-repo-'))
  git(['init', '-q'])
  git(['config', 'user.email', 'test@example.com'])
  git(['config', 'user.name', 'Test'])
  await write('tracked.txt', 'baseline\n')
  git(['add', '-A'])
  git(['commit', '-qm', 'init'])
})

afterEach(async () => {
  await rm(repo, { recursive: true, force: true })
})

describe('buildDiff — table rows', () => {
  it('unstaged, tracked: index vs worktree', async () => {
    await write('tracked.txt', 'baseline\nchanged\n')

    const result = await buildDiff(fileStatus({ kind: 'modified' }), false, repo)

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'index', text: 'baseline\n' },
      modified: { title: 'worktree', text: 'baseline\nchanged\n' },
    })
  })

  it('unstaged, deleted in worktree: index vs empty', async () => {
    await rm(join(repo, 'tracked.txt'))

    const result = await buildDiff(fileStatus({ kind: 'deleted' }), false, repo)

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'index', text: 'baseline\n' },
      modified: { title: 'worktree', text: '' },
    })
  })

  it('staged, modified: HEAD vs index', async () => {
    await write('tracked.txt', 'baseline\nstaged change\n')
    git(['add', 'tracked.txt'])

    const result = await buildDiff(fileStatus({ kind: 'modified' }), true, repo)

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'HEAD', text: 'baseline\n' },
      modified: { title: 'index', text: 'baseline\nstaged change\n' },
    })
  })

  it('staged, added: empty vs index', async () => {
    await write('new.txt', 'brand new\n')
    git(['add', 'new.txt'])

    const result = await buildDiff(fileStatus({ kind: 'added', path: 'new.txt' }), true, repo)

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'HEAD', text: '' },
      modified: { title: 'index', text: 'brand new\n' },
    })
  })

  it('staged, deleted: HEAD vs empty', async () => {
    git(['rm', '-q', '--cached', 'tracked.txt'])

    const result = await buildDiff(fileStatus({ kind: 'deleted' }), true, repo)

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'HEAD', text: 'baseline\n' },
      modified: { title: 'index', text: '' },
    })
  })

  it('staged, renamed: HEAD:./<originalPath> vs index:./<path>, original path on the HEAD side', async () => {
    git(['mv', 'tracked.txt', 'renamed.txt'])
    await write('renamed.txt', 'baseline\nedited after rename\n')
    git(['add', 'renamed.txt'])

    const result = await buildDiff(
      fileStatus({ kind: 'renamed', path: 'renamed.txt', originalPath: 'tracked.txt' }),
      true,
      repo,
    )

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'tracked.txt', text: 'baseline\n' },
      modified: { title: 'index', text: 'baseline\nedited after rename\n' },
    })
  })

  it('untracked: empty vs worktree', async () => {
    await write('scratch.txt', 'draft\n')

    const result = await buildDiff(fileStatus({ kind: 'untracked', path: 'scratch.txt' }), false, repo)

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'HEAD', text: '' },
      modified: { title: 'worktree', text: 'draft\n' },
    })
  })
})

describe('buildDiff — cross-cutting cases', () => {
  it('binary content on either side reports kind "binary" without reading either side', async () => {
    await write('tracked.txt', Buffer.from([0x00, 0x01, 0x02, 0x42]))

    const result = await buildDiff(fileStatus({ kind: 'modified' }), false, repo)

    expect(result).toEqual({ kind: 'binary' })
  })

  it('both sides reading identical reports kind "empty"', async () => {
    // Constructed directly rather than via a real git status: git would never itself report a file as
    // `modified` when its content is byte-identical, so this exercises buildDiff's own comparison.
    const result = await buildDiff(fileStatus({ kind: 'modified' }), false, repo)
    expect(result).toEqual({ kind: 'empty' })
  })

  it('a worktree side over MAX_EDITABLE_BYTES reports kind "tooLarge"', async () => {
    await write('tracked.txt', Buffer.alloc(MAX_EDITABLE_BYTES + 1, 'a'))

    const result = await buildDiff(fileStatus({ kind: 'modified' }), false, repo)

    expect(result).toEqual({ kind: 'tooLarge' })
  }, 20_000)

  it('a git-blob side over MAX_EDITABLE_BYTES reports kind "tooLarge"', async () => {
    await write('tracked.txt', Buffer.alloc(MAX_EDITABLE_BYTES + 1, 'a'))
    git(['add', 'tracked.txt'])
    git(['commit', '-qm', 'huge'])
    git(['rm', '-q', '--cached', 'tracked.txt'])

    const result = await buildDiff(fileStatus({ kind: 'deleted' }), true, repo)

    expect(result).toEqual({ kind: 'tooLarge' })
  }, 20_000)

  it('a path beginning with "-" reads correctly (untracked)', async () => {
    await write('-dash.txt', 'dashed\n')

    const result = await buildDiff(fileStatus({ kind: 'untracked', path: '-dash.txt' }), false, repo)

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'HEAD', text: '' },
      modified: { title: 'worktree', text: 'dashed\n' },
    })
  })

  it('a path beginning with "-" reads correctly (staged rename)', async () => {
    // `git mv`'s own arg parsing (not the code under test) balks at a destination starting with
    // "-", so the rename is done as a plain filesystem move + `git add -A` instead.
    await rename(join(repo, 'tracked.txt'), join(repo, '-renamed.txt'))
    await write('-renamed.txt', 'baseline\nedited\n')
    git(['add', '-A'])

    const result = await buildDiff(
      fileStatus({ kind: 'renamed', path: '-renamed.txt', originalPath: 'tracked.txt' }),
      true,
      repo,
    )

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'tracked.txt', text: 'baseline\n' },
      modified: { title: 'index', text: 'baseline\nedited\n' },
    })
  })

  // Every `planFor` branch that already knows a side has nothing (`added`'s HEAD side,
  // `deleted`'s far side, ...) skips the git call entirely rather than relying on this fallback —
  // see `gitDiffArgv.test.ts`'s note on its first, vacuous draft of the mocked equivalent. So this
  // is exercised for real here: a status object that (as a stale read racing a concurrent `git rm
  // --cached` would) claims `modified`/staged for a path with no HEAD entry, forcing a genuine
  // `git show HEAD:./<path>` that really does exit 128.
  it('a genuinely missing git-show side (real exit 128) reads as empty, not an error', async () => {
    await write('new.txt', 'brand new\n')
    git(['add', 'new.txt'])

    const result = await buildDiff(fileStatus({ kind: 'modified', path: 'new.txt' }), true, repo)

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'HEAD', text: '' },
      modified: { title: 'index', text: 'brand new\n' },
    })
  })

  it('a genuine git failure (not a repository) carries git\'s own message', async () => {
    const plain = await mkdtemp(join(tmpdir(), 'stewardx-gitdiff-plain-'))
    try {
      const result = await buildDiff(fileStatus({ kind: 'modified' }), false, plain)
      expect(result.kind).toBe('error')
      expect(result.kind === 'error' && result.message.length).toBeGreaterThan(0)
    } finally {
      await rm(plain, { recursive: true, force: true })
    }
  })
})
