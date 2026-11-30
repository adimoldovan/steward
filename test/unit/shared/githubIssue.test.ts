import { describe, expect, it } from 'vitest'
import {
  decodeGitHubIssue,
  decodeGitHubIssuesResult,
  isIssueOpen,
  issuesCommand,
  type GitHubIssue,
} from '../../../src/shared/githubIssue.ts'
import type { GhCliOutcome } from '../../../src/shared/githubCliResult.ts'

/** Port of `GitHubIssuesParserTests` and `GitHubIssueTests`. */

function outcome(overrides: Partial<GhCliOutcome> = {}): GhCliOutcome {
  return { status: 0, stdout: '', stderr: '', timedOut: false, ...overrides }
}

const TIMEOUT_MS = 30_000

const GOOD_ISSUE = { number: 80, title: 'Fix the thing', state: 'OPEN', url: 'https://github.com/a/b/issues/80', labels: [] }

describe('issuesCommand', () => {
  it('is the exact command line with the verbatim --json field list', () => {
    expect(issuesCommand()).toBe('gh issue list --json number,title,state,url,labels --state open --limit 100')
  })

  it('is a prefix replacement, not an append, for an overridden gh token', () => {
    const command = issuesCommand('ghe')
    expect(command.startsWith('ghe issue list')).toBe(true)
    expect(command).not.toContain('gh issue list')
  })
})

describe('isIssueOpen', () => {
  it.each(['OPEN', 'open'])('treats %s as open, case-insensitively', (state) => {
    expect(isIssueOpen({ ...GOOD_ISSUE, state } as GitHubIssue)).toBe(true)
  })

  it('treats CLOSED as closed', () => {
    expect(isIssueOpen({ ...GOOD_ISSUE, state: 'CLOSED' } as GitHubIssue)).toBe(false)
  })
})

describe('decodeGitHubIssue', () => {
  it('decodes every field of a well-formed element, with a label', () => {
    const raw = { number: 80, title: 'Fix', state: 'OPEN', url: 'https://x/80', labels: [{ name: 'bug', color: 'ff0000', id: 1, description: 'x' }] }
    expect(decodeGitHubIssue(raw)).toEqual({
      number: 80,
      title: 'Fix',
      state: 'OPEN',
      url: 'https://x/80',
      labels: [{ name: 'bug', color: 'ff0000' }],
    })
  })

  it.each([
    ['an element with an empty url', { ...GOOD_ISSUE, url: '' }],
    ['an element missing a required key', { ...GOOD_ISSUE, state: undefined }],
    ['an element whose labels key is absent', { ...GOOD_ISSUE, labels: undefined }],
    ['an element with a malformed label (missing color)', { ...GOOD_ISSUE, labels: [{ name: 'bug' }] }],
    ['a top-level element that is not an object', 'not an object'],
    ['a null top-level element', null],
  ])('drops %s', (_name, raw) => {
    expect(decodeGitHubIssue(raw)).toBeNull()
  })
})

describe('decodeGitHubIssuesResult', () => {
  it('decodes a well-formed array', () => {
    const stdout = JSON.stringify([GOOD_ISSUE])
    expect(decodeGitHubIssuesResult(outcome({ stdout }), TIMEOUT_MS)).toEqual({ status: 'ok', value: [GOOD_ISSUE] })
  })

  it('decodes an empty array as a genuine empty result, not an error', () => {
    expect(decodeGitHubIssuesResult(outcome({ stdout: '[]' }), TIMEOUT_MS)).toEqual({ status: 'ok', value: [] })
  })

  // Constraint 8: a poisoned element (bad url) is dropped, the good one survives.
  it('drops one poisoned element and keeps the rest of the list', () => {
    const stdout = JSON.stringify([GOOD_ISSUE, { ...GOOD_ISSUE, number: 81, url: '' }])
    expect(decodeGitHubIssuesResult(outcome({ stdout }), TIMEOUT_MS)).toEqual({ status: 'ok', value: [GOOD_ISSUE] })
  })

  // A non-empty array where every element fails to decode reports unavailable, so a schema
  // change can't read as "no open issues".
  it('reports unavailable, not an empty list, when every element is poisoned', () => {
    const stdout = JSON.stringify([{ ...GOOD_ISSUE, url: '' }])
    expect(decodeGitHubIssuesResult(outcome({ stdout }), TIMEOUT_MS)).toEqual({
      status: 'unavailable',
      message: "Couldn't read the issues gh returned.",
    })
  })

  // Sequential-branch guards: each fixture must trip only the branch it's named for.
  it('launch failure: status null, not timed out', () => {
    expect(decodeGitHubIssuesResult(outcome({ status: null, timedOut: false }), TIMEOUT_MS)).toEqual({
      status: 'unavailable',
      message: "Couldn't run gh. Is the GitHub CLI installed?",
    })
  })

  it('timeout: status null, timed out, interpolating the timeout constant', () => {
    expect(decodeGitHubIssuesResult(outcome({ status: null, timedOut: true }), TIMEOUT_MS)).toEqual({
      status: 'unavailable',
      message: "gh didn't respond within 30 seconds.",
    })
    expect(decodeGitHubIssuesResult(outcome({ status: null, timedOut: true }), 5_000)).toEqual({
      status: 'unavailable',
      message: "gh didn't respond within 5 seconds.",
    })
  })

  it('non-zero exit with a readable stderr first line uses that line verbatim, trimmed', () => {
    expect(decodeGitHubIssuesResult(outcome({ status: 1, stderr: '  not logged in to any hosts\nmore noise\n' }), TIMEOUT_MS)).toEqual({
      status: 'unavailable',
      message: 'not logged in to any hosts',
    })
  })

  it('non-zero exit with silent stderr uses the fixed silent message', () => {
    expect(decodeGitHubIssuesResult(outcome({ status: 1, stderr: '\n  \n' }), TIMEOUT_MS)).toEqual({
      status: 'unavailable',
      message: 'No GitHub issues available for this workspace.',
    })
  })

  it('exit 0 but unparseable stdout uses the read-failure message', () => {
    expect(decodeGitHubIssuesResult(outcome({ status: 0, stdout: 'not json' }), TIMEOUT_MS)).toEqual({
      status: 'unavailable',
      message: "Couldn't read the issues gh returned.",
    })
  })

  it('falls back to a bracket-sliced parse when rc-file chatter precedes the array', () => {
    const stdout = `Last login: Mon\n${JSON.stringify([GOOD_ISSUE])}`
    expect(decodeGitHubIssuesResult(outcome({ stdout }), TIMEOUT_MS)).toEqual({ status: 'ok', value: [GOOD_ISSUE] })
  })
})
