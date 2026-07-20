import AppKit
import Foundation
import CodeEditLanguages
import CodeEditSourceEditor

/// An open file's editable buffer, backing one tab in the viewer (#10 turned editor). Holds the
/// text the editor binds to — a shared `NSTextStorage` the editor edits in place (f-190) — the
/// saved-on-disk copy it's diffed against for the dirty flag, the tree-sitter language detected
/// from the path, and the editor's own UI state (cursor positions, scroll) so switching tabs and
/// back restores where you were.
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
    /// main actor (#25); it flips to `.text` (editable), `.nonText` (binary/unreadable — the viewer
    /// shows QuickLook), or `.tooLarge` (over `maxEditableByteCount` — the viewer shows a notice
    /// rather than decode it, Fizzy f-86) once the read lands on main.
    enum LoadState: Equatable {
        case loading, text, nonText
        /// The file exceeds `maxEditableByteCount`, so it's never decoded (Fizzy f-86): the viewer
        /// shows a "file too large" notice instead of the editor or QuickLook. Carries the measured
        /// size so the notice can report it against the cap.
        case tooLarge(byteCount: Int)
    }
    @Published private(set) var loadState: LoadState = .loading

    /// Files at or below this many bytes may be opened in the editor; larger ones resolve `.tooLarge`
    /// (Fizzy f-86). Decoding a file into a Swift `String` roughly doubles its bytes in memory (UTF-16)
    /// on top of the mmap, and tree-sitter highlighting is costly well before that — so an uncapped open
    /// of a multi-GB log / JSON / SQL dump risks an OOM. 100 MB is roomy for real source and config while
    /// still refusing the pathological cases. Read by the viewer to show the cap in the notice, and
    /// `nonisolated` so the off-main `readResult` (also `nonisolated`) can compare against it.
    nonisolated static let maxEditableByteCount = 100 * 1024 * 1024

    /// The live buffer the editor reads and writes — the **shared source of truth** (f-190). The
    /// editor binds to this exact instance via `setTextStorage`, so a keystroke mutates it directly
    /// (no `String` write-back), and a disk reload mutates it in place via `replaceCharacters` (never
    /// a `setText` reset — the reset is what raced the fold calculator, #113, and forced the vendored
    /// patch). Empty until the off-main load populates it. Not `@Published` — views observe `revision`
    /// (below), which bumps whenever this changes.
    let textStorage = NSTextStorage()

    /// The buffer's current text. Reading projects the shared `textStorage`; writing replaces its
    /// whole contents in place (used by tests and internal load paths — real edits flow through the
    /// editor mutating `textStorage` directly). A no-op when the value is unchanged.
    var text: String {
        get { textStorage.string }
        set {
            guard newValue != textStorage.string else { return }
            replaceStorageContents(with: newValue)
            noteTextChanged()
        }
    }

    /// The contents as last loaded from / saved to disk. `text != savedText` ⇒ unsaved edits.
    private(set) var savedText: String = ""

    /// Bumped whenever the buffer's text changes — a keystroke (the editor calls `noteTextChanged`
    /// from its text-change notification), a disk reload, or a save advancing the baseline. Since the
    /// text now lives in a shared `NSTextStorage` rather than a `@Published String`, this is the
    /// signal that drives the dirty-dot (re-reads `isDirty`) and the live markdown preview to
    /// re-render. `private(set)` — only the document bumps it, but observers read `$revision`.
    @Published private(set) var revision = 0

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
            let result = await Self.loadResult(at: url)
            guard !Task.isCancelled, let self else { return }
            switch result {
            case .text(let content):
                self.savedText = content
                self.replaceStorageContents(with: content)
                self.noteTextChanged()
                self.loadState = .text
            case .notText:
                self.loadState = .nonText
            case .tooLarge(let byteCount):
                self.loadState = .tooLarge(byteCount: byteCount)
            }
        }
    }

    /// Re-read the file from disk, but **only when there are no unsaved edits** — never clobber the
    /// user's in-progress changes (#11). The clobber rule is checked twice: before launching, and
    /// again on main *after* the read returns, since an edit can land while the read is in flight.
    /// Called when the `FileSystemWatcher` (#11) reports this file changed. Replaces any pending
    /// read so a storm naming this file converges to the latest read (no-op while the initial load
    /// is still running, since `isText` is then false).
    ///
    /// Now also driven by a batch naming an *ancestor directory* of this file, not just its exact
    /// path (Fizzy f-127, `FileDocumentStore.isAffected`). That widens who gets re-read — ordinary
    /// create/delete/rename of a *sibling* reports the shared directory and so re-reads this file too
    /// — so the final `guard` skips the write when the disk still matches our baseline: such a
    /// sibling-triggered re-read finds this file unchanged and collapses to a no-op instead of
    /// churning a spurious `@Published` update (and a redundant editor re-sync).
    func reloadFromDisk() {
        guard isText, !isDirty else { return }
        loadTask?.cancel()
        let url = self.url
        loadTask = Task { [weak self] in
            let result = (await Self.loadResult(at: url)).textValue
            guard !Task.isCancelled, let self else { return }
            guard self.isText, !self.isDirty, let result, result != self.savedText else { return }
            self.savedText = result
            self.replaceStorageContents(with: result)
            self.noteTextChanged()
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

    /// A write that threw (Fizzy f-165) — a read-only file, a vanished directory, a full disk. Carries
    /// the file it was for and the underlying error so the save paths can hand the view something to
    /// alert with: before this, both Cmd-S and save-on-close swallowed the error and the only sign left
    /// was the dirty dot staying lit.
    ///
    /// The buffer is untouched by a failed write — `save()` only advances `savedText` after the write
    /// returns — so surfacing this is purely about telling the user; the edits are still there to retry,
    /// which is what the message promises. Production code builds these only via
    /// `FileDocument.saveFailure(_:)`, so no save site can pair an error with the wrong file's URL; the
    /// memberwise init stays reachable for tests that need a failure without staging a document.
    struct SaveFailure {
        let url: URL
        let error: Error

        /// The alert title, naming the file that wouldn't save. Mirrors the conflict alert's shape, and
        /// is shared by every surface that reports a failed save — the editor's alert, the quit guard
        /// (#47) and the workspace-delete guard (f-82) — so the phrasing can't drift between them.
        var title: String { "Couldn’t save “\(url.lastPathComponent)”" }

        /// The system's reason for the failure (e.g. "You don't have permission…"), punctuated so
        /// another sentence can follow it. Exposed separately from `message` because the guards follow
        /// the reason with their own consequence ("Quitting was cancelled…").
        ///
        /// Cocoa's `localizedDescription` for a write says only *what* failed ("The file “x” couldn't be
        /// saved in the folder “y”"), with the actionable part in the recovery suggestion — so that's
        /// appended when there is one. Punctuation is checked rather than assumed, since a `POSIXError`
        /// or a custom error may end without any: "Operation failed Your changes…" would read as one
        /// broken sentence.
        var reason: String {
            let described = Self.terminated(error.localizedDescription)
            guard let suggestion = recoverySuggestion else { return described }
            return described + " " + suggestion
        }

        /// What the system says to *do* about the failure ("Remove some files from the volume, and then
        /// try again."), when the error carries one. Read through the `NSError` bridge, which is where
        /// Cocoa's own write errors put it — and which also surfaces a Swift `LocalizedError`'s
        /// `recoverySuggestion`, so this one accessor covers both.
        ///
        /// Exposed because it's the part of a failure that's actually *shared* between files: two writes
        /// into the same full volume produce different descriptions (each names its own file) but the
        /// same suggestion, which is what lets the guards' multi-file alert say why (`SaveChangesGuard`).
        /// Punctuated here, once, so every caller can append to it without repeating that check.
        var recoverySuggestion: String? {
            guard let suggestion = (error as NSError).localizedRecoverySuggestion,
                  !suggestion.isEmpty else { return nil }
            return Self.terminated(suggestion)
        }

        /// `text` with a sentence terminator, so another sentence can be appended after it. A trailing
        /// bracket or quote is looked through — `NSError`'s generic description ends "…(Foo error 1.)",
        /// which is already a finished sentence — and an empty string is left alone.
        private static func terminated(_ text: String) -> String {
            guard let last = text.last else { return text }
            let significant = closingPunctuation.contains(last) ? text.dropLast().last : last
            guard let significant, !sentenceTerminators.contains(significant) else { return text }
            return text + "."
        }

        /// Characters that can trail a finished sentence, so `terminated` looks past them for the
        /// terminator rather than appending a period after the bracket.
        private static let closingPunctuation: Set<Character> = [")", "]", "”", "\"", "’", "'"]

        /// The editor alert's body: the reason, then the reassurance that nothing was lost — the point
        /// of showing this at all.
        var message: String {
            reason + " Your changes are still here, so you can fix the problem and save again."
        }

        /// Characters that already end a sentence, so nothing appends a period after one. Includes the
        /// non-Latin full stops a localized reason can end with (CJK, Devanagari, Urdu, Arabic) and the
        /// ellipsis. Not exhaustive across every script — a miss only costs a stray period, so the set is
        /// the common cases rather than a Unicode survey.
        private static let sentenceTerminators: Set<Character> =
            [".", "!", "?", "…", "。", "！", "？", "।", "۔", "؟"]
    }

    /// Describe a failed write of *this* document's buffer (Fizzy f-165) — the only way a `SaveFailure`
    /// is made, so the URL it reports is always the file whose save threw.
    func saveFailure(_ error: Error) -> SaveFailure {
        SaveFailure(url: url, error: error)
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
        // Snapshot the buffer *and* the baseline before the `loadResult` suspension. Swift evaluates
        // `isConflict`'s arguments left-to-right, so reading `savedText` inline — after the awaited
        // first argument — would sample it *post*-suspension: a concurrent `reloadFromDisk` completing
        // on the main actor during the await (allowed while the buffer is clean) could advance
        // `savedText`/`text`, and the check would then compare a fresh baseline against this stale
        // snapshot and miss the conflict, clobbering the external edit. Capturing both up front pins the
        // comparison to one consistent pre-await view.
        let snapshot = text
        let baseline = savedText
        if !force, Self.isConflict(onDisk: (await Self.loadResult(at: url)).textValue, baseline: baseline, pending: snapshot) {
            return .conflict
        }
        try await Self.write(snapshot, to: url)
        savedText = snapshot
        // The buffer is unchanged, but its baseline advanced, so `isDirty` flips to false; bump
        // `revision` (savedText isn't `@Published`) so the tab's unsaved-dot re-reads and clears.
        noteTextChanged()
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
        noteTextChanged()
        return .written
    }

    /// Whether writing would clobber an external edit (Fizzy f-87): the disk holds text we didn't put
    /// there (`onDisk != baseline`, i.e. it changed since we last loaded/saved) *and* our write wouldn't
    /// reproduce it (`onDisk != pending`, so we'd actually lose it — writing identical bytes loses
    /// nothing). A file we can't read back as text (`onDisk == nil` — deleted, replaced by a binary, or
    /// grown past `maxEditableByteCount` since we loaded it, Fizzy f-86) is **not** a conflict: the write
    /// recreates it, clobbering no text we could have shown. The over-cap case is the one soft spot — the
    /// write would truncate a now-huge file without a prompt — but comparing against it would mean reading
    /// the multi-GB file back, the very OOM f-86 avoids; it's a rare, accepted edge. Pure and `static` so
    /// the decision is unit-tested directly, without staging a file on disk.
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
            let result = (await Self.loadResult(at: url)).textValue
            guard !Task.isCancelled, let self, let result else { return }
            self.savedText = result
            self.replaceStorageContents(with: result)
            self.noteTextChanged()
        }
    }

    /// Replace the whole shared buffer in place (f-190). Uses `NSTextStorage.replaceCharacters` — the
    /// incremental edit path the layout/fold machinery is built for — rather than the editor's
    /// `setText`, whose bulk reset raced the fold calculator (#113). Mutating the storage the editor
    /// is bound to updates the on-screen text directly; standalone (before the editor mounts) it just
    /// fills the buffer. Callers set `savedText` and bump `revision` around this to keep the dirty
    /// state coherent.
    private func replaceStorageContents(with newValue: String) {
        textStorage.replaceCharacters(in: NSRange(location: 0, length: textStorage.length), with: newValue)
    }

    /// Signal that the buffer's text changed. Bumps `revision` so the dirty-dot re-reads `isDirty`
    /// and the markdown preview re-renders. Called by the editor from its text-change notification on
    /// every keystroke (the editor mutates `textStorage` directly, so there's no `String` to hand
    /// back — this is just the "it changed" ping), and by the load/save paths above.
    func noteTextChanged() {
        revision &+= 1
    }

    /// Await the current load/reload to finish. **Test support only** — production code reacts to
    /// `loadState`/`text` via `@Published`, never by awaiting.
    func settle() async {
        await loadTask?.value
    }

    /// Path extensions CodeEditLanguages doesn't itself associate with any language, mapped to the
    /// grammar that fits. `xhtml`/`xht` are XHTML — valid HTML that highlights cleanly with the HTML
    /// grammar — but the package's HTML definition only knows `html`/`htm`/`shtml`, so these would
    /// otherwise fall back to plain text. `xml` and `opf` (EPUB's OPF package document) are XML; the
    /// package ships no XML grammar, so they fall back to the HTML grammar, which handles the shared
    /// tags/attributes/text shape well enough to highlight markup. Keyed by lowercased path extension.
    private static let extraLanguagesByExtension: [String: CodeLanguage] = [
        "xhtml": .html,
        "xht": .html,
        "xml": .html,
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

    /// How a file classified when read: editable text, non-text (binary/unreadable), or too large to
    /// open (Fizzy f-86). The `.text` payload is the decoded buffer.
    private enum ReadResult: Equatable {
        case text(String)
        case notText
        case tooLarge(byteCount: Int)

        /// The decoded text, or `nil` for the non-text and too-large cases. The projection the
        /// `String?`-based paths (sync conflict read, reload, save conflict) consume — they treat a
        /// too-large file the same as an unreadable one: nothing to compare against or load.
        var textValue: String? {
            if case .text(let text) = self { return text }
            return nil
        }
    }

    /// Classify `url` **off the main actor**, so the read runs on the cooperative thread pool rather
    /// than the main actor that awaits it (SE-0338). The synchronous read blocks one pool thread for
    /// its duration — an accepted tradeoff at this app's scale (a handful of open tabs). Delegates to
    /// `readResult` so the async load and the synchronous conflict/quit reads can't drift on how a file
    /// is classified.
    private nonisolated static func loadResult(at url: URL) async -> ReadResult {
        readResult(at: url)
    }

    /// The synchronous `String?` projection of `readResult`: the decoded text, or `nil` for anything not
    /// editable (binary, non-UTF-8, unreadable, or over the size cap). Called directly (blocking the
    /// caller) only on paths that must not suspend: the synchronous quit save and its conflict pre-check
    /// (Fizzy f-87); everywhere else awaits `loadResult`.
    private nonisolated static func readTextSync(at url: URL) -> String? {
        readResult(at: url).textValue
    }

    /// Classify `url`: editable UTF-8 `.text`, `.notText` (binary/non-UTF-8/unreadable), or `.tooLarge`
    /// when it exceeds `maxEditableByteCount` (Fizzy f-86). The size is stat-ed *before* the file is
    /// mapped or decoded, so a multi-GB file is rejected without ever materializing it into a `String`
    /// (which would roughly double its bytes in memory and risk an OOM). A NUL byte in the leading bytes
    /// marks it binary (the cheap, reliable heuristic editors use); otherwise it must decode as UTF-8 —
    /// non-UTF-8 text falls through to QuickLook rather than risk a lossy decode.
    private nonisolated static func readResult(at url: URL) -> ReadResult {
        if let byteCount = fileByteCount(at: url), byteCount > maxEditableByteCount {
            return .tooLarge(byteCount: byteCount)
        }
        guard let data = try? Data(contentsOf: url, options: .mappedIfSafe) else { return .notText }
        // Last-resort backstop for a file that grew past the cap *after* `fileByteCount` sized it. It
        // does NOT rescue the case where the size probe returned `nil`: `.mappedIfSafe` only maps when
        // mapping is safe and otherwise reads the whole file into memory, so on an unmappable over-cap
        // file the OOM would already have happened above. `fileByteCount` is the real guard — this only
        // trims the narrow grew-since-stat race, catching the mapped file before the decode doubles it.
        if data.count > maxEditableByteCount { return .tooLarge(byteCount: data.count) }
        if data.prefix(8192).contains(0) { return .notText }
        guard let text = String(data: data, encoding: .utf8) else { return .notText }
        return .text(text)
    }

    /// `url`'s size in bytes *without reading its contents*, so `readResult` can reject an over-cap file
    /// before mapping/decoding it (Fizzy f-86). Tries the cheap resource-value `stat` first; if that key
    /// isn't reported (some network/removable volumes) it falls back to seeking a read handle to the end
    /// — still no bytes read. `nil` only when both fail (e.g. a directory, which neither sizes nor opens
    /// for reading), leaving the classification to the read below.
    private nonisolated static func fileByteCount(at url: URL) -> Int? {
        if let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize {
            return size
        }
        guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? handle.close() }
        return (try? handle.seekToEnd()).map(Int.init)
    }

    /// Write `text` to `url` as UTF-8 **off the main actor** (same SE-0338 reasoning as `loadResult`).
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

    /// Reload every cached document a change batch touched (and that has no unsaved edits). Lets
    /// background tabs — not just the visible one — track on-disk changes. Matching is by
    /// `isAffected`, which treats a batch naming an *ancestor directory* of an open file as
    /// touching that file (Fizzy f-127) — see there for why an exact-path match isn't enough.
    func reconcile(changedPaths: Set<String>) {
        for (url, document) in documents where Self.isAffected(url, by: changedPaths) {
            document.reloadFromDisk()
        }
    }

    /// Re-read *every* cached document against disk — the path-independent counterpart to
    /// `reconcile`, run when the workspace's file viewer (re)appears rather than off a watcher batch.
    ///
    /// The reopened half of Fizzy f-127: the `FileSystemWatcher` is a `@StateObject` on the
    /// `.id(workspace.id)`-keyed `WorkspaceView`, so switching to another workspace tears it down and
    /// switching back starts a *fresh* FSEvents stream `SinceNow`. Any edit an agent made to an open
    /// file while the workspace was deselected fired no event this app ever saw — while the retained
    /// buffer (owned by `WorkspaceFilesManager`, not the view) lived on stale until the tab was closed
    /// and reopened. The git/tree panes dodged this because they're rebuilt with the workspace subtree
    /// and re-read wholesale off their own change tokens; the editor buffers, being retained outside the
    /// view, had no equivalent — so this gives them one. `reloadFromDisk` keeps the same guards it
    /// does under `reconcile`: dirty buffers are left untouched, and a file that still matches its
    /// baseline collapses to a no-op, so reconciling all of a handful of open tabs on appear is cheap.
    func reconcileAll() {
        for document in documents.values {
            document.reloadFromDisk()
        }
    }

    /// Whether an open file at `url` should be re-read given a watcher batch's `changedPaths`. True
    /// when the batch names the file itself **or any ancestor directory of it**.
    ///
    /// The ancestor case is the fix for Fizzy f-127. FSEvents does not guarantee a per-file path for
    /// every edit: under event coalescing, kernel-queue overflow, or a sleep/wake it can report only
    /// an ancestor *directory* (frequently paired with `kFSEventStreamEventFlagMustScanSubDirs`,
    /// which this watcher doesn't special-case). An exact-path-only match then misses the edit, and
    /// the open buffer goes stale until the tab is closed and reopened — while the file tree and git
    /// panes, which re-read wholesale off the path-independent `changeCount`, refresh fine. Treating
    /// a named ancestor directory as touching the file underneath it makes the reload as robust as
    /// those wholesale re-reads.
    ///
    /// This routinely re-reads clean sibling tabs, not just in the rare overflow case: with
    /// `kFSEventStreamCreateFlagFileEvents` FSEvents also reports a directory whose mtime changed, so
    /// ordinary create/delete/rename of *any* file re-reads every open tab in that directory. That's
    /// bounded (a handful of tabs, one `Data(contentsOf:)` each) and `reloadFromDisk` collapses an
    /// unchanged re-read to a no-op — no `@Published` fire, no editor re-sync — so it's cheap at this
    /// app's scale.
    ///
    /// Both sides are compared symlink-resolved (as `fileChanges` already delivers them, via
    /// `FileSystemWatcher.survivingPaths`), so unlike the watcher's internal comparisons no `/private`
    /// normalization is needed here — there's no un-resolved operand to reconcile. The prefix test is
    /// anchored on a path separator so `/a/foo` is not treated as an ancestor of `/a/foobar`, and the
    /// empty string (which would prefix-match every absolute path) is rejected outright — it can't
    /// arise from `survivingPaths`, but this helper is `static` and unit-tested in isolation. Pure, so
    /// it's testable without staging files.
    static func isAffected(_ url: URL, by changedPaths: Set<String>) -> Bool {
        let path = url.resolvingSymlinksInPath().path
        return changedPaths.contains { changed in
            !changed.isEmpty && (path == changed || path.hasPrefix(changed + "/"))
        }
    }
}
