import Foundation

/// Per-"space" Claude session isolation for shared-cwd families (f-189).
///
/// A plain worktree shares its non-git parent's working directory, and Claude Code keys its session
/// transcript store by *working directory* — so several panes rooted at the same folder would, with the
/// default `claude --continue` ("resume the most recent session in this cwd"), cross-load each other's
/// conversations. This store gives each such pane its own resumable conversation *without* changing its
/// cwd (so file sharing and the project's `.claude/` stay perfect):
///
/// 1. Each **space** (a plain worktree, or the non-git parent it shares a folder with) is keyed by its
///    workspace `id` and gets a **sidecar file** — `<root>/<id>/live-session` — holding the id of the
///    Claude session that pane should resume.
/// 2. The claude pane launches pinned to that id: `--resume <id>` when its transcript exists, else
///    `--session-id <id>` to create it — never `--continue`. See `ClaudeSessionStore.resolveClaudeCommand`.
/// 3. A **SessionStart hook** — installed via `--settings <hook-settings.json>`, additive to the
///    project's own `.claude/settings.json` — writes the *live* session id back into the sidecar on every
///    session start (launch, `/clear`, in-pane `/resume`, compaction). So if the user changes the
///    conversation inside the pane, Steward learns the new id and resumes it next time; the pinned id
///    never goes stale.
///
/// The hook is a single inline `/bin/sh` pipeline (no separate script file — see `hookSettings`) that
/// reads the JSON hook payload on stdin, pulls `session_id`, and writes it to
/// `$HOME/.config/steward/claude-sessions/$STEWARD_SPACE_ID/live-session` — so one shared, path-free hook
/// config serves every pane, disambiguated by the `STEWARD_SPACE_ID` env var Steward sets on the launch
/// command. It no-ops when that var is unset (e.g. the user running `claude` by hand in the free shell pane).
///
/// Filesystem-only and dependency-injectable via `root`, so it's unit-testable against a temp directory.
struct ClaudeSpaceStore {
    /// Directory holding every space's sidecar plus the shared hook files. Default:
    /// `~/.config/steward/claude-sessions`, alongside `WorkspaceStore`'s config.
    let root: URL

    /// The default shared instance, rooted under `~/.config/steward`.
    static let shared = ClaudeSpaceStore()

    init(root: URL = ClaudeSpaceStore.defaultRoot) {
        self.root = root
    }

    static var defaultRoot: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".config/steward/claude-sessions", isDirectory: true)
    }

    // MARK: - Sidecars

    private func sidecarDir(for id: Workspace.ID) -> URL {
        root.appendingPathComponent(id, isDirectory: true)
    }

    private func liveSessionFile(for id: Workspace.ID) -> URL {
        sidecarDir(for: id).appendingPathComponent("live-session", isDirectory: false)
    }

    /// Whether `id` is a registered space — i.e. its sidecar exists, so its claude pane uses the pinned
    /// scheme rather than the default `--continue`. Seeded by `seedSpace`/`ensureSpace` at worktree
    /// creation (and parent adoption); removed by `removeSpace` on permanent delete.
    func hasSpace(_ id: Workspace.ID) -> Bool {
        FileManager.default.fileExists(atPath: liveSessionFile(for: id).path)
    }

    /// The session id this space should resume, or nil when the sidecar is missing/empty or holds a
    /// non-UUID value (Claude requires a valid UUID for `--resume`/`--session-id`).
    func liveSessionID(_ id: Workspace.ID) -> String? {
        guard let raw = try? String(contentsOf: liveSessionFile(for: id), encoding: .utf8) else {
            return nil
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return UUID(uuidString: trimmed) != nil ? trimmed : nil
    }

    /// Register `id` as a space, seeding its sidecar with `sessionID` (the id its pane should resume).
    /// Overwrites any existing value — used at creation (a plain worktree's fresh id) and parent adoption
    /// (the parent's current conversation id). Best-effort: a write failure just means the pane starts a
    /// fresh session next launch.
    @discardableResult
    func seedSpace(_ id: Workspace.ID, sessionID: String) -> Bool {
        let dir = sidecarDir(for: id)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        do {
            try sessionID.write(to: liveSessionFile(for: id), atomically: true, encoding: .utf8)
            return true
        } catch {
            return false
        }
    }

    /// Ensure `id` is a registered space, seeding it with `sessionID()` only if it isn't already — so a
    /// plain worktree always has a sidecar (belt-and-suspenders for one created before this existed, or
    /// hand-edited in) without clobbering a live id the hook has since recorded.
    func ensureSpace(_ id: Workspace.ID, sessionID: @autoclosure () -> String) {
        guard !hasSpace(id) else { return }
        seedSpace(id, sessionID: sessionID())
    }

    /// Drop `id`'s sidecar on permanent delete. Never touches the shared transcript store (those
    /// `<uuid>.jsonl` files live under `~/.claude/projects/<cwd>/` and may be shared history); only this
    /// space's own live-session pointer is removed.
    func removeSpace(_ id: Workspace.ID) {
        try? FileManager.default.removeItem(at: sidecarDir(for: id))
    }

    /// The launch inputs for `id`'s claude pane, or nil when `id` isn't a registered space (the caller
    /// then uses the default `--continue` path). Installs the hook files on demand so `settingsPath` is
    /// ready; a nil `settingsPath` (install failed) still yields a valid pinned launch, just without
    /// live-id tracking.
    func launch(for id: Workspace.ID) -> ClaudeSessionStore.SpaceLaunch? {
        guard hasSpace(id) else { return nil }
        return ClaudeSessionStore.SpaceLaunch(
            spaceID: id,
            liveSessionID: liveSessionID(id),
            settingsPath: installHook())
    }

    // MARK: - Hook installation

    private var settingsURL: URL {
        root.appendingPathComponent("hook-settings.json", isDirectory: false)
    }

    /// Write (idempotently) the `--settings` file that registers the recording hook and return its path
    /// for the launch command — or nil if the write fails, so the caller launches pinned but without the
    /// hook rather than passing `--settings <missing-file>` (which Claude would reject). The content is a
    /// fixed constant (`hookSettings`), so this just materializes it on disk at an absolute path
    /// `--settings` can reference; it rewrites only when the on-disk copy differs (e.g. a version bump).
    func installHook() -> String? {
        guard writeIfChanged(Self.hookSettings, to: settingsURL) else { return nil }
        return settingsURL.path
    }

    private func writeIfChanged(_ content: String, to url: URL) -> Bool {
        try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        if let existing = try? String(contentsOf: url, encoding: .utf8), existing == content {
            return true
        }
        return (try? content.write(to: url, atomically: true, encoding: .utf8)) != nil
    }

    /// The `--settings` JSON registering the SessionStart hook — a fixed, path-free constant.
    ///
    /// The hook is a single inline `/bin/sh` pipeline (Claude runs hook commands through a shell, so
    /// `$VAR`/pipes/`$(…)` all expand): read the SessionStart payload on stdin, extract the `session_id`
    /// UUID, and write it to this space's sidecar at
    /// `$HOME/.config/steward/claude-sessions/$STEWARD_SPACE_ID/live-session`. That path is the
    /// `$HOME`-relative form of `defaultRoot`, so the two must stay in sync — the shared instance (the
    /// only one whose panes actually run the hook) is rooted there. No-ops when `STEWARD_SPACE_ID` is
    /// unset (e.g. `claude` run by hand in the free shell pane). A raw string literal so its `\"` and
    /// `\\n` reach the file verbatim as the JSON escapes the shell needs.
    static let hookSettings = #"{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"[ -n \"$STEWARD_SPACE_ID\" ] || exit 0; d=\"$HOME/.config/steward/claude-sessions/$STEWARD_SPACE_ID\"; mkdir -p \"$d\"; sid=$(tr ',{}' '\\n\\n\\n' | grep session_id | grep -oE '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}' | head -1); [ -n \"$sid\" ] && printf %s \"$sid\" > \"$d/live-session\"; exit 0"}]}]}}"#
}
