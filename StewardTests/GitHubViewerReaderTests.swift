import XCTest
@testable import Steward

/// Unit tests for the pure part of `GitHubViewerReader` (f-198): decoding the authenticated user's login
/// from a `gh api user` object, and the command's shape. The process runner isn't exercised — like the
/// other readers, only the pure logic is unit-tested.
final class GitHubViewerReaderTests: XCTestCase {
    /// A typical `gh api user` object decodes to its `login`.
    func testParsesLogin() {
        XCTAssertEqual(
            GitHubViewerReader.parse(#"{"login": "octocat", "id": 1, "name": "The Octocat"}"#),
            "octocat")
    }

    /// A blank login is treated as no login (nil), so an empty string can't masquerade as an author match.
    func testBlankLoginIsNil() {
        XCTAssertNil(GitHubViewerReader.parse(#"{"login": ""}"#))
    }

    /// Missing the `login` key, or non-JSON output, returns nil so `read` falls back to the brace-slice
    /// before giving up.
    func testMalformedReturnsNil() {
        XCTAssertNil(GitHubViewerReader.parse(#"{"id": 1}"#))
        XCTAssertNil(GitHubViewerReader.parse("not json"))
        XCTAssertNil(GitHubViewerReader.parse(""))
    }

    /// The command asks `gh api user` — the endpoint that reports the authenticated user.
    func testViewCommandShape() {
        XCTAssertEqual(GitHubViewerReader.viewCommand(gh: "gh"), "gh api user")
    }

    /// A per-workspace gh override (e.g. `ghe` for enterprise) leads the command, so the login comes from
    /// the same host `gh` resolves that workspace's repo against.
    func testViewCommandUsesTheGivenGhOverride() {
        XCTAssertEqual(GitHubViewerReader.viewCommand(gh: "ghe"), "ghe api user")
    }
}
