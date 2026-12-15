import { describe, expect, it } from 'vitest'
import {
  applyMutation,
  applyMutationDetailed,
  validateMutation,
  type Mutation,
} from '../../../src/shared/workspaceMutate.ts'
import { workspace } from '../helpers/workspace.ts'
import { idsToRemove } from '../../../src/shared/workspaceMutations.ts'

const SETTINGS = {
  claudeCommand: 'claude',
  remoteCommand: null,
  ghCommand: 'ghe',
  browserURL: 'http://localhost:3000',
  archiveCommand: 'stop',
  autoPullOnActivate: true,
  issuesEnabled: false,
  issueSource: 'fizzy',
  fizzyBoardID: 'b1',
  pullRequestsFilter: 'noPullRequests',
}
const settings = (overrides: Record<string, unknown>): unknown => ({ op: 'setWorkspaceSettings', id: 'a', settings: { ...SETTINGS, ...overrides } })
const command = { name: 'Build', command: 'npm run build', shortcut: null }

describe('validateMutation', () => {
  it.each([
    { op: 'moveWorktree', id: 'a1', beforeID: 'a2' },
    { op: 'moveWorktree', id: 'a1', beforeID: null },
    { op: 'setWorkStatus', id: 'a', status: 'waitingForCI' },
    { op: 'setWorkStatus', id: 'a', status: null },
    { op: 'setParked', id: 'a', parked: true },
    { op: 'setPermanent', id: 'a', permanent: false },
    { op: 'setOnHold', id: 'a', onHold: true },
    { op: 'setCommands', id: 'a', commands: [{ ...command, shortcut: 'cmd+shift+b' }] },
    { op: 'setCommands', id: 'a', commands: [command] },
    { op: 'setCommands', id: 'a', commands: [] },
    { op: 'setWorkspaceSettings', id: 'a', settings: SETTINGS },
    settings({ browserURL: null, ghCommand: null, archiveCommand: null, fizzyBoardID: null }),
    settings({ browserURL: '  ' }),
  ])('accepts %j as it is', (payload) => {
    expect(validateMutation(payload)).toEqual(payload)
  })

  // `workspaces:remove` holds the gate, checks the cascade's buffers and asks. A remove that
  // arrived over `workspaces:mutate` would take all three away, so the payload is refused.
  it.each([
    { op: 'remove', ids: ['a'] },
    { op: 'remove', ids: [] },
    { op: 'moveWorktree', id: 'a1' },
    { op: 'moveWorktree', beforeID: 'a2' },
    { op: 'setWorkStatus', id: 'a', status: 'in-progress' },
    { op: 'setWorkStatus', status: 'waitingForCI' },
    { op: 'setParked', id: 'a', parked: 'yes' },
    { op: 'setParked', parked: true },
    { op: 'setPermanent', id: 'a', permanent: 'yes' },
    { op: 'setOnHold', id: 'a', onHold: 'yes' },
    { op: 'setCommands', id: 'a', commands: [{ name: 'Build', shortcut: null }] },
    { op: 'setCommands', id: 'a', commands: [{ ...command, shortcut: 7 }] },
    { op: 'setCommands', id: 'a', commands: [{ name: 'Build', command: 'npm run build' }] },
    { op: 'setCommands', id: 'a', commands: 'nope' },
    { op: 'setWorkspaceSettings', id: 'a', settings: { claudeCommand: null } },
    { op: 'setWorkspaceSettings', id: 'a', settings: null },
    settings({ autoPullOnActivate: undefined }),
    settings({ autoPullOnActivate: 'yes' }),
    settings({ issuesEnabled: 'yes' }),
    settings({ issueSource: 'linear' }),
    settings({ fizzyBoardID: 7 }),
    settings({ pullRequestsFilter: 'none' }),
    settings({ pullRequestsFilter: undefined }),
    ...[7, undefined, ['x']].flatMap((bad) => [settings({ archiveCommand: bad }), settings({ ghCommand: bad }), settings({ browserURL: bad })]),
    ...['file:///etc/hosts', 'http://', 'javascript:alert(1)'].map((browserURL) => settings({ browserURL })),
    { op: 'setWorkspaceSettingsTypo', id: 'a' },
    'not an object',
  ])('refuses %j', (payload) => {
    expect(validateMutation(payload)).toBeNull()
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

  // The other ops carry no cascade concept, so changedIDs stays undefined rather than [].
  it('dispatches every other op, with changedIDs undefined', () => {
    const list = [workspace({ id: 'a' })]
    const mutation: Mutation = { op: 'setWorkStatus', id: 'a', status: 'waitingForCI' }
    expect(applyMutation(list, mutation, at)?.[0]?.workStatus).toBe('waitingForCI')
    const result = applyMutationDetailed(list, mutation, at)
    expect(result?.list[0]?.workStatus).toBe('waitingForCI')
    expect(result?.changedIDs).toBeUndefined()
  })

  it('dispatches setOnHold with its value', () => {
    const list = [workspace({ id: 'a1', parentID: 'a' })]
    const held = applyMutation(list, { op: 'setOnHold', id: 'a1', onHold: true }, at)
    expect(held?.[0]?.onHold).toBe(true)
    expect(applyMutation(held!, { op: 'setOnHold', id: 'a1', onHold: false }, at)?.[0]?.onHold).toBe(false)
  })

  // The handler stops and evicts exactly what the removal took, archived children included.
  it('reports removedIDs as exactly what idsToRemove takes', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'a1', parentID: 'a' }),
      workspace({ id: 'a2', parentID: 'a', archivedAt: 1 }),
      workspace({ id: 'b' }),
    ]
    expect(applyMutationDetailed(list, { op: 'remove', ids: ['a'] }, at)?.removedIDs).toEqual([...idsToRemove(list, 'a')])
  })

  it('returns null for a refused mutation, same as applyMutation', () => {
    const list = [workspace({ id: 'a' })]
    const mutation: Mutation = { op: 'setGroup', id: 'ghost', group: 'Work' }
    expect(applyMutationDetailed(list, mutation, at)).toBeNull()
  })
})
