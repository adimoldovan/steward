import Foundation

/// Filesystem mutations invoked from the file browser's context menu (#73, f-124): create a new
/// file or folder, rename an entry, or move it to the Trash. Split like the other service helpers
/// (`ExternalApps`): the *pure* name validation (`nameValidationError`) is `Equatable`-testable in
/// isolation, while the side-effecting `create`/`rename`/`moveToTrash` run the real `FileManager`
/// operation and hand back a human-readable message (or `nil`) for the caller to surface.
///
/// Both operations are synchronous main-thread disk I/O, matching `FileNode`'s lazy listing: a single
/// rename or trash is fast, so it isn't worth the off-main plumbing `ExternalApps` needs for spawning
/// subprocesses. The workspace's `FileSystemWatcher` (#11) notices the change and rebuilds the tree,
/// so the caller only has to handle open tabs pointing at the affected path.
enum FileOperations {
    /// What `create` should make at the chosen path — an empty regular file or a directory. The row
    /// context menu's "New File…" and "New Folder…" map onto these two cases.
    enum CreateKind: Equatable {
        case file
        case folder
    }

    /// The result of a `create`, letting the caller open a new file / reveal a new folder on success
    /// or surface the reason on failure — parallel to `RenameOutcome` minus the no-op case (creating
    /// always either makes the entry or fails).
    enum CreateOutcome: Equatable {
        /// The new entry now lives at this URL (inside the requested directory).
        case created(URL)
        /// Nothing was created; the string is a user-facing reason (invalid name, collision, or a
        /// `FileManager` error).
        case failed(String)
    }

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

    /// The result of a `move` (drag-and-drop into a folder, f-125). Mirrors `RenameOutcome`: a move is
    /// a relocation that keeps the entry's name but changes its parent, so the same "did it / no-op /
    /// failed" trichotomy applies.
    enum MoveOutcome: Equatable {
        /// The entry now lives at this URL (inside the destination directory, same last component).
        case moved(URL)
        /// The destination directory was already the entry's parent — dropping onto its own folder is a
        /// no-op the caller silently ignores.
        case unchanged
        /// The move didn't happen; the string is a user-facing reason (dropping a folder onto itself or
        /// a descendant, a name collision, or a `FileManager` error).
        case failed(String)
    }

    /// Purely-syntactic validation of a proposed file name — no disk access, so it's unit-testable in
    /// isolation. Shared by both `rename` and `create` (the same rules apply to naming a new entry as
    /// to renaming an existing one). Returns a user-facing message describing the first problem, or
    /// `nil` when the name is syntactically acceptable (existence/collision is checked separately by
    /// the callers, which know the target directory). A name equal to the current one passes here;
    /// `rename` treats it as `.unchanged` before validating.
    static func nameValidationError(newName: String) -> String? {
        let trimmed = newName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "Enter a name." }
        // "/" is the path separator and can't appear in a single path component; a rename must stay
        // within the same folder, so reject it rather than silently moving the file elsewhere.
        guard !trimmed.contains("/") else { return "A name can’t contain “/”." }
        guard trimmed != "." && trimmed != ".." else { return "“\(trimmed)” isn’t a valid name." }
        return nil
    }

    /// Create an empty file or a directory named `name` inside `directory` (f-124). Trims surrounding
    /// whitespace, validates syntax with the shared name validator, refuses to clobber an existing
    /// entry, then creates. A new file is written empty via `.withoutOverwriting` (which itself rejects
    /// a pre-existing file, so the explicit check just yields a nicer message); a new folder is a
    /// single, non-recursive `createDirectory`. Synchronous main-thread I/O like the siblings — one
    /// entry is near-instant — and the workspace's `FileSystemWatcher` (#11) then rebuilds the tree.
    static func create(_ kind: CreateKind, named name: String, in directory: URL) -> CreateOutcome {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if let error = nameValidationError(newName: trimmed) { return .failed(error) }

        let destination = directory.appendingPathComponent(trimmed)
        if FileManager.default.fileExists(atPath: destination.path) {
            return .failed("“\(trimmed)” already exists in this folder.")
        }
        do {
            switch kind {
            case .file:
                try Data().write(to: destination, options: .withoutOverwriting)
            case .folder:
                try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: false)
            }
            return .created(destination)
        } catch {
            return .failed("Couldn’t create \(trimmed): \(error.localizedDescription)")
        }
    }

    /// Rename `url` to `newName` within its current parent directory. Trims surrounding whitespace,
    /// no-ops an unchanged name, validates syntax, refuses to clobber an existing entry, then moves.
    static func rename(_ url: URL, to newName: String) -> RenameOutcome {
        let trimmed = newName.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed == url.lastPathComponent { return .unchanged }
        if let error = nameValidationError(newName: trimmed) { return .failed(error) }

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

    /// Move `source` into `directory`, keeping its name (drag-and-drop in the file browser, f-125). The
    /// entry keeps its last path component and only changes parent — the drop's whole point — so there's
    /// no name to validate; the guards here are about *where* it lands:
    ///
    /// - Dropping an entry onto its own folder is a `.unchanged` no-op — whether that's a file dropped
    ///   on its parent or a folder dropped on *itself* (its own row, or a file directly inside it). The
    ///   drop resolved to where the entry already lives, so it silently does nothing rather than erroring.
    /// - Dropping a directory into a *descendant* is refused — the move would nest a folder inside its
    ///   own subtree. Checked after the self no-op so a folder-on-itself gesture doesn't read as an error.
    /// - A same-named entry already in `directory` is a real collision, refused rather than clobbered
    ///   (unlike `rename`, no case-only exception is needed: the name is unchanged, so a same-folder
    ///   case clash can't arise, and a cross-folder same-name entry is a genuine conflict).
    ///
    /// Location comparisons go through `.standardizedFileURL.path` — matching `isSelfOrDescendant` below
    /// — rather than URL `==`, which is more fragile across trailing-slash representations.
    ///
    /// Synchronous main-thread I/O like the siblings, and the workspace's `FileSystemWatcher` (#11) then
    /// rebuilds the tree. The caller reconciles open tabs for `source` (the buffer's old path), exactly
    /// as it does after a `rename`.
    static func move(_ source: URL, into directory: URL) -> MoveOutcome {
        let sourcePath = source.standardizedFileURL.path
        let directoryPath = directory.standardizedFileURL.path
        if source.deletingLastPathComponent().standardizedFileURL.path == directoryPath
            || sourcePath == directoryPath {
            return .unchanged
        }
        if isSelfOrDescendant(directory, of: source) {
            return .failed("Can’t move “\(source.lastPathComponent)” into itself.")
        }

        let destination = directory.appendingPathComponent(source.lastPathComponent)
        if FileManager.default.fileExists(atPath: destination.path) {
            return .failed("“\(source.lastPathComponent)” already exists in “\(directory.lastPathComponent)”.")
        }
        do {
            try FileManager.default.moveItem(at: source, to: destination)
            return .moved(destination)
        } catch {
            return .failed("Couldn’t move \(source.lastPathComponent): \(error.localizedDescription)")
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
