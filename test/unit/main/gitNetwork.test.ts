import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fetchBranch, pullBranch, pushBranch } from '../../../src/main/gitNetwork.ts'

/**
 * Integration tests for `gitNetwork.ts`, mirroring `gitWrite.test.ts`: real temp repositories, no
 * mocking, asserted on `git`'s own state afterwards. No test reaches the real network — `origin` is
 * a second local (bare) repository, exactly as `gitStatus.test.ts`'s ahead/behind fixture does it —
 * so push and pull exercise real network-shaped code paths (`fetch`/`pull --ff-only`/`push` against
 * a genuine remote) without leaving the machine.
 */

let repo: string
let origin: string
let originalGlobal: string | undefined
let originalSystem: string | undefined

function git(args: string[], cwd = repo): void {
  execFileSync('/usr/bin/git', args, { cwd })
}

async function write(relativePath: string, contents: string, cwd = repo): Promise<void> {
  await writeFile(join(cwd, relativePath), contents)
}

function revParse(ref: string, cwd = repo): string {
  return execFileSync('/usr/bin/git', ['rev-parse', ref], { cwd }).toString('utf8').trim()
}

beforeEach(async () => {
  // Isolates every git call in this file (both this file's own `execFileSync` helper and the
  // `runGit` calls inside `fetchBranch`/`pullBranch`/`pushBranch`, which merge `process.env`) from
  // whatever's in the developer's or CI image's global/system git config — e.g. `push.default =
  // current` turns the "no upstream" push test into a false alarm (verified). It's also part of
  // "no test may reach the network": a global `url.<base>.insteadOf` could otherwise rewrite one of
  // these local paths.
  originalGlobal = process.env.GIT_CONFIG_GLOBAL
  originalSystem = process.env.GIT_CONFIG_SYSTEM
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'

  origin = await mkdtemp(join(tmpdir(), 'stewardx-gitnetwork-origin-'))
  git(['init', '--bare', '-q'], origin)

  repo = await mkdtemp(join(tmpdir(), 'stewardx-gitnetwork-repo-'))
  git(['init', '-q'], repo)
  git(['remote', 'add', 'origin', origin])
  git(['config', 'user.email', 'test@example.com'])
  git(['config', 'user.name', 'Test'])
  await write('tracked.txt', 'baseline\n')
  git(['add', '-A'])
  git(['commit', '-qm', 'init'])
  git(['branch', '-M', 'main'])
  git(['push', '-q', '-u', 'origin', 'main'])
})

afterEach(async () => {
  if (originalGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
  else process.env.GIT_CONFIG_GLOBAL = originalGlobal
  if (originalSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM
  else process.env.GIT_CONFIG_SYSTEM = originalSystem
  await rm(repo, { recursive: true, force: true })
  await rm(origin, { recursive: true, force: true })
})

/** A second clone that pushes straight to `origin`, so `repo` only ever learns about it via fetch/pull. */
async function pushFromASecondClone(contents: string): Promise<string> {
  const otherClone = await mkdtemp(join(tmpdir(), 'stewardx-gitnetwork-clone-'))
  try {
    git(['clone', '-q', origin, otherClone])
    git(['config', 'user.email', 'test@example.com'], otherClone)
    git(['config', 'user.name', 'Test'], otherClone)
    await write('tracked.txt', contents, otherClone)
    git(['commit', '-qam', 'remote commit'], otherClone)
    git(['push', '-q'], otherClone)
    return revParse('HEAD', otherClone)
  } finally {
    await rm(otherClone, { recursive: true, force: true })
  }
}

describe('fetchBranch', () => {
  it('advances the remote-tracking ref without touching the working tree', async () => {
    const remoteCommit = await pushFromASecondClone('from origin\n')
    const localBefore = revParse('HEAD')

    const outcome = await fetchBranch(repo)

    expect(outcome).toEqual({ ok: true })
    expect(revParse('origin/main')).toBe(remoteCommit)
    // MUTATION: `fetch` merging (e.g. calling `pull` instead) stays green under an assertion that
    // only checks `origin/main` — HEAD must still read the pre-fetch commit.
    expect(revParse('HEAD')).toBe(localBefore)
  })

  it('reports "could not launch git" — not a git failure — when the cwd itself does not exist', async () => {
    const outcome = await fetchBranch(join(origin, 'does-not-exist'))
    // Exact string: distinguishes a launch failure from a timeout ("… timed out.") and from a real
    // git failure ("…:\n<git's own output>"), which `startsWith('Could not fetch')` cannot.
    expect(outcome).toEqual({ ok: false, message: 'Could not fetch: could not launch git.' })
  })

  it('reports git\'s own failure text for a real, non-repository directory', async () => {
    const notARepo = await mkdtemp(join(tmpdir(), 'stewardx-gitnetwork-notarepo-'))
    try {
      const outcome = await fetchBranch(notARepo)
      expect(outcome.ok).toBe(false)
      if (!outcome.ok) {
        expect(outcome.message.startsWith('Could not fetch:\n')).toBe(true)
        expect(outcome.message).toContain('not a git repository')
      }
    } finally {
      await rm(notARepo, { recursive: true, force: true })
    }
  })
})

describe('pullBranch', () => {
  it('fast-forwards local main to match origin', async () => {
    const remoteCommit = await pushFromASecondClone('pulled content\n')

    const outcome = await pullBranch(repo)

    expect(outcome).toEqual({ ok: true })
    expect(revParse('HEAD')).toBe(remoteCommit)
    const content = execFileSync('/usr/bin/git', ['show', 'HEAD:tracked.txt'], { cwd: repo }).toString('utf8')
    expect(content).toBe('pulled content\n')
  })

  it('skips with the app-authored message on a branch with no upstream, never running git pull', async () => {
    git(['checkout', '-qb', 'topic'])
    const before = revParse('HEAD')

    const outcome = await pullBranch(repo)

    expect(outcome).toEqual({
      ok: false,
      skipped: true,
      message: 'Nothing to pull: the current branch has no upstream configured.',
    })
    // Nothing ran that could have moved HEAD.
    expect(revParse('HEAD')).toBe(before)
  })

  it('reports a real (non-app-authored) failure distinctly when a fast-forward is impossible', async () => {
    await pushFromASecondClone('remote diverges\n')
    await write('tracked.txt', 'local diverges\n')
    git(['commit', '-qam', 'local diverging commit'])

    const outcome = await pullBranch(repo)

    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.message.startsWith('Could not pull:\n')).toBe(true)
      // Distinguishes this from the no-upstream skip path, which never reaches git at all.
      expect(outcome.message).not.toContain('Nothing to pull')
      // P6-R47: `skipped` comes only from the preflight. A pull that ran and was refused is a
      // failure, and the auto-pull must light its glyph rather than read it as nothing to show.
      expect(outcome.skipped).toBeUndefined()
    }
  })
})

describe('pushBranch', () => {
  it('sends a local commit to origin', async () => {
    await write('tracked.txt', 'pushed content\n')
    git(['commit', '-qam', 'local commit'])
    const localCommit = revParse('HEAD')

    const outcome = await pushBranch(repo)

    expect(outcome).toEqual({ ok: true })
    expect(revParse('main', origin)).toBe(localCommit)
  })

  it('fails with git\'s own "no upstream" wording — never an app-authored one — for a new branch', async () => {
    git(['checkout', '-qb', 'topic2'])
    await write('tracked.txt', 'topic content\n')
    git(['commit', '-qam', 'topic commit'])

    const outcome = await pushBranch(repo)

    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.message.startsWith('Could not push:\n')).toBe(true)
      // MUTATION: adding `-u`/`--set-upstream` to the push argv would make this succeed instead.
      expect(outcome.message.toLowerCase()).toContain('upstream')
    }
  })

  it('is rejected by origin when it holds a commit this branch never fetched', async () => {
    await pushFromASecondClone('origin moved on\n')
    await write('tracked.txt', 'conflicting local commit\n')
    git(['commit', '-qam', 'local commit, origin unseen'])

    const outcome = await pushBranch(repo)

    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.message.startsWith('Could not push:\n')).toBe(true)
  })
})
