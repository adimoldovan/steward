import Foundation

/// A single project the user works in: a path plus how Steward should treat it.
///
/// Persisted to `~/.config/steward/workspaces.json` by `WorkspaceStore`. The JSON is
/// hand-editable (JSON5: `//` comments and trailing commas are allowed on load), so the
/// `Codable` keys here double as the file's schema — see PLAN.md, "Workspace config".
///
/// `id` is a stable identifier, not a row index: `TerminalSessionManager` will key the
/// retained terminal sessions by it (M2), so it must survive reorder and hand-edits.
struct Workspace: Identifiable, Codable, Hashable {
    /// Stable identifier. Hand-written files may use a readable slug (`"steward"`);
    /// app-created workspaces get a generated UUID string.
    let id: String
    var name: String
    /// Workspace root. May contain a leading `~`; read `expandedPath` before use.
    var path: String
    /// Optional override for the command launched in the claude pane (defaults to
    /// `claude` at the call site). May be an absolute path if `claude` isn't on PATH.
    var claudeCommand: String?
    /// Optional external editor for the "open in…" bridges (M4).
    var editor: Editor?
    /// The id of the workspace this one is a git worktree of, or nil for a top-level workspace
    /// (#55). A worktree is modeled as an ordinary `Workspace` rooted at the worktree path — it
    /// gets its own terminal/files session and git badge for free — nested under its parent in
    /// the sidebar. Absent in hand-written/older configs, so it decodes to nil (a top-level
    /// workspace) without a format migration.
    var parentID: String?

    /// The workspace's custom command buttons (#29): each a name + shell command the user can run
    /// in the shell pane with one click, always from the workspace root. Absent in hand-written or
    /// older configs, so it decodes to nil (no buttons) without a format migration. Read
    /// `commandList` for the nil-collapsed array.
    var commands: [WorkspaceCommand]?

    /// Whether the GitHub *issues* pane fetches and shows issues for this workspace (#94). Toggled from
    /// the per-workspace settings sheet. Absent in hand-written/older configs, so it decodes to nil,
    /// which reads as *on* — read `showsIssues` for the nil-collapsed value. Off means the pane isn't
    /// fetched at all: when both this and `pullRequestsEnabled` are off the whole GitHub pane is hidden;
    /// when only one is off both panes still show side by side, the off one displaying a "turned off"
    /// message instead of a list.
    var issuesEnabled: Bool?

    /// Whether the GitHub *pull-requests* pane fetches and shows PRs for this workspace (#94). Same
    /// semantics, defaulting, and interaction with `issuesEnabled` as above — read `showsPullRequests`.
    var pullRequestsEnabled: Bool?

    /// When this worktree was archived (#89), or nil when it's active. Archiving is an app-only soft
    /// delete: the worktree leaves the sidebar and moves to the archive modal, but nothing changes on
    /// disk (`git worktree remove` runs only on a later permanent delete). The timestamp doubles as
    /// the retention clock — an archived worktree is permanently deleted a week after this date. Only
    /// ever set on a worktree (a workspace with a `parentID`); nil for top-level workspaces. Absent in
    /// hand-written/older configs, so it decodes to nil (active) without a format migration.
    var archivedAt: Date?

    init(
        id: String = UUID().uuidString,
        name: String,
        path: String,
        claudeCommand: String? = nil,
        editor: Editor? = nil,
        parentID: String? = nil,
        commands: [WorkspaceCommand]? = nil,
        issuesEnabled: Bool? = nil,
        pullRequestsEnabled: Bool? = nil,
        archivedAt: Date? = nil
    ) {
        self.id = id
        self.name = name
        self.path = path
        self.claudeCommand = claudeCommand
        self.editor = editor
        self.parentID = parentID
        self.commands = commands
        self.issuesEnabled = issuesEnabled
        self.pullRequestsEnabled = pullRequestsEnabled
        self.archivedAt = archivedAt
    }

    /// Whether this worktree is archived (#89) — has an `archivedAt` timestamp. Archived worktrees are
    /// hidden from the sidebar (see `WorkspaceStore.worktrees(of:)`) and shown in the archive modal.
    var isArchived: Bool { archivedAt != nil }

    /// The custom commands as a plain array, treating an absent block as empty (#29) — the form the
    /// command bar iterates. Keeps every reader from re-spelling the `?? []` collapse.
    var commandList: [WorkspaceCommand] {
        commands ?? []
    }

    /// Whether the GitHub issues pane should fetch and show for this workspace (#94), collapsing the
    /// optional `issuesEnabled` to a plain Bool: an absent value (hand-written/older config, or a
    /// workspace that never touched the setting) reads as *on*. Keeps every reader from re-spelling the
    /// `?? true` default.
    var showsIssues: Bool { issuesEnabled ?? true }

    /// Whether the GitHub pull-requests pane should fetch and show for this workspace (#94). Same
    /// nil-collapses-to-on default as `showsIssues`.
    var showsPullRequests: Bool { pullRequestsEnabled ?? true }

    /// `path` with a leading `~` expanded — the form to hand to the shell/FileManager.
    /// PLAN.md, "Edge cases": expand `~` before any use.
    var expandedPath: String {
        (path as NSString).expandingTildeInPath
    }

    /// Whether the workspace folder is a git repository, used to drive the sidebar's git
    /// badge. Detection is deliberately a cheap `.git` existence check rather than shelling
    /// out to `git` (as `GitStatusReader` does): a `.git` entry is present for an ordinary
    /// clone (a directory) and for a linked worktree or submodule (a `gitdir:` pointer
    /// *file*), and `fileExists` is true for either.
    ///
    /// This performs a synchronous `stat`, so it isn't read live per render: `GitRepositoryDetector`
    /// calls it off the main thread at explicit refresh points and caches the result, keeping the
    /// filesystem I/O off the sidebar's layout path. Re-detected when the app returns to the
    /// foreground, so a folder that gets `git init`-ed later starts showing the badge without
    /// re-adding the workspace.
    var isGitRepository: Bool {
        FileManager.default.fileExists(
            atPath: (expandedPath as NSString).appendingPathComponent(".git"))
    }

    /// Build a workspace for a folder the user picked on disk via the sidebar "+" button
    /// (#18). The folder's last path component becomes the name and the path is stored
    /// home-relative (`~/…`) to match the hand-written config style — `expandedPath`
    /// reverses it. The id is a generated UUID (these aren't hand-authored slugs).
    static func forFolder(at url: URL) -> Workspace {
        Workspace(
            name: url.lastPathComponent,
            path: (url.path as NSString).abbreviatingWithTildeInPath
        )
    }

    /// Build the `Workspace` for a git worktree created under a parent repo (#55). The generated
    /// branch name doubles as the workspace name and the leaf folder name; the path is stored
    /// home-relative (`~/…`) like `forFolder`, and `parentID` links it to the repo it belongs to
    /// so the sidebar nests it there. The id is a fresh UUID — worktrees aren't hand-authored.
    ///
    /// The parent's custom commands (#29) are snapshotted into the new worktree (#86) so it starts
    /// with the same command buttons — a worktree of a repo almost always wants the same build/test
    /// shortcuts. It's a one-time copy: the worktree then owns its list and edits it independently,
    /// matching the per-workspace command model. Whatever the parent has is copied verbatim: `nil`
    /// (never had commands) stays `nil`, and a present-but-empty `[]` (added then all deleted, per
    /// `WorkspaceStore.setCommands`) copies as `[]` — both decode back to no buttons.
    static func forWorktree(
        name: String, at url: URL, parentID: String, commands: [WorkspaceCommand]? = nil
    ) -> Workspace {
        Workspace(
            name: name,
            path: (url.path as NSString).abbreviatingWithTildeInPath,
            parentID: parentID,
            commands: commands
        )
    }
}

/// One custom command a workspace exposes as a button (#29): a display `name` and the shell
/// `command` it runs. Stored inline in `workspaces.json` (`{ "name": "build", "command": "make" }`),
/// so the `Codable` keys double as the file's schema. Deliberately has no `id`: it's identified by
/// position in the workspace's array (which is all the button bar needs), keeping the hand-edited
/// config free of synthetic ids.
struct WorkspaceCommand: Codable, Hashable {
    /// The button's label.
    var name: String
    /// The shell command run in the shell pane when the button is clicked.
    var command: String
    /// Optional keyboard shortcut that runs the command in the shell pane without opening the palette
    /// (#90), stored as a hand-editable token string like `"cmd+shift+b"` (see `CommandShortcut`).
    /// Absent in hand-written or older configs, so it decodes to nil (no shortcut) without a format
    /// migration; an unparseable string is ignored, not an error. Read `parsedShortcut` for the
    /// resolved key equivalent + modifiers.
    var shortcut: String?

    init(name: String, command: String, shortcut: String? = nil) {
        self.name = name
        self.command = command
        self.shortcut = shortcut
    }
}

/// External editor a workspace opens in via the toolbar bridges (M4). `noEditor` (config
/// value `"none"`) means no external editor; the in-app QuickLook viewer is still
/// available.
///
/// The case is `noEditor`, not `none`, on purpose: `editor` is `Editor?`, and a case
/// literally named `none` would make `editor == .none` resolve to `Optional.none` (i.e.
/// `nil`) rather than this case — a silent wrong-branch bug. The raw value stays `"none"`
/// so the hand-edited config keeps reading naturally.
enum Editor: String, Codable, CaseIterable {
    case vscode
    case obsidian
    case textmate
    case noEditor = "none"
}

/// Top-level shape of `workspaces.json`: `{ "workspaces": [ … ] }`, plus an optional
/// global `idleEviction` policy block (#17). A wrapper object (rather than a bare array)
/// leaves room for top-level settings without a format migration.
struct WorkspaceFile: Codable {
    var workspaces: [Workspace]
    /// Optional global idle-eviction policy; absent → disabled. See `IdleEvictionConfig`.
    var idleEviction: IdleEvictionConfig?
}
