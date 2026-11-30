import { afterEach, describe, expect, it, vi } from 'vitest'
import { openNamePrompt } from '../../../src/renderer/namePrompt.ts'
import { getByRole, queryByRole } from '../helpers/query.ts'

afterEach(() => {
  document.body.replaceChildren()
})

describe('openNamePrompt', () => {
  // MUTATION: binding Escape to the field alone (as this used to) instead of the document leaves
  // this red — once focus leaves the field, Escape must still close the prompt.
  it('closes on Escape even after focus has left the field', () => {
    const onCommit = vi.fn()
    openNamePrompt({ initial: '', placeholder: 'Name', onCommit })
    ;(document.activeElement as HTMLElement | null)?.blur()

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(queryByRole(document.body, 'dialog', { name: 'Name' })).toBeNull()
    expect(onCommit).not.toHaveBeenCalled()
  })

  // MUTATION: dropping `boundary: panelEl` leaves this red — the scrim contains its own click.
  it('closes on a mousedown on the scrim around the panel, and not on the panel', () => {
    openNamePrompt({ initial: '', placeholder: 'Name', onCommit: () => {} })
    const panel = getByRole(document.body, 'dialog', { name: 'Name' })
    const scrim = panel.parentElement!
    panel.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    expect(queryByRole(document.body, 'dialog', { name: 'Name' })).not.toBeNull()

    scrim.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    expect(queryByRole(document.body, 'dialog', { name: 'Name' })).toBeNull()
  })
})
