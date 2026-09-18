import { describe, expect, it } from 'vitest'
import { worktreeLabels } from '../../../src/shared/worktreeLabels.ts'

describe('worktreeLabels', () => {
  it('shows a single line when branch equals directory', () => {
    const labels = worktreeLabels({ branch: 'happy-otter', directory: 'happy-otter' })
    expect(labels.primary).toBe('happy-otter')
    expect(labels.secondary).toBeNull()
  })

  it('shows both when branch differs from directory', () => {
    const labels = worktreeLabels({ branch: 'fix-login-123', directory: 'happy-otter' })
    expect(labels.primary).toBe('fix-login-123')
    expect(labels.secondary).toBe('happy-otter')
  })

  it('falls back to directory when the branch is unknown', () => {
    const labels = worktreeLabels({ branch: null, directory: 'happy-otter' })
    expect(labels.primary).toBe('happy-otter')
    expect(labels.secondary).toBeNull()
  })

  it('has no PR line when there is no PR', () => {
    const labels = worktreeLabels({ branch: 'fix-login-123', directory: 'happy-otter' })
    expect(labels.pullRequest).toBeNull()
    expect(labels.pullRequestTitle).toBeNull()
  })

  it('shows all three lines for a PR with a differing branch and directory', () => {
    const labels = worktreeLabels({
      pullRequestNumber: 116,
      pullRequestTitle: 'Add PR to worktrees',
      branch: 'add-pr-to-worktrees',
      directory: 'pr-116',
    })
    expect(labels.pullRequest).toBe('#116')
    expect(labels.pullRequestTitle).toBe('Add PR to worktrees')
    expect(labels.primary).toBe('add-pr-to-worktrees')
    expect(labels.secondary).toBe('pr-116')
  })

  it('collapses the directory line for a PR when branch equals directory', () => {
    const labels = worktreeLabels({
      pullRequestNumber: 42,
      pullRequestTitle: 'Fix the otter',
      branch: 'happy-otter',
      directory: 'happy-otter',
    })
    expect(labels.pullRequest).toBe('#42')
    expect(labels.primary).toBe('happy-otter')
    expect(labels.secondary).toBeNull()
  })

  it('drops a blank or whitespace-only PR title', () => {
    for (const blank of ['', '   ', '\n']) {
      const labels = worktreeLabels({
        pullRequestNumber: 42,
        pullRequestTitle: blank,
        branch: 'b',
        directory: 'd',
      })
      expect(labels.pullRequest).toBe('#42')
      expect(labels.pullRequestTitle).toBeNull()
    }
  })

  it('trims the PR title', () => {
    const labels = worktreeLabels({
      pullRequestNumber: 42,
      pullRequestTitle: '  Fix the otter\n',
      branch: 'b',
      directory: 'd',
    })
    expect(labels.pullRequestTitle).toBe('Fix the otter')
  })

  it('ignores a title without a PR number', () => {
    const labels = worktreeLabels({ pullRequestTitle: 'Orphan', branch: 'b', directory: 'd' })
    expect(labels.pullRequest).toBeNull()
    expect(labels.pullRequestTitle).toBeNull()
  })

  it('shows the author alongside the directory caption', () => {
    const labels = worktreeLabels({
      pullRequestNumber: 237,
      pullRequestTitle: 'Add the PR author',
      pullRequestAuthor: 'octocat',
      viewerLogin: 'adimoldovan',
      branch: 'add-pr-author',
      directory: 'pr-237',
    })
    expect(labels.secondary).toBe('pr-237')
    expect(labels.pullRequestAuthor).toBe('octocat')
  })

  it('shows the author even when the directory line collapses', () => {
    const labels = worktreeLabels({
      pullRequestNumber: 237,
      pullRequestAuthor: 'octocat',
      viewerLogin: 'adimoldovan',
      branch: 'happy-otter',
      directory: 'happy-otter',
    })
    expect(labels.secondary).toBeNull()
    expect(labels.pullRequestAuthor).toBe('octocat')
  })

  it('drops the author when it is the viewer, case-insensitively', () => {
    for (const login of ['adimoldovan', 'AdiMoldovan']) {
      const labels = worktreeLabels({
        pullRequestNumber: 237,
        pullRequestAuthor: login,
        viewerLogin: 'adimoldovan',
        branch: 'add-pr-author',
        directory: 'pr-237',
      })
      expect(labels.pullRequestAuthor).toBeNull()
      expect(labels.secondary).toBe('pr-237')
    }
  })

  it('withholds the author while the viewer login is unresolved', () => {
    const labels = worktreeLabels({
      pullRequestNumber: 237,
      pullRequestAuthor: 'octocat',
      branch: 'b',
      directory: 'd',
    })
    expect(labels.pullRequestAuthor).toBeNull()
    expect(labels.secondary).toBe('d')
  })

  it('drops a blank author', () => {
    for (const blank of ['', '   ', '\n']) {
      const labels = worktreeLabels({
        pullRequestNumber: 237,
        pullRequestAuthor: blank,
        viewerLogin: 'adimoldovan',
        branch: 'b',
        directory: 'd',
      })
      expect(labels.pullRequestAuthor).toBeNull()
    }
  })

  it('trims the author', () => {
    const labels = worktreeLabels({
      pullRequestNumber: 237,
      pullRequestAuthor: '  octocat\n',
      viewerLogin: 'adimoldovan',
      branch: 'b',
      directory: 'd',
    })
    expect(labels.pullRequestAuthor).toBe('octocat')
  })

  it('ignores an author without a PR number', () => {
    const labels = worktreeLabels({
      pullRequestAuthor: 'octocat',
      viewerLogin: 'adimoldovan',
      branch: 'b',
      directory: 'd',
    })
    expect(labels.pullRequestAuthor).toBeNull()
    expect(labels.secondary).toBe('d')
  })
})
