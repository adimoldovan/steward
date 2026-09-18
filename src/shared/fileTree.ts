import { displayName, relativeTo, standardize } from './filePath.ts'
import { NATURAL_SORT } from './naturalSort.ts'

/**
 * `FileDocument.maxEditableByteCount` (survey §1). Shared rather than main-process-private because
 * the viewer's "File Too Large" notice quotes the same limit back to the reader, and two spellings
 * of it would drift into a notice naming a cap the classifier does not use.
 */
export const MAX_EDITABLE_BYTES = 100 * 1024 * 1024

/** Verbatim from `FileNode.defaultIgnoredNames` (survey §1). A custom set replaces this one. */
export const DEFAULT_IGNORED_NAMES: readonly string[] = [
  '.git',
  '.svn',
  '.hg',
  '.DS_Store',
  'node_modules',
  '.build',
  '.swiftpm',
  'DerivedData',
  'Pods',
  'Carthage',
  '.venv',
  'venv',
  '__pycache__',
  '.mypy_cache',
  '.pytest_cache',
  '.gradle',
  'target',
]

/** What `compareEntries` needs — just enough that a raw directory-listing entry qualifies too, with no wrapping. */
export interface SortableEntry {
  readonly name: string
  readonly isDirectory: boolean
}

/** Directories before files, then Finder-style ordering: numeric and case-insensitive. */
export function compareEntries(a: SortableEntry, b: SortableEntry): number {
  if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
  return NATURAL_SORT.compare(a.name, b.name)
}

/**
 * Full paths of the directories between `root` and `target`, outermost first, excluding both
 * ends. `[]` when `target` is a direct child of `root` or isn't under `root` at all. Ported from
 * `directoriesToReveal` (survey §1); the pure version has no tree to walk, so a path segment
 * counts as an ancestor whether or not it happens to be a symlink on disk.
 */
export function ancestorsToReveal(target: string, root: string): string[] {
  const relative = relativeTo(target, root)
  if (relative === null) return []
  const segments = relative.split('/')
  segments.pop()
  if (segments.length === 0) return []

  const base = `/${standardize(root).join('/')}`
  const result: string[] = []
  let current = base
  for (const segment of segments) {
    current = `${current}/${segment}`
    result.push(current)
  }
  return result
}

/** Ported from `FileIcon`'s categories (survey §4). Directories aren't a case — rows draw those themselves. */
/**
 * A list rather than a bare union, so a test can walk the categories: each one needs a colour rule
 * in `theme.css`, and a category added here without one renders on the muted default — which is how
 * these icons shipped uncoloured the first time.
 */
export const FILE_CATEGORIES = [
  'swift',
  'code',
  'markup',
  'stylesheet',
  'data',
  'text',
  'document',
  'image',
  'archive',
  'shell',
  'config',
  'generic',
] as const

export type FileCategory = (typeof FILE_CATEGORIES)[number]

function extensionsOf(category: FileCategory, extensions: string): Record<string, FileCategory> {
  const table: Record<string, FileCategory> = {}
  for (const extension of extensions.split(' ')) table[extension] = category
  return table
}

/** Verbatim from `FileIcon.swift:110-148`. */
const EXTENSION_CATEGORIES: Record<string, FileCategory> = {
  ...extensionsOf('swift', 'swift'),
  ...extensionsOf(
    'code',
    'js jsx mjs cjs ts tsx py rb go rs java kt kts scala c h cc cpp cxx hpp hh m mm cs php lua pl r dart ex exs clj hs',
  ),
  ...extensionsOf('markup', 'html htm xhtml xht xml opf svg vue'),
  ...extensionsOf('stylesheet', 'css scss sass less'),
  ...extensionsOf('data', 'json yaml yml toml plist ini csv tsv env'),
  ...extensionsOf('text', 'md markdown mdx rst txt text org rtf'),
  ...extensionsOf('document', 'pdf epub doc docx odt pages ppt pptx key xls xlsx numbers'),
  ...extensionsOf('image', 'png jpg jpeg gif bmp tiff tif webp heic heif icns ico'),
  ...extensionsOf('archive', 'zip tar gz tgz bz2 xz zst 7z rar'),
  ...extensionsOf('shell', 'sh bash zsh fish bat ps1'),
  ...extensionsOf('config', 'cfg conf config lock'),
}

/** Verbatim from `FileIcon.swift:157-162`. Keys must be extensionless. */
const NAME_CATEGORIES: Record<string, FileCategory> = {
  '.gitignore': 'config',
  '.gitattributes': 'config',
  '.gitmodules': 'config',
  '.editorconfig': 'config',
  '.env': 'config',
  '.swift-version': 'config',
  dockerfile: 'config',
  makefile: 'config',
  rakefile: 'code',
  podfile: 'code',
  readme: 'text',
  license: 'text',
}

const CATEGORY_ICONS: Record<FileCategory, string> = {
  swift: 'file-code',
  code: 'code',
  markup: 'globe',
  stylesheet: 'paintcan',
  data: 'json',
  text: 'file-text',
  document: 'book',
  image: 'file-media',
  archive: 'file-zip',
  shell: 'terminal',
  config: 'gear',
  generic: 'file',
}

/** NSString.pathExtension equivalent: `.env` has none, `prod.env` and `bundle.tar.gz` do. */
export function extensionOf(name: string): string {
  const index = name.lastIndexOf('.')
  if (index <= 0) return ''
  return name.slice(index + 1).toLowerCase()
}

/**
 * Extension wins over name, case-insensitive, falling back to `generic`. Takes a name or a full
 * path — `displayName` strips any directory part first, so a directory containing a dot (e.g.
 * `/a/b.c/README`) can't be misread as the file's own extension.
 */
export function categoryFor(pathOrName: string): FileCategory {
  const name = displayName(pathOrName)
  const extension = extensionOf(name)
  if (extension !== '') {
    const byExtension = EXTENSION_CATEGORIES[extension]
    if (byExtension !== undefined) return byExtension
  }
  const byName = NAME_CATEGORIES[name.toLowerCase()]
  if (byName !== undefined) return byName
  return 'generic'
}

/** The codicon name for `pathOrName`'s category. */
export function iconFor(pathOrName: string): string {
  return CATEGORY_ICONS[categoryFor(pathOrName)]
}

/**
 * The whole class attribute for a file or directory icon: the codicon, the block's own icon class
 * for its layout, and `file-icon--<category>`, which carries the colour. The colour class is the
 * same wherever an icon is drawn, so the palette and the tree tint alike from one set of rules
 * (`theme.css`). A directory is its own category — it has no name to read an extension off.
 */
export function iconClasses(pathOrName: string, isDirectory: boolean, block: string): string {
  if (isDirectory) return `codicon codicon-folder ${block} file-icon--directory`
  const category = categoryFor(pathOrName)
  return `codicon codicon-${iconFor(pathOrName)} ${block} file-icon--${category}`
}

/**
 * The extensions the preview draws itself, and the type each blob is labelled with. Steward routed
 * every one of these to QuickLook by the NUL-byte test alone and never looked at an extension
 * (survey-viewer §1.1); with no QuickLook to hand off to, an extension is all that is left to tell
 * a PNG from a tarball. Formats Chromium cannot decode are deliberately absent: an `<img>` that
 * silently draws nothing is worse than the "can't preview this" pane.
 */
const IMAGE_TYPES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
  avif: 'image/avif',
}

export function imageTypeFor(extension: string): string | null {
  return IMAGE_TYPES[extension] ?? null
}
