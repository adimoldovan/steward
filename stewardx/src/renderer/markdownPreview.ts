import { isWithin } from '../shared/filePath.ts'
import { markdownHTML } from '../shared/markdownHTML.ts'
import {
  MARKDOWN_SCHEME,
  markdownBaseURL,
  markdownResourceURL,
  parseMarkdownResourceURL,
} from '../shared/markdownResourceURL.ts'
import { h, themeValue, type View } from './dom.ts'

/**
 * The frame's own policy. A srcdoc frame also inherits the app's policy, and a load must pass both, so this is
 * the narrower of the two. No `'self'`: the frame's origin is the app's `file://`, and `'self'` would admit any
 * file on disk as an image.
 */
export const FRAME_CSP =
  `default-src 'none'; script-src 'none'; img-src https: ${MARKDOWN_SCHEME}:; style-src 'unsafe-inline'; ` +
  `base-uri 'none'; form-action 'none'`

/** The frame's document: the policy first, so it governs everything after it, then the stylesheet, and no body content. */
export function markdownPreviewShell(): string {
  const background = themeValue('--vscode-editor-background') ?? '#1f1f1f'
  const foreground = themeValue('--vscode-editor-foreground') ?? '#cccccc'
  const font = themeValue('--vscode-font-family') ?? '-apple-system, BlinkMacSystemFont, sans-serif'
  const mono = themeValue('--vscode-editor-font-family') ?? 'ui-monospace, Menlo, monospace'
  return `<!DOCTYPE html>
<html>
<head>
<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}">
<style>
:root { color-scheme: dark; }
body {
  margin: 0;
  padding: 16px;
  background: ${background};
  color: ${foreground};
  font: 16px/1.55 ${font};
  user-select: text;
  overflow-wrap: break-word;
}
a { color: #4493f8; text-decoration: none; }
a:hover { text-decoration: underline; }
h1, h2, h3, h4, h5, h6 { margin: 24px 0 16px; font-weight: 600; line-height: 1.25; }
h1 { font-size: 2em; padding-bottom: .3em; border-bottom: 1px solid #3d444d; }
h2 { font-size: 1.5em; padding-bottom: .3em; border-bottom: 1px solid #3d444d; }
h3 { font-size: 1.25em; }
h4 { font-size: 1em; }
h5 { font-size: .875em; }
h6 { font-size: .85em; color: #9198a1; }
:is(h1, h2, h3, h4, h5, h6):first-child { margin-top: 0; }
p, blockquote, ul, ol, dl, table, pre, details { margin: 0 0 16px; }
ul, ol { padding-left: 2em; }
li + li { margin-top: .25em; }
li > ul, li > ol { margin: .25em 0 0; }
.task-list-item { list-style: none; }
.task-list-item-checkbox { margin: 0 .4em .25em -1.4em; }
blockquote { padding: 0 1em; color: #9198a1; border-left: .25em solid #3d444d; }
hr { height: .25em; margin: 24px 0; background: #3d444d; border: 0; }
hr.footnotes-sep { display: none; }
code, tt {
  padding: .2em .4em;
  margin: 0;
  font-size: 85%;
  background: #656c7633;
  border-radius: 6px;
  font-family: ${mono};
}
pre {
  padding: 16px;
  overflow: auto;
  font-size: 85%;
  line-height: 1.45;
  background: #151b23;
  border: 1px solid #3d444d;
  border-radius: 6px;
}
pre > code { padding: 0; margin: 0; font-size: 100%; background: transparent; border-radius: 0; }
table { border-spacing: 0; border-collapse: collapse; display: block; width: max-content; max-width: 100%; overflow: auto; }
th, td { padding: 6px 13px; border: 1px solid #3d444d; }
th { font-weight: 600; }
tr:nth-child(2n) { background: #151b23; }
img { max-width: 100%; box-sizing: border-box; background: transparent; }
summary { cursor: default; font-weight: 600; }
kbd {
  display: inline-block; padding: 3px 5px; font-size: 11px; line-height: 10px;
  color: #f0f6fc; background: #212830; border: 1px solid #3d444d; border-radius: 6px;
}
.footnotes { font-size: .85em; color: #9198a1; border-top: 1px solid #3d444d; padding-top: 16px; }
</style>
</head>
<body></body></html>`
}

export interface PreviewPlace {
  readonly workspaceID: string
  readonly workspaceRoot: string
  /** The markdown file's absolute path; relative links resolve against its folder. */
  readonly documentPath: string
}

/** Where a click on a link goes. The frame never follows an `href` itself. */
export type PreviewLink =
  | { readonly kind: 'fragment'; readonly fragment: string }
  | { readonly kind: 'file'; readonly path: string }
  | { readonly kind: 'external'; readonly url: string }
  | { readonly kind: 'none' }

const REMOVED_ELEMENTS = new Set([
  'meta', 'base', 'link', 'object', 'embed', 'frame', 'frameset', 'portal', 'script', 'iframe', 'style',
  'foreignobject', 'animate', 'animatemotion', 'animatetransform', 'set', 'discard',
])

const REMOVED_ATTRIBUTES = new Set([
  'srcdoc', 'srcset', 'ping', 'formaction', 'action', 'xlink:href', 'poster', 'background', 'autofocus',
])

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg'
/** A CSS value that can fetch: `url(`, `image-set(`, or an escape that could spell either. */
const CSS_FETCH = /url\s*\(|image-set|\\/i
const EXTERNAL_SCHEMES = new Set(['http:', 'https:', 'mailto:'])

/**
 * Makes a parsed document safe to move into the frame, and returns where each link goes. The document must come
 * from `DOMParser`, which loads nothing. The link targets live in the returned map, not in an attribute, so a
 * document cannot write its own.
 */
export function inertRewrite(doc: Document, place: PreviewPlace): Map<Element, PreviewLink> {
  const base = markdownBaseURL(place.workspaceID, place.documentPath) ?? undefined
  const links = new Map<Element, PreviewLink>()
  for (const element of Array.from(doc.getElementsByTagName('*'))) {
    const name = element.localName.toLowerCase()
    if (REMOVED_ELEMENTS.has(name)) {
      element.remove()
      continue
    }
    const isSVG = element.namespaceURI === SVG_NAMESPACE
    for (const { name: attribute, value } of Array.from(element.attributes)) {
      const lower = attribute.toLowerCase()
      if (
        lower.startsWith('on') ||
        REMOVED_ATTRIBUTES.has(lower) ||
        ((lower === 'style' || isSVG) && CSS_FETCH.test(value))
      ) {
        element.removeAttribute(attribute)
      }
    }
    const src = element.getAttribute('src')
    if (src !== null) {
      const image = imageURL(src, base, place)
      if (image === null) element.removeAttribute('src')
      else element.setAttribute('src', image)
    }
    const href = element.getAttribute('href')
    if (href === null) continue
    if (name === 'a' || name === 'area') {
      const link = routeLink(href, base, place)
      links.set(element, link)
      element.setAttribute('href', link.kind === 'fragment' ? `#${link.fragment}` : '#')
    } else if (!href.startsWith('#')) {
      element.removeAttribute('href')
    }
  }
  return links
}

function resolve(raw: string, base: string | undefined): URL | null {
  try {
    return new URL(raw, base)
  } catch {
    return null
  }
}

/** The workspace file a scheme URL names, or `null` when it names another workspace or climbs out of this one. */
function workspaceFile(url: URL, place: PreviewPlace): string | null {
  const target = parseMarkdownResourceURL(url.href)
  if (target === null || target.workspaceID !== place.workspaceID) return null
  return isWithin(target.path, place.workspaceRoot) ? target.path : null
}

function imageURL(raw: string, base: string | undefined, place: PreviewPlace): string | null {
  const url = resolve(raw, base)
  if (url === null) return null
  if (url.protocol === 'https:') return url.href
  if (url.protocol !== `${MARKDOWN_SCHEME}:`) return null
  const path = workspaceFile(url, place)
  return path === null ? null : markdownResourceURL(place.workspaceID, path)
}

function routeLink(raw: string, base: string | undefined, place: PreviewPlace): PreviewLink {
  const url = resolve(raw, base)
  if (url === null) return { kind: 'none' }
  if (EXTERNAL_SCHEMES.has(url.protocol)) return { kind: 'external', url: url.href }
  if (url.protocol !== `${MARKDOWN_SCHEME}:`) return { kind: 'none' }
  const fragment = url.hash.slice(1)
  url.hash = ''
  if (url.href === base) return { kind: 'fragment', fragment }
  const path = workspaceFile(url, place)
  return path === null ? { kind: 'none' } : { kind: 'file', path }
}

export interface MarkdownPreviewOptions extends PreviewPlace {
  openFile(path: string): void
  /** Main opens only `http:`, `https:` and `mailto:`. */
  openExternal(url: string): void
  onContextMenu?(event: MouseEvent): void
}

const MAX_RECOVERIES = 3

/**
 * One markdown document, rendered into a sandboxed srcdoc frame. The frame has `allow-same-origin` and no
 * `allow-scripts`: nothing in it runs, and this view, in the parent, holds its DOM. The shell is written once per
 * frame; every render, the first included, replaces the body's children in place, so scroll and focus stay.
 *
 * Its elements are held by reference from the moment the empty shell loads, before any document content exists:
 * never looked up by an id a document can write, nor through the frame document's named properties.
 */
export class MarkdownPreviewView implements View {
  readonly el: HTMLElement
  private frame: HTMLIFrameElement
  private doc: Document | null = null
  private body: HTMLElement | null = null
  private listeners: AbortController | null = null
  private links = new Map<Element, PreviewLink>()
  private shown: string | null = null
  private pending: string | null = null
  private recoveries = 0

  constructor(private readonly options: MarkdownPreviewOptions) {
    this.frame = this.createFrame()
    this.el = h('div', { class: 'markdown-preview' }, this.frame)
  }

  update(markdown: string): void {
    if (this.isReady()) {
      if (markdown !== this.shown) this.swap(markdown)
      return
    }
    this.pending = markdown
    // Our shell is still the frame's document but its body is gone. A frame that is detached, re-attached or still
    // loading has a load event on its way, which picks up `pending`.
    if (this.doc !== null && this.frame.contentDocument === this.doc) this.recover()
  }

  dispose(): void {
    this.listeners?.abort()
    this.el.remove()
  }

  private createFrame(): HTMLIFrameElement {
    // `sandbox` before `srcdoc`, so the shell never loads unsandboxed.
    const frame = h('iframe', {
      class: 'markdown-preview__frame',
      title: 'Markdown preview',
      sandbox: 'allow-same-origin',
      srcdoc: markdownPreviewShell(),
    })
    frame.addEventListener('load', () => this.frameLoaded(frame))
    return frame
  }

  private isReady(): boolean {
    return (
      this.doc !== null &&
      this.body !== null &&
      this.frame.contentDocument === this.doc &&
      this.body.isConnected
    )
  }

  private frameLoaded(frame: HTMLIFrameElement): void {
    if (frame !== this.frame) return
    this.listeners?.abort()
    this.listeners = null
    this.doc = null
    this.body = null
    const doc = frame.contentDocument
    // A load that is not our shell (a navigation that got past every other layer) is never written into.
    if (doc === null || doc.body === null || !isShell(doc)) {
      this.recover()
      return
    }
    this.doc = doc
    this.body = doc.body
    this.listen(doc)
    const markdown = this.pending ?? this.shown
    this.pending = null
    this.shown = null
    if (markdown !== null) this.swap(markdown)
  }

  private recover(): void {
    if (!this.el.isConnected || this.recoveries >= MAX_RECOVERIES) return
    this.recoveries++
    this.listeners?.abort()
    this.listeners = null
    this.doc = null
    this.body = null
    const next = this.createFrame()
    this.frame.replaceWith(next)
    this.frame = next
  }

  private swap(markdown: string): void {
    const body = this.body!
    const parsed = new DOMParser().parseFromString(markdownHTML(markdown), 'text/html')
    const links = inertRewrite(parsed, this.options)
    // Carried by position: matching by content would break on the very edit being made.
    const open = Array.from(body.querySelectorAll('details'), (details) => details.open)
    // Inserting adopts each node into the frame's document.
    body.replaceChildren(...Array.from(parsed.body.childNodes))
    Array.from(body.querySelectorAll('details')).forEach((details, index) => {
      if (index < open.length) details.open = open[index]!
    })
    this.links = links
    this.shown = markdown
    this.recoveries = 0
  }

  private listen(doc: Document): void {
    const controller = new AbortController()
    const options = { capture: true, signal: controller.signal }
    doc.addEventListener('click', (event) => this.click(event, doc), options)
    doc.addEventListener('auxclick', (event) => event.preventDefault(), options)
    doc.addEventListener('submit', (event) => event.preventDefault(), options)
    const onContextMenu = this.options.onContextMenu
    if (onContextMenu) doc.addEventListener('contextmenu', (event) => onContextMenu(event as MouseEvent), options)
    this.listeners = controller
  }

  private click(event: Event, doc: Document): void {
    const target = event.target as Node | null
    const element = target?.nodeType === 1 ? (target as Element) : (target?.parentElement ?? null)
    // Only a link is cancelled: a click's default also opens a `<summary>`.
    const anchor = element?.closest('a, area')
    if (!anchor) return
    event.preventDefault()
    const link = this.links.get(anchor)
    if (link === undefined) return
    if (link.kind === 'external') this.options.openExternal(link.url)
    else if (link.kind === 'file') this.options.openFile(link.path)
    else if (link.kind === 'fragment') scrollToFragment(doc, link.fragment)
  }
}

function isShell(doc: Document): boolean {
  const first = doc.head?.firstElementChild
  return (
    first?.localName === 'meta' &&
    first.getAttribute('http-equiv') === 'Content-Security-Policy' &&
    first.getAttribute('content') === FRAME_CSP
  )
}

/** A heading's own id first, as GitHub prefixes it, then the bare name, for an anchor the document wrote itself. */
function scrollToFragment(doc: Document, fragment: string): void {
  let name: string
  try {
    name = decodeURIComponent(fragment)
  } catch {
    return
  }
  if (name === '') return
  const target = doc.getElementById(`user-content-${name}`) ?? doc.getElementById(name)
  target?.scrollIntoView()
}
