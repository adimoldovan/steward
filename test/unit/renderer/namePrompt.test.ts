import { afterEach, describe, expect, it, vi } from 'vitest'
import { openNamePrompt } from '../../../src/renderer/namePrompt.ts'

function promptEvent(): MouseEvent {
  return new MouseEvent('contextmenu', { clientX: 10, clientY: 10, bubbles: true, cancelable: true })
}

afterEach(() => {
  document.body.replaceChildren()
})

describe('openNamePrompt', () => {
  // MUTATION: binding Escape to the field alone (as this used to) instead of the document leaves
  // this red — once focus leaves the field, Escape must still close the prompt.
  it('closes on Escape even after focus has left the field', () => {
    const onCommit = vi.fn()
    openNamePrompt(promptEvent(), { initial: '', placeholder: 'Name', onCommit })
    ;(document.activeElement as HTMLElement | null)?.blur()

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(document.body.querySelector('.name-prompt')).toBeNull()
    expect(onCommit).not.toHaveBeenCalled()
  })
})
