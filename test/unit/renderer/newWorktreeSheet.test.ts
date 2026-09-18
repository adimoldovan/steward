import { afterEach, describe, expect, it, vi } from 'vitest'
import { openNewWorktreeSheet, PULL_REQUEST_SEARCH_DEBOUNCE_MS, type NewWorktreeSheetOptions } from '../../../src/renderer/newWorktreeSheet.ts'
import { issuesSourceFor } from '../../../src/renderer/issuesPane.ts'
import type { GitHubPullRequest } from '../../../src/shared/githubPullRequest.ts'
import type { LinearLookupResult } from '../../../src/shared/linearIssue.ts'
import type { LinearKeyStatus } from '../../../src/shared/linearKey.ts'
import type { RemoteIssue, RemoteListRead } from '../../../src/shared/remoteList.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import type { NewWorktreeSource } from '../../../src/shared/worktreeFlows.ts'
import type { StewardXApi } from '../../../src/preload/preload.ts'
import type { ExistingWorktreesResult } from '../../../src/shared/gitWorktree.ts'

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

interface Harness {
  home: string
  chooseFolder: (initial: string) => Promise<string | null>
  chooseTextFile: () => Promise<{ fileName: string; contents: string } | 'unreadable' | null>
  usedNames: ReadonlySet<string>
  usedNamesCalls: number
  existingResults: ExistingWorktreesResult[]
  existingCalls: number
  issues: (id: string) => Promise<RemoteListRead<RemoteIssue>>
}

let harness: Harness

function stubApi(overrides: Partial<Harness> = {}): StewardXApi {
  harness = {
    home: '/Users/test',
    chooseFolder: vi.fn(() => Promise.resolve(null)),
    chooseTextFile: vi.fn(() => Promise.resolve(null)),
    usedNames: new Set(),
    usedNamesCalls: 0,
    existingResults: [{ type: 'worktrees', worktrees: [] }],
    existingCalls: 0,
    issues: vi.fn(() => new Promise<RemoteListRead<RemoteIssue>>(() => {})),
    ...overrides,
  }
  return {
    versions: { electron: '1', node: '1', chrome: '1' },
    home: harness.home,
    remoteLists: { issues: (id: string) => harness.issues(id) },
    dialog: {
      chooseFolder: (initial: string) => harness.chooseFolder(initial),
      chooseTextFile: () => harness.chooseTextFile(),
    },
  } as unknown as StewardXApi
}

function panel(): HTMLElement {
  return document.querySelector('.new-worktree-sheet__panel') as HTMLElement
}

function tabButtons(): HTMLButtonElement[] {
  return Array.from(document.querySelectorAll('.new-worktree-sheet__tab'))
}

function tabButton(label: string): HTMLButtonElement {
  const found = tabButtons().find((el) => el.textContent === label)
  if (found === undefined) throw new Error(`no ${label} tab`)
  return found
}

function confirmButton(): HTMLButtonElement {
  return document.querySelector('.new-worktree-sheet__confirm') as HTMLButtonElement
}

function cancelButton(): HTMLButtonElement {
  return document.querySelector('.new-worktree-sheet__cancel') as HTMLButtonElement
}

/** The full-screen backdrop `mountOverlay` treats as "outside" the panel. */
function clickBackdrop(): void {
  const backdrop = document.querySelector('.new-worktree-sheet') as HTMLElement
  backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
}

function blankNameInput(): HTMLInputElement {
  return document.querySelector('.new-worktree-sheet__tab-content .new-worktree-sheet__field') as HTMLInputElement
}

function type(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  el.value = value
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

function opts(overrides: Record<string, unknown> = {}): NewWorktreeSheetOptions {
  return {
    parentName: 'steward',
    parentPath: '/Users/test/code/steward',
    suggestedName: 'aurora',
    isPlainWorktree: false,
    loadUsedNames: () => {
      harness.usedNamesCalls += 1
      return Promise.resolve(harness.usedNames)
    },
    loadExistingWorktrees: () => {
      const result = harness.existingResults[harness.existingCalls] ?? harness.existingResults.at(-1)!
      harness.existingCalls += 1
      return Promise.resolve(result)
    },
    showsIssues: false,
    issueSource: issuesSourceFor(sheetWorkspace(), NO_ACTIONS),
    showsPullRequests: false,
    loadPullRequests: vi.fn(() => new Promise<RemoteListRead<GitHubPullRequest>>(() => {})),
    searchPullRequests: vi.fn((_query: string) => new Promise<RemoteListRead<GitHubPullRequest>>(() => {})),
    linearKeyStatus: vi.fn(() => Promise.resolve<LinearKeyStatus>('notConfigured')),
    saveLinearKey: vi.fn((_key: string) => Promise.resolve(false)),
    lookUpLinearIssue: vi.fn((_identifier: string) => Promise.resolve<LinearLookupResult | null>(null)),
    onCreate: vi.fn(),
    ...(overrides as Partial<NewWorktreeSheetOptions>),
  }
}

const NO_ACTIONS = { openURL: () => {}, copy: () => {}, openInWorktree: () => {} }

function sheetWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: 'w1', name: 'steward', path: '~/code/steward', parentID: null, group: null, archivedAt: null, plainWorktree: false,
    claudeCommand: null, remoteCommand: null, ghCommand: null, browserURL: null, workStatus: null, autoPullOnActivate: null, issuesEnabled: null, issueSource: null,
    fizzyBoardID: null, pullRequestsEnabled: null, pullRequestsFilter: null, commands: null, ...overrides,
  }
}

afterEach(() => {
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

describe('openNewWorktreeSheet — shape', () => {
  it('opens on the Prompt tab by default (f-122)', () => {
    vi.stubGlobal('stewardx', stubApi())
    openNewWorktreeSheet(opts())
    expect(tabButton('Prompt').classList.contains('new-worktree-sheet__tab--active')).toBe(true)
    expect(document.activeElement?.tagName).toBe('TEXTAREA')
  })

  // MUTATION: dropping `refreshPrompt()` from the mount sequence (calling only `refreshBlank()`)
  // leaves the visible tab's own label empty until the first keystroke — this asserts before any
  // input event fires, so a label populated only by the change handler cannot pass it by accident.
  it("the Prompt tab's name label reads before any input, not only after a keystroke", () => {
    vi.stubGlobal('stewardx', stubApi())
    openNewWorktreeSheet(opts())
    const hints = Array.from(panel().querySelectorAll<HTMLElement>('.new-worktree-sheet__hint'))
    expect(hints.some((el) => el.textContent === 'Enter a name.')).toBe(true)
  })

  // MUTATION: gating the Folder row (or the Existing-tab drop) on the wrong flag, or at the call
  // site instead of one combined condition, leaves one of these red without touching the other.
  it('shows the Folder row and drops the Existing tab for a plain worktree', () => {
    vi.stubGlobal('stewardx', stubApi())
    openNewWorktreeSheet(opts({ isPlainWorktree: true }))
    expect(panel().querySelector('.new-worktree-sheet__folder-row')).not.toBeNull()
    expect(tabButtons().map((el) => el.textContent)).toEqual(['Blank', 'Prompt', 'Linear'])
  })

  // MUTATION: hand-listing the panes into `contentEl` instead of building it from `tabs` (the bug
  // this reddens on) leaves the dropped Existing pane in the DOM, un-hidden — a plain worktree then
  // shows two panes at once, one of them advice about a tab it has no way to select.
  it('a plain worktree shows exactly one visible pane, and no Existing-tab content at all', () => {
    vi.stubGlobal('stewardx', stubApi())
    openNewWorktreeSheet(opts({ isPlainWorktree: true }))
    const panes = Array.from(panel().querySelectorAll<HTMLElement>('.new-worktree-sheet__tab-content'))
    const visible = panes.filter((pane) => !pane.hidden)
    expect(visible).toHaveLength(1)
    expect(panel().textContent).not.toContain('Adds an existing worktree to the sidebar.')
  })

  it('hides the Folder row and offers Existing for a repo', () => {
    vi.stubGlobal('stewardx', stubApi())
    openNewWorktreeSheet(opts({ isPlainWorktree: false }))
    expect(panel().querySelector('.new-worktree-sheet__folder-row')).toBeNull()
    expect(tabButtons().map((el) => el.textContent)).toEqual(['Blank', 'Existing', 'Prompt', 'Linear'])
  })

  it('a backdrop click closes the sheet while the Prompt tab is empty', () => {
    vi.stubGlobal('stewardx', stubApi())
    openNewWorktreeSheet(opts())
    clickBackdrop()
    expect(document.querySelector('.new-worktree-sheet')).toBeNull()
  })

  // MUTATION: passing no `shouldCloseOnOutsideClick` (or one that always returns true) reddens
  // this — the sheet must stay open, not silently discard what was typed.
  it('a backdrop click does not discard a typed prompt — Cancel still does', () => {
    vi.stubGlobal('stewardx', stubApi())
    openNewWorktreeSheet(opts())
    const textarea = document.querySelector('.new-worktree-sheet__textarea') as HTMLTextAreaElement
    type(textarea, 'Fix the login flow')

    clickBackdrop()
    expect(document.querySelector('.new-worktree-sheet')).not.toBeNull()
    expect(textarea.value).toBe('Fix the login flow')

    cancelButton().click()
    expect(document.querySelector('.new-worktree-sheet')).toBeNull()
  })

  it('Cancel closes without creating anything', () => {
    vi.stubGlobal('stewardx', stubApi())
    const onCreate = vi.fn()
    openNewWorktreeSheet(opts({ onCreate }))
    cancelButton().click()
    expect(document.querySelector('.new-worktree-sheet')).toBeNull()
    expect(onCreate).not.toHaveBeenCalled()
  })
})

describe('the Blank tab', () => {
  it('prefills the suggested name and creates a blank source', async () => {
    vi.stubGlobal('stewardx', stubApi())
    const onCreate = vi.fn()
    openNewWorktreeSheet(opts({ onCreate }))
    tabButton('Blank').click()
    await tick()

    expect(blankNameInput().value).toBe('aurora')
    confirmButton().click()
    const source = onCreate.mock.calls[0]?.[0] as NewWorktreeSource
    expect(source).toEqual({ kind: 'blank', name: 'aurora' })
    expect(onCreate.mock.calls[0]?.[1]).toBe('')
  })

  // MUTATION: the create gate not re-checking `usedNames` after it loads (e.g. only evaluated once,
  // at open) leaves Create enabled here — it must flip to disabled once the taken set arrives.
  it('disables Create once the loaded taken-name set catches the current name', async () => {
    vi.stubGlobal('stewardx', stubApi({ usedNames: new Set(['aurora']) }))
    openNewWorktreeSheet(opts())
    tabButton('Blank').click()
    expect(confirmButton().disabled).toBe(false)
    await tick()
    expect(confirmButton().disabled).toBe(true)
  })

  it('the suggest button excludes the current field value', async () => {
    vi.stubGlobal('stewardx', stubApi({ usedNames: new Set() }))
    openNewWorktreeSheet(opts({ suggestedName: 'aurora' }))
    tabButton('Blank').click()
    await tick()
    document.querySelector<HTMLButtonElement>('.new-worktree-sheet__suggest')!.click()
    expect(blankNameInput().value).not.toBe('')
  })
})

describe('the Prompt tab', () => {
  it('derives the name from typed contents, then preserves an edited name', async () => {
    vi.stubGlobal('stewardx', stubApi())
    openNewWorktreeSheet(opts())
    const textarea = document.querySelector('.new-worktree-sheet__textarea') as HTMLTextAreaElement
    const nameInput = document.querySelectorAll('.new-worktree-sheet__field')[
      document.querySelectorAll('.new-worktree-sheet__field').length - 1
    ] as HTMLInputElement

    type(textarea, 'Fix the login flow')
    expect(nameInput.value).toBe('fix-the-login-flow')

    type(nameInput, 'my-custom-name')
    type(textarea, 'Fix the login flow, take two')
    expect(nameInput.value).toBe('my-custom-name')
  })

  it('gates Create on non-whitespace contents and a valid, available name', () => {
    vi.stubGlobal('stewardx', stubApi())
    openNewWorktreeSheet(opts())
    const textarea = document.querySelector('.new-worktree-sheet__textarea') as HTMLTextAreaElement
    expect(confirmButton().disabled).toBe(true)
    type(textarea, '   ')
    expect(confirmButton().disabled).toBe(true)
    type(textarea, 'Fix the login flow')
    expect(confirmButton().disabled).toBe(false)
  })

  it('creates a prompt source with the derived name and full contents', () => {
    vi.stubGlobal('stewardx', stubApi())
    const onCreate = vi.fn()
    openNewWorktreeSheet(opts({ onCreate }))
    const textarea = document.querySelector('.new-worktree-sheet__textarea') as HTMLTextAreaElement
    type(textarea, 'Fix the login flow')
    confirmButton().click()
    expect(onCreate).toHaveBeenCalledWith(
      { kind: 'prompt', name: 'fix-the-login-flow', contents: 'Fix the login flow' },
      '',
    )
  })

  // MUTATION: reading the change back off the field instead of resolving it at load time (the bug
  // §4 calls out) would leave the name stale here, since the loaded text can equal what was already
  // in the box and the input handler would never fire.
  it('loading a file names the worktree after the file, even when the text matches what was already there', async () => {
    vi.stubGlobal(
      'stewardx',
      stubApi({ chooseTextFile: vi.fn(() => Promise.resolve({ fileName: 'fix-onboarding.md', contents: '' })) }),
    )
    openNewWorktreeSheet(opts())
    const chooseFile = document.querySelector<HTMLButtonElement>('.new-worktree-sheet__choose')!
    chooseFile.click()
    await tick()
    const nameInput = document.querySelectorAll('.new-worktree-sheet__field')[
      document.querySelectorAll('.new-worktree-sheet__field').length - 1
    ] as HTMLInputElement
    expect(nameInput.value).toBe('fix-onboarding')
  })

  it("shows an error when the picked file can't be read", async () => {
    vi.stubGlobal('stewardx', stubApi({ chooseTextFile: vi.fn(() => Promise.resolve('unreadable' as const)) }))
    openNewWorktreeSheet(opts())
    document.querySelector<HTMLButtonElement>('.new-worktree-sheet__choose')!.click()
    await tick()
    expect(panel().textContent).toContain("Couldn't read that file as text.")
  })
})

describe('the Existing tab', () => {
  it('shows the unavailable message and passes it through unfiltered', async () => {
    vi.stubGlobal(
      'stewardx',
      stubApi({ existingResults: [{ type: 'unavailable', message: 'git could not answer' }] }),
    )
    openNewWorktreeSheet(opts())
    tabButton('Existing').click()
    await tick()
    expect(panel().textContent).toContain('git could not answer')
  })

  // Deliberately not "every worktree already has a row" — see the module doc.
  it('the empty state names the parent, not a generic "nothing to add"', async () => {
    vi.stubGlobal('stewardx', stubApi({ existingResults: [{ type: 'worktrees', worktrees: [] }] }))
    openNewWorktreeSheet(opts({ parentName: 'steward' }))
    tabButton('Existing').click()
    await tick()
    expect(panel().textContent).toContain('No worktree of steward is missing from the sidebar.')
  })

  // MUTATION: caching the first load's result (a `!== null` guard before re-fetching) leaves this
  // red — a worktree made in a terminal while the sheet sat open must appear on the next visit.
  it('re-fetches every time the tab is visited, not just the first', async () => {
    vi.stubGlobal(
      'stewardx',
      stubApi({
        existingResults: [
          { type: 'worktrees', worktrees: [] },
          { type: 'worktrees', worktrees: [{ path: '/repo-worktrees/one', branch: 'one' }] },
        ],
      }),
    )
    openNewWorktreeSheet(opts())
    tabButton('Existing').click()
    await tick()
    expect(harness.existingCalls).toBe(1)
    tabButton('Blank').click()
    tabButton('Existing').click()
    await tick()
    expect(harness.existingCalls).toBe(2)
    expect(panel().textContent).toContain('/repo-worktrees/one')
  })

  it('selecting a row enables Add and creating hands back that worktree', async () => {
    vi.stubGlobal(
      'stewardx',
      stubApi({
        existingResults: [{ type: 'worktrees', worktrees: [{ path: '/repo-worktrees/one', branch: 'one' }] }],
      }),
    )
    const onCreate = vi.fn()
    openNewWorktreeSheet(opts({ onCreate }))
    tabButton('Existing').click()
    await tick()
    expect(confirmButton().textContent).toBe('Add')
    expect(confirmButton().disabled).toBe(true)
    document.querySelector<HTMLElement>('.new-worktree-sheet__existing-row')!.click()
    expect(confirmButton().disabled).toBe(false)
    confirmButton().click()
    expect(onCreate).toHaveBeenCalledWith(
      { kind: 'existing', worktree: { path: '/repo-worktrees/one', branch: 'one' } },
      '',
    )
  })
})

describe('the Folder row', () => {
  it('refuses a folder outside the parent and greys out Create', async () => {
    vi.stubGlobal('stewardx', stubApi())
    openNewWorktreeSheet(opts({ isPlainWorktree: true, parentPath: '/Users/test/code/steward' }))
    tabButton('Blank').click()
    await tick()
    const folderInput = document.querySelector('.new-worktree-sheet__folder-row .new-worktree-sheet__field') as HTMLInputElement
    type(folderInput, '/Users/test/elsewhere')
    expect(confirmButton().disabled).toBe(true)
    expect(panel().querySelector('.new-worktree-sheet__folder-row .new-worktree-sheet__error')?.hasAttribute('hidden')).toBe(
      false,
    )
  })

  // The typed text, as-is, is what reaches `onCreate` — resolving it to a clean relative form is
  // the creation path's own `subpath` call (worktreeFlows.ts), not this sheet's (per the brief:
  // "the same function the creation path calls, so the greyed-out Create and the refusal cannot
  // drift"). This sheet only decides whether to grey out Create, never re-derives the value.
  it('accepts a folder inside the parent and passes the typed text through untouched', async () => {
    vi.stubGlobal('stewardx', stubApi())
    const onCreate = vi.fn()
    openNewWorktreeSheet(opts({ isPlainWorktree: true, parentPath: '/Users/test/code/steward', onCreate }))
    tabButton('Blank').click()
    await tick()
    const folderInput = document.querySelector('.new-worktree-sheet__folder-row .new-worktree-sheet__field') as HTMLInputElement
    type(folderInput, '/Users/test/code/steward/projects/dashboard')
    expect(confirmButton().disabled).toBe(false)
    confirmButton().click()
    expect(onCreate.mock.calls[0]?.[1]).toBe('/Users/test/code/steward/projects/dashboard')
  })

  // Picking via the dialog, unlike typing, normalizes to the parent-relative form — matching
  // `chooseFolder()`'s Swift precedent, which does the same `subpath` resolution on the picked path.
  it('the Choose… picker normalizes a pick inside the parent to a relative path', async () => {
    vi.stubGlobal(
      'stewardx',
      stubApi({ chooseFolder: vi.fn(() => Promise.resolve('/Users/test/code/steward/projects/dashboard')) }),
    )
    const onCreate = vi.fn()
    openNewWorktreeSheet(opts({ isPlainWorktree: true, parentPath: '/Users/test/code/steward', onCreate }))
    tabButton('Blank').click()
    await tick()
    document.querySelector<HTMLButtonElement>('.new-worktree-sheet__folder-row .new-worktree-sheet__choose')!.click()
    await tick()
    const folderInput = document.querySelector('.new-worktree-sheet__folder-row .new-worktree-sheet__field') as HTMLInputElement
    expect(folderInput.value).toBe('projects/dashboard')
    confirmButton().click()
    expect(onCreate.mock.calls[0]?.[1]).toBe('projects/dashboard')
  })
})

// ---- Issue, Pull Request and Linear tabs ----

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function tabLabels(): string[] {
  return tabButtons().map((el) => el.textContent ?? '')
}

function visiblePane(): HTMLElement {
  return Array.from(panel().querySelectorAll<HTMLElement>('.new-worktree-sheet__content > .new-worktree-sheet__tab-content')).find(
    (pane) => !pane.hidden,
  )!
}

function listRows(): HTMLElement[] {
  return Array.from(visiblePane().querySelectorAll<HTMLElement>('.new-worktree-sheet__list-row'))
}

function searchInput(): HTMLInputElement {
  return visiblePane().querySelector<HTMLInputElement>('.new-worktree-sheet__search')!
}

const ISSUES: RemoteIssue[] = [
  { number: 34, title: 'Crash on launch', url: 'https://github.com/o/r/issues/34', isOpen: true, labels: [] },
  { number: 7, title: 'Dark mode', url: 'https://github.com/o/r/issues/7', isOpen: true, labels: [] },
]

function pullRequest(number: number, title: string, isDraft = false): GitHubPullRequest {
  return { number, title, url: `https://github.com/o/r/pull/${number}`, author: null, isDraft, updatedAt: '2026-09-01T00:00:00Z', reviewRequested: false }
}

describe('tab gating', () => {
  it('offers all six tabs, Issues and Pull Request in the Swift order, and still opens on Prompt', () => {
    vi.stubGlobal('stewardx', stubApi())
    openNewWorktreeSheet(opts({ showsIssues: true, showsPullRequests: true }))
    expect(tabLabels()).toEqual(['Blank', 'Existing', 'Issues', 'Pull Request', 'Prompt', 'Linear'])
    expect(tabButton('Prompt').classList.contains('new-worktree-sheet__tab--active')).toBe(true)
  })

  it('drops the Issue tab when the Issues pane is off', () => {
    vi.stubGlobal('stewardx', stubApi())
    openNewWorktreeSheet(opts({ showsIssues: false, showsPullRequests: true }))
    expect(tabLabels()).toEqual(['Blank', 'Existing', 'Pull Request', 'Prompt', 'Linear'])
  })

  it('drops the Pull Request tab when the filter is none', () => {
    vi.stubGlobal('stewardx', stubApi())
    openNewWorktreeSheet(opts({ showsIssues: true, showsPullRequests: false }))
    expect(tabLabels()).toEqual(['Blank', 'Existing', 'Issues', 'Prompt', 'Linear'])
  })

  it('drops the Pull Request tab for a plain worktree even with pull requests on, and labels a Fizzy source Cards', () => {
    vi.stubGlobal('stewardx', stubApi())
    openNewWorktreeSheet(
      opts({
        isPlainWorktree: true,
        showsIssues: true,
        showsPullRequests: true,
        issueSource: issuesSourceFor(sheetWorkspace({ issueSource: 'fizzy', fizzyBoardID: 'b1' }), NO_ACTIONS),
      }),
    )
    expect(tabLabels()).toEqual(['Blank', 'Cards', 'Prompt', 'Linear'])
  })

  it('fetches nothing for a tab until it is shown', () => {
    const loadPullRequests = vi.fn(() => new Promise<RemoteListRead<GitHubPullRequest>>(() => {}))
    const linearKeyStatus = vi.fn(() => Promise.resolve<LinearKeyStatus>('configured'))
    vi.stubGlobal('stewardx', stubApi())
    openNewWorktreeSheet(opts({ showsIssues: true, showsPullRequests: true, loadPullRequests, linearKeyStatus }))
    expect(harness.issues).not.toHaveBeenCalled()
    expect(loadPullRequests).not.toHaveBeenCalled()
    expect(linearKeyStatus).not.toHaveBeenCalled()
  })
})

describe('the Issue tab', () => {
  function openIssues(read: Promise<RemoteListRead<RemoteIssue>> | (() => Promise<RemoteListRead<RemoteIssue>>), extra: Record<string, unknown> = {}) {
    const issues = vi.fn((_id: string) => (typeof read === 'function' ? read() : read))
    vi.stubGlobal('stewardx', stubApi({ issues }))
    const onCreate = vi.fn()
    openNewWorktreeSheet(opts({ showsIssues: true, onCreate, ...extra }))
    tabButton((extra.issueSource as { presentation: { title: string } } | undefined)?.presentation.title ?? 'Issues').click()
    return { issues, onCreate }
  }

  it('shows Loading… while the fetch runs, with Create disabled', () => {
    openIssues(new Promise(() => {}))
    expect(visiblePane().textContent).toBe('Loading…')
    expect(confirmButton().disabled).toBe(true)
  })

  it("shows the source's unavailable title and the message, and Retry fetches again", async () => {
    let calls = 0
    const { issues } = openIssues(() => {
      calls += 1
      return Promise.resolve(calls === 1 ? { status: 'unavailable', message: 'gh auth login required' } : { status: 'ok', items: ISSUES })
    })
    await tick()
    expect(visiblePane().textContent).toContain('Issues Unavailable')
    expect(visiblePane().textContent).toContain('gh auth login required')
    visiblePane().querySelector<HTMLButtonElement>('.new-worktree-sheet__retry')!.click()
    await tick()
    expect(issues).toHaveBeenCalledTimes(2)
    expect(listRows()).toHaveLength(2)
  })

  it("shows the source's empty state for no open issues", async () => {
    openIssues(Promise.resolve({ status: 'ok', items: [] }))
    await tick()
    expect(visiblePane().textContent).toContain('No Open Issues')
    expect(visiblePane().textContent).toContain('This repository has no open issues.')
  })

  it('shows No Fizzy Board and fetches nothing for a Fizzy source with no board', async () => {
    vi.stubGlobal('stewardx', stubApi())
    const { issues } = openIssues(Promise.resolve({ status: 'ok', items: ISSUES }), {
      issueSource: issuesSourceFor(sheetWorkspace({ issueSource: 'fizzy' }), NO_ACTIONS),
    })
    await tick()
    expect(visiblePane().textContent).toContain('No Fizzy Board')
    expect(issues).not.toHaveBeenCalled()
  })

  it('lists the issues through the workspace id, fetched once for the sheet however often the tab is visited', async () => {
    const { issues } = openIssues(Promise.resolve({ status: 'ok', items: ISSUES }))
    await tick()
    expect(issues).toHaveBeenCalledWith('w1')
    expect(listRows().map((row) => row.textContent)).toEqual(['#34Crash on launch', '#7Dark mode'])
    expect(searchInput().placeholder).toBe('Search issues')
    tabButton('Blank').click()
    tabButton('Issues').click()
    await tick()
    expect(issues).toHaveBeenCalledTimes(1)
  })

  it('drops a read that lands after the tab was left, and fetches again on the next visit', async () => {
    const first = deferred<RemoteListRead<RemoteIssue>>()
    let calls = 0
    const { issues } = openIssues(() => {
      calls += 1
      return calls === 1 ? first.promise : Promise.resolve({ status: 'ok', items: ISSUES.slice(1) })
    })
    tabButton('Blank').click()
    first.resolve({ status: 'ok', items: ISSUES })
    await tick()
    tabButton('Issues').click()
    await tick()
    expect(issues).toHaveBeenCalledTimes(2)
    expect(listRows()).toHaveLength(1)
  })

  it('filters by number or title, case-insensitively, and says so when nothing matches', async () => {
    openIssues(Promise.resolve({ status: 'ok', items: ISSUES }))
    await tick()
    const input = searchInput()
    input.focus()
    type(searchInput(), 'DARK')
    expect(listRows().map((row) => row.textContent)).toEqual(['#7Dark mode'])
    type(searchInput(), '#34')
    expect(listRows().map((row) => row.textContent)).toEqual(['#34Crash on launch'])
    type(searchInput(), 'zzz')
    expect(listRows()).toHaveLength(0)
    expect(visiblePane().textContent).toContain('No matches for “zzz”')
    // Typing re-renders the rows only, so the box keeps its focus and caret.
    expect(searchInput()).toBe(input)
    expect(document.activeElement).toBe(input)
  })

  it('enables Create on a selection and creates issue-gh-<n> for GitHub', async () => {
    const { onCreate } = openIssues(Promise.resolve({ status: 'ok', items: ISSUES }))
    await tick()
    expect(confirmButton().disabled).toBe(true)
    listRows()[1]!.click()
    expect(listRows()[1]!.classList.contains('new-worktree-sheet__list-row--selected')).toBe(true)
    expect(confirmButton().disabled).toBe(false)
    confirmButton().click()
    expect(onCreate).toHaveBeenCalledWith({ kind: 'issue', issue: { worktreeName: 'issue-gh-7' } }, '')
  })

  it('creates card-fz-<n> for a Fizzy source', async () => {
    vi.stubGlobal('stewardx', stubApi())
    const { onCreate } = openIssues(Promise.resolve({ status: 'ok', items: [{ ...ISSUES[0]!, number: 113 }] }), {
      issueSource: issuesSourceFor(sheetWorkspace({ issueSource: 'fizzy', fizzyBoardID: 'b1' }), NO_ACTIONS),
    })
    await tick()
    expect(searchInput().placeholder).toBe('Search cards')
    listRows()[0]!.click()
    confirmButton().click()
    expect(onCreate).toHaveBeenCalledWith({ kind: 'issue', issue: { worktreeName: 'card-fz-113' } }, '')
  })

  it('keeps Create enabled for a selection the search hides, as the Swift does', async () => {
    openIssues(Promise.resolve({ status: 'ok', items: ISSUES }))
    await tick()
    listRows()[0]!.click()
    type(searchInput(), 'dark')
    expect(confirmButton().disabled).toBe(false)
  })
})

describe('the Pull Request tab', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  function openPullRequests(list: RemoteListRead<GitHubPullRequest>, search = vi.fn((_query: string) => new Promise<RemoteListRead<GitHubPullRequest>>(() => {})), extra: Record<string, unknown> = {}) {
    vi.stubGlobal('stewardx', stubApi())
    const loadPullRequests = vi.fn(() => Promise.resolve(list))
    const onCreate = vi.fn()
    openNewWorktreeSheet(opts({ showsPullRequests: true, loadPullRequests, searchPullRequests: search, onCreate, ...extra }))
    tabButton('Pull Request').click()
    return { loadPullRequests, search, onCreate }
  }

  it('lists the pull requests, a draft dimmed, and creates pr-<n> for the selection', async () => {
    const { onCreate } = openPullRequests({ status: 'ok', items: [pullRequest(76, 'Fix it'), pullRequest(80, 'WIP', true)] })
    await tick()
    expect(listRows().map((row) => row.textContent)).toEqual(['#76Fix it', '#80WIP'])
    expect(listRows()[1]!.querySelector('.new-worktree-sheet__row-icon--draft')).not.toBeNull()
    expect(searchInput().placeholder).toBe('Search all pull requests')
    expect(confirmButton().disabled).toBe(true)
    listRows()[0]!.click()
    confirmButton().click()
    expect(onCreate).toHaveBeenCalledWith({ kind: 'pullRequest', pullRequest: { number: 76, worktreeName: 'pr-76' } }, '')
  })

  it('shows No Pull Requests with the message and a Retry, and no search box, when the first load fails', async () => {
    vi.stubGlobal('stewardx', stubApi())
    let calls = 0
    const loadPullRequests = vi.fn(() => {
      calls += 1
      return Promise.resolve<RemoteListRead<GitHubPullRequest>>(
        calls === 1 ? { status: 'unavailable', message: 'no git remotes found' } : { status: 'ok', items: [pullRequest(1, 'One')] },
      )
    })
    openNewWorktreeSheet(opts({ showsPullRequests: true, loadPullRequests }))
    tabButton('Pull Request').click()
    await tick()
    expect(visiblePane().textContent).toContain('No Pull Requests')
    expect(visiblePane().textContent).toContain('no git remotes found')
    expect(visiblePane().querySelector('.new-worktree-sheet__search')).toBeNull()
    visiblePane().querySelector<HTMLButtonElement>('.new-worktree-sheet__retry')!.click()
    await tick()
    expect(loadPullRequests).toHaveBeenCalledTimes(2)
    expect(listRows()).toHaveLength(1)
  })

  it('loads the list once for the sheet however often the tab is visited', async () => {
    const { loadPullRequests } = openPullRequests({ status: 'ok', items: [pullRequest(76, 'Fix it')] })
    await tick()
    tabButton('Blank').click()
    tabButton('Pull Request').click()
    await tick()
    expect(loadPullRequests).toHaveBeenCalledTimes(1)
    expect(listRows()).toHaveLength(1)
  })

  it('runs no second search for an edit that leaves the trimmed query unchanged', async () => {
    vi.useFakeTimers()
    const search = vi.fn((_query: string) => Promise.resolve<RemoteListRead<GitHubPullRequest>>({ status: 'ok', items: [pullRequest(90, 'Login fix')] }))
    openPullRequests({ status: 'ok', items: [pullRequest(76, 'Fix it')] }, search)
    await vi.advanceTimersByTimeAsync(0)
    type(searchInput(), 'login')
    await vi.advanceTimersByTimeAsync(PULL_REQUEST_SEARCH_DEBOUNCE_MS)
    type(searchInput(), 'login ')
    await vi.advanceTimersByTimeAsync(PULL_REQUEST_SEARCH_DEBOUNCE_MS)
    expect(search).toHaveBeenCalledTimes(1)
    expect(listRows().map((row) => row.textContent)).toEqual(['#90Login fix'])
  })

  it('drops a list that lands after the tab was left, and loads again on the next visit', async () => {
    vi.stubGlobal('stewardx', stubApi())
    const first = deferred<RemoteListRead<GitHubPullRequest>>()
    let calls = 0
    const loadPullRequests = vi.fn(() => {
      calls += 1
      return calls === 1 ? first.promise : Promise.resolve<RemoteListRead<GitHubPullRequest>>({ status: 'ok', items: [pullRequest(2, 'Second')] })
    })
    openNewWorktreeSheet(opts({ showsPullRequests: true, loadPullRequests }))
    tabButton('Pull Request').click()
    tabButton('Blank').click()
    first.resolve({ status: 'ok', items: [pullRequest(1, 'First')] })
    await tick()
    tabButton('Pull Request').click()
    await tick()
    expect(loadPullRequests).toHaveBeenCalledTimes(2)
    expect(listRows().map((row) => row.textContent)).toEqual(['#2Second'])
  })

  it('points at the search box when none of mine are open', async () => {
    openPullRequests({ status: 'ok', items: [] })
    await tick()
    expect(visiblePane().textContent).toContain('None of your pull requests are open here.\nSearch to find one to check out.')
    expect(searchInput()).not.toBeNull()
  })

  it('searches the server once a burst of typing settles, with the trimmed query, and shows the results', async () => {
    vi.useFakeTimers()
    const search = vi.fn((_query: string) => Promise.resolve<RemoteListRead<GitHubPullRequest>>({ status: 'ok', items: [pullRequest(90, 'Login fix')] }))
    openPullRequests({ status: 'ok', items: [pullRequest(76, 'Fix it')] }, search)
    await vi.advanceTimersByTimeAsync(0)
    type(searchInput(), 'l')
    type(searchInput(), 'lo')
    type(searchInput(), ' login ')
    await vi.advanceTimersByTimeAsync(PULL_REQUEST_SEARCH_DEBOUNCE_MS - 1)
    expect(search).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(search).toHaveBeenCalledTimes(1)
    expect(search).toHaveBeenCalledWith('login')
    expect(listRows().map((row) => row.textContent)).toEqual(['#90Login fix'])
  })

  it("says No matches for a search that found nothing, and shows a failed search's message inline", async () => {
    vi.useFakeTimers()
    const search = vi.fn((query: string) =>
      Promise.resolve<RemoteListRead<GitHubPullRequest>>(query === 'none' ? { status: 'ok', items: [] } : { status: 'unavailable', message: 'API rate limit exceeded' }),
    )
    openPullRequests({ status: 'ok', items: [pullRequest(76, 'Fix it')] }, search)
    await vi.advanceTimersByTimeAsync(0)
    type(searchInput(), 'none')
    await vi.advanceTimersByTimeAsync(PULL_REQUEST_SEARCH_DEBOUNCE_MS)
    expect(visiblePane().textContent).toContain('No matches for “none”')
    type(searchInput(), 'boom')
    await vi.advanceTimersByTimeAsync(PULL_REQUEST_SEARCH_DEBOUNCE_MS)
    expect(visiblePane().textContent).toContain('API rate limit exceeded')
    expect(visiblePane().querySelector('.new-worktree-sheet__retry')).toBeNull()
  })

  it('drops an older search that lands after a newer one started', async () => {
    vi.useFakeTimers()
    const slow = deferred<RemoteListRead<GitHubPullRequest>>()
    const search = vi.fn((query: string) =>
      query === 'old' ? slow.promise : Promise.resolve<RemoteListRead<GitHubPullRequest>>({ status: 'ok', items: [pullRequest(2, 'New')] }),
    )
    openPullRequests({ status: 'ok', items: [] }, search)
    await vi.advanceTimersByTimeAsync(0)
    type(searchInput(), 'old')
    await vi.advanceTimersByTimeAsync(PULL_REQUEST_SEARCH_DEBOUNCE_MS)
    type(searchInput(), 'new')
    await vi.advanceTimersByTimeAsync(PULL_REQUEST_SEARCH_DEBOUNCE_MS)
    slow.resolve({ status: 'ok', items: [pullRequest(1, 'Old')] })
    await vi.advanceTimersByTimeAsync(0)
    expect(listRows().map((row) => row.textContent)).toEqual(['#2New'])
  })

  it('resolves the selection only against the list on screen', async () => {
    vi.useFakeTimers()
    const search = vi.fn((_query: string) => Promise.resolve<RemoteListRead<GitHubPullRequest>>({ status: 'ok', items: [pullRequest(90, 'Login fix')] }))
    const { onCreate } = openPullRequests({ status: 'ok', items: [pullRequest(76, 'Fix it')] }, search)
    await vi.advanceTimersByTimeAsync(0)
    listRows()[0]!.click()
    expect(confirmButton().disabled).toBe(false)
    type(searchInput(), 'login')
    expect(confirmButton().disabled).toBe(true)
    await vi.advanceTimersByTimeAsync(PULL_REQUEST_SEARCH_DEBOUNCE_MS)
    expect(confirmButton().disabled).toBe(true)
    listRows()[0]!.click()
    expect(confirmButton().disabled).toBe(false)
    type(searchInput(), '')
    expect(confirmButton().disabled).toBe(true)
    type(searchInput(), 'login')
    expect(confirmButton().disabled).toBe(true)
    await vi.advanceTimersByTimeAsync(PULL_REQUEST_SEARCH_DEBOUNCE_MS)
    confirmButton().click()
    expect(onCreate).toHaveBeenCalledWith({ kind: 'pullRequest', pullRequest: { number: 90, worktreeName: 'pr-90' } }, '')
  })

  it('runs no search for a blank query and stops a pending one when the sheet closes', async () => {
    vi.useFakeTimers()
    const search = vi.fn((_query: string) => new Promise<RemoteListRead<GitHubPullRequest>>(() => {}))
    openPullRequests({ status: 'ok', items: [pullRequest(76, 'Fix it')] }, search)
    await vi.advanceTimersByTimeAsync(0)
    type(searchInput(), '   ')
    await vi.advanceTimersByTimeAsync(PULL_REQUEST_SEARCH_DEBOUNCE_MS)
    expect(listRows()).toHaveLength(1)
    type(searchInput(), 'y')
    type(searchInput(), '')
    await vi.advanceTimersByTimeAsync(PULL_REQUEST_SEARCH_DEBOUNCE_MS)
    expect(listRows()).toHaveLength(1)
    type(searchInput(), 'x')
    cancelButton().click()
    await vi.advanceTimersByTimeAsync(PULL_REQUEST_SEARCH_DEBOUNCE_MS)
    expect(search).not.toHaveBeenCalled()
  })
})

describe('the Linear tab', () => {
  function keyInput(): HTMLInputElement {
    return visiblePane().querySelector<HTMLInputElement>('input[type="password"]')!
  }

  function button(label: string): HTMLButtonElement {
    const found = Array.from(visiblePane().querySelectorAll<HTMLButtonElement>('button')).find((el) => el.textContent === label && !el.hidden)
    if (found === undefined) throw new Error(`no ${label} button`)
    return found
  }

  function identifierInput(): HTMLInputElement {
    return visiblePane().querySelector<HTMLInputElement>('input[placeholder="ENG-123"]')!
  }

  async function openLinear(extra: Record<string, unknown>) {
    vi.stubGlobal('stewardx', stubApi())
    const onCreate = vi.fn()
    openNewWorktreeSheet(opts({ onCreate, ...extra }))
    tabButton('Linear').click()
    await tick()
    return { onCreate }
  }

  it('shows the key entry with no key set: a password field, the hint, and Save Key disabled while blank', async () => {
    await openLinear({ linearKeyStatus: () => Promise.resolve('notConfigured') })
    expect(keyInput().placeholder).toBe('lin_api_…')
    expect(visiblePane().textContent).toContain(
      "A personal API key from Linear ▸ Settings ▸ Security & access ▸ Personal API keys. It's stored encrypted on this Mac, never in workspaces.json.",
    )
    const warnings = Array.from(visiblePane().querySelectorAll<HTMLElement>('.new-worktree-sheet__warning'))
    expect(warnings.filter((el) => !el.hidden)).toEqual([])
    expect(button('Save Key').disabled).toBe(true)
    type(keyInput(), '   ')
    expect(button('Save Key').disabled).toBe(true)
    expect(() => button('Cancel')).toThrow()
  })

  it('explains a denied key above the key entry', async () => {
    await openLinear({ linearKeyStatus: () => Promise.resolve('denied') })
    expect(keyInput()).not.toBeNull()
    const shown = Array.from(visiblePane().querySelectorAll<HTMLElement>('.new-worktree-sheet__warning')).filter((el) => !el.hidden)
    expect(shown.map((el) => el.textContent).join('')).toContain(
      "macOS denied access to the stored Linear key. It's still saved, but this build can't decrypt it — re-enter it below to store it again for this build.",
    )
  })

  it('never hands a blank entry to the store', async () => {
    const saveLinearKey = vi.fn((_key: string) => Promise.resolve(true))
    await openLinear({ saveLinearKey })
    type(keyInput(), '  \n ')
    keyInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    await tick()
    expect(saveLinearKey).not.toHaveBeenCalled()
  })

  it('keeps the text and says so when the save fails; editing the key drops the banner', async () => {
    const saveLinearKey = vi.fn((_key: string) => Promise.resolve(false))
    await openLinear({ saveLinearKey })
    type(keyInput(), ' lin_api_x ')
    button('Save Key').click()
    await tick()
    expect(saveLinearKey).toHaveBeenCalledWith('lin_api_x')
    expect(keyInput().value).toBe(' lin_api_x ')
    const banner = "Couldn't save the key — macOS denied access to encryption, or the key file couldn't be written, so it wasn't stored. Try again."
    const bannerEl = () => Array.from(visiblePane().querySelectorAll<HTMLElement>('.new-worktree-sheet__warning')).find((el) => el.textContent?.includes(banner))!
    expect(bannerEl().hidden).toBe(false)
    type(keyInput(), ' lin_api_y ')
    expect(bannerEl().hidden).toBe(true)
  })

  it('clears the field after a successful save and re-reads the status into the lookup', async () => {
    let status: LinearKeyStatus = 'notConfigured'
    const saveLinearKey = vi.fn((_key: string) => {
      status = 'configured'
      return Promise.resolve(true)
    })
    await openLinear({ saveLinearKey, linearKeyStatus: () => Promise.resolve(status) })
    const field = keyInput()
    type(field, 'lin_api_secret')
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    await tick()
    expect(field.value).toBe('')
    expect(identifierInput()).not.toBeNull()
    expect(visiblePane().textContent).toContain('Enter a Linear issue ID (e.g. ENG-123) to create a worktree named after it.')
  })

  it('gates Look Up on a valid identifier and sends only a valid, trimmed one', async () => {
    const lookUpLinearIssue = vi.fn((_identifier: string) => Promise.resolve<LinearLookupResult | null>(null))
    await openLinear({ linearKeyStatus: () => Promise.resolve('configured'), lookUpLinearIssue })
    expect(button('Look Up').disabled).toBe(true)
    type(identifierInput(), 'ENG-12a')
    expect(button('Look Up').disabled).toBe(true)
    identifierInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    await tick()
    expect(lookUpLinearIssue).not.toHaveBeenCalled()
    type(identifierInput(), ' eng-42 ')
    expect(button('Look Up').disabled).toBe(false)
    button('Look Up').click()
    await tick()
    expect(lookUpLinearIssue).toHaveBeenCalledWith('eng-42')
  })

  it('shows Looking up…, then the issue and its worktree name, and creates that worktree', async () => {
    const pending = deferred<LinearLookupResult | null>()
    const { onCreate } = await openLinear({ linearKeyStatus: () => Promise.resolve('configured'), lookUpLinearIssue: () => pending.promise })
    type(identifierInput(), 'ENG-42')
    button('Look Up').click()
    expect(visiblePane().textContent).toContain('Looking up…')
    expect(button('Look Up').disabled).toBe(true)
    expect(confirmButton().disabled).toBe(true)
    pending.resolve({ status: 'ok', title: 'Fix login', worktreeName: 'eng-42-fix-login' })
    await tick()
    expect(visiblePane().textContent).toContain('Fix login')
    expect(visiblePane().textContent).toContain('Creates worktree eng-42-fix-login')
    expect(confirmButton().disabled).toBe(false)
    confirmButton().click()
    expect(onCreate).toHaveBeenCalledWith({ kind: 'issue', issue: { worktreeName: 'eng-42-fix-login' } }, '')
  })

  it('clears a found issue as soon as the identifier is edited', async () => {
    await openLinear({
      linearKeyStatus: () => Promise.resolve('configured'),
      lookUpLinearIssue: () => Promise.resolve({ status: 'ok', title: 'Fix login', worktreeName: 'eng-42-fix-login' }),
    })
    type(identifierInput(), 'ENG-42')
    button('Look Up').click()
    await tick()
    expect(confirmButton().disabled).toBe(false)
    type(identifierInput(), 'ENG-43')
    expect(visiblePane().textContent).not.toContain('Creates worktree')
    expect(confirmButton().disabled).toBe(true)
  })

  it('shows why a lookup found nothing, with Create disabled', async () => {
    await openLinear({
      linearKeyStatus: () => Promise.resolve('configured'),
      lookUpLinearIssue: () => Promise.resolve({ status: 'unavailable', message: 'No Linear issue ENG-9 found.' }),
    })
    type(identifierInput(), 'ENG-9')
    button('Look Up').click()
    await tick()
    expect(visiblePane().textContent).toContain('No Linear issue ENG-9 found.')
    expect(confirmButton().disabled).toBe(true)
  })

  it('drops a lookup result once the field no longer holds its identifier, and editing clears a result', async () => {
    const pending = deferred<LinearLookupResult | null>()
    await openLinear({ linearKeyStatus: () => Promise.resolve('configured'), lookUpLinearIssue: () => pending.promise })
    type(identifierInput(), 'ENG-1')
    button('Look Up').click()
    type(identifierInput(), 'ENG-2')
    pending.resolve({ status: 'ok', title: 'One', worktreeName: 'eng-1' })
    await tick()
    expect(visiblePane().textContent).not.toContain('Creates worktree')
    expect(confirmButton().disabled).toBe(true)
  })

  it('Change API key… opens the key entry with a Cancel back to the lookup; Escape backs out of it without closing the sheet', async () => {
    await openLinear({ linearKeyStatus: () => Promise.resolve('configured') })
    button('Change API key…').click()
    type(keyInput(), 'typed')
    button('Cancel').click()
    expect(identifierInput()).not.toBeNull()
    button('Change API key…').click()
    expect(keyInput().value).toBe('')
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(panel()).not.toBeNull()
    expect(identifierInput()).not.toBeNull()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(panel()).toBeNull()
  })

  it('shows the save failure when the save itself rejects, and Save Key works again', async () => {
    const saveLinearKey = vi.fn((_key: string) => Promise.reject(new Error('ipc gone')))
    await openLinear({ saveLinearKey })
    type(keyInput(), 'lin_api_x')
    button('Save Key').click()
    await tick()
    const shown = Array.from(visiblePane().querySelectorAll<HTMLElement>('.new-worktree-sheet__warning')).filter((el) => !el.hidden)
    expect(shown.map((el) => el.textContent).join('')).toContain("Couldn't save the key")
    expect(button('Save Key').disabled).toBe(false)
  })

  it('shows no result and leaves Look Up enabled when the lookup rejects', async () => {
    await openLinear({ linearKeyStatus: () => Promise.resolve('configured'), lookUpLinearIssue: () => Promise.reject(new Error('ipc gone')) })
    type(identifierInput(), 'ENG-42')
    button('Look Up').click()
    await tick()
    expect(visiblePane().textContent).not.toContain('Looking up…')
    expect(visiblePane().textContent).toContain('Enter a Linear issue ID (e.g. ENG-123) to create a worktree named after it.')
    expect(button('Look Up').disabled).toBe(false)
    expect(confirmButton().disabled).toBe(true)
  })

  it('shows the key entry, as for no key, when the status read rejects', async () => {
    await openLinear({ linearKeyStatus: () => Promise.reject(new Error('ipc gone')) })
    expect(keyInput()).not.toBeNull()
    expect(visiblePane().textContent).not.toContain('Loading…')
  })

  it('re-reads the key status on every visit and starts from it, not from a leftover key edit', async () => {
    const linearKeyStatus = vi.fn(() => Promise.resolve<LinearKeyStatus>('configured'))
    await openLinear({ linearKeyStatus })
    button('Change API key…').click()
    tabButton('Blank').click()
    tabButton('Linear').click()
    await tick()
    expect(linearKeyStatus).toHaveBeenCalledTimes(2)
    expect(identifierInput()).not.toBeNull()
  })
})
