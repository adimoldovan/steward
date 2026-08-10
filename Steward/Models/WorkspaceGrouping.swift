import Foundation

/// The sidebar's workspace grouping (f-249): turns the ordered top-level workspaces into the sections
/// the sidebar draws — each named group as one collapsible block holding its members, and each
/// ungrouped workspace as a section of its own with no header.
///
/// A group takes the position of its *first* member and gathers every later member into it, so the
/// stored order still decides where a group sits while the group always draws as one contiguous block —
/// no reshuffling of `workspaces.json` needed when a workspace joins one. Ungrouped workspaces keep
/// their own place between groups.
///
/// Pure and order-preserving, like `ActiveWorkspaceFilter` (which runs first, so a filtered-out root
/// never reaches here): the sidebar's rows, its keyboard stepping, and its drag handler all build the
/// same list from this one transform.
enum WorkspaceGrouping {
    /// One section of the sidebar: a named group with its members, or — when `name` is nil — a single
    /// ungrouped workspace drawn without a header.
    struct Section: Equatable {
        let name: String?
        var roots: [Workspace]
    }

    /// The sections for `roots`, in display order. Membership is read from `Workspace.resolvedGroup`,
    /// so a blank or whitespace-only name counts as ungrouped.
    static func sections(roots: [Workspace]) -> [Section] {
        var sections: [Section] = []
        var indexByName: [String: Int] = [:]
        for root in roots {
            guard let name = root.resolvedGroup else {
                sections.append(Section(name: nil, roots: [root]))
                continue
            }
            if let index = indexByName[name] {
                sections[index].roots.append(root)
            } else {
                indexByName[name] = sections.count
                sections.append(Section(name: name, roots: [root]))
            }
        }
        return sections
    }

    /// The roots in display order — the sections flattened. What the drag handler reorders and what the
    /// store persists, so the stored order converges on what the sidebar shows.
    static func displayOrder(roots: [Workspace]) -> [Workspace] {
        sections(roots: roots).flatMap(\.roots)
    }

    /// The existing group names in display order — what the row's "Group" menu lists.
    static func names(roots: [Workspace]) -> [String] {
        sections(roots: roots).compactMap(\.name)
    }

    // MARK: - Collapsed state

    /// The sidebar records which groups are folded shut as a newline-separated list of names in
    /// `UserDefaults` — collapsed rather than expanded, so a group created later starts open. Names are
    /// single-line (`Workspace.normalizedGroup` flattens them), so the separator can't be part of one.

    /// The folded-shut groups decoded from `stored`, restricted to the groups that still `exist` — a
    /// name whose group is gone folds nothing. The sidebar writes this filtering back when the workspace
    /// list changes, so the name is also *forgotten*: a group later created under it starts open rather
    /// than folded shut by a state nothing on screen explains.
    static func collapsedNames(stored: String, existing: [String]) -> Set<String> {
        Set(stored.split(separator: "\n").map(String.init)).intersection(existing)
    }

    /// The record to store after folding `name` open or shut. Sorted, so the stored value is stable and
    /// readable by hand, and pruned by `collapsedNames` so stale entries don't accumulate.
    static func togglingCollapse(of name: String, stored: String, existing: [String]) -> String {
        var collapsed = collapsedNames(stored: stored, existing: existing)
        if !collapsed.insert(name).inserted { collapsed.remove(name) }
        return collapsed.sorted().joined(separator: "\n")
    }
}
