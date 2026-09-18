/**
 * The in-column browser's address rules (`BrowserController.normalizedURL`, `BrowserPane.swift:248-288`),
 * shared by the load path and the settings validator so a Default URL that validates always loads.
 *
 * Narrower than the Swift on purpose: only `http:`, `https:` and `about:blank` are loadable. `file:` in any
 * form is refused (P7-R17), and Chromium has no WebKit `about:` pages to offer beyond `about:blank`.
 */

/** Named once: the Browser and Pull Request views of every workspace share it, and nothing else may (P7-R16). */
export const BROWSER_PARTITION = 'persist:stewardx-browser'

export const BLANK_URL = 'about:blank'

/** Starts with `scheme://`. `localhost:3000` and a `://` buried in a query do not. */
const LEADING_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//
/**
 * `mailto:a@b.com` gains an `http://` prefix like any bare host and would then parse, with `mailto:a` as
 * credentials. A `word:` not followed by a port digit is a scheme, not a host, so it is refused here.
 */
const OPAQUE_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d)/

/** Whether `url` is something the browser partition may ever show. Main enforces this on every guest. */
export function isLoadableURL(url: string): boolean {
  if (url.trim().toLowerCase() === BLANK_URL) return true
  try {
    const protocol = new URL(url).protocol
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

/** Raw address-bar text to the URL to load, or `null` when there is nothing loadable in it. */
export function normalizedURL(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  if (/^about:/i.test(trimmed)) return trimmed.toLowerCase() === BLANK_URL ? BLANK_URL : null
  const hasScheme = LEADING_SCHEME.test(trimmed)
  if (!hasScheme && OPAQUE_SCHEME.test(trimmed)) return null
  let url: URL
  try {
    url = new URL(hasScheme ? trimmed : `http://${trimmed}`)
  } catch {
    return null
  }
  // No hostname check: the URL parser already refuses an http(s) URL without a host.
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  return url.href
}

/** Blank is valid — it resolves to `about:blank` — and anything else must normalise (`isValidDefaultURLSetting`). */
export function isValidDefaultURLSetting(raw: string): boolean {
  return raw.trim() === '' || normalizedURL(raw) !== null
}

export const DEFAULT_URL_WARNING =
  'Not a valid address. Try something like http://localhost:3000, or leave blank for about:blank.'

/** A rejected address for the message: interior whitespace collapsed, capped at `limit` characters. */
export function quotableAddress(raw: string, limit = 80): string {
  const collapsed = raw.trim().split(/\s+/).filter((part) => part !== '').join(' ')
  const characters = [...collapsed]
  return characters.length > limit ? `${characters.slice(0, limit).join('')}…` : collapsed
}

/** `null` for a blank address: emptying the field is how a reader backs out of a rejected one. */
export function addressErrorMessage(raw: string): string | null {
  const address = quotableAddress(raw)
  return address === '' ? null : `StewardX can’t open “${address}”.`
}
