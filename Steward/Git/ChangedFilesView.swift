import SwiftUI

/// The git changed-files pane (#28): the bottom half of the workspace's left column, below the file
/// browser. Lists everything `git status` reports as changed under the workspace, split into two
/// sections — **Staged** and **Unstaged** — mirroring git's own grouping. A single click on a row
/// opens that file in the viewer's preview tab via `onOpen`, the same gesture the file browser uses.
///
/// Refreshes off the same `FileSystemWatcher` token the browser rebuilds on (`changeToken`). Since
/// the watcher observes the whole workspace subtree — including `.git/` — staging or unstaging in a
/// terminal (which rewrites `.git/index`) bumps the token and re-reads status here automatically,
/// with no git-specific watching of its own.
struct ChangedFilesView: View {
    /// Workspace root. Expect an already-`~`-expanded file URL (see `Workspace.expandedPath`).
    let root: URL

    /// Single click on a row: open that file's **diff** in the viewer's preview tab (#37) — the
    /// staged diff for a staged row, the working-tree diff for an unstaged one. A no-op for entries
    /// that aren't openable (deleted files, untracked directories) — those rows don't fire it.
    let onOpenDiff: (DiffSource) -> Void

    /// The `FileSystemWatcher`'s change counter (#11). Each advance re-reads `git status`, so the
    /// pane tracks edits, creations, deletions, and index changes (staging) as they happen.
    let changeToken: Int

    /// The latest status read. Starts as "not a repository" and is replaced once the first read
    /// completes (tracked by `loaded`, so the first frame shows nothing rather than a wrong state).
    @State private var result: GitStatusResult = .notARepository
    @State private var loaded = false

    /// Cached repo root, once discovered (#35). A workspace's repo root is constant for this view's
    /// lifetime, so after the first read finds it we pass it back to the reader to skip the
    /// `rev-parse --show-toplevel` spawn and re-run only `git status`. Stays `nil` while the
    /// workspace isn't a repository, so a later `git init` is still picked up by a full read.
    @State private var repositoryRoot: URL?

    var body: some View {
        VStack(spacing: 0) {
            // A branch header (#74) sits above the change list whenever the branch is known — so it's
            // shown in the clean-tree state too, and hidden for a non-repo or an unreadable status
            // (where guessing "detached" would be wrong).
            if loaded, let branchLabel {
                branchHeader(branchLabel)
                Divider()
            }
            // Force the body region to fill the space beneath the branch header so the header stays
            // pinned at the top. The pane host (`SplitView`, `sizingOptions = []`) gives the root its
            // full bounds, but the empty `ContentUnavailableView` doesn't stretch on its own, so without
            // this the whole stack shrinks to fit and the header floats.
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        // Re-read on first appearance and whenever the watcher reports a change. Keyed on the root
        // too (belt-and-suspenders: the parent already rebuilds this view per workspace via `.id`).
        .task(id: RefreshKey(rootPath: root.path, token: changeToken)) {
            // Debounce on top of the FSEvents window (#35): a burst of change tokens (a terminal git
            // op or a bulk write churning `.git/`) cancels this task and restarts it per token, so
            // the sleep only completes once the tree goes quiet — collapsing the burst into one read.
            // Skip the wait on the first load so the pane fills promptly.
            if loaded {
                do {
                    try await Task.sleep(for: .milliseconds(150))
                } catch {
                    return // superseded by a newer token before the window elapsed
                }
            }
            // Reuse the cached repo root once known to skip the `rev-parse` spawn (#35).
            let read = await GitStatusReader.read(workspaceRoot: root, knownRepositoryRoot: repositoryRoot)
            // A new change token cancels this task and starts a fresh read; bail before assigning so
            // a slower, now-superseded read can't overwrite the newer result with staler status. The
            // superseded read's git process is also signalled to terminate (see `GitProcess`).
            guard !Task.isCancelled else { return }
            // Cache the root for subsequent reads. Nil while not-a-repository, so a `git init` is
            // still detected by the next full read.
            repositoryRoot = read.repositoryRoot
            result = read
            loaded = true
        }
    }

    /// The pane's main area beneath the branch header: the loading frame, an empty state, or the list.
    @ViewBuilder
    private var content: some View {
        if !loaded {
            // The single frame before the first read completes.
            Color.clear
        } else if !result.isRepository {
            ContentUnavailableView(
                "Not a Git Repository",
                systemImage: "folder.badge.questionmark",
                description: Text("This workspace isn't inside a git repository.")
            )
        } else if result.isEmpty {
            ContentUnavailableView(
                "No Changes",
                systemImage: "checkmark.circle",
                description: Text("The working tree is clean.")
            )
        } else if let repositoryRoot = result.repositoryRoot {
            list(repositoryRoot: repositoryRoot)
        }
    }

    /// The header bar naming the checked-out branch (#74). Uses the app's git-branch glyph
    /// (`arrow.triangle.branch`, as in the workspace sidebar) and the `.bar` background of the
    /// terminal-pane headers so the pane reads as a titled panel. When the branch is ahead of its
    /// upstream, a trailing badge shows the count of un-pushed commits (#81); when it's behind, a
    /// second badge shows the count of commits available to pull (#65).
    private func branchHeader(_ label: String) -> some View {
        HStack(spacing: 6) {
            Image(systemName: "arrow.triangle.branch")
                .font(.caption)
                .foregroundStyle(.secondary)
            Text(label)
                .font(.callout.weight(.semibold))
                .lineLimit(1)
                .truncationMode(.middle)
            Spacer(minLength: 0)
            if result.aheadCount > 0 {
                unpushedBadge(result.aheadCount)
            }
            if result.behindCount > 0 {
                unpulledBadge(result.behindCount)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(.bar)
        .help(headerHelp(label))
        .accessibilityElement(children: .combine)
        .accessibilityLabel(headerHelp(label))
        .accessibilityIdentifier("changed-files-branch")
    }

    /// A pill showing how many local commits haven't been pushed to the upstream (#81): an up-arrow
    /// glyph and the count, tinted like the "added" change badge so it reads as pending outbound work.
    private func unpushedBadge(_ count: Int) -> some View {
        HStack(spacing: 2) {
            Image(systemName: "arrow.up")
            Text("\(count)")
        }
        .font(.caption2.weight(.semibold))
        .foregroundStyle(.green)
        .accessibilityIdentifier("changed-files-unpushed")
    }

    /// A pill showing how many upstream commits can be pulled into the branch (#65): a down-arrow glyph
    /// and the count, tinted blue so it reads as pending inbound work — distinct from the green
    /// un-pushed (outbound) badge beside it.
    private func unpulledBadge(_ count: Int) -> some View {
        HStack(spacing: 2) {
            Image(systemName: "arrow.down")
            Text("\(count)")
        }
        .font(.caption2.weight(.semibold))
        .foregroundStyle(.blue)
        .accessibilityIdentifier("changed-files-unpulled")
    }

    /// The header's tooltip and accessibility label, appending the un-pushed and/or pullable counts so
    /// each badge's meaning is spoken/hovered, not just shown. Reads as e.g. "Current branch: main —
    /// 2 un-pushed commits, 3 to pull" when both apply.
    private func headerHelp(_ label: String) -> String {
        var parts: [String] = []
        if result.aheadCount > 0 {
            let commits = result.aheadCount == 1 ? "commit" : "commits"
            parts.append("\(result.aheadCount) un-pushed \(commits)")
        }
        if result.behindCount > 0 {
            parts.append("\(result.behindCount) to pull")
        }
        guard !parts.isEmpty else { return "Current branch: \(label)" }
        return "Current branch: \(label) — \(parts.joined(separator: ", "))"
    }

    /// The header's text, or `nil` to hide the header. A named branch shows its name; a detached HEAD
    /// shows "detached HEAD"; an unknown branch (non-repo or unreadable status) shows no header, so a
    /// transient read failure never masquerades as a real state.
    private var branchLabel: String? {
        switch result.branch {
        case .named(let name): return name
        case .detached: return "detached HEAD"
        case .unknown: return nil
        }
    }

    /// The two-section list. A section is shown only when it has entries, so a fully-staged or
    /// fully-unstaged change set doesn't leave an empty header behind.
    private func list(repositoryRoot: URL) -> some View {
        List {
            if !result.staged.isEmpty {
                Section("Staged") {
                    ForEach(result.staged) { status in
                        ChangedFileRow(status: status, staged: true, repositoryRoot: repositoryRoot, onOpenDiff: onOpenDiff)
                    }
                }
            }
            if !result.unstaged.isEmpty {
                Section("Unstaged") {
                    ForEach(result.unstaged) { status in
                        ChangedFileRow(status: status, staged: false, repositoryRoot: repositoryRoot, onOpenDiff: onOpenDiff)
                    }
                }
            }
        }
        .listStyle(.sidebar)
    }

    /// Equatable key for `.task(id:)` so the read re-runs on a path *or* token change.
    private struct RefreshKey: Equatable {
        let rootPath: String
        let token: Int
    }
}

/// One row in the changed-files pane: a colored status glyph, the file name, and its directory in
/// dimmed secondary text so the same name in different folders is distinguishable in a narrow pane.
private struct ChangedFileRow: View {
    let status: GitFileStatus
    /// Whether this row is in the staged group. Selects which diff to open (staged vs working-tree),
    /// and keeps accessibility identifiers unique: a file changed in both halves renders one row per
    /// group with the same path, so the path alone would collide.
    let staged: Bool
    let repositoryRoot: URL
    let onOpenDiff: (DiffSource) -> Void

    var body: some View {
        HStack(spacing: 6) {
            badge
            VStack(alignment: .leading, spacing: 1) {
                Text(status.displayName)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if let detail = secondaryText {
                    Text(detail)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
            Spacer(minLength: 0)
        }
        // Dim rows that can't be opened (deleted files, untracked directories) so they don't look
        // like a click target that silently does nothing.
        .opacity(status.isOpenable ? 1 : 0.5)
        .contentShape(Rectangle())
        // Open this row's diff on single click. Skipped for entries with no openable file (deleted,
        // or an untracked directory).
        .onTapGesture {
            guard status.isOpenable else { return }
            onOpenDiff(DiffSource(status: status, staged: staged, repositoryRoot: repositoryRoot))
        }
        .help(helpText)
        .accessibilityIdentifier("changed-file-\(staged ? "staged" : "unstaged")-\(status.path)")
    }

    /// A fixed-width letter badge (M, A, D, R, C, T, ?, !) tinted by change kind — the compact,
    /// at-a-glance status convention familiar from other git UIs.
    private var badge: some View {
        Text(String(letter))
            .font(.system(.caption, design: .monospaced).weight(.bold))
            .foregroundStyle(color)
            .frame(width: 14)
    }

    private var letter: Character {
        switch status.kind {
        case .modified: return "M"
        case .added: return "A"
        case .deleted: return "D"
        case .renamed: return "R"
        case .copied: return "C"
        case .typeChanged: return "T"
        case .untracked: return "?"
        case .conflicted: return "!"
        }
    }

    private var color: Color {
        switch status.kind {
        case .modified, .typeChanged: return .orange
        case .added: return .green
        case .deleted, .conflicted: return .red
        case .renamed, .copied: return .blue
        case .untracked: return .secondary
        }
    }

    /// The dimmed second line beneath the name. For a rename/copy it's the source path (so the move
    /// is visible); otherwise the containing directory, or `nil` at the repo root.
    private var secondaryText: String? {
        if status.kind == .renamed || status.kind == .copied, let originalPath = status.originalPath {
            return "← \(originalPath)"
        }
        return status.directory
    }

    private var helpText: String {
        if let original = status.originalPath {
            return "\(original) → \(status.path)"
        }
        return status.path
    }
}
