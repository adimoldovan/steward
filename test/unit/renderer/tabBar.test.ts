import { afterEach, describe, expect, it } from 'vitest'
import { TabBarView, type TabBarCallbacks } from '../../../src/renderer/tabBar.ts'
import { emptyTabs, openInNewTab, replacePreview, type TabsState } from '../../../src/shared/fileTabs.ts'

interface Recorder {
  readonly bar: TabBarView
  readonly activated: string[]
  readonly pinned: string[]
  readonly closed: string[]
  readonly closedMany: string[][]
  readonly revealed: string[]
  readonly revealedInTree: string[]
  /** What `onCopyPath` was called with — distinct from `copied`, so a test can tell the two
   * callbacks apart instead of passing whichever one Copy Path happens to be wired to. */
  readonly copiedPaths: string[]
  readonly copied: string[]
}

const bars: TabBarView[] = []

function build(): Recorder {
  const activated: string[] = []
  const pinned: string[] = []
  const closed: string[] = []
  const closedMany: string[][] = []
  const revealed: string[] = []
  const revealedInTree: string[] = []
  const copiedPaths: string[] = []
  const copied: string[] = []
  const callbacks: TabBarCallbacks = {
    onActivate: (url) => activated.push(url),
    onPin: (url) => pinned.push(url),
    onClose: (url) => closed.push(url),
    onCloseMany: (urls) => closedMany.push([...urls]),
    onReveal: (url) => revealed.push(url),
    onRevealInFileBrowser: (url) => revealedInTree.push(url),
    onCopyPath: (url) => copiedPaths.push(url),
    copyToClipboard: (text) => copied.push(text),
  }
  const bar = new TabBarView(callbacks)
  bars.push(bar)
  document.body.append(bar.el)
  return { bar, activated, pinned, closed, closedMany, revealed, revealedInTree, copiedPaths, copied }
}

function twoPinned(): TabsState {
  return openInNewTab(openInNewTab(emptyTabs, '/root/a.ts'), '/root/b.ts')
}

function tabEls(bar: TabBarView): HTMLElement[] {
  return [...bar.el.querySelectorAll('.tab')].filter((el): el is HTMLElement => el instanceof HTMLElement)
}

function menuLabels(): string[] {
  return [...document.querySelectorAll('.file-tree-menu__item')].map((el) => el.textContent ?? '')
}

function clickMenu(label: string): void {
  const item = [...document.querySelectorAll('.file-tree-menu__item')].find((el) => el.textContent === label)
  if (!(item instanceof HTMLElement)) throw new Error(`no menu item "${label}"`)
  item.click()
}

afterEach(() => {
  for (const bar of bars.splice(0)) bar.dispose()
  document.body.replaceChildren()
})

describe('TabBarView', () => {
  it('renders in the state’s order and marks the active tab', () => {
    const r = build()
    r.bar.render({ ...twoPinned(), active: '/root/a.ts' }, () => false)

    expect(tabEls(r.bar).map((el) => el.getAttribute('data-path'))).toEqual(['/root/a.ts', '/root/b.ts'])
    expect(tabEls(r.bar).map((el) => el.classList.contains('tab--active'))).toEqual([true, false])
  })

  it('carries the full path as the tooltip, so two shortened titles stay tellable apart', () => {
    const r = build()
    r.bar.render(openInNewTab(emptyTabs, '/root/one/index.ts'), () => false)
    expect(tabEls(r.bar)[0]?.getAttribute('title')).toBe('/root/one/index.ts')
  })

  // A render fires from the activation the first click causes. Rebuilding the element there would
  // drop the second click, so the pin gesture would work only by luck.
  it('keeps a tab’s element across renders', () => {
    const r = build()
    const state = twoPinned()
    r.bar.render(state, () => false)
    const first = tabEls(r.bar)[0]

    r.bar.render({ ...state, active: '/root/b.ts' }, () => true)
    expect(tabEls(r.bar)[0]).toBe(first)
  })

  it('activates on one click and pins on the second', () => {
    const r = build()
    r.bar.render(twoPinned(), () => false)
    const tab = tabEls(r.bar)[0]

    tab?.dispatchEvent(new MouseEvent('click', { detail: 1, bubbles: true }))
    expect(r.activated).toEqual(['/root/a.ts'])
    expect(r.pinned).toEqual([])

    tab?.dispatchEvent(new MouseEvent('click', { detail: 2, bubbles: true }))
    expect(r.activated).toEqual(['/root/a.ts', '/root/a.ts'])
    expect(r.pinned).toEqual(['/root/a.ts'])
  })

  it('closes from the button without also activating the tab', () => {
    const r = build()
    r.bar.render(twoPinned(), () => false)
    const close = r.bar.el.querySelector('.tab__close')
    if (!(close instanceof HTMLElement)) throw new Error('no close button')
    close.click()

    expect(r.closed).toEqual(['/root/a.ts'])
    expect(r.activated).toEqual([])
  })

  it('drops the element of a tab that is no longer open', () => {
    const r = build()
    r.bar.render(twoPinned(), () => false)
    r.bar.render(openInNewTab(emptyTabs, '/root/b.ts'), () => false)

    expect(tabEls(r.bar).map((el) => el.getAttribute('data-path'))).toEqual(['/root/b.ts'])
  })

  it('shows the preview tab in the one reusable slot as italic', () => {
    const r = build()
    r.bar.render(replacePreview(emptyTabs, '/root/a.ts', () => false).state, () => false)
    expect(tabEls(r.bar)[0]?.classList.contains('tab--preview')).toBe(true)
  })

  describe('context menu', () => {
    it('offers the ported items, in order', () => {
      const r = build()
      r.bar.render(twoPinned(), () => false)
      tabEls(r.bar)[0]?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))

      expect(menuLabels()).toEqual([
        'Close',
        'Close Others',
        'Close All',
        'Copy Path',
        'Copy Name',
        'Reveal in File Browser',
        'Reveal in Finder',
      ])
    })

    it('sends Close Others everything but this tab, and Close All everything', () => {
      const r = build()
      r.bar.render(twoPinned(), () => false)

      tabEls(r.bar)[0]?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
      clickMenu('Close Others')
      expect(r.closedMany).toEqual([['/root/b.ts']])

      tabEls(r.bar)[0]?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
      clickMenu('Close All')
      expect(r.closedMany.at(-1)).toEqual(['/root/a.ts', '/root/b.ts'])
    })

    // The handlers are bound once, when the element is built, so they have to read the open set
    // from the view rather than close over the render that happened to create them.
    it('uses the tab set as it is now, not as it was when the tab first appeared', () => {
      const r = build()
      r.bar.render(openInNewTab(emptyTabs, '/root/a.ts'), () => false)
      r.bar.render(twoPinned(), () => false)

      tabEls(r.bar)[0]?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
      clickMenu('Close Others')
      expect(r.closedMany).toEqual([['/root/b.ts']])
    })

    it('copies the absolute path and the bare name', () => {
      const r = build()
      r.bar.render(openInNewTab(emptyTabs, '/root/one/index.ts'), () => false)

      tabEls(r.bar)[0]?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
      clickMenu('Copy Path')
      tabEls(r.bar)[0]?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
      clickMenu('Copy Name')
      expect(r.copiedPaths).toEqual(['/root/one/index.ts'])
      expect(r.copied).toEqual(['index.ts'])
    })

    it('reveals the tab’s own file', () => {
      const r = build()
      r.bar.render(twoPinned(), () => false)
      tabEls(r.bar)[1]?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
      clickMenu('Reveal in Finder')
      expect(r.revealed).toEqual(['/root/b.ts'])
    })

    it('sends Reveal in File Browser the tab it was opened on', () => {
      const r = build()
      r.bar.render(twoPinned(), () => false)
      tabEls(r.bar)[1]?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
      clickMenu('Reveal in File Browser')
      expect(r.revealedInTree).toEqual(['/root/b.ts'])
      expect(r.revealed).toEqual([])
    })

    it('closes the menu when the bar goes away', () => {
      const r = build()
      r.bar.render(twoPinned(), () => false)
      tabEls(r.bar)[0]?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
      expect(document.querySelector('.file-tree-menu')).not.toBeNull()

      r.bar.dispose()
      expect(document.querySelector('.file-tree-menu')).toBeNull()
    })
  })
})
