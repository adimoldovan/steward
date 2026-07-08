import Foundation

/// Polls the GitHub Actions CI status of each worktree whose branch has an *open* PR (f-118) and
/// publishes a plain `[Workspace.ID: WorktreeCIStatus]` the worktree rows read to draw a colored dot
/// after their `PR #NNN` line — without shelling out to `gh` on the main thread during layout.
///
/// Unlike `WorktreePullRequestDetector` (which deliberately never polls, since a PR is a rarely-changing
/// fact), CI status changes *while a run is in progress*, so this one runs a timer. The cadence adapts:
/// every 30s while any tracked run is in progress (catch completion promptly), 90s once everything has
/// settled (catch a newly-started run) — see `pollInterval`. Polling only covers repos that have at least
/// one open-PR worktree, and the timer pauses while the app is inactive, so an idle app runs no *periodic*
/// `gh` reads (a background branch/PR change can still trigger a single `refresh`-driven read, matching the
/// PR detector).
///
/// Matching mirrors the PR detector: a status belongs to a worktree when the PR's head branch equals the
/// worktree's checked-out branch, so `refresh` takes the branch map and the open-PR map that
/// `WorktreeBranchDetector`/`WorktreePullRequestDetector` already computed rather than re-reading them.
@MainActor
final class WorktreeCIStatusDetector: ObservableObject {
    /// The CI status per worktree id. A missing id means "no open-PR Actions checks on this worktree"
    /// (or not yet polled), so the row shows no dot.
    @Published private(set) var ciStatusByID: [Workspace.ID: WorktreeCIStatus] = [:]

    /// Monotonic token identifying the most recently *started* read, so a slow older `gh` read can't land
    /// last and clobber a newer result. Same guard as the other detectors.
    private var generation = 0

    /// The most recent set of repos-with-open-PR-worktrees to poll, captured by `refresh` so the timer
    /// can re-read without the view re-supplying inputs each tick. Empty ⇒ nothing to poll.
    private var latestGroups: [RepoGroup] = []

    /// Whether the app is foregrounded. While inactive the poll timer is cancelled so a backgrounded app
    /// makes no `gh` calls; toggled by the view from `controlActiveState`.
    private var isActive = true

    /// The running poll timer, or nil when idle (no open-PR worktrees) or paused (app inactive).
    private var pollTask: Task<Void, Never>?

    /// One repo's open-PR worktrees to resolve in a single `gh pr list`: where to run `gh`, which alias,
    /// and the (id, branch) pairs to match against the head branches it returns. Internal (not private)
    /// so `buildGroups`' "open PRs only" scoping is unit-testable.
    struct RepoGroup: Sendable {
        let repoPath: String
        let gh: String
        let items: [(id: Workspace.ID, branch: String)]
    }

    /// Recompute each open-PR worktree's CI status and (re)start or stop polling. `branches` is the live
    /// branch per worktree id (from `WorktreeBranchDetector`); `pullRequests` is the PR per worktree id
    /// (from `WorktreePullRequestDetector`) — only worktrees whose PR is **open** are polled, matching the
    /// f-118 scope. Reads immediately, then lets the timer take over.
    func refresh(
        _ workspaces: [Workspace],
        branches: [Workspace.ID: String],
        pullRequests: [Workspace.ID: WorktreePullRequest]
    ) {
        latestGroups = Self.buildGroups(workspaces, branches: branches, pullRequests: pullRequests)
        performRead(latestGroups)
        reschedulePolling()
    }

    /// Pause or resume the poll *timer* as the app leaves/returns to the foreground. On resume it reads
    /// once immediately (the app may have been away across a whole run) before the timer resumes; on pause
    /// it cancels the timer so no *periodic* `gh` reads run in the background.
    func setActive(_ active: Bool) {
        guard active != isActive else { return }
        isActive = active
        if active {
            if !latestGroups.isEmpty { performRead(latestGroups) }
            reschedulePolling()
        } else {
            pollTask?.cancel()
            pollTask = nil
        }
    }

    /// Group open-PR worktrees by parent repo, keeping one representative path and gh alias per repo.
    /// Only worktrees with a parent, a known branch, and an **open** PR are included — a merged/closed PR
    /// gets no dot, and a branch-less worktree has nothing to match. `nonisolated static` and pure, so
    /// it's unit-testable off the main actor.
    nonisolated static func buildGroups(
        _ workspaces: [Workspace],
        branches: [Workspace.ID: String],
        pullRequests: [Workspace.ID: WorktreePullRequest]
    ) -> [RepoGroup] {
        var repoByParent: [String: (path: String, gh: String)] = [:]
        var itemsByParent: [String: [(id: Workspace.ID, branch: String)]] = [:]
        for worktree in workspaces {
            guard let parentID = worktree.parentID,
                  let branch = branches[worktree.id],
                  pullRequests[worktree.id]?.state == .open else { continue }
            if repoByParent[parentID] == nil {
                repoByParent[parentID] = (worktree.expandedPath, worktree.resolvedGhCommand)
            }
            itemsByParent[parentID, default: []].append((worktree.id, branch))
        }
        return repoByParent.map { parentID, repo in
            RepoGroup(repoPath: repo.path, gh: repo.gh, items: itemsByParent[parentID] ?? [])
        }
    }

    /// Read every group's CI off the main thread (one `gh` per repo, concurrently so a slow repo can't
    /// serialize the rest) and republish, dropping a stale snapshot and skipping a no-op publish.
    private func performRead(_ groups: [RepoGroup]) {
        generation &+= 1
        let token = generation
        Task.detached(priority: .utility) {
            let computed = await Self.compute(groups)
            await MainActor.run {
                guard token == self.generation, computed != self.ciStatusByID else { return }
                self.ciStatusByID = computed
                // The running-set just changed, which changes `pollInterval` (e.g. a newly-running run
                // wants 30s, not 90s). Restart the timer so the *next* tick uses the fresh cadence —
                // without this, the first interval after a state change is computed from the stale map.
                self.reschedulePolling()
            }
        }
    }

    /// One `gh pr list` per repo, concurrent, folded into a `[Workspace.ID: WorktreeCIStatus]`. Static and
    /// isolation-free so it runs entirely off the main actor.
    private static func compute(_ groups: [RepoGroup]) async -> [Workspace.ID: WorktreeCIStatus] {
        var computed: [Workspace.ID: WorktreeCIStatus] = [:]
        await withTaskGroup(of: [Workspace.ID: WorktreeCIStatus].self) { group in
            for repo in groups {
                group.addTask {
                    let url = URL(fileURLWithPath: repo.repoPath, isDirectory: true)
                    let byHead = await WorktreeCIStatusReader.read(repoRoot: url, gh: repo.gh)
                    var mapped: [Workspace.ID: WorktreeCIStatus] = [:]
                    for item in repo.items {
                        if let status = byHead[item.branch] { mapped[item.id] = status }
                    }
                    return mapped
                }
            }
            for await mapped in group {
                computed.merge(mapped) { _, new in new }
            }
        }
        return computed
    }

    /// (Re)start the poll timer, or stop it when there's nothing to poll or the app is inactive. The loop
    /// sleeps `pollInterval` then reads again; cancelled and replaced whenever the group set changes so a
    /// newly-idle app stops calling `gh`.
    private func reschedulePolling() {
        pollTask?.cancel()
        guard isActive, !latestGroups.isEmpty else {
            pollTask = nil
            return
        }
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                let seconds = self?.pollInterval ?? 90
                try? await Task.sleep(for: .seconds(seconds))
                guard !Task.isCancelled, let self, self.isActive, !self.latestGroups.isEmpty else { return }
                self.performRead(self.latestGroups)
            }
        }
    }

    /// Poll faster (30s) while any tracked run is still in progress so a completion shows up promptly,
    /// slower (90s) once everything has settled — a settled PR only changes when a *new* run starts, which
    /// tolerates a longer wait and keeps `gh`/API pressure down.
    private var pollInterval: Double {
        ciStatusByID.values.contains(.running) ? 30 : 90
    }
}
