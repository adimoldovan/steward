import { h, type View } from './dom.ts'
import { openContextMenu } from './fileTreeMenu.ts'
import type { RemoteListRead } from '../shared/remoteList.ts'

/** How long a loaded list is served from the cache (`remoteListFreshnessSeconds`). */
export const REMOTE_LIST_FRESHNESS_MS = 300_000
/** How long a resolved browse link is served from the cache — "which repo is this" changes far less than the list. */
export const BROWSE_URL_FRESHNESS_MS = 3_600_000

/** The badge says `100+` once the list holds the fetch limit, so a truncated list is never shown as complete. */
export function cappedCountLabel(limit: number): (count: number) => string {
  return (count) => (count >= limit ? `${limit}+` : String(count))
}

/** The three-part message every non-list state renders (`RemoteListMessage`). `icon` is a codicon name. */
export interface RemoteListMessage {
  readonly icon: string
  readonly title: string
  readonly message: string
}

/** Everything that varies per pane but the fetch, the browse link and the row (`Presentation`). */
export interface RemoteListPresentation {
  readonly icon: string
  readonly title: string
  /** The cache key and the reset key: a change is a different list, never a refetch of this one. */
  readonly identity: string
  readonly refreshNoun: string
  readonly browseHelp: string
  readonly unavailableTitle: string
  readonly unavailableIcon: string
  readonly emptyState: RemoteListMessage
  /** Only for a source that cannot fetch at all (Fizzy with no board). */
  readonly unconfiguredState: RemoteListMessage | null
  readonly countLabel: (count: number) => string
}

export interface RemoteListSource<T> {
  readonly presentation: RemoteListPresentation
  /** `null` means not configured: nothing is ever fetched. */
  readonly fetch: (() => Promise<RemoteListRead<T>>) | null
  readonly browseURL: (() => Promise<string | null>) | null
  readonly row: (item: T) => HTMLElement
  /** The rows' order, applied at every render. Absent keeps the fetched order. */
  readonly order?: (items: readonly T[]) => readonly T[]
}

/**
 * `RemoteListCache`: per process, keyed by identity, with an absolute age. A failed
 * read is never stored and evicts what was stored, so a transient failure is retried on the next visit
 * rather than hidden behind an older success.
 */
export class RemoteListCache {
  private readonly lists = new Map<string, { at: number; read: RemoteListRead<unknown> }>()
  private readonly browseURLs = new Map<string, { at: number; url: string }>()

  constructor(private readonly now: () => number = Date.now) {}

  items<T>(identity: string): RemoteListRead<T> | null {
    const entry = this.lists.get(identity)
    if (entry === undefined || this.now() - entry.at >= REMOTE_LIST_FRESHNESS_MS) return null
    return entry.read as RemoteListRead<T>
  }

  record(identity: string, read: RemoteListRead<unknown>): void {
    if (read.status === 'unavailable') this.lists.delete(identity)
    else this.lists.set(identity, { at: this.now(), read })
  }

  evict(identity: string): void {
    this.lists.delete(identity)
  }

  browseURL(identity: string): string | null {
    const entry = this.browseURLs.get(identity)
    if (entry === undefined || this.now() - entry.at >= BROWSE_URL_FRESHNESS_MS) return null
    return entry.url
  }

  recordBrowseURL(identity: string, url: string | null): void {
    if (url !== null) this.browseURLs.set(identity, { at: this.now(), url })
  }
}

/** The app's one cache — shared by every pane, so a workspace switched away from and back is served from it. */
export const remoteListCache = new RemoteListCache()

/**
 * The shared list-pane shell (`RemoteListPane`): header, content states,
 * cache, and every refresh trigger. The pane only supplies a source. Constructed once; `show` swaps the
 * source, and a new identity resets everything rather than re-running a fetch into old state.
 */
export class RemoteListPaneView<T> implements View {
  readonly el: HTMLElement
  private readonly headerEl: HTMLElement
  private readonly contentEl: HTMLElement
  private source: RemoteListSource<T> | null = null
  /** `null` until the first read for this identity lands — before that the content is blank, never "empty". */
  private result: RemoteListRead<T> | null = null
  private isLoading = false
  private browseURL: string | null = null
  /** Bumped by every fetch and every reset. A read that lands under an older value is dropped. */
  private fetchGeneration = 0
  private resetGeneration = 0
  private readonly disposers: Array<() => void> = []

  constructor(private readonly cache: RemoteListCache = remoteListCache) {
    this.headerEl = h('div', { class: 'remote-list__header' })
    this.contentEl = h('div', { class: 'remote-list__content' })
    this.el = h('div', { class: 'remote-list' }, this.headerEl, this.contentEl)
    this.disposers.push(window.steward.remoteLists.onRefresh(() => this.refresh()))
  }

  show(source: RemoteListSource<T> | null): void {
    const identity = source?.presentation.identity ?? null
    const sameIdentity = identity === (this.source?.presentation.identity ?? null)
    this.source = source
    if (!sameIdentity) {
      this.result = null
      this.isLoading = false
      this.browseURL = null
      this.fetchGeneration += 1
      this.resetGeneration += 1
      this.startFetch()
      this.startBrowseURL()
    }
    this.render()
  }

  /** Evict, then fetch: a manual refresh always reaches the CLI. The browse link is left alone. */
  refresh(): void {
    const source = this.source
    if (source === null || source.fetch === null) return
    this.cache.evict(source.presentation.identity)
    this.startFetch()
  }

  dispose(): void {
    for (const dispose of this.disposers) dispose()
    this.disposers.length = 0
    this.fetchGeneration += 1
    this.resetGeneration += 1
    this.el.remove()
  }

  private startFetch(): void {
    const source = this.source
    if (source === null || source.fetch === null) return
    const identity = source.presentation.identity
    const cached = this.cache.items<T>(identity)
    if (cached !== null) {
      this.result = cached
      this.isLoading = false
      this.render()
      return
    }
    this.fetchGeneration += 1
    const generation = this.fetchGeneration
    this.isLoading = true
    this.render()
    source
      .fetch()
      .catch((error: unknown): RemoteListRead<T> => ({
        status: 'unavailable',
        message: error instanceof Error ? error.message : String(error),
      }))
      .then((read) => {
        if (generation !== this.fetchGeneration) return
        this.cache.record(identity, read)
        this.result = read
        this.isLoading = false
        this.render()
      })
  }

  private startBrowseURL(): void {
    const source = this.source
    if (source === null || source.browseURL === null) return
    const identity = source.presentation.identity
    const cached = this.cache.browseURL(identity)
    if (cached !== null) {
      this.browseURL = cached
      return
    }
    const generation = this.resetGeneration
    source
      .browseURL()
      .catch(() => null)
      .then((url) => {
        if (generation !== this.resetGeneration) return
        this.cache.recordBrowseURL(identity, url)
        this.browseURL = url
        this.render()
      })
  }

  private render(): void {
    const source = this.source
    if (source === null) {
      this.el.removeAttribute('role')
      this.el.removeAttribute('aria-label')
      this.headerEl.replaceChildren()
      this.contentEl.replaceChildren()
      return
    }
    const { presentation } = source
    this.el.setAttribute('role', 'region')
    this.el.setAttribute('aria-label', `${presentation.title} pane`)
    const canFetch = source.fetch !== null
    const items = this.result?.status === 'ok' ? this.result.items : null
    const browseURL = this.browseURL
    const header: Array<HTMLElement | null> = [
      h('i', { class: `codicon codicon-${presentation.icon} remote-list__icon` }),
      h('span', { class: 'remote-list__title', role: 'heading', 'aria-level': '2' }, presentation.title),
      canFetch && items !== null && items.length > 0
        ? h('span', { class: 'remote-list__count' }, presentation.countLabel(items.length))
        : null,
      h('span', { class: 'remote-list__spacer' }),
      browseURL === null
        ? null
        : h(
            'button',
            {
              class: 'remote-list__button remote-list__browse',
              type: 'button',
              title: presentation.browseHelp,
              'aria-label': presentation.browseHelp,
              onClick: () => window.steward.external.openURL(browseURL),
            },
            h('i', { class: 'codicon codicon-link-external' }),
          ),
      canFetch && this.isLoading ? h('span', { class: 'viewer-spinner remote-list__spinner', role: 'progressbar', 'aria-label': 'Loading' }) : null,
      canFetch
        ? h(
            'button',
            {
              class: 'remote-list__button remote-list__refresh',
              type: 'button',
              title: `Refresh ${presentation.refreshNoun}`,
              'aria-label': `Refresh ${presentation.refreshNoun}`,
              disabled: this.isLoading,
              onClick: () => this.refresh(),
            },
            h('i', { class: 'codicon codicon-refresh' }),
          )
        : null,
    ]
    this.headerEl.replaceChildren(...header.filter((child) => child !== null))

    if (presentation.unconfiguredState !== null && !canFetch) {
      this.contentEl.replaceChildren(remoteListMessage(presentation.unconfiguredState))
    } else if (this.result === null) {
      this.contentEl.replaceChildren()
    } else if (this.result.status === 'unavailable') {
      this.contentEl.replaceChildren(
        remoteListMessage({ icon: presentation.unavailableIcon, title: presentation.unavailableTitle, message: this.result.message }),
      )
    } else if (this.result.items.length === 0) {
      this.contentEl.replaceChildren(remoteListMessage(presentation.emptyState))
    } else {
      this.contentEl.replaceChildren(h('div', { class: 'remote-list__rows', role: 'list' }, ...(source.order?.(this.result.items) ?? this.result.items).map(source.row)))
    }
  }
}

/** A row's parts. Everything else — the click, the menu, the layout — is the same for every list. */
export interface RemoteListRowParts {
  readonly testID: string
  readonly tooltip: string
  readonly url: string
  /** What Copy ID copies: `#34`, `f-113`, `#76`. */
  readonly reference: string
  /** The state icon's classes: a codicon plus a colour modifier. */
  readonly stateClass: string
  /** What the state icon means, for a screen reader: `Open`, `Draft`, `Closed`. */
  readonly stateLabel: string
  /** `#<n> <title>` — one string, no colon. */
  readonly title: string
  /** Absent rather than empty when there is nothing to show, so the row collapses to its title. */
  readonly secondLine: HTMLElement | null
  /** Greys the row out. */
  readonly muted?: boolean
  openURL(url: string): void
  copy(text: string): void
  openInWorktree(background: boolean): void
  /** A menu item that creates the worktree in the background and sends its Claude the start command.
   *  `button` is its short name on the button a hovered row shows. */
  readonly start: { readonly label: string; readonly button: string; run(): void }
}

export function remoteListRow(parts: RemoteListRowParts): HTMLElement {
  return h(
    'div',
    {
      class: parts.muted === true ? 'remote-list-row remote-list-row--muted' : 'remote-list-row',
      role: 'listitem',
      'data-testid': parts.testID,
      title: parts.tooltip,
      onClick: () => parts.openURL(parts.url),
      onContextmenu: (event: Event) => {
        if (!(event instanceof MouseEvent)) return
        // Open in Browser repeats the click on purpose: nothing on the row says what a click does.
        openContextMenu(event, [
          { label: 'Open in Browser', run: () => parts.openURL(parts.url) },
          'separator',
          { label: 'Copy URL', run: () => parts.copy(parts.url) },
          { label: 'Copy ID', run: () => parts.copy(parts.reference) },
          'separator',
          { label: 'Open in New Worktree', run: () => parts.openInWorktree(false) },
          { label: 'Open in New Worktree in Background', run: () => parts.openInWorktree(true) },
          { label: parts.start.label, run: () => parts.start.run() },
        ])
      },
    },
    h('i', { class: `codicon ${parts.stateClass} remote-list-row__state`, role: 'img', 'aria-label': parts.stateLabel }),
    h('div', { class: 'remote-list-row__text' }, h('div', { class: 'remote-list-row__title', role: 'heading', 'aria-level': '3' }, parts.title), parts.secondLine),
    h(
      'button',
      {
        class: 'remote-list-row__start',
        type: 'button',
        title: parts.start.label,
        onClick: (event: Event) => {
          event.stopPropagation()
          parts.start.run()
        },
      },
      parts.start.button,
    ),
  )
}

/** One non-list state: icon, title, message. The New Worktree sheet renders its own states with it too. */
export function remoteListMessage(state: RemoteListMessage): HTMLElement {
  return h(
    'div',
    { class: 'remote-list__message' },
    h('i', { class: `codicon codicon-${state.icon} remote-list__message-icon` }),
    h('div', { class: 'remote-list__message-title' }, state.title),
    h('div', { class: 'remote-list__message-body' }, state.message),
  )
}
