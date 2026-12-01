import { h, onlyMouse, type View } from './dom.ts'
import { openContextMenu } from './fileTreeMenu.ts'
import {
  BrowserController,
  DEVICE_VIEWPORTS,
  RESIZE_BASE,
  resizedViewport,
  sameSize,
  USER_AGENT_PRESETS,
  userAgentMenuValue,
  viewportLabel,
  viewportMenuValue,
  type BrowserGuest,
  type GuestEvents,
  type ViewportSize,
} from './browserController.ts'
import { BLANK_URL, BROWSER_PARTITION } from '../shared/browserAddress.ts'

/** The slice of Electron's `WebviewTag` used here. Its methods throw until `dom-ready`. */
interface WebviewElement extends HTMLElement {
  loadURL(url: string): Promise<void>
  reload(): void
  stop(): void
  goBack(): void
  goForward(): void
  canGoBack(): boolean
  canGoForward(): boolean
  getURL(): string
  setUserAgent(userAgent: string): void
  getWebContentsId(): number
}

/**
 * The production guest: a `<webview>` on the browser partition. Main forces the hardened preferences
 * whatever these attributes say, and refuses the attach outright for any other partition.
 * Before `dom-ready` a load is an attribute write, which is also what the attach reads.
 */
export class WebviewGuest implements BrowserGuest {
  readonly el = document.createElement('webview') as WebviewElement
  private ready = false
  /** A user agent chosen before `dom-ready`: the attribute is read only at attach, so it is applied once ready. */
  private pendingUserAgent: string | null | undefined = undefined

  /** `routesLinksOut`: the Pull Request view, whose links that leave the PR open in the default browser. */
  constructor(events: GuestEvents, routesLinksOut = false) {
    this.el.className = 'browser-pane__webview'
    this.el.setAttribute('partition', BROWSER_PARTITION)
    // Consulted by main's window-open handler, which denies every popup and loads http(s) in place.
    this.el.setAttribute('allowpopups', '')
    this.el.setAttribute('src', BLANK_URL)
    const on = (name: string, handler: (event: Record<string, unknown>) => void): void =>
      this.el.addEventListener(name, (event) => handler(event as unknown as Record<string, unknown>))
    on('dom-ready', () => {
      if (routesLinksOut && !this.ready) window.steward.browser.routePullRequestLinks(this.el.getWebContentsId())
      this.ready = true
      const pending = this.pendingUserAgent
      if (pending === undefined) return
      this.pendingUserAgent = undefined
      this.el.setUserAgent(pending ?? navigator.userAgent)
      this.el.reload()
    })
    on('did-start-navigation', (event) => {
      if (event.isMainFrame === true && event.isInPlace !== true) events.didStartNavigation()
    })
    on('did-navigate', (event) => events.didNavigate(String(event.url)))
    on('did-navigate-in-page', (event) => {
      if (event.isMainFrame === true) events.didNavigate(String(event.url))
    })
    on('did-fail-load', (event) => {
      if (event.isMainFrame === true) events.didFailLoad(Number(event.errorCode), String(event.errorDescription))
    })
    on('did-start-loading', () => events.loadingChanged(true))
    on('did-stop-loading', () => events.loadingChanged(false))
  }

  load(url: string): void {
    if (this.ready) void this.el.loadURL(url).catch(() => undefined)
    else this.el.setAttribute('src', url)
  }

  reload(): void {
    if (this.ready) this.el.reload()
  }

  stop(): void {
    if (this.ready) this.el.stop()
  }

  goBack(): void {
    if (this.ready) this.el.goBack()
  }

  goForward(): void {
    if (this.ready) this.el.goForward()
  }

  canGoBack(): boolean {
    return this.ready && this.el.canGoBack()
  }

  canGoForward(): boolean {
    return this.ready && this.el.canGoForward()
  }

  currentURL(): string | null {
    return this.ready ? this.el.getURL() || null : null
  }

  /** `null` is the session's own user agent, which is the embedder's. */
  setUserAgent(userAgent: string | null): void {
    if (this.ready) {
      this.el.setUserAgent(userAgent ?? navigator.userAgent)
      return
    }
    this.pendingUserAgent = userAgent
    if (userAgent === null) this.el.removeAttribute('useragent')
    else this.el.setAttribute('useragent', userAgent)
  }
}

function iconButton(icon: string, label: string, onClick: () => void): HTMLButtonElement {
  return h('button', {
    class: `browser-pane__button codicon codicon-${icon}`,
    type: 'button',
    title: label,
    'aria-label': label,
    onClick: onlyMouse(() => onClick()),
  })
}

/**
 * `BrowserPane` (`BrowserPane.swift:436-706`): the nav bar, the guest in its viewport frame, and the load
 * failure overlay. Built once per controller and kept in the document — a `<webview>` taken out of the
 * document loses its guest — so the viewer hides it rather than detaching it.
 */
export class BrowserPaneView implements View {
  readonly el: HTMLElement
  readonly addressInput = h('input', {
    class: 'browser-pane__address',
    type: 'text',
    placeholder: 'URL',
    spellcheck: 'false',
    autocomplete: 'off',
    title: 'Address — ⌘L',
    'aria-label': 'Address',
  })
  private readonly backButton: HTMLButtonElement
  private readonly forwardButton: HTMLButtonElement
  private readonly reloadButton: HTMLButtonElement
  private readonly userAgentButton: HTMLButtonElement
  private readonly viewportButton: HTMLButtonElement
  private readonly stageEl = h('div', { class: 'browser-pane__stage' })
  private readonly frameEl = h('div', { class: 'browser-pane__frame' })
  private readonly badgeEl = h('div', { class: 'browser-pane__badge' })
  private readonly handleEl = h('div', {
    class: 'browser-pane__resize codicon codicon-arrow-down-right',
    title: 'Drag to resize the viewport',
  })
  private readonly overlayEl = h('div', { class: 'browser-pane__failure', role: 'alert' })
  private failureKey: string | null = null
  private retryButton: HTMLButtonElement | null = null
  private closeMenu: (() => void) | null = null
  private readonly unsubscribe: () => void
  private shown = false

  constructor(
    readonly controller: BrowserController,
    private readonly deviceControls = true,
    label = 'Browser',
  ) {
    this.el = h('div', { class: 'browser-pane', role: 'region', 'aria-label': label })
    this.backButton = iconButton('arrow-left', 'Back', () => controller.goBack())
    this.forwardButton = iconButton('arrow-right', 'Forward', () => controller.goForward())
    this.reloadButton = iconButton('refresh', 'Reload', () => controller.reloadOrStop())
    this.userAgentButton = h('button', {
      class: 'browser-pane__menu',
      type: 'button',
      'aria-label': 'User Agent',
      'aria-haspopup': 'menu',
      onClick: onlyMouse((event) => this.openUserAgentMenu(event)),
    })
    this.viewportButton = h('button', {
      class: 'browser-pane__menu',
      type: 'button',
      'aria-label': 'Responsive viewport',
      'aria-haspopup': 'menu',
      onClick: onlyMouse((event) => this.openViewportMenu(event)),
    })

    this.addressInput.addEventListener('input', () => controller.editAddress(this.addressInput.value))
    this.addressInput.addEventListener('focus', () => {
      controller.isAddressBarFocused = true
    })
    this.addressInput.addEventListener('blur', () => {
      controller.isAddressBarFocused = false
    })
    this.addressInput.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return
      event.preventDefault()
      controller.submitAddress()
    })
    if (deviceControls) this.bindResize()

    this.stageEl.append(this.frameEl)
    this.el.append(
      h(
        'div',
        { class: 'browser-pane__nav' },
        this.backButton,
        this.forwardButton,
        this.reloadButton,
        this.addressInput,
        ...(deviceControls ? [this.userAgentButton, this.viewportButton] : []),
      ),
      this.stageEl,
      this.overlayEl,
    )
    this.el.hidden = true
    this.unsubscribe = controller.onChange(() => this.render())
    this.render()
  }

  /**
   * Makes the guest on first show, loads the opening address once, and clears a rejected address on the
   * way out — the controller outlives the pane's visibility, and a stale overlay must not greet a later visit.
   */
  setShown(shown: boolean): void {
    if (shown === this.shown) return
    this.shown = shown
    this.el.hidden = !shown
    if (!shown) {
      this.closeMenu?.()
      this.controller.clearAddressError()
      return
    }
    const guestEl = this.controller.guest.el
    this.controller.loadInitialIfNeeded()
    if (guestEl !== undefined && guestEl.parentElement !== this.frameEl) this.frameEl.prepend(guestEl)
    this.render()
  }

  /** ⌘L: focus and select all; pressed again while focused, it re-selects. */
  focusAddressBar(): void {
    this.addressInput.focus()
    this.addressInput.select()
  }

  dispose(): void {
    this.closeMenu?.()
    this.unsubscribe()
    this.el.remove()
  }

  private render(): void {
    const c = this.controller
    // The focus gate lives in the controller, which ignores a navigation while the field has focus; what
    // reaches here is the reader's own text or the submit's canonical rewrite, both of which belong in it.
    if (this.addressInput.value !== c.urlString) this.addressInput.value = c.urlString
    this.backButton.disabled = !c.canGoBack
    this.forwardButton.disabled = !c.canGoForward
    const stopLabel = c.isLoading ? 'Stop' : 'Reload'
    this.reloadButton.className = `browser-pane__button codicon codicon-${c.isLoading ? 'close' : 'refresh'}`
    this.reloadButton.title = stopLabel
    this.reloadButton.setAttribute('aria-label', stopLabel)

    if (this.deviceControls) {
      menuLabel(this.userAgentButton, 'device-mobile', userAgentMenuValue(c.userAgentName))
      this.userAgentButton.title = `User Agent — ${c.userAgentName}`
      menuLabel(this.viewportButton, 'screen-normal', viewportMenuValue(c.viewport))
      this.viewportButton.title = `Responsive viewport — ${viewportLabel(c.viewport)}`
    }

    const size = c.viewport
    this.stageEl.classList.toggle('browser-pane__stage--device', size !== null)
    this.frameEl.style.width = size === null ? '' : `${size.width}px`
    this.frameEl.style.height = size === null ? '' : `${size.height}px`
    if (size === null) {
      this.badgeEl.remove()
      this.handleEl.remove()
    } else {
      this.badgeEl.textContent = `${size.width} × ${size.height}`
      if (this.badgeEl.parentElement !== this.frameEl) this.frameEl.append(this.badgeEl, this.handleEl)
    }

    this.renderFailure()
  }

  private renderFailure(): void {
    const failure = this.controller.loadError
    this.overlayEl.hidden = failure === null
    // The overlay is an alert: new nodes in it are read out again, so rebuild it only for a new failure.
    const key = failure === null ? null : `${failure.kind}\n${failure.title}\n${failure.message}`
    if (key === this.failureKey) {
      if (this.retryButton !== null) this.retryButton.disabled = !this.controller.canRetry
      return
    }
    this.failureKey = key
    this.retryButton = null
    if (failure === null) {
      this.overlayEl.replaceChildren()
      return
    }
    if (failure.kind === 'navigation') {
      this.retryButton = h(
        'button',
        {
          class: 'viewer-action browser-pane__retry',
          type: 'button',
          disabled: !this.controller.canRetry,
          onClick: () => this.controller.load(this.controller.urlString),
        },
        'Try Again',
      )
    }
    const action =
      this.retryButton ??
      h(
            'button',
            { class: 'viewer-action browser-pane__dismiss', type: 'button', onClick: () => this.controller.dismissAddressError() },
            'Dismiss',
          )
    this.overlayEl.replaceChildren(
      h('i', { class: 'codicon codicon-warning browser-pane__failure-icon' }),
      h('div', { class: 'viewer-message__title browser-pane__failure-title', role: 'heading', 'aria-level': 2 }, failure.title),
      h('div', { class: 'viewer-message__detail browser-pane__failure-message' }, failure.message),
      action,
    )
  }

  private openUserAgentMenu(event: MouseEvent): void {
    this.closeMenu?.()
    const c = this.controller
    this.closeMenu = openContextMenu(
      event,
      USER_AGENT_PRESETS.map((preset) => ({
        label: preset.name,
        checked: preset.name === c.userAgentName,
        run: () => c.setUserAgent(preset),
      })),
    )
  }

  private openViewportMenu(event: MouseEvent): void {
    this.closeMenu?.()
    const c = this.controller
    this.closeMenu = openContextMenu(
      event,
      DEVICE_VIEWPORTS.map((device) => ({
        label: device.name,
        checked: sameSize(device.size, c.viewport),
        run: () => c.setViewport(device.size),
      })),
    )
  }

  /** Pointer capture, so the guest under the pointer cannot swallow the drag's moves. */
  private bindResize(): void {
    let drag: { base: ViewportSize; x: number; y: number } | null = null
    this.handleEl.addEventListener('pointerdown', (event) => {
      event.preventDefault()
      drag = { base: this.controller.viewport ?? RESIZE_BASE, x: event.clientX, y: event.clientY }
      this.handleEl.setPointerCapture?.(event.pointerId)
    })
    this.handleEl.addEventListener('pointermove', (event) => {
      if (drag === null) return
      this.controller.setViewport(resizedViewport(drag.base, event.clientX - drag.x, event.clientY - drag.y))
    })
    const end = (): void => {
      drag = null
    }
    this.handleEl.addEventListener('pointerup', end)
    this.handleEl.addEventListener('pointercancel', end)
  }
}

function menuLabel(button: HTMLElement, icon: string, value: string | null): void {
  button.replaceChildren(
    h('i', { class: `codicon codicon-${icon}` }),
    ...(value === null ? [] : [h('span', { class: 'browser-pane__menu-value' }, value)]),
  )
}
