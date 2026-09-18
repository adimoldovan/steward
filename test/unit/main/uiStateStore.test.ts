import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  evictWorktreeState,
  readColumnRatios,
  readFileTreeVisible,
  readOpenFiles,
  writeColumnRatios,
  writeFileTreeVisible,
  writeOpenFiles,
} from '../../../src/main/configStore.ts'

let configDir: string
let files: string

/**
 * Only the two timer functions the write policy uses. Faking `setImmediate` as well would reach
 * into `fs/promises`, which every assertion here awaits.
 */
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  configDir = await mkdtemp(join(tmpdir(), 'stewardx-uistate-'))
  files = await mkdtemp(join(tmpdir(), 'stewardx-uistate-files-'))
  process.env.STEWARDX_CONFIG_DIR = configDir
})

afterEach(async () => {
  // Drains the coalescing window, so a write queued here cannot land in the next test's directory.
  vi.runOnlyPendingTimers()
  vi.useRealTimers()
  delete process.env.STEWARDX_CONFIG_DIR
  await rm(configDir, { recursive: true, force: true })
  await rm(files, { recursive: true, force: true })
})

function layoutPath(): string {
  return join(configDir, 'layout.json')
}

function openFilesPath(): string {
  return join(configDir, 'open-files.json')
}

async function realFile(name: string): Promise<string> {
  const path = join(files, name)
  await writeFile(path, 'contents', 'utf8')
  return path
}

describe('column ratios', () => {
  it('is nothing to restore until a workspace has stored some', () => {
    expect(readColumnRatios('a')).toBeNull()
  })

  it('stores ratios per workspace, keyed by id, and keeps a workspace this run never touched', async () => {
    await mkdir(configDir, { recursive: true })
    await writeFile(layoutPath(), JSON.stringify({ b: { tree: 0.3, viewer: 0.4 } }), 'utf8')

    writeColumnRatios('a', { tree: 0.25, viewer: 0.6 })

    expect(JSON.parse(await readFile(layoutPath(), 'utf8'))).toEqual({
      a: { tree: 0.25, viewer: 0.6 },
      b: { tree: 0.3, viewer: 0.4 },
    })
    expect(readColumnRatios('a')).toEqual({ tree: 0.25, viewer: 0.6 })
    expect(readColumnRatios('b')).toEqual({ tree: 0.3, viewer: 0.4 })
  })

  it('coalesces a burst into the leading write plus one more when the window closes', async () => {
    writeColumnRatios('a', { tree: 0.25, viewer: 0.6 })
    // The leading edge: the first change of a burst is on disk before any timer runs, which is
    // what keeps a quit right after a drag from losing it — the app registers no quit handler.
    expect(readColumnRatios('a')).toEqual({ tree: 0.25, viewer: 0.6 })

    writeColumnRatios('a', { tree: 0.4, viewer: 0.6 })
    expect(JSON.parse(await readFile(layoutPath(), 'utf8'))).toEqual({ a: { tree: 0.25, viewer: 0.6 } })

    vi.advanceTimersByTime(250)
    expect(JSON.parse(await readFile(layoutPath(), 'utf8'))).toEqual({ a: { tree: 0.4, viewer: 0.6 } })
  })

  it('reads a queued value back before it reaches disk, so a workspace switch mid-window is current', () => {
    writeColumnRatios('a', { tree: 0.25, viewer: 0.6 })
    writeColumnRatios('a', { tree: 0.4, viewer: 0.6 })
    expect(readColumnRatios('a')).toEqual({ tree: 0.4, viewer: 0.6 })
  })

  it('restores nothing from a corrupt, half-written, or out-of-range file', async () => {
    await mkdir(configDir, { recursive: true })
    for (const text of [
      '{"a": {"tree": 0.2, "vie',
      '[]',
      '{"a": {"tree": 0.2}}',
      '{"a": {"tree": 0, "viewer": 0.5}}',
      '{"a": {"tree": 1, "viewer": 0.5}}',
      '{"a": {"tree": "0.2", "viewer": 0.5}}',
      '{"a": null}',
    ]) {
      await writeFile(layoutPath(), text, 'utf8')
      expect(readColumnRatios('a')).toBeNull()
    }
  })

  it('refuses to store a ratio that is not one', async () => {
    writeColumnRatios('a', { tree: 1.5, viewer: 0.5 })
    writeColumnRatios('b', { tree: 0.5, viewer: Number.NaN })
    await expect(readFile(layoutPath(), 'utf8')).rejects.toThrow()
  })

  it('loads a tree/viewer-only record Phase 3 wrote, with no changes field at all', async () => {
    await mkdir(configDir, { recursive: true })
    await writeFile(layoutPath(), JSON.stringify({ a: { tree: 0.25, viewer: 0.6 } }), 'utf8')

    expect(readColumnRatios('a')).toEqual({ tree: 0.25, viewer: 0.6 })
  })

  it('round trips the changes ratio alongside tree and viewer', () => {
    writeColumnRatios('a', { tree: 0.25, viewer: 0.6, changes: 0.7 })
    expect(readColumnRatios('a')).toEqual({ tree: 0.25, viewer: 0.6, changes: 0.7 })
  })

  it('refuses to store an out-of-range changes ratio, leaving nothing written at all', async () => {
    writeColumnRatios('a', { tree: 0.25, viewer: 0.6, changes: 1.5 })
    await expect(readFile(layoutPath(), 'utf8')).rejects.toThrow()
  })
})

describe('open files', () => {
  it('round trips tabs in order, with their preview flag and the active path', async () => {
    const one = await realFile('one.txt')
    const two = await realFile('two.txt')
    writeOpenFiles('a', {
      openFiles: [
        { url: one, isPreview: false },
        { url: two, isPreview: true },
      ],
      activeURL: two,
    })

    expect(JSON.parse(await readFile(openFilesPath(), 'utf8'))).toEqual({
      a: { openFiles: [{ url: one, isPreview: false }, { url: two, isPreview: true }], activeURL: two },
    })
    await expect(readOpenFiles('a')).resolves.toEqual({
      openFiles: [{ url: one, isPreview: false }, { url: two, isPreview: true }],
      activeURL: two,
    })
  })

  // Handing back `null` here would open the column with tabs and nothing active — an empty pane,
  // and a Cmd-W that closes the window instead of a tab. The survivor that slid into the gone
  // tab's place takes over, which is what closing a tab already does.
  it('drops an entry whose file has gone and activates the tab that slid into its place', async () => {
    const first = await realFile('first.txt')
    const last = await realFile('last.txt')
    const gone = join(files, 'gone.txt')
    writeOpenFiles('a', {
      openFiles: [
        { url: first, isPreview: false },
        { url: gone, isPreview: false },
        { url: last, isPreview: true },
      ],
      activeURL: gone,
    })

    await expect(readOpenFiles('a')).resolves.toEqual({
      openFiles: [
        { url: first, isPreview: false },
        { url: last, isPreview: true },
      ],
      activeURL: last,
    })
  })

  it('clamps to the last surviving tab when everything after the gone one went too', async () => {
    const first = await realFile('first.txt')
    writeOpenFiles('a', {
      openFiles: [
        { url: first, isPreview: false },
        { url: join(files, 'gone-a.txt'), isPreview: false },
        { url: join(files, 'gone-b.txt'), isPreview: false },
      ],
      activeURL: join(files, 'gone-b.txt'),
    })

    await expect(readOpenFiles('a')).resolves.toEqual({
      openFiles: [{ url: first, isPreview: false }],
      activeURL: first,
    })
  })

  it('restores nothing rather than an empty set when no file survives', async () => {
    writeOpenFiles('a', { openFiles: [{ url: join(files, 'gone.txt'), isPreview: false }], activeURL: null })
    await expect(readOpenFiles('a')).resolves.toBeNull()
  })

  it('is a silent no-op on a corrupt or wrongly shaped file — no throw, nothing to restore', async () => {
    await mkdir(configDir, { recursive: true })
    for (const text of [
      '{"a": {"openFiles": [{"url": "/x", "isPre',
      'not json at all',
      '[]',
      '{"a": {"openFiles": "/x", "activeURL": null}}',
      '{"a": {"openFiles": [{"url": 7, "isPreview": false}], "activeURL": null}}',
      '{"a": {"openFiles": [{"url": "/x"}], "activeURL": null}}',
      '{"a": {"openFiles": [], "activeURL": 7}}',
    ]) {
      await writeFile(openFilesPath(), text, 'utf8')
      await expect(readOpenFiles('a')).resolves.toBeNull()
    }
  })

  it('writes nothing for a payload that is not a tab set', async () => {
    writeOpenFiles('a', { openFiles: [{ url: 7, isPreview: false }], activeURL: null })
    writeOpenFiles('a', null)
    await expect(readFile(openFilesPath(), 'utf8')).rejects.toThrow()
  })
})

describe('evictWorktreeState', () => {
  it("drops a workspace's column ratios and open files immediately, leaving a sibling's alone", async () => {
    const one = await realFile('one.txt')
    writeColumnRatios('a', { tree: 0.25, viewer: 0.6 })
    writeColumnRatios('b', { tree: 0.4, viewer: 0.5 })
    writeOpenFiles('a', { openFiles: [{ url: one, isPreview: false }], activeURL: one })

    evictWorktreeState('a')

    expect(readColumnRatios('a')).toBeNull()
    expect(readColumnRatios('b')).toEqual({ tree: 0.4, viewer: 0.5 })
    await expect(readOpenFiles('a')).resolves.toBeNull()
  })

  it('is a safe no-op for a workspace that never stored anything', () => {
    expect(() => evictWorktreeState('never-seen')).not.toThrow()
    expect(readColumnRatios('never-seen')).toBeNull()
  })

  it("does not lose a sibling id still only pending in the debounce window", async () => {
    // 'a' is the leading edge of the burst and flushes to disk immediately; 'b' lands while
    // 'a''s 250ms timer is still running, so it sits in `pending` only, not yet written.
    writeColumnRatios('a', { tree: 0.25, viewer: 0.6 })
    writeColumnRatios('b', { tree: 0.4, viewer: 0.5 })

    evictWorktreeState('a')

    // Readable straight from `pending`, before the debounce has ever touched disk for it.
    expect(readColumnRatios('b')).toEqual({ tree: 0.4, viewer: 0.5 })

    // And it survives the debounce's own flush, landing on disk without 'a'.
    vi.runOnlyPendingTimers()
    expect(JSON.parse(await readFile(layoutPath(), 'utf8'))).toEqual({ b: { tree: 0.4, viewer: 0.5 } })
  })
})

describe('the left column setting', () => {
  it('is shown until it is hidden, and stays hidden across a read', async () => {
    await expect(readFileTreeVisible()).resolves.toBe(true)
    await writeFileTreeVisible(false)
    await expect(readFileTreeVisible()).resolves.toBe(false)
  })

  it('falls back to shown when the file is corrupt', async () => {
    await mkdir(configDir, { recursive: true })
    await writeFile(join(configDir, 'file-tree-visible.json'), '{oops', 'utf8')
    await expect(readFileTreeVisible()).resolves.toBe(true)
  })
})
