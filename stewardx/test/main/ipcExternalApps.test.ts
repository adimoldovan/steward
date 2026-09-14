import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown
interface FakeWindow {
  isDestroyed: () => boolean
  webContents: { send: ReturnType<typeof vi.fn> }
}

const { handlers, windows, dialog, shell } = vi.hoisted(() => ({
  handlers: new Map<string, IpcHandler>(),
  windows: [] as FakeWindow[],
  dialog: { showMessageBox: vi.fn().mockResolvedValue({ response: 0 }) },
  shell: { showItemInFolder: vi.fn(), trashItem: vi.fn(), openExternal: vi.fn(() => Promise.resolve()) },
}))

// Never a real `code`/`open`/`git`-launching process: `electron` is fully mocked (so no window or
// dialog opens) and `registerHandlers`'s third argument replaces the two subprocess launchers.
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: IpcHandler) => handlers.set(channel, fn),
    on: (channel: string, fn: IpcHandler) => handlers.set(channel, fn),
  },
  BrowserWindow: { getAllWindows: () => windows },
  shell,
  dialog,
}))

const { registerHandlers } = await import('../../src/main/ipc.ts')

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
  launchers.openInVSCode.mockReset()
  launchers.openInITerm.mockReset()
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
