import { isMarkdown } from './markdownHTML.ts'

const ALLOWED_SCHEMES = new Set(['http', 'https', 'ftp', 'ftps', 'file'])

/** Swift's `Character.isNewline`: LF, VT, FF, CR, NEL, LS, PS. */
const NEWLINE = /[\n\v\f\r\u0085\u2028\u2029]/u
/** An inline link or image, `[label](destination)`, or an angle-bracket autolink. */
const LINK = /!?\[[^\]\n]*\]\([^)\n]*\)|<[a-z][a-z0-9+.-]*:[^<>\s]*>/gi

/**
 * The clipboard as a link destination, or `null` when it is not exactly one URL. A scheme URL keeps its text when the
 * scheme is allowed; a bare `www.` host becomes `https://`, since a relative destination would not render as a web
 * link. `\s` stands in for Swift's `isWhitespace`; the two differ only in rare code points.
 */
export function linkURL(clipboard: string): string | null {
  const trimmed = clipboard.trim()
  if (trimmed === '' || /\s/u.test(trimmed)) return null
  const separator = trimmed.indexOf('://')
  if (separator >= 0) return ALLOWED_SCHEMES.has(trimmed.slice(0, separator).toLowerCase()) ? trimmed : null
  if (trimmed.toLowerCase().startsWith('www.') && trimmed.slice(4).includes('.')) return `https://${trimmed}`
  return null
}

/** The backslash is escaped first, or a label ending in `\` would escape its own closing `]`. */
export function markdownLink(text: string, url: string): string {
  const label = text.replaceAll('\\', '\\\\').replaceAll('[', '\\[').replaceAll(']', '\\]')
  const destination = url.includes('(') || url.includes(')') ? `<${url}>` : url
  return `[${label}](${destination})`
}

export interface LinkPaste {
  readonly path: string
  readonly text: string
  /** Offsets into `text`; one selection only, since a multi-cursor paste is never wrapped. */
  readonly start: number
  readonly end: number
  readonly clipboard: string
}

/**
 * What a paste over the selection becomes: `[selection](url)`, or `null` for an ordinary paste. Only in a markdown
 * file, over a non-empty single-line selection that touches no existing link, with exactly one URL on the clipboard.
 */
export function linkPasteReplacement({ path, text, start, end, clipboard }: LinkPaste): string | null {
  if (!isMarkdown(path) || end <= start) return null
  const selected = text.slice(start, end)
  if (NEWLINE.test(selected)) return null
  const url = linkURL(clipboard)
  if (url === null) return null
  if (touchesLink(text, start, end)) return null
  return markdownLink(selected, url)
}

/** Scans the whole text: no link pattern crosses a line, so a match on another line never overlaps the selection. */
function touchesLink(text: string, start: number, end: number): boolean {
  for (const match of text.matchAll(LINK)) {
    if (match.index < end && match.index + match[0].length > start) return true
  }
  return false
}
