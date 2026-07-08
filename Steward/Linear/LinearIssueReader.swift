import Foundation

/// The outcome of looking up a Linear issue for the New Worktree sheet's Linear tab (f-117): the
/// resolved, source-agnostic `Issue` on a hit, or a short human-readable reason there's none (unknown
/// identifier, bad/absent API key, network failure, malformed response) for the tab's status line.
enum LinearIssueResult: Equatable {
    case issue(Issue)
    case unavailable(String)
}

/// Looks up a single Linear issue by identifier over Linear's GraphQL API (f-117).
///
/// Unlike the GitHub/Fizzy readers, this doesn't shell a CLI: Linear has no equivalent CLI carrying the
/// user's auth in this setup, so the app holds a personal API key (in the Keychain — see `LinearKeychain`)
/// and calls the HTTP API directly. The request building (`LinearIssueRequest`) and response parsing
/// (`LinearIssueParser`) are pure and unit-tested; this thin runner performs the `URLSession` call and
/// maps outcomes to `LinearIssueResult`.
enum LinearIssueReader {
    /// Fetch the issue `identifier` (as typed; normalized here) using `apiKey`. Runs via `URLSession`'s
    /// async API and resumes on the caller's actor, so the result can drive UI directly. Any transport
    /// error (offline, timeout) maps to `.unavailable` with a short message rather than throwing. The HTTP
    /// status is ignored in favour of the parsed body: Linear reports auth/query failures as a GraphQL
    /// `errors` array (which `LinearIssueParser` surfaces), even under a non-2xx status.
    static func read(identifier: String, apiKey: String,
                     session: URLSession = .shared) async -> LinearIssueResult {
        let normalized = LinearIssueID.normalized(identifier)
        let request = LinearIssueRequest.build(identifier: normalized, apiKey: apiKey)
        let data: Data
        do {
            (data, _) = try await session.data(for: request)
        } catch {
            return .unavailable("Couldn't reach Linear. Check your connection and try again.")
        }
        switch LinearIssueParser.parse(data) {
        case .issue(let issue):
            return .issue(issue.toIssue())
        case .notFound:
            return .unavailable("No Linear issue \(normalized) found.")
        case .apiError(let message):
            return .unavailable(message)
        case nil:
            return .unavailable("Couldn't read the response from Linear.")
        }
    }
}
