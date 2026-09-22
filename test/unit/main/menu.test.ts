import type { BaseWindow, MenuItemConstructorOptions } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { menuTemplate, SIDEBAR_MENU_ITEM_ID } from '../../../src/main/menu.ts'
import type { MenuChannel } from '../../../src/shared/menu.ts'
import { parse } from '../../../src/shared/commandShortcut.ts'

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
      'Cmd+B': 'menu:toggleSidebar',
      'Cmd+N': 'menu:addWorkspace',
      'Cmd+S': 'menu:save',
      'Cmd+W': 'menu:closeTab',
    })
  })

  // A native key equivalent is consumed by the menu before the keystroke reaches the renderer, so a
  // workspace command bound to the same combo would be accepted by the settings sheet and then
  // never fire. ⌘B was added to the menu without being reserved, which is what this catches next time.
  //
  // A role carries its accelerator implicitly, so the template never spells it out. These are the
  // bare-⌘ ones, read out of the shipped framework binary. `zoomIn` is ⌘+, which no shortcut string
  // can express (`cmd++` parses as malformed), so nothing can be bound to it.
  const ROLE_KEYS: Readonly<Record<string, readonly string[]>> = {
    quit: ['q'],
    hide: ['h'],
    undo: ['z'],
    cut: ['x'],
    copy: ['c'],
    paste: ['v'],
    selectAll: ['a'],
    close: ['w'],
    resetZoom: ['0'],
    zoomOut: ['-'],
    // Electron fills this one itself, so `flatten` never sees its items: Minimize is ⌘M.
    windowMenu: ['m'],
  }

  /** The rest, listed rather than left out, so a role added later cannot go quietly uncovered. */
  const NO_BARE_COMMAND = new Set([
    'about', 'services', 'hideOthers', 'unhide', 'redo', 'toggleDevTools', 'togglefullscreen', 'zoomIn',
  ])

  it('reserves every bare-⌘ accelerator it takes, spelled out or carried by a role', () => {
    const items = flatten(menuTemplate(vi.fn()))
    const roles: string[] = [...new Set(items.map((item) => item.role as string | undefined))].filter(
      (role): role is string => role !== undefined,
    )

    // Every role is accounted for one way or the other, so the table cannot quietly fall behind the
    // template — which is how ⌘H stayed uncovered while this test claimed to cover everything.
    expect(roles.filter((role) => ROLE_KEYS[role] === undefined && !NO_BARE_COMMAND.has(role))).toEqual([])

    // Every spelling Electron takes for the same key equivalent, not just the one this file happens
    // to use: `CmdOrCtrl+D` is as native a ⌘D as `Cmd+D` is.
    // Electron lower-cases each token and trims the spaces around it, so this does too. A key of
    // more than one character (`F1`, `Tab`, `Plus`) is skipped on purpose: `parse` takes a single
    // code point, so no workspace command can be bound to one and there is no collision to guard.
    const bareCommand = /^(?:Cmd|Command|CmdOrCtrl|CommandOrControl|Super|Meta)\+(.)$/i
    const spelled = items.flatMap((item) => {
      const match = bareCommand.exec((item.accelerator ?? '').replace(/\s+/g, ''))
      return match === null ? [] : [match[1]!.toLowerCase()]
    })
    const byRole = items.flatMap((item) => {
      // An explicit accelerator replaces the role's own, and is covered above.
      if (item.role === undefined || item.accelerator !== undefined) return []
      return ROLE_KEYS[item.role] ?? []
    })

    expect(spelled.length).toBeGreaterThan(0)
    expect(byRole.length).toBeGreaterThan(0)
    for (const key of [...spelled, ...byRole]) {
      expect(parse(`cmd+${key}`), `cmd+${key} is a menu accelerator and must be reserved`).toEqual({
        ok: false,
        reason: 'reservedKey',
      })
    }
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

  // No key equivalent, never disabled; main runs it through the quit guard.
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

  // ⌘1 is Steward's Focus Editor, which StewardX has no equivalent of.
  it('leaves Cmd+1 unregistered', () => {
    const accelerators = flatten(menuTemplate(vi.fn())).map((item) => item.accelerator)
    expect(accelerators).not.toContain('Cmd+1')
  })
  // Both toggles are checkboxes, so the menu shows what the app is currently doing. Electron flips
  // `checked` before the handler runs, which is why the new value can be read off the item rather
  // than tracked beside it.
  it('starts the View toggles at the persisted settings and reports the flipped value', () => {
    const send = vi.fn<(channel: MenuChannel, clickedIn: BaseWindow | undefined, checked: boolean) => void>()
    const view = submenuOf(menuTemplate(send, { sidebarVisible: true, fileTreeVisible: false, wordWrap: true }), 'View')

    const sidebar = view.find((item) => item.label === 'Show Sidebar')
    const tree = view.find((item) => item.label === 'Show File Tree')
    const wrap = view.find((item) => item.label === 'Word Wrap')
    // The id is how `ipc.ts` finds this item to tick when the title bar's button is the one clicked.
    expect(sidebar?.id).toBe(SIDEBAR_MENU_ITEM_ID)
    expect(sidebar?.type).toBe('checkbox')
    expect(sidebar?.checked).toBe(true)
    expect(tree?.type).toBe('checkbox')
    expect(tree?.checked).toBe(false)
    expect(wrap?.type).toBe('checkbox')
    expect(wrap?.checked).toBe(true)

    invoke(sidebar!, undefined, false)
    expect(send).toHaveBeenLastCalledWith('menu:toggleSidebar', undefined, false)
    invoke(tree!, undefined, true)
    expect(send).toHaveBeenLastCalledWith('menu:toggleFileTree', undefined, true)
    invoke(wrap!, undefined, false)
    expect(send).toHaveBeenLastCalledWith('menu:toggleWordWrap', undefined, false)
  })

  it('orders the File menu so Save sits behind its own separator, above Close Tab', () => {
    const file = submenuOf(menuTemplate(vi.fn()), 'File')
    const labels = file.map((entry) => entry.label ?? entry.type ?? entry.role)

    expect(labels.slice(0, 5)).toEqual(['Add Workspace…', 'separator', 'Save', 'separator', 'Close Tab'])
  })

  // A renderer command, unlike the File-menu items: without the forward in `main.ts` the modal
  // would have no way to open at all.
  it('offers View ▸ Show Archived Worktrees, unbound to any key, that sends its channel', () => {
    const send = vi.fn<(channel: MenuChannel, clickedIn: BaseWindow | undefined) => void>()
    const item = submenuOf(menuTemplate(send), 'View').find((entry) => entry.label === 'Show Archived Worktrees')

    expect(item).toBeDefined()
    expect(item?.accelerator).toBeUndefined()

    invoke(item!)
    expect(send).toHaveBeenCalledWith('menu:showArchived', undefined, false)
  })

  // Reachable from the sidebar's right-click too, so no accelerator here either.
  it('offers File ▸ Workspace Settings…, unbound to any key, that sends its channel', () => {
    const send = vi.fn<(channel: MenuChannel, clickedIn: BaseWindow | undefined) => void>()
    const item = submenuOf(menuTemplate(send), 'File').find((entry) => entry.label === 'Workspace Settings…')

    expect(item).toBeDefined()
    expect(item?.accelerator).toBeUndefined()

    invoke(item!)
    expect(send).toHaveBeenCalledWith('menu:openSettings', undefined, false)
  })

  // The renderer opens the prompt (`renderer/main.ts`); this item is the only thing that asks it to.
  it('offers File ▸ Default Claude Command…, unbound to any key, that sends its channel', () => {
    const send = vi.fn<(channel: MenuChannel, clickedIn: BaseWindow | undefined) => void>()
    const item = submenuOf(menuTemplate(send), 'File').find((entry) => entry.label === 'Default Claude Command…')

    expect(item).toBeDefined()
    expect(item?.accelerator).toBeUndefined()

    invoke(item!)
    expect(send).toHaveBeenCalledWith('menu:defaultClaudeCommand', undefined, false)
  })

  it('shows the sidebar and the left column, and wraps nothing, when nothing has been persisted yet', () => {
    const view = submenuOf(menuTemplate(vi.fn()), 'View')
    expect(view.find((item) => item.label === 'Show Sidebar')?.checked).toBe(true)
    expect(view.find((item) => item.label === 'Show File Tree')?.checked).toBe(true)
    expect(view.find((item) => item.label === 'Word Wrap')?.checked).toBe(false)
  })
})
