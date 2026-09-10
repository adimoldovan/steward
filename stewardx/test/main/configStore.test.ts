import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  readCollapsedGroups,
  readGitRepoIDs,
  readSplitRatio,
  readWordWrap,
  readWorkspaces,
  writeCollapsedGroups,
  writeSplitRatio,
  writeWordWrap,
} from '../../src/main/configStore.ts'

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
    const repoPath = join(stewardDir, 'repo')
    const plainPath = join(stewardDir, 'plain')
    await mkdir(join(repoPath, '.git'), { recursive: true })
    await mkdir(plainPath, { recursive: true })
    await writeFile(
      join(stewardDir, 'workspaces.json'),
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

  it('fails the whole read on a malformed file', async () => {
    await writeFile(join(stewardDir, 'workspaces.json'), '{ not json')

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

describe('readGitRepoIDs', () => {
  it('reports which workspace ids are git repos', async () => {
    const repoPath = join(stewardDir, 'repo')
    const plainPath = join(stewardDir, 'plain')
    await mkdir(join(repoPath, '.git'), { recursive: true })
    await mkdir(plainPath, { recursive: true })
    await writeFile(
      join(stewardDir, 'workspaces.json'),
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
    const repoPath = join(stewardDir, 'repo')
    await mkdir(join(repoPath, '.git'), { recursive: true })
    await writeFile(
      join(stewardDir, 'workspaces.json'),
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
