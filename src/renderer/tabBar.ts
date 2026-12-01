import { h, onlyMouse, type View } from './dom.ts'
import { displayTitle, type TabsState } from '../shared/fileTabs.ts'
import { displayName } from '../shared/filePath.ts'
import { openContextMenu, type MenuItem } from './fileTreeMenu.ts'

export interface TabBarCallbacks {
  /** Single click. */
  readonly onActivate: (url: string) => void
  /** Double click: promote a preview tab to a pinned one. */
  readonly onPin: (url: string) => void
  readonly onClose: (url: string) => void
  /** Close Others / Close All, which go through the bulk queue rather than one close at a time. */
  readonly onCloseMany: (urls: readonly string[]) => void
  readonly onReveal: (url: string) => void
  /** Same url rule as `onCopyPath`. */
  readonly onRevealInFileBrowser: (url: string) => void
  /** `url` for a diff tab is its `steward-diff:` key, not a path — resolving it to the real file
   * path (or leaving a file tab's own url alone) is the caller's job, same as `onReveal`'s. */
  readonly onCopyPath: (url: string) => void
  readonly copyToClipboard: (text: string) => void
}

interface TabElement {
  readonly el: HTMLElement
  readonly titleEl: HTMLElement
  readonly dotEl: HTMLElement
}

/**
 * The strip above the viewer. Always rendered, even with no tabs: one that appears and disappears
 * reflows the column under the reader's cursor.
 *
 * Every tab's element is created once and mutated in place, never rebuilt: a render fires from the
 * activation the *first* click of a double-click causes, and replacing the element between the two
 * clicks would throw the second one away — so the pin gesture would work only by luck. The file
 * tree keeps its rows for the same reason, by a keyed reconcile; here nothing but text and two
 * classes ever changes, so in-place is both smaller and stronger.
 */
export class TabBarView implements View {
  readonly el = h('div', { class: 'tab-bar', role: 'tablist', 'aria-label': 'Open files' })
  private readonly tabs = new Map<string, TabElement>()
  /** The last rendered order. A tab's own handlers are bound once, so they read it from here rather than close over the render that built them. */
  private openURLs: readonly string[] = []
  private closeMenu: (() => void) | null = null

  constructor(private readonly callbacks: TabBarCallbacks) {}

  /**
   * `isDirty` is asked per tab rather than baked into the state, because dirtiness belongs to the
   * document store and the tab model (`shared/fileTabs.ts`) deliberately never learns what a
   * document is.
   */
  render(state: TabsState, isDirty: (url: string) => boolean): void {
    this.openURLs = state.tabs.map((tab) => tab.url)
    const live = new Set(this.openURLs)
    for (const [url, tab] of this.tabs) {
      if (live.has(url)) continue
      tab.el.remove()
      this.tabs.delete(url)
    }

    let index = 0
    for (const tab of state.tabs) {
      const element = this.tabElement(tab.url)
      element.titleEl.textContent = displayTitle(tab.url, this.openURLs)
      element.el.setAttribute(
        'class',
        ['tab', tab.isPreview ? 'tab--preview' : null, state.active === tab.url ? 'tab--active' : null]
          .filter((name) => name !== null)
          .join(' '),
      )
      element.el.setAttribute('aria-selected', String(state.active === tab.url))
      // Added and removed rather than hidden, so what a test asks for is what the reader sees.
      if (isDirty(tab.url)) element.el.prepend(element.dotEl)
      else element.dotEl.remove()
      if (this.el.children[index] !== element.el) {
        this.el.insertBefore(element.el, this.el.children[index] ?? null)
      }
      index += 1
    }
  }

  dispose(): void {
    this.closeContextMenu()
    for (const tab of this.tabs.values()) tab.el.remove()
    this.tabs.clear()
    this.el.remove()
  }

  private tabElement(url: string): TabElement {
    const existing = this.tabs.get(url)
    if (existing !== undefined) return existing

    const dotEl = h('span', { class: 'tab__dot', role: 'img', 'aria-label': 'Unsaved changes' })
    const titleEl = h('span', { class: 'tab__title' })
    const closeEl = h('button', {
      class: 'tab__close codicon codicon-close',
      type: 'button',
      'aria-label': `Close ${displayName(url)}`,
      onClick: onlyMouse((event) => {
        event.stopPropagation()
        this.callbacks.onClose(url)
      }),
    })
    const el = h(
      'div',
      {
        class: 'tab',
        role: 'tab',
        // The full path, which is what disambiguates two tabs whose titles were shortened to the
        // same thing.
        title: url,
        'data-path': url,
        // Single click activates, double click pins — the same "open then promote" sequence the
        // tree's rows use, read off the native event's own count.
        onClick: onlyMouse((event) => {
          this.callbacks.onActivate(url)
          if (event.detail === 2) this.callbacks.onPin(url)
        }),
        onContextmenu: onlyMouse((event) => this.showContextMenu(event, url)),
      },
      titleEl,
      closeEl,
    )
    const element = { el, titleEl, dotEl }
    this.tabs.set(url, element)
    return element
  }

  /** The Swift app's order. Copy Path is the absolute path there, so there is no relative twin. */
  private showContextMenu(event: MouseEvent, url: string): void {
    this.closeContextMenu()
    const openURLs = this.openURLs
    const items: MenuItem[] = [
      { label: 'Close', run: () => this.callbacks.onClose(url) },
      { label: 'Close Others', run: () => this.callbacks.onCloseMany(openURLs.filter((other) => other !== url)) },
      { label: 'Close All', run: () => this.callbacks.onCloseMany(openURLs) },
      { label: 'Copy Path', run: () => this.callbacks.onCopyPath(url) },
      { label: 'Copy Name', run: () => this.callbacks.copyToClipboard(displayName(url)) },
      { label: 'Reveal in File Browser', run: () => this.callbacks.onRevealInFileBrowser(url) },
      { label: 'Reveal in Finder', run: () => this.callbacks.onReveal(url) },
    ]
    this.closeMenu = openContextMenu(event, items)
  }

  private closeContextMenu(): void {
    this.closeMenu?.()
    this.closeMenu = null
  }
}
