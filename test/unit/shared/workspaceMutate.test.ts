import { describe, expect, it } from 'vitest'
import {
  applyMutation,
  applyMutationDetailed,
  validateMutation,
  type Mutation,
} from '../../../src/shared/workspaceMutate.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'

function workspace(overrides: Partial<Workspace> & { id: string }): Workspace {
  return {
    id: overrides.id,
    name: overrides.name ?? overrides.id,
    path: overrides.path ?? `~/${overrides.id}`,
    parentID: overrides.parentID ?? null,
    group: overrides.group ?? null,
    archivedAt: overrides.archivedAt ?? null,
    plainWorktree: overrides.plainWorktree ?? false,
    claudeCommand: overrides.claudeCommand ?? null,
    remoteCommand: overrides.remoteCommand ?? null,
    ghCommand: overrides.ghCommand ?? null,
    browserURL: overrides.browserURL ?? null,
    workStatus: overrides.workStatus ?? null,
    parked: overrides.parked ?? false,
    autoPullOnActivate: overrides.autoPullOnActivate ?? null,
    issuesEnabled: overrides.issuesEnabled ?? null,
    issueSource: overrides.issueSource ?? null,
    fizzyBoardID: overrides.fizzyBoardID ?? null,
    pullRequestsEnabled: overrides.pullRequestsEnabled ?? null,
    pullRequestsFilter: overrides.pullRequestsFilter ?? null,
    commands: overrides.commands ?? null,
  }
}

describe('validateMutation — remove', () => {
  // `workspaces:remove` holds the gate, checks the cascade's buffers and asks. A remove
  // that arrived over `workspaces:mutate` would take all three away, so the payload is refused.
  it('refuses a remove op, whatever its ids', () => {
    expect(validateMutation({ op: 'remove', ids: ['a'] })).toBeNull()
    expect(validateMutation({ op: 'remove', ids: [] })).toBeNull()
  })
})

describe('validateMutation — setWorkStatus', () => {
  it('accepts a valid payload', () => {
    expect(validateMutation({ op: 'setWorkStatus', id: 'a', status: 'waitingForCI' })).toEqual({
      op: 'setWorkStatus',
      id: 'a',
      status: 'waitingForCI',
    })
  })

  it('accepts a null status (clear)', () => {
    expect(validateMutation({ op: 'setWorkStatus', id: 'a', status: null })).toEqual({
      op: 'setWorkStatus',
      id: 'a',
      status: null,
    })
  })

  it('rejects an unrecognized status token', () => {
    expect(validateMutation({ op: 'setWorkStatus', id: 'a', status: 'in-progress' })).toBeNull()
  })

  it('rejects a missing id', () => {
    expect(validateMutation({ op: 'setWorkStatus', status: 'waitingForCI' })).toBeNull()
  })
})

describe('validateMutation — setParked', () => {
  it('accepts a valid payload', () => {
    expect(validateMutation({ op: 'setParked', id: 'a', parked: true })).toEqual({ op: 'setParked', id: 'a', parked: true })
  })

  it('rejects a non-boolean parked', () => {
    expect(validateMutation({ op: 'setParked', id: 'a', parked: 'yes' })).toBeNull()
  })

  it('rejects a missing id', () => {
    expect(validateMutation({ op: 'setParked', parked: true })).toBeNull()
  })
})

describe('validateMutation — setCommands', () => {
  it('accepts a valid payload, shortcut included', () => {
    const payload = {
      op: 'setCommands',
      id: 'a',
      commands: [{ name: 'Build', command: 'npm run build', shortcut: 'cmd+shift+b' }],
    }
    expect(validateMutation(payload)).toEqual(payload)
  })

  it('accepts a null shortcut', () => {
    const payload = { op: 'setCommands', id: 'a', commands: [{ name: 'Build', command: 'npm run build', shortcut: null }] }
    expect(validateMutation(payload)).toEqual(payload)
  })

  it('accepts an empty array', () => {
    expect(validateMutation({ op: 'setCommands', id: 'a', commands: [] })).toEqual({
      op: 'setCommands',
      id: 'a',
      commands: [],
    })
  })

  it('rejects a commands entry missing a required string field', () => {
    expect(
      validateMutation({ op: 'setCommands', id: 'a', commands: [{ name: 'Build', shortcut: null }] }),
    ).toBeNull()
  })

  it('rejects a commands entry with a non-string, non-null shortcut', () => {
    expect(
      validateMutation({
        op: 'setCommands',
        id: 'a',
        commands: [{ name: 'Build', command: 'npm run build', shortcut: 7 }],
      }),
    ).toBeNull()
  })

  it('rejects a commands entry missing the shortcut key entirely', () => {
    expect(
      validateMutation({ op: 'setCommands', id: 'a', commands: [{ name: 'Build', command: 'npm run build' }] }),
    ).toBeNull()
  })

  it('rejects commands that is not an array', () => {
    expect(validateMutation({ op: 'setCommands', id: 'a', commands: 'nope' })).toBeNull()
  })
})

describe('validateMutation — setWorkspaceSettings', () => {
  it('accepts a valid payload', () => {
    const payload = {
      op: 'setWorkspaceSettings',
      id: 'a',
      settings: {
        claudeCommand: 'claude',
        remoteCommand: null,
        ghCommand: null,
        browserURL: null,
        archiveCommand: null,
        autoPullOnActivate: true,
        issuesEnabled: false,
        issueSource: 'fizzy',
        fizzyBoardID: 'b1',
        pullRequestsFilter: 'noPullRequests',
      },
    }
    expect(validateMutation(payload)).toEqual(payload)
  })

  it('rejects a settings object missing a field', () => {
    expect(validateMutation({ op: 'setWorkspaceSettings', id: 'a', settings: { claudeCommand: null } })).toBeNull()
  })

  // MUTATION: dropping the `autoPullOnActivate` check from `isWorkspaceSettingsPatch` leaves this
  // red — a payload missing it, or carrying a non-boolean, would otherwise pass through.
  it('rejects a settings object missing autoPullOnActivate', () => {
    expect(
      validateMutation({
        op: 'setWorkspaceSettings',
        id: 'a',
        settings: { claudeCommand: null, remoteCommand: null, archiveCommand: null, ghCommand: null, browserURL: null, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' },
      }),
    ).toBeNull()
  })

  it('rejects a settings object with a non-boolean autoPullOnActivate', () => {
    expect(
      validateMutation({
        op: 'setWorkspaceSettings',
        id: 'a',
        settings: { claudeCommand: null, remoteCommand: null, archiveCommand: null, ghCommand: null, browserURL: null, autoPullOnActivate: 'yes', issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' },
      }),
    ).toBeNull()
  })

  it('rejects a settings object with a malformed issue field', () => {
    const valid = { claudeCommand: null, remoteCommand: null, archiveCommand: null, ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' }
    expect(validateMutation({ op: 'setWorkspaceSettings', id: 'a', settings: valid })).not.toBeNull()
    for (const broken of [{ issuesEnabled: 'yes' }, { issueSource: 'linear' }, { fizzyBoardID: 7 }, { pullRequestsFilter: 'none' }, { pullRequestsFilter: undefined }]) {
      expect(validateMutation({ op: 'setWorkspaceSettings', id: 'a', settings: { ...valid, ...broken } })).toBeNull()
    }
  })

  it('rejects a settings object whose archiveCommand is not a string or null', () => {
    const valid = { claudeCommand: null, remoteCommand: null, archiveCommand: 'stop', ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' }
    expect(validateMutation({ op: 'setWorkspaceSettings', id: 'a', settings: valid })).not.toBeNull()
    for (const archiveCommand of [7, undefined, ['stop']]) {
      expect(validateMutation({ op: 'setWorkspaceSettings', id: 'a', settings: { ...valid, archiveCommand } })).toBeNull()
    }
  })

  it('rejects a settings object whose ghCommand is not a string or null', () => {
    const valid = { claudeCommand: null, remoteCommand: null, archiveCommand: null, ghCommand: 'ghe', browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' }
    expect(validateMutation({ op: 'setWorkspaceSettings', id: 'a', settings: valid })).not.toBeNull()
    for (const ghCommand of [7, undefined, ['gh']]) {
      expect(validateMutation({ op: 'setWorkspaceSettings', id: 'a', settings: { ...valid, ghCommand } })).toBeNull()
    }
  })

  it('rejects a settings object whose browserURL is not a string or null, or will not load', () => {
    const valid = { claudeCommand: null, remoteCommand: null, archiveCommand: null, ghCommand: null, browserURL: 'http://localhost:3000', autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' }
    expect(validateMutation({ op: 'setWorkspaceSettings', id: 'a', settings: valid })).not.toBeNull()
    expect(validateMutation({ op: 'setWorkspaceSettings', id: 'a', settings: { ...valid, browserURL: null } })).not.toBeNull()
    expect(validateMutation({ op: 'setWorkspaceSettings', id: 'a', settings: { ...valid, browserURL: '  ' } })).not.toBeNull()
    for (const browserURL of [7, undefined, ['x'], 'file:///etc/hosts', 'http://', 'javascript:alert(1)']) {
      expect(validateMutation({ op: 'setWorkspaceSettings', id: 'a', settings: { ...valid, browserURL } }), String(browserURL)).toBeNull()
    }
  })

  it('rejects a non-object settings payload', () => {
    expect(validateMutation({ op: 'setWorkspaceSettings', id: 'a', settings: null })).toBeNull()
  })
})

describe('validateMutation — unrecognized op', () => {
  it('returns null rather than throwing', () => {
    expect(validateMutation({ op: 'setWorkspaceSettingsTypo', id: 'a' })).toBeNull()
    expect(validateMutation('not an object')).toBeNull()
  })
})

describe('applyMutation dispatch for the three new ops', () => {
  const at = 0

  it('dispatches setWorkStatus', () => {
    const list = [workspace({ id: 'a' })]
    const mutation: Mutation = { op: 'setWorkStatus', id: 'a', status: 'waitingForCI' }
    expect(applyMutation(list, mutation, at)?.[0]?.workStatus).toBe('waitingForCI')
  })

  it('dispatches setCommands', () => {
    const list = [workspace({ id: 'a' })]
    const mutation: Mutation = {
      op: 'setCommands',
      id: 'a',
      commands: [{ name: 'Build', command: 'npm run build', shortcut: null }],
    }
    expect(applyMutation(list, mutation, at)?.[0]?.commands).toEqual([
      { name: 'Build', command: 'npm run build', shortcut: null },
    ])
  })

  it('dispatches setWorkspaceSettings and refuses an unknown id like the other ops', () => {
    const list = [workspace({ id: 'a' })]
    const mutation: Mutation = {
      op: 'setWorkspaceSettings',
      id: 'ghost',
      settings: { claudeCommand: null, remoteCommand: null, archiveCommand: null, ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' },
    }
    expect(applyMutation(list, mutation, at)).toBeNull()
  })
})

describe('applyMutationDetailed — the widened dispatch that carries changedIDs', () => {
  const at = 0

  it('reports changedIDs for setWorkspaceSettings when the remote command cascades', () => {
    const list = [
      workspace({ id: 'a', remoteCommand: null }),
      workspace({ id: 'a1', parentID: 'a', remoteCommand: null }),
    ]
    const mutation: Mutation = {
      op: 'setWorkspaceSettings',
      id: 'a',
      settings: { claudeCommand: null, remoteCommand: 'orb -m dev', archiveCommand: null, ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' },
    }
    const result = applyMutationDetailed(list, mutation, at)
    expect(result?.changedIDs).toEqual(['a', 'a1'])
    expect(result?.list.find((w) => w.id === 'a1')?.remoteCommand).toBe('orb -m dev')
  })

  // The other eight ops carry no cascade concept, so changedIDs stays undefined rather than [].
  it('leaves changedIDs undefined for every other op', () => {
    const list = [workspace({ id: 'a' })]
    const mutation: Mutation = { op: 'setWorkStatus', id: 'a', status: 'waitingForCI' }
    const result = applyMutationDetailed(list, mutation, at)
    expect(result?.changedIDs).toBeUndefined()
  })

  // The handler stops and evicts exactly what the removal took, archived children included.
  it('reports every cascaded id for a remove, and no removedIDs for any other op', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'a1', parentID: 'a' }),
      workspace({ id: 'a2', parentID: 'a', archivedAt: 1 }),
      workspace({ id: 'b' }),
      workspace({ id: 'b1', parentID: 'b' }),
    ]
    const result = applyMutationDetailed(list, { op: 'remove', ids: ['a'] }, at)
    expect(result?.removedIDs).toEqual(['a', 'a1', 'a2'])
    expect(result?.list.map((w) => w.id)).toEqual(['b', 'b1'])

    expect(applyMutationDetailed(list, { op: 'remove', ids: ['ghost'] }, at)).toBeNull()
    expect(applyMutationDetailed(list, { op: 'rename', id: 'a', name: 'x' }, at)?.removedIDs).toBeUndefined()
  })

  it('applyMutation is exactly applyMutationDetailed with changedIDs dropped', () => {
    const list = [
      workspace({ id: 'a', remoteCommand: null }),
      workspace({ id: 'a1', parentID: 'a', remoteCommand: null }),
    ]
    const mutation: Mutation = {
      op: 'setWorkspaceSettings',
      id: 'a',
      settings: { claudeCommand: null, remoteCommand: 'orb -m dev', archiveCommand: null, ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' },
    }
    expect(applyMutation(list, mutation, at)).toEqual(applyMutationDetailed(list, mutation, at)?.list)
  })

  it('returns null for a refused mutation, same as applyMutation', () => {
    const list = [workspace({ id: 'a' })]
    const mutation: Mutation = { op: 'setGroup', id: 'ghost', group: 'Work' }
    expect(applyMutationDetailed(list, mutation, at)).toBeNull()
  })
})
