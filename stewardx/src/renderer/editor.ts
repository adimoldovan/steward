import { monaco } from './monaco.ts'
import { h, type View } from './dom.ts'
import type { CreateBuffer, DocumentBuffer, FileDocument } from './documents.ts'

/** Steward's `.monospacedSystemFont(ofSize: 12)`, spelled the way the theme spells it. */
const FALLBACK_FONT_FAMILY = '"SF Mono", Menlo, Monaco, "Courier New", monospace'

function editorFontFamily(): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue('--vscode-editor-font-family').trim()
  return value === '' ? FALLBACK_FONT_FAMILY : value
}

/**
 * The editor settings that are real choices; everything else is Monaco's default (survey-viewer §2).
 *
 * Three of Steward's settings are missing on purpose. Folding, the folding ribbon and bracket-pair
 * emphasis are all off there to stop CodeEditSourceEditor 0.15.2 crashing (survey-viewer §6.1, §6.2),
 * and turning them off here would import a bug we do not have. `npm run verify:monaco` asserts
 * folding works.
 */
export function editorOptions(wordWrap: boolean): monaco.editor.IStandaloneEditorConstructionOptions {
  return {
    theme: 'vs-dark',
    fontFamily: editorFontFamily(),
    fontSize: 12,
    // Below 8, Monaco reads this as a multiple of the font size — Steward's `lineHeightMultiple`.
    lineHeight: 1.2,
    tabSize: 4,
    insertSpaces: true,
    wordWrap: wordWrap ? 'on' : 'off',
    minimap: { enabled: false },
    lineNumbers: 'on',
    renderWhitespace: 'none',
    padding: { top: 8, bottom: 8 },
    // Monaco watches the container itself, which is what a pane behind a draggable splitter needs.
    automaticLayout: true,
  }
}

/** The one buffer implementation that ships: a Monaco model, named by its file so its language resolves. */
class ModelBuffer implements DocumentBuffer {
  constructor(readonly model: monaco.editor.ITextModel) {}

  getValue(): string {
    return this.model.getValue()
  }

  setValue(text: string): void {
    this.model.setValue(text)
  }

  onDidChangeContent(listener: () => void): { dispose(): void } {
    return this.model.onDidChangeContent(listener)
  }

  dispose(): void {
    this.model.dispose()
  }
}

export const createMonacoBuffer: CreateBuffer = (path, text) => {
  const model = monaco.editor.createModel(text, undefined, monaco.Uri.file(path))
  model.updateOptions({ tabSize: 4, insertSpaces: true })
  return new ModelBuffer(model)
}

/**
 * One editor for the whole viewer column, re-pointed at each document's model rather than rebuilt
 * per file (ruling T3-R8): rebuilding would throw away the caret and scroll this saves. The editor
 * disposes with the view; the models do not — they belong to the documents.
 */
export class EditorView implements View {
  readonly el: HTMLElement
  /** The pane's one editor. Public because its options and actions are reached from outside the pane. */
  readonly editor: monaco.editor.IStandaloneCodeEditor
  private current: FileDocument | null = null

  /** `wordWrap` is the app-wide setting, `window.stewardx.uiState.wordWrap()`, not a per-file one. */
  constructor(wordWrap: boolean) {
    this.el = h('div', { class: 'editor-pane' })
    this.editor = monaco.editor.create(this.el, editorOptions(wordWrap))
  }

  /** Shows `target`, stashing the outgoing tab's caret and scroll and restoring the incoming one's. */
  show(target: FileDocument | null): void {
    const buffer = target?.buffer ?? null
    const model = buffer instanceof ModelBuffer ? buffer.model : null
    // The same document again. A document opened while it was still loading has no buffer yet, so
    // this is also how the model its load created reaches the editor — and the view state, which
    // belongs to the tab rather than to the model, is left alone.
    if (target === this.current) {
      if (this.editor.getModel() !== model) this.editor.setModel(model)
      return
    }
    this.stashViewState()
    this.current = target
    this.editor.setModel(model)
    const viewState = target?.viewState ?? null
    if (viewState !== null) this.editor.restoreViewState(viewState)
  }

  focus(): void {
    this.editor.focus()
  }

  dispose(): void {
    this.stashViewState()
    this.editor.dispose()
    this.el.remove()
  }

  private stashViewState(): void {
    const current = this.current
    if (current !== null && current.buffer !== null) current.viewState = this.editor.saveViewState()
  }
}
