import Foundation

/// Resolves a workspace repo's GitHub web URL from its git `origin` remote, for the "open in browser"
/// convenience links in the issues and pull-requests pane headers (#63).
///
/// The issues/PRs *lists* come from `gh` (which discovers the repo itself), but a header link needs a
/// URL even when a list is empty, so it's resolved independently here from the local git remote — one
/// cheap `git remote get-url` with no network round-trip. `parse` is pure, so the SSH/HTTPS remote-form
/// handling is unit-tested without spawning git.
enum GitHubRemoteURL {
    /// The repo's web base URL (`https://host/owner/repo`) parsed from a git remote string, or nil when
    /// the string isn't a recognisable `owner/repo` remote. Handles the forms git prints — SCP-like SSH
    /// (`git@host:owner/repo.git`) and the URL schemes (`https://…`, `ssh://…`, `git://…`) — with the
    /// optional `user@`, a trailing `.git`, and a trailing slash all stripped. The host is kept as-is
    /// (not pinned to github.com) so a GitHub Enterprise host resolves too.
    static func parse(remote: String) -> URL? {
        let trimmed = remote.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        let host: Substring
        let rawPath: Substring
        if let scheme = trimmed.range(of: "://") {
            // URL form: strip the scheme, an optional `user@`, then split host from path at the first slash.
            var rest = trimmed[scheme.upperBound...]
            if let at = rest.firstIndex(of: "@") {
                rest = rest[rest.index(after: at)...]
            }
            guard let slash = rest.firstIndex(of: "/") else { return nil }
            var hostPart = rest[..<slash]
            // Drop an explicit `:port` (e.g. `ssh://git@host:22/…`): the output is always https, where an
            // ssh port is meaningless — keeping it would produce a bogus `https://host:22/…`.
            if let portColon = hostPart.firstIndex(of: ":") {
                hostPart = hostPart[..<portColon]
            }
            host = hostPart
            rawPath = rest[rest.index(after: slash)...]
        } else if let colon = trimmed.firstIndex(of: ":") {
            // SCP-like SSH form `[user@]host:owner/repo` — no scheme, host and path split on the colon.
            var hostPart = trimmed[..<colon]
            if let at = hostPart.firstIndex(of: "@") {
                hostPart = hostPart[hostPart.index(after: at)...]
            }
            host = hostPart
            rawPath = trimmed[trimmed.index(after: colon)...]
        } else {
            return nil
        }

        // Clean the path down to `owner/repo`: drop a leading slash, a trailing slash, then a `.git`.
        var path = String(rawPath)
        if path.hasPrefix("/") { path.removeFirst() }
        if path.hasSuffix("/") { path.removeLast() }
        if path.hasSuffix(".git") { path.removeLast(4) }

        let components = path.split(separator: "/", omittingEmptySubsequences: true)
        guard !host.isEmpty, components.count >= 2 else { return nil }
        let ownerRepo = components.prefix(2).joined(separator: "/")
        return URL(string: "https://\(host)/\(ownerRepo)")
    }

    /// The repo web URL for `workspaceRoot`, resolved from its `origin` remote, or nil when there's no
    /// origin (not a git repo, no origin remote) or it isn't a recognisable GitHub-style remote. Runs
    /// `git remote get-url origin` via `GitProcess` off the main thread.
    static func repoURL(workspaceRoot: URL) async -> URL? {
        guard let result = await GitProcess.run(["remote", "get-url", "origin"], in: workspaceRoot),
              result.status == 0,
              let output = String(data: result.stdout, encoding: .utf8) else {
            return nil
        }
        return parse(remote: output)
    }
}
