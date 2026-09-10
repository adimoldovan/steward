import { afterEach, describe, expect, it, vi } from 'vitest'
import { openContextMenu } from '../../src/renderer/fileTreeMenu.ts'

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

    document.body.querySelector('.file-tree-menu__item')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(run).not.toHaveBeenCalled()
  })

  it('calls an enabled item\'s run and closes the menu on click', () => {
    const run = vi.fn()
    openContextMenu(contextMenuEvent(), [{ label: 'X', run }])

    document.body.querySelector('.file-tree-menu__item')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(run).toHaveBeenCalledTimes(1)
    expect(document.body.querySelector('.file-tree-menu')).toBeNull()
  })

  it('marks a disabled item aria-disabled and tab-unreachable; an enabled one gets neither', () => {
    openContextMenu(contextMenuEvent(), [
      { label: 'A', disabled: true, run: () => {} },
      { label: 'B', run: () => {} },
    ])
    const [a, b] = [...document.body.querySelectorAll('.file-tree-menu__item')]

    expect(a?.getAttribute('aria-disabled')).toBe('true')
    expect(a?.getAttribute('tabindex')).toBe('-1')
    expect(b?.getAttribute('aria-disabled')).toBeNull()
    expect(b?.getAttribute('tabindex')).toBe('0')
  })
})
