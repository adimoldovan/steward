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
    static func parse(porcelainZ output: String) -> (staged: [GitFileStatus], unstaged: [GitFileStatus]) {
        // Split on NUL, dropping empty tokens. A git path is never empty, so the only empty token is
        // the trailing one the final NUL produces; dropping it matters because a rename record's
        // source is "the next token" — if the rename is the last record (truncated output), the
        // empty trailer must not be mistaken for its source path.
        let tokens = output.split(separator: "\0", omittingEmptySubsequences: true).map(String.init)

        var staged: [GitFileStatus] = []
        var unstaged: [GitFileStatus] = []

        var index = 0
        while index < tokens.count {
            let record = tokens[index]
            index += 1
            // A valid record is at least `XY␠P`: two status chars, a separator, one path char.
            guard record.count >= 4 else { continue }

            let chars = Array(record)
            let x = chars[0]
            let y = chars[1]
            let path = String(chars[3...]) // skip `XY` and the single separating space

            // A rename/copy in either half carries its source path as the following token.
            var originalPath: String?
            if x == "R" || x == "C" || y == "R" || y == "C" {
                if index < tokens.count {
                    originalPath = tokens[index]
                    index += 1
                }
            }

            if isUnmerged(x: x, y: y) {
                unstaged.append(GitFileStatus(kind: .conflicted, path: path, originalPath: originalPath))
                continue
            }

            if x != " " && x != "?" {
                staged.append(GitFileStatus(kind: kind(for: x), path: path, originalPath: originalPath))
            }
            if y != " " {
                unstaged.append(GitFileStatus(kind: kind(for: y), path: path, originalPath: originalPath))
            }
        }

        return (staged, unstaged)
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
