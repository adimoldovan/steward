import Foundation

/// One file result in the command palette (#87): the file's URL plus its workspace-relative path
/// for display. Kept alongside the URL so the view shows `Sources/App/Main.swift` (what the user
/// searched over) rather than just `Main.swift` or a long absolute path.
struct PaletteFileMatch: Hashable {
    let url: URL
    /// The path relative to the workspace root, `/`-joined (e.g. `Sources/App/Main.swift`). Falls
    /// back to the last path component for a file that isn't under the root (shouldn't happen for
    /// enumerated files, but keeps the type total).
    let relativePath: String
}

/// The command palette's filtered, ranked results for a query (#87), split into its two sources so
/// the view can render them as labelled sections: the workspace's custom commands (#29) and its
/// files. Empty when nothing matched.
struct PaletteResults: Equatable {
    var commands: [WorkspaceCommand]
    var files: [PaletteFileMatch]

    var isEmpty: Bool { commands.isEmpty && files.isEmpty }
}

/// Pure search/ranking for the command palette (#87): given a query, filter and order the
/// workspace's commands and files. Kept isolation-free static logic — no view, no main actor — so
/// the matching rules are unit-tested directly, exactly like `FilePathFormatter`.
///
/// Matching is a case-insensitive **substring** test (not fuzzy subsequence): predictable, and a
/// short query like `git` won't dredge up every file with a `g`, an `i`, and a `t` scattered
/// through its path. Ranking favors an earlier match — a prefix (`build*`) sorts above a mid-string
/// hit — and, for each source, a name match outranks a match found only in the command body or the
/// deeper path, since that's the field the user is most likely aiming at.
enum CommandPaletteMatcher {
    /// The results for `query` over `commands` and `files`.
    ///
    /// - An **empty/whitespace** query returns *all* commands and *no* files: the palette opens
    ///   showing the available commands to run ("clicking it will expand the available commands"),
    ///   and doesn't dump the whole file tree until the user narrows it with a query.
    /// - A **non-empty** query returns the matching commands then the matching files, each ranked;
    ///   `fileLimit` caps how many file matches come back so a broad query can't return thousands of
    ///   rows.
    static func results(
        query: String,
        commands: [WorkspaceCommand],
        files: [PaletteFileMatch],
        fileLimit: Int = 50
    ) -> PaletteResults {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return PaletteResults(commands: commands, files: [])
        }

        let matchedCommands = commands
            .compactMap { command -> (WorkspaceCommand, Int)? in
                guard let score = commandScore(command, query: trimmed) else { return nil }
                return (command, score)
            }
            .sorted { lhs, rhs in ranks(lhs.1, rhs.1, lhs.0.name, rhs.0.name) }
            .map(\.0)

        let matchedFiles = files
            .compactMap { file -> (PaletteFileMatch, Int)? in
                guard let score = fileScore(file, query: trimmed) else { return nil }
                return (file, score)
            }
            .sorted { lhs, rhs in ranks(lhs.1, rhs.1, lhs.0.relativePath, rhs.0.relativePath) }
            .prefix(fileLimit)
            .map(\.0)

        return PaletteResults(commands: matchedCommands, files: Array(matchedFiles))
    }

    // MARK: - Scoring

    /// Where `query` first appears in `text` (case-insensitively), as a distance from the start —
    /// so `0` is a prefix match and larger means a later hit. `nil` when `query` doesn't occur.
    /// Earlier matches rank better (see `rank`).
    private static func matchOffset(of query: String, in text: String) -> Int? {
        guard let range = text.range(of: query, options: .caseInsensitive) else { return nil }
        return text.distance(from: text.startIndex, to: range.lowerBound)
    }

    /// A command's rank score, or `nil` if it doesn't match. A hit in the button *name* wins over one
    /// found only in the shell *command* body: the `bodyPenalty` offset pushes command-only matches
    /// below every name match, so typing `build` surfaces a "build" button before an unrelated
    /// command that merely mentions `build` in its script.
    private static func commandScore(_ command: WorkspaceCommand, query: String) -> Int? {
        if let offset = matchOffset(of: query, in: command.name) {
            return offset
        }
        if let offset = matchOffset(of: query, in: command.command) {
            return bodyPenalty + offset
        }
        return nil
    }

    /// A file's rank score, or `nil` if it doesn't match. A hit in the file *name* (last path
    /// component) wins over one found only in the enclosing directories: typing `main` surfaces
    /// `main.swift` before `main/notes.txt`. The `bodyPenalty` offset separates the two tiers.
    private static func fileScore(_ file: PaletteFileMatch, query: String) -> Int? {
        let name = file.url.lastPathComponent
        if let offset = matchOffset(of: query, in: name) {
            return offset
        }
        if let offset = matchOffset(of: query, in: file.relativePath) {
            return bodyPenalty + offset
        }
        return nil
    }

    /// Offset added to a match found in a secondary field (a command's body, a file's directory
    /// path) so every primary-field (name) match sorts ahead of it. Larger than any realistic
    /// match offset, so the two tiers never interleave.
    private static let bodyPenalty = 1_000_000

    /// Order two scored results: lower score first (earlier/name match), then a localized,
    /// case- and number-aware compare of the display name as a stable tiebreak (so equal-scored rows
    /// come out in a natural, deterministic order rather than input order).
    private static func ranks(
        _ lhsScore: Int, _ rhsScore: Int, _ lhsName: String, _ rhsName: String
    ) -> Bool {
        if lhsScore != rhsScore { return lhsScore < rhsScore }
        return lhsName.localizedStandardCompare(rhsName) == .orderedAscending
    }
}
