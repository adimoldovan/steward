import { afterEach, describe, expect, it, vi } from 'vitest'
import { copyToClipboard } from '../../../src/renderer/clipboard.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

function stubClipboard(writeText: (text: string) => Promise<void>): void {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
}

describe('copyToClipboard', () => {
  it('writes the given text', () => {
    const writeText = vi.fn(() => Promise.resolve())
    stubClipboard(writeText)

    copyToClipboard('hello')

    expect(writeText).toHaveBeenCalledWith('hello')
  })

  // MUTATION: dropping the `.catch` (or swallowing without a `console.warn`) leaves an unhandled
  // rejection instead of a reported one.
  it('logs a warning rather than leaving a rejection unhandled', async () => {
    const denied = new Error('denied')
    stubClipboard(() => Promise.reject(denied))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    copyToClipboard('hello')
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(warn).toHaveBeenCalledExactlyOnceWith('Could not copy to the clipboard', denied)
    warn.mockRestore()
  })
})
