import Foundation
import os

/// App observability, kept small and always-on. Two things it records — both born of the
/// "entering a worktree lags typing" investigation (f-227), both worth keeping:
///   1. *Is the main thread stalling, and for how long?* — `MainThreadStallMonitor` pings the main
///      queue 20×/sec from a background timer and logs (at `warning`) any ping main took longer than
///      `thresholdMs` to run. That latency is the terminal's dropped-frame window: SwiftTerm draws on
///      main, so while main is unresponsive, keystrokes don't render.
///   2. *What overlaps a stall?* — `ProcessRunner` brackets every subprocess (git *and* gh/fizzy — the
///      one funnel) in a signpost interval and logs its start/end at `debug`, so the timeline shows how
///      many spawn at once and how long they run against each stall.
///
/// Read live in Console.app, or:
///   `/usr/bin/log stream --level debug --predicate 'subsystem == "com.steward.diag"' --style compact`
/// `debug`-level lines are dropped unless something is collecting them (`--level debug`), so the
/// per-spawn logging costs nothing in normal running; the stall `warning`s always show.
enum Diag {
    static let log = Logger(subsystem: "com.steward.diag", category: "perf")
    static let signposter = OSSignposter(subsystem: "com.steward.diag", category: "perf")
}

/// Samples main-thread responsiveness by dispatching a cheap block to the main queue on a fixed cadence
/// and measuring how late it runs. The timer fires on a `.userInteractive` background queue (peer to the
/// main thread) so a CPU-saturated app doesn't starve the *sampler* and under-report — the measured
/// lateness is purely main-queue latency from each fire instant.
/// `@unchecked Sendable`: the timer handler (background queue) hops to main before touching any state,
/// so `lastLoggedNs` is only ever read/written on the main thread and `timer` is set once from `start`.
final class MainThreadStallMonitor: @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.steward.diag.stall", qos: .userInteractive)
    private var timer: DispatchSourceTimer?
    private let thresholdMs: Double
    /// When the last stall was logged (main-thread uptime ns), so one hitch — which queues up ~10 pings
    /// that all run at once when main frees — logs a single line, not a burst. Touched only on main.
    private var lastLoggedNs: UInt64 = 0

    init(thresholdMs: Double = 60) { self.thresholdMs = thresholdMs }

    deinit { timer?.cancel() }

    func start() {
        timer?.cancel() // idempotent: never leave a prior source firing
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now(), repeating: .milliseconds(50))
        timer.setEventHandler { [weak self, thresholdMs] in
            let fired = DispatchTime.now()
            DispatchQueue.main.async {
                guard let self else { return }
                let now = DispatchTime.now().uptimeNanoseconds
                let ms = Double(now &- fired.uptimeNanoseconds) / 1_000_000
                // Coalesce the ping backlog one stall produces: skip if we already logged within a ping's
                // worth of time (the queued blocks all run in the same run-loop pass, so `now` barely moves).
                guard ms >= thresholdMs, now &- self.lastLoggedNs > 40_000_000 else { return }
                self.lastLoggedNs = now
                Diag.log.warning("MAIN STALL \(ms, format: .fixed(precision: 0), privacy: .public)ms")
            }
        }
        timer.resume()
        self.timer = timer
    }
}
