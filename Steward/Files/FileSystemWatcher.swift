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
/// ### A pre-filter, then three signals
/// Before anything else, `ingest` drops paths under git's high-churn content stores
/// (`.git/objects/`, `.git/subtree-cache/`) — the bulk of what git rewrites during
/// commit/checkout/fetch. No consumer needs them: `git status`/diff track `.git/index`, `HEAD`, and
/// refs (which still flow), not the object store, and the tree never lists `.git`. This mirrors the
/// default `files.watcherExclude` in VS Code, and keeps a single `git gc` or `git fetch` from
/// firing thousands of no-op re-reads. Everything below sees the already-filtered batch.
///
/// ### Three signals, on purpose
/// Different consumers need different delivery guarantees and different scopes, so the watcher
/// exposes three:
/// - `changeCount` (`@Published`): a coalescing-friendly token that advances on **every** batch
///   (post-filter). The git-aware panes (`ChangedFilesView`, `DiffPane`) and the viewer's
///   deleted-file re-stat ride this: they *want* the `.git/` writes that survive the pre-filter
///   (staging rewrites `.git/index`, committing moves `HEAD`/refs), which is what refreshes
///   `git status` and the open diff with no git-specific watching of their own.
/// - `treeChangeCount` (`@Published`): like `changeCount`, but advances **only for batches that
///   touch a path the browser tree actually lists** — i.e. one not confined to an ignored
///   directory (`.git/`, `node_modules/`, `.build/` …). The file browser rebuilds its tree on
///   this. Splitting it out is Fizzy f-85: an AI agent's git/npm churn writes constantly under
///   ignored dirs the tree never shows, and each `changeCount` bump re-ran a synchronous,
///   main-thread `readdir` per expanded folder to rebuild an identical tree. Gating the rebuild on
///   `treeChangeCount` drops that waste while leaving the git panes (on `changeCount`) untouched.
///   Rebuilding re-reads current disk state, so missing an intermediate value is harmless — only
///   *that a listed change happened* matters, never which.
/// - `fileChanges` (`PassthroughSubject`): one emission **per batch**, carrying that batch's
///   paths. The viewer reloads the open file's preview only when the batch names it, so it must
///   see *every* batch — a `@Published` snapshot would be coalesced by SwiftUI and could drop a
///   batch that touched the open file (e.g. the open file edited, then another file edited,
///   before the next render), leaving the preview stale. A subject isn't coalesced: `.onReceive`
///   fires for each batch.
@MainActor
final class FileSystemWatcher: ObservableObject {
    /// Bumped once per coalesced batch of changes beneath the root — **every** batch that survives
    /// the `.git/objects`/`.git/subtree-cache` pre-filter (see the type's "pre-filter" note),
    /// including ones otherwise confined to tree-ignored dirs like the rest of `.git/`. The
    /// git-aware consumers advance off this: the changed-files pane re-reads `git status` and the
    /// diff view re-reads its diff, both of which legitimately change when git rewrites `.git/index`,
    /// `HEAD`, or refs (staging/committing). The viewer also uses it to re-stat a deleted active
    /// file. An `Int` token (rather than the paths) keeps the trigger independent of *which* files
    /// changed, since any surviving change can affect what those consumers show.
    @Published private(set) var changeCount = 0

    /// Bumped only for batches that touch a path the browser tree actually lists — one **not**
    /// confined to an ignored directory (`.git/`, `node_modules/`, `.build/` …). The file browser
    /// rebuilds its tree when this advances. Separated from `changeCount` (Fizzy f-85) so an AI
    /// agent's constant git/npm churn under ignored dirs — invisible to the tree — no longer re-runs
    /// the tree's synchronous, main-thread `readdir` per expanded folder. See the type's "Three
    /// signals" note.
    @Published private(set) var treeChangeCount = 0

    /// One emission per change batch, carrying that batch's absolute, symlink-resolved paths. The
    /// viewer subscribes via `.onReceive` and reloads the open file's preview when a batch names
    /// it. Paths are resolved through `resolvingSymlinksInPath()` so a match holds even when
    /// FSEvents reports the canonical path (e.g. `/private/var/…`) for a root reached via a
    /// symlink (`/var/…`). Note this canonicalizes only *existing* leaves, so a freshly *deleted*
    /// file may not match — but deletion of the open file is handled by the viewer re-stat'ing to
    /// its empty state on the `changeCount` re-render, not by this path match, so that's fine.
    let fileChanges = PassthroughSubject<Set<String>, Never>()

    /// Resolved (symlink-canonicalized) path of the watched root. Batch paths are resolved the same
    /// way in `ingest`, so a prefix match against this holds; used to look at only the components
    /// *beneath* the root when deciding whether a change is confined to an ignored directory.
    private let rootPath: String

    /// Directory names whose subtrees the browser tree never lists (`.git`, `node_modules`, …).
    /// Matched against `FileNode`'s own set so the watcher's "is this change visible in the tree?"
    /// decision stays aligned with what the tree actually filters out.
    private let ignoredNames: Set<String>

    /// The FSEvents stream owner. Held for the watcher's lifetime; `deinit` invalidates it.
    private let wrapper: FSEventStreamWrapper?

    /// Drains the wrapper's change batches onto the main actor. Cancelled on deinit.
    private var task: Task<Void, Never>?

    /// Ends the `AsyncStream` the `task` consumes, so the drain loop finishes on teardown.
    private let continuation: AsyncStream<[String]>.Continuation

    /// Start watching `root` recursively. `latency` is FSEvents' coalescing window in seconds —
    /// the small delay over which a burst of file events is merged into one delivered batch.
    /// `ignoredNames` is the set of directory names the browser tree hides; it defaults to the
    /// tree's own `FileNode.defaultIgnoredNames` so the tree-rebuild gate matches what's listed.
    init(
        root: URL,
        latency: TimeInterval = 0.2,
        ignoredNames: Set<String> = FileNode.defaultIgnoredNames
    ) {
        self.rootPath = root.resolvingSymlinksInPath().path
        self.ignoredNames = ignoredNames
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

    /// Fold a delivered batch into the watcher's outputs, on the main actor: drop git's high-churn
    /// object-store noise, emit the surviving resolved paths to the viewer, advance the every-batch
    /// `changeCount` (git panes, deletion re-stat), and advance the browser's `treeChangeCount` only
    /// when the batch touched a path the tree actually lists.
    private func ingest(_ paths: [String]) {
        // Resolve, then drop `.git/objects`/`.git/subtree-cache` churn (see `survivingPaths`). A
        // batch left empty is pure object-store noise, so skip it — no consumer wanted it.
        let resolved = Self.survivingPaths(from: paths, root: rootPath)
        guard !resolved.isEmpty else { return }
        changeCount += 1
        fileChanges.send(resolved)
        // Skip the browser's tree rebuild for batches confined to ignored dirs (an agent's git/npm
        // churn, Fizzy f-85): those paths are invisible to the tree, so re-running a synchronous,
        // main-thread `readdir` per expanded folder just to rebuild an identical tree is pure waste.
        // `changeCount` above still advanced, so the git panes and viewer — which do care about the
        // surviving `.git/` writes — are unaffected.
        if Self.batchAffectsTree(resolved, root: rootPath, ignoredNames: ignoredNames) {
            treeChangeCount += 1
        }
    }

    /// Resolve a delivered batch's raw paths to absolute, symlink-canonicalized form (as the viewer
    /// needs — see `fileChanges`) and drop git's high-churn object-store noise (`.git/objects`,
    /// `.git/subtree-cache`) — the paths no consumer needs, the bulk of what git rewrites during
    /// commit/checkout/fetch/gc, which change neither `git status`/diff (they track `.git/index`,
    /// `HEAD`, refs — all still delivered) nor the tree. Matches VS Code's default
    /// `files.watcherExclude`. Every signal is computed from this surviving set; an empty result
    /// means the whole batch was object-store churn. Pure and `nonisolated static` so the
    /// resolve-and-filter step is unit-testable without a live FSEvents stream.
    nonisolated static func survivingPaths(from paths: [String], root rootPath: String) -> Set<String> {
        Set(
            paths
                .map { URL(fileURLWithPath: $0).resolvingSymlinksInPath().path }
                .filter { !isHighChurnGitInternal($0, root: rootPath) }
        )
    }

    /// The git-internal subdirectories whose churn no consumer needs: the content-addressed object
    /// store and the subtree-merge cache, both rewritten in bulk during commit/checkout/fetch/gc.
    /// Named to match the components right under a `.git`, mirroring VS Code's default
    /// `files.watcherExclude` entries (`.git/objects/**`, `.git/subtree-cache/**`).
    nonisolated static let highChurnGitSubdirs: Set<String> = ["objects", "subtree-cache"]

    /// Whether `path` sits inside a `.git/objects` or `.git/subtree-cache` store beneath `rootPath`
    /// — git's high-churn content, dropped for *every* consumer (unlike the broader tree-ignored
    /// set, which only gates the browser). Matches on the **first** `.git` component immediately
    /// followed by one of `highChurnGitSubdirs`, leaving the rest of `.git/` (`index`, `HEAD`,
    /// `refs/`) — which the git panes need — flowing through. This catches a *separate* nested
    /// repo's `.git/objects` (`sub/.git/objects/…`), but — like VS Code's `.git/objects/**` glob —
    /// not a submodule's store at `.git/modules/<name>/objects/`; that churn still bumps
    /// `changeCount` but, being under `.git`, never rebuilds the tree.
    nonisolated static func isHighChurnGitInternal(_ path: String, root rootPath: String) -> Bool {
        let path = normalizedPrivatePrefix(path)
        let rootPath = normalizedPrivatePrefix(rootPath)
        guard path == rootPath || path.hasPrefix(rootPath + "/") else { return false }
        let components = path.dropFirst(rootPath.count).split(separator: "/").map(String.init)
        guard let gitIndex = components.firstIndex(of: ".git"), gitIndex + 1 < components.count else {
            return false
        }
        return highChurnGitSubdirs.contains(components[gitIndex + 1])
    }

    /// Whether a delivered batch of resolved paths includes at least one entry the browser tree
    /// lists — i.e. a path *strictly beneath* `rootPath` that isn't confined to an ignored
    /// directory. Pure and `nonisolated static` so the tree-relevance decision is unit-testable
    /// without standing up a real FSEvents stream.
    ///
    /// The "strictly beneath" part matters (Fizzy f-207): an FSEvents batch reports the *ancestor
    /// directories* of a change up to the watched root, so the bare root path rides along in
    /// essentially every batch — including one whose only real write is under `.git/`. The root node
    /// is the tree's container, not a listed row, and it isn't "under an ignored directory", so
    /// counting it would rebuild the tree on pure ignored-dir churn. As long as the batch names the
    /// changed leaf — which it does per-file under `FileEvents` — a genuine change to a listed entry
    /// still names that entry, so requiring a path below the root loses no signal. (The exception is a
    /// batch coalesced down to *only* the root after an FSEvents scan-subdirs drop: this gate now
    /// skips the rebuild that the old bare-root-counts behavior would have done there by accident.
    /// The watcher already doesn't read `kFSEventStreamEventFlagMustScanSubDirs` — the real fix for
    /// that case — and erring toward *not* rebuilding keeps f-85's promise that ignored-dir churn is
    /// cheap, so the trade is deliberate.)
    nonisolated static func batchAffectsTree(
        _ paths: Set<String>,
        root rootPath: String,
        ignoredNames: Set<String>
    ) -> Bool {
        let normalizedRoot = normalizedPrivatePrefix(rootPath)
        return paths.contains { path in
            guard normalizedPrivatePrefix(path).hasPrefix(normalizedRoot + "/") else { return false }
            return !isUnderIgnoredDirectory(path, root: rootPath, ignoredNames: ignoredNames)
        }
    }

    /// Whether `path` lies inside — or *is* — an ignored directory beneath `rootPath` (a batch can
    /// report the ignored dir node itself, e.g. on its creation, which the tree doesn't list
    /// either). Only components below the root are examined: the root's own ancestors, which the
    /// browser never lists, must not trigger a false drop — a workspace legitimately living under,
    /// say, a `target/` directory still refreshes. A path not under the root (which FSEvents
    /// shouldn't deliver, but guard anyway) counts as *not* ignored, so an unexpected path never
    /// silently suppresses a rebuild.
    nonisolated static func isUnderIgnoredDirectory(
        _ path: String,
        root rootPath: String,
        ignoredNames: Set<String>
    ) -> Bool {
        let path = normalizedPrivatePrefix(path)
        let rootPath = normalizedPrivatePrefix(rootPath)
        guard path == rootPath || path.hasPrefix(rootPath + "/") else { return false }
        return path.dropFirst(rootPath.count)
            .split(separator: "/")
            .contains { ignoredNames.contains(String($0)) }
    }

    /// Strip a leading `/private` so a root and an event path that landed on opposite sides of
    /// macOS's `/private` symlink aliasing still compare as the same subtree. On macOS only `/var`,
    /// `/tmp`, and `/etc` are symlinks into `/private`, so in practice this collapses
    /// `/private/var|tmp|etc` ⇄ `/var|tmp|etc`; the strip is unconditional (any `/private/…`) since
    /// it's applied symmetrically to both operands and nothing else lives under `/private`.
    /// `resolvingSymlinksInPath()` is leaf-existence-dependent — it canonicalizes an *existing* temp
    /// path to the `/var` form but leaves a *deleted* one at `/private/var` (see the
    /// `FileSystemWatcherTests` note) — so a deleted file under an ignored dir would otherwise fail
    /// the root prefix and be misread as a listed change. Real workspace roots under `/Users` have
    /// no such symlink, so this is a no-op there; it only matters for the temp-dir edge (and any
    /// future root under `/tmp`).
    private nonisolated static func normalizedPrivatePrefix(_ path: String) -> String {
        path.hasPrefix("/private/") ? String(path.dropFirst("/private".count)) : path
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
