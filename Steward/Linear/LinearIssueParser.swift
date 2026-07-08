import Foundation

/// Decodes the Linear GraphQL `issue(id:)` response into an outcome for the New Worktree sheet's Linear
/// tab (f-117).
///
/// Kept pure/static so it's unit-testable without a network call or a view (mirrors `FizzyCardsParser`);
/// `LinearIssueReader` performs the request and feeds the raw response body here.
///
/// Linear wraps its payload GraphQL-style: `{"data":{"issue":{…}}}` on a hit, `{"data":{"issue":null}}`
/// for an unknown identifier (a *successful* query that matched nothing — not an error), and
/// `{"errors":[{"message":"…"}]}` on a failure (bad/absent API key, malformed query). So the parse
/// resolves four outcomes: the issue, "not found", the API's error text, or `nil` when the bytes weren't
/// the expected JSON at all (so the reader can show a generic parse-error message).
enum LinearIssueParser {
    /// What a decode of the response resolved to.
    enum Outcome: Equatable {
        /// `data.issue` was present: the decoded issue.
        case issue(LinearIssue)
        /// `data.issue` was explicitly null: the identifier matched no issue.
        case notFound
        /// A GraphQL `errors` array: its first message, surfaced verbatim in the tab.
        case apiError(String)
    }

    /// The GraphQL response envelope. `errors` is checked before `data`, since Linear returns only an
    /// errors array (no `data`) on auth/query failures.
    private struct Response: Decodable {
        let data: DataField?
        let errors: [GraphQLError]?

        struct DataField: Decodable {
            // Optional: a present-but-null `issue` (unknown id) and an absent key both decode to nil via
            // the synthesized `decodeIfPresent`, and the parser reads either as not-found. A present but
            // *malformed* issue object throws, collapsing the whole decode to nil (the malformed-bytes path).
            let issue: LinearIssue?
        }

        struct GraphQLError: Decodable {
            let message: String?
        }
    }

    /// Parse Linear's GraphQL response. Returns the outcome, or `nil` when the bytes weren't a decodable
    /// response (malformed / non-JSON, or an unexpected shape with neither `errors` nor `data`).
    static func parse(_ output: Data) -> Outcome? {
        guard let response = try? JSONDecoder().decode(Response.self, from: output) else { return nil }
        if let errors = response.errors, !errors.isEmpty {
            return .apiError(errors.first?.message ?? "Linear returned an error.")
        }
        guard let data = response.data else { return nil }
        if let issue = data.issue {
            return .issue(issue)
        }
        return .notFound
    }

    /// Convenience for callers (and tests) holding the response as text.
    static func parse(_ output: String) -> Outcome? {
        parse(Data(output.utf8))
    }
}
