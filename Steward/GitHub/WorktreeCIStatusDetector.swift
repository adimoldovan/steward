import Foundation

/// Polls each worktree whose branch has an *open* PR (f-118, f-119) and publishes a plain
/// `[Workspace.ID: WorktreeCIPoll]` the worktree rows read to draw the colored CI dot after their
/// `PR #NNN` line *and* the fresher Merged/Closed badge — without shelling out to `gh` on the main thread
/// during layout.
///
/// Keyed off the PR **number** the discovery pass (`WorktreePullRequestDetector`) already found: this
/// poller does one `gh pr view <number>` per open-PR worktree, not a repo-wide `gh pr list`. Listing every
/// open PR's `statusCheckRollup` at once 504s on a large repo (hundreds of PRs) and wiped the dots off
/// *every* worktree there; a by-number view is small, fast, and cheaply carries the PR's `state` too, so
/// the same poll that updates the dot also flips the badge when a PR merges/closes under it.
///
/// The cadence adapts: 30s while any tracked run is in progress (catch completion promptly), 90s once
/// everything has settled (catch a newly-started run) — see `pollInterval`. The timer pauses while the app
/// is inactive, so an idle app runs no *periodic* `gh` reads. When a poll sees a PR has merged/closed it
/// drops that PR from the poll set (its badge snapshot is retained) so the timer stops hitting `gh` for a
/// settled PR — it only re-enters if a later discovery pass still reports it open, or the row's manual
/// "Check PR state" re-arms it.
@MainActor
final class WorktreeCIStatusDetector: ObservableObject {
    /// The latest poll per worktree id: its dot status and fresher PR (state). A missing id means "no
    /// open-PR poll for this worktree" (or not yet polled), so the row falls back to the discovered PR and
    /// shows no dot.
    @Published private(set) var pollByID: [Workspace.ID: WorktreeCIPoll] = [:]

    /// Monotonic token identifying the most recently *started* read, so a slow older `gh` read (or an
    /// in-flight periodic poll superseded by a manual recheck) can't land last and clobber a newer result.
    private var generation = 0

    /// The worktrees currently being polled — the open-PR set from the last `refresh`, minus any observed
    /// to have settled (merged/closed). The timer re-reads these without the view re-supplying inputs.
    /// Empty ⇒ nothing to poll.
    private var latestItems: [Item] = []

    /// Whether the app is foregrounded. While inactive the poll timer is cancelled so a backgrounded app
    /// makes no `gh` calls; toggled by the view from `controlActiveState`.
    private var isActive = true

    /// The running poll timer, or nil when idle (no open-PR worktrees) or paused (app inactive).
    private var pollTask: Task<Void, Never>?

    /// One open-PR worktree to poll by number: where to run `gh`, which alias, and the PR number to view.
    /// Internal (not private) so `buildItems`' "open PRs only" scoping is unit-testable.
    struct Item: Sendable {
        let id: Workspace.ID
        let repoPath: String
        let gh: String
        let number: Int
    }

    /// Recompute the open-PR worktrees to poll and (re)start or stop polling. `pullRequests` is the PR per
    /// worktree id (from `WorktreePullRequestDetector`) — only worktrees whose PR is **open** are polled,
    /// matching the f-118 scope. Reads immediately, then lets the timer take over. Retained snapshots for
    /// worktrees no longer in scope (removed, or no longer discovered open) are dropped so a stale dot/badge
    /// can't linger — discovery is authoritative on scope, so a re-opened PR re-enters here.
    func refresh(_ workspaces: [Workspace], pullRequests: [Workspace.ID: WorktreePullRequest]) {
        latestItems = Self.buildItems(workspaces, pullRequests: pullRequests)
        let ids = Set(latestItems.map(\.id))
        let pruned = pollByID.filter { ids.contains($0.key) }
        if pruned != pollByID { pollByID = pruned }
        performRead(latestItems)
        reschedulePolling()
    }

    /// Pause or resume the poll *timer* as the app leaves/returns to the foreground. On resume it reads
    /// once immediately (the app may have been away across a whole run) before the timer resumes; on pause
    /// it cancels the timer so no *periodic* `gh` reads run in the background.
    func setActive(_ active: Bool) {
        guard active != isActive else { return }
        isActive = active
        if active {
            if !latestItems.isEmpty { performRead(latestItems) }
            reschedulePolling()
        } else {
            pollTask?.cancel()
            pollTask = nil
        }
    }

    /// Manually re-check one worktree's PR now (the row's "Check PR state" override): poll its known PR
    /// `number` for state + actions, bypassing the periodic cadence. Re-arms periodic polling if the PR is
    /// open (e.g. re-opened after we'd stopped on a merge/close); a still-settled PR just refreshes its
    /// retained snapshot. Bumps `generation` so an in-flight periodic poll can't clobber this result.
    func recheck(_ worktree: Workspace, number: Int) async {
        generation &+= 1
        let token = generation
        let url = URL(fileURLWithPath: worktree.expandedPath, isDirectory: true)
        guard let poll = await WorktreeCIStatusReader.read(
            repoRoot: url, gh: worktree.resolvedGhCommand, number: number) else { return }
        // A refresh or a later recheck that started during our `await` has already superseded us — drop
        // this now-stale result rather than clobbering the newer one (and re-arming a PR it just settled).
        guard token == generation else { return }
        pollByID[worktree.id] = poll
        if poll.pullRequest.state == .open {
            if !latestItems.contains(where: { $0.id == worktree.id }) {
                latestItems.append(Item(
                    id: worktree.id, repoPath: worktree.expandedPath,
                    gh: worktree.resolvedGhCommand, number: number))
            }
        } else {
            latestItems.removeAll { $0.id == worktree.id }
        }
        reschedulePolling()
    }

    /// The open-PR worktrees to poll: those with a parent repo whose discovered PR is **open**. A
    /// merged/closed PR gets no dot (it shows a badge instead), and a parent-less top-level workspace isn't
    /// a worktree. Keyed by the PR number, so no branch is needed here — discovery already matched the
    /// branch to find that number. `nonisolated static` and pure, so it's unit-testable off the main actor.
    nonisolated static func buildItems(
        _ workspaces: [Workspace],
        pullRequests: [Workspace.ID: WorktreePullRequest]
    ) -> [Item] {
        workspaces.compactMap { worktree in
            guard worktree.parentID != nil,
                  let pr = pullRequests[worktree.id], pr.state == .open else { return nil }
            return Item(
                id: worktree.id, repoPath: worktree.expandedPath,
                gh: worktree.resolvedGhCommand, number: pr.number)
        }
    }

    /// Fold a freshly-`compute`d batch into the current poll state — the risky part of the state machine,
    /// factored out pure so stop-on-settle and snapshot retention are unit-testable without the detached
    /// task or the timer. Two rules:
    ///
    /// - **Stop on settle:** any PR the batch reports non-open (merged/closed under the poll) is dropped
    ///   from `items` (the poll set), so the timer stops hitting `gh` for it — but its snapshot stays in the
    ///   returned map, so its badge survives until discovery re-scopes.
    /// - **Merge, don't replace:** the batch is layered *over* the current map, so an item whose read failed
    ///   this tick (absent from `computed`) keeps its last-known poll instead of flickering the dot off, and
    ///   a retained settled snapshot survives ticks that no longer poll it.
    nonisolated static func applyPoll(
        computed: [Workspace.ID: WorktreeCIPoll],
        into pollByID: [Workspace.ID: WorktreeCIPoll],
        items: [Item]
    ) -> (pollByID: [Workspace.ID: WorktreeCIPoll], items: [Item]) {
        let settled = Set(computed.filter { $0.value.pullRequest.state != .open }.map(\.key))
        let remaining = settled.isEmpty ? items : items.filter { !settled.contains($0.id) }
        let merged = pollByID.merging(computed) { _, new in new }
        return (merged, remaining)
    }

    /// Read every item's PR off the main thread (one `gh pr view` per open-PR worktree, concurrently so a
    /// slow repo can't serialize the rest) and merge the results in, dropping a stale snapshot.
    private func performRead(_ items: [Item]) {
        generation &+= 1
        let token = generation
        Task.detached(priority: .utility) {
            let computed = await Self.compute(items)
            await MainActor.run {
                guard token == self.generation else { return }
                let next = Self.applyPoll(computed: computed, into: self.pollByID, items: self.latestItems)
                self.latestItems = next.items
                if next.pollByID != self.pollByID {
                    self.pollByID = next.pollByID
                    // The running-set just changed, which changes `pollInterval` (a newly-running run wants
                    // 30s, not 90s). Restart the timer so the *next* tick uses the fresh cadence.
                    self.reschedulePolling()
                }
            }
        }
    }

    /// One `gh pr view` per item, concurrent, folded into a `[Workspace.ID: WorktreeCIPoll]`. Static and
    /// isolation-free so it runs entirely off the main actor.
    private static func compute(_ items: [Item]) async -> [Workspace.ID: WorktreeCIPoll] {
        var computed: [Workspace.ID: WorktreeCIPoll] = [:]
        await withTaskGroup(of: (Workspace.ID, WorktreeCIPoll?).self) { group in
            for item in items {
                group.addTask {
                    let url = URL(fileURLWithPath: item.repoPath, isDirectory: true)
                    let poll = await WorktreeCIStatusReader.read(repoRoot: url, gh: item.gh, number: item.number)
                    return (item.id, poll)
                }
            }
            for await (id, poll) in group {
                if let poll { computed[id] = poll }
            }
        }
        return computed
    }

    /// (Re)start the poll timer, or stop it when there's nothing to poll or the app is inactive. The loop
    /// sleeps `pollInterval` then reads again; cancelled and replaced whenever the item set changes so a
    /// newly-idle app stops calling `gh`.
    private func reschedulePolling() {
        pollTask?.cancel()
        guard isActive, !latestItems.isEmpty else {
            pollTask = nil
            return
        }
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                let seconds = self?.pollInterval ?? 90
                try? await Task.sleep(for: .seconds(seconds))
                guard !Task.isCancelled, let self, self.isActive, !self.latestItems.isEmpty else { return }
                self.performRead(self.latestItems)
            }
        }
    }

    /// Poll faster (30s) while any tracked run is still in progress so a completion shows up promptly,
    /// slower (90s) once everything has settled — a settled PR only changes when a *new* run starts, which
    /// tolerates a longer wait and keeps `gh`/API pressure down.
    private var pollInterval: Double {
        pollByID.values.contains { $0.ciStatus == .running } ? 30 : 90
    }
}
