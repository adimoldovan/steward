import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  fizzyCardsSource,
  githubIssuesSource,
  issuesSourceFor,
  IssuesPaneView,
  issueTooltip,
  labelRGB,
  type IssueRowActions,
} from '../../../src/renderer/issuesPane.ts'
import { RemoteListCache } from '../../../src/renderer/remoteListPane.ts'
import { getByRole, getByText, queryByRole } from '../helpers/query.ts'
import type { NewWorktreeSource } from '../../../src/shared/worktreeFlows.ts'
import type { RemoteIssue } from '../../../src/shared/remoteList.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import { workspace as makeWorkspace } from '../helpers/workspace.ts'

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
  vi.stubGlobal('steward', {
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
  return makeWorkspace({ id: 'w1', name: 'repo', path: ROOT, ...overrides })
}

describe('the source factories', () => {
  // The identity keys the list cache, so anything that changes what a read returns must change it.
  it('keys each source by the root, the remote, the gh command and the board', () => {
    const identity = (target: Partial<Workspace>): string => issuesSourceFor(workspace(target), actions()).presentation.identity
    const remoteCommand = 'orb -m dev-vm'
    const identities = [
      identity({}),
      identity({ remoteCommand }),
      identity({ ghCommand: '  ghe ' }),
      identity({ issueSource: 'fizzy', fizzyBoardID: 'b1' }),
      identity({ issueSource: 'fizzy', fizzyBoardID: 'b2' }),
      identity({ issueSource: 'fizzy', fizzyBoardID: 'b1', remoteCommand }),
      identity({ issueSource: 'fizzy', fizzyBoardID: '' }),
    ]
    expect(new Set(identities).size).toBe(identities.length)
    expect(identity({ path: '/elsewhere' })).not.toBe(identities[0])
  })

  it.each([null, '', '   '])('leaves a Fizzy source with board %j unconfigured, so it reads nothing', (boardID) => {
    const source = fizzyCardsSource({ ...base, boardID, actions: actions() })
    expect(source.fetch).toBeNull()
    expect(source.browseURL).toBeNull()
    expect(fizzyCardsSource({ ...base, boardID: 'b1', actions: actions() }).fetch).not.toBeNull()
  })

  it("reference uses the source's own ID form", () => {
    expect(githubIssuesSource({ ...base, actions: actions() }).reference(issue({ number: 34 }))).toBe('#34')
    expect(fizzyCardsSource({ ...base, boardID: 'b1', actions: actions() }).reference(issue({ number: 113 }))).toBe('f-113')
  })

  it('caps the GitHub count at the list limit and leaves the Fizzy count exact', () => {
    expect(githubIssuesSource({ ...base, actions: actions() }).presentation.countLabel(137)).toBe('100+')
    expect(fizzyCardsSource({ ...base, boardID: 'b1', actions: actions() }).presentation.countLabel(137)).toBe('137')
  })

  it('fetches and resolves the browse link by workspace id alone', async () => {
    const source = githubIssuesSource({ ...base, remote: 'orb -m vm', actions: actions() })
    await source.fetch!()
    await source.browseURL!()
    expect(bridge.issuesCalls).toEqual([['w1']])
    expect(bridge.browseCalls).toEqual([['w1']])
  })

})

describe('the row', () => {
  it('shows the number and title as one line, a state icon, and a stable test id', () => {
    const row = githubIssuesSource({ ...base, actions: actions() }).row(issue())
    expect(row.dataset.testid).toBe('github-issue-34')
    getByText(row, '#34 Crash on launch')
    expect(getByRole(row, 'img').className).toContain('codicon-issues')
    expect(queryByRole(row, 'group')).toBeNull()
    expect(fizzyCardsSource({ ...base, boardID: 'b1', actions: actions() }).row(issue({ number: 113 })).dataset.testid).toBe('fizzy-card-113')
  })

  it('draws a closed item with the closed icon and colour', () => {
    const state = getByRole(githubIssuesSource({ ...base, actions: actions() }).row(issue({ isOpen: false })), 'img').className
    expect(state).toContain('codicon-issue-closed')
    expect(state).toContain('remote-list-row__state--closed')
    expect(state).not.toContain('remote-list-row__state--open')
  })

  it('draws a chip per label, tinted from its colour or neutral when the colour is not six hex digits', () => {
    const row = githubIssuesSource({ ...base, actions: actions() }).row(
      issue({ labels: [{ name: 'bug', color: 'ff8000' }, { name: 'odd', color: 'fff' }] }),
    )
    const chips = [...getByRole(row, 'group').children] as HTMLElement[]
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

  function menuFor(source: 'github' | 'fizzy', item: RemoteIssue, rowActions: IssueRowActions): HTMLElement[] {
    const built =
      source === 'github' ? githubIssuesSource({ ...base, actions: rowActions }) : fizzyCardsSource({ ...base, boardID: 'b1', actions: rowActions })
    const row = built.row(item)
    document.body.append(row)
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }))
    return [...getByRole(document.body, 'menu').children] as HTMLElement[]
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

  it('runs Implement from the row button, without the click also opening the issue', () => {
    const rowActions = actions()
    const row = githubIssuesSource({ ...base, actions: rowActions }).row(issue())
    document.body.append(row)
    const button = getByRole(row, 'button', { name: 'Implement' })
    expect(button.getAttribute('title')).toBe('Implement in New Worktree')
    button.click()
    expect(rowActions.log).toEqual(['implement issue-gh-34'])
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

  it.each([
    ['Open in New Worktree', false, false],
    ['Implement in New Worktree', true, true],
    ['Open in New Worktree in Background', true, false],
  ])('sends %s to the worktree flows with the fixed name: background %s, start %s', async (label, background, start) => {
    bridge.issues = [issue()]
    const { pane } = await paneWithRow(workspace())
    pane.el.querySelector<HTMLElement>('[data-testid="github-issue-34"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    getByRole(document.body, 'menuitem', { name: label }).dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(bridge.creates).toEqual([['w1', { kind: 'issue', issue: { worktreeName: 'issue-gh-34' } }, '', background, start]])
    pane.dispose()
  })

  it('hands a refusal to its callback', async () => {
    bridge.issues = [issue()]
    bridge.refusal = "Can't create a worktree: unknown workspace."
    const { pane, refusals } = await paneWithRow(workspace())
    pane.el.querySelector<HTMLElement>('[data-testid="github-issue-34"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    getByRole(document.body, 'menuitem', { name: 'Open in New Worktree' }).dispatchEvent(new MouseEvent('click', { bubbles: true }))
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
    getByText(pane.el, 'No Fizzy Board')
    expect(bridge.issuesCalls).toEqual([])
    pane.dispose()
  })
})
