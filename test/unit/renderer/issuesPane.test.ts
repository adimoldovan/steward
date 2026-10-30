import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  fizzyCardsSource,
  githubIssuesSource,
  issueCountLabel,
  issuesSourceFor,
  IssuesPaneView,
  issueTooltip,
  labelRGB,
  type IssueRowActions,
} from '../../../src/renderer/issuesPane.ts'
import { RemoteListCache } from '../../../src/renderer/remoteListPane.ts'
import type { NewWorktreeSource } from '../../../src/shared/worktreeFlows.ts'
import type { RemoteIssue } from '../../../src/shared/remoteList.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

let bridge: {
  issuesCalls: unknown[][]
  browseCalls: unknown[][]
  opened: string[]
  creates: Array<[string, NewWorktreeSource, string, boolean, boolean]>
  refusal: string | null
  issues: RemoteIssue[]
}

beforeEach(() => {
  bridge = { issuesCalls: [], browseCalls: [], opened: [], creates: [], refusal: null, issues: [] }
  vi.stubGlobal('stewardx', {
    remoteLists: {
      issues: (...args: unknown[]) => {
        bridge.issuesCalls.push(args)
        return Promise.resolve({ status: 'ok', items: bridge.issues })
      },
      issuesBrowseURL: (...args: unknown[]) => {
        bridge.browseCalls.push(args)
        return Promise.resolve(null)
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

function actions(): IssueRowActions & { log: string[] } {
  const log: string[] = []
  return {
    log,
    openURL: (url) => log.push(`open ${url}`),
    copy: (text) => log.push(`copy ${text}`),
    openInWorktree: (name, background) => log.push(`worktree ${name}${background ? ' background' : ''}`),
    implementInWorktree: (name) => log.push(`implement ${name}`),
  }
}

const base = { workspaceID: 'w1', root: ROOT, remote: null }

function issue(overrides: Partial<RemoteIssue> = {}): RemoteIssue {
  return { number: 34, title: 'Crash on launch', url: 'https://github.com/o/r/issues/34', isOpen: true, labels: [], ...overrides }
}

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: 'w1', name: 'repo', path: ROOT, parentID: null, group: null, archivedAt: null, plainWorktree: false,
    claudeCommand: null, remoteCommand: null, ghCommand: null, browserURL: null, workStatus: null, parked: false, autoPullOnActivate: null, issuesEnabled: null, issueSource: null, fizzyBoardID: null, pullRequestsEnabled: null, pullRequestsFilter: null, commands: null,
    ...overrides,
  }
}

describe('the source factories', () => {
  it('GitHub is always configured', () => {
    const source = githubIssuesSource({ ...base, actions: actions() })
    expect(source.fetch).not.toBeNull()
    expect(source.browseURL).not.toBeNull()
    expect(source.presentation.unconfiguredState).toBeNull()
    expect(source.presentation.identity).toBe('github:/tmp/steward-test:gh:')
  })

  it('GitHub identity includes the gh override', () => {
    expect(githubIssuesSource({ ...base, gh: 'ghe', actions: actions() }).presentation.identity).toBe('github:/tmp/steward-test:ghe:')
  })

  it('identity includes the remote prefix, for both sources', () => {
    const remote = 'orb -m dev-vm'
    expect(githubIssuesSource({ ...base, remote, actions: actions() }).presentation.identity).toBe(
      'github:/tmp/steward-test:gh:orb -m dev-vm',
    )
    expect(fizzyCardsSource({ ...base, remote, boardID: 'b1', actions: actions() }).presentation.identity).toBe(
      'fizzy:/tmp/steward-test:b1:orb -m dev-vm',
    )
  })

  it('Fizzy with a board is configured', () => {
    const source = fizzyCardsSource({ ...base, boardID: 'b1', actions: actions() })
    expect(source.fetch).not.toBeNull()
    expect(source.browseURL).not.toBeNull()
    expect(source.presentation.identity).toBe('fizzy:/tmp/steward-test:b1:')
  })

  it('Fizzy without a board is unconfigured', () => {
    const source = fizzyCardsSource({ ...base, boardID: null, actions: actions() })
    expect(source.fetch).toBeNull()
    expect(source.browseURL).toBeNull()
    expect(source.presentation.unconfiguredState).toEqual({
      icon: 'layers-dot',
      title: 'No Fizzy Board',
      message: 'Set a Fizzy board ID in the workspace settings to list its cards here.',
    })
  })

  it('Fizzy with a blank board is unconfigured — the factory collapses it, not the caller', () => {
    const source = fizzyCardsSource({ ...base, boardID: '   ', actions: actions() })
    expect(source.fetch).toBeNull()
    expect(source.browseURL).toBeNull()
    expect(source.presentation.identity).toBe('fizzy:/tmp/steward-test::')
  })

  it("reference uses the source's own ID form", () => {
    expect(githubIssuesSource({ ...base, actions: actions() }).reference(issue({ number: 34 }))).toBe('#34')
    expect(fizzyCardsSource({ ...base, boardID: 'b1', actions: actions() }).reference(issue({ number: 113 }))).toBe('f-113')
  })

  it('Fizzy reference does not depend on the board ID', () => {
    expect(fizzyCardsSource({ ...base, boardID: null, actions: actions() }).reference(issue({ number: 113 }))).toBe('f-113')
  })

  it('carries the GitHub presentation table', () => {
    const source = githubIssuesSource({ ...base, actions: actions() })
    const { countLabel, ...presentation } = source.presentation
    expect(presentation).toEqual({
      icon: 'issues',
      title: 'Issues',
      identity: 'github:/tmp/steward-test:gh:',
      refreshNoun: 'issues',
      browseHelp: 'Open issues on GitHub',
      unavailableTitle: 'Issues Unavailable',
      unavailableIcon: 'report',
      emptyState: { icon: 'pass', title: 'No Open Issues', message: 'This repository has no open issues.' },
      unconfiguredState: null,
    })
    expect(countLabel(100)).toBe('100+')
    expect([source.accessibilityPrefix, source.idPrefix]).toEqual(['github-issue', '#'])
  })

  it('carries the Fizzy presentation table', () => {
    const source = fizzyCardsSource({ ...base, boardID: 'b1', actions: actions() })
    const { countLabel, unconfiguredState: _unconfigured, ...presentation } = source.presentation
    expect(presentation).toEqual({
      icon: 'layers',
      title: 'Cards',
      identity: 'fizzy:/tmp/steward-test:b1:',
      refreshNoun: 'cards',
      browseHelp: 'Open board in Fizzy',
      unavailableTitle: 'Cards Unavailable',
      unavailableIcon: 'report',
      emptyState: { icon: 'pass', title: 'No Open Cards', message: 'This Fizzy board has no open cards.' },
    })
    expect(countLabel(137)).toBe('137')
    expect([source.accessibilityPrefix, source.idPrefix]).toEqual(['fizzy-card', 'f-'])
  })

  it('fetches and resolves the browse link by workspace id alone', async () => {
    const source = githubIssuesSource({ ...base, remote: 'orb -m vm', actions: actions() })
    await source.fetch!()
    await source.browseURL!()
    expect(bridge.issuesCalls).toEqual([['w1']])
    expect(bridge.browseCalls).toEqual([['w1']])
  })

  it('picks the source from the workspace settings', () => {
    expect(issuesSourceFor(workspace(), actions()).presentation.title).toBe('Issues')
    expect(issuesSourceFor(workspace({ issueSource: 'fizzy', fizzyBoardID: 'b1' }), actions()).presentation.identity).toBe(
      'fizzy:/tmp/steward-test:b1:',
    )
    expect(issuesSourceFor(workspace({ issueSource: 'fizzy' }), actions()).fetch).toBeNull()
  })

  it("puts the workspace's resolved gh command in the GitHub identity", () => {
    expect(issuesSourceFor(workspace({ ghCommand: '  ghe ' }), actions()).presentation.identity).toBe('github:/tmp/steward-test:ghe:')
  })
})

describe('the count label', () => {
  it('is exact below the limit and 100+ at or above it', () => {
    expect(issueCountLabel(1)).toBe('1')
    expect(issueCountLabel(99)).toBe('99')
    expect(issueCountLabel(100)).toBe('100+')
    expect(issueCountLabel(137)).toBe('100+')
  })
})

describe('the row', () => {
  it('shows the number and title as one line, a state icon, and a stable test id', () => {
    const row = githubIssuesSource({ ...base, actions: actions() }).row(issue())
    expect(row.dataset.testid).toBe('github-issue-34')
    expect(row.querySelector('.remote-list-row__title')?.textContent).toBe('#34 Crash on launch')
    expect(row.querySelector('.remote-list-row__state')?.className).toContain('codicon-issues')
    expect(row.querySelector('.remote-list-row__labels')).toBeNull()
    expect(fizzyCardsSource({ ...base, boardID: 'b1', actions: actions() }).row(issue({ number: 113 })).dataset.testid).toBe('fizzy-card-113')
  })

  it('marks a closed item with the closed icon', () => {
    const row = githubIssuesSource({ ...base, actions: actions() }).row(issue({ isOpen: false }))
    expect(row.querySelector('.remote-list-row__state')?.className).toContain('codicon-issue-closed')
  })

  it('colours the state icon open or closed', () => {
    const state = (isOpen: boolean): string =>
      githubIssuesSource({ ...base, actions: actions() }).row(issue({ isOpen })).querySelector('.remote-list-row__state')!.className
    expect(state(true)).toContain('remote-list-row__state--open')
    expect(state(true)).not.toContain('remote-list-row__state--closed')
    expect(state(false)).toContain('remote-list-row__state--closed')
    expect(state(false)).not.toContain('remote-list-row__state--open')
  })

  it('draws a chip per label, tinted from its colour or neutral when the colour is not six hex digits', () => {
    const row = githubIssuesSource({ ...base, actions: actions() }).row(
      issue({ labels: [{ name: 'bug', color: 'ff8000' }, { name: 'odd', color: 'fff' }] }),
    )
    const chips = [...row.querySelectorAll<HTMLElement>('.remote-list-chip')]
    expect(chips.map((chip) => chip.textContent)).toEqual(['bug', 'odd'])
    expect(chips[0]!.getAttribute('style')).toContain('rgba(255, 128, 0, 0.22)')
    expect(chips[0]!.getAttribute('style')).toContain('rgba(255, 128, 0, 0.5)')
    expect(chips[1]!.className).toContain('remote-list-chip--neutral')
    expect(chips[1]!.getAttribute('style')).toBeNull()
  })

  it('parses label colours', () => {
    expect(labelRGB('ff8000')).toEqual([255, 128, 0])
    expect(labelRGB('')).toBeNull()
    expect(labelRGB('zzzzzz')).toBeNull()
    expect(labelRGB('ff80001')).toBeNull()
  })

  it('has a tooltip with a colon, and the labels on a second line', () => {
    expect(issueTooltip(issue())).toBe('#34: Crash on launch')
    expect(issueTooltip(issue({ labels: [{ name: 'bug', color: '' }, { name: 'ui', color: '' }] }))).toBe('#34: Crash on launch\nbug, ui')
    expect(githubIssuesSource({ ...base, actions: actions() }).row(issue()).title).toBe('#34: Crash on launch')
  })

  it('opens the item on a single click', () => {
    const rowActions = actions()
    githubIssuesSource({ ...base, actions: rowActions }).row(issue()).click()
    expect(rowActions.log).toEqual(['open https://github.com/o/r/issues/34'])
  })

  function menuFor(source: 'github' | 'fizzy', item: RemoteIssue, rowActions: IssueRowActions): HTMLElement[] {
    const built =
      source === 'github' ? githubIssuesSource({ ...base, actions: rowActions }) : fizzyCardsSource({ ...base, boardID: 'b1', actions: rowActions })
    const row = built.row(item)
    document.body.append(row)
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }))
    return [...document.querySelectorAll<HTMLElement>('.file-tree-menu > *')]
  }

  it('offers the five menu items, grouped by separators', () => {
    const entries = menuFor('github', issue(), actions())
    expect(entries.map((el) => (el.getAttribute('role') === 'separator' ? '---' : el.textContent))).toEqual([
      'Open in Browser',
      '---',
      'Copy URL',
      'Copy ID',
      '---',
      'Open in New Worktree',
      'Open in New Worktree in Background',
      'Implement in New Worktree',
    ])
  })

  it.each([
    ['Open in Browser', 'open https://github.com/o/r/issues/34'],
    ['Copy URL', 'copy https://github.com/o/r/issues/34'],
    ['Copy ID', 'copy #34'],
    ['Open in New Worktree', 'worktree issue-gh-34'],
    ['Open in New Worktree in Background', 'worktree issue-gh-34 background'],
    ['Implement in New Worktree', 'implement issue-gh-34'],
  ])('runs %s', (label, expected) => {
    const rowActions = actions()
    const item = menuFor('github', issue(), rowActions).find((el) => el.textContent === label)!
    item.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(rowActions.log).toEqual([expected])
  })

  it("copies a card's own ID and opens its worktree under the card name", () => {
    const rowActions = actions()
    const card = issue({ number: 113, url: 'https://app.fizzy.do/c/113' })
    menuFor('fizzy', card, rowActions).find((el) => el.textContent === 'Copy ID')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    menuFor('fizzy', card, rowActions)
      .find((el) => el.textContent === 'Open in New Worktree')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(rowActions.log).toEqual(['copy f-113', 'worktree card-fz-113'])
  })
})

describe('IssuesPaneView', () => {
  async function paneWithRow(target: Workspace): Promise<{ pane: IssuesPaneView; refusals: string[] }> {
    const refusals: string[] = []
    const pane = new IssuesPaneView((message) => refusals.push(message), new RemoteListCache())
    document.body.append(pane.el)
    pane.show(target)
    await tick()
    return { pane, refusals }
  }

  it('sends Open in New Worktree to the worktree flows with the fixed name, and nothing else to run', async () => {
    bridge.issues = [issue()]
    const { pane } = await paneWithRow(workspace())
    const row = pane.el.querySelector<HTMLElement>('[data-testid="github-issue-34"]')!
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    ;[...document.querySelectorAll<HTMLElement>('.file-tree-menu__item')]
      .find((el) => el.textContent === 'Open in New Worktree')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(bridge.creates).toEqual([['w1', { kind: 'issue', issue: { worktreeName: 'issue-gh-34' } }, '', false, false]])
    pane.dispose()
  })

  it('sends Implement in New Worktree in the background with the start flag set', async () => {
    bridge.issues = [issue()]
    const { pane } = await paneWithRow(workspace())
    pane.el.querySelector<HTMLElement>('[data-testid="github-issue-34"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    ;[...document.querySelectorAll<HTMLElement>('.file-tree-menu__item')]
      .find((el) => el.textContent === 'Implement in New Worktree')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(bridge.creates).toEqual([['w1', { kind: 'issue', issue: { worktreeName: 'issue-gh-34' } }, '', true, true]])
    pane.dispose()
  })

  it('sends the background item with the background flag set', async () => {
    bridge.issues = [issue()]
    const { pane } = await paneWithRow(workspace())
    pane.el.querySelector<HTMLElement>('[data-testid="github-issue-34"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    ;[...document.querySelectorAll<HTMLElement>('.file-tree-menu__item')]
      .find((el) => el.textContent === 'Open in New Worktree in Background')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(bridge.creates).toEqual([['w1', { kind: 'issue', issue: { worktreeName: 'issue-gh-34' } }, '', true, false]])
    pane.dispose()
  })

  it('hands a refusal to its callback', async () => {
    bridge.issues = [issue()]
    bridge.refusal = "Can't create a worktree: unknown workspace."
    const { pane, refusals } = await paneWithRow(workspace())
    pane.el.querySelector<HTMLElement>('[data-testid="github-issue-34"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    ;[...document.querySelectorAll<HTMLElement>('.file-tree-menu__item')]
      .find((el) => el.textContent === 'Open in New Worktree')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await tick()
    expect(refusals).toEqual(["Can't create a worktree: unknown workspace."])
    pane.dispose()
  })

  it('opens a row through the https-only bridge call', async () => {
    bridge.issues = [issue()]
    const { pane } = await paneWithRow(workspace())
    pane.el.querySelector<HTMLElement>('[data-testid="github-issue-34"]')!.click()
    expect(bridge.opened).toEqual(['https://github.com/o/r/issues/34'])
    pane.dispose()
  })

  it('shows the Fizzy prompt for a workspace with no board, reading nothing', async () => {
    const { pane } = await paneWithRow(workspace({ issueSource: 'fizzy' }))
    expect(pane.el.querySelector('.remote-list__message-title')?.textContent).toBe('No Fizzy Board')
    expect(bridge.issuesCalls).toEqual([])
    pane.dispose()
  })
})
