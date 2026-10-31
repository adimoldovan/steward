import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { addWorkspace } from '../../../src/main/addWorkspace.ts'
import { parseConfig } from '../../../src/shared/configFile.ts'
import type { MessageBoxOptions } from 'electron'
import type { Workspace } from '../../../src/shared/workspace.ts'

let home: string
let configDir: string
let originalHome: string | undefined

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
    parked: false,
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

async function seed(workspaces: Workspace[]): Promise<void> {
  await mkdir(configDir, { recursive: true })
  await writeFile(join(configDir, 'workspaces.json'), JSON.stringify({ workspaces }))
}

/** Through the real decoder: the writer omits a field at its zero, so raw JSON would read `undefined`. */
function stored(): Workspace[] {
  const path = join(configDir, 'workspaces.json')
  const result = parseConfig(readFileSync(path, 'utf8'), path)
  if (!result.ok) throw new Error(result.error)
  return [...result.document.workspaces]
}

/** `showOpenDialog` has two overloads (with and without a window); the fake answers both. */
function fakePicker(result: { canceled: boolean; filePaths: string[] }) {
  return {
    showOpenDialog: vi.fn().mockResolvedValue(result) as never,
    showMessageBox: vi.fn().mockResolvedValue({ response: 0 }) as never,
  }
}

beforeEach(async () => {
  // Through `realpath`: on macOS `/var` is a symlink to `/private/var`, and the duplicate check
  // resolves both sides — so an unresolved temp root would make every fixture path a "different"
  // folder from the one the picker returns.
  home = await realpath(await mkdtemp(join(tmpdir(), 'steward-add-')))
  configDir = join(home, '.config', 'steward')
  originalHome = process.env.HOME
  // `os.homedir()` reads $HOME on POSIX, which is what makes `~`-abbreviation testable here.
  process.env.HOME = home
  process.env.STEWARD_CONFIG_DIR = configDir
})

afterEach(async () => {
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  delete process.env.STEWARD_CONFIG_DIR
  await rm(home, { recursive: true, force: true })
})

describe('addWorkspace', () => {
  it('asks for a directory with the Swift app’s own prompt and message', async () => {
    const dialog = fakePicker({ canceled: true, filePaths: [] })

    await addWorkspace(dialog, undefined, vi.fn())

    expect(dialog.showOpenDialog).toHaveBeenCalledWith({
      properties: ['openDirectory'],
      buttonLabel: 'Add Workspace',
      message: 'Choose a folder to add as a workspace.',
    })
  })

  it('shows the picker on the given window when one is passed', async () => {
    const dialog = fakePicker({ canceled: true, filePaths: [] })
    const window = {} as import('electron').BrowserWindow

    await addWorkspace(dialog, window, vi.fn())

    expect(dialog.showOpenDialog).toHaveBeenCalledWith(window, expect.objectContaining({ buttonLabel: 'Add Workspace' }))
  })

  it('builds the workspace forFolder builds: the folder’s name, the ~-form path, a fresh id', async () => {
    await seed([workspace({ id: 'a', path: '~/code/other' })])
    const picked = join(home, 'code', 'steward')
    await mkdir(picked, { recursive: true })

    const select = vi.fn()
    await addWorkspace(fakePicker({ canceled: false, filePaths: [picked] }), undefined, select)

    const list = stored()
    expect(list).toHaveLength(2)
    const added = list[1]!
    expect(added.name).toBe('steward')
    expect(added.path).toBe('~/code/steward')
    expect(added.parentID).toBeNull()
    expect(added.group).toBeNull()
    expect(added.archivedAt).toBeNull()
    expect(added.plainWorktree).toBe(false)
    expect(added.claudeCommand).toBeNull()
    expect(added.remoteCommand).toBeNull()
    expect(added.id).not.toBe('a')
    expect(added.id).not.toBe('')
    expect(select).toHaveBeenCalledWith(added.id)
  })

  it('writes nothing when the dialog is cancelled', async () => {
    await seed([workspace({ id: 'a' })])
    const select = vi.fn()

    await addWorkspace(fakePicker({ canceled: true, filePaths: [join(home, 'code')] }), undefined, select)

    expect(stored()).toHaveLength(1)
    expect(select).not.toHaveBeenCalled()
  })

  // A folder that is already a workspace is never an error.
  it('unarchives an archived row at the same path instead of adding a second one', async () => {
    const picked = join(home, 'code', 'steward')
    await mkdir(picked, { recursive: true })
    await seed([workspace({ id: 'a', path: '~/code/steward', archivedAt: 810644285 })])

    // The sidebar can only select a row that exists, so the unarchive has to have landed by the
    // time the id is pushed — asserted here by reading the file from inside the callback.
    const seenWhenSelected: Array<number | null> = []
    const select = vi.fn((id: string) => {
      seenWhenSelected.push(stored().find((w) => w.id === id)?.archivedAt ?? null)
    })

    await addWorkspace(fakePicker({ canceled: false, filePaths: [picked] }), undefined, select)

    const list = stored()
    expect(list).toHaveLength(1)
    expect(list[0]!.archivedAt).toBeNull()
    expect(select).toHaveBeenCalledWith('a')
    expect(seenWhenSelected).toEqual([null])
  })

  it('writes nothing at all when a live row already holds the folder, and selects it', async () => {
    const picked = join(home, 'code', 'steward')
    await mkdir(picked, { recursive: true })
    await seed([workspace({ id: 'a', path: '~/code/steward' })])
    const before = await readFile(join(configDir, 'workspaces.json'), 'utf8')
    const select = vi.fn()

    await addWorkspace(fakePicker({ canceled: false, filePaths: [picked] }), undefined, select)

    expect(await readFile(join(configDir, 'workspaces.json'), 'utf8')).toBe(before)
    expect(select).toHaveBeenCalledWith('a')
  })

  it('prefers a live top-level row over a worktree and over an archived one at the same path', async () => {
    const picked = join(home, 'code', 'steward')
    await mkdir(picked, { recursive: true })
    await seed([
      workspace({ id: 'archivedRoot', path: '~/code/steward', archivedAt: 810644285 }),
      workspace({ id: 'liveChild', path: '~/code/steward', parentID: 'liveRoot', plainWorktree: true }),
      workspace({ id: 'liveRoot', path: '~/code/steward' }),
    ])
    const select = vi.fn()

    await addWorkspace(fakePicker({ canceled: false, filePaths: [picked] }), undefined, select)

    expect(select).toHaveBeenCalledWith('liveRoot')
    expect(stored()).toHaveLength(3)
  })

  it('falls back to a live worktree when no live root holds the folder', async () => {
    const picked = join(home, 'code', 'steward')
    await mkdir(picked, { recursive: true })
    await seed([
      workspace({ id: 'archivedRoot', path: '~/code/steward', archivedAt: 810644285 }),
      workspace({ id: 'liveChild', path: '~/code/steward', parentID: 'archivedRoot', plainWorktree: true }),
    ])
    const select = vi.fn()

    await addWorkspace(fakePicker({ canceled: false, filePaths: [picked] }), undefined, select)

    expect(select).toHaveBeenCalledWith('liveChild')
    expect(stored()).toHaveLength(2)
  })

  // The comparison is on the resolved path, so the same folder reached through a symlink is the
  // same workspace — not a second row that shadows the first.
  it('matches a stored path that reaches the picked folder through a symlink', async () => {
    const real = join(home, 'code', 'steward')
    await mkdir(real, { recursive: true })
    await symlink(real, join(home, 'link'))
    await seed([workspace({ id: 'a', path: '~/link' })])
    const select = vi.fn()

    await addWorkspace(fakePicker({ canceled: false, filePaths: [real] }), undefined, select)

    expect(stored()).toHaveLength(1)
    expect(select).toHaveBeenCalledWith('a')
  })

  // A workspace on a volume that is not mounted resolves to nothing, and the picker must still
  // work. The fallback has to be the row's *own* path: a shared sentinel would make every
  // unresolvable row look like the same folder, and the picked one would match the wrong row.
  it('falls back to each row’s own path when a folder cannot be resolved', async () => {
    const picked = join(home, 'nope', 'wanted')
    await seed([
      workspace({ id: 'otherDeadMount', path: join(home, 'nope', 'other') }),
      workspace({ id: 'wanted', path: picked }),
    ])
    const select = vi.fn()

    await addWorkspace(fakePicker({ canceled: false, filePaths: [picked] }), undefined, select)

    expect(select).toHaveBeenCalledWith('wanted')
    expect(stored()).toHaveLength(2)
  })

  // A write that does not land means no row, so the selection must not go out — the sidebar would
  // correctly ignore the id and nothing anywhere would say why the folder never appeared.
  it('reports a failed write verbatim and sends no selection', async () => {
    const picked = join(home, 'code', 'steward')
    await mkdir(picked, { recursive: true })
    await seed([])
    // A config directory nothing may write into. Restored in a `finally`, before `afterEach` tries
    // to remove the temp root.
    await chmod(configDir, 0o555)
    const dialog = fakePicker({ canceled: false, filePaths: [picked] })
    const select = vi.fn()

    try {
      await addWorkspace(dialog, undefined, select)
    } finally {
      await chmod(configDir, 0o755)
    }

    const options = (dialog.showMessageBox as unknown as { mock: { calls: [MessageBoxOptions][] } }).mock.calls[0]![0]
    expect(options.type).toBe('error')
    expect(options.message).toBe('Could not add the workspace.')
    // The path is the only part that tells the user which file the write could not reach.
    expect(options.detail).toContain(configDir)
    expect(select).not.toHaveBeenCalled()
  })

  it('writes nothing when the config will not parse', async () => {
    await mkdir(configDir, { recursive: true })
    await writeFile(join(configDir, 'workspaces.json'), '{ not json')
    const picked = join(home, 'code', 'steward')
    await mkdir(picked, { recursive: true })
    const select = vi.fn()

    await addWorkspace(fakePicker({ canceled: false, filePaths: [picked] }), undefined, select)

    expect(await readFile(join(configDir, 'workspaces.json'), 'utf8')).toBe('{ not json')
    expect(select).not.toHaveBeenCalled()
  })
})
