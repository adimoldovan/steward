import { describe, expect, it } from 'vitest'
import { commandKey, parseSessionKey, sessionKey } from '../../../src/shared/session.ts'

describe('sessionKey / parseSessionKey', () => {
  it.each(['claude', 'shell'] as const)('round-trips a workspace id and the %s pane', (pane) => {
    const key = sessionKey('wt-123', pane)
    expect(parseSessionKey(key)).toEqual({ workspaceID: 'wt-123', pane })
  })

  it('round-trips a command key, a name with a colon included', () => {
    expect(parseSessionKey(commandKey('wt-123', 'install:app'))).toEqual({ workspaceID: 'wt-123', command: 'install:app' })
  })

  it.each([
    ['a key with no separator', 'not-a-session-key'],
    ['an unknown pane', 'wt-123\x00bogus'],
    ['a command key with no name', 'wt-123\x00cmd:'],
  ])('returns null for %s', (_name, key) => {
    expect(parseSessionKey(key)).toBeNull()
  })
})
