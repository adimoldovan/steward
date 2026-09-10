import { ChildProcess, execFileSync } from 'node:child_process'
import { chmod, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_TIMEOUT_MS, GitQueue, gitFailureMessage, repositoryRoot, runGit } from '../../src/main/git.ts'

let repo: string
let bare: string

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'stewardx-git-repo-'))
  execFileSync('/usr/bin/git', ['init', '--quiet'], { cwd: repo })
  execFileSync('/usr/bin/git', ['config', 'user.email', 'a@example.com'], { cwd: repo })
  execFileSync('/usr/bin/git', ['config', 'user.name', 'Test'], { cwd: repo })
  bare = await mkdtemp(join(tmpdir(), 'stewardx-git-plain-'))
})

afterEach(async () => {
  await rm(repo, { recursive: true, force: true })
  await rm(bare, { recursive: true, force: true })
})

describe('repositoryRoot', () => {
  it('returns the trimmed toplevel for a real repository', async () => {
    const root = await repositoryRoot(repo)
    // macOS resolves `/tmp` through `/private/tmp`; git reports the real path.
    expect(root).not.toBeNull()
    expect(root?.endsWith(repo.replace(/^\/tmp/, '/private/tmp'))).toBe(true)
  })

  it('returns null for a directory that is not a repository', async () => {
    expect(await repositoryRoot(bare)).toBeNull()
  })

  it('returns null when the process cannot even launch', async () => {
    const gone = join(bare, 'does-not-exist')
    expect(await repositoryRoot(gone)).toBeNull()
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

  it('carries git\'s own stderr on a non-zero exit', async () => {
    const result = await runGit(['show', 'not-a-real-ref'], repo)
    expect(result.status).not.toBe(0)
    expect(result.status).not.toBeNull()
    expect(result.timedOut).toBe(false)
    expect(result.stderr.toString('utf8')).toContain('not-a-real-ref')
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
    const fakeBinDir = await mkdtemp(join(tmpdir(), 'stewardx-git-fakebin-'))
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

  it('fires the timeout and reports it distinctly from a non-zero exit', async () => {
    const result = await runGit(['status'], repo, { timeoutMs: 1 })
    expect(result.timedOut).toBe(true)
    expect(result.status).toBeNull()
  })

  it('kills the process with SIGTERM on timeout', async () => {
    const killSpy = vi.spyOn(ChildProcess.prototype, 'kill')
    try {
      await runGit(['status'], repo, { timeoutMs: 1 })
      expect(killSpy).toHaveBeenCalledWith('SIGTERM')
    } finally {
      killSpy.mockRestore()
    }
  })

  it('defaults to a generous timeout for a read that does not opt in', async () => {
    const start = Date.now()
    const result = await runGit(['status'], repo)
    expect(result.timedOut).toBe(false)
    expect(Date.now() - start).toBeLessThan(DEFAULT_TIMEOUT_MS)
  })
})

describe('gitFailureMessage', () => {
  it('is null on success', async () => {
    const result = await runGit(['status'], repo)
    expect(gitFailureMessage(result, 'Refresh')).toBeNull()
  })

  it('reads "<context>: could not launch git." on a launch failure', async () => {
    const result = await runGit(['status'], join(bare, 'does-not-exist'))
    expect(gitFailureMessage(result, 'Refresh')).toBe('Refresh: could not launch git.')
  })

  it('reads "<context>:\\n<git\'s own output>" on a non-zero exit', async () => {
    const result = await runGit(['show', 'not-a-real-ref'], repo)
    const message = gitFailureMessage(result, 'Show')
    expect(message?.startsWith('Show:\n')).toBe(true)
    expect(message).toContain('not-a-real-ref')
  })

  it('falls back to the exit status when git said nothing', async () => {
    const result = { status: 7, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false }
    expect(gitFailureMessage(result, 'Stage')).toBe('Stage:\ngit exited with status 7.')
  })

  it('reports a timeout distinctly, even though status is also null', () => {
    const result = { status: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: true }
    expect(gitFailureMessage(result, 'Push')).toBe('Push: timed out.')
  })
})

describe('GitQueue', () => {
  it('runs enqueued tasks one at a time, never overlapping', async () => {
    const queue = new GitQueue()
    let active = 0
    let maxActive = 0
    const order: number[] = []

    async function task(id: number): Promise<void> {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 10))
      active -= 1
      order.push(id)
    }

    // MUTATION: a `run` that fires `task()` immediately instead of chaining onto `this.tail` would
    // let all three run concurrently — `maxActive` would read 3, not 1 — even though `order` could
    // still come out sorted by the shared 10ms delay.
    await Promise.all([queue.run(() => task(1)), queue.run(() => task(2)), queue.run(() => task(3))])

    expect(maxActive).toBe(1)
    expect(order).toEqual([1, 2, 3])
  })

  it('keeps the queue moving after a task rejects, rather than jamming forever', async () => {
    const queue = new GitQueue()
    const order: string[] = []

    const first = queue.run(async () => {
      order.push('first')
      throw new Error('boom')
    })
    const second = queue.run(async () => {
      order.push('second')
    })

    await expect(first).rejects.toThrow('boom')
    await second
    expect(order).toEqual(['first', 'second'])
  })

  it('resolves each caller with its own task result, not the previous task\'s', async () => {
    const queue = new GitQueue()
    const a = queue.run(() => Promise.resolve('a-result'))
    const b = queue.run(() => Promise.resolve('b-result'))
    expect(await a).toBe('a-result')
    expect(await b).toBe('b-result')
  })
})
