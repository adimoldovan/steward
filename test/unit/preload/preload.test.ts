import { readdirSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StewardApi } from '../../../src/preload/preload.ts'
import type { GitFileStatus } from '../../../src/shared/gitStatus.ts'

/**
 * Checks every IPC channel in `src/preload/preload.ts` against main: a channel that preload uses and
 * main does not serve ships a dead bridge that nothing notices until someone clicks it. Preload's
 * `contextBridge`/`ipcRenderer` are stand-ins; main's `registerHandlers` runs as shipped against a
 * capturing `ipcMain`.
 */

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown

interface Call {
  channel: string
  args: unknown[]
}

const { invoked, sent, onChannels, onListeners, removed, exposed, mainHandled, mainListened } = vi.hoisted(() => ({
  invoked: [] as Call[],
  sent: [] as Call[],
  onChannels: [] as string[],
  onListeners: [] as unknown[],
  removed: [] as Array<{ channel: string; listener: unknown }>,
  exposed: { name: undefined as string | undefined, api: undefined as Record<string, unknown> | undefined },
  mainHandled: new Set<string>(),
  mainListened: new Set<string>(),
}))

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (name: string, api: Record<string, unknown>) => {
      exposed.name = name
      exposed.api = api
    },
  },
  ipcRenderer: {
    invoke: (channel: string, ...args: unknown[]): Promise<unknown> => {
      invoked.push({ channel, args })
      return Promise.resolve(undefined)
    },
    send: (channel: string, ...args: unknown[]): void => {
      sent.push({ channel, args })
    },
    on: (channel: string, listener: unknown): void => {
      onChannels.push(channel)
      onListeners.push(listener)
    },
    removeListener: (channel: string, listener: unknown): void => {
      removed.push({ channel, listener })
    },
  },
  app: { on: () => {} },
  ipcMain: {
    handle: (channel: string, _fn: IpcHandler) => mainHandled.add(channel),
    on: (channel: string, _fn: IpcHandler) => mainListened.add(channel),
  },
  BrowserWindow: { getAllWindows: () => [] },
  Menu: { getApplicationMenu: () => null },
  shell: { showItemInFolder: () => {} },
  dialog: {},
}))

await import('../../../src/preload/preload.ts')
const api = exposed.api as unknown as StewardApi

// `registerHandlers` reads the workspace list and starts its watchers as it registers, so it gets an
// empty config folder of its own, and fake timers so no poll ever fires.
const configDir = await mkdtemp(join(tmpdir(), 'steward-preload-config-'))
process.env.STEWARD_CONFIG_DIR = configDir
afterAll(() => rm(configDir, { recursive: true, force: true }))
vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
const { registerHandlers } = await import('../../../src/main/ipc.ts')
registerHandlers()
vi.useRealTimers()

const MAIN_DIR = join(import.meta.dirname, '../../../src/main')
const mainSources = readdirSync(MAIN_DIR)
  .filter((name) => name.endsWith('.ts'))
  .map((name) => ({ name, text: readFileSync(join(MAIN_DIR, name), 'utf8') }))

// `main.ts` registers a few channels at its top level, which no test can run, so those are read
// from its source.
for (const match of mainSources.find((source) => source.name === 'main.ts')!.text.matchAll(/ipcMain\.(handle|on)\(\s*'([^']+)'/g)) {
  ;(match[1] === 'handle' ? mainHandled : mainListened).add(match[2]!)
}

/** Every channel main pushes to the renderer: `broadcast(…)`, `webContents.send(…)`, and the quit guard's `requests.request(contents, …)`. */
const mainSends = new Set(
  mainSources.flatMap(({ text }) =>
    [...text.matchAll(/(?:broadcast|\.send|\.request)\(\s*(?:contents,\s*)?'([^']+)'/g)].map((match) => match[1]!),
  ),
)

const fileStatus: GitFileStatus = { kind: 'modified', path: 'a.txt', originalPath: null, pathIsValid: true }

beforeEach(() => {
  invoked.length = 0
  sent.length = 0
  onChannels.length = 0
  onListeners.length = 0
  removed.length = 0
})

describe('preload bridge', () => {
  it('exposes itself as window.steward', () => {
    expect(exposed.name).toBe('steward')
    expect(api).toBeDefined()
  })

  // MUTATION: fetching either through an IPC round trip instead of a constant read at preload time
  // would make it `undefined` (the mocked `ipcRenderer.invoke` never resolves synchronously).
  it('exposes the account name and home as constants, not IPC calls', () => {
    expect(api.user).toBe(process.env.USER ?? '')
    expect(api.home).toBe(process.env.HOME)
    expect(api.home.length).toBeGreaterThan(0)
  })
})

const invokeCases: ReadonlyArray<[string, () => unknown]> = [
  ['lifecycle.updateInstalled', () => api.lifecycle.updateInstalled()],
  ['dialog.chooseFolder', () => api.dialog.chooseFolder('/tmp')],
  ['dialog.chooseTextFile', () => api.dialog.chooseTextFile()],
  ['workspaces.read', () => api.workspaces.read()],
  ['workspaces.gitRepos', () => api.workspaces.gitRepos()],
  ['workspaces.logos', () => api.workspaces.logos()],
  ['myPullRequests.read', () => api.myPullRequests.read({ created: 'updated', review: 'created', excludedOwners: [] }, ['review'])],
  ['myPullRequests.repoWorkspaces', () => api.myPullRequests.repoWorkspaces()],
  ['workspaces.branches', () => api.workspaces.branches()],
  ['workspaces.pullRequests', () => api.workspaces.pullRequests()],
  ['workspaces.ciPolls', () => api.workspaces.ciPolls()],
  ['workspaces.viewerLogins', () => api.workspaces.viewerLogins()],
  ['workspaces.mutate', () => api.workspaces.mutate({ op: 'archive', id: 'w' })],
  ['workspaces.remove', () => api.workspaces.remove('w')],
  ['uiState.collapsedGroups', () => api.uiState.collapsedGroups()],
  ['uiState.setCollapsedGroups', () => api.uiState.setCollapsedGroups([])],
  ['uiState.foldedWorktrees', () => api.uiState.foldedWorktrees()],
  ['uiState.setFoldedWorktrees', () => api.uiState.setFoldedWorktrees([])],
  ['uiState.openOnHold', () => api.uiState.openOnHold()],
  ['uiState.setOpenOnHold', () => api.uiState.setOpenOnHold([])],
  ['uiState.splitRatio', () => api.uiState.splitRatio()],
  ['uiState.setSplitRatio', () => api.uiState.setSplitRatio(0.5)],
  ['uiState.sidebarWidth', () => api.uiState.sidebarWidth()],
  ['uiState.setSidebarWidth', () => api.uiState.setSidebarWidth(260)],
  ['uiState.markdownPreviewRatio', () => api.uiState.markdownPreviewRatio()],
  ['uiState.setMarkdownPreviewRatio', () => api.uiState.setMarkdownPreviewRatio(0.5)],
  ['uiState.tasksRatio', () => api.uiState.tasksRatio()],
  ['uiState.setTasksRatio', () => api.uiState.setTasksRatio(0.5)],
  ['uiState.tasksFolder', () => api.uiState.tasksFolder()],
  ['uiState.setTasksFolder', () => api.uiState.setTasksFolder('/shared/steward')],
  ['uiState.defaultClaudeCommand', () => api.uiState.defaultClaudeCommand()],
  ['uiState.setDefaultClaudeCommand', () => api.uiState.setDefaultClaudeCommand('sv claude')],
  ['uiState.startCommands', () => api.uiState.startCommands()],
  [
    'uiState.setStartCommands',
    () => api.uiState.setStartCommands({ issue: '/fix', pullRequest: '/review', handover: '/pickup' }),
  ],
  ['uiState.wordWrap', () => api.uiState.wordWrap()],
  ['uiState.setWordWrap', () => api.uiState.setWordWrap(true)],
  ['uiState.fileTreeVisible', () => api.uiState.fileTreeVisible()],
  ['uiState.setFileTreeVisible', () => api.uiState.setFileTreeVisible(true)],
  ['uiState.sidebarVisible', () => api.uiState.sidebarVisible()],
  ['uiState.setSidebarVisible', () => api.uiState.setSidebarVisible(true)],
  ['uiState.columnRatios', () => api.uiState.columnRatios('w')],
  ['uiState.openFiles', () => api.uiState.openFiles('w')],
  ['terminals.open', () => api.terminals.open('w')],
  ['terminals.state', () => api.terminals.state()],
  ['terminals.attach', () => api.terminals.attach('key')],
  ['terminals.restart', () => api.terminals.restart('key')],
  ['terminals.runCommand', () => api.terminals.runCommand('w', 'build')],
  ['terminals.commandStatuses', () => api.terminals.commandStatuses('w')],
  ['files.list', () => api.files.list('w', '/')],
  ['files.read', () => api.files.read('w', '/a')],
  ['files.pathKind', () => api.files.pathKind('w', '/a')],
  ['files.bytes', () => api.files.bytes('w', '/a')],
  ['files.write', () => api.files.write('w', '/a', 'text', { baseline: null, force: false })],
  ['files.create', () => api.files.create('w', '/', 'file', 'a.txt')],
  ['files.rename', () => api.files.rename('w', '/a', 'b')],
  ['files.move', () => api.files.move('w', '/a', '/b')],
  ['files.trash', () => api.files.trash('w', '/a')],
  ['files.enumerate', () => api.files.enumerate('w')],
  ['git.status', () => api.git.status('w')],
  ['git.stage', () => api.git.stage('w', '/a')],
  ['git.unstage', () => api.git.unstage('w', '/a')],
  ['git.discard', () => api.git.discard('w', fileStatus, false)],
  ['git.diff', () => api.git.diff('w', fileStatus, 'unstaged')],
  ['git.log', () => api.git.log('w', 50)],
  ['git.commitFiles', () => api.git.commitFiles('w', 'a'.repeat(40))],
  ['git.commitDiff', () => api.git.commitDiff('w', 'a'.repeat(40), 'a.txt')],
  ['git.fetch', () => api.git.fetch('w')],
  ['git.pull', () => api.git.pull('w')],
  ['git.push', () => api.git.push('w')],
  ['activity.log', () => api.activity.log('w')],
  ['remoteLists.issues', () => api.remoteLists.issues('w')],
  ['remoteLists.issuesBrowseURL', () => api.remoteLists.issuesBrowseURL('w')],
  ['remoteLists.pullRequests', () => api.remoteLists.pullRequests('w')],
  ['remoteLists.pullRequestsBrowseURL', () => api.remoteLists.pullRequestsBrowseURL('w')],
  ['remoteLists.searchPullRequests', () => api.remoteLists.searchPullRequests('w', 'q')],
  ['tasks.list', () => api.tasks.list()],
  ['tasks.add', () => api.tasks.add({ project: 'p', name: 'n', description: '' })],
  ['tasks.update', () => api.tasks.update(1, { status: 'done' })],
  ['tasks.delete', () => api.tasks.delete(1)],
  ['linear.keyStatus', () => api.linear.keyStatus()],
  ['linear.saveKey', () => api.linear.saveKey('k')],
  ['linear.lookUp', () => api.linear.lookUp('ENG-1')],
]

// MUTATION: rename a channel in `preload.ts` or in main's `ipcMain.handle` alone, or turn a handle
// into an `ipcMain.on`, and its row fails.
it.each(invokeCases)('%s invokes a channel main handles', (_name, call) => {
  call()
  expect(invoked).toHaveLength(1)
  expect([...mainHandled]).toContain(invoked[0]?.channel)
})

it('passes the sheet channels exactly their own arguments', () => {
  const calls: Array<[unknown[], () => unknown]> = [
    [['w1', "it's"], () => api.remoteLists.searchPullRequests('w1', "it's")],
    [[' eng-42 '], () => api.linear.lookUp(' eng-42 ')],
    [[' lin_api_x '], () => api.linear.saveKey(' lin_api_x ')],
  ]
  for (const [args, call] of calls) {
    invoked.length = 0
    call()
    expect(invoked.map((call) => call.args)).toEqual([args])
  }
})

/**
 * The `worktrees.*` surface, pinned with its arguments. `archive` and `commitArchive` invoke one
 * channel and differ only in a `false`/`true` literal: flip it and the confirmation's Archive
 * button does nothing, for ever.
 */
const worktreeInvokeCases: ReadonlyArray<[string, unknown[], () => unknown]> = [
  ['worktrees.create', ['p', { kind: 'blank', name: 'n' }, '', false, false], () =>
    api.worktrees.create('p', { kind: 'blank', name: 'n' }, '')],
  ['worktrees.create in the background', ['p', { kind: 'blank', name: 'n' }, '', true, false], () =>
    api.worktrees.create('p', { kind: 'blank', name: 'n' }, '', true)],
  ['worktrees.create with the start command', ['p', { kind: 'issue', issue: { worktreeName: 'issue-gh-1' } }, '', true, true], () =>
    api.worktrees.create('p', { kind: 'issue', issue: { worktreeName: 'issue-gh-1' } }, '', true, true)],
  ['worktrees.quickCreate', ['p'], () => api.worktrees.quickCreate('p')],
  ['worktrees.rename', ['w', 'new-name'], () => api.worktrees.rename('w', 'new-name')],
  ['worktrees.usedNames', ['p'], () => api.worktrees.usedNames('p')],
  ['worktrees.existing', ['p'], () => api.worktrees.existing('p')],
  ['worktrees.archive', ['w', false], () => api.worktrees.archive('w')],
  ['worktrees.commitArchive', ['w', true], () => api.worktrees.commitArchive('w')],
  ['worktrees.delete', ['w'], () => api.worktrees.delete('w')],
  ['worktrees.forceDelete', ['w', true], () => api.worktrees.forceDelete('w')],
  ['workspaces.recheckPullRequest', ['w'], () => api.workspaces.recheckPullRequest('w')],
]

it.each(worktreeInvokeCases)('%s invokes a channel main handles, with its own arguments', (_name, args, call) => {
  call()
  expect(invoked).toHaveLength(1)
  expect([...mainHandled]).toContain(invoked[0]?.channel)
  expect(invoked[0]?.args).toEqual(args)
})

const sendCases: ReadonlyArray<[string, () => void]> = [
  ['uiState.setColumnRatios', () => api.uiState.setColumnRatios('w', { tree: 0.3, viewer: 0.7 })],
  ['uiState.setOpenFiles', () => api.uiState.setOpenFiles('w', { openFiles: [], activeURL: null })],
  ['terminals.detach', () => api.terminals.detach('key')],
  ['lifecycle.ready', () => api.lifecycle.ready()],
  ['lifecycle.restart', () => api.lifecycle.restart()],
  ['terminals.write', () => api.terminals.write('key', 'data')],
  ['terminals.writeBinary', () => api.terminals.writeBinary('key', 'data')],
  ['terminals.typed', () => api.terminals.typed('key')],
  ['terminals.resize', () => api.terminals.resize('key', 80, 24)],
  ['terminals.setForeground', () => api.terminals.setForeground('w')],
  ['terminals.stop', () => api.terminals.stop('w')],
  ['files.watch', () => api.files.watch('w')],
  ['files.unwatch', () => api.files.unwatch('w')],
  ['files.reveal', () => api.files.reveal('w', '/a')],
  ['external.openInVSCode', () => api.external.openInVSCode('w')],
  ['external.openInITerm', () => api.external.openInITerm('w')],
  ['external.openOnGitHub', () => api.external.openOnGitHub('w')],
  ['external.openPullRequest', () => api.external.openPullRequest('w')],
  ['external.openURL', () => api.external.openURL('https://example.com')],
  ['external.openPreviewLink', () => api.external.openPreviewLink('https://example.com')],
  ['browser.routePullRequestLinks', () => api.browser.routePullRequestLinks(7)],
  ['workspaces.activated', () => api.workspaces.activated('w')],
  ['workspaces.add', () => api.workspaces.add()],
  ['worktrees.advanceDirtyArchive', () => api.worktrees.advanceDirtyArchive()],
  ['worktrees.dismissError', () => api.worktrees.dismissError()],
]

it.each(sendCases)('%s sends on a channel main listens to', (_name, call) => {
  call()
  expect(sent).toHaveLength(1)
  expect([...mainListened]).toContain(sent[0]?.channel)
})

/**
 * Every `ipcRenderer.on` registration in `preload.ts`, checked against the channels main's source
 * pushes on. Every renderer test stubs the bridge, so nothing else sees a break here. The
 * unsubscribe channel and listener are asserted too: a disposer that removes the wrong one is the
 * same break.
 */
const onCases: ReadonlyArray<[string, () => () => void]> = [
  ['workspaces.onChanged', () => api.workspaces.onChanged(() => {})],
  ['workspaces.onSelect', () => api.workspaces.onSelect(() => {})],
  ['workspaces.onEvicted', () => api.workspaces.onEvicted(() => {})],
  ['workspaces.onBranchesChanged', () => api.workspaces.onBranchesChanged(() => {})],
  ['workspaces.onAutoPullChanged', () => api.workspaces.onAutoPullChanged(() => {})],
  ['workspaces.onPullRequestsChanged', () => api.workspaces.onPullRequestsChanged(() => {})],
  ['workspaces.onCIPollsChanged', () => api.workspaces.onCIPollsChanged(() => {})],
  ['workspaces.onViewerLoginsChanged', () => api.workspaces.onViewerLoginsChanged(() => {})],
  ['worktrees.onStateChanged', () => api.worktrees.onStateChanged(() => {})],
  ['terminals.onData', () => api.terminals.onData(() => {})],
  ['terminals.onExit', () => api.terminals.onExit(() => {})],
  ['terminals.onState', () => api.terminals.onState(() => {})],
  ['files.onChanged', () => api.files.onChanged(() => {})],
  ['activity.onRefresh', () => api.activity.onRefresh(() => {})],
  ['lifecycle.onUpdateInstalled', () => api.lifecycle.onUpdateInstalled(() => {})],
  ['remoteLists.onRefresh', () => api.remoteLists.onRefresh(() => {})],
]

it.each(onCases)('%s subscribes on a channel main sends, and unsubscribes the same listener from it', (_name, call) => {
  const unsubscribe = call()
  expect(onChannels).toHaveLength(1)
  const channel = onChannels[0]!
  expect([...mainSends]).toContain(channel)
  expect(typeof unsubscribe).toBe('function')

  unsubscribe()
  expect(removed).toEqual([{ channel, listener: onListeners[0] }])
})

/**
 * A bridge member that is in no table is untested, so the tables are checked against the live
 * bridge. These members have a test of their own below instead of a table row.
 */
const HAND_TESTED_MEMBERS: readonly string[] = ['menu.on', 'lifecycle.onDirtyDocuments', 'lifecycle.onSaveDocuments']

/** Every function reachable on the exposed bridge, as dotted paths (`worktrees.commitArchive`). */
function memberPaths(value: unknown, prefix = ''): string[] {
  if (typeof value === 'function') return [prefix]
  if (typeof value !== 'object' || value === null) return []
  return Object.entries(value).flatMap(([key, child]) =>
    memberPaths(child, prefix === '' ? key : `${prefix}.${key}`),
  )
}

describe('table coverage', () => {
  const tabled = [
    ...invokeCases.map(([name]) => name),
    ...worktreeInvokeCases.map(([name]) => name),
    ...sendCases.map(([name]) => name),
    ...onCases.map(([name]) => name),
  ]

  it('names every member of the bridge in a table', () => {
    const untabled = memberPaths(api).filter(
      (path) => !tabled.includes(path) && !HAND_TESTED_MEMBERS.includes(path),
    )

    expect(untabled).toEqual([])
  })

  it('names no member in more than one table', () => {
    expect(tabled).toHaveLength(new Set(tabled).size)
  })

  // The rows above only ask whether main serves a channel, so a member wired to another member's
  // channel would pass them. Two members share a channel in one direction only where listed here.
  const SHARED_CHANNELS: ReadonlyArray<readonly string[]> = [
    ['worktrees.archive', 'worktrees.commitArchive'],
    ['worktrees.delete', 'worktrees.forceDelete'],
  ]

  it('gives each member a channel of its own', () => {
    const channelOf = new Map<string, string>()
    const record = (name: string, call: () => unknown, direction: string, calls: () => readonly string[]): void => {
      call()
      channelOf.set(name.split(' ')[0]!, `${direction} ${calls().at(-1)!}`)
    }
    const toMain = 'to main'
    for (const [name, call] of invokeCases) record(name, call, toMain, () => invoked.map((c) => c.channel))
    for (const [name, , call] of worktreeInvokeCases) record(name, call, toMain, () => invoked.map((c) => c.channel))
    for (const [name, call] of sendCases) record(name, call, toMain, () => sent.map((c) => c.channel))
    for (const [name, call] of onCases) record(name, call, 'from main', () => onChannels)

    const byChannel = new Map<string, string[]>()
    for (const [member, channel] of channelOf) byChannel.set(channel, [...(byChannel.get(channel) ?? []), member])
    const shared = [...byChannel.values()].filter((members) => members.length > 1)

    expect(shared).toEqual(SHARED_CHANNELS)
  })
})

it("menu.on forwards its caller's channel and coerces a missing checked payload to false", () => {
  const seen: boolean[] = []
  const unsubscribe = api.menu.on('menu:toggleWordWrap', (checked) => seen.push(checked))

  expect(onChannels).toEqual(['menu:toggleWordWrap'])
  const listener = onListeners[0] as (event: unknown, checked: unknown) => void
  listener(undefined, true)
  listener(undefined, undefined)
  expect(seen).toEqual([true, false])

  unsubscribe()
  expect(removed).toEqual([{ channel: 'menu:toggleWordWrap', listener }])
})

describe('lifecycle', () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

  it('uses the channels main asks and listens on', () => {
    expect([...mainSends]).toEqual(expect.arrayContaining(['lifecycle:dirtyDocuments', 'lifecycle:saveDocuments']))
    expect([...mainListened]).toContain('lifecycle:reply')
  })

  it('answers a dirty-documents request on lifecycle:reply, with the request id', async () => {
    const unsubscribe = api.lifecycle.onDirtyDocuments((ids) => [{ path: '/a', name: 'a', workspaceID: ids?.[0] ?? 'none' }])
    expect(onChannels).toEqual(['lifecycle:dirtyDocuments'])
    const listener = onListeners[0] as (event: unknown, id: unknown, ids: unknown) => void
    listener(undefined, 'request-1', ['w1'])
    await settle()
    expect(sent).toEqual([{ channel: 'lifecycle:reply', args: ['request-1', [{ path: '/a', name: 'a', workspaceID: 'w1' }]] }])

    unsubscribe()
    expect(removed).toEqual([{ channel: 'lifecycle:dirtyDocuments', listener }])
  })

  it('answers a save request once the save resolves', async () => {
    api.lifecycle.onSaveDocuments(async (documents) => ({ cancelled: documents.length === 0, failed: [] }))
    expect(onChannels).toEqual(['lifecycle:saveDocuments'])
    const listener = onListeners[0] as (event: unknown, id: unknown, documents: unknown) => void
    listener(undefined, 'request-2', [])
    await settle()
    expect(sent).toEqual([{ channel: 'lifecycle:reply', args: ['request-2', { cancelled: true, failed: [] }] }])
  })

  it('answers null when the handler throws, so main is not left waiting', async () => {
    api.lifecycle.onSaveDocuments(() => Promise.reject(new Error('boom')))
    const listener = onListeners[0] as (event: unknown, id: unknown, documents: unknown) => void
    listener(undefined, 'request-3', [])
    await settle()
    expect(sent).toEqual([{ channel: 'lifecycle:reply', args: ['request-3', null] }])
  })
})
