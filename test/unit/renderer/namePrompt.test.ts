import { afterEach, describe, expect, it, vi } from 'vitest'
import { openNamePrompt } from '../../../src/renderer/namePrompt.ts'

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

    expect(document.body.querySelector('.name-prompt')).toBeNull()
    expect(onCommit).not.toHaveBeenCalled()
  })

  // MUTATION: dropping `boundary: panelEl` leaves this red — the scrim contains its own click.
  it('closes on a mousedown on the scrim around the panel, and not on the panel', () => {
    openNamePrompt({ initial: '', placeholder: 'Name', onCommit: () => {} })
    const scrim = document.querySelector('.name-prompt') as HTMLElement
    ;(scrim.querySelector('.name-prompt__panel') as HTMLElement).dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    expect(document.querySelector('.name-prompt')).not.toBeNull()

    scrim.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    expect(document.querySelector('.name-prompt')).toBeNull()
  })
})
