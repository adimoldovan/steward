import { afterEach, describe, expect, it } from 'vitest'
import {
  DiffModelStore,
  diffEditorOptions,
  diffModelURI,
  type DiffDisplay,
  type DiffModels,
} from '../../../src/renderer/diffEditor.ts'
import { bufferURI, editorOptions } from '../../../src/renderer/editor.ts'
import { monaco } from '../../../src/renderer/monaco.ts'

function display(overrides: Partial<DiffDisplay> = {}): DiffDisplay {
  return {
    workspaceID: 'w1',
    path: 'src/a.ts',
    staged: true,
    original: { title: 'HEAD', text: 'old' },
    modified: { title: 'index', text: 'new' },
    ...overrides,
  }
}

/** Every model still alive after a test is one the store failed to let go of. */
afterEach(() => {
  for (const model of monaco.editor.getModels()) model.dispose()
})

// The view around this store cannot be built here — Monaco's diff editor renders into a canvas
// happy-dom has not got — but the models can, and they are what leaks.
describe('the diff editor’s models', () => {
  it('keys the two sides apart, and both apart from the file editor’s own buffer', () => {
    const keys = [
      diffModelURI(display({ staged: true }), 'original').toString(),
      diffModelURI(display({ staged: true }), 'modified').toString(),
      diffModelURI(display({ staged: false }), 'original').toString(),
      diffModelURI(display({ staged: false }), 'modified').toString(),
      bufferURI('src/a.ts', 'w1').toString(),
    ]
    expect(new Set(keys).size).toBe(keys.length)
  })

  // Phase 3's rule: the workspace rides in the query, so two workspaces can hold the same path.
  it('keys the same diff in two workspaces apart', () => {
    const here = diffModelURI(display(), 'original').toString()
    const there = diffModelURI(display({ workspaceID: 'w2' }), 'original').toString()
    expect(here).not.toBe(there)
  })

  // The language is resolved off the file name in the URI's path, which the query must leave alone.
  it('names the models after the file, so Monaco can still find the language', () => {
    const model = new DiffModelStore()
    const created = model.create(display())
    expect(created.original.uri.path).toBe('/src/a.ts')
    expect(created.original.getLanguageId()).toBe('typescript')
    model.dispose()
  })

  it('creates one model per side, holding the two texts', () => {
    const store = new DiffModelStore()
    const models = store.create(display())
    expect(models.original.getValue()).toBe('old')
    expect(models.modified.getValue()).toBe('new')
    expect(monaco.editor.getModels()).toHaveLength(2)
    store.dispose()
    expect(monaco.editor.getModels()).toHaveLength(0)
  })

  /**
   * A reload of the diff already showing replaces the texts in the models it already has — Steward's
   * in-place `replaceCharacters` — rather than building a second pair.
   */
  it('reuses the same two models when the source has not changed', () => {
    const store = new DiffModelStore()
    const first = store.create(display())
    const again = store.reuse(display({ original: { title: 'HEAD', text: 'older' } }))
    expect(again?.original).toBe(first.original)
    expect(again?.modified).toBe(first.modified)
    expect(again?.original.getValue()).toBe('older')
    expect(monaco.editor.getModels()).toHaveLength(2)
    store.dispose()
  })

  it('refuses to reuse another file’s models, and another side’s', () => {
    const store = new DiffModelStore()
    store.create(display())
    expect(store.reuse(display({ path: 'src/b.ts' }))).toBeNull()
    expect(store.reuse(display({ staged: false }))).toBeNull()
    expect(store.reuse(display({ workspaceID: 'w2' }))).toBeNull()
    store.dispose()
  })

  it('holds nothing to reuse before anything is created, or after it is disposed', () => {
    const store = new DiffModelStore()
    expect(store.reuse(display())).toBeNull()
    store.create(display())
    store.dispose()
    expect(store.reuse(display())).toBeNull()
  })

  // Monaco throws on a second model for one URI, so the old pair has to be gone before the new one
  // exists — which is also what stops a closed tab leaking two models.
  it('lets the old pair go before creating the next, so the same diff can be reopened', () => {
    const store = new DiffModelStore()
    store.create(display())
    store.dispose()
    expect(monaco.editor.getModels()).toHaveLength(0)
    expect(() => store.create(display())).not.toThrow()
    expect(monaco.editor.getModels()).toHaveLength(2)
    store.dispose()
  })
})

/**
 * `DiffEditorView.show` is one line over `apply`, and `apply` needs nothing from the editor but
 * `setModel` — so the three lines joining the tested store to the tested viewer are driven here with
 * a recording `setModel`, rather than left to a real editor that cannot render headlessly.
 */
describe('DiffModelStore.apply', () => {
  it('attaches a fresh pair, then lets both models go on the way out', () => {
    const store = new DiffModelStore()
    const attached: Array<DiffModels | null> = []
    store.apply(display(), (models) => attached.push(models))
    expect(monaco.editor.getModels()).toHaveLength(2)

    store.apply(null, (models) => attached.push(models))
    expect(monaco.editor.getModels()).toHaveLength(0)
    expect(attached.map((models) => models === null)).toEqual([true, false, true])
  })

  /** A model disposed while the editor still holds it is a model Monaco is drawing from a corpse. */
  it('detaches the editor before it disposes the models', () => {
    const store = new DiffModelStore()
    let held: DiffModels | null = null
    const disposedWhenDetached: boolean[] = []
    store.apply(display(), (models) => {
      if (models !== null) held = models
    })
    const created = held as DiffModels | null
    if (created === null) throw new Error('apply attached no models')
    store.apply(null, (models) => {
      if (models === null) disposedWhenDetached.push(created.original.isDisposed())
    })
    expect(disposedWhenDetached).toEqual([false])
    expect(created.original.isDisposed()).toBe(true)
  })

  it('swaps the pair for a different source, leaving the old one disposed', () => {
    const store = new DiffModelStore()
    const attached: Array<DiffModels | null> = []
    store.apply(display(), (models) => attached.push(models))
    const first = attached[1]
    store.apply(display({ path: 'src/b.ts' }), (models) => attached.push(models))

    expect(first?.original.isDisposed()).toBe(true)
    expect(monaco.editor.getModels()).toHaveLength(2)
    expect(attached[3]?.original.uri.path).toBe('/src/b.ts')
    store.apply(null, () => {})
  })

  /** The same source again must not touch the editor at all — that is what keeps the scroll. */
  it('leaves the editor alone when only the texts changed', () => {
    const store = new DiffModelStore()
    const attached: Array<DiffModels | null> = []
    store.apply(display(), (models) => attached.push(models))
    store.apply(display({ modified: { title: 'index', text: 'newer' } }), (models) => attached.push(models))

    expect(attached).toHaveLength(2)
    expect(monaco.editor.getModels()).toHaveLength(2)
    expect(attached[1]?.modified.getValue()).toBe('newer')
    store.apply(null, () => {})
  })
})

describe('diffEditorOptions', () => {
  it('is read-only on both sides', () => {
    expect(diffEditorOptions(false).readOnly).toBe(true)
    expect(diffEditorOptions(false).originalEditable).toBe(false)
  })

  // The one thing Steward's diff pane had to give up and this one does not.
  it('turns folding on', () => {
    expect(diffEditorOptions(false).folding).toBe(true)
  })

  it('takes word wrap from the setting it is given, not a literal', () => {
    expect(diffEditorOptions(true).wordWrap).toBe('on')
    expect(diffEditorOptions(false).wordWrap).toBe('off')
  })

  it('keeps every choice the file editor already made', () => {
    expect(diffEditorOptions(false)).toMatchObject(editorOptions(false))
  })
})
