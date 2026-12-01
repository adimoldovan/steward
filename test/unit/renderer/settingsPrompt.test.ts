import { afterEach, describe, expect, it, vi } from 'vitest'
import { openSettingsPrompt } from '../../../src/renderer/settingsPrompt.ts'
import type { PullRequestFilter } from '../../../src/shared/githubPullRequest.ts'
import type { IssueSource, WorkspaceCommand } from '../../../src/shared/workspace.ts'
import { getAllByRole, getByLabel, getByRole, getByText, nameOf, queryAllByRole, queryByRole } from '../helpers/query.ts'

/**
 * The settings prompt's Commands section, driven through `openSettingsPrompt` directly —
 * the same style `fileTreeMenu.test.ts` uses for `openContextMenu` — rather than through the whole
 * sidebar, since nothing here needs a workspace row.
 */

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
  openSettingsPrompt({
    initial: { claudeCommand: '', remoteCommand: '', ghCommand: '', browserURL: '', archiveCommand: '', autoPullOnActivate, commands, pullRequestsFilter: 'mine', ...issues },
    showRemoteCommand: true,
    claudePlaceholder: 'claude',
    onCommit,
  })
  return onCommit
}

describe('settings prompt Default URL', () => {
  function openWith(browserURL: string): ReturnType<typeof vi.fn> {
    const onCommit = vi.fn()
    openSettingsPrompt({
      initial: { claudeCommand: '', remoteCommand: '', ghCommand: '', browserURL, archiveCommand: '', autoPullOnActivate: true, commands: [], pullRequestsFilter: 'mine', issuesEnabled: true, issueSource: 'github', fizzyBoardID: '' },
      showRemoteCommand: true,
      claudePlaceholder: 'claude',
      onCommit,
    })
    return onCommit
  }

  function warning(): HTMLElement {
    return getByRole(document.body, 'alert')
  }

  function enter(input: HTMLInputElement): void {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  }

  afterEach(() => {
    document.body.replaceChildren()
  })

  it('labels the field Default URL with an about:blank placeholder, seeded with the stored value', () => {
    openWith(' localhost:3000 ')
    const input = field('Default URL')
    expect(input.value).toBe(' localhost:3000 ')
    expect(input.placeholder).toBe('about:blank')
    expect(input.getAttribute('aria-label')).toBe('Default URL')
    expect(getByText(document.body, 'Default URL').tagName).toBe('LABEL')
    expect(warning().hidden).toBe(true)
  })

  it('warns inline about an address that will not load, and refuses to save it', () => {
    const onCommit = openWith('')
    const input = field('Default URL')
    setValue(input, 'file:///etc/hosts')
    expect(warning().hidden).toBe(false)
    expect(warning().textContent).toBe('Not a valid address. Try something like http://localhost:3000, or leave blank for about:blank.')
    enter(input)
    expect(onCommit).not.toHaveBeenCalled()
    expect(dialog()).not.toBeNull()

    setValue(input, 'localhost:3000')
    expect(warning().hidden).toBe(true)
    enter(input)
    expect(onCommit).toHaveBeenCalledWith(expect.objectContaining({ browserURL: 'localhost:3000' }))
  })

  it('saves a blank field, which means about:blank', () => {
    const onCommit = openWith('http://localhost:3000')
    const input = field('Default URL')
    setValue(input, '   ')
    enter(input)
    expect(onCommit).toHaveBeenCalledWith(expect.objectContaining({ browserURL: '   ' }))
  })
})

function field(label: string): HTMLInputElement {
  return getByLabel(document.body, label) as HTMLInputElement
}

function dialog(): HTMLElement | null {
  return queryByRole(document.body, 'dialog', { name: 'Workspace Settings' })
}

function autoPullCheckbox(): HTMLInputElement {
  return getByRole(document.body, 'checkbox', { name: 'Auto-pull from origin on activate' }) as HTMLInputElement
}

function editor(): HTMLElement {
  return getByRole(document.body, 'group', { name: 'Command editor' })
}

function commandList(): HTMLElement {
  return getByRole(document.body, 'list', { name: 'Commands' })
}

function buttonLabelled(text: string): HTMLButtonElement {
  return getByRole(editor(), 'button', { name: text }) as HTMLButtonElement
}

function setValue(input: HTMLInputElement, value: string): void {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function openAddEditor(): void {
  getByRole(document.body, 'button', { name: 'Add Command' }).click()
}

function editCommandAt(index: number): void {
  getAllByRole(commandList(), 'button', { name: 'Edit' })[index]!.dispatchEvent(
    new MouseEvent('click', { bubbles: true }),
  )
}

function deleteCommandAt(index: number): void {
  getAllByRole(commandList(), 'button', { name: 'Delete' })[index]!.dispatchEvent(
    new MouseEvent('click', { bubbles: true }),
  )
}

function errorMessage(): string {
  return getByRole(editor(), 'alert').textContent ?? ''
}

function saveDisabled(): boolean {
  return (getByRole(editor(), 'button', { name: /^(Add|Save)$/ }) as HTMLButtonElement).disabled
}

/** Commits the whole prompt the same way the existing two-field behavior already does — Enter in
 * the claude-command field — so the commands editor is proven through the real commit path, not a
 * side door. */
function commitPrompt(): void {
  field('Claude Command').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
}

afterEach(() => {
  document.body.replaceChildren()
})

describe('settings prompt auto-pull checkbox', () => {
  it.each([
    ['checked when seeded on, for an untouched workspace', true],
    ['unchecked when seeded off', false],
  ])('is %s', (_name, seeded) => {
    open([], seeded)
    expect(autoPullCheckbox().checked).toBe(seeded)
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
  it('lists commands in order, each with edit and delete', () => {
    open([
      { name: 'build', command: 'make build', shortcut: null },
      { name: 'test', command: 'make test', shortcut: null },
    ])

    const names = queryAllByRole(commandList(), 'listitem').map(nameOf)
    expect(names).toEqual(['build', 'test'])
    expect(queryAllByRole(commandList(), 'button', { name: 'Edit' })).toHaveLength(2)
    expect(queryAllByRole(commandList(), 'button', { name: 'Delete' })).toHaveLength(2)
  })

  // The HTML `title` doubles as the tooltip and the accessible name, so it carries the row's name.
  it('names its row in the Edit and Delete titles, not a static label', () => {
    open([
      { name: 'build', command: 'make build', shortcut: null },
      { name: 'test', command: 'make test', shortcut: null },
    ])

    const editTitles = getAllByRole(commandList(), 'button', { name: 'Edit' }).map((el) => el.getAttribute('title'))
    const deleteTitles = getAllByRole(commandList(), 'button', { name: 'Delete' }).map((el) => el.getAttribute('title'))
    expect(editTitles).toEqual(['Edit build', 'Edit test'])
    expect(deleteTitles).toEqual(['Delete build', 'Delete test'])
  })

  // An unparseable stored shortcut is ignored, not an error, on the read
  // path. Only the editor's own validation rejects.
  it('ignores an unparseable stored shortcut on the read path instead of erroring', () => {
    open([{ name: 'build', command: 'make build', shortcut: 'not a shortcut!!' }])

    const row = getByRole(commandList(), 'listitem', { name: 'build' })
    expect(row.querySelector('.settings-prompt__command-shortcut')).toBeNull()
    expect(getByText(row, 'build').textContent).toBe('build')
  })

  // MUTATION: collapsing one of these branches into another's message leaves its row red.
  // cmd+s is bare-command reserved (`commandShortcut.ts`'s `BARE_COMMAND_RESERVED_KEYS`).
  it.each([
    ['a malformed shortcut', 'cmd++b', 'Not a valid shortcut. Use ⌘ plus one key, e.g. cmd+shift+b.'],
    ['a shortcut missing ⌘', 'shift+b', 'A shortcut must include ⌘, e.g. cmd+shift+b.'],
    ['a reserved shortcut', 'cmd+s', 'That shortcut is reserved by the system or app. Try another key or modifiers, e.g. cmd+shift+s.'],
  ])('gives %s its own message', (_name, shortcut, message) => {
    open([])
    openAddEditor()
    setValue(field('Name'), 'build')
    setValue(field('Command'), 'make build')
    setValue(field('Shortcut'), shortcut)

    expect(errorMessage()).toBe(message)
    expect(saveDisabled()).toBe(true)
  })

  it('catches a shortcut that duplicates another command\'s', () => {
    open([{ name: 'build', command: 'make build', shortcut: 'cmd+shift+b' }])
    openAddEditor()
    setValue(field('Name'), 'test')
    setValue(field('Command'), 'make test')
    setValue(field('Shortcut'), 'cmd+shift+b')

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

    expect(getByText(document.body, 'No commands yet.')).not.toBeNull()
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
    field('Claude Command').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(onCommit).not.toHaveBeenCalled()
    expect(dialog()).toBeNull()
  })

  // MUTATION: binding Escape to the two top-level fields alone (as this used to) instead of the
  // document leaves this red — once focus leaves both fields, Escape must still close the whole
  // prompt.
  it('closes on Escape even after focus has left both top-level fields', () => {
    const onCommit = open([])
    ;(document.activeElement as HTMLElement | null)?.blur()

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(dialog()).toBeNull()
    expect(onCommit).not.toHaveBeenCalled()
  })

  // With an edit open, Escape cancels that edit and keeps the prompt. Dispatched at the document,
  // so no field's own handler is on the event's path: only the top-level gate decides this.
  it('cancels an open edit on Escape reaching the document directly, without closing the whole prompt', () => {
    const onCommit = open([])
    openAddEditor()
    setValue(field('Name'), 'build')
    setValue(field('Command'), 'make build')

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(dialog()).not.toBeNull()
    expect(getByText(document.body, 'No commands yet.')).not.toBeNull()
    commitPrompt()
    expect(onCommit).toHaveBeenCalledWith(expect.objectContaining({ commands: [] }))
  })

  // MUTATION: dropping the shortcut (or the name/command trim) from the built command leaves this
  // red — all three fields must land in the same commit.
  it('commits a new command\'s trimmed name, command and shortcut together on Done', () => {
    const onCommit = open([])
    openAddEditor()
    setValue(field('Name'), '  build  ')
    setValue(field('Command'), '  make build  ')
    setValue(field('Shortcut'), '  cmd+shift+b  ')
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

  // The other add tests start from an empty list, where prepend and append are indistinguishable.
  // MUTATION: `[...commands, built]` → `[built, ...commands]` leaves this red.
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

  // A blank name or command is never a useful button. MUTATION: dropping the guard from
  // `canCommitCommand` leaves this red from the moment the editor opens.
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

  // MUTATION: dropping the `takenNames` test from `canCommitCommand` leaves this red.
  it('keeps Save disabled for a name another command has', () => {
    open([{ name: 'build', command: 'make build', shortcut: null }])
    openAddEditor()

    setValue(field('Name'), 'build ')
    setValue(field('Command'), 'make all')
    expect(saveDisabled()).toBe(true)
    expect(document.querySelector('.settings-prompt__command-error')?.textContent).toBe('Another command has this name')
    setValue(field('Name'), 'all')
    expect(saveDisabled()).toBe(false)
  })

  // MUTATION: building `takenNames` without excluding the edited index leaves this red.
  it('lets an edit keep the command\'s own name', () => {
    open([{ name: 'build', command: 'make build', shortcut: null }])
    editCommandAt(0)

    setValue(field('Command'), 'make all')

    expect(saveDisabled()).toBe(false)
  })

  // The Escape key, bound to the editor's own fields; the Cancel button has its own test above.
  // MUTATION: turning the editor's own Escape into `saveEdit()` leaves this red.
  it('discards an in-progress add on the editor\'s own Escape, without closing the whole prompt', () => {
    const onCommit = open([])
    openAddEditor()
    setValue(field('Name'), 'build')
    setValue(field('Command'), 'make build')
    field('Name').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(dialog()).not.toBeNull()
    expect(getByText(document.body, 'No commands yet.')).not.toBeNull()
    commitPrompt()
    expect(onCommit).toHaveBeenCalledWith(expect.objectContaining({ commands: [] }))
  })

  // MUTATION: weakening `!el.contains(target)` to `target !== el` leaves this red — the first click
  // into the Name field would close the prompt and discard the edit.
  it('does not treat a click inside the command editor as an outside click', () => {
    open([])
    openAddEditor()
    field('Name').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))

    expect(dialog()).not.toBeNull()
  })

  // The root is the full-window scrim, so the outside-click boundary has to be the panel inside it.
  // MUTATION: dropping `boundary: panelEl` leaves this red — the scrim contains its own click.
  it('closes on a mousedown on the scrim around the panel, and not on the panel', () => {
    open([])
    const panel = dialog()!
    const scrim = panel.parentElement!
    panel.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    expect(dialog()).not.toBeNull()

    scrim.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    expect(dialog()).toBeNull()
  })

  // Opening the editor moves focus to its first field; Cancel and Save return it to `claudeInput`,
  // so the keyboard still works after an edit.
  it('moves focus into the editor on open and back to the claude field on Cancel', () => {
    open([])
    openAddEditor()
    expect(document.activeElement).toBe(field('Name'))

    buttonLabelled('Cancel').click()
    expect(document.activeElement).toBe(field('Claude Command'))
  })
})

describe('the issue settings rows', () => {
  const ISSUE_NAMES = { github: 'GitHub', fizzy: 'Fizzy', off: 'Off' } as const
  const issues = (pick: IssueSource | 'off'): HTMLInputElement =>
    getByRole(getByRole(document.body, 'radiogroup', { name: 'Issues' }), 'radio', { name: ISSUE_NAMES[pick] }) as HTMLInputElement
  const boardRow = (): HTMLElement => getByRole(document.body, 'group', { name: 'Board ID' })
  const footer = (): string => getByText(document.body, /Pull Requests filters the PR pane/).textContent ?? ''
  const PR_TEXT = "Pull Requests filters the PR pane: Mine shows only PRs you're involved in, All shows every open PR. Off hides a pane and stops its fetch; with both off the whole pane disappears, and with just one off the other fills the row."

  it('offers GitHub, Fizzy and Off under the Issues & Pull Requests section', () => {
    open()
    expect(getByRole(document.body, 'heading', { name: 'Issues & Pull Requests' })).not.toBeNull()
    expect(queryAllByRole(getByRole(document.body, 'radiogroup', { name: 'Issues' }), 'radio').map(nameOf)).toEqual(['GitHub', 'Fizzy', 'Off'])
    expect(issues('github').checked).toBe(true)
    expect(queryByRole(document.body, 'checkbox', { name: 'Issues' })).toBeNull()
  })

  it('starts on Off when Issues is disabled, whatever the stored source', () => {
    open([], true, { issuesEnabled: false, issueSource: 'fizzy', fizzyBoardID: 'b1' })
    expect(issues('off').checked).toBe(true)
    expect(issues('fizzy').checked).toBe(false)
  })

  it('shows the Board ID row only while Fizzy is picked', () => {
    open()
    expect(boardRow().hidden).toBe(true)
    issues('fizzy').click()
    expect(boardRow().hidden).toBe(false)
    issues('off').click()
    expect(boardRow().hidden).toBe(true)
    issues('github').click()
    expect(boardRow().hidden).toBe(true)
  })

  it('prefixes the footer by source, and drops the prefix when Issues is off', () => {
    open()
    expect(footer()).toBe("The issues pane lists this repo's GitHub issues. " + PR_TEXT)
    issues('fizzy').click()
    expect(footer()).toBe('The issues pane lists cards from the Fizzy board above; enter its board ID. Pull requests stay on GitHub. ' + PR_TEXT)
    issues('off').click()
    expect(footer()).toBe(PR_TEXT)
  })

  it('commits Off as disabled, keeping the last source and the board ID', () => {
    const onCommit = open()
    issues('fizzy').click()
    field('Fizzy board ID').value = ' board-7 '
    issues('off').click()
    commitPrompt()
    expect(onCommit).toHaveBeenCalledWith(
      expect.objectContaining({ issuesEnabled: false, issueSource: 'fizzy', fizzyBoardID: ' board-7 ' }),
    )
  })

  it('commits a source picked over Off as enabled', () => {
    const onCommit = open([], true, { issuesEnabled: false, issueSource: 'fizzy', fizzyBoardID: '' })
    issues('github').click()
    commitPrompt()
    expect(onCommit).toHaveBeenCalledWith(expect.objectContaining({ issuesEnabled: true, issueSource: 'github' }))
  })
})

describe('the pull requests picker', () => {
  const option = (filter: PullRequestFilter): HTMLInputElement =>
    getByRole(getByRole(document.body, 'radiogroup', { name: 'Pull Requests' }), 'radio', {
      name: { all: 'All', mine: 'Mine', noPullRequests: 'Off' }[filter],
    }) as HTMLInputElement
  const base = { issuesEnabled: true, issueSource: 'github' as const, fizzyBoardID: '' }

  it('offers All, Mine and Off, in that order', () => {
    open()
    const group = getByRole(document.body, 'radiogroup', { name: 'Pull Requests' })
    expect(queryAllByRole(group, 'radio').map(nameOf)).toEqual(['All', 'Mine', 'Off'])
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
