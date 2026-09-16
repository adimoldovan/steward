import { EventEmitter } from 'node:events'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { activityLog } from '../../src/main/activityLog.ts'
import { CLI_TIMEOUT_MS, MAX_CONCURRENT_CLI_RUNS, runCli } from '../../src/main/cli.ts'
import type { Spawn } from '../../src/main/externalApps.ts'

/**
 * The shared `gh`/`fizzy` runner (`cli.ts`, port of `LoginShellCLI.swift`). Every spawn here is a
 * fake: nothing in this file starts a real shell.
 *
 * The working directory is a real, resolvable path because `activityKey` realpaths it before the
 * entry is filed — a throwaway name would land the entry under an unresolved key and make the
 * activity-log assertions below depend on that fallback.
 */
const CWD = realpathSync(tmpdir())

interface FakeChild extends EventEmitter {
  stdout: EventEmitter
  stderr: EventEmitter
  kill: ReturnType<typeof vi.fn>
}

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild
  Object.assign(child, { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() })
  return child
}

interface FakeSpawn {
  spawn: Spawn
  children: FakeChild[]
  calls: Array<{ file: string; args: string[]; options: unknown }>
}

function fakeSpawn(): FakeSpawn {
  const children: FakeChild[] = []
  const calls: Array<{ file: string; args: string[]; options: unknown }> = []
  const spawn = ((file: string, args: readonly string[], options: unknown) => {
    calls.push({ file, args: [...args], options })
    const child = fakeChild()
    children.push(child)
    return child as unknown as ReturnType<Spawn>
  }) as Spawn
  return { spawn, children, calls }
}

/** Lets the runner's own microtasks (the limiter's `await`, `activityKey`'s realpath) settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
  await new Promise((resolve) => setImmediate(resolve))
}

beforeEach(() => {
  activityLog.removeAll()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('the login shell it spawns', () => {
  // MUTATION: `-l` without `-i` passes a naive "is it a login shell?" check and still can't find a
  // `gh` defined only as a `.zshrc` alias, which is the whole reason for the interactive flag
  // (f-227). The order is pinned too: `-c` must be last, and its operand is one whole string.
  it('runs the command line through $SHELL with -l -i -c, in that order, in cwd', async () => {
    const { spawn, calls, children } = fakeSpawn()

    const result = runCli('gh issue list', CWD, { spawn })
    await settle()
    children[0]!.emit('close', 0)
    await result

    expect(calls).toEqual([
      {
        file: process.env.SHELL ?? '/bin/zsh',
        args: ['-l', '-i', '-c', 'gh issue list'],
        options: { cwd: CWD, stdio: ['ignore', 'pipe', 'pipe'] },
      },
    ])
  })

  it('falls back to /bin/zsh when $SHELL is unset', async () => {
    const shell = process.env.SHELL
    delete process.env.SHELL
    try {
      const { spawn, calls, children } = fakeSpawn()
      const result = runCli('gh api user', CWD, { spawn })
      await settle()
      children[0]!.emit('close', 0)
      await result
      expect(calls[0]!.file).toBe('/bin/zsh')
    } finally {
      if (shell !== undefined) process.env.SHELL = shell
    }
  })

  // MUTATION: quoting or re-splitting the line here would break the remote prefix, whose whole
  // point is that `<remote> sh -c '<script>'` reaches the shell as written.
  it('spawns the line exactly as given, adding no quoting of its own', async () => {
    const { spawn, calls, children } = fakeSpawn()
    const line = "orb -m dev-vm sh -c 'cd '\\''/srv/app'\\'' && exec gh pr list --head '\\''fix/a'\\'''"

    const result = runCli(line, CWD, { spawn })
    await settle()
    children[0]!.emit('close', 0)
    await result

    expect(calls[0]!.args[3]).toBe(line)
  })

  // MUTATION: a runner that inherited stdin would let a `gh` that decides to prompt hang on a
  // console that doesn't exist, instead of reading EOF and giving up.
  it('gives the child no stdin', async () => {
    const { spawn, calls, children } = fakeSpawn()
    const result = runCli('fizzy card list', CWD, { spawn })
    await settle()
    children[0]!.emit('close', 0)
    await result
    expect((calls[0]!.options as { stdio: unknown }).stdio).toEqual(['ignore', 'pipe', 'pipe'])
  })
})

describe('the result it returns', () => {
  it('keeps stdout and stderr apart and passes the exit status through', async () => {
    const { spawn, children } = fakeSpawn()

    const result = runCli('gh pr list', CWD, { spawn })
    await settle()
    const child = children[0]!
    child.stdout.emit('data', Buffer.from('[{"number":1}]'))
    child.stderr.emit('data', Buffer.from('a warning\n'))
    child.emit('close', 3)

    expect(await result).toEqual({ status: 3, stdout: '[{"number":1}]', stderr: 'a warning\n', timedOut: false })
  })

  // MUTATION: reading one stream to completion before the other deadlocks a command that floods
  // both past the pipe buffer. Interleaving the chunks here is what a flooding command looks like.
  it('drains both streams as they arrive, interleaved', async () => {
    const { spawn, children } = fakeSpawn()

    const result = runCli('gh pr list', CWD, { spawn })
    await settle()
    const child = children[0]!
    child.stdout.emit('data', Buffer.from('out1'))
    child.stderr.emit('data', Buffer.from('err1'))
    child.stdout.emit('data', Buffer.from('out2'))
    child.stderr.emit('data', Buffer.from('err2'))
    child.emit('close', 0)

    const run = await result
    expect(run.stdout).toBe('out1out2')
    expect(run.stderr).toBe('err1err2')
  })

  // MUTATION: collapsing the two no-exit-code cases into one loses the distinction every caller
  // needs — "the CLI isn't installed" and "the CLI didn't answer" are different messages.
  it('reports a launch failure as status null without timedOut', async () => {
    const { spawn, children } = fakeSpawn()

    const result = runCli('gh issue list', CWD, { spawn })
    await settle()
    children[0]!.emit('error', new Error('spawn ENOENT'))

    expect(await result).toEqual({ status: null, stdout: '', stderr: '', timedOut: false })
  })

  it('times out at 30 seconds, sends SIGTERM, and keeps what the run had already written', async () => {
    vi.useFakeTimers()
    const { spawn, children } = fakeSpawn()

    const result = runCli('gh pr list', CWD, { spawn })
    await vi.advanceTimersByTimeAsync(0)
    const child = children[0]!
    child.stdout.emit('data', Buffer.from('partial'))

    await vi.advanceTimersByTimeAsync(CLI_TIMEOUT_MS - 1)
    expect(child.kill).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')

    child.emit('close', null)
    await vi.advanceTimersByTimeAsync(0)
    expect(await result).toEqual({ status: null, stdout: 'partial', stderr: '', timedOut: true })
  })

  it('honours a caller’s own timeout', async () => {
    vi.useFakeTimers()
    const { spawn, children } = fakeSpawn()

    const result = runCli('gh pr checkout 7', CWD, { spawn, timeoutMs: 5_000 })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(children[0]!.kill).toHaveBeenCalledWith('SIGTERM')
    children[0]!.emit('close', null)
    await vi.advanceTimersByTimeAsync(0)
    expect((await result).timedOut).toBe(true)
  })

  // MUTATION: settling only on `close` hangs forever when a backgrounded grandchild keeps the pipe
  // open after the shell itself is gone — Node's `close` waits for every holder.
  it('gives up on the pipes two seconds after the child exits', async () => {
    vi.useFakeTimers()
    const { spawn, children } = fakeSpawn()

    const result = runCli('gh api user', CWD, { spawn })
    await vi.advanceTimersByTimeAsync(0)
    const child = children[0]!
    child.stdout.emit('data', Buffer.from('{"login":"me"}'))
    child.emit('exit', 0)

    await vi.advanceTimersByTimeAsync(1_999)
    let done = false
    void result.then(() => (done = true))
    await vi.advanceTimersByTimeAsync(0)
    expect(done).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toEqual({ status: 0, stdout: '{"login":"me"}', stderr: '', timedOut: false })
  })

  it('settles once when exit and close both fire', async () => {
    const { spawn, children } = fakeSpawn()

    const result = runCli('gh api user', CWD, { spawn })
    await settle()
    children[0]!.emit('exit', 0)
    children[0]!.emit('close', 0)

    expect((await result).status).toBe(0)
    expect(activityLog.entries(CWD)).toHaveLength(1)
  })
})

describe('the shared concurrency cap', () => {
  // MUTATION: dropping the limiter, or sizing it from a per-caller option, lets the first sidebar
  // scan fan every worktree's `gh` out at once — the exact saturation f-227 fixed.
  it('runs at most MAX_CONCURRENT_CLI_RUNS at a time and starts the next one as a slot frees', async () => {
    const { spawn, children } = fakeSpawn()
    const extra = MAX_CONCURRENT_CLI_RUNS + 1

    const runs = Array.from({ length: extra }, (_, i) => runCli(`gh issue list ${i}`, CWD, { spawn }))
    await settle()
    expect(children).toHaveLength(MAX_CONCURRENT_CLI_RUNS)

    children[0]!.emit('close', 0)
    await settle()
    expect(children).toHaveLength(extra)

    for (const child of children.slice(1)) child.emit('close', 0)
    await Promise.all(runs)
  })

  it('caps at four', () => {
    expect(MAX_CONCURRENT_CLI_RUNS).toBe(4)
  })

  it('times out at thirty seconds', () => {
    expect(CLI_TIMEOUT_MS).toBe(30_000)
  })
})

describe('what it records in the activity log', () => {
  // P7-R5: no credential ever reaches `gh`'s or `fizzy`'s argv, so the line is recorded whole — the
  // Activity pane shows the search query, the branch, the board id that produced a failure.
  it('records the whole command line, not a summary and not the shell argv', async () => {
    const { spawn, children } = fakeSpawn()
    const line = "gh pr list --state open --search 'review-requested:@me' --limit 100"

    const result = runCli(line, CWD, { spawn })
    await settle()
    children[0]!.emit('close', 0)
    await result

    expect(activityLog.entries(CWD).map((e) => e.command)).toEqual([line])
  })

  // MUTATION: reusing `recordGitRun` would spell `git` in front of every `gh` call.
  it('does not prefix the line with git', async () => {
    const { spawn, children } = fakeSpawn()

    const result = runCli('fizzy board show 6186238', CWD, { spawn })
    await settle()
    children[0]!.emit('close', 0)
    await result

    expect(activityLog.entries(CWD)[0]!.command).not.toContain('git')
  })

  it('files the entry under attributedTo when the caller runs below the workspace root', async () => {
    const { spawn, children } = fakeSpawn()

    const result = runCli('gh pr view 7', `${CWD}/nested`, { spawn, attributedTo: CWD })
    await settle()
    children[0]!.emit('close', 0)
    await result

    expect(activityLog.entries(CWD)).toHaveLength(1)
    expect(activityLog.entries(`${CWD}/nested`)).toHaveLength(0)
  })

  it('records a timeout as a timeout and a launch failure as a launch failure', async () => {
    vi.useFakeTimers()
    const { spawn, children } = fakeSpawn()

    const timedOut = runCli('gh pr list', CWD, { spawn })
    await vi.advanceTimersByTimeAsync(CLI_TIMEOUT_MS)
    children[0]!.emit('close', null)
    await vi.advanceTimersByTimeAsync(0)
    await timedOut

    const failed = runCli('fizzy card list', CWD, { spawn })
    await vi.advanceTimersByTimeAsync(0)
    children[1]!.emit('error', new Error('spawn ENOENT'))
    await vi.advanceTimersByTimeAsync(0)
    await failed

    expect(activityLog.entries(CWD).map((e) => e.outcome)).toEqual([{ type: 'launchFailed' }, { type: 'timedOut' }])
  })
})
