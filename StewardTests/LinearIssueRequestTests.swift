import XCTest
@testable import Steward

/// Unit tests for `LinearIssueRequest.build` (f-117): the pure `URLRequest` construction — endpoint,
/// personal-API-key header (no `Bearer`), and the GraphQL query/variables body — asserted without a
/// network call, mirroring the CLI readers' pure command-building tests.
final class LinearIssueRequestTests: XCTestCase {
    func testTargetsGraphQLEndpointWithPost() {
        let request = LinearIssueRequest.build(identifier: "ENG-123", apiKey: "lin_api_abc")
        XCTAssertEqual(request.url, URL(string: "https://api.linear.app/graphql"))
        XCTAssertEqual(request.httpMethod, "POST")
    }

    /// A personal API key goes in `Authorization` with no `Bearer` prefix — the form Linear requires.
    func testAuthorizationHeaderHasNoBearerPrefix() {
        let request = LinearIssueRequest.build(identifier: "ENG-123", apiKey: "lin_api_abc")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "lin_api_abc")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
    }

    func testBodyCarriesQueryAndIdentifierVariable() throws {
        let request = LinearIssueRequest.build(identifier: "ENG-123", apiKey: "k")
        let body = try XCTUnwrap(request.httpBody)
        let json = try XCTUnwrap(
            JSONSerialization.jsonObject(with: body) as? [String: Any])
        XCTAssertEqual(json["query"] as? String, LinearIssueRequest.query)
        let variables = try XCTUnwrap(json["variables"] as? [String: Any])
        XCTAssertEqual(variables["id"] as? String, "ENG-123")
    }

    func testDefaultTimeoutIsApplied() {
        let request = LinearIssueRequest.build(identifier: "ENG-1", apiKey: "k")
        XCTAssertEqual(request.timeoutInterval, 15, accuracy: 0.001)
    }
}
