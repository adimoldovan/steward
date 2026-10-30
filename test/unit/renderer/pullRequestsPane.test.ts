import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  githubPullRequestsSource,
  pullRequestCountLabel,
  PullRequestsPaneView,
  pullRequestTooltip,
  type PullRequestRowActions,
} from '../../../src/renderer/pullRequestsPane.ts'
import { RemoteListCache } from '../../../src/renderer/remoteListPane.ts'
import type { GitHubPullRequest, PullRequestFilter } from '../../../src/shared/githubPullRequest.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import type { NewWorktreeSource, WorktreePullRequest } from '../../../src/shared/worktreeFlows.ts'
import type { PullRequestMap } from '../../../src/shared/worktreePullRequest.ts'

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

let bridge: {
  pullCalls: unknown[][]
  browseCalls: unknown[][]
  opened: string[]
  creates: Array<[string, NewWorktreeSource, string, boolean, boolean]>
  refusal: string | null
  pulls: GitHubPullRequest[]
}

beforeEach(() => {
  bridge = { pullCalls: [], browseCalls: [], opened: [], creates: [], refusal: null, pulls: [] }
  vi.stubGlobal('stewardx', {
    remoteLists: {
      pullRequests: (...args: unknown[]) => {
        bridge.pullCalls.push(args)
        return Promise.resolve({ status: 'ok', items: bridge.pulls })
      },
      pullRequestsBrowseURL: (...args: unknown[]) => {
        bridge.browseCalls.push(args)
        return Promise.resolve('https://github.com/o/r/pulls')
      },
      onRefresh: () => () => {},
    },
    external: { openURL: (url: string) => bridge.opened.push(url) },
    worktrees: {
      create: (parentID: string, source: NewWorktreeSource, folder: string, background: boolean, start: boolean) => {
        bridge.creates.push([parentID, source, folder, background, start])
        return Promise.resolve(bridge.refusal)
      },
    },
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

const ROOT = '/tmp/steward-test'

function actions(): PullRequestRowActions & { log: string[] } {
  const log: string[] = []
  return {
    log,
    openURL: (url) => log.push(`open ${url}`),
    copy: (text) => log.push(`copy ${text}`),
    openInWorktree: (pullRequest: WorktreePullRequest, background: boolean) =>
      log.push(`worktree ${pullRequest.number} ${pullRequest.worktreeName}${background ? ' background' : ''}`),
    reviewInWorktree: (pullRequest: WorktreePullRequest) => log.push(`review ${pullRequest.number} ${pullRequest.worktreeName}`),
  }
}

const base = { workspaceID: 'w1', root: ROOT, remote: null as string | null, filter: 'mine' as PullRequestFilter }

function pull(overrides: Partial<GitHubPullRequest> = {}): GitHubPullRequest {
  return {
    number: 76, title: 'Fix the crash', url: 'https://github.com/o/r/pull/76', author: null, isDraft: false,
    updatedAt: '2026-09-01T00:00:00Z', reviewRequested: false, ...overrides,
  }
}

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: 'w1', name: 'repo', path: ROOT, parentID: null, group: null, archivedAt: null, plainWorktree: false,
    claudeCommand: null, remoteCommand: null, ghCommand: null, browserURL: null, workStatus: null, parked: false, autoPullOnActivate: null, issuesEnabled: null, issueSource: null,
    fizzyBoardID: null, pullRequestsEnabled: null, pullRequestsFilter: null, commands: null,
    ...overrides,
  }
}

describe('GitHubPullRequestsCountLabel', () => {
  it('shows the exact count below the list limit', () => {
    expect(pullRequestCountLabel(1)).toBe('1')
    expect(pullRequestCountLabel(99)).toBe('99')
  })

  it('shows 100+ at the list limit and above it', () => {
    expect(pullRequestCountLabel(100)).toBe('100+')
    expect(pullRequestCountLabel(137)).toBe('100+')
  })
})

describe('the source', () => {
  it('carries the presentation table, with the Mine empty-state message', () => {
    const { countLabel, ...presentation } = githubPullRequestsSource({ ...base, actions: actions() }).presentation
    expect(presentation).toEqual({
      icon: 'git-pull-request',
      title: 'Pull Requests',
      identity: 'github-pulls:/tmp/steward-test:gh::mine',
      refreshNoun: 'pull requests',
      browseHelp: 'Open pull requests on GitHub',
      unavailableTitle: 'Pull Requests Unavailable',
      unavailableIcon: 'report',
      emptyState: {
        icon: 'pass',
        title: 'No Pull Requests',
        message: "You're not involved in any open pull requests on this repository.",
      },
      unconfiguredState: null,
    })
    expect(countLabel(100)).toBe('100+')
  })

  it('says the repository has none for All', () => {
    expect(githubPullRequestsSource({ ...base, filter: 'all', actions: actions() }).presentation.emptyState).toEqual({
      icon: 'pass',
      title: 'No Pull Requests',
      message: 'This repository has no open pull requests.',
    })
  })

  it('makes All and Mine two identities, and includes the gh override and the remote prefix', () => {
    const identity = (args: Partial<typeof base> & { gh?: string }): string =>
      githubPullRequestsSource({ ...base, ...args, actions: actions() }).presentation.identity
    expect(identity({ filter: 'all' })).toBe('github-pulls:/tmp/steward-test:gh::all')
    expect(identity({ filter: 'all' })).not.toBe(identity({ filter: 'mine' }))
    expect(identity({ gh: 'ghe' })).toBe('github-pulls:/tmp/steward-test:ghe::mine')
    expect(identity({ remote: 'orb -m dev-vm' })).toBe('github-pulls:/tmp/steward-test:gh:orb -m dev-vm:mine')
  })

  it('fetches and resolves the browse link by workspace id alone', async () => {
    const source = githubPullRequestsSource({ ...base, filter: 'all', remote: 'orb -m vm', actions: actions() })
    await source.fetch!()
    await source.browseURL!()
    expect(bridge.pullCalls).toEqual([['w1']])
    expect(bridge.browseCalls).toEqual([['w1']])
  })
})

describe('the row', () => {
  const row = (item: GitHubPullRequest, rowActions: PullRequestRowActions = actions()): HTMLElement =>
    githubPullRequestsSource({ ...base, actions: rowActions }).row(item)

  it('shows the number and title as one line, the branch icon, and a stable test id', () => {
    const el = row(pull())
    expect(el.dataset.testid).toBe('github-pr-76')
    expect(el.querySelector('.remote-list-row__title')?.textContent).toBe('#76 Fix the crash')
    expect(el.querySelector('.remote-list-row__state')?.className).toContain('codicon-git-pull-request')
    expect(el.querySelector('.remote-list-row__state')?.className).toContain('remote-list-row__state--open')
  })

  it('dims the icon for a draft without changing its shape', () => {
    const state = row(pull({ isDraft: true })).querySelector('.remote-list-row__state')!
    expect(state.className).toContain('codicon-git-pull-request')
    expect(state.className).toContain('remote-list-row__state--draft')
    expect(state.className).not.toContain('remote-list-row__state--open')
  })

  it('has no second line with no author, no draft and no review request', () => {
    expect(row(pull()).querySelector('.remote-list-row__labels')).toBeNull()
  })

  it.each([
    ['the author alone', { author: { login: 'adi' } }, ['adi']],
    ['a draft alone', { isDraft: true }, ['Draft']],
    ['a review request alone', { reviewRequested: true }, ['Review']],
    ['all three, in order', { author: { login: 'adi' }, isDraft: true, reviewRequested: true }, ['adi', 'Draft', 'Review']],
  ] as const)('builds the second line from %s', (_name, overrides, expected) => {
    const line = row(pull(overrides)).querySelector('.remote-list-row__labels')!
    expect([...line.children].map((child) => child.textContent)).toEqual(expected)
  })

  it('styles the author as text and the two badges with their own tints', () => {
    const line = row(pull({ author: { login: 'adi' }, isDraft: true, reviewRequested: true })).querySelector('.remote-list-row__labels')!
    const [author, draft, review] = [...line.children]
    expect(author!.className).toBe('remote-list-row__author')
    expect(draft!.className).toBe('remote-list-chip remote-list-chip--neutral')
    expect(review!.className).toBe('remote-list-chip remote-list-chip--review')
  })

  it('has a tooltip with a colon, the author and a review request, and no Draft line', () => {
    expect(pullRequestTooltip(pull())).toBe('#76: Fix the crash')
    expect(pullRequestTooltip(pull({ author: { login: 'adi' } }))).toBe('#76: Fix the crash\nby adi')
    expect(pullRequestTooltip(pull({ reviewRequested: true }))).toBe('#76: Fix the crash\nReview requested')
    expect(pullRequestTooltip(pull({ author: { login: 'adi' }, isDraft: true, reviewRequested: true }))).toBe(
      '#76: Fix the crash\nby adi\nReview requested',
    )
    expect(row(pull({ isDraft: true })).title).toBe('#76: Fix the crash')
  })

  it('opens the pull request on a single click', () => {
    const rowActions = actions()
    row(pull(), rowActions).click()
    expect(rowActions.log).toEqual(['open https://github.com/o/r/pull/76'])
  })

  function menuFor(item: GitHubPullRequest, rowActions: PullRequestRowActions): HTMLElement[] {
    const el = row(item, rowActions)
    document.body.append(el)
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }))
    return [...document.querySelectorAll<HTMLElement>('.file-tree-menu > *')]
  }

  it('offers the five menu items, grouped by separators', () => {
    expect(menuFor(pull(), actions()).map((el) => (el.getAttribute('role') === 'separator' ? '---' : el.textContent))).toEqual([
      'Open in Browser',
      '---',
      'Copy URL',
      'Copy ID',
      '---',
      'Open in New Worktree',
      'Open in New Worktree in Background',
      'Review in New Worktree',
    ])
  })

  it.each([
    ['Open in Browser', 'open https://github.com/o/r/pull/76'],
    ['Copy URL', 'copy https://github.com/o/r/pull/76'],
    ['Copy ID', 'copy #76'],
    ['Open in New Worktree', 'worktree 76 pr-76'],
    ['Open in New Worktree in Background', 'worktree 76 pr-76 background'],
    ['Review in New Worktree', 'review 76 pr-76'],
  ])('runs %s', (label, expected) => {
    const rowActions = actions()
    menuFor(pull(), rowActions)
      .find((el) => el.textContent === label)!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(rowActions.log).toEqual([expected])
  })
})

describe('PullRequestsPaneView', () => {
  async function shown(target: Workspace): Promise<{ pane: PullRequestsPaneView; refusals: string[] }> {
    const refusals: string[] = []
    const pane = new PullRequestsPaneView((message) => refusals.push(message), new RemoteListCache())
    document.body.append(pane.el)
    pane.show(target)
    await tick()
    return { pane, refusals }
  }

  function openInNewWorktree(pane: PullRequestsPaneView, label = 'Open in New Worktree'): void {
    pane.el.querySelector<HTMLElement>('[data-testid="github-pr-76"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    ;[...document.querySelectorAll<HTMLElement>('.file-tree-menu__item')]
      .find((el) => el.textContent === label)!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
  }

  it('sends Open in New Worktree to the worktree flows as a pull request named pr-<n>', async () => {
    bridge.pulls = [pull()]
    const { pane } = await shown(workspace())
    openInNewWorktree(pane)
    expect(bridge.creates).toEqual([['w1', { kind: 'pullRequest', pullRequest: { number: 76, worktreeName: 'pr-76' } }, '', false, false]])
    pane.dispose()
  })

  it('sends Review in New Worktree in the background with the start flag set', async () => {
    bridge.pulls = [pull()]
    const { pane } = await shown(workspace())
    pane.el.querySelector<HTMLElement>('[data-testid="github-pr-76"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    ;[...document.querySelectorAll<HTMLElement>('.file-tree-menu__item')]
      .find((el) => el.textContent === 'Review in New Worktree')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(bridge.creates).toEqual([['w1', { kind: 'pullRequest', pullRequest: { number: 76, worktreeName: 'pr-76' } }, '', true, true]])
    pane.dispose()
  })

  it('sends the background item with the background flag set', async () => {
    bridge.pulls = [pull()]
    const { pane } = await shown(workspace())
    openInNewWorktree(pane, 'Open in New Worktree in Background')
    expect(bridge.creates).toEqual([['w1', { kind: 'pullRequest', pullRequest: { number: 76, worktreeName: 'pr-76' } }, '', true, false]])
    pane.dispose()
  })

  it('hands the refusal to its callback', async () => {
    bridge.pulls = [pull()]
    bridge.refusal = "Can't create a worktree: unknown workspace."
    const { pane, refusals } = await shown(workspace())
    openInNewWorktree(pane)
    await tick()
    expect(refusals).toEqual(["Can't create a worktree: unknown workspace."])
    pane.dispose()
  })

  it('opens a row through the https-only bridge call', async () => {
    bridge.pulls = [pull()]
    const { pane } = await shown(workspace())
    pane.el.querySelector<HTMLElement>('[data-testid="github-pr-76"]')!.click()
    expect(bridge.opened).toEqual(['https://github.com/o/r/pull/76'])
    pane.dispose()
  })

  it('shows the count, 100+ once the list reaches the limit', async () => {
    bridge.pulls = Array.from({ length: 100 }, (_, index) => pull({ number: index + 1, url: `https://github.com/o/r/pull/${index + 1}` }))
    const { pane } = await shown(workspace())
    expect(pane.el.querySelector('.remote-list__count')?.textContent).toBe('100+')
    pane.dispose()
  })

  it.each([
    ['all', 'This repository has no open pull requests.'],
    ['mine', "You're not involved in any open pull requests on this repository."],
  ] as const)('reads the filter %s from the workspace for its empty state', async (filter, message) => {
    const { pane } = await shown(workspace({ pullRequestsFilter: filter }))
    expect(pane.el.querySelector('.remote-list__message-title')?.textContent).toBe('No Pull Requests')
    expect(pane.el.querySelector('.remote-list__message-body')?.textContent).toBe(message)
    pane.dispose()
  })

  it('resets on an All to Mine edit under the same id instead of keeping the old list', async () => {
    bridge.pulls = [pull()]
    const { pane } = await shown(workspace({ pullRequestsFilter: 'all' }))
    expect(pane.el.querySelector('[data-testid="github-pr-76"]')).not.toBeNull()
    bridge.pulls = []
    pane.show(workspace({ pullRequestsFilter: 'mine' }))
    expect(pane.el.querySelector('[data-testid="github-pr-76"]')).toBeNull()
    await tick()
    expect(bridge.pullCalls).toEqual([['w1'], ['w1']])
    expect(pane.el.querySelector('.remote-list__message-body')?.textContent).toBe(
      "You're not involved in any open pull requests on this repository.",
    )
    pane.dispose()
  })

  it('resets on a gh command edit under the same id instead of keeping the old list', async () => {
    bridge.pulls = [pull()]
    const { pane } = await shown(workspace())
    expect(pane.el.querySelector('[data-testid="github-pr-76"]')).not.toBeNull()
    bridge.pulls = []
    pane.show(workspace({ ghCommand: 'ghe' }))
    expect(pane.el.querySelector('[data-testid="github-pr-76"]')).toBeNull()
    await tick()
    expect(bridge.pullCalls).toEqual([['w1'], ['w1']])
    pane.dispose()
  })

  it('shows the header browse link to the pulls page', async () => {
    const { pane } = await shown(workspace())
    const browse = pane.el.querySelector<HTMLButtonElement>('.remote-list__browse')!
    expect(browse.title).toBe('Open pull requests on GitHub')
    browse.click()
    expect(bridge.opened).toEqual(['https://github.com/o/r/pulls'])
    pane.dispose()
  })

  it('greys out the pull requests a worktree has and moves them to the end, then follows the map', async () => {
    bridge.pulls = [
      pull({ number: 3, url: 'https://github.com/o/r/pull/3' }),
      pull({ number: 2, url: 'https://github.com/o/r/pull/2' }),
      pull({ number: 1, url: 'https://github.com/o/r/pull/1' }),
    ]
    const listeners = new Set<(map: PullRequestMap) => void>()
    const store = {
      value: { wt: worktreePull(3) } as PullRequestMap,
      subscribe: (listener: (map: PullRequestMap) => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }
    const pane = new PullRequestsPaneView(undefined, new RemoteListCache(), store)
    pane.show(workspace())
    await tick()
    const rows = (): string[] =>
      [...pane.el.querySelectorAll<HTMLElement>('.remote-list-row')].map(
        (row) => `${row.dataset.testid}${row.classList.contains('remote-list-row--muted') ? ' muted' : ''}`,
      )
    expect(rows()).toEqual(['github-pr-2', 'github-pr-1', 'github-pr-3 muted'])
    expect(pane.el.querySelector('[data-testid="github-pr-3"] .remote-list-chip')?.textContent).toBe('Worktree')

    store.value = { wt: worktreePull(1), other: { ...worktreePull(2), url: 'https://github.com/x/y/pull/2' } }
    for (const listener of listeners) listener(store.value)
    expect(rows()).toEqual(['github-pr-3', 'github-pr-2', 'github-pr-1 muted'])
    expect(bridge.pullCalls).toEqual([['w1']])
    pane.dispose()
    expect(listeners.size).toBe(0)
  })
})

function worktreePull(number: number): PullRequestMap[string] {
  return {
    number, title: 't', url: `https://github.com/o/r/pull/${number}`, headRefName: 'b', state: 'OPEN', isDraft: false, author: null,
  }
}
