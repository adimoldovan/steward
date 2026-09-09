import type { MenuItemConstructorOptions } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { menuTemplate, type MenuChannel } from '../../src/main/menu.ts'

function submenuOf(template: MenuItemConstructorOptions[], label: string): MenuItemConstructorOptions[] {
  const submenu = template.find((item) => item.label === label)?.submenu
  return Array.isArray(submenu) ? submenu : []
}

function flatten(template: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return template.flatMap((item) => [item, ...(Array.isArray(item.submenu) ? flatten(item.submenu) : [])])
}

/** Electron passes three arguments the handlers ignore; a test cannot make a real `MenuItem`. */
function invoke(item: MenuItemConstructorOptions): void {
  ;(item.click as unknown as () => void)()
}

function rolesOf(items: MenuItemConstructorOptions[]): Array<string | undefined> {
  return items.map((item) => item.role)
}

describe('menuTemplate', () => {
  it('binds each accelerator to its channel', () => {
    const send = vi.fn<(channel: MenuChannel) => void>()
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
    })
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

  // Cmd-W is in `fileMenu`, not in `windowMenu` — Electron 44's `windowMenu` is Minimize, Zoom
  // and Bring All to Front.
  it('keeps the File and Window menus, so Cmd-W and Cmd-M survive', () => {
    expect(rolesOf(menuTemplate(vi.fn()))).toEqual(expect.arrayContaining(['fileMenu', 'windowMenu']))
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
