import { afterEach, describe, expect, it, vi } from 'vitest'
import { openSettingsPrompt } from '../../../src/renderer/settingsPrompt.ts'
import type { PullRequestFilter } from '../../../src/shared/githubPullRequest.ts'
import type { IssueSource, WorkspaceCommand } from '../../../src/shared/workspace.ts'

/**
 * Task 10a: the settings prompt's Commands section, driven through `openSettingsPrompt` directly —
 * the same style `fileTreeMenu.test.ts` uses for `openContextMenu` — rather than through the whole
 * sidebar, since nothing here needs a workspace row.
 */

function settingsEvent(): MouseEvent {
  return new MouseEvent('contextmenu', { clientX: 10, clientY: 10, bubbles: true, cancelable: true })
}

function open(
  commands: readonly WorkspaceCommand[] = [],
  autoPullOnActivate = true,
  issues: { issuesEnabled: boolean; issueSource: IssueSource; fizzyBoardID: string; pullRequestsFilter?: PullRequestFilter } = {
    issuesEnabled: true,
    issueSource: 'github',
    fizzyBoardID: '',
  },
): ReturnType<typeof vi.fn> {
  const onCommit = vi.fn()
  openSettingsPrompt(settingsEvent(), {
    initial: { claudeCommand: '', remoteCommand: '', ghCommand: '', browserURL: '', autoPullOnActivate, commands, pullRequestsFilter: 'mine', ...issues },
    showRemoteCommand: true,
    onCommit,
  })
  return onCommit
}

describe('settings prompt Default URL', () => {
  function openWith(browserURL: string): ReturnType<typeof vi.fn> {
    const onCommit = vi.fn()
    openSettingsPrompt(settingsEvent(), {
      initial: { claudeCommand: '', remoteCommand: '', ghCommand: '', browserURL, autoPullOnActivate: true, commands: [], pullRequestsFilter: 'mine', issuesEnabled: true, issueSource: 'github', fizzyBoardID: '' },
      showRemoteCommand: true,
      onCommit,
    })
    return onCommit
  }

  function warning(): HTMLElement {
    return document.querySelector('.settings-prompt__browser-warning') as HTMLElement
  }

  function enter(input: HTMLInputElement): void {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  }

  afterEach(() => {
    document.body.replaceChildren()
  })

  it('labels the field Default URL with an about:blank placeholder, seeded with the stored value', () => {
    openWith(' localhost:3000 ')
    const input = field('about:blank')
    expect(input.value).toBe(' localhost:3000 ')
    expect(input.getAttribute('aria-label')).toBe('Default URL')
    expect([...document.querySelectorAll('.settings-prompt__label')].map((el) => el.textContent)).toContain('Default URL')
    expect(warning().hidden).toBe(true)
  })

  it('warns inline about an address that will not load, and refuses to save it', () => {
    const onCommit = openWith('')
    const input = field('about:blank')
    setValue(input, 'file:///etc/hosts')
    expect(warning().hidden).toBe(false)
    expect(warning().textContent).toBe('Not a valid address. Try something like http://localhost:3000, or leave blank for about:blank.')
    enter(input)
    expect(onCommit).not.toHaveBeenCalled()
    expect(document.querySelector('.settings-prompt')).not.toBeNull()

    setValue(input, 'localhost:3000')
    expect(warning().hidden).toBe(true)
    enter(input)
    expect(onCommit).toHaveBeenCalledWith(expect.objectContaining({ browserURL: 'localhost:3000' }))
  })

  it('saves a blank field, which means about:blank', () => {
    const onCommit = openWith('http://localhost:3000')
    const input = field('about:blank')
    setValue(input, '   ')
    enter(input)
    expect(onCommit).toHaveBeenCalledWith(expect.objectContaining({ browserURL: '   ' }))
  })
})

function field(placeholder: string): HTMLInputElement {
  const el = document.querySelector(`input[placeholder="${placeholder}"]`)
  expect(el, `expected an input with placeholder "${placeholder}"`).not.toBeNull()
  return el as HTMLInputElement
}

function autoPullCheckbox(): HTMLInputElement {
  return document.querySelector('.settings-prompt__checkbox-input') as HTMLInputElement
}

function buttonLabelled(text: string): HTMLButtonElement {
  const found = [...document.querySelectorAll('button')].find((candidate) => candidate.textContent === text)
  expect(found, `expected a button labelled "${text}"`).not.toBeUndefined()
  return found as HTMLButtonElement
}

function setValue(input: HTMLInputElement, value: string): void {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function openAddEditor(): void {
  buttonLabelled('+ Add Command').click()
}

function editCommandAt(index: number): void {
  document.querySelectorAll('.settings-prompt__command-edit')[index]!.dispatchEvent(
    new MouseEvent('click', { bubbles: true }),
  )
}

function deleteCommandAt(index: number): void {
  document.querySelectorAll('.settings-prompt__command-delete')[index]!.dispatchEvent(
    new MouseEvent('click', { bubbles: true }),
  )
}

function errorMessage(): string {
  return document.querySelector('.settings-prompt__command-error')?.textContent ?? ''
}

function saveDisabled(): boolean {
  return (document.querySelector('.settings-prompt__command-save') as HTMLButtonElement).disabled
}

/** Commits the whole prompt the same way the existing two-field behavior already does — Enter in
 * the claude-command field — so the commands editor is proven through the real commit path, not a
 * side door. */
function commitPrompt(): void {
  field('claude').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
}

afterEach(() => {
  document.body.replaceChildren()
})

describe('settings prompt auto-pull checkbox', () => {
  it('is checked when seeded on, for an untouched workspace', () => {
    open([], true)
    expect(autoPullCheckbox().checked).toBe(true)
  })

  it('is unchecked when seeded off', () => {
    open([], false)
    expect(autoPullCheckbox().checked).toBe(false)
  })

  // Saving always writes an explicit boolean, whether or not the checkbox was touched.
  it('commits its seeded value unchanged when left alone', () => {
    const onCommit = open([], true)
    commitPrompt()
    expect(onCommit).toHaveBeenCalledWith(expect.objectContaining({ autoPullOnActivate: true }))
  })

  // MUTATION: reading `options.initial.autoPullOnActivate` instead of the live checkbox state at
  // commit time leaves this red — a toggle before Done would be silently dropped.
  it('commits the toggled value, not the seeded one', () => {
    const onCommit = open([], true)
    autoPullCheckbox().click()
    commitPrompt()
    expect(onCommit).toHaveBeenCalledWith(expect.objectContaining({ autoPullOnActivate: false }))
  })
})

describe('settings prompt Commands section', () => {
  it('shows the empty state and an add affordance with no commands', () => {
    open([])

    expect(document.querySelector('.settings-prompt__commands-empty')?.textContent).toBe('No commands yet.')
    expect(() => buttonLabelled('+ Add Command')).not.toThrow()
  })

  it('lists commands in order, each with edit and delete', () => {
    open([
      { name: 'build', command: 'make build', shortcut: null },
      { name: 'test', command: 'make test', shortcut: null },
    ])

    const names = [...document.querySelectorAll('.settings-prompt__command-name')].map((el) => el.textContent)
    expect(names).toEqual(['build', 'test'])
    expect(document.querySelectorAll('.settings-prompt__command-edit')).toHaveLength(2)
    expect(document.querySelectorAll('.settings-prompt__command-delete')).toHaveLength(2)
  })

  // P5-R55 (F7): Swift names each row in its accessibility label (`"Edit \(command.name)"`); the
  // HTML `title` doubles as StewardX's tooltip and accessible name, so it carries the row's name.
  it('names its row in the Edit and Delete titles, not a static label', () => {
    open([
      { name: 'build', command: 'make build', shortcut: null },
      { name: 'test', command: 'make test', shortcut: null },
    ])

    const editTitles = [...document.querySelectorAll('.settings-prompt__command-edit')].map((el) => el.getAttribute('title'))
    const deleteTitles = [...document.querySelectorAll('.settings-prompt__command-delete')].map((el) => el.getAttribute('title'))
    expect(editTitles).toEqual(['Edit build', 'Edit test'])
    expect(deleteTitles).toEqual(['Delete build', 'Delete test'])
  })

  // Survey §3's quoted doc: an unparseable stored shortcut is ignored, not an error, on the read
  // path. Only the editor's own validation rejects.
  it('ignores an unparseable stored shortcut on the read path instead of erroring', () => {
    open([{ name: 'build', command: 'make build', shortcut: 'not a shortcut!!' }])

    expect(document.querySelector('.settings-prompt__command-shortcut')).toBeNull()
    expect(document.querySelector('.settings-prompt__command-name')?.textContent).toBe('build')
  })

  // MUTATION: collapsing this branch into `missingCommand`'s or `duplicate`'s message leaves this
  // red — the exact text is asserted, not just "some message".
  it('gives a malformed shortcut its own message', () => {
    open([])
    openAddEditor()
    setValue(field('Name'), 'build')
    setValue(field('Command'), 'make build')
    setValue(field('Shortcut (optional)'), 'cmd++b')

    expect(errorMessage()).toBe('Not a valid shortcut. Use ⌘ plus one key, e.g. cmd+shift+b.')
    expect(saveDisabled()).toBe(true)
  })

  // MUTATION: collapsing this branch into `malformed`'s or `reservedKey`'s message leaves this red.
  it('gives a shortcut missing ⌘ its own message', () => {
    open([])
    openAddEditor()
    setValue(field('Name'), 'build')
    setValue(field('Command'), 'make build')
    setValue(field('Shortcut (optional)'), 'shift+b')

    expect(errorMessage()).toBe('A shortcut must include ⌘, e.g. cmd+shift+b.')
    expect(saveDisabled()).toBe(true)
  })

  // MUTATION: collapsing this branch into `malformed`'s or `missingCommand`'s message leaves this
  // red. cmd+s is bare-command reserved (`commandShortcut.ts`'s `BARE_COMMAND_RESERVED_KEYS`).
  it('gives a reserved shortcut its own message', () => {
    open([])
    openAddEditor()
    setValue(field('Name'), 'build')
    setValue(field('Command'), 'make build')
    setValue(field('Shortcut (optional)'), 'cmd+s')

    expect(errorMessage()).toBe('That shortcut is reserved by the system or app. Try another key or modifiers, e.g. cmd+shift+s.')
    expect(saveDisabled()).toBe(true)
  })

  it('catches a shortcut that duplicates another command\'s', () => {
    open([{ name: 'build', command: 'make build', shortcut: 'cmd+shift+b' }])
    openAddEditor()
    setValue(field('Name'), 'test')
    setValue(field('Command'), 'make test')
    setValue(field('Shortcut (optional)'), 'cmd+shift+b')

    expect(errorMessage()).toBe('That shortcut is already used by another command.')
    expect(saveDisabled()).toBe(true)
  })

  // MUTATION: passing `undefined`/null unconditionally instead of the target index to
  // `shortcutDisplays` (i.e. never excluding) leaves this red — editing "build" would flag its own
  // unchanged shortcut as a duplicate of itself.
  it('does not flag a command\'s own unchanged shortcut as a duplicate of itself while editing it', () => {
    open([{ name: 'build', command: 'make build', shortcut: 'cmd+shift+b' }])
    editCommandAt(0)

    expect(errorMessage()).toBe('')
    expect(saveDisabled()).toBe(false)
  })

  // MUTATION: committing on Cancel (or not restoring the list view) leaves this red.
  it('discards an in-progress add when its own Cancel is clicked', () => {
    const onCommit = open([])
    openAddEditor()
    setValue(field('Name'), 'build')
    setValue(field('Command'), 'make build')
    buttonLabelled('Cancel').click()

    expect(document.querySelector('.settings-prompt__commands-empty')).not.toBeNull()
    commitPrompt()
    expect(onCommit).toHaveBeenCalledWith(expect.objectContaining({ commands: [] }))
  })

  // MUTATION: calling `onCommit` (or mutating the caller's list) from `close()`/Escape leaves this
  // red — the whole prompt discards everything, matching the two existing fields.
  it('discards a saved-but-uncommitted command add on the whole prompt\'s Escape', () => {
    const onCommit = open([])
    openAddEditor()
    setValue(field('Name'), 'build')
    setValue(field('Command'), 'make build')
    buttonLabelled('Add').click()
    field('claude').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(onCommit).not.toHaveBeenCalled()
    expect(document.querySelector('.settings-prompt')).toBeNull()
  })

  // MUTATION: binding Escape to the two top-level fields alone (as this used to) instead of the
  // document leaves this red — once focus leaves both fields, Escape must still close the whole
  // prompt.
  it('closes on Escape even after focus has left both top-level fields', () => {
    const onCommit = open([])
    ;(document.activeElement as HTMLElement | null)?.blur()

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(document.querySelector('.settings-prompt')).toBeNull()
    expect(onCommit).not.toHaveBeenCalled()
  })

  // Escape always does something: with an edit open, the document listener cancels *that edit*
  // rather than closing the whole prompt out from under it. Dispatched at the document itself
  // (not at a field), so neither field's own handler is on the event's path — only the top-level
  // gate decides this.
  it('cancels an open edit on Escape reaching the document directly, without closing the whole prompt', () => {
    const onCommit = open([])
    openAddEditor()
    setValue(field('Name'), 'build')
    setValue(field('Command'), 'make build')

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(document.querySelector('.settings-prompt')).not.toBeNull()
    expect(document.querySelector('.settings-prompt__commands-empty')).not.toBeNull()
    commitPrompt()
    expect(onCommit).toHaveBeenCalledWith(expect.objectContaining({ commands: [] }))
  })

  // Escape with focus still on the field itself, not blurred first — the case the document-level
  // rebind could most easily get wrong, since a field-level binding would have masked it.
  // MUTATION: gating the document handler's close branch on anything but "no editor open" leaves
  // this red.
  it('closes on Escape from the Claude field itself, with no editor open', () => {
    const onCommit = open([])

    field('claude').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(document.querySelector('.settings-prompt')).toBeNull()
    expect(onCommit).not.toHaveBeenCalled()
  })

  // MUTATION: dropping the shortcut (or the name/command trim) from the built command leaves this
  // red — all three fields must land in the same commit.
  it('commits a new command\'s trimmed name, command and shortcut together on Done', () => {
    const onCommit = open([])
    openAddEditor()
    setValue(field('Name'), '  build  ')
    setValue(field('Command'), '  make build  ')
    setValue(field('Shortcut (optional)'), '  cmd+shift+b  ')
    buttonLabelled('Add').click()
    commitPrompt()

    expect(onCommit).toHaveBeenCalledWith(
      expect.objectContaining({
        commands: [{ name: 'build', command: 'make build', shortcut: 'cmd+shift+b' }],
      }),
    )
  })

  // MUTATION: replacing every entry instead of only `index` (e.g. `i !== target` for the edit
  // branch) leaves this red — the untouched rows would come back mutated too.
  it('preserves position order across an edit', () => {
    const onCommit = open([
      { name: 'a', command: 'a-cmd', shortcut: null },
      { name: 'b', command: 'b-cmd', shortcut: null },
      { name: 'c', command: 'c-cmd', shortcut: null },
    ])
    editCommandAt(1)
    setValue(field('Name'), 'b2')
    buttonLabelled('Save').click()
    commitPrompt()

    expect(onCommit.mock.calls[0]?.[0].commands).toEqual([
      { name: 'a', command: 'a-cmd', shortcut: null },
      { name: 'b2', command: 'b-cmd', shortcut: null },
      { name: 'c', command: 'c-cmd', shortcut: null },
    ])
  })

  // MUTATION: filtering on `i === index` instead of `i !== index` leaves this red — it would keep
  // only the deleted row instead of dropping it.
  it('preserves position order across a delete', () => {
    const onCommit = open([
      { name: 'a', command: 'a-cmd', shortcut: null },
      { name: 'b', command: 'b-cmd', shortcut: null },
      { name: 'c', command: 'c-cmd', shortcut: null },
    ])
    deleteCommandAt(1)
    commitPrompt()

    expect(onCommit.mock.calls[0]?.[0].commands).toEqual([
      { name: 'a', command: 'a-cmd', shortcut: null },
      { name: 'c', command: 'c-cmd', shortcut: null },
    ])
  })

  // Fix round 1, F5. Both add tests above start from an empty list, where prepend and append are
  // indistinguishable. MUTATION: `[...commands, built]` → `[built, ...commands]` leaves this red.
  it('appends a new command after existing ones, not before', () => {
    const onCommit = open([{ name: 'existing', command: 'existing-cmd', shortcut: null }])
    openAddEditor()
    setValue(field('Name'), 'build')
    setValue(field('Command'), 'make build')
    buttonLabelled('Add').click()
    commitPrompt()

    expect(onCommit.mock.calls[0]?.[0].commands).toEqual([
      { name: 'existing', command: 'existing-cmd', shortcut: null },
      { name: 'build', command: 'make build', shortcut: null },
    ])
  })

  // Fix round 1, F2. Swift's `canCommit` has the same guard, doc'd "a blank name or command is
  // never a useful button". MUTATION: dropping the guard from `canCommitCommand` leaves this red
  // from the moment the editor opens — with an empty shortcut field, the state is already `empty`.
  it('keeps Save disabled until both name and command have real content', () => {
    open([])
    openAddEditor()

    expect(saveDisabled()).toBe(true)
    setValue(field('Name'), 'build')
    expect(saveDisabled()).toBe(true)
    setValue(field('Command'), '   ')
    expect(saveDisabled()).toBe(true)
    setValue(field('Command'), 'make build')
    expect(saveDisabled()).toBe(false)
  })

  // Fix round 1, F3. Row 5 above covers the Cancel *button*; this covers the Escape *key*, which
  // is bound to the editor's own fields, not the outer prompt's. MUTATION: turning the editor's own
  // Escape into `saveEdit()` leaves this red — the half-typed command would be saved instead of
  // discarded, and the list would show it instead of staying empty.
  it('discards an in-progress add on the editor\'s own Escape, without closing the whole prompt', () => {
    const onCommit = open([])
    openAddEditor()
    setValue(field('Name'), 'build')
    setValue(field('Command'), 'make build')
    field('Name').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(document.querySelector('.settings-prompt')).not.toBeNull()
    expect(document.querySelector('.settings-prompt__commands-empty')).not.toBeNull()
    commitPrompt()
    expect(onCommit).toHaveBeenCalledWith(expect.objectContaining({ commands: [] }))
  })

  // Fix round 1, F4. `!el.contains(target)` is the line the whole inline-form design rests on —
  // it is why a click inside the form doesn't close the prompt and discard the edit. MUTATION:
  // weakening it to `target !== el` leaves this red — the very first click into the Name field
  // would close the prompt.
  it('does not treat a click inside the command editor as an outside click', () => {
    open([])
    openAddEditor()
    field('Name').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))

    expect(document.querySelector('.settings-prompt')).not.toBeNull()
  })

  // Fix round 1, F6. happy-dom reports 0 for every layout query, so `getBoundingClientRect` is
  // stubbed to a tall box the way `splitter.test.ts` stubs it — the only way to exercise the
  // re-clamp, since it runs synchronously inside `openSettingsPrompt`, before a caller could reach
  // the element to stub it per-instance. Without the fix, `top` stays at the `PROMPT_HEIGHT_PX`
  // guess (`min(10, innerHeight - 120)` = `10`) instead of clamping against the real 500px box.
  it('re-clamps top against the element\'s real height once it is laid out', () => {
    const originalRect = Element.prototype.getBoundingClientRect
    const originalInnerHeight = window.innerHeight
    Element.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, width: 280, height: 500 }) as DOMRect
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 400 })
    try {
      open([])
      const prompt = document.querySelector('.settings-prompt') as HTMLElement
      expect(prompt.style.top).toBe('0px')
    } finally {
      Element.prototype.getBoundingClientRect = originalRect
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight })
    }
  })

  // Fix round 1, F8 (regression coverage; not one of the seven required rows, but the fix is
  // behavioral and cheap to pin). Opening the editor moves focus to its first field; Cancel and
  // Save both return it to `claudeInput`, so the prompt's own Escape (bound to that element) still
  // works with the keyboard after abandoning or finishing an edit.
  it('moves focus into the editor on open and back to the claude field on Cancel', () => {
    open([])
    openAddEditor()
    expect(document.activeElement).toBe(field('Name'))

    buttonLabelled('Cancel').click()
    expect(document.activeElement).toBe(field('claude'))
  })
})

describe('the issue settings rows', () => {
  const issuesToggle = (): HTMLInputElement => document.querySelector('.settings-prompt__issues') as HTMLInputElement
  const source = (name: IssueSource): HTMLInputElement =>
    document.querySelector(`.settings-prompt__source--${name}`) as HTMLInputElement
  const boardRow = (): HTMLElement => document.querySelector('.settings-prompt__board') as HTMLElement
  const footer = (): string => document.querySelector('.settings-prompt__issues-footer')?.textContent ?? ''

  it('shows the Issues toggle, the two sources and the Board ID field under their labels', () => {
    open()
    const labels = [...document.querySelectorAll('.settings-prompt__label')].map((el) => el.textContent)
    expect(labels).toEqual(expect.arrayContaining(['Issues & Pull Requests', 'Source', 'Board ID']))
    expect(issuesToggle().checked).toBe(true)
    expect(source('github').checked).toBe(true)
    expect(source('fizzy').checked).toBe(false)
    expect(field('Fizzy board ID')).not.toBeNull()
    expect(document.querySelector('.settings-prompt__issues')?.parentElement?.textContent).toBe('Issues')
  })

  it('shows the Board ID row only while Fizzy is the source', () => {
    open()
    expect(boardRow().hidden).toBe(true)
    source('fizzy').click()
    expect(boardRow().hidden).toBe(false)
    source('github').click()
    expect(boardRow().hidden).toBe(true)
  })

  it('disables the source and the board ID while Issues is off', () => {
    open([], true, { issuesEnabled: false, issueSource: 'fizzy', fizzyBoardID: 'b1' })
    expect(source('github').disabled).toBe(true)
    expect(source('fizzy').disabled).toBe(true)
    expect(field('Fizzy board ID').disabled).toBe(true)
    issuesToggle().click()
    expect(source('fizzy').disabled).toBe(false)
    expect(field('Fizzy board ID').disabled).toBe(false)
  })

  it('prefixes the footer by source', () => {
    open()
    expect(footer()).toBe("The issues pane lists this repo's GitHub issues. Pull Requests filters the PR pane: Mine shows only PRs you're involved in, All shows every open PR, None hides the pane. Turning Issues off or Pull Requests to None stops that fetch; with both hidden the whole pane disappears, and with just one hidden the other fills the row.")
    source('fizzy').click()
    expect(footer()).toBe(
      "The issues pane lists cards from the Fizzy board above; enter its board ID. Pull requests stay on GitHub. Pull Requests filters the PR pane: Mine shows only PRs you're involved in, All shows every open PR, None hides the pane. Turning Issues off or Pull Requests to None stops that fetch; with both hidden the whole pane disappears, and with just one hidden the other fills the row.",
    )
  })

  it('commits the three values as edited', () => {
    const onCommit = open()
    source('fizzy').click()
    issuesToggle().click()
    field('Fizzy board ID').value = ' board-7 '
    commitPrompt()
    expect(onCommit).toHaveBeenCalledWith(
      expect.objectContaining({ issuesEnabled: false, issueSource: 'fizzy', fizzyBoardID: ' board-7 ' }),
    )
  })
})

describe('the pull requests picker', () => {
  const option = (filter: PullRequestFilter): HTMLInputElement =>
    document.querySelector(`.settings-prompt__pull-requests--${filter}`) as HTMLInputElement
  const base = { issuesEnabled: true, issueSource: 'github' as const, fizzyBoardID: '' }

  it('offers All, Mine and None under its label, in that order', () => {
    open()
    const group = document.querySelector('[role="radiogroup"][aria-label="Pull Requests"]')!
    expect(group.querySelector('.settings-prompt__label')?.textContent).toBe('Pull Requests')
    expect([...group.querySelectorAll('label')].map((el) => el.textContent)).toEqual(['All', 'Mine', 'None'])
  })

  it.each(['all', 'mine', 'noPullRequests'] as const)('starts on the initial filter %s', (filter) => {
    open([], true, { ...base, pullRequestsFilter: filter })
    expect((['all', 'mine', 'noPullRequests'] as const).filter((candidate) => option(candidate).checked)).toEqual([filter])
  })

  it('stays enabled while Issues is off', () => {
    open([], true, { ...base, issuesEnabled: false })
    expect(option('all').disabled).toBe(false)
  })

  it('commits the picked filter', () => {
    const onCommit = open([], true, { ...base, pullRequestsFilter: 'mine' })
    option('noPullRequests').click()
    commitPrompt()
    expect(onCommit).toHaveBeenCalledWith(expect.objectContaining({ pullRequestsFilter: 'noPullRequests' }))
  })
})
