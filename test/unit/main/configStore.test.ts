import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest'
import {
  ensureStewardXConfig,
  mutateWorkspaces,
  mutateWorkspacesDetailed,
  onConfigChanged,
  readCollapsedGroups,
  readGitRepoIDs,
  readIdleEviction,
  readMarkdownPreviewRatio,
  readSidebarWidth,
  readSplitRatio,
  readWordWrap,
  readWorkspaces,
  writeCollapsedGroups,
  writeMarkdownPreviewRatio,
  writeSidebarWidth,
  writeSplitRatio,
  writeWordWrap,
} from '../../../src/main/configStore.ts'
import { DISABLED } from '../../../src/shared/idleEviction.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'

let root: string
let stewardDir: string
let stewardxDir: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'stewardx-configstore-'))
  stewardDir = join(root, 'steward')
  stewardxDir = join(root, 'stewardx')
  await mkdir(stewardDir, { recursive: true })
  process.env.STEWARDX_STEWARD_CONFIG_DIR = stewardDir
  process.env.STEWARDX_CONFIG_DIR = stewardxDir
})

afterEach(async () => {
  delete process.env.STEWARDX_STEWARD_CONFIG_DIR
  delete process.env.STEWARDX_CONFIG_DIR
  await rm(root, { recursive: true, force: true })
})

describe('readWorkspaces', () => {
  it('decodes a good file', async () => {
    const repoPath = join(stewardxDir, 'repo')
    const plainPath = join(stewardxDir, 'plain')
    await mkdir(join(repoPath, '.git'), { recursive: true })
    await mkdir(plainPath, { recursive: true })
    await writeFile(
      join(stewardxDir, 'workspaces.json'),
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

  it('reads StewardX’s own directory, not Steward’s', async () => {
    await writeFile(join(stewardDir, 'workspaces.json'), JSON.stringify({ workspaces: [{ id: 's', name: 'Steward Only', path: '/steward' }] }))
    await mkdir(stewardxDir, { recursive: true })
    await writeFile(join(stewardxDir, 'workspaces.json'), JSON.stringify({ workspaces: [{ id: 'x', name: 'StewardX Only', path: '/stewardx' }] }))

    const result = await readWorkspaces()

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected ok')
    expect(result.workspaces.map((workspace) => workspace.id)).toEqual(['x'])
  })

  it('reads an empty list when StewardX’s file is missing, even though Steward’s is full', async () => {
    await writeFile(join(stewardDir, 'workspaces.json'), JSON.stringify({ workspaces: [{ id: 's', name: 'Steward Only', path: '/steward' }] }))

    expect(await readWorkspaces()).toEqual({ ok: true, workspaces: [] })
  })

  it('reads an empty and a whitespace-only file both as an empty list', async () => {
    await mkdir(stewardxDir, { recursive: true })
    await writeFile(join(stewardxDir, 'workspaces.json'), '')
    expect(await readWorkspaces()).toEqual({ ok: true, workspaces: [] })

    await writeFile(join(stewardxDir, 'workspaces.json'), '   \n\t  ')
    expect(await readWorkspaces()).toEqual({ ok: true, workspaces: [] })
  })

  it('fails the whole read on a malformed file', async () => {
    await mkdir(stewardxDir, { recursive: true })
    await writeFile(join(stewardxDir, 'workspaces.json'), '{ not json')

    const result = await readWorkspaces()
    expect(result.ok).toBe(false)
  })

  it('never writes anything under the steward config dir', async () => {
    const before = await readdir(stewardDir)
    await readWorkspaces()
    const after = await readdir(stewardDir)

    expect(after).toEqual(before)
  })
})

/** Ported from `WorkspaceStoreTests.swift`'s idle eviction tests. Swift's absent block is `nil`, read as disabled. */
describe('readIdleEviction', () => {
  async function writeConfig(value: Record<string, unknown>): Promise<void> {
    await mkdir(stewardxDir, { recursive: true })
    await writeFile(join(stewardxDir, 'workspaces.json'), JSON.stringify({ workspaces: [], ...value }))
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
    await mkdir(stewardxDir, { recursive: true })
    await writeFile(join(stewardxDir, 'workspaces.json'), '{ "idleEviction": { "enabled": true }, "workspaces": [')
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
    const repoPath = join(stewardxDir, 'repo')
    const plainPath = join(stewardxDir, 'plain')
    await mkdir(join(repoPath, '.git'), { recursive: true })
    await mkdir(plainPath, { recursive: true })
    await writeFile(
      join(stewardxDir, 'workspaces.json'),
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
    const repoPath = join(stewardxDir, 'repo')
    await mkdir(join(repoPath, '.git'), { recursive: true })
    await writeFile(
      join(stewardxDir, 'workspaces.json'),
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

describe('ensureStewardXConfig', () => {
  const stewardBytes = () =>
    Buffer.from(
      [
        '{',
        '  // a hand comment',
        '  "idleEviction": { "enabled": true, "minutes": 30 },',
        '  "workspaces": [',
        '    { "id": "a", "name": "Repo", "path": "/repo", "notModeledByStewardX": "kept anyway" },',
        '  ],',
        '}',
      ].join('\n'),
      'utf8',
    )

  it('copies Steward’s file byte for byte', async () => {
    const source = stewardBytes()
    await writeFile(join(stewardDir, 'workspaces.json'), source)

    const outcome = await ensureStewardXConfig()

    expect(outcome).toBe('copied')
    const copied = await readFile(join(stewardxDir, 'workspaces.json'))
    expect(copied.equals(source)).toBe(true)
  })

  it('returns "no-source" and writes nothing when Steward has no file', async () => {
    const outcome = await ensureStewardXConfig()
    expect(outcome).toBe('no-source')
    expect(await readdir(root)).toEqual(['steward'])
  })

  it('leaves no temp file behind after a copy', async () => {
    await writeFile(join(stewardDir, 'workspaces.json'), stewardBytes())

    await ensureStewardXConfig()

    expect(await readdir(stewardxDir)).toEqual(['workspaces.json'])
    expect(await readdir(stewardDir)).toEqual(['workspaces.json'])
  })

  it('returns "kept" and leaves an existing StewardX file untouched', async () => {
    await writeFile(join(stewardDir, 'workspaces.json'), stewardBytes())
    await mkdir(stewardxDir, { recursive: true })
    const existing = Buffer.from(JSON.stringify({ workspaces: [{ id: 'x', name: 'Existing', path: '/x' }] }))
    await writeFile(join(stewardxDir, 'workspaces.json'), existing)

    const outcome = await ensureStewardXConfig()

    expect(outcome).toBe('kept')
    const after = await readFile(join(stewardxDir, 'workspaces.json'))
    expect(after.equals(existing)).toBe(true)
  })

  it('overwrites an existing StewardX file when overwrite is true', async () => {
    const source = stewardBytes()
    await writeFile(join(stewardDir, 'workspaces.json'), source)
    await mkdir(stewardxDir, { recursive: true })
    await writeFile(join(stewardxDir, 'workspaces.json'), Buffer.from('{"workspaces":[]}'))

    const outcome = await ensureStewardXConfig({ overwrite: true })

    expect(outcome).toBe('copied')
    const after = await readFile(join(stewardxDir, 'workspaces.json'))
    expect(after.equals(source)).toBe(true)
  })

  it('never modifies Steward’s file', async () => {
    const source = stewardBytes()
    await writeFile(join(stewardDir, 'workspaces.json'), source)

    await ensureStewardXConfig()
    await ensureStewardXConfig()
    await ensureStewardXConfig({ overwrite: true })

    const after = await readFile(join(stewardDir, 'workspaces.json'))
    expect(after.equals(source)).toBe(true)
  })

  it('fires onConfigChanged on an overwrite copy', async () => {
    await writeFile(join(stewardDir, 'workspaces.json'), stewardBytes())
    await mkdir(stewardxDir, { recursive: true })
    await writeFile(join(stewardxDir, 'workspaces.json'), Buffer.from('{"workspaces":[]}'))
    let fired = 0
    const dispose = onConfigChanged(() => {
      fired += 1
    })
    onTestFinished(dispose)

    expect(await ensureStewardXConfig({ overwrite: true })).toBe('copied')

    expect(fired).toBe(1)
  })

  it('fires onConfigChanged on the first-launch copy, with no StewardX file present yet', async () => {
    await writeFile(join(stewardDir, 'workspaces.json'), stewardBytes())
    let fired = 0
    const dispose = onConfigChanged(() => {
      fired += 1
    })
    onTestFinished(dispose)

    expect(await ensureStewardXConfig()).toBe('copied')

    expect(fired).toBe(1)
  })

  it('fires nothing when an existing file is kept', async () => {
    await writeFile(join(stewardDir, 'workspaces.json'), stewardBytes())
    await mkdir(stewardxDir, { recursive: true })
    await writeFile(join(stewardxDir, 'workspaces.json'), Buffer.from('{"workspaces":[]}'))
    let fired = 0
    const dispose = onConfigChanged(() => {
      fired += 1
    })
    onTestFinished(dispose)

    expect(await ensureStewardXConfig()).toBe('kept')

    expect(fired).toBe(0)
  })

  it('fires nothing when there is no source to copy', async () => {
    let fired = 0
    const dispose = onConfigChanged(() => {
      fired += 1
    })
    onTestFinished(dispose)

    expect(await ensureStewardXConfig()).toBe('no-source')

    expect(fired).toBe(0)
  })

  it('fires nothing when the copy fails to write', async () => {
    await writeFile(join(stewardDir, 'workspaces.json'), stewardBytes())
    const sealed = join(root, 'sealed')
    await mkdir(sealed, { recursive: true })
    await chmod(sealed, 0o555)
    process.env.STEWARDX_CONFIG_DIR = join(sealed, 'stewardx')
    let fired = 0
    const dispose = onConfigChanged(() => {
      fired += 1
    })

    const outcome = await ensureStewardXConfig()
    await chmod(sealed, 0o755)
    dispose()

    expect(outcome).toEqual({ error: expect.any(String) })
    expect(fired).toBe(0)
  })

  // Both `ensureStewardXConfig` and `mutateWorkspaces` share `configQueue`, so this passes today.
  // It exists to pin that sharing (controller mutation N4), not to prove anything is broken.
  it('does not interleave a re-import with a concurrent mutation', async () => {
    const source = Buffer.from(JSON.stringify({ workspaces: [{ id: 'from-steward', name: 'Steward', path: '/s' }] }))
    await writeFile(join(stewardDir, 'workspaces.json'), source)
    await mkdir(stewardxDir, { recursive: true })
    await writeFile(
      join(stewardxDir, 'workspaces.json'),
      JSON.stringify({ workspaces: [{ id: 'existing', name: 'Existing', path: '/x' }] }),
    )

    const [ensureResult] = await Promise.all([
      ensureStewardXConfig({ overwrite: true }),
      mutateWorkspaces((list) => [...list, { ...list[0]!, id: 'added', name: 'Added' }]),
    ])
    expect(ensureResult).toBe('copied')

    // Queued, the two orders give `[from-steward, added]` (copy first, then the mutation reads
    // Steward's list) or `[from-steward]` (mutation first, then the copy replaces it). Both keep
    // the re-imported row. Unqueued, the mutation reads the old list, the copy lands, and the
    // mutation's write puts the pre-import list back — losing the re-import with nothing to say so.
    const text = await readFile(join(stewardxDir, 'workspaces.json'), 'utf8')
    const parsed: unknown = JSON.parse(text)
    expect(parsed).toBeTypeOf('object')
    const ids = (parsed as { workspaces: Array<{ id: string }> }).workspaces.map((workspace) => workspace.id)
    expect(ids).toContain('from-steward')
    expect(ids).not.toContain('existing')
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
    await mkdir(stewardxDir, { recursive: true })
    await writeFile(
      join(stewardxDir, 'workspaces.json'),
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
    const onDisk = JSON.parse(await readFile(join(stewardxDir, 'workspaces.json'), 'utf8')) as {
      workspaces: Array<{ name: string }>
    }
    expect(onDisk.workspaces[0]?.name).toBe('Renamed')
  })

  it('reports refused, with no changedIDs, for a mutation that returns null', async () => {
    await mkdir(stewardxDir, { recursive: true })
    await writeFile(join(stewardxDir, 'workspaces.json'), JSON.stringify({ workspaces: [fixtureWorkspace()] }))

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
    await mkdir(stewardxDir, { recursive: true })
    await writeFile(
      join(stewardxDir, 'workspaces.json'),
      JSON.stringify({
        idleEviction: { enabled: true, minutes: 30 },
        workspaces: [{ id: 'a', name: 'Repo', path: '/repo', notModeledByStewardX: 'kept anyway' }],
      }),
    )

    const read = await readWorkspaces()
    if (!read.ok) throw new Error('expected ok')
    const renamed = read.workspaces.map((entry) => (entry.id === 'a' ? { ...entry, name: 'Renamed' } : entry))

    const result = await writeWorkspaces(renamed)
    expect(result).toEqual({ ok: true })

    const after = JSON.parse(await readFile(join(stewardxDir, 'workspaces.json'), 'utf8'))
    expect(after.idleEviction).toEqual({ enabled: true, minutes: 30 })
    expect(after.workspaces[0].notModeledByStewardX).toBe('kept anyway')
    expect(after.workspaces[0].name).toBe('Renamed')
  })

  it('refuses to write onto a malformed file, and leaves it unchanged', async () => {
    await mkdir(stewardxDir, { recursive: true })
    const broken = '{ not json'
    await writeFile(join(stewardxDir, 'workspaces.json'), broken)

    const result = await writeWorkspaces([workspace()])

    expect(result.ok).toBe(false)
    expect(await readFile(join(stewardxDir, 'workspaces.json'), 'utf8')).toBe(broken)
  })

  it('creates the file when it is missing', async () => {
    const result = await writeWorkspaces([workspace()])
    expect(result).toEqual({ ok: true })

    const after = JSON.parse(await readFile(join(stewardxDir, 'workspaces.json'), 'utf8'))
    expect(after.workspaces).toHaveLength(1)
    expect(after.workspaces[0].id).toBe('a')
  })

  it('leaves no temp file behind after a successful write', async () => {
    await writeWorkspaces([workspace()])

    expect(await readdir(stewardxDir)).toEqual(['workspaces.json'])
  })

  it('fires onConfigChanged after a successful write, and not after a refused one', async () => {
    let fired = 0
    const dispose = onConfigChanged(() => {
      fired += 1
    })
    onTestFinished(dispose)

    await mkdir(stewardxDir, { recursive: true })
    await writeFile(join(stewardxDir, 'workspaces.json'), '{ not json')
    const refused = await writeWorkspaces([workspace()])
    expect(refused.ok).toBe(false)
    expect(fired).toBe(0)

    await writeFile(join(stewardxDir, 'workspaces.json'), JSON.stringify({ workspaces: [] }))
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
    process.env.STEWARDX_CONFIG_DIR = join(sealed, 'stewardx')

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
    await mkdir(stewardxDir, { recursive: true })
    await writeFile(join(stewardxDir, 'sidebar-state.json'), 'not json at all')

    expect(await readCollapsedGroups()).toEqual([])
  })

  it('round-trips a write through a read', async () => {
    await writeCollapsedGroups(['Work', 'Personal'])
    expect(await readCollapsedGroups()).toEqual(['Work', 'Personal'])
  })
})

describe('writeCollapsedGroups', () => {
  it('writes only under configDir(), never under the steward config dir', async () => {
    const before = await readdir(stewardDir)
    await writeCollapsedGroups(['Work'])

    const written = await readFile(join(stewardxDir, 'sidebar-state.json'), 'utf8')
    expect(JSON.parse(written)).toEqual(['Work'])

    const after = await readdir(stewardDir)
    expect(after).toEqual(before)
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
    await mkdir(stewardxDir, { recursive: true })
    await writeFile(join(stewardxDir, 'split-ratio.json'), '"three quarters"')

    expect(await readSplitRatio()).toBe(0.5)
  })

  it('writes only under configDir(), never under the steward config dir', async () => {
    const before = await readdir(stewardDir)
    await writeSplitRatio(0.4)

    expect(JSON.parse(await readFile(join(stewardxDir, 'split-ratio.json'), 'utf8'))).toBe(0.4)
    expect(await readdir(stewardDir)).toEqual(before)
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
    await mkdir(stewardxDir, { recursive: true })
    await writeFile(join(stewardxDir, 'sidebar-width.json'), '"wide"')

    expect(await readSidebarWidth()).toBe(260)
  })

  it('writes only under configDir(), never under the steward config dir', async () => {
    const before = await readdir(stewardDir)
    await writeSidebarWidth(300)

    expect(JSON.parse(await readFile(join(stewardxDir, 'sidebar-width.json'), 'utf8'))).toBe(300)
    expect(await readdir(stewardDir)).toEqual(before)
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
    expect(JSON.parse(await readFile(join(stewardxDir, 'markdown-preview-ratio.json'), 'utf8'))).toBe(0.7)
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
    await mkdir(stewardxDir, { recursive: true })
    await writeFile(join(stewardxDir, 'markdown-preview-ratio.json'), '"wide"')
    expect(await readMarkdownPreviewRatio()).toBe(0.5)
  })
})

describe('the editor word-wrap setting', () => {
  it('is off when nothing is stored, matching Steward\u2019s default', async () => {
    expect(await readWordWrap()).toBe(false)
  })

  it('round-trips a write through a read, both ways', async () => {
    await writeWordWrap(true)
    expect(await readWordWrap()).toBe(true)

    await writeWordWrap(false)
    expect(await readWordWrap()).toBe(false)
  })

  it('falls back to off when the stored value is corrupt', async () => {
    await mkdir(stewardxDir, { recursive: true })
    await writeFile(join(stewardxDir, 'word-wrap.json'), '"yes please"')

    expect(await readWordWrap()).toBe(false)
  })

  it('writes only under configDir(), never under the steward config dir', async () => {
    const before = await readdir(stewardDir)
    await writeWordWrap(true)

    expect(JSON.parse(await readFile(join(stewardxDir, 'word-wrap.json'), 'utf8'))).toBe(true)
    expect(await readdir(stewardDir)).toEqual(before)
  })
})
