import { describe, expect, it, vi } from 'vitest'
import { h } from '../../../src/renderer/dom'

describe('h', () => {
  it('sets attributes and skips null and false', () => {
    const el = h('div', { class: 'row', title: null, hidden: false, tabindex: 0 })
    expect(el.getAttribute('class')).toBe('row')
    expect(el.getAttribute('tabindex')).toBe('0')
    expect(el.hasAttribute('title')).toBe(false)
    expect(el.hasAttribute('hidden')).toBe(false)
  })

  it('binds on* keys as listeners, lowercased and unprefixed', () => {
    const onClick = vi.fn()
    const el = h('button', { onClick })
    el.dispatchEvent(new Event('click'))
    expect(onClick).toHaveBeenCalledOnce()
  })

  it('appends children and drops the empty ones', () => {
    const el = h('div', {}, 'a', null, undefined, h('span', {}, 'b'))
    expect(el.childNodes).toHaveLength(2)
    expect(el.textContent).toBe('ab')
  })

  it('escapes text rather than parsing it as HTML', () => {
    const el = h('div', {}, '<img src=x onerror=alert(1)>')
    expect(el.querySelector('img')).toBeNull()
  })
})
