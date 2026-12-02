import { afterEach, describe, expect, it, vi } from 'vitest'
import { openCommandPalette, type CommandPaletteOptions } from '../../../src/renderer/commandPalette.ts'
import type { PaletteFileMatch } from '../../../src/shared/commandPalette.ts'
import type { StewardApi } from '../../../src/preload/preload.ts'
import { getByRole, nameOf, queryAllByRole, queryByRole, queryByText } from '../helpers/query.ts'
import { stubStewardApi } from '../helpers/stewardApi.ts'
import type { Workspace, WorkspaceCommand } from '../../../src/shared/workspace.ts'

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: 'ws-1',
    name: 'steward',
    path: '/Users/me/code/steward',
    parentID: null,
    group: null,
    archivedAt: null,
    plainWorktree: false,
    claudeCommand: null,
    remoteCommand: null,
    ghCommand: null,
    browserURL: null,
    workStatus: null,
    parked: false,
    autoPullOnActivate: null,
    issuesEnabled: null,
    issueSource: null,
    fizzyBoardID: null,
    pullRequestsEnabled: null,
    pullRequestsFilter: null,
    commands: null,
    ...overrides,
  }
}

function command(name: string, body: string, shortcut: string | null = null): WorkspaceCommand {
  return { name, command: body, shortcut }
}

interface Harness {
  /** The name of every command the palette ran, in order. */
  runs: string[]
  /** Every `workspaceID` `files.enumerate` was called with, in order. */
  enumerateCalls: string[]
  files: PaletteFileMatch[]
}

let harness: Harness

function stubApi(): StewardApi {
  harness = { runs: [], enumerateCalls: [], files: [] }
  return stubStewardApi({
    files: {
      enumerate: (workspaceID) => {
        harness.enumerateCalls.push(workspaceID)
        return Promise.resolve(harness.files)
      },
    },
  })
}

function opts(overrides: Partial<CommandPaletteOptions> = {}): CommandPaletteOptions {
  return {
    onOpenFile: () => {},
    onClose: () => {},
    onRunCommand: (command) => harness.runs.push(command.name),
    ...overrides,
  }
}

function rowTitles(): string[] {
  return paletteRows().map((el) => nameOf(el))
}

function headers(): string[] {
  return queryAllByRole(getByRole(document, 'listbox', { name: 'Results' }), 'group').map((el) => el.querySelector('[aria-hidden="true"]')?.textContent ?? '')
}

function paletteRows(): HTMLElement[] {
  return queryAllByRole(document, 'option')
}

function selectedIndex(): number {
  return paletteRows().findIndex((el) => el.getAttribute('aria-selected') === 'true')
}

function field(): HTMLInputElement {
  return getByRole(document, 'combobox', { name: 'Search commands & files' }) as HTMLInputElement
}

function press(key: string): void {
  field().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
}

function type(text: string): void {
  field().value = text
  field().dispatchEvent(new Event('input', { bubbles: true }))
}

afterEach(() => {
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

describe('openCommandPalette', () => {
  it('opens on the full command list, in input order, with no files and row 0 highlighted', async () => {
    vi.stubGlobal('steward', stubApi())
    harness.files = [{ path: '/repo/Main.swift', relativePath: 'Main.swift' }]
    const ws = workspace({ commands: [command('test', 'swift test'), command('build', 'make build')] })

    openCommandPalette(ws, opts())
    await tick()

    expect(headers()).toEqual(['Commands'])
    expect(rowTitles()).toEqual(['test', 'build'])
    expect(selectedIndex()).toBe(0)
  })

  it('enumerates files once per opening and only re-filters the cached list on each keystroke', async () => {
    vi.stubGlobal('steward', stubApi())
    harness.files = [
      { path: '/repo/Main.swift', relativePath: 'Main.swift' },
      { path: '/repo/other.txt', relativePath: 'other.txt' },
    ]
    const ws = workspace({ commands: [command('build', 'make build')] })

    openCommandPalette(ws, opts())
    await tick()

    type('m')
    type('ma')
    type('mai')
    await tick()

    // Once, and for this workspace — not, say, an empty id a stub would silently accept.
    expect(harness.enumerateCalls).toEqual([ws.id])
    expect(rowTitles()).toEqual(['Main.swift'])
  })

  it('lists commands before files, each under its own header', async () => {
    vi.stubGlobal('steward', stubApi())
    harness.files = [{ path: '/repo/build.sh', relativePath: 'build.sh' }]
    const ws = workspace({ commands: [command('build', 'make build')] })

    openCommandPalette(ws, opts())
    await tick()
    type('build')
    await tick()

    expect(headers()).toEqual(['Commands', 'Files'])
    expect(rowTitles()).toEqual(['build', 'build.sh'])
  })

  it('clamps the highlight at both ends instead of wrapping', async () => {
    vi.stubGlobal('steward', stubApi())
    const ws = workspace({ commands: [command('a', 'echo a'), command('b', 'echo b')] })

    openCommandPalette(ws, opts())
    await tick()

    press('ArrowUp')
    expect(selectedIndex()).toBe(0)

    press('ArrowDown')
    expect(selectedIndex()).toBe(1)
    press('ArrowDown')
    expect(selectedIndex()).toBe(1)
  })

  // Hovering used to call the same full `render()` a keystroke does, rebuilding
  // every row element on each mouse move across the list. Pinning it against DOM node identity,
  // not just `selectedIndex()`, is the point — a regressed hover handler could still move the
  // class to the right row while replacing every element to do it.
  it('hovering a row toggles the selected class on the existing elements, without rebuilding the list', async () => {
    vi.stubGlobal('steward', stubApi())
    const ws = workspace({ commands: [command('a', 'echo a'), command('b', 'echo b')] })

    openCommandPalette(ws, opts())
    await tick()
    const before = paletteRows()
    expect(selectedIndex()).toBe(0)

    before[1]!.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))

    expect(selectedIndex()).toBe(1)
    const after = paletteRows()
    expect(after[0]).toBe(before[0])
    expect(after[1]).toBe(before[1])

    // The point of hover-to-select, not just hover-to-highlight: Enter must run the hovered row.
    press('Enter')
    expect(harness.runs).toEqual(['b'])
  })

  it('resets the highlight to row 0 on every keystroke, not just when the palette opens', async () => {
    vi.stubGlobal('steward', stubApi())
    const ws = workspace({ commands: [command('alpha', 'echo a'), command('beta', 'echo b')] })

    openCommandPalette(ws, opts())
    await tick()

    press('ArrowDown')
    expect(selectedIndex()).toBe(1)

    // Narrows the rows from two to one — a stale highlight (still 1) would point past the new
    // list's only row and Enter would run nothing, or the wrong command once more rows come back.
    type('beta')
    expect(rowTitles()).toEqual(['beta'])
    expect(selectedIndex()).toBe(0)
  })

  it('points the field at the highlighted row, so a screen reader follows the arrows and the pointer', async () => {
    vi.stubGlobal('steward', stubApi())
    const ws = workspace({ commands: [command('a', 'echo a'), command('b', 'echo b')] })

    openCommandPalette(ws, opts())
    await tick()
    const active = (): string | null => field().getAttribute('aria-activedescendant')
    expect(field().getAttribute('aria-controls')).toBe(getByRole(document, 'listbox', { name: 'Results' }).id)
    expect(field().getAttribute('aria-expanded')).toBe('true')
    expect(active()).toBe(paletteRows()[0]!.id)

    press('ArrowDown')
    expect(active()).toBe(paletteRows()[1]!.id)

    paletteRows()[0]!.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))
    expect(active()).toBe(paletteRows()[0]!.id)

    type('nothing matches this')
    expect(active()).toBeNull()
    expect(field().getAttribute('aria-expanded')).toBe('false')
  })

  it('keeps the empty message out of the listbox, which may hold only options and groups', async () => {
    vi.stubGlobal('steward', stubApi())
    openCommandPalette(workspace({ commands: [command('build', 'make build')] }), opts())
    await tick()

    type('nothing matches this')
    const message = queryByText(document, 'No matching commands or files.')
    expect(message).not.toBeNull()
    expect(message!.hidden).toBe(false)
    expect(message!.closest('[role="listbox"]')).toBeNull()
    expect(getByRole(document, 'listbox', { name: 'Results' }).hidden).toBe(true)

    type('build')
    expect(rowTitles()).toEqual(['build'])
    expect(message!.hidden).toBe(true)
    expect(getByRole(document, 'listbox', { name: 'Results' }).hidden).toBe(false)
  })

  it('runs the highlighted command, then closes', async () => {
    vi.stubGlobal('steward', stubApi())
    const ws = workspace({ commands: [command('build', 'make build')] })
    const onClose = vi.fn()

    openCommandPalette(ws, opts({ onClose }))
    await tick()
    press('Enter')

    expect(harness.runs).toEqual(['build'])
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(queryByRole(document, 'dialog', { name: 'Command Palette' })).toBeNull()
  })

  it('opens and pins the highlighted file, the same as the browser double-click, then closes', async () => {
    vi.stubGlobal('steward', stubApi())
    harness.files = [{ path: '/repo/notes.txt', relativePath: 'notes.txt' }]
    const ws = workspace({ commands: [] })
    const onOpenFile = vi.fn()
    const onClose = vi.fn()

    openCommandPalette(ws, opts({ onOpenFile, onClose }))
    await tick()
    type('notes')
    await tick()
    press('Enter')

    expect(onOpenFile).toHaveBeenCalledWith('/repo/notes.txt')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('does nothing on Enter when there are no rows', async () => {
    vi.stubGlobal('steward', stubApi())
    const ws = workspace({ commands: [] })
    const onOpenFile = vi.fn()
    const onClose = vi.fn()

    openCommandPalette(ws, opts({ onOpenFile, onClose }))
    await tick()
    type('nothing matches this')
    await tick()
    press('Enter')

    expect(onOpenFile).not.toHaveBeenCalled()
    expect(harness.runs).toEqual([])
    expect(onClose).not.toHaveBeenCalled()
    expect(queryByRole(document, 'dialog', { name: 'Command Palette' })).not.toBeNull()
  })

  it('closes on Escape and on an outside click, telling its owner each time', async () => {
    vi.stubGlobal('steward', stubApi())
    const onClose = vi.fn()
    openCommandPalette(workspace({ commands: [] }), opts({ onClose }))
    await tick()

    press('Escape')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(queryByRole(document, 'dialog', { name: 'Command Palette' })).toBeNull()

    openCommandPalette(workspace({ commands: [] }), opts({ onClose }))
    await tick()
    getByRole(document, 'dialog', { name: 'Command Palette' }).dispatchEvent(new Event('mousedown', { bubbles: true }))
    expect(onClose).toHaveBeenCalledTimes(2)
    expect(queryByRole(document, 'dialog', { name: 'Command Palette' })).toBeNull()
  })

  // MUTATION: binding Escape to the search field alone (as this used to) instead of the document
  // leaves this red — once focus leaves the field, Escape must still close the palette.
  it('closes on Escape even after focus has left the search field', async () => {
    vi.stubGlobal('steward', stubApi())
    const onClose = vi.fn()
    openCommandPalette(workspace({ commands: [] }), opts({ onClose }))
    await tick()
    field().blur()

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(queryByRole(document, 'dialog', { name: 'Command Palette' })).toBeNull()
  })

  it('shows a command row its parsed shortcut', async () => {
    vi.stubGlobal('steward', stubApi())
    const ws = workspace({ commands: [command('build', 'make build', 'cmd+shift+b')] })

    openCommandPalette(ws, opts())
    await tick()

    expect(queryByText(getByRole(document, 'option', { name: 'build' }), '⇧⌘B')).not.toBeNull()
  })

  it('the returned closer is idempotent and callable directly, as the ⌘K toggle uses it', async () => {
    vi.stubGlobal('steward', stubApi())
    const onClose = vi.fn()
    const close = openCommandPalette(workspace({ commands: [] }), opts({ onClose }))
    await tick()

    close()
    close()

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(queryByRole(document, 'dialog', { name: 'Command Palette' })).toBeNull()
  })
})
