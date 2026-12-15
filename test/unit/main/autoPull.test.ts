import { describe, expect, it } from 'vitest'
import { AutoPullCoordinator } from '../../../src/main/autoPull.ts'
import type { AutoPullStatusMap } from '../../../src/shared/autoPull.ts'
import type { GitNetworkOutcome } from '../../../src/shared/gitNetwork.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import { workspace as makeWorkspace } from '../helpers/workspace.ts'

/**
 * `autoPull.ts`'s policy, with the pull, the workspace lookup, the git-repository predicate and the
 * clock all faked — no git, no timers. Each eligibility clause gets a test of its own, so a mutation
 * of any single one reddens a test named for it rather than hiding behind a neighbour.
 */

const INTERVAL = 60_000

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return makeWorkspace({ id: 'w1', name: 'steward', path: '~/code/steward', ...overrides })
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

interface Harness {
  readonly coordinator: AutoPullCoordinator
  /** The repo path of every pull the policy started, in order. */
  readonly pulls: string[]
  /** Every published status map, in order — the wire payload `ipc.ts` broadcasts. */
  readonly pushes: AutoPullStatusMap[]
  /** The git-repository predicate's answer, mutable so a test can make a folder become a repo. */
  readonly repoIDs: string[]
  /** Calls to the workspace lookup, so a test can prove the throttle pre-check skips the config read. */
  workspaceCalls: number
  nudges: number
  now: number
  /** The outcome an unheld pull resolves with. */
  outcome: GitNetworkOutcome
  /** While true, a pull hangs until `settle` is called — a slow fetch, without a timer. */
  hold: boolean
  settle: (outcome: GitNetworkOutcome) => Promise<void>
}

function harness(
  options: { workspaces?: Workspace[]; gitRepoIDs?: string[]; minIntervalMs?: number; defaultClaudeCommand?: string; overlapping?: string[] } = {},
): Harness {
  const workspaces = options.workspaces ?? [workspace()]
  const repoIDs = [...(options.gitRepoIDs ?? ['w1'])]
  let release: ((outcome: GitNetworkOutcome) => void) | null = null
  const state: Harness = {
    coordinator: null as unknown as AutoPullCoordinator,
    pulls: [],
    repoIDs: repoIDs,
    pushes: [],
    workspaceCalls: 0,
    nudges: 0,
    now: 0,
    outcome: { ok: true },
    hold: false,
    settle: async (outcome) => {
      release?.(outcome)
      release = null
      await tick()
    },
  }
  const coordinator = new AutoPullCoordinator(
    {
      home: '/Users/test',
      workspaces: () => {
        state.workspaceCalls += 1
        return Promise.resolve(workspaces)
      },
      gitRepoIDs: () => Promise.resolve([...repoIDs]),
      defaultClaudeCommand: () => options.defaultClaudeCommand ?? 'claude',
      // Only the folders a test names overlap, so the parent and worktree rows below rest on the ids alone.
      overlapsRepository: (_repo, paths) => Promise.resolve(paths.some((path) => options.overlapping?.includes(path))),
      pull: (repo) => {
        state.pulls.push(repo)
        if (!state.hold) return Promise.resolve(state.outcome)
        return new Promise<GitNetworkOutcome>((resolve) => {
          release = resolve
        })
      },
      onDidPull: () => {
        state.nudges += 1
      },
    },
    options.minIntervalMs ?? INTERVAL,
    () => state.now,
  )
  coordinator.onChange(() => state.pushes.push(coordinator.statuses))
  return Object.assign(state, { coordinator })
}

describe('eligibility', () => {
  it('pulls an eligible workspace, at its expanded path', async () => {
    const h = harness()

    await h.coordinator.activate('w1')

    expect(h.pulls).toEqual(['/Users/test/code/steward'])
  })

  // Remote: a Mac-side pull with the Mac's credentials against the VM's repo — a deliberate limit in docs/implementation-notes.md.
  it.each<[string, Parameters<typeof harness>[0], string]>([
    ['a workspace whose auto-pull setting is off', { workspaces: [workspace({ autoPullOnActivate: false })] }, 'w1'],
    ['a remote workspace', { workspaces: [workspace({ remoteCommand: 'orb -m dev-vm' })] }, 'w1'],
    ['a workspace whose Claude command is wrapped', { workspaces: [workspace({ claudeCommand: 'sv claude' })] }, 'w1'],
    ['a workspace whose own command is plain while the default is wrapped', { workspaces: [workspace({ claudeCommand: 'claude' })], defaultClaudeCommand: 'sv claude' }, 'w1'],
    ['a wrapper that names Claude by path', { workspaces: [workspace({ claudeCommand: 'sv /opt/homebrew/bin/claude' })] }, 'w1'],
    ['a parent whose worktree runs a wrapped Claude command', { workspaces: [workspace({ claudeCommand: 'claude' }), workspace({ id: 'c', parentID: 'w1', claudeCommand: 'sv claude' })] }, 'w1'],
    ['a worktree whose sibling runs a wrapped Claude command', { workspaces: [workspace({ parentID: 'p' }), workspace({ id: 'p' }), workspace({ id: 's', parentID: 'p', claudeCommand: 'sv claude' })] }, 'w1'],
    [
      'a workspace whose repository overlaps another workspace with a wrapped command',
      {
        workspaces: [workspace(), workspace({ id: 'o', path: '~/code/other', claudeCommand: 'sv claude' })],
        overlapping: ['/Users/test/code/other'],
      },
      'w1',
    ],
    [
      "a workspace whose repository overlaps the parent of a wrapped worktree",
      {
        workspaces: [
          workspace(),
          workspace({ id: 'o', path: '~/code/other' }),
          workspace({ id: 'c', parentID: 'o', path: '~/code/gone', claudeCommand: 'sv claude' }),
        ],
        overlapping: ['/Users/test/code/other'],
      },
      'w1',
    ],
    [
      'a workspace whose repository overlaps a remote workspace',
      {
        workspaces: [workspace(), workspace({ id: 'o', path: '~/OrbStack/dev-vm/srv/other', remoteCommand: 'orb -m dev-vm' })],
        overlapping: ['/Users/test/OrbStack/dev-vm/srv/other'],
      },
      'w1',
    ],
    ['a worktree whose parent runs a wrapped Claude command', { workspaces: [workspace({ parentID: 'p', claudeCommand: 'claude' }), workspace({ id: 'p', claudeCommand: 'sv claude' })] }, 'w1'],
    ['a workspace that is not a git repository', { gitRepoIDs: [] }, 'w1'],
    ['an archived worktree', { workspaces: [workspace({ parentID: 'p', archivedAt: 1 })] }, 'w1'],
    ['an id that names no workspace', {}, 'gone'],
  ])('refuses %s', async (_name, options, id) => {
    const h = harness(options)

    await h.coordinator.activate(id)

    expect(h.pulls).toEqual([])
  })

  it.each(['claude --model opus', 'FOO=1 /usr/local/bin/claude'])('pulls a workspace whose command runs Claude directly: %s', async (claudeCommand) => {
    const h = harness({ workspaces: [workspace({ claudeCommand })] })

    await h.coordinator.activate('w1')

    expect(h.pulls).toEqual(['/Users/test/code/steward'])
  })

  it('pulls a workspace when the wrapped workspace is in another repository', async () => {
    const h = harness({ workspaces: [workspace(), workspace({ id: 'o', path: '~/code/other', claudeCommand: 'sv claude' })] })

    await h.coordinator.activate('w1')

    expect(h.pulls).toEqual(['/Users/test/code/steward'])
  })

  it('pulls a workspace when the remote workspace is in another repository', async () => {
    const h = harness({ workspaces: [workspace(), workspace({ id: 'o', path: '~/OrbStack/dev-vm/srv/other', remoteCommand: 'orb -m dev-vm' })] })

    await h.coordinator.activate('w1')

    expect(h.pulls).toEqual(['/Users/test/code/steward'])
  })

  it('pulls a worktree when it, its parent and its sibling all run Claude directly', async () => {
    const h = harness({
      workspaces: [workspace({ parentID: 'p' }), workspace({ id: 'p' }), workspace({ id: 's', parentID: 'p', claudeCommand: 'claude' })],
    })

    await h.coordinator.activate('w1')

    expect(h.pulls).toEqual(['/Users/test/code/steward'])
  })

  /**
   * The in-flight guard on its own: the clock is advanced *past* the interval while the pull hangs,
   * so the throttle cannot be what refuses the second activation.
   */
  it('refuses a second activation while a pull is still running', async () => {
    const h = harness()
    h.hold = true
    void h.coordinator.activate('w1')
    await tick()
    expect(h.pulls).toHaveLength(1)

    h.now = INTERVAL * 10
    // Not awaited: without the guard this starts a second pull that never resolves, and the test
    // has to fail on its own assertion rather than on a timeout.
    void h.coordinator.activate('w1')
    await tick()

    expect(h.pulls).toHaveLength(1)
  })

  /**
   * The throttle clock is stamped *before* the pull, not after it finishes. A pull that takes 1s
   * makes the two orderings disagree at exactly one interval after the pull *started*: stamped
   * before, that is due; stamped after, it is still 1s short.
   */
  it('stamps the throttle clock when the pull starts, not when it finishes', async () => {
    const h = harness()
    h.hold = true
    void h.coordinator.activate('w1')
    await tick()
    h.now = 1_000
    h.hold = false
    await h.settle({ ok: true })
    expect(h.pulls).toHaveLength(1)

    h.now = INTERVAL
    await h.coordinator.activate('w1')

    expect(h.pulls).toHaveLength(2)
  })
})

describe('throttle pre-check', () => {
  it('skips the config read and the pull inside the throttle interval, and pulls again once it has passed', async () => {
    const h = harness()
    await h.coordinator.activate('w1')
    expect(h.workspaceCalls).toBe(1)
    expect(h.pulls).toHaveLength(1)

    h.now = INTERVAL - 1
    await h.coordinator.activate('w1')
    expect(h.workspaceCalls).toBe(1)
    expect(h.pulls).toHaveLength(1)

    h.now = INTERVAL
    await h.coordinator.activate('w1')
    expect(h.pulls).toHaveLength(2)
  })
})

describe('outcomes', () => {
  it('publishes inProgress while the pull runs', async () => {
    const h = harness()
    h.hold = true

    void h.coordinator.activate('w1')
    await tick()

    expect(h.coordinator.statuses).toEqual({ w1: { kind: 'inProgress' } })
  })

  // `skipped` (no upstream) is not an error: clear, and light nothing.
  it.each<[string, GitNetworkOutcome, AutoPullStatusMap, number]>([
    ['clears the status and nudges the branch refresh on a success', { ok: true }, {}, 1],
    ['clears the status and nudges nothing on a skip', { ok: false, skipped: true, message: 'no upstream' }, {}, 0],
    ["keeps git's own message as a failed status, and nudges nothing", { ok: false, message: 'Could not pull:\nfatal: x' }, { w1: { kind: 'failed', message: 'Could not pull:\nfatal: x' } }, 0],
  ])('%s', async (_name, outcome, statuses, nudges) => {
    const h = harness()
    h.outcome = outcome

    await h.coordinator.activate('w1')

    expect(h.coordinator.statuses).toEqual(statuses)
    expect(h.nudges).toBe(nudges)
  })

  // A failure clears on the next pull that works, rather than sticking for the app's lifetime.
  it('clears a failed status on the next successful pull', async () => {
    const h = harness()
    h.outcome = { ok: false, message: 'Could not pull:\nboom' }
    await h.coordinator.activate('w1')
    expect(h.coordinator.statuses).toEqual({ w1: { kind: 'failed', message: 'Could not pull:\nboom' } })

    h.now = INTERVAL
    h.outcome = { ok: true }
    await h.coordinator.activate('w1')

    expect(h.coordinator.statuses).toEqual({})
  })
})

describe('activateLast', () => {
  it('replays the last activated id, so the foreground trigger needs no selection of its own', async () => {
    const h = harness({ workspaces: [workspace({ id: 'w1' }), workspace({ id: 'w2' })], gitRepoIDs: ['w1', 'w2'] })
    await h.coordinator.activate('w2')

    h.now = INTERVAL
    await h.coordinator.activateLast()

    expect(h.pulls).toHaveLength(2)
  })

  it('does nothing before anything has been activated', async () => {
    const h = harness()

    await h.coordinator.activateLast()

    expect(h.pulls).toEqual([])
  })

  // The id is recorded before the eligibility ladder, not after it: a folder that becomes a repo
  // (or a setting turned back on) is picked up on the next foreground return, with no new selection.
  it('remembers an id whose activation was refused', async () => {
    const h = harness({ gitRepoIDs: [] })
    await h.coordinator.activate('w1')
    expect(h.pulls).toEqual([])

    h.repoIDs.push('w1')
    await h.coordinator.activateLast()

    expect(h.pulls).toHaveLength(1)
  })
})

describe('prune', () => {
  /** The throttle clock has no getter, so the observable is that the id is no longer throttled. */
  it('drops a deleted id from the statuses and the throttle clock, and publishes the pruned map', async () => {
    const h = harness()
    h.outcome = { ok: false, message: 'Could not pull:\nboom' }
    await h.coordinator.activate('w1')
    const before = h.pushes.length

    h.coordinator.prune(new Set())
    expect(h.pushes).toHaveLength(before + 1)
    expect(h.pushes.at(-1)).toEqual({})

    await h.coordinator.activate('w1')
    expect(h.pulls).toHaveLength(2)
  })

  // This runs on every workspace edit, and the map is published: an unconditional assignment would
  // push on each reorder or rename.
  it('keeps an id that is still in the list, and publishes nothing when it drops nothing', async () => {
    const h = harness()
    h.outcome = { ok: false, message: 'Could not pull:\nboom' }
    await h.coordinator.activate('w1')
    const before = h.pushes.length

    h.coordinator.prune(new Set(['w1']))

    expect(h.coordinator.statuses).toEqual({ w1: { kind: 'failed', message: 'Could not pull:\nboom' } })
    expect(h.pushes).toHaveLength(before)
  })
})
