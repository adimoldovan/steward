import { describe, expect, it } from 'vitest'
import { decodeWorkspaceFile, jsonPrepass } from '../../src/shared/decodeConfig.ts'

describe('jsonPrepass', () => {
  it('strips a line comment', () => {
    expect(jsonPrepass('{ "a": 1 // trailing note\n}')).toBe('{ "a": 1 \n}')
  })

  it('strips a block comment', () => {
    expect(jsonPrepass('{ /* note */ "a": 1 }')).toBe('{  "a": 1 }')
  })

  it('leaves a comment marker inside a string literal untouched', () => {
    expect(jsonPrepass('{ "url": "https://example.com" }')).toBe(
      '{ "url": "https://example.com" }',
    )
  })

  it('does not let an escaped quote end a string early', () => {
    const input = String.raw`{ "name": "say \"hi\" // not a comment" }`
    expect(jsonPrepass(input)).toBe(input)
  })

  it('strips a trailing comma before a closing bracket', () => {
    expect(jsonPrepass('[1, 2,]')).toBe('[1, 2]')
  })

  it('strips a trailing comma before a closing brace', () => {
    expect(jsonPrepass('{ "a": 1, }')).toBe('{ "a": 1 }')
  })

  it('leaves an ordinary comma alone', () => {
    expect(jsonPrepass('[1, 2, 3]')).toBe('[1, 2, 3]')
  })

  it('does not strip a comma-then-bracket sequence inside a string', () => {
    const input = '{ "note": "a, ]" }'
    expect(jsonPrepass(input)).toBe(input)
  })
})

describe('decodeWorkspaceFile', () => {
  const path = '/Users/adi/.config/steward/workspaces.json'

  // survey §9, testLoadsJSON5WithCommentsAndTrailingCommas
  it('loads JSON5 with comments, trailing commas, and an unmodeled legacy key', () => {
    const text = `
    {
      // the projects I'm juggling
      "workspaces": [
        {
          "id": "steward",
          "name": "Steward",
          "path": "~/code/ghcom/adimoldovan/steward",
          "type": "code",
          "group": "Work",
        },
        {
          "id": "notes",
          "name": "Notes",
          "path": "~/notes",
        },
      ],
    }
    `
    const result = decodeWorkspaceFile(text, path)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.workspaces).toHaveLength(2)
    expect(result.workspaces[0]).toEqual({
      id: 'steward',
      name: 'Steward',
      path: '~/code/ghcom/adimoldovan/steward',
      parentID: null,
      group: 'Work',
      archivedAt: null,
      plainWorktree: false,
      claudeCommand: null,
      remoteCommand: null,
      workStatus: null,
      commands: null,
    })
    expect(result.workspaces[1]).toEqual({
      id: 'notes',
      name: 'Notes',
      path: '~/notes',
      parentID: null,
      group: null,
      archivedAt: null,
      plainWorktree: false,
      claudeCommand: null,
      remoteCommand: null,
      workStatus: null,
      commands: null,
    })
  })

  // Deliberate divergence from Swift (ruling P6): single-quoted strings and unquoted keys
  // are NOT supported by the pre-pass, so this hand-editable JSON5 surface fails to load
  // rather than decoding, unlike `.json5Allowed` on the Swift side.
  it('fails to load single-quoted strings and unquoted keys', () => {
    const text = `
    {
      workspaces: [
        { id: 'steward', name: 'Steward', path: '~/code/steward' },
      ],
    }
    `
    const result = decodeWorkspaceFile(text, path)
    expect(result.ok).toBe(false)
  })

  // survey §9, testEmptyOrWhitespaceFileIsEmptyListNotError
  it('decodes empty or whitespace-only text to an empty list, not an error', () => {
    expect(decodeWorkspaceFile('', path)).toEqual({ ok: true, workspaces: [] })
    expect(decodeWorkspaceFile('   \n\t  \n', path)).toEqual({ ok: true, workspaces: [] })
  })

  // survey §9, testMalformedFileSetsErrorAndIsNotClobbered (decode-only portion)
  it('reports an error for malformed JSON5', () => {
    const result = decodeWorkspaceFile('{ this is not valid json5 [', path)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toContain(path)
  })

  it('reports an error when "workspaces" is missing or not an array', () => {
    expect(decodeWorkspaceFile('{ "workspaces": "nope" }', path).ok).toBe(false)
    expect(decodeWorkspaceFile('{ }', path).ok).toBe(false)
  })

  it('reports an error when a workspace is missing a required field', () => {
    const result = decodeWorkspaceFile(
      '{ "workspaces": [ { "id": "x", "name": "X" } ] }',
      path,
    )
    expect(result.ok).toBe(false)
  })

  // survey §9, testDuplicateIdsAreRejectedAndNotClobbered
  it('rejects duplicate workspace ids with the exact message', () => {
    const text = `{ "workspaces": [
      { "id": "dup", "name": "One", "path": "~/one" },
      { "id": "dup", "name": "Two", "path": "~/two" }
    ] }`
    const result = decodeWorkspaceFile(text, path)
    expect(result).toEqual({
      ok: false,
      error: `Duplicate workspace id "dup" in ${path}; ids must be unique.`,
    })
  })

  it('fills defaults for absent optional fields', () => {
    const result = decodeWorkspaceFile(
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a" } ] }',
      path,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.workspaces[0]).toEqual({
      id: 'a',
      name: 'A',
      path: '~/a',
      parentID: null,
      group: null,
      archivedAt: null,
      plainWorktree: false,
      claudeCommand: null,
      remoteCommand: null,
      workStatus: null,
      commands: null,
    })
  })

  it('decodes a present parentID', () => {
    const result = decodeWorkspaceFile(
      `{ "workspaces": [
        { "id": "a", "name": "A", "path": "~/a" },
        { "id": "a1", "name": "A1", "path": "~/a", "parentID": "a" }
      ] }`,
      path,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.workspaces[1]).toEqual({
      id: 'a1',
      name: 'A1',
      path: '~/a',
      parentID: 'a',
      group: null,
      archivedAt: null,
      plainWorktree: false,
      claudeCommand: null,
      remoteCommand: null,
      workStatus: null,
      commands: null,
    })
  })

  // P5-R9: `archivedAt` is a Swift `Date?` (`.deferredToDate`, a bare number), so a string —
  // even a well-formed ISO date — fails the whole decode like any other wrong-typed field.
  it('fails the whole decode when archivedAt is a string', () => {
    const result = decodeWorkspaceFile(
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "archivedAt": "2026-09-01T12:00:00Z" } ] }',
      path,
    )
    expect(result.ok).toBe(false)
  })

  // Review finding 1: the real on-disk shape. `Workspace.archivedAt` is a Swift `Date?` and
  // `WorkspaceStore` uses the default `JSONEncoder`/`JSONDecoder` (`.deferredToDate`), so a
  // Date is written as a bare number, never an ISO string.
  it('decodes a numeric archivedAt (the real on-disk shape) and keeps the value', () => {
    const result = decodeWorkspaceFile(
      `{ "workspaces": [
        { "id": "a", "name": "A", "path": "~/a" },
        { "id": "a1", "name": "A1", "path": "~/a", "parentID": "a",
          "archivedAt": 810644285.038697 }
      ] }`,
      path,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.workspaces[1]?.archivedAt).toBe(810644285.038697)
  })

  // Review finding 2: survey §2 rule 3 — a present-but-wrong-typed modeled field fails the
  // whole decode, it does not silently fall back to the default.
  it('fails the whole decode when parentID is present with the wrong type', () => {
    const result = decodeWorkspaceFile(
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "parentID": 7 } ] }',
      path,
    )
    expect(result.ok).toBe(false)
  })

  it('fails the whole decode when group is present with the wrong type', () => {
    const result = decodeWorkspaceFile(
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "group": [] } ] }',
      path,
    )
    expect(result.ok).toBe(false)
  })

  it('fails the whole decode when archivedAt is present with a non-number type', () => {
    const result = decodeWorkspaceFile(
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "archivedAt": true } ] }',
      path,
    )
    expect(result.ok).toBe(false)
  })

  it('still defaults when an optional field is explicitly null', () => {
    const result = decodeWorkspaceFile(
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "parentID": null, "group": null, "archivedAt": null } ] }',
      path,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.workspaces[0]).toEqual({
      id: 'a',
      name: 'A',
      path: '~/a',
      parentID: null,
      group: null,
      archivedAt: null,
      plainWorktree: false,
      claudeCommand: null,
      remoteCommand: null,
      workStatus: null,
      commands: null,
    })
  })

  // Review finding: the plainWorktree fix surface, item 10 — one case per decode path.
  it('defaults plainWorktree to false when absent', () => {
    const result = decodeWorkspaceFile('{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a" } ] }', path)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.workspaces[0]?.plainWorktree).toBe(false)
  })

  it('decodes plainWorktree true when present', () => {
    const result = decodeWorkspaceFile(
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "plainWorktree": true } ] }',
      path,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.workspaces[0]?.plainWorktree).toBe(true)
  })

  it('fails the whole decode when plainWorktree is present with the wrong type', () => {
    const result = decodeWorkspaceFile(
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "plainWorktree": "yes" } ] }',
      path,
    )
    expect(result.ok).toBe(false)
  })

  it('defaults claudeCommand and remoteCommand to null when absent', () => {
    const result = decodeWorkspaceFile('{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a" } ] }', path)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.workspaces[0]?.claudeCommand).toBeNull()
    expect(result.workspaces[0]?.remoteCommand).toBeNull()
  })

  it('decodes claudeCommand as given', () => {
    const result = decodeWorkspaceFile(
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "claudeCommand": "claude --model opus" } ] }',
      path,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.workspaces[0]?.claudeCommand).toBe('claude --model opus')
  })

  // survey §7, Workspace.swift:291-294
  it('trims remoteCommand', () => {
    const result = decodeWorkspaceFile(
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "remoteCommand": "  orb -m dev-vm  " } ] }',
      path,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.workspaces[0]?.remoteCommand).toBe('orb -m dev-vm')
  })

  it('collapses a whitespace-only remoteCommand to null', () => {
    const result = decodeWorkspaceFile(
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "remoteCommand": "   " } ] }',
      path,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.workspaces[0]?.remoteCommand).toBeNull()
  })

  it('fails the whole decode when claudeCommand is present with the wrong type', () => {
    const result = decodeWorkspaceFile(
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "claudeCommand": 7 } ] }',
      path,
    )
    expect(result.ok).toBe(false)
  })

  it('fails the whole decode when remoteCommand is present with the wrong type', () => {
    const result = decodeWorkspaceFile(
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "remoteCommand": [] } ] }',
      path,
    )
    expect(result.ok).toBe(false)
  })
})
