import { describe, expect, it } from 'vitest'
import { parseViewerLogin, viewerCommand } from '../../../src/shared/githubViewer.ts'
import type { GhCliOutcome } from '../../../src/shared/githubCliResult.ts'

/** Port of `GitHubViewerReaderTests`. */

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

  it.each([
    ['a blank login', outcome({ stdout: JSON.stringify({ login: '' }) })],
    ['a missing login key', outcome({ stdout: JSON.stringify({ id: 1 }) })],
    ['non-JSON stdout', outcome({ stdout: 'not json' })],
    ['a non-zero exit even with well-formed stdout', outcome({ status: 1, stdout: JSON.stringify({ login: 'adimoldovan' }) })],
  ])('returns null for %s', (_name, result) => {
    expect(parseViewerLogin(result)).toBeNull()
  })
})
