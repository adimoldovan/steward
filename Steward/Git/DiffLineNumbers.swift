import Foundation

/// The file line numbers to show beside each line of a unified diff (f-241).
///
/// A unified diff is its own document, so an editor's gutter numbers it 1…N — which says nothing
/// about where in the file you're looking. The real numbers are only in the `@@ -a,b +c,d @@` hunk
/// headers, which give the starting line of the hunk on each side; every line after one then
/// advances the old side, the new side, or both, depending on its marker.
///
/// Both sides are reported, since neither alone is the answer: a removed line exists only in the old
/// file, an added one only in the new, and `DiffGutterView` draws them as two columns.
///
/// Pure and `Foundation`-only so the counting can be unit-tested without a text view.
enum DiffLineNumbers {
    /// One diff line's place in the two files. `nil` where the line doesn't exist on that side —
    /// which for a header, a hunk header or a `\ No newline…` marker means both.
    struct Row: Equatable {
        let old: Int?
        let new: Int?
    }

    /// The rows for `text`, keyed by the UTF-16 offset each line starts at.
    ///
    /// Keyed by offset rather than by line ordinal because the editor doesn't agree with git on what a
    /// line is: this splits on `"\n"` alone, matching git and `DiffLineClassifier` (#96), while the
    /// text view's layout manager also breaks on a lone `\r` and on U+2028/U+2029/U+0085. Under an
    /// ordinal, one such character inside a diff would shift every row after it onto the wrong line;
    /// an offset either matches a line the editor also starts there, or matches nothing.
    ///
    /// Line roles come from `DiffLineClassifier`, so the `+++`/`---` path headers and a removed line
    /// whose content starts with `--` are told apart the same way the coloring tells them apart (#39).
    static func rows(in text: String) -> [Int: Row] {
        var classifier = DiffLineClassifier()
        // The next line number on each side, or `nil` outside a hunk — before the first `@@` of a
        // file there's nothing to count from, so those lines get no numbers at all.
        var old: Int?
        var new: Int?
        var rows: [Int: Row] = [:]
        var offset = 0

        for line in text.components(separatedBy: "\n") {
            defer { offset += line.utf16.count + 1 }  // + the "\n" the split consumed
            switch classifier.classify(line) {
            case .hunkHeader:
                let starts = hunkStarts(line)
                old = starts?.old
                new = starts?.new
            // The `!= nil` guards keep an unnumbered line out of the result entirely rather than
            // storing a row with nothing in it. Both counters are set together, so they're nil in the
            // same two cases: before a file's first `@@`, and inside a hunk whose header didn't parse.
            case .addition:
                if new != nil { rows[offset] = Row(old: nil, new: new) }
                new = new.map { $0 + 1 }
            case .deletion:
                if old != nil { rows[offset] = Row(old: old, new: nil) }
                old = old.map { $0 + 1 }
            case .context:
                // The empty line is the phantom one a trailing newline leaves at the end of the
                // document, a line of neither file. It's the only empty line a diff can have — an
                // empty *context* line is written as a single space — so emptiness identifies it.
                guard !line.isEmpty, old != nil else { continue }
                rows[offset] = Row(old: old, new: new)
                old = old.map { $0 + 1 }
                new = new.map { $0 + 1 }
            case .fileHeader:
                // A new file's header block begins: stop counting until its first `@@`. (Every other
                // header — `index`, the path lines, `\ No newline at end of file` — leaves the
                // counters alone, since one can land mid-hunk.)
                if line.hasPrefix("diff ") {
                    old = nil
                    new = nil
                }
            // Word-diff roles, which `classify` never returns — listed rather than defaulted so a new
            // `DiffLineRole` has to be answered for here instead of going silently unnumbered.
            case .additionUnchanged, .deletionUnchanged:
                break
            }
        }
        return rows
    }

    /// The starting line on each side from a hunk header, e.g. `@@ -12,6 +14,8 @@ func load()` → 12
    /// and 14. The counts after the commas are redundant here — the lines that follow are counted as
    /// they're read — and are absent altogether for a one-line side (`@@ -12 +14,2 @@`).
    ///
    /// Returns `nil` for anything that doesn't parse, including a combined (merge) diff's `@@@`
    /// header, which lists one more side than this reads. `GitDiffReader` never produces one — it
    /// diffs a single path against the index or the working tree — so a `nil` there just leaves that
    /// hunk unnumbered rather than mis-numbered.
    private static func hunkStarts(_ line: String) -> (old: Int, new: Int)? {
        let fields = line.split(separator: " ", omittingEmptySubsequences: false)
        guard fields.count >= 3, fields[0] == "@@",
              let old = start(of: fields[1], marker: "-"),
              let new = start(of: fields[2], marker: "+") else { return nil }
        return (old, new)
    }

    /// One side of a hunk header: `-12,6` → 12.
    private static func start(of field: Substring, marker: Character) -> Int? {
        guard field.first == marker else { return nil }
        return Int(field.dropFirst().prefix { $0 != "," })
    }
}
