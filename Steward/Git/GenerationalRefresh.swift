import Foundation

/// The "newest snapshot wins" refresh machinery shared by the sidebar detectors that recompute a whole
/// per-workspace map off the main thread (`GitRepositoryDetector`, `WorktreeBranchDetector`,
/// `WorktreePullRequestDetector`).
///
/// Each of those detectors fires refreshes concurrently and republishes its whole map from one snapshot,
/// so a slower older refresh could otherwise land last and clobber a newer result (dropping a just-added
/// workspace's badge). The guard is always the same: stamp each started refresh with a monotonic token,
/// run the compute off the main thread, and — back on the main actor — apply it only if no newer refresh
/// has started since. This holds that generation bookkeeping in one place and injects the per-detector
/// `compute`/`apply`, the way `AutoPullCoordinator` injects its pull, instead of copy-pasting the
/// detached-task + generation guard into each detector.
///
/// `WorktreeCIStatusDetector` deliberately does *not* use this: it gates landing reads *per worktree*
/// (not wholesale) and drives a poll timer, so its state machine is bespoke.
@MainActor
final class GenerationalRefresh {
    /// Monotonic token identifying the most recently *started* operation on this clock. Bumped by every
    /// `run` and every `tick`, so a landing result can tell whether it's still the latest.
    private var generation = 0

    /// Run a wholesale refresh: bump the clock, compute `value` off the main thread, and — if this is
    /// still the latest operation when it lands — hand the result to `apply` on the main actor. `apply`
    /// does the detector-specific publish (typically a no-op-skipping assignment to its `@Published` map).
    func run<Value: Sendable>(
        compute: @Sendable @escaping () async -> Value,
        apply: @MainActor @escaping (Value) -> Void
    ) {
        let token = tick()
        Task.detached(priority: .utility) {
            let value = await compute()
            await MainActor.run {
                guard self.isCurrent(token) else { return }
                apply(value)
            }
        }
    }

    /// Start an operation on this clock and return its token. For hand-rolled reads that must order
    /// against `run` on the same clock — e.g. `WorktreePullRequestDetector.recheck`, a targeted update
    /// that must be superseded by a later bulk refresh and vice versa. Gate the landing update on
    /// `isCurrent(token)`.
    func tick() -> Int {
        generation &+= 1
        return generation
    }

    /// Whether `token` is still the newest issued — i.e. no later `run`/`tick` has superseded it.
    func isCurrent(_ token: Int) -> Bool { token == generation }
}
