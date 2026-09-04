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
    /// Optional prefix that runs this workspace's terminal work on a remote machine — an OrbStack
    /// VM, e.g. `orb -m dev-vm` (remote workspaces). The claude pane prepends it to its command and
    /// the shell pane auto-types it, so everything that *executes* happens in the VM while the
    /// file-based panes keep reading the local `~/OrbStack` bridge `path`. Free-form shell text at
    /// the same trust level as `claudeCommand`. Absent in older configs → decodes to nil (a local
    /// workspace); read `resolvedRemoteCommand` for the nil/blank-collapsed value.
    var remoteCommand: String?
    /// Optional override for the CLI run in place of `gh` for this workspace's GitHub operations —
    /// issues (#34), pull requests (#76), and PR checkout (#82). Defaults to `gh`; set it to an alias
    /// like `ghe` for a repo on an enterprise GitHub instance the plain `gh` can't reach. Interpreted
    /// by the login-interactive shell `LoginShellCLI` runs, so a shell alias/function resolves — the
    /// same trust level as `claudeCommand` and `WorkspaceCommand.command` (free-form shell strings the
    /// user authors in their own config). Absent in older/hand-written configs → decodes to nil → reads
    /// as `gh`; read `resolvedGhCommand` for the nil/blank-collapsed value.
    var ghCommand: String?
    /// The id of the workspace this one is a git worktree of, or nil for a top-level workspace
    /// (#55). A worktree is modeled as an ordinary `Workspace` rooted at the worktree path — it
    /// gets its own terminal/files session and git badge for free — nested under its parent in
    /// the sidebar. Absent in hand-written/older configs, so it decodes to nil (a top-level
    /// workspace) without a format migration.
    var parentID: String?

    /// The collapsible sidebar group this workspace sits in (f-249), or nil for an ungrouped row. A
    /// free-form name shared by every member: there is no group *object* to keep in sync, so a group
    /// exists exactly as long as some workspace names it, and it disappears when the last one leaves.
    /// Only read on top-level workspaces — a worktree is drawn under its parent, which carries the
    /// group. Absent in hand-written/older configs, so it decodes to nil (ungrouped) without a format
    /// migration; read `resolvedGroup` for the trimmed, blank-collapsed value.
    var group: String?

    /// The workspace's custom command buttons (#29): each a name + shell command the user can run
    /// in the shell pane with one click, always from the workspace root. Absent in hand-written or
    /// older configs, so it decodes to nil (no buttons) without a format migration. Read
    /// `commandList` for the nil-collapsed array.
    var commands: [WorkspaceCommand]?

    /// Whether the GitHub *issues* pane fetches and shows issues for this workspace (#94). Toggled from
    /// the per-workspace settings sheet. Absent in hand-written/older configs, so it decodes to nil,
    /// which reads as *on* — read `showsIssues` for the nil-collapsed value. Off means the pane isn't
    /// fetched at all: when this is off *and* `showsPullRequests` is off (the PR filter is None) the whole
    /// GitHub pane is hidden; when only one is off the on pane fills the whole bottom row and the off one
    /// is hidden outright (#66).
    var issuesEnabled: Bool?

    /// Legacy on/off flag for the GitHub *pull-requests* pane (#94), superseded by the 3-way
    /// `pullRequestsFilter` (#99). Kept only so a config written before the filter existed still
    /// decodes: `false` (pane off) maps to `.noPullRequests` and everything else to `.mine` — see
    /// `resolvedPullRequestsFilter`. Never written anymore (`setWorkspaceSettings` clears it on any save),
    /// and `pullRequestsFilter`, when present, takes precedence.
    var pullRequestsEnabled: Bool?

    /// How the GitHub *pull-requests* pane filters what it fetches for this workspace (#99): `all`
    /// (every open PR on the repo), `mine` (only PRs I'm involved in — author/assignee/mentioned/
    /// review-requested, the noise-cutting default), or `noPullRequests` (the pane is hidden and
    /// nothing is fetched, like the old off state). Toggled from the per-workspace settings sheet.
    /// Absent in hand-written/older configs, so it decodes to nil — read `resolvedPullRequestsFilter`,
    /// which falls back to the legacy `pullRequestsEnabled` bool before defaulting to `.mine`.
    var pullRequestsFilter: PullRequestFilter?

    /// Which service backs the *issues* pane for this workspace (#95): GitHub issues (the default) or a
    /// Fizzy board. Absent in hand-written/older configs, so it decodes to nil, which reads as GitHub —
    /// read `resolvedIssueSource` for the nil-collapsed value. Only the issues pane switches; the
    /// pull-requests pane stays GitHub-only regardless. When `.fizzy`, the pane lists the cards on the
    /// board named by `fizzyBoardID` instead of the repo's GitHub issues. Still gated by `issuesEnabled`
    /// (off hides the pane whatever the source).
    var issueSource: IssueSource?

    /// The Fizzy board whose cards fill the issues pane when `issueSource` is `.fizzy` (#95) — the long
    /// board id slug (e.g. `03g8w4j236qfpaqrgv1esriwt`), as `fizzy board list` reports it and the
    /// settings sheet captures it. Ignored while the source is GitHub. Absent/empty means "no board
    /// configured": the Fizzy pane then shows a prompt to set one rather than shelling out. Read
    /// `fizzyBoard` for the trimmed, empty-collapsed value.
    var fizzyBoardID: String?

    /// When this worktree was archived (#89), or nil when it's active. Archiving is an app-only soft
    /// delete: the worktree leaves the sidebar and moves to the archive modal, but nothing changes on
    /// disk (`git worktree remove` runs only on a later permanent delete). The timestamp doubles as
    /// the retention clock — an archived worktree is permanently deleted a week after this date. Only
    /// ever set on a worktree (a workspace with a `parentID`); nil for top-level workspaces. Absent in
    /// hand-written/older configs, so it decodes to nil (active) without a format migration.
    var archivedAt: Date?

    /// Whether this workspace fast-forward-pulls its current branch from origin when it becomes the
    /// active workspace (f-103) — the app returning to the foreground, or the user selecting this
    /// workspace. Toggled from the per-workspace settings sheet. Absent in hand-written/older configs,
    /// so it decodes to nil, which reads as *on* — read `autoPullsOnActivate` for the nil-collapsed
    /// value. Only a branch that has a configured upstream is pulled, and only with `--ff-only`, so it
    /// never merges or touches a diverged/detached tree; failures are silent (see `GitPullService`).
    var autoPullOnActivate: Bool?

    /// The address the in-workspace browser (f-131) opens at for this workspace (f-138) — a local dev
    /// server is the common case. Set from the per-workspace settings sheet. Absent in hand-written/older
    /// configs, so it decodes to nil, which reads as `about:blank` (a blank page) — read
    /// `resolvedBrowserURL` for the nil/blank-collapsed value.
    var browserURL: String?

    /// True when this worktree isn't backed by a real `git worktree` (f-189) — a "plain" child of a
    /// non-git workspace, created only to give a second, independent terminal/files/browser session on
    /// the *same* folder (it shares the parent's `path`). It has no branch of its own and nothing on
    /// disk to create or remove, so the git machinery — `git worktree add`/`remove`, branch/PR/CI
    /// detection, the dirty-check before archiving — is skipped for it. Absent on every real git
    /// worktree and in older configs, so it decodes to nil, which reads as false via `isPlainWorktree`.
    var plainWorktree: Bool?

    /// A manual "what am I waiting on" marker the user sets on a worktree from its right-click menu
    /// (f-199) — waiting on the PR author's reply, waiting on CI, or deferred to work on later — shown
    /// as a small tinted glyph on the row. Unlike branch/PR/CI state (detected and cached off-model),
    /// this is set by hand and persisted, so it lives here alongside `archivedAt`. Only ever set on a
    /// worktree (a workspace with a `parentID`); the sidebar exposes the menu on worktree rows only.
    /// Absent in hand-written/older configs, and cleared by the menu's "Clear Status", so it decodes to
    /// nil (no status) without a format migration.
    var workStatus: WorkStatus?

    init(
        id: String = UUID().uuidString,
        name: String,
        path: String,
        claudeCommand: String? = nil,
        remoteCommand: String? = nil,
        ghCommand: String? = nil,
        parentID: String? = nil,
        group: String? = nil,
        commands: [WorkspaceCommand]? = nil,
        issuesEnabled: Bool? = nil,
        pullRequestsEnabled: Bool? = nil,
        pullRequestsFilter: PullRequestFilter? = nil,
        issueSource: IssueSource? = nil,
        fizzyBoardID: String? = nil,
        archivedAt: Date? = nil,
        autoPullOnActivate: Bool? = nil,
        browserURL: String? = nil,
        plainWorktree: Bool? = nil,
        workStatus: WorkStatus? = nil
    ) {
        self.id = id
        self.name = name
        self.path = path
        self.claudeCommand = claudeCommand
        self.remoteCommand = remoteCommand
        self.ghCommand = ghCommand
        self.parentID = parentID
        self.group = group
        self.commands = commands
        self.issuesEnabled = issuesEnabled
        self.pullRequestsEnabled = pullRequestsEnabled
        self.pullRequestsFilter = pullRequestsFilter
        self.issueSource = issueSource
        self.fizzyBoardID = fizzyBoardID
        self.archivedAt = archivedAt
        self.autoPullOnActivate = autoPullOnActivate
        self.browserURL = browserURL
        self.plainWorktree = plainWorktree
        self.workStatus = workStatus
    }

    /// Whether this worktree is archived (#89) — has an `archivedAt` timestamp. Archived worktrees are
    /// hidden from the sidebar (see `WorkspaceStore.worktrees(of:)`) and shown in the archive modal.
    var isArchived: Bool { archivedAt != nil }

    /// Whether this worktree is a "plain" (non-git) worktree (f-189), collapsing the optional
    /// `plainWorktree` flag: absent — a real git worktree, or any pre-f-189 config — reads as false.
    /// Callers gate every git operation (add/remove, branch/PR/CI detection, the archive dirty-check) on
    /// this so a plain worktree never shells out to `git` against the parent's folder it shares.
    var isPlainWorktree: Bool { plainWorktree ?? false }

    /// Whether this workspace is a worktree backed by a real `git worktree` on disk (f-189) — a child of
    /// a repo made via `git worktree add`, as opposed to a plain worktree that only shares its parent's
    /// folder. False for a top-level workspace (not a worktree) and for a plain worktree. The archive and
    /// permanent-delete paths gate their git operations on this: only a git-backed worktree runs the
    /// pre-archive dirty check or `git worktree remove`, so a plain worktree's shared parent folder is
    /// never touched by git. Kept here as a named seam so a test locks the disk-safety decision.
    var isGitBackedWorktree: Bool { parentID != nil && !isPlainWorktree }

    /// Whether this is a git-backed worktree the sidebar actually *draws* — i.e. not archived (f-239).
    /// The background detectors scope themselves on this rather than `isGitBackedWorktree`: an archived
    /// worktree stays in the store for its retention week, so branch/PR/CI detection would otherwise go
    /// on forking `git` and `gh` forever for a row that no longer exists on screen. Distinct from
    /// `isGitBackedWorktree`, which the archive and permanent-delete paths gate on and which must stay
    /// true *while* a worktree is archived — that's exactly when they run.
    var isLiveGitWorktree: Bool { isGitBackedWorktree && !isArchived }

    /// The custom commands as a plain array, treating an absent block as empty (#29) — the form the
    /// command bar iterates. Keeps every reader from re-spelling the `?? []` collapse.
    var commandList: [WorkspaceCommand] {
        commands ?? []
    }

    /// The CLI to run in place of `gh` for this workspace's GitHub operations, collapsing the optional
    /// `ghCommand` to a concrete command: trimmed of surrounding whitespace, and falling back to `gh`
    /// when unset or blank — so a field left empty (or holding only spaces) can't produce a malformed
    /// ` issue list` with no leading command. Keeps every reader from re-spelling the `?? "gh"` default.
    var resolvedGhCommand: String {
        guard let trimmed = ghCommand?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else { return "gh" }
        return trimmed
    }

    /// Whether the GitHub issues pane should fetch and show for this workspace (#94), collapsing the
    /// optional `issuesEnabled` to a plain Bool: an absent value (hand-written/older config, or a
    /// workspace that never touched the setting) reads as *on*. Keeps every reader from re-spelling the
    /// `?? true` default.
    var showsIssues: Bool { issuesEnabled ?? true }

    /// Whether this workspace auto-pulls from origin when it becomes active (f-103), collapsing the
    /// optional `autoPullOnActivate` to a plain Bool: an absent value (hand-written/older config, or a
    /// workspace that never touched the setting) reads as *on*. Keeps every reader from re-spelling the
    /// `?? true` default.
    var autoPullsOnActivate: Bool { autoPullOnActivate ?? true }

    /// The address the in-workspace browser opens at for this workspace (f-138), collapsing the optional
    /// `browserURL` to a concrete value: trimmed of surrounding whitespace, and falling back to
    /// `about:blank` when unset or blank — so a field left empty (or holding only spaces) opens a blank
    /// page rather than a malformed address. Keeps every reader from re-spelling the default.
    var resolvedBrowserURL: String {
        guard let trimmed = browserURL?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else { return "about:blank" }
        return trimmed
    }

    /// Whether the GitHub pull-requests pane should fetch and show for this workspace — true unless the
    /// filter resolves to `.noPullRequests` (#99). Layout code reads this to gate the pane's presence;
    /// the pane itself reads `resolvedPullRequestsFilter` to know whether to fetch all or only mine.
    var showsPullRequests: Bool { resolvedPullRequestsFilter != .noPullRequests }

    /// The pull-requests filter (#99), collapsing the optional `pullRequestsFilter` to a concrete value.
    /// When set it wins outright. When absent it falls back to the legacy `pullRequestsEnabled` bool
    /// (#94), which predates the filter: `false` (pane explicitly turned off) maps to `.noPullRequests`,
    /// and true/absent to `.mine` — the involvement-filtered list that was the only "on" behavior. So an
    /// untouched workspace, and any config written before this setting existed, reads as `.mine`.
    var resolvedPullRequestsFilter: PullRequestFilter {
        if let pullRequestsFilter { return pullRequestsFilter }
        return pullRequestsEnabled == false ? .noPullRequests : .mine
    }

    /// The service backing the issues pane (#95), collapsing the optional `issueSource` to a concrete
    /// value: an absent source (hand-written/older config, or a workspace that never touched the
    /// setting) reads as `.github`. Keeps every reader from re-spelling the `?? .github` default.
    var resolvedIssueSource: IssueSource { issueSource ?? .github }

    /// The configured Fizzy board id (#95), trimmed of surrounding whitespace and collapsed to nil when
    /// blank — so a board field left empty or holding only spaces reads the same as "no board set". The
    /// Fizzy issues pane keys its "configure a board" prompt off this being nil.
    var fizzyBoard: String? {
        let trimmed = fizzyBoardID?.trimmingCharacters(in: .whitespacesAndNewlines)
        return (trimmed?.isEmpty ?? true) ? nil : trimmed
    }

    /// This workspace's sidebar group (f-249), normalized — trimmed and collapsed to nil when unset or
    /// blank, so a name cleared to spaces reads the same as ungrouped rather than forming a group headed
    /// by "".
    var resolvedGroup: String? { Workspace.normalizedGroup(group) }

    /// A sidebar group name as it is matched and stored (f-249): interior newlines flattened to spaces,
    /// surrounding whitespace trimmed, and blank collapsed to nil (ungrouped).
    ///
    /// The newline flattening is what keeps a *hand-written* `"group": "a\nb"` from breaking the
    /// sidebar's newline-separated record of which groups are folded shut — a group whose name spans
    /// lines could otherwise never be collapsed, while collapsing it folded unrelated groups named `a`
    /// and `b`. Owned here rather than at the one UI that writes a name, since the config is the other
    /// writer.
    static func normalizedGroup(_ name: String?) -> String? {
        guard let name else { return nil }
        let flattened = name.split(whereSeparator: \.isNewline).joined(separator: " ")
        let trimmed = flattened.trimmingCharacters(in: .whitespaces)
        return trimmed.isEmpty ? nil : trimmed
    }

    /// The remote prefix (remote workspaces), trimmed and collapsed to nil when unset or blank —
    /// so a field cleared with spaces reads the same as "local workspace". Keeps every reader from
    /// re-spelling the trim.
    var resolvedRemoteCommand: String? {
        let trimmed = remoteCommand?.trimmingCharacters(in: .whitespacesAndNewlines)
        return (trimmed?.isEmpty ?? true) ? nil : trimmed
    }

    /// Whether this workspace runs its terminals on a remote machine. Gates auto-pull, which would
    /// otherwise run Mac-side git — with the Mac's credentials — against the personal repo over the
    /// bridge path, and plain worktrees (f-189), whose Claude session pinning a prefixed command drops.
    /// *Git* worktrees are allowed, behind the bridge check `WorktreeCoordinator` runs (f-244).
    var isRemote: Bool { resolvedRemoteCommand != nil }

    /// `path` with a leading `~` expanded — the form to hand to the shell/FileManager.
    /// PLAN.md, "Edge cases": expand `~` before any use.
    var expandedPath: String {
        (path as NSString).expandingTildeInPath
    }

    /// The form two expanded paths are compared in when the question is "is this the same folder?" —
    /// symlinks resolved, so a folder reached through a link doesn't read as a new one. That matters
    /// wherever a path Steward didn't write meets a stored one: git reports a worktree's *resolved*
    /// path (`/private/var/…`) and a folder pick can hand back either spelling, so a raw `==` yields a
    /// second row for a workspace that's already added.
    ///
    /// It touches the filesystem (one `resolvingSymlinksInPath` per call), so it belongs on
    /// user-initiated paths — a folder pick, a sheet load — not in a view body or a detector refresh.
    /// And it canonicalizes only *live* paths: the `/private` strip is conditional on the result
    /// existing, so two spellings of a directory that's gone can still differ.
    static func pathKey(_ expandedPath: String) -> String {
        URL(fileURLWithPath: expandedPath).resolvingSymlinksInPath().path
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
    ///
    /// The parent's `ghCommand` is snapshotted for the same reason, and more sharply: a worktree points
    /// at the *same* repo and remote as its parent, so an enterprise repo's worktree needs the same `gh`
    /// alias (e.g. `ghe`) or its GitHub issues/PRs panes can't reach the instance at all. Copied verbatim
    /// (nil stays nil → the default `gh`); the worktree then owns and can edit it like any other setting.
    static func forWorktree(
        name: String, at url: URL, parentID: String,
        commands: [WorkspaceCommand]? = nil, ghCommand: String? = nil,
        remoteCommand: String? = nil
    ) -> Workspace {
        Workspace(
            name: name,
            path: (url.path as NSString).abbreviatingWithTildeInPath,
            remoteCommand: remoteCommand,
            ghCommand: ghCommand,
            parentID: parentID,
            commands: commands
        )
    }

    /// Build the `Workspace` for a "plain" worktree of a non-git workspace (f-189). Unlike
    /// `forWorktree`, there's no `git worktree` on disk: the child *shares its parent's path*, so it's
    /// simply a second, independent terminal/files/browser session rooted at the same folder — for
    /// working on parallel things in one non-git project. `parentPath` is the parent's stored `path`
    /// (already home-relative), copied verbatim so both rows point at the same place — unless `subpath`
    /// (the sheet's Folder row) roots the child at a folder *inside* it, `projects/dashboard`, for a
    /// workspace whose projects live in sub-directories; the `plainWorktree` flag marks the child so
    /// every git code path is skipped for it. No `ghCommand` is copied — a
    /// non-git folder has no repo for GitHub operations — but the parent's command buttons (#29) and
    /// browser URL (f-138) are snapshotted so the new space starts with the same shortcuts and dev-server
    /// address (it's the same project); the child then owns and edits them independently like `forWorktree`.
    ///
    /// A plain worktree with no `subpath` shares its parent's cwd, and Claude keys its session store by
    /// cwd, so the claude pane can't rely on `--continue` (it would resume whichever sibling ran
    /// last). Isolation is handled out of band by `ClaudeSpaceStore` (a per-space live-session sidecar +
    /// a SessionStart hook, f-189), keyed by the workspace `id` — so no session identity is stored on
    /// the model itself.
    static func forPlainWorktree(
        name: String, parentPath: String, parentID: String, subpath: String = "",
        commands: [WorkspaceCommand]? = nil, browserURL: String? = nil
    ) -> Workspace {
        Workspace(
            name: name,
            path: subpath.isEmpty ? parentPath : parentPath + "/" + subpath,
            parentID: parentID,
            commands: commands,
            browserURL: browserURL,
            plainWorktree: true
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

/// Which service backs a workspace's issues pane (#95). `github` (the default) lists the repo's own
/// GitHub issues via `gh`; `fizzy` lists the cards on the workspace's configured Fizzy board
/// (`Workspace.fizzyBoardID`) via the `fizzy` CLI. The raw values are the lowercase config tokens
/// (`"github"` / `"fizzy"`), so the hand-edited `workspaces.json` reads naturally; `CaseIterable` feeds
/// the settings-sheet picker.
enum IssueSource: String, Codable, CaseIterable {
    case github
    case fizzy

    /// Human label for the settings picker — the raw values are lowercase config tokens, which read
    /// wrong as UI text ("github"). Kept here so the model owns the display name.
    var displayName: String {
        switch self {
        case .github: return "GitHub"
        case .fizzy: return "Fizzy"
        }
    }
}

/// How a workspace's pull-requests pane filters what it fetches (#99): `all` lists every open PR on the
/// repo; `mine` lists only the PRs I'm involved in (author/assignee/mentioned/review-requested), the
/// default that keeps busy repos from flooding the pane; `noPullRequests` (config value `"none"`) hides
/// the pane and skips the fetch entirely. The raw values are the lowercase config tokens
/// (`"all"`/`"mine"`/`"none"`), so the hand-edited `workspaces.json` reads naturally; `CaseIterable`
/// feeds the settings-sheet picker.
///
/// The disabled case is `noPullRequests`, not `none`, on purpose: `pullRequestsFilter` is
/// `PullRequestFilter?`, and a case named `none` would make `pullRequestsFilter == .none` resolve to
/// `Optional.none` (nil) rather than this case. The raw value stays `"none"` so the config token
/// matches the card's `all | mine | none`.
enum PullRequestFilter: String, Codable, CaseIterable {
    case all
    case mine
    case noPullRequests = "none"

    /// Human label for the settings picker — the raw values are lowercase config tokens, which read
    /// wrong as UI text. Kept here so the model owns the display name.
    var displayName: String {
        switch self {
        case .all: return "All"
        case .mine: return "Mine"
        case .noPullRequests: return "None"
        }
    }
}

/// A manual work-status a user pins to a worktree from its right-click menu (f-199): a reminder of what
/// that worktree is blocked on or parked for, set by hand rather than detected. `waitingForAuthorReply`
/// (blocked on the PR author responding), `waitingForCI` (blocked on checks finishing), `workOnItLater`
/// (parked, come back to it). Clearing the status is modelled as `nil` on `Workspace.workStatus`, not a
/// case here — the same `Optional.none` trap `PullRequestFilter` documents.
///
/// The raw values are lowercase config tokens (`"waiting-for-author-reply"` …), so the hand-edited
/// `workspaces.json` reads naturally; `CaseIterable` feeds the "Set Status" menu. `displayName` and
/// `systemImage` are the status's identity — both the menu item and the row glyph read them, so they live
/// on the model. The glyph's *tint* stays in the view (an exhaustive `switch`), matching how the PR badge
/// keeps `badgeLabel` on the enum but `badgeTint(for:)` in the row.
enum WorkStatus: String, Codable, CaseIterable {
    case waitingForAuthorReply = "waiting-for-author-reply"
    case waitingForCI = "waiting-for-ci"
    case workOnItLater = "work-on-it-later"

    /// Human label for the menu item and the row glyph's tooltip/VoiceOver — the raw values are config
    /// tokens, which read wrong as UI text.
    var displayName: String {
        switch self {
        case .waitingForAuthorReply: return "Waiting for Author Reply"
        case .waitingForCI: return "Waiting for CI"
        case .workOnItLater: return "Work on It Later"
        }
    }

    /// The SF Symbol shown both in the "Set Status" menu item and, once set, on the worktree row: a reply
    /// bubble for the author wait, gears for the CI wait, a clock for the parked-for-later status.
    var systemImage: String {
        switch self {
        case .waitingForAuthorReply: return "ellipsis.bubble"
        case .waitingForCI: return "gearshape.2"
        case .workOnItLater: return "clock"
        }
    }
}

/// Top-level shape of `workspaces.json`: `{ "workspaces": [ … ] }`, plus an optional
/// global `idleEviction` policy block (#17). A wrapper object (rather than a bare array)
/// leaves room for top-level settings without a format migration.
struct WorkspaceFile: Codable {
    var workspaces: [Workspace]
    /// Optional global idle-eviction policy; absent → disabled. See `IdleEvictionConfig`.
    var idleEviction: IdleEvictionConfig?
}
