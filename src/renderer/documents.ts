import type * as monaco from 'monaco-editor/editor/editor.api.js'
import { isWithin } from '../shared/filePath.ts'
import { imageTypeFor } from '../shared/fileTree.ts'
import type { FileContents, WatchSignal, WriteResult } from '../shared/fileSystem.ts'

/**
 * The slice of a text buffer the document model needs. A Monaco model is the only implementation
 * that ships; the interface exists so the dirty rule, the save flow and the reload guards can be
 * exercised without an editor, which needs real layout and so cannot run under happy-dom.
 */
export interface DocumentBuffer {
  getValue(): string
  setValue(text: string): void
  onDidChangeContent(listener: () => void): { dispose(): void }
  dispose(): void
}

/**
 * Builds one document's buffer. `scope` is the workspace id, and it is not decoration: two
 * workspaces can share a folder — plain worktrees do so by design, and nested project paths do
 * it by accident — so an absolute path is not unique across them. Monaco keys its models
 * by URI and refuses a second on the same one, so the scope has to reach the buffer's identity.
 */
export type CreateBuffer = (path: string, text: string, scope: string) => DocumentBuffer

/**
 * What the first read made of the file. Mirrors `FileContents`, minus the text itself, which lives
 * in the buffer, plus `closed` — a document whose buffer has been disposed, which is nothing any
 * more and least of all editable text.
 */
export type DocumentState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'text' }
  | { readonly kind: 'nonText'; readonly extension: string }
  | { readonly kind: 'tooLarge'; readonly byteCount: number }
  | { readonly kind: 'denied' }
  | { readonly kind: 'closed' }

/**
 * The binary files the viewer draws itself rather than leaving on "Open Externally". An SVG is
 * drawn too, but it is text, so it is re-read like any other text file.
 */
function isDrawnBinary(extension: string): boolean {
  return extension === 'pdf' || (extension !== 'svg' && imageTypeFor(extension) !== null)
}

function stateFor(contents: FileContents): DocumentState {
  switch (contents.kind) {
    case 'text':
      return { kind: 'text' }
    case 'nonText':
      return { kind: 'nonText', extension: contents.extension }
    case 'tooLarge':
      return { kind: 'tooLarge', byteCount: contents.byteCount }
    case 'denied':
      return { kind: 'denied' }
  }
}

/** `noop` covers a save the store refused: a clean document, one that is not text, or an unknown path. */
export type SaveOutcome = WriteResult | { readonly outcome: 'noop' }

/**
 * One open file's buffer: the live text, the disk baseline it is compared against, and the caret
 * and scroll of the tab it belongs to. Identity is the path, which never changes — a rename closes
 * the tab.
 */
export class FileDocument {
  private currentState: DocumentState = { kind: 'loading' }
  private currentBuffer: DocumentBuffer | null = null
  private savedText = ''
  private subscription: { dispose(): void } | null = null
  /** Stashed on the way out of the tab, restored on the way back. Only the editor reads it. */
  viewState: monaco.editor.ICodeEditorViewState | null = null
  /** Whether the markdown preview shows beside this file. Off for every new tab, never persisted. */
  showsMarkdownPreview = false

  /** `createBuffer` arrives already bound to its workspace — the store owns that half. */
  constructor(
    readonly path: string,
    private readonly createBuffer: (path: string, text: string) => DocumentBuffer,
    private readonly notify: (document: FileDocument) => void,
  ) {}

  get state(): DocumentState {
    return this.currentState
  }

  /** Null until the first read says the file is editable text, and for every file that never is. */
  get buffer(): DocumentBuffer | null {
    return this.currentBuffer
  }

  /** The text the file is believed to hold on disk. */
  get baseline(): string {
    return this.savedText
  }

  /** Empty while loading and for a file that is not editable text. */
  get text(): string {
    return this.currentBuffer?.getValue() ?? ''
  }

  /**
   * A whole-string compare, no hash and no mtime. Never dirty while loading, and never
   * for a file that is not text.
   */
  get isDirty(): boolean {
    return this.currentState.kind === 'text' && this.text !== this.savedText
  }

  /** The first read that found text, or the first read's result. Never called once a buffer exists. */
  applyLoad(contents: FileContents): void {
    this.currentState = stateFor(contents)
    if (contents.kind === 'text') {
      this.savedText = contents.text
      this.currentBuffer = this.createBuffer(this.path, contents.text)
      this.subscription = this.currentBuffer.onDidChangeContent(() => this.notify(this))
    }
    this.notify(this)
  }

  /**
   * Replaces the whole buffer in one call. Never a partial mutation: a renderer must never see a
   * half-rewritten document.
   *
   * The baseline advances first, so the change this fires already reports a clean document.
   */
  applyReload(text: string): void {
    const buffer = this.currentBuffer
    if (buffer === null) return
    this.savedText = text
    buffer.setValue(text)
  }

  /**
   * Advances the baseline to the text that was *written*, not to the buffer as it stands now — an
   * edit typed while the write was in flight stays dirty.
   */
  noteSaved(written: string): void {
    this.savedText = written
    this.notify(this)
  }

  dispose(): void {
    this.subscription?.dispose()
    this.subscription = null
    this.currentBuffer?.dispose()
    this.currentBuffer = null
    // Not merely a buffer that is gone: leaving the state at `text` would leave `isDirty` comparing
    // an empty buffer against a baseline that is not, and calling a closed document dirty.
    this.currentState = { kind: 'closed' }
  }
}

/**
 * One workspace's open buffers, and the reads and writes they need. Deliberately not the tab set:
 * a document outlives the preview slot it was opened into, and the tab model (`shared/fileTabs.ts`)
 * never learns what a document is.
 *
 * It reloads externally edited files on a change signal but subscribes to nothing: `FileViewerView`
 * holds one store per workspace ever visited, so a subscription per store would fan every batch out
 * across all of them and add an `ipcRenderer` listener each time. The viewer takes the one signal it
 * already listens for and calls `reconcile` on the single store the id names.
 *
 * Neither does it start or stop the watcher. `WorkspaceColumnsView` owns that lifetime, above every
 * consumer of the signal — the store and the viewer's stat refresh both outlive the file tree, which
 * can be hidden from the View menu. (The file tree used to be the only
 * consumer.)
 */
export class DocumentStore {
  private readonly documents = new Map<string, FileDocument>()
  /**
   * Bumped whenever a read or a write starts for a path, and compared after the await: a reload
   * whose read was overtaken by a save would otherwise apply the pre-save disk text over the text
   * that was just written.
   */
  private readonly generations = new Map<string, number>()
  private readonly listeners = new Set<(document: FileDocument) => void>()

  /** Every buffer this store builds is scoped to its workspace, so two stores never collide. */
  private readonly scopedBuffer: (path: string, text: string) => DocumentBuffer

  constructor(
    private readonly workspaceID: string,
    createBuffer: CreateBuffer,
  ) {
    this.scopedBuffer = (path, text) => createBuffer(path, text, workspaceID)
  }

  /** The document for `path`, created and its load started on the first ask. */
  open(path: string): FileDocument {
    const existing = this.documents.get(path)
    if (existing !== undefined) return existing
    const document = new FileDocument(path, this.scopedBuffer, this.notify)
    this.documents.set(path, document)
    void this.load(document)
    return document
  }

  get(path: string): FileDocument | undefined {
    return this.documents.get(path)
  }

  isDirty(path: string): boolean {
    return this.documents.get(path)?.isDirty === true
  }

  dirtyPaths(): string[] {
    return [...this.documents.values()].filter((document) => document.isDirty).map((document) => document.path)
  }

  /** Drops the buffer and its unsaved edits — the tab's dirty dot was the warning. */
  forget(path: string): void {
    const document = this.documents.get(path)
    if (document === undefined) return
    document.dispose()
    this.documents.delete(path)
    this.generations.delete(path)
  }

  /** Fires whenever a document loads, changes, or has its baseline advanced. */
  onChange(listener: (document: FileDocument) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /**
   * ⌘S. A clean document is refused outright, so a file nobody edited cannot raise a conflict alert
   * — a clean buffer already takes external edits through the watcher. `force` is the
   * conflict alert's Overwrite and skips that guard, exactly as `ActiveFileSaver.overwrite` does.
   */
  async save(path: string, options: { readonly force?: boolean } = {}): Promise<SaveOutcome> {
    const document = this.documents.get(path)
    if (document === undefined || document.state.kind !== 'text') return { outcome: 'noop' }
    const force = options.force === true
    if (!force && !document.isDirty) return { outcome: 'noop' }

    // Both read before the await
    // returns is no longer the one the conflict check was asked to judge.
    const pending = document.text
    const baseline = document.baseline
    const generation = this.bump(path)
    const result = await window.stewardx.files
      .write(this.workspaceID, path, pending, { baseline, force })
      .catch((error: unknown): WriteResult => ({ outcome: 'failed', message: messageOf(error) }))
    // A failed or refused write leaves the buffer alone, so the tab stays open and dirty.
    if (result.outcome === 'written' && this.isCurrent(document, generation)) document.noteSaved(pending)
    return result
  }

  /** The conflict alert's "Keep Disk Version": re-read and take the disk's side, dirty or not. */
  async discardChanges(path: string): Promise<void> {
    const document = this.documents.get(path)
    if (document === undefined || document.state.kind !== 'text') return
    const generation = this.bump(path)
    const contents = await this.read(path)
    if (!this.isCurrent(document, generation) || contents.kind !== 'text') return
    document.applyReload(contents.text)
  }

  /**
   * A change signal. `paths: null` means the watcher could not say which files changed, so every
   * open document is re-checked. A named path matches a document that *is* it or lies under it,
   * which is why a create or delete anywhere in a directory re-reads every tab open in it — bounded,
   * and collapsed to nothing by the baseline guard in `reload`.
   */
  reconcile(signal: WatchSignal): void {
    const paths = signal.paths
    for (const document of this.documents.values()) {
      if (paths === null || paths.some((changed) => isWithin(document.path, changed))) void this.reload(document)
    }
  }

  dispose(): void {
    this.listeners.clear()
    for (const document of this.documents.values()) document.dispose()
    this.documents.clear()
    this.generations.clear()
  }

  private readonly notify = (document: FileDocument): void => {
    for (const listener of [...this.listeners]) listener(document)
  }

  private async load(document: FileDocument): Promise<void> {
    const generation = this.bump(document.path)
    const contents = await this.read(document.path)
    if (!this.isCurrent(document, generation)) return
    document.applyLoad(contents)
  }

  private async reload(document: FileDocument): Promise<void> {
    // A first read that landed mid-write can see half a multi-byte character, so a tab that read as
    // not text is read again on every change rather than left on "Open Externally" until reopened.
    // Not an image or a PDF, whose part-written leading bytes can decode as text. Not `tooLarge`
    // either: a part-written large file reads as text too, and once an editor it never goes back.
    const unloaded = document.state.kind === 'nonText' && !isDrawnBinary(document.state.extension)
    // A dirty document is never reloaded: it is not even read.
    if (!unloaded && (document.state.kind !== 'text' || document.isDirty)) return
    const generation = this.bump(document.path)
    const contents = await this.read(document.path)
    if (!this.isCurrent(document, generation)) return
    if (unloaded) {
      // An empty read is a truncating writer caught mid-write, and would leave a binary as an editor.
      if (contents.kind === 'text' && contents.text !== '') document.applyLoad(contents)
      return
    }
    // Deleted, or no longer readable as text: the buffer is kept rather than blanked.
    if (contents.kind !== 'text') return
    // An edit can land while the read is in flight.
    if (document.isDirty) return
    // The common case, and the reason this is cheap: a sibling changed, so every tab in the
    // directory was named and every one of them re-read exactly what it already had.
    if (contents.text === document.baseline) return
    document.applyReload(contents.text)
  }

  private async read(path: string): Promise<FileContents> {
    return window.stewardx.files.read(this.workspaceID, path).catch((): FileContents => ({ kind: 'denied' }))
  }

  private bump(path: string): number {
    const next = (this.generations.get(path) ?? 0) + 1
    this.generations.set(path, next)
    return next
  }

  /** False once the document was forgotten, or once a newer read or write for it started. */
  private isCurrent(document: FileDocument, generation: number): boolean {
    return this.documents.get(document.path) === document && this.generations.get(document.path) === generation
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
