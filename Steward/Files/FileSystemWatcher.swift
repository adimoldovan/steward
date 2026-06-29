import Combine
import Foundation

/// Watches a workspace root subtree and signals the file UI to refresh as files are
/// created, edited, or deleted underneath it (PLAN.md, "Live refresh": *a file-system
/// watcher … refreshes the tree as Claude creates/edits/deletes files, and reloads
/// `QLPreviewView` when the selected file changes on disk*). Without it the browser and
/// viewer go stale within seconds, which defeats the point of watching files Claude touches.
///
/// ### Why FSEvents, not a `DispatchSource` vnode monitor
/// A `DispatchSource` vnode source watches a single file descriptor and does **not** recurse:
/// covering a whole tree means one fd per directory, re-opened as the tree mutates — fragile
/// and heavy. FSEvents watches an entire subtree rooted at one path with a single stream,
/// which is exactly "watch the workspace root, refresh on any change beneath it". So this uses
/// `FSEventStreamCreate` with `FileEvents` (per-file granularity, so the viewer can tell
/// whether *its* file changed), `NoDefer` (fire the first event promptly), and `UseCFTypes`
/// (event paths arrive as a `CFArray` of `CFString`). A small coalescing `latency` collapses
/// the burst of events a single editor save produces into one batch.
///
/// ### Concurrency
/// FSEvents delivers on a private serial dispatch queue (a background thread), but the
/// consumers are SwiftUI views on the main actor. The C callback can't capture Swift context,
/// so the stream plumbing lives in a non-isolated `FSEventStreamWrapper` whose callback yields
/// the changed paths — a `Sendable` `[String]` — into an `AsyncStream`. This `@MainActor`
/// object consumes that stream in a `Task` and republishes on the main actor. Nothing
/// non-`Sendable` crosses an actor boundary.
///
/// ### Two channels, on purpose
/// The browser and the viewer need different delivery guarantees, so the watcher exposes two:
/// - `changeCount` (`@Published`): a coalescing-friendly token the browser rebuilds its tree on.
///   Rebuilding re-reads current disk state, so missing an intermediate value is harmless — only
///   *that a change happened* matters, never which.
/// - `fileChanges` (`PassthroughSubject`): one emission **per batch**, carrying that batch's
///   paths. The viewer reloads the open file's preview only when the batch names it, so it must
///   see *every* batch — a `@Published` snapshot would be coalesced by SwiftUI and could drop a
///   batch that touched the open file (e.g. the open file edited, then another file edited,
///   before the next render), leaving the preview stale. A subject isn't coalesced: `.onReceive`
///   fires for each batch.
@MainActor
final class FileSystemWatcher: ObservableObject {
    /// Bumped once per coalesced batch of changes beneath the root. The browser rebuilds its
    /// tree when this advances; an `Int` token (rather than the paths) keeps that trigger
    /// independent of *which* files changed, since any change can affect the listing.
    @Published private(set) var changeCount = 0

    /// One emission per change batch, carrying that batch's absolute, symlink-resolved paths. The
    /// viewer subscribes via `.onReceive` and reloads the open file's preview when a batch names
    /// it. Paths are resolved through `resolvingSymlinksInPath()` so a match holds even when
    /// FSEvents reports the canonical path (e.g. `/private/var/…`) for a root reached via a
    /// symlink (`/var/…`). Note this canonicalizes only *existing* leaves, so a freshly *deleted*
    /// file may not match — but deletion of the open file is handled by the viewer re-stat'ing to
    /// its empty state on the `changeCount` re-render, not by this path match, so that's fine.
    let fileChanges = PassthroughSubject<Set<String>, Never>()

    /// The FSEvents stream owner. Held for the watcher's lifetime; `deinit` invalidates it.
    private let wrapper: FSEventStreamWrapper?

    /// Drains the wrapper's change batches onto the main actor. Cancelled on deinit.
    private var task: Task<Void, Never>?

    /// Ends the `AsyncStream` the `task` consumes, so the drain loop finishes on teardown.
    private let continuation: AsyncStream<[String]>.Continuation

    /// Start watching `root` recursively. `latency` is FSEvents' coalescing window in seconds —
    /// the small delay over which a burst of file events is merged into one delivered batch.
    init(root: URL, latency: TimeInterval = 0.2) {
        let (stream, continuation) = AsyncStream<[String]>.makeStream()
        self.continuation = continuation
        // The wrapper's callback runs on a background queue; it only yields a `Sendable`
        // `[String]` into the (thread-safe) continuation, so no isolation is crossed here.
        self.wrapper = FSEventStreamWrapper(root: root, latency: latency) { paths in
            continuation.yield(paths)
        }

        // Created from a `@MainActor` init, so this `Task` is main-actor isolated: the loop body
        // (and `ingest`) run on the main actor, matching the `@Published` properties' isolation.
        self.task = Task { [weak self] in
            for await paths in stream {
                self?.ingest(paths)
            }
        }
    }

    deinit {
        // Invalidate the stream *while this watcher still holds its strong ref to `wrapper`*, so
        // the teardown runs here on the main thread, never re-entrantly on the delivery queue.
        // (An FSEvents callback transiently retains the wrapper; if teardown were deferred to the
        // wrapper's own `deinit`, that `deinit` could run on the delivery queue and its
        // queue-synchronized teardown would deadlock — see `FSEventStreamWrapper.invalidate`.)
        wrapper?.invalidate()
        // End the stream and drain loop.
        continuation.finish()
        task?.cancel()
    }

    /// Fold a delivered batch into the watcher's outputs, on the main actor: emit the batch's
    /// resolved paths to the viewer, and advance the browser's rebuild token.
    private func ingest(_ paths: [String]) {
        let resolved = Set(paths.map { URL(fileURLWithPath: $0).resolvingSymlinksInPath().path })
        changeCount += 1
        fileChanges.send(resolved)
    }
}

/// Owns a raw `FSEventStream` and bridges its C callback to a Swift closure. Deliberately
/// *not* `@MainActor`: the FSEvents callback fires on a private serial dispatch queue. The
/// `@unchecked Sendable` is sound because the mutable `stream` is only formed in `init` and
/// torn down once in `invalidate()` (which synchronizes on the delivery `queue`, so it can't
/// overlap a callback), and the callback only forwards `Sendable` `[String]` batches through
/// the `@Sendable onChange`. `FileSystemWatcher` is the only owner and drives teardown.
private final class FSEventStreamWrapper: @unchecked Sendable {
    /// Called on the background queue with the changed paths for each coalesced batch.
    let onChange: @Sendable ([String]) -> Void

    /// The live stream, or `nil` if creation failed (then the watcher is simply inert). A `var`
    /// only because the stream is created using `self` (via the callback `info` pointer), so it
    /// can't be formed before `self` is fully initialized; it's assigned exactly once below.
    private var stream: FSEventStreamRef?

    /// Serial queue FSEvents delivers on. Private so deliveries never contend with anything else.
    private let queue = DispatchQueue(label: "com.adimoldovan.Steward.FileSystemWatcher")

    init(root: URL, latency: TimeInterval, onChange: @escaping @Sendable ([String]) -> Void) {
        self.onChange = onChange
        self.stream = nil

        // `passUnretained`: the stream's `info` points back at this wrapper without retaining it.
        // Retaining instead (`passRetained` + a `release` callback) would form a cycle —
        // wrapper → stream → wrapper — that never deinits. The race this opens (a callback
        // dereferencing `info` while the wrapper deallocates) is closed by `invalidate()`, which
        // the owner calls before dropping the wrapper, synchronizing teardown with the delivery
        // queue so no callback overlaps it.
        var context = FSEventStreamContext(
            version: 0,
            info: Unmanaged.passUnretained(self).toOpaque(),
            retain: nil,
            release: nil,
            copyDescription: nil
        )

        let flags = UInt32(
            kFSEventStreamCreateFlagUseCFTypes
                | kFSEventStreamCreateFlagFileEvents
                | kFSEventStreamCreateFlagNoDefer
        )

        guard let created = FSEventStreamCreate(
            kCFAllocatorDefault,
            fileSystemWatcherCallback,
            &context,
            [root.path] as CFArray,
            FSEventStreamEventId(kFSEventStreamEventIdSinceNow),
            latency,
            flags
        ) else { return }

        FSEventStreamSetDispatchQueue(created, queue)
        // If the stream can't be started it would never deliver; tear it down so the watcher is
        // cleanly inert (stays `nil`) rather than holding a live-looking stream that's silently
        // dead.
        guard FSEventStreamStart(created) else {
            FSEventStreamInvalidate(created)
            FSEventStreamRelease(created)
            return
        }
        stream = created
    }

    /// Stop and release the stream, synchronizing teardown with the delivery queue.
    ///
    /// **Must be called by the owner (`FileSystemWatcher.deinit`) while the owner still holds its
    /// strong reference**, so this runs on the owner's (main) thread — never re-entrantly on
    /// `queue`. That ordering is what makes the `queue.sync` safe: the FSEvents callback briefly
    /// retains the wrapper (`takeUnretainedValue` hands back an owned reference held for the call),
    /// so if teardown were left to the wrapper's own `deinit` and a callback were in flight, that
    /// `deinit` could fire *on the delivery queue* when the callback's reference is the last one
    /// dropped — and `queue.sync` from the queue itself deadlocks. Driving teardown from the
    /// owner's deinit (refcount ≥ 1, off-queue) avoids that entirely.
    ///
    /// The `sync` block is serialized with callbacks: any in-flight callback finishes first, and
    /// `FSEventStreamInvalidate` guarantees no later one starts, so the unretained `info` pointer
    /// back to `self` is never dereferenced after this returns. Idempotent — `stream` is niled, so
    /// a second call (or the backstop `deinit`) is a no-op.
    func invalidate() {
        guard let stream else { return }
        self.stream = nil
        queue.sync {
            FSEventStreamStop(stream)
            FSEventStreamInvalidate(stream)
            FSEventStreamRelease(stream)
        }
    }

    deinit {
        // Backstop only: the owner calls `invalidate()` before dropping the wrapper, so `stream`
        // is already `nil` here in normal operation and this does nothing. It exists so a wrapper
        // dropped without an explicit `invalidate()` still releases its stream rather than leaking.
        guard let stream else { return }
        FSEventStreamStop(stream)
        FSEventStreamInvalidate(stream)
        FSEventStreamRelease(stream)
    }
}

/// FSEvents C trampoline. Recovers the wrapper from the unretained `info` pointer and forwards
/// the batch's paths. With `kFSEventStreamCreateFlagUseCFTypes`, `eventPaths` is a `CFArray` of
/// `CFString`, which bridges directly to `[String]`.
private func fileSystemWatcherCallback(
    _ streamRef: ConstFSEventStreamRef,
    _ info: UnsafeMutableRawPointer?,
    _ numEvents: Int,
    _ eventPaths: UnsafeMutableRawPointer,
    _ eventFlags: UnsafePointer<FSEventStreamEventFlags>,
    _ eventIds: UnsafePointer<FSEventStreamEventId>
) {
    guard let info else { return }
    let wrapper = Unmanaged<FSEventStreamWrapper>.fromOpaque(info).takeUnretainedValue()
    let paths = unsafeBitCast(eventPaths, to: CFArray.self) as? [String] ?? []
    wrapper.onChange(paths)
}
