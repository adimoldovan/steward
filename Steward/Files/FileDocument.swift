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

    /// Whether the file decoded as editable text. `false` for binary/non-UTF-8 content, which the
    /// viewer shows via QuickLook instead of the editor.
    let isText: Bool

    /// The live buffer the editor reads and writes. Two-way bound into `SourceEditor`.
    @Published var text: String = ""

    /// The contents as last loaded from / saved to disk. `text != savedText` ⇒ unsaved edits.
    @Published private(set) var savedText: String = ""

    /// The editor's cursor/scroll/selection state, persisted across tab switches. Deliberately
    /// **not** `@Published`: no view observes it (the editor reads/writes it imperatively via its
    /// `NSViewControllerRepresentable`), and the editor saves into it from within a SwiftUI view
    /// update — publishing there trips "Publishing changes from within view updates".
    var editorState = SourceEditorState()

    nonisolated var id: URL { url }

    /// Unsaved edits exist. Always `false` for non-text files (they're never editable).
    var isDirty: Bool { isText && text != savedText }

    init(url: URL) {
        self.url = url
        self.language = Self.detectLanguage(for: url)
        if let loaded = Self.loadText(at: url) {
            self.isText = true
            self.text = loaded
            self.savedText = loaded
        } else {
            self.isText = false
        }
    }

    /// Re-read the file from disk, but **only when there are no unsaved edits** — never clobber the
    /// user's in-progress changes. Called when the `FileSystemWatcher` (#11) reports this file
    /// changed: an external edit (or the no-op event from our own `save()`) refreshes a clean
    /// buffer; a dirty buffer is left alone.
    func reloadFromDisk() {
        guard isText, !isDirty, let loaded = Self.loadText(at: url) else { return }
        text = loaded
        savedText = loaded
    }

    /// Write the buffer back to disk (Cmd-S). No-op for non-text files. On success the buffer is
    /// no longer dirty; the watcher event this write triggers then finds a clean buffer and
    /// reloads to the same content — a harmless round-trip, not a loop.
    func save() throws {
        guard isText else { return }
        try text.write(to: url, atomically: true, encoding: .utf8)
        savedText = text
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

    /// Load `url` as UTF-8 text, or return `nil` if it isn't text. A NUL byte in the leading bytes
    /// marks it binary (the cheap, reliable heuristic editors use); otherwise it must decode as
    /// UTF-8 — non-UTF-8 text falls through to QuickLook rather than risk a lossy decode.
    private static func loadText(at url: URL) -> String? {
        guard let data = try? Data(contentsOf: url, options: .mappedIfSafe) else { return nil }
        if data.prefix(8192).contains(0) { return nil }
        return String(data: data, encoding: .utf8)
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

    /// Reload every cached document whose path is in `changedPaths` (and that has no unsaved
    /// edits). Lets background tabs — not just the visible one — track on-disk changes.
    func reconcile(changedPaths: Set<String>) {
        for (url, document) in documents where changedPaths.contains(url.resolvingSymlinksInPath().path) {
            document.reloadFromDisk()
        }
    }
}
