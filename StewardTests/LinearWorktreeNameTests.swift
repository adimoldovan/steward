import XCTest
@testable import Steward

/// Unit tests for `LinearWorktreeName.derive` (f-117): the branch/folder name for a Linear-sourced
/// worktree — Linear's suggested branch name (last `/`-segment) when usable, else the lowercased
/// identifier. Every output must satisfy `WorktreeName.isValid` (it's used verbatim as a branch and a
/// single-component folder).
final class LinearWorktreeNameTests: XCTestCase {
    func testUsesLastSegmentOfSuggestedBranchName() {
        XCTAssertEqual(
            LinearWorktreeName.derive(branchName: "adi/eng-123-fix-login-bug", identifier: "ENG-123"),
            "eng-123-fix-login-bug")
    }

    func testUsesWholeBranchNameWhenNoSlash() {
        XCTAssertEqual(
            LinearWorktreeName.derive(branchName: "eng-123-fix", identifier: "ENG-123"),
            "eng-123-fix")
    }

    func testUsesFinalSegmentWithMultipleSlashes() {
        XCTAssertEqual(
            LinearWorktreeName.derive(branchName: "a/b/eng-5-thing", identifier: "ENG-5"),
            "eng-5-thing")
    }

    func testFallsBackToLowercasedIdentifierWhenBranchNameNil() {
        XCTAssertEqual(
            LinearWorktreeName.derive(branchName: nil, identifier: "ENG-123"),
            "eng-123")
    }

    func testFallsBackWhenBranchNameBlank() {
        XCTAssertEqual(
            LinearWorktreeName.derive(branchName: "", identifier: "ENG-123"),
            "eng-123")
    }

    func testFallsBackWhenSuggestedSegmentIsNotAValidName() {
        // A segment with a space isn't a legal worktree name → the identifier fallback is used.
        XCTAssertEqual(
            LinearWorktreeName.derive(branchName: "user/with space", identifier: "ENG-9"),
            "eng-9")
    }

    func testEveryDerivedNameIsAValidWorktreeName() {
        let cases: [(String?, String)] = [
            ("adi/eng-123-fix-login-bug", "ENG-123"),
            ("eng-7", "ENG-7"),
            ("a/b/c-eng-5-thing", "ENG-5"),
            (nil, "ENG-42"),
            ("", "ABC2-1"),
            ("user/with space", "ENG-9"),
        ]
        for (branchName, identifier) in cases {
            let name = LinearWorktreeName.derive(branchName: branchName, identifier: identifier)
            XCTAssertTrue(WorktreeName.isValid(name), "derived name \(name) should be valid")
        }
    }
}
