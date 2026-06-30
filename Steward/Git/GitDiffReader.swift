import Foundation

/// The outcome of reading a file's diff (#37).
enum GitDiffResult: Equatable {
    /// A non-empty unified diff.
    case diff(String)
    /// git ran successfully but the file has no changes on this side (e.g. a staged-only change
    /// viewed as its working-tree diff).
    case empty
    /// git couldn't be launched or exited with an error — the file's diff is unavailable.
    case failed
}

/// Reads one changed file's unified diff for the diff viewer (#37), via `GitProcess`.
///
/// Picks the command from the `DiffSource`: the working-tree diff (`git diff`), the staged diff
/// (`git diff --staged`), or — for an untracked file, which plain `git diff` ignores — a
/// `--no-index` comparison against `/dev/null` so the whole file shows as added. Always scoped to
/// the single path, and run from the repository root so the relative path resolves.
enum GitDiffReader {
    static func read(_ source: DiffSource) async -> GitDiffResult {
        let result = await GitProcess.run(arguments(for: source), in: source.repositoryRoot)
        guard let result, isSuccess(result.status, source: source) else { return .failed }
        let text = String(decoding: result.stdout, as: UTF8.self)
        return text.isEmpty ? .empty : .diff(text)
    }

    /// The git arguments for `source`. `--no-color`/`--no-ext-diff` keep the output a plain,
    /// parseable unified diff regardless of the user's git config (color or an external diff driver
    /// would otherwise corrupt it).
    private static func arguments(for source: DiffSource) -> [String] {
        var arguments = ["diff", "--no-color", "--no-ext-diff"]
        if source.untracked {
            // Untracked files aren't in git's view, so `--no-index` diffs the file against an empty
            // one to render it as fully added.
            arguments += ["--no-index", "--", "/dev/null", source.path]
        } else {
            if source.staged { arguments.append("--staged") }
            arguments += ["--", source.path]
        }
        return arguments
    }

    /// Whether git's exit status counts as success. `--no-index` reports differences with exit code
    /// 1 (not an error), so an untracked file's diff treats both 0 and 1 as success; a normal diff
    /// only succeeds at 0.
    private static func isSuccess(_ status: Int32, source: DiffSource) -> Bool {
        source.untracked ? (status == 0 || status == 1) : (status == 0)
    }
}
