import { afterEach, describe, expect, it } from 'vitest'
import { openWorkspaceSwitcher } from '../../../src/renderer/workspaceSwitcher.ts'
import { getByRole, nameOf, queryAllByRole } from '../helpers/query.ts'
import { workspace } from '../helpers/workspace.ts'

function field(): HTMLInputElement {
  return getByRole(document, 'combobox', { name: 'Open workspace' }) as HTMLInputElement
}

function rows(): HTMLElement[] {
  return queryAllByRole(getByRole(document, 'listbox', { name: 'Workspaces' }), 'option')
}

function active(): HTMLElement | null {
  return document.getElementById(field().getAttribute('aria-activedescendant') ?? '')
}

function press(key: string): void {
  field().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
}

function description(row: HTMLElement): string {
  return (row.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent).join(' ')
}

afterEach(() => {
  document.body.replaceChildren()
})

describe('openWorkspaceSwitcher', () => {
  // Focus never leaves the field, so `aria-activedescendant` is the only way a screen reader hears
  // which row the arrow keys or the pointer highlighted.
  it('exposes the rows as options and points the field at the highlighted one', () => {
    openWorkspaceSwitcher([workspace({ id: 'a', name: 'alpha' }), workspace({ id: 'b', name: 'beta', path: '~/beta', parked: true })], { onOpen: () => {}, onClose: () => {} })

    expect(field().getAttribute('aria-controls')).toBe(getByRole(document, 'listbox', { name: 'Workspaces' }).id)
    expect(field().getAttribute('aria-expanded')).toBe('true')
    expect(rows().map((row) => nameOf(row))).toEqual(['alpha', 'beta'])
    expect(rows().map((row) => description(row))).toEqual(['~/a', '~/beta Parked'])
    expect(active()).toBe(rows()[0])
    expect(active()?.getAttribute('aria-selected')).toBe('true')

    press('ArrowDown')
    expect(active()).toBe(rows()[1])
    expect(rows().map((row) => row.getAttribute('aria-selected'))).toEqual(['false', 'true'])

    rows()[0]!.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))
    expect(active()).toBe(rows()[0])
    expect(rows().map((row) => row.getAttribute('aria-selected'))).toEqual(['true', 'false'])

    field().value = 'nomatch-xyz'
    field().dispatchEvent(new Event('input', { bubbles: true }))
    expect(rows()).toEqual([])
    expect(field().hasAttribute('aria-activedescendant')).toBe(false)
    expect(field().getAttribute('aria-expanded')).toBe('false')
  })
})
