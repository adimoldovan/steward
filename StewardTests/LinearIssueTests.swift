import XCTest
@testable import Steward

/// Unit tests for `LinearIssue.toIssue()` and `isOpen` (f-117): the lift into the source-agnostic `Issue`
/// the shared worktree-creation path consumes. Mirrors `GitHubIssueTests`/`FizzyCardTests`.
final class LinearIssueTests: XCTestCase {
    private func issue(branchName: String?, stateType: String?) -> LinearIssue {
        LinearIssue(
            identifier: "ENG-123", number: 123, title: "Fix login",
            url: URL(string: "https://linear.app/acme/issue/ENG-123")!,
            branchName: branchName, stateType: stateType)
    }

    func testToIssueMapsFieldsAndDerivesWorktreeName() {
        let mapped = issue(branchName: "adi/eng-123-fix-login", stateType: "started").toIssue()
        XCTAssertEqual(mapped.number, 123)
        XCTAssertEqual(mapped.title, "Fix login")
        XCTAssertEqual(mapped.url, URL(string: "https://linear.app/acme/issue/ENG-123"))
        XCTAssertTrue(mapped.isOpen)
        XCTAssertTrue(mapped.labels.isEmpty)
        XCTAssertEqual(mapped.worktreeName, "eng-123-fix-login")
    }

    func testWorktreeNameFallsBackToIdentifierWithoutBranchName() {
        XCTAssertEqual(issue(branchName: nil, stateType: nil).toIssue().worktreeName, "eng-123")
    }

    func testCompletedAndCanceledAreClosed() {
        XCTAssertFalse(issue(branchName: nil, stateType: "completed").isOpen)
        XCTAssertFalse(issue(branchName: nil, stateType: "canceled").isOpen)
        XCTAssertFalse(issue(branchName: nil, stateType: "Completed").isOpen) // case-insensitive
    }

    func testOtherStatesAreOpen() {
        for state in ["triage", "backlog", "unstarted", "started", nil] {
            XCTAssertTrue(issue(branchName: nil, stateType: state).isOpen,
                          "state \(state ?? "nil") should read as open")
        }
    }
}
