import Foundation

/// The sidebar "show only active workspaces" filter (f-102): given the ordered top-level workspaces,
/// a lookup of each one's worktrees, and a predicate for whether a workspace id is *active*, returns
/// the roots that should stay visible — each paired with the worktrees to show beneath it.
///
/// The rule the toggle promises: a top-level workspace is shown when it is itself active **or** any of
/// its worktrees is active (so an active worktree never loses the parent row that anchors it in the
/// tree), and under a shown root only its *active* worktrees appear. "Active" is supplied by the
/// caller — the sidebar passes `running ∪ needs-attention` — so this stays a pure, testable transform
/// with no dependency on the session manager.
///
/// Passing `isActive: { _ in true }` yields every root with all of its worktrees, i.e. the unfiltered
/// sidebar, so the toggle's off state reuses this same path rather than a separate branch.
enum ActiveWorkspaceFilter {
    /// The visible roots, each with the worktrees to render under it, in the input order. A root is
    /// dropped only when neither it nor any of its worktrees is active.
    static func visible(
        roots: [Workspace],
        worktrees: (Workspace.ID) -> [Workspace],
        isActive: (Workspace.ID) -> Bool
    ) -> [(root: Workspace, worktrees: [Workspace])] {
        roots.compactMap { root in
            let activeWorktrees = worktrees(root.id).filter { isActive($0.id) }
            guard isActive(root.id) || !activeWorktrees.isEmpty else { return nil }
            return (root, activeWorktrees)
        }
    }
}
