/**
 * The Pull Request view keeps its own PR and sends every other link from it to the default browser.
 * GitHub follows most links by `fetch` and `pushState`, which no `will-navigate` sees, so the click
 * itself is taken, in the guest, by a script main injects into an isolated world (`routePullRequestLinks`).
 */

/** Whether a click on `target`, from the page at `page`, leaves this pull request for the web. */
export function opensOutside(target: string, page: string): boolean {
  let to: URL
  let from: URL
  try {
    to = new URL(target, page)
    from = new URL(page)
  } catch {
    return false
  }
  // Anything else is left to the guest, whose navigation guard refuses it.
  if (to.protocol !== 'http:' && to.protocol !== 'https:') return false
  const pullRequest = /^\/[^/]+\/[^/]+\/pull\/\d+/.exec(from.pathname)?.[0]
  // Off a PR page, such as a sign-in or 2FA step, links stay in the pane: the default browser
  // does not have its session.
  if (pullRequest === undefined) return false
  if (to.origin !== from.origin) return true
  return to.pathname !== pullRequest && !to.pathname.startsWith(`${pullRequest}/`)
}

/**
 * Runs in the guest, so it may reference nothing outside itself: it is sent as source. Capture on
 * the window runs before the page's own handlers, and `window.open` lands in main's open handler.
 * Stopping propagation also keeps a second copy injected into the same document from opening twice.
 */
export function installLinkRouter(outside: typeof opensOutside): void {
  addEventListener(
    'click',
    (event) => {
      if (event.button !== 0) return
      const anchor = (event.target as Element | null)?.closest?.('a[href]')
      if (!(anchor instanceof HTMLAnchorElement) || !outside(anchor.href, location.href)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      open(anchor.href)
    },
    true,
  )
}

export const LINK_ROUTER_SCRIPT = `(${installLinkRouter.toString()})(${opensOutside.toString()})`
