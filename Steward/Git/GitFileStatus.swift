import Foundation

/// A single entry in the changed-files pane (#28): one path that git reports as changed, in one
/// of the two groups (staged / unstaged). The same file can produce two entries — one per group —
/// when it has both staged and unstaged changes (git's `XY` status `MM`), matching how `git status`
/// itself lists such a file under both "Changes to be committed" and "Changes not staged".
///
/// `path` is **repo-root-relative**, the way `git status --porcelain` reports it (relative to the
/// repository top level, not the current directory). Resolve it to an absolute URL with
/// `url(under:)`, passing the repo root from `GitStatusReader`.
struct GitFileStatus: Identifiable, Hashable {
    /// What happened to the file, taken from the relevant half of git's `XY` status code — the
    /// index half (`X`) for a staged entry, the worktree half (`Y`) for an unstaged one.
    enum Kind: Hashable {
        case modified
        case added
        case deleted
        case renamed
        case copied
        case typeChanged
        case untracked
        /// An unmerged path (a merge conflict): `U` in either half, or `DD`/`AA`. Kept as one kind
        /// rather than split across the two groups, since a conflicted file is neither cleanly
        /// staged nor cleanly unstaged.
        case conflicted
    }

    let kind: Kind

    /// Repo-root-relative path. For a rename or copy this is the *destination* (new) path — the one
    /// that exists on disk and can be opened.
    let path: String

    /// The source path for a rename/copy; `nil` otherwise.
    let originalPath: String?

    /// Whether `path` faithfully represents the file's real on-disk name (#36). git emits `-z`
    /// paths as raw bytes; almost always valid UTF-8, but a name containing non-UTF-8 bytes can't be
    /// represented losslessly — macOS's `URL`/file APIs are UTF-8-only and substitute U+FFFD, so the
    /// resolved URL wouldn't match the real file. When the bytes weren't valid UTF-8 this is `false`
    /// and `path` is a lossy, display-only rendering; such an entry is treated as non-openable rather
    /// than opening (or diffing) the wrong path. Defaults to `true` for the common, valid case.
    /// (Effectively unreachable on native APFS/HFS+ volumes, which require valid-Unicode names.)
    var pathIsValid: Bool = true

    /// Identity within a group's list is the path: a file appears at most once per group. (The two
    /// groups render as separate `ForEach`es, so the same path in both is not a collision.) Note that
    /// for a non-UTF-8 path (`pathIsValid == false`, #36) `path` is a lossy rendering, so two distinct
    /// on-disk names that decode to the same U+FFFD-substituted string would collide — cosmetic only,
    /// as those rows are non-openable, and vanishingly rare.
    var id: String { path }

    /// The absolute URL of this entry's file, resolved against the repository root. Paths git emits
    /// are relative to the repo top level, which may sit above the workspace root when the workspace
    /// is a subdirectory of the repo — so this resolves against the repo root, not the workspace.
    func url(under repositoryRoot: URL) -> URL {
        repositoryRoot.appendingPathComponent(path)
    }

    /// Whether opening this entry's **source** in the viewer makes sense. Everything `isDiffViewable`
    /// already excludes (an untracked directory, a non-UTF-8 path) applies here too, plus one more: a
    /// deleted file is gone, so there's no source to open — but its *diff* still opens, which is why
    /// this is narrower than `isDiffViewable` rather than the same predicate (f-175).
    var isOpenable: Bool {
        isDiffViewable && kind != .deleted
    }

    /// Whether this entry's **diff** can be shown (f-175). Broader than `isOpenable`: a deleted file
    /// has no on-disk source but `git diff` renders its deletion fine, and inspecting that diff is
    /// exactly what you want before discarding. Only two cases are genuinely un-diffable — an untracked
    /// directory (a trailing-slash entry git can't diff as a single file) and a non-UTF-8 path
    /// (`pathIsValid == false`, #36) that can't resolve to its real on-disk file.
    var isDiffViewable: Bool {
        pathIsValid && !path.hasSuffix("/")
    }

    /// The file (or collapsed directory) name to show in a row — the last component of the path,
    /// with any trailing slash on an untracked-directory entry dropped first so the directory's own
    /// name shows rather than an empty component.
    var displayName: String {
        let trimmed = path.hasSuffix("/") ? String(path.dropLast()) : path
        return (trimmed as NSString).lastPathComponent
    }

    /// The containing directory of `path`, or `nil` at the repo root — shown as dimmed context
    /// beneath the name. Trailing slash trimmed like `displayName`.
    var directory: String? {
        let trimmed = path.hasSuffix("/") ? String(path.dropLast()) : path
        let parent = (trimmed as NSString).deletingLastPathComponent
        return parent.isEmpty ? nil : parent
    }
}
