import AppKit
import CodeEditLanguages
// `@preconcurrency`: CodeEditSourceEditor is built in Swift 5 language mode, so `HighlightProviding`'s
// `@MainActor` completion closures aren't `Sendable` there, whereas a Swift 6 witness makes them so —
// a mismatch that fails the conformance. The import attribute treats the module as pre-concurrency,
// reconciling the two. The protocol's work is all main-thread (it reads the text view), so this is sound.
@preconcurrency import CodeEditSourceEditor
import CodeEditTextView

/// A single `HighlightProviding` that colors code with tree-sitter **and** markdown structure with
/// `MarkdownHighlightProvider`'s logic, merged into one result (#70, restoring #52).
///
/// ## Why one provider and not two
///
/// #52 originally ran `MarkdownHighlightProvider` as a **second** provider alongside `TreeSitterClient`.
/// CodeEditSourceEditor 0.15.2 traps with a second provider: during `setText`, the gutter's
/// line-count-driven width change posts an `NSView` frame-change notification that synchronously
/// re-enters the highlighter (`VisibleRangeProvider.visibleTextChanged` → query → `applyHighlightResult`)
/// *before* the text-storage edit has resized the per-provider `RangeStore`s. `applyHighlightResult`
/// extends only the *applying* provider's store, so any *other* provider's store still sits at the
/// pre-edit length; the next `runsIn` query then trips `RangeStore.runs(in:)`'s `upperBound <= length`
/// assertion on the lagging one. (Surfaced most readily switching to a large XHTML/HTML file, whose
/// tree-sitter injections answer the re-entrant query synchronously.)
///
/// Collapsing to **one** provider means the editor builds **one** `HighlightProviderState` with **one**
/// `RangeStore`, so there's no second store to lag: the crash can't recur. This composite is that one
/// provider — it wraps a `TreeSitterClient` and folds in `MarkdownHighlightProvider`'s spans for
/// markdown files before returning. Revisit (drop back to two providers) if the package fixes the
/// re-entrant store-sync bug upstream.
///
/// The markdown side is reached through `MarkdownHighlightProvider`'s **pure static** functions
/// (`coloredRanges`, `invalidationRange`) rather than a second `HighlightProviding` instance: that keeps
/// the merge synchronous and self-contained (no assumption about when a nested provider's completion
/// fires) and leaves exactly one place — this composite's `isMarkdown` — that gates on the language.
///
/// ## Trade-off
///
/// The composite is not itself a `TreeSitterClient`, so the editor's `treeSitterClient` type-detection
/// goes nil, disabling tag auto-close, jump-to-definition, and code suggestions. Steward is a light
/// viewer/editor and uses none of those (verified: no references in the app), so this is an accepted
/// loss for keeping markdown structure coloring.
@MainActor
final class MarkdownCompositeHighlightProvider: HighlightProviding {
    /// The tree-sitter highlighter: colors code in every language, including fenced code blocks inside
    /// markdown (via its injections). This is the provider the stock `SourceEditor` ships alone.
    private let treeSitter = TreeSitterClient()

    /// Whether the active file is markdown. When false the composite behaves exactly like a bare
    /// `TreeSitterClient` — `MarkdownHighlightProvider`'s spans are only merged in for markdown files.
    private var isMarkdown = false

    func setUp(textView: TextView, codeLanguage: CodeLanguage) {
        isMarkdown = codeLanguage.id == .markdown
        treeSitter.setUp(textView: textView, codeLanguage: codeLanguage)
    }

    /// Only tree-sitter needs edit pre-notification (it records the document's old end point). The
    /// markdown side is stateless (pure statics), so there's nothing to pre-notify it about.
    func willApplyEdit(textView: TextView, range: NSRange) {
        treeSitter.willApplyEdit(textView: textView, range: range)
    }

    /// Invalidate the union of what tree-sitter and the markdown structure scan want re-highlighted.
    /// With one shared `RangeStore`, the returned set is the single source of truth for the editor's
    /// re-query, so a markdown edit that opens a fence (invalidating from the edited line to end-of-doc)
    /// and tree-sitter's own invalidation must both be honored.
    ///
    /// On a tree-sitter failure the error is forwarded unchanged and markdown's invalidation is dropped.
    /// The dominant failure is `operationCancelled`: a newer edit superseded this one and tree-sitter
    /// re-queued it, and the editor then invalidates only the raw edit range
    /// (`HighlightProviderState.storageDidUpdate`). The superseding edit's own `applyEdit` re-invalidates
    /// from *its* line to end-of-document (markdown always invalidates to the document end), so this
    /// edit's dropped tail is recovered whenever the newer edit sits at or before this one — the
    /// caret-adjacent common case. If the newer edit sits *after* this line, the span between the two
    /// stays stale until a later edit or scroll refreshes it; and a non-cancellation tree-sitter failure
    /// (tree-sitter itself is then broken) has no such compensating retry. Both are acceptable given how
    /// marginal the async-cancel path is (it only fires on tree-sitter's async path — long edits, large
    /// documents, or an edit made while the executor is already busy).
    func applyEdit(
        textView: TextView,
        range: NSRange,
        delta: Int,
        completion: @escaping @MainActor (Result<IndexSet, Error>) -> Void
    ) {
        let markdownInvalidation = isMarkdown
            ? IndexSet(integersIn: MarkdownHighlightProvider.invalidationRange(
                forEditAt: range.location, in: textView.string as NSString))
            : IndexSet()
        // The sink handed to tree-sitter MUST NOT be `@MainActor`. CodeEditSourceEditor 0.15.2's
        // `TreeSitterClient.applyEdit` invokes its completion *off the main thread* on its async path
        // (`operation: { completion(...) }`, missing the `DispatchQueue.dispatchMainIfNot` hop every other
        // path in that type uses). That path is taken whenever the edit is long (`range.length > 1024`),
        // the document is large (> 1 MB), or the executor is already busy. A `@MainActor` closure invoked
        // off-main hits the Swift 6 runtime's main-actor entry assertion (`swift_task_isCurrentExecutor` →
        // `dispatch_assert_queue`) and SIGTRAPs *before* any thread-hop inside can run (crash
        // `Steward-2026-07-14-024417`; `MarkdownCompositeApplyEditTests` reproduces it).
        //
        // A closure literal passed straight to the `@escaping @MainActor (...) -> Void` parameter adopts
        // that main-actor isolation no matter what its body does — so it must be bound to an explicitly
        // **non-isolated** function type first. `sink` then runs wherever upstream calls it (no entry
        // assertion), and reaches the main actor itself via `MainActor.assumeIsolated` (a `nonisolated`
        // entry point). The non-isolated → `@MainActor` conversion at the call is sound: a non-isolated
        // function is safe to call from the main actor. `@preconcurrency import` keeps it warning-free.
        let sink: (Result<IndexSet, Error>) -> Void = { result in
            switch result {
            case .success(let treeSitterInvalidation):
                // `IndexSet` is `Sendable`, so the union crosses the main hop cleanly.
                let invalidation = treeSitterInvalidation.union(markdownInvalidation)
                if Thread.isMainThread {
                    MainActor.assumeIsolated { completion(.success(invalidation)) }
                } else {
                    DispatchQueue.main.async { MainActor.assumeIsolated { completion(.success(invalidation)) } }
                }
            case .failure(let error):
                // Failures always arrive on main already — upstream hops its cancel path, and its only
                // other failure (`invalidEdit`) is delivered synchronously from our own main-actor call —
                // so `assumeIsolated` runs in place and the non-`Sendable` `Error` never crosses a boundary.
                MainActor.assumeIsolated { completion(.failure(error)) }
            }
        }
        treeSitter.applyEdit(textView: textView, range: range, delta: delta, completion: sink)
    }

    /// Query tree-sitter, then — for markdown files only — merge in the markdown structure spans.
    ///
    /// Non-markdown files forward tree-sitter's result verbatim, so they render identically to the stock
    /// single-`TreeSitterClient` setup. A tree-sitter failure (e.g. a cancelled async query) is forwarded
    /// so the editor retries; returning a markdown-only success would leave code uncolored with no retry.
    func queryHighlightsFor(
        textView: TextView,
        range: NSRange,
        completion: @escaping @MainActor (Result<[HighlightRange], Error>) -> Void
    ) {
        treeSitter.queryHighlightsFor(textView: textView, range: range) { [isMarkdown] result in
            switch result {
            case .failure(let error):
                completion(.failure(error))
            case .success(let treeSitterHighlights):
                guard isMarkdown else {
                    completion(.success(treeSitterHighlights))
                    return
                }
                let markdownHighlights = MarkdownHighlightProvider
                    .coloredRanges(in: textView.string as NSString, for: range)
                    .map { HighlightRange(range: $0.range, capture: $0.element.capture) }
                completion(.success(Self.merge(treeSitter: treeSitterHighlights, markdown: markdownHighlights)))
            }
        }
    }

    // MARK: - Merge

    /// Merge tree-sitter and markdown highlights into a single ordered, non-overlapping list.
    ///
    /// The editor's `applyHighlightResult` requires ranges to be ordered and drops any that overlap a
    /// prior one — so a naïve concatenation could silently lose either provider's coloring. Markdown
    /// ranges take precedence: each tree-sitter range is **clipped** to the parts not covered by any
    /// markdown range, so markdown structure coloring is never suppressed by an underlying tree-sitter
    /// span. In practice the two barely overlap (markdown structure lives outside fenced code, which is
    /// the only markdown region tree-sitter colors), but clipping makes the contract hold regardless.
    ///
    /// Pure and `TextView`-free so the clipping and precedence can be unit-tested directly.
    nonisolated static func merge(
        treeSitter treeSitterHighlights: [HighlightRange],
        markdown markdownHighlights: [HighlightRange]
    ) -> [HighlightRange] {
        let markdownRanges = orderedNonOverlapping(markdownHighlights)
        let blockers = markdownRanges.map(\.range)
        var result = markdownRanges
        for highlight in orderedNonOverlapping(treeSitterHighlights) {
            for piece in subtract(highlight.range, blockers: blockers) {
                result.append(HighlightRange(range: piece, capture: highlight.capture, modifiers: highlight.modifiers))
            }
        }
        // The clipped tree-sitter pieces stay inside their (non-overlapping) source ranges and avoid
        // every markdown range, so the combined set is non-overlapping once sorted by position.
        return result.sorted { $0.range.location < $1.range.location }
    }

    /// Sort by position and drop empty or overlapping ranges, keeping the first of any overlap — the
    /// same keep-first rule the editor's `applyHighlightResult` applies, so deduping here matches what
    /// the editor would have done to each provider's output on its own.
    nonisolated static func orderedNonOverlapping(_ highlights: [HighlightRange]) -> [HighlightRange] {
        var result: [HighlightRange] = []
        var lastUpperBound = Int.min
        for highlight in highlights.sorted(by: { $0.range.location < $1.range.location }) {
            guard highlight.range.length > 0, highlight.range.lowerBound >= lastUpperBound else { continue }
            result.append(highlight)
            lastUpperBound = highlight.range.upperBound
        }
        return result
    }

    /// The pieces of `range` left after removing every `blocker` — `blockers` must be sorted ascending
    /// and non-overlapping (as `orderedNonOverlapping` guarantees). Returns `range` unchanged when no
    /// blocker touches it, or the gaps between blockers otherwise (possibly empty if fully covered).
    nonisolated static func subtract(_ range: NSRange, blockers: [NSRange]) -> [NSRange] {
        var pieces: [NSRange] = []
        var cursor = range.lowerBound
        for blocker in blockers {
            if blocker.upperBound <= cursor { continue }        // entirely before the cursor
            if blocker.lowerBound >= range.upperBound { break } // and every later blocker, too
            if blocker.lowerBound > cursor {
                pieces.append(NSRange(location: cursor, length: blocker.lowerBound - cursor))
            }
            cursor = max(cursor, blocker.upperBound)
        }
        if cursor < range.upperBound {
            pieces.append(NSRange(location: cursor, length: range.upperBound - cursor))
        }
        return pieces
    }
}
