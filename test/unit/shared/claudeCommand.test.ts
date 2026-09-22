import { describe, expect, it } from 'vitest'
import { encodeProjectPath, resolveClaudeCommand, type Resolution } from '../../../src/shared/claudeCommand.ts'

function resolution(overrides: Partial<Resolution> = {}): Resolution {
  return {
    hasTranscript: false,
    hasStoredSession: false,
    sharedCwd: false,
    freshSessionID: 'fresh',
    ...overrides,
  }
}

// StewardTests/ClaudeSessionStoreTests.swift:142,158,173,189, STEWARD_ -> STEWARDX_
describe('resolveClaudeCommand', () => {
  it('returns bare claude when there is no stored session and no space', () => {
    expect(resolveClaudeCommand('claude', null, resolution({ hasStoredSession: false }))).toBe('claude')
  })

  it('appends --continue when a stored session exists and there is no space', () => {
    expect(resolveClaudeCommand('claude', null, resolution({ hasStoredSession: true }))).toBe(
      'claude --continue',
    )
  })

  it('passes --continue through a wrapper, after the separator it forwards flags with', () => {
    expect(resolveClaudeCommand('sv claude', null, resolution({ hasStoredSession: true }))).toBe(
      'sv claude -- --continue',
    )
  })

  it('reuses a separator the wrapped command already has', () => {
    expect(
      resolveClaudeCommand('sv claude -- --model opus', null, resolution({ hasStoredSession: true })),
    ).toBe('sv claude -- --model opus --continue')
  })

  it("reads a flag before the claude token as the wrapper's own, not as a resume flag", () => {
    // `-r` is `sv --rebuild`. Read as `--resume`, it would leave that workspace never continuing.
    expect(resolveClaudeCommand('sv -r claude', null, resolution({ hasStoredSession: true }))).toBe(
      'sv -r claude -- --continue',
    )
  })

  it('leaves a wrapped command alone when nothing has been launched yet', () => {
    expect(resolveClaudeCommand('sv claude', null, resolution({ hasStoredSession: false }))).toBe('sv claude')
  })

  it('leaves a wrapped command alone in a shared folder, which it cannot pin', () => {
    expect(
      resolveClaudeCommand('sv claude', null, resolution({ hasStoredSession: true, sharedCwd: true })),
    ).toBe('sv claude')
  })

  it('reads a leading assignment as the environment of claude itself, not as a wrapper', () => {
    expect(resolveClaudeCommand('FOO=1 claude', null, resolution({ hasStoredSession: true }))).toBe(
      'FOO=1 claude --continue',
    )
  })

  it('returns a wrapped command that already resumes verbatim', () => {
    expect(
      resolveClaudeCommand('sv claude -- --continue', null, resolution({ hasStoredSession: true })),
    ).toBe('sv claude -- --continue')
  })

  it('returns a command that names no claude at all verbatim', () => {
    expect(resolveClaudeCommand('sv shell', null, resolution({ hasStoredSession: true }))).toBe('sv shell')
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

  it('never pins a wrapped command, whatever the space holds', () => {
    const base = 'mise exec -- claude'
    const space = { id: 'wt1', liveSessionID: '<uuid>', settingsPath: '/cfg/hook.json' }
    expect(resolveClaudeCommand(base, space, resolution({ hasTranscript: true }))).toBe(base)
    // The separator it already carries is where the continue goes.
    expect(resolveClaudeCommand(base, null, resolution({ hasStoredSession: true }))).toBe(
      'mise exec -- claude --continue',
    )
  })

  it('finds no claude token inside a quoted script, and so leaves a remote line alone', () => {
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
