import { describe, expect, it } from 'vitest'
import { formatBytes, route, type Route } from '../../../src/renderer/fileViewer.ts'
import { MAX_EDITABLE_BYTES } from '../../../src/shared/fileTree.ts'
import type { DocumentState } from '../../../src/renderer/documents.ts'
import type { PathKind } from '../../../src/shared/fileSystem.ts'
import { diffTabURL } from '../../../src/shared/diffTab.ts'
import type { GitDiffResult } from '../../../src/shared/gitDiff.ts'

const text: DocumentState = { kind: 'text' }
const loading: DocumentState = { kind: 'loading' }

function nonText(extension: string): DocumentState {
  return { kind: 'nonText', extension }
}

describe('route', () => {
  it.each<[string, string | null, PathKind | null, DocumentState | null, Route]>([
    ['nothing chosen with no active tab', null, 'file', text, { kind: 'empty' }],
    ['the folder message when the path became a directory', '/root/pkg', 'directory', text, { kind: 'folder', path: '/root/pkg' }],
    ['loading while the stat is in flight', '/root/a.ts', null, text, { kind: 'loading', path: '/root/a.ts' }],
    ['loading while the document loads', '/root/a.ts', 'file', loading, { kind: 'loading', path: '/root/a.ts' }],
    ['loading while there is no document yet', '/root/a.ts', 'file', null, { kind: 'loading', path: '/root/a.ts' }],
    ['the editor for text', '/root/a.ts', 'file', text, { kind: 'editor' }],
    ['the size notice for a file over the cap', '/root/big.bin', 'file', { kind: 'tooLarge', byteCount: 999 }, { kind: 'tooLarge', path: '/root/big.bin', byteCount: 999 }],
    ['an image with the type its blob needs', '/root/a.jpg', 'file', nonText('jpg'), { kind: 'image', path: '/root/a.jpg', mediaType: 'image/jpeg' }],
    ['a pdf on its own branch', '/root/a.pdf', 'file', nonText('pdf'), { kind: 'pdf', path: '/root/a.pdf' }],
    ['the external hand-off for other binaries', '/root/a.zip', 'file', nonText('zip'), { kind: 'external', path: '/root/a.zip' }],
    ['the external hand-off for a file with no extension', '/root/tool', 'file', nonText(''), { kind: 'external', path: '/root/tool' }],
    // An <img> would draw a format Chromium cannot decode as nothing; the hand-off at least gives a button.
    ['the external hand-off for an image Chromium cannot decode', '/root/a.tiff', 'file', nonText('tiff'), { kind: 'external', path: '/root/a.tiff' }],
    ['nothing chosen for a denied read', '/root/a.ts', 'file', { kind: 'denied' }, { kind: 'empty' }],
    ['nothing chosen for a closed document', '/root/a.ts', 'file', { kind: 'closed' }, { kind: 'empty' }],
  ])('shows %s', (_name, path, kind, state, expected) => {
    expect(route(path, kind, state)).toEqual(expected)
  })

  // The order is the behaviour: were the document consulted first, a deleted file would keep
  // drawing its old contents, and a `text` document would win over "this is a directory now".
  it('consults the stat before the document, in every combination', () => {
    const kinds: PathKind[] = ['missing', 'directory']
    for (const kind of kinds) {
      for (const state of [text, loading, nonText('png'), nonText('pdf'), { kind: 'tooLarge', byteCount: 1 } as const]) {
        expect(route('/root/a', kind, state).kind).toBe(kind === 'missing' ? 'empty' : 'folder')
      }
    }
  })
})

describe('formatBytes', () => {
  // `ByteCountFormatter`'s `.file` style is decimal, which is why the 100 MiB cap reads as 104.9 MB.
  it('matches the decimal units the notice quotes', () => {
    expect(formatBytes(999)).toBe('999 bytes')
    expect(formatBytes(1000)).toBe('1.0 KB')
    expect(formatBytes(MAX_EDITABLE_BYTES)).toBe('104.9 MB')
  })
})

describe('route to a diff', () => {
  const url = diffTabURL('src/a.txt', 'staged')
  const loaded: GitDiffResult = {
    kind: 'diff',
    original: { title: 'HEAD', text: 'old' },
    modified: { title: 'index', text: 'new' },
  }

  it('waits with nothing loaded yet', () => {
    expect(route(url, null, null)).toEqual<Route>({ kind: 'diff', url, result: null })
  })

  // A diff url is not a path on disk, so the stat says `missing` and the store holds nothing.
  it('is decided by the tab kind alone, whatever the stat and the document say', () => {
    expect(route(url, 'missing', null, loaded)).toEqual<Route>({ kind: 'diff', url, result: loaded })
    expect(route(url, 'directory', text, loaded)).toEqual<Route>({ kind: 'diff', url, result: loaded })
  })

  // A stale result belonging to a diff tab that is no longer active must not leak into a file tab.
  it('ignores a diff result while a file tab or no tab is active', () => {
    expect(route('/root/a.ts', 'file', text, loaded)).toEqual<Route>({ kind: 'editor' })
    expect(route(null, 'file', null, loaded)).toEqual<Route>({ kind: 'empty' })
  })
})
