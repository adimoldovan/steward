import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildCommitDiff, buildDiff } from '../../../src/main/gitDiff.ts'
import { MAX_EDITABLE_BYTES } from '../../../src/shared/fileTree.ts'
import type { GitFileStatus } from '../../../src/shared/gitStatus.ts'

const runs: Array<{ args: readonly string[]; status: number | null }> = []

vi.mock('../../../src/main/git.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/git.ts')>()
  return {
    ...actual,
    runGit: async (...args: Parameters<typeof actual.runGit>) => {
      const result = await actual.runGit(...args)
      runs.push({ args: args[0], status: result.status })
      return result
    },
  }
})

/**
 * Real-temp-repository outcome tests, one per diff case, plus binary/identical/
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
  // HEAD and the index must hold *different* content from each other (not just
  // from the worktree) — otherwise a plan that read `HEAD` instead of the index for this row's
  // original side would assert the same (wrong) text and stay green. An intermediate `git add`
  // between two `write`s gives HEAD, the index, and the worktree three distinct contents.
  it('unstaged, tracked: index vs worktree', async () => {
    await write('tracked.txt', 'baseline\nstaged\n')
    git(['add', 'tracked.txt'])
    await write('tracked.txt', 'baseline\nstaged\nworktree\n')

    const result = await buildDiff(fileStatus({ kind: 'modified' }), 'unstaged', repo)

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'index', text: 'baseline\nstaged\n' },
      modified: { title: 'worktree', text: 'baseline\nstaged\nworktree\n' },
    })
  })

  it('unstaged, deleted in worktree: index vs empty', async () => {
    await write('tracked.txt', 'baseline\nstaged\n')
    git(['add', 'tracked.txt'])
    await rm(join(repo, 'tracked.txt'))

    const result = await buildDiff(fileStatus({ kind: 'deleted' }), 'unstaged', repo)

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'index', text: 'baseline\nstaged\n' },
      modified: { title: 'worktree', text: '' },
    })
  })

  it('staged, modified: HEAD vs index', async () => {
    await write('tracked.txt', 'baseline\nstaged change\n')
    git(['add', 'tracked.txt'])

    const result = await buildDiff(fileStatus({ kind: 'modified' }), 'staged', repo)

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'HEAD', text: 'baseline\n' },
      modified: { title: 'index', text: 'baseline\nstaged change\n' },
    })
  })

  it('staged, added: empty vs index', async () => {
    await write('new.txt', 'brand new\n')
    git(['add', 'new.txt'])

    const result = await buildDiff(fileStatus({ kind: 'added', path: 'new.txt' }), 'staged', repo)

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'HEAD', text: '' },
      modified: { title: 'index', text: 'brand new\n' },
    })
  })

  it('staged, deleted: HEAD vs empty', async () => {
    git(['rm', '-q', '--cached', 'tracked.txt'])

    const result = await buildDiff(fileStatus({ kind: 'deleted' }), 'staged', repo)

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
      'staged',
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

    const result = await buildDiff(fileStatus({ kind: 'untracked', path: 'scratch.txt' }), 'unstaged', repo)

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'HEAD', text: '' },
      modified: { title: 'worktree', text: 'draft\n' },
    })
  })
})

// There is no `conflicted` case in the ported table, and treating an unmerged path like an
// ordinary unstaged file (`git show :./<path>`) always exits 128 — there is no stage-0 entry during a
// conflict — so it rendered the whole worktree file, conflict markers included, as a fresh addition.
describe('buildDiff — conflicted', () => {
  it('reads stage 2 ("ours") as the original, the worktree file (with markers) as the modified', async () => {
    const initialBranch = execFileSync('/usr/bin/git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo })
      .toString('utf8')
      .trim()
    git(['checkout', '-qb', 'theirs'])
    await write('tracked.txt', 'baseline\ntheirs-change\n')
    git(['commit', '-qam', 'theirs'])
    git(['checkout', '-q', initialBranch])
    await write('tracked.txt', 'baseline\nours-change\n')
    git(['commit', '-qam', 'ours'])
    try {
      git(['merge', 'theirs', '-q'])
    } catch {
      // Expected: this merge conflicts.
    }
    const worktreeContent = await readFile(join(repo, 'tracked.txt'), 'utf8')
    expect(worktreeContent).toContain('<<<<<<<')

    const result = await buildDiff(fileStatus({ kind: 'conflicted' }), 'unstaged', repo)

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'index', text: 'baseline\nours-change\n' },
      modified: { title: 'worktree', text: worktreeContent },
    })
  })
})

// Both kinds are valid `GitFileStatus.kind`s that `planFor` doesn't special-case.
describe('buildDiff — copied and typeChanged', () => {
  it('staged, copied: routes through the same originalPath-driven path as a rename', async () => {
    await write('copy.txt', 'baseline\ncopied-edit\n')
    git(['add', 'copy.txt'])

    const result = await buildDiff(
      fileStatus({ kind: 'copied', path: 'copy.txt', originalPath: 'tracked.txt' }),
      'staged',
      repo,
    )

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'tracked.txt', text: 'baseline\n' },
      modified: { title: 'index', text: 'baseline\ncopied-edit\n' },
    })
  })

  it('staged, typeChanged: falls through to the ordinary staged-modification path', async () => {
    await write('tracked.txt', 'baseline\nnow different\n')
    git(['add', 'tracked.txt'])

    const result = await buildDiff(fileStatus({ kind: 'typeChanged' }), 'staged', repo)

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'HEAD', text: 'baseline\n' },
      modified: { title: 'index', text: 'baseline\nnow different\n' },
    })
  })
})

describe('buildDiff — cross-cutting cases', () => {
  it('binary content on either side reports kind "binary" without reading either side', async () => {
    await write('tracked.txt', Buffer.from([0x00, 0x01, 0x02, 0x42]))

    const result = await buildDiff(fileStatus({ kind: 'modified' }), 'unstaged', repo)

    expect(result).toEqual({ kind: 'binary' })
  })

  it('both sides reading identical reports kind "empty"', async () => {
    // Constructed directly rather than via a real git status: git would never itself report a file as
    // `modified` when its content is byte-identical, so this exercises buildDiff's own comparison.
    const result = await buildDiff(fileStatus({ kind: 'modified' }), 'unstaged', repo)
    expect(result).toEqual({ kind: 'empty' })
  })

  // Only this one over-limit test runs against real git (the git-blob side and
  // the "readFile is never called" proof both move to the mock layer in `gitDiffArgv.test.ts`, where
  // a huge `Buffer.alloc` is instant instead of needing a real git commit). A `truncate`d sparse file
  // would be cheaper still, but it's all NUL bytes, which the numstat binary check short-circuits on
  // before the size check ever runs — so this writes real (non-NUL) bytes, which a plain buffer write
  // does in well under a second even at 100+ MiB.
  it('a worktree side over MAX_EDITABLE_BYTES reports kind "tooLarge"', async () => {
    await write('tracked.txt', Buffer.alloc(MAX_EDITABLE_BYTES + 1, 'a'))

    const result = await buildDiff(fileStatus({ kind: 'modified' }), 'unstaged', repo)

    expect(result).toEqual({ kind: 'tooLarge' })
  })

  // `stat`/`readFile` errors other than "missing" (ENOENT) must surface as `error`,
  // not read as an empty (deleted) side. A directory reliably throws EISDIR from `readFile` regardless
  // of which user or privilege level the test runs as, unlike a permissions-based repro (chmod is a
  // no-op for root, which CI may run as).
  it('an unreadable worktree file (not merely missing) surfaces its own error', async () => {
    await rm(join(repo, 'tracked.txt'))
    await mkdir(join(repo, 'tracked.txt'))

    const result = await buildDiff(fileStatus({ kind: 'modified' }), 'unstaged', repo)

    expect(result.kind).toBe('error')
    expect(result.kind === 'error' && result.message).toContain('Could not read diff')
  })

  it('a path beginning with "-" reads correctly (untracked, the "--" guard on the pathspec form)', async () => {
    await write('-dash.txt', 'dashed\n')

    const result = await buildDiff(fileStatus({ kind: 'untracked', path: '-dash.txt' }), 'unstaged', repo)

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'HEAD', text: '' },
      modified: { title: 'worktree', text: 'dashed\n' },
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

    const result = await buildDiff(fileStatus({ kind: 'modified', path: 'new.txt' }), 'staged', repo)

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'HEAD', text: '' },
      modified: { title: 'index', text: 'brand new\n' },
    })
  })

  // A numstat 128 (the rename row's blob-to-blob form, when the recorded
  // `originalPath` no longer resolves in HEAD — e.g. a status object gone stale between the pane's
  // read and this call) must fall through to the side reads rather than short-circuit to `error`, the
  // same as a genuinely-missing `git show` side does. `ghost.txt` never existed, so the original side
  // reads empty; `tracked.txt` is untouched in the index, so the modified side reads its real content.
  it('a stale rename numstat (128) still falls through to reading both sides', async () => {
    const result = await buildDiff(
      fileStatus({ kind: 'renamed', path: 'tracked.txt', originalPath: 'ghost.txt' }),
      'staged',
      repo,
    )

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'ghost.txt', text: '' },
      modified: { title: 'index', text: 'baseline\n' },
    })
  })

  it('a genuine git failure (not a repository) carries git\'s own message', async () => {
    const plain = await mkdtemp(join(tmpdir(), 'stewardx-gitdiff-plain-'))
    try {
      const result = await buildDiff(fileStatus({ kind: 'modified' }), 'unstaged', plain)
      expect(result.kind).toBe('error')
      expect(result.kind === 'error' && result.message.length).toBeGreaterThan(0)
    } finally {
      await rm(plain, { recursive: true, force: true })
    }
  })
})

describe('buildCommitDiff', () => {
  function hermetic(args: string[]): string {
    return execFileSync('/usr/bin/git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
      cwd: repo,
      encoding: 'utf8',
    }).trim()
  }
  async function commitAll(message: string): Promise<string> {
    hermetic(['add', '-A'])
    hermetic(['commit', '-qm', message])
    return hermetic(['rev-parse', 'HEAD'])
  }

  beforeEach(async () => {
    runs.length = 0
    await rm(repo, { recursive: true, force: true })
    repo = await mkdtemp(join(tmpdir(), 'stewardx-commitdiff-repo-'))
    hermetic(['init', '-q', '-b', 'main'])
  })

  it('modified: left is the parent text, right the commit text', async () => {
    await write('a.txt', 'one\n')
    await commitAll('first')
    await write('a.txt', 'one\ntwo\n')
    const sha = await commitAll('second')
    expect(await buildCommitDiff(sha, 'a.txt', repo)).toEqual({
      kind: 'diff',
      original: { title: `${sha.slice(0, 7)}^`, text: 'one\n' },
      modified: { title: sha.slice(0, 7), text: 'one\ntwo\n' },
    })
  })

  it('added: left is empty', async () => {
    await write('a.txt', 'one\n')
    await commitAll('first')
    await write('b.txt', 'new\n')
    const sha = await commitAll('add')
    const result = await buildCommitDiff(sha, 'b.txt', repo)
    expect(result).toMatchObject({ kind: 'diff', original: { text: '' }, modified: { text: 'new\n' } })
  })

  it('deleted: right is empty', async () => {
    await write('a.txt', 'one\n')
    await write('b.txt', 'gone\n')
    await commitAll('first')
    await rm(join(repo, 'b.txt'))
    const sha = await commitAll('del')
    const result = await buildCommitDiff(sha, 'b.txt', repo)
    expect(result).toMatchObject({ kind: 'diff', original: { text: 'gone\n' }, modified: { text: '' } })
  })

  it('rename: left text comes from the old path', async () => {
    await write('old.txt', 'a\nb\nc\nd\n')
    await commitAll('first')
    hermetic(['mv', 'old.txt', 'new.txt'])
    await write('new.txt', 'a\nb\nc\nd\ne\n')
    const sha = await commitAll('rename')
    expect(await buildCommitDiff(sha, 'new.txt', repo)).toEqual({
      kind: 'diff',
      original: { title: `${sha.slice(0, 7)}^`, text: 'a\nb\nc\nd\n' },
      modified: { title: sha.slice(0, 7), text: 'a\nb\nc\nd\ne\n' },
    })
  })

  it('root commit: left is empty', async () => {
    await write('a.txt', 'one\n')
    const sha = await commitAll('root')
    expect(await buildCommitDiff(sha, 'a.txt', repo)).toMatchObject({ kind: 'diff', original: { text: '' }, modified: { text: 'one\n' } })
  })

  it('merge commit: left is the first parent', async () => {
    await write('a.txt', 'base\n')
    await commitAll('base')
    hermetic(['checkout', '-q', '-b', 'side'])
    await write('s.txt', 'side\n')
    await commitAll('side')
    hermetic(['checkout', '-q', 'main'])
    await write('a.txt', 'main\n')
    await commitAll('main change')
    hermetic(['merge', '-q', '--no-ff', '-m', 'merge', 'side'])
    const sha = hermetic(['rev-parse', 'HEAD'])
    expect(await buildCommitDiff(sha, 's.txt', repo)).toMatchObject({ kind: 'diff', original: { text: '' }, modified: { text: 'side\n' } })
    expect(await buildCommitDiff(sha, 'a.txt', repo)).toEqual({ kind: 'empty' })
  })

  it('binary file', async () => {
    await write('a.txt', 'one\n')
    await commitAll('first')
    await write('img.bin', Buffer.from([0, 1, 2, 0, 255, 0]))
    const sha = await commitAll('bin')
    expect(await buildCommitDiff(sha, 'img.bin', repo)).toEqual({ kind: 'binary' })
  })

  it('path not in the commit is empty', async () => {
    await write('a.txt', 'one\n')
    const sha = await commitAll('first')
    expect(await buildCommitDiff(sha, 'nope.txt', repo)).toEqual({ kind: 'empty' })
  })

  it('added, deleted and root-commit files run no failing git command', async () => {
    await write('a.txt', 'one\n')
    const root = await commitAll('root')
    await write('b.txt', 'new\n')
    const added = await commitAll('add')
    await rm(join(repo, 'b.txt'))
    const deleted = await commitAll('del')
    for (const [sha, file] of [[root, 'a.txt'], [added, 'b.txt'], [deleted, 'b.txt']] as const) {
      runs.length = 0
      expect((await buildCommitDiff(sha, file, repo)).kind).toBe('diff')
      expect(runs.length).toBeGreaterThan(0)
      expect(runs.filter((r) => r.status !== 0)).toEqual([])
    }
  })

  it('a non-hash commit is an error', async () => {
    const result = await buildCommitDiff('HEAD', 'a.txt', repo)
    expect(result).toMatchObject({ kind: 'error' })
  })
})
