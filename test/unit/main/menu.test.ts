import type { BaseWindow, MenuItemConstructorOptions } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { menuTemplate } from '../../../src/main/menu.ts'
import type { MenuChannel } from '../../../src/shared/menu.ts'

function submenuOf(template: MenuItemConstructorOptions[], label: string): MenuItemConstructorOptions[] {
  const submenu = template.find((item) => item.label === label)?.submenu
  return Array.isArray(submenu) ? submenu : []
}

function flatten(template: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return template.flatMap((item) => [item, ...(Array.isArray(item.submenu) ? flatten(item.submenu) : [])])
}

/** Electron calls a handler as `(menuItem, browserWindow, event)`; a test cannot make a real `MenuItem`. */
function invoke(item: MenuItemConstructorOptions, clickedIn?: BaseWindow, checked = false): void {
  ;(item.click as unknown as (item: unknown, clickedIn: BaseWindow | undefined) => void)({ checked }, clickedIn)
}

function rolesOf(items: MenuItemConstructorOptions[]): Array<string | undefined> {
  return items.map((item) => item.role)
}

describe('menuTemplate', () => {
  it('binds each accelerator to its channel', () => {
    const send = vi.fn<(channel: MenuChannel, clickedIn: BaseWindow | undefined) => void>()
    const bound = new Map<string, MenuChannel>()
    for (const item of flatten(menuTemplate(send))) {
      if (item.accelerator === undefined || item.click === undefined) continue
      send.mockClear()
      invoke(item)
      expect(send).toHaveBeenCalledTimes(1)
      bound.set(item.accelerator, send.mock.calls[0]![0])
    }

    expect(Object.fromEntries(bound)).toEqual({
      'Ctrl+Cmd+[': 'menu:selectPrevious',
      'Ctrl+Cmd+]': 'menu:selectNext',
      'Cmd+2': 'menu:focusClaude',
      'Cmd+3': 'menu:focusShell',
      'Cmd+N': 'menu:addWorkspace',
      'Cmd+S': 'menu:save',
      'Cmd+W': 'menu:closeTab',
    })
  })

  // Electron hands the handler the window the item was clicked in, and hands it `undefined` when
  // no window is focused — a minimised one, whose menu bar still fires the accelerator. Passing it
  // on is what lets `main.ts` fall back to a window that exists instead of sending nowhere.
  it('passes on the window the item was clicked in, and its absence', () => {
    const send = vi.fn<(channel: MenuChannel, clickedIn: BaseWindow | undefined) => void>()
    const next = submenuOf(menuTemplate(send), 'View').find((item) => item.label === 'Next Workspace')
    const clickedIn = {} as BaseWindow

    invoke(next!, clickedIn)
    expect(send).toHaveBeenLastCalledWith('menu:selectNext', clickedIn, false)

    invoke(next!)
    expect(send).toHaveBeenLastCalledWith('menu:selectNext', undefined, false)
  })

  // Replacing the default menu is what removes ⌘C, ⌘V and ⌘Q from the whole app. A terminal you
  // cannot copy out of is not usable, so the standard roles are a contract, not decoration.
  it('keeps the standard Edit roles', () => {
    const roles = rolesOf(submenuOf(menuTemplate(vi.fn()), 'Edit'))
    for (const role of ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']) {
      expect(roles).toContain(role)
    }
  })

  it('keeps the app menu, with quit', () => {
    expect(rolesOf(submenuOf(menuTemplate(vi.fn()), 'StewardX'))).toContain('quit')
  })

  // P9-R8: no key equivalent, never disabled, as Steward's; main runs it through the quit guard.
  it('offers Restart StewardX right above Quit, sending menu:restart', () => {
    const send = vi.fn<(channel: MenuChannel, clickedIn: BaseWindow | undefined) => void>()
    const app = submenuOf(menuTemplate(send), 'StewardX')
    const index = app.findIndex((item) => item.label === 'Restart StewardX')
    const item = app[index]!
    expect(app[index + 1]?.role).toBe('quit')
    expect(item.accelerator).toBeUndefined()
    invoke(item)
    expect(send.mock.calls[0]?.[0]).toBe('menu:restart')
  })

  // Cmd-W is in the File menu, not in `windowMenu` — Electron 44's `windowMenu` is Minimize, Zoom
  // and Bring All to Front. Spelling the File menu out to make room for Save is what could lose it.
  it('keeps the File and Window menus, so Cmd-M survives', () => {
    const template = menuTemplate(vi.fn())
    expect(rolesOf(template)).toEqual(expect.arrayContaining(['windowMenu']))
    expect(rolesOf(submenuOf(template, 'File'))).toContain('close')
  })

  // Close Tab takes Cmd-W, so Close Window has to move off it: two items on one accelerator would
  // show the key twice and let the menu order, not the tab set, decide which one the press reaches.
  it('gives Close Window Shift+Cmd+W, leaving Cmd+W to the tab', () => {
    const file = submenuOf(menuTemplate(vi.fn()), 'File')
    expect(file.find((item) => item.role === 'close')?.accelerator).toBe('Shift+Cmd+W')
    expect(file.filter((item) => item.accelerator === 'Cmd+W').map((item) => item.label)).toEqual(['Close Tab'])
  })

  // The default View menu went with the default menu. Devtools is the one that bites: StewardX runs
  // unpackaged in dev, and there would be no keyboard route to the inspector.
  it('keeps the standard View roles, but not reload', () => {
    const roles = rolesOf(submenuOf(menuTemplate(vi.fn()), 'View'))
    for (const role of ['toggleDevTools', 'togglefullscreen', 'resetZoom', 'zoomIn', 'zoomOut']) {
      expect(roles).toContain(role)
    }
    // Cmd-R would throw both xterm views away.
    expect(rolesOf(flatten(menuTemplate(vi.fn())))).not.toContain('reload')
  })

  // ⌘1 is Steward's Focus Editor and StewardX has no editor until Phase 3.
  it('leaves Cmd+1 unregistered', () => {
    const accelerators = flatten(menuTemplate(vi.fn())).map((item) => item.accelerator)
    expect(accelerators).not.toContain('Cmd+1')
  })
  // Both toggles are checkboxes, so the menu shows what the app is currently doing. Electron flips
  // `checked` before the handler runs, which is why the new value can be read off the item rather
  // than tracked beside it.
  it('starts the two View toggles at the persisted settings and reports the flipped value', () => {
    const send = vi.fn<(channel: MenuChannel, clickedIn: BaseWindow | undefined, checked: boolean) => void>()
    const view = submenuOf(menuTemplate(send, { fileTreeVisible: false, wordWrap: true }), 'View')

    const tree = view.find((item) => item.label === 'Show File Tree')
    const wrap = view.find((item) => item.label === 'Word Wrap')
    expect(tree?.type).toBe('checkbox')
    expect(tree?.checked).toBe(false)
    expect(wrap?.type).toBe('checkbox')
    expect(wrap?.checked).toBe(true)

    invoke(tree!, undefined, true)
    expect(send).toHaveBeenLastCalledWith('menu:toggleFileTree', undefined, true)
    invoke(wrap!, undefined, false)
    expect(send).toHaveBeenLastCalledWith('menu:toggleWordWrap', undefined, false)
  })

  // No accelerator: a rare, destructive command should not be one keystroke away.
  it('offers Re-import from Steward…, unbound to any key, that sends its channel', () => {
    const send = vi.fn<(channel: MenuChannel, clickedIn: BaseWindow | undefined) => void>()
    const file = submenuOf(menuTemplate(send), 'File')
    const item = file.find((entry) => entry.label === 'Re-import from Steward…')

    expect(item).toBeDefined()
    expect(item?.accelerator).toBeUndefined()
    // Between Save and Close Tab, each behind its own separator — not appended at the end, where a
    // destructive command would sit next to Close Window.
    const labels = file.map((entry) => entry.label ?? entry.type ?? entry.role)
    expect(labels.slice(0, 7)).toEqual([
      'Add Workspace…',
      'separator',
      'Save',
      'separator',
      'Re-import from Steward…',
      'separator',
      'Close Tab',
    ])

    invoke(item!)
    expect(send).toHaveBeenCalledWith('menu:reimportFromSteward', undefined, false)
  })

  // A renderer command, unlike File ▸ Re-import: without the forward in `main.ts` the modal would
  // have no way to open at all.
  it('offers View ▸ Show Archived Worktrees, unbound to any key, that sends its channel', () => {
    const send = vi.fn<(channel: MenuChannel, clickedIn: BaseWindow | undefined) => void>()
    const item = submenuOf(menuTemplate(send), 'View').find((entry) => entry.label === 'Show Archived Worktrees')

    expect(item).toBeDefined()
    expect(item?.accelerator).toBeUndefined()

    invoke(item!)
    expect(send).toHaveBeenCalledWith('menu:showArchived', undefined, false)
  })

  // Reachable from the sidebar's right-click too (P5-R48), so no accelerator here either.
  it('offers File ▸ Workspace Settings…, unbound to any key, that sends its channel', () => {
    const send = vi.fn<(channel: MenuChannel, clickedIn: BaseWindow | undefined) => void>()
    const item = submenuOf(menuTemplate(send), 'File').find((entry) => entry.label === 'Workspace Settings…')

    expect(item).toBeDefined()
    expect(item?.accelerator).toBeUndefined()

    invoke(item!)
    expect(send).toHaveBeenCalledWith('menu:openSettings', undefined, false)
  })

  it('shows the left column and wraps nothing when nothing has been persisted yet', () => {
    const view = submenuOf(menuTemplate(vi.fn()), 'View')
    expect(view.find((item) => item.label === 'Show File Tree')?.checked).toBe(true)
    expect(view.find((item) => item.label === 'Word Wrap')?.checked).toBe(false)
  })
})
