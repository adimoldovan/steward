import { parentOf, standardize } from './filePath.ts'

export const MARKDOWN_SCHEME = 'stewardx-markdown'

// The id rides in the path, not the host: a standard scheme's host is lower-cased, and an id is not.
const HOST = 'local'
const PREFIX = `${MARKDOWN_SCHEME}://${HOST}/`

/** The preview's URL for a file in a workspace. `null` for a relative path, which names no file. */
export function markdownResourceURL(workspaceID: string, absolutePath: string): string | null {
  if (!absolutePath.startsWith('/')) return null
  return `${PREFIX}${encodeURIComponent(workspaceID)}/${standardize(absolutePath).map(encodeURIComponent).join('/')}`
}

/**
 * The URL a document's relative links resolve against: its folder, with the trailing `/` that
 * keeps `new URL('images/a.png', base)` inside the folder instead of beside it.
 */
export function markdownBaseURL(workspaceID: string, documentPath: string): string | null {
  const url = markdownResourceURL(workspaceID, parentOf(documentPath))
  if (url === null) return null
  return url.endsWith('/') ? url : `${url}/`
}

/**
 * The inverse, for the handler. Decodes before it normalises, so `a%2F..%2Fb` cannot pass as one
 * name and become a `..` later. Containment is not checked here: only main has the real root.
 */
export function parseMarkdownResourceURL(url: string): { workspaceID: string; path: string } | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== `${MARKDOWN_SCHEME}:` || parsed.host !== HOST) return null
  const pathname = parsed.pathname
  const split = pathname.indexOf('/', 1)
  if (!pathname.startsWith('/') || split < 0) return null
  let workspaceID: string
  let decoded: string
  try {
    workspaceID = decodeURIComponent(pathname.slice(1, split))
    decoded = decodeURIComponent(pathname.slice(split))
  } catch {
    return null
  }
  if (workspaceID === '' || workspaceID.includes('\0') || decoded.includes('\0')) return null
  const components = standardize(decoded)
  if (components.length === 0) return null
  return { workspaceID, path: `/${components.join('/')}` }
}
