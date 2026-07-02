import Foundation

/// One entry in the workspace file tree — a file or directory — built **lazily** from
/// `FileManager` (PLAN.md, "Core building blocks": *a `FileNode` model built lazily …;
/// skip `.git`, `node_modules`, etc.*).
///
/// ### Why a class, and why lazy
/// `OutlineGroup`/`List(children:)` reads the `children` key path to render rows and to
/// decide whether a row gets a disclosure triangle. Computing the *entire* tree up front
/// would stat every file in the workspace on first open — slow and pointless for branches
/// the user never expands. Instead each directory node loads its children only on first
/// access, caching the result. A reference type makes that cache (and the stable child
/// identity it gives `OutlineGroup`) survive the repeated key-path reads a SwiftUI body
/// performs.
///
/// "Lazy" here means *one expanded level at a time*, not strictly one node: to draw the
/// disclosure triangles, `OutlineGroup` reads `children` on every **visible** directory
/// row, so expanding a folder lists each of its immediate subdirectories (one `readdir`
/// apiece) to decide whether each gets a triangle. It does not recurse into *unexpanded*
/// subtrees, so a deep tree still isn't walked up front — but a single wide directory is
/// listed in full when revealed.
///
/// ### Main-actor isolation, and its cost
/// The lazy load does synchronous disk I/O and mutates the cache, and the only readers are
/// SwiftUI views (`FileBrowserView`), which run on the main actor. Marking the whole type
/// `@MainActor` makes that the type's documented home: no `Sendable` gymnastics, no chance
/// of the mutable cache being raced from a background task under Swift 6 strict concurrency.
/// The tradeoff is that the `readdir` runs on the main thread *during* view rendering, so a
/// directory with thousands of entries — or one on a slow/network volume — briefly blocks
/// the UI when expanded. Acceptable for a personal tool over local `~/code` paths; moving
/// the listing off-main (prefetch, then hand results back) is a known follow-up that the
/// FSEvents watcher (#11) will want to coordinate with anyway.
///
/// ### Symlinks
/// A symbolic link is treated as a **leaf**, never descended into, even when it points at a
/// directory. Following directory symlinks risks cycles (`a -> ../a`) that would recurse
/// until the stack blows; for a file browser, not chasing them is also simply the less
/// surprising behavior.
// The `@MainActor` on `Identifiable` (an *isolated conformance*, Swift 6.2) is required, not
// redundant: `id` is main-actor isolated, so the conformance itself must be too, otherwise the
// nonisolated protocol requirement can't be satisfied. Without it the build fails with
// "conformance … crosses into main actor-isolated code."
@MainActor
final class FileNode: @MainActor Identifiable {
    /// Absolute URL of this entry. Doubles as the stable `Identifiable` id: a path is unique
    /// within a tree, and stable across the key-path reads `OutlineGroup` makes.
    let url: URL

    /// True only for a *real* directory (not a symlink to one — see the type's symlink note).
    /// Files, symlinks, and unreadable entries are all leaves.
    let isDirectory: Bool

    /// Names skipped at every level when listing a directory. Carried on the node so it
    /// propagates to lazily-built children.
    private let ignoredNames: Set<String>

    /// Cached immediate children, populated on first read of `children`. `nil` means "not
    /// loaded yet" (for a directory) — distinct from a loaded-but-empty directory, which
    /// caches `[]`.
    private var loadedChildren: [FileNode]?

    /// `Identifiable` conformance keyed on the URL.
    var id: URL { url }

    /// Display name: the last path component (e.g. `main.swift`, `src`).
    var name: String { url.lastPathComponent }

    /// Directory entry names that are noise in a project tree and are filtered out at every
    /// level. Kept deliberately conservative — VCS metadata, dependency/build caches, and
    /// `.DS_Store` — so it never hides a directory a developer actually wrote. Other dotfiles
    /// (`.gitignore`, `.github`, `.env`) stay visible on purpose; this is a developer tool.
    // `nonisolated`: a plain `Sendable` constant, so off-main callers (the command palette's
    // `WorkspaceFileEnumerator`, #87) can reuse it as the *base* of a wider, palette-only ignore
    // set without hopping to the main actor.
    nonisolated static let defaultIgnoredNames: Set<String> = [
        ".git", ".svn", ".hg",
        ".DS_Store",
        "node_modules",
        ".build", ".swiftpm", "DerivedData",
        "Pods", "Carthage",
        ".venv", "venv", "__pycache__", ".mypy_cache", ".pytest_cache",
        ".gradle", "target",
    ]

    /// Build a node for `url`. Cheap: it stats `url` to classify it as a directory but does
    /// **not** read directory contents — children load on first access to `children`.
    init(url: URL, ignoredNames: Set<String> = FileNode.defaultIgnoredNames) {
        self.url = url
        self.ignoredNames = ignoredNames

        let values = try? url.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
        let isSymlink = values?.isSymbolicLink ?? false
        self.isDirectory = (values?.isDirectory ?? false) && !isSymlink
    }

    /// Immediate children for a directory, or `nil` for a leaf (which is what tells
    /// `OutlineGroup` not to draw a disclosure triangle). Loaded lazily on first access and
    /// cached, so expanding a folder reads the disk once and re-renders are free.
    var children: [FileNode]? {
        guard isDirectory else { return nil }
        if let loadedChildren { return loadedChildren }
        let built = Self.buildChildren(of: url, ignoredNames: ignoredNames)
        loadedChildren = built
        return built
    }

    /// List `directory`, drop ignored names, wrap each survivor in a `FileNode`, and order
    /// the result. A directory that can't be read (e.g. permissions) yields `[]` rather than
    /// throwing — a single unreadable folder shouldn't break the whole tree.
    private static func buildChildren(of directory: URL, ignoredNames: Set<String>) -> [FileNode] {
        let keys: [URLResourceKey] = [.isDirectoryKey, .isSymbolicLinkKey]
        // Default options (not `.skipsHiddenFiles`): dotfiles like `.gitignore` are wanted;
        // genuine noise is removed by name via `ignoredNames` instead.
        guard let entries = try? FileManager.default.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: keys,
            options: []
        ) else {
            return []
        }

        return entries
            .filter { !ignoredNames.contains($0.lastPathComponent) }
            .map { FileNode(url: $0, ignoredNames: ignoredNames) }
            .sorted(by: ordered)
    }

    /// The directories that must be expanded to reveal `target` in the tree rooted at this node,
    /// outermost-first (#91). Walks the (lazily-loaded) node tree matching by path and returns each
    /// matched directory's **own** `url` — the exact identity `BrowserExpansion` keys its per-folder
    /// state on. Reconstructing an ancestor URL wouldn't do: a listed directory URL carries no
    /// trailing slash, but `deletingLastPathComponent()` adds one, so the two compare unequal and the
    /// wrong (never-realized) folder state would be toggled.
    ///
    /// Returns `[]` when `target` is a direct child of this node (nothing to expand) or isn't found
    /// beneath it. Descending reads each ancestor directory's contents once — the same disk work
    /// expanding those folders by hand would do — and stops at the target's parent.
    func directoriesToReveal(_ target: URL) -> [URL] {
        let targetPath = target.standardizedFileURL.path
        var ancestors: [URL] = []
        var node = self
        while let children = node.children {
            // The child on the path to `target`: either the target itself (done) or the directory
            // that contains it (expand it and descend). Comparing `.path` (not the URLs) sidesteps
            // the trailing-slash mismatch above and normalizes `.`/`..` segments.
            guard let next = children.first(where: { child in
                let childPath = child.url.standardizedFileURL.path
                return childPath == targetPath || (child.isDirectory && targetPath.hasPrefix(childPath + "/"))
            }) else {
                break  // no node on the path — `target` isn't in this tree
            }
            if next.url.standardizedFileURL.path == targetPath {
                break  // reached the target; its ancestors are all collected
            }
            ancestors.append(next.url)
            node = next
        }
        return ancestors
    }

    /// Sort order for a directory listing: directories before files, then by name using a
    /// localized, case- and number-aware comparison (so `file2` sorts before `file10` and
    /// `Apps` next to `apps`) — the ordering a Finder/sidebar user expects.
    private static func ordered(_ lhs: FileNode, _ rhs: FileNode) -> Bool {
        if lhs.isDirectory != rhs.isDirectory {
            return lhs.isDirectory
        }
        return lhs.name.localizedStandardCompare(rhs.name) == .orderedAscending
    }
}
