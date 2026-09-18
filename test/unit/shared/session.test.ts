import { describe, expect, it } from 'vitest'
import { parseSessionKey, sessionKey } from '../../../src/shared/session.ts'

describe('sessionKey / parseSessionKey', () => {
  it('round-trips a workspace id and pane', () => {
    const key = sessionKey('wt-123', 'claude')
    expect(parseSessionKey(key)).toEqual({ workspaceID: 'wt-123', pane: 'claude' })
  })

  it('round-trips the shell pane', () => {
    const key = sessionKey('wt-123', 'shell')
    expect(parseSessionKey(key)).toEqual({ workspaceID: 'wt-123', pane: 'shell' })
  })

  it('returns null for a malformed key', () => {
    expect(parseSessionKey('not-a-session-key')).toBeNull()
  })

  it('returns null when the pane segment is not a known PaneKind', () => {
    expect(parseSessionKey('wt-123' + '\x00' + 'bogus')).toBeNull()
  })
})
