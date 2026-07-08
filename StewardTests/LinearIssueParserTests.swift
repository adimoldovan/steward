import XCTest
@testable import Steward

/// Unit tests for `LinearIssueParser` (f-117): the pure decode of Linear's GraphQL `issue(id:)` response
/// into an issue / not-found / API-error outcome, and nil for malformed bytes. Mirrors
/// `FizzyCardsParserTests` — the network runner and the view aren't exercised.
final class LinearIssueParserTests: XCTestCase {
    func testParsesIssue() {
        let json = """
        { "data": { "issue": {
            "identifier": "ENG-123", "number": 123, "title": "Fix login",
            "url": "https://linear.app/acme/issue/ENG-123", "branchName": "adi/eng-123-fix-login",
            "state": { "type": "started" }
        } } }
        """
        guard case .issue(let issue) = LinearIssueParser.parse(json) else {
            return XCTFail("expected .issue")
        }
        XCTAssertEqual(issue.identifier, "ENG-123")
        XCTAssertEqual(issue.number, 123)
        XCTAssertEqual(issue.title, "Fix login")
        XCTAssertEqual(issue.url, URL(string: "https://linear.app/acme/issue/ENG-123"))
        XCTAssertEqual(issue.branchName, "adi/eng-123-fix-login")
        XCTAssertTrue(issue.isOpen)
    }

    /// Linear's `number` is `Float!` in the schema, so a `123.0` serialization must still decode (a bare
    /// `Int` decode would throw and sink the whole response).
    func testParsesFloatNumber() {
        let json = """
        { "data": { "issue": {
            "identifier": "ENG-7", "number": 7.0, "title": "x",
            "url": "https://linear.app/acme/issue/ENG-7", "branchName": null, "state": null
        } } }
        """
        guard case .issue(let issue) = LinearIssueParser.parse(json) else {
            return XCTFail("expected .issue")
        }
        XCTAssertEqual(issue.number, 7)
        XCTAssertNil(issue.branchName)
    }

    /// An unknown identifier resolves to `data.issue == null` — a successful query that matched nothing,
    /// distinct from an error (`.notFound`, not `.apiError`/nil).
    func testNullIssueIsNotFound() {
        XCTAssertEqual(LinearIssueParser.parse(#"{ "data": { "issue": null } }"#), .notFound)
    }

    /// A GraphQL `errors` array (bad/absent key, malformed query) surfaces its first message.
    func testErrorsSurfaceFirstMessage() {
        let json = #"{ "errors": [ { "message": "Authentication required" } ] }"#
        XCTAssertEqual(LinearIssueParser.parse(json), .apiError("Authentication required"))
    }

    /// An `errors` entry with no message falls back to a generic string rather than an empty one.
    func testErrorWithoutMessageFallsBack() {
        let json = #"{ "errors": [ { } ] }"#
        XCTAssertEqual(LinearIssueParser.parse(json), .apiError("Linear returned an error."))
    }

    /// `errors` is checked before `data`: a partial response with both present reads as the error.
    func testErrorsTakePrecedenceOverData() {
        let json = #"{ "data": { "issue": null }, "errors": [ { "message": "boom" } ] }"#
        XCTAssertEqual(LinearIssueParser.parse(json), .apiError("boom"))
    }

    func testMalformedOutputReturnsNil() {
        XCTAssertNil(LinearIssueParser.parse("not json at all"))
    }

    /// A JSON object with neither `errors` nor `data` is treated as malformed (nil), not a silent hit.
    func testObjectWithoutDataOrErrorsReturnsNil() {
        XCTAssertNil(LinearIssueParser.parse(#"{ "foo": 1 }"#))
    }

    /// A present-but-malformed issue object (missing the required `title`) collapses the decode to nil —
    /// the reader then shows a generic parse-error message rather than a half-built issue.
    func testMalformedIssueObjectReturnsNil() {
        let json = """
        { "data": { "issue": {
            "identifier": "ENG-1", "number": 1,
            "url": "https://linear.app/acme/issue/ENG-1"
        } } }
        """
        XCTAssertNil(LinearIssueParser.parse(json))
    }
}
