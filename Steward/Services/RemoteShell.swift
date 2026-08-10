import Foundation

/// Builds the command line that runs something on the far side of a remote workspace's prefix (e.g.
/// `orb -m dev-vm`). The one place that rule lives, shared by the terminal panes — which type the line
/// into a shell — `LoginShellCLI`, which runs `gh`/`fizzy` through it (f-243), and
/// `GitWorktreeService`'s bridge probe (f-244), which builds its own line from `script` because it runs
/// a shell script rather than a program. All of them reach the same VM the same way.
///
/// Lives here rather than on `TerminalController` (where it started) because that type is `@MainActor`
/// and the CLI runner isn't.
enum RemoteShell {
    /// Build the line that runs `command` for the workspace at `workspaceRoot` (a Mac-side, already
    /// expanded path) on the far side of `remote`.
    ///
    /// The `cd` has to happen *inside* the VM: `orb` ignores the caller's working directory — it lands
    /// in the VM user's home whatever the Mac-side cwd is, even when that cwd is the bridge path into
    /// the very same VM — so a bare `<remote> claude` would run the agent against the wrong tree, a bare
    /// `<remote>` would drop the shell pane in `$HOME`, and a bare `<remote> gh` would find no repo.
    ///
    /// A path that isn't an OrbStack bridge path has no VM-side counterpart to `cd` to, so the prefix
    /// goes on bare and the command lands in the VM user's `$HOME`. For a terminal pane that fails
    /// visibly — the prompt is plainly in the wrong place — rather than silently running somewhere
    /// unintended. For a CLI call (f-243) it means `gh` finds no repo there — the issues/PR panes read
    /// as unavailable, while a sidebar row quietly keeps whatever PR it last knew (a failed read is
    /// `.failed`, not "no PR"). Deliberate either way, since the alternative is going back to running
    /// it on the Mac under the identity a remote workspace exists to keep separate.
    static func command(_ command: String, remote: String, workspaceRoot: String) -> String {
        guard let vmRoot = vmWorkspaceRoot(forBridgePath: workspaceRoot) else {
            return "\(remote) \(command)"
        }
        return rooted(command, remote: remote, vmRoot: vmRoot)
    }

    /// `<remote> sh -c 'cd '\''<vmRoot>'\'' && exec <command>'`. The whole far-side script is one
    /// single-quoted word, so the Mac shell passes it through untouched; `exec` leaves the caller
    /// talking to the program rather than to a `sh` wrapping it.
    ///
    /// Pure and static so the two levels of quoting are unit-testable.
    static func rooted(_ command: String, remote: String, vmRoot: String) -> String {
        script("cd \(ShellQuoting.singleQuoted(vmRoot)) && exec \(command)", remote: remote)
    }

    /// `<remote> sh -c '<script>'` — the far side without the `cd`/`exec` `rooted` adds. For a caller
    /// that runs a *shell script* rather than a program: `exec` takes a command, so a script opening
    /// with a keyword (`if`, `for`) is a syntax error behind it, and a script working only on absolute
    /// paths has nowhere it needs to `cd` to. `GitWorktreeService`'s bridge probe (f-244) is both.
    static func script(_ script: String, remote: String) -> String {
        "\(remote) sh -c \(ShellQuoting.singleQuoted(script))"
    }

    /// Translate an OrbStack bridge path — `/Users/<user>/OrbStack/<machine>/<vmPath>` — to the
    /// path the same directory has *inside* the VM (`/<vmPath>`), or nil when `path` isn't a
    /// bridge path. Expects an already-expanded path (both `TerminalController.path` and
    /// `Workspace.expandedPath` are). Pure and static so the string surgery is unit-testable.
    static func vmWorkspaceRoot(forBridgePath path: String) -> String? {
        guard let components = bridgeComponents(of: path) else { return nil }
        return "/" + components.dropFirst(5).joined(separator: "/")
    }

    /// The bridge prefix itself — `/Users/<user>/OrbStack/<machine>` — or nil when `path` isn't a
    /// bridge path. That prefix is what has to resolve *inside* the VM, as a symlink to `/`, for a
    /// git worktree of a remote workspace to work (f-244): `git worktree add` runs Mac-side and
    /// records absolute paths in the worktree's `.git` and the repo's `.git/worktrees/<name>/gitdir`,
    /// so the VM's git reads Mac paths. Used to name the exact `ln -s` in the "set this up" message.
    static func bridgeRoot(forBridgePath path: String) -> String? {
        guard let components = bridgeComponents(of: path) else { return nil }
        return "/" + components[1...4].joined(separator: "/")
    }

    /// `path`'s components when it looks like an OrbStack bridge path —
    /// `["/", "Users", "<user>", "OrbStack", "<machine>", <vmPath components...>]` — else nil.
    private static func bridgeComponents(of path: String) -> [String]? {
        let components = (path as NSString).pathComponents
        guard components.count >= 5, components.first == "/",
            components[1] == "Users", components[3] == "OrbStack"
        else { return nil }
        return components
    }
}
