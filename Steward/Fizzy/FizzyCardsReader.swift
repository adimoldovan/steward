import Foundation

/// The outcome of loading a workspace's Fizzy board cards (#95): the cards, or a human-readable reason
/// the pane has none to show (`fizzy` missing, not authenticated, an unknown board id, a network
/// failure). Mirrors `GitHubIssuesResult`.
enum FizzyCardsResult: Equatable {
    /// The open cards on the board, newest first as `fizzy` orders them. May be empty for a board with
    /// no open cards — the pane shows a "no cards" state, distinct from `.unavailable`.
    case cards([FizzyCard])
    /// Cards couldn't be listed; the string is a short explanation for the empty state (e.g. `fizzy`
    /// isn't installed, or the board id is unknown). Never a raw multi-line CLI dump.
    case unavailable(String)
}

/// Loads a workspace's Fizzy board cards by shelling out to the `fizzy` CLI (#95) via `LoginShellCLI`,
/// the same login-interactive-shell runner the GitHub readers use.
///
/// Like the git/GitHub helpers, this runs the real CLI rather than reimplementing Fizzy's API: `fizzy`
/// already carries the user's account/auth and knows the API host. `--pretty` doesn't matter to the
/// parser (it decodes either way); the default `card list` returns the board's *open* cards, and closed
/// cards are filtered out here as a backstop.
enum FizzyCardsReader {
    /// Build the `fizzy` subcommand that lists a board's cards. The board id is single-quote-escaped
    /// before interpolation because it's user-entered (from the settings sheet) and this string is run
    /// through a shell — an unescaped value could otherwise carry shell metacharacters. Single quotes
    /// disable every shell expansion; an embedded single quote is closed, escaped (`'\''`), and
    /// reopened. So whatever the user typed reaches `fizzy` verbatim as one argument (a bogus id just
    /// makes `fizzy` return a clean "not found" error, surfaced in the empty state).
    static func command(boardID: String) -> String {
        let escaped = boardID.replacingOccurrences(of: "'", with: "'\\''")
        return "fizzy card list --board '\(escaped)'"
    }

    /// List the open cards on `boardID`. Runs `fizzy` off the main thread (from `workspaceRoot`, so a
    /// per-project `.fizzy.yaml` account context is honoured — the explicit `--board` still wins) and
    /// resumes on the caller's actor, so the result can drive UI directly. The caller only invokes this
    /// with a non-empty board id (the "no board configured" prompt is handled in the view).
    static func read(boardID: String, workspaceRoot: URL) async -> FizzyCardsResult {
        switch await LoginShellCLI.run(command(boardID: boardID), workingDirectory: workspaceRoot) {
        case .launchFailed:
            return .unavailable("Couldn't run fizzy. Is the Fizzy CLI installed?")
        case .timedOut:
            return .unavailable("fizzy didn't respond within \(Int(LoginShellCLI.timeout)) seconds.")
        case .completed(_, let stdout, let stderr):
            // `fizzy` reports handled failures (bad board id, auth) inside a `success:false` JSON
            // envelope on stdout — often with a zero exit — so the parse result, not the exit status, is
            // what distinguishes success from error here. Try the raw stdout first (the clean case),
            // then an object-slice fallback for a login-interactive shell that prepends rc chatter.
            guard let outcome = FizzyCardsParser.parse(stdout)
                    ?? FizzyCardsParser.parse(LoginShellCLI.jsonObjectSlice(of: stdout)) else {
                // No decodable envelope at all: fall back to fizzy's stderr first line if it wrote one,
                // else a generic message. Covers a non-zero exit that printed a bare error to stderr.
                return .unavailable(LoginShellCLI.failureMessage(
                    stderr: stderr,
                    fallback: "Couldn't read the cards fizzy returned."
                ))
            }
            switch outcome {
            case .apiError(let message):
                return .unavailable(message)
            case .cards(let cards):
                return .cards(openCards(cards))
            }
        }
    }

    /// The board's open cards — the pane's "open only" rule (it mirrors GitHub's "open issues"), factored
    /// out of `read` so it's unit-testable without shelling out. Fizzy's default `card list` already
    /// returns open cards; this drops any closed one as a backstop should that default ever change.
    static func openCards(_ cards: [FizzyCard]) -> [FizzyCard] {
        cards.filter { !$0.closed }
    }
}
