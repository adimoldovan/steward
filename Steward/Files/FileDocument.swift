import Foundation
import CodeEditLanguages
import CodeEditSourceEditor

/// An open file's editable buffer, backing one tab in the viewer (#10 turned editor). Holds the
/// text the `SourceEditor` binds to, the saved-on-disk copy it's diffed against for the dirty
/// flag, the tree-sitter language detected from the path, and the editor's own UI state (cursor
/// positions, scroll) so switching tabs and back restores where you were.
///
/// Only *text* files are editable here; anything that doesn't decode as UTF-8 (images, PDFs,
/// binaries) reports `isText == false`, and the viewer falls back to QuickLook for those. A
/// reference type so a tab keeps one live buffer no matter how many times `body` re-evaluates.
@MainActor
final class FileDocument: ObservableObject, Identifiable {
    let url: URL

    /// The tree-sitter language for syntax highlighting, detected from the file name/extension
    /// (falls back to `.default`, i.e. plain text).
    let language: CodeLanguage

    /// Where the file's content stands. Starts `.loading` because the read now happens off the
    /// main actor (#25); it flips to `.text` (editable) or `.nonText` (binary/unreadable — the
    /// viewer shows QuickLook) once the read lands on main.
    enum LoadState: Equatable { case loading, text, nonText }
    @Published private(set) var loadState: LoadState = .loading

    /// The live buffer the editor reads and writes. Two-way bound into `SourceEditor`. Empty until
    /// the off-main load completes.
    @Published var text: String = ""

    /// The contents as last loaded from / saved to disk. `text != savedText` ⇒ unsaved edits.
    @Published private(set) var savedText: String = ""

    /// The editor's cursor/scroll/selection state, persisted across tab switches. Deliberately
    /// **not** `@Published`: no view observes it (the editor reads/writes it imperatively via its
    /// `NSViewControllerRepresentable`), and the editor saves into it from within a SwiftUI view
    /// update — publishing there trips "Publishing changes from within view updates".
    var editorState = SourceEditorState()

    /// Whether the rendered markdown preview is shown beside this file's editor (#42, Fizzy f-69).
    /// **Per file**, not app-wide: the tab-bar toggle writes it and `FilePreviewPane` reads it, so
    /// turning preview on for one markdown file leaves every other file — and every other workspace,
    /// since each owns its own `FileDocumentStore` — untouched. `@Published` so both the toggle and
    /// the split react live. Meaningful only for markdown files; it stays `false` and unread for
    /// everything else. Resets when the tab closes (the document is `forget`-ten), which is fine —
    /// the whole point of f-69 is that this state must not be sticky.
    @Published var isMarkdownPreviewEnabled = false

    /// The single in-flight load/reload. A new load cancels the prior one, so a watcher storm
    /// hitting one file converges to the latest read's result (#25). Cancellation is *result-level*:
    /// it discards a superseded read's value via the `Task.isCancelled` guard, not the synchronous
    /// `Data(contentsOf:)` already running on its pool thread.
    private var loadTask: Task<Void, Never>?

    nonisolated var id: URL { url }

    /// Whether the file decoded as editable text. `false` while loading and for binary/non-UTF-8
    /// content (which the viewer shows via QuickLook instead of the editor).
    var isText: Bool { loadState == .text }

    /// Unsaved edits exist. Always `false` for non-text files and while loading (`isText` is false).
    var isDirty: Bool { isText && text != savedText }

    init(url: URL) {
        self.url = url
        self.language = Self.detectLanguage(for: url)
        startLoad()
    }

    /// Kick off the initial off-main read, replacing any prior task. The result is applied
    /// **unconditionally** (no dirty re-check, unlike `reloadFromDisk`). That's safe only because
    /// the editor is read-only while `.loading` (see `FilePreviewPane`), so the user can't have
    /// typed anything for the load to overwrite — and a dirty check couldn't help anyway, since
    /// `isDirty` is `false` throughout loading.
    private func startLoad() {
        loadTask?.cancel()
        let url = self.url
        loadTask = Task { [weak self] in
            let result = await Self.loadText(at: url)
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

    /// Re-read the file from disk, but **only when there are no unsaved edits** — never clobber the
    /// user's in-progress changes (#11). The clobber rule is checked twice: before launching, and
    /// again on main *after* the read returns, since an edit can land while the read is in flight.
    /// Called when the `FileSystemWatcher` (#11) reports this file changed. Replaces any pending
    /// read so a storm naming this file converges to the latest read (no-op while the initial load
    /// is still running, since `isText` is then false).
    func reloadFromDisk() {
        guard isText, !isDirty else { return }
        loadTask?.cancel()
        let url = self.url
        loadTask = Task { [weak self] in
            let result = await Self.loadText(at: url)
            guard !Task.isCancelled, let self else { return }
            guard self.isText, !self.isDirty, let result else { return }
            self.text = result
            self.savedText = result
        }
    }

    /// The result of a save attempt.
    enum SaveOutcome: Equatable {
        /// The buffer was written to disk (or there was nothing to write — a non-text document).
        case written
        /// The file changed on disk since this buffer was last loaded or saved, so the write was
        /// **skipped** rather than silently clobbering that external edit (Fizzy f-87). The caller
        /// must resolve the conflict with the user — overwrite via `save(force: true)`, or take the
        /// on-disk version via `discardEditsAndReloadFromDisk()`.
        case conflict
    }

    /// Write the buffer back to disk (Cmd-S) off the main actor. No-op for non-text files. Marks the
    /// buffer clean against the bytes actually written (`savedText = snapshot`, not `= text`), so
    /// edits typed during the write correctly stay dirty.
    ///
    /// Guards against silently overwriting an external edit (Fizzy f-87): before writing it re-reads
    /// the file and, if the on-disk content diverged from our baseline, returns `.conflict` and writes
    /// nothing. This is the reverse of `reloadFromDisk`'s dirty guard — that stops disk changes from
    /// clobbering the buffer; this stops the buffer from clobbering disk changes. `force: true` skips
    /// the check to go ahead with the overwrite once the user has chosen to. There's an inherent
    /// (tiny) window between the check and the atomic write where a fresh external edit could still be
    /// lost — the same TOCTOU any check-then-write has, and the same one VS Code's flow lives with.
    @discardableResult
    func save(force: Bool = false) async throws -> SaveOutcome {
        guard isText else { return .written }
        // Snapshot the buffer *and* the baseline before the `loadText` suspension. Swift evaluates
        // `isConflict`'s arguments left-to-right, so reading `savedText` inline — after the awaited
        // first argument — would sample it *post*-suspension: a concurrent `reloadFromDisk` completing
        // on the main actor during the await (allowed while the buffer is clean) could advance
        // `savedText`/`text`, and the check would then compare a fresh baseline against this stale
        // snapshot and miss the conflict, clobbering the external edit. Capturing both up front pins the
        // comparison to one consistent pre-await view.
        let snapshot = text
        let baseline = savedText
        if !force, Self.isConflict(onDisk: await Self.loadText(at: url), baseline: baseline, pending: snapshot) {
            return .conflict
        }
        try await Self.write(snapshot, to: url)
        savedText = snapshot
        return .written
    }

    /// Write the buffer back to disk **synchronously**, blocking the calling (main) thread for the
    /// write. The interactive paths use the async `save()` — #25 moved their I/O off main to keep the
    /// editor responsive — but the app-quit guard (#47) runs inside `applicationShouldTerminate`,
    /// which must return its veto decision synchronously, so the quit path saves inline. Blocking is
    /// acceptable there: the app is on its way out. Same clean-against-the-snapshot rule as `save()`,
    /// and the same external-edit conflict guard (Fizzy f-87) — the conflict read is synchronous here
    /// too. The write mirrors `save()`/`write(_:to:)` (UTF-8, atomic) — keep the encoding/atomicity in
    /// lockstep with them so the two save paths don't drift.
    @discardableResult
    func saveSynchronously(force: Bool = false) throws -> SaveOutcome {
        guard isText else { return .written }
        let snapshot = text
        if !force, Self.isConflict(onDisk: Self.readTextSync(at: url), baseline: savedText, pending: snapshot) {
            return .conflict
        }
        try snapshot.write(to: url, atomically: true, encoding: .utf8)
        savedText = snapshot
        return .written
    }

    /// Whether writing would clobber an external edit (Fizzy f-87): the disk holds text we didn't put
    /// there (`onDisk != baseline`, i.e. it changed since we last loaded/saved) *and* our write wouldn't
    /// reproduce it (`onDisk != pending`, so we'd actually lose it — writing identical bytes loses
    /// nothing). A file we can't read back as text (`onDisk == nil` — deleted, or replaced by a binary)
    /// is **not** a conflict: the write recreates it, clobbering no text we could have shown. Pure and
    /// `static` so the decision is unit-tested directly, without staging a file on disk.
    static func isConflict(onDisk: String?, baseline: String, pending: String) -> Bool {
        guard let onDisk else { return false }
        return onDisk != baseline && onDisk != pending
    }

    /// Drop the buffer's unsaved edits and re-read the file from disk — used to resolve a save
    /// conflict (Fizzy f-87) by taking the on-disk version. Unlike `reloadFromDisk` this ignores the
    /// dirty guard: the user has explicitly chosen to discard their edits in favor of what's on disk.
    /// Replaces any in-flight load (same cancel-and-replace convergence as the other reads). A read
    /// that comes back non-text (the file was deleted or replaced by a binary since) leaves the buffer
    /// as-is rather than blanking it.
    func discardEditsAndReloadFromDisk() {
        guard isText else { return }
        loadTask?.cancel()
        let url = self.url
        loadTask = Task { [weak self] in
            let result = await Self.loadText(at: url)
            guard !Task.isCancelled, let self, let result else { return }
            self.text = result
            self.savedText = result
        }
    }

    /// Await the current load/reload to finish. **Test support only** — production code reacts to
    /// `loadState`/`text` via `@Published`, never by awaiting.
    func settle() async {
        await loadTask?.value
    }

    /// Path extensions CodeEditLanguages doesn't itself associate with any language, mapped to the
    /// grammar that fits. `xhtml`/`xht` are XHTML — valid HTML that highlights cleanly with the HTML
    /// grammar — but the package's HTML definition only knows `html`/`htm`/`shtml`, so these would
    /// otherwise fall back to plain text. `opf` (EPUB's OPF package document) is XML; the package
    /// ships no XML grammar, so it falls back to the HTML grammar, which handles the shared
    /// tags/attributes/text shape well enough to highlight markup. Keyed by lowercased path extension.
    private static let extraLanguagesByExtension: [String: CodeLanguage] = [
        "xhtml": .html,
        "xht": .html,
        "opf": .html
    ]

    /// Detect the tree-sitter language for `url`, filling gaps in CodeEditLanguages' own extension
    /// table (e.g. `.xhtml`). The package runs first; the override only kicks in when it returns
    /// plain text, so a future package version that learns these extensions natively wins instead of
    /// being shadowed by our hardcoded mapping.
    static func detectLanguage(for url: URL) -> CodeLanguage {
        let detected = CodeLanguage.detectLanguageFrom(url: url)
        if detected.id == .plainText,
           let extra = extraLanguagesByExtension[url.pathExtension.lowercased()] {
            return extra
        }
        return detected
    }

    /// Read `url` as UTF-8 text **off the main actor**, or `nil` if it isn't text. `nonisolated async`
    /// so it runs on the cooperative thread pool, not the main actor that awaits it (SE-0338). The
    /// synchronous read blocks one pool thread for its duration — an accepted tradeoff at this app's
    /// scale (a handful of open tabs). Delegates to `readTextSync` for the actual decode/binary check
    /// so the async load and the synchronous conflict/quit reads can't drift on how "is this text?" is
    /// decided.
    private nonisolated static func loadText(at url: URL) async -> String? {
        readTextSync(at: url)
    }

    /// The synchronous core of `loadText`: read `url` as UTF-8 text, or `nil` if it isn't text. A NUL
    /// byte in the leading bytes marks it binary (the cheap, reliable heuristic editors use); otherwise
    /// it must decode as UTF-8 — non-UTF-8 text falls through to QuickLook rather than risk a lossy
    /// decode. Called directly (blocking the caller) only on paths that must not suspend: the
    /// synchronous quit save and its conflict pre-check (Fizzy f-87); everywhere else awaits `loadText`.
    private nonisolated static func readTextSync(at url: URL) -> String? {
        guard let data = try? Data(contentsOf: url, options: .mappedIfSafe) else { return nil }
        if data.prefix(8192).contains(0) { return nil }
        return String(data: data, encoding: .utf8)
    }

    /// Write `text` to `url` as UTF-8 **off the main actor** (same SE-0338 reasoning as `loadText`).
    private nonisolated static func write(_ text: String, to url: URL) async throws {
        try text.write(to: url, atomically: true, encoding: .utf8)
    }
}

/// Caches one `FileDocument` per open file so a tab's buffer (and unsaved edits) survive while the
/// tab is open, independent of how often the viewer's `body` runs. Created lazily on first access;
/// dropped when a tab closes (`forget`). The dictionary is deliberately *not* `@Published` — it's
/// an internal cache, and mutating it during a `body` lookup must not trigger a view update; views
/// observe the individual `FileDocument`s they show, which publish text/dirty changes themselves.
@MainActor
final class FileDocumentStore: ObservableObject {
    private var documents: [URL: FileDocument] = [:]

    /// The document for `url`, creating and caching it on first request.
    func document(for url: URL) -> FileDocument {
        if let existing = documents[url] { return existing }
        let document = FileDocument(url: url)
        documents[url] = document
        return document
    }

    /// Drop the cached document for `url` (a tab closed). Unsaved edits in it are discarded — the
    /// tab's dirty dot is the warning before that point.
    func forget(_ url: URL) {
        documents.removeValue(forKey: url)
    }

    /// The cached documents with unsaved edits. Used by the app-quit guard (#47) to decide whether
    /// quitting would discard work — and which buffers to offer saving. Order is unspecified (the
    /// backing dictionary's), which is fine: callers either count them or save them all.
    var dirtyDocuments: [FileDocument] {
        documents.values.filter(\.isDirty)
    }

    /// Reload every cached document whose path is in `changedPaths` (and that has no unsaved
    /// edits). Lets background tabs — not just the visible one — track on-disk changes.
    func reconcile(changedPaths: Set<String>) {
        for (url, document) in documents where changedPaths.contains(url.resolvingSymlinksInPath().path) {
            document.reloadFromDisk()
        }
    }
}
