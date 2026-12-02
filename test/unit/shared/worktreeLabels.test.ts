import { describe, expect, it } from 'vitest'
import { worktreeLabels } from '../../../src/shared/worktreeLabels.ts'

describe('worktreeLabels', () => {
  it.each([
    ['one line when branch equals directory', 'happy-otter', 'happy-otter', null],
    ['the directory as the caption when the branch differs', 'fix-login-123', 'fix-login-123', 'happy-otter'],
    ['the directory when the branch is unknown', null, 'happy-otter', null],
  ] as const)('shows %s', (_name, branch, primary, secondary) => {
    expect(worktreeLabels({ branch, directory: 'happy-otter' })).toMatchObject({ primary, secondary })
  })

  it('shows the PR number and title for a PR', () => {
    expect(worktreeLabels({ pullRequestNumber: 116, pullRequestTitle: 'Add PR to worktrees', branch: 'b', directory: 'd' })).toMatchObject({
      pullRequest: '#116',
      pullRequestTitle: 'Add PR to worktrees',
    })
  })

  it.each([
    ['', null],
    ['   ', null],
    ['\n', null],
    ['  Fix the otter\n', 'Fix the otter'],
  ])('trims the PR title and author %j to %j', (raw, cleaned) => {
    const labels = worktreeLabels({ pullRequestNumber: 42, pullRequestTitle: raw, pullRequestAuthor: raw, branch: 'b', directory: 'd' })
    expect(labels).toMatchObject({ pullRequest: '#42', pullRequestTitle: cleaned, pullRequestAuthor: cleaned })
  })

  it('shows the author whether or not the directory caption collapses', () => {
    const labels = (branch: string) => worktreeLabels({ pullRequestNumber: 237, pullRequestAuthor: 'octocat', branch, directory: 'pr-237' })
    expect(labels('add-pr-author')).toMatchObject({ secondary: 'pr-237', pullRequestAuthor: 'octocat' })
    expect(labels('pr-237')).toMatchObject({ secondary: null, pullRequestAuthor: 'octocat' })
  })

  it('ignores a title and an author without a PR number', () => {
    expect(worktreeLabels({ pullRequestTitle: 'Orphan', pullRequestAuthor: 'octocat', branch: 'b', directory: 'd' })).toMatchObject({
      pullRequest: null,
      pullRequestTitle: null,
      pullRequestAuthor: null,
      secondary: 'd',
    })
  })
})
