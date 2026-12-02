import { execFileSync } from 'node:child_process'
import { chmod, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { activityKey } from '../../../src/main/activityLog.ts'
import { freshActivityLog, recordedRuns } from '../helpers/activity.ts'
import { attributedToOptions, gitFailureMessage, repositoryRoot, runGit, type GitResult } from '../../../src/main/git.ts'

/**
 * A git command that cannot finish first. `runGit(['status'], …, { timeoutMs: 1 })` was a race:
 * one millisecond is a single timer tick, and a `close` already queued ahead of it settles the
 * call with an exit code instead of a timeout — which it did, repeatedly, on Linux. The alias
 * cannot finish sooner than 300 ms, so the timer wins unless the event loop stalls for that long.
 *
 * Kept short because it is also suite time, on one platform. git itself dies on the `SIGTERM` in
 * about two milliseconds; when the signal arrives after it has forked the `sleep`, that child
 * inherits its stdout and `close` waits on the pipe rather than on git. On Linux that is most
 * runs, so the test costs the whole sleep there. On a Mac the signal beats the fork and it costs
 * about 35 ms.
 */
const STALL = ['-c', 'alias.stall=!sleep 0.3', 'stall']

let repo: string
let bare: string

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'steward-git-repo-'))
  execFileSync('/usr/bin/git', ['init', '--quiet'], { cwd: repo })
  execFileSync('/usr/bin/git', ['config', 'user.email', 'a@example.com'], { cwd: repo })
  execFileSync('/usr/bin/git', ['config', 'user.name', 'Test'], { cwd: repo })
  bare = await mkdtemp(join(tmpdir(), 'steward-git-plain-'))
  freshActivityLog()
})

afterEach(async () => {
  await rm(repo, { recursive: true, force: true })
  await rm(bare, { recursive: true, force: true })
})

describe('repositoryRoot', () => {
  it('returns the trimmed toplevel for a real repository', async () => {
    // git reports the real path, and `tmpdir()` is a symlink on macOS (`/var` → `/private/var`).
    // Resolving it here rather than rewriting a `/tmp` prefix: on Linux `tmpdir()` *is* `/tmp`, so
    // a rewrite turns a path git will never report into the thing the assertion demands.
    expect(await repositoryRoot(repo)).toBe(await realpath(repo))
  })

  it('returns null for a directory that is not a repository', async () => {
    expect(await repositoryRoot(bare)).toBeNull()
  })
})

describe('runGit', () => {
  it('passes a path beginning with "-" through as a literal argument, never a shell-parsed one', async () => {
    const weird = '-rf-$(touch pwned)'
    await writeFile(join(repo, weird), 'x')

    const add = await runGit(['add', '--', weird], repo)
    expect(add.status).toBe(0)

    const status = await runGit(['status', '--porcelain=v1', '-z'], repo)
    const lines = status.stdout.toString('utf8').split('\0').filter((line) => line.length > 0)
    expect(lines).toEqual([`A  ${weird}`])

    // A shell would have command-substituted `$(touch pwned)` into a real file next to it.
    const pwned = await stat(join(repo, 'pwned')).catch(() => null)
    expect(pwned).toBeNull()
  })

  it('returns stdout as a Buffer, not a string, byte-exact for a binary blob', async () => {
    const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a])
    await writeFile(join(repo, 'blob.bin'), binary)
    await runGit(['add', '--', 'blob.bin'], repo)
    const hash = await runGit(['hash-object', '--', 'blob.bin'], repo)
    const objectId = hash.stdout.toString('utf8').trim()

    const show = await runGit(['cat-file', 'blob', objectId], repo)
    expect(Buffer.isBuffer(show.stdout)).toBe(true)
    expect(show.stdout).toEqual(binary)
  })

  it('layers the env overlay onto process.env rather than replacing it', async () => {
    // `git var GIT_AUTHOR_IDENT` resolves name and email independently, env over config, so it can
    // show — from the child's own answer, not this process's `process.env` — that an inherited
    // variable and an overlay variable both reached it. A replace would drop the inherited name back
    // to the repo's config identity ('Test'); an overlay-only merge would never see it either.
    const originalAuthorName = process.env.GIT_AUTHOR_NAME
    process.env.GIT_AUTHOR_NAME = 'Inherited Author'
    try {
      const result = await runGit(['var', 'GIT_AUTHOR_IDENT'], repo, { env: { GIT_AUTHOR_EMAIL: 'overlay@example.com' } })
      expect(result.status).toBe(0)
      const ident = result.stdout.toString('utf8')
      expect(ident).toContain('Inherited Author')
      expect(ident).toContain('overlay@example.com')
    } finally {
      if (originalAuthorName === undefined) delete process.env.GIT_AUTHOR_NAME
      else process.env.GIT_AUTHOR_NAME = originalAuthorName
    }
  })

  it('uses the absolute /usr/bin/git path, never a PATH lookup', async () => {
    const fakeBinDir = await mkdtemp(join(tmpdir(), 'steward-git-fakebin-'))
    try {
      const fakeGit = join(fakeBinDir, 'git')
      await writeFile(fakeGit, '#!/bin/sh\necho FAKE_GIT_MARKER\nexit 0\n')
      await chmod(fakeGit, 0o755)

      // A bare `'git'` executable name would resolve this fake first; the absolute path never looks
      // at PATH for the executable itself, only for helpers git spawns from inside a real run.
      const result = await runGit(['rev-parse', '--show-toplevel'], repo, {
        env: { PATH: `${fakeBinDir}:${process.env.PATH ?? ''}` },
      })
      expect(result.status).toBe(0)
      expect(result.stdout.toString('utf8')).not.toContain('FAKE_GIT_MARKER')
    } finally {
      await rm(fakeBinDir, { recursive: true, force: true })
    }
  })

  it('a timeout is reported, and logged, distinctly from an exit', async () => {
    const result = await runGit(STALL, repo, { timeoutMs: 1 })
    expect(result).toMatchObject({ status: null, timedOut: true })
    expect(gitFailureMessage(result, 'Push')).toBe('Push: timed out.')
    const [recorded] = await recordedRuns(await activityKey(repo))
    expect(recorded?.outcome).toEqual({ type: 'timedOut' })
  })

  it('a launch failure is reported, and logged, as one', async () => {
    const gone = join(bare, 'does-not-exist')
    const result = await runGit(['status'], gone)
    expect(result).toMatchObject({ status: null, timedOut: false })
    expect(gitFailureMessage(result, 'Refresh')).toBe('Refresh: could not launch git.')
    const [recorded] = await recordedRuns(await activityKey(gone))
    expect(recorded?.outcome).toEqual({ type: 'launchFailed' })
  })

  it("a non-zero exit carries git's own stderr into the failure message", async () => {
    const result = await runGit(['show', 'not-a-real-ref'], repo)
    const message = gitFailureMessage(result, 'Show')
    expect(message?.startsWith('Show:\n')).toBe(true)
    expect(message).toContain('not-a-real-ref')
  })

  it('logs each run under cwd, or under `attributedTo` when given one', async () => {
    await runGit(['status'], repo)
    await runGit(['log'], repo, { attributedTo: '/somewhere/else' })
    const underRepo = await recordedRuns(await activityKey(repo))
    expect(underRepo.map((r) => [r.command, r.outcome])).toEqual([['git status', { type: 'exited', code: 0 }]])
    const [elsewhere] = await recordedRuns(await activityKey('/somewhere/else'))
    expect(elsewhere?.command).toBe('git log')
  })
})

describe('gitFailureMessage', () => {
  const result = (status: number | null, stdout = '', stderr = '', timedOut = false): GitResult => ({
    status,
    stdout: Buffer.from(stdout),
    stderr: Buffer.from(stderr),
    timedOut,
  })

  it.each([
    ['null on success', result(0, 'noise'), null],
    ['git exit status when git said nothing', result(7), 'Stage:\ngit exited with status 7.'],
    ['both streams, since a diagnosis can land on either', result(1, 'out\n', 'err\n'), 'Stage:\nout\nerr'],
  ])('%s', (_name, input, expected) => {
    expect(gitFailureMessage(input, 'Stage')).toBe(expected)
  })
})

describe('attributedToOptions', () => {
  it('is undefined at the repository root, and names a nested workspace root', () => {
    expect(attributedToOptions('/repo', '/repo')).toBeUndefined()
    expect(attributedToOptions('/repo', '/repo/nested')).toEqual({ attributedTo: '/repo/nested' })
  })
})
