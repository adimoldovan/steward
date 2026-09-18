import { describe, expect, it } from 'vitest'
import { parseViewerLogin, viewerCommand } from '../../../src/shared/githubViewer.ts'
import type { GhCliOutcome } from '../../../src/shared/githubCliResult.ts'

/** Port of `GitHubViewerReaderTests` (survey §4, §8). */

function outcome(overrides: Partial<GhCliOutcome> = {}): GhCliOutcome {
  return { status: 0, stdout: '', stderr: '', timedOut: false, ...overrides }
}

describe('viewerCommand', () => {
  it('is exactly `gh api user`, no --json and no --jq', () => {
    expect(viewerCommand()).toBe('gh api user')
  })

  // The tool token is a bare word, never quoted — quoting it would defeat alias resolution.
  it('swaps in an overridden gh token as a bare word', () => {
    expect(viewerCommand('ghe')).toBe('ghe api user')
  })
})

describe('parseViewerLogin', () => {
  it('reads login out of a full gh api user object, ignoring every other key', () => {
    const stdout = JSON.stringify({ login: 'adimoldovan', id: 1, name: 'Adi', avatar_url: 'https://x' })
    expect(parseViewerLogin(outcome({ stdout }))).toBe('adimoldovan')
  })

  it('falls back to a brace-sliced parse when rc-file chatter precedes the JSON', () => {
    const stdout = `Last login: Mon\n${JSON.stringify({ login: 'adimoldovan' })}`
    expect(parseViewerLogin(outcome({ stdout }))).toBe('adimoldovan')
  })

  it('treats a blank login as a failure, not a match', () => {
    expect(parseViewerLogin(outcome({ stdout: JSON.stringify({ login: '' }) }))).toBeNull()
  })

  it('returns null for a missing login key', () => {
    expect(parseViewerLogin(outcome({ stdout: JSON.stringify({ id: 1 }) }))).toBeNull()
  })

  it('returns null for non-JSON stdout', () => {
    expect(parseViewerLogin(outcome({ stdout: 'not json' }))).toBeNull()
  })

  it('returns null for empty stdout', () => {
    expect(parseViewerLogin(outcome({ stdout: '' }))).toBeNull()
  })

  // Every failure mode collapses to null with no distinct message (survey §4) — pin all four causes.
  it('returns null on a launch failure', () => {
    expect(parseViewerLogin(outcome({ status: null, timedOut: false }))).toBeNull()
  })

  it('returns null on a timeout', () => {
    expect(parseViewerLogin(outcome({ status: null, timedOut: true }))).toBeNull()
  })

  it('returns null on a non-zero exit even with well-formed stdout', () => {
    const stdout = JSON.stringify({ login: 'adimoldovan' })
    expect(parseViewerLogin(outcome({ status: 1, stdout }))).toBeNull()
  })
})
