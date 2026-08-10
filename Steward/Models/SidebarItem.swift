import Foundation

/// One rendered sidebar row: a group header (f-249), a top-level workspace, or one of its worktrees
/// (#55). Flattening the tree into a single sequence of these — one row each — is what lets the sidebar
/// use a single `ForEach` with well-defined `onMove`/`onDelete`.
///
/// A model type rather than a nested view enum so `SidebarDrop` below — the part with the interesting
/// logic — can be unit-tested without a view, the way `ActiveWorkspaceFilter` and
/// `WorkspaceSidebarNavigation` already are.
enum SidebarItem: Identifiable {
    /// A collapsible group's header: its name, how many workspaces it holds, whether any of them (or
    /// their worktrees) needs attention (#33) — the signal a folded group would otherwise swallow, since
    /// the orange row carrying it isn't rendered — and the id of its first workspace, which is where the
    /// group's block *starts* and so what a drop above the group anchors to. The last two are carried on
    /// the header because a collapsed group renders no member rows to read them from.
    case group(name: String, count: Int, needsAttention: Bool, firstRootID: Workspace.ID)
    case workspace(Workspace)
    case worktree(Workspace)

    /// The row's id is its workspace id (worktrees are `Workspace`s too), so `List` selection and `.tag`
    /// line up with the ids the rest of the sidebar uses. A group header has no workspace, so it takes a
    /// prefixed synthetic id — it's never selectable, so it only has to be unique.
    var id: Workspace.ID {
        switch self {
        case .group(let name, _, _, _): return "steward.group:\(name)"
        case .workspace(let workspace), .worktree(let workspace): return workspace.id
        }
    }

    var isWorktree: Bool {
        if case .worktree = self { return true }
        return false
    }

    /// Whether this row is a group header — the rows that are neither selectable nor draggable, and
    /// which the keyboard workspace-stepping (f-160) skips over.
    var isGroupHeader: Bool {
        if case .group = self { return true }
        return false
    }

    /// What this row says about the group a drop landing next to it belongs to.
    enum DropGroup: Equatable {
        /// This row marks a group boundary: a drop next to it lands in `name` — nil meaning outside
        /// every group.
        case names(String?)
        /// This row says nothing: a worktree is drawn under its parent, so the parent answers instead.
        case silent
    }

    var dropGroup: DropGroup {
        switch self {
        case .group(let name, _, _, _): return .names(name)
        case .workspace(let workspace): return .names(workspace.resolvedGroup)
        case .worktree: return .silent
        }
    }

    /// The workspace a drop at or after this row should be inserted *before*, or nil when this row
    /// anchors nothing. A header resolves to its group's first member — so "before the group" and
    /// "before its first row" are the same position whether the group is expanded or folded shut — and a
    /// worktree to nothing, letting the scan read on to its parent's next sibling.
    var anchorRootID: Workspace.ID? {
        switch self {
        case .group(_, _, _, let firstRootID): return firstRootID
        case .workspace(let workspace): return workspace.id
        case .worktree: return nil
        }
    }
}

/// Turns a sidebar drag into the move the store applies (f-249).
///
/// `onMove` reports offsets into the *rendered* rows, which with groups no longer line up with ordinals
/// in the stored array — a group gathers members that may sit anywhere in the file, and a folded group
/// renders no member rows at all. So a drop is resolved to "these workspaces, before that one, in that
/// group" instead: the row above the insertion line decides the group (the folder behavior — dragging a
/// workspace onto a group's block joins it), and the first unmoved row at or after it decides the
/// position.
enum SidebarDrop {
    /// A resolved drop: the workspaces to move, the workspace to put them before (nil = last), and the
    /// group they land in (nil = ungrouped).
    struct Move: Equatable {
        let ids: [Workspace.ID]
        let before: Workspace.ID?
        let group: String?
    }

    /// The move `source` → `destination` describes over `rows`, or nil when there's nothing to apply:
    /// an out-of-range offset, a drag that touched a worktree or a group header (neither is draggable),
    /// or a drop back inside the dragged rows' own span. That last case matters beyond saving a write —
    /// a zero-distance drag must not quietly re-group the row from the group header above it. (A drop
    /// just *past* the dragged workspace's own worktree rows still resolves to a move; it reorders
    /// nothing, so it only costs a rewrite of an identical file.)
    static func resolve(rows: [SidebarItem], from source: IndexSet, to destination: Int) -> Move? {
        let offsets = source.sorted()
        guard let first = offsets.first, let last = offsets.last,
              first >= 0, last < rows.count,
              offsets.allSatisfy({ !rows[$0].isWorktree && !rows[$0].isGroupHeader })
        else { return nil }

        // A contiguous block dropped anywhere inside its own span (including the gap just after it)
        // ends up exactly where it was.
        if last - first == offsets.count - 1, destination >= first, destination <= last + 1 {
            return nil
        }

        let insertion = min(max(destination, 0), rows.count)
        // The nearest row *above* the insertion line that marks a group boundary. Nothing above at all
        // means the very top of the sidebar, which is outside every group.
        var group: String?
        for row in rows.prefix(insertion).reversed() {
            if case .names(let name) = row.dropGroup {
                group = name
                break
            }
        }

        let ids = offsets.map { rows[$0].id }
        let moved = Set(ids)
        let before = rows.dropFirst(insertion)
            .lazy
            .compactMap(\.anchorRootID)
            .first { !moved.contains($0) }
        return Move(ids: ids, before: before, group: group)
    }
}
