import Foundation

/// Filesystem mutations invoked from the file browser's context menu (#73): rename an entry, or move
/// it to the Trash. Split like the other service helpers (`ExternalApps`): the *pure* name validation
/// (`renameValidationError`) is `Equatable`-testable in isolation, while the side-effecting
/// `rename`/`moveToTrash` run the real `FileManager` operation and hand back a human-readable message
/// (or `nil`) for the caller to surface.
///
/// Both operations are synchronous main-thread disk I/O, matching `FileNode`'s lazy listing: a single
/// rename or trash is fast, so it isn't worth the off-main plumbing `ExternalApps` needs for spawning
/// subprocesses. The workspace's `FileSystemWatcher` (#11) notices the change and rebuilds the tree,
/// so the caller only has to handle open tabs pointing at the affected path.
enum FileOperations {
    /// The result of a `rename`, so the caller can distinguish "did nothing" from "failed" without
    /// string-matching a message.
    enum RenameOutcome: Equatable {
        /// The entry now lives at this URL (same parent directory, new last component).
        case renamed(URL)
        /// The proposed name equalled the current one — a no-op the caller silently ignores.
        case unchanged
        /// The rename didn't happen; the string is a user-facing reason (invalid name, collision, or
        /// a `FileManager` error).
        case failed(String)
    }

    /// Purely-syntactic validation of a proposed file name — no disk access, so it's unit-testable in
    /// isolation. Returns a user-facing message describing the first problem, or `nil` when the name is
    /// syntactically acceptable (existence/collision is checked separately in `rename`, which needs the
    /// target directory). A name equal to the current one passes here; `rename` treats it as
    /// `.unchanged` before validating.
    static func renameValidationError(newName: String) -> String? {
        let trimmed = newName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "Enter a name." }
        // "/" is the path separator and can't appear in a single path component; a rename must stay
        // within the same folder, so reject it rather than silently moving the file elsewhere.
        guard !trimmed.contains("/") else { return "A name can’t contain “/”." }
        guard trimmed != "." && trimmed != ".." else { return "“\(trimmed)” isn’t a valid name." }
        return nil
    }

    /// Rename `url` to `newName` within its current parent directory. Trims surrounding whitespace,
    /// no-ops an unchanged name, validates syntax, refuses to clobber an existing entry, then moves.
    static func rename(_ url: URL, to newName: String) -> RenameOutcome {
        let trimmed = newName.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed == url.lastPathComponent { return .unchanged }
        if let error = renameValidationError(newName: trimmed) { return .failed(error) }

        let destination = url.deletingLastPathComponent().appendingPathComponent(trimmed)
        // A case-only rename (`readme` → `README`) on a case-insensitive volume reports the
        // destination as already existing even though it's the same file — allow it through to the
        // move, which the filesystem handles. Any other existing name is a real collision.
        if FileManager.default.fileExists(atPath: destination.path),
           destination.path.caseInsensitiveCompare(url.path) != .orderedSame {
            return .failed("“\(trimmed)” already exists in this folder.")
        }
        do {
            try FileManager.default.moveItem(at: url, to: destination)
            return .renamed(destination)
        } catch {
            return .failed("Couldn’t rename \(url.lastPathComponent): \(error.localizedDescription)")
        }
    }

    /// Move `url` to the Trash (recoverable), returning `nil` on success or a user-facing message on
    /// failure. `trashItem` rather than `removeItem` so a mis-click can be undone from the Trash.
    ///
    /// Synchronous like `rename`: near-instant for a single file, though trashing a deep directory —
    /// where macOS records per-entry restore metadata — can briefly block the caller. Acceptable at
    /// this tool's scale; revisit (move off-main) if trashing large trees becomes common.
    static func moveToTrash(_ url: URL) -> String? {
        do {
            try FileManager.default.trashItem(at: url, resultingItemURL: nil)
            return nil
        } catch {
            return "Couldn’t move \(url.lastPathComponent) to the Trash: \(error.localizedDescription)"
        }
    }

    /// Whether `candidate` is `ancestor` itself or a path beneath it — used to find open editor tabs
    /// affected by a rename/trash so they can be reconciled. Compares standardized paths (collapsing
    /// `.`/`..`); the `"/"`-suffixed prefix keeps a sibling like `/a/foobar` from matching the folder
    /// `/a/foo`. Both URLs originate from the same `FileNode` listing, so their casing and any symlink
    /// components already agree — no case-folding or symlink resolution is applied (or wanted) here.
    static func isSelfOrDescendant(_ candidate: URL, of ancestor: URL) -> Bool {
        let candidatePath = candidate.standardizedFileURL.path
        let ancestorPath = ancestor.standardizedFileURL.path
        return candidatePath == ancestorPath || candidatePath.hasPrefix(ancestorPath + "/")
    }
}
