import XCTest
@testable import Steward

/// Unit tests for `FizzyCard`'s mapping into the source-agnostic `Issue` (#96). The JSON decode is
/// covered by `FizzyCardsParserTests`; this focuses on the derived values the unified issues pane relies
/// on — most importantly the `card-fz-<number>` worktree name that gives Fizzy cards the same "open in a
/// new worktree" action as GitHub issues.
final class FizzyCardTests: XCTestCase {
    private func card(number: Int, closed: Bool = false) -> FizzyCard {
        FizzyCard(
            number: number,
            title: "t",
            closed: closed,
            url: URL(string: "https://app.fizzy.do/6186238/cards/\(number)")!
        )
    }

    /// A card's worktree name is `card-fz-<number>` — the parallel to GitHub's `issue-gh-N` and PRs'
    /// `pr-N`, with the `fz` token marking the source (#f-70).
    func testToIssueWorktreeNameIsCardNumber() {
        XCTAssertEqual(card(number: 37).toIssue().worktreeName, "card-fz-37")
        XCTAssertEqual(card(number: 1).toIssue().worktreeName, "card-fz-1")
    }

    /// `toIssue()` carries the number and url through, derives `isOpen` from `!closed`, and yields no
    /// labels (Fizzy cards have none).
    func testToIssueMapsFields() {
        let open = card(number: 37).toIssue()
        XCTAssertEqual(open.number, 37)
        XCTAssertEqual(open.url, URL(string: "https://app.fizzy.do/6186238/cards/37"))
        XCTAssertTrue(open.isOpen)
        XCTAssertTrue(open.labels.isEmpty)

        XCTAssertFalse(card(number: 5, closed: true).toIssue().isOpen)
    }
}
