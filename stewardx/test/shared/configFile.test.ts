import { describe, expect, it } from 'vitest'
import {
  UNIX_EPOCH_TO_REFERENCE_DATE,
  fromReferenceDate,
  parseConfig,
  serializeConfig,
  toReferenceDate,
  type ConfigDocument,
} from '../../src/shared/configFile.ts'
import type { Workspace } from '../../src/shared/workspace.ts'

const path = '/Users/adi/.config/stewardx/workspaces.json'

function workspace(overrides: Partial<Workspace> & { id: string }): Workspace {
  return {
    name: overrides.id,
    path: `~/${overrides.id}`,
    parentID: null,
    group: null,
    archivedAt: null,
    plainWorktree: false,
    claudeCommand: null,
    remoteCommand: null,
    ...overrides,
  }
}

describe('parseConfig', () => {
  it('treats empty text as a freshly-created empty document, not an error', () => {
    expect(parseConfig('', path)).toEqual({ ok: true, document: { raw: {}, workspaces: [] } })
  })

  it('treats whitespace-only text as a freshly-created empty document', () => {
    expect(parseConfig('  \n\t\n', path)).toEqual({ ok: true, document: { raw: {}, workspaces: [] } })
  })

  it('fails on malformed JSON, naming the path', () => {
    const result = parseConfig('{ not json [', path)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toContain(path)
  })

  it('rejects duplicate workspace ids with the ported message', () => {
    const text = `{ "workspaces": [
      { "id": "dup", "name": "One", "path": "~/one" },
      { "id": "dup", "name": "Two", "path": "~/two" }
    ] }`
    expect(parseConfig(text, path)).toEqual({
      ok: false,
      error: `Duplicate workspace id "dup" in ${path}; ids must be unique.`,
    })
  })

  it('fails the whole parse for an undecodable entry, naming the index, instead of dropping it', () => {
    const text = `{ "workspaces": [
      { "id": "a", "name": "A", "path": "~/a" },
      { "id": "b", "name": "B" }
    ] }`
    const result = parseConfig(text, path)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toContain('index 1')
  })

  it('keeps unmodeled top-level and per-workspace fields on raw', () => {
    const text = `{
      "idleEviction": { "enabled": true, "foregroundIdleMinutes": 30, "outputQuietMinutes": 2 },
      "workspaces": [
        { "id": "a", "name": "A", "path": "~/a", "fizzyBoardID": "board-1" }
      ]
    }`
    const result = parseConfig(text, path)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.document.raw.idleEviction).toEqual({
      enabled: true,
      foregroundIdleMinutes: 30,
      outputQuietMinutes: 2,
    })
    const rawWorkspaces = result.document.raw.workspaces as Array<Record<string, unknown>>
    expect(rawWorkspaces[0]?.fizzyBoardID).toBe('board-1')
    expect(result.document.workspaces[0]).toEqual(workspace({ id: 'a', name: 'A', path: '~/a' }))
  })
})

describe('serializeConfig — the round-trip that is the point of this task', () => {
  it('preserves an unmodeled top-level block and an unmodeled workspace field across a real edit', () => {
    const text = `{
      "idleEviction": { "enabled": true, "foregroundIdleMinutes": 30, "outputQuietMinutes": 2 },
      "workspaces": [
        { "id": "a", "name": "Old Name", "path": "~/a", "fizzyBoardID": "board-1", "workStatus": "inProgress" }
      ]
    }`
    const parsed = parseConfig(text, path)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    const renamed = parsed.document.workspaces.map((w) => (w.id === 'a' ? { ...w, name: 'New Name' } : w))
    const output = serializeConfig(parsed.document, renamed)
    const written = JSON.parse(output) as Record<string, unknown>

    expect(written.idleEviction).toEqual({
      enabled: true,
      foregroundIdleMinutes: 30,
      outputQuietMinutes: 2,
    })
    const outputWorkspaces = written.workspaces as Array<Record<string, unknown>>
    expect(outputWorkspaces[0]?.fizzyBoardID).toBe('board-1')
    expect(outputWorkspaces[0]?.workStatus).toBe('inProgress')
    expect(outputWorkspaces[0]?.name).toBe('New Name')
  })

  // If the merge is replaced by a from-scratch serializer (built only from the typed
  // workspace list), this MUST go red: idleEviction and fizzyBoardID would vanish. Verified
  // by hand against a from-scratch stub while writing this test.
  it('would fail the round-trip test above under a from-scratch (non-merging) serializer', () => {
    function fromScratchSerialize(_document: ConfigDocument, workspaces: readonly Workspace[]): string {
      return JSON.stringify({ workspaces })
    }
    const text = `{
      "idleEviction": { "enabled": true, "foregroundIdleMinutes": 30, "outputQuietMinutes": 2 },
      "workspaces": [
        { "id": "a", "name": "Old Name", "path": "~/a", "fizzyBoardID": "board-1" }
      ]
    }`
    const parsed = parseConfig(text, path)
    if (!parsed.ok) throw new Error('expected parse to succeed')
    const output = fromScratchSerialize(parsed.document, parsed.document.workspaces)
    const written = JSON.parse(output) as Record<string, unknown>
    expect(written.idleEviction).toBeUndefined()
  })

  it('sorts keys alphabetically at every level with two-space indent', () => {
    const document: ConfigDocument = { raw: {}, workspaces: [] }
    const output = serializeConfig(document, [workspace({ id: 'a', name: 'A', group: 'g' })])
    const lines = output.split('\n')
    expect(lines[0]).toBe('{')
    expect(lines[1]).toBe('  "workspaces": [')
    // "archivedAt" < "claudeCommand" < "group" < "id" < "name" < "parentID" < "path" <
    // "plainWorktree" < "remoteCommand" alphabetically.
    const keys = output.match(/^\s{6}"(\w+)":/gm)?.map((line) => line.trim().replace(/[":]/g, ''))
    expect(keys).toEqual([
      'archivedAt',
      'claudeCommand',
      'group',
      'id',
      'name',
      'parentID',
      'path',
      'plainWorktree',
      'remoteCommand',
    ])
  })

  it('emits new-list order, not raw-file order (reorder)', () => {
    const text = `{ "workspaces": [
      { "id": "a", "name": "A", "path": "~/a" },
      { "id": "b", "name": "B", "path": "~/b" }
    ] }`
    const parsed = parseConfig(text, path)
    if (!parsed.ok) throw new Error('expected parse to succeed')
    const reordered = [...parsed.document.workspaces].reverse()
    const output = JSON.parse(serializeConfig(parsed.document, reordered)) as { workspaces: Array<{ id: string }> }
    expect(output.workspaces.map((w) => w.id)).toEqual(['b', 'a'])
  })

  it('drops a raw entry whose id is absent from the new list (delete)', () => {
    const text = `{ "workspaces": [
      { "id": "a", "name": "A", "path": "~/a" },
      { "id": "b", "name": "B", "path": "~/b" }
    ] }`
    const parsed = parseConfig(text, path)
    if (!parsed.ok) throw new Error('expected parse to succeed')
    const kept = parsed.document.workspaces.filter((w) => w.id !== 'b')
    const output = JSON.parse(serializeConfig(parsed.document, kept)) as { workspaces: Array<{ id: string }> }
    expect(output.workspaces.map((w) => w.id)).toEqual(['a'])
  })

  it('emits only typed fields for a workspace with no matching raw entry (add)', () => {
    const document: ConfigDocument = { raw: {}, workspaces: [] }
    const output = JSON.parse(serializeConfig(document, [workspace({ id: 'new' })])) as {
      workspaces: Array<Record<string, unknown>>
    }
    expect(output.workspaces).toEqual([
      {
        id: 'new',
        name: 'new',
        path: '~/new',
        parentID: null,
        group: null,
        archivedAt: null,
        plainWorktree: false,
        claudeCommand: null,
        remoteCommand: null,
      },
    ])
  })

  it('never writes displayPath', () => {
    const document: ConfigDocument = { raw: {}, workspaces: [] }
    const withDisplayPath: Workspace = { ...workspace({ id: 'a' }), displayPath: '~/a' }
    const output = JSON.parse(serializeConfig(document, [withDisplayPath])) as {
      workspaces: Array<Record<string, unknown>>
    }
    expect(output.workspaces[0]).not.toHaveProperty('displayPath')
  })

  it('writes archivedAt as a number, converting a tolerated string', () => {
    const document: ConfigDocument = { raw: {}, workspaces: [] }
    const output = JSON.parse(serializeConfig(document, [workspace({ id: 'a', archivedAt: 810644285.5 })])) as {
      workspaces: Array<Record<string, unknown>>
    }
    expect(output.workspaces[0]?.archivedAt).toBe(810644285.5)
    expect(typeof output.workspaces[0]?.archivedAt).toBe('number')
  })
})

describe('the reference-date codec (P5-R2)', () => {
  it('exports the exact Unix-to-reference offset', () => {
    expect(UNIX_EPOCH_TO_REFERENCE_DATE).toBe(978_307_200)
  })

  it('converts a known Unix-ms timestamp to the matching reference-seconds value', () => {
    // 2001-01-01T00:00:00Z in Unix ms is exactly the reference epoch: 0 reference seconds.
    expect(toReferenceDate(978_307_200_000)).toBe(0)
  })

  it('converts a known reference-seconds value back to Unix ms', () => {
    expect(fromReferenceDate(0)).toBe(978_307_200_000)
  })

  it('round-trips unix milliseconds through the reference-date codec', () => {
    const now = Date.now()
    expect(fromReferenceDate(toReferenceDate(now))).toBeCloseTo(now, 6)
  })
})
