import Foundation

/// A counting semaphore for `async` code — an actor, so no thread ever blocks waiting for a slot (unlike
/// `DispatchSemaphore.wait`, which parks a thread and would defeat the point in a cooperative pool).
///
/// Used to cap how many external CLI spawns run at once (f-227): the sidebar's discovery detectors fan
/// out one `gh` process per worktree, and on the first scan after launch *every* worktree is due, so an
/// unbounded fan-out starts a login-interactive shell (~0.2s of CPU each) for every worktree
/// simultaneously — saturating the cores the main-thread terminal renderer needs, which shows up as
/// typing that freezes then flushes all at once. Bounding the count keeps a few cores free for the UI.
///
/// Fair (FIFO) and safe under the detectors' usage: those tasks run to completion (they're never
/// cancelled — a superseded refresh is dropped by result, not by cancellation), and the runner they gate
/// (`LoginShellCLI`) always returns, so every `acquire` is matched by a `release`.
actor AsyncSemaphore {
    /// Free slots right now; never negative. Starts at the cap and is handed to waiters as they release.
    private var available: Int

    /// Tasks parked waiting for a slot, resumed in arrival order as slots free.
    private var waiters: [CheckedContinuation<Void, Never>] = []

    init(_ count: Int) {
        precondition(count >= 1, "AsyncSemaphore needs at least one slot")
        available = count
    }

    /// Take a slot, suspending (without blocking a thread) until one is free.
    func acquire() async {
        if available > 0 {
            available -= 1
            return
        }
        await withCheckedContinuation { waiters.append($0) }
    }

    /// Return a slot: hand it straight to the longest-waiting task if any, else raise the free count.
    func release() {
        if waiters.isEmpty {
            available += 1
        } else {
            waiters.removeFirst().resume()
        }
    }

    /// Run `operation` while holding one slot, releasing it even if `operation` throws.
    func withSlot<T>(_ operation: () async throws -> T) async rethrows -> T {
        await acquire()
        defer { release() }
        return try await operation()
    }
}
