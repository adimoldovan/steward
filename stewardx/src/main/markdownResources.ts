import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { extensionOf, imageTypeFor } from '../shared/fileTree.ts'
import { parseMarkdownResourceURL } from '../shared/markdownResourceURL.ts'
import { isContained } from './fileSystem.ts'

/** Per request. A README can name many images, and each is its own request. */
export const MAX_MARKDOWN_RESOURCE_BYTES = 16 * 1024 * 1024

const CHUNK_BYTES = 64 * 1024

/**
 * The preview's image requests. The root comes from the workspace id, never from the page, and
 * every refusal is the same 404 so a document cannot probe the disk by telling refusals apart.
 */
export function markdownResourceHandler(
  workspaceRoot: (workspaceID: string) => Promise<string | null>,
  cap = MAX_MARKDOWN_RESOURCE_BYTES,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const target = parseMarkdownResourceURL(request.url)
    if (target === null) return notFound()
    const type = imageTypeFor(extensionOf(target.path))
    if (type === null) return notFound()
    const root = await workspaceRoot(target.workspaceID).catch(() => null)
    if (root === null || !(await isContained(root, target.path))) return notFound()
    const bytes = await readAtMost(target.path, cap).catch(() => null)
    if (bytes === null) return notFound()
    return new Response(bytes, { status: 200, headers: { 'content-type': type } })
  }
}

const PREVIEW_LINK_SCHEMES = new Set(['http:', 'https:', 'mailto:'])

/**
 * The one gate for a link the preview sends to the system. Wider than `httpsURL` by `http:` and `mailto:`, which a
 * README links to and which Steward opened; nothing else in the app goes through it.
 */
export function previewLinkURL(url: unknown): string | null {
  if (typeof url !== 'string') return null
  try {
    const parsed = new URL(url)
    return PREVIEW_LINK_SCHEMES.has(parsed.protocol) ? parsed.href : null
  } catch {
    return null
  }
}

function notFound(): Response {
  return new Response(null, { status: 404 })
}

/**
 * Reads up to `cap + 1` bytes from an open handle, with no stat first: a size read before the
 * bytes is a claim about a file that may have grown since. Non-blocking, and only a regular file:
 * opening or reading a FIFO would otherwise wait for a writer that never comes.
 */
async function readAtMost(path: string, cap: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    if (!(await handle.stat()).isFile()) return null
    const chunks: Uint8Array[] = []
    let total = 0
    while (total <= cap) {
      const chunk = new Uint8Array(Math.min(CHUNK_BYTES, cap + 1 - total))
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
      if (bytesRead === 0) break
      chunks.push(chunk.subarray(0, bytesRead))
      total += bytesRead
    }
    if (total > cap) return null
    const out = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      out.set(chunk, offset)
      offset += chunk.length
    }
    return out
  } finally {
    await handle.close()
  }
}

/**
 * The main window's rule for its subframes: the preview frame may hold its own `srcdoc` or a
 * blank document and nothing else, so a document that tries to go somewhere stays put. Blobs of
 * the app's own origin (loaded from `file:`) are the PDF preview, whose `<embed>` loads into a
 * subframe; a sandboxed document runs no script, so it cannot mint one. That allowance is
 * unproven in e2e. The main frame is `will-navigate`'s to judge.
 */
export function allowsFrameNavigation(isMainFrame: boolean, url: string): boolean {
  return isMainFrame || url === 'about:srcdoc' || url === 'about:blank' || url.startsWith('blob:file:///')
}

/** Chromium's built-in PDF viewer, which the PDF preview's `<embed>` loads into a subframe. */
export const PDF_VIEWER_ORIGIN = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/'

/**
 * The default session's rule for requests, applied in `webRequest.onBeforeRequest`. `will-frame-navigate` did not
 * fire for a subframe navigation the parent started, so this is the layer that stops a frame loading a page: a
 * subframe request passes only for the PDF preview's blob and its viewer. `about:` URLs make no request and never
 * reach it. Every other resource type is decided elsewhere (the CSPs and the scheme handler).
 */
export function allowsRequest(resourceType: string, url: string): boolean {
  return resourceType !== 'subFrame' || url.startsWith('blob:file:///') || url.startsWith(PDF_VIEWER_ORIGIN)
}
