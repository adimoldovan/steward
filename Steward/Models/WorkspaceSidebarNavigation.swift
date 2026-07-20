import SwiftUI

/// Picks the workspace the ⌃⌘[ / ⌃⌘] "Previous/Next Workspace" commands move the sidebar selection
/// to (f-160). Before these, the sidebar had no keyboard route at all: its `List` type-select is
/// deliberately swallowed (`SidebarTypeSelect`, card-#100), so switching workspaces needed the mouse.
///
/// Works on the *rendered* row order — the flat `sidebarItems` sequence, each root immediately
/// followed by its worktrees — so stepping follows exactly what's on screen, including the narrowed
/// list when the "active only" filter (f-102) is on. One consequence worth knowing: with that filter
/// on, the selected-but-inactive workspace is only in the list *because* it's selected, so stepping
/// away drops its row — the opposite step won't come back to it.
enum WorkspaceSidebarNavigation {
    /// One step through the sidebar, and the menu item that drives it. The key/modifier table lives
    /// here rather than at the menu because `CommandShortcut` reads it too, to reserve these combos
    /// against user-defined command shortcuts — a menu key equivalent wins over a window's, so an
    /// unreserved clash would silently never fire.
    enum Direction: CaseIterable {
        /// Up the list — the *left* bracket, in the order the two keys sit on the keyboard.
        case previous
        /// Down the list — the right bracket.
        case next

        var menuTitle: String {
            switch self {
            case .previous: return "Previous Workspace"
            case .next: return "Next Workspace"
            }
        }

        /// Always a single character, as `CommandShortcut.display` (which renders these into the
        /// reserved set) assumes.
        var key: Character {
            switch self {
            case .previous: return "["
            case .next: return "]"
            }
        }

        /// ⌃⌘, shared by both. ⌘-based so a terminal program never sees the keystroke; ⌃ on top to
        /// stay clear of the bare-⌘ keys workspace commands may claim.
        var modifiers: EventModifiers { [.control, .command] }
    }

    /// The id to select when stepping `direction` from `selection` through `ids`, or nil when there's
    /// nowhere to go — an empty list, or a single row that's already selected (the caller disables the
    /// menu item on nil rather than offering a no-op).
    ///
    /// Wraps at both ends: past the last row lands on the first, before the first lands on the last.
    /// With the handful of workspaces this app holds, cycling is what "next" is expected to mean —
    /// the same as Xcode's and a browser's tab stepping.
    ///
    /// A nil selection, or one that no longer resolves to a row (a workspace archived or filtered out
    /// from under it), enters the list from the near end: `next` picks the first row, `previous` the
    /// last.
    static func neighbor(
        of selection: Workspace.ID?,
        in ids: [Workspace.ID],
        moving direction: Direction
    ) -> Workspace.ID? {
        guard !ids.isEmpty else { return nil }
        guard let selection, let index = ids.firstIndex(of: selection) else {
            return direction == .next ? ids.first : ids.last
        }
        guard ids.count > 1 else { return nil }
        let step = direction == .next ? 1 : ids.count - 1
        return ids[(index + step) % ids.count]
    }
}
