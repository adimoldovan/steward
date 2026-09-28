import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitResult } from '../../../src/main/git.ts'

/**
 * The committed-files cache's eviction, which a real repository cannot drive: a `merge-base` that
 * fails for a reason other than "no common history" has to be injected. Everything else is real git.
 */
const injected = vi.hoisted(() => ({
  failNextMergeBase: null as null | Promise<void>,
  diffs: 0,
}))

vi.mock('../../../src/main/git.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/git.ts')>()
  return {
    ...actual,
    runGit: async (...args: Parameters<typeof actual.runGit>): Promise<GitResult> => {
      const [argv] = args
      if (argv[0] === 'merge-base' && injected.failNextMergeBase !== null) {
        const gate = injected.failNextMergeBase
        injected.failNextMergeBase = null
        await gate
        return { status: 128, stdout: Buffer.alloc(0), stderr: Buffer.from('fatal: injected'), timedOut: false }
      }
      if (argv.includes('--name-status')) injected.diffs += 1
      return actual.runGit(...args)
    },
  }
})

const { readGitStatus } = await import('../../../src/main/gitStatus.ts')

let repo: string

function git(...args: string[]): void {
  execFileSync('/usr/bin/git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo })
}

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'stewardx-committed-cache-'))
  git('init', '-q')
  await writeFile(join(repo, 'a.txt'), 'a\n')
  git('add', '-A')
  git('commit', '-qm', 'init')
  git('checkout', '-q', '-b', 'feature')
  await writeFile(join(repo, 'b.txt'), 'b\n')
  git('add', '-A')
  git('commit', '-qm', 'feature')
  injected.failNextMergeBase = null
  injected.diffs = 0
})

afterEach(async () => {
  await rm(repo, { recursive: true, force: true })
})

describe('the committed-files cache', () => {
  // MUTATION: keeping every failure (`keep: true`) leaves the section empty until the next commit.
  it('forgets a failure other than "no common history", so the next read tries again', async () => {
    injected.failNextMergeBase = Promise.resolve()
    expect((await readGitStatus(repo)).committed).toEqual([])

    expect((await readGitStatus(repo)).committed.map((file) => file.path)).toEqual(['b.txt'])
  })

  // MUTATION: evicting without checking the entry is still this promise's throws away the newer answer.
  it('does not let an older read’s failure evict the answer a newer read stored', async () => {
    let release!: () => void
    injected.failNextMergeBase = new Promise((resolve) => {
      release = resolve
    })
    const older = readGitStatus(repo)
    await vi.waitFor(() => expect(injected.failNextMergeBase).toBeNull(), { timeout: 10_000 })

    git('commit', '-q', '--allow-empty', '-m', 'moves HEAD, so the key changes')
    expect((await readGitStatus(repo)).committed.map((file) => file.path)).toEqual(['b.txt'])
    release()
    expect((await older).committed).toEqual([])
    const diffsSoFar = injected.diffs

    expect((await readGitStatus(repo)).committed.map((file) => file.path)).toEqual(['b.txt'])
    expect(injected.diffs).toBe(diffsSoFar)
  })
})
