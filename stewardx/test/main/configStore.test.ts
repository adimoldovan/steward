import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readCollapsedGroups, readWorkspaces, writeCollapsedGroups } from '../../src/main/configStore.ts'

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
  it('decodes a good file and reports which ids are git repos', async () => {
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
    expect(result.gitRepoIDs).toEqual(['a'])
  })

  it('returns an empty list, not an error, when the file is missing', async () => {
    const result = await readWorkspaces()
    expect(result).toEqual({ ok: true, workspaces: [], gitRepoIDs: [] })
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
