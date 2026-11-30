import { describe, expect, it } from 'vitest'
import {
  parseConfig,
  serializeConfig,
  toReferenceDate,
  type ConfigDocument,
} from '../../../src/shared/configFile.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import { setWorkspaceSettings } from '../../../src/shared/workspaceMutations.ts'

const path = '/Users/me/.config/steward/workspaces.json'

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
    ghCommand: null,
    browserURL: null,
    archiveCommand: null,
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

function parseOrThrow(text: string): ConfigDocument {
  const result = parseConfig(text, path)
  if (!result.ok) throw new Error(`expected parse to succeed: ${result.error}`)
  return result.document
}

describe('parseConfig', () => {
  it.each([
    ['empty', ''],
    ['whitespace-only', '  \n\t\n'],
  ])('treats %s text as a freshly-created empty document, not an error', (_name, text) => {
    expect(parseConfig(text, path)).toEqual({ ok: true, document: { raw: {}, workspaces: [] } })
  })

  it('fails on malformed JSON, naming the path', () => {
    expect(parseConfig('{ not json [', path)).toEqual({
      ok: false,
      error: expect.stringContaining(`Could not parse ${path}: `),
    })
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
    expect(parseConfig(text, path)).toEqual({
      ok: false,
      error: `Could not parse ${path}: workspace at index 1 is missing a required "id", "name", or "path" string`,
    })
  })

  it.each<[string, string, string[]]>([
    // A Date is a bare number on the wire. Tolerating a string would let `serializeConfig`
    // silently un-archive the workspace.
    ['a string archivedAt', '"archivedAt": "2026-01-01T00:00:00Z"', ['"a"', 'non-number "archivedAt"']],
    ['a non-number archivedAt', '"archivedAt": true', ['non-number "archivedAt"']],
    ['an unrecognized workStatus token', '"workStatus": "in-progress"', ['"a"', 'unknown "workStatus"']],
    ['a non-string workStatus', '"workStatus": 7', ['"a"', 'non-string "workStatus"']],
    ['a non-string commands shortcut', '"commands": [ { "name": "Build", "command": "npm run build", "shortcut": 7 } ]', ['"a"', 'malformed "commands" entry']],
    ['a non-array commands', '"commands": "nope"', ['"a"', 'non-array "commands"']],
    ['a commands entry with no command', '"commands": [ { "name": "Build" } ]', ['"a"', 'malformed "commands" entry']],
    ['a commands entry that is not an object', '"commands": [ 7 ]', ['"a"', 'malformed "commands" entry']],
    ['a non-string parentID', '"parentID": 7', ['non-string "parentID"']],
    ['a non-string group', '"group": []', ['non-string "group"']],
    ['a non-boolean plainWorktree', '"plainWorktree": "yes"', ['non-boolean "plainWorktree"']],
    ['a non-string claudeCommand', '"claudeCommand": 7', ['non-string "claudeCommand"']],
    ['a non-string ghCommand', '"ghCommand": true', ['"a"', 'non-string "ghCommand"']],
    ['a non-string browserURL', '"browserURL": 3000', ['"a"', 'non-string "browserURL"']],
    ['a non-string remoteCommand', '"remoteCommand": []', ['non-string "remoteCommand"']],
    ['a non-boolean autoPullOnActivate', '"autoPullOnActivate": "yes"', ['non-boolean "autoPullOnActivate"']],
  ])('fails the whole parse, naming the workspace, on %s', (_name, field, contains) => {
    const result = parseConfig(`{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", ${field} } ] }`, path)
    expect(result.ok).toBe(false)
    if (result.ok) return
    for (const part of contains) expect(result.error).toContain(part)
  })

  it('keeps unmodeled top-level and per-workspace fields on raw', () => {
    const text = `{
      "idleEviction": { "enabled": true, "foregroundIdleMinutes": 30, "outputQuietMinutes": 2 },
      "workspaces": [
        { "id": "a", "name": "A", "path": "~/a", "futureField": "http://localhost:3000" }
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
    expect(rawWorkspaces[0]?.futureField).toBe('http://localhost:3000')
    expect(result.document.workspaces[0]).toEqual(workspace({ id: 'a', name: 'A', path: '~/a' }))
  })

  it.each([
    ['"workspaces" is present but not an array', '{ "workspaces": "nope" }', '"workspaces" must be an array'],
    ['the top level is not an object', '[]', 'expected a JSON object with a "workspaces" array'],
    ['the "workspaces" key is missing entirely', '{ "idleEviction": null }', '"workspaces" must be an array'],
  ])('fails when %s', (_name, text, detail) => {
    expect(parseConfig(text, path)).toEqual({ ok: false, error: `Could not parse ${path}: ${detail}` })
  })

  it('fails when a workspace entry is not an object', () => {
    expect(parseConfig('{ "workspaces": [ "not-an-object" ] }', path)).toEqual({
      ok: false,
      error: `Could not parse ${path}: workspace at index 0 is not an object`,
    })
  })

  it('decodes every workStatus wire token to its domain value', () => {
    const text = `{ "workspaces": [
      { "id": "a", "name": "A", "path": "~/a", "workStatus": "waiting-for-author-reply" },
      { "id": "b", "name": "B", "path": "~/b", "workStatus": "waiting-for-ci" },
      { "id": "c", "name": "C", "path": "~/c", "workStatus": "waiting-for-review" },
      { "id": "d", "name": "D", "path": "~/d", "workStatus": "work-on-it-later" }
    ] }`
    const result = parseConfig(text, path)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.document.workspaces.map((w) => w.workStatus)).toEqual([
      'waitingForAuthorReply',
      'waitingForCI',
      'waitingForReview',
      'workOnItLater',
    ])
  })

  it('workStatus absent or explicit null decodes to null', () => {
    const text =
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a" }, { "id": "b", "name": "B", "path": "~/b", "workStatus": null } ] }'
    const result = parseConfig(text, path)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.document.workspaces.map((w) => w.workStatus)).toEqual([null, null])
  })

  it('decodes a commands array of {name, command} entries, shortcut absent reads as null', () => {
    const text =
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "commands": [ { "name": "Build", "command": "npm run build" } ] } ] }'
    const result = parseConfig(text, path)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.document.workspaces[0]?.commands).toEqual([{ name: 'Build', command: 'npm run build', shortcut: null }])
  })

  it('an empty commands array decodes to [], not null', () => {
    const result = parseConfig('{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "commands": [] } ] }', path)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.document.workspaces[0]?.commands).toEqual([])
  })

  it('commands absent or explicit null decodes to null', () => {
    const text =
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a" }, { "id": "b", "name": "B", "path": "~/b", "commands": null } ] }'
    const result = parseConfig(text, path)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.document.workspaces.map((w) => w.commands)).toEqual([null, null])
  })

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
    const result = parseConfig(text, path)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.document.workspaces.map((w) => w.id)).toEqual(['steward', 'notes'])
    expect(result.document.workspaces[0]?.group).toBe('Work')
  })

  // Single-quoted strings and unquoted keys are NOT supported by `jsonPrepass`, so this JSON5
  // surface fails to load rather than decoding.
  it('fails to load single-quoted strings and unquoted keys', () => {
    const text = `
    {
      workspaces: [
        { id: 'steward', name: 'Steward', path: '~/code/steward' },
      ],
    }
    `
    expect(parseConfig(text, path)).toEqual({ ok: false, error: expect.stringContaining(`Could not parse ${path}: `) })
  })

  // The real on-disk shape: `archivedAt` is written as a bare number of reference-date seconds,
  // never an ISO string.
  it('decodes a numeric archivedAt (the real on-disk shape) and keeps the value', () => {
    const result = parseConfig(
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "archivedAt": 810644285.038697 } ] }',
      path,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.document.workspaces[0]?.archivedAt).toBe(810644285.038697)
  })

  // The two are refused together because a plain worktree shares its parent's folder and needs the
  // Claude session pin, which a prefixed command drops. No creation path makes this pair, so a
  // config holding it was hand-written or imported, and it used to load and start a fresh
  // conversation on every spawn with nothing reported.
  it('fails the whole parse when a plain worktree carries a remoteCommand', () => {
    const result = parseConfig(
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "plainWorktree": true, "remoteCommand": "orb -m dev-vm" } ] }',
      path,
    )
    expect(result).toEqual({
      ok: false,
      error: `Could not parse ${path}: workspace at index 0 "a" is a plain worktree with a "remoteCommand"`,
    })
  })

  // The child holds no `remoteCommand` of its own — the pair only shows once the parent id
  // resolves — and it is the worse half: an unprefixed pane in the parent's bridge folder runs
  // under the Mac's Claude account against the VM's project.
  it('fails the whole parse when a plain worktree hangs off a remote parent', () => {
    const result = parseConfig(
      '{ "workspaces": [ { "id": "p", "name": "P", "path": "~/OrbStack/dev-vm/srv/app", "remoteCommand": "orb -m dev-vm" }, { "id": "c", "name": "C", "path": "~/OrbStack/dev-vm/srv/app", "parentID": "p", "plainWorktree": true } ] }',
      path,
    )
    expect(result).toEqual({
      ok: false,
      error: `Could not parse ${path}: "c" is a plain worktree of remote workspace "p"`,
    })
  })

  // MUTATION: dropping `plainWorktree` from that check would refuse this one too. Git worktrees of
  // a remote workspace are supported (README, f-244) — they get their own directory, so they need
  // no session pin, and the VM reaches them through the one symlink.
  it('accepts a git worktree of a remote parent', () => {
    const result = parseConfig(
      '{ "workspaces": [ { "id": "p", "name": "P", "path": "~/OrbStack/dev-vm/srv/app", "remoteCommand": "orb -m dev-vm" }, { "id": "c", "name": "C", "path": "~/OrbStack/dev-vm/srv/app-wt", "parentID": "p" } ] }',
      path,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.document.workspaces).toHaveLength(2)
  })

  // MUTATION: refusing on the parent link alone would take every ordinary plain worktree with it.
  it('accepts a plain worktree whose parent is not remote', () => {
    const result = parseConfig(
      '{ "workspaces": [ { "id": "p", "name": "P", "path": "~/a" }, { "id": "c", "name": "C", "path": "~/a", "parentID": "p", "plainWorktree": true } ] }',
      path,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.document.workspaces).toHaveLength(2)
  })

  // MUTATION: refusing on `plainWorktree` alone would take every ordinary plain worktree with it.
  it('accepts a remoteCommand on a workspace that is not a plain worktree', () => {
    const result = parseConfig(
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "remoteCommand": "orb -m dev-vm" } ] }',
      path,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.document.workspaces[0]?.remoteCommand).toBe('orb -m dev-vm')
  })

  it.each([
    ['claudeCommand', 'claude --model opus'],
    ['ghCommand', ' ghe '],
    ['browserURL', ' localhost:3000 '],
  ] as const)('decodes %s as given, untrimmed', (field, value) => {
    const document = parseOrThrow(`{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "${field}": "${value}" } ] }`)
    expect(document.workspaces[0]?.[field]).toBe(value)
  })

  it('writes browserURL when set, and drops the key when cleared', () => {
    const document = parseOrThrow('{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "browserURL": "http://old" } ] }')
    const set = JSON.parse(serializeConfig(document, [workspace({ id: 'a', name: 'A', path: '~/a', browserURL: 'http://localhost:3000' })])) as {
      workspaces: Array<Record<string, unknown>>
    }
    expect(set.workspaces[0]?.browserURL).toBe('http://localhost:3000')
    const cleared = JSON.parse(serializeConfig(document, [workspace({ id: 'a', name: 'A', path: '~/a' })])) as {
      workspaces: Array<Record<string, unknown>>
    }
    expect(cleared.workspaces[0]).not.toHaveProperty('browserURL')
  })

  it('reads parked, refuses a non-boolean one, writes it when set, and drops the key when cleared', () => {
    const document = parseOrThrow('{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "parked": true } ] }')
    expect(document.workspaces[0]?.parked).toBe(true)
    expect(parseConfig('{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "parked": "yes" } ] }', path)).toMatchObject({
      ok: false,
      error: expect.stringContaining('non-boolean "parked"'),
    })

    const set = JSON.parse(serializeConfig(document, [workspace({ id: 'a', name: 'A', path: '~/a', parked: true })])) as {
      workspaces: Array<Record<string, unknown>>
    }
    expect(set.workspaces[0]?.parked).toBe(true)
    const cleared = JSON.parse(serializeConfig(document, [workspace({ id: 'a', name: 'A', path: '~/a' })])) as {
      workspaces: Array<Record<string, unknown>>
    }
    expect(cleared.workspaces[0]).not.toHaveProperty('parked')
  })

  it.each([
    ['trims remoteCommand', '  orb -m dev-vm  ', 'orb -m dev-vm'],
    ['collapses a whitespace-only remoteCommand to null', '   ', null],
  ])('%s', (_name, raw, expected) => {
    const document = parseOrThrow(`{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "remoteCommand": "${raw}" } ] }`)
    expect(document.workspaces[0]?.remoteCommand).toBe(expected)
  })

  it.each([true, false])('decodes autoPullOnActivate %s when present', (value) => {
    const document = parseOrThrow(`{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "autoPullOnActivate": ${value} } ] }`)
    expect(document.workspaces[0]?.autoPullOnActivate).toBe(value)
  })
})

describe('serializeConfig — merge by id (the point of the task)', () => {
  it('preserves an unmodeled top-level block and an unmodeled workspace field across a real edit', () => {
    const document = parseOrThrow(`{
      "idleEviction": { "enabled": true, "foregroundIdleMinutes": 30, "outputQuietMinutes": 2 },
      "workspaces": [
        { "id": "a", "name": "Old Name", "path": "~/a", "futureField": "http://localhost:3000" }
      ]
    }`)

    const renamed = document.workspaces.map((w) => (w.id === 'a' ? { ...w, name: 'New Name' } : w))
    const written = JSON.parse(serializeConfig(document, renamed)) as Record<string, unknown>

    expect(written.idleEviction).toEqual({
      enabled: true,
      foregroundIdleMinutes: 30,
      outputQuietMinutes: 2,
    })
    const outputWorkspaces = written.workspaces as Array<Record<string, unknown>>
    expect(outputWorkspaces[0]?.futureField).toBe('http://localhost:3000')
    expect(outputWorkspaces[0]?.name).toBe('New Name')
  })

  // The only route that distinguishes a by-id merge from a by-index merge is two
  // workspaces that each carry their OWN unmodeled field, reordered.
  it('merges each workspace onto its own raw entry by id, not by position, when reordered', () => {
    const document = parseOrThrow(`{ "workspaces": [
      { "id": "a", "name": "A", "path": "~/a", "browserURL": "BOARD-A" },
      { "id": "b", "name": "B", "path": "~/b", "browserURL": "BOARD-B" }
    ] }`)

    const reordered = [...document.workspaces].reverse()
    const written = JSON.parse(serializeConfig(document, reordered)) as {
      workspaces: Array<Record<string, unknown>>
    }

    expect(written.workspaces.map((w) => w.id)).toEqual(['b', 'a'])
    expect(written.workspaces.find((w) => w.id === 'a')?.browserURL).toBe('BOARD-A')
    expect(written.workspaces.find((w) => w.id === 'b')?.browserURL).toBe('BOARD-B')
  })

  it('drops a raw entry whose id is absent from the new list (delete)', () => {
    const document = parseOrThrow(`{ "workspaces": [
      { "id": "a", "name": "A", "path": "~/a" },
      { "id": "b", "name": "B", "path": "~/b" }
    ] }`)
    const kept = document.workspaces.filter((w) => w.id !== 'b')
    const output = JSON.parse(serializeConfig(document, kept)) as { workspaces: Array<{ id: string }> }
    expect(output.workspaces.map((w) => w.id)).toEqual(['a'])
  })

  it('emits only the required fields plus whatever is non-default for a workspace with no matching raw entry (add)', () => {
    const document: ConfigDocument = { raw: {}, workspaces: [] }
    const output = JSON.parse(serializeConfig(document, [workspace({ id: 'new' })])) as {
      workspaces: Array<Record<string, unknown>>
    }
    expect(output.workspaces).toEqual([{ id: 'new', name: 'new', path: '~/new' }])
  })

  // DisplayPath is never on the typed-field write path, so the only way to prove
  // this line does anything is a stale one already sitting in the raw entry.
  it('never writes displayPath, including a stale one already in the raw entry', () => {
    const document = parseOrThrow('{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a" } ] }')
    ;(document.raw.workspaces as Array<Record<string, unknown>>)[0]!.displayPath = '~/stale/a'
    const withDisplayPath: Workspace = { ...document.workspaces[0]!, displayPath: '~/a' }
    const output = JSON.parse(serializeConfig(document, [withDisplayPath])) as {
      workspaces: Array<Record<string, unknown>>
    }
    expect(output.workspaces[0]).not.toHaveProperty('displayPath')
  })

  // Sorting must recurse into plain objects, not only arrays.
  it('sorts keys at every level, including nested objects and objects inside arrays', () => {
    const document = parseOrThrow(`{
      "zeta": 1,
      "idleEviction": { "outputQuietMinutes": 2, "enabled": true, "foregroundIdleMinutes": 30 },
      "workspaces": [
        { "id": "a", "name": "A", "path": "~/a",
          "commands": [ { "shortcut": null, "name": "Build", "command": "npm run build" } ] }
      ]
    }`)
    const output = JSON.parse(serializeConfig(document, document.workspaces)) as Record<string, unknown>

    expect(Object.keys(output)).toEqual(['idleEviction', 'workspaces', 'zeta'])
    expect(Object.keys(output.idleEviction as Record<string, unknown>)).toEqual([
      'enabled',
      'foregroundIdleMinutes',
      'outputQuietMinutes',
    ])
    const ws = (output.workspaces as Array<Record<string, unknown>>)[0]!
    expect(Object.keys(ws)).toEqual(['commands', 'id', 'name', 'path'])
    const command = (ws.commands as Array<Record<string, unknown>>)[0]!
    expect(Object.keys(command)).toEqual(['command', 'name', 'shortcut'])
  })

  // A raw entry the parser would never itself produce (a hand-built document), so
  // the `typeof id === 'string'` guard must be what keeps it from being matched.
  it('does not match a raw entry whose id is not a string', () => {
    const document: ConfigDocument = {
      raw: { workspaces: [{ id: 7, name: 'Old', path: '~/old', browserURL: 'GHOST' }] },
      workspaces: [],
    }
    const output = JSON.parse(serializeConfig(document, [workspace({ id: '7', name: 'New' })])) as {
      workspaces: Array<Record<string, unknown>>
    }
    expect(output.workspaces[0]).not.toHaveProperty('browserURL')
  })

  // Inherent to merge-by-id, not fixed here. Ids can be hand-written slugs, so deleting and
  // re-adding "steward" in the same save picks up the dead row's unmodeled
  // fields. Acceptable because within a single save an id that is present is the same
  // workspace — there is no way to tell "recreated" from "renamed in place" from the id alone.
  it('an added id that collides with a deleted one inherits the dead entry unmodeled fields', () => {
    const document = parseOrThrow(
      '{ "workspaces": [ { "id": "x", "name": "Old", "path": "~/old", "futureField": "GHOST" } ] }',
    )
    const recreated = [workspace({ id: 'x', name: 'New', path: '~/new' })]
    const output = JSON.parse(serializeConfig(document, recreated)) as {
      workspaces: Array<Record<string, unknown>>
    }
    expect(output.workspaces[0]).toEqual({
      id: 'x',
      name: 'New',
      path: '~/new',
      futureField: 'GHOST',
    })
  })
})

describe('serializeConfig — merge by difference, not by overwrite', () => {
  // The fixture carries optional fields explicitly present AT their default: only then do
  // overwrite and merge-by-difference diverge.
  it('serializes an unchanged workspace byte-identical to its raw entry, adding no default fields', () => {
    const canonicalText = `{
  "workspaces": [
    {
      "archivedAt": null,
      "id": "a",
      "name": "A",
      "path": "~/a",
      "plainWorktree": false
    }
  ]
}`
    const document = parseOrThrow(canonicalText)
    const output = serializeConfig(document, document.workspaces)
    expect(output).toBe(canonicalText)
  })

  it('round-trips ghCommand: written when set, the key dropped when cleared', () => {
    const document = parseOrThrow('{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a" } ] }')
    const set = serializeConfig(document, [workspace({ id: 'a', ghCommand: 'ghe' })])
    const reparsed = parseOrThrow(set)
    expect(reparsed.workspaces[0]?.ghCommand).toBe('ghe')
    const cleared = JSON.parse(serializeConfig(reparsed, [workspace({ id: 'a', ghCommand: null })])) as {
      workspaces: Array<Record<string, unknown>>
    }
    expect(Object.hasOwn(cleared.workspaces[0]!, 'ghCommand')).toBe(false)
  })

  it('round-trips archiveCommand: trimmed on decode, written when set, the key dropped when cleared', () => {
    const document = parseOrThrow('{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "archiveCommand": " stop " } ] }')
    expect(document.workspaces[0]?.archiveCommand).toBe('stop')
    expect(() => parseOrThrow('{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "archiveCommand": 1 } ] }')).toThrow()
    const reparsed = parseOrThrow(serializeConfig(document, [workspace({ id: 'a', archiveCommand: 'down' })]))
    expect(reparsed.workspaces[0]?.archiveCommand).toBe('down')
    const cleared = JSON.parse(serializeConfig(reparsed, [workspace({ id: 'a' })])) as {
      workspaces: Array<Record<string, unknown>>
    }
    expect(Object.hasOwn(cleared.workspaces[0]!, 'archiveCommand')).toBe(false)
  })

  // The tri-state must not collapse on an unchanged save.
  it.each([false, true])('round-trips autoPullOnActivate unchanged: %s stays', (value) => {
    const document = parseOrThrow(
      `{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "autoPullOnActivate": ${value} } ] }`,
    )
    const output = JSON.parse(serializeConfig(document, document.workspaces)) as {
      workspaces: Array<Record<string, unknown>>
    }
    expect(output.workspaces[0]?.autoPullOnActivate).toBe(value)
  })

  it('deletes a key when a field changes to its default, instead of writing null/false', () => {
    const document = parseOrThrow(
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "group": "Work", "plainWorktree": true } ] }',
    )
    const cleared = document.workspaces.map((w) => ({ ...w, group: null, plainWorktree: false }))
    const output = JSON.parse(serializeConfig(document, cleared)) as { workspaces: Array<Record<string, unknown>> }
    expect(output.workspaces[0]).not.toHaveProperty('group')
    expect(output.workspaces[0]).not.toHaveProperty('plainWorktree')
  })

  // ArchivedAt round-trips as a plain number, and adding it to a raw entry that never
  // carried the key leaves every other field (here, an unrelated "group") untouched.
  it('adds an archivedAt key without touching the rest of an otherwise-unchanged raw entry', () => {
    const document = parseOrThrow('{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "group": "Work" } ] }')
    const archived = document.workspaces.map((w) => ({ ...w, archivedAt: 810644285.5 }))
    const output = JSON.parse(serializeConfig(document, archived)) as { workspaces: Array<Record<string, unknown>> }
    expect(output.workspaces[0]).toEqual({ id: 'a', name: 'A', path: '~/a', group: 'Work', archivedAt: 810644285.5 })
  })

  // Two independent decodes of one raw array are `!==` by reference, so a reference-equality merge
  // would rewrite the key. "note" is unmodeled: only raw-entry preservation keeps it.
  it('serializes an unchanged workspace with a commands array byte-identical to its raw entry', () => {
    const canonicalText = `{
  "workspaces": [
    {
      "commands": [
        {
          "command": "npm run build",
          "name": "Build",
          "note": "not a modeled field",
          "shortcut": "cmd+shift+b"
        },
        {
          "command": "npm test",
          "name": "Test",
          "shortcut": null
        }
      ],
      "id": "a",
      "name": "A",
      "path": "~/a"
    }
  ]
}`
    const document = parseOrThrow(canonicalText)
    expect(serializeConfig(document, document.workspaces)).toBe(canonicalText)
  })

  // A genuine edit of the same length must reach disk, and the untouched sibling keeps its shortcut.
  it('serializes a changed commands entry, and an untouched sibling keeps its shortcut', () => {
    const document = parseOrThrow(`{
      "workspaces": [
        { "id": "a", "name": "A", "path": "~/a", "commands": [
          { "name": "Build", "command": "npm run build", "shortcut": "cmd+shift+b" },
          { "name": "Test", "command": "npm test", "shortcut": "cmd+u" }
        ] }
      ]
    }`)
    const edited = document.workspaces.map((w) => ({
      ...w,
      commands: (w.commands ?? []).map((c) => (c.name === 'Build' ? { ...c, command: 'npm run build -- --prod' } : c)),
    }))
    const output = JSON.parse(serializeConfig(document, edited)) as { workspaces: Array<Record<string, unknown>> }
    expect(output.workspaces[0]?.commands).toEqual([
      { name: 'Build', command: 'npm run build -- --prod', shortcut: 'cmd+shift+b' },
      { name: 'Test', command: 'npm test', shortcut: 'cmd+u' },
    ])
  })

  // The `commands: []` case must survive unchanged too — [] and null are distinct on disk, and
  // an equality check that treats "both empty" as "both absent" would delete this key.
  it('serializes an unchanged workspace with commands: [] byte-identical to its raw entry', () => {
    const canonicalText = `{
  "workspaces": [
    {
      "commands": [],
      "id": "a",
      "name": "A",
      "path": "~/a"
    }
  ]
}`
    const document = parseOrThrow(canonicalText)
    expect(serializeConfig(document, document.workspaces)).toBe(canonicalText)
  })

  // A real edit to workStatus is written back using the kebab-case wire token, not the TS
  // union's camelCase spelling.
  it('encodes a changed workStatus using the kebab-case wire token', () => {
    const document = parseOrThrow('{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a" } ] }')
    const changed = document.workspaces.map((w) => ({ ...w, workStatus: 'waitingForCI' as const }))
    const output = JSON.parse(serializeConfig(document, changed)) as { workspaces: Array<Record<string, unknown>> }
    expect(output.workspaces[0]?.workStatus).toBe('waiting-for-ci')
  })
})

describe('the reference-date codec', () => {
  it('converts a known Unix-ms timestamp to the matching reference-seconds value', () => {
    // 2001-01-01T00:00:00Z in Unix ms is exactly the reference epoch: 0 reference seconds.
    expect(toReferenceDate(978_307_200_000)).toBe(0)
  })

  // At the reference epoch the offset is the whole answer; a point away from it pins the rest.
  it('converts a fixed point well away from the reference epoch', () => {
    expect(toReferenceDate(1_078_307_200_000)).toBe(100_000_000)
  })
})

describe('the issue settings: issuesEnabled, issueSource, fizzyBoardID', () => {
  const parseOne = (fields: string): Workspace => {
    const result = parseConfig(`{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a"${fields} } ] }`, path)
    if (!result.ok) throw new Error(result.error)
    return result.document.workspaces[0]!
  }
  const serializeOne = (text: string, edit: (w: Workspace) => Workspace): Record<string, unknown> => {
    const document = parseOrThrow(text)
    const output = JSON.parse(serializeConfig(document, document.workspaces.map(edit))) as {
      workspaces: Array<Record<string, unknown>>
    }
    return output.workspaces[0]!
  }

  it('decodes each field when present', () => {
    const decoded = parseOne(', "issuesEnabled": false, "issueSource": "fizzy", "fizzyBoardID": "03g8w4j236"')
    expect(decoded.issuesEnabled).toBe(false)
    expect(decoded.issueSource).toBe('fizzy')
    expect(decoded.fizzyBoardID).toBe('03g8w4j236')
    expect(parseOne(', "issueSource": "github"').issueSource).toBe('github')
  })

  it('trims the board ID and collapses a blank one to null', () => {
    expect(parseOne(', "fizzyBoardID": "  b1  "').fizzyBoardID).toBe('b1')
    expect(parseOne(', "fizzyBoardID": "   "').fizzyBoardID).toBeNull()
  })

  it('fails the parse on a wrong-typed field or an unknown source', () => {
    for (const [fields, detail] of [
      [', "issuesEnabled": "yes"', 'a non-boolean "issuesEnabled"'],
      [', "issueSource": "linear"', 'an unknown "issueSource"'],
      [', "issueSource": 1', 'an unknown "issueSource"'],
      [', "fizzyBoardID": 7', 'a non-string "fizzyBoardID"'],
    ]) {
      expect(parseConfig(`{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a"${fields} } ] }`, path)).toEqual({
        ok: false,
        error: `Could not parse ${path}: workspace at index 0 "a" has ${detail}`,
      })
    }
  })

  it('serializes an untouched workspace byte-identical, the board ID untrimmed and the defaults explicit', () => {
    const canonicalText = `{
  "workspaces": [
    {
      "fizzyBoardID": " b1 ",
      "id": "a",
      "issueSource": "github",
      "issuesEnabled": true,
      "name": "A",
      "path": "~/a"
    }
  ]
}`
    const document = parseOrThrow(canonicalText)
    expect(serializeConfig(document, document.workspaces)).toBe(canonicalText)
  })

  it('writes a changed field', () => {
    const written = serializeOne('{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a" } ] }', (w) => ({
      ...w,
      issuesEnabled: false,
      issueSource: 'fizzy',
      fizzyBoardID: 'b2',
    }))
    expect(written).toMatchObject({ issuesEnabled: false, issueSource: 'fizzy', fizzyBoardID: 'b2' })
  })

  it('deletes a field reset to null rather than writing null', () => {
    const written = serializeOne(
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "issuesEnabled": false, "issueSource": "fizzy", "fizzyBoardID": "b1" } ] }',
      (w) => ({ ...w, issuesEnabled: null, issueSource: null, fizzyBoardID: null }),
    )
    expect(written).not.toHaveProperty('issuesEnabled')
    expect(written).not.toHaveProperty('issueSource')
    expect(written).not.toHaveProperty('fizzyBoardID')
  })
})

describe('the pull request settings: pullRequestsFilter and the legacy pullRequestsEnabled', () => {
  const parseOne = (fields: string): Workspace => {
    const result = parseConfig(`{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a"${fields} } ] }`, path)
    if (!result.ok) throw new Error(result.error)
    return result.document.workspaces[0]!
  }

  it('decodes the three on-disk tokens, "none" as noPullRequests', () => {
    expect(parseOne(', "pullRequestsFilter": "all"').pullRequestsFilter).toBe('all')
    expect(parseOne(', "pullRequestsFilter": "mine"').pullRequestsFilter).toBe('mine')
    expect(parseOne(', "pullRequestsFilter": "none"').pullRequestsFilter).toBe('noPullRequests')
  })

  it('decodes both as null when absent, and the legacy toggle when present', () => {
    expect([parseOne('').pullRequestsFilter, parseOne('').pullRequestsEnabled]).toEqual([null, null])
    expect(parseOne(', "pullRequestsEnabled": false').pullRequestsEnabled).toBe(false)
  })

  it('fails the parse on an unknown token, the in-memory spelling, or a wrong type', () => {
    for (const [fields, detail] of [
      [', "pullRequestsFilter": "everyone"', 'an unknown "pullRequestsFilter"'],
      [', "pullRequestsFilter": "noPullRequests"', 'an unknown "pullRequestsFilter"'],
      [', "pullRequestsFilter": 1', 'an unknown "pullRequestsFilter"'],
      [', "pullRequestsEnabled": "no"', 'a non-boolean "pullRequestsEnabled"'],
    ]) {
      expect(parseConfig(`{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a"${fields} } ] }`, path)).toEqual({
        ok: false,
        error: `Could not parse ${path}: workspace at index 0 "a" has ${detail}`,
      })
    }
  })

  it('serializes an untouched workspace byte-identical, the legacy toggle and "none" kept as they were', () => {
    const canonicalText = `{
  "workspaces": [
    {
      "id": "a",
      "name": "A",
      "path": "~/a",
      "pullRequestsEnabled": false,
      "pullRequestsFilter": "none"
    },
    {
      "id": "b",
      "name": "B",
      "path": "~/b",
      "pullRequestsEnabled": true
    }
  ]
}`
    const document = parseOrThrow(canonicalText)
    expect(serializeConfig(document, document.workspaces)).toBe(canonicalText)
  })

  it('writes both for a workspace with no raw entry, such as an imported one', () => {
    const document = parseOrThrow('{ "workspaces": [] }')
    const imported = parseOrThrow(
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "pullRequestsEnabled": false, "pullRequestsFilter": "all" } ] }',
    ).workspaces
    const output = JSON.parse(serializeConfig(document, imported)) as { workspaces: Array<Record<string, unknown>> }
    expect(output.workspaces[0]).toEqual({ id: 'a', name: 'A', path: '~/a', pullRequestsEnabled: false, pullRequestsFilter: 'all' })
  })

  it('a settings save writes the filter in its on-disk spelling and deletes the legacy key', () => {
    const document = parseOrThrow('{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "pullRequestsEnabled": false } ] }')
    const saved = setWorkspaceSettings(document.workspaces, 'a', {
      claudeCommand: null, remoteCommand: null, archiveCommand: null, ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github',
      fizzyBoardID: null, pullRequestsFilter: 'noPullRequests',
    })!
    const output = JSON.parse(serializeConfig(document, saved.list)) as { workspaces: Array<Record<string, unknown>> }
    expect(output.workspaces[0]).toMatchObject({ id: 'a', pullRequestsFilter: 'none' })
    expect(output.workspaces[0]).not.toHaveProperty('pullRequestsEnabled')
  })
})
