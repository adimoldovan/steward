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
    var type: WorkspaceType
    /// Optional override for the command launched in the claude pane (defaults to
    /// `claude` at the call site). May be an absolute path if `claude` isn't on PATH.
    var claudeCommand: String?
    /// Optional external editor for the "open in…" bridges (M4).
    var editor: Editor?

    init(
        id: String = UUID().uuidString,
        name: String,
        path: String,
        type: WorkspaceType,
        claudeCommand: String? = nil,
        editor: Editor? = nil
    ) {
        self.id = id
        self.name = name
        self.path = path
        self.type = type
        self.claudeCommand = claudeCommand
        self.editor = editor
    }

    /// `path` with a leading `~` expanded — the form to hand to the shell/FileManager.
    /// PLAN.md, "Edge cases": expand `~` before any use.
    var expandedPath: String {
        (path as NSString).expandingTildeInPath
    }

    /// Build a workspace for a folder the user picked on disk via the sidebar "+" button
    /// (#18). The folder's last path component becomes the name and the path is stored
    /// home-relative (`~/…`) to match the hand-written config style — `expandedPath`
    /// reverses it. The id is a generated UUID (these aren't hand-authored slugs), and the
    /// type defaults to `.code` since that's the common case; it stays hand-editable after.
    static func forFolder(at url: URL, type: WorkspaceType = .code) -> Workspace {
        Workspace(
            name: url.lastPathComponent,
            path: (url.path as NSString).abbreviatingWithTildeInPath,
            type: type
        )
    }
}

/// What kind of project a workspace is. Drives the sidebar badge and, for `vault`, the
/// Obsidian bridge. Raw values are the strings written to the config file.
enum WorkspaceType: String, Codable, CaseIterable {
    case code
    case vault
    case docs
    case misc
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
