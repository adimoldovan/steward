import Foundation
import os

/// The visible state of a workspace's auto-pull (f-171), published by `AutoPullCoordinator` so the
/// sidebar can passively surface it next to the branch: `.inProgress` while a pull is running, and
/// `.failed` after a pull ran but git refused — carrying git's own message for the tooltip. A missing
/// entry means "nothing to show" (idle, or cleared by the next successful/skipped pull).
enum AutoPullStatus: Equatable {
    case inProgress
    case failed(message: String)
}

/// Drives the auto-pull-on-activate feature (f-103): when a workspace becomes active — the app
/// returning to the foreground, or the user selecting a different workspace — its current branch is
/// fast-forward-pulled from origin. `WorkspaceListView` calls `activate(_:)` from the same hooks that
/// already refresh git status on activation.
///
/// The actual pull is done off the main thread by `GitPullService`; this type is the policy layer:
///
/// - **Eligibility.** Only a workspace whose `autoPullsOnActivate` is on, that is a git repository and
///   isn't an archived worktree, is pulled. (`GitPullService` additionally skips a branch with no
///   upstream.)
/// - **Throttle.** At most one pull per workspace per `minInterval`, so tabbing between workspaces or
///   flicking focus in and out of the app doesn't hammer origin.
/// - **In-flight guard.** A workspace already pulling isn't pulled again until it finishes, so a slow
///   fetch can't stack.
///
/// Failures are deliberately not *alerted* (an alert on every window focus would be intolerable); they
/// still go to the log, and — since f-171 — a persistent failure is surfaced passively via `statusByID`
/// as a warning glyph next to the branch, cleared on the next successful pull. A successful pull moves
/// HEAD, which the `.git` `FileSystemWatcher` already notices — `onDidPull` additionally nudges the
/// branch detector so badges refresh promptly.
@MainActor
final class AutoPullCoordinator: ObservableObject {
    /// Per-workspace auto-pull state for the sidebar (f-171), keyed by id: `.inProgress` while a pull
    /// runs, `.failed` after one fails, and *no entry* once a pull succeeds or skips (nothing to show).
    /// The failure is passive — a glyph with the message in its tooltip — never an alert.
    @Published private(set) var statusByID: [Workspace.ID: AutoPullStatus] = [:]

    /// When each workspace was last auto-pulled, keyed by id — the throttle clock. A missing id reads
    /// as "never", so the first activation always pulls.
    private var lastPullByID: [Workspace.ID: Date] = [:]

    /// Workspaces with a pull in progress. Guards against a second activation stacking another pull on
    /// top of a slow one for the same workspace.
    private var inFlight: Set<Workspace.ID> = []

    /// Minimum time between auto-pulls of the same workspace. Activation fires often (every foreground
    /// return and selection change); this keeps a network fetch from running on each one.
    private let minInterval: TimeInterval

    /// Called on the main actor after a successful pull, so the caller can refresh derived UI (branch
    /// labels / behind badges) without waiting for the filesystem watcher to tick.
    var onDidPull: (() -> Void)?

    private let logger = Logger(subsystem: "com.adimoldovan.Steward", category: "autopull")

    /// The pull operation, injectable so the throttle / in-flight / eligibility policy can be unit
    /// tested without shelling out to real git. Defaults to the real `GitPullService.pull`.
    private let pull: (URL) async -> GitPullService.Outcome

    init(
        minInterval: TimeInterval = 60,
        pull: @escaping (URL) async -> GitPullService.Outcome = { await GitPullService.pull(in: $0) }
    ) {
        self.minInterval = minInterval
        self.pull = pull
    }

    /// Auto-pull `workspace` if it is eligible and not throttled. No-op for a nil workspace (nothing
    /// active), a workspace with the setting off, a remote workspace, a non-repo or archived worktree,
    /// one already pulling, or one pulled within `minInterval`. Stamps the throttle clock *before* the
    /// pull starts so a second activation while it runs is throttled even before the in-flight guard
    /// would catch it.
    func activate(_ workspace: Workspace?) {
        guard let workspace,
              workspace.autoPullsOnActivate,
              !workspace.isRemote,
              workspace.isGitRepository,
              !workspace.isArchived,
              !inFlight.contains(workspace.id) else { return }

        let now = Date()
        if now.timeIntervalSince(lastPullByID[workspace.id] ?? .distantPast) < minInterval { return }

        inFlight.insert(workspace.id)
        lastPullByID[workspace.id] = now
        let id = workspace.id
        let repo = URL(fileURLWithPath: workspace.expandedPath)
        let name = workspace.name
        statusByID[id] = .inProgress

        Task {
            let outcome = await pull(repo)
            inFlight.remove(id)
            switch outcome {
            case .pulled:
                statusByID[id] = nil
                onDidPull?()
            case .skipped:
                // Not an error (no upstream / detached HEAD): clear any prior in-progress or failure glyph.
                statusByID[id] = nil
            case .failed(let failure):
                statusByID[id] = .failed(message: failure.message)
                logger.warning("Auto-pull failed for \(name, privacy: .public): \(failure.message, privacy: .public)")
            }
        }
    }

    /// Drop throttle-clock entries for deleted workspaces: this map only ever grows (an entry is added per
    /// activation and never removed), so without this a deleted workspace's timestamp would linger forever.
    /// Called from `WorkspaceListView.pruneDetectors` — on any `store.workspaces` change, not just the
    /// delete sites — so the clock never outlives the workspaces it tracks. The sidebar's other per-workspace
    /// caches need the same treatment unless a refresh already rebuilds them from the live workspace list:
    /// the branch detector does, and `WorktreePullRequestDetector` (which since the stale-data fix keeps a
    /// PR through an unknown branch) has its own `prune` there too.
    func prune(keeping ids: Set<Workspace.ID>) {
        lastPullByID = lastPullByID.filter { ids.contains($0.key) }
        // Assign only on a real change: this now runs on every workspace edit, and `statusByID` is
        // `@Published`, so an unconditional write would publish on each reorder or rename.
        let nextStatus = statusByID.filter { ids.contains($0.key) }
        if nextStatus != statusByID { statusByID = nextStatus }
    }
}
