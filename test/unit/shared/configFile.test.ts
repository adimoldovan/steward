import { describe, expect, it } from 'vitest'
import {
  parseConfig,
  serializeConfig,
  toReferenceDate,
  type ConfigDocument,
} from '../../../src/shared/configFile.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import { workspace as makeWorkspace } from '../helpers/workspace.ts'
import { setWorkspaceSettings } from '../../../src/shared/workspaceMutations.ts'

const path = '/Users/me/.config/steward/workspaces.json'

function workspace(overrides: Partial<Workspace> & { id: string }): Workspace {
  return makeWorkspace({ archiveCommand: null, ...overrides })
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
    ['a non-boolean parked', '"parked": "yes"', ['non-boolean "parked"']],
    ['a non-boolean permanent', '"permanent": 1', ['non-boolean "permanent"']],
    ['a non-boolean onHold', '"onHold": 1', ['non-boolean "onHold"']],
    ['a non-string archiveCommand', '"archiveCommand": 1', ['"a"', 'archiveCommand']],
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
    ['a workspace entry is not an object', '{ "workspaces": [ "not-an-object" ] }', 'workspace at index 0 is not an object'],
  ])('fails when %s', (_name, text, detail) => {
    expect(parseConfig(text, path)).toEqual({ ok: false, error: `Could not parse ${path}: ${detail}` })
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

  it('decodes workStatus and commands absent or null as null, [] as [], and a missing shortcut as null', () => {
    const document = parseOrThrow(`{ "workspaces": [
      { "id": "a", "name": "A", "path": "~/a" },
      { "id": "b", "name": "B", "path": "~/b", "workStatus": null, "commands": null },
      { "id": "c", "name": "C", "path": "~/c", "commands": [] },
      { "id": "d", "name": "D", "path": "~/d", "commands": [ { "name": "Build", "command": "npm run build" } ] }
    ] }`)
    expect(document.workspaces.map((w) => [w.workStatus, w.commands])).toEqual([
      [null, null],
      [null, null],
      [null, []],
      [null, [{ name: 'Build', command: 'npm run build', shortcut: null }]],
    ])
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

  // Each row drops one half of the two refusals above. Git worktrees of a remote workspace are
  // supported (README, f-244): they get their own directory, so they need no session pin.
  it.each([
    ['a git worktree of a remote parent', '{ "id": "p", "name": "P", "path": "~/vm/app", "remoteCommand": "orb -m dev-vm" }, { "id": "c", "name": "C", "path": "~/vm/app-wt", "parentID": "p" }'],
    ['a plain worktree whose parent is not remote', '{ "id": "p", "name": "P", "path": "~/a" }, { "id": "c", "name": "C", "path": "~/a", "parentID": "p", "plainWorktree": true }'],
    ['a remoteCommand on a workspace that is not a plain worktree', '{ "id": "p", "name": "P", "path": "~/a", "remoteCommand": "orb -m dev-vm" }'],
  ])('accepts %s', (_name, entries) => {
    expect(parseOrThrow(`{ "workspaces": [ ${entries} ] }`).workspaces[0]?.id).toBe('p')
  })

  it.each([
    ['claudeCommand', 'claude --model opus'],
    ['ghCommand', ' ghe '],
    ['browserURL', ' localhost:3000 '],
  ] as const)('decodes %s as given, untrimmed', (field, value) => {
    const document = parseOrThrow(`{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "${field}": "${value}" } ] }`)
    expect(document.workspaces[0]?.[field]).toBe(value)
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
  // Each fixture holds what an overwrite would rewrite: a field present at its default, a
  // commands array (two decodes are `!==`) with an unmodeled key, `commands: []` (not null), an
  // untrimmed board ID, the legacy pull request toggle and the "none" token.
  it.each([
    ['fields at their default', [{ archivedAt: null, id: 'a', name: 'A', path: '~/a', plainWorktree: false }]],
    [
      'a commands array',
      [
        {
          commands: [
            { command: 'npm run build', name: 'Build', note: 'not a modeled field', shortcut: 'cmd+shift+b' },
            { command: 'npm test', name: 'Test', shortcut: null },
          ],
          id: 'a',
          name: 'A',
          path: '~/a',
        },
      ],
    ],
    ['an empty commands array', [{ commands: [], id: 'a', name: 'A', path: '~/a' }]],
    ['the issue settings', [{ fizzyBoardID: ' b1 ', id: 'a', issueSource: 'github', issuesEnabled: true, name: 'A', path: '~/a' }]],
    [
      'the pull request settings',
      [
        { id: 'a', name: 'A', path: '~/a', pullRequestsEnabled: false, pullRequestsFilter: 'none' },
        { id: 'b', name: 'B', path: '~/b', pullRequestsEnabled: true },
      ],
    ],
  ])('serializes an unchanged workspace with %s byte-identical to its raw entry', (_name, workspaces) => {
    const canonicalText = JSON.stringify({ workspaces }, null, 2)
    const document = parseOrThrow(canonicalText)
    expect(serializeConfig(document, document.workspaces)).toBe(canonicalText)
  })

  it.each([
    ['" stop "', 'stop'],
    ['"   "', null],
  ])('decodes archiveCommand %s as %j', (raw, expected) => {
    const document = parseOrThrow(`{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "archiveCommand": ${raw} } ] }`)
    expect(document.workspaces[0]?.archiveCommand).toBe(expected)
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

  it('reads a permanent workspace as unparked', () => {
    const result = parseOrThrow('{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "parked": true, "permanent": true } ] }')
    expect(result.workspaces[0]).toMatchObject({ permanent: true, parked: false })
  })

  it('reads onHold only on a worktree that is not parked, and drops the key when it is cleared', () => {
    const document = parseOrThrow(
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "onHold": true }, { "id": "a1", "name": "A1", "path": "~/a1", "parentID": "a", "onHold": true }, { "id": "a2", "name": "A2", "path": "~/a2", "parentID": "a", "onHold": true, "parked": true } ] }',
    )
    expect(document.workspaces.map((w) => w.onHold)).toEqual([false, true, false])
    const cleared = document.workspaces.map((w) => ({ ...w, onHold: false }))
    const output = JSON.parse(serializeConfig(document, cleared)) as { workspaces: Array<Record<string, unknown>> }
    expect(output.workspaces[1]).not.toHaveProperty('onHold')
  })

  it('does not put a worktree on hold when Unpark clears the parked beside a stored onHold', () => {
    const document = parseOrThrow(
      '{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a" }, { "id": "a1", "name": "A1", "path": "~/a1", "parentID": "a", "onHold": true, "parked": true } ] }',
    )
    const unparked = document.workspaces.map((w) => ({ ...w, parked: false }))
    expect(parseOrThrow(serializeConfig(document, unparked)).workspaces[1]).toMatchObject({ parked: false, onHold: false })
  })

  // The on-disk spelling of a set field, and no key at all once it is back at its default.
  it.each([
    ['browserURL', 'http://localhost:3000', 'http://localhost:3000', null],
    ['parked', true, true, false],
    ['permanent', true, true, false],
    ['ghCommand', 'ghe', 'ghe', null],
    ['archiveCommand', 'down', 'down', null],
    ['group', 'Work', 'Work', null],
    ['plainWorktree', true, true, false],
    ['issuesEnabled', false, false, null],
    ['issueSource', 'fizzy', 'fizzy', null],
    ['fizzyBoardID', 'b2', 'b2', null],
    ['workStatus', 'waitingForCI', 'waiting-for-ci', null],
  ] as const)('writes %s when set, and drops the key when it is back at its default', (field, value, onDisk, cleared) => {
    const document = parseOrThrow('{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a" } ] }')
    const set = parseOrThrow(serializeConfig(document, [workspace({ id: 'a', name: 'A', path: '~/a', [field]: value })]))
    expect((set.raw.workspaces as Array<Record<string, unknown>>)[0]?.[field]).toBe(onDisk)
    expect(set.workspaces[0]?.[field]).toBe(value)
    const output = JSON.parse(serializeConfig(set, [workspace({ id: 'a', name: 'A', path: '~/a', [field]: cleared })])) as {
      workspaces: Array<Record<string, unknown>>
    }
    expect(output.workspaces[0]).not.toHaveProperty(field)
  })

  // ArchivedAt round-trips as a plain number, and adding it to a raw entry that never
  // carried the key leaves every other field (here, an unrelated "group") untouched.
  it('adds an archivedAt key without touching the rest of an otherwise-unchanged raw entry', () => {
    const document = parseOrThrow('{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a", "group": "Work" } ] }')
    const archived = document.workspaces.map((w) => ({ ...w, archivedAt: 810644285.5 }))
    const output = JSON.parse(serializeConfig(document, archived)) as { workspaces: Array<Record<string, unknown>> }
    expect(output.workspaces[0]).toEqual({ id: 'a', name: 'A', path: '~/a', group: 'Work', archivedAt: 810644285.5 })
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

})

describe('the reference-date codec', () => {
  it('converts Unix ms to seconds since 2001-01-01 UTC', () => {
    expect(toReferenceDate(978_307_200_000)).toBe(0)
    expect(toReferenceDate(1_078_307_200_000)).toBe(100_000_000)
  })
})

describe('the issue settings: issuesEnabled, issueSource, fizzyBoardID', () => {
  const parseOne = (fields: string): Workspace => {
    const result = parseConfig(`{ "workspaces": [ { "id": "a", "name": "A", "path": "~/a"${fields} } ] }`, path)
    if (!result.ok) throw new Error(result.error)
    return result.document.workspaces[0]!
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
