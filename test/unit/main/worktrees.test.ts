import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { SessionManager } from '../../../src/main/sessions.ts'
import type { BridgeProbe } from '../../../src/main/gitWorktree.ts'
import type { ExistingWorktreesResult } from '../../../src/shared/gitWorktree.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import type { DirtyDocument } from '../../../src/shared/unsavedChanges.ts'
import type { UnsavedDeps } from '../../../src/main/quitGuard.ts'
import type { MessageBoxOptions } from 'electron'
import { until } from '../helpers/wait.ts'

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown

const { handlers, dialogAnswer } = vi.hoisted(() => ({
  handlers: new Map<string, IpcHandler>(),
  // Which button `confirmPermanentDelete`'s message box reports: 0 is Delete, 1 is Cancel.
  dialogAnswer: { response: 1 },
}))

// Same stand-in `ipc.test.ts` uses: `registerWorktreeHandlers` only registers closures at call
// time, so a minimal `ipcMain`/`BrowserWindow`/`dialog` is enough to capture and invoke them — no
// window, no real dialog. The merged `RefreshOnActivation`'s own wiring lives in `ipc.ts` and is
// tested there (`ipc.test.ts`), not here — `worktrees.ts` has no code path that could produce it.
vi.mock('electron', () => ({
  app: { on: () => {} },
  ipcMain: {
    handle: (channel: string, fn: IpcHandler) => handlers.set(channel, fn),
    on: (channel: string, fn: IpcHandler) => handlers.set(channel, fn),
  },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: { showMessageBox: () => Promise.resolve({ response: dialogAnswer.response }) },
}))

const gitFns = vi.hoisted(() => ({
  addWorktree: vi.fn(),
  addPullRequestWorktree: vi.fn(),
  removeWorktree: vi.fn(),
  hasUncommittedChanges: vi.fn(async () => false),
  currentBranch: vi.fn(),
  renameBranch: vi.fn(),
  existingBranchNames: vi.fn(async () => new Set<string>()),
  existingWorktrees: vi.fn(async (): Promise<ExistingWorktreesResult> => ({ type: 'worktrees', worktrees: [] })),
}))

// Only the methods the tests below drive are mocked ("no real git" per the task brief);
// everything else `gitWorktree.ts` exports — the bridge-message builders, the `BridgeProbe`
// type — passes through untouched.
vi.mock('../../../src/main/gitWorktree.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/gitWorktree.ts')>()
  return {
    ...actual,
    addWorktree: gitFns.addWorktree,
    addPullRequestWorktree: gitFns.addPullRequestWorktree,
    removeWorktree: gitFns.removeWorktree,
    hasUncommittedChanges: gitFns.hasUncommittedChanges,
    currentBranch: gitFns.currentBranch,
    renameBranch: gitFns.renameBranch,
    existingBranchNames: gitFns.existingBranchNames,
    existingWorktrees: gitFns.existingWorktrees,
  }
})

// Only the archive command's run is held; every other line goes to the real runner.
const archiveRun = vi.hoisted(() => ({ hold: null as Promise<void> | null, lines: [] as string[] }))
vi.mock('../../../src/main/cli.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/cli.ts')>()
  return {
    ...actual,
    runCli: async (line: string, ...rest: Parameters<typeof actual.runCli> extends [string, ...infer R] ? R : never) => {
      if (!line.includes('archive-stop')) return actual.runCli(line, ...rest)
      archiveRun.lines.push(line)
      await archiveRun.hold
      return { status: 0, stdout: '', stderr: '', timedOut: false }
    },
  }
})

const {
  adoptNewWorktree,
  startAdoptedHandover,
  composeRemoteBridgeRefusal,
  pushPayload,
  queuedWorktreeGit,
  worktreeStore,
  registerWorktreeHandlers,
  runArchivePurge,
  validateNewWorktreeSource,
} = await import('../../../src/main/worktrees.ts')
const { deriveLinearWorktreeName } = await import('../../../src/shared/linearWorktreeName.ts')
const { guardGate } = await import('../../../src/main/quitGuard.ts')

let home: string
let originalHome: string | undefined
let originalConfigDir: string | undefined

beforeEach(async () => {
  handlers.clear()
  dialogAnswer.response = 1
  renderer.dirty = []
  renderer.scopes = []
  renderer.asked = []
  renderer.answer = (options) => Promise.resolve((renderer.asked.push(options), dialogAnswer.response))
  gitFns.addWorktree.mockReset().mockResolvedValue({ ok: true })
  gitFns.addPullRequestWorktree.mockReset().mockResolvedValue({ ok: true })
  gitFns.removeWorktree.mockReset()
  gitFns.hasUncommittedChanges.mockReset().mockResolvedValue(false)
  gitFns.currentBranch.mockReset()
  gitFns.renameBranch.mockReset()
  gitFns.existingBranchNames.mockReset().mockResolvedValue(new Set())
  gitFns.existingWorktrees.mockReset().mockResolvedValue({ type: 'worktrees', worktrees: [] })
  originalHome = process.env.HOME
  originalConfigDir = process.env.STEWARD_CONFIG_DIR
  home = await mkdtemp(join(tmpdir(), 'steward-worktrees-'))
  process.env.HOME = home
  process.env.STEWARD_CONFIG_DIR = join(home, 'config')
  await mkdir(process.env.STEWARD_CONFIG_DIR, { recursive: true })
})

afterEach(async () => {
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalConfigDir === undefined) delete process.env.STEWARD_CONFIG_DIR
  else process.env.STEWARD_CONFIG_DIR = originalConfigDir
  await rm(home, { recursive: true, force: true })
})

async function writeWorkspaces(workspaces: unknown[]): Promise<void> {
  await writeFile(join(process.env.STEWARD_CONFIG_DIR!, 'workspaces.json'), JSON.stringify({ workspaces }))
}

/** The renderer's unsaved buffers, as `confirmPermanentDelete` sees them. Each prompt answers `dialogAnswer`. */
const renderer = {
  dirty: [] as DirtyDocument[] | null,
  scopes: [] as unknown[],
  asked: [] as MessageBoxOptions[],
  /** Answers every prompt. Replaced by a test that needs one to stay open. */
  answer: (options: MessageBoxOptions): Promise<number> => Promise.resolve((renderer.asked.push(options), dialogAnswer.response)),
}

function unsaved(): UnsavedDeps {
  return {
    dirtyDocuments: async (ids) => (renderer.scopes.push(ids), renderer.dirty),
    saveDocuments: async () => null,
    ask: (options) => renderer.answer(options),
  }
}

function fakeSessions(): SessionManager {
  return { evictWorkspace: () => {}, forgetSeed: () => {}, seed: () => {}, open: () => {} } as unknown as SessionManager
}

describe('composeRemoteBridgeRefusal', () => {
  const parentName = 'work-vm'
  const bridgePath = '/Users/me/OrbStack/dev-vm/srv/app'
  const remote = 'orb -m dev-vm'

  it('is not a bridge path at all: refused before the probe ever runs', async () => {
    const probe = vi.fn()
    const refusal = composeRemoteBridgeRefusal(probe)

    const message = await refusal(parentName, '/Users/me/code/not-a-bridge', remote)

    expect(message).not.toBeNull()
    expect(message).toContain("isn't an OrbStack bridge path")
    expect(probe).not.toHaveBeenCalled()
  })

  it('the probe answers ready: the fine path, no refusal', async () => {
    const probe = vi.fn(async (): Promise<BridgeProbe> => ({ type: 'ready' }))
    const refusal = composeRemoteBridgeRefusal(probe)

    expect(await refusal(parentName, bridgePath, remote)).toBeNull()
  })

  it('the probe answers missing: the symlink fix, addressed to this machine', async () => {
    const probe = vi.fn(async (): Promise<BridgeProbe> => ({ type: 'missing' }))
    const refusal = composeRemoteBridgeRefusal(probe)

    const message = await refusal(parentName, bridgePath, remote)

    expect(message).toContain('ln -sfn')
    expect(message).toContain('dev-vm')
  })

  it('the probe answers unreachable: no symlink fix offered, the machine’s own detail surfaces', async () => {
    const probe = vi.fn(async (): Promise<BridgeProbe> => ({ type: 'unreachable', detail: 'orb: machine not found' }))
    const refusal = composeRemoteBridgeRefusal(probe)

    const message = await refusal(parentName, bridgePath, remote)

    expect(message).not.toContain('ln -sfn')
    expect(message).toContain('orb: machine not found')
  })
})

// One row per `NewWorktreeSource` kind, each independent: bypassing any single kind's guard
// (e.g. dropping `isWorktreePullRequest`'s check for `pullRequest` alone) reddens only that row,
// not the others — this is the IPC trust boundary for `worktrees:create`/`worktrees:quickCreate`,
// and the renderer's payload is round-tripped through structured clone, never trusted.
const SOURCE_KIND_CASES: ReadonlyArray<{ readonly kind: string; readonly valid: unknown; readonly malformed: unknown }> = [
  { kind: 'blank', valid: { kind: 'blank', name: 'ember' }, malformed: { kind: 'blank' } },
  {
    kind: 'prompt',
    valid: { kind: 'prompt', name: 'ember', contents: 'do the thing' },
    malformed: { kind: 'prompt', name: 'ember' }, // missing contents
  },
  {
    kind: 'issue',
    valid: { kind: 'issue', issue: { worktreeName: 'issue-gh-1' } },
    malformed: { kind: 'issue', issue: {} }, // missing worktreeName
  },
  {
    kind: 'pullRequest',
    valid: { kind: 'pullRequest', pullRequest: { number: 1, worktreeName: 'pr-1' } },
    malformed: { kind: 'pullRequest', pullRequest: { number: 1 } }, // missing worktreeName
  },
  {
    kind: 'existing',
    valid: { kind: 'existing', worktree: { path: '/repo-worktrees/one', branch: 'one' } },
    malformed: { kind: 'existing', worktree: { branch: 'one' } }, // missing path
  },
]

describe('validateNewWorktreeSource', () => {
  for (const { kind, valid, malformed } of SOURCE_KIND_CASES) {
    it(`'${kind}': accepts the well-formed payload and rejects the malformed one`, () => {
      expect(validateNewWorktreeSource(valid)).toEqual(valid)
      expect(validateNewWorktreeSource(malformed)).toBeNull()
    })
  }

  it('refuses a name that is not a valid worktree name, for every kind that carries one', () => {
    for (const name of ['../x', 'a/../b', '-x', '', '.hidden', 'a b']) {
      expect(validateNewWorktreeSource({ kind: 'blank', name }), `blank ${name}`).toBeNull()
      expect(validateNewWorktreeSource({ kind: 'prompt', name, contents: 'x' }), `prompt ${name}`).toBeNull()
      expect(validateNewWorktreeSource({ kind: 'issue', issue: { worktreeName: name } }), `issue ${name}`).toBeNull()
      expect(validateNewWorktreeSource({ kind: 'pullRequest', pullRequest: { number: 1, worktreeName: name } }), `pr ${name}`).toBeNull()
    }
  })

  it('refuses a pull request number that is not a positive integer', () => {
    for (const number of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1']) {
      expect(validateNewWorktreeSource({ kind: 'pullRequest', pullRequest: { number, worktreeName: 'pr-1' } }), String(number)).toBeNull()
    }
  })

  it('accepts every name the app itself produces', () => {
    const linearNames = [
      deriveLinearWorktreeName('adi/eng-123-fix-login-bug', 'ENG-123'),
      deriveLinearWorktreeName('eng-123-fix', 'ENG-123'),
      deriveLinearWorktreeName('a/b/eng-5-thing', 'ENG-5'),
      deriveLinearWorktreeName(null, 'ENG-123'),
      deriveLinearWorktreeName('', 'ENG-123'),
      deriveLinearWorktreeName('user/with space', 'ENG-9'),
      deriveLinearWorktreeName('a//eng-7-thing/', 'ENG-7'),
    ]
    for (const worktreeName of ['issue-gh-34', 'card-fz-113', ...linearNames]) {
      expect(validateNewWorktreeSource({ kind: 'issue', issue: { worktreeName } }), worktreeName).not.toBeNull()
    }
    expect(validateNewWorktreeSource({ kind: 'pullRequest', pullRequest: { number: 76, worktreeName: 'pr-76' } })).not.toBeNull()
  })

  it('rejects an unrecognized kind', () => {
    expect(validateNewWorktreeSource({ kind: 'bogus' })).toBeNull()
  })

  it('rejects a non-object payload', () => {
    expect(validateNewWorktreeSource('nope')).toBeNull()
    expect(validateNewWorktreeSource(null)).toBeNull()
  })
})

describe('worktreeStore', () => {
  it('read() is null on an unparseable config, not an empty list', async () => {
    await writeFile(join(process.env.STEWARD_CONFIG_DIR!, 'workspaces.json'), 'not json')

    expect(await worktreeStore().read()).toBeNull()
  })

  it('read() hands back the parsed list', async () => {
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '~/project' }])

    const list = await worktreeStore().read()

    expect(list?.map((workspace) => workspace.id)).toEqual(['w1'])
  })

  it('mutate() reports refused, distinct from failed, when apply declines', async () => {
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '~/project' }])

    const outcome = await worktreeStore().mutate(() => null)

    expect(outcome).toBe('refused')
  })

  it('mutate() reports written on a successful write', async () => {
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '~/project' }])

    const outcome = await worktreeStore().mutate((list) => [...list])

    expect(outcome).toBe('written')
  })

  it('mutate() reports failed, not refused, when the config cannot be read', async () => {
    await writeFile(join(process.env.STEWARD_CONFIG_DIR!, 'workspaces.json'), 'not json')

    const outcome = await worktreeStore().mutate((list) => [...list])

    expect(outcome).toBe('failed')
  })
})

describe('pushPayload', () => {
  it('arrayifies every set and passes the error list through, empty sets included', () => {
    const payload = pushPayload({
      creatingParentIDs: new Set(['p1']),
      renamingIDs: new Set(),
      archivingIDs: new Set(['a1', 'a2']),
      removingIDs: new Set(),
      errors: ['boom'],
      confirmingDirtyArchive: null,
    })

    expect(payload).toEqual({
      creatingParentIDs: ['p1'],
      renamingIDs: [],
      archivingIDs: ['a1', 'a2'],
      removingIDs: [],
      errors: ['boom'],
      confirmingDirtyArchive: null,
    })
  })

  // The confirmation is renderer-side, so the worktree it names has to cross the wire
  // — as a whole `Workspace`, because the renderer's own list can lag this push.
  it('carries the dirty-archive confirmation as a whole workspace, not just an id', () => {
    const worktree = { id: 'w1', name: 'fix-thing' } as unknown as Workspace
    const payload = pushPayload({
      creatingParentIDs: new Set(),
      renamingIDs: new Set(),
      archivingIDs: new Set(),
      removingIDs: new Set(),
      errors: [],
      confirmingDirtyArchive: worktree,
    })

    expect(payload.confirmingDirtyArchive).toBe(worktree)
  })
})

describe('queuedWorktreeGit', () => {
  it('serializes two overlapping calls on the shared gitQueue', async () => {
    const order: string[] = []
    let releaseFirst: (() => void) | null = null
    gitFns.addWorktree.mockImplementation(async () => {
      order.push('add:start')
      await new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      order.push('add:end')
      return { ok: true }
    })
    gitFns.renameBranch.mockImplementation(async () => {
      order.push('rename:start')
      order.push('rename:end')
      return { ok: true }
    })

    const git = queuedWorktreeGit()
    const first = git.addWorktree('branch', '/tmp/wt', '/tmp/repo', true)
    const second = git.renameBranch('old', 'new', '/tmp/repo')

    // Let every microtask that *can* run without the first call settling actually run.
    await Promise.resolve()
    await Promise.resolve()
    expect(order).toEqual(['add:start'])

    releaseFirst!()
    await first
    await second

    expect(order).toEqual(['add:start', 'add:end', 'rename:start', 'rename:end'])
  })

  // MUTATION: queueing the remove again puts every stage, pull and "+" behind a delete that can run
  // for minutes.
  it('runs a remove beside a queued write rather than behind it', async () => {
    let releaseFirst: (() => void) | null = null
    gitFns.addWorktree.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      return { ok: true }
    })
    gitFns.removeWorktree.mockImplementation(async () => ({ ok: true }))

    const git = queuedWorktreeGit()
    const first = git.addWorktree('branch', '/tmp/wt', '/tmp/repo', true)
    await Promise.resolve()
    await expect(git.removeWorktree('/tmp/wt2', '/tmp/repo', true)).resolves.toEqual({ ok: true })

    releaseFirst!()
    await first
  })
})

describe('queuedWorktreeGit.addPullRequestWorktree', () => {
  it('waits on the shared gitQueue behind a write already in flight', async () => {
    const order: string[] = []
    let releaseFirst: (() => void) | null = null
    gitFns.addWorktree.mockImplementation(async () => {
      order.push('add:start')
      await new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      order.push('add:end')
      return { ok: true }
    })
    gitFns.addPullRequestWorktree.mockImplementation(async () => {
      order.push('checkout:start')
      return { ok: true }
    })

    const git = queuedWorktreeGit()
    const first = git.addWorktree('branch', '/tmp/wt', '/tmp/repo', true)
    const second = git.addPullRequestWorktree(7, '/tmp/repo-worktrees/pr-7', '/tmp/repo', 'gh', null)

    await Promise.resolve()
    await Promise.resolve()
    expect(order).toEqual(['add:start'])

    releaseFirst!()
    await first
    await second

    expect(order).toEqual(['add:start', 'add:end', 'checkout:start'])
  })
})

describe('the onBranchRenamed nudge', () => {
  it('refreshes the branch cache after a successful rename', async () => {
    await writeWorkspaces([
      { id: 'parent', name: 'repo', path: join(home, 'repo') },
      { id: 'child', name: 'old-name', path: join(home, 'repo-worktrees', 'old-name'), parentID: 'parent' },
    ])
    gitFns.currentBranch.mockResolvedValue('old-name')
    gitFns.renameBranch.mockResolvedValue({ ok: true })
    const refreshBranches = vi.fn(async () => {})

    registerWorktreeHandlers(fakeSessions(), refreshBranches, () => {}, unsaved)
    const rename = handlers.get('worktrees:rename')!
    await rename({}, 'child', 'new-name')

    expect(gitFns.renameBranch).toHaveBeenCalledWith('old-name', 'new-name', join(home, 'repo'))
    expect(refreshBranches).toHaveBeenCalledTimes(1)
  })

  it('does not nudge the branch cache when the rename itself fails', async () => {
    await writeWorkspaces([
      { id: 'parent', name: 'repo', path: join(home, 'repo') },
      { id: 'child', name: 'old-name', path: join(home, 'repo-worktrees', 'old-name'), parentID: 'parent' },
    ])
    gitFns.currentBranch.mockResolvedValue('old-name')
    gitFns.renameBranch.mockResolvedValue({ ok: false, message: 'A branch named "new-name" already exists.' })
    const refreshBranches = vi.fn(async () => {})

    registerWorktreeHandlers(fakeSessions(), refreshBranches, () => {}, unsaved)
    const rename = handlers.get('worktrees:rename')!
    await rename({}, 'child', 'new-name')

    expect(refreshBranches).not.toHaveBeenCalled()
  })
})

describe('the worktrees:state push', () => {
  it('broadcasts the round-tripped payload on every flows.onChange, mid-flight included', async () => {
    await writeWorkspaces([
      { id: 'parent', name: 'repo', path: join(home, 'repo') },
      { id: 'child', name: 'old-name', path: join(home, 'repo-worktrees', 'old-name'), parentID: 'parent' },
    ])
    gitFns.currentBranch.mockResolvedValue('old-name')
    gitFns.renameBranch.mockResolvedValue({ ok: true })
    const broadcast = vi.fn()

    registerWorktreeHandlers(fakeSessions(), async () => {}, broadcast, unsaved)
    const rename = handlers.get('worktrees:rename')!
    await rename({}, 'child', 'new-name')

    const statePushes = broadcast.mock.calls.filter(([channel]) => channel === 'worktrees:state')
    // Once when the rename starts (the id enters `renamingIDs`), once when it ends.
    expect(statePushes.length).toBeGreaterThanOrEqual(2)
    expect(statePushes[0]?.[1]).toEqual({
      creatingParentIDs: [],
      renamingIDs: ['child'],
      archivingIDs: [],
      removingIDs: [],
      errors: [],
      confirmingDirtyArchive: null,
    })
    expect(statePushes.at(-1)?.[1]).toEqual({
      creatingParentIDs: [],
      renamingIDs: [],
      archivingIDs: [],
      removingIDs: [],
      errors: [],
      confirmingDirtyArchive: null,
    })
  })
})

describe('worktrees:create', () => {
  it('refuses a malformed source instead of forwarding it', async () => {
    await writeWorkspaces([{ id: 'parent', name: 'repo', path: join(home, 'repo') }])
    await mkdir(join(home, 'repo', '.git'), { recursive: true })
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)
    const create = handlers.get('worktrees:create')!

    const refusal = await create({}, 'parent', { kind: 'blank' }, '', false)

    expect(refusal).toBe("Can't create a worktree: invalid request.")
    expect(gitFns.addWorktree).not.toHaveBeenCalled()
  })

  it('refuses a background flag that is not a boolean', async () => {
    await writeWorkspaces([{ id: 'parent', name: 'repo', path: join(home, 'repo') }])
    await mkdir(join(home, 'repo', '.git'), { recursive: true })
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)
    const create = handlers.get('worktrees:create')!

    expect(await create({}, 'parent', { kind: 'blank', name: 'ember' }, '', 'yes')).toBe(
      "Can't create a worktree: invalid request.",
    )
    expect(gitFns.addWorktree).not.toHaveBeenCalled()
  })

  it("checks a pull request out with the stored workspace's gh command, and adds the child", async () => {
    await writeWorkspaces([{ id: 'parent', name: 'repo', path: join(home, 'repo'), ghCommand: ' ghe ' }])
    await mkdir(join(home, 'repo', '.git'), { recursive: true })
    const flows = registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)
    const create = handlers.get('worktrees:create')!

    expect(await create({}, 'parent', { kind: 'pullRequest', pullRequest: { number: 7, worktreeName: 'pr-7' } }, '', false)).toBeNull()

    expect(gitFns.addPullRequestWorktree).toHaveBeenCalledWith(7, join(home, 'repo-worktrees', 'pr-7'), join(home, 'repo'), 'ghe', null)
    expect(flows.errors).toEqual([])
    const stored = JSON.parse(await readFile(join(process.env.STEWARD_CONFIG_DIR!, 'workspaces.json'), 'utf8')) as {
      workspaces: Array<{ name: string; ghCommand?: string }>
    }
    expect(stored.workspaces.find((w) => w.name === 'pr-7')?.ghCommand).toBe(' ghe ')
  })

  it.each([
    [true, []],
    [false, ['pr-7']],
  ])('with background %s, selects %j', async (background, selected) => {
    await writeWorkspaces([{ id: 'parent', name: 'repo', path: join(home, 'repo') }])
    await mkdir(join(home, 'repo', '.git'), { recursive: true })
    const broadcasts: unknown[][] = []
    registerWorktreeHandlers(fakeSessions(), async () => {}, (...args) => broadcasts.push(args), unsaved)
    const create = handlers.get('worktrees:create')!

    expect(
      await create({}, 'parent', { kind: 'pullRequest', pullRequest: { number: 7, worktreeName: 'pr-7' } }, '', background),
    ).toBeNull()

    const stored = JSON.parse(await readFile(join(process.env.STEWARD_CONFIG_DIR!, 'workspaces.json'), 'utf8')) as {
      workspaces: Array<{ id: string; name: string }>
    }
    const selectedIDs = broadcasts.filter(([channel]) => channel === 'workspaces:select').map(([, id]) => id)
    expect(selectedIDs.map((id) => stored.workspaces.find((w) => w.id === id)?.name)).toEqual(selected)
  })

  it('opens a new worktree it started and sends it the start command, with Enter', async () => {
    await writeWorkspaces([{ id: 'parent', name: 'repo', path: join(home, 'repo') }])
    await mkdir(join(home, 'repo', '.git'), { recursive: true })
    await writeFile(join(process.env.STEWARD_CONFIG_DIR!, 'start-commands.json'), JSON.stringify({ issue: '/fix', pullRequest: '' }))
    const opened: string[] = []
    const seeds: unknown[][] = []
    const sessions = {
      ...fakeSessions(),
      open: (workspace: Workspace) => opened.push(workspace.name),
      seed: (...args: unknown[]) => seeds.push(args),
    } as unknown as SessionManager
    registerWorktreeHandlers(sessions, async () => {}, () => {}, unsaved)
    const create = handlers.get('worktrees:create')!

    await create({}, 'parent', { kind: 'issue', issue: { worktreeName: 'card-fz-113' } }, '', true, true)
    await create({}, 'parent', { kind: 'pullRequest', pullRequest: { number: 7, worktreeName: 'pr-7' } }, '', true, true)
    await vi.waitFor(() => expect(seeds).toHaveLength(2))

    expect(opened).toEqual(['card-fz-113', 'pr-7'])
    expect(seeds.map(([, text, submit]) => [text, submit])).toEqual([
      ['/fix f-113', true],
      ['/code-review 7', true],
    ])

    // A worktree already there is not sent the command again, and the click says so.
    expect(
      await create({}, 'parent', { kind: 'pullRequest', pullRequest: { number: 7, worktreeName: 'pr-7' } }, '', true, true),
    ).toBe('pr-7 already has a worktree, so nothing was sent to Claude.')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(seeds).toHaveLength(2)
  })

  it('sends a prompt worktree its prompt with Enter, kept as a paste if a key comes first', async () => {
    await writeWorkspaces([{ id: 'parent', name: 'repo', path: join(home, 'repo') }])
    await mkdir(join(home, 'repo', '.git'), { recursive: true })
    const seeds: unknown[][] = []
    const sessions = { ...fakeSessions(), seed: (...args: unknown[]) => seeds.push(args) } as unknown as SessionManager
    registerWorktreeHandlers(sessions, async () => {}, () => {}, unsaved)

    await handlers.get('worktrees:create')!({}, 'parent', { kind: 'prompt', name: 'ember', contents: 'do the thing' }, '', true, false)

    expect(seeds.map(([, ...rest]) => rest)).toEqual([['do the thing', true, 'paste']])
  })

  it('refuses a name an archived worktree holds, and sends nothing', async () => {
    await writeWorkspaces([
      { id: 'parent', name: 'repo', path: join(home, 'repo') },
      { id: 'old', name: 'issue-gh-34', path: join(home, 'repo-worktrees', 'issue-gh-34'), parentID: 'parent', archivedAt: 800_000_000 },
    ])
    await mkdir(join(home, 'repo', '.git'), { recursive: true })
    const seed = vi.fn()
    registerWorktreeHandlers({ ...fakeSessions(), seed } as unknown as SessionManager, async () => {}, () => {}, unsaved)

    expect(
      await handlers.get('worktrees:create')!({}, 'parent', { kind: 'issue', issue: { worktreeName: 'issue-gh-34' } }, '', true, true),
    ).toBe('issue-gh-34 already has a worktree, so nothing was sent to Claude.')
    expect(gitFns.addWorktree).not.toHaveBeenCalled()
    expect(seed).not.toHaveBeenCalled()
  })

  it('says so when a click queued behind the same name finds that worktree instead', async () => {
    await writeWorkspaces([{ id: 'parent', name: 'repo', path: join(home, 'repo') }])
    await mkdir(join(home, 'repo', '.git'), { recursive: true })
    let release: () => void = () => {}
    gitFns.addWorktree.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve({ ok: true }))))
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)
    const create = handlers.get('worktrees:create')!
    const source = { kind: 'issue', issue: { worktreeName: 'issue-gh-34' } }

    const first = create({}, 'parent', source, '', true, true)
    const second = create({}, 'parent', source, '', true, true)
    await vi.waitFor(() => expect(gitFns.addWorktree).toHaveBeenCalled())
    release()

    // Either click can reach the queue first: one creates, the other is told.
    expect((await Promise.all([first, second])).sort()).toEqual([
      'issue-gh-34 already has a worktree, so nothing was sent to Claude.',
      null,
    ])
  })

  it('sends nothing without the start flag', async () => {
    await writeWorkspaces([{ id: 'parent', name: 'repo', path: join(home, 'repo') }])
    await mkdir(join(home, 'repo', '.git'), { recursive: true })
    const seed = vi.fn()
    registerWorktreeHandlers({ ...fakeSessions(), seed } as unknown as SessionManager, async () => {}, () => {}, unsaved)
    const create = handlers.get('worktrees:create')!

    expect(await create({}, 'parent', { kind: 'issue', issue: { worktreeName: 'issue-gh-34' } }, '', true)).toBeNull()
    expect(gitFns.addWorktree).toHaveBeenCalled()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(seed).not.toHaveBeenCalled()
  })

  it('refuses an unknown parent id', async () => {
    await writeWorkspaces([])
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)
    const create = handlers.get('worktrees:create')!

    expect(await create({}, 'nope', { kind: 'blank', name: 'ember' }, '', false)).toBe(
      "Can't create a worktree: unknown workspace.",
    )
  })

  it('refuses, rather than silently no-opping, when the config cannot be read', async () => {
    await writeFile(join(process.env.STEWARD_CONFIG_DIR!, 'workspaces.json'), 'not json')
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)
    const create = handlers.get('worktrees:create')!

    const refusal = await create({}, 'parent', { kind: 'blank', name: 'ember' }, '', false)

    expect(refusal).toContain('workspaces.json')
  })
})

describe('worktrees:quickCreate', () => {
  it('refuses an unknown parent id instead of doing nothing', async () => {
    await writeWorkspaces([])
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)
    const quickCreate = handlers.get('worktrees:quickCreate')!

    expect(await quickCreate({}, 'nope')).toBe("Can't create a worktree: unknown workspace.")
  })

  it('refuses, rather than silently no-opping, when the config cannot be read', async () => {
    await writeFile(join(process.env.STEWARD_CONFIG_DIR!, 'workspaces.json'), 'not json')
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)
    const quickCreate = handlers.get('worktrees:quickCreate')!

    expect(await quickCreate({}, 'parent')).toContain('workspaces.json')
  })

  it('drops a second click on one parent while the first is running, and takes the next one after', async () => {
    await mkdir(join(home, 'proj'), { recursive: true })
    await writeWorkspaces([{ id: 'parent', name: 'proj', path: join(home, 'proj') }])
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)
    const quickCreate = handlers.get('worktrees:quickCreate')!
    const children = async (): Promise<number> => {
      const stored = JSON.parse(await readFile(join(process.env.STEWARD_CONFIG_DIR!, 'workspaces.json'), 'utf8')) as {
        workspaces: { parentID?: string }[]
      }
      return stored.workspaces.filter((w) => w.parentID === 'parent').length
    }

    expect(await Promise.all([quickCreate({}, 'parent'), quickCreate({}, 'parent')])).toEqual([null, null])
    expect(await children()).toBe(1)

    await quickCreate({}, 'parent')
    expect(await children()).toBe(2)
  })
})

describe('worktrees:rename — refusal paths', () => {
  it('refuses an unknown worktree id', async () => {
    await writeWorkspaces([])
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)
    const rename = handlers.get('worktrees:rename')!

    expect(await rename({}, 'nope', 'new-name')).toBe("Can't rename the branch: unknown workspace.")
  })

  it('refuses, rather than silently no-opping, when the config cannot be read', async () => {
    await writeFile(join(process.env.STEWARD_CONFIG_DIR!, 'workspaces.json'), 'not json')
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)
    const rename = handlers.get('worktrees:rename')!

    expect(await rename({}, 'child', 'new-name')).toContain('workspaces.json')
  })
})

describe('worktrees:usedNames', () => {
  it('includes an archived child for a non-git (plain) parent, not just its live ones', async () => {
    await writeWorkspaces([
      { id: 'parent', name: 'proj', path: join(home, 'proj') },
      { id: 'live', name: 'ember', path: join(home, 'proj'), parentID: 'parent', plainWorktree: true },
      {
        id: 'gone',
        name: 'cobalt',
        path: join(home, 'proj'),
        parentID: 'parent',
        plainWorktree: true,
        archivedAt: 1700000000000,
      },
    ])
    await mkdir(join(home, 'proj'), { recursive: true })
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)
    const usedNames = handlers.get('worktrees:usedNames')!

    const names = (await usedNames({}, 'parent')) as string[]

    expect([...names].sort()).toEqual(['cobalt', 'ember'])
  })

  it("includes a repo's local branches, not just its live worktree children", async () => {
    await writeWorkspaces([{ id: 'parent', name: 'repo', path: join(home, 'repo') }])
    await mkdir(join(home, 'repo', '.git'), { recursive: true })
    gitFns.existingBranchNames.mockResolvedValue(new Set(['cobalt']))
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)
    const usedNames = handlers.get('worktrees:usedNames')!

    const names = (await usedNames({}, 'parent')) as string[]

    expect(names).toContain('cobalt')
  })

  it('is null, not [], for an unknown parent — an empty set would assert every name is free', async () => {
    await writeWorkspaces([])
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)
    const usedNames = handlers.get('worktrees:usedNames')!

    expect(await usedNames({}, 'nope')).toBeNull()
  })

  it('is null, not [], when the config cannot be read', async () => {
    await writeFile(join(process.env.STEWARD_CONFIG_DIR!, 'workspaces.json'), 'not json')
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)
    const usedNames = handlers.get('worktrees:usedNames')!

    expect(await usedNames({}, 'parent')).toBeNull()
  })
})

describe('worktrees:existing', () => {
  it("resolves a workspace's stored ~ path with the running user's home, not a hardcoded root", async () => {
    const alreadyAdded = join(home, 'repo-worktrees', 'existing-child')
    const notYetAdded = join(home, 'repo-worktrees', 'other')
    await writeWorkspaces([
      { id: 'parent', name: 'repo', path: join(home, 'repo') },
      { id: 'child', name: 'existing-child', path: '~/repo-worktrees/existing-child', parentID: 'parent' },
    ])
    gitFns.existingWorktrees.mockResolvedValue({
      type: 'worktrees',
      worktrees: [
        { path: alreadyAdded, branch: 'existing-child' },
        { path: notYetAdded, branch: 'other' },
      ],
    })
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)
    const existing = handlers.get('worktrees:existing')!

    const result = (await existing({}, 'parent')) as { type: string; worktrees: Array<{ path: string }> }

    expect(result.type).toBe('worktrees')
    expect(result.worktrees.map((worktree) => worktree.path)).toEqual([notYetAdded])
  })
})

// All three follow the same convention as the five channels above: the refusal
// message, or `null` on success, so a click that finds nothing to act on is never silent.
describe('the archive, delete and dismiss channels', () => {
  // Built per test, not once: `home` is a fresh temp directory each `beforeEach`.
  function fixture(): Array<Record<string, unknown>> {
    return [
      { id: 'parent', name: 'repo', path: join(home, 'repo') },
      { id: 'child', name: 'fix-thing', path: join(home, 'repo-worktrees', 'fix-thing'), parentID: 'parent' },
    ]
  }

  async function archived(at: number): Promise<void> {
    const [parent, child] = fixture()
    await writeWorkspaces([parent!, { ...child!, archivedAt: at }])
  }

  it('archives a clean worktree outright, stamping archivedAt', async () => {
    await writeWorkspaces(fixture())
    gitFns.hasUncommittedChanges.mockResolvedValue(false)
    const evicted: string[] = []
    const forgotten: string[] = []
    const sessions = {
      evictWorkspace: (id: string) => evicted.push(id),
      forgetSeed: (id: string) => forgotten.push(id),
      seed: () => {},
    } as unknown as SessionManager

    registerWorktreeHandlers(sessions, async () => {}, () => {}, unsaved)
    const refusal = await handlers.get('worktrees:archive')!({}, 'child', false)

    expect(refusal).toBeNull()
    const written = JSON.parse(await readFile(join(process.env.STEWARD_CONFIG_DIR!, 'workspaces.json'), 'utf8')) as {
      workspaces: Array<{ id: string; archivedAt?: number }>
    }
    expect(typeof written.workspaces.find((w) => w.id === 'child')?.archivedAt).toBe('number')
    expect(evicted).toEqual(['child'])
    // A prompt seeded into it and never delivered must not come back with an unarchive.
    expect(forgotten).toEqual(['child'])
  })

  // The confirmation's Archive button asks for the same archive, past the check that stopped
  // it. One call has to both commit and advance the queue, or the queued second confirmation never
  // appears — and the renderer cannot make the second call, because the state push that unmounts
  // its own overlay would race it.
  it('commits and advances the dirty-archive queue in one call when commit is true', async () => {
    await writeWorkspaces(fixture())
    gitFns.hasUncommittedChanges.mockResolvedValue(true)
    const broadcast = vi.fn()

    const flows = registerWorktreeHandlers(fakeSessions(), async () => {}, broadcast, unsaved)
    await handlers.get('worktrees:archive')!({}, 'child', false)
    expect(flows.confirmingDirtyArchive?.id).toBe('child')

    const refusal = await handlers.get('worktrees:archive')!({}, 'child', true)

    expect(refusal).toBeNull()
    expect(flows.confirmingDirtyArchive).toBeNull()
    const written = JSON.parse(await readFile(join(process.env.STEWARD_CONFIG_DIR!, 'workspaces.json'), 'utf8')) as {
      workspaces: Array<{ id: string; archivedAt?: number }>
    }
    expect(typeof written.workspaces.find((w) => w.id === 'child')?.archivedAt).toBe('number')
  })

  it('closes the confirmation before the archive command finishes, and the row spins meanwhile', async () => {
    const [parent, child] = fixture()
    await writeWorkspaces([parent!, { ...child!, archiveCommand: 'archive-stop' }])
    gitFns.hasUncommittedChanges.mockResolvedValue(true)
    let release!: () => void
    archiveRun.hold = new Promise((resolve) => (release = resolve))
    onTestFinished(() => {
      archiveRun.hold = null
    })
    archiveRun.lines = []

    const flows = registerWorktreeHandlers(fakeSessions(), async () => {}, vi.fn(), unsaved)
    await handlers.get('worktrees:archive')!({}, 'child', false)
    const commit = handlers.get('worktrees:archive')!({}, 'child', true) as Promise<string | null>
    await until(() => archiveRun.lines.length === 1)

    try {
      expect(flows.confirmingDirtyArchive).toBeNull()
      expect(flows.archivingIDs.has('child')).toBe(true)
    } finally {
      release()
    }
    expect(await commit).toBeNull()
    expect(flows.archivingIDs.size).toBe(0)
  })

  it("does not let a second click on a closing confirmation dismiss the next worktree's", async () => {
    const [parent, child] = fixture()
    await writeWorkspaces([parent!, child!, { ...child!, id: 'other', name: 'other', path: join(home, 'repo-worktrees', 'other') }])
    gitFns.hasUncommittedChanges.mockResolvedValue(true)

    const flows = registerWorktreeHandlers(fakeSessions(), async () => {}, vi.fn(), unsaved)
    await handlers.get('worktrees:archive')!({}, 'child', false)
    await handlers.get('worktrees:archive')!({}, 'other', false)
    expect(flows.confirmingDirtyArchive?.id).toBe('child')

    await handlers.get('worktrees:archive')!({}, 'child', true)
    expect(flows.confirmingDirtyArchive?.id).toBe('other')
    await handlers.get('worktrees:archive')!({}, 'child', true)

    expect(flows.confirmingDirtyArchive?.id).toBe('other')
  })

  // Non-force, unlike the purge: an interactive delete must leave a worktree with uncommitted work
  // for git to refuse, rather than discarding it behind a prompt that never mentioned it.
  it('confirms, then removes the worktree from disk without forcing', async () => {
    await archived(800_000_000)
    gitFns.removeWorktree.mockResolvedValue({ ok: true })
    dialogAnswer.response = 0
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)

    expect(await handlers.get('worktrees:delete')!({}, 'child')).toBeNull()

    expect(renderer.asked).toEqual([
      {
        type: 'warning',
        message: 'Permanently delete this worktree?',
        detail: 'This removes the worktree from disk with git worktree remove. It can’t be undone.',
        buttons: ['Delete', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
      },
    ])
    expect(gitFns.removeWorktree).toHaveBeenCalledWith(
      join(home, 'repo-worktrees', 'fix-thing'),
      join(home, 'repo'),
      false,
    )
    const written = JSON.parse(await readFile(join(process.env.STEWARD_CONFIG_DIR!, 'workspaces.json'), 'utf8')) as {
      workspaces: Array<{ id: string }>
    }
    expect(written.workspaces.map((entry) => entry.id)).toEqual(['parent'])
  })

  it('refuses to delete a top-level workspace', async () => {
    await writeWorkspaces(fixture())
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)

    expect(await handlers.get('worktrees:delete')!({}, 'parent')).toBe(
      "Can't delete the worktree: not an archived worktree.",
    )
    expect(gitFns.removeWorktree).not.toHaveBeenCalled()
  })

  it('refuses to delete a live, un-archived worktree', async () => {
    await writeWorkspaces(fixture())
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)

    expect(await handlers.get('worktrees:delete')!({}, 'child')).toBe(
      "Can't delete the worktree: not an archived worktree.",
    )
    expect(gitFns.removeWorktree).not.toHaveBeenCalled()
  })

  it('removes nothing when the confirmation is cancelled', async () => {
    await archived(800_000_000)
    gitFns.removeWorktree.mockResolvedValue({ ok: true })
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)

    expect(await handlers.get('worktrees:delete')!({}, 'child')).toBeNull()

    expect(gitFns.removeWorktree).not.toHaveBeenCalled()
  })

  // An archived worktree keeps its buffers, and a non-force `git worktree remove` would
  // still succeed over them, so the prompt names them and offers no Save.
  it('asks Delete Anyway for the worktree’s own unsaved buffers, and deletes on it without saving', async () => {
    await archived(800_000_000)
    gitFns.removeWorktree.mockResolvedValue({ ok: true })
    renderer.dirty = [{ path: join(home, 'repo-worktrees', 'fix-thing', 'a.md'), name: 'a.md', workspaceID: 'child' }]
    dialogAnswer.response = 0
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)

    expect(await handlers.get('worktrees:delete')!({}, 'child')).toBeNull()

    expect(renderer.scopes).toEqual([['child']])
    expect(renderer.asked).toEqual([
      {
        type: 'warning',
        message: '“a.md” has unsaved changes. Delete this worktree anyway?',
        detail:
          'Deleting the worktree removes it from disk and discards these unsaved changes. Cancel and save them first if you want to keep them.',
        buttons: ['Delete Anyway', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
      },
    ])
    expect(gitFns.removeWorktree).toHaveBeenCalledTimes(1)
  })

  // A plain worktree shares its parent's folder, so the prompt must not promise a folder goes.
  it('tells a plain worktree’s prompt that the shared folder stays', async () => {
    const [parent, child] = fixture()
    await writeWorkspaces([parent!, { ...child!, plainWorktree: true, archivedAt: 800_000_000 }])
    const broadcasts: unknown[][] = []
    registerWorktreeHandlers(fakeSessions(), async () => {}, (...args) => broadcasts.push(args), unsaved)

    expect(await handlers.get('worktrees:delete')!({}, 'child')).toBeNull()

    expect(renderer.asked[0]?.detail).toBe(
      'This removes the worktree from Steward. The folder it shares with its parent stays on disk.',
    )
    expect(gitFns.removeWorktree).not.toHaveBeenCalled()
  })

  // Both halves of the state reclaim, on the permanent-delete route as on the removal route: the
  // persisted layout in main, and the buffers in the renderer.
  it('reclaims the deleted worktree’s layout and tells the renderer to drop its buffers', async () => {
    await archived(800_000_000)
    gitFns.removeWorktree.mockResolvedValue({ ok: true })
    dialogAnswer.response = 0
    const { readColumnRatios, writeColumnRatios } = await import('../../../src/main/configStore.ts')
    writeColumnRatios('child', { tree: 0.3, viewer: 0.5 })
    expect(readColumnRatios('child')).not.toBeNull()
    const broadcasts: unknown[][] = []
    registerWorktreeHandlers(fakeSessions(), async () => {}, (...args) => broadcasts.push(args), unsaved)

    expect(await handlers.get('worktrees:delete')!({}, 'child')).toBeNull()

    expect(readColumnRatios('child')).toBeNull()
    expect(broadcasts.filter(([channel]) => channel === 'workspaces:evicted')).toEqual([['workspaces:evicted', 'child']])
  })

  // One gate for every guard. The permanent delete asks about the same buffers the quit
  // guard does, so its prompt and a ⌘Q prompt must never stand open together.
  it('deletes nothing, and asks nothing, while another guard holds the gate', async () => {
    await archived(800_000_000)
    gitFns.removeWorktree.mockResolvedValue({ ok: true })
    dialogAnswer.response = 0
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)

    let release: () => void = () => {}
    const held = guardGate.run(() => new Promise<void>((resolve) => (release = resolve)), undefined)
    // Released before the assertions, so a failure here cannot leave the gate held for the next test.
    const refusal = await handlers.get('worktrees:delete')!({}, 'child')
    const whileHeld = { scopes: [...renderer.scopes], asked: [...renderer.asked], removes: gitFns.removeWorktree.mock.calls.length }
    release()
    await held

    expect(refusal).toBeNull()
    expect(whileHeld).toEqual({ scopes: [], asked: [], removes: 0 })
    // The gate is free again, so the next Delete… asks and goes through.
    expect(await handlers.get('worktrees:delete')!({}, 'child')).toBeNull()
    expect(gitFns.removeWorktree).toHaveBeenCalledTimes(1)
  })

  it('holds the gate while its own prompt is open, so a quit check answers at once', async () => {
    await archived(800_000_000)
    gitFns.removeWorktree.mockResolvedValue({ ok: true })
    let answer: (value: number) => void = () => {}
    renderer.answer = (options) => {
      renderer.asked.push(options)
      return new Promise<number>((resolve) => (answer = resolve))
    }
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)

    const pending = handlers.get('worktrees:delete')!({}, 'child')
    await vi.waitFor(() => expect(renderer.asked).toHaveLength(1))

    expect(await guardGate.run(async () => 'ran', 'busy')).toBe('busy')

    answer(1)
    await pending
    expect(await guardGate.run(async () => 'ran', 'busy')).toBe('ran')
  })

  it('removes nothing when the unsaved prompt is cancelled', async () => {
    await archived(800_000_000)
    gitFns.removeWorktree.mockResolvedValue({ ok: true })
    renderer.dirty = [{ path: '/x/a.md', name: 'a.md', workspaceID: 'child' }]
    const flows = registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)

    expect(await handlers.get('worktrees:delete')!({}, 'child')).toBeNull()

    expect(renderer.asked.map((options) => options.buttons)).toEqual([['Delete Anyway', 'Cancel']])
    expect(gitFns.removeWorktree).not.toHaveBeenCalled()
    expect(flows.errors).toEqual([])
  })

  it('never asks the renderer or the user for the forced purge', async () => {
    await archived(800_000_000)
    gitFns.removeWorktree.mockResolvedValue({ ok: true })
    renderer.dirty = [{ path: '/x/a.md', name: 'a.md', workspaceID: 'child' }]
    const flows = registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)

    await flows.purgeExpiredArchives(['child'])

    expect(renderer.scopes).toEqual([])
    expect(renderer.asked).toEqual([])
    expect(gitFns.removeWorktree).toHaveBeenCalledTimes(1)
  })

  it('advances the dirty-archive queue on the dismiss channel', async () => {
    await writeWorkspaces(fixture())
    gitFns.hasUncommittedChanges.mockResolvedValue(true)

    const flows = registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)
    await handlers.get('worktrees:archive')!({}, 'child', false)
    expect(flows.confirmingDirtyArchive?.id).toBe('child')

    handlers.get('worktrees:advanceDirtyArchive')!({})

    expect(flows.confirmingDirtyArchive).toBeNull()
  })

  it('refuses an unknown id rather than acting on nothing, on both channels', async () => {
    await writeWorkspaces(fixture())
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)

    expect(await handlers.get('worktrees:archive')!({}, 'nope', false)).toBe(
      "Can't archive the worktree: unknown workspace.",
    )
    expect(await handlers.get('worktrees:delete')!({}, 'nope')).toBe("Can't delete the worktree: unknown workspace.")
    expect(await handlers.get('worktrees:archive')!({}, 7, false)).toBe("Can't archive the worktree: invalid request.")
    expect(await handlers.get('worktrees:delete')!({}, 7)).toBe("Can't delete the worktree: invalid request.")
  })

  it('refuses both channels when the config will not parse', async () => {
    await writeFile(join(process.env.STEWARD_CONFIG_DIR!, 'workspaces.json'), '{ not json')
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {}, unsaved)

    expect(await handlers.get('worktrees:archive')!({}, 'child', false)).toContain("Couldn't read the workspace list.")
    expect(await handlers.get('worktrees:delete')!({}, 'child')).toContain("Couldn't read the workspace list.")
  })
})

describe('adoptNewWorktree', () => {
  /** `addsRow` is what the real flow resolves: `false` when the app's own creation, queued ahead, made the row. */
  function fakeFlows(addsRow = true): {
    adopted: string[]
    armed: string[]
    expectHandover: (path: string) => void
    openExistingWorktree: (worktree: { path: string }, parent: { id: string }, background: boolean, quiet: boolean) => Promise<boolean>
  } {
    const adopted: string[] = []
    const armed: string[] = []
    return {
      adopted,
      armed,
      expectHandover: (path) => void armed.push(path),
      openExistingWorktree: async (worktree, parent, background, quiet) => {
        adopted.push(`${parent.id}:${worktree.path}:${background}:${quiet}`)
        return addsRow
      },
    }
  }

  async function worktreeAt(path: string): Promise<string> {
    await mkdir(path, { recursive: true })
    await writeFile(join(path, '.git'), 'gitdir: elsewhere\n')
    return realpathSync(path)
  }

  it('adopts a worktree with no row, in the background and quietly, and arms its handover', async () => {
    await writeWorkspaces([{ id: 'parent', name: 'repo', path: join(home, 'repo') }])
    const path = await worktreeAt(join(home, 'repo-handed'))
    const flows = fakeFlows()

    await adoptNewWorktree(flows, flows.expectHandover, 'parent', path)

    expect(flows.adopted).toEqual([`parent:${path}:true:true`])
    expect(flows.armed).toEqual([path])
  })

  it('does not arm the handover when the flow found the row already made', async () => {
    await writeWorkspaces([{ id: 'parent', name: 'repo', path: join(home, 'repo') }])
    const path = await worktreeAt(join(home, 'repo-made'))
    const flows = fakeFlows(false)

    await adoptNewWorktree(flows, flows.expectHandover, 'parent', path)

    expect(flows.adopted).toHaveLength(1)
    expect(flows.armed).toEqual([])
  })

  it('adopts worktrees of a repo kept under a hidden directory, and of a hidden repo', async () => {
    await mkdir(join(home, '.dotfiles', 'repo'), { recursive: true })
    await writeWorkspaces([
      { id: 'parent', name: 'repo', path: join(home, '.dotfiles', 'repo') },
      { id: 'hidden', name: '.dotfiles', path: join(home, '.dotfiles') },
    ])
    const nested = await worktreeAt(join(home, '.dotfiles', 'repo-wt'))
    const beside = await worktreeAt(join(home, '.dotfiles-worktrees', 'foo'))
    const flows = fakeFlows()

    await adoptNewWorktree(flows, flows.expectHandover, 'parent', nested)
    await adoptNewWorktree(flows, flows.expectHandover, 'hidden', beside)

    expect(flows.adopted).toEqual([`parent:${nested}:true:true`, `hidden:${beside}:true:true`])
  })

  it('leaves alone a path that already has a row, an archived one included', async () => {
    const old = await worktreeAt(join(home, 'repo-old'))
    const fresh = await worktreeAt(join(home, 'repo-fresh'))
    await writeWorkspaces([
      { id: 'parent', name: 'repo', path: join(home, 'repo') },
      { id: 'old', name: 'old', path: old, parentID: 'parent', archivedAt: 800_000_000 },
    ])
    const flows = fakeFlows()

    await adoptNewWorktree(flows, flows.expectHandover, 'parent', old)
    expect(flows.adopted).toEqual([])
    expect(flows.armed).toEqual([])

    // Positive control: a row-less sibling is adopted.
    await adoptNewWorktree(flows, flows.expectHandover, 'parent', fresh)
    expect(flows.adopted).toEqual([`parent:${fresh}:true:true`])
  })

  it('skips a worktree under a hidden directory, one with no .git, and any under a remote parent', async () => {
    await writeWorkspaces([
      { id: 'parent', name: 'repo', path: join(home, 'repo') },
      { id: 'vm', name: 'vm', path: join(home, 'vm-repo'), remoteCommand: 'orb -m dev' },
    ])
    const agent = await worktreeAt(join(home, 'repo', '.claude', 'worktrees', 'agent-1'))
    const vmWorktree = await worktreeAt(join(home, 'vm-repo-wt'))
    const flows = fakeFlows()

    await adoptNewWorktree(flows, flows.expectHandover, 'parent', agent)
    await adoptNewWorktree(flows, flows.expectHandover, 'parent', join(home, 'gone'))
    await adoptNewWorktree(flows, flows.expectHandover, 'vm', vmWorktree)
    expect(flows.adopted).toEqual([])

    // Positive control: an ordinary worktree beside them is adopted.
    const real = await worktreeAt(join(home, 'repo-real'))
    await adoptNewWorktree(flows, flows.expectHandover, 'parent', real)
    expect(flows.adopted).toEqual([`parent:${real}:true:true`])
  })
})

describe('startAdoptedHandover', () => {
  const fast = { tries: 50, interval: 5 }
  const ready = async (): Promise<boolean> => true

  it('opens the worktree once its handover.md appears', async () => {
    const path = join(home, 'repo-handed')
    await mkdir(path, { recursive: true })
    await writeWorkspaces([{ id: 'child', name: 'handed', path: '~/repo-handed', parentID: 'parent' }])
    const opened: string[] = []
    const started = startAdoptedHandover(realpathSync(path), ready, (workspace) => void opened.push(workspace.id), fast)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(opened).toEqual([])
    await writeFile(join(path, 'handover.md'), '# Handover\n')
    await started
    expect(opened).toEqual(['child'])
  })

  it('leaves closed a worktree that never gets the file, that was archived, or that is not ready', async () => {
    const quiet = join(home, 'repo-quiet')
    const archived = join(home, 'repo-archived')
    await mkdir(quiet, { recursive: true })
    await mkdir(archived, { recursive: true })
    await writeFile(join(archived, 'handover.md'), '# Handover\n')
    await writeWorkspaces([
      { id: 'quiet', name: 'quiet', path: quiet, parentID: 'parent' },
      { id: 'archived', name: 'archived', path: archived, parentID: 'parent', archivedAt: 1 },
    ])
    const opened: string[] = []
    const open = (workspace: Workspace): void => void opened.push(workspace.id)
    await startAdoptedHandover(realpathSync(quiet), ready, open, { tries: 3, interval: 1 })
    await startAdoptedHandover(realpathSync(archived), ready, open, fast)
    expect(opened).toEqual([])
    await writeWorkspaces([{ id: 'archived', name: 'archived', path: archived, parentID: 'parent' }])
    await startAdoptedHandover(realpathSync(archived), async () => false, open, fast)
    expect(opened).toEqual([])
    await startAdoptedHandover(realpathSync(archived), ready, open, fast)
    expect(opened).toEqual(['archived'])
  })
})

// `now` is injected here, so the cutoff is exercised with no clock — but the default is the
// production one, and its units are the whole risk.
describe('runArchivePurge', () => {
  const week = 7 * 24 * 60 * 60
  const stamp = 800_000_000

  function fakeFlows(): { calls: string[][]; purgeExpiredArchives: (ids: readonly string[]) => Promise<void> } {
    const calls: string[][] = []
    return { calls, purgeExpiredArchives: async (ids) => void calls.push([...ids]) }
  }

  it('purges exactly the archives past retention, and leaves the rest alone', async () => {
    await writeWorkspaces([
      { id: 'parent', name: 'repo', path: join(home, 'repo') },
      { id: 'live', name: 'live', path: join(home, 'wt-live'), parentID: 'parent' },
      { id: 'fresh', name: 'fresh', path: join(home, 'wt-fresh'), parentID: 'parent', archivedAt: stamp },
      { id: 'stale', name: 'stale', path: join(home, 'wt-stale'), parentID: 'parent', archivedAt: stamp - week },
    ])
    const flows = fakeFlows()

    await runArchivePurge(flows, stamp)

    expect(flows.calls).toEqual([['stale']])
  })

  // Hazard 4.6: this runs on every foreground return, and the ordinary case is that nothing is
  // expired. `WorktreeFlows.purgeExpiredArchives` re-reads the config for itself, so calling it
  // with an empty list would cost a second read for nothing.
  it('does not call the flows at all when nothing is expired', async () => {
    await writeWorkspaces([
      { id: 'parent', name: 'repo', path: join(home, 'repo') },
      { id: 'fresh', name: 'fresh', path: join(home, 'wt-fresh'), parentID: 'parent', archivedAt: stamp },
    ])
    const flows = fakeFlows()

    await runArchivePurge(flows, stamp)

    expect(flows.calls).toEqual([])
  })

  it('purges nothing when the config will not parse', async () => {
    await writeFile(join(process.env.STEWARD_CONFIG_DIR!, 'workspaces.json'), '{ not json')
    const flows = fakeFlows()

    await runArchivePurge(flows, stamp)

    expect(flows.calls).toEqual([])
  })

  // Hazard 4.1: the default `now` must be on the same reference-date clock `archivedAt` is stamped
  // in. Read as Unix milliseconds it is ~31 years ahead, and every archive — including one made a
  // second ago — is force-deleted on the next launch.
  it('leaves a worktree archived this instant alone under its own default clock', async () => {
    const { toReferenceDate } = await import('../../../src/shared/configFile.ts')
    await writeWorkspaces([
      { id: 'parent', name: 'repo', path: join(home, 'repo') },
      {
        id: 'just-now',
        name: 'just-now',
        path: join(home, 'wt-now'),
        parentID: 'parent',
        archivedAt: toReferenceDate(Date.now()),
      },
    ])
    const flows = fakeFlows()

    await runArchivePurge(flows)

    expect(flows.calls).toEqual([])
  })
})
