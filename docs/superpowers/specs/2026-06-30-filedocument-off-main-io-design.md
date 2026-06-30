# Move FileDocument file I/O off the main actor (#25)

**Issue:** https://github.com/adimoldovan/steward/issues/25

## Problem

`FileDocument` (`Steward/Files/FileDocument.swift`) is `@MainActor` and does synchronous
file I/O on the main thread:

- `init` → `loadText` reads + UTF-8-decodes the whole file.
- `save()` writes synchronously.
- `reconcile` → `reloadFromDisk` re-reads on every watcher batch.

Opening a large file, or a `fileChanges` batch touching several cached files, briefly blocks
the UI. `reconcile` runs on *every* watcher batch, so a noisy save storm (e.g. `claude` writing
files) does repeated main-thread reads.

## Goals

1. Move file reads/decode and writes off the main actor (load / save / reconcile), handing
   results back on main.
2. Keep the "don't clobber unsaved edits" reconcile rule intact.
3. Under rapid watcher batches, avoid stacking stale main-thread reloads — last-write-wins on
   what reaches the buffer (the reads themselves aren't deduped; see below).
4. Do **not** regress the #21 editor-reuse win (the single `TextViewController` stays mounted
   across file→file switches; it must not be torn down by a loading state).

## Decisions

- **Full conversion, reuse-safe** (brainstorm option C): load, save, and reconcile all move
  off-main. A published load state drives the UI; the loading state is rendered as the editor
  (not a separate pane) so the reused controller is never unmounted on a text→text switch.
- **Per-document task cancellation** (brainstorm option A): each `FileDocument` owns a single
  in-flight load `Task`; a new load cancels the prior one (last-write-wins). No store-level
  debounce or timers — FSEvents already coalesces into ~0.2s batches.

## Design

### `FileDocument` model

Replace the `let isText: Bool` set synchronously in `init` with a published load state:

```swift
enum LoadState: Equatable { case loading, text, nonText }

@Published private(set) var loadState: LoadState = .loading
var isText: Bool { loadState == .text }            // unchanged public meaning
var isDirty: Bool { isText && text != savedText }  // false while loading — correct
```

`text` and `savedText` start empty and are filled on main when the load lands. `language`
detection stays synchronous in `init` (it's a cheap string/extension lookup, no file I/O).

### Off-main I/O

The read and write become `nonisolated static func … async`. A `nonisolated async` function
called from the main-actor document runs on the cooperative thread pool, not the main actor
(SE-0338), then resumes on main:

```swift
private nonisolated static func loadText(at url: URL) async -> String? {
    guard let data = try? Data(contentsOf: url, options: .mappedIfSafe) else { return nil }
    if data.prefix(8192).contains(0) { return nil }   // NUL ⇒ binary
    return String(data: data, encoding: .utf8)
}

private nonisolated static func write(_ text: String, to url: URL) async throws {
    try text.write(to: url, atomically: true, encoding: .utf8)
}
```

The synchronous blocking read runs on a cooperative-pool thread. That blocks one pool thread
for the read's duration, which is an accepted tradeoff at this app's scale (a handful of open
tabs; a storm touches at most the cached-tab count). It is strictly off the main thread.

### Load + per-document cancellation

```swift
private var loadTask: Task<Void, Never>?

private func startLoad() {           // called from init
    loadTask?.cancel()
    let url = self.url
    loadTask = Task { [weak self] in
        let result = await Self.loadText(at: url)   // hops off main
        guard !Task.isCancelled, let self else { return }
        if let result {
            self.text = result
            self.savedText = result
            self.loadState = .text
        } else {
            self.loadState = .nonText
        }
    }
}
```

The load applies `self.text = result` **unconditionally** — no dirty re-check, unlike
`reloadFromDisk`. That's only safe because the editor is read-only while `.loading` (see the
view section), so the user can't have typed anything for the load to overwrite. A dirty check
here wouldn't help anyway: `isDirty` is `false` throughout loading (`isText` is `false`), so it
couldn't detect edits made during the load window — the read-only editor is what closes the gap.

`reloadFromDisk` reuses the same single-task slot and re-checks the clobber rule on main
*after* the read, since an edit can land while the read is in flight:

```swift
func reloadFromDisk() {
    guard isText, !isDirty else { return }   // pre-check (also skips while still .loading)
    loadTask?.cancel()
    let url = self.url
    loadTask = Task { [weak self] in
        let result = await Self.loadText(at: url)
        guard !Task.isCancelled, let self else { return }
        guard self.isText, !self.isDirty, let result else { return }  // re-check on main
        self.text = result
        self.savedText = result
    }
}
```

Rapid watcher batches naming the same file each cancel the prior pending read and start a new
one. Cancellation here is *result-level*, not work-level: `loadText`'s `Data(contentsOf:)` is
synchronous and not cancellation-aware (the same caveat as `GitDiffReader` elsewhere in this
codebase), so a superseded read still runs to completion on its pool thread — only its result is
dropped by the `Task.isCancelled` guard. The net effect is **last-write-wins on what reaches the
buffer**, with the main thread never the bottleneck; it does *not* dedup the reads, so a storm
whose individual reads outlast the ~0.2s inter-batch interval can briefly overlap reads on the
pool. That's accepted at this app's scale (a handful of tabs, mostly small files) — it's stale-
update coalescing, not true read coalescing. Reloading is a no-op while the initial load is
still in flight (the `isText` pre-check is false), so the initial load is left to finish.

### Save

```swift
func save() async throws {
    guard isText else { return }
    let snapshot = text                 // capture before the off-main write
    try await Self.write(snapshot, to: url)
    savedText = snapshot                 // NOT `= text`: typing during the write stays dirty
}
```

Setting `savedText = snapshot` (the bytes actually written) rather than the current `text`
means edits made while the write was in flight correctly leave the buffer dirty.

`reconcile` keeps its shape — loop over cached documents, match resolved paths, call
`reloadFromDisk` — with the coalescing now living inside each document.

### View: reuse-safe loading

Extract a `FilePreviewPane` from `FileViewerView.fileContent` that observes the document so
`loadState` changes re-render it:

```swift
private struct FilePreviewPane: View {
    @ObservedObject var document: FileDocument
    let focus: PaneFocusModel
    let reloadToken: Int

    var body: some View {
        switch document.loadState {
        case .text, .loading:
            // `isEditable: document.isText` ⇒ read-only while `.loading`, editable once `.text`.
            EditorPane(document: document, focus: focus, isEditable: document.isText)
                .onDisappear { focus.unregister(.editor) }   // no .id — stays mounted
        case .nonText:
            QuickLookPreview(url: document.url, reloadToken: reloadToken)
        }
    }
}
```

Treating `.loading` like `.text` is the crux: a text→text switch keeps the one reused
`TextViewController` mounted (preserving #21). The visible cost is a **first open** of a
never-cached file briefly showing an empty editor before content lands; an already-cached tab
is `.text` already, so no flash on revisits. A binary first-open shows the empty editor for one
beat before flipping to QuickLook — rare and bounded.

The loading editor is rendered **read-only** (`isEditable: document.isText`, false while
`.loading`). This is load-bearing, not cosmetic: the initial load applies `self.text = result`
*unconditionally* (it has no dirty re-check, unlike `reloadFromDisk`), so an editable empty
editor would silently discard anything the user typed into it the instant a slow read lands —
the large-file case this change targets. A non-editable buffer can't be typed into, so there's
nothing to clobber. `EditorPane` gains an `isEditable: Bool` it threads into
`SourceEditorConfiguration.behavior.isEditable` (verified: `Behavior.isEditable` exists and its
`didSetOnController` flips `textView.isEditable` live when the controller's `configuration` is
reassigned, which `EditorPane.sync` already diffs via `Equatable`). One required wiring change:
`Coordinator.configuration(for:)` today caches keyed on **appearance name only**, so a
`loading → text` flip at an unchanged appearance would hand back the stale cached config (still
`isEditable: false`) and the editor would never become editable. The cache key must also include
`isEditable` so the config is rebuilt when it changes; `sync`'s existing diff then applies it.

`saveActiveDocument` (the Cmd-S handler) wraps the now-async save:

```swift
private func saveActiveDocument() {
    guard case .file(let url) = tabs.active else { return }
    let document = documents.document(for: url)
    Task { try? await document.save() }
}
```

## Concurrency safety

- `loadText` / `write` are `nonisolated` and take/return only `Sendable` values (`URL`,
  `String`); they capture no actor state.
- `loadTask` is created, cancelled, and replaced only on the main actor.
- Results are applied to `@Published` properties on main (the awaiting `Task` is main-isolated).

## Testing

`FileDocumentTests` currently assume synchronous load and will break. Add one internal
await-point, visible via `@testable import Steward`:

```swift
func settle() async { await loadTask?.value }
```

Update existing tests to `await doc.settle()` after construction and after `reloadFromDisk()`,
and to `try await doc.save()`. New tests:

- Load resolves off the main thread and the buffer matches disk after `settle()`.
- A second `reloadFromDisk()` issued before the first completes cancels the first; the latest
  on-disk content wins.
- An edit made between `reloadFromDisk()` and its read completing is not clobbered (stays
  dirty, keeps the edit).
- `save()` with an edit applied during the write leaves the buffer dirty afterward.

The store-level tests (`reconcile`, `forget`, cache identity) stay, awaiting `settle()` on the
affected documents.

## Out of scope

- `FileViewerView.previewState(for:)`'s single `stat` stays on main — it's a cheap one-shot
  classification, not the document's file I/O.
- `FileNode`'s lazy directory-load (the related main-thread-I/O tradeoff) is its own issue.

## Verification

`xcodebuild` test run (CLI build needs `-skipPackagePluginValidation`; no new files, so no
`xcodegen` regen required). All `FileDocumentTests` green; SwiftLint clean.
