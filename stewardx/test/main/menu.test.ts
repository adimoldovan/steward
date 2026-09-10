import type { BaseWindow, MenuItemConstructorOptions } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { menuTemplate, type MenuChannel } from '../../src/main/menu.ts'

function submenuOf(template: MenuItemConstructorOptions[], label: string): MenuItemConstructorOptions[] {
  const submenu = template.find((item) => item.label === label)?.submenu
  return Array.isArray(submenu) ? submenu : []
}

function flatten(template: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return template.flatMap((item) => [item, ...(Array.isArray(item.submenu) ? flatten(item.submenu) : [])])
}

/** Electron calls a handler as `(menuItem, browserWindow, event)`; a test cannot make a real `MenuItem`. */
function invoke(item: MenuItemConstructorOptions, clickedIn?: BaseWindow): void {
  ;(item.click as unknown as (item: unknown, clickedIn: BaseWindow | undefined) => void)(undefined, clickedIn)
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
      'Cmd+S': 'menu:save',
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
    expect(send).toHaveBeenLastCalledWith('menu:selectNext', clickedIn)

    invoke(next!)
    expect(send).toHaveBeenLastCalledWith('menu:selectNext', undefined)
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

  // Cmd-W is in the File menu, not in `windowMenu` — Electron 44's `windowMenu` is Minimize, Zoom
  // and Bring All to Front. Spelling the File menu out to make room for Save is what could lose it.
  it('keeps the File and Window menus, so Cmd-W and Cmd-M survive', () => {
    const template = menuTemplate(vi.fn())
    expect(rolesOf(template)).toEqual(expect.arrayContaining(['windowMenu']))
    expect(rolesOf(submenuOf(template, 'File'))).toContain('close')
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
})
