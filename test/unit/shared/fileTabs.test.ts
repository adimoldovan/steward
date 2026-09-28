import { describe, expect, it } from 'vitest'
import {
  activate,
  activeURL,
  close,
  displayTitle,
  emptyTabs,
  openInNewTab,
  pin,
  replacePreview,
  restore,
  setActiveURL,
  snapshot,
  type TabsState,
} from '../../../src/shared/fileTabs.ts'
import { diffTabURL } from '../../../src/shared/diffTab.ts'

const keepNever = () => false
const keepAlways = () => true

function withTabs(...tabs: { url: string; isPreview: boolean }[]): TabsState {
  const active = tabs[tabs.length - 1]?.url ?? null
  return { tabs, active }
}

describe('replacePreview', () => {
  it('appends and previews when no preview tab exists', () => {
    const { state, displaced } = replacePreview(emptyTabs, '/a.ts', keepNever)
    expect(state.tabs).toEqual([{ url: '/a.ts', isPreview: true }])
    expect(state.active).toBe('/a.ts')
    expect(displaced).toBeNull()
  })

  it('activates an already-open preview tab without duplicating or re-ordering', () => {
    const start: TabsState = { tabs: [{ url: '/a.ts', isPreview: false }, { url: '/b.ts', isPreview: true }], active: '/a.ts' }
    const { state, displaced } = replacePreview(start, '/b.ts', keepNever)
    expect(state.tabs).toEqual(start.tabs)
    expect(state.active).toBe('/b.ts')
    expect(displaced).toBeNull()
  })

  it('activates an already-open pinned tab without un-pinning it', () => {
    const start: TabsState = { tabs: [{ url: '/a.ts', isPreview: false }], active: null }
    const { state, displaced } = replacePreview(start, '/a.ts', keepAlways)
    expect(state.tabs).toEqual([{ url: '/a.ts', isPreview: false }])
    expect(displaced).toBeNull()
  })

  it('never consults keepDisplaced for a tab that is already open', () => {
    const start = withTabs({ url: '/a.ts', isPreview: false }, { url: '/b.ts', isPreview: true })
    const keepDisplaced = () => {
      throw new Error('keepDisplaced must not be called when the url is already open')
    }
    expect(() => replacePreview(start, '/a.ts', keepDisplaced)).not.toThrow()
    expect(() => replacePreview(start, '/b.ts', keepDisplaced)).not.toThrow()
  })

  it('replaces the preview in place, preserving position, and returns the displaced url', () => {
    const start = withTabs({ url: '/a.ts', isPreview: false }, { url: '/b.ts', isPreview: true }, { url: '/c.ts', isPreview: false })
    const { state, displaced } = replacePreview(start, '/new.ts', keepNever)
    expect(state.tabs).toEqual([
      { url: '/a.ts', isPreview: false },
      { url: '/new.ts', isPreview: true },
      { url: '/c.ts', isPreview: false },
    ])
    expect(state.active).toBe('/new.ts')
    expect(displaced).toBe('/b.ts')
  })

  it('pins a dirty preview in place and appends the new tab instead of dropping it', () => {
    const start = withTabs({ url: '/a.ts', isPreview: false }, { url: '/b.ts', isPreview: true })
    const { state, displaced } = replacePreview(start, '/new.ts', keepAlways)
    expect(state.tabs).toEqual([
      { url: '/a.ts', isPreview: false },
      { url: '/b.ts', isPreview: false },
      { url: '/new.ts', isPreview: true },
    ])
    expect(state.active).toBe('/new.ts')
    expect(displaced).toBeNull()
  })
})

describe('openInNewTab', () => {
  it('appends a new file already pinned', () => {
    const state = openInNewTab(emptyTabs, '/a.ts')
    expect(state.tabs).toEqual([{ url: '/a.ts', isPreview: false }])
    expect(state.active).toBe('/a.ts')
  })

  it('promotes an existing preview to pinned in place, without moving it', () => {
    const start = withTabs({ url: '/a.ts', isPreview: false }, { url: '/b.ts', isPreview: true }, { url: '/c.ts', isPreview: false })
    const state = openInNewTab(start, '/b.ts')
    expect(state.tabs).toEqual([
      { url: '/a.ts', isPreview: false },
      { url: '/b.ts', isPreview: false },
      { url: '/c.ts', isPreview: false },
    ])
    expect(state.active).toBe('/b.ts')
  })

  it('leaves an already-pinned tab untouched but active', () => {
    const start = withTabs({ url: '/a.ts', isPreview: false }, { url: '/b.ts', isPreview: false })
    const state = openInNewTab(start, '/a.ts')
    expect(state.tabs).toEqual(start.tabs)
    expect(state.active).toBe('/a.ts')
  })
})

describe('pin', () => {
  it('is a no-op when the url is not open', () => {
    const start = withTabs({ url: '/a.ts', isPreview: false })
    expect(pin(start, '/missing.ts')).toBe(start)
  })

  it('pins a preview tab in place and activates it', () => {
    const start = withTabs({ url: '/a.ts', isPreview: true })
    const state = pin(start, '/a.ts')
    expect(state.tabs).toEqual([{ url: '/a.ts', isPreview: false }])
    expect(state.active).toBe('/a.ts')
  })
})

describe('activate', () => {
  it('is a no-op when the url is not open', () => {
    const start = withTabs({ url: '/a.ts', isPreview: false })
    expect(activate(start, '/missing.ts')).toBe(start)
  })

  it('activates an open tab without changing order or pin state', () => {
    const start = withTabs({ url: '/a.ts', isPreview: false }, { url: '/b.ts', isPreview: true })
    const state = activate(start, '/a.ts')
    expect(state.tabs).toEqual(start.tabs)
    expect(state.active).toBe('/a.ts')
  })
})

describe('close', () => {
  const abc = withTabs({ url: '/a.ts', isPreview: false }, { url: '/b.ts', isPreview: false }, { url: '/c.ts', isPreview: false })

  it('closing a non-active tab leaves the active tab untouched', () => {
    const state = { ...abc, active: '/a.ts' }
    const result = close(state, '/b.ts')
    expect(result.active).toBe('/a.ts')
    expect(result.tabs.map((t) => t.url)).toEqual(['/a.ts', '/c.ts'])
  })

  it('closing the active tab activates the neighbour at the same index', () => {
    const state = { ...abc, active: '/b.ts' }
    const result = close(state, '/b.ts')
    expect(result.active).toBe('/c.ts')
  })

  it('closing the last active tab activates the new last tab', () => {
    const state = { ...abc, active: '/c.ts' }
    const result = close(state, '/c.ts')
    expect(result.active).toBe('/b.ts')
  })

  it('closing the only tab clears the selection', () => {
    const state = withTabs({ url: '/a.ts', isPreview: false })
    const result = close(state, '/a.ts')
    expect(result.tabs).toEqual([])
    expect(result.active).toBeNull()
  })

  it('is a no-op when the url is not open', () => {
    expect(close(abc, '/missing.ts')).toBe(abc)
  })
})

describe('activeURL / setActiveURL', () => {
  it('reads the active url', () => {
    const state = withTabs({ url: '/a.ts', isPreview: false })
    expect(activeURL(state)).toBe('/a.ts')
    expect(activeURL(emptyTabs)).toBeNull()
  })

  it('null clears the selection', () => {
    const state = withTabs({ url: '/a.ts', isPreview: false })
    expect(setActiveURL(state, null).active).toBeNull()
  })

  it('a url with no open tab leaves the selection unchanged', () => {
    const state = withTabs({ url: '/a.ts', isPreview: false })
    expect(setActiveURL(state, '/missing.ts')).toBe(state)
  })
})

describe('displayTitle', () => {
  it('is the base name with no collision', () => {
    expect(displayTitle('/repo/docs/README.md', ['/repo/docs/README.md', '/repo/src/index.ts'])).toBe('README.md')
  })

  it('appends the parent directory name on a collision, one level only', () => {
    const open = ['/repo/docs/README.md', '/repo/README.md']
    expect(displayTitle('/repo/docs/README.md', open)).toBe('README.md — docs')
    expect(displayTitle('/repo/README.md', open)).toBe('README.md — repo')
  })

  it('does not disambiguate when the parent is empty or root', () => {
    expect(displayTitle('/README.md', ['/README.md', '/nested/README.md'])).toBe('README.md')
  })

  // `DiffSource.title`: the two sides of one file have to read as two tabs.
  it('names the side a diff tab shows', () => {
    expect(displayTitle(diffTabURL('src/a.txt', 'staged'), [])).toBe('a.txt (staged)')
    expect(displayTitle(diffTabURL('src/a.txt', 'unstaged'), [])).toBe('a.txt (unstaged)')
    expect(displayTitle(diffTabURL('src/a.txt', 'committed'), [])).toBe('a.txt (committed)')
  })

  // The suffix already tells the diff apart from the file, so pulling the file tab's parent
  // directory in as well would be noise on a title that never collided.
  it('leaves a file tab alone when only a diff of the same name is also open', () => {
    const open = ['/repo/src/a.txt', diffTabURL('src/a.txt', 'staged')]
    expect(displayTitle('/repo/src/a.txt', open)).toBe('a.txt')
  })
})

describe('persistence', () => {
  it('round-trips open order, preview flags, and the active url, including a mid-list preview', () => {
    const built = openInNewTab(replacePreview(openInNewTab(emptyTabs, '/a.ts'), '/b.ts', keepNever).state, '/c.ts')
    const snap = snapshot(built)
    expect(snap.openFiles).toEqual([
      { url: '/a.ts', isPreview: false },
      { url: '/b.ts', isPreview: true },
      { url: '/c.ts', isPreview: false },
    ])
    expect(snap.activeURL).toBe('/c.ts')

    const restored = restore(emptyTabs, snap)
    expect(restored).toEqual(built)
  })

  /**
   * A persisted diff would come back naming a change that may well have been committed since, and
   * the replay would open a document for a url that is not a path.
   */
  it('drops diff tabs, and the active url when it names one', () => {
    const withDiff = openInNewTab(openInNewTab(emptyTabs, '/a.ts'), diffTabURL('src/a.txt', 'staged'))
    const snap = snapshot(withDiff)
    expect(snap.openFiles).toEqual([{ url: '/a.ts', isPreview: false }])
    expect(snap.activeURL).toBeNull()
  })

  it('keeps a file active when the diff it drops was not the active tab', () => {
    const built = openInNewTab(openInNewTab(emptyTabs, diffTabURL('src/a.txt', 'unstaged')), '/a.ts')
    expect(snapshot(built)).toEqual({ openFiles: [{ url: '/a.ts', isPreview: false }], activeURL: '/a.ts' })
  })

  it('is a no-op when any tab is already open', () => {
    const state = withTabs({ url: '/a.ts', isPreview: false })
    const restored = restore(state, { openFiles: [{ url: '/z.ts', isPreview: false }], activeURL: '/z.ts' })
    expect(restored).toBe(state)
  })

  // Open tabs with nothing active is a state nothing else here produces, and the viewer reads it as
  // an empty pane whose Cmd-W closes the window. A snapshot that names no active tab therefore
  // leaves the replay's own choice standing rather than clearing it.
  it('leaves the last replayed tab active when the snapshot names none', () => {
    const restored = restore(emptyTabs, {
      openFiles: [
        { url: '/a.ts', isPreview: false },
        { url: '/b.ts', isPreview: false },
      ],
      activeURL: null,
    })
    expect(restored.tabs.map((tab) => tab.url)).toEqual(['/a.ts', '/b.ts'])
    expect(restored.active).toBe('/b.ts')
  })
})
