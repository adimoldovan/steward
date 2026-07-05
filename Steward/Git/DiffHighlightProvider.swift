import AppKit
import CodeEditLanguages
// `@preconcurrency`: CodeEditSourceEditor is built in Swift 5 language mode, so `HighlightProviding`'s
// `@MainActor` completion closures aren't `Sendable` there, whereas a Swift 6 witness makes them so —
// a mismatch that fails the conformance. The import attribute treats the module as pre-concurrency,
// reconciling the two. The protocol's work is all main-thread (it reads the text view), so this is sound.
@preconcurrency import CodeEditSourceEditor
import CodeEditTextView

/// The role a single unified-diff line plays, which decides its color (#39).
enum DiffLineRole: Equatable {
    /// An added line (`+…`), excluding the `+++` file header.
    case addition
    /// A removed line (`-…`), excluding the `---` file header.
    case deletion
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
    var capture: CaptureName? {
        switch self {
        case .addition: return .comment
        case .deletion: return .string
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

/// Colors a unified diff line-by-line for the read-only diff viewer (#39), standing in for the
/// tree-sitter highlighter that `TextViewController` uses by default. CodeEditLanguages ships no
/// `diff` grammar, so instead of parsing the file's language this provider classifies each line by
/// its marker (`+`/`-`/`@@`/header) via `DiffLineClassifier` and returns a `HighlightRange` per
/// non-context line, carrying the capture the diff theme paints green/red/etc.
///
/// The diff is read-only, so there's no incremental edit path: a watcher-driven re-read replaces the
/// whole text via `setText`, which re-runs the highlighter from scratch, and `applyEdit` invalidates
/// nothing. All the work happens in `queryHighlightsFor`.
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

    /// The colored (range, role) pairs to apply within `range` of the full diff `text` — every line
    /// intersecting `range` that isn't plain context, with its range clipped to `range`.
    ///
    /// Scans from the start of the document, not just `range`: hunk state (and so the `---`/`+++`
    /// disambiguation in `DiffLineClassifier`) depends on the lines before the query, and the editor
    /// queries in chunks that don't start on line boundaries. Each line is classified whole, then its
    /// colored range is clipped to the query — a line straddling a chunk edge gets colored by each
    /// chunk it touches. The scan stops once past the query, so a query for the k-th chunk costs
    /// O(offset-of-chunk); fine for the small, read-only diffs shown here, though a multi-MB diff
    /// could see the per-scroll rescans add up.
    ///
    /// Pure and `TextView`-free so the clipping and early-exit — where the mid-line color bug lived —
    /// can be unit-tested directly.
    nonisolated static func coloredRanges(
        in text: NSString,
        for range: NSRange
    ) -> [(range: NSRange, role: DiffLineRole)] {
        let queryEnd = range.upperBound
        let textLength = text.length
        var results: [(range: NSRange, role: DiffLineRole)] = []
        var classifier = DiffLineClassifier()

        // Split on "\n" alone, because git delimits diff lines by newline only. `.byLines` would also
        // break on CR, VT, form-feed, NEL and U+2028/U+2029 (#96): a source file's form-feed page
        // break inside a hunk line would split that line, and a tail like `diff bar` would then match
        // the `diff ` header prefix and flip the classifier out of the hunk, miscoloring every line
        // until the next `@@`. Scanning newline-to-newline keeps the line model matched to git's.
        var lineStart = 0
        while lineStart < textLength {
            // Lines are scanned in order, so once one starts at/after the query's end no later line
            // can intersect it — stop. (A line starting exactly at `queryEnd` is outside the half-open
            // query and would clip to empty anyway.)
            if lineStart >= queryEnd { break }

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

            let role = classifier.classify(text.substring(with: lineRange))
            guard role.capture != nil else { continue }
            let clipped = NSIntersectionRange(lineRange, range)
            guard clipped.length > 0 else { continue }
            results.append((clipped, role))
        }
        return results
    }
}
