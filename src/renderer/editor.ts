import { EDITOR_THEME, ensureEditorTheme, monaco } from './monaco.ts'
import { h, themeValue, type View } from './dom.ts'
import type { CreateBuffer, DocumentBuffer, FileDocument } from './documents.ts'
import { isMarkdown } from '../shared/markdownHTML.ts'
import { linkPasteReplacement } from '../shared/markdownLinkPaste.ts'

/**
 * The editor settings that are real choices; everything else is Monaco's default (survey-viewer §2).
 *
 * Three of Steward's settings are missing on purpose. Folding, the folding ribbon and the
 * matching-bracket highlight are all off there to stop CodeEditSourceEditor 0.15.2 crashing
 * (survey-viewer §6.1, §6.2), and turning them off here would import a bug we do not have. The two
 * that need an editor contribution are imported in `monaco.ts`; `verify:monaco` checks all three.
 */
export function editorOptions(wordWrap: boolean): monaco.editor.IStandaloneEditorConstructionOptions {
  // Here rather than at either call site: `diffEditor.ts` spreads this same object, so both
  // editors get the theme defined before they ask Monaco for it.
  ensureEditorTheme()
  return {
    theme: EDITOR_THEME,
    // Steward's `.monospacedSystemFont(ofSize: 12)`, which the theme already spells out.
    fontFamily: themeValue('--font-mono'),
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

/**
 * The model's URI carries the workspace in its query, because Monaco keys its models by URI and
 * throws on a second model for one — and two workspaces can have the same absolute path open at
 * once (a plain worktree shares its parent's folder). The query is the one part of a `file:` URI
 * that changes `toString()`, which is the model key, while leaving `uri.path` alone: the language
 * is resolved from the file name in that path, so it has to survive intact.
 *
 * Two buffers on one file are the point, not a compromise. Steward's `FileDocumentStore` is per
 * workspace with its own storage per document, so two workspaces sharing a folder had two
 * independent buffers and two independent dirty states; sharing one model would tie them together.
 * Two buffers saving over each other is what the write's baseline comparison already catches.
 */
export function bufferURI(path: string, scope: string): monaco.Uri {
  return monaco.Uri.file(path).with({ query: scope })
}

/**
 * The language is left to Monaco, which resolves it from the model's file name, and so is the
 * indentation: `detectIndentation` reads the file's own, falling back to the `tabSize` and
 * `insertSpaces` in `editorOptions`. Setting them here again would overwrite what it found.
 */
export const createMonacoBuffer: CreateBuffer = (path, text, scope) => {
  return new ModelBuffer(monaco.editor.createModel(text, undefined, bufferURI(path, scope)))
}

function modelOf(buffer: DocumentBuffer): monaco.editor.ITextModel {
  // A document that has not loaded has no buffer at all, so anything else here is a buffer built by
  // something other than `createMonacoBuffer` — an empty pane would hide that rather than show it.
  if (!(buffer instanceof ModelBuffer)) throw new Error('the editor was shown a buffer that is not a Monaco model')
  return buffer.model
}

/** The slice of the Monaco editor `pasteLink` needs, narrow enough for a stub to stand in for it in tests. */
export interface PasteLinkEditor {
  hasTextFocus(): boolean
  getModel(): monaco.editor.ITextModel | null
  getSelections(): monaco.Selection[] | null
  pushUndoStop(): void
  executeEdits(
    source: string,
    edits: monaco.editor.IIdentifiedSingleEditOperation[],
    endCursorState?: (inverseEditOperations: monaco.editor.IValidEditOperation[]) => monaco.Selection[] | null,
  ): boolean
}

/** A URL pasted over a selection in a markdown file becomes a link to it, as one undo step. */
export function pasteLink(editor: PasteLinkEditor, event: ClipboardEvent): void {
  // Monaco's Find/Replace widget and its Go to Line / command palette quick input are overlay
  // widgets that live inside the editor's own container, so the capture listener on that container
  // sees their pastes too. `hasTextFocus` is true only for the editor's own text area, so a paste
  // into one of those widgets is left alone.
  if (!editor.hasTextFocus()) return
  const model = editor.getModel()
  // Before any read of the buffer, so a paste into a large file of another kind copies nothing.
  if (model === null || !isMarkdown(model.uri.path)) return
  const selections = editor.getSelections()
  const selection = selections?.length === 1 ? selections[0]! : null
  const clipboard = event.clipboardData?.getData('text/plain') ?? ''
  if (selection === null) return
  const replacement = linkPasteReplacement({
    path: model.uri.path,
    text: model.getValue(),
    start: model.getOffsetAt(selection.getStartPosition()),
    end: model.getOffsetAt(selection.getEndPosition()),
    clipboard,
  })
  if (replacement === null) return
  event.preventDefault()
  event.stopPropagation()
  editor.pushUndoStop()
  editor.executeEdits('markdown-link-paste', [{ range: selection, text: replacement, forceMoveMarkers: true }], (inverse) => {
    // The inverse edit's range is where the link now sits; the caret goes after it, as a paste leaves it.
    const inserted = inverse[0]!.range
    return [new monaco.Selection(inserted.endLineNumber, inserted.endColumn, inserted.endLineNumber, inserted.endColumn)]
  })
  editor.pushUndoStop()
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
    // Capture on the container runs before Monaco's own paste handling, for ⌘V, Edit ▸ Paste and the context menu alike.
    this.el.addEventListener('paste', (event) => pasteLink(this.editor, event), true)
  }

  /** Shows `target`, stashing the outgoing tab's caret and scroll and restoring the incoming one's. */
  show(target: FileDocument | null): void {
    const buffer = target?.buffer ?? null
    const model = buffer === null ? null : modelOf(buffer)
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

  /** View ▸ Word Wrap. App-wide and persisted by the main process; this is the live half of it. */
  setWordWrap(wrap: boolean): void {
    this.editor.updateOptions({ wordWrap: wrap ? 'on' : 'off' })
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
