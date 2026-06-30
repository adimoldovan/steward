import AppKit
import CodeEditLanguages
// `@preconcurrency`: CodeEditSourceEditor is built in Swift 5 language mode, so `HighlightProviding`'s
// `@MainActor` completion closures aren't `Sendable` there, whereas a Swift 6 witness makes them so —
// a mismatch that fails the conformance. The import attribute treats the module as pre-concurrency,
// reconciling the two. The protocol's work is all main-thread (it reads the text view), so this is sound.
@preconcurrency import CodeEditSourceEditor
import CodeEditTextView

/// A markdown element to color, with the editor capture slot it borrows for that color (#52).
///
/// CodeEditLanguages *does* ship a tree-sitter markdown grammar, but its bundled `highlights.scm`
/// uses nvim-treesitter capture names (`text.title`, `punctuation.special`, `text.literal`, …) that
/// CodeEditSourceEditor's `CaptureName.fromString` doesn't recognise — every one resolves to `nil`
/// and is dropped, so a markdown file renders as flat plain text. Rather than fight the package, this
/// provider re-derives the structure itself and maps each element onto a capture the `darkPlus` theme
/// already colors (the capture names are just plumbing to reach those colors — they carry no
/// syntactic meaning here, the same trick `DiffHighlightProvider` uses for diff lines).
///
/// Colors are chosen to echo VS Code's Dark+ markdown look: blue headings, green block quotes, orange
/// inline code, blue links/list markers.
enum MarkdownElement: Equatable {
    /// An ATX heading line (`# …` … `###### …`), colored whole-line.
    case heading
    /// A block-quote line (`> …`), colored whole-line.
    case blockQuote
    /// A leading list marker (`-`, `*`, `+`, `1.`, `1)`).
    case listMarker
    /// An inline code span including its backticks (`` `code` ``).
    case inlineCode
    /// A link or image destination — the `(…)` URL part of `[text](url)` / `![alt](url)`.
    case linkURL

    /// The editor capture slot this element borrows for its color. These map through
    /// `EditorTheme.darkPlus` to: `.keyword` → blue (#569CD6), `.comment` → green (#6A9955),
    /// `.string` → orange (#CE9178).
    var capture: CaptureName {
        switch self {
        case .heading, .listMarker, .linkURL: return .keyword
        case .blockQuote: return .comment
        case .inlineCode: return .string
        }
    }
}

/// Colors a markdown file for the editor (#52), standing in for the tree-sitter highlighter's markdown
/// output (which is dropped wholesale — see `MarkdownElement`). Paired with the default
/// `TreeSitterClient` in `EditorPane` rather than replacing it: tree-sitter emits no usable captures
/// for markdown's *own* structure, so this provider fills that gap, while tree-sitter's fenced
/// **code-block injections** keep highlighting embedded code in its own language. This provider stays
/// out of fenced blocks (`inFence` below) so it never fights that injected coloring.
///
/// The one editor `TextViewController` is shared across all open files (the #21 reuse), so its
/// provider list is fixed for every language — this provider therefore **self-gates**: `setUp` records
/// whether the current file is markdown, and it emits nothing for anything else. A file switch
/// re-invokes `setUp` with the new language, flipping the gate.
@MainActor
final class MarkdownHighlightProvider: HighlightProviding {
    /// Whether the active file is markdown. Set from `setUp`'s `codeLanguage`; when false every query
    /// returns no highlights so non-markdown files (sharing this provider via the reused controller)
    /// are left to the tree-sitter highlighter alone.
    private var isMarkdown = false

    func setUp(textView: TextView, codeLanguage: CodeLanguage) {
        isMarkdown = codeLanguage.id == .markdown
    }

    /// A markdown edit can change block state for everything after it (typing ```` ``` ```` opens a
    /// fence that re-colors the rest of the file), so invalidate from the *edited line* to the end of
    /// the document — see `invalidationRange(forEditAt:in:)` for why both ends matter. Only the
    /// *visible* slice is actually re-queried (the editor intersects invalid ranges with the visible
    /// set), so this stays cheap even on a long file. A no-op when not markdown.
    func applyEdit(
        textView: TextView,
        range: NSRange,
        delta: Int,
        completion: @escaping @MainActor (Result<IndexSet, Error>) -> Void
    ) {
        guard isMarkdown else {
            completion(.success(IndexSet()))
            return
        }
        completion(.success(IndexSet(integersIn: Self.invalidationRange(forEditAt: range.location, in: textView.string as NSString))))
    }

    /// The range to invalidate after an edit at `location` — from the start of that line to the end of
    /// the document. Two reasons for the two ends: a fence opened/closed by the edit re-colors
    /// everything *after* it (the tail), and an inline span (code, list marker, link) whose start sits
    /// *before* the edit offset must be re-queried too — `coloredRanges` recomputes the whole span but
    /// clips it to the queried range, and the editor only re-queries the invalidated set, so without
    /// extending back to the line head the span's leading part keeps its stale (plain) attributes. Only
    /// the visible slice is actually re-queried, so widening to line-head + tail stays cheap. Pure so
    /// the left-edge extension can be unit-tested without a live `TextView`.
    nonisolated static func invalidationRange(forEditAt location: Int, in string: NSString) -> NSRange {
        let safeLocation = min(max(0, location), string.length)
        let lineStart = string.lineRange(for: NSRange(location: safeLocation, length: 0)).location
        return NSRange(location: lineStart, length: string.length - lineStart)
    }

    func queryHighlightsFor(
        textView: TextView,
        range: NSRange,
        completion: @escaping @MainActor (Result<[HighlightRange], Error>) -> Void
    ) {
        guard isMarkdown else {
            completion(.success([]))
            return
        }
        let highlights = Self.coloredRanges(in: textView.string as NSString, for: range)
            .map { HighlightRange(range: $0.range, capture: $0.element.capture) }
        completion(.success(highlights))
    }

    /// The colored (range, element) pairs to apply within `range` of the full markdown `text`.
    ///
    /// Scans from the start of the document, not just `range`: fenced-code state is multi-line, and the
    /// editor queries in chunks that don't start on line boundaries, so a line's classification can
    /// depend on the lines before the query window. Each line is classified whole, then each colored
    /// span it produces is clipped to `range` — a span straddling a chunk edge is colored by every
    /// chunk it touches. The scan stops once past the query, so a query for the k-th chunk costs
    /// O(offset-of-chunk); fine for the documents shown here.
    ///
    /// Pure and `TextView`-free so the clipping, fence-tracking, and inline scanning can be unit-tested
    /// directly.
    nonisolated static func coloredRanges(
        in text: NSString,
        for range: NSRange
    ) -> [(range: NSRange, element: MarkdownElement)] {
        let queryEnd = range.upperBound
        var results: [(range: NSRange, element: MarkdownElement)] = []
        var fence = FenceTracker()

        text.enumerateSubstrings(in: NSRange(location: 0, length: text.length), options: .byLines) {
            substring, substringRange, _, stop in
            // Lines are enumerated in order, so once one starts at/after the query's end no later line
            // can intersect it — stop. (A line starting exactly at `queryEnd` is outside the half-open
            // query and would clip to empty anyway.)
            if substringRange.location >= queryEnd {
                stop.pointee = true
                return
            }
            guard let line = substring else { return }

            // A fence delimiter line (```` ``` ````/`~~~`) toggles the code block. The delimiter line
            // itself and the interior are left uncolored here — the tree-sitter injection paints the
            // embedded code in its own language.
            if fence.consumeDelimiter(line) { return }
            if fence.inFence { return }

            for span in lineSpans(line: line, lineStart: substringRange.location) {
                let clipped = NSIntersectionRange(span.range, range)
                guard clipped.length > 0 else { continue }
                results.append((clipped, span.element))
            }
        }
        return results
    }

    /// The colored spans for a single, non-fenced line, in document coordinates (offset by `lineStart`).
    ///
    /// A heading or block quote claims the whole line, so it short-circuits before inline scanning —
    /// VS Code colors the entire heading/quote line, and a single whole-line span is cheaper and
    /// avoids double-coloring. Otherwise the line gets a leading list marker (if any) plus inline
    /// spans (code, links).
    nonisolated static func lineSpans(
        line: String,
        lineStart: Int
    ) -> [(range: NSRange, element: MarkdownElement)] {
        let ns = line as NSString
        let fullLine = NSRange(location: lineStart, length: ns.length)

        if isHeading(line) { return [(fullLine, .heading)] }
        if isBlockQuote(line) { return [(fullLine, .blockQuote)] }

        var spans: [(range: NSRange, element: MarkdownElement)] = []
        if let marker = listMarkerRange(in: ns) {
            spans.append((NSRange(location: lineStart + marker.location, length: marker.length), .listMarker))
        }
        for span in inlineSpans(in: ns) {
            spans.append((NSRange(location: lineStart + span.range.location, length: span.range.length), span.element))
        }
        return spans
    }

    // MARK: - Block classification

    /// An ATX heading: up to three leading spaces, then 1–6 `#`, then a space or end of line. (A `#`
    /// run with no trailing space, like `#tag`, isn't a heading in CommonMark.)
    nonisolated static func isHeading(_ line: String) -> Bool {
        var seenHashes = 0
        var leadingSpaces = 0
        for char in line {
            if char == " " && seenHashes == 0 {
                leadingSpaces += 1
                if leadingSpaces > 3 { return false }
            } else if char == "#" {
                seenHashes += 1
                if seenHashes > 6 { return false }
            } else {
                // First non-space, non-`#` char: a heading needs at least one `#` and a separating
                // space or tab (CommonMark allows either after the `#` run).
                return seenHashes > 0 && (char == " " || char == "\t")
            }
        }
        // Line was only `#`s (and maybe leading spaces): a bare `#`/`##` line is a valid empty heading.
        return seenHashes > 0
    }

    /// A block quote: up to three leading spaces then `>`.
    nonisolated static func isBlockQuote(_ line: String) -> Bool {
        var leadingSpaces = 0
        for char in line {
            if char == " " {
                leadingSpaces += 1
                if leadingSpaces > 3 { return false }
            } else {
                return char == ">"
            }
        }
        return false
    }

    /// The range of a leading list marker (`-`, `*`, `+`, or `1.` / `1)`) including the marker but not
    /// the following whitespace, or `nil` if the line doesn't start a list item. Requires whitespace
    /// after the marker, so `*emphasis*` and `1.5` aren't mistaken for list items.
    nonisolated static func listMarkerRange(in line: NSString) -> NSRange? {
        var index = 0
        var leadingSpaces = 0
        let length = line.length
        while index < length, line.character(at: index) == UInt16(UInt8(ascii: " ")) {
            leadingSpaces += 1
            index += 1
        }
        guard leadingSpaces <= 3, index < length else { return nil }
        let markerStart = index
        let first = line.character(at: index)
        if first == UInt16(UInt8(ascii: "-")) || first == UInt16(UInt8(ascii: "*")) || first == UInt16(UInt8(ascii: "+")) {
            index += 1
        } else if isASCIIDigit(first) {
            while index < length, isASCIIDigit(line.character(at: index)) { index += 1 }
            guard index < length else { return nil }
            let delim = line.character(at: index)
            guard delim == UInt16(UInt8(ascii: ".")) || delim == UInt16(UInt8(ascii: ")")) else { return nil }
            index += 1
        } else {
            return nil
        }
        // The marker must be followed by whitespace (or be the whole line) to count.
        guard index >= length || line.character(at: index) == UInt16(UInt8(ascii: " "))
            || line.character(at: index) == UInt16(UInt8(ascii: "\t")) else { return nil }
        return NSRange(location: markerStart, length: index - markerStart)
    }

    private nonisolated static func isASCIIDigit(_ unit: unichar) -> Bool {
        unit >= UInt16(UInt8(ascii: "0")) && unit <= UInt16(UInt8(ascii: "9"))
    }

    // MARK: - Inline scanning

    /// Inline code spans and link/image URLs within a single line, in line-local coordinates.
    ///
    /// Code spans are found first and their ranges block link scanning, so a `[text](url)` written
    /// inside a `` `…` `` code span isn't also colored as a link. Backtick runs of length *n* open a
    /// span that closes on the next run of exactly *n* backticks (CommonMark's rule), which lets a span
    /// contain literal backticks (`` `` a`b `` ``).
    nonisolated static func inlineSpans(in line: NSString) -> [(range: NSRange, element: MarkdownElement)] {
        var spans: [(range: NSRange, element: MarkdownElement)] = []
        let codeRanges = inlineCodeRanges(in: line)
        for code in codeRanges {
            spans.append((code, .inlineCode))
        }
        for url in linkURLRanges(in: line, avoiding: codeRanges) {
            spans.append((url, .linkURL))
        }
        // Keep document order so highlights are emitted ascending (the editor expects ordered ranges).
        return spans.sorted { $0.range.location < $1.range.location }
    }

    /// Ranges of inline code spans (including the surrounding backticks).
    nonisolated static func inlineCodeRanges(in line: NSString) -> [NSRange] {
        let backtick = UInt16(UInt8(ascii: "`"))
        var ranges: [NSRange] = []
        var index = 0
        let length = line.length
        while index < length {
            guard line.character(at: index) == backtick else { index += 1; continue }
            // Measure the opening run length.
            let openStart = index
            var openLen = 0
            while index < length, line.character(at: index) == backtick { openLen += 1; index += 1 }
            // Find a closing run of exactly the same length.
            var searchClose = index
            while searchClose < length {
                if line.character(at: searchClose) == backtick {
                    var closeLen = 0
                    let closeStart = searchClose
                    while searchClose < length, line.character(at: searchClose) == backtick {
                        closeLen += 1
                        searchClose += 1
                    }
                    if closeLen == openLen {
                        ranges.append(NSRange(location: openStart, length: searchClose - openStart))
                        index = searchClose
                        break
                    }
                    // Wrong-length run: `searchClose` already advanced past it, keep looking.
                    _ = closeStart
                } else {
                    searchClose += 1
                }
            }
            // No matching close run: the opener is literal text. `index` already sits just past the
            // opening run (advanced while measuring it), so the outer loop resumes from there.
        }
        return ranges
    }

    /// Ranges of the `(url)` destination in `[text](url)` / `![alt](url)`, skipping any that fall in a
    /// code span. The URL range covers the parentheses and their contents.
    nonisolated static func linkURLRanges(in line: NSString, avoiding codeRanges: [NSRange]) -> [NSRange] {
        let openBracket = UInt16(UInt8(ascii: "["))
        let closeBracket = UInt16(UInt8(ascii: "]"))
        let openParen = UInt16(UInt8(ascii: "("))
        let closeParen = UInt16(UInt8(ascii: ")"))
        var ranges: [NSRange] = []
        var index = 0
        let length = line.length
        while index < length {
            guard line.character(at: index) == openBracket, !isIn(index, codeRanges) else { index += 1; continue }
            // Find the matching `]`.
            var cursor = index + 1
            var foundClose = -1
            while cursor < length {
                if line.character(at: cursor) == closeBracket { foundClose = cursor; break }
                cursor += 1
            }
            guard foundClose >= 0, foundClose + 1 < length,
                  line.character(at: foundClose + 1) == openParen else { index += 1; continue }
            // Find the matching `)`.
            let parenStart = foundClose + 1
            var parenCursor = parenStart + 1
            var foundParen = -1
            while parenCursor < length {
                if line.character(at: parenCursor) == closeParen { foundParen = parenCursor; break }
                parenCursor += 1
            }
            guard foundParen >= 0 else { index = foundClose + 1; continue }
            let urlRange = NSRange(location: parenStart, length: foundParen - parenStart + 1)
            // A destination that overlaps a code span (`[t](\`u\`)`) would emit a link range covering
            // the code span's range, and the editor drops the second of two overlapping ranges — so the
            // code coloring would be lost. Such input isn't a real link in CommonMark anyway (code spans
            // bind tighter), so skip it and let the code span stand.
            if intersects(urlRange, codeRanges) { index = foundParen + 1; continue }
            ranges.append(urlRange)
            index = foundParen + 1
        }
        return ranges
    }

    private nonisolated static func isIn(_ location: Int, _ ranges: [NSRange]) -> Bool {
        ranges.contains { NSLocationInRange(location, $0) }
    }

    private nonisolated static func intersects(_ range: NSRange, _ ranges: [NSRange]) -> Bool {
        ranges.contains { NSIntersectionRange(range, $0).length > 0 }
    }
}

/// Tracks whether a line scan is currently inside a fenced code block, and recognises the fence
/// delimiter lines that toggle it. CommonMark fences open with a run of at least three backticks or
/// tildes (optionally indented up to three spaces, optionally followed by an info string) and close on
/// a delimiter of the same character — a `struct` fed lines in order because, like `DiffLineClassifier`,
/// a line's meaning depends on the state the lines before it left.
struct FenceTracker {
    private(set) var inFence = false
    /// The fence character (`` ` `` or `~`) currently open, so a `~~~` block isn't closed by `` ``` ``.
    private var fenceChar: Character?

    /// If `line` is a fence delimiter, apply its effect and return `true`; otherwise return `false` and
    /// leave the state untouched (the line is fence content or ordinary text). An opener always
    /// qualifies (`fenceRun` already guarantees a run ≥ 3), recording its character; while inside a
    /// fence, only a same-character run closes it (a `~~~` block isn't closed by `` ``` ``).
    mutating func consumeDelimiter(_ line: String) -> Bool {
        guard let (char, _) = Self.fenceRun(line) else { return false }
        if inFence {
            guard char == fenceChar else { return false }
            inFence = false
            fenceChar = nil
        } else {
            inFence = true
            fenceChar = char
        }
        return true
    }

    /// The fence character and run length if `line` is `[≤3 spaces]` then ≥3 of `` ` ``/`~`, else nil.
    /// An info string (e.g. ```` ```swift ````) is allowed after the run for an opener; backtick fences
    /// may not contain a backtick in the info string, but that edge case is ignored here.
    private static func fenceRun(_ line: String) -> (Character, Int)? {
        var leadingSpaces = 0
        var run = 0
        var fenceChar: Character?
        for char in line {
            if fenceChar == nil {
                if char == " " {
                    leadingSpaces += 1
                    if leadingSpaces > 3 { return nil }
                } else if char == "`" || char == "~" {
                    fenceChar = char
                    run = 1
                } else {
                    return nil
                }
            } else if char == fenceChar {
                run += 1
            } else {
                break
            }
        }
        guard let fenceChar, run >= 3 else { return nil }
        return (fenceChar, run)
    }
}
