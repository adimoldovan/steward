import { afterEach, describe, expect, it, vi } from 'vitest'
import { openNewWorktreeSheet } from '../../src/renderer/newWorktreeSheet.ts'
import type { NewWorktreeSource } from '../../src/shared/worktreeFlows.ts'
import type { StewardXApi } from '../../src/preload/preload.ts'
import type { ExistingWorktreesResult } from '../../src/shared/newWorktreeSheet.ts'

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
    ...overrides,
  }
  return {
    versions: { electron: '1', node: '1', chrome: '1' },
    home: harness.home,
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

function opts(overrides: Record<string, unknown> = {}) {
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
    onCreate: vi.fn(),
    ...overrides,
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
    expect(tabButtons().map((el) => el.textContent)).toEqual(['Blank', 'Prompt'])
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
    expect(tabButtons().map((el) => el.textContent)).toEqual(['Blank', 'Existing', 'Prompt'])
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
