import Foundation

/// Builds the HTTP request for the Linear GraphQL `issue(id:)` lookup (f-117).
///
/// Split out as a pure builder (no `URLSession`) so the endpoint, the personal-API-key header, and the
/// query/variables body are unit-testable without hitting the network — the same "pure command, thin
/// runner" split the CLI readers use (`FizzyCardsReader.command`). `LinearIssueReader` runs the request
/// this returns.
enum LinearIssueRequest {
    /// Linear's GraphQL endpoint.
    static let endpoint = URL(string: "https://api.linear.app/graphql")!

    /// The GraphQL query: an `issue(id:)` lookup returning the fields the worktree flow needs. The `id`
    /// argument accepts the human identifier (`ENG-123`) as well as the UUID.
    static let query = """
    query IssueByID($id: String!) { issue(id: $id) { identifier number title url branchName state { type } } }
    """

    /// The request for looking up `identifier` (already normalized by the caller) with `apiKey`. The key
    /// goes in the `Authorization` header with no `Bearer` prefix — the form Linear requires for a
    /// personal API key. `timeout` caps the wait so a stalled network doesn't hang the modal sheet.
    static func build(identifier: String, apiKey: String, timeout: TimeInterval = 15) -> URLRequest {
        var request = URLRequest(url: endpoint, timeoutInterval: timeout)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(apiKey, forHTTPHeaderField: "Authorization")
        let body: [String: Any] = ["query": query, "variables": ["id": identifier]]
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        return request
    }
}
