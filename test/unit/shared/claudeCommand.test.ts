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

const stored = resolution({ hasStoredSession: true })
const space = { id: 'wt1', liveSessionID: '<uuid>', settingsPath: '/cfg/hook.json' }
const pinned = "STEWARD_SPACE_ID='wt1' claude --settings '/cfg/hook.json'"

// StewardTests/ClaudeSessionStoreTests.swift:142,158,173,189
describe('resolveClaudeCommand', () => {
  it.each<[string, string, Parameters<typeof resolveClaudeCommand>[1], Resolution, string]>([
    ['bare claude with no stored session and no space', 'claude', null, resolution(), 'claude'],
    ['--continue for a stored session and no space', 'claude', null, stored, 'claude --continue'],
    ['--continue through a wrapper, after the separator it forwards flags with', 'sv claude', null, stored, 'sv claude -- --continue'],
    ['--continue after a separator the wrapped command already has', 'sv claude -- --model opus', null, stored, 'sv claude -- --model opus --continue'],
    // `-r` is `sv --rebuild`. Read as `--resume`, that workspace would never continue.
    ["--continue past a flag before the claude token, which is the wrapper's own", 'sv -r claude', null, stored, 'sv -r claude -- --continue'],
    ['a wrapped command alone when nothing has been launched yet', 'sv claude', null, resolution(), 'sv claude'],
    ['a wrapped command alone in a shared folder, which it cannot pin', 'sv claude', null, resolution({ hasStoredSession: true, sharedCwd: true }), 'sv claude'],
    ['a leading assignment as the environment of claude itself, not a wrapper', 'FOO=1 claude', null, stored, 'FOO=1 claude --continue'],
    ['a wrapped command that already resumes as it is', 'sv claude -- --continue', null, stored, 'sv claude -- --continue'],
    ['a command that names no claude at all as it is', 'sv shell', null, stored, 'sv shell'],
    ['the pinned id resumed when its transcript exists', 'claude', space, resolution({ hasTranscript: true }), `${pinned} --resume '<uuid>'`],
    ['the pinned id started when its transcript is absent', 'claude', space, resolution(), `${pinned} --session-id '<uuid>'`],
    ['a fresh session when the space has no pinned id', 'claude', { ...space, liveSessionID: null }, resolution({ freshSessionID: '<fresh>' }), `${pinned} --session-id '<fresh>'`],
    ['no --settings when the hook install failed', 'claude', { ...space, settingsPath: null }, resolution({ hasTranscript: true }), "STEWARD_SPACE_ID='wt1' claude --resume '<uuid>'"],
    ['a wrapped command unpinned, whatever the space holds', 'mise exec -- claude', space, resolution({ hasTranscript: true }), 'mise exec -- claude'],
    ['--continue after the separator a wrapped command carries', 'mise exec -- claude', null, stored, 'mise exec -- claude --continue'],
    ['a remote line alone, finding no claude token inside its quoted script', "orb -m dev-vm sh -c 'exec claude'", space, resolution({ hasTranscript: true }), "orb -m dev-vm sh -c 'exec claude'"],
    ...['claude --continue', 'claude -c', 'claude --resume', 'claude -r', 'claude --session-id x'].map(
      (base): [string, string, typeof space, Resolution, string] => [`${base} alone, even for a space`, base, space, resolution({ hasTranscript: true }), base],
    ),
  ])('gives %s', (_name, base, given, facts, expected) => {
    expect(resolveClaudeCommand(base, given, facts)).toBe(expected)
  })
})

describe('encodeProjectPath', () => {
  it.each([
    ['every non-alphanumeric ASCII character, with no run collapsing', '/Users/me/.claude', '-Users-me--claude'],
    ['a space', '/Users/me/My Project', '-Users-me-My-Project'],
    ['an underscore', '/Users/me/my_project', '-Users-me-my-project'],
  ])('maps %s to a dash', (_name, path, encoded) => {
    expect(encodeProjectPath(path)).toBe(encoded)
  })
})
