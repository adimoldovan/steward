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
/// The timer runs a **fixed 30s base tick** and selects who to poll per tick (`dueItems`): a PR with a run
/// in progress is due every tick (catch completion promptly), while a settled-but-open PR is due only on a
/// full sweep every 10th tick (= 5 min, to catch a newly-started run). On the 9-of-10 ticks with nothing
/// running the timer wakes, finds nothing due, and issues *zero* `gh` calls — so a repo of settled PRs
/// costs one sweep every 5 min instead of every-PR-every-90s, and one busy PR no longer drags the rest into
/// fast polling. The timer pauses while the app is inactive, so an idle app runs no *periodic* `gh` reads.
/// When a poll sees a PR has merged/closed it drops that PR from the poll set (its badge snapshot is
/// retained) so the timer stops hitting `gh` for a settled PR — it only re-enters if a later discovery pass
/// still reports it open, or the row's manual "Check PR state" re-arms it.
@MainActor
final class WorktreeCIStatusDetector: ObservableObject {
    /// The latest poll per worktree id: its dot status and fresher PR (state). A missing id means "no
    /// open-PR poll for this worktree" (or not yet polled), so the row falls back to the discovered PR and
    /// shows no dot.
    @Published private(set) var pollByID: [Workspace.ID: WorktreeCIPoll] = [:]

    /// Monotonic token stamped on each *started* read. Landing reads are gated *per worktree* against
    /// `appliedGeneration`, so a slow older `gh` read (or an in-flight periodic poll superseded by a manual
    /// recheck) can't clobber a newer result for the same worktree — while a newer read that polled only a
    /// *different* worktree no longer discards this one wholesale (a per-tick sweep and a running-only tick
    /// touch different subsets now).
    private var generation = 0

    /// Per worktree, the `generation` of the newest read whose result was applied to it. A landing read
    /// updates a worktree only when its token beats this, which drops a stale per-worktree overwrite without
    /// dropping the rest of the batch (each id is gated on its own — see `freshEntries`).
    private var appliedGeneration: [Workspace.ID: Int] = [:]

    /// The worktrees currently being polled — the open-PR set from the last `refresh`, minus any observed
    /// to have settled (merged/closed). The timer re-reads these without the view re-supplying inputs.
    /// Empty ⇒ nothing to poll.
    private var latestItems: [Item] = []

    /// Whether the app is foregrounded. While inactive the poll timer is cancelled so a backgrounded app
    /// makes no `gh` calls; toggled by the view from `controlActiveState`.
    private var isActive = true

    /// The running poll timer, or nil when idle (no open-PR worktrees) or paused (app inactive).
    private var pollTask: Task<Void, Never>?

    /// The base-tick counter the timer selects `dueItems` by. Persists across timer restarts so a manual
    /// `recheck` (which only reads one worktree) can't defer the periodic full sweep by rebuilding the
    /// timer; reset to 0 only after a *full* read re-establishes the baseline (`refresh`, `setActive`).
    private var pollTick = 0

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
        appliedGeneration = appliedGeneration.filter { ids.contains($0.key) }
        performRead(latestItems)
        pollTick = 0 // full read above re-established the baseline: restart the sweep clock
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
            pollTick = 0 // resumed with a fresh full read: restart the sweep clock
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
        // Stamp this worktree so an older in-flight periodic read can't overwrite the recheck under the
        // per-worktree gate (`freshEntries`); a newer periodic read still supersedes it.
        appliedGeneration[worktree.id] = token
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
            guard worktree.parentID != nil, !worktree.isPlainWorktree,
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

    /// Read each given item's PR off the main thread (one `gh pr view` per worktree, concurrently so a slow
    /// repo can't serialize the rest) and merge the results in, dropping a stale snapshot. `items` is the
    /// due subset for this tick (or all items on an immediate full read); merged/closed PRs among them are
    /// dropped from the poll set by `applyPoll`.
    private func performRead(_ items: [Item]) {
        generation &+= 1
        let token = generation
        Task.detached(priority: .utility) {
            let computed = await Self.compute(items)
            await MainActor.run {
                // Gate per worktree, not wholesale: keep only the entries this read is still the newest for,
                // so a newer running-only tick that superseded *one* PR doesn't discard the rest of a slower
                // sweep still landing behind it.
                let gated = Self.freshEntries(
                    computed: computed, token: token, appliedGeneration: self.appliedGeneration)
                self.appliedGeneration = gated.appliedGeneration
                guard !gated.fresh.isEmpty else { return }
                let next = Self.applyPoll(computed: gated.fresh, into: self.pollByID, items: self.latestItems)
                self.latestItems = next.items
                if next.pollByID != self.pollByID { self.pollByID = next.pollByID }
            }
        }
    }

    /// Filter a landing read's batch to the worktrees it's still the newest for: an entry is kept only when
    /// its `token` beats the `generation` already applied to that worktree, and the accepted entries advance
    /// that per-worktree generation. This drops a stale per-worktree overwrite (a slow older read landing
    /// after a newer one) without discarding entries for *other* worktrees the newer read never touched.
    /// Pure, so the staleness gate is unit-testable off the main actor.
    nonisolated static func freshEntries(
        computed: [Workspace.ID: WorktreeCIPoll],
        token: Int,
        appliedGeneration: [Workspace.ID: Int]
    ) -> (fresh: [Workspace.ID: WorktreeCIPoll], appliedGeneration: [Workspace.ID: Int]) {
        var fresh: [Workspace.ID: WorktreeCIPoll] = [:]
        var applied = appliedGeneration
        for (id, poll) in computed where token > (appliedGeneration[id] ?? Int.min) {
            fresh[id] = poll
            applied[id] = token
        }
        return (fresh, applied)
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
    /// wakes every `baseTickSeconds` and polls only the `dueItems` for that tick — nothing on the idle
    /// ticks, so a wake with no running PR issues no `gh` calls. Cancelled and replaced whenever the item
    /// set changes so a newly-idle app stops calling `gh`. `pollTick` persists across restarts (it's reset
    /// only after a full read), so rebuilding the timer here doesn't lose sweep progress.
    private func reschedulePolling() {
        pollTask?.cancel()
        guard isActive, !latestItems.isEmpty else {
            pollTask = nil
            return
        }
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(Self.baseTickSeconds))
                guard !Task.isCancelled, let self, self.isActive, !self.latestItems.isEmpty else { return }
                self.pollTick += 1
                let due = Self.dueItems(tick: self.pollTick, items: self.latestItems, pollByID: self.pollByID)
                if !due.isEmpty { self.performRead(due) }
            }
        }
    }

    /// The items to poll on `tick` (1-based). A running PR is due every tick so its completion shows up
    /// within one base interval; a settled-but-open PR is due only on a full sweep every
    /// `settledSweepEveryTicks`th tick, since it only changes when a *new* run starts, which tolerates the
    /// longer wait and keeps `gh`/API pressure down. On a non-sweep tick with nothing running the result is
    /// empty, so the timer wakes but calls no `gh`. Pure, so the cadence is unit-testable off the main actor.
    nonisolated static func dueItems(
        tick: Int,
        items: [Item],
        pollByID: [Workspace.ID: WorktreeCIPoll]
    ) -> [Item] {
        if tick % settledSweepEveryTicks == 0 { return items }
        return items.filter { pollByID[$0.id]?.ciStatus == .running }
    }

    /// The fixed base tick: the timer wakes this often and decides per-PR who's due (`dueItems`).
    nonisolated static let baseTickSeconds: Double = 30

    /// A settled-but-open PR is re-polled once every this-many ticks (a full sweep). 10 × 30s = 5 min.
    nonisolated static let settledSweepEveryTicks = 10
}
