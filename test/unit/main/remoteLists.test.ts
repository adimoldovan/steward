import { describe, expect, it } from 'vitest'
import { wireRemoteLists } from '../../../src/main/remoteLists.ts'
import { httpsURL } from '../../../src/main/worktreePullRequestActions.ts'
import type { FizzyReadResult } from '../../../src/shared/fizzyCard.ts'
import type { GithubReadResult } from '../../../src/shared/githubCliResult.ts'
import type { GitHubIssue } from '../../../src/shared/githubIssue.ts'
import type { GitHubPullRequest } from '../../../src/shared/githubPullRequest.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'

function workspace(overrides: Partial<Workspace> & { id: string }): Workspace {
  return {
    name: overrides.id, path: `~/code/${overrides.id}`, parentID: null, group: null, archivedAt: null, plainWorktree: false,
    claudeCommand: null, remoteCommand: null, ghCommand: null, browserURL: null, workStatus: null, parked: false, autoPullOnActivate: null, issuesEnabled: null, issueSource: null, fizzyBoardID: null, pullRequestsEnabled: null, pullRequestsFilter: null, commands: null, ...overrides,
  }
}

const PULL: GitHubPullRequest = {
  number: 76, title: 'Fix it', url: 'https://github.com/o/r/pull/76', author: { login: 'adi' }, isDraft: true, updatedAt: '2026-09-01T00:00:00Z', reviewRequested: true,
}

const ISSUE: GitHubIssue = { number: 34, title: 'Crash', state: 'OPEN', url: 'https://github.com/o/r/issues/34', labels: [{ name: 'bug', color: 'ff0000' }] }

function wired(list: readonly Workspace[] | null) {
  const calls: string[] = []
  const opened: string[] = []
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const listeners = new Map<string, (...args: unknown[]) => void>()
  const answers = {
    issues: { status: 'ok', value: [ISSUE] } as GithubReadResult<readonly GitHubIssue[]>,
    cards: { status: 'ok', cards: [{ number: 113, title: 'Card', closed: false, url: 'https://app.fizzy.do/c/113' }, { number: 9, title: 'Done', closed: true, url: 'https://app.fizzy.do/c/9' }] } as FizzyReadResult,
    repo: 'https://github.com/o/r' as string | null,
    pulls: { status: 'ok', value: [PULL] } as GithubReadResult<readonly GitHubPullRequest[]>,
  }
  wireRemoteLists({
    readWorkspaces: async () => list,
    home: '/Users/me',
    readGitHubIssues: async (cwd, gh, remote) => {
      calls.push(`issues ${cwd} ${gh} ${remote}`)
      return answers.issues
    },
    readGitHubPullRequests: async (cwd, filter, gh, remote) => {
      calls.push(`pulls ${cwd} ${filter} ${gh} ${remote}`)
      return answers.pulls
    },
    searchGitHubPullRequests: async (cwd, query, gh, remote) => {
      calls.push(`search ${cwd} ${query} ${gh} ${remote}`)
      return answers.pulls
    },
    readFizzyCards: async (board, cwd, remote) => {
      calls.push(`cards ${board} ${cwd} ${remote}`)
      return answers.cards
    },
    readFizzyBoardURL: async (board, cwd, remote) => {
      calls.push(`board ${board} ${cwd} ${remote}`)
      return 'https://app.fizzy.do/boards/b1'
    },
    repoURL: async (cwd) => {
      calls.push(`repo ${cwd}`)
      return answers.repo
    },
    openExternal: async (url) => {
      opened.push(url)
    },
    handle: (channel, handler) => handlers.set(channel, handler),
    on: (channel, listener) => listeners.set(channel, listener),
  })
  return { calls, opened, answers, handlers, listeners }
}

describe('remoteLists:issues', () => {
  it('reads GitHub issues in the configured workspace, its path expanded and its remote prefix passed on', async () => {
    const { calls, handlers } = wired([workspace({ id: 'w1', remoteCommand: 'orb -m dev-vm' })])
    const read = await handlers.get('remoteLists:issues')!('w1')
    expect(calls).toEqual(['issues /Users/me/code/w1 gh orb -m dev-vm'])
    expect(read).toEqual({
      status: 'ok',
      items: [{ number: 34, title: 'Crash', url: 'https://github.com/o/r/issues/34', isOpen: true, labels: [{ name: 'bug', color: 'ff0000' }] }],
    })
  })

  it('reads the Fizzy board from the config, keeps only open cards, and gives them no labels', async () => {
    const { calls, handlers } = wired([workspace({ id: 'w1', issueSource: 'fizzy', fizzyBoardID: 'b1' })])
    const read = await handlers.get('remoteLists:issues')!('w1')
    expect(calls).toEqual(['cards b1 /Users/me/code/w1 null'])
    expect(read).toEqual({ status: 'ok', items: [{ number: 113, title: 'Card', url: 'https://app.fizzy.do/c/113', isOpen: true, labels: [] }] })
  })

  it('passes the remote prefix to the cards reader', async () => {
    const { calls, handlers } = wired([workspace({ id: 'w1', issueSource: 'fizzy', fizzyBoardID: 'b1', remoteCommand: 'orb -m dev-vm' })])
    await handlers.get('remoteLists:issues')!('w1')
    expect(calls).toEqual(['cards b1 /Users/me/code/w1 orb -m dev-vm'])
  })

  it("shows Fizzy's own error message as unavailable", async () => {
    const { answers, handlers } = wired([workspace({ id: 'w1', issueSource: 'fizzy', fizzyBoardID: 'b1' })])
    answers.cards = { status: 'apiError', message: 'board not found' }
    expect(await handlers.get('remoteLists:issues')!('w1')).toEqual({ status: 'unavailable', message: 'board not found' })
  })

  it('passes a GitHub failure through unchanged', async () => {
    const { answers, handlers } = wired([workspace({ id: 'w1' })])
    answers.issues = { status: 'unavailable', message: "Couldn't run gh. Is the GitHub CLI installed?" }
    expect(await handlers.get('remoteLists:issues')!('w1')).toEqual({ status: 'unavailable', message: "Couldn't run gh. Is the GitHub CLI installed?" })
  })

  it('runs nothing for a Fizzy workspace with no board', async () => {
    const { calls, handlers } = wired([workspace({ id: 'w1', issueSource: 'fizzy' })])
    const read = (await handlers.get('remoteLists:issues')!('w1')) as { status: string }
    expect(read.status).toBe('unavailable')
    expect(calls).toEqual([])
  })

  it('runs nothing for an unknown id, a non-string id, or an unreadable config', async () => {
    for (const [list, id] of [[[workspace({ id: 'w1' })], 'ghost'], [[workspace({ id: 'w1' })], { path: '/etc' }], [null, 'w1']] as const) {
      const { calls, handlers } = wired(list)
      const read = (await handlers.get('remoteLists:issues')!(id)) as { status: string }
      expect(read.status).toBe('unavailable')
      expect(calls).toEqual([])
    }
  })

  it('ignores every argument after the id — a path or command sent alongside it is never used', async () => {
    const { calls, handlers } = wired([workspace({ id: 'w1' })])
    await handlers.get('remoteLists:issues')!('w1', '/etc', 'touch pwned')
    expect(calls).toEqual(['issues /Users/me/code/w1 gh null'])
  })
})

describe("the workspace's gh command", () => {
  it('reaches the issues read, the pull requests read and the search, resolved', async () => {
    const { calls, handlers } = wired([workspace({ id: 'w1', ghCommand: '  ghe  ' })])
    await handlers.get('remoteLists:issues')!('w1')
    await handlers.get('remoteLists:pullRequests')!('w1')
    await handlers.get('remoteLists:searchPullRequests')!('w1', 'q')
    expect(calls).toEqual([
      'issues /Users/me/code/w1 ghe null',
      'pulls /Users/me/code/w1 mine ghe null',
      'search /Users/me/code/w1 q ghe null',
    ])
  })
})

describe('remoteLists:issuesBrowseURL', () => {
  it("is the repo's /issues page for GitHub, read from the workspace path", async () => {
    const { calls, handlers } = wired([workspace({ id: 'w1', remoteCommand: 'orb -m dev-vm' })])
    expect(await handlers.get('remoteLists:issuesBrowseURL')!('w1')).toBe('https://github.com/o/r/issues')
    expect(calls).toEqual(['repo /Users/me/code/w1'])
  })

  it('is null when the repo has no GitHub remote', async () => {
    const { answers, handlers } = wired([workspace({ id: 'w1' })])
    answers.repo = null
    expect(await handlers.get('remoteLists:issuesBrowseURL')!('w1')).toBeNull()
  })

  it("is the board's own URL for Fizzy, through the remote prefix", async () => {
    const { calls, handlers } = wired([workspace({ id: 'w1', issueSource: 'fizzy', fizzyBoardID: 'b1', remoteCommand: 'orb -m dev-vm' })])
    expect(await handlers.get('remoteLists:issuesBrowseURL')!('w1')).toBe('https://app.fizzy.do/boards/b1')
    expect(calls).toEqual(['board b1 /Users/me/code/w1 orb -m dev-vm'])
  })

  it('is null, running nothing, for Fizzy with no board or an unknown id', async () => {
    const { calls, handlers } = wired([workspace({ id: 'w1', issueSource: 'fizzy' })])
    expect(await handlers.get('remoteLists:issuesBrowseURL')!('w1')).toBeNull()
    expect(await handlers.get('remoteLists:issuesBrowseURL')!('ghost')).toBeNull()
    expect(calls).toEqual([])
  })
})

describe('remoteLists:pullRequests', () => {
  it('reads with the filter, path and remote prefix from the config, and passes the rows through', async () => {
    const { calls, handlers } = wired([workspace({ id: 'w1', pullRequestsFilter: 'all', remoteCommand: 'orb -m dev-vm' })])
    expect(await handlers.get('remoteLists:pullRequests')!('w1')).toEqual({ status: 'ok', items: [PULL] })
    expect(calls).toEqual(['pulls /Users/me/code/w1 all gh orb -m dev-vm'])
  })

  it('resolves an absent filter to Mine', async () => {
    const { calls, handlers } = wired([workspace({ id: 'w1' })])
    await handlers.get('remoteLists:pullRequests')!('w1')
    expect(calls).toEqual(['pulls /Users/me/code/w1 mine gh null'])
  })

  it('passes a failure through unchanged', async () => {
    const { answers, handlers } = wired([workspace({ id: 'w1' })])
    answers.pulls = { status: 'unavailable', message: 'no git remotes found' }
    expect(await handlers.get('remoteLists:pullRequests')!('w1')).toEqual({ status: 'unavailable', message: 'no git remotes found' })
  })

  it('runs nothing for an unknown id, a non-string id, or an unreadable config', async () => {
    for (const [list, id] of [[[workspace({ id: 'w1' })], 'ghost'], [[workspace({ id: 'w1' })], { path: '/etc' }], [null, 'w1']] as const) {
      const { calls, handlers } = wired(list)
      const read = (await handlers.get('remoteLists:pullRequests')!(id)) as { status: string }
      expect(read.status).toBe('unavailable')
      expect(calls).toEqual([])
    }
  })

  it('ignores every argument after the id — a filter, path or command sent alongside it is never used', async () => {
    const { calls, handlers } = wired([workspace({ id: 'w1', pullRequestsFilter: 'mine' })])
    await handlers.get('remoteLists:pullRequests')!('w1', 'all', '/etc', 'touch pwned')
    expect(calls).toEqual(['pulls /Users/me/code/w1 mine gh null'])
  })
})

describe('remoteLists:searchPullRequests', () => {
  it('searches with the query as sent, in the workspace path, through its remote prefix', async () => {
    const { calls, handlers } = wired([workspace({ id: 'w1', pullRequestsFilter: 'mine', remoteCommand: 'orb -m dev-vm' })])
    expect(await handlers.get('remoteLists:searchPullRequests')!('w1', 'fix login')).toEqual({ status: 'ok', items: [PULL] })
    expect(calls).toEqual(['search /Users/me/code/w1 fix login gh orb -m dev-vm'])
  })

  it('passes a failure through unchanged', async () => {
    const { answers, handlers } = wired([workspace({ id: 'w1' })])
    answers.pulls = { status: 'unavailable', message: 'API rate limit exceeded' }
    expect(await handlers.get('remoteLists:searchPullRequests')!('w1', 'x')).toEqual({ status: 'unavailable', message: 'API rate limit exceeded' })
  })

  it('runs nothing for an unknown id, a non-string id, or an unreadable config', async () => {
    for (const [list, id] of [[[workspace({ id: 'w1' })], 'ghost'], [[workspace({ id: 'w1' })], { path: '/etc' }], [null, 'w1']] as const) {
      const { calls, handlers } = wired(list)
      const read = (await handlers.get('remoteLists:searchPullRequests')!(id, 'x')) as { status: string }
      expect(read.status).toBe('unavailable')
      expect(calls).toEqual([])
    }
  })

  it('runs nothing for a blank or non-string query', async () => {
    for (const query of ['', '   ', undefined, 42, { q: 'x' }]) {
      const { calls, handlers } = wired([workspace({ id: 'w1' })])
      expect(await handlers.get('remoteLists:searchPullRequests')!('w1', query)).toEqual({ status: 'ok', items: [] })
      expect(calls).toEqual([])
    }
  })
})

describe('remoteLists:pullRequestsBrowseURL', () => {
  it("is the repo's /pulls page, read Mac-side from the workspace path", async () => {
    const { calls, handlers } = wired([workspace({ id: 'w1', remoteCommand: 'orb -m dev-vm' })])
    expect(await handlers.get('remoteLists:pullRequestsBrowseURL')!('w1')).toBe('https://github.com/o/r/pulls')
    expect(calls).toEqual(['repo /Users/me/code/w1'])
  })

  it('is null, reading nothing, for a repo with no GitHub remote or an unknown id', async () => {
    const { answers, calls, handlers } = wired([workspace({ id: 'w1' })])
    expect(await handlers.get('remoteLists:pullRequestsBrowseURL')!('ghost')).toBeNull()
    expect(calls).toEqual([])
    answers.repo = null
    expect(await handlers.get('remoteLists:pullRequestsBrowseURL')!('w1')).toBeNull()
  })
})

describe('external:openURL', () => {
  it('opens an https URL', () => {
    const { listeners, opened } = wired([])
    listeners.get('external:openURL')!('https://github.com/o/r/issues/34')
    expect(opened).toEqual(['https://github.com/o/r/issues/34'])
  })

  it('opens nothing for http:, file:, javascript:, a malformed URL or a non-string', () => {
    const { listeners, opened } = wired([])
    for (const url of ['http://github.com/o/r', 'file:///etc/passwd', 'javascript:alert(1)', 'not a url', 42]) {
      listeners.get('external:openURL')!(url)
    }
    expect(opened).toEqual([])
  })

  it('shares its gate with the pull request opener', () => {
    expect(httpsURL('https://x/1')).toBe('https://x/1')
    expect(httpsURL('HTTP://x/1')).toBeNull()
  })
})

describe('external:openPreviewLink', () => {
  it('opens http:, https: and mailto: links', () => {
    const { listeners, opened } = wired([])
    for (const url of ['http://example.com/a', 'https://example.com/b', 'mailto:me@example.com']) {
      listeners.get('external:openPreviewLink')!(url)
    }
    expect(opened).toEqual(['http://example.com/a', 'https://example.com/b', 'mailto:me@example.com'])
  })

  it('opens nothing for file:, javascript:, data:, the preview scheme, a malformed URL or a non-string', () => {
    const { listeners, opened } = wired([])
    const refused = ['file:///etc/hosts', 'javascript:alert(1)', 'data:text/html,x', 'stewardx-markdown://local/w/a.md', 'ftp://example.com', 'not a url', 42]
    for (const url of refused) listeners.get('external:openPreviewLink')!(url)
    expect(opened).toEqual([])
  })

  it('leaves the pane links gate at https: only', () => {
    const { listeners, opened } = wired([])
    listeners.get('external:openURL')!('mailto:me@example.com')
    listeners.get('external:openURL')!('http://example.com')
    expect(opened).toEqual([])
  })
})
