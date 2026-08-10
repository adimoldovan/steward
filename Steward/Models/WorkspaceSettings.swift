/// The per-workspace settings the settings sheet edits and commits together (#94, #95, f-103, f-138).
///
/// A plain value type carrying the fields `WorkspaceStore.setWorkspaceSettings` applies to a workspace,
/// so the sheet hands back one struct and the store writes it by name rather than matching a long
/// positional argument list at every call site. A new setting adds a field here instead of widening the
/// store method, its caller, and the sheet's `onSave` signature in lockstep.
///
/// Commands (f-105) are deliberately not part of this: the store applies them through a separate
/// `setCommands` write (with its own change check), so the sheet passes them alongside this struct.
struct WorkspaceSettings: Equatable {
    /// Whether the issues pane fetches and shows issues for this workspace (#94).
    var issuesEnabled: Bool
    /// How the pull-requests pane filters what it fetches (#99); `.noPullRequests` hides the pane.
    var pullRequestsFilter: PullRequestFilter
    /// Which service backs the issues pane (#95): GitHub issues or a Fizzy board.
    var issueSource: IssueSource
    /// The Fizzy board id when `issueSource` is `.fizzy` (#95); already trimmed, empty means "no board".
    var fizzyBoardID: String
    /// The CLI run in place of `gh` for this workspace; nil (blank field) reverts to the default `gh`.
    var ghCommand: String?
    /// Whether this workspace fast-forward-pulls from origin when it becomes active (f-103).
    var autoPullOnActivate: Bool
    /// The in-workspace browser's default URL (f-138); nil (blank field) reverts to `about:blank`.
    var browserURL: String?
    /// The remote prefix that runs this workspace's terminals in a VM (remote workspaces), e.g.
    /// `orb -m dev-vm`; nil (blank field) means a local workspace.
    var remoteCommand: String? = nil
}
