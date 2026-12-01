import { describe, expect, it } from 'vitest'
import { commandKey, parseSessionKey, sessionKey } from '../../../src/shared/session.ts'

describe('sessionKey / parseSessionKey', () => {
  it.each(['claude', 'shell'] as const)('round-trips a workspace id and the %s pane', (pane) => {
    const key = sessionKey('wt-123', pane)
    expect(parseSessionKey(key)).toEqual({ workspaceID: 'wt-123', pane })
  })

  it('returns null for a malformed key', () => {
    expect(parseSessionKey('not-a-session-key')).toBeNull()
  })

  it('returns null when the pane segment is not a known PaneKind', () => {
    expect(parseSessionKey('wt-123' + '\x00' + 'bogus')).toBeNull()
  })

  it('round-trips a command key, a name with a colon included', () => {
    expect(parseSessionKey(commandKey('wt-123', 'install:app'))).toEqual({ workspaceID: 'wt-123', command: 'install:app' })
  })

  it('returns null for a command key with no name', () => {
    expect(parseSessionKey('wt-123' + '\x00' + 'cmd:')).toBeNull()
  })
})
