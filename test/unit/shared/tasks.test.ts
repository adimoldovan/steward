import { describe, expect, it } from 'vitest'
import { issueIDForWorktree } from '../../../src/shared/startCommands.ts'
import { parseTaskID, projectRows, taskWorktreeName, validNewTask, validTaskChanges } from '../../../src/shared/tasks.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'

describe('parseTaskID', () => {
  it.each([
    ['12', 12],
    ['s-12', 12],
    [' s-3 ', 3],
    ['0', null],
    ['s-', null],
    ['g-12', null],
    ['12; x', null],
  ])('reads %s as %s', (text, id) => {
    expect(parseTaskID(text)).toBe(id)
  })
})

describe('taskWorktreeName', () => {
  it('makes a name the start command reads back as the task id', () => {
    expect(issueIDForWorktree(taskWorktreeName(12))).toBe('s-12')
  })
})

describe('validNewTask', () => {
  it('trims the name and keeps the description', () => {
    expect(validNewTask({ project: 'p', name: ' Fix it ', description: 'why' })).toEqual({ project: 'p', name: 'Fix it', description: 'why' })
  })

  it.each([[null], [{ project: '', name: 'a', description: '' }], [{ project: 'p', name: '  ', description: '' }], [{ project: 'p', name: 'a' }]])(
    'refuses %j',
    (value) => {
      expect(validNewTask(value)).toBeNull()
    },
  )
})

describe('validTaskChanges', () => {
  it('keeps only the fields that were given', () => {
    expect(validTaskChanges({ status: 'done' })).toEqual({ status: 'done' })
  })

  it.each([[{ status: 'finished' }], [{ name: '' }], [{ project: 3 }]])('refuses %j', (value) => {
    expect(validTaskChanges(value)).toBeNull()
  })
})

describe('projectRows', () => {
  it('gives each folder the id and name of its top-level workspace, with ~ expanded', () => {
    const list = [
      { id: 'w1', name: 'Steward', path: '~/code/steward', parentID: null },
      { id: 'w2', name: 'a', path: '/elsewhere/a', parentID: 'w1' },
      { id: 'w3', name: 'orphan', path: '~/orphan', parentID: 'gone' },
    ] as unknown as Workspace[]
    expect(projectRows(list, '/Users/me')).toEqual([
      { path: '/Users/me/code/steward', id: 'w1', name: 'Steward' },
      { path: '/elsewhere/a', id: 'w1', name: 'Steward' },
      { path: '/Users/me/orphan', id: 'w3', name: 'orphan' },
    ])
  })
})
