import Foundation

/// Polls each worktree whose branch has an *open* PR (f-118, f-119) and publishes a plain
/// `[Workspace.ID: WorktreeCIPoll]` the worktree rows read to draw the colored CI dot leading their
/// PR line *and* the fresher Merged/Closed badge — without shelling out to `gh` on the main thread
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

    /// When each worktree was last polled — the freshness clock for the immediate reads. `refresh` and
    /// `setActive` skip an immediate `gh pr view` for a worktree polled within `freshnessThreshold`, so a
    /// worktree add or a quick app-refocus doesn't re-poll every open-PR worktree (f-227). The periodic
    /// timer is deliberately *not* gated by this — its tick/sweep cadence is the throttle there.
    private var lastReadByID: [Workspace.ID: Date] = [:]

    /// The timer's base tick, the settled-sweep period, and the immediate-read freshness window — all from
    /// `StewardSettings`, injected so the cadence is configurable (and unit-testable).
    private let baseTick: Double
    private let settledSweepEveryTicks: Int
    private let freshnessThreshold: TimeInterval

    init(
        baseTick: Double = StewardSettings.default.ciPollBaseTickSeconds,
        settledSweepEveryTicks: Int = StewardSettings.default.ciSettledSweepEveryTicks,
        freshnessThreshold: TimeInterval = StewardSettings.default.worktreeScanFreshnessSeconds
    ) {
        self.baseTick = baseTick
        self.settledSweepEveryTicks = settledSweepEveryTicks
        self.freshnessThreshold = freshnessThreshold
    }

    /// The open-PR worktrees among `items` not polled within `freshnessThreshold` — the ones an immediate
    /// read should actually hit. Items polled recently keep their last poll (merge semantics in
    /// `applyPoll`), so a fresh refocus re-polls nothing.
    private func staleItems(among items: [Item], now: Date = Date()) -> [Item] {
        items.filter { now.timeIntervalSince(lastReadByID[$0.id] ?? .distantPast) >= freshnessThreshold }
    }

    /// What selects a GitHub *account* in this app's model, and so the unit a viewer login is cached per:
    /// the gh command (default `gh` → github.com, an alias like `ghe` → an enterprise host) plus the
    /// workspace's remote prefix, since a remote workspace runs `gh` inside its VM against that machine's
    /// own account (f-243) — the whole reason remote workspaces exist. Keying on the alias alone would let
    /// the Mac's login answer for the VM's PRs and mislabel whose they are.
    struct Host: Hashable, Sendable {
        let gh: String
        let remote: String?

        init(gh: String, remote: String?) {
            self.gh = gh
            self.remote = remote
        }

        init(_ workspace: Workspace) {
            self.init(gh: workspace.resolvedGhCommand, remote: workspace.resolvedRemoteCommand)
        }
    }

    /// The authenticated GitHub login per `Host` (f-198), used to spot *my* approving review on a PR.
    /// Resolved with one `gh api user` per host and reused across every poll — the login rarely changes, so
    /// caching it keeps the poll to the one `gh pr view` per PR it already made. Not invalidated (an account
    /// switch needs a relaunch); concurrent resolutions share one fetch via `loginTasks`, and a failed fetch
    /// isn't cached, so it's retried on the next refresh/poll.
    ///
    /// Published because the sidebar row reads it too (f-237): it hides a PR's author when that author is
    /// me, and must re-render once the cache resolves. `refresh` fills it for every host with a PR-carrying
    /// worktree — not just the polled *open*-PR ones — so a workspace whose PRs have all merged still
    /// resolves a login and doesn't end up naming me on every row.
    @Published private(set) var viewerLoginByHost: [Host: String] = [:]

    /// The in-flight `gh api user` per host, so concurrent resolutions share one fetch instead of racing two.
    /// Entries live only for the duration of a fetch; the resolved logins live in `viewerLoginByHost`.
    private var loginTasks: [Host: Task<String?, Never>] = [:]

    /// One open-PR worktree to poll by number: where to run `gh`, which account it reaches, and the PR
    /// number to view. Internal (not private) so `buildItems`' "open PRs only" scoping is unit-testable.
    struct Item: Sendable {
        let id: Workspace.ID
        let repoPath: String
        let host: Host
        let number: Int
    }

    /// Recompute the open-PR worktrees to poll and (re)start or stop polling. `pullRequests` is the PR per
    /// worktree id (from `WorktreePullRequestDetector`) — only worktrees whose PR is **open** are polled,
    /// matching the f-118 scope. Reads immediately, then lets the timer take over. Retained snapshots for
    /// worktrees no longer in scope (removed, or no longer discovered open) are dropped so a stale dot/badge
    /// can't linger — discovery is authoritative on scope, so a re-opened PR re-enters here.
    func refresh(_ workspaces: [Workspace], pullRequests: [Workspace.ID: WorktreePullRequest]) {
        latestItems = Self.buildItems(workspaces, pullRequests: pullRequests)
        primeViewerLogins(for: Self.loginHosts(workspaces, pullRequests: pullRequests))
        let ids = Set(latestItems.map(\.id))
        let pruned = pollByID.filter { ids.contains($0.key) }
        if pruned != pollByID { pollByID = pruned }
        appliedGeneration = appliedGeneration.filter { ids.contains($0.key) }
        lastReadByID = lastReadByID.filter { ids.contains($0.key) }
        // Read only the worktrees gone stale, not every open-PR worktree, so a worktree add doesn't re-poll
        // the rest (f-227). `pollTick` still resets: even a partial immediate read re-establishes the sweep
        // baseline, and the ones skipped were polled recently anyway.
        let stale = staleItems(among: latestItems)
        if !stale.isEmpty { performRead(stale) }
        pollTick = 0
        reschedulePolling()
    }

    /// Pause or resume the poll *timer* as the app leaves/returns to the foreground. On resume it reads
    /// once immediately (the app may have been away across a whole run) before the timer resumes; on pause
    /// it cancels the timer so no *periodic* `gh` reads run in the background.
    func setActive(_ active: Bool) {
        guard active != isActive else { return }
        isActive = active
        if active {
            // Re-poll only the worktrees gone stale since they were last read, so a quick app refocus
            // doesn't re-poll every open-PR worktree (f-227); a long absence ages them all past the window.
            let stale = staleItems(among: latestItems)
            if !stale.isEmpty { performRead(stale) }
            pollTick = 0 // resumed with a fresh read: restart the sweep clock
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
        let url = URL(fileURLWithPath: worktree.expandedPath, isDirectory: true)
        let host = Host(worktree)
        // Resolve the viewer login (cached) before stamping the generation, so a slow first `gh api user`
        // doesn't hold a token that a concurrent poll could then leapfrog under the staleness gate.
        let login = await viewerLogin(host: host, repoPath: worktree.expandedPath)
        generation &+= 1
        let token = generation
        guard let poll = await WorktreeCIStatusReader.read(
            repoRoot: url, gh: host.gh, remote: host.remote, number: number, viewerLogin: login)
        else { return }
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
                    id: worktree.id, repoPath: worktree.expandedPath, host: host, number: number))
            }
        } else {
            latestItems.removeAll { $0.id == worktree.id }
        }
        reschedulePolling()
    }

    /// The open-PR worktrees to poll: those with a parent repo whose discovered PR is **open**. A
    /// merged/closed PR gets no dot (it shows a badge instead), and a parent-less top-level workspace isn't
    /// a worktree. An archived worktree (#89) draws no row, so polling it burns a `gh pr view` every sweep
    /// for a dot nobody sees — excluded here as well as upstream in discovery (f-239), so the poll set is
    /// archive-free on its own rather than only as long as the PR map is. Keyed by the PR number, so no
    /// branch is needed here — discovery already matched the branch to find that number.
    /// `nonisolated static` and pure, so it's unit-testable off the main actor.
    nonisolated static func buildItems(
        _ workspaces: [Workspace],
        pullRequests: [Workspace.ID: WorktreePullRequest]
    ) -> [Item] {
        workspaces.compactMap { worktree in
            guard worktree.isLiveGitWorktree,
                  let pr = pullRequests[worktree.id], pr.state == .open else { return nil }
            return Item(
                id: worktree.id, repoPath: worktree.expandedPath,
                host: Host(worktree), number: pr.number)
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
    ///
    /// Stamps the read's `generation` at call time (so tokens order by call, keeping the per-worktree
    /// staleness gate correct), then resolves any unknown viewer logins (f-198) — a cached `gh api user` per
    /// `Host`, off-main — before handing the resolved logins to the detached read, so it can tell *my*
    /// approving review from anyone's.
    private func performRead(_ items: [Item]) {
        // Stamp the freshness clock at dispatch for everything this read covers — both the immediate reads
        // and the timer's due subset — so the next immediate read skips what was just polled. Safe at
        // dispatch (not landing) because the per-worktree staleness gate keeps a slow read from clobbering.
        let now = Date()
        for item in items { lastReadByID[item.id] = now }
        generation &+= 1
        let token = generation
        Task { [weak self] in
            guard let self else { return }
            let logins = await self.resolvedViewerLogins(
                for: Dictionary(
                    items.map { ($0.host, $0.repoPath) }, uniquingKeysWith: { first, _ in first }))
            self.startPoll(items, token: token, viewerLogins: logins)
        }
    }

    /// The detached poll itself: one `gh pr view` per item with the resolved viewer logins, folded in under
    /// the per-worktree staleness gate. Split from `performRead` so login resolution (main-actor cache) runs
    /// before the off-main read; the `token` was stamped by `performRead` at call time.
    private func startPoll(_ items: [Item], token: Int, viewerLogins: [Host: String]) {
        Task.detached(priority: .utility) {
            let computed = await Self.compute(items, viewerLogins: viewerLogins)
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
                if next.pollByID != self.pollByID {
                    Diag.log.debug("publish ci n=\(next.pollByID.count, privacy: .public)")
                    self.pollByID = next.pollByID
                }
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

    /// One `gh pr view` per item, concurrent, folded into a `[Workspace.ID: WorktreeCIPoll]`. Each read is
    /// passed the viewer login for its `Host` (f-198) so the poll can flag *my* approving review. Static
    /// and isolation-free so it runs entirely off the main actor.
    private static func compute(
        _ items: [Item], viewerLogins: [Host: String]
    ) async -> [Workspace.ID: WorktreeCIPoll] {
        var computed: [Workspace.ID: WorktreeCIPoll] = [:]
        await withTaskGroup(of: (Workspace.ID, WorktreeCIPoll?).self) { group in
            for item in items {
                group.addTask {
                    let url = URL(fileURLWithPath: item.repoPath, isDirectory: true)
                    let poll = await WorktreeCIStatusReader.read(
                        repoRoot: url, gh: item.host.gh, remote: item.host.remote,
                        number: item.number, viewerLogin: viewerLogins[item.host])
                    return (item.id, poll)
                }
            }
            for await (id, poll) in group {
                if let poll { computed[id] = poll }
            }
        }
        return computed
    }

    /// Resolve the authenticated login for each `Host` (f-198), keyed host → a repo path to run it in, and
    /// return the full login map. Taking hosts rather than poll items is what lets `refresh` prime the cache
    /// for hosts with no *open* PR to poll (f-237: the row hides my own login, and a workspace whose PRs have
    /// all merged would otherwise never resolve one). Hosts resolve one after another rather than
    /// concurrently — there is essentially always exactly one, and a second is a `gh api user` this app can
    /// afford to wait a beat for.
    @discardableResult
    private func resolvedViewerLogins(for hosts: [Host: String]) async -> [Host: String] {
        for (host, repoPath) in hosts { _ = await viewerLogin(host: host, repoPath: repoPath) }
        return viewerLoginByHost
    }

    /// Fire-and-forget cache prime for the sidebar's own use of the login (f-237), with no poll attached.
    /// Cheap when everything's cached: `viewerLogin` returns without touching `gh`.
    private func primeViewerLogins(for hosts: [Host: String]) {
        Task { [weak self] in await self?.resolvedViewerLogins(for: hosts) }
    }

    /// The `Host` → repo path map to resolve a viewer login for: one entry per distinct gh command/remote among
    /// worktrees that have a PR *in any state* (f-237), since the row hides the author of my own PR whether
    /// it's open, merged, or closed. Wider than `buildItems`, which is the open-PR *poll* set — a plain
    /// worktree (f-189) shares a non-git folder, so there's no repo to ask, but any PR state qualifies.
    ///
    /// Deliberately still on `isGitBackedWorktree` where `buildItems` moved to `isLiveGitWorktree` (f-239):
    /// this is gated on the worktree having a PR *in the map*, which no longer holds archived ids. The two
    /// can only disagree when a discovery `refresh` — or a `recheck` — is already in flight as the archive
    /// lands: it captured the pre-archive scope, and the sidebar's prune doesn't tick the refresher when
    /// the map held no entry to drop, so its `apply` can briefly re-insert an archived id. Harmless: the poll
    /// is blocked by `buildItems` regardless, and the archived worktree's directory is still on disk, so
    /// it's a perfectly good place to run `gh api user`. Nothing worth excluding, so nothing is.
    ///
    /// A host with an open-PR worktree resolves *in that worktree's* directory: the poll is about to run
    /// `gh pr view` there, so it's the path with the strongest evidence of still existing. A host whose PRs
    /// have all settled has no such candidate and takes the first one in order — if that directory was
    /// removed outside the app, its `gh api user` fails on every refresh and the host's authors stay hidden.
    /// That's the pre-f-237 row, not a wrong one, so it's left alone. Pure, so the scoping is unit-testable.
    nonisolated static func loginHosts(
        _ workspaces: [Workspace],
        pullRequests: [Workspace.ID: WorktreePullRequest]
    ) -> [Host: String] {
        let hosts = workspaces.compactMap { worktree -> (host: Host, path: String, isOpen: Bool)? in
            guard worktree.isGitBackedWorktree, let pr = pullRequests[worktree.id] else { return nil }
            return (Host(worktree), worktree.expandedPath, pr.state == .open)
        }
        // Open-PR entries first, then everything (the dedupe keeps the earliest per host), so a host with an
        // open PR resolves in that worktree's directory.
        let ordered = hosts.filter(\.isOpen) + hosts
        return Dictionary(ordered.map { ($0.host, $0.path) }, uniquingKeysWith: { first, _ in first })
    }

    /// One `Host`'s authenticated login (f-198), cached. Returns the cached value without a fetch when
    /// known, nil when the fetch fails — an unresolved host is *not* cached, so it's retried on a later
    /// refresh/poll rather than caching a wrong answer (its PRs read as not-approved and their author stays
    /// hidden meanwhile).
    ///
    /// Concurrent callers share one fetch: the cold path is hit by the sidebar's prime and the poll's own
    /// resolution back to back, so without `loginTasks` every cold refresh would spawn `gh api user` twice
    /// per host — the spawn burst f-227 exists to keep bounded. The map also collapses the repeated retries
    /// of a host that can't authenticate into one in-flight attempt at a time.
    private func viewerLogin(host: Host, repoPath: String) async -> String? {
        if let cached = viewerLoginByHost[host] { return cached }
        if let inFlight = loginTasks[host] { return await inFlight.value }
        // A `Task` (rather than a bare `await`) is what the dedup above joins on; detached at `.utility`
        // like the poll's own reads, so background `gh` work doesn't inherit the main actor's priority.
        let task = Task.detached(priority: .utility) {
            await GitHubViewerReader.read(
                repoRoot: URL(fileURLWithPath: repoPath, isDirectory: true),
                gh: host.gh, remote: host.remote)
        }
        loginTasks[host] = task
        let login = await task.value
        loginTasks[host] = nil
        // Only a resolved login is stored, and only here — the cache-hit return above means this runs on the
        // cold path alone. That matters because `viewerLoginByHost` is `@Published`: a write publishes whether
        // or not the value changed, and republishing a known login would rebuild the sidebar for nothing.
        if let login { viewerLoginByHost[host] = login }
        return login
    }

    /// (Re)start the poll timer, or stop it when there's nothing to poll or the app is inactive. The loop
    /// wakes every `baseTick` and polls only the `dueItems` for that tick — nothing on the idle
    /// ticks, so a wake with no running PR issues no `gh` calls. Cancelled and replaced whenever the item
    /// set changes so a newly-idle app stops calling `gh`. `pollTick` persists across restarts (it's reset
    /// only after a full read), so rebuilding the timer here doesn't lose sweep progress.
    private func reschedulePolling() {
        pollTask?.cancel()
        guard isActive, !latestItems.isEmpty else {
            pollTask = nil
            return
        }
        let baseTick = self.baseTick
        let sweepEvery = self.settledSweepEveryTicks
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(baseTick))
                guard !Task.isCancelled, let self, self.isActive, !self.latestItems.isEmpty else { return }
                self.pollTick += 1
                let due = Self.dueItems(
                    tick: self.pollTick, items: self.latestItems, pollByID: self.pollByID,
                    settledSweepEveryTicks: sweepEvery)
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
        pollByID: [Workspace.ID: WorktreeCIPoll],
        settledSweepEveryTicks: Int = StewardSettings.default.ciSettledSweepEveryTicks
    ) -> [Item] {
        // `max(1, …)` keeps the invariant local: `StewardSettings` already validates `>= 1`, but this is an
        // internal/testable entry point, so guard against a 0 that would trap the modulo.
        if tick % max(1, settledSweepEveryTicks) == 0 { return items }
        return items.filter { pollByID[$0.id]?.ciStatus == .running }
    }
}
