import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest'
import {
  mutateWorkspaces,
  mutateWorkspacesDetailed,
  onConfigChanged,
  readCollapsedGroups,
  readDefaultClaudeCommand,
  readFoldedWorktrees,
  readGitRepoIDs,
  readHandoverCommand,
  readIdleEviction,
  readMarkdownPreviewRatio,
  readSidebarWidth,
  readSplitRatio,
  readSidebarVisible,
  readWordWrap,
  readWorkspaces,
  readWorktreesFolder,
  writeCollapsedGroups,
  writeDefaultClaudeCommand,
  writeFoldedWorktrees,
  writeMarkdownPreviewRatio,
  writeSidebarWidth,
  writeSplitRatio,
  writeStartCommands,
  writeSidebarVisible,
  writeWordWrap,
  writeWorktreesFolder,
} from '../../../src/main/configStore.ts'
import { DISABLED } from '../../../src/shared/idleEviction.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'

let root: string
let configDir: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'steward-configstore-'))
  configDir = join(root, 'steward')
  process.env.STEWARD_CONFIG_DIR = configDir
})

afterEach(async () => {
  delete process.env.STEWARD_CONFIG_DIR
  await rm(root, { recursive: true, force: true })
})

describe('readWorkspaces', () => {
  it('decodes a good file', async () => {
    const repoPath = join(configDir, 'repo')
    const plainPath = join(configDir, 'plain')
    await mkdir(join(repoPath, '.git'), { recursive: true })
    await mkdir(plainPath, { recursive: true })
    await writeFile(
      join(configDir, 'workspaces.json'),
      JSON.stringify({
        workspaces: [
          { id: 'a', name: 'Repo', path: repoPath },
          { id: 'b', name: 'Plain', path: plainPath },
        ],
      }),
    )

    const result = await readWorkspaces()

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected ok')
    expect(result.workspaces).toHaveLength(2)
  })

  it('returns an empty list, not an error, when the file is missing', async () => {
    const result = await readWorkspaces()
    expect(result).toEqual({ ok: true, workspaces: [] })
  })

  it('reads an empty and a whitespace-only file both as an empty list', async () => {
    await mkdir(configDir, { recursive: true })
    await writeFile(join(configDir, 'workspaces.json'), '')
    expect(await readWorkspaces()).toEqual({ ok: true, workspaces: [] })

    await writeFile(join(configDir, 'workspaces.json'), '   \n\t  ')
    expect(await readWorkspaces()).toEqual({ ok: true, workspaces: [] })
  })

  it('fails the whole read on a malformed file', async () => {
    await mkdir(configDir, { recursive: true })
    await writeFile(join(configDir, 'workspaces.json'), '{ not json')

    const result = await readWorkspaces()
    expect(result.ok).toBe(false)
  })

  it('writes nothing while reading', async () => {
    await mkdir(configDir, { recursive: true })
    const before = await readdir(configDir)
    await readWorkspaces()

    expect(await readdir(configDir)).toEqual(before)
  })
})

/** Ported from `WorkspaceStoreTests.swift`'s idle eviction tests. Swift's absent block is `nil`, read as disabled. */
describe('readIdleEviction', () => {
  async function writeConfig(value: Record<string, unknown>): Promise<void> {
    await mkdir(configDir, { recursive: true })
    await writeFile(join(configDir, 'workspaces.json'), JSON.stringify({ workspaces: [], ...value }))
  }

  it('loads the block', async () => {
    await writeConfig({ idleEviction: { enabled: true, foregroundIdleMinutes: 20, outputQuietMinutes: 3 } })
    expect(await readIdleEviction()).toEqual({ enabled: true, foregroundIdleMinutes: 20, outputQuietMinutes: 3 })
  })

  it('reads an absent block as DISABLED', async () => {
    await writeConfig({})
    expect(await readIdleEviction()).toEqual(DISABLED)
  })

  it('decodes a present block that is disabled', async () => {
    await writeConfig({ idleEviction: { enabled: false, foregroundIdleMinutes: 5 } })
    expect(await readIdleEviction()).toEqual({ enabled: false, foregroundIdleMinutes: 5, outputQuietMinutes: 2 })
  })

  it('reads a missing or unparseable file as DISABLED', async () => {
    expect(await readIdleEviction()).toEqual(DISABLED)
    await mkdir(configDir, { recursive: true })
    await writeFile(join(configDir, 'workspaces.json'), '{ "idleEviction": { "enabled": true }, "workspaces": [')
    expect(await readIdleEviction()).toEqual(DISABLED)
  })

  it('keeps the block through a workspace mutation', async () => {
    await writeConfig({
      idleEviction: { enabled: true, foregroundIdleMinutes: 15, outputQuietMinutes: 1 },
      workspaces: [{ id: 'a', name: 'Repo', path: '/repo' }],
    })
    expect(await mutateWorkspaces((list) => list.map((entry) => ({ ...entry, name: 'Renamed' })))).toMatchObject({
      outcome: 'written',
    })
    expect(await readIdleEviction()).toEqual({ enabled: true, foregroundIdleMinutes: 15, outputQuietMinutes: 1 })
  })
})

describe('readGitRepoIDs', () => {
  it('reports which workspace ids are git repos', async () => {
    const repoPath = join(configDir, 'repo')
    const plainPath = join(configDir, 'plain')
    await mkdir(join(repoPath, '.git'), { recursive: true })
    await mkdir(plainPath, { recursive: true })
    await writeFile(
      join(configDir, 'workspaces.json'),
      JSON.stringify({
        workspaces: [
          { id: 'a', name: 'Repo', path: repoPath },
          { id: 'b', name: 'Plain', path: plainPath },
        ],
      }),
    )

    expect(await readGitRepoIDs()).toEqual(['a'])
  })

  // Final review Important 2, "wasted work" half: archived workspaces are stat'ed for a
  // badge no row shows, so they should be skipped.
  it('skips archived workspaces', async () => {
    const repoPath = join(configDir, 'repo')
    await mkdir(join(repoPath, '.git'), { recursive: true })
    await writeFile(
      join(configDir, 'workspaces.json'),
      JSON.stringify({
        workspaces: [{ id: 'a', name: 'Repo', path: repoPath, archivedAt: 1700000000 }],
      }),
    )

    expect(await readGitRepoIDs()).toEqual([])
  })

  it('returns an empty list when the file is missing', async () => {
    expect(await readGitRepoIDs()).toEqual([])
  })
})

describe('mutateWorkspacesDetailed', () => {
  const fixtureWorkspace = (overrides: Partial<Workspace> = {}): Workspace => ({
    id: 'a',
    name: 'Repo',
    path: '/repo',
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
  })

  it('carries changedIDs and the mutated list through on a written outcome', async () => {
    await mkdir(configDir, { recursive: true })
    await writeFile(
      join(configDir, 'workspaces.json'),
      JSON.stringify({ workspaces: [fixtureWorkspace()] }),
    )

    const outcome = await mutateWorkspacesDetailed((list) => ({
      list: list.map((w) => ({ ...w, name: 'Renamed' })),
      changedIDs: ['a'],
    }))

    expect(outcome.outcome).toBe('written')
    expect(outcome.changedIDs).toEqual(['a'])
    // `list`: what `ipc.ts` reopens a foreground eviction from, without a second disk read.
    expect(outcome.list?.[0]?.name).toBe('Renamed')
    const onDisk = JSON.parse(await readFile(join(configDir, 'workspaces.json'), 'utf8')) as {
      workspaces: Array<{ name: string }>
    }
    expect(onDisk.workspaces[0]?.name).toBe('Renamed')
  })

  it('reports refused, with no changedIDs, for a mutation that returns null', async () => {
    await mkdir(configDir, { recursive: true })
    await writeFile(join(configDir, 'workspaces.json'), JSON.stringify({ workspaces: [fixtureWorkspace()] }))

    const outcome = await mutateWorkspacesDetailed(() => null)

    expect(outcome).toEqual({ outcome: 'refused' })
  })
})

describe('writeWorkspaces', () => {
  const workspace = (overrides: Partial<Workspace> = {}): Workspace => ({
    id: 'a',
    name: 'Repo',
    path: '/repo',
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
  })

  // There is no standalone `writeWorkspaces` export — every production write goes through
  // `mutateWorkspacesDetailed` (`ipc.ts`'s `workspaces:mutate` handler), so this drives the same
  // atomic-write/queue machinery through that entrypoint rather than a test-only wrapper.
  function writeWorkspaces(workspaces: readonly Workspace[]): Promise<{ ok: true } | { ok: false; error: string }> {
    return mutateWorkspacesDetailed(() => ({ list: [...workspaces] })).then((outcome) =>
      outcome.outcome === 'written' ? { ok: true } : { ok: false, error: outcome.outcome === 'failed' ? outcome.error : 'refused' },
    )
  }

  it('round-trips: an idleEviction block and an unmodelled workspace field both survive', async () => {
    await mkdir(configDir, { recursive: true })
    await writeFile(
      join(configDir, 'workspaces.json'),
      JSON.stringify({
        idleEviction: { enabled: true, minutes: 30 },
        workspaces: [{ id: 'a', name: 'Repo', path: '/repo', notModeledBySteward: 'kept anyway' }],
      }),
    )

    const read = await readWorkspaces()
    if (!read.ok) throw new Error('expected ok')
    const renamed = read.workspaces.map((entry) => (entry.id === 'a' ? { ...entry, name: 'Renamed' } : entry))

    const result = await writeWorkspaces(renamed)
    expect(result).toEqual({ ok: true })

    const after = JSON.parse(await readFile(join(configDir, 'workspaces.json'), 'utf8'))
    expect(after.idleEviction).toEqual({ enabled: true, minutes: 30 })
    expect(after.workspaces[0].notModeledBySteward).toBe('kept anyway')
    expect(after.workspaces[0].name).toBe('Renamed')
  })

  it('refuses to write onto a malformed file, and leaves it unchanged', async () => {
    await mkdir(configDir, { recursive: true })
    const broken = '{ not json'
    await writeFile(join(configDir, 'workspaces.json'), broken)

    const result = await writeWorkspaces([workspace()])

    expect(result.ok).toBe(false)
    expect(await readFile(join(configDir, 'workspaces.json'), 'utf8')).toBe(broken)
  })

  it('creates the file when it is missing', async () => {
    const result = await writeWorkspaces([workspace()])
    expect(result).toEqual({ ok: true })

    const after = JSON.parse(await readFile(join(configDir, 'workspaces.json'), 'utf8'))
    expect(after.workspaces).toHaveLength(1)
    expect(after.workspaces[0].id).toBe('a')
  })

  it('leaves no temp file behind after a successful write', async () => {
    await writeWorkspaces([workspace()])

    expect(await readdir(configDir)).toEqual(['workspaces.json'])
  })

  it('fires onConfigChanged after a successful write, and not after a refused one', async () => {
    let fired = 0
    const dispose = onConfigChanged(() => {
      fired += 1
    })
    onTestFinished(dispose)

    await mkdir(configDir, { recursive: true })
    await writeFile(join(configDir, 'workspaces.json'), '{ not json')
    const refused = await writeWorkspaces([workspace()])
    expect(refused.ok).toBe(false)
    expect(fired).toBe(0)

    await writeFile(join(configDir, 'workspaces.json'), JSON.stringify({ workspaces: [] }))
    const succeeded = await writeWorkspaces([workspace()])
    expect(succeeded.ok).toBe(true)
    expect(fired).toBe(1)
  })

  // The config directory does not exist yet and cannot be created, so the failure is the `mkdir`
  // itself — the one step of the atomic write with no earlier read to fail first.
  it('reports a config directory it cannot create, rather than rejecting', async () => {
    const sealed = join(root, 'sealed')
    await mkdir(sealed, { recursive: true })
    await chmod(sealed, 0o555)
    process.env.STEWARD_CONFIG_DIR = join(sealed, 'steward')

    const result = await writeWorkspaces([workspace()])
    await chmod(sealed, 0o755)

    expect(result.ok).toBe(false)
  })

  it('survives a change listener that throws, and still reports the write as done', async () => {
    const dispose = onConfigChanged(() => {
      throw new Error('subscriber is broken')
    })
    onTestFinished(dispose)

    expect(await writeWorkspaces([workspace()])).toEqual({ ok: true })
  })
})

describe('readCollapsedGroups', () => {
  it('returns an empty array when the file is missing', async () => {
    expect(await readCollapsedGroups()).toEqual([])
  })

  it('returns an empty array when the file is corrupt', async () => {
    await mkdir(configDir, { recursive: true })
    await writeFile(join(configDir, 'sidebar-state.json'), 'not json at all')

    expect(await readCollapsedGroups()).toEqual([])
  })

  it('round-trips a write through a read', async () => {
    await writeCollapsedGroups(['Work', 'Personal'])
    expect(await readCollapsedGroups()).toEqual(['Work', 'Personal'])
  })
})

describe('writeCollapsedGroups', () => {
  it('writes under configDir() and nowhere else', async () => {
    await writeCollapsedGroups(['Work'])

    expect(JSON.parse(await readFile(join(configDir, 'sidebar-state.json'), 'utf8'))).toEqual(['Work'])
    expect(await readdir(root)).toEqual(['steward'])
  })
})

describe('the folded-worktree set', () => {
  it('returns an empty array when the file is missing', async () => {
    expect(await readFoldedWorktrees()).toEqual([])
  })

  it('returns an empty array when the file is corrupt', async () => {
    await mkdir(configDir, { recursive: true })
    await writeFile(join(configDir, 'folded-worktrees.json'), 'not json at all')

    expect(await readFoldedWorktrees()).toEqual([])
  })

  it('round-trips a write through a read', async () => {
    await writeFoldedWorktrees(['alpha2', 'beta1'])
    expect(await readFoldedWorktrees()).toEqual(['alpha2', 'beta1'])
  })

  it('writes to folded-worktrees.json under configDir(), and nowhere else', async () => {
    await writeFoldedWorktrees(['alpha2'])

    expect(JSON.parse(await readFile(join(configDir, 'folded-worktrees.json'), 'utf8'))).toEqual(['alpha2'])
    expect(await readdir(root)).toEqual(['steward'])
  })

  // The two sets share `readStringList`/`writeStringList`, so a file name typed twice would make
  // each write clobber the other — mutual, silent data loss that every other test here reads as
  // green. This is the only thing that holds them apart.
  it('keeps its file apart from the collapsed groups\' one', async () => {
    await writeCollapsedGroups(['Work'])
    await writeFoldedWorktrees(['alpha2'])

    expect(await readCollapsedGroups()).toEqual(['Work'])
    expect(await readFoldedWorktrees()).toEqual(['alpha2'])
    expect(await readdir(configDir)).toContain('folded-worktrees.json')
    expect(await readdir(configDir)).toContain('sidebar-state.json')
  })
})

describe('the split ratio', () => {
  it('defaults to an even split when nothing is stored', async () => {
    expect(await readSplitRatio()).toBe(0.5)
  })

  it('round-trips a write through a read', async () => {
    await writeSplitRatio(0.7)
    expect(await readSplitRatio()).toBe(0.7)
  })

  it('ignores a ratio that is not a fraction of the pane', async () => {
    await writeSplitRatio(0.7)
    for (const bad of [0, 1, -0.2, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await writeSplitRatio(bad)
    }
    expect(await readSplitRatio()).toBe(0.7)
  })

  it('falls back to an even split when the stored value is corrupt', async () => {
    await mkdir(configDir, { recursive: true })
    await writeFile(join(configDir, 'split-ratio.json'), '"three quarters"')

    expect(await readSplitRatio()).toBe(0.5)
  })

  it('writes under configDir() and nowhere else', async () => {
    await writeSplitRatio(0.4)

    expect(JSON.parse(await readFile(join(configDir, 'split-ratio.json'), 'utf8'))).toBe(0.4)
    expect(await readdir(root)).toEqual(['steward'])
  })
})

describe('the sidebar width', () => {
  it('defaults to 260px when nothing is stored', async () => {
    expect(await readSidebarWidth()).toBe(260)
  })

  it('round-trips a write through a read', async () => {
    await writeSidebarWidth(340)
    expect(await readSidebarWidth()).toBe(340)
  })

  it('stores a width inside the bounds, whatever it was handed', async () => {
    await writeSidebarWidth(10)
    expect(await readSidebarWidth()).toBe(180)

    await writeSidebarWidth(4000)
    expect(await readSidebarWidth()).toBe(600)

    await writeSidebarWidth(Number.NaN)
    expect(await readSidebarWidth()).toBe(260)
  })

  it('falls back to the default when the stored value is corrupt', async () => {
    await mkdir(configDir, { recursive: true })
    await writeFile(join(configDir, 'sidebar-width.json'), '"wide"')

    expect(await readSidebarWidth()).toBe(260)
  })

  it('writes under configDir() and nowhere else', async () => {
    await writeSidebarWidth(300)

    expect(JSON.parse(await readFile(join(configDir, 'sidebar-width.json'), 'utf8'))).toBe(300)
    expect(await readdir(root)).toEqual(['steward'])
  })
})

describe('the markdown preview ratio', () => {
  it('defaults to an even split when nothing is stored', async () => {
    expect(await readMarkdownPreviewRatio()).toBe(0.5)
  })

  it('round-trips a write, apart from the terminals\' split ratio', async () => {
    await writeSplitRatio(0.3)
    await writeMarkdownPreviewRatio(0.7)
    expect(await readMarkdownPreviewRatio()).toBe(0.7)
    expect(await readSplitRatio()).toBe(0.3)
    expect(JSON.parse(await readFile(join(configDir, 'markdown-preview-ratio.json'), 'utf8'))).toBe(0.7)
  })

  it('keeps the last of many writes asked for at once', async () => {
    const ratios: number[] = Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? 0.25 : 0.123456789012345))
    ratios.push(0.5)
    await Promise.all(ratios.map((ratio) => writeMarkdownPreviewRatio(ratio)))
    expect(await readMarkdownPreviewRatio()).toBe(0.5)
  })

  it('ignores a ratio that is not a fraction of the pane', async () => {
    await writeMarkdownPreviewRatio(0.7)
    for (const bad of [0, 1, -0.2, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) await writeMarkdownPreviewRatio(bad)
    expect(await readMarkdownPreviewRatio()).toBe(0.7)
  })

  it('falls back to an even split when the stored value is corrupt', async () => {
    await mkdir(configDir, { recursive: true })
    await writeFile(join(configDir, 'markdown-preview-ratio.json'), '"wide"')
    expect(await readMarkdownPreviewRatio()).toBe(0.5)
  })
})

describe('the editor word-wrap setting', () => {
  it('is off when nothing is stored, matching the Swift app\u2019s default', async () => {
    expect(await readWordWrap()).toBe(false)
  })

  it('round-trips a write through a read, both ways', async () => {
    await writeWordWrap(true)
    expect(await readWordWrap()).toBe(true)

    await writeWordWrap(false)
    expect(await readWordWrap()).toBe(false)
  })

  it('falls back to off when the stored value is corrupt', async () => {
    await mkdir(configDir, { recursive: true })
    await writeFile(join(configDir, 'word-wrap.json'), '"yes please"')

    expect(await readWordWrap()).toBe(false)
  })

  it('writes under configDir() and nowhere else', async () => {
    await writeWordWrap(true)

    expect(JSON.parse(await readFile(join(configDir, 'word-wrap.json'), 'utf8'))).toBe(true)
    expect(await readdir(root)).toEqual(['steward'])
  })
})

describe('the sidebar visibility setting', () => {
  it('shows the sidebar when nothing is stored', async () => {
    expect(await readSidebarVisible()).toBe(true)
  })

  it('round-trips a write through a read, both ways', async () => {
    await writeSidebarVisible(false)
    expect(await readSidebarVisible()).toBe(false)

    await writeSidebarVisible(true)
    expect(await readSidebarVisible()).toBe(true)
  })

  // A sidebar that will not come back is worse than one that forgot it was collapsed.
  it('falls back to shown when the stored value is corrupt', async () => {
    await mkdir(configDir, { recursive: true })
    await writeFile(join(configDir, 'sidebar-visible.json'), '{"visible":false}')

    expect(await readSidebarVisible()).toBe(true)
  })

  it('writes under configDir() and nowhere else', async () => {
    await writeSidebarVisible(false)

    expect(JSON.parse(await readFile(join(configDir, 'sidebar-visible.json'), 'utf8'))).toBe(false)
    expect(await readdir(root)).toEqual(['steward'])
  })

  // Two writers now: the View-menu item and the title bar's button. Interleaved open-truncate-write
  // on one file can leave a half-written value, which then reads back as the fallback. A runtime
  // test cannot show this — three five-byte writes settle in submission order either way — so this
  // reads the source, and reddens when the queue is taken back out.
  it('writes through a queue, as the ratio writer beside it does', async () => {
    const source = await readFile(
      join(import.meta.dirname, '..', '..', '..', 'src', 'main', 'configStore.ts'),
      'utf8',
    )
    const writer = source.slice(source.indexOf('async function writeFlag('))
    expect(writer.slice(0, writer.indexOf('\n}\n'))).toContain('flagQueue.run(')
  })
})

describe('the default claude command setting', () => {
  it('is claude when nothing is stored', () => {
    expect(readDefaultClaudeCommand()).toBe('claude')
  })

  it('round-trips a command, trims it, and reads an empty one back as the default', async () => {
    await writeDefaultClaudeCommand('  sv claude  ')
    expect(readDefaultClaudeCommand()).toBe('sv claude')

    await writeDefaultClaudeCommand('')
    expect(readDefaultClaudeCommand()).toBe('claude')
  })

  it('reads a hand-written file that holds no string as the default', async () => {
    await mkdir(configDir, { recursive: true })
    await writeFile(join(configDir, 'claude-command.json'), '{"command":"sv claude"}')

    expect(readDefaultClaudeCommand()).toBe('claude')
  })

  it('leaves no temp file behind', async () => {
    await writeDefaultClaudeCommand('sv claude')
    expect(await readdir(configDir)).toEqual(['claude-command.json'])
  })
})

describe('the handover command setting', () => {
  it('is the default when nothing is stored, and in a file from before the setting', async () => {
    expect(await readHandoverCommand()).toBe('/handover-pickup')

    await mkdir(configDir, { recursive: true })
    await writeFile(join(configDir, 'start-commands.json'), '{"issue":"/fix","pullRequest":""}')
    expect(await readHandoverCommand()).toBe('/handover-pickup')
  })

  it('reads a stored command, and off as no command', async () => {
    await writeStartCommands({ issue: '', pullRequest: '', handover: ' /pickup ' })
    expect(await readHandoverCommand()).toBe('/pickup')

    await writeStartCommands({ issue: '', pullRequest: '', handover: 'Off' })
    expect(await readHandoverCommand()).toBeNull()
  })
})

describe('the worktrees folder setting', () => {
  async function stored(value: string): Promise<void> {
    await mkdir(configDir, { recursive: true })
    await writeFile(join(configDir, 'worktrees-folder.json'), value)
  }

  it('is the sibling default when nothing is stored', async () => {
    expect(await readWorktreesFolder()).toBeNull()
  })

  it('round-trips a folder, and a reset back to the default', async () => {
    await writeWorktreesFolder('/Users/Shared/wt')
    expect(await readWorktreesFolder()).toBe('/Users/Shared/wt')

    await writeWorktreesFolder(null)
    expect(await readWorktreesFolder()).toBeNull()
  })

  it('leaves no temp file behind', async () => {
    await writeWorktreesFolder('/Users/Shared/wt')
    expect(await readdir(configDir)).toEqual(['worktrees-folder.json'])
  })

  it('expands a hand-written tilde and drops a trailing slash', async () => {
    const originalHome = process.env.HOME
    process.env.HOME = '/Users/me'
    onTestFinished(() => {
      process.env.HOME = originalHome
    })
    await stored('"~/worktrees/"')
    expect(await readWorktreesFolder()).toBe('/Users/me/worktrees')
  })

  it('reads a relative path, the root, a non-string and a broken file as the default', async () => {
    for (const value of ['"worktrees"', '"/"', '"/.."', '"/./"', '42', '{"folder":"/wt"}', '"/wt']) {
      await stored(value)
      expect(await readWorktreesFolder(), value).toBeNull()
    }
    await stored('"/wt"')
    expect(await readWorktreesFolder()).toBe('/wt')
    await stored('"/Volumes/Work "')
    expect(await readWorktreesFolder()).toBe('/Volumes/Work ')
  })
})
