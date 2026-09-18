import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ActiveSetRecorder,
  readActiveSet,
  restorableIDs,
  restore,
  restoreAtLaunch,
  saveActiveSet,
  type RestoreDeps,
} from '../../../src/main/activeWorkspaces.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'

function workspace(overrides: Partial<Workspace> & { id: string }): Workspace {
  return {
    name: overrides.id,
    path: '~/code/steward',
    parentID: null,
    group: null,
    archivedAt: null,
    plainWorktree: false,
    claudeCommand: null,
    remoteCommand: null,
    ghCommand: null,
    browserURL: null,
    workStatus: null,
    autoPullOnActivate: null,
    issuesEnabled: null,
    issueSource: null,
    fizzyBoardID: null,
    pullRequestsEnabled: null,
    pullRequestsFilter: null,
    commands: null,
    ...overrides,
  }
}

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'stewardx-active-workspaces-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('readActiveSet / saveActiveSet', () => {
  it('reads an empty set when the file is missing', async () => {
    expect(await readActiveSet(dir)).toEqual([])
  })

  it('round-trips what was saved', async () => {
    await saveActiveSet(dir, ['a', 'b'])
    expect(await readActiveSet(dir)).toEqual(['a', 'b'])
  })

  it('reads a corrupt file as empty, and leaves it on disk unchanged', async () => {
    const path = join(dir, 'active-workspaces.json')
    await writeFile(path, '{not json')

    expect(await readActiveSet(dir)).toEqual([])

    expect(await readFile(path, 'utf8')).toBe('{not json')
  })

  it('reads a file whose ids are not all strings as empty', async () => {
    await writeFile(join(dir, 'active-workspaces.json'), JSON.stringify({ ids: ['a', 42] }))

    expect(await readActiveSet(dir)).toEqual([])
  })

  it('leaves no temp file behind after a save', async () => {
    await saveActiveSet(dir, ['a'])

    const entries = await readdir(dir)
    expect(entries).toEqual(['active-workspaces.json'])
  })
})

describe('restorableIDs', () => {
  it('follows config order', () => {
    const result = restorableIDs(['c', 'a'], [workspace({ id: 'a' }), workspace({ id: 'b' }), workspace({ id: 'c' })])
    expect(result).toEqual(['a', 'c'])
  })

  it('skips unknown ids', () => {
    const result = restorableIDs(['gone', 'a'], [workspace({ id: 'a' })])
    expect(result).toEqual(['a'])
  })

  it('restores nothing when nothing was saved', () => {
    expect(restorableIDs([], [workspace({ id: 'a' })])).toEqual([])
  })
})

describe('ActiveSetRecorder', () => {
  it('is claimed once and suspends persistence for its span', () => {
    const recorder = new ActiveSetRecorder(async () => {})

    expect(recorder.isRestoring).toBe(false)
    expect(recorder.beginRestore()).toBe(true)
    expect(recorder.isRestoring).toBe(true)
    expect(recorder.beginRestore()).toBe(false)
    expect(recorder.isRestoring).toBe(true)
    recorder.endRestore(new Set(), new Set())
    expect(recorder.isRestoring).toBe(false)
    expect(recorder.beginRestore()).toBe(false)
  })

  it('saves on every running-set change, except while restoring', () => {
    const saved: string[][] = []
    const recorder = new ActiveSetRecorder(async (ids) => {
      saved.push(ids)
    })

    recorder.onRunningChanged(new Set(['a']))
    expect(saved).toEqual([['a']])

    recorder.beginRestore()
    recorder.onRunningChanged(new Set(['a', 'b']))
    expect(saved).toEqual([['a']])
  })

  it('a run with no sessions leaves the remembered set alone', () => {
    const saved: string[][] = []
    const recorder = new ActiveSetRecorder(async (ids) => {
      saved.push(ids)
    })

    recorder.endRestore(new Set(), new Set())

    expect(saved).toEqual([])
  })

  it('a run with sessions records an empty set', () => {
    const saved: string[][] = []
    const recorder = new ActiveSetRecorder(async (ids) => {
      saved.push(ids)
    })

    recorder.endRestore(new Set(), new Set(['a']))

    expect(saved).toEqual([[]])
  })

  it('suspendSaving stops later saves', () => {
    const saved: string[][] = []
    const recorder = new ActiveSetRecorder(async (ids) => {
      saved.push(ids)
    })

    recorder.suspendSaving()
    recorder.onRunningChanged(new Set(['a']))

    expect(saved).toEqual([])
  })

  it('a save that rejects causes no unhandled rejection, and later saves still run', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const saved: string[][] = []
    let calls = 0
    const recorder = new ActiveSetRecorder(async (ids) => {
      calls += 1
      if (calls === 1) throw new Error('boom')
      saved.push(ids)
    })

    recorder.onRunningChanged(new Set(['a']))
    await new Promise((resolve) => setTimeout(resolve, 0))

    recorder.onRunningChanged(new Set(['b']))
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(warn).toHaveBeenCalledTimes(1)
    expect(saved).toEqual([['b']])

    warn.mockRestore()
  })
})

describe('restore', () => {
  function deps(overrides: Partial<RestoreDeps> & { workspaces: Workspace[] }): RestoreDeps & { spawned: string[] } {
    const spawned: string[] = []
    const { workspaces, ...rest } = overrides
    return {
      staggerMs: 0,
      sleep: async () => {},
      cancelled: () => false,
      lookup: async (id) => workspaces.find((w) => w.id === id),
      spawn: (w) => {
        spawned.push(w.id)
      },
      ...rest,
      spawned,
    }
  }

  it('spawns each workspace in order', async () => {
    const d = deps({ workspaces: [workspace({ id: 'a' }), workspace({ id: 'b' })] })

    await restore(['a', 'b'], d)

    expect(d.spawned).toEqual(['a', 'b'])
  })

  it('paces spawns rather than iterations', async () => {
    const sleeps: number[] = []
    const d = deps({
      workspaces: [workspace({ id: 'a' }), workspace({ id: 'c' })],
      staggerMs: 300,
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })

    await restore(['a', 'b', 'c'], d)

    // b is not live, so it costs no slot: exactly one stagger, not two.
    expect(sleeps).toEqual([300])
    expect(d.spawned).toEqual(['a', 'c'])
  })

  it('skips a workspace deleted mid-loop', async () => {
    const workspaces = [workspace({ id: 'a' }), workspace({ id: 'b' })]
    const d = deps({
      workspaces,
      spawn: (w) => {
        d.spawned.push(w.id)
        if (w.id === 'a') workspaces.splice(workspaces.findIndex((x) => x.id === 'b'), 1)
      },
    })

    await restore(['a', 'b'], d)

    expect(d.spawned).toEqual(['a'])
  })

  it('skips archived worktrees', async () => {
    const d = deps({
      workspaces: [workspace({ id: 'a', archivedAt: 1 }), workspace({ id: 'b' })],
    })

    await restore(['a', 'b'], d)

    expect(d.spawned).toEqual(['b'])
  })

  it('looks each workspace up again at its turn, spawning the current value', async () => {
    const workspaces = [workspace({ id: 'a' }), workspace({ id: 'b', remoteCommand: null })]
    const spawnedCommands: (string | null)[] = []
    const d = deps({
      workspaces,
      spawn: (w) => {
        d.spawned.push(w.id)
        spawnedCommands.push(w.remoteCommand)
        if (w.id === 'a') {
          const b = workspaces.find((x) => x.id === 'b')
          if (b) b.remoteCommand = 'orb -m dev-vm'
        }
      },
    })

    await restore(['a', 'b'], d)

    expect(spawnedCommands).toEqual([null, 'orb -m dev-vm'])
  })

  it('stops without spawning more once cancelled', async () => {
    const d = deps({
      workspaces: [workspace({ id: 'a' }), workspace({ id: 'b' })],
      cancelled: () => true,
    })

    await restore(['a', 'b'], d)

    expect(d.spawned).toEqual(['a'])
  })
})

describe('restoreAtLaunch', () => {
  function launch(options: {
    saved: string[]
    workspaces: Workspace[] | null | (() => Workspace[] | null)
    failing?: string[]
    throwing?: string[]
  }) {
    const saves: string[][] = []
    const opened: string[] = []
    const sleeps: number[] = []
    const recorder = new ActiveSetRecorder(async (ids) => {
      saves.push(ids)
    })
    const run = (): Promise<void> =>
      restoreAtLaunch({
        recorder,
        readSaved: async () => options.saved,
        readWorkspaces: async () => (typeof options.workspaces === 'function' ? options.workspaces() : options.workspaces),
        open: (w) => {
          if ((options.throwing ?? []).includes(w.id)) throw new Error('open failed')
          opened.push(w.id)
        },
        running: () => opened.filter((id) => !(options.failing ?? []).includes(id)),
        sleep: async (ms) => {
          sleeps.push(ms)
        },
        cancelled: () => false,
      })
    return { saves, opened, sleeps, run }
  }

  it('opens the remembered workspaces a second apart, then records what runs', async () => {
    const l = launch({ saved: ['b', 'a'], workspaces: [workspace({ id: 'a' }), workspace({ id: 'b' })], failing: ['b'] })

    await l.run()

    expect(l.opened).toEqual(['a', 'b'])
    expect(l.sleeps).toEqual([1000])
    expect(l.saves).toEqual([['a']])
  })

  it('restores nothing and writes nothing when the config cannot be read', async () => {
    const l = launch({ saved: ['a'], workspaces: null })

    await l.run()

    expect(l.opened).toEqual([])
    expect(l.saves).toEqual([])
  })

  it('skips a workspace removed from the config between runs', async () => {
    const l = launch({ saved: ['gone', 'a'], workspaces: [workspace({ id: 'a' })] })

    await l.run()

    expect(l.opened).toEqual(['a'])
    expect(l.saves).toEqual([['a']])
  })

  it('skips a workspace removed while the restore walks, by reading the config at each turn', async () => {
    let reads = 0
    const l = launch({
      saved: ['a', 'b'],
      workspaces: () => (reads++ === 0 ? [workspace({ id: 'a' }), workspace({ id: 'b' })] : [workspace({ id: 'b' })]),
    })

    await l.run()

    expect(l.opened).toEqual(['b'])
  })

  it('skips the turn of a workspace whose config read fails, rather than taking the last list it read', async () => {
    let reads = 0
    const l = launch({
      saved: ['a', 'b'],
      workspaces: () => (reads++ < 2 ? [workspace({ id: 'a' }), workspace({ id: 'b' })] : null),
    })

    await l.run()

    expect(l.opened).toEqual(['a'])
    expect(l.saves).toEqual([['a']])
  })

  it('keeps walking past a workspace whose open throws, and records the rest', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const l = launch({
      saved: ['a', 'b', 'c'],
      workspaces: [workspace({ id: 'a' }), workspace({ id: 'b' }), workspace({ id: 'c' })],
      throwing: ['b'],
    })

    await l.run()

    expect(l.opened).toEqual(['a', 'c'])
    expect(l.saves).toEqual([['a', 'c']])
    warn.mockRestore()
  })

  it('runs once per recorder', async () => {
    const l = launch({ saved: ['a'], workspaces: [workspace({ id: 'a' })] })

    await l.run()
    await l.run()

    expect(l.opened).toEqual(['a'])
  })
})
