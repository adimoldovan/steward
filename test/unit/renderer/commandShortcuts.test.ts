import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindCommandShortcuts, isBareCommandKeydown } from '../../../src/renderer/commandShortcuts.ts'
import { openContextMenu } from '../../../src/renderer/fileTreeMenu.ts'
import { registerOverlay } from '../../../src/renderer/overlay.ts'
import type { StewardXApi } from '../../../src/preload/preload.ts'
import { sessionKey } from '../../../src/shared/session.ts'
import type { Workspace, WorkspaceCommand } from '../../../src/shared/workspace.ts'

function workspace(commands: WorkspaceCommand[]): Workspace {
  return {
    id: 'ws-1',
    name: 'steward',
    path: '/Users/adi/code/steward',
    parentID: null,
    group: null,
    archivedAt: null,
    plainWorktree: false,
    claudeCommand: null,
    remoteCommand: null,
    ghCommand: null,
    browserURL: null,
    workStatus: null,
    autoPullOnActivate: null,
    issuesEnabled: null,
    issueSource: null,
    fizzyBoardID: null,
    pullRequestsEnabled: null,
    pullRequestsFilter: null,
    commands,
  }
}

function command(name: string, body: string, shortcut: string | null): WorkspaceCommand {
  return { name, command: body, shortcut }
}

let writes: Array<{ key: string; data: string }>

function stubTerminalsWrite(): void {
  writes = []
  vi.stubGlobal('stewardx', {
    terminals: { write: (key: string, data: string) => writes.push({ key, data }) },
  } as unknown as StewardXApi)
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
  unbinders.push(bindCommandShortcuts(getWorkspace))
}

afterEach(() => {
  for (const unbind of unbinders) unbind()
  unbinders = []
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

describe('bindCommandShortcuts', () => {
  it('runs the command whose shortcut matches, as the rooted shell line, and claims the event', () => {
    stubTerminalsWrite()
    const ws = workspace([command('build', 'make build', 'cmd+shift+b')])
    bind(() => ws)

    const event = dispatch(keydown({ key: 'B', code: 'KeyB', metaKey: true, shiftKey: true }))

    expect(writes).toEqual([{ key: sessionKey('ws-1', 'shell'), data: "( cd '/Users/adi/code/steward' && make build )\n" }])
    // MUTATION: dropping `event.preventDefault()` on a match leaves this red.
    expect(event.defaultPrevented).toBe(true)
  })

  // MUTATION: dropping the `event.shiftKey === shortcut.modifiers.shift` term from `matches()`
  // leaves this red — ⌘D is a legal shortcut (`d` is not in `BARE_COMMAND_RESERVED_KEYS`), so a
  // loose comparison would let ⇧⌘D fire it too, the same family of bug as the ⇧⌘K collision.
  it('does not run a bare-⌘ shortcut when Shift is also held', () => {
    stubTerminalsWrite()
    const ws = workspace([command('build', 'make build', 'cmd+d')])
    bind(() => ws)

    dispatch(keydown({ key: 'D', code: 'KeyD', metaKey: true, shiftKey: true }))
    expect(writes).toEqual([])

    dispatch(keydown({ key: 'd', code: 'KeyD', metaKey: true }))
    expect(writes).toHaveLength(1)
  })

  // MUTATION: registering the listener with `capture: false` (both bind and unbind) leaves this
  // red — capture phase is what lets a shortcut beat a focused terminal's own key handling, and a
  // bubble-phase listener on `document` never sees an event dispatched with `bubbles: false`.
  it('binds in the capture phase, so it still sees a non-bubbling keydown from deep in the tree', () => {
    stubTerminalsWrite()
    const ws = workspace([command('build', 'make build', 'cmd+shift+b')])
    bind(() => ws)
    const target = document.createElement('div')
    document.body.append(target)

    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'B', code: 'KeyB', metaKey: true, shiftKey: true, bubbles: false }))

    expect(writes).toHaveLength(1)
  })

  // MUTATION: comparing `event.key` directly instead of through `characterFor` (which reads
  // `event.code` for a letter/digit) leaves this red — Shift+9 reports `key: '('` on a US layout,
  // not `'9'`, so a naive comparison would never match a `cmd+shift+9` shortcut.
  it('matches a shifted digit by its physical key, not the shifted symbol `event.key` reports', () => {
    stubTerminalsWrite()
    const ws = workspace([command('nine', 'echo nine', 'cmd+shift+9')])
    bind(() => ws)

    dispatch(keydown({ key: '(', code: 'Digit9', metaKey: true, shiftKey: true }))

    expect(writes).toHaveLength(1)
  })

  it('ignores a shortcut that does not parse, silently', () => {
    stubTerminalsWrite()
    const ws = workspace([command('build', 'make build', 'not a shortcut')])
    bind(() => ws)

    dispatch(keydown({ key: 'B', code: 'KeyB', metaKey: true, shiftKey: true }))

    expect(writes).toEqual([])
  })

  // MUTATION: iterating in reverse, or taking the last match instead of the first, leaves this red.
  it('resolves two commands sharing a shortcut by position: the first wins', () => {
    stubTerminalsWrite()
    const first = command('first', 'echo first', 'cmd+shift+b')
    const second = command('second', 'echo second', 'cmd+shift+b')
    const ws = workspace([first, second])
    bind(() => ws)

    dispatch(keydown({ key: 'B', code: 'KeyB', metaKey: true, shiftKey: true }))

    expect(writes).toEqual([{ key: sessionKey('ws-1', 'shell'), data: "( cd '/Users/adi/code/steward' && echo first )\n" }])
  })

  it('does nothing with no workspace selected', () => {
    stubTerminalsWrite()
    bind(() => null)

    dispatch(keydown({ key: 'B', code: 'KeyB', metaKey: true, shiftKey: true }))

    expect(writes).toEqual([])
  })

  // MUTATION: dropping the `isOverlayOpen()` guard leaves this red — the shortcut would fire while
  // any registered overlay (palette, settings prompt, name prompt, context menu, archived-worktrees
  // modal) owns the keyboard, the exact thing the brief refuses.
  it('does not fire while a registered overlay is open', () => {
    stubTerminalsWrite()
    const ws = workspace([command('build', 'make build', 'cmd+shift+b')])
    bind(() => ws)
    const unregister = registerOverlay()

    dispatch(keydown({ key: 'B', code: 'KeyB', metaKey: true, shiftKey: true }))

    expect(writes).toEqual([])
    unregister()
  })

  // MUTATION: `overlayOpen()`'s old hand-maintained `OVERLAY_SELECTOR` omitted `.file-tree-menu` —
  // a shortcut fired straight through an open context menu. `openContextMenu` now registers with
  // the same owner as the other three overlays, so this stays red if that registration is dropped.
  it('does not fire while a context menu is open — the selector this replaced missed this one', () => {
    stubTerminalsWrite()
    const ws = workspace([command('build', 'make build', 'cmd+shift+b')])
    bind(() => ws)
    const closeMenu = openContextMenu(new MouseEvent('contextmenu', { clientX: 0, clientY: 0, cancelable: true }), [
      { label: 'X', run: () => {} },
    ])

    dispatch(keydown({ key: 'B', code: 'KeyB', metaKey: true, shiftKey: true }))

    expect(writes).toEqual([])
    closeMenu()
  })

  it('runs again once the overlay closes', () => {
    stubTerminalsWrite()
    const ws = workspace([command('build', 'make build', 'cmd+shift+b')])
    bind(() => ws)
    const unregister = registerOverlay()
    unregister()

    dispatch(keydown({ key: 'B', code: 'KeyB', metaKey: true, shiftKey: true }))

    expect(writes).toHaveLength(1)
  })

  // MUTATION: matching on the character alone (dropping the Ctrl/⌘ check) leaves this red — Task
  // 8's parser already refuses ⌃⌘[ and ⌃⌘] at entry (fact 15), so no command can hold them, but a
  // dispatcher that matched loosely could still swallow the keystroke Previous/Next Workspace owns.
  it('does not swallow ⌃⌘[ / ⌃⌘] — nothing runs and the event is left unprevented', () => {
    stubTerminalsWrite()
    const ws = workspace([command('build', 'make build', 'cmd+shift+b')])
    bind(() => ws)

    const event = dispatch(keydown({ key: '[', code: 'BracketLeft', metaKey: true, ctrlKey: true }))

    expect(writes).toEqual([])
    expect(event.defaultPrevented).toBe(false)
  })

  it('unbind stops the listener from running any further commands', () => {
    stubTerminalsWrite()
    const ws = workspace([command('build', 'make build', 'cmd+shift+b')])
    const unbind = bindCommandShortcuts(() => ws)
    unbind()

    dispatch(keydown({ key: 'B', code: 'KeyB', metaKey: true, shiftKey: true }))

    expect(writes).toEqual([])
  })
})

describe('isBareCommandKeydown', () => {
  it('is true for bare ⌘K', () => {
    expect(isBareCommandKeydown(keydown({ key: 'k', metaKey: true }), 'k')).toBe(true)
  })

  // MUTATION: dropping the shift check (the task 9b defect this closes) leaves this red — ⇧⌘K
  // would still read as the bare palette toggle and collide with a command bound to it.
  it('is false for ⇧⌘K', () => {
    expect(isBareCommandKeydown(keydown({ key: 'K', metaKey: true, shiftKey: true }), 'k')).toBe(false)
  })

  it('is false for ⌃⌘K and ⌥⌘K', () => {
    expect(isBareCommandKeydown(keydown({ key: 'k', metaKey: true, ctrlKey: true }), 'k')).toBe(false)
    expect(isBareCommandKeydown(keydown({ key: 'k', metaKey: true, altKey: true }), 'k')).toBe(false)
  })

  it('is false without ⌘ at all', () => {
    expect(isBareCommandKeydown(keydown({ key: 'k' }), 'k')).toBe(false)
  })

  it('is false for the wrong key', () => {
    expect(isBareCommandKeydown(keydown({ key: 'j', metaKey: true }), 'k')).toBe(false)
  })
})
