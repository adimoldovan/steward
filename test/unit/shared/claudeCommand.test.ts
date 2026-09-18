import { describe, expect, it } from 'vitest'
import { encodeProjectPath, resolveClaudeCommand, type Resolution } from '../../../src/shared/claudeCommand.ts'

function resolution(overrides: Partial<Resolution> = {}): Resolution {
  return {
    hasTranscript: false,
    hasStoredSession: false,
    freshSessionID: 'fresh',
    ...overrides,
  }
}

// survey §2, StewardTests/ClaudeSessionStoreTests.swift:142,158,173,189, STEWARD_ -> STEWARDX_
describe('resolveClaudeCommand', () => {
  it('returns bare claude when there is no stored session and no space', () => {
    expect(resolveClaudeCommand('claude', null, resolution({ hasStoredSession: false }))).toBe('claude')
  })

  it('appends --continue when a stored session exists and there is no space', () => {
    expect(resolveClaudeCommand('claude', null, resolution({ hasStoredSession: true }))).toBe(
      'claude --continue',
    )
  })

  it('resumes the pinned id when its transcript exists', () => {
    const space = { id: 'wt1', liveSessionID: '<uuid>', settingsPath: '/cfg/hook.json' }
    expect(resolveClaudeCommand('claude', space, resolution({ hasTranscript: true }))).toBe(
      "STEWARDX_SPACE_ID='wt1' claude --settings '/cfg/hook.json' --resume '<uuid>'",
    )
  })

  it('starts the pinned id when its transcript is absent', () => {
    const space = { id: 'wt1', liveSessionID: '<uuid>', settingsPath: '/cfg/hook.json' }
    expect(resolveClaudeCommand('claude', space, resolution({ hasTranscript: false }))).toBe(
      "STEWARDX_SPACE_ID='wt1' claude --settings '/cfg/hook.json' --session-id '<uuid>'",
    )
  })

  it('starts a fresh session when the space has no pinned id', () => {
    const space = { id: 'wt1', liveSessionID: null, settingsPath: '/cfg/hook.json' }
    expect(resolveClaudeCommand('claude', space, resolution({ freshSessionID: '<fresh>' }))).toBe(
      "STEWARDX_SPACE_ID='wt1' claude --settings '/cfg/hook.json' --session-id '<fresh>'",
    )
  })

  it('omits --settings when the hook install failed', () => {
    const space = { id: 'wt1', liveSessionID: '<uuid>', settingsPath: null }
    expect(resolveClaudeCommand('claude', space, resolution({ hasTranscript: true }))).toBe(
      "STEWARDX_SPACE_ID='wt1' claude --resume '<uuid>'",
    )
  })

  it('returns a command whose first token is not claude verbatim', () => {
    const base = 'mise exec -- claude'
    const space = { id: 'wt1', liveSessionID: '<uuid>', settingsPath: '/cfg/hook.json' }
    expect(resolveClaudeCommand(base, space, resolution({ hasTranscript: true }))).toBe(base)
  })

  it('returns a claude command that already carries a resume flag mid-command verbatim', () => {
    const base = 'orb -m dev-vm sh -c \'exec claude\''
    const space = { id: 'wt1', liveSessionID: '<uuid>', settingsPath: '/cfg/hook.json' }
    expect(resolveClaudeCommand(base, space, resolution({ hasTranscript: true }))).toBe(base)
  })

  it('returns a command that already carries --resume verbatim', () => {
    const base = 'claude --resume already-pinned'
    expect(resolveClaudeCommand(base, null, resolution({ hasStoredSession: true }))).toBe(base)
  })

  it('leaves a command already carrying any resume/continue flag alone, even for a space', () => {
    const space = { id: 'wt1', liveSessionID: '<uuid>', settingsPath: '/cfg/hook.json' }
    for (const base of ['claude --continue', 'claude -c', 'claude --resume', 'claude -r', 'claude --session-id x']) {
      expect(resolveClaudeCommand(base, space, resolution({ hasTranscript: true }))).toBe(base)
    }
  })
})

describe('encodeProjectPath', () => {
  it('maps every non-alphanumeric ASCII character to a dash, with no run collapsing', () => {
    expect(encodeProjectPath('/Users/adi/.claude')).toBe('-Users-adi--claude')
  })

  it('encodes a path with a space', () => {
    expect(encodeProjectPath('/Users/adi/My Project')).toBe('-Users-adi-My-Project')
  })

  it('encodes a path with an underscore', () => {
    expect(encodeProjectPath('/Users/adi/my_project')).toBe('-Users-adi-my-project')
  })

  it('does not collapse consecutive separators', () => {
    expect(encodeProjectPath('/Users//adi')).toBe('-Users--adi')
  })
})
