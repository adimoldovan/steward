import AppKit
import CodeEditLanguages
// `@preconcurrency`: CodeEditSourceEditor is built in Swift 5 language mode, so `HighlightProviding`'s
// `@MainActor` completion closures aren't `Sendable` there, whereas a Swift 6 witness makes them so —
// a mismatch that fails the conformance. The import attribute treats the module as pre-concurrency,
// reconciling the two. The protocol's work is all main-thread (it reads the text view), so this is sound.
@preconcurrency import CodeEditSourceEditor
import CodeEditTextView

/// The role a run of a unified diff plays, which decides its color (#39). `hunkHeader`, `fileHeader`
/// and `context` always span a whole line. `addition` and `deletion` span one only where the line
/// wasn't word-diffed; where it was, they span just the marker and the edit itself, and the
/// `…Unchanged` pair spans the text the counterpart shares (#194).
enum DiffLineRole: Equatable {
    /// An added line (`+…`), excluding the `+++` file header — or, where the line was word-diffed
    /// against its removed counterpart, just the parts of it that are actually new.
    case addition
    /// The text of an added line that its removed counterpart already had (#194). Rendered muted, so
    /// that what's left at full color is the edit itself.
    case additionUnchanged
    /// A removed line (`-…`), excluding the `---` file header — or, where the line was word-diffed
    /// against its added counterpart, just the parts of it that were actually dropped.
    case deletion
    /// The text of a removed line that its added counterpart kept (#194). Rendered muted.
    case deletionUnchanged
    /// A hunk range header (`@@ -a,b +c,d @@`).
    case hunkHeader
    /// File-level metadata: `diff --git`, `index …`, the `+++`/`---` path lines, mode/rename lines,
    /// and the `\ No newline at end of file` marker.
    case fileHeader
    /// An unchanged context line (leading space) or a blank line — left in the plain text color.
    case context

    /// The editor capture slot this role borrows for its color. The capture names are just plumbing
    /// to reach the diff theme's colors (see `EditorTheme.darkPlusDiff`); they carry no syntactic
    /// meaning here. Context lines map to `nil` so they render in the theme's plain text color.
    ///
    /// The slots are picked from those `EditorTheme.mapCapture` can actually reach — `commands`,
    /// `values` and `characters` are unreachable from any capture, so the muted pair takes the free
    /// `numbers` and `attributes` slots.
    var capture: CaptureName? {
        switch self {
        case .addition: return .comment
        case .additionUnchanged: return .number
        case .deletion: return .string
        case .deletionUnchanged: return .typeAlternate
        case .hunkHeader: return .keyword
        case .fileHeader: return .type
        case .context: return nil
        }
    }
}

/// Classifies the lines of a unified diff in document order, tracking whether the scan is currently
/// inside a hunk body (#39).
///
/// Hunk-awareness is what makes the leading-marker reading unambiguous. The `+++`/`---` path lines
/// and a removed/added line whose *content* starts with `++`/`--` (a SQL `-- comment`, a Markdown
/// `---` rule, a C++ `--i`) both produce text like `--- …`. A line-local rule can't tell them apart,
/// but their position can: the `+++`/`---`/`index`/… headers only appear *before* the first `@@` of a
/// file, and once inside a hunk a leading `+`/`-` always means add/remove. So the classifier keys off
/// the `diff --git` / `@@` markers that bound those regions.
///
/// A `struct` fed lines in order (via `mutating classify`) rather than a free function, because the
/// role of a `--- …` line depends on the state left by the lines before it.
struct DiffLineClassifier {
    /// True once a `@@` hunk header has been seen and we're reading its body; reset to false at the
    /// start of the next file's header block (`diff --git`).
    private var inHunk = false

    /// Classify the next line of the diff, advancing the hunk state.
    mutating func classify(_ line: String) -> DiffLineRole {
        // A new file's header block begins — leave any hunk body and read headers again.
        if line.hasPrefix("diff ") {
            inHunk = false
            return .fileHeader
        }
        if line.hasPrefix("@@") {
            inHunk = true
            return .hunkHeader
        }
        if inHunk {
            // Inside a hunk the leading character is the change marker, so `--- foo` here is a
            // deleted `-- foo`, not a path header.
            if line.hasPrefix("\\") { return .fileHeader }  // "\ No newline at end of file"
            if line.hasPrefix("+") { return .addition }
            if line.hasPrefix("-") { return .deletion }
            return .context
        }
        return Self.isFileHeaderLine(line) ? .fileHeader : .context
    }

    /// Whether a line in a file's header block (before its first `@@`) is git metadata. Covers the
    /// `diff`/`@@` markers' siblings: the index line, the `---`/`+++` path lines, and the mode,
    /// rename, copy and similarity lines.
    private static func isFileHeaderLine(_ line: String) -> Bool {
        line.hasPrefix("+++") || line.hasPrefix("---")
            || line.hasPrefix("index ") || line.hasPrefix("new file") || line.hasPrefix("deleted file")
            || line.hasPrefix("old mode") || line.hasPrefix("new mode")
            || line.hasPrefix("similarity ") || line.hasPrefix("dissimilarity ")
            || line.hasPrefix("rename ") || line.hasPrefix("copy ")
            || line.hasPrefix("\\")
    }
}

/// Colors a unified diff for the read-only diff viewer (#39), standing in for the tree-sitter
/// highlighter that `TextViewController` uses by default. CodeEditLanguages ships no `diff` grammar,
/// so instead of parsing the file's language this provider classifies each line by its marker
/// (`+`/`-`/`@@`/header) via `DiffLineClassifier` and returns one or more `HighlightRange`s per
/// non-context line — one for a plain line, several where a changed line was word-diffed against its
/// counterpart (#194) — each carrying the capture the diff theme paints green/red/etc.
///
/// The diff is read-only, so there's no incremental edit path: a watcher-driven re-read replaces the
/// whole text in place (`DiffPane`), and the highlighter invalidates the edited range itself — here
/// the whole document — so `applyEdit` has nothing left to invalidate. All the work happens in
/// `queryHighlightsFor`.
@MainActor
final class DiffHighlightProvider: HighlightProviding {
    func setUp(textView: TextView, codeLanguage: CodeLanguage) {}

    func applyEdit(
        textView: TextView,
        range: NSRange,
        delta: Int,
        completion: @escaping @MainActor (Result<IndexSet, Error>) -> Void
    ) {
        completion(.success(IndexSet()))
    }

    func queryHighlightsFor(
        textView: TextView,
        range: NSRange,
        completion: @escaping @MainActor (Result<[HighlightRange], Error>) -> Void
    ) {
        let highlights = Self.coloredRanges(in: textView.string as NSString, for: range)
            .map { HighlightRange(range: $0.range, capture: $0.role.capture) }
        completion(.success(highlights))
    }

    /// One buffered line of a change block, held until the block is complete and can be word-diffed.
    private struct BlockLine {
        let range: NSRange
        let role: DiffLineRole
        let text: String
    }

    /// The colored (range, role) pairs to apply within `range` of the full diff `text` — everything
    /// intersecting `range` that isn't plain context, clipped to `range`.
    ///
    /// Scans from the start of the document, not just `range`: hunk state (and so the `---`/`+++`
    /// disambiguation in `DiffLineClassifier`) depends on the lines before the query, and the editor
    /// queries in chunks that don't start on line boundaries. Each line is classified whole, then its
    /// colored ranges are clipped to the query — a line straddling a chunk edge gets colored by each
    /// chunk it touches. The scan stops once past the query (subject to the block caveat below), so a
    /// query for the k-th chunk costs O(offset-of-chunk); fine for the small, read-only diffs shown
    /// here, though a multi-MB diff could see the per-scroll rescans add up.
    ///
    /// Added and removed lines aren't emitted as they're read: a run of them is buffered as a change
    /// block and emitted together, because word-level coloring (#194) needs each removed line's added
    /// counterpart, which is several lines further on. So the scan can't stop the moment it passes the
    /// query — a block straddling the query's edge has to pair up the same way it would in any other
    /// chunk, or a line's color would depend on where the editor happened to cut the query and would
    /// change as the reader scrolled. It runs on to where the block can no longer gain a pair
    /// (`blockIsSettled`), which for an unbroken run of removed lines — a deleted file — means running
    /// to the end of the run whatever the query was.
    ///
    /// Pure and `TextView`-free so the clipping and early-exit — where the mid-line color bug lived —
    /// can be unit-tested directly.
    nonisolated static func coloredRanges(
        in text: NSString,
        for range: NSRange
    ) -> [(range: NSRange, role: DiffLineRole)] {
        scan(in: text, for: range).ranges
    }

    /// `coloredRanges`, plus the offset its line scan stopped at.
    ///
    /// How far the scan runs is the early-exit rule's only trace: stopping too late costs time but
    /// colors identically (the extra lines clip away), so no assertion over the returned ranges can
    /// see it. Handing back the offset the loop already tracks lets a test pin `blockIsSettled`
    /// instead of leaving it to this comment.
    nonisolated static func scan(
        in text: NSString,
        for range: NSRange
    ) -> (ranges: [(range: NSRange, role: DiffLineRole)], scannedUpTo: Int) {
        let queryEnd = range.upperBound
        let textLength = text.length
        var results: [(range: NSRange, role: DiffLineRole)] = []
        var classifier = DiffLineClassifier()
        var block: [BlockLine] = []
        var blockRemovedCount = 0
        var blockAddedCount = 0

        /// Whether the open block can no longer gain a pair, so the scan is free to stop at the query.
        ///
        /// A block's removed lines all precede its added ones (a `-` after a `+` opens a new block), so
        /// once the additions have caught up, `min(removed, added)` is fixed and every line still to
        /// come is an addition with no counterpart. Those color whole-line, and past the query they
        /// clip to empty — so stopping here costs the reader nothing.
        func blockIsSettled() -> Bool {
            block.isEmpty || blockAddedCount >= blockRemovedCount
        }

        func flushBlock() {
            defer {
                block.removeAll(keepingCapacity: true)
                blockRemovedCount = 0
                blockAddedCount = 0
            }
            // Word-diff only the blocks the query actually touches. Every range `blockRanges` returns
            // lies inside the block's own span, so a block that misses the query contributes nothing
            // but the cost of tokenizing it — and the query for the last chunk of a diff would
            // otherwise pay that for every block above it, on the main thread, on every scroll. What
            // the block *is* doesn't change (it's scanned the same either way), so the coloring the
            // reader sees stays independent of where the chunk was cut.
            guard let first = block.first, let last = block.last else { return }
            let span = NSRange(
                location: first.range.location,
                length: last.range.upperBound - first.range.location
            )
            guard NSIntersectionRange(span, range).length > 0 else { return }

            for (blockRange, role) in blockRanges(block, clippedTo: range) {
                let clipped = NSIntersectionRange(blockRange, range)
                guard clipped.length > 0 else { continue }
                results.append((clipped, role))
            }
        }

        // Split on "\n" alone, because git delimits diff lines by newline only. `.byLines` would also
        // break on CR, VT, form-feed, NEL and U+2028/U+2029 (#96): a source file's form-feed page
        // break inside a hunk line would split that line, and a tail like `diff bar` would then match
        // the `diff ` header prefix and flip the classifier out of the hunk, miscoloring every line
        // until the next `@@`. Scanning newline-to-newline keeps the line model matched to git's.
        var lineStart = 0
        while lineStart < textLength {
            // Lines are scanned in order, so once one starts at/after the query's end no later line
            // can intersect it — stop, unless an open block could still pair a line the query *does*
            // touch with one beyond it. (A line starting exactly at `queryEnd` is outside the half-open
            // query and would clip to empty anyway.)
            if lineStart >= queryEnd && blockIsSettled() { break }

            let newline = text.range(
                of: "\n",
                options: .literal,
                range: NSRange(location: lineStart, length: textLength - lineStart)
            )
            let hasNewline = newline.location != NSNotFound
            let contentEnd = hasNewline ? newline.location : textLength
            let lineRange = NSRange(location: lineStart, length: contentEnd - lineStart)
            // Advance past this line's newline (or to the end) before any `continue` below.
            lineStart = hasNewline ? newline.location + 1 : textLength

            let lineText = text.substring(with: lineRange)
            let role = classifier.classify(lineText)

            switch role {
            case .deletion:
                // Git writes a block's removed lines before its added ones, so a `-` after a `+` is
                // the start of the next block.
                if blockAddedCount > 0 { flushBlock() }
                block.append(BlockLine(range: lineRange, role: role, text: lineText))
                blockRemovedCount += 1
            case .addition:
                block.append(BlockLine(range: lineRange, role: role, text: lineText))
                blockAddedCount += 1
            case .fileHeader where !block.isEmpty && lineText.hasPrefix("\\"):
                // `\ No newline at end of file` lands *between* a block's removed and added lines when
                // the file's last line changed. It's metadata about the line before it, not a break in
                // the block — buffer it so it neither reorders the output nor splits the pairing.
                block.append(BlockLine(range: lineRange, role: role, text: lineText))
            default:
                flushBlock()
                guard role.capture != nil else { continue }
                let clipped = NSIntersectionRange(lineRange, range)
                guard clipped.length > 0 else { continue }
                results.append((clipped, role))
            }
        }
        flushBlock()
        return (results, lineStart)
    }

    /// The (range, role) pairs for one change block's lines, in document order.
    ///
    /// Pairs the block's removed lines against its added ones by position and word-diffs each pair,
    /// splitting both into muted (unchanged) and full-color (changed) runs. A line with no
    /// counterpart — a pure insertion or deletion — or one whose counterpart is too different to
    /// read as an edit of it keeps its whole-line color, exactly as before #194.
    ///
    /// Position is the pairing rule because a unified diff carries nothing better: git already chose
    /// these lines as each other's replacements, but doesn't say which maps to which. Similarity does
    /// the rest of the work — a mispairing degrades to the old whole-line color rather than to
    /// nonsense highlighting.
    ///
    /// `range` is the query, and only skips work: a pair neither of whose lines the query touches is
    /// left un-diffed, since its whole-line ranges clip to empty just as its segments would. Which
    /// lines pair, and how a pair splits, depend only on the block — never on the query — so what the
    /// reader sees is the same however the editor cut the chunk. This is the finer half of the skip in
    /// `flushBlock`, and it's what keeps a long-lined block cheap: the editor chunks its queries, so a
    /// block spanning many chunks would otherwise re-diff *all* of its pairs for each one.
    private nonisolated static func blockRanges(
        _ block: [BlockLine],
        clippedTo range: NSRange
    ) -> [(range: NSRange, role: DiffLineRole)] {
        let removedIndices = block.indices.filter { block[$0].role == .deletion }
        let addedIndices = block.indices.filter { block[$0].role == .addition }

        var segmentedLines: [Int: [(range: NSRange, role: DiffLineRole)]] = [:]
        for pair in 0..<min(removedIndices.count, addedIndices.count) {
            let removed = block[removedIndices[pair]]
            let added = block[addedIndices[pair]]
            guard NSIntersectionRange(removed.range, range).length > 0
                    || NSIntersectionRange(added.range, range).length > 0 else { continue }
            // Strip the marker by UTF-16 unit, to match the unit `ranges(for:of:)` re-anchors the
            // content by. (`dropFirst()` would drop a whole *Character* — the same thing here only
            // because a line reaches this having been classified by a `+`/`-` prefix, which Swift
            // matches per grapheme cluster. Not worth resting the range arithmetic on.)
            guard let diff = WordDiff.segments(
                removed: (removed.text as NSString).substring(from: 1),
                added: (added.text as NSString).substring(from: 1)
            ) else { continue }
            segmentedLines[removedIndices[pair]] = ranges(
                for: diff.removed, of: removed, unchangedRole: .deletionUnchanged
            )
            segmentedLines[addedIndices[pair]] = ranges(
                for: diff.added, of: added, unchangedRole: .additionUnchanged
            )
        }

        return block.indices.flatMap { index -> [(range: NSRange, role: DiffLineRole)] in
            if let segments = segmentedLines[index] { return segments }
            let line = block[index]
            return line.role.capture == nil ? [] : [(line.range, line.role)]
        }
    }

    /// Place one word-diffed line's segments in the document, as adjacent non-overlapping ranges.
    ///
    /// They have to tile the line rather than nest: `StyledRangeContainer` silently drops a highlight
    /// that starts before the previous one ended, so a whole-line range with the changed words laid
    /// over it would lose the words.
    private nonisolated static func ranges(
        for segments: [WordDiff.Segment],
        of line: BlockLine,
        unchangedRole: DiffLineRole
    ) -> [(range: NSRange, role: DiffLineRole)] {
        // The `+`/`-` marker isn't part of the content that was diffed, and it takes the full color —
        // it's what makes the line's own kind readable. The loop merges the first segment into it when
        // that segment is a changed run too.
        var ranges: [(range: NSRange, role: DiffLineRole)] = [
            (NSRange(location: line.range.location, length: 1), line.role)
        ]
        for segment in segments {
            let role = segment.changed ? line.role : unchangedRole
            let range = NSRange(
                location: line.range.location + 1 + segment.range.location,
                length: segment.range.length
            )
            if let last = ranges.last, last.role == role, last.range.upperBound == range.location {
                ranges[ranges.count - 1].range = NSRange(
                    location: last.range.location,
                    length: last.range.length + range.length
                )
            } else {
                ranges.append((range, role))
            }
        }
        return ranges
    }
}
