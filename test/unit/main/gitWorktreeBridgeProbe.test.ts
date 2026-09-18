import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { script } from '../../../src/shared/remoteShell.ts'
import type { Spawn } from '../../../src/main/externalApps.ts'
import {
  bridgeMissingMessage,
  bridgeProbeCommand,
  bridgeProbeResult,
  bridgeUnreachableMessage,
  notABridgePathMessage,
  remoteBridgeProbe,
  type BridgeProbeRun,
} from '../../../src/main/gitWorktree.ts'

/**
 * The remote bridge probe (f-244), ported from `GitWorktreeService.swift:76-152` and
 * `WorktreeCoordinator.swift:538-566`. `bridgeProbeCommand`, `bridgeProbeResult`, and the three
 * refusal messages are pure — no machine, no shell — so every rule is pinned with a fixture that
 * reddens when the rule is removed.
 */

describe('bridgeProbeCommand', () => {
  it('tests for the repo\'s .git, single-quoted, and echoes the two tokens on either branch', () => {
    expect(bridgeProbeCommand('/Users/adi/OrbStack/dev-vm/srv/app')).toBe(
      "if test -e '/Users/adi/OrbStack/dev-vm/srv/app/.git'; then echo steward-bridge-ok; else echo steward-bridge-absent; fi",
    )
  })

  // MUTATION: testing the bare path instead of "<path>/.git" would also pass for a half-done setup
  // (a real, empty OrbStack/<machine>/... tree with no symlink) — the whole reason this probes the
  // repo's .git rather than a directory.
  it('probes for the .git directory, not a bare directory at macPath', () => {
    expect(bridgeProbeCommand('/Users/adi/OrbStack/dev-vm')).toContain("'/Users/adi/OrbStack/dev-vm/.git'")
    expect(bridgeProbeCommand('/Users/adi/OrbStack/dev-vm')).not.toContain("'/Users/adi/OrbStack/dev-vm'; then")
  })

  // MUTATION: dropping the single-quote wrap lets a path with a space or a quote break the script
  // into extra words.
  it('single-quotes a macPath carrying a space and an apostrophe', () => {
    expect(bridgeProbeCommand("/Users/adi/OrbStack/dev vm/o'clock")).toBe(
      "if test -e '/Users/adi/OrbStack/dev vm/o'\\''clock/.git'; then echo steward-bridge-ok; else echo steward-bridge-absent; fi",
    )
  })
})

function run(status: number | null, stdout: string, stderr = ''): BridgeProbeRun {
  return { status, stdout, stderr }
}

describe('bridgeProbeResult', () => {
  it('classifies a clean ready answer', () => {
    expect(bridgeProbeResult(run(0, 'steward-bridge-ok\n'))).toEqual({ type: 'ready' })
  })

  it('classifies a clean missing answer', () => {
    expect(bridgeProbeResult(run(0, 'steward-bridge-absent\n'))).toEqual({ type: 'missing' })
  })

  // Rule 1 (survey §5 / GitWorktreeService.swift:97-101): the answer comes from stdout, never the
  // exit status. `orb` exits 1 for a machine that doesn't exist — the same 1 a false `test`
  // produces — so a status-based reading would send a user whose VM was merely renamed to go
  // create a symlink that already exists.
  // MUTATION: branching on `run.status !== 0` before reading stdout turns this into `unreachable`.
  it('reads the answer off stdout even when the exit status is non-zero', () => {
    expect(bridgeProbeResult(run(1, 'steward-bridge-ok\n'))).toEqual({ type: 'ready' })
  })

  // Rule 3 (GitWorktreeService.swift:113-118): tokens are matched against whole trimmed lines, not
  // substrings. The probe's own command line carries both tokens, so a login shell that echoes what
  // it runs (a preexec hook, a wrapper) would otherwise be read as an answer off nothing but shell
  // chatter — `ready`, the one answer that lets a broken worktree be created.
  // MUTATION: matching with `stdout.includes(token)` instead of a whole-line comparison reads this
  // echoed command line as `missing` (the refusing token happens to appear in it too).
  it('treats the echoed command line as chatter, not an answer, since it only contains the tokens as substrings', () => {
    const echoed = bridgeProbeCommand('/Users/adi/OrbStack/dev-vm/srv/app') + '\n'
    expect(bridgeProbeResult(run(0, echoed))).toEqual({ type: 'unreachable', detail: null })
  })

  // Rule 4 (GitWorktreeService.swift:118): the refusing token is checked first, so ambiguity lands
  // on the refusing side.
  // MUTATION: checking the ready token first flips this fixture's answer to `ready`.
  it('answers missing when both tokens appear on their own lines', () => {
    expect(bridgeProbeResult(run(0, 'steward-bridge-ok\nsteward-bridge-absent\n'))).toEqual({ type: 'missing' })
  })

  // A launch failure or a timeout kill both come back as `status: null` — never `.completed` in
  // Steward's terms — so no detail is attached even when stderr carries noise: naming a cause for a
  // run that never answered would be a guess.
  // MUTATION: reading stderr for a detail here even when `status` is null.
  it('never attaches a detail on a launch failure or a timeout', () => {
    expect(bridgeProbeResult(run(null, '', 'some unrelated noise\n'))).toEqual({ type: 'unreachable', detail: null })
  })

  it('attaches the first non-empty stderr line as the detail for a completed but unanswered run', () => {
    expect(bridgeProbeResult(run(0, 'unrelated chatter\n', '\n  orb: machine "dev-vm" not found\nmore output\n'))).toEqual({
      type: 'unreachable',
      detail: 'orb: machine "dev-vm" not found',
    })
  })
})

describe('the three refusal messages', () => {
  it('notABridgePathMessage names the path and points at the bridge path shape', () => {
    expect(notABridgePathMessage('api', '/code/api', 'orb -m dev-vm')).toBe(
      "Can't create a worktree of api: its path (/code/api) isn't an OrbStack bridge path, so the " +
        'worktree git creates here has no counterpart inside orb -m dev-vm. Point the workspace ' +
        "at the machine's bridge path (~/OrbStack/<machine>/…) instead.",
    )
  })

  it('bridgeMissingMessage names both setup commands', () => {
    expect(bridgeMissingMessage('api', '/Users/adi/OrbStack/dev-vm', 'orb -m dev-vm')).toBe(
      "Can't create a worktree of api: /Users/adi/OrbStack/dev-vm doesn't resolve inside orb -m dev-vm, so git's worktree links — " +
        "written with this Mac's paths — would be dead there. Run this once in the VM, then " +
        'try again:\n' +
        "sudo mkdir -p '/Users/adi/OrbStack'\n" +
        "sudo ln -sfn / '/Users/adi/OrbStack/dev-vm'",
    )
  })

  // MUTATION: interpolating either path unquoted lets a space read as two shell words, so `ln`
  // would run against the wrong target (or an extra argument) when pasted into a root shell.
  it('single-quotes both sudo paths, pinned with a bridge path that has a space in the machine name', () => {
    const message = bridgeMissingMessage('api', '/Users/adi/OrbStack/dev vm', 'orb -m dev-vm')
    expect(message).toContain("sudo mkdir -p '/Users/adi/OrbStack'")
    expect(message).toContain("sudo ln -sfn / '/Users/adi/OrbStack/dev vm'")
  })

  it('bridgeUnreachableMessage carries the detail on its own line when there is one', () => {
    expect(bridgeUnreachableMessage('api', '/Users/adi/OrbStack/dev-vm', 'orb -m dev-vm', 'orb: machine not found')).toBe(
      "Can't create a worktree of api: couldn't check whether /Users/adi/OrbStack/dev-vm resolves inside orb -m dev-vm — the machine " +
        "didn't answer. Is it running, and is the remote command on your PATH?\norb: machine not found",
    )
  })

  it('bridgeUnreachableMessage omits the trailing line when there is no detail', () => {
    expect(bridgeUnreachableMessage('api', '/Users/adi/OrbStack/dev-vm', 'orb -m dev-vm', null)).toBe(
      "Can't create a worktree of api: couldn't check whether /Users/adi/OrbStack/dev-vm resolves inside orb -m dev-vm — the machine " +
        "didn't answer. Is it running, and is the remote command on your PATH?",
    )
  })

  // A machine that's merely asleep, renamed, or gone has nothing wrong with its symlink — sending
  // the user to run `ln -sfn` at it would be fixing a thing that isn't broken, the specific failure
  // this message exists to avoid (GitWorktreeService.swift's `.unreachable` doc comment).
  // MUTATION: reusing bridgeMissingMessage's wording (or any wording naming `ln -sfn`) here.
  it('never mentions ln -sfn, unlike the missing message', () => {
    const message = bridgeUnreachableMessage('api', '/Users/adi/OrbStack/dev-vm', 'orb -m dev-vm', 'detail')
    expect(message).not.toContain('ln -sfn')
  })
})

interface FakeChild extends EventEmitter {
  readonly stdout: EventEmitter
  readonly stderr: EventEmitter
  readonly kill: ReturnType<typeof vi.fn>
}

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild
  Object.assign(child, { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() })
  return child
}

function fakeSpawn(): { spawn: Spawn; child: FakeChild; calls: Array<{ file: string; args: string[]; options: unknown }> } {
  const child = fakeChild()
  const calls: Array<{ file: string; args: string[]; options: unknown }> = []
  const spawn = ((file: string, args: readonly string[], options: unknown) => {
    calls.push({ file, args: [...args], options })
    return child as unknown as ReturnType<Spawn>
  }) as Spawn
  return { spawn, child, calls }
}

describe('remoteBridgeProbe', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  // MUTATION: passing `macPath` as the runner's `cwd` leaves this red, and would fail the launch
  // with ENOENT on a stopped machine — whose bridge path OrbStack has unmounted — before `orb` ever
  // ran, costing the refusal the far side's own explanation of why.
  it('runs the full remote script through a login-interactive shell, in the -l -i -c order, with no cwd', async () => {
    const { spawn, calls, child } = fakeSpawn()
    const macPath = '/Users/adi/OrbStack/dev-vm/srv/app'
    const remote = 'orb -m dev-vm'
    const result = remoteBridgeProbe(macPath, remote, spawn)
    // The runner takes its concurrency slot before it spawns, so the shell exists one microtask
    // after the call rather than synchronously within it.
    await Promise.resolve()
    child.stdout.emit('data', Buffer.from('steward-bridge-ok\n'))
    child.emit('close', 0)
    await expect(result).resolves.toEqual({ type: 'ready' })
    expect(calls).toEqual([
      {
        file: process.env.SHELL ?? '/bin/zsh',
        args: ['-l', '-i', '-c', script(bridgeProbeCommand(macPath), remote)],
        options: { cwd: undefined, stdio: ['ignore', 'pipe', 'pipe'] },
      },
    ])
  })

  // MUTATION: a shorter or longer timeout window, or omitting the SIGTERM kill, leaves this red —
  // either it fires before 30s or never fires (this hangs).
  it('reports unreachable and kills the shell after 30 seconds of silence', async () => {
    vi.useFakeTimers()
    const { spawn, child } = fakeSpawn()
    const result = remoteBridgeProbe('/Users/adi/OrbStack/dev-vm', 'orb -m dev-vm', spawn)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    // The shell answers neither the signal nor anything else — the shape a wedged `orb` actually
    // takes. The runner's backstop is what ends the probe.
    await vi.advanceTimersByTimeAsync(4_000)
    await expect(result).resolves.toEqual({ type: 'unreachable', detail: null })
  })
})
