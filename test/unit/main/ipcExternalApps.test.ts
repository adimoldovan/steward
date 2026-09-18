import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { activityKey, activityLog } from '../../../src/main/activityLog.ts'

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown
interface FakeWindow {
  isDestroyed: () => boolean
  webContents: { send: ReturnType<typeof vi.fn> }
}

const { handlers, windows, dialog, shell, openWebURLSpy } = vi.hoisted(() => ({
  handlers: new Map<string, IpcHandler>(),
  windows: [] as FakeWindow[],
  dialog: { showMessageBox: vi.fn().mockResolvedValue({ response: 0 }) },
  shell: { showItemInFolder: vi.fn(), trashItem: vi.fn(), openExternal: vi.fn(() => Promise.resolve()) },
  openWebURLSpy: vi.fn(),
}))

// Never a real `code`/`open`/`git`-launching process: `electron` is fully mocked (so no window or
// dialog opens) and `registerHandlers`'s third argument replaces the two subprocess launchers.
vi.mock('electron', () => ({
  app: { on: () => {} },
  ipcMain: {
    handle: (channel: string, fn: IpcHandler) => handlers.set(channel, fn),
    on: (channel: string, fn: IpcHandler) => handlers.set(channel, fn),
  },
  BrowserWindow: { getAllWindows: () => windows },
  shell,
  dialog,
}))

// F6: proves the GitHub handler goes *through* `openWebURL` (and so its scheme allowlist) rather
// than calling `shell.openExternal` directly — real behavior is otherwise identical for the
// always-https URLs `parseRemote` produces, so only a spy on the real function distinguishes them.
vi.mock('../../../src/main/externalApps.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/externalApps.ts')>()
  return {
    ...actual,
    openWebURL: (url: string, openExternal: (target: string) => Promise<void>) => {
      openWebURLSpy(url, openExternal)
      return actual.openWebURL(url, openExternal)
    },
  }
})

const { registerHandlers } = await import('../../../src/main/ipc.ts')

let home: string
let stewardxDir: string
let originalHome: string | undefined

const launchers = { openInVSCode: vi.fn(), openInITerm: vi.fn() }

beforeEach(async () => {
  originalHome = process.env.HOME
  home = await mkdtemp(join(tmpdir(), 'stewardx-ipc-external-home-'))
  stewardxDir = join(home, 'stewardx-config')
  await mkdir(join(home, 'steward-config'), { recursive: true })
  await mkdir(stewardxDir, { recursive: true })
  process.env.HOME = home
  process.env.STEWARDX_STEWARD_CONFIG_DIR = join(home, 'steward-config')
  process.env.STEWARDX_CONFIG_DIR = stewardxDir
  handlers.clear()
  windows.length = 0
  dialog.showMessageBox.mockClear()
  shell.openExternal.mockClear()
  openWebURLSpy.mockClear()
  launchers.openInVSCode.mockReset()
  launchers.openInITerm.mockReset()
  activityLog.removeAll()
  registerHandlers(undefined, undefined, launchers)
})

afterEach(async () => {
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  delete process.env.STEWARDX_STEWARD_CONFIG_DIR
  delete process.env.STEWARDX_CONFIG_DIR
  await rm(home, { recursive: true, force: true })
})

async function writeWorkspaces(workspaces: Array<{ id: string; name: string; path: string }>): Promise<void> {
  await writeFile(join(stewardxDir, 'workspaces.json'), JSON.stringify({ workspaces }))
}

/**
 * The three channels are `ipcMain.on` (fire-and-forget) wrapping a real `readFile`, so there is
 * nothing to await directly — poll instead of a single fixed-delay tick, which was flaky against
 * real disk I/O.
 */
async function waitUntil(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('external:openInVSCode / external:openInITerm', () => {
  it('resolves the workspace root and passes it to the launcher', async () => {
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '/code/project' }])
    launchers.openInVSCode.mockResolvedValue(null)

    handlers.get('external:openInVSCode')!({}, 'w1')
    await waitUntil(() => launchers.openInVSCode.mock.calls.length > 0)

    expect(launchers.openInVSCode).toHaveBeenCalledWith('/code/project')
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
  })

  // F1 (the launch half of ruling P5-R67/P5-R72): neither launcher may reach the activity log.
  // MUTATION: adding `await runGit(['--version'], root)` to the handler — a real defect the brief
  // names by name — leaves every other assertion in this file green; only this one catches it.
  it('never files an activity-log entry for a VS Code launch', async () => {
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '/code/project' }])
    launchers.openInVSCode.mockResolvedValue(null)

    handlers.get('external:openInVSCode')!({}, 'w1')
    await waitUntil(() => launchers.openInVSCode.mock.calls.length > 0)

    expect(activityLog.entries(await activityKey('/code/project'))).toEqual([])
  })

  // MUTATION: swallowing the launcher's returned message (never checking it against null) leaves
  // a launch failure silent instead of surfaced through the dialog.
  it('shows the launcher failure through the dialog, not back to the renderer', async () => {
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '/code/project' }])
    launchers.openInVSCode.mockResolvedValue("Couldn't open VS Code: exit code 1")

    handlers.get('external:openInVSCode')!({}, 'w1')
    await waitUntil(() => dialog.showMessageBox.mock.calls.length > 0)

    expect(dialog.showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Couldn't open VS Code: exit code 1" }),
    )
  })

  it('does nothing for a workspace id that no longer exists', async () => {
    await writeWorkspaces([])

    handlers.get('external:openInITerm')!({}, 'gone')
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(launchers.openInITerm).not.toHaveBeenCalled()
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
  })
})

describe('external:openOnGitHub', () => {
  it('opens the resolved URL through shell.openExternal', async () => {
    await writeWorkspaces([{ id: 'w1', name: 'project', path: home }])
    execFileSync('/usr/bin/git', ['init', '--quiet'], { cwd: home })
    execFileSync('/usr/bin/git', ['remote', 'add', 'origin', 'git@github.com:a8c/steward.git'], { cwd: home })

    handlers.get('external:openOnGitHub')!({}, 'w1')
    await waitUntil(() => shell.openExternal.mock.calls.length > 0)

    expect(shell.openExternal).toHaveBeenCalledWith('https://github.com/a8c/steward')
    expect(dialog.showMessageBox).not.toHaveBeenCalled()

    // F6: the IPC handler must go through `openWebURL`'s allowlist, not call
    // `shell.openExternal` directly — real behavior is identical for this always-https URL, so
    // only the spy on the real function tells the two apart.
    expect(openWebURLSpy).toHaveBeenCalledWith('https://github.com/a8c/steward', expect.any(Function))
  })

  // F1 (the logged half of ruling P5-R72): unlike the two launches, Open on GitHub runs through
  // `runGit` with no `attributedTo` override, so it attributes to its own `cwd` and is logged.
  // MUTATION: rewriting `repoURL` to shell out directly (bypassing `runGit`) leaves every other
  // assertion in this file green; only this one catches it.
  it('files the git remote get-url origin run in the activity log', async () => {
    await writeWorkspaces([{ id: 'w1', name: 'project', path: home }])
    execFileSync('/usr/bin/git', ['init', '--quiet'], { cwd: home })
    execFileSync('/usr/bin/git', ['remote', 'add', 'origin', 'git@github.com:a8c/steward.git'], { cwd: home })

    handlers.get('external:openOnGitHub')!({}, 'w1')
    await waitUntil(() => shell.openExternal.mock.calls.length > 0)

    const entries = activityLog.entries(await activityKey(home))
    expect(entries.some((entry) => entry.command === 'git remote get-url origin')).toBe(true)
  })

  // The exact wording is Steward's own (`WorkspaceListView.swift:1216-1217`) — written out as a
  // literal here, never imported from production and compared to itself.
  it('reports the exact failure sentence, quoting the workspace name, when no URL resolves', async () => {
    await writeWorkspaces([{ id: 'w1', name: 'project', path: home }])

    handlers.get('external:openOnGitHub')!({}, 'w1')
    await waitUntil(() => dialog.showMessageBox.mock.calls.length > 0)

    expect(dialog.showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "No repository URL could be resolved from project's origin remote.",
      }),
    )
    expect(shell.openExternal).not.toHaveBeenCalled()
  })
})

// The behaviour is pinned in `worktreePullRequestActions.test.ts` against fakes; this pins only that
// `registerHandlers` puts both channels on the bus. An id with no worktree never reaches `gh`.
describe('the worktree PR channels', () => {
  it('registers external:openPullRequest and pullRequests:recheck', async () => {
    await writeWorkspaces([])

    expect(handlers.has('external:openPullRequest')).toBe(true)
    await expect(handlers.get('pullRequests:recheck')!({}, 'gone')).resolves.toBeUndefined()
    handlers.get('external:openPullRequest')!({}, 'gone')
    expect(shell.openExternal).not.toHaveBeenCalled()
  })
})
