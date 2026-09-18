import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { PullRequestActionsWiring } from '../../../src/main/worktreePullRequestActions.ts'
import type { RemoteListsWiring } from '../../../src/main/remoteLists.ts'

type IpcCallback = (event: unknown, ...args: unknown[]) => unknown

const { ipcHandlers, ipcListeners, wirings, remoteWirings, readerCalls } = vi.hoisted(() => ({
  ipcHandlers: new Map<string, IpcCallback>(),
  ipcListeners: new Map<string, IpcCallback>(),
  wirings: [] as PullRequestActionsWiring[],
  remoteWirings: [] as RemoteListsWiring[],
  readerCalls: [] as unknown[][],
}))

vi.mock('electron', () => ({
  app: { on: () => {} },
  ipcMain: {
    handle: (channel: string, fn: IpcCallback) => ipcHandlers.set(channel, fn),
    on: (channel: string, fn: IpcCallback) => ipcListeners.set(channel, fn),
  },
  BrowserWindow: { getAllWindows: () => [] },
  shell: { showItemInFolder: vi.fn(), trashItem: vi.fn(), openExternal: vi.fn(() => Promise.resolve()) },
  dialog: { showMessageBox: vi.fn() },
}))

// The real wiring is pinned against fakes in `worktreePullRequestActions.test.ts`. Here only the
// `handle`/`on` adapters `ipc.ts` hands it are under test: Electron calls back with the event first,
// and the wiring must never see it.
vi.mock('../../../src/main/worktreePullRequestActions.ts', () => ({
  wirePullRequestActions: (wiring: PullRequestActionsWiring) => wirings.push(wiring),
}))

vi.mock('../../../src/main/remoteLists.ts', () => ({
  wireRemoteLists: (wiring: RemoteListsWiring) => remoteWirings.push(wiring),
}))
// Never a real `gh` or `fizzy`: each reader only records what `ipc.ts` bound it with.
vi.mock('../../../src/main/githubIssues.ts', () => ({
  readGitHubIssues: (...args: unknown[]) => readerCalls.push(['issues', ...args]),
}))
vi.mock('../../../src/main/githubPullRequests.ts', () => ({
  readGitHubPullRequests: (...args: unknown[]) => readerCalls.push(['pulls', ...args]),
  searchGitHubPullRequests: (...args: unknown[]) => readerCalls.push(['search', ...args]),
}))
vi.mock('../../../src/main/fizzyCards.ts', () => ({
  readFizzyCards: (...args: unknown[]) => readerCalls.push(['cards', ...args]),
}))
vi.mock('../../../src/main/fizzyBoardURL.ts', () => ({
  readFizzyBoardURL: (...args: unknown[]) => readerCalls.push(['board', ...args]),
}))

const { registerHandlers } = await import('../../../src/main/ipc.ts')

let home: string
let originalHome: string | undefined

beforeEach(async () => {
  originalHome = process.env.HOME
  home = await mkdtemp(join(tmpdir(), 'stewardx-ipc-pr-actions-home-'))
  await mkdir(join(home, 'steward-config'), { recursive: true })
  await mkdir(join(home, 'stewardx-config'), { recursive: true })
  process.env.HOME = home
  process.env.STEWARDX_STEWARD_CONFIG_DIR = join(home, 'steward-config')
  process.env.STEWARDX_CONFIG_DIR = join(home, 'stewardx-config')
  ipcHandlers.clear()
  ipcListeners.clear()
  wirings.length = 0
  remoteWirings.length = 0
  readerCalls.length = 0
  registerHandlers(undefined, undefined, { openInVSCode: vi.fn(), openInITerm: vi.fn() })
})

afterEach(async () => {
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  delete process.env.STEWARDX_STEWARD_CONFIG_DIR
  delete process.env.STEWARDX_CONFIG_DIR
  await rm(home, { recursive: true, force: true })
})

it('drops the IPC event before a handle callback reaches the wiring', async () => {
  expect(wirings).toHaveLength(1)
  const received: unknown[][] = []
  wirings[0]!.handle('test:handle', (...args) => {
    received.push(args)
    return 'answer'
  })

  const answer = await ipcHandlers.get('test:handle')!({ sender: 'fake event' }, 'w1')

  expect(received).toEqual([['w1']])
  expect(answer).toBe('answer')
})

it('drops the IPC event before an on callback reaches the wiring', () => {
  expect(wirings).toHaveLength(1)
  const received: unknown[][] = []
  wirings[0]!.on('test:on', (...args) => received.push(args))

  ipcListeners.get('test:on')!({ sender: 'fake event' }, 'w1')

  expect(received).toEqual([['w1']])
})

it('drops the IPC event before a remote-list handler or listener reaches its wiring', async () => {
  expect(remoteWirings).toHaveLength(1)
  const received: unknown[][] = []
  remoteWirings[0]!.handle('test:remoteHandle', (...args) => received.push(args))
  remoteWirings[0]!.on('test:remoteOn', (...args) => received.push(args))

  await ipcHandlers.get('test:remoteHandle')!({ sender: 'fake event' }, 'w1')
  ipcListeners.get('test:remoteOn')!({ sender: 'fake event' }, 'https://x')

  expect(received).toEqual([['w1'], ['https://x']])
})

it("binds each remote-list reader with the workspace's tool and remote prefix", async () => {
  const wiring = remoteWirings[0]!
  await wiring.readGitHubIssues('/repo', 'ghe', 'orb -m vm')
  await wiring.readGitHubPullRequests('/repo', 'all', 'ghe', 'orb -m vm')
  await wiring.searchGitHubPullRequests('/repo', 'q', 'ghe', 'orb -m vm')
  await wiring.readFizzyCards('b1', '/repo', 'orb -m vm')
  await wiring.readFizzyBoardURL('b1', '/repo', 'orb -m vm')

  expect(readerCalls).toEqual([
    ['issues', '/repo', 'ghe', {}, 'orb -m vm'],
    ['pulls', '/repo', 'all', 'ghe', {}, 'orb -m vm'],
    ['search', '/repo', 'q', 'ghe', {}, 'orb -m vm'],
    ['cards', 'b1', '/repo', 'fizzy', {}, 'orb -m vm'],
    ['board', 'b1', '/repo', 'fizzy', {}, 'orb -m vm'],
  ])
})
