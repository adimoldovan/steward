import { afterEach, describe, expect, it, vi } from 'vitest'
import { openContextMenu } from '../../../src/renderer/fileTreeMenu.ts'
import { getAllByRole, getByRole, queryByRole } from '../helpers/query.ts'

/**
 * Direct tests of `openContextMenu`'s own `disabled` handling — away from any caller-side guard
 * (like the branch header's `branchActionInFlight` check) that could swallow a click and make a
 * missing listener look the same as a present-but-guarded one.
 */

function contextMenuEvent(): MouseEvent {
  return new MouseEvent('contextmenu', { clientX: 10, clientY: 10, bubbles: true, cancelable: true })
}

afterEach(() => {
  document.body.replaceChildren()
})

describe('openContextMenu', () => {
  // MUTATION: always attaching the click listener (dropping the `item.disabled === true ? null : …`
  // branch) leaves this red — `run` gets called.
  it('never calls a disabled item\'s run, even when clicked directly', () => {
    const run = vi.fn()
    openContextMenu(contextMenuEvent(), [{ label: 'X', disabled: true, run }])

    getByRole(document.body, 'menuitem', { name: 'X' }).dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(run).not.toHaveBeenCalled()
  })

  it('calls an enabled item\'s run and closes the menu on click', () => {
    const run = vi.fn()
    openContextMenu(contextMenuEvent(), [{ label: 'X', run }])

    getByRole(document.body, 'menuitem', { name: 'X' }).dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(run).toHaveBeenCalledTimes(1)
    expect(queryByRole(document.body, 'menu')).toBeNull()
  })

  it('marks a disabled item aria-disabled and tab-unreachable; an enabled one gets neither', () => {
    openContextMenu(contextMenuEvent(), [
      { label: 'A', disabled: true, run: () => {} },
      { label: 'B', run: () => {} },
    ])
    const [a, b] = getAllByRole(document.body, 'menuitem')

    expect(a?.getAttribute('aria-disabled')).toBe('true')
    expect(a?.getAttribute('tabindex')).toBe('-1')
    expect(b?.getAttribute('aria-disabled')).toBeNull()
    expect(b?.getAttribute('tabindex')).toBe('0')
  })

  it('marks a danger item, and only that one', () => {
    openContextMenu(contextMenuEvent(), [
      { label: 'Archive', danger: true, run: () => {} },
      { label: 'Rename…', run: () => {} },
    ])
    const [archive, rename] = getAllByRole(document.body, 'menuitem')

    expect(archive?.classList.contains('file-tree-menu__item--danger')).toBe(true)
    expect(rename?.classList.contains('file-tree-menu__item--danger')).toBe(false)
  })

  // The sidebar's menus group their items with separators, and the Group submenu marks the
  // workspace's current group.
  it('renders a separator that is not an item, and a radio mark for a checked item', () => {
    openContextMenu(contextMenuEvent(), [
      { label: 'Work', checked: true, run: () => {} },
      'separator',
      { label: 'None', checked: false, run: () => {} },
    ])

    const menu = getByRole(document.body, 'menu')
    expect([...menu.children].map((child) => child.getAttribute('role'))).toEqual([
      'menuitem',
      'separator',
      'menuitem',
    ])
    const [work, none] = getAllByRole(menu, 'menuitem')
    expect(work?.getAttribute('aria-checked')).toBe('true')
    expect(work?.querySelector('.codicon-check')).not.toBeNull()
    expect(none?.getAttribute('aria-checked')).toBe('false')
    expect(none?.querySelector('.codicon-check')).toBeNull()
  })

  // MUTATION: narrowing the Escape binding to an element inside the menu (rather than the
  // document) leaves this red — the menu never takes focus itself, so Escape has to close it from
  // wherever focus actually is.
  it('closes on Escape even though nothing inside the menu has focus', () => {
    openContextMenu(contextMenuEvent(), [{ label: 'X', run: () => {} }])

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(queryByRole(document.body, 'menu')).toBeNull()
  })

  it('hands the picking click to run, so an item can open a second menu at itself', () => {
    const run = vi.fn()
    openContextMenu(contextMenuEvent(), [{ label: 'Group', run }])

    getByRole(document.body, 'menuitem', { name: 'Group' })
      .dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 42, clientY: 7 }))

    expect(run.mock.calls[0]?.[0]).toMatchObject({ clientX: 42, clientY: 7 })
  })

  it('clamps a menu opened near the edge so it stays inside the viewport', () => {
    const originalWidth = window.innerWidth
    const originalHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { value: 300, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 200, configurable: true })
    try {
      openContextMenu(new MouseEvent('contextmenu', { clientX: 295, clientY: 195, cancelable: true }), [{ label: 'X', run: () => {} }])

      const menuEl = getByRole(document.body, 'menu')
      const left = Number.parseFloat(menuEl.style.left)
      const top = Number.parseFloat(menuEl.style.top)
      expect(left).toBeLessThanOrEqual(300 - 180)
      expect(top).toBeLessThanOrEqual(200 - 24 - 8)
      expect(left).toBeGreaterThanOrEqual(0)
      expect(top).toBeGreaterThanOrEqual(0)
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: originalWidth, configurable: true })
      Object.defineProperty(window, 'innerHeight', { value: originalHeight, configurable: true })
    }
  })
})
