import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StewardApi } from '../../../src/preload/preload.ts'
import type { GitFileStatus } from '../../../src/shared/gitStatus.ts'

/**
 * MINOR-10: `test/` had `main/`, `renderer/` and `shared/` but no `preload/`, so every
 * IPC channel name in `src/preload/preload.ts` was unpinned — renaming one ships a dead bridge
 * that nothing notices until someone clicks it. This never touches a real Electron runtime:
 * `contextBridge`/`ipcRenderer` are stand-ins, the same shape `ipc.test.ts` uses for `ipcMain`.
 */

interface Call {
  channel: string
  args: unknown[]
}

const invoked: Call[] = []
const sent: Call[] = []
const onChannels: string[] = []
const onListeners: unknown[] = []
const removed: Array<{ channel: string; listener: unknown }> = []
let exposedName: string | undefined
let exposedApi: Record<string, unknown> | undefined

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (name: string, api: Record<string, unknown>) => {
      exposedName = name
      exposedApi = api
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
}))

await import('../../../src/preload/preload.ts')
const api = exposedApi as unknown as StewardApi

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
    expect(exposedName).toBe('steward')
    expect(api).toBeDefined()
  })

  // MUTATION: fetching `home` through an IPC round trip instead of a constant read at preload time
  // would make this `undefined` (the mocked `ipcRenderer.invoke` never resolves synchronously) —
  // it must not be an IPC handler for a value that never changes.
  it('exposes home as a constant, not an IPC call', () => {
    expect(typeof api.home).toBe('string')
    expect(api.home.length).toBeGreaterThan(0)
    expect(invoked.some((call) => call.channel.toLowerCase().includes('home'))).toBe(false)
  })
})

const invokeCases: ReadonlyArray<[string, string, () => unknown]> = [
  ['lifecycle.updateInstalled', 'lifecycle:updateInstalled', () => api.lifecycle.updateInstalled()],
  ['dialog.chooseFolder', 'dialog:chooseFolder', () => api.dialog.chooseFolder('/tmp')],
  ['dialog.chooseTextFile', 'dialog:chooseTextFile', () => api.dialog.chooseTextFile()],
  ['workspaces.read', 'workspaces:read', () => api.workspaces.read()],
  ['workspaces.gitRepos', 'workspaces:gitRepos', () => api.workspaces.gitRepos()],
  ['workspaces.logos', 'workspaces:logos', () => api.workspaces.logos()],
  ['myPullRequests.read', 'myPullRequests:read', () => api.myPullRequests.read({ created: 'updated', review: 'created', excludedOwners: [] }, ['review'])],
  ['myPullRequests.repoWorkspaces', 'myPullRequests:repoWorkspaces', () => api.myPullRequests.repoWorkspaces()],
  ['workspaces.branches', 'workspaces:branches', () => api.workspaces.branches()],
  ['workspaces.pullRequests', 'workspaces:pullRequests', () => api.workspaces.pullRequests()],
  ['workspaces.ciPolls', 'workspaces:ciPolls', () => api.workspaces.ciPolls()],
  ['workspaces.viewerLogins', 'workspaces:viewerLogins', () => api.workspaces.viewerLogins()],
  ['workspaces.mutate', 'workspaces:mutate', () => api.workspaces.mutate({ op: 'archive', id: 'w' })],
  ['workspaces.remove', 'workspaces:remove', () => api.workspaces.remove('w')],
  ['uiState.collapsedGroups', 'uiState:collapsedGroups', () => api.uiState.collapsedGroups()],
  ['uiState.setCollapsedGroups', 'uiState:setCollapsedGroups', () => api.uiState.setCollapsedGroups([])],
  ['uiState.foldedWorktrees', 'uiState:foldedWorktrees', () => api.uiState.foldedWorktrees()],
  ['uiState.setFoldedWorktrees', 'uiState:setFoldedWorktrees', () => api.uiState.setFoldedWorktrees([])],
  ['uiState.splitRatio', 'uiState:splitRatio', () => api.uiState.splitRatio()],
  ['uiState.setSplitRatio', 'uiState:setSplitRatio', () => api.uiState.setSplitRatio(0.5)],
  ['uiState.sidebarWidth', 'uiState:sidebarWidth', () => api.uiState.sidebarWidth()],
  ['uiState.setSidebarWidth', 'uiState:setSidebarWidth', () => api.uiState.setSidebarWidth(260)],
  ['uiState.markdownPreviewRatio', 'uiState:markdownPreviewRatio', () => api.uiState.markdownPreviewRatio()],
  ['uiState.setMarkdownPreviewRatio', 'uiState:setMarkdownPreviewRatio', () => api.uiState.setMarkdownPreviewRatio(0.5)],
  ['uiState.tasksFolder', 'uiState:tasksFolder', () => api.uiState.tasksFolder()],
  ['uiState.setTasksFolder', 'uiState:setTasksFolder', () => api.uiState.setTasksFolder('/shared/steward')],
  ['uiState.defaultClaudeCommand', 'uiState:defaultClaudeCommand', () => api.uiState.defaultClaudeCommand()],
  [
    'uiState.setDefaultClaudeCommand',
    'uiState:setDefaultClaudeCommand',
    () => api.uiState.setDefaultClaudeCommand('sv claude'),
  ],
  ['uiState.startCommands', 'uiState:startCommands', () => api.uiState.startCommands()],
  [
    'uiState.setStartCommands',
    'uiState:setStartCommands',
    () => api.uiState.setStartCommands({ issue: '/fix', pullRequest: '/review', handover: '/pickup' }),
  ],
  ['uiState.wordWrap', 'uiState:wordWrap', () => api.uiState.wordWrap()],
  ['uiState.setWordWrap', 'uiState:setWordWrap', () => api.uiState.setWordWrap(true)],
  ['uiState.fileTreeVisible', 'uiState:fileTreeVisible', () => api.uiState.fileTreeVisible()],
  ['uiState.setFileTreeVisible', 'uiState:setFileTreeVisible', () => api.uiState.setFileTreeVisible(true)],
  ['uiState.sidebarVisible', 'uiState:sidebarVisible', () => api.uiState.sidebarVisible()],
  ['uiState.setSidebarVisible', 'uiState:setSidebarVisible', () => api.uiState.setSidebarVisible(true)],
  ['uiState.columnRatios', 'uiState:columnRatios', () => api.uiState.columnRatios('w')],
  ['uiState.openFiles', 'uiState:openFiles', () => api.uiState.openFiles('w')],
  ['terminals.open', 'terminals:open', () => api.terminals.open('w')],
  ['terminals.state', 'terminals:state', () => api.terminals.state()],
  ['terminals.attach', 'terminals:attach', () => api.terminals.attach('key')],
  ['terminals.restart', 'terminals:restart', () => api.terminals.restart('key')],
  ['files.list', 'files:list', () => api.files.list('w', '/')],
  ['files.read', 'files:read', () => api.files.read('w', '/a')],
  ['files.pathKind', 'files:pathKind', () => api.files.pathKind('w', '/a')],
  ['files.bytes', 'files:bytes', () => api.files.bytes('w', '/a')],
  ['files.write', 'files:write', () => api.files.write('w', '/a', 'text', { baseline: null, force: false })],
  ['files.create', 'files:create', () => api.files.create('w', '/', 'file', 'a.txt')],
  ['files.rename', 'files:rename', () => api.files.rename('w', '/a', 'b')],
  ['files.move', 'files:move', () => api.files.move('w', '/a', '/b')],
  ['files.trash', 'files:trash', () => api.files.trash('w', '/a')],
  ['files.enumerate', 'files:enumerate', () => api.files.enumerate('w')],
  ['git.status', 'git:status', () => api.git.status('w')],
  ['git.stage', 'git:stage', () => api.git.stage('w', '/a')],
  ['git.unstage', 'git:unstage', () => api.git.unstage('w', '/a')],
  ['git.discard', 'git:discard', () => api.git.discard('w', fileStatus, false)],
  ['git.diff', 'git:diff', () => api.git.diff('w', fileStatus, 'unstaged')],
  ['git.log', 'git:log', () => api.git.log('w', 50)],
  ['git.commitFiles', 'git:commitFiles', () => api.git.commitFiles('w', 'a'.repeat(40))],
  ['git.commitDiff', 'git:commitDiff', () => api.git.commitDiff('w', 'a'.repeat(40), 'a.txt')],
  ['git.fetch', 'git:fetch', () => api.git.fetch('w')],
  ['git.pull', 'git:pull', () => api.git.pull('w')],
  ['git.push', 'git:push', () => api.git.push('w')],
  ['activity.log', 'activity:log', () => api.activity.log('w')],
  ['remoteLists.issues', 'remoteLists:issues', () => api.remoteLists.issues('w')],
  ['remoteLists.issuesBrowseURL', 'remoteLists:issuesBrowseURL', () => api.remoteLists.issuesBrowseURL('w')],
  ['remoteLists.pullRequests', 'remoteLists:pullRequests', () => api.remoteLists.pullRequests('w')],
  ['remoteLists.pullRequestsBrowseURL', 'remoteLists:pullRequestsBrowseURL', () => api.remoteLists.pullRequestsBrowseURL('w')],
  ['remoteLists.searchPullRequests', 'remoteLists:searchPullRequests', () => api.remoteLists.searchPullRequests('w', 'q')],
  ['tasks.list', 'tasks:list', () => api.tasks.list()],
  ['tasks.add', 'tasks:add', () => api.tasks.add({ project: 'p', name: 'n', description: '' })],
  ['tasks.update', 'tasks:update', () => api.tasks.update(1, { status: 'done' })],
  ['tasks.delete', 'tasks:delete', () => api.tasks.delete(1)],
  ['linear.keyStatus', 'linear:keyStatus', () => api.linear.keyStatus()],
  ['linear.saveKey', 'linear:saveKey', () => api.linear.saveKey('k')],
  ['linear.lookUp', 'linear:lookUp', () => api.linear.lookUp('ENG-1')],
]

it.each(invokeCases)('%s invokes %s', (_name, channel, call) => {
  call()
  expect(invoked).toHaveLength(1)
  expect(invoked[0]?.channel).toBe(channel)
})

it('passes the sheet channels exactly their own arguments', () => {
  const calls: Array<[string, unknown[], () => unknown]> = [
    ['remoteLists:searchPullRequests', ['w1', "it's"], () => api.remoteLists.searchPullRequests('w1', "it's")],
    ['linear:lookUp', [' eng-42 '], () => api.linear.lookUp(' eng-42 ')],
    ['linear:saveKey', [' lin_api_x '], () => api.linear.saveKey(' lin_api_x ')],
  ]
  for (const [channel, args, call] of calls) {
    invoked.length = 0
    call()
    expect(invoked).toEqual([{ channel, args }])
  }
})

/**
 * The `worktrees.*` surface, pinned with its **arguments** rather than its channel alone. `archive`
 * and `commitArchive` invoke one channel and differ only in a `false`/`true` literal, which decides
 * whether the handler archives or commits-and-advances (`worktrees.ts`) — so a channel-only
 * assertion, which is what `invokeCases` above makes, pins neither of them. Flipping
 * `commitArchive`'s `true` to `false` leaves the confirmation's Archive button re-entering
 * `archiveWorktree`, which returns at once because the same worktree is already confirming: the
 * affirmative button on a destructive prompt would do nothing, for ever.
 */
const worktreeInvokeCases: ReadonlyArray<[string, string, unknown[], () => unknown]> = [
  ['worktrees.create', 'worktrees:create', ['p', { kind: 'blank', name: 'n' }, '', false, false], () =>
    api.worktrees.create('p', { kind: 'blank', name: 'n' }, '')],
  ['worktrees.create in the background', 'worktrees:create', ['p', { kind: 'blank', name: 'n' }, '', true, false], () =>
    api.worktrees.create('p', { kind: 'blank', name: 'n' }, '', true)],
  ['worktrees.create with the start command', 'worktrees:create', ['p', { kind: 'issue', issue: { worktreeName: 'issue-gh-1' } }, '', true, true], () =>
    api.worktrees.create('p', { kind: 'issue', issue: { worktreeName: 'issue-gh-1' } }, '', true, true)],
  ['worktrees.quickCreate', 'worktrees:quickCreate', ['p'], () => api.worktrees.quickCreate('p')],
  ['worktrees.rename', 'worktrees:rename', ['w', 'new-name'], () => api.worktrees.rename('w', 'new-name')],
  ['worktrees.usedNames', 'worktrees:usedNames', ['p'], () => api.worktrees.usedNames('p')],
  ['worktrees.existing', 'worktrees:existing', ['p'], () => api.worktrees.existing('p')],
  ['worktrees.archive', 'worktrees:archive', ['w', false], () => api.worktrees.archive('w')],
  ['worktrees.commitArchive', 'worktrees:archive', ['w', true], () => api.worktrees.commitArchive('w')],
  ['worktrees.delete', 'worktrees:delete', ['w'], () => api.worktrees.delete('w')],
  ['workspaces.recheckPullRequest', 'pullRequests:recheck', ['w'], () => api.workspaces.recheckPullRequest('w')],
]

it.each(worktreeInvokeCases)('%s invokes %s with its own arguments', (_name, channel, args, call) => {
  call()
  expect(invoked).toHaveLength(1)
  expect(invoked[0]?.channel).toBe(channel)
  expect(invoked[0]?.args).toEqual(args)
})

const sendCases: ReadonlyArray<[string, string, () => void]> = [
  ['uiState.setColumnRatios', 'uiState:setColumnRatios', () => api.uiState.setColumnRatios('w', { tree: 0.3, viewer: 0.7 })],
  ['uiState.setOpenFiles', 'uiState:setOpenFiles', () => api.uiState.setOpenFiles('w', { openFiles: [], activeURL: null })],
  ['terminals.detach', 'terminals:detach', () => api.terminals.detach('key')],
  ['lifecycle.ready', 'lifecycle:ready', () => api.lifecycle.ready()],
  ['lifecycle.restart', 'lifecycle:restart', () => api.lifecycle.restart()],
  ['terminals.write', 'terminals:write', () => api.terminals.write('key', 'data')],
  ['terminals.writeBinary', 'terminals:writeBinary', () => api.terminals.writeBinary('key', 'data')],
  ['terminals.typed', 'terminals:typed', () => api.terminals.typed('key')],
  ['terminals.resize', 'terminals:resize', () => api.terminals.resize('key', 80, 24)],
  ['terminals.setForeground', 'terminals:setForeground', () => api.terminals.setForeground('w')],
  ['terminals.stop', 'terminals:stop', () => api.terminals.stop('w')],
  ['files.watch', 'files:watch', () => api.files.watch('w')],
  ['files.unwatch', 'files:unwatch', () => api.files.unwatch('w')],
  ['files.reveal', 'files:reveal', () => api.files.reveal('w', '/a')],
  ['external.openInVSCode', 'external:openInVSCode', () => api.external.openInVSCode('w')],
  ['external.openInITerm', 'external:openInITerm', () => api.external.openInITerm('w')],
  ['external.openOnGitHub', 'external:openOnGitHub', () => api.external.openOnGitHub('w')],
  ['external.openPullRequest', 'external:openPullRequest', () => api.external.openPullRequest('w')],
  ['external.openURL', 'external:openURL', () => api.external.openURL('https://example.com')],
  ['external.openPreviewLink', 'external:openPreviewLink', () => api.external.openPreviewLink('https://example.com')],
  ['browser.routePullRequestLinks', 'browser:routePullRequestLinks', () => api.browser.routePullRequestLinks(7)],
  ['workspaces.activated', 'workspaces:activated', () => api.workspaces.activated('w')],
  ['workspaces.add', 'workspaces:add', () => api.workspaces.add()],
  ['worktrees.advanceDirtyArchive', 'worktrees:advanceDirtyArchive', () => api.worktrees.advanceDirtyArchive()],
  ['worktrees.dismissError', 'worktrees:dismissError', () => api.worktrees.dismissError()],
]

it.each(sendCases)('%s sends %s', (_name, channel, call) => {
  call()
  expect(sent).toHaveLength(1)
  expect(sent[0]?.channel).toBe(channel)
})

/**
 * Every `ipcRenderer.on` registration in `preload.ts`. Two were once missing, and
 * `worktrees.onStateChanged` was the expensive one: breaking both halves of `'worktrees:state'` left
 * the whole suite green while the renderer received no worktree-flow push at all — no row spinner,
 * no dirty-archive confirmation, no flow error, no archived-list `removingIDs`. Main pins its half
 * of the string and every renderer test stubs the other half, so nothing else can see the break.
 *
 * The `it.each` below asserts the **subscribe** channel and the **unsubscribe** channel and listener
 * both. A disposer that removes a different function, or the right function from a different
 * channel, is the same invisible break as a wrong subscribe.
 */
const onCases: ReadonlyArray<[string, string, () => () => void]> = [
  ['workspaces.onChanged', 'config:changed', () => api.workspaces.onChanged(() => {})],
  ['workspaces.onSelect', 'workspaces:select', () => api.workspaces.onSelect(() => {})],
  ['workspaces.onEvicted', 'workspaces:evicted', () => api.workspaces.onEvicted(() => {})],
  ['workspaces.onBranchesChanged', 'branches:changed', () => api.workspaces.onBranchesChanged(() => {})],
  ['workspaces.onAutoPullChanged', 'autoPull:state', () => api.workspaces.onAutoPullChanged(() => {})],
  ['workspaces.onPullRequestsChanged', 'pullRequests:changed', () => api.workspaces.onPullRequestsChanged(() => {})],
  ['workspaces.onCIPollsChanged', 'ciPolls:changed', () => api.workspaces.onCIPollsChanged(() => {})],
  ['workspaces.onViewerLoginsChanged', 'viewerLogins:changed', () => api.workspaces.onViewerLoginsChanged(() => {})],
  ['worktrees.onStateChanged', 'worktrees:state', () => api.worktrees.onStateChanged(() => {})],
  ['terminals.onData', 'terminals:data', () => api.terminals.onData(() => {})],
  ['terminals.onExit', 'terminals:exit', () => api.terminals.onExit(() => {})],
  ['terminals.onState', 'terminals:state', () => api.terminals.onState(() => {})],
  ['files.onChanged', 'files:changed', () => api.files.onChanged(() => {})],
  ['activity.onRefresh', 'activity:refresh', () => api.activity.onRefresh(() => {})],
  ['lifecycle.onUpdateInstalled', 'lifecycle:updateInstalled', () => api.lifecycle.onUpdateInstalled(() => {})],
  ['remoteLists.onRefresh', 'remoteLists:refresh', () => api.remoteLists.onRefresh(() => {})],
]

it.each(onCases)('%s subscribes on %s and unsubscribes the same listener from the same channel', (_name, channel, call) => {
  const unsubscribe = call()
  expect(onChannels).toEqual([channel])
  expect(typeof unsubscribe).toBe('function')

  unsubscribe()
  expect(removed).toEqual([{ channel, listener: onListeners[0] }])
})

/**
 * The guard for this file: a bridge member that is in no table is untested, and this is how the
 * `worktrees.*` surface got shipped unpinned twice — once for `invoke`/`send`, once for `on`. Rather
 * than trusting the next reader to notice, the tables are checked against the live bridge.
 *
 * `menu.on` is the one deliberate exclusion: its channel is an argument, not a literal, so it has a
 * test of its own below rather than a table row.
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
