import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindCommandShortcuts, isBareCommandKeydown } from '../../../src/renderer/commandShortcuts.ts'
import { openContextMenu } from '../../../src/renderer/fileTreeMenu.ts'
import { registerOverlay } from '../../../src/renderer/overlay.ts'
import type { Workspace, WorkspaceCommand } from '../../../src/shared/workspace.ts'
import { workspace as makeWorkspace } from '../helpers/workspace.ts'

function workspace(commands: WorkspaceCommand[]): Workspace {
  return makeWorkspace({ id: 'ws-1', name: 'steward', path: '/Users/me/code/steward', commands })
}

function command(name: string, body: string, shortcut: string | null): WorkspaceCommand {
  return { name, command: body, shortcut }
}

/** The name of every command a shortcut ran, in order. */
let runs: string[] = []

function resetRuns(): void {
  runs = []
}

/** A real `KeyboardEvent`, `code` included — happy-dom supports the init dict member, and
 * `commandShortcuts.ts` needs it to tell Shift+9 (`code: 'Digit9'`, `key: '('`) from a bare `9`. */
function keydown(init: KeyboardEventInit): KeyboardEvent {
  return new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
}

function dispatch(event: KeyboardEvent): KeyboardEvent {
  document.dispatchEvent(event)
  return event
}

/** Every unbinder `bind()` produced this test, torn down in `afterEach` regardless of whether an
 * assertion threw first — a listener a failed assertion left bound would otherwise leak into every
 * later test in the file and multiply their writes, since `document`'s capture list outlives it. */
let unbinders: Array<() => void> = []

function bind(getWorkspace: () => Workspace | null): void {
  unbinders.push(bindCommandShortcuts(getWorkspace, (command) => runs.push(command.name)))
}

afterEach(() => {
  for (const unbind of unbinders) unbind()
  unbinders = []
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

describe('bindCommandShortcuts', () => {
  it('runs the command whose shortcut matches, and claims the event', () => {
    resetRuns()
    const ws = workspace([command('build', 'make build', 'cmd+shift+b')])
    bind(() => ws)

    const event = dispatch(keydown({ key: 'B', code: 'KeyB', metaKey: true, shiftKey: true }))

    expect(runs).toEqual(['build'])
    // MUTATION: dropping `event.preventDefault()` on a match leaves this red.
    expect(event.defaultPrevented).toBe(true)
  })

  // MUTATION: dropping the `event.shiftKey === shortcut.modifiers.shift` term from `matches()`
  // leaves this red — ⌘D is a legal shortcut (`d` is not in `BARE_COMMAND_RESERVED_KEYS`), so a
  // loose comparison would let ⇧⌘D fire it too, the same family of bug as the ⇧⌘K collision.
  it('does not run a bare-⌘ shortcut when Shift is also held', () => {
    resetRuns()
    const ws = workspace([command('build', 'make build', 'cmd+d')])
    bind(() => ws)

    dispatch(keydown({ key: 'D', code: 'KeyD', metaKey: true, shiftKey: true }))
    expect(runs).toEqual([])

    dispatch(keydown({ key: 'd', code: 'KeyD', metaKey: true }))
    expect(runs).toHaveLength(1)
  })

  // MUTATION: registering the listener with `capture: false` (both bind and unbind) leaves this
  // red — capture phase is what lets a shortcut beat a focused terminal's own key handling, and a
  // bubble-phase listener on `document` never sees an event dispatched with `bubbles: false`.
  it('binds in the capture phase, so it still sees a non-bubbling keydown from deep in the tree', () => {
    resetRuns()
    const ws = workspace([command('build', 'make build', 'cmd+shift+b')])
    bind(() => ws)
    const target = document.createElement('div')
    document.body.append(target)

    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'B', code: 'KeyB', metaKey: true, shiftKey: true, bubbles: false }))

    expect(runs).toHaveLength(1)
  })

  // MUTATION: comparing `event.key` directly instead of through `characterFor` (which reads
  // `event.code` for a letter/digit) leaves this red — Shift+9 reports `key: '('` on a US layout,
  // not `'9'`, so a naive comparison would never match a `cmd+shift+9` shortcut.
  it('matches a shifted digit by its physical key, not the shifted symbol `event.key` reports', () => {
    resetRuns()
    const ws = workspace([command('nine', 'echo nine', 'cmd+shift+9')])
    bind(() => ws)

    dispatch(keydown({ key: '(', code: 'Digit9', metaKey: true, shiftKey: true }))

    expect(runs).toHaveLength(1)
  })

  it('ignores a shortcut that does not parse, silently', () => {
    resetRuns()
    const ws = workspace([command('build', 'make build', 'not a shortcut'), command('test', 'make test', 'cmd+shift+t')])
    bind(() => ws)

    dispatch(keydown({ key: 'B', code: 'KeyB', metaKey: true, shiftKey: true }))
    expect(runs).toEqual([])

    dispatch(keydown({ key: 'T', code: 'KeyT', metaKey: true, shiftKey: true }))
    expect(runs).toEqual(['test'])
  })

  // MUTATION: iterating in reverse, or taking the last match instead of the first, leaves this red.
  it('resolves two commands sharing a shortcut by position: the first wins', () => {
    resetRuns()
    const first = command('first', 'echo first', 'cmd+shift+b')
    const second = command('second', 'echo second', 'cmd+shift+b')
    const ws = workspace([first, second])
    bind(() => ws)

    dispatch(keydown({ key: 'B', code: 'KeyB', metaKey: true, shiftKey: true }))

    expect(runs).toEqual(['first'])
  })

  it('does nothing with no workspace selected', () => {
    resetRuns()
    let selected: Workspace | null = null
    bind(() => selected)

    dispatch(keydown({ key: 'B', code: 'KeyB', metaKey: true, shiftKey: true }))
    expect(runs).toEqual([])

    selected = workspace([command('build', 'make build', 'cmd+shift+b')])
    dispatch(keydown({ key: 'B', code: 'KeyB', metaKey: true, shiftKey: true }))
    expect(runs).toEqual(['build'])
  })

  // MUTATION: dropping the `isOverlayOpen()` guard leaves this red — the shortcut would fire while
  // any registered overlay (palette, settings prompt, name prompt, context menu, archived-worktrees
  // modal) owns the keyboard.
  it('does not fire while a registered overlay is open', () => {
    resetRuns()
    const ws = workspace([command('build', 'make build', 'cmd+shift+b')])
    bind(() => ws)
    const unregister = registerOverlay()

    dispatch(keydown({ key: 'B', code: 'KeyB', metaKey: true, shiftKey: true }))

    expect(runs).toEqual([])
    unregister()

    dispatch(keydown({ key: 'B', code: 'KeyB', metaKey: true, shiftKey: true }))
    expect(runs).toEqual(['build'])
  })

  // MUTATION: `overlayOpen()`'s old hand-maintained `OVERLAY_SELECTOR` omitted `.file-tree-menu` —
  // a shortcut fired straight through an open context menu. `openContextMenu` now registers with
  // the same owner as the other three overlays, so this stays red if that registration is dropped.
  it('does not fire while a context menu is open — the selector this replaced missed this one', () => {
    resetRuns()
    const ws = workspace([command('build', 'make build', 'cmd+shift+b')])
    bind(() => ws)
    const closeMenu = openContextMenu(new MouseEvent('contextmenu', { clientX: 0, clientY: 0, cancelable: true }), [
      { label: 'X', run: () => {} },
    ])

    dispatch(keydown({ key: 'B', code: 'KeyB', metaKey: true, shiftKey: true }))

    expect(runs).toEqual([])
    closeMenu()

    dispatch(keydown({ key: 'B', code: 'KeyB', metaKey: true, shiftKey: true }))
    expect(runs).toEqual(['build'])
  })

  it('runs again once the overlay closes', () => {
    resetRuns()
    const ws = workspace([command('build', 'make build', 'cmd+shift+b')])
    bind(() => ws)
    const unregister = registerOverlay()
    unregister()

    dispatch(keydown({ key: 'B', code: 'KeyB', metaKey: true, shiftKey: true }))

    expect(runs).toHaveLength(1)
  })

  // MUTATION: matching on the character alone (dropping the Ctrl/⌘ check) leaves this red — the
  // parser already refuses ⌃⌘[ and ⌃⌘] at entry, so no command can hold them, but a
  // dispatcher that matched loosely could still swallow the keystroke Previous/Next Workspace owns.
  it('does not swallow ⌃⌘[ / ⌃⌘] — nothing runs and the event is left unprevented', () => {
    resetRuns()
    const ws = workspace([command('build', 'make build', 'cmd+shift+b')])
    bind(() => ws)

    const event = dispatch(keydown({ key: '[', code: 'BracketLeft', metaKey: true, ctrlKey: true }))

    expect(runs).toEqual([])
    expect(event.defaultPrevented).toBe(false)
  })

  it('unbind stops the listener from running any further commands', () => {
    resetRuns()
    const ws = workspace([command('build', 'make build', 'cmd+shift+b')])
    const unbind = bindCommandShortcuts(() => ws, (command) => runs.push(command.name))
    dispatch(keydown({ key: 'B', code: 'KeyB', metaKey: true, shiftKey: true }))
    expect(runs).toEqual(['build'])

    unbind()
    dispatch(keydown({ key: 'B', code: 'KeyB', metaKey: true, shiftKey: true }))
    expect(runs).toEqual(['build'])
  })
})

describe('isBareCommandKeydown', () => {
  // ⇧⌘K must not read as the bare palette toggle: a command can be bound to it.
  it.each([
    { name: 'true for bare ⌘K', init: { key: 'k', metaKey: true }, expected: true },
    { name: 'false for ⇧⌘K', init: { key: 'K', metaKey: true, shiftKey: true }, expected: false },
    { name: 'false for ⌃⌘K', init: { key: 'k', metaKey: true, ctrlKey: true }, expected: false },
    { name: 'false for ⌥⌘K', init: { key: 'k', metaKey: true, altKey: true }, expected: false },
    { name: 'false without ⌘ at all', init: { key: 'k' }, expected: false },
    { name: 'false for the wrong key', init: { key: 'j', metaKey: true }, expected: false },
  ])('is $name', ({ init, expected }) => {
    expect(isBareCommandKeydown(keydown(init), 'k')).toBe(expected)
  })
})
