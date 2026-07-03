import Foundation

/// Parses `git status --porcelain=v1 -z` output into the changed-files pane's two groups (#28).
///
/// Kept as plain, isolation-free static logic so it's unit-testable without spawning git or a view
/// (mirrors `FilePathFormatter` / `SplitLayout`). `GitStatusReader` runs git and feeds the raw
/// output here.
///
/// ### The `-z` porcelain v1 format
/// Records are NUL-separated (no trailing newline). Each record is `XY<space>PATH`, where `X` is the
/// index (staged) status and `Y` is the worktree (unstaged) status. `??` marks an untracked file.
/// For a rename or copy the record's path is the *destination*, and the **next** NUL-separated token
/// is the source path (verified: `git status --porcelain=v1 -z` emits `R␠␠new\0old\0`).
///
/// ### Grouping
/// - **Staged**: `X` is neither space (unmodified) nor `?` (untracked) — the kind comes from `X`.
/// - **Unstaged**: `Y` is not space — the kind comes from `Y` (`?` → untracked).
///
/// A file with changes in both halves (e.g. `MM`) therefore appears in both groups, matching git's
/// own UI. Unmerged paths (a `U` in either half, or `DD`/`AA`) are reported once, as a single
/// `.conflicted` entry in the unstaged group, since they're neither cleanly staged nor unstaged.
enum GitStatusParser {
    /// Parse NUL-separated porcelain v1 output. Returns the two groups in git's reported order.
    ///
    /// Works on the raw bytes rather than a pre-decoded `String` so a path with non-UTF-8 bytes can
    /// be detected per-record (#36): a lossy UTF-8 string can't be told apart from a path that really
    /// contains U+FFFD, so the validity check has to happen on the bytes before decoding.
    static func parse(porcelainZ output: Data) -> (staged: [GitFileStatus], unstaged: [GitFileStatus]) {
        // Split on NUL, dropping empty tokens. A git path is never empty, so the only empty token is
        // the trailing one the final NUL produces; dropping it matters because a rename record's
        // source is "the next token" — if the rename is the last record (truncated output), the
        // empty trailer must not be mistaken for its source path.
        let tokens = output.split(separator: 0, omittingEmptySubsequences: true).map(Array.init)

        var staged: [GitFileStatus] = []
        var unstaged: [GitFileStatus] = []

        var index = 0
        while index < tokens.count {
            let record = tokens[index]
            index += 1
            // Skip the `--branch` header record (`## <branch>...`) if present (#74). It's not a file
            // record; `parseBranch` reads it separately. Git status codes are never `#`, so a leading
            // `##` unambiguously marks the header and can't collide with a real `XY` status.
            if record.count >= 2, record[0] == UInt8(ascii: "#"), record[1] == UInt8(ascii: "#") {
                continue
            }
            // A valid record is at least `XY␠P`: two status chars, a separator, one path byte. The
            // `XY` codes and the separating space are always ASCII, so reading them as bytes is safe.
            guard record.count >= 4 else { continue }

            let x = Character(UnicodeScalar(record[0]))
            let y = Character(UnicodeScalar(record[1]))
            let (path, pathIsValid) = decode(Array(record[3...])) // skip `XY` and the separating space

            // A rename/copy in either half carries its source path as the following token.
            var originalPath: String?
            if x == "R" || x == "C" || y == "R" || y == "C" {
                if index < tokens.count {
                    // Source path is display-only (it never exists on disk for the viewer to open), so
                    // its decoded validity doesn't gate openability — only the destination's does.
                    originalPath = decode(tokens[index]).path
                    index += 1
                }
            }

            if isUnmerged(x: x, y: y) {
                unstaged.append(GitFileStatus(kind: .conflicted, path: path, originalPath: originalPath, pathIsValid: pathIsValid))
                continue
            }

            if x != " " && x != "?" {
                staged.append(GitFileStatus(kind: kind(for: x), path: path, originalPath: originalPath, pathIsValid: pathIsValid))
            }
            if y != " " {
                unstaged.append(GitFileStatus(kind: kind(for: y), path: path, originalPath: originalPath, pathIsValid: pathIsValid))
            }
        }

        return (staged, unstaged)
    }

    /// Convenience for callers (and tests) holding already-decoded text. ASCII/valid-UTF-8 paths
    /// round-trip through `Data` losslessly, so this matches the byte path exactly.
    static func parse(porcelainZ output: String) -> (staged: [GitFileStatus], unstaged: [GitFileStatus]) {
        parse(porcelainZ: Data(output.utf8))
    }

    /// Extract the current branch from a `git status --porcelain=v1 -z --branch` stream (#74).
    ///
    /// The `--branch` header is the first NUL-separated token, `## <info>`. Its forms:
    /// - `## main` — a branch with no upstream.
    /// - `## main...origin/main [ahead 2]` — a branch with an upstream (and ahead/behind counts).
    /// - `## No commits yet on main` — an unborn branch (a fresh repo before its first commit); it too
    ///   can carry an upstream: `## No commits yet on main...origin/main [gone]`.
    /// - `## HEAD (no branch)` — a detached head; there's no branch to name → `.detached`.
    ///
    /// Returns `.unknown` when no `## ` header is present (a plain `-z` status, or empty output).
    static func parseBranch(porcelainZ output: Data) -> GitBranchStatus {
        // The header is the first record; split the same way `parse` does and read token 0.
        guard let first = output.split(separator: 0, omittingEmptySubsequences: true).first else { return .unknown }
        let text = String(decoding: first, as: UTF8.self)
        guard text.hasPrefix("## ") else { return .unknown }
        var info = text.dropFirst(3)

        // A detached head names no branch.
        if info == "HEAD (no branch)" { return .detached }

        // An unborn branch (`No commits yet on <name>`) still has a name — the branch HEAD points at.
        // Drop the prefix and let the shared upstream split below handle a trailing `...origin/...`.
        let unbornPrefix = "No commits yet on "
        if info.hasPrefix(unbornPrefix) { info = info.dropFirst(unbornPrefix.count) }

        // Now `<name>` or `<name>...<upstream>[ ahead/behind]`. Git forbids consecutive dots in a ref
        // name, so `...` only ever separates the branch from its upstream — a safe split point.
        if let separator = info.range(of: "...") {
            return .named(String(info[info.startIndex..<separator.lowerBound]))
        }
        return .named(String(info))
    }

    /// Convenience for callers (and tests) holding already-decoded text (mirrors `parse`).
    static func parseBranch(porcelainZ output: String) -> GitBranchStatus {
        parseBranch(porcelainZ: Data(output.utf8))
    }

    /// Extract the count of un-pushed commits — how far the branch is *ahead* of its upstream (#81) —
    /// from a `git status --porcelain=v1 -z --branch` stream.
    ///
    /// Git appends a tracking summary to the header only when the branch has an upstream:
    /// `## main...origin/main [ahead 2]`, `## main...origin/main [ahead 2, behind 3]`, or
    /// `## main...origin/main [behind 3]`. The `ahead` figure is exactly the number of local commits
    /// not yet on the upstream. Returns `0` when there's no upstream, the branch is level or only
    /// behind, or no `## ` header is present — every case where nothing is un-pushed (or it can't be
    /// known), which the pane renders the same way: no badge.
    static func parseAheadCount(porcelainZ output: Data) -> Int {
        guard let first = output.split(separator: 0, omittingEmptySubsequences: true).first else { return 0 }
        let text = String(decoding: first, as: UTF8.self)
        guard text.hasPrefix("## ") else { return 0 }

        // The tracking summary is bracketed, e.g. `[ahead 2, behind 3]`. Match the bracketed marker
        // `[ahead ` — not a bare `ahead ` — and read the digits that follow. Git's `check-ref-format`
        // forbids `[` in a ref name, so `[ahead ` only ever appears in the tracking summary; a bare
        // `ahead ` could instead match a branch/upstream whose name ends in "ahead" (e.g.
        // `## ahead...origin/ahead [ahead 2]`), landing on the ref rather than the count.
        guard let aheadRange = text.range(of: "[ahead ") else { return 0 }
        let digits = text[aheadRange.upperBound...].prefix { $0.isNumber }
        return Int(digits) ?? 0
    }

    /// Convenience for callers (and tests) holding already-decoded text (mirrors `parse`).
    static func parseAheadCount(porcelainZ output: String) -> Int {
        parseAheadCount(porcelainZ: Data(output.utf8))
    }

    /// Extract the count of pullable commits — how far the branch is *behind* its upstream (#65) —
    /// from a `git status --porcelain=v1 -z --branch` stream.
    ///
    /// The `behind` figure sits in the same bracketed tracking summary as `ahead`, but in either
    /// position: `## main...origin/main [behind 3]` (behind only) or
    /// `## main...origin/main [ahead 2, behind 3]` (both). So the scan first isolates the summary at
    /// the opening `[` — git's `check-ref-format` forbids `[` in a ref name, so the first `[` only ever
    /// opens the tracking summary — then reads the digits after `behind ` inside it. Anchoring on the
    /// bracket keeps an upstream whose name ends in "behind" (e.g. `## a...origin/behind [behind 3]`)
    /// from being mistaken for the count. Returns `0` when there's no upstream, the branch is level or
    /// only ahead, or no `## ` header is present — every case with nothing to pull (or where it can't
    /// be known), which the pane renders the same way: no badge.
    ///
    /// Note git only reports `[behind N]` once the remote-tracking ref knows it's behind, which needs
    /// a prior `git fetch`; `git status` alone won't discover new remote commits. The pane reflects
    /// whatever the last fetch (run in the terminal/agent) recorded.
    static func parseBehindCount(porcelainZ output: Data) -> Int {
        guard let first = output.split(separator: 0, omittingEmptySubsequences: true).first else { return 0 }
        let text = String(decoding: first, as: UTF8.self)
        guard text.hasPrefix("## ") else { return 0 }

        guard let summaryStart = text.range(of: "[") else { return 0 }
        let summary = text[summaryStart.lowerBound...]
        guard let behindRange = summary.range(of: "behind ") else { return 0 }
        let digits = summary[behindRange.upperBound...].prefix { $0.isNumber }
        return Int(digits) ?? 0
    }

    /// Convenience for callers (and tests) holding already-decoded text (mirrors `parse`).
    static func parseBehindCount(porcelainZ output: String) -> Int {
        parseBehindCount(porcelainZ: Data(output.utf8))
    }

    /// Decode a path's raw bytes to a `String`, reporting whether the bytes were valid UTF-8. Invalid
    /// bytes still get a lossy rendering (U+FFFD substituted) for display, but the `false` flag marks
    /// the entry non-openable since that rendering won't resolve to the real on-disk file (#36).
    private static func decode(_ bytes: [UInt8]) -> (path: String, isValid: Bool) {
        if let valid = String(bytes: bytes, encoding: .utf8) {
            return (valid, true)
        }
        return (String(decoding: bytes, as: UTF8.self), false)
    }

    /// Whether an `XY` code denotes an unmerged path. Git uses `U` in either half for most conflict
    /// states, plus `DD` (both deleted) and `AA` (both added).
    private static func isUnmerged(x: Character, y: Character) -> Bool {
        x == "U" || y == "U" || (x == "D" && y == "D") || (x == "A" && y == "A")
    }

    /// Map one half of a git status code to a change kind. Unknown codes fall back to `.modified`
    /// rather than dropping the entry — a changed file should still show up.
    private static func kind(for code: Character) -> GitFileStatus.Kind {
        switch code {
        case "M": return .modified
        case "A": return .added
        case "D": return .deleted
        case "R": return .renamed
        case "C": return .copied
        case "T": return .typeChanged
        case "?": return .untracked
        default: return .modified
        }
    }
}
