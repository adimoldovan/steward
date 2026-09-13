import { monaco } from './monaco.ts'
import { h, type View } from './dom.ts'
import { bufferURI, editorOptions } from './editor.ts'
import type { GitDiffText } from '../shared/gitDiff.ts'

/** One diff on screen: which file, which side of the index, and the two full texts (Ruling P4-R1). */
export interface DiffDisplay {
  readonly workspaceID: string
  /** Repo-root-relative, as the tab url carries it. Names the models, so it also picks the language. */
  readonly path: string
  readonly staged: boolean
  readonly original: GitDiffText
  readonly modified: GitDiffText
}

export interface DiffModels {
  readonly original: monaco.editor.ITextModel
  readonly modified: monaco.editor.ITextModel
}

/**
 * The model key. `bufferURI` is Phase 3's per-workspace key verbatim — the query is the one part of
 * a `file:` URI that changes the key while leaving the file name (and so the language) intact — with
 * the side and the staged flag folded into the same query, so a file's two diffs and its editor
 * buffer are three different models rather than one Monaco refuses to create twice.
 */
export function diffModelURI(diff: DiffDisplay, side: 'original' | 'modified'): monaco.Uri {
  return bufferURI(diff.path, `${diff.workspaceID}&diff=${diff.staged ? 'staged' : 'unstaged'}&side=${side}`)
}

function sourceKey(diff: DiffDisplay): string {
  return diffModelURI(diff, 'original').toString()
}

/**
 * The two models one diff is drawn from, and the only thing that owns them. Split out of the view
 * below because it is the half that can be tested headlessly: a real Monaco *model* needs no layout,
 * a real diff *editor* renders into a canvas happy-dom has not got (`verify:monaco` drives that).
 */
export class DiffModelStore {
  private models: DiffModels | null = null
  private key: string | null = null

  /**
   * The models already on screen, with `diff`'s texts replaced in place — Steward's in-place
   * `replaceCharacters` (`DiffPane.swift:219-220`), which is what keeps the scroll position across
   * a reload. `null` when `diff` names a different file or side, which needs new models.
   */
  reuse(diff: DiffDisplay): DiffModels | null {
    const models = this.models
    if (models === null || sourceKey(diff) !== this.key) return null
    if (models.original.getValue() !== diff.original.text) models.original.setValue(diff.original.text)
    if (models.modified.getValue() !== diff.modified.text) models.modified.setValue(diff.modified.text)
    return models
  }

  /** Only ever called with nothing held — Monaco throws on a second model for one URI. */
  create(diff: DiffDisplay): DiffModels {
    this.key = sourceKey(diff)
    this.models = {
      original: monaco.editor.createModel(diff.original.text, undefined, diffModelURI(diff, 'original')),
      modified: monaco.editor.createModel(diff.modified.text, undefined, diffModelURI(diff, 'modified')),
    }
    return this.models
  }

  /**
   * The whole of one `show`: reuse what is already up, or detach, dispose and build the next pair.
   * `setModel` is passed in rather than reached for because a real Monaco diff editor cannot be
   * built headlessly — it renders into a canvas happy-dom has not got — while its models can, and
   * the models are what leaks. Detaching before disposing, never the other way round.
   */
  apply(diff: DiffDisplay | null, setModel: (models: DiffModels | null) => void): void {
    if (diff !== null && this.reuse(diff) !== null) return
    setModel(null)
    this.dispose()
    if (diff === null) return
    setModel(this.create(diff))
  }

  /** Unlike the file editor's models, these belong here: nothing else can dispose them. */
  dispose(): void {
    const models = this.models
    this.models = null
    this.key = null
    if (models === null) return
    models.original.dispose()
    models.modified.dispose()
  }
}

/**
 * The file editor's options plus the three this pane decides for itself. Folding is **on**, which
 * Steward could never enable (`NoLineFoldProvider`, README) — the crash it routed around is
 * CodeEditSourceEditor's, not Monaco's. `wordWrap` is the app-wide setting, not a per-diff one.
 */
export function diffEditorOptions(wordWrap: boolean): monaco.editor.IStandaloneDiffEditorConstructionOptions {
  return {
    ...editorOptions(wordWrap),
    // Read-only but still selectable, so the diff can be copied (`DiffPane.swift:242-243`).
    readOnly: true,
    originalEditable: false,
    folding: true,
  }
}

/**
 * The whole of what Steward spent `WordDiff`, `DiffHighlightProvider`, `DiffLineNumbers` and
 * `DiffGutterView` on: Monaco is handed the before and after texts and computes the diff, the
 * per-line numbering and the intra-line highlight itself. Nothing here parses a patch.
 */
export class DiffEditorView implements View {
  readonly el: HTMLElement
  readonly editor: monaco.editor.IStandaloneDiffEditor
  private readonly store = new DiffModelStore()

  constructor(wordWrap: boolean) {
    this.el = h('div', { class: 'diff-editor-pane' })
    this.editor = monaco.editor.createDiffEditor(this.el, diffEditorOptions(wordWrap))
    this.enableFolding()
  }

  /**
   * Monaco overwrites `folding` with false on both sub-editors
   * (`diffEditorEditors._adjustOptionsForSubEditor`), unconditionally and with no option to say
   * otherwise, so `diffEditorOptions`' `folding: true` never reaches them. Setting it on the
   * sub-editors themselves is the only way in — and every `updateOptions` on the diff editor
   * re-runs that adjustment, so every caller of one has to follow it with this.
   */
  private enableFolding(): void {
    this.editor.getOriginalEditor().updateOptions({ folding: true })
    this.editor.getModifiedEditor().updateOptions({ folding: true })
  }

  /** Points the editor at one diff, or at nothing. */
  show(diff: DiffDisplay | null): void {
    this.store.apply(diff, (models) => this.editor.setModel(models))
  }

  /** View ▸ Word Wrap is app-wide and reaches the diff pane too (survey-diff §7). */
  setWordWrap(wrap: boolean): void {
    this.editor.updateOptions({ wordWrap: wrap ? 'on' : 'off' })
    this.enableFolding()
  }

  dispose(): void {
    this.editor.setModel(null)
    this.store.dispose()
    this.editor.dispose()
    this.el.remove()
  }
}
