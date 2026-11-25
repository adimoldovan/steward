import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync, symlinkSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReadResult } from '../../../src/shared/configStore.ts'
import type { ListResult } from '../../../src/shared/fileSystem.ts'
import type { GitDiffResult } from '../../../src/shared/gitDiff.ts'
import { EMPTY_LOG } from '../../../src/shared/gitLog.ts'
import type { GitLog } from '../../../src/shared/gitLog.ts'
import type { GitNetworkOutcome, GitWriteOutcome } from '../../../src/shared/gitNetwork.ts'
import { notARepositoryStatus } from '../../../src/shared/gitStatus.ts'
import type { GitFileStatus, WorkspaceGitStatus } from '../../../src/shared/gitStatus.ts'
import { activityKey, activityLogPath, recordGitRun } from '../../../src/main/activityLog.ts'
import { freshActivityLog, recordedRuns } from '../helpers/activity.ts'

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown

// registerHandlers() only registers closures at call time — it never touches a real Electron
// runtime until one of them fires — so a minimal ipcMain/BrowserWindow/shell stand-in is enough
// to capture and invoke those closures directly, the same way `menuTemplate` is tested without a
// real `Menu`. `app.on` captures its callbacks (rather than no-opping) and `BrowserWindow` hands
// back one fake window recording every `webContents.send` — both needed to drive the
// `browser-window-focus`/`-blur` wiring directly, the way the "merged RefreshOnActivation" describe
// block below does; every other test in this file ignores both.
//
// `appHandlers` keeps **every** callback per event, not the newest one: a `Map` of single callbacks
// let a second `app.on('browser-window-focus', …)` overwrite the first, so the whole suite stayed
// green with the merge undone. `fireApp` below refuses to fire an event that has more than one.
const { handlers, appHandlers, sentEvents, fakeWindow, messageBox, menuItem, treeMenuItem, errorBoxes } = vi.hoisted(() => {
  const sentEvents: Array<{ channel: string; args: unknown[] }> = []
  return {
    handlers: new Map<string, IpcHandler>(),
    appHandlers: new Map<string, Array<() => void>>(),
    sentEvents,
    /** Stands in for the View-menu checkbox main ticks; `checked` is what the handler must set. */
    menuItem: { checked: true },
    treeMenuItem: { checked: true },
    errorBoxes: [] as Array<{ title: string; body: string }>,
    /** Cancel unless a test says otherwise, so no prompt in this file decides anything by accident. */
    messageBox: { response: 1 },
    fakeWindow: {
      isDestroyed: () => false,
      webContents: { send: (channel: string, ...args: unknown[]) => sentEvents.push({ channel, args }) },
    },
  }
})

vi.mock('electron', () => ({
  app: {
    on: (event: string, cb: () => void) => {
      appHandlers.set(event, [...(appHandlers.get(event) ?? []), cb])
    },
  },
  ipcMain: {
    handle: (channel: string, fn: IpcHandler) => handlers.set(channel, fn),
    on: (channel: string, fn: IpcHandler) => handlers.set(channel, fn),
  },
  BrowserWindow: { getAllWindows: () => [fakeWindow] },
  // Answers only to the real id, so a lookup by the wrong one reads as no such item.
  Menu: {
    getApplicationMenu: () => ({
      getMenuItemById: (id: string) =>
        id === 'view-show-sidebar' ? menuItem : id === 'view-show-file-tree' ? treeMenuItem : null,
    }),
  },
  shell: { showItemInFolder: () => {} },
  dialog: {
    showMessageBox: () => Promise.resolve({ response: messageBox.response }),
    showErrorBox: (title: string, body: string) => errorBoxes.push({ title, body }),
  },
}))

// The PR detector's triggers that `ipc.ts` itself calls are recorded here and never passed through, so
// no test in this file can reach a real `gh`. The rest of the wiring runs as shipped.
const pullRequestTriggers = vi.hoisted(() => ({ refreshes: 0, rejectRefresh: false, settingsChanges: [] as string[][], detector: null as unknown }))

vi.mock('../../../src/main/worktreePullRequestDetector.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/worktreePullRequestDetector.ts')>()
  return {
    ...actual,
    wirePullRequestDetector: (wiring: Parameters<typeof actual.wirePullRequestDetector>[0]) => {
      pullRequestTriggers.detector = wiring.detector
      actual.wirePullRequestDetector(wiring)
      return {
        refresh: async () => {
          pullRequestTriggers.refreshes += 1
          if (pullRequestTriggers.rejectRefresh) throw new Error('refresh failed')
        },
        settingsChanged: async (changedIDs: readonly string[]) => {
          pullRequestTriggers.settingsChanges.push([...changedIDs])
        },
      }
    },
  }
})

// The branch watcher runs as shipped; only the repo-change listener `ipc.ts` hands it is kept, so a
// test can fire it without a real `.git` to watch.
const repoChange = vi.hoisted(() => ({ listener: null as ((parentID: string) => void) | null }))

vi.mock('../../../src/main/worktreeBranchWatcher.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/worktreeBranchWatcher.ts')>()
  class RecordingWatcher extends actual.WorktreeBranchWatcher {
    override onRepoChange(listener: (parentID: string) => void): () => void {
      repoChange.listener = listener
      return super.onRepoChange(listener)
    }
  }
  return { ...actual, WorktreeBranchWatcher: RecordingWatcher }
})

// The CI poll's wiring runs as shipped, except that its detector never refreshes (so it never reads)
// and records each active edge it is handed before passing it on.
const ciWiring = vi.hoisted(() => ({ pullRequestDetector: null as unknown, actives: [] as boolean[] }))

vi.mock('../../../src/main/worktreeCIStatusDetector.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/worktreeCIStatusDetector.ts')>()
  return {
    ...actual,
    wireCIStatusDetector: (wiring: Parameters<typeof actual.wireCIStatusDetector>[0]) => {
      ciWiring.pullRequestDetector = wiring.pullRequestDetector
      const { detector } = wiring
      detector.refresh = async () => undefined
      const setActive = detector.setActive.bind(detector)
      detector.setActive = (active) => {
        ciWiring.actives.push(active)
        return setActive(active)
      }
      actual.wireCIStatusDetector(wiring)
    },
  }
})

// The sheet's pull request search is recorded, never run, so no test here reaches a real `gh`.
const searchCalls = vi.hoisted(() => [] as unknown[][])

vi.mock('../../../src/main/githubPullRequests.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/githubPullRequests.ts')>()
  return {
    ...actual,
    searchGitHubPullRequests: async (...args: unknown[]) => {
      searchCalls.push(args)
      return { status: 'ok', value: [] }
    },
  }
})

const { registerHandlers, setCliSource } = await import('../../../src/main/ipc.ts')
const { listProjects, listTasks } = await import('../../../src/main/tasksStore.ts')

/** The one callback registered for `event`. Two would mean a subscription the merge forbids. */
function fireApp(event: string): void {
  const registered = appHandlers.get(event) ?? []
  expect(registered, `expected exactly one ${event} subscription`).toHaveLength(1)
  registered[0]!()
}

let home: string
let configDir: string
let originalHome: string | undefined

// The two per-workspace stores coalesce their writes on a timer. Nothing here leaves one pending
// today, but a case that did would flush into whichever temp directory the next test set up — so
// the timers are faked and drained, as `uiStateStore.test.ts` does. Only the two functions the
// write policy uses: faking more would reach into the `fs/promises` calls every case awaits.
beforeEach(async () => {
  messageBox.response = 1
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  originalHome = process.env.HOME
  home = await mkdtemp(join(tmpdir(), 'steward-ipc-home-'))
  configDir = join(home, 'config')
  await mkdir(configDir, { recursive: true })
  process.env.HOME = home
  process.env.STEWARD_CONFIG_DIR = configDir
  handlers.clear()
  appHandlers.clear()
  sentEvents.length = 0
  pullRequestTriggers.refreshes = 0
  pullRequestTriggers.rejectRefresh = false
  pullRequestTriggers.settingsChanges.length = 0
  ciWiring.actives.length = 0
  registerHandlers()
})

afterEach(async () => {
  vi.runOnlyPendingTimers()
  vi.useRealTimers()
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  delete process.env.STEWARD_CONFIG_DIR
  await rm(home, { recursive: true, force: true })
})

async function writeWorkspaces(
  workspaces: Array<{ id: string; name: string; path: string; parentID?: string; archivedAt?: number; plainWorktree?: boolean }>,
): Promise<void> {
  await writeFile(join(configDir, 'workspaces.json'), JSON.stringify({ workspaces }))
}

describe('the task channels', () => {
  it('adds a task only to a top-level workspace, and updates and deletes it by a whole-number id', async () => {
    await writeWorkspaces([
      { id: 'w1', name: 'project', path: '~/project' },
      { id: 'w2', name: 'a-worktree', path: '~/project-worktrees/a', parentID: 'w1' },
    ])
    const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!({}, ...args)
    expect(await call('tasks:add', { project: 'w2', name: 'x', description: '' })).toBeNull()
    expect(await call('tasks:add', { project: 'nope', name: 'x', description: '' })).toBeNull()
    expect(await call('tasks:add', { project: 'w1', name: '  ', description: '' })).toBeNull()
    expect(await call('tasks:add', { project: 'w1', name: ' First ', description: 'why' })).toEqual({
      id: 1,
      project: 'w1',
      name: 'First',
      description: 'why',
      status: 'todo',
    })
    expect(await call('tasks:update', 1, { project: 'w2' })).toBeNull()
    expect(await call('tasks:update', 1, { status: 'finished' })).toBeNull()
    for (const id of [1.5, 0, -1, 2 ** 53, '1']) expect(await call('tasks:update', id, { status: 'done' })).toBeNull()
    expect(await call('tasks:update', 1, { status: 'done' })).toMatchObject({ id: 1, status: 'done' })
    expect(await call('tasks:list')).toHaveLength(1)
    expect(await call('tasks:delete', '1')).toBe(false)
    expect(await call('tasks:delete', 1)).toBe(true)
    expect(await call('tasks:list')).toEqual([])
  })
})

describe('the Tasks Folder setting', () => {
  afterEach(() => setCliSource(null))

  it('moves the tasks, the tool and the project list to the folder, and blank moves them back', async () => {
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '~/project' }])
    const source = join(configDir, 'steward.cjs')
    await writeFile(source, '#!/usr/bin/env node\n')
    setCliSource(source)
    const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!({}, ...args)
    const shared = join(configDir, 'shared')

    expect(await call('uiState:setTasksFolder', ` ${shared} `)).toBeNull()
    expect(await call('uiState:tasksFolder')).toBe(shared)
    expect(existsSync(join(shared, 'bin', 'steward'))).toBe(true)
    expect(listProjects(shared)).toEqual([{ path: join(home, 'project'), id: 'w1', name: 'project' }])

    await call('tasks:add', { project: 'w1', name: 'There', description: '' })
    expect(listTasks(shared)).toHaveLength(1)

    expect(await call('uiState:setTasksFolder', '')).toBeNull()
    expect(await call('tasks:list')).toEqual([])
    expect(existsSync(join(configDir, 'bin', 'steward'))).toBe(true)
  })

  it('refuses a path that is not a full path, and keeps the setting it had', async () => {
    const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!({}, ...args)
    expect(await call('uiState:setTasksFolder', 'Shared/steward')).toContain('Use a full path')
    expect(await call('uiState:setTasksFolder', '~other/steward')).toContain('Use a full path')
    expect(await call('uiState:tasksFolder')).toBe('')
    // Positive control: `~/…` is a full path.
    expect(await call('uiState:setTasksFolder', '~/steward-tasks')).toBeNull()
    expect(await call('uiState:tasksFolder')).toBe('~/steward-tasks')
  })

  it('stores the real path of a workspace whose path has a symbolic link in it', async () => {
    await mkdir(join(home, 'real', 'proj'), { recursive: true })
    symlinkSync(join(home, 'real'), join(home, 'link'))
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '~/link/proj' }])
    const source = join(configDir, 'steward.cjs')
    await writeFile(source, '')
    setCliSource(source)
    await handlers.get('uiState:setTasksFolder')!({}, '')
    expect(listProjects(configDir).map((row) => row.path)).toEqual([realpathSync(join(home, 'real', 'proj'))])
  })

  it('answers with the reason when the folder cannot be used', async () => {
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '~/project' }])
    const source = join(configDir, 'steward.cjs')
    await writeFile(source, '')
    setCliSource(source)
    // A file where the folder must be.
    expect(await handlers.get('uiState:setTasksFolder')!({}, join(source, 'inside'))).toEqual(expect.any(String))
  })
})

describe('the New Worktree sheet channels', () => {
  it('wires remoteLists:searchPullRequests to the search reader, with the workspace path and the query', async () => {
    searchCalls.length = 0
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '~/project' }])
    const result = await handlers.get('remoteLists:searchPullRequests')!({}, 'w1', "it's")
    expect(result).toEqual({ status: 'ok', items: [] })
    expect(searchCalls).toEqual([[join(home, 'project'), "it's", 'gh', {}, null]])
  })

  it('wires the Linear channels, refusing an invalid identifier before the store', async () => {
    expect(handlers.has('linear:keyStatus')).toBe(true)
    expect(handlers.has('linear:saveKey')).toBe(true)
    expect(await handlers.get('linear:lookUp')!({}, 'not an id')).toBeNull()
  })
})

describe('workspaces:read', () => {
  it('hands the renderer an expanded path, so a ~-spelled workspace can be compared against the absolute paths every other channel returns', async () => {
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '~/project' }])

    const read = handlers.get('workspaces:read')!
    const result = (await read({})) as ReadResult

    expect(result.ok && result.workspaces.map((workspace) => workspace.path)).toEqual([join(home, 'project')])
    expect(result.ok && result.workspaces.map((workspace) => workspace.displayPath)).toEqual(['~/project'])
  })

  it('leaves an already-absolute path alone', async () => {
    await writeWorkspaces([{ id: 'w1', name: 'project', path: join(home, 'project') }])

    const read = handlers.get('workspaces:read')!
    const result = (await read({})) as ReadResult

    expect(result.ok && result.workspaces.map((workspace) => workspace.path)).toEqual([join(home, 'project')])
  })
})

describe('files:list — tilde expansion', () => {
  it('expands a leading ~ in the dirPath the renderer sends, the same way workspaceRoot already expands the root', async () => {
    await mkdir(join(home, 'project', 'src'), { recursive: true })
    await writeFile(join(home, 'project', 'a.txt'), 'x')
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '~/project' }])

    const list = handlers.get('files:list')
    expect(list).toBeDefined()
    const result = (await list!({}, 'w1', '~/project')) as ListResult

    expect(result.kind).toBe('ok')
    expect(result.kind === 'ok' ? result.entries.map((entry) => entry.name).sort() : null).toEqual(['a.txt', 'src'])
  })

  it('still refuses a dirPath that escapes the root once the tilde is expanded', async () => {
    await mkdir(join(home, 'project'), { recursive: true })
    await mkdir(join(home, 'elsewhere'), { recursive: true })
    await writeFile(join(home, 'elsewhere', 'secret.txt'), 'secret')
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '~/project' }])

    const list = handlers.get('files:list')!
    const result = (await list({}, 'w1', '~/elsewhere')) as ListResult

    expect(result).toEqual({ kind: 'unavailable' })
  })
})

describe('files:list — unavailable vs. empty root', () => {
  it('reports a root that does not exist as unavailable, not as an empty listing', async () => {
    await writeWorkspaces([{ id: 'w1', name: 'gone', path: join(home, 'dead-mount') }])

    const list = handlers.get('files:list')!
    const result = (await list({}, 'w1', join(home, 'dead-mount'))) as ListResult

    expect(result).toEqual({ kind: 'unavailable' })
  })

  it('reports a root that is a plain file as unavailable', async () => {
    await writeFile(join(home, 'not-a-folder'), 'x')
    await writeWorkspaces([{ id: 'w1', name: 'file', path: join(home, 'not-a-folder') }])

    const list = handlers.get('files:list')!
    const result = (await list({}, 'w1', join(home, 'not-a-folder'))) as ListResult

    expect(result).toEqual({ kind: 'unavailable' })
  })

  it('reports a genuinely empty, readable root as ok with zero entries', async () => {
    await mkdir(join(home, 'project'), { recursive: true })
    await writeWorkspaces([{ id: 'w1', name: 'project', path: join(home, 'project') }])

    const list = handlers.get('files:list')!
    const result = (await list({}, 'w1', join(home, 'project'))) as ListResult

    expect(result).toEqual({ kind: 'ok', entries: [] })
  })
})

describe('files:enumerate', () => {
  it('returns an empty list for an unknown workspace id', async () => {
    await writeWorkspaces([])
    const enumerate = handlers.get('files:enumerate')!
    expect(await enumerate({}, 'no-such-workspace')).toEqual([])
  })

  it('enumerates a real workspace root, path and relativePath both correct', async () => {
    await mkdir(join(home, 'project', 'src'), { recursive: true })
    await writeFile(join(home, 'project', 'src', 'a.txt'), 'x')
    await writeWorkspaces([{ id: 'w1', name: 'project', path: join(home, 'project') }])

    const enumerate = handlers.get('files:enumerate')!
    const matches = (await enumerate({}, 'w1')) as Array<{ path: string; relativePath: string }>

    expect(matches).toContainEqual({
      path: join(home, 'project', 'src', 'a.txt'),
      relativePath: 'src/a.txt',
    })
  })
})

describe('uiState:startCommands', () => {
  it('round-trips the commands, reads unset ones as blank, and ignores a malformed payload', async () => {
    const read = handlers.get('uiState:startCommands')!
    const write = handlers.get('uiState:setStartCommands')!

    expect(await read({})).toEqual({ issue: '', pullRequest: '', handover: '' })

    await write({}, { issue: ' /fix ', pullRequest: '/review', handover: ' /pickup ' })
    expect(await read({})).toEqual({ issue: '/fix', pullRequest: '/review', handover: '/pickup' })

    await write({}, { issue: 42, pullRequest: '/other', handover: '/other' })
    await write({}, { issue: '/other', pullRequest: '/other' })
    expect(await read({})).toEqual({ issue: '/fix', pullRequest: '/review', handover: '/pickup' })

    await write({}, { issue: '', pullRequest: ' ', handover: '' })
    expect(await read({})).toEqual({ issue: '', pullRequest: '', handover: '' })
  })
})

describe('uiState:defaultClaudeCommand', () => {
  it('round-trips the command, reads an unset one as claude, and ignores a payload that is not a string', async () => {
    const read = handlers.get('uiState:defaultClaudeCommand')!
    const write = handlers.get('uiState:setDefaultClaudeCommand')!

    expect(await read({})).toBe('claude')

    await write({}, '  sv claude  ')
    expect(await read({})).toBe('sv claude')

    await write({}, 42)
    expect(await read({})).toBe('sv claude')

    // An empty command clears the setting rather than launching nothing.
    await write({}, '')
    expect(await read({})).toBe('claude')
  })
})

describe('uiState:wordWrap', () => {
  it('round-trips the setting and ignores a value that is not a boolean', async () => {
    const read = handlers.get('uiState:wordWrap')!
    const write = handlers.get('uiState:setWordWrap')!

    expect(await read({})).toBe(false)

    await write({}, true)
    expect(await read({})).toBe(true)

    await write({}, 'off')
    expect(await read({})).toBe(true)
  })
})

// `stringList` is the one filter between a renderer payload and two UI-state files on disk, so a
// hole in it loses both the folded set and the collapsed groups.
describe('uiState:setFoldedWorktrees and uiState:setCollapsedGroups', () => {
  it('keeps only the strings out of a mixed payload, and reads a non-list as nothing', async () => {
    const read = handlers.get('uiState:foldedWorktrees')!
    const write = handlers.get('uiState:setFoldedWorktrees')!

    await write({}, ['alpha2', 7, null, { id: 'beta1' }, 'beta1'])
    expect(await read({})).toEqual(['alpha2', 'beta1'])

    await write({}, 'alpha2')
    expect(await read({})).toEqual([])
  })

  it('applies the same filter to the collapsed groups, which share it', async () => {
    const read = handlers.get('uiState:collapsedGroups')!
    const write = handlers.get('uiState:setCollapsedGroups')!

    await write({}, ['Work', 42])
    expect(await read({})).toEqual(['Work'])
  })
})

describe('files:pathKind and files:bytes', () => {
  it('tells a file, a directory and a vanished path apart, expanding a tilde on the way', async () => {
    await mkdir(join(home, 'project', 'src'), { recursive: true })
    await writeFile(join(home, 'project', 'a.txt'), 'x')
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '~/project' }])
    const pathKind = handlers.get('files:pathKind')

    expect(await pathKind?.(null, 'w1', '~/project/a.txt')).toBe('file')
    expect(await pathKind?.(null, 'w1', '~/project/src')).toBe('directory')
    expect(await pathKind?.(null, 'w1', '~/project/nope.txt')).toBe('missing')
  })

  // The same boundary `list`, `read` and `write` enforce, and the reason the bytes go through the
  // main process at all: a preview must not be a way to read anything the rest of the bridge won't.
  it('refuses a path outside the workspace, and an unknown workspace, from both', async () => {
    await mkdir(join(home, 'project'), { recursive: true })
    await writeFile(join(home, 'secret.txt'), 'private')
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '~/project' }])
    const pathKind = handlers.get('files:pathKind')
    const bytes = handlers.get('files:bytes')

    expect(await pathKind?.(null, 'w1', join(home, 'project', '..', 'secret.txt'))).toBe('missing')
    expect(await bytes?.(null, 'w1', join(home, 'project', '..', 'secret.txt'))).toBeNull()
    expect(await pathKind?.(null, 'w1', join(home, 'secret.txt'))).toBe('missing')
    expect(await bytes?.(null, 'w1', join(home, 'secret.txt'))).toBeNull()
    expect(await pathKind?.(null, 'nope', join(home, 'project'))).toBe('missing')
    expect(await bytes?.(null, 'nope', join(home, 'project'))).toBeNull()
  })

  it('hands back the file’s bytes verbatim, not a decode of them', async () => {
    await mkdir(join(home, 'project'), { recursive: true })
    // Bytes that are not valid UTF-8: `files:read` classifies this as nonText, which is exactly
    // what routes it here, so a lossy round trip would corrupt every image it previews.
    await writeFile(join(home, 'project', 'a.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]))
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '~/project' }])

    const bytes = await handlers.get('files:bytes')?.(null, 'w1', join(home, 'project', 'a.png'))
    expect([...(bytes as Uint8Array)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff])
  })
})

describe('uiState:markdownPreviewRatio', () => {
  it('round-trips a number and writes nothing for anything else', async () => {
    const read = handlers.get('uiState:markdownPreviewRatio')!
    const write = handlers.get('uiState:setMarkdownPreviewRatio')!
    expect(await read({})).toBe(0.5)
    await write({}, 0.3)
    expect(await read({})).toBe(0.3)
    await write({}, '0.7')
    expect(await read({})).toBe(0.3)
  })
})

describe('uiState:columnRatios and uiState:openFiles', () => {
  it('round-trips both per workspace and refuses a payload that is not what it claims to be', async () => {
    await writeFile(join(home, 'open.txt'), 'x')
    const readRatios = handlers.get('uiState:columnRatios')!
    const writeRatios = handlers.get('uiState:setColumnRatios')!
    const readTabs = handlers.get('uiState:openFiles')!
    const writeTabs = handlers.get('uiState:setOpenFiles')!

    expect(await readRatios({}, 'w1')).toBeNull()
    expect(await readTabs({}, 'w1')).toBeNull()

    writeRatios({}, 'w1', { tree: 0.3, viewer: 0.4 })
    expect(await readRatios({}, 'w1')).toEqual({ tree: 0.3, viewer: 0.4 })
    expect(await readRatios({}, 'w2')).toBeNull()

    writeTabs({}, 'w1', { openFiles: [{ url: join(home, 'open.txt'), isPreview: true }], activeURL: null })
    expect(await readTabs({}, 'w1')).toEqual({
      openFiles: [{ url: join(home, 'open.txt'), isPreview: true }],
      activeURL: null,
    })

    // Neither channel may be talked into writing something the next launch would have to survive.
    writeRatios({}, 'w2', { tree: 'wide', viewer: 0.4 })
    writeTabs({}, 'w2', 'not a snapshot')
    expect(await readRatios({}, 'w2')).toBeNull()
    expect(await readTabs({}, 'w2')).toBeNull()
  })

  // The stored path is whatever the renderer had, and a workspace path can carry a `~`; the
  // existence check has to expand it or every tab would look like a file that has gone.
  it('expands a tilde before deciding whether a stored file still exists', async () => {
    await writeFile(join(home, 'tilde.txt'), 'x')
    const readTabs = handlers.get('uiState:openFiles')!
    const writeTabs = handlers.get('uiState:setOpenFiles')!

    writeTabs({}, 'w1', {
      openFiles: [
        { url: '~/tilde.txt', isPreview: false },
        { url: '~/absent.txt', isPreview: false },
      ],
      activeURL: '~/absent.txt',
    })

    expect(await readTabs({}, 'w1')).toEqual({
      openFiles: [{ url: '~/tilde.txt', isPreview: false }],
      activeURL: '~/tilde.txt',
    })
  })
})

describe('git:status', () => {
  function git(args: string[], cwd: string): void {
    execFileSync('/usr/bin/git', args, { cwd })
  }

  async function makeRepo(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true })
    git(['init', '-q'], dir)
    git(['config', 'user.email', 'test@example.com'], dir)
    git(['config', 'user.name', 'Test'], dir)
    await writeFile(join(dir, 'tracked.txt'), 'baseline\n')
    git(['add', '-A'], dir)
    git(['commit', '-qm', 'init'], dir)
  }

  it('resolves the workspace id to a root and runs status there, end to end', async () => {
    const repo = join(home, 'repo')
    await makeRepo(repo)
    await writeFile(join(repo, 'new.txt'), 'x\n')
    await writeWorkspaces([{ id: 'w1', name: 'repo', path: repo }])

    const status = handlers.get('git:status')!
    const result = (await status({}, 'w1')) as WorkspaceGitStatus

    expect(result.repositoryRoot).not.toBeNull()
    expect(result.unstaged.map((s) => s.path)).toEqual(['new.txt'])
    expect(result.statusUnreadable).toBe(false)
  })

  it('returns notARepositoryStatus for an unknown workspace id', async () => {
    const status = handlers.get('git:status')!
    expect(await status({}, 'does-not-exist')).toEqual(notARepositoryStatus)
  })

  it('rejects a non-string workspace id instead of passing it through', async () => {
    const status = handlers.get('git:status')!
    // MUTATION: dropping the handler's own `typeof workspaceID !== 'string'` guard survives today
    // only because `workspaceRoot()` happens to re-check the type too — this pins the handler's own
    // check, not that incidental downstream one.
    expect(await status({}, 42)).toEqual(notARepositoryStatus)
    expect(await status({}, null)).toEqual(notARepositoryStatus)
    expect(await status({}, { evil: true })).toEqual(notARepositoryStatus)
  })

  it('threads the cached repository root from one call into the next', async () => {
    const repoA = join(home, 'repoA')
    const repoB = join(home, 'repoB')
    await makeRepo(repoA)
    await makeRepo(repoB)
    await writeFile(join(repoB, 'onlyInB.txt'), 'x\n')
    await writeWorkspaces([{ id: 'w1', name: 'repo', path: repoA }])
    const status = handlers.get('git:status')!

    const first = (await status({}, 'w1')) as WorkspaceGitStatus
    expect(first.repositoryRoot).not.toBeNull()

    // Same workspace id, now pointed at a completely different, unrelated real repo — the root the
    // handler cached for 'w1' after the first call is repoA's, not repoB's.
    await writeWorkspaces([{ id: 'w1', name: 'repo', path: repoB }])
    const second = (await status({}, 'w1')) as WorkspaceGitStatus

    // MUTATION: if the handler never threaded the cache into `readGitStatus` (always passed `null`),
    // this would be repoB's own freshly-discovered root instead of the stale cached repoA one.
    expect(second.repositoryRoot).toBe(first.repositoryRoot)
    // The status read itself still ran against the *current* root (repoB) — only the label is stale.
    expect(second.unstaged.map((s) => s.path)).toEqual(['onlyInB.txt'])
  })
})

describe('git:stage / git:unstage / git:discard', () => {
  function git(args: string[], cwd: string): void {
    execFileSync('/usr/bin/git', args, { cwd })
  }

  async function makeRepo(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true })
    git(['init', '-q'], dir)
    git(['config', 'user.email', 'test@example.com'], dir)
    git(['config', 'user.name', 'Test'], dir)
    await writeFile(join(dir, 'tracked.txt'), 'baseline\n')
    git(['add', '-A'], dir)
    git(['commit', '-qm', 'init'], dir)
  }

  function porcelain(dir: string): string {
    return execFileSync('/usr/bin/git', ['status', '--porcelain'], { cwd: dir }).toString('utf8').replace(/\n+$/, '')
  }

  function fileStatus(overrides: Partial<GitFileStatus> = {}): GitFileStatus {
    return { kind: 'modified', path: 'tracked.txt', originalPath: null, pathIsValid: true, ...overrides }
  }

  it('stages a path against the resolved repository root', async () => {
    const repo = join(home, 'repo')
    await makeRepo(repo)
    await writeFile(join(repo, 'tracked.txt'), 'changed\n')
    await writeWorkspaces([{ id: 'w1', name: 'repo', path: repo }])

    const result = (await handlers.get('git:stage')!({}, 'w1', 'tracked.txt')) as GitWriteOutcome

    expect(result.ok).toBe(true)
    expect(porcelain(repo)).toBe('M  tracked.txt')
  })

  it('unstages a path, leaving the working tree untouched', async () => {
    const repo = join(home, 'repo')
    await makeRepo(repo)
    await writeFile(join(repo, 'tracked.txt'), 'changed\n')
    git(['add', 'tracked.txt'], repo)
    await writeWorkspaces([{ id: 'w1', name: 'repo', path: repo }])

    const result = (await handlers.get('git:unstage')!({}, 'w1', 'tracked.txt')) as GitWriteOutcome

    expect(result.ok).toBe(true)
    expect(porcelain(repo)).toBe(' M tracked.txt')
  })

  it('discards an untracked file, permanently deleting it', async () => {
    const repo = join(home, 'repo')
    await makeRepo(repo)
    await writeFile(join(repo, 'junk.txt'), 'junk\n')
    await writeWorkspaces([{ id: 'w1', name: 'repo', path: repo }])

    const result = (await handlers.get('git:discard')!(
      {},
      'w1',
      fileStatus({ kind: 'untracked', path: 'junk.txt' }),
      false,
    )) as GitWriteOutcome

    expect(result.ok).toBe(true)
    expect(porcelain(repo)).toBe('')
    await expect(readFile(join(repo, 'junk.txt'))).rejects.toThrow()
  })

  // MUTATION: passing the workspace root instead of the resolved repository root to `runGit` would
  // still often work at the repo's own top level — this only fails that way, since the write must
  // see a file that lives outside the (nested) workspace root but inside the real repo root.
  it('runs the write in the repository root, not the workspace root, for a nested workspace', async () => {
    const repo = join(home, 'repo')
    const nested = join(repo, 'nested')
    await makeRepo(repo)
    await mkdir(nested, { recursive: true })
    await writeFile(join(repo, 'outer.txt'), 'x\n')
    git(['add', '-A'], repo)
    git(['commit', '-qm', 'add outer'], repo)
    await writeFile(join(repo, 'outer.txt'), 'changed\n')
    await writeWorkspaces([{ id: 'w1', name: 'nested', path: nested }])

    const result = (await handlers.get('git:stage')!({}, 'w1', 'outer.txt')) as GitWriteOutcome

    expect(result.ok).toBe(true)
    expect(porcelain(repo)).toBe('M  outer.txt')
  })

  // The Activity pane is keyed by workspace root; a nested workspace's write runs in the
  // repository root above it (the test just above this one). Without `attributedTo`, the entry
  // would file under the repo root's key instead — a ring the pane, keyed by `nested`, never
  // reads.
  //
  // MUTATION: passing `resolved.repo` instead of `resolved.root` as the third argument to `stage`
  // in ipc.ts's `git:stage` handler leaves this red — the entry lands under the repo root's key,
  // and `(await recordedRuns(activityKey(nested)))` comes back empty.
  it('files a nested workspace\'s write under the workspace root, not the repository root', async () => {
    freshActivityLog()
    const repo = join(home, 'repo')
    const nested = join(repo, 'nested')
    await makeRepo(repo)
    await mkdir(nested, { recursive: true })
    await writeWorkspaces([{ id: 'w1', name: 'nested', path: nested }])

    await handlers.get('git:stage')!({}, 'w1', 'tracked.txt')

    // Both the root-discovery `rev-parse` (already attributed to `nested` by default, since it
    // runs with cwd `nested`) and the `add` write itself (attributed via `attributedTo`) land
    // here — none of it under the repository root.
    expect((await recordedRuns(await activityKey(repo)))).toEqual([])
    const commands = (await recordedRuns(await activityKey(nested))).map((e) => e.command)
    expect(commands).toContain('git add -- tracked.txt')
  })

  it('resolves the repository root itself when no prior git:status call cached it', async () => {
    const repo = join(home, 'repo')
    await makeRepo(repo)
    await writeFile(join(repo, 'tracked.txt'), 'changed\n')
    await writeWorkspaces([{ id: 'w1', name: 'repo', path: repo }])

    // No `git:status` call first — the cache is empty, forcing `resolveRepoRoot` to discover it.
    const result = (await handlers.get('git:stage')!({}, 'w1', 'tracked.txt')) as GitWriteOutcome

    expect(result.ok).toBe(true)
    expect(porcelain(repo)).toBe('M  tracked.txt')
  })

  it('fails without running git for an unknown workspace id', async () => {
    const result = (await handlers.get('git:stage')!({}, 'does-not-exist', 'tracked.txt')) as GitWriteOutcome
    expect(result.ok).toBe(false)
    expect(!result.ok && result.message).toContain('not a git repository')
  })

  it('rejects a non-string path instead of passing it through', async () => {
    const repo = join(home, 'repo')
    await makeRepo(repo)
    await writeWorkspaces([{ id: 'w1', name: 'repo', path: repo }])

    const result = (await handlers.get('git:stage')!({}, 'w1', 42)) as GitWriteOutcome
    expect(result.ok).toBe(false)
  })

  it('rejects a malformed status object for discard rather than passing it to git', async () => {
    const repo = join(home, 'repo')
    await makeRepo(repo)
    await writeWorkspaces([{ id: 'w1', name: 'repo', path: repo }])

    const result = (await handlers.get('git:discard')!({}, 'w1', { kind: 'not-a-real-kind' }, false)) as GitWriteOutcome
    expect(result.ok).toBe(false)
  })

  // MUTATION: deleting the `GIT_FILE_KINDS.has(candidate.kind)` line alone stays green on the test
  // above (which is also missing `path`) — this object is well-formed except for `kind`.
  it('rejects a discard status object whose kind is not a real GitFileKind', async () => {
    const repo = join(home, 'repo')
    await makeRepo(repo)
    await writeWorkspaces([{ id: 'w1', name: 'repo', path: repo }])

    const result = (await handlers.get('git:discard')!(
      {},
      'w1',
      { kind: 'bogus', path: 'tracked.txt', originalPath: null, pathIsValid: true },
      false,
    )) as GitWriteOutcome
    expect(result.ok).toBe(false)
  })

  // MUTATION: deleting the `typeof candidate.pathIsValid === 'boolean'` check alone stays green
  // without this — this object is otherwise well-formed.
  it('rejects a discard status object whose pathIsValid is not a boolean', async () => {
    const repo = join(home, 'repo')
    await makeRepo(repo)
    await writeWorkspaces([{ id: 'w1', name: 'repo', path: repo }])

    const result = (await handlers.get('git:discard')!(
      {},
      'w1',
      { kind: 'modified', path: 'tracked.txt', originalPath: null, pathIsValid: 'yes' },
      false,
    )) as GitWriteOutcome
    expect(result.ok).toBe(false)
  })

  // Finding 1: `resolveRepoRoot` must not trust a cached root as a write's cwd — `git:status` only
  // uses it as a label and re-discovers on failure, but a write has no such fallback, so a stale
  // cache would run a destructive command in the wrong repository.
  describe('re-discovering the repository root before a write', () => {
    it('does not write into a stale cached root once the workspace points at a different repository', async () => {
      const repoA = join(home, 'repoA')
      const repoB = join(home, 'repoB')
      await makeRepo(repoA)
      await makeRepo(repoB)
      await writeFile(join(repoB, 'tracked.txt'), 'changed\n')
      await writeWorkspaces([{ id: 'w1', name: 'repo', path: repoA }])
      // Warms `gitRoots` with repoA's root.
      await handlers.get('git:status')!({}, 'w1')

      // The workspace is repointed at repoB with no further `git:status` call in between.
      await writeWorkspaces([{ id: 'w1', name: 'repo', path: repoB }])

      const result = (await handlers.get('git:stage')!({}, 'w1', 'tracked.txt')) as GitWriteOutcome

      expect(result.ok).toBe(true)
      // MUTATION: reading `gitRoots.get(workspaceID)` first (trusting the cache) writes this into
      // the stale repoA instead — repoA's `tracked.txt` is untouched (already committed, unmodified),
      // so the stage silently no-ops there and neither repo shows the staged change.
      expect(porcelain(repoB)).toBe('M  tracked.txt')
      expect(porcelain(repoA)).toBe('')
    })

    it('fails loudly rather than writing into a repository root that no longer exists on disk', async () => {
      const repo = join(home, 'repo')
      await makeRepo(repo)
      await writeWorkspaces([{ id: 'w1', name: 'repo', path: repo }])
      await handlers.get('git:status')!({}, 'w1') // warms the cache

      await rm(repo, { recursive: true, force: true }) // the repo vanishes from under the cached root

      const result = (await handlers.get('git:stage')!({}, 'w1', 'tracked.txt')) as GitWriteOutcome

      expect(result.ok).toBe(false)
      expect(!result.ok && result.message).toContain('not a git repository')
    })
  })
})

describe('a change under a repo’s .git', () => {
  it('asks the repo and each of its worktrees, and nothing else, to read status again', async () => {
    await writeWorkspaces([
      { id: 'repo', name: 'repo', path: '~/repo' },
      { id: 'wt', name: 'wt', path: '~/repo-worktrees/wt', parentID: 'repo' },
      { id: 'other', name: 'other', path: '~/other' },
    ])
    sentEvents.length = 0

    repoChange.listener!('repo')
    await vi.waitFor(() => expect(sentEvents.filter((sent) => sent.channel === 'files:changed')).toHaveLength(2))

    expect(sentEvents.filter((sent) => sent.channel === 'files:changed').map((sent) => sent.args)).toEqual([
      ['repo', { paths: [], treeChanged: false, statusChanged: true, refsChanged: true }],
      ['wt', { paths: [], treeChanged: false, statusChanged: true, refsChanged: true }],
    ])
  })
})

describe('git:diff', () => {
  function git(args: string[], cwd: string): void {
    execFileSync('/usr/bin/git', args, { cwd })
  }

  async function makeRepo(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true })
    git(['init', '-q'], dir)
    git(['config', 'user.email', 'test@example.com'], dir)
    git(['config', 'user.name', 'Test'], dir)
    await writeFile(join(dir, 'tracked.txt'), 'baseline\n')
    git(['add', '-A'], dir)
    git(['commit', '-qm', 'init'], dir)
  }

  function fileStatus(overrides: Partial<GitFileStatus> = {}): GitFileStatus {
    return { kind: 'modified', path: 'tracked.txt', originalPath: null, pathIsValid: true, ...overrides }
  }

  it('reads a diff against the resolved repository root', async () => {
    const repo = join(home, 'repo')
    await makeRepo(repo)
    await writeFile(join(repo, 'tracked.txt'), 'baseline\nchanged\n')
    await writeWorkspaces([{ id: 'w1', name: 'repo', path: repo }])

    const result = (await handlers.get('git:diff')!({}, 'w1', fileStatus(), 'unstaged')) as GitDiffResult

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'index', text: 'baseline\n' },
      modified: { title: 'worktree', text: 'baseline\nchanged\n' },
    })
  })

  // Every prior case in this describe block passed `false` — the handler's `staged`
  // argument itself had no test, and hardcoding `false` inside the handler (ignoring the caller's
  // value) stayed green. Staging one change and leaving a *different* one unstaged gives `staged:
  // true` and `staged: false` genuinely different correct answers, so the two can't be confused.
  it('reads a staged diff when the caller asks for one', async () => {
    const repo = join(home, 'repo')
    await makeRepo(repo)
    await writeFile(join(repo, 'tracked.txt'), 'baseline\nstaged\n')
    git(['add', 'tracked.txt'], repo)
    await writeFile(join(repo, 'tracked.txt'), 'baseline\nstaged\nunstaged too\n')
    await writeWorkspaces([{ id: 'w1', name: 'repo', path: repo }])

    const result = (await handlers.get('git:diff')!({}, 'w1', fileStatus(), 'staged')) as GitDiffResult

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'HEAD', text: 'baseline\n' },
      modified: { title: 'index', text: 'baseline\nstaged\n' },
    })
  })

  // MUTATION: passing the workspace root instead of the resolved repository root would read the
  // wrong file for a nested workspace, the same case `git:stage` above guards against.
  it('runs the diff in the repository root, not the workspace root, for a nested workspace', async () => {
    const repo = join(home, 'repo')
    const nested = join(repo, 'nested')
    await makeRepo(repo)
    await mkdir(nested, { recursive: true })
    await writeFile(join(repo, 'outer.txt'), 'x\n')
    git(['add', '-A'], repo)
    git(['commit', '-qm', 'add outer'], repo)
    await writeFile(join(repo, 'outer.txt'), 'y\n')
    await writeWorkspaces([{ id: 'w1', name: 'nested', path: nested }])

    const result = (await handlers.get('git:diff')!({}, 'w1', fileStatus({ path: 'outer.txt' }), 'unstaged')) as GitDiffResult

    expect(result).toEqual({
      kind: 'diff',
      original: { title: 'index', text: 'x\n' },
      modified: { title: 'worktree', text: 'y\n' },
    })
  })

  it('fails without running git for an unknown workspace id', async () => {
    const result = (await handlers.get('git:diff')!({}, 'does-not-exist', fileStatus(), 'unstaged')) as GitDiffResult
    expect(result.kind).toBe('error')
    expect(result.kind === 'error' && result.message).toContain('not a git repository')
  })

  it('rejects a malformed status object rather than passing it to git', async () => {
    const repo = join(home, 'repo')
    await makeRepo(repo)
    await writeWorkspaces([{ id: 'w1', name: 'repo', path: repo }])

    const result = (await handlers.get('git:diff')!({}, 'w1', { kind: 'not-a-real-kind' }, 'unstaged')) as GitDiffResult
    expect(result.kind).toBe('error')
  })

  // MUTATION: routing this handler through `gitQueue.run` (like stage/unstage/discard) would pass
  // every outcome test above unnoticed — the queue only serializes, it never changes a result. Caught
  // here by spying on the queue itself: `git:diff` must never call it, only the three writes do.
  it('does not go through gitQueue — reads are never serialized against writes', async () => {
    const { gitQueue } = await import('../../../src/main/git.ts')
    const runSpy = vi.spyOn(gitQueue, 'run')
    const repo = join(home, 'repo')
    await makeRepo(repo)
    await writeWorkspaces([{ id: 'w1', name: 'repo', path: repo }])

    await handlers.get('git:diff')!({}, 'w1', fileStatus(), 'unstaged')
    expect(runSpy).not.toHaveBeenCalled()

    await handlers.get('git:stage')!({}, 'w1', 'tracked.txt')
    expect(runSpy).toHaveBeenCalledTimes(1)

    runSpy.mockRestore()
  })
})

describe('git:log / git:commitFiles / git:commitDiff', () => {
  async function makeRepo(dir: string): Promise<string> {
    await mkdir(dir, { recursive: true })
    const git = (args: string[]): string => execFileSync('/usr/bin/git', args, { cwd: dir }).toString().trim()
    git(['init', '-q'])
    git(['config', 'user.email', 'test@example.com'])
    git(['config', 'user.name', 'Test'])
    await writeFile(join(dir, 'a.txt'), 'one\n')
    git(['add', '-A'])
    git(['commit', '-qm', 'init'])
    return git(['rev-parse', 'HEAD'])
  }

  const REFUSAL = { kind: 'error', message: 'Could not read diff: invalid request.' }

  it.each(['--output=/tmp/x', 'HEAD', 'abc', 42])('refuses %j as a commit hash without running git', async (bad) => {
    const repo = join(home, 'repo')
    await makeRepo(repo)
    await writeWorkspaces([{ id: 'w1', name: 'repo', path: repo }])
    const before = (await recordedRuns(await activityKey(repo))).length

    expect(await handlers.get('git:commitFiles')!({}, 'w1', bad)).toBeNull()
    expect(await handlers.get('git:commitDiff')!({}, 'w1', bad, 'a.txt')).toEqual(REFUSAL)
    expect((await recordedRuns(await activityKey(repo))).length).toBe(before)
  })

  it('refuses a missing or empty path for commitDiff', async () => {
    const repo = join(home, 'repo')
    const hash = await makeRepo(repo)
    await writeWorkspaces([{ id: 'w1', name: 'repo', path: repo }])
    expect(await handlers.get('git:commitDiff')!({}, 'w1', hash, '')).toEqual(REFUSAL)
    expect(await handlers.get('git:commitDiff')!({}, 'w1', hash, 7)).toEqual(REFUSAL)
  })

  it.each([-1, 0, 1.5, '50', 10001, NaN])('returns the empty log for limit %j', async (bad) => {
    const repo = join(home, 'repo')
    await makeRepo(repo)
    await writeWorkspaces([{ id: 'w1', name: 'repo', path: repo }])
    expect(await handlers.get('git:log')!({}, 'w1', bad)).toEqual(EMPTY_LOG)
  })

  it('reads the log, a commit\'s files and its diff through the resolved root', async () => {
    const repo = join(home, 'repo')
    const hash = await makeRepo(repo)
    await writeWorkspaces([{ id: 'w1', name: 'repo', path: repo }])

    const log = (await handlers.get('git:log')!({}, 'w1', 10)) as GitLog
    expect(log.commits.map((c) => c.hash)).toEqual([hash])
    const files = (await handlers.get('git:commitFiles')!({}, 'w1', hash)) as GitFileStatus[]
    expect(files.map((f) => f.path)).toEqual(['a.txt'])
    const diff = (await handlers.get('git:commitDiff')!({}, 'w1', hash, 'a.txt')) as GitDiffResult
    expect(diff.kind).toBe('diff')
  })

  it('answers for an unknown workspace without throwing', async () => {
    expect(await handlers.get('git:log')!({}, 'nope', 10)).toEqual(EMPTY_LOG)
    expect(await handlers.get('git:commitFiles')!({}, 'nope', 'a'.repeat(40))).toBeNull()
    const r = (await handlers.get('git:commitDiff')!({}, 'nope', 'a'.repeat(40), 'a.txt')) as GitDiffResult
    expect(r.kind).toBe('error')
  })
})

describe('git:fetch / git:pull / git:push', () => {
  function git(args: string[], cwd: string): void {
    execFileSync('/usr/bin/git', args, { cwd })
  }

  function revParse(ref: string, cwd: string): string {
    return execFileSync('/usr/bin/git', ['rev-parse', ref], { cwd }).toString('utf8').trim()
  }

  /** A bare local `origin` plus a clone (`repo`), upstream already configured on `main`. */
  async function makeOriginAndClone(): Promise<{ origin: string; repo: string }> {
    const origin = join(home, 'origin')
    const repo = join(home, 'repo')
    await mkdir(origin, { recursive: true })
    git(['init', '--bare', '-q'], origin)
    await mkdir(repo, { recursive: true })
    git(['init', '-q'], repo)
    git(['remote', 'add', 'origin', origin], repo)
    git(['config', 'user.email', 'test@example.com'], repo)
    git(['config', 'user.name', 'Test'], repo)
    await writeFile(join(repo, 'tracked.txt'), 'baseline\n')
    git(['add', '-A'], repo)
    git(['commit', '-qm', 'init'], repo)
    git(['branch', '-M', 'main'], repo)
    git(['push', '-q', '-u', 'origin', 'main'], repo)
    return { origin, repo }
  }

  // The workspace sits below the repo root — the same shape as `git:stage`'s nested-workspace case
  // above — so the channel has to resolve and re-discover a real repository root end to end rather
  // than trust the raw workspace path.
  it('runs fetch, pull, and push in the resolved repository root for a nested workspace', async () => {
    const { origin, repo } = await makeOriginAndClone()
    const nested = join(repo, 'nested')
    await mkdir(nested, { recursive: true })
    await writeWorkspaces([{ id: 'w1', name: 'nested', path: nested }])

    const otherClone = join(home, 'other-clone')
    git(['clone', '-q', origin, otherClone], home)
    git(['config', 'user.email', 'test@example.com'], otherClone)
    git(['config', 'user.name', 'Test'], otherClone)
    await writeFile(join(otherClone, 'tracked.txt'), 'from origin\n')
    git(['commit', '-qam', 'remote commit'], otherClone)
    git(['push', '-q'], otherClone)
    const remoteCommit = revParse('HEAD', otherClone)

    const fetchResult = (await handlers.get('git:fetch')!({}, 'w1')) as GitNetworkOutcome
    expect(fetchResult.ok).toBe(true)
    expect(revParse('origin/main', repo)).toBe(remoteCommit)

    const pullResult = (await handlers.get('git:pull')!({}, 'w1')) as GitNetworkOutcome
    expect(pullResult.ok).toBe(true)
    expect(revParse('HEAD', repo)).toBe(remoteCommit)

    await writeFile(join(repo, 'tracked.txt'), 'local change\n')
    git(['commit', '-qam', 'local commit'], repo)
    const localCommit = revParse('HEAD', repo)

    const pushResult = (await handlers.get('git:push')!({}, 'w1')) as GitNetworkOutcome
    expect(pushResult.ok).toBe(true)
    expect(revParse('main', origin)).toBe(localCommit)
  })

  it('fails without running git, with the channel-specific message, for an unknown workspace id', async () => {
    for (const [channel, verb] of [
      ['git:fetch', 'fetch'],
      ['git:pull', 'pull'],
      ['git:push', 'push'],
    ] as const) {
      const result = (await handlers.get(channel)!({}, 'does-not-exist')) as GitNetworkOutcome
      expect(result.ok).toBe(false)
      expect(!result.ok && result.message).toBe(`Could not ${verb}: not a git repository.`)
    }
  })

  it('rejects a non-string workspace id without running git', async () => {
    for (const [channel, verb] of [
      ['git:fetch', 'fetch'],
      ['git:pull', 'pull'],
      ['git:push', 'push'],
    ] as const) {
      const result = (await handlers.get(channel)!({}, 42)) as GitNetworkOutcome
      expect(result.ok).toBe(false)
      expect(!result.ok && result.message).toBe(`Could not ${verb}: invalid request.`)
    }
  })
})

describe('activity:log', () => {
  beforeEach(() => {
    freshActivityLog()
  })

  // MUTATION: reading with `root` in place of `activityKey(root)` survives every other case in
  // this file, since none of them reaches the workspace root through a symlink. This one does, so
  // the raw root and its activityKey differ and only the resolved read finds the entry.
  it('resolves the workspace root through activityKey before reading, so a symlinked root sees entries filed under its real path', async () => {
    const real = join(home, 'real')
    const link = join(home, 'link')
    await mkdir(real, { recursive: true })
    symlinkSync(real, link)
    await writeWorkspaces([{ id: 'w1', name: 'link', path: link }])
    recordGitRun(
      { args: ['status'], directory: real, startedAt: Date.now(), status: 0, timedOut: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), launchErrorMessage: '' },
      await activityKey(real),
    )

    const log = (await handlers.get('activity:log')!({}, 'w1')) as { path: string; text: string }

    expect(log.path).toBe(activityLogPath(await activityKey(real)))
    expect(log.text).toContain('$ git status\n')
  })

  it('returns null for an unknown workspace id', async () => {
    expect(await handlers.get('activity:log')!({}, 'does-not-exist')).toBeNull()
  })
})

describe('the merged RefreshOnActivation (branch cache + Activity pane)', () => {
  // Everything that wants the app's return to
  // the foreground — the branch cache, the Activity pane, the archive purge, auto-pull — rides this
  // one instance. A second subscription would give the newcomer its own unthrottled edge.
  it('subscribes to each app activation event exactly once', () => {
    expect(appHandlers.get('browser-window-focus')).toHaveLength(1)
    expect(appHandlers.get('browser-window-blur')).toHaveLength(1)
  })

  // Asserts the gating, not merely the event's presence: a broadcast moved out of the throttled
  // callback (firing once, unconditionally, at registration) would make `sentEvents` already
  // contain `'activity:refresh'` before either `app.on` callback ever runs, failing the first
  // assertion below.
  it('fires activity:refresh only on a real foreground return, and suppresses a second return inside the throttle window', async () => {
    expect(sentEvents.some((event) => event.channel === 'activity:refresh')).toBe(false)

    fireApp('browser-window-focus')
    expect(sentEvents.filter((event) => event.channel === 'activity:refresh')).toHaveLength(1)

    // A genuine second return — blur, then focus again — still lands well inside the 60s
    // throttle, so it must not fire again. `windowBlurred` defers marking the app inactive to a
    // real `setImmediate` (never faked here, unlike `setTimeout`/`clearTimeout`), so that tick is
    // awaited before the refocus.
    fireApp('browser-window-blur')
    await new Promise((resolve) => setImmediate(resolve))
    fireApp('browser-window-focus')
    expect(sentEvents.filter((event) => event.channel === 'activity:refresh')).toHaveLength(1)
  })

  it('fires remoteLists:refresh on the same throttled foreground return', async () => {
    expect(sentEvents.some((event) => event.channel === 'remoteLists:refresh')).toBe(false)
    fireApp('browser-window-focus')
    expect(sentEvents.filter((event) => event.channel === 'remoteLists:refresh')).toHaveLength(1)
    fireApp('browser-window-blur')
    await new Promise((resolve) => setImmediate(resolve))
    fireApp('browser-window-focus')
    expect(sentEvents.filter((event) => event.channel === 'remoteLists:refresh')).toHaveLength(1)
  })
})

/**
 * Auto-pull's two triggers, both driven through the real wiring — a rule reachable through
 * several entry points is tested at every entry point. The policy itself is `autoPull.test.ts`'s;
 * what these prove is that each trigger reaches it and that its status map is what goes on the bus.
 *
 * No network and no real repository: a folder with an empty `.git` passes `readGitRepoIDs`'s own
 * predicate (a `stat` of `.git`), and `pullBranch`'s local `rev-parse @{u}` preflight then refuses
 * it — the skip path, which never runs `git pull` at all.
 */
describe('auto-pull triggers', () => {
  function pushedStatuses(): Array<Record<string, unknown>> {
    return sentEvents
      .filter((event) => event.channel === 'autoPull:state')
      .map((event) => event.args[0] as Record<string, unknown>)
  }

  // The wait below is on a real `git rev-parse` spawn, which a `setImmediate` poll outruns — so
  // this block runs on real timers and hands the file's fake ones back before its own teardown.
  beforeEach(() => {
    vi.useRealTimers()
  })
  afterEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })

  /** Bounded poll: `count` status pushes, or `tries` × 5ms — the short wait is for the cases that
   *  assert nothing was pushed, which would otherwise pay the full timeout every run. */
  async function settleStatuses(count: number, tries = 200): Promise<Array<Record<string, unknown>>> {
    for (let i = 0; i < tries && pushedStatuses().length < count; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    return pushedStatuses()
  }

  async function writeGitWorkspace(): Promise<void> {
    await mkdir(join(home, 'project', '.git'), { recursive: true })
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '~/project' }])
  }

  it('pulls the workspace the renderer says became active, and broadcasts the status map', async () => {
    await writeGitWorkspace()

    handlers.get('workspaces:activated')!({}, 'w1')

    const pushes = await settleStatuses(2)
    expect(pushes[0]).toEqual({ w1: { kind: 'inProgress' } })
    // The skip (no upstream) clears rather than lighting a warning on every activation.
    expect(pushes[pushes.length - 1]).toEqual({})
  })

  /**
   * The payload guard protects the **memory**, not the silence: `activate` records the id before it
   * validates anything, so one non-string send would pin the foreground trigger to a garbage id for
   * the rest of the session and the workspace the user actually selected would never pull again.
   * A test that only asserts the bad send pulls nothing passes with no guard at all — `42` names no
   * workspace either way.
   */
  it('ignores an activation whose payload is not a string, and keeps the id it remembered', async () => {
    // No config yet, so this activation records `w1` without pulling or stamping the throttle.
    handlers.get('workspaces:activated')!({}, 'w1')
    await settleStatuses(1, 10)
    expect(pushedStatuses()).toEqual([])

    handlers.get('workspaces:activated')!({}, 42)
    await settleStatuses(1, 10)
    expect(pushedStatuses()).toEqual([])

    await writeGitWorkspace()
    fireApp('browser-window-focus')

    // Waits for the pull to finish as well as start, so nothing is left in flight to push into the
    // next test's `sentEvents` — the fake window outlives each `registerHandlers`.
    const pushes = await settleStatuses(2)
    expect(pushes[0]).toEqual({ w1: { kind: 'inProgress' } })
  })

  // The foreground half rides the merged `RefreshOnActivation` — no third
  // `browser-window-focus` subscription. The id is seeded by an activation that found no config, so
  // the pull below is the *foreground* trigger's, not a leftover from the selection one.
  it('replays the last activated workspace on a foreground return, through the merged refresher', async () => {
    handlers.get('workspaces:activated')!({}, 'w1')
    await settleStatuses(1, 10)
    expect(pushedStatuses()).toEqual([])
    await writeGitWorkspace()

    fireApp('browser-window-focus')

    const pushes = await settleStatuses(2)
    expect(pushes[0]).toEqual({ w1: { kind: 'inProgress' } })
    expect(pushes[pushes.length - 1]).toEqual({})
  })

  // The throttle clock is pruned on any workspace-list change, not at the delete sites: a workspace
  // removed and re-imported must not still be throttled by the stamp it left behind.
  it('prunes the throttle clock when the workspace list changes', async () => {
    await writeGitWorkspace()
    handlers.get('workspaces:activated')!({}, 'w1')
    await settleStatuses(2)
    sentEvents.length = 0

    // Within the 60s interval, so only a pruned clock lets this pull again.
    handlers.get('workspaces:activated')!({}, 'w1')
    await settleStatuses(1, 10)
    expect(pushedStatuses()).toEqual([])

    // Through the guarded channel: removal has no other one.
    messageBox.response = 0
    await handlers.get('workspaces:remove')!({}, 'w1')
    await writeGitWorkspace()
    handlers.get('workspaces:activated')!({}, 'w1')

    expect((await settleStatuses(1))[0]).toEqual({ w1: { kind: 'inProgress' } })
  })
})

// The archive auto-purge has two triggers — once at registration, for the launch case, and
// again on every return to the foreground, riding the merged `RefreshOnActivation` above rather
// than a third `browser-window-focus` subscription of its own.
//
// Driven through a **plain** archived worktree, whose permanent delete needs no git at all: it
// shares its parent's folder, so the flow drops the entry rather than running `git worktree remove`.
// What the purge did is therefore visible in `workspaces.json` itself.
describe('the archive auto-purge', () => {
  const week = 7 * 24 * 60 * 60
  const referenceNow = (): number => Date.now() / 1000 - 978_307_200

  async function storedIDs(): Promise<string[]> {
    const raw = JSON.parse(await readFile(join(configDir, 'workspaces.json'), 'utf8')) as {
      workspaces: Array<{ id: string }>
    }
    return raw.workspaces.map((entry) => entry.id)
  }

  /** The purge is a read, a flow and a config write, all real I/O. `setTimeout` is faked in this
   *  file, so the wait is a bounded `setImmediate` poll on the file itself. */
  async function settleUntil(expected: readonly string[]): Promise<string[]> {
    let ids = await storedIDs()
    for (let i = 0; i < 300 && ids.join() !== expected.join(); i += 1) {
      await new Promise((resolve) => setImmediate(resolve))
      ids = await storedIDs()
    }
    return ids
  }

  it('deletes an archive past retention at registration, and leaves a fresh one alone', async () => {
    await writeWorkspaces([
      { id: 'parent', name: 'project', path: join(home, 'project') },
      { id: 'stale', name: 'stale', path: join(home, 'project'), parentID: 'parent', plainWorktree: true, archivedAt: referenceNow() - week - 1 },
      { id: 'fresh', name: 'fresh', path: join(home, 'project'), parentID: 'parent', plainWorktree: true, archivedAt: referenceNow() },
    ])

    registerHandlers()

    expect(await settleUntil(['parent', 'fresh'])).toEqual(['parent', 'fresh'])
  })

  // Hazard 4.1: `archivedAt` is reference-date seconds. Read as Unix milliseconds every archive is
  // ~31 years past its deadline, and this row — stamped a moment ago — is force-deleted at launch.
  it('leaves an archive made this instant alone, which a Unix-millisecond clock would not', async () => {
    await writeWorkspaces([
      { id: 'parent', name: 'project', path: join(home, 'project') },
      { id: 'just-now', name: 'just-now', path: join(home, 'project'), parentID: 'parent', plainWorktree: true, archivedAt: referenceNow() },
    ])

    registerHandlers()
    await settleUntil([])

    expect(await storedIDs()).toEqual(['parent', 'just-now'])
  })

  it('purges again on a foreground return, for an archive that expired while the app stayed open', async () => {
    // The registration in `beforeEach` saw no config at all, so nothing was purged then.
    await writeWorkspaces([
      { id: 'parent', name: 'project', path: join(home, 'project') },
      { id: 'stale', name: 'stale', path: join(home, 'project'), parentID: 'parent', plainWorktree: true, archivedAt: referenceNow() - week - 1 },
    ])

    fireApp('browser-window-focus')

    expect(await settleUntil(['parent'])).toEqual(['parent'])
  })
})

describe('the pull-request detector triggers', () => {
  it('refreshes on a foreground return', () => {
    expect(pullRequestTriggers.refreshes).toBe(0)
    fireApp('browser-window-focus')
    expect(pullRequestTriggers.refreshes).toBe(1)
  })

  it('swallows a foreground refresh that rejects', async () => {
    pullRequestTriggers.rejectRefresh = true
    const unhandled: unknown[] = []
    const record = (reason: unknown): void => void unhandled.push(reason)
    process.on('unhandledRejection', record)
    try {
      fireApp('browser-window-focus')
      for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve))
    } finally {
      process.off('unhandledRejection', record)
    }
    expect(pullRequestTriggers.refreshes).toBe(1)
    expect(unhandled).toEqual([])
  })

  it('hands a ghCommand-only settings change the target', async () => {
    await writeFile(
      join(configDir, 'workspaces.json'),
      JSON.stringify({ workspaces: [{ id: 'a', name: 'Alpha', path: join(home, 'a') }] }),
    )

    await handlers.get('workspaces:mutate')!({}, {
      op: 'setWorkspaceSettings',
      id: 'a',
      settings: { claudeCommand: null, remoteCommand: null, archiveCommand: null, ghCommand: 'ghe', browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' },
    })

    expect(pullRequestTriggers.settingsChanges).toEqual([['a']])
  })

  it('hands a settings change its changed ids', async () => {
    await writeFile(
      join(configDir, 'workspaces.json'),
      JSON.stringify({
        workspaces: [
          { id: 'a', name: 'Alpha', path: join(home, 'a'), remoteCommand: 'orb -m old' },
          { id: 'a1', name: 'Child', path: join(home, 'a', 'a1'), parentID: 'a', remoteCommand: 'orb -m old' },
        ],
      }),
    )

    await handlers.get('workspaces:mutate')!({}, {
      op: 'setWorkspaceSettings',
      id: 'a',
      settings: { claudeCommand: null, remoteCommand: 'orb -m new', archiveCommand: null, ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' },
    })

    expect(pullRequestTriggers.settingsChanges.filter((ids) => ids.length > 0).map((ids) => [...ids].sort())).toEqual([['a', 'a1']])
  })
})

describe('workspaces:pullRequests', () => {
  it('is registered, and answers an empty map before any worktree has been read', async () => {
    expect(await handlers.get('workspaces:pullRequests')!({})).toEqual({})
  })
})

describe('the CI poll wiring', () => {
  it('re-scopes through the same discovery detector the pull-request wiring drives', () => {
    expect(ciWiring.pullRequestDetector).not.toBeNull()
    expect(ciWiring.pullRequestDetector).toBe(pullRequestTriggers.detector)
  })

  it('goes active on a foreground return and inactive when the app backgrounds, through the merged refresher', async () => {
    expect(ciWiring.actives).toEqual([])
    fireApp('browser-window-focus')
    expect(ciWiring.actives).toEqual([true])
    fireApp('browser-window-blur')
    await new Promise((resolve) => setImmediate(resolve))
    expect(ciWiring.actives).toEqual([true, false])
  })

  it('answers the poll map and the login map, empty before anything was read', async () => {
    expect(await handlers.get('workspaces:ciPolls')!({})).toEqual({})
    expect(await handlers.get('workspaces:viewerLogins')!({})).toEqual({})
  })
})

// One setting, three surfaces: the file, the menu checkbox and every window. The renderer applies
// only what main echoes back, so a handler that wrote the file and stopped would leave the title
// bar's button looking dead while the menu item still worked.
describe('uiState:setSidebarVisible', () => {
  it('writes the file, ticks the menu item, and echoes the new value to every window', async () => {
    const read = handlers.get('uiState:sidebarVisible')!
    const write = handlers.get('uiState:setSidebarVisible')!
    menuItem.checked = true
    sentEvents.length = 0

    expect(await read({})).toBe(true)

    await write({}, false)
    expect(await read({})).toBe(false)
    expect(menuItem.checked).toBe(false)
    expect(sentEvents.filter((sent) => sent.channel === 'menu:toggleSidebar')).toEqual([
      { channel: 'menu:toggleSidebar', args: [false] },
    ])
  })

  it('ignores a value that is not a boolean, touching neither the menu nor the windows', async () => {
    const read = handlers.get('uiState:sidebarVisible')!
    const write = handlers.get('uiState:setSidebarVisible')!
    await write({}, false)
    menuItem.checked = false
    sentEvents.length = 0

    await write({}, 'hidden')

    expect(await read({})).toBe(false)
    expect(menuItem.checked).toBe(false)
    expect(sentEvents).toEqual([])
  })
})

// Tab ▸ Reveal in File Browser shows a hidden tree, and the View menu must follow it.
describe('uiState:setFileTreeVisible', () => {
  it('writes the file, ticks its own menu item, and echoes on the tree channel', async () => {
    const read = handlers.get('uiState:fileTreeVisible')!
    const write = handlers.get('uiState:setFileTreeVisible')!
    await write({}, false)
    menuItem.checked = true
    treeMenuItem.checked = false
    sentEvents.length = 0

    await write({}, true)

    expect(await read({})).toBe(true)
    expect(treeMenuItem.checked).toBe(true)
    expect(menuItem.checked).toBe(true)
    expect(sentEvents).toEqual([{ channel: 'menu:toggleFileTree', args: [true] }])
  })
})
