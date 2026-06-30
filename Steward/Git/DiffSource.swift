import Foundation

/// Identifies one changed file's diff (#37): which file, in which repository, and which side of
/// the index — the *staged* diff (`git diff --staged`) or the *working-tree* diff (`git diff`).
/// Built by the changed-files pane from a `GitFileStatus` and the group it was listed under, then
/// used both to load the diff (`GitDiffReader`) and as a viewer-tab identity (`FileTabs.Content`).
///
/// A `Hashable` value so a file's staged and unstaged diffs are distinct tabs, and either is
/// distinct from a plain file tab for the same path.
struct DiffSource: Hashable {
    /// The repository top level. The diff command runs here and `path` is relative to it, matching
    /// how `GitStatusReader` reports changed paths.
    let repositoryRoot: URL

    /// Repo-root-relative path of the changed file (the destination path for a rename/copy).
    let path: String

    /// True for a row listed under "Staged" — show `git diff --staged`. False shows the working-tree
    /// diff (`git diff`).
    let staged: Bool

    /// True when the file is untracked: git's plain `diff` ignores it, so the reader compares it
    /// against `/dev/null` with `--no-index` to show the whole file as added.
    let untracked: Bool

    /// The changed file's absolute URL, resolved against the repository root — the file this diff
    /// refers to (drives the browser's row highlight when a diff tab is active).
    var fileURL: URL {
        repositoryRoot.appendingPathComponent(path)
    }

    /// The file's name, for tab titles and empty-state messages.
    var fileName: String {
        (path as NSString).lastPathComponent
    }

    /// The viewer-tab title: the file name plus which diff it is, so a staged and an unstaged diff
    /// of the same file read as different tabs (e.g. `Cart.swift (Staged)`).
    var title: String {
        "\(fileName) (\(staged ? "Staged" : "Working Tree"))"
    }
}

extension DiffSource {
    /// Build the diff identity for a changed-files-pane row: a `GitFileStatus` plus whether it was
    /// listed in the staged group, resolved against the repository root.
    init(status: GitFileStatus, staged: Bool, repositoryRoot: URL) {
        self.init(
            repositoryRoot: repositoryRoot,
            path: status.path,
            staged: staged,
            untracked: status.kind == .untracked
        )
    }
}
