import { displayName, relativeTo, standardize } from './filePath.ts'

interface FileEntryBase {
  readonly path: string
  readonly name: string
}

/**
 * One entry in the lazy file tree. Ported from `FileNode` (survey §1). A discriminated union on
 * `isDirectory` so a file can never carry a loaded child list: a file's `children` is always
 * `null` (a leaf, draw no triangle); a directory's is `null` when not yet listed, or an array
 * once it is — `[]` covers both an empty directory and an unreadable one.
 */
export type FileTreeNode =
  | (FileEntryBase & { readonly isDirectory: false; readonly children: null })
  | (FileEntryBase & { readonly isDirectory: true; readonly children: readonly FileTreeNode[] | null })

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

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'accent' })

/** What `compareEntries` needs — just enough that a raw directory-listing entry qualifies too, with no wrapping. */
export interface SortableEntry {
  readonly name: string
  readonly isDirectory: boolean
}

/** Directories before files, then Finder-style ordering: numeric and case-insensitive. */
export function compareEntries(a: SortableEntry, b: SortableEntry): number {
  if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
  return collator.compare(a.name, b.name)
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
export type FileCategory =
  | 'swift'
  | 'code'
  | 'markup'
  | 'stylesheet'
  | 'data'
  | 'text'
  | 'document'
  | 'image'
  | 'archive'
  | 'shell'
  | 'config'
  | 'generic'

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
