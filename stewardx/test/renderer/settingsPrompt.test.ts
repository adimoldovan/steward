import { afterEach, describe, expect, it, vi } from 'vitest'
import { openSettingsPrompt } from '../../src/renderer/settingsPrompt.ts'
import type { WorkspaceCommand } from '../../src/shared/workspace.ts'

/**
 * Task 10a: the settings prompt's Commands section, driven through `openSettingsPrompt` directly —
 * the same style `fileTreeMenu.test.ts` uses for `openContextMenu` — rather than through the whole
 * sidebar, since nothing here needs a workspace row.
 */

function settingsEvent(): MouseEvent {
  return new MouseEvent('contextmenu', { clientX: 10, clientY: 10, bubbles: true, cancelable: true })
}

function open(commands: readonly WorkspaceCommand[] = []): ReturnType<typeof vi.fn> {
  const onCommit = vi.fn()
  openSettingsPrompt(settingsEvent(), {
    initial: { claudeCommand: '', remoteCommand: '', commands },
    showRemoteCommand: true,
    onCommit,
  })
  return onCommit
}

function field(placeholder: string): HTMLInputElement {
  const el = document.querySelector(`input[placeholder="${placeholder}"]`)
  expect(el, `expected an input with placeholder "${placeholder}"`).not.toBeNull()
  return el as HTMLInputElement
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

    expect(errorMessage()).toBe('That shortcut is reserved by the system or app. Try another key or modifiers, e.g. cmd+shift+b.')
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
})
