import { describe, expect, it } from 'vitest'
import { decodeStartCommands, DEFAULT_START_COMMANDS, handoverCommand, issueIDForWorktree, startCommand } from '../../../src/shared/startCommands.ts'

describe('issueIDForWorktree', () => {
  it.each([
    ['issue-gh-34', 'g-34'],
    ['card-fz-113', 'f-113'],
    ['task-s-12', 's-12'],
    ['task-s-', null],
    ['pr-7', null],
    ['issue-gh-34; rm', null],
    ['issue-gh-', null],
  ])('reads %s as %s', (name, id) => {
    expect(issueIDForWorktree(name)).toBe(id)
  })
})

describe('decodeStartCommands', () => {
  it('trims each field and reads a missing or non-string one as blank', () => {
    expect(decodeStartCommands({ issue: ' /fix ', pullRequest: 3, handover: ' /pickup ' })).toEqual({
      issue: '/fix',
      pullRequest: '',
      handover: '/pickup',
    })
    expect(decodeStartCommands('nonsense')).toEqual({ issue: '', pullRequest: '', handover: '' })
  })
})

describe('startCommand', () => {
  it('sends the stored command, or the default for a blank one', () => {
    expect(startCommand({ issue: '/fix', pullRequest: '', handover: '' }, 'issue')).toBe('/fix')
    expect(startCommand({ issue: '/fix', pullRequest: '', handover: '' }, 'pullRequest')).toBe(DEFAULT_START_COMMANDS.pullRequest)
  })
})

describe('handoverCommand', () => {
  it.each([
    ['', DEFAULT_START_COMMANDS.handover],
    ['/pickup', '/pickup'],
    ['off', null],
    ['OFF', null],
    ['offload', 'offload'],
  ])('reads %j as %j', (handover, command) => {
    expect(handoverCommand({ issue: '', pullRequest: '', handover })).toBe(command)
  })
})
