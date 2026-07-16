import Foundation

/// Word-level ("intra-line") diffing of a removed line against the added line it turned into (#194).
///
/// A unified diff marks whole lines, so a one-word edit inside a long line paints the whole line and
/// the actual change is lost in it. `segments` pairs the two lines' text and reports which runs
/// really changed, letting the viewer keep those at full color and mute everything around them.
///
/// Pure and `Foundation`-only so the tokenizing, the pairing and the similarity gate can be
/// unit-tested directly, without a text view.
enum WordDiff {
    /// A run of one changed line's content: either text that survived from its counterpart
    /// (`changed == false`) or the edit itself (`changed == true`). Segments tile the line —
    /// they're adjacent, in order, and never overlap, which is what the highlighter requires.
    struct Segment: Equatable {
        /// UTF-16 range within the line *content* it was computed from (i.e. excluding the `+`/`-`).
        let range: NSRange
        let changed: Bool
    }

    /// How much of two lines' word text must match for them to read as one line edited into the
    /// other. Below this they're treated as unrelated and left to whole-line coloring.
    private static let minimumSimilarity = 0.3

    /// The ceiling on the LCS table's cells. Two very long lines would otherwise build an O(n·m)
    /// table on the main thread, on every scroll.
    private static let maximumTableCells = 250_000

    /// Diff `removed` against `added` — the two lines' content, with their `-`/`+` markers already
    /// stripped — and return the segments of each.
    ///
    /// Returns `nil` when the pair shouldn't be read as one edit at all: when either line is empty,
    /// when nothing actually differs, or when the two are too dissimilar (an unrelated remove/add
    /// pair would otherwise match on stray punctuation and speckle both lines). The caller falls
    /// back to coloring those lines whole, exactly as before this existed.
    static func segments(removed: String, added: String) -> (removed: [Segment], added: [Segment])? {
        let removedTokens = tokenize(removed)
        let addedTokens = tokenize(added)
        guard !removedTokens.isEmpty, !addedTokens.isEmpty else { return nil }

        var removedMatched = [Bool](repeating: false, count: removedTokens.count)
        var addedMatched = [Bool](repeating: false, count: addedTokens.count)

        // Trim the common head and tail first. It's what an edit inside a line looks like, so this
        // alone resolves the common case, and it shrinks the quadratic LCS below to the part that
        // genuinely disagrees.
        var prefix = 0
        while prefix < removedTokens.count, prefix < addedTokens.count,
              removedTokens[prefix].text == addedTokens[prefix].text {
            removedMatched[prefix] = true
            addedMatched[prefix] = true
            prefix += 1
        }
        var suffix = 0
        while prefix + suffix < removedTokens.count, prefix + suffix < addedTokens.count,
              removedTokens[removedTokens.count - 1 - suffix].text
                == addedTokens[addedTokens.count - 1 - suffix].text {
            removedMatched[removedTokens.count - 1 - suffix] = true
            addedMatched[addedTokens.count - 1 - suffix] = true
            suffix += 1
        }

        let removedMiddle = Array(removedTokens[prefix..<(removedTokens.count - suffix)])
        let addedMiddle = Array(addedTokens[prefix..<(addedTokens.count - suffix)])
        for (removedIndex, addedIndex) in longestCommonSubsequence(removedMiddle, addedMiddle) {
            removedMatched[prefix + removedIndex] = true
            addedMatched[prefix + addedIndex] = true
        }

        // Nothing changed on either side: not an edit this can illuminate, and muting the whole of
        // both lines would read as "unchanged". Leave them to the whole-line color.
        guard removedMatched.contains(false) || addedMatched.contains(false) else { return nil }
        guard isSimilarEnough(removedTokens, removedMatched, addedTokens, addedMatched) else { return nil }

        return (coalesce(removedTokens, removedMatched), coalesce(addedTokens, addedMatched))
    }

    // MARK: - Tokenizing

    private enum TokenKind {
        /// A run of letters, digits and underscores — an identifier or a word of prose.
        case word
        case whitespace
        /// A single punctuation character. Punctuation isn't run together, so `foo(bar)` and
        /// `foo(baz, bar)` still line up on their shared `(`.
        case punctuation
    }

    private struct Token {
        /// UTF-16 range within the line.
        let range: NSRange
        let text: Substring
        let kind: TokenKind
    }

    /// Split a line into word / whitespace / punctuation tokens.
    ///
    /// Walks `Character`s (grapheme clusters) rather than UTF-16 units, so an emoji or a combining
    /// sequence stays one token and no range can ever land inside one — a range splitting a
    /// surrogate pair would be handed straight to the text storage.
    private static func tokenize(_ line: String) -> [Token] {
        var tokens: [Token] = []
        var index = line.startIndex
        var offset = 0
        while index < line.endIndex {
            let kind = kind(of: line[index])
            let start = index
            let startOffset = offset
            repeat {
                offset += line[index].utf16.count
                index = line.index(after: index)
            } while kind != .punctuation && index < line.endIndex && self.kind(of: line[index]) == kind
            tokens.append(
                Token(
                    range: NSRange(location: startOffset, length: offset - startOffset),
                    text: line[start..<index],
                    kind: kind
                )
            )
        }
        return tokens
    }

    private static func kind(of character: Character) -> TokenKind {
        if character.isLetter || character.isNumber || character == "_" { return .word }
        if character.isWhitespace { return .whitespace }
        return .punctuation
    }

    // MARK: - Matching

    /// The indices of a longest common subsequence of `removed` and `added`, as matched pairs.
    ///
    /// Past `maximumTableCells` it reports nothing in common, so the two middles read as wholly
    /// changed — which is just the whole-line coloring this replaces, and a fine answer for two
    /// lines that long.
    private static func longestCommonSubsequence(
        _ removed: [Token],
        _ added: [Token]
    ) -> [(removed: Int, added: Int)] {
        guard !removed.isEmpty, !added.isEmpty else { return [] }
        guard removed.count * added.count <= maximumTableCells else { return [] }

        // `length(i, j)` = the LCS length of removed[i...] and added[j...]. One flat buffer rather
        // than [[Int]]: this runs on the main thread per highlight query, and a row-per-array table
        // would be an allocation per row.
        let columns = added.count + 1
        var table = [Int](repeating: 0, count: (removed.count + 1) * columns)
        func length(_ i: Int, _ j: Int) -> Int { table[i * columns + j] }
        for i in stride(from: removed.count - 1, through: 0, by: -1) {
            for j in stride(from: added.count - 1, through: 0, by: -1) {
                table[i * columns + j] = removed[i].text == added[j].text
                    ? length(i + 1, j + 1) + 1
                    : max(length(i + 1, j), length(i, j + 1))
            }
        }

        var pairs: [(removed: Int, added: Int)] = []
        var i = 0
        var j = 0
        while i < removed.count, j < added.count {
            if removed[i].text == added[j].text {
                pairs.append((i, j))
                i += 1
                j += 1
            } else if length(i + 1, j) >= length(i, j + 1) {
                i += 1
            } else {
                j += 1
            }
        }
        return pairs
    }

    /// Whether the two lines share enough text to read as one edited into the other.
    ///
    /// Only *word* tokens count. Unrelated lines still share their indentation and their `(`/`;`/`.`,
    /// so letting those count would pair anything with anything — and a block of unrelated removed
    /// and added lines would come out speckled with bright punctuation.
    private static func isSimilarEnough(
        _ removedTokens: [Token],
        _ removedMatched: [Bool],
        _ addedTokens: [Token],
        _ addedMatched: [Bool]
    ) -> Bool {
        // Matched tokens hold equal text, so measuring the matched length from the removed side alone
        // stands in for both. (Only canonically-equivalent spellings of the same text — a precomposed
        // `é` against a decomposed one — measure differently on each side, by a few units per accented
        // character. It takes a half-normalized line to hit at all, and the ratio it feeds is judged
        // against a 0.3 gate, so at worst such a line word-diffs where it would have fallen back.)
        var matched = 0
        var removedTotal = 0
        for (token, isMatched) in zip(removedTokens, removedMatched) where token.kind == .word {
            removedTotal += token.range.length
            if isMatched { matched += token.range.length }
        }
        var addedTotal = 0
        for token in addedTokens where token.kind == .word {
            addedTotal += token.range.length
        }

        // Two lines of pure punctuation (`});` → `};`) have no word text to judge similarity by.
        guard removedTotal + addedTotal > 0 else { return false }
        return Double(2 * matched) / Double(removedTotal + addedTotal) >= minimumSimilarity
    }

    /// Turn per-token match flags into the tiling segments, running neighbours that agree on `changed`
    /// together so a word and the space beside it don't become two ranges.
    private static func coalesce(_ tokens: [Token], _ matched: [Bool]) -> [Segment] {
        var segments: [Segment] = []
        for (token, isMatched) in zip(tokens, matched) {
            let changed = !isMatched
            if let last = segments.last, last.changed == changed {
                segments[segments.count - 1] = Segment(
                    range: NSRange(location: last.range.location, length: last.range.length + token.range.length),
                    changed: changed
                )
            } else {
                segments.append(Segment(range: token.range, changed: changed))
            }
        }
        return segments
    }
}
