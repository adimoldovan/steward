import Foundation

/// The result of reading git status for a workspace: which repo (if any) it belongs to and its
/// changed files split into the two groups (#28).
/// The workspace's checked-out branch, read from the `git status --branch` header (#74). An enum
/// rather than an optional name so the UI can tell a genuinely detached HEAD apart from a branch it
/// simply couldn't read — otherwise a transient status failure would mislabel a normal branch as
/// detached.
enum GitBranchStatus: Equatable {
    /// On a named branch — the common case. Also covers an unborn branch (a fresh repo before its
    /// first commit), which still has a name.
    case named(String)
    /// A detached HEAD (checked out to a commit or tag): there's no current branch.
    case detached
    /// The branch is unknown: the workspace isn't a repository, or the status read failed. The pane
    /// shows no branch header in this case rather than guessing.
    case unknown
}

struct GitStatusResult: Equatable {
    /// The repository's top-level directory, or `nil` when the workspace isn't inside a git repo.
    /// Paths in `staged`/`unstaged` are relative to this, so the pane resolves files against it.
    let repositoryRoot: URL?

    /// The checked-out branch (#74), read for free from the status `--branch` header. `.unknown` when
    /// the workspace isn't a repository or the read failed; `.detached` for a detached HEAD.
    let branch: GitBranchStatus

    /// The number of un-pushed commits — how far the branch is ahead of its upstream (#81), read from
    /// the same `--branch` header. `0` when the branch is level, has no upstream, or is only behind —
    /// every case where the pane shows no un-pushed count.
    let aheadCount: Int

    /// The number of pullable commits — how far the branch is *behind* its upstream (#65), read from
    /// the same `--branch` header. `0` when the branch is level, has no upstream, or is only ahead.
    /// Only reflects remote commits recorded by a prior `git fetch` (run in the terminal/agent); a
    /// plain `git status` doesn't reach the network, so this stays `0` until something fetches.
    let behindCount: Int
    let staged: [GitFileStatus]
    let unstaged: [GitFileStatus]

    /// Set when the workspace *is* a repository (`repositoryRoot` is non-nil) but `git status` itself
    /// failed, so the change set is genuinely unknown rather than empty (#167). Distinct from an empty
    /// clean tree: without it the failure fallback (empty lists, non-nil root) would read as
    /// `isRepository && isEmpty` and the pane would show a green "working tree is clean" checkmark — a
    /// false all-clear on an error path. The pane checks this before `isEmpty` and shows a neutral
    /// "Status Unavailable" state instead.
    let statusUnreadable: Bool

    init(
        repositoryRoot: URL?, branch: GitBranchStatus, aheadCount: Int, behindCount: Int,
        staged: [GitFileStatus], unstaged: [GitFileStatus], statusUnreadable: Bool = false
    ) {
        self.repositoryRoot = repositoryRoot
        self.branch = branch
        self.aheadCount = aheadCount
        self.behindCount = behindCount
        self.staged = staged
        self.unstaged = unstaged
        self.statusUnreadable = statusUnreadable
    }

    /// Whether the workspace is inside a git repository at all. When false the pane shows an
    /// explanatory empty state rather than an empty list.
    var isRepository: Bool { repositoryRoot != nil }

    var isEmpty: Bool { staged.isEmpty && unstaged.isEmpty }

    /// The result for a directory that isn't inside any git repository.
    static let notARepository = GitStatusResult(repositoryRoot: nil, branch: .unknown, aheadCount: 0, behindCount: 0, staged: [], unstaged: [])
}

/// Runs `git` to read a workspace's status for the changed-files pane (#28).
///
/// Shells out to the system `git` via `GitProcess`. Two invocations: `rev-parse --show-toplevel` to
/// find the repo root (and detect "not a repo"), then
/// `status --porcelain=v1 -z --branch --untracked-files=all` parsed by `GitStatusParser` — the
/// `--branch` header also yields the current branch (#74) in the same read, and `--untracked-files=all`
/// lists moved-into-a-new-folder files individually rather than as one collapsed `?? dir/` row.
///
/// `git`'s output (notably `--show-toplevel`) is relative to the repository root, not the directory
/// it ran in, so the reader runs from the workspace root but resolves file URLs against the repo
/// root — correct even when the workspace is a subdirectory of a larger repo.
enum GitStatusReader {
    /// Read status for `workspaceRoot`. Pass `knownRepositoryRoot` to skip the `rev-parse` spawn when
    /// the caller already knows the repo root (#35): a workspace's repo root is constant for the
    /// view's lifetime, so the pane caches the first result and reuses it, leaving only `git status`
    /// to re-run on each refresh. Omit it (the default) to discover the root, which also detects
    /// "not a repository" — so a workspace that *isn't* a repo yet must keep passing `nil` to notice
    /// a later `git init`.
    static func read(workspaceRoot: URL, knownRepositoryRoot: URL? = nil) async -> GitStatusResult {
        let repositoryRoot: URL
        if let knownRepositoryRoot {
            repositoryRoot = knownRepositoryRoot
        } else {
            guard let top = await GitProcess.run(["rev-parse", "--show-toplevel"], in: workspaceRoot),
                  top.status == 0 else {
                // Non-zero (typically 128) means "not a git repository", as does a failure to launch.
                return .notARepository
            }
            let trimmed = String(decoding: top.stdout, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return .notARepository }
            repositoryRoot = URL(fileURLWithPath: trimmed, isDirectory: true)
        }

        // `--no-optional-locks` keeps this read-only poll from taking `.git/index.lock` to
        // opportunistically refresh the index. That matters because the pane re-runs on every
        // FSEvents batch: a plain `git status` can rewrite `.git/index`, which the workspace watcher
        // sees, bumping the change token and re-triggering this read — a feedback loop — and it would
        // contend with a concurrent git command in the terminal pane. GUI git tools poll this way.
        // `--branch` prepends a `## <branch>...` header record so the current branch (#74) comes back
        // in the same read — no extra git spawn on each FSEvents-driven refresh. `GitStatusParser`
        // extracts it and skips the header when parsing the file records.
        // `--untracked-files=all` lists every untracked file individually instead of git's default
        // `normal`, which collapses a wholly-untracked directory into a single `?? dir/` record. That
        // collapse is exactly what breaks a plain (non-`git mv`) move into a *new* folder: the sources
        // show as unstaged deletions but the whole destination folder shows as one dimmed,
        // unexpandable `?`-row the pane can't open or stage. Listing the files individually lets each
        // moved file be seen, opened, and staged (and once staged, git pairs the delete+add as a
        // rename). It respects `.gitignore`, so an ignored tree (e.g. `node_modules`) stays hidden.
        guard let status = await GitProcess.run(["--no-optional-locks", "status", "--porcelain=v1", "-z", "--branch", "--untracked-files=all"], in: workspaceRoot),
              status.status == 0 else {
            // A `status` failure has two causes. With a *cached* root (#35) the repo may have been
            // de-initialized since (`.git` removed) — the stale root would otherwise pin the pane
            // forever. So re-confirm by discovering the root afresh: if it's gone, this returns
            // `.notARepository`; if it's still a repo, the read recurses into the discovered-root case
            // below. With a *discovered* root we just confirmed the repo exists but couldn't read its
            // status, so flag the result `statusUnreadable` — the change set is genuinely unknown, not
            // empty. Reporting it as a clean repo here would show a false "working tree is clean"
            // checkmark on an error path (#167); the pane surfaces a neutral "Status Unavailable"
            // state instead.
            if knownRepositoryRoot != nil {
                return await read(workspaceRoot: workspaceRoot)
            }
            return GitStatusResult(repositoryRoot: repositoryRoot, branch: .unknown, aheadCount: 0, behindCount: 0, staged: [], unstaged: [], statusUnreadable: true)
        }
        // Parse the raw bytes (not a pre-decoded string) so a non-UTF-8 path can be flagged
        // per-record rather than silently mangled into an unopenable one (#36).
        let parsed = GitStatusParser.parse(porcelainZ: status.stdout)
        let branch = GitStatusParser.parseBranch(porcelainZ: status.stdout)
        let aheadCount = GitStatusParser.parseAheadCount(porcelainZ: status.stdout)
        let behindCount = GitStatusParser.parseBehindCount(porcelainZ: status.stdout)
        return GitStatusResult(repositoryRoot: repositoryRoot, branch: branch, aheadCount: aheadCount, behindCount: behindCount, staged: parsed.staged, unstaged: parsed.unstaged)
    }
}
