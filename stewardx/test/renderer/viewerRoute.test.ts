import { describe, expect, it } from 'vitest'
import { formatBytes, route, type Route } from '../../src/renderer/fileViewer.ts'
import { imageTypeFor } from '../../src/shared/fileTree.ts'
import { MAX_EDITABLE_BYTES } from '../../src/shared/fileTree.ts'
import type { DocumentState } from '../../src/renderer/documents.ts'
import type { PathKind } from '../../src/shared/fileSystem.ts'
import { diffTabURL } from '../../src/shared/diffTab.ts'
import type { GitDiffResult } from '../../src/shared/gitDiff.ts'

const text: DocumentState = { kind: 'text' }
const loading: DocumentState = { kind: 'loading' }

function nonText(extension: string): DocumentState {
  return { kind: 'nonText', extension }
}

describe('route', () => {
  it('shows nothing chosen when no tab is active', () => {
    expect(route(null, 'file', text)).toEqual<Route>({ kind: 'empty' })
  })

  // The whole reason Steward carries a `changeToken`: the stat runs again and its answer beats
  // whatever the buffer still holds, so a deleted file cannot keep drawing its old contents.
  it('falls to empty when the live stat says the file is gone, whatever the document holds', () => {
    expect(route('/root/a.ts', 'missing', text)).toEqual<Route>({ kind: 'empty' })
    expect(route('/root/a.ts', 'missing', nonText('png'))).toEqual<Route>({ kind: 'empty' })
    expect(route('/root/a.ts', 'missing', { kind: 'tooLarge', byteCount: 1 })).toEqual<Route>({ kind: 'empty' })
  })

  it('shows the folder message when the path became a directory', () => {
    expect(route('/root/pkg', 'directory', text)).toEqual<Route>({ kind: 'folder', path: '/root/pkg' })
  })

  it('waits while the stat is still in flight', () => {
    expect(route('/root/a.ts', null, text)).toEqual<Route>({ kind: 'loading', path: '/root/a.ts' })
  })

  it('waits while the document is still loading, and while there is no document yet', () => {
    expect(route('/root/a.ts', 'file', loading)).toEqual<Route>({ kind: 'loading', path: '/root/a.ts' })
    expect(route('/root/a.ts', 'file', null)).toEqual<Route>({ kind: 'loading', path: '/root/a.ts' })
  })

  it('shows the editor for text', () => {
    expect(route('/root/a.ts', 'file', text)).toEqual<Route>({ kind: 'editor' })
  })

  it('shows the notice for a file over the cap, carrying the size it was told', () => {
    expect(route('/root/big.bin', 'file', { kind: 'tooLarge', byteCount: 999 })).toEqual<Route>({
      kind: 'tooLarge',
      path: '/root/big.bin',
      byteCount: 999,
    })
  })

  it('routes an image extension to the image branch, with the type its blob needs', () => {
    expect(route('/root/a.png', 'file', nonText('png'))).toEqual<Route>({
      kind: 'image',
      path: '/root/a.png',
      mediaType: 'image/png',
    })
    expect(route('/root/a.jpg', 'file', nonText('jpg'))).toEqual<Route>({
      kind: 'image',
      path: '/root/a.jpg',
      mediaType: 'image/jpeg',
    })
  })

  it('routes a pdf to its own branch', () => {
    expect(route('/root/a.pdf', 'file', nonText('pdf'))).toEqual<Route>({ kind: 'pdf', path: '/root/a.pdf' })
  })

  it('offers the external hand-off for every other binary', () => {
    expect(route('/root/a.zip', 'file', nonText('zip'))).toEqual<Route>({ kind: 'external', path: '/root/a.zip' })
    // No extension at all — an executable, say — takes the same branch rather than an image one.
    expect(route('/root/tool', 'file', nonText(''))).toEqual<Route>({ kind: 'external', path: '/root/tool' })
  })

  // A refused read and a forgotten buffer both mean "nothing to show here", and the stat that
  // admitted the path would report either as missing anyway.
  it('treats a denied read and a closed document as nothing selected', () => {
    expect(route('/root/a.ts', 'file', { kind: 'denied' })).toEqual<Route>({ kind: 'empty' })
    expect(route('/root/a.ts', 'file', { kind: 'closed' })).toEqual<Route>({ kind: 'empty' })
  })

  // The order is the behaviour: were the document consulted first, a `tooLarge` or `text` document
  // would win over a stat saying "this is a directory now".
  it('consults the stat before the document, in every combination', () => {
    const kinds: PathKind[] = ['missing', 'directory']
    for (const kind of kinds) {
      for (const state of [text, loading, nonText('png'), nonText('pdf'), { kind: 'tooLarge', byteCount: 1 } as const]) {
        expect(route('/root/a', kind, state).kind).toBe(kind === 'missing' ? 'empty' : 'folder')
      }
    }
  })
})

describe('imageTypeFor', () => {
  it('names a type for the formats Chromium can decode', () => {
    expect(imageTypeFor('png')).toBe('image/png')
    expect(imageTypeFor('svg')).toBe('image/svg+xml')
    expect(imageTypeFor('avif')).toBe('image/avif')
  })

  // A format an <img> would draw as nothing belongs on the "can't preview" branch, where the
  // reader at least gets a button, not on a silently blank image.
  it('refuses a format Chromium cannot decode', () => {
    expect(imageTypeFor('tiff')).toBeNull()
    expect(imageTypeFor('psd')).toBeNull()
    expect(imageTypeFor('')).toBeNull()
  })
})

describe('formatBytes', () => {
  // `ByteCountFormatter`'s `.file` style is decimal, which is why the 100 MiB cap reads as 104.9 MB.
  it('matches the decimal units the notice quotes', () => {
    expect(formatBytes(0)).toBe('0 bytes')
    expect(formatBytes(999)).toBe('999 bytes')
    expect(formatBytes(1000)).toBe('1.0 KB')
    expect(formatBytes(1_500_000)).toBe('1.5 MB')
    expect(formatBytes(MAX_EDITABLE_BYTES)).toBe('104.9 MB')
  })
})

describe('route to a diff', () => {
  const url = diffTabURL('src/a.txt', true)
  const loaded: GitDiffResult = {
    kind: 'diff',
    original: { title: 'HEAD', text: 'old' },
    modified: { title: 'index', text: 'new' },
  }

  it('waits with nothing loaded yet', () => {
    expect(route(url, null, null)).toEqual<Route>({ kind: 'diff', url, result: null })
  })

  it('hands the loaded result on', () => {
    expect(route(url, 'file', null, loaded)).toEqual<Route>({ kind: 'diff', url, result: loaded })
  })

  /**
   * The branch has to come *before* the stat and the document lookups: a diff url is not a path on
   * disk, so the stat says `missing` (which would route to the empty state) and the store, if it had
   * ever been asked, holds nothing.
   */
  it('is decided by the tab kind alone, whatever the stat and the document say', () => {
    expect(route(url, 'missing', null, loaded)).toEqual<Route>({ kind: 'diff', url, result: loaded })
    expect(route(url, 'directory', text, loaded)).toEqual<Route>({ kind: 'diff', url, result: loaded })
    expect(route(url, 'file', text, loaded)).toEqual<Route>({ kind: 'diff', url, result: loaded })
  })

  it('still shows nothing chosen when no tab is active, diff result or not', () => {
    expect(route(null, 'file', null, loaded)).toEqual<Route>({ kind: 'empty' })
  })

  // A stale result belonging to a diff tab that is no longer active must not leak into a file tab.
  it('ignores a diff result while a file tab is active', () => {
    expect(route('/root/a.ts', 'file', text, loaded)).toEqual<Route>({ kind: 'editor' })
  })
})
